const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function loadStreamingStart(t, cachePrefix) {
  installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  const vite = await createRendererServer(t, {
    cachePrefix,
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useLocalWhisper: false,
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "deepgram",
    uiLanguage: "en",
    preferredLanguage: "en",
  });
  globalThis.AudioWorkletNode = class {
    constructor(context, name, options) {
      this.options = options;
      this.port = {};
    }
  };
  t.after(() => delete globalThis.AudioWorkletNode);
  const audioNode = { connect() {} };
  return Object.assign(Object.create(AudioManager.prototype), {
    _streamingCancellationGeneration: 0,
    _streamingStartSettlementWaiters: [],
    workletModuleLoaded: true,
    preparedMicCapture: { take: async () => null },
    getAudioConstraints: async () => ({}),
    _acquireCaptureStream: async () => ({ getAudioTracks: () => [] }),
    _startRecordingSpool: () => null,
    startStreamingFallbackRecorder() {},
    getOrCreateAudioContext: async () => ({
      createMediaStreamSource: () => audioNode,
      createAnalyser: () => audioNode,
    }),
    getStreamingProviderName: () => "deepgram",
    getStreamingProvider: () => ({
      onPartial: () => () => {},
      onFinal: () => () => {},
      onError: () => () => {},
      onSessionEnd: () => () => {},
      send() {},
      start: async () => ({ success: true }),
    }),
    beginMicRecovery: async () => {},
    getEffectiveSttLanguage: () => "en",
    getKeyterms: () => [],
    onStateChange() {},
  });
}

// The capture is stereo (#472) and the worklet reads one channel, so Web Audio
// mixes both down first, as the batch path's FFmpeg -ac 1 does.
test("a streaming start has Web Audio mix the microphone down to the one channel its PCM worklet reads", async (t) => {
  const manager = await loadStreamingStart(t, "streaming-start-stereo-");
  assert.equal(await manager.startStreamingRecording(), true);
  assert.equal(manager.streamingProcessor.options?.channelCount, 1);
  assert.equal(manager.streamingProcessor.options?.channelCountMode, "explicit");
});
