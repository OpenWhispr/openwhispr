const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");
const permission = {
  title: "Paste Error",
  code: "ACCESSIBILITY_PERMISSION_REQUIRED",
  clipboardCopied: true,
};
const finalText = "  Final translated text\nwith spacing  ";

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function mount(t, osVersion) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__pasteRecoveryManager;
  });
  const toasts = [],
    writes = [],
    shown = [],
    hidden = [],
    dismissed = [];
  let settingsCalls = 0;
  const noopDispose = () => () => {};
  const { window } = installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getPlatform: () => "darwin",
        getSystemInfo: () => ({ osVersion }),
        onToggleDictation: noopDispose,
        onToggleVoiceAgent: noopDispose,
        onToggleTranslation: noopDispose,
        onStartDictation: noopDispose,
        onStopDictation: noopDispose,
        hideDictationPreview: async () => hidden.push(true),
        completeDictationPreview: async () => {},
        dictationLifecycleStateChanged: async () => true,
        openAccessibilitySettings: async () => {
          settingsCalls += 1;
          return { success: true };
        },
        writeClipboard: async (text) => {
          writes.push(text);
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-paste-recovery-hook-",
    mockModules: {
      "/utils/logger": "export default { debug() {}, info() {}, warn() {}, error() {} };",
      "/utils/visualFrame": "export async function waitForVisualFrames() {}",
      "/helpers/audioManager": `export default class FakeAudioManager {
      constructor() { this.voiceAgentRequested=false; this.sttConfig={success:true}; this.streamingFinalText="raw words"; this.starts=0; this.saves=0; globalThis.__pasteRecoveryManager=this; }
      setCallbacks(callbacks) { this.callbacks=callbacks; }
      getState() { return { isRecording:false, isProcessing:false }; }
      shouldUseStreaming() { return false; }
      isSttConfigStale() { return false; }
      setVoiceAgentRequested(value) { this.voiceAgentRequested=value; }
      setTranslationRequested() {}
      async startRecording() { this.starts+=1; return true; }
      async safePaste(text) { this.callbacks.onError({title:"Paste Error",code:"ACCESSIBILITY_PERMISSION_REQUIRED",clipboardCopied:true,transcript:text}); return { pasted:false }; }
      async saveTranscription() { this.saves+=1; return true; }
      cleanup() {}
    }`,
    },
  });
  const { useAudioRecording } = await vite.ssrLoadModule("/hooks/useAudioRecording.js");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  useSettingsStore.setState({
    autoPasteEnabled: false,
    keepTranscriptionInClipboard: false,
    snippets: [],
    useLocalWhisper: true,
    pauseMediaOnDictation: false,
  });
  let recording;
  const toast = (value) => toasts.push(value);
  const options = {
    onShowTranscript: (value) => shown.push(value),
    dismissDictationError: () => dismissed.push(true),
  };
  function Harness() {
    recording = useAudioRecording(toast, options);
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  const manager = globalThis.__pasteRecoveryManager;
  return {
    toasts,
    writes,
    shown,
    hidden,
    dismissed,
    manager,
    settings: useSettingsStore,
    api: window.electronAPI,
    recording: () => recording,
    settingsCalls: () => settingsCalls,
    changeLanguage: async (language) => React.act(async () => i18n.changeLanguage(language)),
    error: async (error = { ...permission, transcript: finalText }) =>
      React.act(async () => manager.callbacks.onError(error)),
    remount: async () => {
      await React.act(async () => root.unmount());
      root = createRoot(container);
      await React.act(async () => root.render(React.createElement(Harness)));
      return globalThis.__pasteRecoveryManager;
    },
    unmount: async () => {
      await React.act(async () => root.unmount());
      root = null;
    },
  };
}

test("permission recovery preserves final text and keeps Settings and Copy on the same card", async (t) => {
  const h = await mount(t);
  await h.error();
  const card = h.toasts.at(-1);
  assert.equal(card.duration, 0);
  assert.equal(card.dismissible, true);
  assert.equal(card.presentation, "dictation-error");
  assert.equal(card.actions[0].icon, "settings");
  assert.equal(card.actions[1].icon, "copy");
  assert.equal(card.actions[0].dismissOnClick, false);
  assert.equal(card.actions[1].dismissOnClick, false);
  await card.actions[0].onClick();
  assert.equal(h.settingsCalls(), 1);
  assert.equal(await card.actions[1].onClick(), true);
  assert.deepEqual(h.writes, [finalText]);
  assert.equal(h.toasts.length, 1);
  assert.equal(h.manager.starts, 0);
  assert.deepEqual(h.shown, []);
  assert.deepEqual(h.hidden, []);
});

test("a visible permission card keeps its actions working after changing the app language", async (t) => {
  const h = await mount(t);
  await h.error();
  const card = h.toasts.at(-1);
  const copy = deferred();
  h.api.writeClipboard = async (text) => {
    h.writes.push(text);
    return copy.promise;
  };
  const pendingCopy = card.actions[1].onClick();
  await h.changeLanguage("de");
  copy.resolve({ success: true });
  assert.equal(await pendingCopy, true);
  assert.equal(h.toasts.length, 1);
  await card.actions[0].onClick();
  assert.equal(h.settingsCalls(), 1);
  assert.equal(await card.actions[1].onClick(), true);
  assert.deepEqual(h.writes, [finalText, finalText]);
});

test("copy reports only strict bridge success and never falls back or replaces the card", async (t) => {
  const h = await mount(t);
  await h.error();
  const copy = h.toasts.at(-1).actions[1];
  for (const result of [true, false, undefined, "reject", "absent"]) {
    h.api.writeClipboard =
      result === "absent"
        ? undefined
        : async () => {
            if (result === "reject") throw new Error("locked");
            return result === undefined ? undefined : { success: result };
          };
    assert.equal(await copy.onClick(), result === true);
  }
  assert.equal(h.toasts.length, 1);
  assert.equal(h.settingsCalls(), 0);
  assert.equal(h.manager.starts, 0);
  for (const transcript of ["", " \n "]) {
    await h.error({ ...permission, transcript });
    assert.equal(h.toasts.at(-1).actions.length, 1);
    assert.doesNotMatch(h.toasts.at(-1).description, /Copy your text/);
    assert.equal(h.toasts.at(-1).descriptionHotkey, undefined);
  }
});

test("Settings failures retain a persistent manual path and exact-text copy", async (t) => {
  const h = await mount(t);
  for (const result of [false, undefined, "reject", "absent"]) {
    h.api.openAccessibilitySettings =
      result === "absent"
        ? undefined
        : async () => {
            if (result === "reject") throw new Error("unavailable");
            return result === undefined ? undefined : { success: result };
          };
    await h.error();
    await h.toasts.at(-1).actions[0].onClick();
    const fallback = h.toasts.at(-1);
    assert.match(fallback.description, /Couldn't open Settings/);
    assert.match(fallback.description, /System Settings.*Accessibility/);
    assert.equal(fallback.duration, 0);
    assert.equal(fallback.dismissible, true);
    assert.equal(await fallback.actions[1].onClick(), true);
    assert.equal(h.writes.at(-1), finalText);
  }
  h.api.openAccessibilitySettings = async () => ({ success: true });
  const count = h.toasts.length;
  await h.toasts.at(-1).actions[0].onClick();
  assert.equal(h.toasts.length, count, "fallback action remains usable");
});

test("a start that does not begin recording leaves the permission card working", async (t) => {
  const h = await mount(t);
  await h.error();
  const card = h.toasts.at(-1);
  h.manager.startRecording = async () => false;
  await React.act(async () => assert.equal(await h.recording().startRecording(), false));
  assert.deepEqual(h.dismissed, []);
  await card.actions[0].onClick();
  assert.equal(h.settingsCalls(), 1);
  assert.equal(await card.actions[1].onClick(), true);
  assert.deepEqual(h.writes, [finalText]);
});

test("a Settings failure during a recording start does not re-show the card", async (t) => {
  const h = await mount(t);
  await h.error();
  const card = h.toasts.at(-1);
  const started = deferred();
  h.manager.startRecording = () => started.promise;
  h.api.openAccessibilitySettings = async () => ({ success: false });
  let starting;
  await React.act(async () => {
    starting = h.recording().startRecording();
  });
  await card.actions[0].onClick();
  assert.equal(h.toasts.length, 1);
  await React.act(async () => {
    started.resolve(true);
    await starting;
  });
  assert.equal(h.dismissed.length, 1);
});

for (const transition of ["close", "newer error", "start", "complete", "unmount"]) {
  test(`late Settings and Copy results cannot survive ${transition}`, async (t) => {
    const h = await mount(t);
    await h.error();
    const old = h.toasts.at(-1);
    const settings = deferred(),
      copy = deferred();
    let launches = 0,
      writes = 0;
    h.api.openAccessibilitySettings = () => {
      launches += 1;
      return settings.promise;
    };
    h.api.writeClipboard = () => {
      writes += 1;
      return copy.promise;
    };
    const pendingSettings = old.actions[0].onClick();
    await old.actions[0].onClick();
    assert.equal(launches, 1);
    const pendingCopy = old.actions[1].onClick();
    if (transition === "close") old.onClose();
    if (transition === "newer error") {
      await h.error({ ...permission, transcript: "new final text" });
      old.onClose();
    }
    if (transition === "start") {
      await React.act(async () => assert.equal(await h.recording().startRecording(), true));
      assert.equal(h.manager.starts, 1);
    }
    if (transition === "complete") {
      await React.act(async () =>
        h.manager.callbacks.onTranscriptionComplete({
          success: true,
          text: "new text",
          source: "local",
        })
      );
      assert.equal(h.dismissed.length, 1);
    }
    if (transition === "unmount") await h.unmount();
    const count = h.toasts.length;
    settings.reject(new Error("late"));
    copy.resolve({ success: true });
    await pendingSettings;
    assert.equal(await pendingCopy, undefined);
    await old.actions[1].onClick();
    assert.equal(writes, 1, "already stale copy does not dispatch");
    assert.equal(h.toasts.length, count);
    if (transition === "newer error") {
      const actual = [];
      h.api.writeClipboard = async (text) => {
        actual.push(text);
        return { success: true };
      };
      assert.equal(await h.toasts.at(-1).actions[1].onClick(), true);
      assert.deepEqual(actual, ["new final text"]);
    }
  });
}

test("generic errors retain Retry, transcript and the platform's paste guidance", async (t) => {
  const h = await mount(t);
  const guidance = "Please install xdotool or paste manually with Ctrl+V.";
  await h.error({ title: "Paste Error", code: "PASTE_FAILED", description: guidance });
  const card = h.toasts.at(-1);
  assert.equal(card.title, "Couldn't paste automatically");
  assert.equal(card.actions[0].icon, "retry");
  assert.equal(card.actions[1].icon, "transcript");
  assert.equal(card.description, guidance);
  assert.equal(card.duration, undefined);
  assert.equal(card.dismissible, undefined);
  assert.equal(typeof card.onClose, "function");
  card.actions[1].onClick();
  assert.deepEqual(h.shown, ["raw words"]);
  await h.error({
    title: "Other error",
    description: "details",
    technicalDetails: { provider: "openai", status: 401 },
  });
  assert.equal(h.hidden.length, 1);
  const detailed = h.toasts.at(-1);
  const copyDetails = detailed.actions.find((a) => a.icon === "copy");
  assert.equal(await copyDetails.onClick(), true);
  assert.equal(h.writes.length, 1);
  detailed.onClose();
  assert.equal(
    await copyDetails.onClick(),
    undefined,
    "closing the error card retires Copy details"
  );
  assert.equal(h.writes.length, 1);
});

test("completed batch and streaming dictations are saved when automatic paste is denied", async (t) => {
  const h = await mount(t);
  h.settings.setState({ autoPasteEnabled: true });
  for (const source of ["local", "streaming"]) {
    await React.act(async () =>
      h.manager.callbacks.onTranscriptionComplete({
        success: true,
        text: "final result",
        rawText: "raw input",
        source,
      })
    );
    assert.equal(h.toasts.at(-1).actions[1].icon, "copy");
  }
  assert.equal(h.manager.saves, 2);
});

async function clipboardFallback(t, osVersion) {
  const h = await mount(t, osVersion);
  globalThis.window.localStorage.setItem("accessibilitySkipped", "true");
  h.settings.setState({ autoPasteEnabled: true });
  h.manager.safePaste = async (_text, options) => {
    assert.equal(options.allowClipboardFallback, true);
    return { pasted: false, reason: "accessibility-missing" };
  };
  h.complete = (source = "local") =>
    React.act(async () =>
      h.manager.callbacks.onTranscriptionComplete({ success: true, text: finalText, source })
    );
  return h;
}

test("macOS 27.3 paste recovery points to app control even when Settings fails to open", async (t) => {
  const h = await clipboardFallback(t, "27.3");
  await h.complete();
  const copied = h.toasts.at(-1);
  assert.match(copied.description, /Cmd\+V/);
  assert.match(copied.description, /System & App Protection Override/);
  assert.doesNotMatch(copied.description, /Accessibility/);

  await h.error();
  const denied = h.toasts.at(-1);
  assert.match(denied.description, /System & App Protection Override/);
  h.api.openAccessibilitySettings = async () => ({ success: false });
  await denied.actions[0].onClick();
  const failure = h.toasts.at(-1);
  assert.match(failure.description, /Couldn’t open settings/);
  assert.match(failure.description, /System & App Protection Override/);
  assert.doesNotMatch(failure.description, /Accessibility/);
});

test("macOS 27.3 per-app paste denial names the unauthorized target app once per app", async (t) => {
  const h = await clipboardFallback(t, "27.3");
  let currentApp = "Mail";
  h.manager.safePaste = async () => ({
    pasted: false,
    reason: "accessibility-missing",
    targetAppName: currentApp,
    appControlScoped: true,
  });
  await h.complete();
  const copied = h.toasts.at(-1);
  assert.equal(copied.variant, "default");
  assert.match(copied.description, /Cmd\+V/);
  assert.match(copied.description, /Mail/);
  assert.match(copied.description, /System & App Protection Override/);

  // Second dictation into the same excluded app stays quiet.
  const countAfterMail = h.toasts.length;
  await h.complete();
  assert.equal(h.toasts.length, countAfterMail);

  // Switching to a different excluded app notifies once for that app.
  currentApp = "Notes";
  await h.complete();
  assert.equal(h.toasts.length, countAfterMail + 1);
  assert.match(h.toasts.at(-1).description, /Notes/);

  await React.act(async () =>
    h.manager.callbacks.onError({
      title: "Paste Error",
      code: "ACCESSIBILITY_PERMISSION_REQUIRED",
      clipboardCopied: true,
      transcript: finalText,
      targetAppName: "Mail",
    })
  );
  const denied = h.toasts.at(-1);
  assert.match(denied.description, /Mail/);
  assert.match(denied.description, /System & App Protection Override/);
});

test("skipped Accessibility reports copied, not pasted after batch and streaming dictation", async (t) => {
  const h = await clipboardFallback(t);
  for (const source of ["local", "streaming"]) {
    h.toasts.length = 0;
    await h.complete(source);
    const card = h.toasts.at(-1);
    assert.ok(card, "clipboard fallback must be visible");
    assert.equal(card.title, "Copied, not pasted");
    assert.equal(card.variant, "default");
    assert.match(card.description, /Accessibility/);
    assert.match(card.description, /Cmd\+V/);
    assert.doesNotMatch(card.description, /Copy your text below/);
    assert.equal(card.duration, 0);
    assert.equal(card.dismissible, true);
    assert.deepEqual(
      card.actions.map((a) => a.label),
      ["Open Settings", "Don't show again"]
    );
    await card.actions[0].onClick();
    assert.equal(h.manager.saves, 1);
    h.manager = await h.remount();
    h.manager.safePaste = async () => ({ pasted: false, reason: "accessibility-missing" });
  }
  assert.equal(h.settingsCalls(), 2);
  assert.deepEqual(h.writes, []);
});

test("the copied notice shows once per launch and every dictation is still saved", async (t) => {
  const h = await clipboardFallback(t);
  await h.complete();
  assert.equal(h.toasts.length, 1);
  h.toasts.at(-1).onClose();
  await h.complete();
  assert.equal(h.toasts.length, 1, "closing the card does not bring it back on the next dictation");
  assert.equal(h.manager.saves, 2);
  assert.equal(globalThis.window.localStorage.getItem("pastePermissionNoticeDismissed"), null);
  h.manager = await h.remount();
  h.manager.safePaste = async () => ({ pasted: false, reason: "accessibility-missing" });
  await h.complete();
  assert.equal(h.toasts.length, 2, "the next launch shows it again until Don't show again");
});

test("Don't show again persists across hook remounts without changing clipboard fallback", async (t) => {
  const h = await clipboardFallback(t);
  await h.complete();
  assert.ok(h.toasts.at(-1));
  await h.toasts.at(-1).actions[1].onClick();
  h.toasts.at(-1).onClose();
  assert.equal(globalThis.window.localStorage.getItem("accessibilitySkipped"), "true");
  h.manager = await h.remount();
  h.manager.safePaste = async () => ({ pasted: false, reason: "accessibility-missing" });
  await h.complete();
  assert.equal(h.toasts.length, 1);
  assert.equal(h.manager.saves, 1);
});

test("successful paste clears skipped Accessibility flags while failed paste preserves them", async (t) => {
  const h = await clipboardFallback(t);
  globalThis.window.localStorage.setItem("pastePermissionNoticeDismissed", "true");
  let seenFallback = null;
  let nextOutcome = { pasted: false, reason: "accessibility-missing" };
  h.manager.safePaste = async (_text, options) => {
    seenFallback = options.allowClipboardFallback;
    return nextOutcome;
  };

  await h.complete();
  assert.equal(seenFallback, true);
  assert.equal(globalThis.window.localStorage.getItem("accessibilitySkipped"), "true");
  assert.equal(globalThis.window.localStorage.getItem("pastePermissionNoticeDismissed"), "true");

  nextOutcome = { pasted: true };
  await h.complete();
  assert.equal(seenFallback, true);
  assert.equal(globalThis.window.localStorage.getItem("accessibilitySkipped"), null);
  assert.equal(globalThis.window.localStorage.getItem("pastePermissionNoticeDismissed"), null);

  await h.complete();
  assert.equal(seenFallback, false);
});

test("successful selection edit and held-back retry both clear skipped Accessibility flags", async (t) => {
  const h = await clipboardFallback(t);
  globalThis.window.localStorage.setItem("pastePermissionNoticeDismissed", "true");

  // Failed selection edit preserves skipped flags.
  h.api.replaceSelectedText = async () => ({ success: false, code: "target_changed" });
  await React.act(async () =>
    h.manager.callbacks.onTranscriptionComplete({
      success: true,
      text: finalText,
      source: "local",
      selectionEdit: { sessionId: "session-1" },
    })
  );
  assert.equal(globalThis.window.localStorage.getItem("accessibilitySkipped"), "true");

  // Successful selection edit clears skipped flags.
  h.api.replaceSelectedText = async () => ({ success: true });
  await React.act(async () =>
    h.manager.callbacks.onTranscriptionComplete({
      success: true,
      text: finalText,
      source: "local",
      selectionEdit: { sessionId: "session-2" },
    })
  );
  assert.equal(globalThis.window.localStorage.getItem("accessibilitySkipped"), null);
  assert.equal(globalThis.window.localStorage.getItem("pastePermissionNoticeDismissed"), null);

  // Held-back paste retry succeeding clears skipped flags too.
  globalThis.window.localStorage.setItem("accessibilitySkipped", "true");
  globalThis.window.localStorage.setItem("pastePermissionNoticeDismissed", "true");
  let pasteCalls = 0;
  h.manager.safePaste = async () => {
    pasteCalls += 1;
    return pasteCalls === 1 ? { pasted: false, reason: "modifiers-held" } : { pasted: true };
  };
  await h.complete();
  assert.equal(globalThis.window.localStorage.getItem("accessibilitySkipped"), "true");
  const retryAction = h.toasts.at(-1).actions.find((action) => action.icon === "retry");
  assert.ok(retryAction, "held-back paste card should offer Retry");
  await React.act(async () => {
    await retryAction.onClick();
  });
  assert.equal(globalThis.window.localStorage.getItem("accessibilitySkipped"), null);
  assert.equal(globalThis.window.localStorage.getItem("pastePermissionNoticeDismissed"), null);
});

test("successful paste, auto-paste off, and unclassified no-ops never warn", async (t) => {
  const h = await clipboardFallback(t);
  for (const outcome of [{ pasted: false }, { pasted: true }]) {
    h.manager.safePaste = async () => outcome;
    await h.complete();
    assert.equal(h.toasts.length, 0);
  }
  h.manager.safePaste = async () => assert.fail("auto-paste is disabled");
  h.settings.setState({ autoPasteEnabled: false, keepTranscriptionInClipboard: true });
  await h.complete();
  assert.equal(h.toasts.length, 0);
  assert.deepEqual(h.writes, [finalText]);
});

test("fallback Settings failure keeps the copied wording and opt-out action", async (t) => {
  const h = await clipboardFallback(t);
  h.api.openAccessibilitySettings = async () => ({ success: false });
  await h.complete();
  assert.ok(h.toasts.at(-1));
  await h.toasts.at(-1).actions[0].onClick();
  const card = h.toasts.at(-1);
  assert.equal(card.title, "Copied, not pasted");
  assert.match(card.description, /Couldn't open Settings/);
  assert.doesNotMatch(card.description, /Copy your text below/);
  assert.equal(card.actions[1].label, "Don't show again");
});

test("a delayed clipboard fallback cannot interrupt a newer dictation", async (t) => {
  const h = await clipboardFallback(t);
  const paste = deferred();
  h.manager.safePaste = () => paste.promise;
  let complete;
  await React.act(async () => {
    complete = h.manager.callbacks.onTranscriptionComplete({
      success: true,
      text: finalText,
      source: "local",
    });
  });
  await React.act(async () => h.recording().startRecording());
  await React.act(async () => {
    paste.resolve({ pasted: false, reason: "accessibility-missing" });
    await complete;
  });
  assert.equal(h.toasts.length, 0);
});

test("a delayed clipboard fallback cannot interrupt a recording that is still preparing", async (t) => {
  const h = await clipboardFallback(t);
  const paste = deferred(),
    start = deferred();
  h.manager.safePaste = () => paste.promise;
  h.manager.startRecording = () => start.promise;
  let complete, starting;
  await React.act(async () => {
    complete = h.manager.callbacks.onTranscriptionComplete({
      success: true,
      text: finalText,
      source: "local",
    });
  });
  await React.act(async () => {
    starting = h.recording().startRecording();
  });
  const hidden = h.hidden.length;
  await React.act(async () => {
    paste.resolve({ pasted: false, reason: "accessibility-missing" });
    await complete;
  });
  assert.equal(h.toasts.length, 0);
  assert.equal(h.hidden.length, hidden);
  await React.act(async () => {
    start.resolve(true);
    await starting;
  });
});
