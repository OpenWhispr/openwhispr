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

test("diarizingNoteIds clears on rescued recording copy when diarization payload is empty, getNote throws, or updateNote fails", async (t) => {
  let nextRescueId = 99;
  const { api, state, notes } = createElectronAPI();
  api.getNoteWriteGuard = async () => ({ accountId: "acct-1" });
  api.saveNote = async () => {
    const id = nextRescueId++;
    const note = { id, title: "Sync", content: "", transcript: "", deleted_at: null };
    notes.set(id, note);
    return { success: true, note };
  };
  let segmentCallback = null;
  api.onMeetingTranscriptionSegment = (cb) => {
    segmentCallback = cb;
    return () => {
      segmentCallback = null;
    };
  };
  const store = await loadStore(t, api);

  const recordAndRescueToCopy = async (origNoteId, sessionId) => {
    notes.set(origNoteId, { id: origNoteId, transcript: "", deleted_at: null });
    state.stopDiarizationSessionId = sessionId;
    assert.equal(await store.startRecording({ ...START_ARGS, noteId: origNoteId }), true);
    segmentCallback?.({
      text: "Spoken line.",
      source: "system",
      type: "final",
      timestamp: Date.now(),
    });
    // Note vanishes remotely mid-recording so rescue creates a new copy and redirects saves.
    notes.set(origNoteId, { id: origNoteId, transcript: "", deleted_at: "2026-01-01T00:00:00Z" });
    state.noteDeletedCallback({ id: origNoteId });
    const copyId = await store.rescueRecordingNote(origNoteId);
    assert.ok(copyId != null && copyId !== origNoteId, "recording should rescue into a copy");
    await store.stopRecording();
    assert.equal(
      store.useMeetingRecordingStore.getState().diarizingNoteIds[String(copyId)],
      true,
      `rescued copy ${copyId} should enter diarizing state`
    );
    return copyId;
  };

  // Case A: Empty diarization payload clears rescued copy's diarizing flag.
  const copyEmpty = await recordAndRescueToCopy(42, "rescue-empty");
  state.diarizationCallback({ noteId: 42, sessionId: "rescue-empty", segments: [] });
  await settle();
  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(copyEmpty)],
    undefined,
    "empty payload must clear rescued copy diarizingNoteIds"
  );

  // Case B: getNote throws on rescued copy -> seed deleted & diarizingNoteIds cleared.
  const copyGetThrows = await recordAndRescueToCopy(43, "rescue-get-throws");
  const origGetNote = api.getNote;
  api.getNote = async () => {
    throw new Error("IPC read failed");
  };
  state.diarizationCallback({
    noteId: 43,
    sessionId: "rescue-get-throws",
    segments: [{ id: "s1", text: "Spoken line.", source: "system", speaker: "speaker_0" }],
  });
  await settle();
  api.getNote = origGetNote;
  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(copyGetThrows)],
    undefined,
    "getNote throw must clear rescued copy diarizingNoteIds"
  );

  // Case C: updateNote fails on rescued copy -> .catch clears BOTH rescued copy and original noteId.
  const copyUpdateFails = await recordAndRescueToCopy(44, "rescue-update-fails");
  const origUpdateNote = api.updateNote;
  api.updateNote = async () => ({ success: false, error: "disk full" });
  state.diarizationCallback({
    noteId: 44,
    sessionId: "rescue-update-fails",
    segments: [{ id: "s1", text: "Spoken line.", source: "system", speaker: "speaker_0" }],
  });
  await settle();
  api.updateNote = origUpdateNote;
  assert.equal(
    store.useMeetingRecordingStore.getState().diarizingNoteIds[String(copyUpdateFails)],
    undefined,
    "updateNote failure must clear rescued copy diarizingNoteIds"
  );
});

test("cancelPreparedTranscription(generation) ignores superseded preparations and cancels only the active generation", async (t) => {
  const { api } = createElectronAPI();
  let prepareCalls = 0;
  let cancelCalls = 0;
  let releaseFirstPrepare = null;
  let firstPrepareReached = null;
  const firstPrepareEntered = new Promise((resolve) => {
    firstPrepareReached = resolve;
  });
  api.meetingTranscriptionPrepare = async () => {
    prepareCalls += 1;
    if (prepareCalls === 1) {
      firstPrepareReached?.();
      await new Promise((resolve) => {
        releaseFirstPrepare = resolve;
      });
    }
    return { success: true };
  };
  api.meetingTranscriptionCancel = () => {
    cancelCalls += 1;
  };
  const store = await loadStore(t, api);

  // 1. Different-options supersede: gen1 must NOT cancel gen2.
  const p1 = store.prepareTranscription(["Alice"]);
  const gen1 = p1.generation;
  assert.equal(typeof gen1, "number");
  await firstPrepareEntered;

  const p2 = store.prepareTranscription(["Bob"]);
  const gen2 = p2.generation;
  assert.ok(gen2 > gen1);

  store.cancelPreparedTranscription(gen1);
  assert.equal(cancelCalls, 0, "stale generation must not cancel newer prepare");

  releaseFirstPrepare();
  await Promise.all([p1, p2]);
  assert.equal(cancelCalls, 1, "only superseded p1's own post-await cancel runs");

  // 2. Same-options reuse: gen3 reuses gen2's warm session, so gen2 must NOT cancel gen3.
  const p3 = store.prepareTranscription(["Bob"]);
  const gen3 = p3.generation;
  assert.ok(gen3 > gen2);
  store.cancelPreparedTranscription(gen2);
  assert.equal(cancelCalls, 1, "superseded reuse owner must not cancel newer owner");

  // 3. Matching active generation cancels cleanly.
  store.cancelPreparedTranscription(gen3);
  assert.equal(cancelCalls, 2);

  // 4. Null generation is always a no-op.
  store.cancelPreparedTranscription(null);
  assert.equal(cancelCalls, 2);
});

test("Gemini fallback checks cancellation after fetchProviders and keeps cloud mode on local-to-cloud recovery", async (t) => {
  const { api, notes } = createElectronAPI();
  const startCalls = [];
  let releaseProvidersFetch;
  api.meetingTranscriptionStart = async (opts) => {
    startCalls.push(opts);
    if (opts.provider === "gemini-realtime") {
      return { success: false, code: "MEETING_GEMINI_UNAVAILABLE", error: "Gateway unavailable" };
    }
    return { success: true, systemAudioMode: "native", systemAudioStrategy: "native" };
  };
  api.getNoteRecordingConfig = async () => {
    if (releaseProvidersFetch) {
      await new Promise((resolve) => {
        releaseProvidersFetch.push(resolve);
      });
    }
    return {
      success: true,
      providers: [
        {
          id: "deepgram",
          name: "Deepgram",
          models: [{ id: "nova-3", name: "Nova 3", default: true }],
        },
      ],
    };
  };
  api.onMeetingTranscriptionStartProgress = () => () => {};

  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: { electronAPI: api, setTimeout: (fn, ms) => setTimeout(fn, ms) },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-gemini-fallback-test-",
  });
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { useStreamingProvidersStore } = await vite.ssrLoadModule(
    "/stores/streamingProvidersStore.ts"
  );
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");

  // Case 1: Start cancelled while fetchProviders() is in flight -> MUST NOT call fallback start.
  useSettingsStore.setState({ meetingTranscriptionMode: "openwhispr" });
  useStreamingProvidersStore.setState({
    providers: [
      { id: "gemini", name: "Gemini", models: ["gemini-3.5-transcribe-live"] },
      { id: "deepgram", name: "Deepgram", models: ["nova-3"] },
    ],
    fetched: true,
  });
  releaseProvidersFetch = [];
  const startPromise = store.startRecording(START_ARGS);
  for (let i = 0; i < 30 && releaseProvidersFetch.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].provider, "gemini-realtime");

  // Cancel start while fetchProviders is suspended, then unblock fetchProviders.
  const stopPromise = store.stopRecording();
  releaseProvidersFetch.shift()?.();
  await Promise.all([startPromise, stopPromise]);
  assert.equal(
    startCalls.length,
    1,
    "cancelled start must never launch an orphaned fallback meetingTranscriptionStart"
  );

  // Case 2: Local-to-cloud recovery fallback stays on cloud (mode: "openwhispr") instead of reverting to local.
  startCalls.length = 0;
  releaseProvidersFetch = null;
  const auth = await vite.ssrLoadModule("/lib/authRequestContext.ts");
  const recovery = await vite.ssrLoadModule("/stores/meetingModelRecovery.ts");
  globalThis.window.location = { origin: "https://desktop.openwhispr.test" };
  api.authGetTokenState = async () => ({ token: "fixture", generation: 1 });
  api.getSpaces = async () => [{ id: 1, kind: "private", cloud_workspace_id: null }];
  notes.set(NOTE_ID, { id: NOTE_ID, space_id: 1, transcript: "", deleted_at: null });
  api.checkModelStatus = async () => ({ isDownloaded: true });
  await auth.handleAuthRequestSuccess({
    data: { user: { id: "member" }, session: { id: "session" } },
    response: new Response("{}"),
    request: {
      url: "/get-session",
      headers: new Headers({ Authorization: "Bearer fixture" }),
      openWhisprAuthGeneration: 1,
    },
  });
  assert.equal(auth.commitValidatedAuthContext(1, "member"), true);
  useSettingsStore.setState({
    meetingTranscriptionMode: "local",
    meetingLocalTranscriptionProvider: "whisper",
    meetingWhisperModel: "base",
    whisperModel: "base",
    isSignedIn: true,
    cloudBackupEnabled: true,
  });
  useStreamingProvidersStore.setState({
    providers: [
      {
        id: "gemini",
        name: "Gemini",
        models: [{ id: "gemini-3.5-transcribe-live", name: "Gemini", default: true }],
      },
      {
        id: "deepgram",
        name: "Deepgram",
        models: [{ id: "nova-3", name: "Nova 3", default: true }],
      },
    ],
  });
  assert.equal(recovery.canUseMeetingRecoveryCloud(), true);
  let localAttempted = false;
  api.meetingTranscriptionStart = async (opts) => {
    startCalls.push(opts);
    if (opts.provider === "local" && !localAttempted) {
      localAttempted = true;
      return { success: false, code: "MEETING_LOCAL_MODEL_MISSING", error: "Missing model" };
    }
    if (opts.provider === "gemini-realtime") {
      return { success: false, code: "MEETING_GEMINI_UNAVAILABLE", error: "Gateway unavailable" };
    }
    return { success: true, systemAudioMode: "native", systemAudioStrategy: "native" };
  };

  const recoverPromise = store.startRecording(START_ARGS);
  let req = null;
  for (let i = 0; i < 40 && !req; i += 1) {
    req = recovery.useMeetingModelRecovery.getState().request;
    if (!req) await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(req, "model recovery request should open after local model miss");
  recovery.answerMeetingModelRecovery(req.sessionId, { kind: "cloud" });
  const started = await recoverPromise;
  assert.equal(started, true);
  await store.stopRecording();
  assert.equal(startCalls.length, 2, "cloud gemini -> cloud deepgram fallback");
  assert.equal(startCalls[0].provider, "gemini-realtime");
  assert.equal(startCalls[0].mode, "openwhispr");
  assert.equal(startCalls[1].provider, "deepgram-realtime");
  assert.equal(startCalls[1].mode, "openwhispr");
  assert.equal(
    useSettingsStore.getState().meetingTranscriptionMode,
    "local",
    "user setting stays local while recovered fallback stayed on cloud"
  );
});
