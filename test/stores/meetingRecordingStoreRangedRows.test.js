const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createRendererServer,
  installBrowserGlobals,
  installMicCaptureGlobals,
} = require("../lib/rendererTestHarness");

// Local-model rows carry the range of their audio and arrive after the speaker
// identifications that covered it, so the live transcript labels them by overlap
// and lets a later identification that covers more of the row correct it.

const T = 1_800_000_000_000;
const START_ARGS = {
  noteId: 31,
  noteTitle: "Standup",
  folderId: null,
  autoEndEligible: true,
};

function createElectronAPI(startResult) {
  const noopListener = () => () => {};
  const state = { segmentCallback: null, speakerCallback: null };
  const api = {
    checkSystemAudioAccess: async () => ({
      granted: true,
      status: "granted",
      mode: "native",
      strategy: "native",
    }),
    checkModelStatus: async () => ({ success: true, downloaded: true }),
    meetingTranscriptionStart: async (options) => ({
      success: true,
      systemAudioMode: "native",
      systemAudioStrategy: "native",
      speakerIndexBase: options.speakerIndexBase,
      ...startResult,
    }),
    meetingTranscriptionSetSystemAudioAvailable: async () => ({ success: true }),
    meetingTranscriptionStop: async () => ({ success: true, diarizationSessionId: null }),
    meetingTranscriptionSend: () => {},
    getNote: async () => null,
    updateNote: async () => ({ success: true }),
    onMeetingDiarizationComplete: noopListener,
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
    onMeetingSpeakersMerged: noopListener,
    onMeetingSessionSpeakerConfigUpdated: noopListener,
    onMeetingTranscriptionError: noopListener,
    onMeetingTranscriptionFatalError: noopListener,
    onMeetingSystemAudioSilent: noopListener,
  };
  return { api, state };
}

async function startMeeting(t, startResult = {}) {
  const { api, state } = createElectronAPI(startResult);
  let store = null;
  // Registered before the globals so the recording stops while `window` still exists.
  t.after(() => store?.stopRecording());
  installMicCaptureGlobals(t);
  installBrowserGlobals(t, {
    window: { electronAPI: api, setTimeout: (fn, ms) => setTimeout(fn, ms) },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-meeting-ranged-rows-test-",
  });
  store = await vite.ssrLoadModule("/stores/meetingRecordingStore.ts");
  assert.equal(await store.startRecording(START_ARGS), true);
  return {
    store,
    identify: (identification) => state.speakerCallback(identification),
    final: (segment) => state.segmentCallback({ type: "final", ...segment }),
    rows: () => store.useMeetingRecordingStore.getState().segments,
  };
}

const A = (startTime, endTime, displayName) => ({
  speakerId: "speaker_0",
  displayName,
  startTime,
  endTime,
});
const B = (startTime, endTime, displayName) => ({
  speakerId: "speaker_1",
  displayName,
  startTime,
  endTime,
});

for (const mode of ["cloud", "local"]) {
  test(`${mode} rows delivered before and after a whole-turn correction agree`, async (t) => {
    const { store, identify, final, rows } = await startMeeting(t);
    const words = {
      source: "system",
      timestamp: T + 2200,
      ...(mode === "local" && { endTimestamp: T + 24_000 }),
    };
    identify({
      ...A(T, T + 5000, "Ana"),
      speechStartTime: T + 750,
      speechEndTime: T + 4250,
      tentative: true,
    });
    final({ text: "early delivery", ...words });
    assert.equal(rows()[0].speaker, "speaker_0");
    store.lockSpeaker("speaker_0", "Anna");
    assert.equal(rows()[0].speakerLocked, false);
    identify({
      ...B(T, T + 10_000, "Bea"),
      speechStartTime: T + 750,
      speechEndTime: T + 9250,
      rejudged: true,
      retroactive: true,
    });
    final({ text: "late delivery", ...words });
    assert.deepEqual(
      rows().map(({ speakerName }) => speakerName),
      ["Bea", "Bea"]
    );
  });
}

test("two cloud windows covering a timestamp only with padding agree on early and late finals", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  const point = { source: "system", timestamp: T + 5100 };
  identify({ ...A(T, T + 5750, "Ana"), speechStartTime: T + 750, speechEndTime: T + 5000 });
  final({ text: "early delivery", ...point });
  identify({ ...B(T + 4650, T + 8000, "Bea"), speechStartTime: T + 5400, speechEndTime: T + 7250 });
  final({ text: "late delivery", ...point });
  assert.deepEqual(
    rows().map((row) => row.speakerName),
    ["Ana", "Ana"]
  );
});

test("a second attendee's voice takes a local row from the one-on-one fallback", async (t) => {
  const { store, identify, final, rows } = await startMeeting(t, {
    oneOnOneAttendee: { displayName: "Ada", email: null },
  });
  final({ text: "hello", source: "system", timestamp: T, endTimestamp: T + 3000 });
  assert.equal(rows()[0].speakerName, "Ada");
  store.setSessionExpectedCount(3);
  identify(B(T + 4000, T + 7000, "Bea"));
  final({ text: "joining now", source: "system", timestamp: T + 4500, endTimestamp: T + 6500 });
  assert.equal(rows()[1].speaker, "speaker_1");
  assert.equal(rows()[1].speakerName, "Bea");
});

test("a ranged row takes the speaker heard for most of it", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 3000));
  identify(B(T + 3000, T + 9000));
  // The row starts inside A's window, so the point rule would give it to A.
  final({ text: "hello", source: "system", timestamp: T + 2500, endTimestamp: T + 8000 });
  assert.equal(rows()[0].speaker, "speaker_1");
  assert.equal(rows()[0].speakerStatus, "confirmed");
});

test("a later identification that covers more of a ranged row relabels it", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 1000));
  final({ text: "hello", source: "system", timestamp: T + 500, endTimestamp: T + 8000 });
  assert.equal(rows()[0].speaker, "speaker_0");
  identify(B(T + 1000, T + 8500));
  assert.equal(rows()[0].speaker, "speaker_1");
});

test("an identification covering less of a ranged row leaves it alone", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 6000));
  final({ text: "hello", source: "system", timestamp: T + 500, endTimestamp: T + 8000 });
  identify(B(T + 6000, T + 8500));
  assert.equal(rows()[0].speaker, "speaker_0");
});

test("a ranged row moved to another speaker drops the previous speaker's name", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 1000, "Ana"));
  final({ text: "hello", source: "system", timestamp: T + 500, endTimestamp: T + 8000 });
  assert.equal(rows()[0].speakerName, "Ana");
  identify(B(T + 1000, T + 8500));
  assert.equal(rows()[0].speaker, "speaker_1");
  assert.equal(rows()[0].speakerName, undefined);
});

test("a ranged row kept on the same speaker keeps its name when the new pick has none", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 2000, "Ana"));
  final({ text: "hello", source: "system", timestamp: T + 500, endTimestamp: T + 8000 });
  assert.equal(rows()[0].speakerName, "Ana");
  // Its end puts the named identification past retention, so the pick itself has no name.
  identify(A(T + 1000, T + 122_500, null));
  assert.equal(rows()[0].speaker, "speaker_0");
  assert.equal(rows()[0].speakerName, "Ana");
});

test("a ranged row heard by no identification yet is labelled by the next one", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  final({ text: "early", source: "system", timestamp: T + 500, endTimestamp: T + 4000 });
  assert.equal(rows()[0].speakerStatus, "provisional");
  identify(B(T, T + 4500, "Bo"));
  assert.equal(rows()[0].speaker, "speaker_1");
  assert.equal(rows()[0].speakerName, "Bo");
  assert.equal(rows()[0].speakerStatus, "confirmed");
});

// Naming a speaker names their ranged rows without locking them: a row picked for
// Ana from a sliver of her window can still be someone else, and main moves its own
// copy when that voice's window arrives, so the row must follow it.
test("a ranged row named after its speaker still moves to the voice that fills its range", async (t) => {
  const { store, identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 1000));
  final({ text: "hello", source: "system", timestamp: T + 500, endTimestamp: T + 8000 });
  store.lockSpeaker("speaker_0", "Ana");
  assert.equal(rows()[0].speakerName, "Ana");
  assert.notEqual(rows()[0].speakerLocked, true);
  identify(B(T + 1000, T + 8500));
  assert.equal(rows()[0].speaker, "speaker_1");
  assert.notEqual(rows()[0].speakerName, "Ana");
});

test("a row without a range keeps the point-in-window rule", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 3000));
  identify(B(T + 3000, T + 9000));
  final({ text: "cloud", source: "system", timestamp: T + 2900 });
  assert.equal(rows()[0].speaker, "speaker_0");
  identify(B(T + 2000, T + 9500)); // contains the point, but the row is already confirmed
  assert.equal(rows()[0].speaker, "speaker_0");
});

test("a mic row with a range is not given a remote speaker", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 9000));
  final({ text: "mine", source: "mic", timestamp: T + 500, endTimestamp: T + 4000 });
  assert.notEqual(rows()[0].speaker, "speaker_0");
});

test("a row arriving 100 s after its audio still finds its speaker", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 5000));
  identify(B(T + 100_000, T + 101_000));
  final({ text: "late", source: "system", timestamp: T + 500, endTimestamp: T + 4500 });
  assert.equal(rows()[0].speaker, "speaker_0");
});

// One speech segment as the live identifier reports it (padded start T): the
// embedding hears A until T+5750, though B started talking at T+4000.
const inSegment = (speaker, endOffset) => speaker(T, T + endOffset, null);

test("a row first heard as the earlier speaker moves to the next one as their audio accumulates", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  for (const end of [1750, 2750, 3750, 4750, 5750]) identify(inSegment(A, end));
  final({ text: "over to you", source: "system", timestamp: T + 4000, endTimestamp: T + 9000 });
  assert.equal(rows()[0].speaker, "speaker_0");

  // 1 s of B against 1.75 s of A: still A.
  identify(inSegment(B, 6750));
  assert.equal(rows()[0].speaker, "speaker_0");

  identify(inSegment(B, 7750));
  assert.equal(rows()[0].speaker, "speaker_1");
});

test("a row in the earlier speaker's part keeps them as the next speaker is heard", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  for (const end of [1750, 2750, 3750, 4750, 5750]) identify(inSegment(A, end));
  final({ text: "my part", source: "system", timestamp: T + 750, endTimestamp: T + 4000 });
  for (const end of [6750, 7750, 8750, 9750]) identify(inSegment(B, end));
  assert.equal(rows()[0].speaker, "speaker_0");
});

test("an explicitly named local You row stays movable and retains its side when reopened", async (t) => {
  const { store, identify, final, rows } = await startMeeting(t);
  const { isSelfSideSegment, mergeTranscriptSegments, serializeTranscriptSegments } =
    await import("../../src/utils/transcriptSpeakerState.ts");
  const { parseTranscriptSegments } = await import("../../src/utils/parseTranscriptSegments.ts");
  identify(A(T, T + 2000));
  final({ text: "mine", source: "system", timestamp: T + 500, endTimestamp: T + 8000 });
  store.lockSpeaker("speaker_0", "You");
  const [named] = rows();
  assert.equal(named.speakerLocked, false);
  assert.equal(isSelfSideSegment(named, {}, "You"), true);
  const [stored] = parseTranscriptSegments(serializeTranscriptSegments([named]));
  assert.equal(isSelfSideSegment(stored, { speaker_0: "My profile name" }, "You"), true);
  const [reassigned] = mergeTranscriptSegments(
    [stored],
    [{ ...stored, speaker: "speaker_1", speakerName: undefined, speakerNameFromUser: undefined }]
  );
  assert.equal(reassigned.speakerName, undefined);
  identify(B(T + 2000, T + 8500, "You"));
  assert.equal(rows()[0].speaker, "speaker_1");
  assert.equal(isSelfSideSegment(rows()[0], {}, "You"), false);
});

test("a delayed local final uses the evidence retained for its outstanding decode", async (t) => {
  const { identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 5000, "Ana"));
  identify({ ...B(T + 125_000, T + 130_000, "Bo"), retainFromTime: T });
  final({ text: "delayed", source: "system", timestamp: T + 500, endTimestamp: T + 4500 });
  assert.equal(rows()[0].speaker, "speaker_0");
  assert.equal(rows()[0].speakerName, "Ana");
});

test("lockSegmentSpeaker locks a single live turn to Chad without overwriting Josh, survives re-identification and cluster renames, and carries Chad forward", async (t) => {
  const { store, identify, final, rows } = await startMeeting(t);
  identify(A(T, T + 6500));
  final({
    text: "Hey Chad, ready to ship?",
    source: "system",
    timestamp: T + 500,
    endTimestamp: T + 3500,
  });
  final({
    text: "Yeah, push it now.",
    source: "system",
    timestamp: T + 3800,
    endTimestamp: T + 6500,
  });

  // Name speaker_0 "Josh" across the cluster first (ranged rows stay speakerLocked=false, speakerNameFromUser=true).
  store.lockSpeaker("speaker_0", "Josh");
  assert.equal(rows()[0].speakerName, "Josh");
  assert.equal(rows()[0].speakerLocked, false);
  assert.equal(rows()[1].speakerName, "Josh");

  // Reassign ONLY turn 2 ("Yeah, push it now.") to "Chad".
  const chadTurnId = rows()[1].id;
  const lockedResult = store.lockSegmentSpeaker(chadTurnId, "Chad");
  assert.ok(lockedResult);
  assert.ok(lockedResult.speakerId.startsWith("override_"));
  assert.equal(lockedResult.startTime, T + 3800);
  assert.equal(lockedResult.endTime, T + 6500);

  // Turn 1 remains "Josh" on speaker_0; Turn 2 is unconditionally locked to "Chad" on its detached override id.
  assert.equal(rows()[0].speaker, "speaker_0");
  assert.equal(rows()[0].speakerName, "Josh");
  assert.equal(rows()[1].speaker, lockedResult.speakerId);
  assert.equal(rows()[1].speakerName, "Chad");
  assert.equal(rows()[1].speakerLocked, true);
  assert.equal(rows()[1].speakerLockSource, "user");

  // Subsequent speaker_0 identifications or cluster-wide rename ("Josh" -> "Joshua") never clobber Chad's turn!
  identify(A(T + 3500, T + 6600, "Josh"));
  store.lockSpeaker("speaker_0", "Joshua");
  assert.equal(rows()[0].speakerName, "Joshua");
  assert.equal(rows()[1].speakerName, "Chad");
  assert.equal(rows()[1].speaker, lockedResult.speakerId);

  // If Chad immediately continues speaking within 1.5s, provisional carry-forward uses "Chad" instead of "Joshua"!
  final({
    text: "And ping QA once deployed.",
    source: "system",
    timestamp: T + 7200,
  });
  assert.equal(rows()[2].speakerName, "Chad");
  assert.equal(rows()[2].speaker, lockedResult.speakerId);
});
