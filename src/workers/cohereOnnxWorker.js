const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { unwrapCohereOnnxManifest } = require("../../model-registry/lib/cohereOnnxManifest.cjs");
const {
  computeFeatures,
  splitLongAudio,
  createTokenDecoder,
  resolvePromptIds,
  argmax,
} = require("./cohereOnnxPipeline");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const DEFAULT_DECODER_LAYERS = 4;
const DEFAULT_SELF_KV_HEADS = 4;
const DEFAULT_HEAD_DIM = 128;
const SELF_CACHE_KEY_RE = /^input\.cache\.self_attention_cache\.layers\.(\d+)\.keys$/;

const intraOpNumThreads = Math.min(4, Math.max(2, Math.floor((os.cpus()?.length || 4) / 2)));

const { normalizeOnnxProvider } = require("../helpers/onnxSpawnEnv");
const { createDirectMlSession } = require("./cohereDirectMlSession");

// Explicit EP lists without CPU fallback for GPU providers: if CUDA or DirectML
// fails to initialize, ORT throws so CohereOnnxServer records the failure and
// respawns on CPU cleanly instead of misreporting GPU acceleration.
function buildSessionOptions(provider, manifest) {
  const ep = normalizeOnnxProvider(provider);
  const graphOptimizationLevel = isNanoModel(manifest) ? "all" : "basic";
  if (ep === "cuda") {
    return {
      executionProviders: [{ name: "cuda", deviceId: 0 }],
      executionMode: "sequential",
      intraOpNumThreads,
      graphOptimizationLevel,
    };
  }
  if (ep === "dml") {
    return {
      executionProviders: [{ name: "dml", deviceId: 0 }],
      enableMemPattern: false,
      executionMode: "sequential",
      intraOpNumThreads,
      graphOptimizationLevel,
    };
  }
  return {
    executionProviders: ["cpu"],
    intraOpNumThreads,
    executionMode: "sequential",
    graphOptimizationLevel,
  };
}

function toPositiveInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function resolveSelfAttentionCacheSpec(decoderSession, manifest) {
  let maxLayer = -1;
  let selfKvHeads = null;
  let headDim = null;

  if (Array.isArray(decoderSession?.inputMetadata)) {
    for (const meta of decoderSession.inputMetadata) {
      const match = typeof meta?.name === "string" && SELF_CACHE_KEY_RE.exec(meta.name);
      if (!match) continue;
      maxLayer = Math.max(maxLayer, Number(match[1]));
      if (selfKvHeads === null) selfKvHeads = toPositiveInt(meta.shape?.[1]);
      if (headDim === null) headDim = toPositiveInt(meta.shape?.[3]);
    }
  }
  if (maxLayer < 0 && Array.isArray(decoderSession?.inputNames)) {
    for (const name of decoderSession.inputNames) {
      const match = typeof name === "string" && SELF_CACHE_KEY_RE.exec(name);
      if (match) maxLayer = Math.max(maxLayer, Number(match[1]));
    }
  }

  const decoderCfg = manifest?.decoder_config;
  return {
    numDecoderLayers:
      maxLayer >= 0
        ? maxLayer + 1
        : (toPositiveInt(decoderCfg?.num_hidden_layers) ?? DEFAULT_DECODER_LAYERS),
    selfKvHeads:
      selfKvHeads ?? toPositiveInt(decoderCfg?.num_key_value_heads) ?? DEFAULT_SELF_KV_HEADS,
    headDim: headDim ?? toPositiveInt(decoderCfg?.head_dim) ?? DEFAULT_HEAD_DIM,
  };
}

function isNanoModel(manifest) {
  if (typeof manifest?.source?.repository === "string") {
    return manifest.source.repository === "CohereLabs/cohere-transcribe-2.0-nano";
  }
  const layers = toPositiveInt(manifest?.decoder_config?.num_hidden_layers);
  return layers === null ? true : layers <= DEFAULT_DECODER_LAYERS;
}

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
  let loadedProvider = "cpu";
  let frontendFloat32 = null;
  let manifest = null;
  let decodeTokens = null;
  let cacheSpec = null;

  async function unload() {
    const sessions = [encoderSession, cacheInitSession, decoderSession];
    encoderSession = null;
    cacheInitSession = null;
    decoderSession = null;
    loadedModelDir = null;
    loadedProvider = "cpu";
    frontendFloat32 = null;
    manifest = null;
    decodeTokens = null;
    cacheSpec = null;
    for (const session of sessions) {
      if (session) await session.release().catch(() => {});
    }
    return { ok: true };
  }

  async function load({ modelDir, provider = "cpu" }) {
    const nextProvider = normalizeOnnxProvider(provider);
    if (
      encoderSession &&
      cacheInitSession &&
      decoderSession &&
      loadedModelDir === modelDir &&
      loadedProvider === nextProvider
    ) {
      return { ok: true, provider: loadedProvider, numDecoderLayers: cacheSpec?.numDecoderLayers };
    }
    await unload();
    const ort = getOrt();

    const [manifestText, frontendBuf, tokenizerText] = await Promise.all([
      fsp.readFile(path.join(modelDir, "manifest.json"), "utf8"),
      fsp.readFile(path.join(modelDir, "frontend.f32")),
      fsp.readFile(path.join(modelDir, "tokenizer.json"), "utf8"),
    ]);
    const nextManifest = unwrapCohereOnnxManifest(JSON.parse(manifestText));
    const nextFrontend = new Float32Array(
      frontendBuf.buffer,
      frontendBuf.byteOffset,
      frontendBuf.byteLength / 4
    );
    const nextDecoderFn = createTokenDecoder(JSON.parse(tokenizerText));

    // Upstream CPU benchmarks favor full graph optimization for Nano and basic
    // optimization for the 48-layer 2B encoder; disabling the CPU arena on encoder
    // and cache_init keeps peak RSS down while preserving arena speed for decoding.
    const baseSessionOptions = buildSessionOptions(nextProvider, nextManifest);
    const encInitOptions =
      nextProvider === "cpu"
        ? { ...baseSessionOptions, enableCpuMemArena: false }
        : baseSessionOptions;
    const decOptions =
      nextProvider === "cpu"
        ? { ...baseSessionOptions, enableCpuMemArena: true }
        : baseSessionOptions;

    const createSession = (stage, options) => {
      const file = path.join(modelDir, stage, "model.onnx");
      if (nextProvider !== "dml") return ort.InferenceSession.create(file, options);
      return createDirectMlSession(
        ort,
        file,
        options,
        nextManifest.files?.[`${stage}/model.onnx`]?.sha256
      );
    };

    const settled = await Promise.allSettled([
      createSession("encoder", encInitOptions),
      createSession("cache_init", encInitOptions),
      createSession("decoder", decOptions),
    ]);
    const rejected = settled.find((item) => item.status === "rejected");
    if (rejected) {
      await Promise.all(
        settled.map((item) =>
          item.status === "fulfilled" && item.value ? item.value.release().catch(() => {}) : null
        )
      );
      throw rejected.reason;
    }
    const [enc, init, dec] = settled.map((item) => item.value);

    encoderSession = enc;
    cacheInitSession = init;
    decoderSession = dec;
    loadedModelDir = modelDir;
    loadedProvider = nextProvider;
    frontendFloat32 = nextFrontend;
    manifest = nextManifest;
    decodeTokens = nextDecoderFn;
    cacheSpec = resolveSelfAttentionCacheSpec(dec, nextManifest);

    // Prime ORT's threadpool/GEMM kernels (2 full 8x-subsampled encoder frames +
    // 2 prompt steps so step 2 exercises non-empty KV cache) off the dictation path.
    try {
      const warmSamples = new Float32Array((nextManifest.hop_size || 160) * 16);
      const warmPrompt = resolvePromptIds(nextManifest, "auto", "clean").slice(0, 2);
      await transcribeChunk(ort, warmSamples, warmPrompt, 0);
    } catch (error) {
      console.error(`Cohere ONNX warm-up failed: ${error?.message || error}`);
    }
    return { ok: true, provider: loadedProvider, numDecoderLayers: cacheSpec.numDecoderLayers };
  }

  async function transcribeChunk(ort, samples, promptIds, maxDecodeSteps) {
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

      const { numDecoderLayers, selfKvHeads, headDim } = cacheSpec;
      selfFeeds = {};
      for (let l = 0; l < numDecoderLayers; l++) {
        selfFeeds[`input.cache.self_attention_cache.layers.${l}.keys`] = new ort.Tensor(
          "float32",
          new Float32Array(0),
          [1, selfKvHeads, 0, headDim]
        );
        selfFeeds[`input.cache.self_attention_cache.layers.${l}.values`] = new ort.Tensor(
          "float32",
          new Float32Array(0),
          [1, selfKvHeads, 0, headDim]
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
          for (let l = 0; l < numDecoderLayers; l++) {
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

      const maxGen =
        typeof maxDecodeSteps === "number"
          ? maxDecodeSteps
          : Math.max(0, manifest.max_length - promptIds.length);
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
    return { text: joinTranscriptSegments(parts) };
  }

  function isLoaded() {
    return Boolean(encoderSession && cacheInitSession && decoderSession);
  }

  function getProvider() {
    return loadedProvider;
  }

  return { load, transcribe, unload, isLoaded, getProvider };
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
    ping: () => ({ ok: true, loaded: runner.isLoaded(), provider: runner.getProvider() }),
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

module.exports = {
  createCohereOnnxRunner,
  buildSessionOptions,
  resolveSelfAttentionCacheSpec,
};
