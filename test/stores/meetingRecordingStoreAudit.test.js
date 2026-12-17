const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

const NOTE_ID = 31;

function createElectronAPI() {
  const noopListener = () => () => {};
  const calls = { starts: [], stops: [] };
  const api = {
    checkSystemAudioAccess: async () => ({
      granted: true,
      status: "granted",
      mode: "native",
      strategy: "native",
    }),
    meetingTranscriptionStart: async (options) => {
      calls.starts.push(options);
      return { success: true, systemAudioMode: "native", systemAudioStrategy: "native" };
    },
    checkModelStatus: async () => ({ success: true, downloaded: true }),
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async (sessionId, reason) => {
      calls.stops.push({ sessionId, reason });
      return { success: true, transcript: "" };
    },
    meetingTranscriptionSend: () => {},
    getNote: async (id) => (id === NOTE_ID ? note : null),
    updateNote: async () => ({ success: true }),
    onMeetingTranscriptionSegment: noopListener,
    onNoteDeleted: noopListener,
    onMeetingSpeakerIdentified: noopListener,
    onMeetingSpeakersMerged: noopListener,
    onMeetingSessionSpeakerConfigUpdated: noopListener,
    onMeetingTranscriptionError: noopListener,
    onMeetingTranscriptionFatalError: noopListener,
    onMeetingSystemAudioSilent: noopListener,
    onMeetingDiarizationComplete: noopListener,
  };
  return { api, calls };
}

async function load(t, api) {
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      setTimeout: (fn, ms) => setTimeout(fn, ms),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-meeting-audit-test-" });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const { startRecordingForNote } = await vite.ssrLoadModule("/hooks/useCreateNote.ts");
  return { store, startRecordingForNote };
}

const note = {
  id: NOTE_ID,
  title: "Planning",
  folder_id: null,
  transcript: null,
  diarization_enabled: null,
  expected_speaker_count: null,
};

test("a start tells main where it came from, and a stop why it ended", async (t) => {
  const { api, calls } = createElectronAPI();
  const { store, startRecordingForNote } = await load(t, api);

  assert.equal(await startRecordingForNote(note, undefined, "record-button"), true);
  await store.stopRecording(undefined, "auto-end");
  assert.equal(await startRecordingForNote(note, undefined, "new-note"), true);
  await store.stopRecording();

  assert.deepEqual(
    calls.starts.map((options) => [options.noteId, options.startSource]),
    [
      [NOTE_ID, "record-button"],
      [NOTE_ID, "new-note"],
    ]
  );
  assert.deepEqual(
    calls.stops.map((stop) => stop.reason),
    ["auto-end", "user"]
  );
});
