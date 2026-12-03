const { createRequire } = require("node:module");
const requireRepo = createRequire(require("node:path").resolve(__dirname, "../../package.json"));
const test = require("node:test");
const assert = require("node:assert/strict");
const React = requireRepo("react");
const { createRoot } = requireRepo("react-dom/client");
const { createRendererServer, installBrowserGlobals, installHookDom, installMicCaptureGlobals } =
  requireRepo("./test/lib/rendererTestHarness");
const en = requireRepo("./src/locales/en/translation.json").notes.meeting.micInput2;

// The prompt MeetingRecordingMount shows when the mic worklet reports a voice
// on input 2 while input 1 stays silent (#2893). It offers the switch; it
// never makes it.
async function setup(t) {
  let root;
  let store;
  t.after(async () => {
    if (store) await React.act(async () => store.stopRecording());
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__input2Toasts;
    delete globalThis.__input2Dismissals;
  });
  const noop = () => () => {};
  const api = {
    checkSystemAudioAccess: async () => ({
      granted: false,
      status: "unsupported",
      mode: "unsupported",
      strategy: "unsupported",
    }),
    meetingTranscriptionStart: async () => ({
      success: true,
      systemAudioMode: "unsupported",
      systemAudioStrategy: "unsupported",
    }),
    meetingTranscriptionStop: async () => ({ success: true }),
    meetingTranscriptionSend() {},
    onMeetingTranscriptionSegment: noop,
    onMeetingSpeakerIdentified: noop,
    onMeetingSpeakersMerged: noop,
    onMeetingSessionSpeakerConfigUpdated: noop,
    onMeetingTranscriptionError: noop,
    onMeetingTranscriptionFatalError: noop,
    onMeetingSystemAudioSilent: noop,
    onMeetingSystemAudioInterrupted: noop,
    onMeetingSystemAudioResumed: noop,
    onMeetingAutoEndRequested: noop,
  };
  installBrowserGlobals(t, { window: { electronAPI: api } });
  installMicCaptureGlobals(t);
  const container = installHookDom(t);
  globalThis.__input2Toasts = [];
  globalThis.__input2Dismissals = [];
  // Like the real provider's, `dismiss` changes whenever the toasts do: a mock
  // with stable functions hid a prompt that dismissed and showed itself again
  // on every render.
  const vite = await createRendererServer(t, {
    cachePrefix: "meeting-mic-input2-suggestion-",
    mockModules: {
      "/ui/useToast": `import { useCallback, useState } from "react";
export const useToast = () => {
  const [changes, setChanges] = useState(0);
  const toast = useCallback((props) => {
    // That loop never yields, so a test timeout can't end it.
    if (globalThis.__input2Toasts.length >= 20) throw new Error("the prompt keeps showing itself again");
    globalThis.__input2Toasts.push(props);
    setChanges((n) => n + 1);
    return String(globalThis.__input2Toasts.length);
  }, []);
  const dismiss = useCallback((id) => {
    globalThis.__input2Dismissals.push(id);
    setChanges((n) => n + 1);
  }, [changes]);
  return { toast, dismiss };
};`,
    },
  });
  const { default: Mount } = await vite.ssrLoadModule("/components/MeetingRecordingMount.tsx");
  store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Mount)));
  await React.act(async () =>
    store.startRecording({ noteId: null, noteTitle: null, folderId: null, autoEndEligible: false })
  );
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, true);
  const suggest = () =>
    React.act(async () => store.useMeetingRecordingStore.setState({ micInput2Suggested: true }));
  const input2Toasts = () => globalThis.__input2Toasts.filter((toast) => toast.title === en.title);
  return { store, useSettingsStore, suggest, input2Toasts };
}

const action = (toast, label) => {
  const found = toast.actions.find((entry) => entry.label === label);
  assert.ok(found, `the prompt offers ${label}`);
  return found;
};

test("the prompt offers Input 2 and switches only when the user picks it", async (t) => {
  const { store, useSettingsStore, suggest, input2Toasts } = await setup(t);
  await suggest();
  const [toast] = input2Toasts();
  assert.ok(toast, "the prompt is shown");
  assert.equal(input2Toasts().length, 1);
  assert.equal(toast.duration, 0, "it stays until answered");
  // Showing it changes the provider's `dismiss`, which re-runs the effect.
  for (let i = 0; i < 3; i++) await React.act(async () => {});
  assert.equal(input2Toasts().length, 1, "shown once");
  assert.deepEqual(globalThis.__input2Dismissals, [], "nothing closed it");
  assert.equal(useSettingsStore.getState().meetingMicChannel, 0, "showing it switches nothing");
  await React.act(async () => action(toast, en.switch).onClick());
  assert.equal(useSettingsStore.getState().meetingMicChannel, 1);
  assert.equal(store.useMeetingRecordingStore.getState().micInput2Suggested, false);
  assert.deepEqual(globalThis.__input2Dismissals, ["1"]);
  assert.equal(input2Toasts().length, 1, "shown once");
});

test("Keep Input 1 turns the prompt down for good", async (t) => {
  const { useSettingsStore, suggest, input2Toasts } = await setup(t);
  await suggest();
  await React.act(async () => action(input2Toasts()[0], en.keep).onClick());
  assert.equal(useSettingsStore.getState().meetingMicChannel, 0);
  assert.equal(useSettingsStore.getState().meetingMicChannelHintDismissed, true);
  assert.equal(globalThis.__input2Dismissals.length, 1);
});

test("closing the prompt keeps Input 1 without turning it down for good", async (t) => {
  const { store, useSettingsStore, suggest, input2Toasts } = await setup(t);
  await suggest();
  await React.act(async () => input2Toasts()[0].onClose());
  assert.equal(store.useMeetingRecordingStore.getState().micInput2Suggested, false);
  assert.equal(useSettingsStore.getState().meetingMicChannel, 0);
  assert.equal(useSettingsStore.getState().meetingMicChannelHintDismissed, false);
  assert.equal(input2Toasts().length, 1, "not shown again");
});

test("an unanswered prompt goes away when the recording stops", async (t) => {
  const { store, useSettingsStore, suggest } = await setup(t);
  await suggest();
  await React.act(async () => store.stopRecording());
  assert.ok(globalThis.__input2Dismissals.includes("1"));
  assert.equal(useSettingsStore.getState().meetingMicChannel, 0);
  assert.equal(useSettingsStore.getState().meetingMicChannelHintDismissed, false);
});
