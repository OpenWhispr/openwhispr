const test = require("node:test");
const assert = require("node:assert/strict");
const { deferred } = require("../helpers/harness/deferred");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

// Delayed diarization is always persisted to the note that owns its session.
// Publishing it to the UI is separate, and must not happen while a recording is
// still appending to that same note: the editor prefers a published overlay to
// the note's own text, so the live half would look like it had vanished.

const NOTE_ID = 11;
const START_ARGS = { noteId: NOTE_ID, noteTitle: "Standup", folderId: null, autoEndEligible: true };

function createElectronAPI({ stopDiarizationSessionId = null } = {}) {
  const noopListener = () => () => {};
  const state = {
    diarizationCallback: null,
    segmentCallback: null,
    speakerCallback: null,
    mergeCallback: null,
    errorCallback: null,
    updatedTranscripts: [],
    stopDiarizationSessionId,
    stopTranscript: "",
    // Runs inside meetingTranscriptionStop, before its reply, like main's
    // synchronous skip-diarization send.
    onStop: null,
  };
  const notes = new Map([[NOTE_ID, { id: NOTE_ID, transcript: "", deleted_at: null }]]);
  const api = {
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
    meetingTranscriptionStop: async () => {
      state.onStop?.(state.stopDiarizationSessionId);
      return {
        success: true,
        diarizationSessionId: state.stopDiarizationSessionId,
        transcript: state.stopTranscript,
      };
    },
    meetingTranscriptionSend: () => {},
    getNote: async (id) => notes.get(id) ?? null,
    updateNote: async (id, patch) => {
      state.updatedTranscripts.push({ id, transcript: patch.transcript });
      const note = notes.get(id);
      if (note) note.transcript = patch.transcript;
      return { success: true };
    },
    saveNoteSpeakerEmbeddings: async () => ({ success: true }),
    onMeetingDiarizationComplete: (callback) => {
      state.diarizationCallback = callback;
      return () => {
        state.diarizationCallback = null;
      };
    },
    onMeetingTranscriptionSegment: (callback) => {
      state.segmentCallback = callback;
      return () => {
        state.segmentCallback = null;
      };
    },
    onMeetingSpeakerIdentified: (callback) => {
      state.speakerCallback = callback;
      return () => {
        state.speakerCallback = null;
      };
    },
    onMeetingSpeakersMerged: (callback) => {
      state.mergeCallback = callback;
      return () => {
        state.mergeCallback = null;
      };
    },
    onMeetingSessionSpeakerConfigUpdated: noopListener,
    onMeetingTranscriptionError: (callback) => {
      state.errorCallback = callback;
      return () => {
        state.errorCallback = null;
      };
    },
    onMeetingTranscriptionFatalError: noopListener,
    onMeetingSystemAudioSilent: noopListener,
  };
  return { api, state, notes };
}

async function loadModules(t, api) {
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: { electronAPI: api, setTimeout: (fn, ms) => setTimeout(fn, ms) },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-diarization-publish-test-",
  });
  const store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  const { parseTranscriptSegments, parseSeedSegments } = await vite.ssrLoadModule(
    "/utils/parseTranscriptSegments.ts"
  );
  return { store, parseTranscriptSegments, parseSeedSegments };
}

async function loadStore(t, api) {
  return (await loadModules(t, api)).store;
}

const ENRICHED = [{ id: "d0", text: "hello there", speaker: "speaker_0", speakerName: "Ada" }];

// The serial queue behind the listener awaits getNote and updateNote.
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

test("a finished session's diarization is not published over the recording that resumed its note", async (t) => {
  const { api, state } = createElectronAPI();
  const store = await loadStore(t, api);
  assert.equal(typeof state.diarizationCallback, "function");

  assert.equal(await store.startRecording(START_ARGS), true);
  state.updatedTranscripts.length = 0;

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-before-restart",
    segments: ENRICHED,
  });
  await settle();

  assert.equal(
    store.useMeetingRecordingStore.getState().completedDiarization,
    null,
    "the finished half must not paint over the live recording"
  );
  // Suppressing the overlay must not cost the enrichment its write.
  assert.equal(state.updatedTranscripts.length, 1);
  assert.match(state.updatedTranscripts[0].transcript, /Ada/);

  await store.stopRecording();
});

test("stopping after a failed reconnect keeps the transcript and reports missing audio", async (t) => {
  const { api, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  api.meetingTranscriptionStop = async () => ({
    success: true,
    transcript: "Saved words.",
    partialTranscript: true,
  });
  await store.startRecording(START_ARGS);
  const result = await store.stopRecording();
  assert.equal(result.stopped, true);
  assert.equal(notes.get(NOTE_ID).transcript, "Saved words.");
  assert.equal(store.useMeetingRecordingStore.getState().error, "partialTranscript");
});

test("the same result publishes normally once the recording has stopped", async (t) => {
  const { api, state } = createElectronAPI();
  const store = await loadStore(t, api);

  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-after-stop",
    segments: ENRICHED,
  });
  await settle();

  const published = store.useMeetingRecordingStore.getState().completedDiarization;
  assert.equal(published?.noteId, NOTE_ID);
  assert.equal(published?.segments.length, 1);
});

test("a live recording on another note does not suppress the publish", async (t) => {
  const { api, state } = createElectronAPI();
  const store = await loadStore(t, api);

  assert.equal(await store.startRecording({ ...START_ARGS, noteId: 99 }), true);

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-other-note",
    segments: ENRICHED,
  });
  await settle();

  assert.equal(store.useMeetingRecordingStore.getState().completedDiarization?.noteId, NOTE_ID);
  await store.stopRecording();
});

// A resumed note seeds the recording with its earlier transcript, but the
// diarization result covers only the resumed session's audio. A repeated line
// must enrich the resumed session's row, never the earlier session's twin.
test("a resumed note's diarization labels the resumed session's row, not an earlier one with the same text", async (t) => {
  const { api, state } = createElectronAPI({ stopDiarizationSessionId: "diar-resumed" });
  const store = await loadStore(t, api);

  const earlierSession = [
    {
      id: "stored-0",
      text: "Can everyone hear me?",
      source: "system",
      timestamp: 1.0,
      speaker: "speaker_0",
      speakerName: "Bob",
      speakerIsPlaceholder: false,
      speakerStatus: "confirmed",
    },
    {
      id: "stored-1",
      text: "Yeah.",
      source: "system",
      timestamp: 4.2,
      speaker: "speaker_1",
      speakerName: "Carol",
      speakerIsPlaceholder: false,
      speakerStatus: "confirmed",
    },
  ];
  assert.equal(await store.startRecording({ ...START_ARGS, seedSegments: earlierSession }), true);
  state.segmentCallback({
    type: "final",
    source: "system",
    text: "Yeah.",
    timestamp: 1760000003000,
  });
  await store.stopRecording();

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-resumed",
    segments: [
      {
        text: "Yeah.",
        source: "system",
        timestamp: 3.0,
        speaker: "speaker_0",
        speakerName: "Dave",
        speakerIsPlaceholder: false,
        speakerStatus: "confirmed",
      },
    ],
  });
  await settle();

  const rows = JSON.parse(state.updatedTranscripts.at(-1).transcript);
  assert.deepEqual(
    rows.map((row) => [row.text, row.timestamp, row.speakerName]),
    [
      ["Can everyone hear me?", 1.0, "Bob"],
      ["Yeah.", 4.2, "Carol"],
      ["Yeah.", 3.0, "Dave"],
    ]
  );
});

test("a main stop's early diarization waits for the resumed session's stop result and persistence", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "diar-main-stop" });
  const { store, parseTranscriptSegments } = await loadModules(t, api);
  const note = notes.get(NOTE_ID);
  note.transcript = JSON.stringify([diarized("Yeah.", 1.0, "Carol")]);
  const reply = deferred();
  const stop = api.meetingTranscriptionStop;
  api.meetingTranscriptionStop = async () => {
    await reply.promise;
    return stop();
  };
  t.after(() => reply.resolve());
  assert.equal(
    await store.startRecording({
      ...START_ARGS,
      seedSegments: parseTranscriptSegments(note.transcript),
    }),
    true
  );
  state.segmentCallback({
    type: "final",
    source: "system",
    text: "Yeah.",
    timestamp: 1760000100000,
  });

  state.errorCallback("sarvamCredentialChanged");
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-main-stop",
    segments: [diarized("Yeah.", 2.0, "Dave")],
  });
  await settle();
  assert.equal(store.useMeetingRecordingStore.getState().isRecording, false);
  assert.deepEqual(rowsOf(note)[0], ["Yeah.", 1.0, "Carol"]);
  assert.equal(rowsOf(note).length, 2);

  const finished = store.stopRecording();
  reply.resolve();
  await finished;
  await settle();
  assert.deepEqual(rowsOf(note), [
    ["Yeah.", 1.0, "Carol"],
    ["Yeah.", 2.0, "Dave"],
  ]);
});

test("main stopping a recording for sarvamCredentialChanged preserves accepted speech and reports why", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback({ type: "final", source: "mic", text: "Saved speech.", timestamp: 100 });

  state.errorCallback("sarvamCredentialChanged");
  await settle();
  const { isRecording, error } = store.useMeetingRecordingStore.getState();
  assert.equal(isRecording, false);
  assert.equal(error, "sarvamCredentialChanged");
  assert.equal(JSON.parse(notes.get(NOTE_ID).transcript)[0].text, "Saved speech.");
});

const diarized = (text, timestamp, speakerName) => ({
  text,
  source: "system",
  timestamp,
  speaker: "speaker_0",
  speakerName,
  speakerIsPlaceholder: false,
  speakerStatus: "confirmed",
});

const rowsOf = (note) =>
  JSON.parse(note.transcript).map((row) => [row.text, row.timestamp, row.speakerName]);

test("a note-backed resume honors deletion and cancellation while explicit rows stay caller-owned", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "first" });
  const store = await loadStore(t, api);
  await store.startRecording(START_ARGS);
  state.segmentCallback({ type: "final", source: "mic", text: "First.", timestamp: 1760000000000 });
  await store.stopRecording();
  const note = notes.get(NOTE_ID);
  const args = { ...START_ARGS, noteTranscript: note.transcript };
  let mainStarts = 0;
  const start = api.meetingTranscriptionStart;
  api.meetingTranscriptionStart = async (...options) => {
    mainStarts++;
    return start(...options);
  };
  const writes = state.updatedTranscripts.length;
  for (const missing of [null, { ...note, deleted_at: "2026-11-01" }]) {
    api.getNote = async () => missing;
    const { errorNonce } = store.useMeetingRecordingStore.getState();
    assert.equal(await store.startRecording(args), false);
    // A Record press that can't start says why.
    const after = store.useMeetingRecordingStore.getState();
    assert.equal(after.error, "noteUnavailable");
    assert.equal(after.errorNonce, errorNonce + 1);
  }
  const read = deferred();
  const reading = deferred();
  api.getNote = () => {
    reading.resolve();
    return read.promise;
  };
  const pending = store.startRecording({ ...args, canAutoStart: () => true });
  await reading.promise;
  const stopped = store.stopRecording();
  let cancelledBeforeRead = false;
  void pending.then(() => {
    cancelledBeforeRead = true;
  });
  await settle();
  assert.ok(cancelledBeforeRead);
  assert.equal(await pending, "cancelled");
  assert.equal((await stopped).cancelledStart, true);
  await settle();
  assert.equal(mainStarts, 0);
  assert.equal(state.updatedTranscripts.length, writes);

  const completionRead = deferred();
  let reads = 0;
  api.getNote = () => {
    reads++;
    return completionRead.promise;
  };
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "first",
    segments: [diarized("First.", 0, "Carol")],
  });
  await settle();
  assert.equal(reads, 1, "a cancelled database read must release the completion queue");
  const queued = store.startRecording({ ...args, canAutoStart: () => true });
  await settle();
  const stopQueued = store.stopRecording();
  let cancelledWhileQueued = false;
  void queued.then(() => {
    cancelledWhileQueued = true;
  });
  await settle();
  assert.ok(cancelledWhileQueued);
  assert.equal(await queued, "cancelled");
  assert.equal((await stopQueued).cancelledStart, true);
  completionRead.resolve(note);
  read.resolve(note);
  await settle();
  assert.equal(reads, 1, "a queued resume must not read the note after cancellation");
  assert.equal(mainStarts, 0);

  api.getNote = async () => note;
  await store.startRecording({
    ...START_ARGS,
    seedSegments: [{ id: "draft", source: "system", text: "Unsaved caller draft." }],
  });
  assert.deepEqual(
    store.useMeetingRecordingStore.getState().segments.map(({ text }) => text),
    ["Unsaved caller draft."]
  );
  await store.stopRecording();
});

test("a resume waits for a late final being saved during the model check", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "first" });
  const store = await loadStore(t, api);
  const note = notes.get(NOTE_ID);
  const live = (text, timestamp) =>
    state.segmentCallback({ type: "final", source: "system", text, timestamp });
  await store.startRecording(START_ARGS);
  live("Opening.", 1760000000000);
  await store.stopRecording();

  const modelCheck = deferred();
  const modelCheckRequested = deferred();
  api.checkModelStatus = () => {
    modelCheckRequested.resolve();
    return modelCheck.promise;
  };
  const starting = store.startRecording({ ...START_ARGS, noteTranscript: note.transcript });
  await modelCheckRequested.promise;
  const saving = deferred();
  const saved = deferred();
  const update = api.updateNote;
  api.updateNote = async (id, patch) => {
    api.updateNote = update;
    saving.resolve();
    await saved.promise;
    return update(id, patch);
  };
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "first",
    segments: [diarized("Opening.", 0, "Carol"), diarized("Late final.", 1, "Carol")],
  });
  await saving.promise;
  modelCheck.resolve({ success: true, downloaded: true });
  await settle();
  saved.resolve();
  await starting;
  live("Resumed.", 1760000100000);
  state.stopDiarizationSessionId = "second";
  await store.stopRecording();
  assert.deepEqual(rowsOf(note).slice(0, 2), [
    ["Opening.", 0, "Carol"],
    ["Late final.", 1, "Carol"],
  ]);
  assert.equal(rowsOf(note)[2][0], "Resumed.");
});

test("a late final arriving during a resume read survives the next save", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "first" });
  const store = await loadStore(t, api);
  const note = notes.get(NOTE_ID);
  await store.startRecording(START_ARGS);
  state.segmentCallback({ type: "final", source: "system", text: "Opening.", timestamp: 1000 });
  await store.stopRecording();

  const reading = deferred();
  const finishRead = deferred();
  const getNote = api.getNote;
  api.getNote = async (id) => {
    api.getNote = getNote;
    const snapshot = { ...(await getNote(id)) };
    reading.resolve();
    await finishRead.promise;
    return snapshot;
  };
  const resuming = store.startRecording({ ...START_ARGS, noteTranscript: note.transcript });
  await reading.promise;
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "first",
    segments: [diarized("Opening.", 0, "Carol"), diarized("Late final.", 1, "Carol")],
  });
  finishRead.resolve();
  await resuming;
  await settle();
  state.segmentCallback({ type: "final", source: "system", text: "Resumed.", timestamp: 10000 });
  await store.stopRecording();
  assert.deepEqual(
    rowsOf(note).map(([text]) => text),
    ["Opening.", "Late final.", "Resumed."]
  );
  assert.equal(rowsOf(note)[1][2], "Carol");
});

for (const timing of ["during the next start", "after a failed stop write"]) {
  test(`a resumed note preserves both repeated utterances ${timing}`, async (t) => {
    const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "first" });
    const store = await loadStore(t, api);
    const note = notes.get(NOTE_ID);
    const live = (text, timestamp) =>
      state.segmentCallback({ type: "final", source: "system", text, timestamp });
    const completeFirst = async () => {
      state.diarizationCallback({
        noteId: NOTE_ID,
        sessionId: "first",
        segments: [diarized("Opening.", 0, "Carol"), diarized("Okay.", 1, "Carol")],
      });
      await settle();
    };
    await store.startRecording(START_ARGS);
    live("Opening.", 1760000000000);
    await store.persistLiveTranscript();
    if (timing === "after a failed stop write") {
      live("Okay.", 1760000001000);
      const update = api.updateNote;
      api.updateNote = async () => {
        api.updateNote = update;
        return { success: false, error: "disk busy" };
      };
    }
    await store.stopRecording();
    const permission = deferred();
    if (timing === "during the next start")
      api.isMeetingRecordingDisabled = () => permission.promise;
    state.stopDiarizationSessionId = "second";
    const starting = store.startRecording({
      ...START_ARGS,
      noteTranscript: note.transcript,
    });
    if (timing === "during the next start") {
      await completeFirst();
      permission.resolve(false);
    }
    await starting;
    live("Okay.", 1760000100000);
    await store.stopRecording();
    if (timing === "after a failed stop write") await completeFirst();
    state.diarizationCallback({
      noteId: NOTE_ID,
      sessionId: "second",
      segments: [diarized("Okay.", 0.25, "Dave")],
    });
    await settle();
    assert.deepEqual(rowsOf(note), [
      ["Opening.", 0, "Carol"],
      ["Okay.", 1, "Carol"],
      ["Okay.", 0.25, "Dave"],
    ]);
  });
}

for (const timing of [
  "while recording",
  "failed live save",
  "across newer stop",
  "after newer completion",
]) {
  test(`a late final survives a repeated phrase in a resumed note (${timing})`, async (t) => {
    const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "first" });
    const { store, parseSeedSegments } = await loadModules(t, api);
    const note = notes.get(NOTE_ID);
    await store.startRecording(START_ARGS);
    state.segmentCallback({
      type: "final",
      source: "system",
      timestamp: 1760000000200,
      text: "Opening.",
    });
    await store.stopRecording();

    state.stopDiarizationSessionId = "second";
    await store.startRecording({ ...START_ARGS, seedSegments: parseSeedSegments(note.transcript) });
    state.segmentCallback({
      type: "final",
      source: "system",
      timestamp: 1760010000500,
      text: "Okay.",
    });
    const firstCompletion = async () => {
      state.diarizationCallback({
        noteId: NOTE_ID,
        sessionId: "first",
        segments: [diarized("Opening.", 0.2, "Carol"), diarized("Okay.", 9, "Carol")],
      });
      await settle();
    };
    if (timing === "failed live save") {
      const update = api.updateNote;
      api.updateNote = async () => {
        api.updateNote = update;
        return { success: false, error: "transient write failure" };
      };
      await firstCompletion();
    } else if (timing === "while recording") {
      await firstCompletion();
      await store.persistLiveTranscript();
    }
    const pendingRead = deferred();
    if (timing === "across newer stop") {
      const getNote = api.getNote;
      api.getNote = async (id) => {
        api.getNote = getNote;
        const snapshot = { ...(await getNote(id)) };
        await pendingRead.promise;
        return snapshot;
      };
      await firstCompletion();
    }
    await store.stopRecording();
    pendingRead.resolve();
    await settle();
    if (timing === "across newer stop") {
      assert.deepEqual(
        rowsOf(note).map((row) => row[0]),
        ["Opening.", "Okay.", "Okay."]
      );
    }
    state.diarizationCallback({
      noteId: NOTE_ID,
      sessionId: "second",
      segments: [diarized("Okay.", 0.5, "Dave")],
    });
    await settle();
    if (timing === "after newer completion") await firstCompletion();
    const expected = [
      ["Opening.", 0.2, "Carol"],
      ["Okay.", 9, "Carol"],
      ["Okay.", 0.5, "Dave"],
    ];
    assert.deepEqual(rowsOf(note), expected);
    assert.deepEqual(
      store.useMeetingRecordingStore
        .getState()
        .completedDiarization.segments.map(({ text, timestamp, speakerName }) => [
          text,
          timestamp,
          speakerName,
        ]),
      expected
    );
  });
}

// Each stop keeps its own seed length: with one shared value, the resumed
// session's seed would also shield the earlier session's own diarization.
test("an earlier session's diarization that lands after the note was resumed still labels its rows", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const { store, parseTranscriptSegments } = await loadModules(t, api);
  const note = notes.get(NOTE_ID);

  state.stopDiarizationSessionId = "diar-1";
  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback({
    type: "final",
    source: "system",
    text: "Yeah.",
    timestamp: 1760000001000,
  });
  await store.stopRecording();

  state.stopDiarizationSessionId = "diar-2";
  const seedSegments = parseTranscriptSegments(note.transcript);
  assert.equal(await store.startRecording({ ...START_ARGS, seedSegments }), true);
  state.segmentCallback({
    type: "final",
    source: "system",
    text: "Yeah.",
    timestamp: 1760000100000,
  });
  await store.stopRecording();

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-1",
    segments: [diarized("Yeah.", 1.0, "Carol")],
  });
  await settle();
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-2",
    segments: [diarized("Yeah.", 2.0, "Dave")],
  });
  await settle();

  assert.deepEqual(rowsOf(note), [
    ["Yeah.", 1.0, "Carol"],
    ["Yeah.", 2.0, "Dave"],
  ]);
});

// An earlier session's result that removes rows after the note was resumed
// must not leave the resumed session's seed covering its own first row, even
// when it lands while the resumed session's stop call is still running.
for (const duringStop of [false, true]) {
  test(`rows an earlier session's diarization removes don't shift a resumed session's seed${duringStop ? " (mid-stop)" : ""}`, async (t) => {
    const { api, state, notes } = createElectronAPI();
    const { store, parseTranscriptSegments } = await loadModules(t, api);
    const note = notes.get(NOTE_ID);
    const echo = { text: "Yeah.", source: "mic", timestamp: 1760000001500 };

    state.stopDiarizationSessionId = "diar-1";
    assert.equal(await store.startRecording(START_ARGS), true);
    state.segmentCallback({
      type: "final",
      source: "system",
      text: "Yeah.",
      timestamp: 1760000001000,
    });
    state.segmentCallback({ type: "final", ...echo });
    await store.stopRecording();

    state.stopDiarizationSessionId = "diar-2";
    const seedSegments = parseTranscriptSegments(note.transcript);
    assert.equal(await store.startRecording({ ...START_ARGS, seedSegments }), true);
    state.segmentCallback({
      type: "final",
      source: "system",
      text: "Sure, go ahead.",
      timestamp: 1760000100000,
    });
    const earlierResult = async () => {
      state.diarizationCallback({
        noteId: NOTE_ID,
        sessionId: "diar-1",
        segments: [diarized("Yeah.", 1.0, "Carol")],
        removedSegments: [echo],
      });
      await settle();
    };
    if (duringStop) {
      const stop = api.meetingTranscriptionStop;
      api.meetingTranscriptionStop = async () => {
        await earlierResult();
        return stop();
      };
    }
    await store.stopRecording();
    if (!duringStop) await earlierResult();

    state.diarizationCallback({
      noteId: NOTE_ID,
      sessionId: "diar-2",
      segments: [diarized("Sure, go ahead.", 2.0, "Dave")],
    });
    await settle();

    assert.deepEqual(rowsOf(note), [
      ["Yeah.", 1.0, "Carol"],
      ["Sure, go ahead.", 2.0, "Dave"],
    ]);
  });
}

// Main sends a skipped diarization before the stop call returns, so the
// listener must read the seed length only after its getNote round trip.
test("a skipped diarization sent before stop returns still leaves the seeded rows alone", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "diar-skipped" });
  const { store, parseTranscriptSegments } = await loadModules(t, api);
  const note = notes.get(NOTE_ID);
  note.transcript = JSON.stringify([diarized("Yeah.", 1.0, "Carol")]);

  state.onStop = (sessionId) =>
    state.diarizationCallback({
      noteId: NOTE_ID,
      sessionId,
      segments: [{ id: "segment-0", text: "Yeah.", source: "system", timestamp: 1760000100001 }],
    });
  const seedSegments = parseTranscriptSegments(note.transcript);
  assert.equal(await store.startRecording({ ...START_ARGS, seedSegments }), true);
  state.segmentCallback({
    type: "final",
    source: "system",
    text: "Yeah.",
    timestamp: 1760000100000,
  });
  await store.stopRecording();
  await settle();

  assert.deepEqual(rowsOf(note)[0], ["Yeah.", 1.0, "Carol"]);
});

for (const completionTiming of ["while recording", "during stop", "after stop"]) {
  test(`a stop-only transcript is replaced once on a resumed session's earlier completion (${completionTiming})`, async (t) => {
    const { api, state, notes } = createElectronAPI();
    const { store, parseSeedSegments } = await loadModules(t, api);
    const note = notes.get(NOTE_ID);
    state.stopDiarizationSessionId = "diar-first";
    state.stopTranscript = "First sentence. Second sentence.";
    assert.equal(await store.startRecording(START_ARGS), true);
    await store.stopRecording();

    state.stopDiarizationSessionId = "diar-resumed";
    state.stopTranscript = completionTiming === "during stop" ? "New session." : "";
    assert.equal(
      await store.startRecording({
        ...START_ARGS,
        seedSegments: parseSeedSegments(note.transcript),
      }),
      true
    );
    if (completionTiming !== "during stop") {
      state.segmentCallback({
        type: "final",
        source: "system",
        text: "New session.",
        timestamp: 1760000100000,
      });
    }
    const earlierCompletion = async () => {
      state.diarizationCallback({
        noteId: NOTE_ID,
        sessionId: "diar-first",
        segments: [
          diarized("First sentence.", 1.0, "Carol"),
          diarized("Second sentence.", 2.0, "Carol"),
        ],
      });
      await settle();
    };

    if (completionTiming === "while recording") {
      await earlierCompletion();
      await store.persistLiveTranscript();
    } else if (completionTiming === "during stop") {
      const stop = api.meetingTranscriptionStop;
      api.meetingTranscriptionStop = async () => {
        await earlierCompletion();
        return stop();
      };
    }
    await store.stopRecording();
    if (completionTiming === "after stop") await earlierCompletion();

    state.diarizationCallback({
      noteId: NOTE_ID,
      sessionId: "diar-resumed",
      segments: [diarized("New session.", 3.0, "Dave")],
    });
    await settle();

    assert.deepEqual(rowsOf(note), [
      ["First sentence.", 1.0, "Carol"],
      ["Second sentence.", 2.0, "Carol"],
      ["New session.", 3.0, "Dave"],
    ]);
  });
}

test("late diarization names the session recorder even when no live row arrived", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "bobs-session" });
  state.stopTranscript = "Bob's words";
  const { store, parseTranscriptSegments } = await loadModules(t, api);
  await store.startRecording({ ...START_ARGS, recorderName: "Bob Viewer" });
  await store.stopRecording();
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "bobs-session",
    segments: [{ source: "mic", speaker: "you", text: "Bob's words", timestamp: 1 }],
  });
  await settle();
  const segments = parseTranscriptSegments(notes.get(NOTE_ID).transcript);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].recorderName, "Bob Viewer");
});

test("a self correction during resumed recording leaves earlier recorders alone", async (t) => {
  const { api } = createElectronAPI();
  const store = await loadStore(t, api);
  await store.startRecording({
    ...START_ARGS,
    recorderName: "Bob Viewer",
    seedSegments: [
      {
        id: "alice",
        source: "mic",
        speaker: "you",
        text: "Alice",
        speakerName: "Alice Owner",
        speakerLocked: true,
      },
      { id: "bob", source: "mic", speaker: "you", text: "Bob", recorderName: "Bob Viewer" },
    ],
  });
  store.lockSpeaker("you", "Bob Corrected", "Bob Viewer");
  const segments = store.useMeetingRecordingStore.getState().segments;
  assert.equal(segments[0].speakerName, "Alice Owner");
  assert.equal(segments[1].speakerName, "Bob Corrected");
  await store.stopRecording();
});

test("two late completions keep distinct, stable row IDs in the next live recording", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  const note = notes.get(NOTE_ID);
  const start = () => store.startRecording({ ...START_ARGS, noteTranscript: note.transcript });
  for (const text of ["first", "second"]) {
    await start();
    state.segmentCallback({ type: "final", source: "system", text, timestamp: Date.now() });
    state.stopDiarizationSessionId = text;
    await store.stopRecording();
  }
  await start();
  const rows = () => store.useMeetingRecordingStore.getState().segments;
  const originalIds = rows().map((row) => row.id);
  for (const sessionId of ["first", "second"]) {
    state.diarizationCallback({
      noteId: NOTE_ID,
      sessionId,
      segments: [
        diarized(sessionId, 0.1, "Alice"),
        { ...diarized(sessionId + " tail", 0.5, "Alice"), id: "segment-1" },
      ],
    });
    await settle();
  }
  assert.deepEqual(
    rows().map((row) => row.text),
    ["first", "first tail", "second", "second tail"]
  );
  assert.deepEqual([rows()[0].id, rows()[2].id], originalIds);
  assert.equal(new Set(rows().map((row) => row.id)).size, 4);
  await store.stopRecording();
});

// Main decodes the audio still buffered at stop and sends those lines before its
// stop reply. They belong in the note at once, not only once diarization is done.
function sendDuringStop(api, state, events) {
  const stop = api.meetingTranscriptionStop;
  api.meetingTranscriptionStop = async () => {
    for (const event of events) state.segmentCallback?.(event);
    return stop();
  };
}

const finalSegment = (text, timestamp) => ({ type: "final", source: "system", text, timestamp });
const savedTexts = (notes) => JSON.parse(notes.get(NOTE_ID).transcript).map((row) => row.text);

test("lines main sends while the recording stops are saved by the stop itself", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  state.stopTranscript = "first line last line";
  sendDuringStop(api, state, [finalSegment("last line", 1760000009000)]);

  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback(finalSegment("first line", 1760000001000));
  await store.stopRecording();

  assert.deepEqual(savedTexts(notes), ["first line", "last line"]);
  assert.equal(state.segmentCallback, null, "the listener must not outlive the stop");
});

test("a recording whose only line arrives while it stops saves it once", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  state.stopTranscript = "only line";
  sendDuringStop(api, state, [finalSegment("only line", 1760000001000)]);

  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();

  assert.deepEqual(savedTexts(notes), ["only line"]);
});

test("a mic line main retracts while the recording stops is not saved", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  const echo = { source: "mic", text: "echoed line", timestamp: 1760000002000 };
  sendDuringStop(api, state, [{ ...echo, type: "retract" }]);

  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback(finalSegment("first line", 1760000001000));
  state.segmentCallback({ ...echo, type: "final" });
  await store.stopRecording();

  assert.deepEqual(savedTexts(notes), ["first line"]);
});

test("retracting the only line of a fresh note during stop clears the transcript instead of writing []", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  const echo = { source: "mic", text: "echoed line", timestamp: 1760000002000 };
  sendDuringStop(api, state, [{ ...echo, type: "retract" }]);

  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback({ ...echo, type: "final" });
  await store.stopRecording();

  assert.equal(notes.get(NOTE_ID).transcript, "");
  assert.deepEqual(store.useMeetingRecordingStore.getState().segments, []);
});

// The capture worklets hand over their last, partly filled buffers asynchronously
// across the Web Audio thread when told to stop.
test("the audio still in the mic and system capture worklets at stop reaches main", async (t) => {
  const { api } = createElectronAPI();
  api.checkSystemAudioAccess = async () => ({
    granted: true,
    status: "granted",
    mode: "loopback",
    strategy: "loopback",
  });
  api.meetingTranscriptionStart = async () => ({
    success: true,
    systemAudioMode: "loopback",
    systemAudioStrategy: "loopback",
  });
  const sent = [];
  api.meetingTranscriptionSend = (chunk, source) => sent.push([source, chunk.byteLength]);
  const store = await loadStore(t, api);
  globalThis.navigator.mediaDevices.getDisplayMedia = async () => ({
    getTracks: () => [{ kind: "audio", readyState: "live", enabled: true, stop() {} }],
    getAudioTracks: () => [{ kind: "audio", readyState: "live", enabled: true, stop() {} }],
    getVideoTracks: () => [],
  });
  let created = 0;
  globalThis.AudioWorkletNode = class {
    constructor() {
      const byteLength = ++created === 1 ? 320 : 640;
      const port = {
        onmessage: null,
        postMessage: (message) => {
          if (message === "stop") {
            setTimeout(() => port.onmessage?.({ data: new ArrayBuffer(byteLength) }), 10);
          }
        },
      };
      this.port = port;
    }
    connect() {}
    disconnect() {}
  };

  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();

  assert.deepEqual(sent, [
    ["mic", 320],
    ["system", 640],
  ]);
});

test("diarization after the stop labels the lines the stop saved, without repeating them", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "diar-tail" });
  const store = await loadStore(t, api);
  state.stopTranscript = "first line last line";
  sendDuringStop(api, state, [finalSegment("last line", 1760000009000)]);

  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback(finalSegment("first line", 1760000001000));
  await store.stopRecording();
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-tail",
    segments: [diarized("first line", 1.0, "Ada"), diarized("last line", 9.0, "Bob")],
  });
  await settle();

  assert.deepEqual(savedTexts(notes), ["first line", "last line"]);
});

test("final live speaker identifications flushed during stop label tail system lines without latching liveSpeakerDetectionActive", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  const stop = api.meetingTranscriptionStop;
  api.meetingTranscriptionStop = async () => {
    assert.equal(store.useMeetingRecordingStore.getState().isStopping, true);
    state.speakerCallback?.({
      speakerId: "speaker_0",
      displayName: "Grace",
      startTime: 1760000008000,
      endTime: 1760000010500,
      speechStartTime: 1760000008500,
      speechEndTime: 1760000010000,
    });
    state.segmentCallback?.({
      type: "final",
      source: "system",
      text: "closing thought",
      timestamp: 1760000009000,
      endTimestamp: 1760000009800,
    });
    return stop();
  };

  assert.equal(await store.startRecording(START_ARGS), true);
  await store.stopRecording();

  const saved = JSON.parse(notes.get(NOTE_ID).transcript);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].text, "closing thought");
  assert.equal(saved[0].speakerName, "Grace");
  assert.equal(store.useMeetingRecordingStore.getState().liveSpeakerDetectionActive, false);
  assert.equal(store.useMeetingRecordingStore.getState().isStopping, false);
  assert.equal(state.speakerCallback, null);
  assert.equal(state.mergeCallback, null);
});

test("resuming a note keeps seeded lines in store.transcript and merges diarization over tail lines added at stop", async (t) => {
  const { api, state, notes } = createElectronAPI({ stopDiarizationSessionId: "diar-resumed" });
  const store = await loadStore(t, api);
  const seedSegments = [
    {
      id: "seed-0",
      text: "earlier line",
      source: "system",
      timestamp: 1760000000500,
      speaker: "speaker_0",
      speakerName: "Alice",
    },
  ];
  state.stopTranscript = "resumed tail";
  sendDuringStop(api, state, [finalSegment("resumed tail", 1760000009000)]);

  assert.equal(await store.startRecording({ ...START_ARGS, seedSegments }), true);
  await store.stopRecording();

  assert.deepEqual(savedTexts(notes), ["earlier line", "resumed tail"]);
  assert.equal(store.useMeetingRecordingStore.getState().transcript, "earlier line resumed tail");

  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-resumed",
    segments: [diarized("resumed tail", 9.0, "Bob")],
  });
  await settle();

  const saved = JSON.parse(notes.get(NOTE_ID).transcript);
  assert.deepEqual(
    saved.map((row) => [row.text, row.speakerName ?? null]),
    [
      ["earlier line", "Alice"],
      ["resumed tail", "Bob"],
    ]
  );
});

test("a speaker lock applied while the post-stop write is still in flight is persisted before stop finishes", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const store = await loadStore(t, api);
  sendDuringStop(api, state, [finalSegment("tail line", 1760000009000)]);

  let writeCount = 0;
  const origUpdateNote = api.updateNote;
  api.updateNote = async (id, patch) => {
    writeCount += 1;
    if (writeCount === 2) {
      // Simulate user renaming speaker while Write 2 is already in flight (isStopping === true).
      const speakerId = store.useMeetingRecordingStore.getState().segments[0].speaker;
      store.lockSpeaker(speakerId, "Dana");
    }
    return origUpdateNote(id, patch);
  };

  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback(finalSegment("first line", 1760000001000));
  await store.stopRecording();

  const saved = JSON.parse(notes.get(NOTE_ID).transcript);
  assert.deepEqual(
    saved.map((row) => [row.text, row.speakerName ?? null, Boolean(row.speakerNameFromUser)]),
    [
      ["first line", "Dana", true],
      ["tail line", "Dana", true],
    ]
  );
});

test("a split turn from session 1 arriving during session 2 advances sessionSeedLength so session 2 diarization leaves session 1 intact", async (t) => {
  const { api, state, notes } = createElectronAPI();
  const { store, parseSeedSegments } = await loadModules(t, api);
  const note = notes.get(NOTE_ID);
  const parentText = "Speaker A starts here. Speaker B answers right away.";

  state.stopDiarizationSessionId = "diar-s1";
  assert.equal(await store.startRecording(START_ARGS), true);
  state.segmentCallback(finalSegment(parentText, 1760000005000));
  await store.stopRecording();

  // Start resumed session 2 and record a line that repeats session 1's second split sentence.
  state.stopDiarizationSessionId = "diar-s2";
  assert.equal(
    await store.startRecording({
      ...START_ARGS,
      seedSegments: parseSeedSegments(note.transcript),
    }),
    true
  );
  state.segmentCallback(finalSegment("Speaker B answers right away.", 1760000100000));

  // Session 1's diarization splits 1 live row into 2 (removedCount = -1) while session 2 is recording.
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-s1",
    segments: [
      {
        ...diarized("Speaker A starts here.", 5.0, "Alice"),
        speaker: "speaker_0",
        splitGroupId: "segment-0",
        splitParentText: parentText,
      },
      {
        ...diarized("Speaker B answers right away.", 11.0, "Bob"),
        id: "segment-0-part-1",
        speaker: "speaker_1",
        splitGroupId: "segment-0",
        splitParentText: parentText,
      },
    ],
  });
  await settle();

  await store.stopRecording();
  state.diarizationCallback({
    noteId: NOTE_ID,
    sessionId: "diar-s2",
    segments: [
      { ...diarized("Speaker B answers right away.", 2.0, "Carol"), speaker: "speaker_2" },
    ],
  });
  await settle();

  const saved = JSON.parse(notes.get(NOTE_ID).transcript);
  assert.deepEqual(
    saved.map((row) => [row.text, row.timestamp, row.speakerName]),
    [
      ["Speaker A starts here.", 5.0, "Alice"],
      ["Speaker B answers right away.", 11.0, "Bob"],
      ["Speaker B answers right away.", 2.0, "Carol"],
    ]
  );
  for (const row of saved) {
    assert.equal("splitGroupId" in row, false);
    assert.equal("splitParentText" in row, false);
  }
});
