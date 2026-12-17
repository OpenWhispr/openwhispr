const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { deferred } = require("./harness/deferred");

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LOCAL_SETTINGS = {
  useLocalWhisper: true,
  localTranscriptionProvider: "whisper",
  whisperModel: "base",
  cloudTranscriptionMode: "byok",
};

const STREAMING_SETTINGS = {
  useLocalWhisper: false,
  transcriptionMode: "providers",
  cloudTranscriptionMode: "byok",
  cloudTranscriptionProvider: "openai",
};

async function load(t, settings = LOCAL_SETTINGS) {
  return loadAudioManager(t, {
    cachePrefix: "openwhispr-dictation-fact-test-",
    settingsKey: "__dictationFactSettings",
    settings,
  });
}

function batchManager(AudioManager, transcription, completions) {
  return Object.assign(Object.create(AudioManager.prototype), {
    isProcessing: true,
    _localSpeechGateState: null,
    _processingCancellationGeneration: 0,
    _streamingStopPromise: null,
    _streamingCancellationGeneration: 0,
    _activeTranscriptionAbortController: null,
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    lastAudioBlob: {},
    processWithLocalWhisper: () => transcription.promise,
    onStateChange() {},
    onNoAudio() {},
    onError() {},
    onTranscriptionComplete: (result) => completions.push(result),
    saveFailedTranscription() {},
    _requestStreamingCancellation() {
      this._streamingCancellationGeneration += 1;
    },
  });
}

// As in audioManagerStreamingFinalization.test.js: a stream about to finalize.
function streamingManager(AudioManager, completions) {
  return Object.assign(Object.create(AudioManager.prototype), {
    isRecording: true,
    isProcessing: false,
    isStreaming: true,
    streamingStartInProgress: false,
    _streamingStartSettlementWaiters: [],
    stopRequestedDuringStreamingStart: false,
    recordingStartTime: Date.now(),
    _streamingStopPromise: null,
    _streamingStopMode: null,
    _streamingCancellationGeneration: 0,
    _activeTranscriptionAbortController: null,
    _streamingSessionGeneration: 7,
    _activeStreamingSessionId: 7,
    _streamingMicSwapPromise: null,
    streamingFinalText: "",
    streamingPartialText: "",
    streamingTextBump: null,
    streamingTextDebounce: null,
    streamingCleanupFns: [],
    streamingProcessor: null,
    streamingSource: null,
    streamingAnalyser: null,
    streamingAudioContext: null,
    streamingStream: null,
    streamingFallbackRecorder: null,
    streamingFallbackChunks: [],
    _streamingFallbackSegments: [],
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    micRecovery: { stop() {} },
    finishStreamingFallbackSegment: async () => null,
    mergeRecordedSegments: async () => null,
    getLargestRecordedSegment: () => null,
    awaitStreamingTextSettled: async () => {},
    getStreamingProvider: () => ({
      awaitsFinalTranscript: true,
      finalize() {},
      async stop() {
        return { success: true };
      },
    }),
    getEffectiveSttLanguage: () => "auto",
    getStreamingProviderName: () => "openai",
    shouldUseStreaming: () => false,
    finalizeChineseScript: async (text) => text,
    onStateChange() {},
    onTranscriptionComplete: (result) => completions.push(result),
  });
}

test("a batch recording's completion carries a capture id", async (t) => {
  const { AudioManager } = await load(t);
  const transcription = deferred();
  const completions = [];
  const manager = batchManager(AudioManager, transcription, completions);

  const run = manager.processAudio(new Blob(["audio"]), {});
  transcription.resolve({
    success: true,
    text: "One, two, three, four. Cleaned and expanded.",
    rawText: "one two three four",
    source: "local",
    timings: {},
  });
  await run;

  assert.equal(completions.length, 1);
  assert.match(completions[0].clientTranscriptionId, UUID);
});

test("a successful cloud-to-local fallback completes with its raw words before cleanup", async (t) => {
  const { AudioManager, window } = await load(t, {
    ...STREAMING_SETTINGS,
    allowLocalFallback: true,
  });
  const completions = [];
  const rawText = "one two three four";
  const cleanedText = "expanded ".repeat(20).trim();
  window.electronAPI.transcribeLocalWhisper = async () => ({ success: true, text: rawText });
  const manager = Object.assign(batchManager(AudioManager, deferred(), completions), {
    getEffectiveSttLanguage: () => "auto",
    getTranscriptionModel: () => "whisper-1",
    getAPIKey: async () => {
      throw new Error("cloud unavailable");
    },
    processTranscription: async () => cleanedText,
  });

  await manager.processAudio(new Blob(["audio"], { type: "audio/webm" }), {});

  assert.equal(completions.length, 1);
  assert.equal(completions[0].success, true);
  assert.equal(completions[0].text, cleanedText);
  assert.equal(completions[0].source, "local-fallback");
  assert.match(completions[0].clientTranscriptionId, UUID);
  assert.equal(completions[0].rawText, rawText);
});

test("a cloud batch recording keeps the capture id it was uploaded under", async (t) => {
  const { AudioManager } = await load(t);
  const transcription = deferred();
  const completions = [];
  const manager = batchManager(AudioManager, transcription, completions);
  const uploadedAs = "11111111-2222-4333-8444-555555555555";

  const run = manager.processAudio(new Blob(["audio"]), {});
  transcription.resolve({
    success: true,
    text: "two words",
    rawText: "two words",
    source: "local",
    clientTranscriptionId: uploadedAs,
    timings: {},
  });
  await run;

  assert.equal(completions[0].clientTranscriptionId, uploadedAs);
});

test("a batch recording cancelled before it finishes completes nothing", async (t) => {
  const { AudioManager } = await load(t);
  const transcription = deferred();
  const completions = [];
  const manager = batchManager(AudioManager, transcription, completions);

  const run = manager.processAudio(new Blob(["audio"], { type: "audio/webm" }), {});
  assert.equal(manager.cancelProcessing(), true);
  transcription.resolve({ success: true, text: "late", rawText: "late", source: "local" });
  await run;

  assert.deepEqual(completions, []);
});

test("a streamed recording's completion carries a capture id", async (t) => {
  const { AudioManager } = await load(t, STREAMING_SETTINGS);
  globalThis.window.dispatchEvent = () => true;
  const completions = [];
  const manager = streamingManager(AudioManager, completions);
  manager.streamingFinalText = "same event";

  await manager.stopStreamingRecording();

  assert.match(completions[0].clientTranscriptionId, UUID);
});
