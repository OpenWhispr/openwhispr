const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const copy = require("../../src/locales/en/translation.json").transforms.errors;
const SELECTION = { status: "selected", sessionId: "session-1", text: "teh text" };

const FAKE_AUDIO_MANAGER_SOURCE = `
export default class FakeAudioManager {
  constructor() {
    this.state = { isRecording: false, isProcessing: false };
    this.starts = 0;
    this.pastes = [];
    globalThis.__transform.manager = this;
  }
  setCallbacks() {}
  getState() { return this.state; }
  shouldUseStreaming() { return false; }
  isSttConfigStale() { return false; }
  invalidateSttConfig() {}
  setVoiceAgentRequested() {}
  setTranslationRequested() {}
  async startRecording() { this.starts += 1; return true; }
  async safePaste(text, options) { this.pastes.push([text, options]); return { pasted: true }; }
  cancelProcessing() { this.cancelled = true; return true; }
  cleanup() {}
}
`;

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function mount(t, { settings = {}, api = {} } = {}) {
  let root = null;
  // One ordered record of everything the hook asks main to do.
  const calls = [];
  const toasts = [];
  const runs = [];
  const scopeListeners = new Set();
  let runTransform = null;
  let cancelPreparation = null;
  globalThis.__transform = {
    manager: null,
    run(options) {
      const reply = deferred();
      runs.push({ ...options, ...reply });
      return reply.promise;
    },
  };
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__transform;
  });

  const answers = {
    getActiveAccountScope: { accountId: "account-a", authGeneration: 1 },
    getSttConfig: { success: true },
    dictationLifecycleStateChanged: true,
    registerCancelHotkey: undefined,
    unregisterCancelHotkey: undefined,
    hideWindow: undefined,
    captureSelectedText: SELECTION,
    cancelSelectionEdit: undefined,
    replaceSelectedText: { success: true },
    writeClipboard: { success: true },
    ...api,
  };
  const bridge = Object.fromEntries(
    Object.entries(answers).map(([name, answer]) => [
      name,
      async (...args) => {
        calls.push([name, ...args]);
        return typeof answer === "function" ? answer(...args) : answer;
      },
    ])
  );
  const noopDispose = () => () => {};
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onStopDictation: noopDispose,
        onRunTransform: (handler) => {
          runTransform = handler;
          return () => {};
        },
        onCancelDictationPreparation: (handler) => {
          cancelPreparation = handler;
          return () => {};
        },
        onActiveAccountScopeChanged: (listener) => {
          scopeListeners.add(listener);
          return () => scopeListeners.delete(listener);
        },
        ...bridge,
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-transform-hook-",
    mockModules: {
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
      "/utils/visualFrame": "export async function waitForVisualFrames() {}",
      "/helpers/audioManager": FAKE_AUDIO_MANAGER_SOURCE,
      "/services/runTransform":
        "export const runTransformOnText = (options) => globalThis.__transform.run(options);",
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  useSettingsStore.setState({
    useLocalWhisper: true,
    pauseMediaOnDictation: false,
    keepTranscriptionInClipboard: false,
    toneStyleEnabled: false,
    ...settings,
  });

  let recording;
  const toast = (value) => toasts.push(value);
  const options = {};
  function Harness() {
    recording = useAudioRecording(toast, options);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  calls.length = 0;

  const settle = (action) =>
    React.act(async () => {
      await action?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  return {
    calls,
    i18n,
    toasts,
    runs,
    settle,
    manager: globalThis.__transform.manager,
    recording: () => recording,
    names: () => calls.map(([name]) => name),
    lifecycles: () =>
      calls.filter(([name]) => name === "dictationLifecycleStateChanged").map(([, state]) => state),
    press: (transformId = "polish") => settle(() => runTransform({ transformId })),
    cancelPreparation: () => settle(() => cancelPreparation?.()),
    broadcastScope: (scope) => settle(() => scopeListeners.forEach((listener) => listener(scope))),
  };
}

test("a transform replaces the selection, with hotkeys and Escape free before the paste ends", async (t) => {
  const paste = deferred();
  const h = await mount(t, { api: { replaceSelectedText: () => paste.promise } });
  await h.press();
  assert.equal(h.recording().isProcessing, true);
  assert.equal(h.runs[0].selectedText, SELECTION.text);
  assert.deepEqual(h.lifecycles(), ["preparing", "processing"]);
  assert.deepEqual(
    h.calls.find(([name]) => name === "registerCancelHotkey"),
    ["registerCancelHotkey", "Escape"]
  );

  await h.settle(() => h.runs[0].resolve("the text"));
  assert.deepEqual(
    h.calls.find(([name]) => name === "replaceSelectedText"),
    ["replaceSelectedText", "session-1", "the text", { restoreClipboard: true }]
  );
  assert.equal(h.lifecycles().at(-1), "idle", "main hears idle while the clipboard restores");
  assert.ok(h.names().includes("unregisterCancelHotkey"));
  assert.equal(h.recording().isProcessing, true, "the pill stays until the paste settles");

  await h.settle(() => paste.resolve({ success: true }));
  assert.equal(h.recording().isProcessing, false);
  assert.deepEqual(h.toasts, []);
  assert.equal(h.names().includes("cancelSelectionEdit"), false);
  assert.equal(h.names().includes("writeClipboard"), false);
});

test("a transform that follows Tone & Style looks up the app and the user's rule for it", async (t) => {
  const target = { appCategory: "email", matchedRuleId: "rule-1" };
  const match = { kind: "site", urlHost: "mail.example.com" };
  const lookups = (h) => h.calls.filter(([name]) => name === "resolveDictationTarget");
  const h = await mount(t, {
    api: { resolveDictationTarget: target },
    settings: {
      appDictationRules: [{ id: "rule-1", enabled: true, match, style: { mode: "raw" } }],
    },
  });
  await h.press();
  assert.deepEqual(lookups(h), [["resolveDictationTarget", [{ id: "rule-1", match }]]]);
  assert.deepEqual(h.runs[0].target, target);
  await h.settle(() => h.runs[0].resolve("the text"));

  await h.press("prompt-engineer");
  assert.equal(lookups(h).length, 1, "a transform that keeps its own tone asks nothing");
  assert.equal(h.runs[1].target, null);
});

test("a rewrite that can't replace its selection is kept on the clipboard", async (t) => {
  const h = await mount(t, {
    api: { replaceSelectedText: { success: false, code: "target_changed" } },
  });
  await h.press();
  await h.settle(() => h.runs[0].resolve("the text"));
  assert.deepEqual(h.calls.at(-1), ["writeClipboard", "the text"]);
  const [pill] = h.toasts;
  assert.equal(pill.title, copy.replaceFailedTitle);
  assert.equal(pill.description, `${copy.targetChanged}\n${copy.copiedToClipboard}`);
});

for (const [reason, writeClipboard] of [
  ["only XWayland apps could read it", { success: true, xwaylandOnly: true }],
  ["the copy failed", { success: false }],
  ["the copy threw", () => Promise.reject(new Error("clipboard unavailable"))],
]) {
  test(`a rewrite stays on a pill that doesn't time out when ${reason}`, async (t) => {
    const h = await mount(t, {
      api: { replaceSelectedText: () => Promise.reject(new Error("ipc")), writeClipboard },
    });
    await h.press();
    await h.settle(() => h.runs[0].resolve("the text"));
    const [pill] = h.toasts;
    assert.equal(pill.description, copy.replaceFailed);
    assert.equal(pill.duration, 0);
  });
}

test("Retry pastes the kept rewrite again and never records", async (t) => {
  const h = await mount(t, {
    api: { replaceSelectedText: { success: false, code: "modifiers_held" } },
  });
  await h.press();
  await h.settle(() => h.runs[0].resolve("  the text\n"));
  const [pill] = h.toasts;
  assert.equal(pill.description, `${copy.heldKeys}\n${copy.copiedToClipboard}`);
  const retry = pill.actions.find(({ label }) => label === "Retry");
  await h.settle(() => retry.onClick());
  assert.deepEqual(h.manager.pastes, [["  the text\n", { restoreClipboard: true, raw: true }]]);
  assert.equal(h.manager.starts, 0);
});

test("Escape drops the reply, releases the selection and frees the next press", async (t) => {
  const h = await mount(t);
  await h.press();
  await h.settle(() => assert.equal(h.recording().cancelProcessing(), true));
  assert.equal(h.runs[0].signal.aborted, true);
  assert.equal(h.recording().isProcessing, false);
  assert.equal(h.lifecycles().at(-1), "idle");
  await h.settle(() => h.runs[0].resolve("late"));
  assert.equal(h.names().includes("replaceSelectedText"), false);
  assert.deepEqual(
    h.calls.filter(([name]) => name === "cancelSelectionEdit"),
    [["cancelSelectionEdit", "session-1"]]
  );
  assert.deepEqual(h.toasts, []);
  await h.press();
  assert.equal(h.runs.length, 2);
});

// Main sends the cancel key's message when the control panel loads too.
test("cancelTransform stops a transform and leaves a dictation being transcribed alone", async (t) => {
  const h = await mount(t);
  await h.settle(() => assert.equal(h.recording().cancelTransform(), false));
  assert.equal(h.manager.cancelled, undefined);
  await h.press();
  await h.settle(() => assert.equal(h.recording().cancelTransform(), true));
  assert.equal(h.runs[0].signal.aborted, true);
  assert.equal(h.manager.cancelled, undefined);
});

test("a token rotation leaves a transform running; another account stops it and says why", async (t) => {
  const h = await mount(t);
  await h.press();
  await h.broadcastScope({ accountId: "account-a", authGeneration: 2 });
  assert.equal(h.runs[0].signal.aborted, false);
  await h.broadcastScope({ accountId: "account-b", authGeneration: 3 });
  assert.equal(h.runs[0].signal.aborted, true);
  assert.deepEqual(h.toasts, [
    { title: "Polish didn't run", description: copy.workspaceChanged, variant: "destructive" },
  ]);
  await h.settle(() => h.runs[0].resolve("the text"));
  assert.equal(h.names().includes("replaceSelectedText"), false);
});

test("a press with nothing selected says so and frees the hotkeys", async (t) => {
  const h = await mount(t, { api: { captureSelectedText: { status: "none" } } });
  await h.press();
  assert.deepEqual(
    h.calls.filter(([name]) => name === "captureSelectedText"),
    [["captureSelectedText", { fallbackToClipboard: true }]]
  );
  assert.equal(h.runs.length, 0);
  assert.equal(h.toasts[0].title, "Polish didn't run");
  assert.equal(h.toasts[0].description, copy.selectTextFirst);
  assert.equal(h.lifecycles().at(-1), "idle");
});

test("a failed reply says so without the raw message and frees the hotkeys", async (t) => {
  const h = await mount(t);
  await h.press();
  await h.settle(() => h.runs[0].reject(new Error("socket hang up")));
  assert.equal(h.toasts[0].title, "Polish failed");
  assert.equal(h.toasts[0].description, copy.failedGeneric);
  assert.equal(h.lifecycles().at(-1), "idle");
  assert.deepEqual(
    h.calls.filter(([name]) => name === "cancelSelectionEdit"),
    [["cancelSelectionEdit", "session-1"]]
  );
});

test("a pending transform reports errors and the preset name in the new UI language", async (t) => {
  const h = await mount(t);
  await h.press();
  const fr = require("../../src/locales/fr/translation.json");
  h.i18n.addResourceBundle("fr", "translation", fr);
  await h.settle(() => h.i18n.changeLanguage("fr"));
  assert.equal(h.runs[0].signal.aborted, false);
  await h.settle(() => h.runs[0].reject(new Error("socket hang up")));
  assert.equal(
    h.toasts[0].title,
    h.i18n.t("transforms.errors.failedTitle", { name: fr.transforms.presets.polish.name })
  );
  assert.equal(h.toasts[0].description, fr.transforms.errors.failedGeneric);
});

test("a press does nothing during a dictation or another transform", async (t) => {
  const h = await mount(t);
  h.manager.state = { isRecording: true, isProcessing: false };
  await h.press();
  assert.deepEqual(h.calls, []);
  h.manager.state = { isRecording: false, isProcessing: false };
  await h.press();
  await h.press("prompt-engineer");
  assert.equal(h.runs.length, 1);
});

test("a press main refuses never takes Escape or reads the selection", async (t) => {
  const h = await mount(t, { api: { dictationLifecycleStateChanged: false } });
  await h.press();
  assert.equal(h.names().includes("registerCancelHotkey"), false);
  assert.equal(h.names().includes("captureSelectedText"), false);
  assert.equal(h.recording().isProcessing, false);
});

for (const floatingIconAutoHide of [false, true]) {
  test(`a shortcut for a deleted transform ${floatingIconAutoHide ? "hides" : "keeps"} the pill with auto-hide ${floatingIconAutoHide ? "on" : "off"}`, async (t) => {
    const h = await mount(t, { settings: { floatingIconAutoHide } });
    await h.press("custom_gone");
    assert.deepEqual(h.calls, floatingIconAutoHide ? [["hideWindow", { onlyIfIdle: true }]] : []);
  });
}

test("cancel-dictation-preparation does not poison an active transform run", async (t) => {
  const h = await mount(t);
  await h.press();
  await h.cancelPreparation();
  assert.equal(h.runs[0].signal.aborted, false);
  await h.settle(() => h.runs[0].resolve("the text"));
  assert.deepEqual(
    h.calls.filter(([name]) => name === "replaceSelectedText"),
    [["replaceSelectedText", "session-1", "the text", { restoreClipboard: true }]]
  );
});
