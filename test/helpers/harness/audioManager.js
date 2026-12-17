// Shared loader for suites that exercise src/helpers/audioManager.js through
// the Vite SSR harness. audioManager pulls in the whole renderer graph, so
// every suite needs the same store/service stubs; this module owns that mock
// set (the superset every consumer needs) and lets a suite override any entry
// via `mockModules`.
//
// `settingsKey` names the globalThis slot the suite swaps its settings
// through — a unique key per suite keeps the per-test module caches isolated.
const {
  addTeardown,
  createRendererServer,
  installBrowserGlobals,
} = require("../../lib/rendererTestHarness");

const defaultMockModules = (settingsKey) => ({
  "/utils/logger":
    "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
  "/stores/settingsStore": `
    export const getSettings = () => globalThis.${settingsKey};
    export const useSettingsStore = { subscribe: () => () => {} };
    export const getEffectiveCleanupModel = () => null;
    export const selectResolvedLLMConfig = () => ({ model: null, provider: null });
    export const isCloudCleanupMode = () => false;
    export const isCloudDictationAgentMode = () => false;
    export const isCloudTranslationMode = () => false;
  `,
  "/services/ReasoningService":
    "export default class ReasoningService { static cancelAllRequests() {} }",
  "/services/SyncService.js": "export const syncService = {};",
  "/lib/auth": "export const withSessionRefresh = (fn) => fn();",
  "/utils/permissions": "export const isAccessibilitySkipped = () => false;",
});

async function loadAudioManager(t, { cachePrefix, settingsKey, settings, mockModules = {} } = {}) {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix,
    mockModules: { ...defaultMockModules(settingsKey), ...mockModules },
  });
  const managers = [];
  addTeardown(t, () => {
    delete globalThis[settingsKey];
    // Prototype-only managers never run cleanup(), so call off any idle
    // suspend they armed rather than let its timer outlive the test.
    for (const manager of managers) manager._cancelIdlePersistentAudioContextSuspend?.();
  });
  globalThis[settingsKey] = settings ?? {};

  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  return {
    window,
    vite,
    AudioManager,
    setSettings: (next) => {
      globalThis[settingsKey] = next;
    },
    // Prototype-only instance: the constructor wires up media devices the
    // tests don't need.
    createManager: (overrides = {}) => {
      const manager = Object.assign(
        Object.create(AudioManager.prototype),
        { preparedMicCapture: { active: false } },
        overrides
      );
      managers.push(manager);
      return manager;
    },
  };
}

module.exports = { loadAudioManager };
