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
// limit dialog in the control panel, instead of a Retry that would be refused,
// and a batch dictation is not recorded only to be refused.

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
const LIMIT_TITLE = "upgradePrompt.weeklyLimit";
const LIMIT_DESCRIPTION = "controlPanel.limit.weeklyDescription";
const KEPT_DESCRIPTION = "hooks.audioRecording.errorDescriptions.cloudLimitReachedSaved";
// Copy reads as its key; the real settings store loads i18n.ts, which registers the plugin.
const I18N_KEYS = `
export const useTranslation = () => ({ t: (key) => key });
export const initReactI18next = { type: "3rdParty", init() {} };
`;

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
      "react-i18next": I18N_KEYS,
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

  // A streaming start refused at the token mint: nothing was recorded.
  await React.act(async () =>
    manager.callbacks.onError({
      code: "LIMIT_REACHED",
      title: "Streaming Error",
      description: "Failed to start streaming: Weekly word limit reached",
    })
  );
  const [pill] = pills(toasts);
  assert.equal(pill.title, LIMIT_TITLE);
  assert.equal(pill.description, LIMIT_DESCRIPTION, "never the API's English");
  assert.equal(pill.variant, "default", "a notice, not a failure");
  assert.deepEqual(
    pill.actions.map((action) => action.label),
    [UPGRADE]
  );

  pill.actions[0].onClick();
  assert.deepEqual(opened, ["upgradePrompt"]);
});

test("a refused batch recording that History kept says it can be transcribed after upgrading", async (t) => {
  const { manager, toasts } = await mountHook(t);

  await React.act(async () =>
    manager.callbacks.onError({
      code: "LIMIT_REACHED",
      title: "Transcription Error",
      description: "Transcription failed: Weekly Cloud word limit reached",
      recordingKept: true,
    })
  );
  const [pill] = pills(toasts);
  assert.equal(pill.title, LIMIT_TITLE);
  assert.equal(pill.description, KEPT_DESCRIPTION);
  assert.deepEqual(
    pill.actions.map((action) => action.label),
    [UPGRADE]
  );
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
  assert.equal(notice.title, LIMIT_TITLE);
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

// The gate runs in the start path, so these mount the hook over the real
// settings and policy stores with a fake AudioManager that records its starts.
const START_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.voiceAgentRequested = false;
    this.translationRequested = false;
    this.sttConfig = { success: true };
    globalThis.__limitGateManager = this;
  }
  getState() { return { isRecording: false, isProcessing: false, isStreaming: false }; }
  setCallbacks(callbacks) { this.callbacks = callbacks; }
  setVoiceAgentRequested() {}
  setTranslationRequested() {}
  shouldUseStreaming() { return globalThis.__limitGateStreaming === true; }
  getStreamingProviderName() { return "hosted-stt"; }
  isSttConfigStale() { return false; }
  prepareMicCapture() {}
  cancelPreparedMicCapture() {}
  async startRecording() { globalThis.__limitGateStarts.push("batch"); return false; }
  async startStreamingRecording() { globalThis.__limitGateStarts.push("streaming"); return false; }
  cleanup() {}
}
`;

async function mountStartHook(t, { cloudUsage, streaming = false }) {
  let root = null;
  globalThis.__limitGateStarts = [];
  globalThis.__limitGateStreaming = streaming;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__limitGateManager;
    delete globalThis.__limitGateStarts;
    delete globalThis.__limitGateStreaming;
  });
  const toasts = [];
  const usageChecks = [];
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
        captureDictationTarget: async () => {},
        notifyLimitReached: NOOP,
        openSettingsSection: async () => ({ success: true }),
        cloudUsage: () => {
          usageChecks.push(true);
          return cloudUsage();
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-limit-upgrade-gate-",
    noExternal: ["react-i18next"],
    mockModules: {
      "/helpers/audioManager": START_MANAGER_SOURCE,
      "/utils/logger":
        "const noop = () => {}; export default { trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop, logReasoning: noop };",
      "react-i18next": I18N_KEYS,
    },
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    useLocalWhisper: false,
    cloudTranscriptionMode: "openwhispr",
    isSignedIn: true,
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");

  const hook = {};
  // A stable toast: the hook rebuilds its AudioManager when the toast changes.
  const toast = (entry) => toasts.push(entry);
  function Harness() {
    hook.api = useAudioRecording(toast, { onDemoEvent: NOOP });
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const manager = globalThis.__limitGateManager;
  const start = async () => {
    let started;
    await React.act(async () => {
      started = await hook.api.startRecording();
    });
    return started;
  };
  // A streaming start refused at the limit is how this window learns of it.
  const refuseAtLimit = () =>
    React.act(async () => manager.callbacks.onError({ code: "LIMIT_REACHED" }));
  return { start, refuseAtLimit, toasts, usageChecks };
}

const AT_LIMIT = { success: true, isSubscribed: false, wordsUsed: 2040, limit: 2000 };
const UNDER_LIMIT = { success: true, isSubscribed: false, wordsUsed: 1240, limit: 2000 };
const SUBSCRIBED = { success: true, isSubscribed: true, wordsUsed: 5200, limit: -1 };

test("a batch dictation is not started once the weekly limit holds", async (t) => {
  const { start, refuseAtLimit, toasts, usageChecks } = await mountStartHook(t, {
    cloudUsage: async () => AT_LIMIT,
  });

  await refuseAtLimit();
  toasts.length = 0;
  assert.equal(await start(), false);

  assert.equal(usageChecks.length, 1);
  assert.deepEqual(globalThis.__limitGateStarts, [], "nothing recorded");
  const [pill] = pills(toasts);
  assert.equal(pill.title, LIMIT_TITLE);
  assert.equal(pill.description, LIMIT_DESCRIPTION);
  assert.equal(pill.variant, "default");
  assert.deepEqual(
    pill.actions.map((action) => action.label),
    [UPGRADE]
  );
});

for (const [name, cloudUsage] of [
  ["after an upgrade", async () => SUBSCRIBED],
  ["once words are back", async () => UNDER_LIMIT],
]) {
  test(`a batch dictation starts ${name}, and the next one doesn't ask again`, async (t) => {
    const { start, refuseAtLimit, toasts, usageChecks } = await mountStartHook(t, { cloudUsage });

    await refuseAtLimit();
    toasts.length = 0;
    await start();
    await start();

    assert.deepEqual(globalThis.__limitGateStarts, ["batch", "batch"]);
    assert.equal(usageChecks.length, 1);
    assert.deepEqual(pills(toasts), []);
  });
}

for (const [name, cloudUsage] of [
  ["the check fails", async () => ({ success: false, code: "SERVER_ERROR" })],
  ["the check throws", async () => Promise.reject(new Error("IPC closed"))],
  ["the check takes too long", () => new Promise(() => {})],
]) {
  test(`a batch dictation starts when ${name}`, async (t) => {
    const { start, refuseAtLimit, toasts, usageChecks } = await mountStartHook(t, { cloudUsage });

    await refuseAtLimit();
    toasts.length = 0;
    await start();
    await start();

    assert.deepEqual(globalThis.__limitGateStarts, ["batch", "batch"]);
    assert.equal(usageChecks.length, 2, "no answer leaves the next start asking again");
    assert.deepEqual(pills(toasts), []);
  });
}

test("a dictation starts without asking when this window hasn't seen the limit", async (t) => {
  const { start, usageChecks } = await mountStartHook(t, { cloudUsage: async () => AT_LIMIT });

  await start();

  assert.deepEqual(globalThis.__limitGateStarts, ["batch"]);
  assert.equal(usageChecks.length, 0);
});

test("a streaming dictation is left to the token mint, which refuses before any speech", async (t) => {
  const { start, refuseAtLimit, usageChecks } = await mountStartHook(t, {
    cloudUsage: async () => AT_LIMIT,
    streaming: true,
  });

  await refuseAtLimit();
  await start();

  assert.deepEqual(globalThis.__limitGateStarts, ["streaming"]);
  assert.equal(usageChecks.length, 0);
});
