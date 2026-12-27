// Utility process for local voice conversation: Supertonic TTS and Silero VAD on
// ONNX Runtime. Native aborts (e.g. an unsupported ORT provider) stay confined here.
const fs = require("fs");
const path = require("path");
const {
  createTurnEndpointer,
  createSampleRing,
  withPreRoll,
} = require("../helpers/voiceTurnEndpointer");
const { createSileroVad } = require("./sileroVad");
const { createSmartTurnSession } = require("./smartTurnSession");
const { createSupertonicTts } = require("./supertonicTts");
const { loadVoiceOrt } = require("./voiceOrt");
const { createPreparedSpeech } = require("./preparedSpeech");
const { trimSilence } = require("./trimSilence");
const { timeStretch } = require("./timeStretch");
const { speechProfileKey } = require("../helpers/voiceConversationConfig");

const VAD_SAMPLE_RATE = 16000;
const FALLBACK_SILENCE_SECONDS = 0.5;
const PRE_ROLL_SAMPLES = Math.round(VAD_SAMPLE_RATE * 0.3);
// Already in the ring by the time Silero confirms the end of speech.
const POST_ROLL_SAMPLES = Math.round(VAD_SAMPLE_RATE * 0.1);
// Holds a whole multi-segment turn so its pre-roll survives; also the classifier's 8 s.
const MIC_RING_SAMPLES = VAD_SAMPLE_RATE * 30;

let logStream = null;
try {
  const logPath = process.env.OPENWHISPR_VOICE_WORKER_LOG;
  if (logPath) {
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    logStream = fs.createWriteStream(logPath, { flags: "a" });
  }
} catch {
  logStream = null;
}

function log(level, message, extra) {
  if (!logStream) return;
  try {
    logStream.write(
      JSON.stringify({ ts: new Date().toISOString(), level, message, ...(extra || {}) }) + "\n"
    );
  } catch {
    // Logging is best effort.
  }
}

let port = null;
let tts = null;
let numSteps = 5;
let vad = null;
let vadSpeaking = false;
// Mic frames are read in arrival order; a reset drops the ones still waiting.
let vadQueue = Promise.resolve();
let vadGeneration = 0;
// The call the turn state belongs to, named on its speech events: one already on its
// way to main when a reset starts the next call is dropped there.
let turnSessionId = null;
// The renderer paused a reply for the user's speech: a short turn ends at its first pause.
let replyHeld = false;
let endpointer = null;
let smartTurn = null;
let micRing = createSampleRing(MIC_RING_SAMPLES);
let classifyQueue = Promise.resolve();
let latestClassifyId = 0;
let ttsQueue = Promise.resolve();
let configureQueue = Promise.resolve();
const cancelledUtterances = new Set();

// One TTS instance, so every synthesis (answers and prepared lines) runs in order.
function enqueueTts(run) {
  const result = ttsQueue.then(run, run);
  ttsQueue = result.catch(() => {});
  return result;
}

// Supertonic speeds up less than asked above 1x and drops words from 1.5x (most of
// them at 2x), so a faster rate synthesizes at 1x and is time-stretched to the rate.
const MAX_MODEL_SPEED = 1;

// Speaker, rate and language ride on every request, so one worker speaks any profile.
const generationRequest = ({ sid, speed, lang }) => ({
  sid,
  speed: Math.min(speed, MAX_MODEL_SPEED),
  lang,
  numSteps,
});

// What plays: the synthesized clip without its padding, at the profile's full rate.
const playable = (samples, sampleRate, { speed }) =>
  timeStretch(
    trimSilence(samples, sampleRate),
    speed / Math.min(speed, MAX_MODEL_SPEED),
    sampleRate
  );

const preparedSpeech = createPreparedSpeech({
  synthesize: (text, profile) =>
    enqueueTts(async () => {
      const activeTts = tts;
      if (!activeTts) throw new Error("voice worker not configured");
      const audio = await activeTts.generate(text, generationRequest(profile));
      return playable(audio.samples, audio.sampleRate, profile);
    }),
  onError: (error) => log("warn", "speech preparation failed", { error: error?.message }),
});

function emit(event, payload) {
  port?.postMessage({ event, ...payload });
}

async function loadSmartTurn(smartTurnConfig, vadConfig) {
  smartTurn = null;
  if (!smartTurnConfig) return vadConfig;
  const started = Date.now();
  try {
    smartTurn = await createSmartTurnSession(smartTurnConfig);
    log("info", "smart turn loaded", { loadMs: Date.now() - started });
    return vadConfig;
  } catch (error) {
    // Without the classifier a 200 ms Silero pause would cut turns mid-sentence.
    log("error", "smart turn failed to load; using silence-only turns", { error: error?.message });
    return {
      ...vadConfig,
      sileroVad: { ...vadConfig.sileroVad, minSilenceDuration: FALLBACK_SILENCE_SECONDS },
    };
  }
}

function resetTurnState({ sessionId = null } = {}) {
  turnSessionId = sessionId;
  vadGeneration += 1;
  vad?.reset();
  vadSpeaking = false;
  replyHeld = false;
  endpointer?.reset();
  micRing = createSampleRing(MIC_RING_SAMPLES);
  latestClassifyId = 0;
}

async function runConfigure({
  sessionId,
  tts: ttsConfig,
  numSteps: steps,
  vad: requestedVadConfig,
  smartTurn: smartTurnConfig,
}) {
  const runtime = loadVoiceOrt();
  const started = Date.now();
  const prevTts = tts;
  const prevVad = vad;
  const prevSmartTurn = smartTurn;
  preparedSpeech.clear();
  resetTurnState({ sessionId });
  tts = null;
  vad = null;
  smartTurn = null;
  // Drain in-flight ONNX runs before releasing the sessions they hold.
  await Promise.allSettled([ttsQueue, vadQueue, classifyQueue]);
  await Promise.allSettled([
    prevTts?.release?.(),
    prevVad?.release?.(),
    prevSmartTurn?.release?.(),
  ]);
  let nextTts = null;
  let nextVad = null;
  try {
    nextTts = await createSupertonicTts({
      ...runtime,
      paths: ttsConfig.supertonic,
      numThreads: ttsConfig.numThreads,
      // Snapshot the queue after each inference step. New microphone frames
      // arriving during the drain can wait until the next step.
      drainMic: () => vadQueue,
    });
    numSteps = steps;
    const vadConfig = await loadSmartTurn(smartTurnConfig, requestedVadConfig);
    nextVad = await createSileroVad({ ...runtime, config: vadConfig.sileroVad });
    tts = nextTts;
    vad = nextVad;
    const { maxSilenceMs, maxTurnMs, threshold } = smartTurnConfig || {};
    endpointer = createTurnEndpointer({
      smartTurn: Boolean(smartTurn),
      maxSilenceMs,
      maxTurnMs,
      threshold,
    });
    resetTurnState({ sessionId });
    log("info", "configured", {
      loadMs: Date.now() - started,
      sampleRate: tts.sampleRate,
      smartTurn: Boolean(smartTurn),
      minSilenceDuration: vadConfig.sileroVad.minSilenceDuration,
    });
    return {
      sampleRate: tts.sampleRate,
      loadMs: Date.now() - started,
      smartTurn: Boolean(smartTurn),
    };
  } catch (error) {
    const partialSmartTurn = smartTurn;
    tts = null;
    vad = null;
    smartTurn = null;
    await Promise.allSettled([
      nextTts?.release?.(),
      nextVad?.release?.(),
      partialSmartTurn?.release?.(),
    ]);
    throw error;
  }
}

function configure(params) {
  const result = configureQueue.then(() => runConfigure(params));
  configureQueue = result.catch(() => {});
  return result;
}

function speak({ utteranceId, text, profile }) {
  const receivedAt = Date.now();
  const run = async () => {
    const activeTts = tts;
    if (!activeTts) throw new Error("voice worker not configured");
    if (cancelledUtterances.has(utteranceId)) return { cancelled: true };
    const started = Date.now();
    // Time spent behind earlier chunks (e.g. a cancelled answer's in-flight chunk).
    const queueWaitMs = started - receivedAt;
    const prepared = preparedSpeech.get(text, speechProfileKey(profile));
    if (prepared) {
      emit("tts-audio", { utteranceId, samples: prepared });
      return { queueWaitMs, firstAudioMs: 0 };
    }
    let firstAudioMs = null;
    const isCancelled = () => cancelledUtterances.has(utteranceId);
    await activeTts.generate(text, {
      ...generationRequest(profile),
      isCancelled,
      onChunk: (chunk) => {
        if (isCancelled()) return;
        if (firstAudioMs === null) firstAudioMs = Date.now() - started;
        emit("tts-audio", { utteranceId, samples: playable(chunk, activeTts.sampleRate, profile) });
      },
    });
    if (isCancelled()) return { cancelled: true };
    return { queueWaitMs, firstAudioMs };
  };
  preparedSpeech.speakStarted();
  return enqueueTts(run).finally(() => preparedSpeech.speakEnded());
}

const samplesToMs = (samples) => Math.round((samples / VAD_SAMPLE_RATE) * 1000);

function classify({ requestId, fromSample, toSample }) {
  latestClassifyId = requestId;
  const audio = micRing.slice(fromSample, toSample);
  const run = async () => {
    // A newer pause superseded this one while it waited behind a running call.
    const activeSmartTurn = smartTurn;
    if (requestId !== latestClassifyId || !activeSmartTurn) return;
    let probability = null;
    const samplesBefore = micRing.totalSamples;
    const started = performance.now();
    try {
      probability = await activeSmartTurn.predict(audio);
    } catch (error) {
      log("error", "smart turn prediction failed", { error: error?.message });
    }
    if (requestId !== latestClassifyId || smartTurn !== activeSmartTurn) return;
    // Multithreaded WASM run() blocks this thread, so no mic frames arrive while it
    // runs; stamp the decision with the wall time it took, not the stalled mic clock.
    const elapsedSamples = Math.round(((performance.now() - started) * VAD_SAMPLE_RATE) / 1000);
    const nowSample = Math.max(micRing.totalSamples, samplesBefore + elapsedSamples);
    applyTurnActions(endpointer.onPrediction({ requestId, probability, nowSample }));
  };
  classifyQueue = classifyQueue.then(run, run);
}

function applyTurnActions(actions) {
  for (const action of actions) {
    if (action.type === "classify") {
      classify(action);
    } else if (action.type === "commit") {
      emit("speech-segment", {
        sessionId: turnSessionId,
        samples: withPreRoll({
          ring: micRing,
          turnStartSample: action.turnStartSample,
          samples: action.samples,
          preRollSamples: PRE_ROLL_SAMPLES,
          speechEndSample: action.speechEndSample,
          postRollSamples: POST_ROLL_SAMPLES,
        }),
        endpoint: {
          reason: action.reason,
          // Speech end to commit, on the mic clock: what the user waits before the pipeline starts.
          endpointMs: samplesToMs(action.commitSample - action.speechEndSample),
        },
      });
    }
  }
}

async function readMicFrame(samples, generation) {
  const activeVad = vad;
  if (!activeVad) return;
  micRing.push(samples);
  // A quieter correction after a pause still belongs to the unfinished turn.
  await activeVad.acceptWaveform(samples, endpointer.hasPendingTurn());
  if (generation !== vadGeneration || vad !== activeVad) return;
  const detected = activeVad.isDetected();
  if (detected && !vadSpeaking) {
    emit("speech-start", { sessionId: turnSessionId });
    applyTurnActions(endpointer.onSpeechStart());
  }
  vadSpeaking = detected;
  while (!activeVad.isEmpty()) {
    const segment = activeVad.front();
    activeVad.pop();
    applyTurnActions(
      endpointer.onSegment({
        samples: segment.samples,
        startSample: segment.start,
        nowSample: micRing.totalSamples,
        quick: replyHeld,
      })
    );
  }
  applyTurnActions(endpointer.advance(micRing.totalSamples, activeVad.hasPendingSpeech()));
}

function feedVad({ samples }) {
  if (!vad) return;
  const generation = vadGeneration;
  vadQueue = vadQueue
    .then(() => (generation === vadGeneration ? readMicFrame(samples, generation) : undefined))
    .catch((error) => log("error", "voice activity detection failed", { error: error?.message }));
}

const handlers = {
  configure,
  speak,
  "prepare-speech": ({ texts, profile }) => {
    if (tts) preparedSpeech.prepare(texts, profile, speechProfileKey(profile));
    return { queued: tts ? texts.length : 0 };
  },
  cancel: ({ utteranceId }) => {
    cancelledUtterances.add(utteranceId);
    // Every chunk of the utterance is queued ahead of this cancel; once they drain, the id is dead.
    void ttsQueue.then(() => cancelledUtterances.delete(utteranceId));
    return { cancelled: true };
  },
  "vad-feed": feedVad,
  "vad-reset": resetTurnState,
  "reply-held": ({ held }) => {
    replyHeld = held === true;
  },
};

async function onMessage({ id, method, payload }) {
  if (method === "shutdown") {
    process.exit(0);
  }
  const handler = handlers[method];
  try {
    if (!handler) throw new Error(`unknown method ${method}`);
    const result = await handler(payload || {});
    if (id) port.postMessage({ id, result });
  } catch (error) {
    log("error", "request failed", { method, error: error?.message });
    if (id) port.postMessage({ id, error: { message: error?.message || String(error) } });
  }
}

if (!process.parentPort) {
  process.stderr.write("voice worker: process.parentPort is undefined\n");
  process.exit(1);
}

process.on("uncaughtException", (error) => {
  log("error", "uncaught exception", { error: error?.stack || error?.message || String(error) });
  process.exit(1);
});

process.on("unhandledRejection", (reason) => {
  log("error", "unhandled rejection", {
    error: reason instanceof Error ? reason.stack || reason.message : String(reason),
  });
});

process.parentPort.once("message", ({ ports }) => {
  port = ports[0];
  port.on("message", (event) => {
    void onMessage(event.data);
  });
  port.on("close", () => process.exit(0));
  port.start();
});
