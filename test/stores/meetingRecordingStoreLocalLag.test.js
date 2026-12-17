const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Drives the real startRecording/stopRecording flow through the renderer
// harness and pins the meeting-local-transcription-lagging warning: raised while
// transcription lags, cleared once it catches up or the recording stops.

const START_ARGS = {
  noteId: null,
  noteTitle: null,
  folderId: null,
  autoEndEligible: false,
};

function createElectronAPI() {
  const listeners = { localLagging: null, localCaughtUp: null };
  const noopListener = () => () => {};
  const api = {
    checkSystemAudioAccess: async () => ({
      granted: true,
      status: "granted",
      mode: "native",
      strategy: "native",
    }),
    meetingTranscriptionStart: async () => ({
      success: true,
      systemAudioMode: "native",
      systemAudioStrategy: "native",
    }),
    checkModelStatus: async () => ({ success: true, downloaded: true }),
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async () => ({ success: true }),
    meetingTranscriptionSend: () => {},
    onMeetingTranscriptionSegment: noopListener,
    onMeetingSpeakerIdentified: noopListener,
    onMeetingSpeakersMerged: noopListener,
    onMeetingSessionSpeakerConfigUpdated: noopListener,
    onMeetingTranscriptionError: noopListener,
    onMeetingTranscriptionFatalError: noopListener,
    onMeetingSystemAudioSilent: noopListener,
    onMeetingLocalTranscriptionLagging: (callback) => {
      listeners.localLagging = callback;
      return () => {
        if (listeners.localLagging === callback) listeners.localLagging = null;
      };
    },
    onMeetingLocalTranscriptionCaughtUp: (callback) => {
      listeners.localCaughtUp = callback;
      return () => {
        if (listeners.localCaughtUp === callback) listeners.localCaughtUp = null;
      };
    },
  };
  return { api, listeners };
}

async function loadStore(t, api) {
  installBrowserGlobals(t, {
    window: { electronAPI: api, setTimeout: (fn, ms) => setTimeout(fn, ms) },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-local-lag-test-",
  });
  return vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
}

test("local lag warning follows main's lagging and caught-up events and resets on stop", async (t) => {
  const { api, listeners } = createElectronAPI();
  const store = await loadStore(t, api);

  assert.equal(await store.startRecording(START_ARGS), true);
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, true);
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, false);
  assert.equal(typeof listeners.localLagging, "function");

  listeners.localLagging({ backlogSeconds: 48 });
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, true);

  let notifications = 0;
  const unsubscribe = store.useMeetingRecordingStore.subscribe(() => {
    notifications += 1;
  });
  listeners.localLagging({ backlogSeconds: 60 });
  unsubscribe();
  assert.equal(notifications, 0);
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, true);

  listeners.localCaughtUp();
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, false);
  listeners.localLagging({ backlogSeconds: 50 });
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, true);

  await store.stopRecording();
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, false);
  assert.equal(
    store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarningDelivered,
    false
  );
  assert.equal(listeners.localLagging, null, "IPC listener is unsubscribed on stop");
  assert.equal(listeners.localCaughtUp, null);
});

test("a local lag event arriving after stop or from a stale session is ignored", async (t) => {
  const { api, listeners } = createElectronAPI();
  const store = await loadStore(t, api);

  assert.equal(await store.startRecording(START_ARGS), true);
  const session1Callback = listeners.localLagging;
  await store.stopRecording();

  session1Callback({ backlogSeconds: 50 });
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, false);

  // Starting a second session must ignore a stale session-1 callback.
  assert.equal(await store.startRecording(START_ARGS), true);
  session1Callback({ backlogSeconds: 55 });
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, false);
  await store.stopRecording();
});

test("startup failure clears any lag warning latched before teardown", async (t) => {
  const { api, listeners } = createElectronAPI();
  api.meetingTranscriptionStart = async () => {
    listeners.localLagging?.({ backlogSeconds: 46 });
    return { success: false, error: "failed to start" };
  };
  const store = await loadStore(t, api);

  await store.startRecording(START_ARGS);
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.equal(store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarning, false);
  assert.equal(
    store.useMeetingRecordingStore.getState().localTranscriptionLaggingWarningDelivered,
    false
  );
  assert.equal(listeners.localLagging, null);
});
