const fs = require("fs");
const debugLogger = require("./debugLogger");
const { computeChunkStats } = require("./meetingMicGate");
const { extractPcm16Mono16kWavData } = require("./ffmpegUtils");
const { pcm16ToFloat32 } = require("../utils/audioUtils");

const VAD_SAMPLE_RATE = 16000;
const VAD_WINDOW_SIZE = 512;
const VAD_FRAME_MS = (VAD_WINDOW_SIZE / VAD_SAMPLE_RATE) * 1000;
const DIGITAL_SILENCE_RESET_SAMPLES = VAD_SAMPLE_RATE / 2; // 500 ms

// Aligned with parakeetServer's -80 dBFS skip floor (#3976) so quiet speech
// (-64 dBFS FLEURS/MicDrop clips at ~0.0006 RMS) reaches Silero VAD while
// digital silence skips in 0 ms without touching ONNX.
const DIGITAL_SILENCE_RMS_THRESHOLD = 0.0001;
const DEFAULT_VAD_SPEECH_THRESHOLD = 0.5;
// Two 32 ms frames (64 ms) reject ambient hum, HVAC, fan noise, breathing, and
// keystrokes while preserving short single-syllable words and quiet speech.
const DEFAULT_VAD_MIN_SPEECH_FRAMES = 2;

// Synchronous acoustic fallback aligned with localSpeechGate.js when Silero VAD
// is unavailable (Intel Mac without onnxruntime-node binding, missing model, etc.).
const ACOUSTIC_SILENCE_RMS_THRESHOLD = 0.002;
const ACOUSTIC_SPEECH_RMS_THRESHOLD = 0.003;
const ACOUSTIC_SPEECH_PEAK_THRESHOLD = 0.02;
const ACOUSTIC_STRONG_SPEECH_RMS_THRESHOLD = 0.006;

const DEFAULT_VAD_STATE_SHAPE = [2, 1, 64];
const VAD_SESSION_OPTIONS = {
  executionProviders: ["cpu"],
  executionMode: "sequential",
  graphOptimizationLevel: "all",
  interOpNumThreads: 1,
  intraOpNumThreads: 1,
};

let defaultOrtLoadFailed = false;

function defaultLoadOnnxRuntime(logger = debugLogger) {
  if (defaultOrtLoadFailed) return null;
  try {
    return require("onnxruntime-node");
  } catch (error) {
    defaultOrtLoadFailed = true;
    logger?.warn?.("onnxruntime-node unavailable — using acoustic speech gate fallback", {
      error: error.message,
      platform: process.platform,
      arch: process.arch,
    });
    return null;
  }
}

function normalizeVadShape(shape) {
  if (!Array.isArray(shape) || shape.length === 0) return DEFAULT_VAD_STATE_SHAPE;
  return shape.map((dim) => (typeof dim === "number" && dim > 0 ? dim : 1));
}

function normalizeVadStateName(name) {
  return String(name || "")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase();
}

function isVadStateTensorName(name) {
  return /^state\w*$|^(?:new_)?[hc]n?$/i.test(String(name || ""));
}

function getVadInputShape(session, name) {
  const meta = session?.inputMetadata;
  const entry = Array.isArray(meta) ? meta.find((item) => item?.name === name) : meta?.[name];
  return normalizeVadShape(entry?.dimensions || entry?.shape);
}

function matchVadStateOutputName(inputName, stateOutputs) {
  const expected = normalizeVadStateName(inputName);
  return (
    stateOutputs.find((out) => normalizeVadStateName(out) === `new${expected}`) ||
    stateOutputs.find((out) => normalizeVadStateName(out) === `${expected}n`) ||
    stateOutputs.find((out) => normalizeVadStateName(out).startsWith(expected)) ||
    stateOutputs.find((out) => normalizeVadStateName(out).endsWith(expected)) ||
    null
  );
}

function hasAcousticSpeech({ rms, peak }) {
  return (
    (rms >= ACOUSTIC_SPEECH_RMS_THRESHOLD && peak >= ACOUSTIC_SPEECH_PEAK_THRESHOLD) ||
    rms >= ACOUSTIC_STRONG_SPEECH_RMS_THRESHOLD
  );
}

function buildAcousticResult(stats) {
  if (stats.rms < ACOUSTIC_SILENCE_RMS_THRESHOLD) {
    return {
      hasSpeech: false,
      reason: "silence",
      mode: "acoustic",
      speechFrames: 0,
      totalFrames: 0,
      trailingNonSpeechFrames: 0,
      maxProb: null,
      ...stats,
    };
  }
  const hasSpeech = hasAcousticSpeech(stats);
  return {
    hasSpeech,
    reason: hasSpeech ? "speech_detected" : "insufficient_speech",
    mode: "acoustic",
    speechFrames: hasSpeech ? DEFAULT_VAD_MIN_SPEECH_FRAMES : 0,
    totalFrames: 0,
    trailingNonSpeechFrames: 0,
    maxProb: null,
    ...stats,
  };
}

/**
 * Shared single-session Silero VAD runtime for Electron main process.
 *
 * Loads `silero_vad.onnx` at most once (single-threaded sequential CPU) and
 * multiplexes lightweight per-channel LSTM streams (dictation preview, final
 * dictation speech gate, local meeting mic/system channels) over one serialized
 * queue. Supports both Silero v4 (`x/h/c`) and v5 (`input/state/sr`) graphs and
 * degrades cleanly when `onnxruntime-node` or the model file is unavailable.
 */
function createSileroVadSession({
  getVadModelPath = () => null,
  loadOnnxRuntime = null,
  fileExists = fs.existsSync,
  logger = debugLogger,
} = {}) {
  let session = null;
  let loadedModelPath = null;
  let failedModelPath = null;
  let vadAudioInputName = null;
  let vadSampleRateInputName = null;
  let vadOutputName = null;
  let vadStateInputs = [];
  let vadStateOutputs = [];
  let sessionGeneration = 0;
  let queue = Promise.resolve();

  const enqueue = (work) => {
    const result = queue.then(work, work);
    queue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  };

  const resolveVadModelPath = () => {
    const candidate = getVadModelPath?.();
    if (typeof candidate !== "string" || !candidate) return null;
    if (candidate === failedModelPath) return null;
    if (candidate === loadedModelPath && session) return candidate;
    return fileExists(candidate) ? candidate : null;
  };

  const resolveOnnxRuntime = () =>
    loadOnnxRuntime ? loadOnnxRuntime() : defaultLoadOnnxRuntime(logger);

  const ensureSession = async (modelPath, ort) => {
    if (session && loadedModelPath === modelPath) return session;
    const previous = session;
    session = null;
    loadedModelPath = null;
    if (previous && typeof previous.release === "function") {
      await previous.release().catch(() => {});
    }
    try {
      const created = await ort.InferenceSession.create(modelPath, VAD_SESSION_OPTIONS);
      const inputNames = created.inputNames || [];
      const outputNames = created.outputNames || [];
      const stateInputs = inputNames.filter(isVadStateTensorName);
      const stateOutputs = outputNames.filter(isVadStateTensorName);
      const audioInput = inputNames.find(
        (name) => !stateInputs.includes(name) && !/sr|sample.?rate/i.test(name)
      );
      if (!audioInput) {
        await created.release?.().catch(() => {});
        throw new Error("Silero VAD model missing audio input tensor");
      }
      session = created;
      loadedModelPath = modelPath;
      failedModelPath = null;
      vadStateInputs = stateInputs;
      vadStateOutputs = stateOutputs;
      vadAudioInputName = audioInput;
      vadSampleRateInputName = inputNames.find((name) => /sr|sample.?rate/i.test(name)) || null;
      vadOutputName = outputNames.find((name) => !stateOutputs.includes(name)) || outputNames[0];
      return session;
    } catch (error) {
      failedModelPath = modelPath;
      logger?.warn?.("Failed to load Silero VAD — falling back to acoustic speech gate", {
        error: error.message,
        modelPath,
      });
      return null;
    }
  };

  const initStreamStates = (activeSession, stateMap) => {
    stateMap.clear();
    for (const name of vadStateInputs) {
      const shape = getVadInputShape(activeSession, name);
      const size = shape.reduce((total, dim) => total * dim, 1);
      stateMap.set(name, new Float32Array(size));
    }
  };

  const runWindow = async (activeSession, ort, stateMap, windowSamples) => {
    const feeds = {
      [vadAudioInputName]: new ort.Tensor("float32", windowSamples, [1, windowSamples.length]),
    };
    if (vadSampleRateInputName) {
      feeds[vadSampleRateInputName] = new ort.Tensor(
        "int64",
        BigInt64Array.from([BigInt(VAD_SAMPLE_RATE)]),
        [1]
      );
    }
    for (const stateName of vadStateInputs) {
      const shape = getVadInputShape(activeSession, stateName);
      let state = stateMap.get(stateName);
      if (!state) {
        state = new Float32Array(shape.reduce((total, dim) => total * dim, 1));
        stateMap.set(stateName, state);
      }
      feeds[stateName] = new ort.Tensor("float32", state, shape);
    }

    const outputs = await activeSession.run(feeds);
    for (const inputName of vadStateInputs) {
      const outputName = matchVadStateOutputName(inputName, vadStateOutputs);
      const next = (outputName && outputs[outputName]) || outputs[inputName];
      if (next?.data) {
        stateMap.set(inputName, new Float32Array(next.data));
      }
    }
    const probTensor = (vadOutputName && outputs[vadOutputName]) || Object.values(outputs)[0];
    const value = probTensor?.data?.[0];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
  };

  const canUseVad = () => {
    const modelPath = resolveVadModelPath();
    if (!modelPath) return false;
    return resolveOnnxRuntime() !== null;
  };

  const createStream = ({
    speechThreshold = DEFAULT_VAD_SPEECH_THRESHOLD,
    minSpeechFrames = DEFAULT_VAD_MIN_SPEECH_FRAMES,
  } = {}) => {
    const stateMap = new Map();
    let audioRemainder = new Float32Array(0);
    let streamGeneration = 0;
    let boundSession = null;
    let needsStateReset = true;
    let consecutiveSilenceSamples = 0;

    const reset = () => {
      streamGeneration += 1;
      needsStateReset = true;
      consecutiveSilenceSamples = 0;
    };

    const evaluateWithVad = async (
      pcm,
      modelPath,
      ort,
      taskStreamGen,
      taskSessionGen,
      stats,
      { earlyExit = false } = {}
    ) => {
      const isStale = () =>
        taskStreamGen !== streamGeneration || taskSessionGen !== sessionGeneration;

      if (isStale()) {
        return {
          hasSpeech: false,
          reason: "stale",
          mode: "silero-vad",
          speechFrames: 0,
          totalFrames: 0,
          trailingNonSpeechFrames: 0,
          maxProb: 0,
          ...stats,
        };
      }

      const activeSession = await ensureSession(modelPath, ort);
      if (isStale()) {
        return {
          hasSpeech: false,
          reason: "stale",
          mode: "silero-vad",
          speechFrames: 0,
          totalFrames: 0,
          trailingNonSpeechFrames: 0,
          maxProb: 0,
          ...stats,
        };
      }
      if (!activeSession) {
        return buildAcousticResult(stats);
      }

      if (needsStateReset || boundSession !== activeSession) {
        initStreamStates(activeSession, stateMap);
        audioRemainder = new Float32Array(0);
        boundSession = activeSession;
        needsStateReset = false;
      }

      const incoming = pcm16ToFloat32(pcm);
      let combined = incoming;
      if (audioRemainder.length > 0) {
        combined = new Float32Array(audioRemainder.length + incoming.length);
        combined.set(audioRemainder, 0);
        combined.set(incoming, audioRemainder.length);
      }

      const totalWindows = Math.floor(combined.length / VAD_WINDOW_SIZE);
      if (totalWindows === 0) {
        audioRemainder = new Float32Array(combined);
        return {
          hasSpeech: false,
          reason: "insufficient_audio",
          mode: "silero-vad",
          speechFrames: 0,
          totalFrames: 0,
          trailingNonSpeechFrames: 0,
          maxProb: 0,
          ...stats,
        };
      }

      let maxProb = 0;
      let speechFrames = 0;
      let trailingNonSpeechFrames = 0;
      let evaluatedFrames = 0;
      let exitedEarly = false;

      try {
        for (let i = 0; i < totalWindows; i += 1) {
          if (isStale()) {
            return {
              hasSpeech: false,
              reason: "stale",
              mode: "silero-vad",
              speechFrames: 0,
              totalFrames: 0,
              trailingNonSpeechFrames: 0,
              maxProb: 0,
              ...stats,
            };
          }
          const offset = i * VAD_WINDOW_SIZE;
          const prob = await runWindow(
            activeSession,
            ort,
            stateMap,
            combined.subarray(offset, offset + VAD_WINDOW_SIZE)
          );
          evaluatedFrames += 1;
          if (prob > maxProb) maxProb = prob;
          if (prob >= speechThreshold) {
            speechFrames += 1;
            trailingNonSpeechFrames = 0;
            if (earlyExit && speechFrames >= minSpeechFrames) {
              exitedEarly = true;
              break;
            }
          } else {
            trailingNonSpeechFrames += 1;
          }
        }
      } catch (error) {
        needsStateReset = true;
        logger?.warn?.("Silero VAD inference failed — falling back to acoustic speech gate", {
          error: error.message,
        });
        return buildAcousticResult(stats);
      }

      if (isStale()) {
        return {
          hasSpeech: false,
          reason: "stale",
          mode: "silero-vad",
          speechFrames: 0,
          totalFrames: 0,
          trailingNonSpeechFrames: 0,
          maxProb: 0,
          ...stats,
        };
      }

      if (exitedEarly) {
        // Tail frames were intentionally skipped for latency; reset before next call.
        needsStateReset = true;
        audioRemainder = new Float32Array(0);
      } else {
        const consumedSamples = totalWindows * VAD_WINDOW_SIZE;
        audioRemainder =
          consumedSamples < combined.length
            ? new Float32Array(combined.subarray(consumedSamples))
            : new Float32Array(0);
      }

      const hasSpeech = speechFrames >= minSpeechFrames;
      return {
        hasSpeech,
        reason: hasSpeech ? "speech_detected" : "no_speech",
        mode: "silero-vad",
        speechFrames,
        totalFrames: evaluatedFrames,
        trailingNonSpeechFrames,
        maxProb,
        ...stats,
      };
    };

    const evaluateChunk = (pcm, options = {}) => {
      const stats = computeChunkStats(pcm);
      if (!stats.sampleCount || stats.rms < DIGITAL_SILENCE_RMS_THRESHOLD) {
        consecutiveSilenceSamples += stats.sampleCount;
        // Only reset LSTM memory after sustained digital silence (>= 500 ms) so
        // brief inter-syllable dips in ultra-quiet (-66 dBFS) speech keep context.
        if (consecutiveSilenceSamples >= DIGITAL_SILENCE_RESET_SAMPLES) {
          needsStateReset = true;
        }
        return {
          hasSpeech: false,
          reason: "silence",
          mode: "rms",
          speechFrames: 0,
          totalFrames: 0,
          trailingNonSpeechFrames: 0,
          maxProb: 0,
          ...stats,
        };
      }
      consecutiveSilenceSamples = 0;

      const modelPath = resolveVadModelPath();
      const ort = modelPath ? resolveOnnxRuntime() : null;
      if (!modelPath || !ort) {
        return buildAcousticResult(stats);
      }

      const taskStreamGen = streamGeneration;
      const taskSessionGen = sessionGeneration;
      return enqueue(() =>
        evaluateWithVad(pcm, modelPath, ort, taskStreamGen, taskSessionGen, stats, options)
      );
    };

    return {
      evaluateChunk,
      reset,
    };
  };

  // One-shot early-exit Silero VAD check for 16 kHz mono PCM16 WAV buffers
  // (e.g. final local dictation recordings). Fails open when VAD is unavailable
  // or when the input is not a 16 kHz PCM16 WAV (such as WebM fallback blobs).
  const hasSpeechInWav = (wavBuffer, options = {}) => {
    if (!canUseVad()) {
      return { hasSpeech: true, reason: "vad_unavailable", mode: "unavailable" };
    }
    const pcm = extractPcm16Mono16kWavData(wavBuffer);
    if (!pcm || pcm.length < VAD_WINDOW_SIZE * 2) {
      return { hasSpeech: true, reason: "unsupported_format", mode: "unavailable" };
    }
    const oneShot = createStream(options);
    const result = oneShot.evaluateChunk(pcm, { earlyExit: true });
    if (typeof result?.then !== "function") {
      return result.mode === "acoustic"
        ? { ...result, hasSpeech: true, reason: "vad_unavailable", mode: "unavailable" }
        : result;
    }
    return result.then((resolved) =>
      resolved.mode === "acoustic"
        ? { ...resolved, hasSpeech: true, reason: "vad_unavailable", mode: "unavailable" }
        : resolved
    );
  };

  const release = () => {
    sessionGeneration += 1;
    return enqueue(async () => {
      const current = session;
      session = null;
      loadedModelPath = null;
      if (current && typeof current.release === "function") {
        await current.release().catch(() => {});
      }
    });
  };

  return {
    canUseVad,
    createStream,
    hasSpeechInWav,
    release,
  };
}

module.exports = {
  VAD_SAMPLE_RATE,
  VAD_WINDOW_SIZE,
  VAD_FRAME_MS,
  DIGITAL_SILENCE_RMS_THRESHOLD,
  DEFAULT_VAD_SPEECH_THRESHOLD,
  DEFAULT_VAD_MIN_SPEECH_FRAMES,
  ACOUSTIC_SILENCE_RMS_THRESHOLD,
  ACOUSTIC_SPEECH_RMS_THRESHOLD,
  ACOUSTIC_SPEECH_PEAK_THRESHOLD,
  ACOUSTIC_STRONG_SPEECH_RMS_THRESHOLD,
  hasAcousticSpeech,
  createSileroVadSession,
};
