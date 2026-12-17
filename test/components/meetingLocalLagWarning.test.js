const { createRequire } = require("node:module");
const requireRepo = createRequire(require("node:path").resolve(__dirname, "../../package.json"));
const test = require("node:test");
const assert = require("node:assert/strict");
const React = requireRepo("react");
const { createRoot } = requireRepo("react-dom/client");
const { createRendererServer, installBrowserGlobals, installHookDom, installMicCaptureGlobals } =
  requireRepo("./test/lib/rendererTestHarness");

async function setup(t) {
  let root;
  let store;
  t.after(async () => {
    if (store) await React.act(async () => store.stopRecording());
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__lagToasts;
    delete globalThis.__lagDismissals;
  });
  const listeners = {};
  const openedSettings = [];
  const noop = () => () => {};
  const api = {
    openSettingsSection: async (section) => {
      openedSettings.push(section);
      return { success: true };
    },
    checkSystemAudioAccess: async () => ({
      granted: true,
      status: "granted",
      mode: "native",
      strategy: "native",
    }),
    checkModelStatus: async () => ({ success: true, downloaded: true }),
    meetingTranscriptionStart: async () => ({
      success: true,
      systemAudioMode: "native",
      systemAudioStrategy: "native",
    }),
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async () => ({ success: true }),
    meetingTranscriptionSend() {},
    onMeetingTranscriptionSegment: noop,
    onMeetingSpeakerIdentified: noop,
    onMeetingSpeakersMerged: noop,
    onMeetingSessionSpeakerConfigUpdated: noop,
    onMeetingTranscriptionError: noop,
    onMeetingTranscriptionFatalError: noop,
    onMeetingSystemAudioSilent: noop,
    onMeetingSystemAudioInterrupted(callback) {
      listeners.interrupted = callback;
      return () => {
        if (listeners.interrupted === callback) listeners.interrupted = null;
      };
    },
    onMeetingSystemAudioResumed: noop,
    onMeetingAutoEndRequested: noop,
    onMeetingLocalTranscriptionLagging(callback) {
      listeners.localLagging = callback;
      return () => {
        if (listeners.localLagging === callback) listeners.localLagging = null;
      };
    },
    onMeetingLocalTranscriptionCaughtUp(callback) {
      listeners.localCaughtUp = callback;
      return () => {
        if (listeners.localCaughtUp === callback) listeners.localCaughtUp = null;
      };
    },
  };
  installBrowserGlobals(t, { window: { electronAPI: api } });
  installMicCaptureGlobals(t);
  const container = installHookDom(t);
  globalThis.document.visibilityState = "visible";
  globalThis.document.hidden = false;
  let focused = true;
  globalThis.document.hasFocus = () => focused;
  const events = new Map();
  for (const target of [globalThis.window, globalThis.document]) {
    target.addEventListener = (name, callback) => events.set(name, callback);
    target.removeEventListener = (name, callback) => {
      if (events.get(name) === callback) events.delete(name);
    };
  }
  const setFocused = async (value) => {
    focused = value;
    await React.act(async () => events.get("focus")?.());
  };
  const reveal = async () => {
    globalThis.document.hidden = false;
    globalThis.document.visibilityState = "visible";
    await React.act(async () => events.get("visibilitychange")?.());
  };
  globalThis.__lagToasts = [];
  globalThis.__lagDismissals = [];
  const vite = await createRendererServer(t, {
    cachePrefix: "meeting-local-lag-warning-test-",
    mockModules: {
      "/ui/useToast": `const toast = (props) => { globalThis.__lagToasts.push({ ...props, visibility: globalThis.document.visibilityState }); return String(globalThis.__lagToasts.length); }; const dismiss = (id) => globalThis.__lagDismissals.push(id); export const useToast = () => ({ toast, dismiss });`,
    },
  });
  const { default: Mount } = await vite.ssrLoadModule("/components/MeetingRecordingMount.tsx");
  store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  root = createRoot(container);
  const render = async (visible, strict = false) =>
    React.act(async () =>
      root.render(
        visible
          ? strict
            ? React.createElement(React.StrictMode, null, React.createElement(Mount))
            : React.createElement(Mount)
          : null
      )
    );
  await render(true);
  await React.act(async () =>
    store.startRecording({ noteId: null, noteTitle: null, folderId: null, autoEndEligible: false })
  );
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, true);
  const triggerLag = async (backlogSeconds = 48) =>
    React.act(async () => listeners.localLagging({ backlogSeconds }));
  const triggerCaughtUp = async () => React.act(async () => listeners.localCaughtUp());
  const triggerInterrupt = async () =>
    React.act(async () =>
      listeners.interrupted({
        systemAudioStrategy: "native",
        reason: "no_audio_delivered",
        recovering: false,
      })
    );
  return {
    store,
    i18n,
    render,
    setFocused,
    reveal,
    triggerLag,
    triggerCaughtUp,
    triggerInterrupt,
    openedSettings,
    toasts: globalThis.__lagToasts,
    dismissals: globalThis.__lagDismissals,
    hide() {
      globalThis.document.hidden = true;
      globalThis.document.visibilityState = "hidden";
    },
    blur() {
      focused = false;
    },
  };
}

test("lag warning waits for a visible focused window, includes a Settings action, and dismisses on stop", async (t) => {
  const app = await setup(t);
  app.hide();
  app.blur();

  await app.triggerLag(52);
  assert.equal(app.toasts.length, 0, "must not fire unseen while window is hidden/unfocused");

  await app.reveal();
  assert.equal(app.toasts.length, 0, "still blurred behind video call");

  await app.setFocused(true);
  assert.equal(app.toasts.length, 1);
  assert.equal(app.toasts[0].title, "Local transcription is falling behind");
  assert.equal(app.toasts[0].duration, 8000);
  assert.equal(app.toasts[0].actions?.length, 1);
  await app.toasts[0].actions[0].onClick();
  assert.deepEqual(app.openedSettings, ["noteRecording"]);
  assert.equal(
    app.store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarningDelivered,
    true
  );

  await React.act(async () => app.store.stopRecording());
  assert.deepEqual(app.dismissals, ["1"]);
  assert.equal(
    app.store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning,
    false
  );
  assert.equal(
    app.store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarningDelivered,
    false
  );
});

test("an unseen lag warning is discarded if recording stops before the window regains focus", async (t) => {
  const app = await setup(t);
  app.blur();

  await app.triggerLag(50);
  assert.equal(app.toasts.length, 0);

  await React.act(async () => app.store.stopRecording());
  await app.setFocused(true);
  assert.equal(app.toasts.length, 0);
});

test("an unseen lag warning is discarded once transcription catches up", async (t) => {
  const app = await setup(t);
  app.blur();
  await app.triggerLag(50);
  await app.triggerCaughtUp();
  await app.setFocused(true);
  assert.equal(app.toasts.length, 0);

  await app.triggerLag(50);
  assert.equal(app.toasts.length, 1, "a later lag can still warn");
});

test("a shown lag warning closes once transcription catches up and is not repeated", async (t) => {
  const app = await setup(t);
  await app.triggerLag(50);
  await app.triggerCaughtUp();
  assert.deepEqual(app.dismissals, ["1"]);

  await app.triggerLag(50);
  assert.equal(app.toasts.length, 1);
});

test("a lag toast the user already closed is not dismissed again on stop", async (t) => {
  const app = await setup(t);
  await app.triggerLag(50);
  app.toasts[0].onSettled();
  await React.act(async () => app.store.stopRecording());
  assert.deepEqual(app.dismissals, []);
});

test("lag warning does not replay across remounts, StrictMode, or language changes, and re-arms on a new session", async (t) => {
  const app = await setup(t);
  await app.triggerLag(48);
  assert.equal(app.toasts.length, 1);

  await app.render(false);
  await app.render(true, true);
  try {
    await React.act(async () => app.i18n.changeLanguage("de"));
    assert.equal(app.toasts.length, 1);
  } finally {
    await React.act(async () => app.i18n.changeLanguage("en"));
  }

  // Stopping even while unmounted dismisses the toast, and a new recording can warn again.
  await app.render(false);
  await React.act(async () => app.store.stopRecording());
  assert.deepEqual(app.dismissals, ["1"]);

  await app.render(true);
  await React.act(async () =>
    app.store.startRecording({
      noteId: null,
      noteTitle: null,
      folderId: null,
      autoEndEligible: false,
    })
  );
  await app.triggerLag(55);
  assert.equal(app.toasts.length, 2);
});

test("co-delivers both system-audio interruption and local lag warning when returning to focus", async (t) => {
  const app = await setup(t);
  app.blur();

  await app.triggerInterrupt();
  await app.triggerLag(49);
  assert.equal(app.toasts.length, 0);

  await app.setFocused(true);
  assert.equal(app.toasts.length, 2);
  assert.ok(app.toasts.some((item) => item.title === "Local transcription is falling behind"));
});
