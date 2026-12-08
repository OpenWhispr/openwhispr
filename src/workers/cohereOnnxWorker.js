const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  computeFeatures,
  splitLongAudio,
  createTokenDecoder,
  resolvePromptIds,
  argmax,
} = require("./cohereOnnxPipeline");

const NUM_DECODER_LAYERS = 4;
const SELF_KV_HEADS = 4;
const HEAD_DIM = 128;

const intraOpNumThreads = Math.min(4, Math.max(2, Math.floor((os.cpus()?.length || 4) / 2)));

function disposeTensor(tensor) {
  if (tensor && typeof tensor.dispose === "function") {
    try {
      tensor.dispose();
    } catch {
      // Already disposed.
    }
  }
}

function disposeRecord(record) {
  if (!record) return;
  for (const tensor of Object.values(record)) {
    disposeTensor(tensor);
  }
}

function createCohereOnnxRunner(getOrt) {
  let encoderSession = null;
  let cacheInitSession = null;
  let decoderSession = null;
  let loadedModelDir = null;
  let frontendFloat32 = null;
  let manifest = null;
  let decodeTokens = null;

  async function unload() {
    const sessions = [encoderSession, cacheInitSession, decoderSession];
    encoderSession = null;
    cacheInitSession = null;
    decoderSession = null;
    loadedModelDir = null;
    frontendFloat32 = null;
    manifest = null;
    decodeTokens = null;
    for (const session of sessions) {
      if (session) await session.release().catch(() => {});
    }
    return { ok: true };
  }

  async function load({ modelDir }) {
    if (encoderSession && cacheInitSession && decoderSession && loadedModelDir === modelDir) {
      return { ok: true };
    }
    await unload();
    const ort = getOrt();
    const sessionOptions = { intraOpNumThreads, executionMode: "sequential" };

    const nextManifest = JSON.parse(fs.readFileSync(path.join(modelDir, "manifest.json"), "utf8"));
    const frontendBuf = fs.readFileSync(path.join(modelDir, "frontend.f32"));
    const nextFrontend = new Float32Array(
      frontendBuf.buffer,
      frontendBuf.byteOffset,
      frontendBuf.byteLength / 4
    );
    const tokenizerJson = JSON.parse(
      fs.readFileSync(path.join(modelDir, "tokenizer.json"), "utf8")
    );
    const nextDecoderFn = createTokenDecoder(tokenizerJson);

    let enc = null;
    let init = null;
    let dec = null;
    try {
      enc = await ort.InferenceSession.create(
        path.join(modelDir, "encoder", "model.onnx"),
        sessionOptions
      );
      init = await ort.InferenceSession.create(
        path.join(modelDir, "cache_init", "model.onnx"),
        sessionOptions
      );
      dec = await ort.InferenceSession.create(
        path.join(modelDir, "decoder", "model.onnx"),
        sessionOptions
      );
    } catch (error) {
      for (const session of [enc, init, dec]) {
        if (session) await session.release().catch(() => {});
      }
      throw error;
    }

    encoderSession = enc;
    cacheInitSession = init;
    decoderSession = dec;
    loadedModelDir = modelDir;
    frontendFloat32 = nextFrontend;
    manifest = nextManifest;
    decodeTokens = nextDecoderFn;
    return { ok: true };
  }

  async function transcribeChunk(ort, samples, promptIds) {
    const { features, mask, totalFrames, validFrames, nMels } = computeFeatures(
      samples,
      frontendFloat32,
      manifest
    );
    if (validFrames === 0) return "";

    const featuresTensor = new ort.Tensor("float32", features, [1, totalFrames, nMels]);
    const maskTensor = new ort.Tensor("bool", mask, [1, totalFrames]);
    let encOut = null;
    let crossOut = null;
    let selfFeeds = null;
    let lastLogits = null;

    try {
      encOut = await encoderSession.run({
        input_features: featuresTensor,
        "input.attention_mask": maskTensor,
      });
      disposeTensor(featuresTensor);
      disposeTensor(maskTensor);

      crossOut = await cacheInitSession.run({
        "encoder_outputs.last_hidden_state": encOut.last_hidden_state,
        "encoder_outputs.attention_mask": encOut["output.attention_mask"],
      });
      disposeTensor(encOut.last_hidden_state);
      const encMask = encOut["output.attention_mask"];

      const crossFeeds = {};
      for (const [name, tensor] of Object.entries(crossOut)) {
        crossFeeds[`input.${name}`] = tensor;
      }

      selfFeeds = {};
      for (let l = 0; l < NUM_DECODER_LAYERS; l++) {
        selfFeeds[`input.cache.self_attention_cache.layers.${l}.keys`] = new ort.Tensor(
          "float32",
          new Float32Array(0),
          [1, SELF_KV_HEADS, 0, HEAD_DIM]
        );
        selfFeeds[`input.cache.self_attention_cache.layers.${l}.values`] = new ort.Tensor(
          "float32",
          new Float32Array(0),
          [1, SELF_KV_HEADS, 0, HEAD_DIM]
        );
      }

      const step = async (tokenId) => {
        const inputIds = new ort.Tensor("int64", BigInt64Array.from([BigInt(tokenId)]), [1, 1]);
        try {
          const out = await decoderSession.run({
            decoder_input_ids: inputIds,
            "encoder_outputs.attention_mask": encMask,
            ...selfFeeds,
            ...crossFeeds,
          });
          disposeRecord(selfFeeds);
          const nextSelf = {};
          for (let l = 0; l < NUM_DECODER_LAYERS; l++) {
            nextSelf[`input.cache.self_attention_cache.layers.${l}.keys`] =
              out[`output.cache.self_attention_cache.layers.${l}.keys`];
            nextSelf[`input.cache.self_attention_cache.layers.${l}.values`] =
              out[`output.cache.self_attention_cache.layers.${l}.values`];
          }
          selfFeeds = nextSelf;
          return out.logits;
        } finally {
          disposeTensor(inputIds);
        }
      };

      for (const tokenId of promptIds) {
        disposeTensor(lastLogits);
        lastLogits = await step(tokenId);
      }

      const maxGen = Math.max(0, manifest.max_length - promptIds.length);
      const generated = [];
      for (let i = 0; i < maxGen; i++) {
        const bestId = argmax(lastLogits.data);
        disposeTensor(lastLogits);
        lastLogits = null;
        if (bestId === manifest.eos_token_id) break;
        generated.push(bestId);
        lastLogits = await step(bestId);
      }

      return decodeTokens(generated);
    } finally {
      disposeTensor(featuresTensor);
      disposeTensor(maskTensor);
      disposeTensor(lastLogits);
      disposeRecord(selfFeeds);
      disposeRecord(crossOut);
      disposeRecord(encOut);
    }
  }

  async function transcribe({ samplesBuffer, language, transcriptMode = "clean" }) {
    if (!encoderSession || !cacheInitSession || !decoderSession) {
      throw new Error("Cohere ONNX sessions not loaded");
    }
    const ort = getOrt();
    const samples = new Float32Array(samplesBuffer);
    const promptIds = resolvePromptIds(manifest, language, transcriptMode);
    const chunks = splitLongAudio(samples, manifest);
    const parts = [];
    for (const chunk of chunks) {
      const text = await transcribeChunk(ort, chunk, promptIds);
      if (text) parts.push(text);
    }
    return { text: parts.join(" ") };
  }

  function isLoaded() {
    return Boolean(encoderSession && cacheInitSession && decoderSession);
  }

  return { load, transcribe, unload, isLoaded };
}

function startWorker() {
  let ort = null;
  const runner = createCohereOnnxRunner(() => {
    if (!ort) ort = require("onnxruntime-node");
    return ort;
  });

  let port = null;
  let queue = Promise.resolve();

  const handlers = {
    ping: () => ({ ok: true, loaded: runner.isLoaded() }),
    load: (payload) => runner.load(payload),
    transcribe: (payload) => runner.transcribe(payload),
    unload: () => runner.unload(),
    shutdown: async () => {
      await runner.unload();
      setImmediate(() => process.exit(0));
      return { ok: true };
    },
  };

  async function dispatch({ id, method, payload }) {
    const handler = handlers[method];
    if (!handler) {
      port.postMessage({ id, error: { message: `unknown method: ${method}` } });
      return;
    }
    try {
      const result = await handler(payload || {});
      port.postMessage({ id, result });
    } catch (error) {
      port.postMessage({ id, error: { message: error?.message || String(error) } });
    }
  }

  process.parentPort.once("message", (event) => {
    port = event.ports[0];
    port.on("message", (msgEvent) => {
      const message = msgEvent.data;
      if (message.method === "ping") {
        dispatch(message);
        return;
      }
      queue = queue.then(() => dispatch(message));
    });
    port.start();
  });
}

if (process.parentPort) {
  startWorker();
}

module.exports = { createCohereOnnxRunner };
