const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// At the weekly Cloud limit the dictation pill offers Upgrade, which opens the
// limit dialog in the control panel, instead of a Retry that would be refused.

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    globalThis.__limitUpgradeManager = this;
  }
  getState() { return {}; }
  setCallbacks(callbacks) { this.callbacks = callbacks; }
  async saveTranscription() { return true; }
  shouldUseStreaming() { return false; }
  isSttConfigStale() { return false; }
  cleanup() {}
}
`;

const NOOP = () => {};
const UPGRADE = "hooks.audioRecording.errorActions.upgrade";

async function mountHook(t) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__limitUpgradeManager;
  });
  const toasts = [];
  const opened = [];
  const limitNotices = [];
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onPrepareDictation: noopDispose,
        onCancelDictationPreparation: noopDispose,
        onStopDictation: noopDispose,
        dictationLifecycleStateChanged: async () => true,
        completeDictationPreview: NOOP,
        hideDictationPreview: NOOP,
        setScreenContextEnabled: NOOP,
        writeClipboard: async () => ({ success: true }),
        notifyLimitReached: (data) => limitNotices.push(data),
        openSettingsSection: async (section) => {
          opened.push(section);
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-limit-upgrade-pill-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/stores/settingsStore": `export const getSettings = () => ({
        autoPasteEnabled: false,
        keepTranscriptionInClipboard: true,
        showTranscriptionPreview: false,
        snippets: [],
        useLocalWhisper: false,
        pauseMediaOnDictation: false,
        voiceAgentScreenContext: false,
      });`,
      "/stores/policyStore":
        "export const usePolicyStore = { getState: () => ({}), subscribe: () => () => {} };",
      "/utils/logger":
        "const noop = () => {}; export default { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop, logReasoning: noop };",
      "react-i18next": "export const useTranslation = () => ({ t: (key) => key });",
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  function Harness() {
    useAudioRecording((entry) => toasts.push(entry), { onDemoEvent: NOOP });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const manager = globalThis.__limitUpgradeManager;
  return { manager, toasts, opened, limitNotices };
}

const pills = (toasts) => toasts.filter((entry) => entry.presentation === "dictation-error");

test("a dictation refused at the weekly Cloud limit offers Upgrade instead of Retry", async (t) => {
  const { manager, toasts, opened } = await mountHook(t);

  await React.act(async () =>
    manager.callbacks.onError({ code: "LIMIT_REACHED", message: "Weekly limit reached" })
  );
  const [pill] = pills(toasts);
  assert.equal(pill.title, "hooks.audioRecording.errorTitles.cloudLimitReached");
  assert.deepEqual(
    pill.actions.map((action) => action.label),
    [UPGRADE]
  );

  pill.actions[0].onClick();
  assert.deepEqual(opened, ["upgradePrompt"]);
});

test("the dictation that uses up the weekly words is pasted, then the pill offers Upgrade", async (t) => {
  const { manager, toasts, opened, limitNotices } = await mountHook(t);

  await React.act(async () =>
    manager.callbacks.onTranscriptionComplete({
      success: true,
      text: "Thanks for the time today.",
      rawText: "Thanks for the time today.",
      clientTranscriptionId: "client-at-limit",
      source: "openwhispr",
      limitReached: true,
      wordsUsed: 2000,
      wordsRemaining: 0,
    })
  );

  assert.deepEqual(limitNotices, [{ wordsUsed: 2000, limit: 2000 }]);
  const [notice] = pills(toasts);
  assert.equal(notice.variant, "default", "a notice, not a failure");
  assert.equal(notice.title, "upgradePrompt.weeklyLimit");
  assert.equal(notice.description, "upgradePrompt.limitDescription");
  assert.deepEqual(
    notice.actions.map((action) => action.label),
    [UPGRADE]
  );

  notice.actions[0].onClick();
  assert.deepEqual(opened, ["upgradePrompt"]);
});

test("a cloud dictation under the limit raises no notice", async (t) => {
  const { manager, toasts, limitNotices } = await mountHook(t);

  await React.act(async () =>
    manager.callbacks.onTranscriptionComplete({
      success: true,
      text: "Still under the limit.",
      rawText: "Still under the limit.",
      clientTranscriptionId: "client-under-limit",
      source: "openwhispr",
      limitReached: false,
    })
  );

  assert.deepEqual(limitNotices, []);
  assert.deepEqual(pills(toasts), []);
});
