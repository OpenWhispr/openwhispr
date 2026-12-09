const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

const NOTE_ID = 42;
const START_ARGS = { noteId: NOTE_ID, noteTitle: "Sync", folderId: null, autoEndEligible: true };

function createElectronAPI() {
  const noopListener = () => () => {};
  const state = {
    diarizationCallback: null,
    noteDeletedCallback: null,
    stopDiarizationSessionId: "diar-session-1",
  };
  const notes = new Map([[NOTE_ID, { id: NOTE_ID, transcript: "", deleted_at: null }]]);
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
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async () => ({
      success: true,
      diarizationSessionId: state.stopDiarizationSessionId,
      transcript: "Hello world.",
    }),
    meetingTranscriptionSend: () => {},
    getNote: async (id) => notes.get(id) ?? null,
    updateNote: async (id, patch) => {
      const note = notes.get(id);
      if (note && patch.transcript !== undefined) note.transcript = patch.transcript;
      return { success: true };
    },
    saveNoteSpeakerEmbeddings: async () => ({ success: true }),
    onMeetingDiarizationComplete: (cb) => {
      state.diarizationCallback = cb;
      return () => {
        state.diarizationCallback = null;
      };
    },
    onMeetingTranscriptionSegment: noopListener,
    onMeetingSpeakerIdentified: noopListener,
    onMeetingSpeakersMerged: noopListener,
    onMeetingSessionSpeakerConfigUpdated: noopListener,
    onMeetingTranscriptionError: noopListener,
    onMeetingTranscriptionFatalError: noopListener,
    onMeetingSystemAudioSilent: noopListener,
    onNoteDeleted: (cb) => {
      state.noteDeletedCallback = cb;
      return () => {
        state.noteDeletedCallback = null;
      };
    },
    onFolderDeleted: noopListener,
    onNoteUpdated: noopListener,
    onNoteSynced: noopListener,
  };
  return { api, state, notes };
}

const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

async function loadStore(t, api) {
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: { electronAPI: api, setTimeout: (fn, ms) => setTimeout(fn, ms) },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-diarizing-state-test-",
  });
  return vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
}

test("diarizingNoteIds turns true on stop with diarizationSessionId and clears on completion", async (t) => {
  const { api, state } = createElectronAPI();
  const store = await loadStore(t, api);

  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
    undefined
  );

  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();

  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
    true,
    "note stays marked as diarizing in global store even if editor unmounts"
  );

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-session-1",
    segments: [
      {
        id: "s1",
        text: "Hello world.",
        source: "system",
        speaker: "speaker_0",
        speakerName: "Sarah",
      },
    ],
  });
  await settle();

  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
    undefined,
    "diarizing flag clears once diarization finishes"
  );
});

test("diarizingNoteIds clears on empty diarization payload or note deletion", async (t) => {
  const { api, state } = createElectronAPI();
  const store = await loadStore(t, api);

  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();
  assert.equal(store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)], true);

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-session-1",
    segments: [],
  });
  await settle();
  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
    undefined
  );

  state.stopDiarizationSessionId = "diar-session-2";
  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();
  assert.equal(store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)], true);

  state.noteDeletedCallback({ id: NOTE_ID });
  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
    undefined
  );
});

test("diarizingNoteIds stays true across multiple pending sessions and only clears after persistence + publish", async (t) => {
  const { api, state, notes } = createElectronAPI();
  let observedDuringSave = null;
  api.saveNoteSpeakerEmbeddings = async () => {
    observedDuringSave = {
      isDiarizing: store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
      published: store.useMeetingRecordingStore.getState().completedDiarization,
      persistedTranscript: notes.get(NOTE_ID).transcript,
    };
    return { success: true };
  };
  const store = await loadStore(t, api);

  state.stopDiarizationSessionId = "diar-a";
  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();

  state.stopDiarizationSessionId = "diar-b";
  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();

  assert.equal(store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)], true);

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-a",
    segments: [],
  });
  await settle();
  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
    true,
    "second session is still pending"
  );

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-b",
    segments: [
      {
        id: "s1",
        text: "Hello world.",
        source: "system",
        speaker: "speaker_0",
        speakerName: "Ada",
      },
    ],
    speakerEmbeddings: { speaker_0: [1, 0, 0] },
  });
  await settle();

  assert.equal(observedDuringSave.isDiarizing, true);
  assert.ok(observedDuringSave.published?.segments.length === 1);
  assert.ok(observedDuringSave.persistedTranscript.includes("Ada"));
  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(NOTE_ID)],
    undefined,
    "clears only after transcript update, publish, and embedding save finish"
  );
});
