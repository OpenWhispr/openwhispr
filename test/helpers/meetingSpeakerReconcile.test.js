const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const identifierModulePath = require.resolve("../../src/helpers/liveSpeakerIdentifier");
const originalLoad = Module._load;
const handlers = new Map();

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: () => {},
    removeHandler: () => {},
  },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

// ipcHandlers pulls in a large module graph; stub the process boundaries and
// capture broadcasts so the prototype methods can run against a fake `this`.
function loadHandlers() {
  delete require.cache[handlersModulePath];
  delete require.cache[identifierModulePath];
  const broadcasts = [];

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return electronStub;
    }
    if (request === "./windowBroadcast" && parent?.filename === handlersModulePath) {
      return {
        broadcastToWindows: (channel, payload) => {
          broadcasts.push({ channel, payload });
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const IPCHandlers = require(handlersModulePath);
    const liveSpeakerIdentifier = require(identifierModulePath);
    return { IPCHandlers, liveSpeakerIdentifier, broadcasts };
  } finally {
    Module._load = originalLoad;
  }
}

function createMappingRecorder(existingMappings) {
  const calls = [];
  const databaseManager = {
    getSpeakerMappings: () => existingMappings,
    remapSpeakers: (noteId, changes) => calls.push({ noteId, changes }),
  };
  return { calls, databaseManager };
}

const NOTE_ID = 42;
const embedding = Array.from({ length: 8 }, (_, i) => (i === 0 ? 1 : 0));

function reconcile(IPCHandlers, databaseManager, liveSpeakerId) {
  const fakeThis = Object.assign(Object.create(IPCHandlers.prototype), { databaseManager });
  const liveState = {
    [liveSpeakerId]: {
      displayName: "Alice",
      profileId: 5,
      noteId: NOTE_ID,
      embedding,
    },
  };
  const segments = [];
  return IPCHandlers.prototype._reconcileLiveSpeakerState.call(
    fakeThis,
    liveState,
    { speaker_0: embedding },
    segments
  );
}

test("reconciliation keeps the mapping when live and offline ids already match", () => {
  const { IPCHandlers } = loadHandlers();
  const { calls, databaseManager } = createMappingRecorder([
    { speaker_id: "speaker_0", display_name: "Alice", profile_id: 5 },
  ]);

  reconcile(IPCHandlers, databaseManager, "speaker_0");

  assert.deepEqual(calls, [
    {
      noteId: NOTE_ID,
      changes: [
        { previousId: "speaker_0", speakerId: "speaker_0", profileId: 5, displayName: "Alice" },
      ],
    },
  ]);
});

test("reconciliation migrates the mapping when the offline id differs", () => {
  const { IPCHandlers } = loadHandlers();
  const { calls, databaseManager } = createMappingRecorder([
    { speaker_id: "speaker_3", display_name: "Alice", profile_id: 5 },
  ]);

  reconcile(IPCHandlers, databaseManager, "speaker_3");

  assert.deepEqual(calls, [
    {
      noteId: NOTE_ID,
      changes: [
        { previousId: "speaker_3", speakerId: "speaker_0", profileId: 5, displayName: "Alice" },
      ],
    },
  ]);
});

test("post-call reconciliation preserves both names and profiles when speaker ids swap", (t) => {
  const { IPCHandlers } = loadHandlers();
  const { createDb } = require("./harness/db");
  const databaseManager = createDb(t);
  if (!databaseManager) return;
  const noteId = databaseManager.saveNote("Meeting", "", "meeting").note.id;
  const ada = databaseManager.upsertSpeakerProfile(
    "Ada",
    null,
    Buffer.from(new Float32Array([1, 0]).buffer)
  );
  const ben = databaseManager.upsertSpeakerProfile(
    "Ben",
    null,
    Buffer.from(new Float32Array([0, 1]).buffer)
  );
  databaseManager.setSpeakerMapping(noteId, "speaker_0", ada.id, "Ada");
  databaseManager.setSpeakerMapping(noteId, "speaker_1", ben.id, "Ben");
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), { databaseManager });
  handlers._reconcileLiveSpeakerState(
    { speaker_0: { noteId, embedding: [1, 0] }, speaker_1: { noteId, embedding: [0, 1] } },
    { speaker_0: [0, 1], speaker_1: [1, 0] },
    []
  );
  const saved = databaseManager.getSpeakerMappings(noteId);
  assert.deepEqual(
    Object.fromEntries(saved.map((row) => [row.speaker_id, [row.display_name, row.profile_id]])),
    { speaker_0: ["Ben", ben.id], speaker_1: ["Ada", ada.id] }
  );
});

// A permissive `this` for setupHandlers: registration only stores closures.
function anything() {
  return new Proxy(function () {}, {
    get: (t, prop) => {
      if (prop === Symbol.toPrimitive || prop === "toString") return () => "";
      if (prop === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

// Live speaker ids restart with every meeting, so another note's speaker_0 is
// not the live speaker_0.
test("labeling another note during a recording leaves the live speaker unnamed", async () => {
  const { IPCHandlers, liveSpeakerIdentifier } = loadHandlers();
  liveSpeakerIdentifier._assignSpeakerId(new Float32Array(embedding));
  const target = {
    _activeMeetingNoteId: NOTE_ID,
    databaseManager: {
      getNoteSpeakerEmbeddings: () => [],
      linkSpeakerProfile: () => null,
      setSpeakerMapping: () => {},
    },
  };
  IPCHandlers.prototype.setupHandlers.call(
    new Proxy(target, { get: (t, prop) => (prop in t ? t[prop] : anything()) })
  );

  await handlers.get("set-speaker-mapping")({}, NOTE_ID + 1, "speaker_0", "Alice");

  const { displayName, noteId } = liveSpeakerIdentifier.getTransientState().speaker_0;
  assert.deepEqual({ displayName, noteId }, { displayName: null, noteId: null });
});

// A finished one-on-one's diarization can land while the next meeting records.
test("auto-labeling a finished one-on-one leaves the live speaker unnamed", async () => {
  const { IPCHandlers, liveSpeakerIdentifier } = loadHandlers();
  liveSpeakerIdentifier._assignSpeakerId(new Float32Array(embedding));
  const note = {
    participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
    transcript: JSON.stringify([
      {
        source: "system",
        speaker: "speaker_0",
        text: "hi everyone thanks for joining the weekly sync",
        timestamp: 0,
        endTimestamp: 12,
      },
    ]),
  };
  const mappings = [];
  const fakeThis = Object.assign(Object.create(IPCHandlers.prototype), {
    _activeMeetingNoteId: NOTE_ID,
    databaseManager: {
      getNote: () => note,
      getGoogleAccounts: () => [],
      getNoteSpeakerEmbeddings: () => [
        { speaker_id: "speaker_0", embedding: Buffer.from(new Float32Array(embedding).buffer) },
      ],
      getSpeakerMappings: () => [],
      getSpeakerProfiles: () => [],
      upsertSpeakerProfile: (name) => ({ id: 7, display_name: name }),
      setSpeakerMapping: (...args) => mappings.push(args),
      updateNote: () => {},
    },
  });

  fakeThis._tryAutoLabelOneOnOne(NOTE_ID + 1);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(mappings, [[NOTE_ID + 1, "speaker_0", 7, "Ann"]]);
  const { displayName, noteId } = liveSpeakerIdentifier.getTransientState().speaker_0;
  assert.deepEqual({ displayName, noteId }, { displayName: null, noteId: null });
});

test("saving an expanded one-on-one never binds additional voices to the original attendee", async () => {
  const { IPCHandlers } = loadHandlers();
  const mappings = [];
  const note = {
    participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
    expected_speaker_count: 3,
    transcript: JSON.stringify([{ source: "system", speaker: "speaker_1", text: "joining" }]),
  };
  const fake = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: {
      getNote: () => note,
      getGoogleAccounts: () => [],
      getNoteSpeakerEmbeddings: () => [{ speaker_id: "speaker_1", embedding: Buffer.alloc(8) }],
      getSpeakerMappings: () => [],
      upsertSpeakerProfile: () => ({ id: 7, display_name: "Ann" }),
      setSpeakerMapping: (...args) => mappings.push(args),
    },
  });
  fake._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(mappings, []);
});

test("the invitee isn't assumed to be the remote voice when someone else is in the room", async () => {
  const { IPCHandlers } = loadHandlers();
  const label = async (micSpeaker) => {
    const mappings = [];
    const upserts = [];
    const note = {
      participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
      transcript: JSON.stringify([
        { source: "mic", speaker: micSpeaker, text: "welcome" },
        { source: "system", speaker: "speaker_0", text: "hello", timestamp: 0, endTimestamp: 30 },
      ]),
    };
    const fake = Object.assign(Object.create(IPCHandlers.prototype), {
      databaseManager: {
        getNote: () => note,
        getGoogleAccounts: () => [],
        getNoteSpeakerEmbeddings: () => [
          { speaker_id: "speaker_0", embedding: Buffer.alloc(16, 1) },
        ],
        getSpeakerMappings: () => [],
        upsertSpeakerProfile: (...args) => {
          upserts.push(args);
          return { id: 7, display_name: "Ann" };
        },
        setSpeakerMapping: (...args) => mappings.push(args),
        updateNote: () => {},
      },
    });
    fake._tryAutoLabelOneOnOne(NOTE_ID, new Map([["speaker_0", 30]]));
    await new Promise((resolve) => setImmediate(resolve));
    return [mappings.length, upserts.length];
  };
  assert.deepEqual(await label("you"), [1, 1]);
  assert.deepEqual(await label("speaker_1"), [0, 0]);
});

test("auto-labeling skips voiceprint enrollment for brief <10s clusters or multiple unmapped clusters", async () => {
  const { IPCHandlers } = loadHandlers();
  const mappings = [];
  const upserts = [];
  const makeFake = (transcript, embeddings) =>
    Object.assign(Object.create(IPCHandlers.prototype), {
      databaseManager: {
        getNote: () => ({
          participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
          transcript: JSON.stringify(transcript),
        }),
        getGoogleAccounts: () => [],
        getNoteSpeakerEmbeddings: () => embeddings,
        getSpeakerMappings: () => [],
        getSpeakerProfiles: () => [],
        upsertSpeakerProfile: (...args) => {
          upserts.push(args);
          return { id: 7, display_name: "Ann" };
        },
        setSpeakerMapping: (...args) => mappings.push(args),
        updateNote: () => {},
      },
    });

  // Case 1: Single unmapped remote cluster with < 10 s speech -> skip
  makeFake(
    [{ source: "system", speaker: "speaker_0", text: "hi", timestamp: 0, endTimestamp: 3 }],
    [{ speaker_id: "speaker_0", embedding: Buffer.from(new Float32Array(embedding).buffer) }]
  )._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));

  // Case 2: Multiple unmapped remote clusters -> never blend into 1 attendee
  makeFake(
    [
      { source: "system", speaker: "speaker_0", text: "hello", timestamp: 0, endTimestamp: 15 },
      { source: "system", speaker: "speaker_1", text: "world", timestamp: 16, endTimestamp: 30 },
    ],
    [
      { speaker_id: "speaker_0", embedding: Buffer.from(new Float32Array(embedding).buffer) },
      { speaker_id: "speaker_1", embedding: Buffer.from(new Float32Array(embedding).buffer) },
    ]
  )._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(upserts, []);
  assert.deepEqual(mappings, []);
});

test("a resumed one-on-one maps the new session's speaker beside the one already mapped", async () => {
  const { IPCHandlers } = loadHandlers();
  const upserts = [];
  const mappings = [];
  const note = {
    participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
    transcript: JSON.stringify([
      { source: "system", speaker: "speaker_0", text: "first session" },
      { source: "system", speaker: "speaker_1", text: "second session" },
    ]),
  };
  const fake = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: {
      getNote: () => note,
      getGoogleAccounts: () => [],
      getNoteSpeakerEmbeddings: () => [
        { speaker_id: "speaker_0", embedding: Buffer.alloc(16, 1) },
        { speaker_id: "speaker_1", embedding: Buffer.alloc(16, 2) },
      ],
      getSpeakerMappings: () => [{ speaker_id: "speaker_0", profile_id: 7, display_name: "Ann" }],
      upsertSpeakerProfile: (...args) => {
        upserts.push(args);
        return { id: 7, display_name: "Ann" };
      },
      setSpeakerMapping: (...args) => mappings.push(args),
      updateNote: () => {},
    },
    _retroactiveMapping: () => {},
  });

  fake._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(upserts.length, 1);
  assert.deepEqual(mappings, [[NOTE_ID, "speaker_1", 7, "Ann"]]);
});

test("a one-on-one speaker beside one mapped to somebody else is not given to the attendee", async () => {
  const { IPCHandlers } = loadHandlers();
  const mappings = [];
  const note = {
    participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
    transcript: JSON.stringify([
      { source: "system", speaker: "speaker_0", text: "a guest the user named" },
      { source: "system", speaker: "speaker_1", text: "somebody" },
    ]),
  };
  const fake = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: {
      getNote: () => note,
      getGoogleAccounts: () => [],
      getNoteSpeakerEmbeddings: () => [{ speaker_id: "speaker_1", embedding: Buffer.alloc(16, 2) }],
      getSpeakerMappings: () => [{ speaker_id: "speaker_0", profile_id: 9, display_name: "Bo" }],
      upsertSpeakerProfile: () => ({ id: 7, display_name: "Ann" }),
      setSpeakerMapping: (...args) => mappings.push(args),
    },
  });

  fake._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(mappings, []);
});

test("post-stop one-on-one auto-labeling names an enrolled invitee without touching their voiceprint, and leaves a speaker confirmed as someone else", async () => {
  const { IPCHandlers } = loadHandlers();
  const mappings = [];
  const upserts = [];

  // Case 1: Invitee already has an enrolled voiceprint and this note has no prior mapping to
  // them: the speaker is named after them, and the unmatched voice is not blended in.
  const enrolledMappings = [];
  const retroactive = [];
  const enrolledFake = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: {
      getNote: () => ({
        participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
        transcript: JSON.stringify([{ source: "system", speaker: "speaker_0", text: "hi" }]),
      }),
      getGoogleAccounts: () => [],
      getNoteSpeakerEmbeddings: () => [{ speaker_id: "speaker_0", embedding: Buffer.alloc(16, 3) }],
      getSpeakerMappings: () => [],
      getSpeakerProfiles: () => [{ id: 7, display_name: "Ann", email: "ann@example.com" }],
      upsertSpeakerProfile: (...args) => (upserts.push(args), { id: 7, display_name: "Ann" }),
      setSpeakerMapping: (...args) => enrolledMappings.push(args),
      updateNote: () => {},
    },
    _retroactiveMapping: (profile) => retroactive.push(profile),
  });
  enrolledFake._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(enrolledMappings, [[NOTE_ID, "speaker_0", 7, "Ann"]]);
  assert.deepEqual(retroactive, []);

  // Case 2: Post-call voice matching already confirmed another person ("Bo") on speaker_0.
  const confirmedOtherFake = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: {
      getNote: () => ({
        participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
        transcript: JSON.stringify([
          {
            source: "system",
            speaker: "speaker_0",
            speakerName: "Bo",
            speakerIsPlaceholder: false,
            text: "hi",
          },
        ]),
      }),
      getGoogleAccounts: () => [],
      getNoteSpeakerEmbeddings: () => [{ speaker_id: "speaker_0", embedding: Buffer.alloc(16, 4) }],
      getSpeakerMappings: () => [],
      getSpeakerProfiles: () => [],
      upsertSpeakerProfile: (...args) => (upserts.push(args), { id: 7, display_name: "Ann" }),
      setSpeakerMapping: (...args) => mappings.push(args),
    },
  });
  confirmedOtherFake._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(upserts, []);
  assert.deepEqual(mappings, []);
});

// A note recorded before the current embeddings has no voice to enroll, but the
// label still belongs to the profile the person already has.
test("labeling a speaker without a usable voice links the person's profile", async () => {
  const { IPCHandlers } = loadHandlers();
  const calls = { link: [], set: [] };
  const target = {
    _activeMeetingNoteId: null,
    databaseManager: {
      getNoteSpeakerEmbeddings: () => [],
      linkSpeakerProfile: (...args) => {
        calls.link.push(args);
        return { id: 9 };
      },
      setSpeakerMapping: (...args) => calls.set.push(args),
    },
  };
  IPCHandlers.prototype.setupHandlers.call(
    new Proxy(target, { get: (t, prop) => (prop in t ? t[prop] : anything()) })
  );

  const result = await handlers.get("set-speaker-mapping")(
    {},
    NOTE_ID,
    "speaker_1",
    "Ann",
    "ann@example.com"
  );

  assert.deepEqual(calls.link, [["Ann", "ann@example.com", null]]);
  assert.deepEqual(calls.set, [[NOTE_ID, "speaker_1", 9, "Ann"]]);
  assert.deepEqual(result, { success: true, profileId: 9 });
});

const THREE_ATTENDEES = [
  { email: "one@example.com" },
  { email: "two@example.com" },
  { email: "three@example.com" },
];

function refreshConfig(explicit, { expectedCount = 2, attendees = THREE_ATTENDEES } = {}) {
  const { IPCHandlers, liveSpeakerIdentifier, broadcasts } = loadHandlers();
  const fakeThis = Object.assign(Object.create(IPCHandlers.prototype), {
    activeMeetingSpeakerConfig: { enabled: true, expectedCount, explicit },
    _activeMeetingNoteId: NOTE_ID,
    databaseManager: { getGoogleAccounts: () => [] },
  });
  const note = { participants: JSON.stringify(attendees) };

  IPCHandlers.prototype._refreshMeetingSpeakerConfigFromNote.call(fakeThis, NOTE_ID, note);
  return { fakeThis, liveSpeakerIdentifier, broadcasts };
}

test("roster changes refresh an auto-derived speaker config", () => {
  const { fakeThis, liveSpeakerIdentifier, broadcasts } = refreshConfig(false);

  assert.equal(fakeThis.activeMeetingSpeakerConfig.expectedCount, 4);
  assert.equal(liveSpeakerIdentifier.maxSpeakers, 3);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].channel, "meeting-session-speaker-config-updated");
  assert.deepEqual(broadcasts[0].payload, { enabled: true, expectedCount: 4 });
});

test("a room on the note doesn't raise the speaker config", () => {
  const { fakeThis } = refreshConfig(false, {
    attendees: [...THREE_ATTENDEES, { email: "room@example.com", resource: true }],
  });

  assert.equal(fakeThis.activeMeetingSpeakerConfig.expectedCount, 4);
});

test("an explicit stepper count is never overridden by roster changes", () => {
  const { fakeThis, broadcasts } = refreshConfig(true);

  assert.equal(fakeThis.activeMeetingSpeakerConfig.expectedCount, 2);
  assert.deepEqual(broadcasts, []);
});

// Lowering the cap below the clusters already discovered makes the identifier
// fold every later voice onto an existing speaker — the collapse this refresh
// exists to prevent. A shrinking or emptied roster must be ignored.
test("a shrinking roster leaves the speaker cap untouched", () => {
  const shrunk = refreshConfig(false, {
    expectedCount: 4,
    attendees: [{ email: "one@example.com" }],
  });

  assert.equal(shrunk.fakeThis.activeMeetingSpeakerConfig.expectedCount, 4);
  assert.deepEqual(shrunk.broadcasts, []);

  const emptied = refreshConfig(false, { expectedCount: 4, attendees: [] });

  assert.equal(emptied.fakeThis.activeMeetingSpeakerConfig.expectedCount, 4);
  assert.deepEqual(emptied.broadcasts, []);
});

// With no count from the stepper or the note, main runs live identification
// uncapped and gated, and the stepper follows the speakers it confirms.
test.describe("automatic speaker mode", () => {
  const EMPTY_NOTE_ID = NOTE_ID + 1;
  const TWO_OTHERS_NOTE_ID = NOTE_ID + 2;
  const noteWithTwoOthers = {
    participants: JSON.stringify([{ email: "one@example.com" }, { email: "two@example.com" }]),
  };
  const notes = { [NOTE_ID]: {}, [EMPTY_NOTE_ID]: {}, [TWO_OTHERS_NOTE_ID]: noteWithTwoOthers };

  let self;
  let liveSpeakerIdentifier;
  let broadcasts;
  let limits;
  let noteWrites;
  let confirmed;

  const call = (method, ...args) => self[method](...args);

  test.beforeEach(() => {
    let IPCHandlers;
    ({ IPCHandlers, liveSpeakerIdentifier, broadcasts } = loadHandlers());
    limits = [];
    noteWrites = [];
    confirmed = 0;
    liveSpeakerIdentifier.setSpeakerLimit = (limit) => limits.push(limit);
    liveSpeakerIdentifier.getConfirmedSpeakerCount = () => confirmed;
    self = Object.assign(Object.create(IPCHandlers.prototype), {
      activeMeetingSpeakerConfig: { enabled: true, expectedCount: 2, auto: true },
      _activeMeetingNoteId: NOTE_ID,
      speakerDiarizationEnabled: true,
      databaseManager: {
        getNote: (id) => notes[id] ?? null,
        getGoogleAccounts: () => [],
        updateNote: (...args) => noteWrites.push(args),
      },
    });
  });

  test("a note with no count and no attendees starts in automatic mode", () => {
    assert.deepEqual(call("_resolveInitialMeetingSpeakerConfig", EMPTY_NOTE_ID), {
      enabled: true,
      expectedCount: 2,
      auto: true,
    });
  });

  test("a note with attendees is not automatic", () => {
    assert.equal(call("_resolveInitialMeetingSpeakerConfig", TWO_OTHERS_NOTE_ID).auto, false);
  });

  test("automatic mode runs the identifier uncapped and gated", () => {
    self.activeMeetingSpeakerConfig = { enabled: true, expectedCount: 2, auto: true };
    call("_applyLiveSpeakerLimit");
    assert.deepEqual(limits.at(-1), { maxSpeakers: 7, gated: true });
  });

  test("the diarization toggle keeps automatic mode", () => {
    self.activeMeetingSpeakerConfig = { enabled: true, expectedCount: 2, auto: true };
    call("_setSessionSpeakerConfig", { enabled: false, expectedCount: 2, countIsExplicit: false });
    assert.deepEqual(self.activeMeetingSpeakerConfig, {
      enabled: false,
      expectedCount: 2,
      auto: true,
    });
    assert.deepEqual(limits.at(-1), { maxSpeakers: 7, gated: true });
  });

  test("toggling sharedMic keeps automatic mode and drops mic capture when turned off", () => {
    let disabledCalls = 0;
    let unlinkCalls = 0;
    let cloudLimitChecks = 0;
    self._onMeetingSharedMicDisabled = () => {
      disabledCalls += 1;
    };
    self._unlinkOneOnOneAttendee = () => {
      unlinkCalls += 1;
    };
    self._applyGatewaySpeakerLimit = () => {
      cloudLimitChecks += 1;
    };
    self.activeMeetingSpeakerConfig = { enabled: true, expectedCount: 2, auto: true };
    call("_setSessionSpeakerConfig", {
      enabled: true,
      expectedCount: 2,
      countIsExplicit: false,
      sharedMic: true,
    });
    assert.deepEqual(self.activeMeetingSpeakerConfig, {
      enabled: true,
      expectedCount: 2,
      auto: true,
      sharedMic: true,
    });
    assert.equal(disabledCalls, 0);
    assert.equal(unlinkCalls, 1);
    call("_setSessionSpeakerConfig", { enabled: true, expectedCount: 2, countIsExplicit: false });
    assert.equal(unlinkCalls, 1, "only turning it on undoes the 1-on-1 link");
    assert.equal(cloudLimitChecks, 2);

    call("_setSessionSpeakerConfig", {
      enabled: true,
      expectedCount: 2,
      countIsExplicit: false,
      sharedMic: false,
    });
    assert.equal(unlinkCalls, 1);
    assert.deepEqual(self.activeMeetingSpeakerConfig, {
      enabled: true,
      expectedCount: 2,
      auto: true,
    });
    assert.equal(disabledCalls, 1);
    delete self._onMeetingSharedMicDisabled;
  });

  test("a stepper press ends automatic mode with an exact count, even below the speakers found", () => {
    confirmed = 4;
    call("_setSessionSpeakerConfig", { enabled: true, expectedCount: 3, countIsExplicit: true });
    assert.deepEqual(self.activeMeetingSpeakerConfig, {
      enabled: true,
      expectedCount: 3,
      explicit: true,
    });
    assert.deepEqual(limits.at(-1), { maxSpeakers: 2, gated: true });
  });

  // The stepper must not show fewer speakers than are on screen, and new
  // placeholder ids are minted from it.
  test("attendees ending automatic mode never lower the count or the cap below the speakers found", () => {
    self.activeMeetingSpeakerConfig = { enabled: true, expectedCount: 5, auto: true };
    confirmed = 4;
    call("_refreshMeetingSpeakerConfigFromNote", NOTE_ID, noteWithTwoOthers);
    assert.equal(self.activeMeetingSpeakerConfig.auto, false);
    assert.equal(self.activeMeetingSpeakerConfig.expectedCount, 5);
    assert.deepEqual(limits.at(-1), { maxSpeakers: 4, gated: true });
    assert.deepEqual(
      broadcasts.map((broadcast) => broadcast.payload),
      [{ enabled: true, expectedCount: 5 }]
    );
  });

  // One attendee tagged by mistake must not leave the call capped for good.
  test("removing the attendees that ended automatic mode resumes it", () => {
    confirmed = 3;
    call("_refreshMeetingSpeakerConfigFromNote", NOTE_ID, noteWithTwoOthers);
    assert.equal(self.activeMeetingSpeakerConfig.auto, false);

    call("_refreshMeetingSpeakerConfigFromNote", NOTE_ID, { participants: "[]" });
    assert.deepEqual(self.activeMeetingSpeakerConfig, {
      enabled: true,
      expectedCount: 4,
      auto: true,
    });
    assert.deepEqual(limits.at(-1), { maxSpeakers: 7, gated: true });
    assert.deepEqual(broadcasts.at(-1).payload, { enabled: true, expectedCount: 4, auto: true });
  });

  test("attendees ending automatic mode take the note's count when it is higher", () => {
    self.activeMeetingSpeakerConfig = { enabled: true, expectedCount: 2, auto: true };
    confirmed = 1;
    call("_refreshMeetingSpeakerConfigFromNote", NOTE_ID, noteWithTwoOthers);
    assert.equal(self.activeMeetingSpeakerConfig.auto, false);
    assert.equal(self.activeMeetingSpeakerConfig.expectedCount, 3);
    assert.deepEqual(limits.at(-1), { maxSpeakers: 2, gated: true });
    assert.deepEqual(
      broadcasts.map((broadcast) => broadcast.payload),
      [{ enabled: true, expectedCount: 3 }]
    );
  });

  // The renderer's diarization toggle push is debounced, so it can land after
  // stop cleared the session config; building one then from a note id that may
  // already be gone would hand the next session a stale automatic config.
  test("a diarization toggle push with no session config stores none", () => {
    const enabledCalls = [];
    liveSpeakerIdentifier.setEnabled = (enabled) => enabledCalls.push(enabled);
    self.activeMeetingSpeakerConfig = null;
    self._activeMeetingNoteId = null;
    call("_setSessionSpeakerConfig", { enabled: false, expectedCount: 2, countIsExplicit: false });
    assert.equal(self.activeMeetingSpeakerConfig, null);
    assert.deepEqual(enabledCalls, [false]);
    assert.deepEqual(limits, []);
  });

  test("an explicit push with no session config still stores the user's count", () => {
    self.activeMeetingSpeakerConfig = null;
    call("_setSessionSpeakerConfig", { enabled: true, expectedCount: 4, countIsExplicit: true });
    assert.deepEqual(self.activeMeetingSpeakerConfig, {
      enabled: true,
      expectedCount: 4,
      explicit: true,
    });
  });

  test("the display count follows promotions and merges, never below 2, and is broadcast as automatic", () => {
    self.activeMeetingSpeakerConfig = { enabled: true, expectedCount: 2, auto: true };
    confirmed = 3;
    call("_syncAutoSpeakerDisplayCount");
    confirmed = 2;
    call("_syncAutoSpeakerDisplayCount");
    confirmed = 0;
    call("_syncAutoSpeakerDisplayCount");
    assert.deepEqual(
      broadcasts.map((broadcast) => broadcast.channel),
      Array(3).fill("meeting-session-speaker-config-updated")
    );
    assert.deepEqual(
      broadcasts.map((broadcast) => broadcast.payload),
      [
        { enabled: true, expectedCount: 4, auto: true },
        { enabled: true, expectedCount: 3, auto: true },
        { enabled: true, expectedCount: 2, auto: true },
      ]
    );
    assert.equal(noteWrites.length, 0);
  });

  test("the display count is not synced once a count is known, and is never written to the note", () => {
    self.activeMeetingSpeakerConfig = { enabled: true, expectedCount: 3, explicit: true };
    confirmed = 5;
    call("_syncAutoSpeakerDisplayCount");
    assert.equal(broadcasts.length, 0);
    assert.equal(noteWrites.length, 0);
  });

  // A resumed note's live ids start past its earlier sessions' (speaker_3 here),
  // but only the voices confirmed in this session count toward the display.
  test("a resumed note counts only this session's speakers", async () => {
    delete liveSpeakerIdentifier.getConfirmedSpeakerCount;
    await liveSpeakerIdentifier.start({ speakerIndexBase: 3, maxSpeakers: 7, gated: true });

    assert.equal(liveSpeakerIdentifier._assignSpeakerId(new Float32Array([1, 0])), "speaker_3");
    call("_syncAutoSpeakerDisplayCount");
    assert.equal(self.activeMeetingSpeakerConfig.expectedCount, 2);
    assert.deepEqual(broadcasts, []);

    assert.equal(liveSpeakerIdentifier._assignSpeakerId(new Float32Array([0, 1])), "speaker_4");
    call("_syncAutoSpeakerDisplayCount");
    assert.deepEqual(
      broadcasts.map((broadcast) => broadcast.payload),
      [{ enabled: true, expectedCount: 3, auto: true }]
    );
  });
});

function makeCapResolver() {
  const { IPCHandlers } = loadHandlers();
  return (args) =>
    IPCHandlers.prototype._resolveSpeakerCap.call(
      Object.assign(Object.create(IPCHandlers.prototype), {
        databaseManager: { getNote: () => args.note ?? null, getGoogleAccounts: () => [] },
      }),
      {
        sessionConfig: args.sessionConfig ?? null,
        noteId: args.noteId ?? null,
        diarizedSource: args.diarizedSource,
        liveSpeakerState: args.liveSpeakerState ?? null,
      }
    );
}

// System mode: only system audio reaches the diarizer (the mic track is "you"),
// so the cap counts other speakers (total - 1).
test("the speaker cap counts other speakers in system mode", () => {
  const resolve = makeCapResolver();

  assert.equal(
    resolve({ sessionConfig: { expectedCount: 3, explicit: true } }),
    2,
    "an explicit count of 3 means 2 other speakers"
  );
  assert.equal(
    resolve({ noteId: NOTE_ID, note: { expected_speaker_count: 4 } }),
    3,
    "a note count outranks a non-explicit session config"
  );
});

// With no count, the stepper's default of 2 is a guess: it must not cap a
// group call's remote voices at one (#2641).
test("with no count, the remote side gets no count-derived cap", () => {
  const resolve = makeCapResolver();

  assert.equal(resolve({}), null);
  assert.equal(resolve({ sessionConfig: { expectedCount: 2, explicit: false } }), null);
});

// Attendees added after automatic mode had confirmed more voices: the note's
// count would fold those voices into each other, the collapse of #2641.
test("an attendee count never caps below the speakers live identification confirmed", () => {
  const resolve = makeCapResolver();
  const live = (count) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`speaker_${i}`, {}]));
  const attendees = (others) => ({
    participants: JSON.stringify(
      Array.from({ length: others }, (_, i) => ({ email: `guest${i}@example.com` }))
    ),
  });
  const withNote = (note, extra) => resolve({ noteId: NOTE_ID, note, ...extra });

  assert.equal(withNote(attendees(1), { liveSpeakerState: live(4) }), 4);
  assert.equal(withNote(attendees(4), { liveSpeakerState: live(2) }), 4, "a longer list stands");
  assert.equal(withNote(attendees(1), { liveSpeakerState: live(9) }), 7, "never past the maximum");
  assert.equal(withNote(attendees(1), {}), 1, "no live speakers: the list alone decides");
  assert.equal(withNote(attendees(1), { liveSpeakerState: {} }), 1);
});

// A number the user set is exact, however many voices live identification found.
test("a count set by hand is not raised to the live speakers", () => {
  const resolve = makeCapResolver();
  const liveSpeakerState = { speaker_0: {}, speaker_1: {}, speaker_2: {}, speaker_3: {} };

  assert.equal(
    resolve({ sessionConfig: { expectedCount: 2, explicit: true }, liveSpeakerState }),
    1
  );
  assert.equal(
    resolve({ noteId: NOTE_ID, note: { expected_speaker_count: 2 }, liveSpeakerState }),
    1,
    "a count stored on the note was set by hand too"
  );
  assert.equal(resolve({ liveSpeakerState }), null, "with no count, clustering still decides");
  assert.equal(
    resolve({
      noteId: NOTE_ID,
      note: { participants: JSON.stringify([{ email: "guest@example.com" }]) },
      diarizedSource: "mic",
      liveSpeakerState,
    }),
    2,
    "live identification never hears an in-person recording"
  );
});

test("a count set with Shared mic on leaves room for two people in the room", () => {
  const { IPCHandlers } = loadHandlers();
  const resolve = makeCapResolver();
  for (const [expectedCount, remote] of [
    [3, 1],
    [4, 2],
    [2, 1],
  ]) {
    const sessionConfig = { expectedCount, explicit: true, sharedMic: true };
    assert.equal(resolve({ sessionConfig }), remote);
    assert.equal(
      IPCHandlers.prototype._resolveSecondaryMicSpeakerCap({
        sessionConfig,
        remoteSpeakerCount: remote,
      }),
      2
    );
  }
  assert.equal(
    resolve({
      sessionConfig: { expectedCount: 3, auto: false, sharedMic: true },
      noteId: NOTE_ID,
      note: { participants: JSON.stringify([{ email: "a@x.com" }, { email: "b@x.com" }]) },
    }),
    2,
    "invitees are only an estimate, and people in the room may not be among them"
  );
});

// Mic mode (in-person session): the user is one of the diarized voices, so the
// expected total applies without the -1 the system-mode branches use.
test("mic mode counts the user among the expected speakers", () => {
  const resolve = makeCapResolver();

  assert.equal(
    resolve({ sessionConfig: { expectedCount: 3, explicit: true }, diarizedSource: "mic" }),
    3,
    "an explicit total of 3 stays 3, not total - 1"
  );
  assert.equal(
    resolve({ diarizedSource: "mic" }),
    2,
    "the no-signal fallback caps at the default expected total, user included"
  );
});

// A resumed note's mappings and embeddings can hold ids no transcript row
// carries any more; the session's base must clear them too, or a new voice
// would inherit that stored name.
test("a resumed meeting's speaker base clears the note's stored ids", () => {
  const { IPCHandlers } = loadHandlers();
  const resolveBase = IPCHandlers.prototype._resolveMeetingSpeakerIndexBase;
  const handlers = {
    _diarizationSpeakerReservations: new Map(),
    databaseManager: {
      getSpeakerMappings: () => [{ speaker_id: "speaker_0" }, { speaker_id: "speaker_3" }],
      getNoteSpeakerEmbeddings: () => [{ speaker_id: "speaker_1" }],
    },
  };

  assert.equal(resolveBase.call(handlers, NOTE_ID, 2), 4);
  assert.equal(resolveBase.call(handlers, NOTE_ID, 6), 6);
  assert.equal(resolveBase.call(handlers, null, 2), 2);

  const failing = {
    _diarizationSpeakerReservations: new Map(),
    databaseManager: {
      getSpeakerMappings: () => {
        throw new Error("db closed");
      },
    },
  };
  assert.equal(resolveBase.call(failing, NOTE_ID, 2), 2);
});

function loadDiarizationManager() {
  const diarizationPath = require.resolve("../../src/helpers/diarization");
  delete require.cache[diarizationPath];
  Module._load = function loadWithElectronStub(request, parent, isMain) {
    if (request === "electron") return electronStub;
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(diarizationPath);
  } finally {
    Module._load = originalLoad;
  }
}

// "Record more" can start while the previous session's diarization still runs:
// its clusters are in neither the seeded transcript nor the stored embeddings
// yet, so the next session's base must clear every id the result can name.
test("a stopped session's diarization reserves its speaker ids until its result lands", async (t) => {
  const { IPCHandlers } = loadHandlers();
  const DiarizationManager = loadDiarizationManager();
  const speakerEmbeddings = require("../../src/helpers/speakerEmbeddings");
  t.mock.method(speakerEmbeddings, "isAvailable", () => true);
  t.mock.method(
    speakerEmbeddings,
    "extractClusterCentroids",
    async (_wav, segments) =>
      new Map(
        [...new Set(segments.map((s) => s.speaker))].map((speaker, i) => [
          speaker,
          new Float32Array(i === 0 ? [1, 0] : [0, 1]),
        ])
      )
  );

  let releaseDiarization;
  const diarizationGate = new Promise((resolve) => {
    releaseDiarization = resolve;
  });
  const diarizationManager = new DiarizationManager();
  Object.assign(diarizationManager, {
    isAvailable: () => true,
    // The diarized path reads the WAV's size for its duration.
    convertRawPcmToWav: async () => {
      const wavPath = path.join(os.tmpdir(), `ow-reserve-test-${process.pid}-${Date.now()}.wav`);
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 10));
      return wavPath;
    },
    diarize: async () => {
      await diarizationGate;
      return [
        { start: 0, end: 4, speaker: "speaker_00" },
        { start: 5, end: 9, speaker: "speaker_01" },
      ];
    },
  });

  const sent = [];
  const win = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    _diarizationSpeakerReservations: new Map(),
    speakerDiarizationEnabled: true,
    diarizationManager,
    databaseManager: {
      // Four expected speakers: up to three remote clusters.
      getNote: () => ({ expected_speaker_count: 4 }),
      getSpeakerProfiles: () => [],
      getSpeakerMappings: () => [],
      getNoteSpeakerEmbeddings: () => [],
    },
  });

  handlers._startOrSkipDiarization(
    "diar-1",
    "/nonexistent/ow-reserve-test.pcm",
    0,
    [
      { id: "a", source: "system", timestamp: 1, text: "first", speaker: "speaker_2" },
      { id: "b", source: "system", timestamp: 6, text: "second", speaker: "speaker_2" },
    ],
    win,
    null,
    null,
    NOTE_ID,
    "system",
    2
  );

  // Pending: the base must clear speaker_2..speaker_4.
  assert.equal(handlers._resolveMeetingSpeakerIndexBase(NOTE_ID, 3), 5);
  assert.equal(handlers._resolveMeetingSpeakerIndexBase(NOTE_ID + 1, 0), 0);

  releaseDiarization();
  for (let i = 0; i < 50 && sent.length === 0; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }

  const { payload } = sent[0];
  assert.deepEqual(
    payload.segments.map((segment) => segment.speaker),
    ["speaker_2", "speaker_3"]
  );
  assert.deepEqual(Object.keys(payload.speakerEmbeddings).sort(), ["speaker_2", "speaker_3"]);
  // Landed: narrowed to the two ids the result actually names.
  assert.equal(handlers._resolveMeetingSpeakerIndexBase(NOTE_ID, 0), 4);
});

// A label spreads to other notes' unnamed speakers by voice. A speaker that
// another profile matches as closely isn't this profile's to name.
test("retroactive labeling names only the speakers its profile matches best", async () => {
  const { IPCHandlers } = loadHandlers();
  const { EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");
  const voice = (values) => Buffer.from(new Float32Array(values).buffer);
  const profile = (id, name, values) => ({
    id,
    display_name: name,
    embedding_version: EMBEDDING_VERSION,
    embedding: voice(values),
  });
  const alice = profile(1, "Alice", [1, 0]);
  const noteSpeakers = {
    10: [{ speaker_id: "speaker_0", embedding: voice([0.95, 0.31]) }],
    11: [{ speaker_id: "speaker_0", embedding: voice([0.9, -0.44]) }],
  };
  const mappings = [];
  const fakeThis = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: {
      getSpeakerProfiles: () => [alice, profile(2, "Bob", [0.8, 0.6])],
      getNotesWithUnmappedSpeakers: () => [10, 11],
      getNoteSpeakerEmbeddings: (noteId) => noteSpeakers[noteId],
      getSpeakerMappings: () => [],
      setSpeakerMapping: (...args) => mappings.push(args),
      getNote: () => null,
    },
  });

  fakeThis._retroactiveMapping(alice);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(mappings, [[11, "speaker_0", 1, "Alice"]]);
});

test("auto-labeling a 1-on-1 calendar invite skips profile enrollment when multiple remote speakers actually spoke", async () => {
  const { IPCHandlers } = loadHandlers();
  const upserts = [];
  const mappings = [];
  const note = {
    participants: JSON.stringify([{ displayName: "Ann", email: "ann@example.com" }]),
    transcript: JSON.stringify([
      { source: "system", speaker: "speaker_0", text: "hi from Ann" },
      { source: "system", speaker: "speaker_1", text: "hi from uninvited guest" },
    ]),
  };
  const fake = Object.assign(Object.create(IPCHandlers.prototype), {
    databaseManager: {
      getNote: () => note,
      getGoogleAccounts: () => [],
      getNoteSpeakerEmbeddings: () => [
        { speaker_id: "speaker_0", embedding: Buffer.alloc(16, 1) },
        { speaker_id: "speaker_1", embedding: Buffer.alloc(16, 2) },
      ],
      getSpeakerMappings: () => [],
      upsertSpeakerProfile: (...args) => {
        upserts.push(args);
        return { id: 7, display_name: "Ann" };
      },
      setSpeakerMapping: (...args) => mappings.push(args),
      updateNote: () => {},
    },
  });

  fake._tryAutoLabelOneOnOne(NOTE_ID);
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(upserts, [], "must never fold multiple remote speakers into Ann's voiceprint");
  assert.deepEqual(mappings, []);
});

test("mergeTranscriptSegments treats explicit null speaker fields as clear and normalizes them to undefined", async () => {
  const { mergeTranscriptSegments, serializeTranscriptSegments } =
    await import("../../src/utils/transcriptSpeakerState.ts");

  const existing = [
    {
      id: "seg-1",
      source: "system",
      timestamp: 50,
      text: "far from diarized clusters",
      speaker: "speaker_0",
      speakerName: "Alice",
      speakerNameFromUser: true,
      speakerStatus: "provisional",
      speakerIsPlaceholder: true,
      suggestedName: "Alice",
      suggestedProfileId: 4,
    },
    {
      id: "seg-2",
      source: "system",
      timestamp: 55,
      text: "user locked row",
      speaker: "speaker_0",
      speakerName: "Locked Bob",
      speakerStatus: "locked",
      speakerLocked: true,
      speakerLockSource: "user",
    },
    {
      id: "seg-3",
      source: "system",
      timestamp: 60,
      text: "unchanged row with undefined incoming speaker fields",
      speaker: "speaker_1",
      speakerName: "Carol",
      speakerStatus: "confirmed",
    },
  ];

  const incoming = [
    {
      id: "seg-1",
      source: "system",
      timestamp: 50,
      text: "far from diarized clusters",
      speaker: null,
      speakerName: null,
      speakerStatus: null,
      speakerIsPlaceholder: false,
      suggestedName: null,
      suggestedProfileId: null,
    },
    {
      id: "seg-2",
      source: "system",
      timestamp: 55,
      text: "user locked row",
      speaker: null,
      speakerName: null,
      speakerStatus: null,
      speakerIsPlaceholder: false,
    },
    {
      id: "seg-3",
      source: "system",
      timestamp: 60,
      text: "unchanged row with undefined incoming speaker fields",
    },
  ];

  const merged = mergeTranscriptSegments(existing, incoming);

  assert.equal(merged[0].speaker, undefined);
  assert.equal(merged[0].speakerName, undefined);
  assert.equal(merged[0].speakerStatus, undefined);
  assert.equal(merged[0].speakerIsPlaceholder, false);
  assert.equal(merged[0].suggestedName, undefined);
  assert.equal(merged[0].suggestedProfileId, undefined);

  const serialized = JSON.parse(serializeTranscriptSegments([merged[0]]));
  assert.equal("speaker" in serialized[0], false);
  assert.equal("speakerName" in serialized[0], false);
  assert.equal("speakerStatus" in serialized[0], false);

  // User-locked row keeps its locked name while its stale speaker cluster clears.
  assert.equal(merged[1].speaker, undefined);
  assert.equal(merged[1].speakerName, "Locked Bob");
  assert.equal(merged[1].speakerLocked, true);
  assert.equal(merged[1].speakerStatus, "locked");

  // Undefined incoming fields still inherit from existing.
  assert.equal(merged[2].speaker, "speaker_1");
  assert.equal(merged[2].speakerName, "Carol");
  assert.equal(merged[2].speakerStatus, "confirmed");
});

test("R2-H3: splitLiveSpeakers does not unlock a user-locked row on explicit null speaker clear, and main skips speakerless rows on split", async () => {
  const { mergeTranscriptSegments } = await import("../../src/utils/transcriptSpeakerState.ts");

  const existing = [
    {
      id: "pre-toggle-locked",
      source: "system",
      timestamp: -2,
      text: "locked before diarization started",
      speaker: "speaker_0",
      speakerName: "Alice",
      speakerStatus: "locked",
      speakerLocked: true,
      speakerLockSource: "user",
    },
    {
      id: "split-other-voice",
      source: "system",
      timestamp: 10,
      text: "other voice under same live speaker",
      speaker: "speaker_0",
      speakerName: "Alice",
      speakerStatus: "locked",
      speakerLocked: true,
      speakerLockSource: "user",
    },
  ];
  const incoming = [
    {
      id: "pre-toggle-locked",
      source: "system",
      timestamp: -2,
      text: "locked before diarization started",
      speaker: null,
      speakerName: null,
      speakerStatus: null,
      speakerIsPlaceholder: false,
    },
    {
      id: "split-other-voice",
      source: "system",
      timestamp: 10,
      text: "other voice under same live speaker",
      speaker: "speaker_1",
      speakerName: null,
      speakerStatus: "confirmed",
      speakerIsPlaceholder: false,
    },
  ];

  const merged = mergeTranscriptSegments(existing, incoming, {
    speaker_0: { speaker: "speaker_0", name: "Alice" },
  });

  // Explicit null clear must NOT trip the split unlock branch: lock + name survive.
  assert.equal(merged[0].speakerLocked, true);
  assert.equal(merged[0].speakerStatus, "locked");
  assert.equal(merged[0].speakerName, "Alice");

  // A real reassigned voice (speaker_1 !== speaker_0) still unlocks as intended.
  assert.equal(merged[1].speakerLocked, false);
  assert.equal(merged[1].speaker, "speaker_1");
  assert.equal(merged[1].speakerStatus, "confirmed");

  // Main offline-voice clearing loop skips speakerless cleared rows instead of stamping "confirmed".
  const ipcSource = fs.readFileSync(handlersModulePath, "utf8");
  assert.match(
    ipcSource,
    /if \(hasOfflineVoices\)\s*\{\s*for \(const segment of enrichedSegments\)\s*\{\s*if \(segment\.source !== diarizedSource \|\| segment\.speaker == null\) continue;[\s\S]*?if \(liveSpeakersSplit \|\| segment\.splitGroupId\)/
  );
});
