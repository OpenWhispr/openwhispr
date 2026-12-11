const fs = require("fs");
const os = require("os");
const path = require("path");

let logStream = null;

function openLog() {
  const logPath = process.env.OPENWHISPR_ONNX_WORKER_LOG;
  if (!logPath) return;
  try {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logStream = fs.createWriteStream(logPath, { flags: "a" });
  } catch {
    logStream = null;
  }
}

openLog();

const { computeFbank, FBANK_SAMPLE_RATE, FBANK_NUM_MELS } = require("./speakerFbank");
const { normalizeOnnxProvider } = require("../helpers/onnxSpawnEnv");

const SPEAKER_MAX_SAMPLES = FBANK_SAMPLE_RATE * 8;
const SPEAKER_GPU_FIXED_FRAMES = 800;
// Keep CAM++ GPU batch workspace compact so co-resident ASR models (e.g. Cohere
// 2B on 8 GB GPUs) do not trigger cuDNN AveragePool / CUDA 719 OOM failures.
const SPEAKER_GPU_BATCH_SIZE = 8;
const SEGMENTATION_WINDOW_SAMPLES = FBANK_SAMPLE_RATE * 10;

const TEXT_EMBED_MAX_TOKENS = 256;
const TEXT_EMBED_DIM = 384;

const intraOpNumThreads = Math.min(4, Math.max(2, Math.floor((os.cpus()?.length || 4) / 2)));
const defaultProvider = normalizeOnnxProvider(process.env.OPENWHISPR_ONNX_PROVIDER);

let port = null;
let ort = null;
let speakerSession = null;
let speakerInputName = null;
let speakerModelPath = null;
let speakerProvider = "cpu";
let segmentationSession = null;
let segmentationInputName = null;
let segmentationOutputName = null;
let segmentationProvider = "cpu";
let textSession = null;
let textTokenizer = null;
// One queue per session, keyed by method prefix ("text.", "speaker.", "segmentation.").
const sessionQueues = {
  text: Promise.resolve(),
  speaker: Promise.resolve(),
  segmentation: Promise.resolve(),
};

function log(level, message, extra) {
  if (!logStream) return;
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    pid: process.pid,
    message,
    ...(extra || {}),
  });
  try {
    logStream.write(line + "\n");
  } catch {
    // Best-effort logging; never throw from log path.
  }
}

function loadOrt() {
  if (ort) return;
  ort = require("onnxruntime-node");
  log("info", "ort loaded");
}

const SESSION_OPTIONS = {
  executionProviders: ["cpu"],
  intraOpNumThreads,
  executionMode: "sequential",
};

async function createAcceleratedSession(modelPath, requestedProvider) {
  const provider = normalizeOnnxProvider(requestedProvider || defaultProvider);
  if (provider === "cuda" || provider === "dml") {
    try {
      const ep = provider === "cuda" ? { name: "cuda", deviceId: 0 } : { name: "dml", deviceId: 0 };
      const opts = {
        executionProviders: [ep],
        executionMode: "sequential",
        intraOpNumThreads,
        ...(provider === "dml" ? { enableMemPattern: false } : {}),
      };
      const session = await ort.InferenceSession.create(modelPath, opts);
      return { session, provider };
    } catch (err) {
      log("warn", "gpu session init failed; falling back to cpu", {
        provider,
        modelPath,
        error: err?.message || String(err),
      });
    }
  }
  const session = await ort.InferenceSession.create(modelPath, SESSION_OPTIONS);
  return { session, provider: "cpu" };
}

function l2Normalize(vec) {
  let sumSq = 0;
  for (let i = 0; i < vec.length; i++) {
    sumSq += vec[i] * vec[i];
  }
  const norm = Math.sqrt(sumSq);
  if (!(norm > 0 && Number.isFinite(norm))) {
    return null;
  }
  for (let i = 0; i < vec.length; i++) {
    vec[i] /= norm;
  }
  return vec;
}

async function speakerLoad({ modelPath, provider }) {
  if (speakerSession) return { ok: true, provider: speakerProvider };
  loadOrt();
  const created = await createAcceleratedSession(modelPath, provider);
  speakerSession = created.session;
  speakerProvider = created.provider;
  speakerModelPath = modelPath;
  speakerInputName = speakerSession.inputNames[0];
  log("info", "speaker session loaded", { modelPath, provider: speakerProvider });
  return { ok: true, provider: speakerProvider };
}

function wrapTileFbank(features, numFrames, targetFrames = SPEAKER_GPU_FIXED_FRAMES) {
  if (numFrames === targetFrames) return features;
  if (numFrames > targetFrames) {
    const offset = (numFrames - targetFrames) * FBANK_NUM_MELS;
    return features.subarray(offset, offset + targetFrames * FBANK_NUM_MELS);
  }
  const out = new Float32Array(targetFrames * FBANK_NUM_MELS);
  let written = 0;
  while (written < targetFrames) {
    const chunk = Math.min(numFrames, targetFrames - written);
    out.set(features.subarray(0, chunk * FBANK_NUM_MELS), written * FBANK_NUM_MELS);
    written += chunk;
  }
  return out;
}

function computeClipFbank(samplesBuffer) {
  const allSamples = new Float32Array(samplesBuffer);
  const samples =
    allSamples.length > SPEAKER_MAX_SAMPLES
      ? allSamples.subarray(allSamples.length - SPEAKER_MAX_SAMPLES)
      : allSamples;
  return computeFbank(samples);
}

async function extractOneSpeakerEmbedding(samplesBuffer) {
  const fbank = computeClipFbank(samplesBuffer);
  if (!fbank) return null;

  // ORT's CUDA/DirectML Conv nodes cache only a single input shape. Keeping GPU
  // CAM++ at a constant [1, 800, 80] shape avoids ~250 ms cuDNN algorithm
  // re-search stalls on every variable-length speech turn while preserving
  // temporal statistics (mean/std) via forward wrap-tiling.
  const useFixedGpuShape = speakerProvider !== "cpu";
  const numFrames = useFixedGpuShape ? SPEAKER_GPU_FIXED_FRAMES : fbank.numFrames;
  const featureData = useFixedGpuShape
    ? wrapTileFbank(fbank.features, fbank.numFrames, SPEAKER_GPU_FIXED_FRAMES)
    : fbank.features;

  const inputTensor = new ort.Tensor("float32", featureData, [1, numFrames, FBANK_NUM_MELS]);
  let results = null;
  try {
    results = await speakerSession.run({ [speakerInputName]: inputTensor });
    const output = results[Object.keys(results)[0]];
    const data = l2Normalize(new Float32Array(output.data));
    return data?.buffer ?? null;
  } finally {
    inputTensor.dispose?.();
    if (results) {
      for (const tensor of Object.values(results)) {
        tensor?.dispose?.();
      }
    }
  }
}

async function speakerExtract({ samplesBuffer }) {
  if (!speakerSession) throw new Error("speaker session not loaded");
  const embeddingBuffer = await extractOneSpeakerEmbedding(samplesBuffer);
  return { embeddingBuffer };
}

async function speakerExtractBatch({ samplesBuffers = [] }) {
  if (!speakerSession) throw new Error("speaker session not loaded");
  const embeddingBuffers = new Array(samplesBuffers.length).fill(null);

  if (speakerProvider !== "cpu" && samplesBuffers.length > 1) {
    const prepared = [];
    for (let i = 0; i < samplesBuffers.length; i += 1) {
      const buf = samplesBuffers[i];
      if (!buf) continue;
      const fbank = computeClipFbank(buf);
      if (!fbank) continue;
      prepared.push({
        index: i,
        tiled: wrapTileFbank(fbank.features, fbank.numFrames, SPEAKER_GPU_FIXED_FRAMES),
      });
    }

    if (prepared.length === 0) return { embeddingBuffers };

    try {
      const stride = SPEAKER_GPU_FIXED_FRAMES * FBANK_NUM_MELS;
      const batchTensorData = new Float32Array(SPEAKER_GPU_BATCH_SIZE * stride);
      for (let start = 0; start < prepared.length; start += SPEAKER_GPU_BATCH_SIZE) {
        const slice = prepared.slice(start, start + SPEAKER_GPU_BATCH_SIZE);
        for (let b = 0; b < slice.length; b += 1) {
          batchTensorData.set(slice[b].tiled, b * stride);
        }
        // Pad trailing slots in the final chunk with the last valid clip so the
        // GPU batch shape [SPEAKER_GPU_BATCH_SIZE, 800, 80] stays constant.
        const padSrc = slice[slice.length - 1].tiled;
        for (let b = slice.length; b < SPEAKER_GPU_BATCH_SIZE; b += 1) {
          batchTensorData.set(padSrc, b * stride);
        }
        const inputTensor = new ort.Tensor("float32", batchTensorData, [
          SPEAKER_GPU_BATCH_SIZE,
          SPEAKER_GPU_FIXED_FRAMES,
          FBANK_NUM_MELS,
        ]);
        let results;
        try {
          results = await speakerSession.run({ [speakerInputName]: inputTensor });
          const output = results[Object.keys(results)[0]];
          const embDim =
            output.dims?.[1] || Math.floor(output.data.length / SPEAKER_GPU_BATCH_SIZE);
          for (let b = 0; b < slice.length; b += 1) {
            const embedding = l2Normalize(
              new Float32Array(output.data.subarray(b * embDim, (b + 1) * embDim))
            );
            embeddingBuffers[slice[b].index] = embedding?.buffer ?? null;
          }
        } finally {
          inputTensor.dispose?.();
          for (const tensor of Object.values(results ?? {})) tensor?.dispose?.();
        }
      }
      return { embeddingBuffers };
    } catch (err) {
      const errMsg = err?.message || String(err);
      log("warn", "gpu batched speaker extraction failed; falling back to per-clip", {
        provider: speakerProvider,
        error: errMsg,
      });
      // A CUDA/cuDNN launch or OOM failure leaves the GPU session poisoned; reload
      // cleanly on CPU before running per-clip extraction so diarization finishes
      // without cascading GPU errors.
      if (/CUDA failure|CUDNN|out of memory|DML/i.test(errMsg) && speakerModelPath) {
        const failedSession = speakerSession;
        const reloadPath = speakerModelPath;
        speakerSession = null;
        speakerInputName = null;
        speakerProvider = "cpu";
        try {
          if (failedSession) await failedSession.release();
        } catch {
          // Ignore cleanup errors on a poisoned CUDA context.
        }
        await speakerLoad({ modelPath: reloadPath, provider: "cpu" });
      }
    }
  }

  for (let i = 0; i < samplesBuffers.length; i += 1) {
    const buf = samplesBuffers[i];
    embeddingBuffers[i] = buf ? await extractOneSpeakerEmbedding(buf) : null;
  }
  return { embeddingBuffers };
}

// Unloads clear the session before releasing it, so a release that throws can't leave ping
// reporting a loaded session and keep releaseIfIdle from ever exiting the worker.
async function speakerUnload() {
  const session = speakerSession;
  speakerSession = null;
  speakerInputName = null;
  speakerModelPath = null;
  speakerProvider = "cpu";
  if (session) await session.release();
  log("info", "speaker session unloaded");
  return { ok: true };
}

async function segmentationLoad({ modelPath, provider }) {
  if (segmentationSession) return { ok: true, provider: segmentationProvider };
  loadOrt();
  const created = await createAcceleratedSession(modelPath, provider);
  segmentationSession = created.session;
  segmentationProvider = created.provider;
  segmentationInputName = segmentationSession.inputNames[0];
  segmentationOutputName = segmentationSession.outputNames[0];
  log("info", "segmentation session loaded", { modelPath, provider: segmentationProvider });
  return { ok: true, provider: segmentationProvider };
}

async function segmentationRun({ samplesBuffer }) {
  if (!segmentationSession) throw new Error("segmentation session not loaded");
  const incoming = new Float32Array(samplesBuffer);
  let input = incoming;
  if (incoming.length !== SEGMENTATION_WINDOW_SAMPLES) {
    input = new Float32Array(SEGMENTATION_WINDOW_SAMPLES);
    input.set(
      incoming.length > SEGMENTATION_WINDOW_SAMPLES
        ? incoming.subarray(incoming.length - SEGMENTATION_WINDOW_SAMPLES)
        : incoming
    );
  }
  const feeds = {
    [segmentationInputName]: new ort.Tensor("float32", input, [1, 1, SEGMENTATION_WINDOW_SAMPLES]),
  };
  const results = await segmentationSession.run(feeds);
  const output = results[segmentationOutputName] || results[Object.keys(results)[0]];
  const logits = new Float32Array(output.data);
  const dims = Array.from(output.dims);
  return {
    logitsBuffer: logits.buffer,
    dims,
    numFrames: dims[1] || 0,
    numClasses: dims[2] || 7,
    provider: segmentationProvider,
  };
}

async function segmentationRunBatch({
  batchBuffer,
  samplesBuffers,
  batchSize,
  numSamples = SEGMENTATION_WINDOW_SAMPLES,
}) {
  if (!segmentationSession) throw new Error("segmentation session not loaded");
  const resolvedBatchSize =
    Number.isInteger(batchSize) && batchSize >= 1
      ? batchSize
      : Array.isArray(samplesBuffers)
        ? samplesBuffers.length
        : 0;
  if (resolvedBatchSize < 1) {
    throw new Error(`Invalid segmentation batchSize: ${batchSize}`);
  }
  const expected = resolvedBatchSize * numSamples;
  let input;
  if (batchBuffer) {
    input = new Float32Array(batchBuffer);
  } else if (Array.isArray(samplesBuffers)) {
    input = new Float32Array(expected);
    for (let i = 0; i < resolvedBatchSize; i += 1) {
      const win = samplesBuffers[i] ? new Float32Array(samplesBuffers[i]) : null;
      if (win) {
        input.set(
          win.length > numSamples ? win.subarray(win.length - numSamples) : win,
          i * numSamples
        );
      }
    }
  } else {
    input = new Float32Array(0);
  }
  if (input.length !== expected) {
    throw new Error(
      `Segmentation batch length mismatch: got ${input.length}, expected ${expected}`
    );
  }
  const feeds = {
    [segmentationInputName]: new ort.Tensor("float32", input, [resolvedBatchSize, 1, numSamples]),
  };
  const results = await segmentationSession.run(feeds);
  const output = results[segmentationOutputName] || results[Object.keys(results)[0]];
  const logits = new Float32Array(output.data);
  const dims = Array.from(output.dims);
  return {
    logitsBuffer: logits.buffer,
    dims,
    numFrames: dims[1] || 0,
    numClasses: dims[2] || 7,
    provider: segmentationProvider,
  };
}

async function segmentationUnload() {
  const session = segmentationSession;
  segmentationSession = null;
  segmentationInputName = null;
  segmentationOutputName = null;
  segmentationProvider = "cpu";
  if (session) await session.release();
  log("info", "segmentation session unloaded");
  return { ok: true };
}

function buildTextTokenizer(tokenizerData) {
  const tokenToId = new Map();
  for (const [token, id] of Object.entries(tokenizerData.model.vocab)) {
    tokenToId.set(token, id);
  }
  return {
    tokenToId,
    clsId: tokenToId.get("[CLS]") ?? 101,
    sepId: tokenToId.get("[SEP]") ?? 102,
    unkId: tokenToId.get("[UNK]") ?? 100,
  };
}

function tokenizeText(text) {
  const { tokenToId, clsId, sepId, unkId } = textTokenizer;
  const words = text.toLowerCase().match(/[a-z0-9]+|[^\s\w]/g) || [];
  const tokenIds = [clsId];

  for (const word of words) {
    if (tokenIds.length >= TEXT_EMBED_MAX_TOKENS - 1) break;

    if (tokenToId.has(word)) {
      tokenIds.push(tokenToId.get(word));
      continue;
    }

    let start = 0;
    while (start < word.length) {
      if (tokenIds.length >= TEXT_EMBED_MAX_TOKENS - 1) break;
      let end = word.length;
      let matched = false;
      while (end > start) {
        const subword = start === 0 ? word.slice(start, end) : `##${word.slice(start, end)}`;
        if (tokenToId.has(subword)) {
          tokenIds.push(tokenToId.get(subword));
          start = end;
          matched = true;
          break;
        }
        end--;
      }
      if (!matched) {
        tokenIds.push(unkId);
        start++;
      }
    }
  }

  tokenIds.push(sepId);

  const length = tokenIds.length;
  const inputIds = new BigInt64Array(length);
  const attentionMask = new BigInt64Array(length);
  const tokenTypeIds = new BigInt64Array(length);
  for (let i = 0; i < length; i++) {
    inputIds[i] = BigInt(tokenIds[i]);
    attentionMask[i] = 1n;
    tokenTypeIds[i] = 0n;
  }
  return { inputIds, attentionMask, tokenTypeIds, length };
}

function meanPoolAndNormalize(data, tokenCount, dim) {
  const embedding = new Float32Array(dim);
  for (let t = 0; t < tokenCount; t++) {
    const offset = t * dim;
    for (let d = 0; d < dim; d++) {
      embedding[d] += data[offset + d];
    }
  }
  for (let d = 0; d < dim; d++) {
    embedding[d] /= tokenCount;
  }

  let norm = 0;
  for (let d = 0; d < dim; d++) {
    norm += embedding[d] * embedding[d];
  }
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let d = 0; d < dim; d++) {
      embedding[d] /= norm;
    }
  }
  return embedding;
}

async function textLoad({ modelDir }) {
  if (textSession && textTokenizer) return { ok: true };
  loadOrt();

  const tokenizerData = JSON.parse(fs.readFileSync(path.join(modelDir, "tokenizer.json"), "utf-8"));
  const tokenizer = buildTextTokenizer(tokenizerData);

  textSession = await ort.InferenceSession.create(
    path.join(modelDir, "model.onnx"),
    SESSION_OPTIONS
  );
  textTokenizer = tokenizer;
  log("info", "text session loaded", { modelDir });
  return { ok: true };
}

async function textEmbed({ text }) {
  if (!textSession) throw new Error("text session not loaded");

  const { inputIds, attentionMask, tokenTypeIds, length } = tokenizeText(text);
  const feeds = {
    input_ids: new ort.Tensor("int64", inputIds, [1, length]),
    attention_mask: new ort.Tensor("int64", attentionMask, [1, length]),
    token_type_ids: new ort.Tensor("int64", tokenTypeIds, [1, length]),
  };
  let results = null;
  try {
    results = await textSession.run(feeds);
    const output = results.last_hidden_state ?? results.output_0;
    const embedding = meanPoolAndNormalize(output.data, length, TEXT_EMBED_DIM);
    return { embeddingBuffer: embedding.buffer };
  } finally {
    for (const tensor of Object.values(feeds)) {
      tensor?.dispose?.();
    }
    if (results) {
      for (const tensor of Object.values(results)) {
        tensor?.dispose?.();
      }
    }
  }
}

async function textUnload() {
  const session = textSession;
  textSession = null;
  textTokenizer = null;
  if (session) await session.release();
  log("info", "text session unloaded");
  return { ok: true };
}

const handlers = {
  ping: () => ({
    ok: true,
    providers: { speaker: speakerProvider, segmentation: segmentationProvider },
    sessions: {
      speaker: !!speakerSession,
      segmentation: !!segmentationSession,
      text: !!textSession,
    },
  }),
  "speaker.load": speakerLoad,
  "speaker.extract": speakerExtract,
  "speaker.extractBatch": speakerExtractBatch,
  "speaker.unload": speakerUnload,
  "segmentation.load": segmentationLoad,
  "segmentation.run": segmentationRun,
  "segmentation.runBatch": segmentationRunBatch,
  "segmentation.unload": segmentationUnload,
  "text.load": textLoad,
  "text.embed": textEmbed,
  "text.unload": textUnload,
  shutdown: () => {
    log("info", "shutdown requested");
    setImmediate(() => process.exit(0));
    return { ok: true };
  },
};

async function dispatch({ id, method, payload }) {
  const handler = handlers[method];
  if (!handler) {
    return { reply: { id, error: { message: `unknown method: ${method}` } }, transferList: [] };
  }
  try {
    let result;
    const queueKey = method.split(".")[0];
    if (Object.hasOwn(sessionQueues, queueKey)) {
      // Message callbacks overlap; never release a session during native inference.
      const operation = sessionQueues[queueKey].then(() => handler(payload || {}));
      sessionQueues[queueKey] = operation.catch(() => {});
      result = await operation;
    } else {
      result = await handler(payload || {});
    }
    // MessagePortMain transfers only ports, not ArrayBuffers — clone the result buffers instead.
    return { reply: { id, result }, transferList: [] };
  } catch (err) {
    log("error", "handler threw", { method, error: err?.message, stack: err?.stack });
    return { reply: { id, error: { message: err?.message || String(err) } }, transferList: [] };
  }
}

process.on("uncaughtException", (err) => {
  log("fatal", "uncaughtException", { error: err?.message, stack: err?.stack });
  process.stderr.write(`onnx worker uncaughtException: ${err?.stack || err?.message}\n`);
  process.exit(1);
});
process.on("unhandledRejection", (err) => {
  log("fatal", "unhandledRejection", { error: err?.message, stack: err?.stack });
  process.stderr.write(`onnx worker unhandledRejection: ${err?.stack || err?.message}\n`);
  process.exit(1);
});

if (!process.parentPort) {
  process.stderr.write("onnx worker: process.parentPort is undefined\n");
  process.exit(1);
}

process.parentPort.once("message", ({ data, ports }) => {
  if (data === "init" && ports?.length) {
    port = ports[0];
    port.on("message", async (event) => {
      const message = event.data;
      const { reply, transferList } = await dispatch(message);
      port.postMessage(reply, transferList);
    });
    port.start();
    log("info", "worker ready", { defaultProvider });
  }
});
