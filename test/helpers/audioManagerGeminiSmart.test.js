const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function loadCleanupHarness(t) {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-gemini-smart-cleanup-",
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
    },
  });
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    isSignedIn: false,
    useCleanupModel: true,
    cleanupMode: "local",
    cleanupProvider: "local",
    cleanupModel: "test-model",
    useDictationAgent: false,
    useDictationTranslation: false,
    customPrompts: { cleanup: "" },
    toneStyleEnabled: false,
    preferredLanguage: "zh",
    geminiTranscriptionMode: "smart",
  });
  const cleanupRequests = [];
  window.electronAPI.processLocalReasoning = async (text) => {
    cleanupRequests.push(text);
    return { success: true, text: "Custom cleaned output." };
  };
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    voiceAgentRequested: false,
    translationRequested: false,
    pendingCleanupFailure: null,
    _shownCleanupSetupKey: null,
    getEffectiveSttLanguage: () => "zh",
    getWhisperPrompt: () => null,
    isDictionaryEcho: () => false,
    isReasoningAvailable: async () => true,
    finalizeChineseScript: async (text) => text,
  });
  return {
    window,
    manager,
    cleanupRequests,
    useSettingsStore,
    setSettings: (next) => useSettingsStore.setState(next),
  };
}

test("Gemini Smart batch dictation forwards geminiMode and forces verbatim for assistant, translation, and custom cleanup", async (t) => {
  const loaded = await loadAudioManager(t, {
    cachePrefix: "openwhispr-gemini-smart-proxy-",
    settingsKey: "__geminiSmartProxySettings",
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__geminiSmartProxySettings;
        export const useSettingsStore = { subscribe: () => () => {} };
        export const getEffectiveCleanupModel = () => globalThis.__geminiSmartProxySettings?.cleanupModel || null;
        export const selectResolvedLLMConfig = () => ({ model: null, provider: null });
        export const isCloudCleanupMode = () => false;
        export const isCloudDictationAgentMode = () => false;
        export const isCloudTranslationMode = () => false;
      `,
    },
  });
  const baseSettings = {
    useLocalWhisper: false,
    allowLocalFallback: false,
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: "gemini",
    cloudTranscriptionModel: "gemini-transcribe-1",
    geminiTranscriptionMode: "smart",
    transcriptionMode: "providers",
    geminiApiKey: "gem-key",
    useCleanupModel: true,
    cleanupMode: "local",
    cleanupProvider: "local",
    cleanupModel: "test-model",
    customPrompts: { cleanup: "" },
    toneStyleEnabled: false,
    customDictionary: ["OpenWhispr"],
    snippets: [],
    sharedDictionaryHints: { space: [], workspace: [] },
  };
  loaded.setSettings(baseSettings);
  const payloads = [];
  loaded.window.electronAPI.proxyGeminiTranscription = async (payload) => {
    payloads.push(payload);
    return { text: "Clean smart output." };
  };
  let capturedOptions;
  const manager = loaded.createManager({
    cachedApiKey: null,
    cachedApiKeyProvider: null,
    getEffectiveSttLanguage: () => "auto",
    shouldStreamTranscription: () => false,
    processTranscription: async (value, _source, _wasCancelled, options) => {
      capturedOptions = options;
      return value;
    },
    isReasoningAvailable: async () => false,
  });

  const result = await manager.processWithOpenAIAPI(
    new Blob([new ArrayBuffer(8)], { type: "audio/webm" })
  );
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0].geminiMode, "smart");
  assert.deepEqual(capturedOptions, { cleanedText: undefined, geminiSmart: true });
  assert.equal(result.text, "Clean smart output.");

  // Voice agent commands force verbatim and omit geminiSmart.
  manager.voiceAgentRequested = true;
  await manager.processWithOpenAIAPI(new Blob([new ArrayBuffer(8)], { type: "audio/webm" }));
  assert.equal(payloads.length, 2);
  assert.equal(payloads[1].geminiMode, undefined);
  assert.equal(capturedOptions.geminiSmart, undefined);
  manager.voiceAgentRequested = false;

  // Translation requests also force verbatim and omit geminiSmart.
  manager.translationRequested = true;
  await manager.processWithOpenAIAPI(new Blob([new ArrayBuffer(8)], { type: "audio/webm" }));
  assert.equal(payloads.length, 3);
  assert.equal(payloads[2].geminiMode, undefined);
  assert.equal(capturedOptions.geminiSmart, undefined);
  manager.translationRequested = false;

  // Custom cleanup prompt with a reachable cleanup model downgrades to verbatim to avoid double rewrite.
  loaded.setSettings({ ...baseSettings, customPrompts: { cleanup: "Use bullet points." } });
  await manager.processWithOpenAIAPI(new Blob([new ArrayBuffer(8)], { type: "audio/webm" }));
  assert.equal(payloads.length, 4);
  assert.equal(payloads[3].geminiMode, undefined);
  assert.equal(capturedOptions.geminiSmart, undefined);

  // Failover with pinned metadata.geminiMode="smart" still re-checks policy on batch fallback.
  const { usePolicyStore } = await loaded.vite.ssrLoadModule("/stores/policyStore.ts");
  const { managedPolicy } = require("./harness/policyFixtures");
  loaded.setSettings(baseSettings);
  usePolicyStore.setState({
    status: "managed",
    policy: managedPolicy({
      transcription: { allowedModes: ["providers"], allowedByokProviders: ["gemini"] },
      llm: { allowedModes: ["local"] },
    }),
  });
  try {
    await manager.processWithOpenAIAPI(new Blob([new ArrayBuffer(8)], { type: "audio/webm" }), {
      geminiMode: "smart",
    });
    assert.equal(payloads.length, 5);
    assert.equal(payloads[4].geminiMode, undefined);
    assert.equal(capturedOptions.geminiSmart, undefined);
  } finally {
    usePolicyStore.setState({ status: "unmanaged", policy: null });
  }
});

test("Gemini Smart stands in for standard cleanup unless custom prompt or Tone & Style is active", async (t) => {
  const { manager, cleanupRequests, setSettings } = await loadCleanupHarness(t);

  const direct = await manager.processTranscriptionCore(
    "Let's meet Wednesday.",
    "gemini",
    () => false,
    { geminiSmart: true }
  );
  assert.equal(direct, "Let's meet Wednesday.");
  assert.equal(cleanupRequests.length, 0);

  // Custom cleanup prompt still runs the app's own cleanup pass.
  setSettings({ customPrompts: { cleanup: "Always write in bullet points." } });
  const withCustomPrompt = await manager.processTranscriptionCore(
    "Let's meet Wednesday.",
    "gemini",
    () => false,
    { geminiSmart: true }
  );
  assert.equal(withCustomPrompt, "Custom cleaned output.");
  assert.equal(cleanupRequests.length, 1);

  // Tone & Style also keeps the app's own cleanup pass.
  setSettings({ customPrompts: { cleanup: "" }, toneStyleEnabled: true });
  await manager.processTranscriptionCore("Let's meet Wednesday.", "gemini", () => false, {
    geminiSmart: true,
  });
  assert.equal(cleanupRequests.length, 2);
});

test("settingsStore persists and normalizes geminiTranscriptionMode", async (t) => {
  const { useSettingsStore } = await loadCleanupHarness(t);
  useSettingsStore.getState().setGeminiTranscriptionMode("smart");
  assert.equal(useSettingsStore.getState().geminiTranscriptionMode, "smart");
  assert.equal(localStorage.getItem("geminiTranscriptionMode"), "smart");

  useSettingsStore.getState().setGeminiTranscriptionMode("unexpected");
  assert.equal(useSettingsStore.getState().geminiTranscriptionMode, "verbatim");
  assert.equal(localStorage.getItem("geminiTranscriptionMode"), "verbatim");
});
