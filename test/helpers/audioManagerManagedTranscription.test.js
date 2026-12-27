const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

async function setUp(t, provider, settings = {}) {
  const loaded = await loadAudioManager(t, {
    cachePrefix: "openwhispr-managed-dictation-test-",
    settingsKey: "__managedDictationSettings",
    settings: { useLocalWhisper: false, allowLocalFallback: false, ...settings },
    mockModules: {
      "/services/managedTranscription.ts": `
        export const isManagedTranscriptionActive = () => true;
        export const getManagedTranscriptionResolution = () => ({
          kind: "managed",
          provider: ${JSON.stringify(provider)},
          deployment: "company-batch",
          context: {},
        });
      `,
    },
  });
  const requests = [];
  loaded.window.electronAPI.managedTranscribe = async (payload) => {
    requests.push(payload);
    return { text: "part one part three", warning: "1 audio chunks failed" };
  };
  const manager = loaded.createManager({
    isProcessing: true,
    _activeTranscriptionAbortController: null,
    getWhisperPrompt: () => null,
    getKeyterms: () => [],
    isDictionaryEcho: () => false,
    processTranscription: async (text) => text,
    isReasoningAvailable: async () => false,
  });

  const transcribe = () =>
    manager.processWithOpenAIAPI(new Blob(["recording"], { type: "audio/webm" }));
  return { requests, transcribe };
}

// Managed dictation over the upload limit is chunked in main; a lost chunk
// comes back as a warning the dictation pill must still surface.
test("managed dictation keeps main's partial-transcript warning and names the real provider", async (t) => {
  const { requests, transcribe } = await setUp(t, "openai-compatible");
  const result = await transcribe();
  assert.equal(requests[0].managed.provider, "openai-compatible");
  assert.equal(result.text, "part one part three");
  assert.equal(result.warning, "1 audio chunks failed");
  assert.equal(result.source, "openai-compatible-managed");
});

test("managed Azure dictation omits language hints exclusive to the saved personal provider", async (t) => {
  const { requests, transcribe } = await setUp(t, "azure", {
    cloudTranscriptionProvider: "sarvam",
    preferredLanguage: "brx",
  });
  await transcribe();
  assert.equal(requests[0].managed.provider, "azure");
  assert.equal(requests[0].language, undefined);
});
