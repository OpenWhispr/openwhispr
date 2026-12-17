const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const UNCONFIGURED = "hooks.audioRecording.cleanupUnconfigured";

async function loadRealAudioManager(t) {
  const { window } = installBrowserGlobals(t, { window: { dispatchEvent() {} } });
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  t.after(() => delete navigator.onLine);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-audio-cleanup-unconfigured-",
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
    useCleanupModel: true,
    cleanupMode: "providers",
    cleanupProvider: "openai",
    cleanupModel: "",
    useDictationAgent: false,
    useDictationTranslation: false,
    customPrompts: { cleanup: "" },
    preferredLanguage: "en",
  });
  const manager = Object.assign(Object.create(AudioManager.prototype), {
    voiceAgentRequested: false,
    translationRequested: false,
    pendingCleanupFailure: null,
    _shownCleanupSetupKey: null,
    getEffectiveSttLanguage: () => "en",
    getWhisperPrompt: () => null,
    isDictionaryEcho: () => false,
    isReasoningAvailable: async () => true,
    finalizeChineseScript: async (text) => text,
  });
  return {
    window,
    manager,
    setSettings: (next) => useSettingsStore.setState(next),
  };
}

async function dictate(manager, text) {
  assert.equal(await manager.processTranscriptionCore(text, "local"), text);
  return manager._takePendingResultExtras().cleanupFailure;
}

test("cleanup on with no model warns once it is shown, and again after a fix breaks", async (t) => {
  const { window, manager, setSettings } = await loadRealAudioManager(t);

  const first = await dictate(manager, "hello there");
  assert.equal(first.messageKey, UNCONFIGURED);
  assert.equal(first.settingsTarget, "llms");

  // A notice that never reached the screen (a cancelled dictation) is not used up.
  assert.equal((await dictate(manager, "hello again")).messageKey, UNCONFIGURED);
  manager.markCleanupNoticeShown(first);
  assert.equal(await dictate(manager, "and again"), undefined);

  // A reachable model runs cleanup and forgets the warning, so the same broken
  // setup warns again once the model is gone.
  setSettings({ cleanupMode: "local", cleanupProvider: "local", cleanupModel: "test-model" });
  window.electronAPI.processLocalReasoning = async () => ({ success: true, text: "Cleaned." });
  assert.equal(await manager.processTranscriptionCore("fixed now", "local"), "Cleaned.");
  assert.equal(manager._takePendingResultExtras().cleanupFailure, undefined);
  setSettings({ cleanupMode: "providers", cleanupProvider: "openai", cleanupModel: "" });
  assert.equal((await dictate(manager, "broken again")).messageKey, UNCONFIGURED);

  setSettings({ useCleanupModel: false });
  assert.equal(await dictate(manager, "cleanup off"), undefined);
});

test("cleanup with nothing to run on warns even when the assistant is reachable", async (t) => {
  const { manager, setSettings } = await loadRealAudioManager(t);
  setSettings({
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "agent-model",
  });
  manager.isReasoningAvailable = async () => false;
  assert.equal((await dictate(manager, "local words")).messageKey, UNCONFIGURED);
});

test("a BYOK cleanup model with no API key reports the missing key", async (t) => {
  const { manager, setSettings } = await loadRealAudioManager(t);
  // A model is selected, but no provider has a key, so the availability check fails.
  setSettings({ cleanupModel: "gpt-5-mini" });
  manager.isReasoningAvailable = async () => false;

  const failure = await dictate(manager, "no key words");
  assert.equal(failure.messageKey, "providerErrors.keyMissing");
  assert.deepEqual(failure.messageParams, { provider: "OpenAI" });
  assert.equal(failure.surface, "llm");
  assert.equal(failure.settingsTarget, "llms");

  // A local model needs no key, so it is never reported as one missing.
  setSettings({ cleanupMode: "local", cleanupProvider: "local", cleanupModel: "test-model" });
  assert.equal(await dictate(manager, "local model words"), undefined);
});

const CLEANUP_MODEL = "qwen3.5-2b-q4_k_m";

async function loadLocalLlmManager(t) {
  const context = await loadRealAudioManager(t);
  context.setSettings({
    cleanupMode: "local",
    cleanupProvider: "qwen",
    cleanupModel: CLEANUP_MODEL,
    useDictationAgent: true,
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "qwen3.5-9b-q4_k_m",
  });
  const reasoningCalls = [];
  context.window.electronAPI = {
    ...context.window.electronAPI,
    processLocalReasoning: async (text, model) => {
      reasoningCalls.push(model);
      return { success: true, text: `CLEANED:${text}` };
    },
    cancelLocalReasoning: async () => {},
  };
  context.window.localStorage.setItem("agentName", "Sam");
  // The settings store owns the agent name after startup.
  context.setSettings({ agentName: "Sam" });
  Object.assign(context.manager, {
    consumeToneStyle: async () => null,
    consumeScreenContext: async () => null,
    consumeSelectionCapture: async () => ({ status: "none" }),
    consumeAssistantSelectionContext: () => null,
  });
  return { ...context, reasoningCalls };
}

test("dictation mentioning an assistant name is treated as ordinary dictation, never routed to the panel", async (t) => {
  const { manager, reasoningCalls } = await loadLocalLlmManager(t);

  manager.isProcessing = true;
  const text = await manager.processTranscription("Hey Sam, draft an email to Bob", "test");

  assert.deepEqual(reasoningCalls, [CLEANUP_MODEL]);
  assert.match(text, /CLEANED:/);
  assert.equal(manager.pendingAssistantConversation, undefined);
});

test("a voice-assistant command goes to the assistant even when no cleanup can run", async (t) => {
  const { manager, reasoningCalls } = await loadLocalLlmManager(t);
  manager.isProcessing = true;
  manager.voiceAgentRequested = true;
  manager.isReasoningAvailable = async () => false;

  const text = await manager.processTranscription("draft a reply to Bob", "test");

  assert.equal(text, "draft a reply to Bob");
  assert.deepEqual(reasoningCalls, []);
  assert.equal(manager.pendingAssistantConversation?.transcript, "draft a reply to Bob");
});
