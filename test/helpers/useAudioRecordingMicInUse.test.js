const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// The "Microphone In Use" pill offers Retry and nothing else.

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.sttConfig = {};
    globalThis.__micInUseManager = this;
  }
  getState() { return {}; }
  setCallbacks(callbacks) { this.callbacks = callbacks; }
  shouldUseStreaming() { return false; }
  isSttConfigStale() { return false; }
  cleanup() {}
}
`;

const NOOP = () => {};

async function micInUsePill(
  t,
  error = {
    code: "MIC_IN_USE",
    messageKey: "hooks.audioRecording.errorDescriptions.micInUse",
  }
) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__micInUseManager;
  });
  const toasts = [];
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
        dictationLifecycleStateChanged: NOOP,
        hideDictationPreview: NOOP,
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-mic-in-use-pill-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/stores/settingsStore":
        "export const getSettings = () => ({ pauseMediaOnDictation: false });",
      "/utils/logger":
        "const noop = () => {}; export default { debug: noop, info: noop, warn: noop, error: noop, logReasoning: noop };",
      "react-i18next": "export const useTranslation = () => ({ t: (key) => key });",
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  const pushToast = (entry) => toasts.push(entry);
  function Harness() {
    useAudioRecording(pushToast, { onDemoEvent: NOOP });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));

  await React.act(async () => globalThis.__micInUseManager.callbacks.onError(error));
  const pill = toasts.find((entry) => entry.presentation === "dictation-error");
  assert.ok(pill, "the error reaches the dictation pill");
  return { pill };
}

test("the Microphone In Use pill keeps Retry alone", async (t) => {
  const { pill } = await micInUsePill(t);
  assert.equal(pill.title, "hooks.audioRecording.errorTitles.micInUse");
  assert.equal(pill.description, "hooks.audioRecording.errorDescriptions.micInUse");
  assert.deepEqual(
    pill.actions.map((action) => action.label),
    ["common.retry"]
  );
  assert.equal(pill.duration, undefined, "the usual timer");
});
