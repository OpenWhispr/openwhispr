const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { EMBEDDING_VERSION } = require("../../src/constants/speakerDetection.json");

function vecBuf(values) {
  return Buffer.from(new Float32Array(values).buffer);
}

function readVec(buf) {
  return new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
}

function vecNorm(arr) {
  let sumSq = 0;
  for (let i = 0; i < arr.length; i += 1) sumSq += arr[i] * arr[i];
  return Math.sqrt(sumSq);
}

// Minimal in-memory SQLite shim covering the queries upsertSpeakerProfile executes,
// so these tests run under system Node even when better-sqlite3 targets Electron's ABI.
function createProfileDbShim() {
  const DatabaseManager = require("../../src/helpers/database");
  const rows = [];
  let nextId = 1;
  const db = {
    transaction:
      (fn) =>
      (...args) =>
        fn(...args),
    prepare: (sql) => ({
      get: (...args) => {
        if (sql.includes("WHERE id = ?")) return rows.find((r) => r.id === args[0]);
        if (sql.includes("WHERE lower(email) = ? AND id != ?")) {
          return rows.find((r) => r.email?.toLowerCase() === args[0] && r.id !== args[1]);
        }
        if (sql.includes("WHERE lower(email) = ?")) {
          return rows.find((r) => r.email?.toLowerCase() === args[0]);
        }
        if (sql.includes("WHERE display_name = ? AND email IS NULL")) {
          return rows.find((r) => r.display_name === args[0] && r.email == null);
        }
        if (sql.includes("WHERE display_name = ?")) {
          return rows.find((r) => r.display_name === args[0]);
        }
        return undefined;
      },
      all: (...args) => {
        if (sql.includes("WHERE display_name = ?")) {
          return rows.filter((r) => r.display_name === args[0]);
        }
        return [];
      },
      run: (...args) => {
        if (sql.startsWith("INSERT INTO speaker_profiles")) {
          const row = {
            id: nextId++,
            display_name: args[0],
            email: args[1],
            embedding: args[2],
            embedding_version: args[3],
            sample_count: 1,
          };
          rows.push(row);
          return { lastInsertRowid: row.id };
        }
        if (sql.startsWith("UPDATE speaker_profiles")) {
          const id = args[4];
          const row = rows.find((r) => r.id === id);
          row.display_name = args[0];
          row.email = args[1];
          row.embedding = args[2];
          row.embedding_version = args[3];
          if (sql.includes("sample_count = 1")) row.sample_count = 1;
          else if (sql.includes("sample_count = sample_count + 1")) row.sample_count += 1;
          return { changes: 1 };
        }
        return { changes: 0 };
      },
    }),
  };
  return Object.assign(Object.create(DatabaseManager.prototype), { db, _rows: rows });
}

test("upsertSpeakerProfile applies sample-count-decayed L2-normalized centroid updates and rejects outliers", () => {
  const manager = createProfileDbShim();
  // Initial enrollment: [1, 0, 0, 0] (sample_count = 1).
  const initial = manager.upsertSpeakerProfile("Alice", "alice@example.com", vecBuf([1, 0, 0, 0]));
  assert.equal(initial.sample_count, 1);

  // Second sample (sample_count = 1 -> alpha = 0.5): blend & L2-normalize.
  const second = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0.8, 0.6, 0, 0])
  );
  assert.equal(second.sample_count, 2);
  const v2 = readVec(second.embedding);
  assert.ok(Math.abs(vecNorm(v2) - 1) < 1e-5, `norm should be 1, got ${vecNorm(v2)}`);
  assert.ok(v2[0] > 0.9 && v2[1] > 0.25);

  // Outlier update (orthogonal voice, cosine = 0 < 0.45 with sample_count >= 2):
  // MUST NOT poison the stored centroid or increment sample_count.
  const poisonedAttempt = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0, 0, 1, 0])
  );
  assert.equal(poisonedAttempt.sample_count, 2, "outlier must not increment sample_count");
  const vAfterOutlier = readVec(poisonedAttempt.embedding);
  assert.deepEqual([...vAfterOutlier], [...v2], "outlier must not alter stored centroid");

  // Legitimate third sample (cosine >= 0.45, alpha = 1/3): blends smoothly and stays unit norm.
  const third = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0.9, 0.4359, 0, 0])
  );
  assert.equal(third.sample_count, 3);
  const v3 = readVec(third.embedding);
  assert.ok(Math.abs(vecNorm(v3) - 1) < 1e-5);
});

test("upsertSpeakerProfile unit-normalizes inserts/re-enrolls, rejects NaN/zero vectors, handles antipodal cancellation, and trims name", () => {
  const { normalizeEmbedding } = require("../../src/helpers/speakerEmbeddings");
  assert.equal(normalizeEmbedding([]), null);
  assert.equal(normalizeEmbedding([0, 0, 0]), null);
  assert.equal(normalizeEmbedding([1e-12, 0, 0]), null);
  assert.equal(normalizeEmbedding([NaN, 1, 0]), null);
  assert.equal(normalizeEmbedding([Infinity, 1, 0]), null);
  const unitVec = normalizeEmbedding([3, 4, 0, 0]);
  assert.ok(unitVec instanceof Float32Array);
  assert.ok(Math.abs(unitVec[0] - 0.6) < 1e-6 && Math.abs(unitVec[1] - 0.8) < 1e-6);

  const manager = createProfileDbShim();

  // Invalid incoming vectors cannot insert a brand-new profile.
  assert.throws(
    () => manager.upsertSpeakerProfile("Bad", null, vecBuf([NaN, 1, 0, 0])),
    /Invalid speaker embedding/
  );
  assert.throws(
    () => manager.upsertSpeakerProfile("Zero", null, vecBuf([0, 0, 0, 0])),
    /Invalid speaker embedding/
  );

  // Initial INSERT saves unit-normalized embedding and trims name.
  const inserted = manager.upsertSpeakerProfile(
    "  Alice  ",
    "alice@example.com",
    vecBuf([3, 4, 0, 0])
  );
  assert.equal(inserted.display_name, "Alice");
  const insertedVec = readVec(inserted.embedding);
  assert.ok(Math.abs(vecNorm(insertedVec) - 1) < 1e-5);
  assert.ok(Math.abs(insertedVec[0] - 0.6) < 1e-6 && Math.abs(insertedVec[1] - 0.8) < 1e-6);

  // NaN / zero updates on existing profile skip embedding writes without poisoning or incrementing sample_count.
  const afterNaN = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([NaN, 1, 0, 0])
  );
  assert.equal(afterNaN.sample_count, 1);
  assert.deepEqual([...readVec(afterNaN.embedding)], [...insertedVec]);

  const afterZero = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0, 0, 0, 0])
  );
  assert.equal(afterZero.sample_count, 1);
  assert.deepEqual([...readVec(afterZero.embedding)], [...insertedVec]);

  // Antipodal cancellation (alpha = 0.5 for sample_count = 1): keeps existing embedding & sample_count.
  const afterAntipodal = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([-3, -4, 0, 0])
  );
  assert.equal(afterAntipodal.sample_count, 1);
  assert.deepEqual([...readVec(afterAntipodal.embedding)], [...insertedVec]);

  // Stale-space re-enroll saves unit-normalized embedding and resets sample_count = 1.
  manager._rows[0].embedding_version = EMBEDDING_VERSION - 1;
  manager._rows[0].sample_count = 5;
  const reEnrolled = manager.upsertSpeakerProfile(
    "Alice",
    "alice@example.com",
    vecBuf([0, 0, 5, 12])
  );
  assert.equal(reEnrolled.sample_count, 1);
  assert.equal(reEnrolled.embedding_version, EMBEDDING_VERSION);
  const reVec = readVec(reEnrolled.embedding);
  assert.ok(Math.abs(vecNorm(reVec) - 1) < 1e-5);
  assert.ok(Math.abs(reVec[2] - 5 / 13) < 1e-6 && Math.abs(reVec[3] - 12 / 13) < 1e-6);
});

test("_tryAutoLabelOneOnOne names the attendee only when exactly 1 unmapped remote cluster has >= 10s of speech, and never trains their voice", async () => {
  const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
  const originalLoad = Module._load;
  const broadcasts = [];
  const electronStub = {
    app: {
      getPath: () => os.tmpdir(),
      getName: () => "test",
      getVersion: () => "0.0.0",
      isPackaged: false,
      on: () => {},
    },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
    net: {},
    BrowserWindow: class {
      static getAllWindows() {
        return [
          {
            isDestroyed: () => false,
            webContents: { send: (ch, data) => broadcasts.push({ ch, data }) },
          },
        ];
      }
    },
    shell: {},
    dialog: {},
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    session: { fromPartition: () => ({}) },
    clipboard: {},
    nativeImage: {},
    globalShortcut: {},
    utilityProcess: {},
    MessageChannelMain: class {},
  };

  Module._load = function (req, parent, isMain) {
    if (req === "electron") return electronStub;
    return originalLoad.call(this, req, parent, isMain);
  };

  try {
    delete require.cache[handlersModulePath];
    const IPCHandlers = require(handlersModulePath);

    const runAutoLabel = async ({ embeddings, transcript }) => {
      const upserts = [];
      const links = [];
      const mappings = [];
      const updates = [];
      const note = {
        id: 7,
        participants: JSON.stringify([{ displayName: "Bob", email: "bob@example.com" }]),
        transcript: JSON.stringify(transcript),
      };
      const instance = Object.assign(Object.create(IPCHandlers.prototype), {
        databaseManager: {
          getNote: () => note,
          getGoogleAccounts: () => [],
          getNoteSpeakerEmbeddings: () => embeddings,
          getSpeakerMappings: () => [],
          upsertSpeakerProfile: (...args) => {
            upserts.push(args);
            return {
              id: 99,
              display_name: args[0],
              email: args[1],
              embedding_version: EMBEDDING_VERSION,
            };
          },
          linkSpeakerProfile: (...args) => {
            links.push(args);
            return { id: 99, display_name: args[0], email: args[1] };
          },
          setSpeakerMapping: (...args) => mappings.push(args),
          updateNote: (id, patch) => updates.push({ id, patch }),
        },
        _retroactiveMapping: () => {},
      });
      instance._tryAutoLabelOneOnOne(7);
      await new Promise((resolve) => setImmediate(resolve));
      return { upserts, links, mappings, updates };
    };

    // Case 1: 2 unmapped remote clusters -> refuses to blend multiple voices into 1 attendee.
    const twoClusters = await runAutoLabel({
      embeddings: [
        { speaker_id: "speaker_0", embedding: vecBuf([1, 0]) },
        { speaker_id: "speaker_1", embedding: vecBuf([0, 1]) },
      ],
      transcript: [
        { source: "system", speaker: "speaker_0", timestamp: 0, endTimestamp: 15, text: "hello" },
        { source: "system", speaker: "speaker_1", timestamp: 20, endTimestamp: 35, text: "world" },
      ],
    });
    assert.equal(twoClusters.links.length, 0, "must never name when >1 remote cluster exists");

    // Case 2: 1 unmapped cluster with only 4 seconds of speech -> too short to enroll.
    const tooShort = await runAutoLabel({
      embeddings: [{ speaker_id: "speaker_0", embedding: vecBuf([1, 0]) }],
      transcript: [
        { source: "system", speaker: "speaker_0", timestamp: 0, endTimestamp: 4, text: "hi there" },
      ],
    });
    assert.equal(tooShort.links.length, 0, "must not name a cluster with < 10 s of speech");

    // Case 3: Exactly 1 unmapped cluster with >= 10 seconds of speech -> enrolls cleanly.
    const valid = await runAutoLabel({
      embeddings: [{ speaker_id: "speaker_0", embedding: vecBuf([1, 0]) }],
      transcript: [
        {
          source: "system",
          speaker: "speaker_0",
          timestamp: 1000,
          endTimestamp: 14000,
          text: "long turn",
        },
      ],
    });
    assert.equal(valid.links.length, 1);
    assert.equal(valid.mappings.length, 1);
    assert.equal(valid.mappings[0][2], 99);
    assert.equal(valid.updates.length, 1);
    for (const run of [twoClusters, tooShort, valid]) assert.equal(run.upserts.length, 0);
  } finally {
    Module._load = originalLoad;
  }
});

test("mid-meeting Label Speakers toggle ON starts liveSpeakerIdentifier", () => {
  const IPCHandlers = require("../../src/helpers/ipcHandlers");
  let startedCalls = 0;
  const instance = Object.assign(Object.create(IPCHandlers.prototype), {
    activeMeetingSpeakerConfig: { enabled: false, expectedCount: 2, auto: true },
    _applyLiveSpeakerLimit: () => {},
    _ensureLiveSpeakerIdentificationRunning: () => {
      startedCalls += 1;
    },
  });

  instance._setSessionSpeakerConfig({ enabled: false });
  assert.equal(startedCalls, 0);
  instance._setSessionSpeakerConfig({ enabled: true });
  assert.equal(startedCalls, 1);
});

test("startLiveSpeakerIdentification maps speechStartTime and speechEndTime through captureClock without collapsing", async () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const start = source.indexOf("const startLiveSpeakerIdentification =");
  const end = source.indexOf("const transcribeLocalMeetingChunk =", start);
  assert.ok(start >= 0 && end > start);

  const { createMeetingCaptureClock } = require("../../src/helpers/meetingCaptureClock");
  const clock = createMeetingCaptureClock();
  // First 1 s at t=100_000, then a 30 s gap, then 5 s at t=131_000.
  clock.append(Buffer.alloc(48000), 100_000);
  clock.append(Buffer.alloc(240000), 131_000);

  const sent = [];
  let onIdentified;
  const context = {
    createMeetingCaptureClock: () => clock,
    _meetingLiveSpeakerClock: null,
    meetingLiveSpeakerTarget: null,
    meetingLiveSpeakerActive: false,
    meetingLiveSpeakerState: null,
    meetingLiveSpeakerStartedAt: 100_000,
    meetingOneOnOneAttendee: null,
    isOneOnOneSession: () => false,
    bindOneOnOneAttendeeToSpeaker: () => {},
    meetingSpeakerIndexBase: 0,
    meetingReclusterTimer: null,
    stopLiveSpeakerIdentification: async () => {},
    supportsLiveSpeakerIdentification: () => true,
    resolveDiarizationEnabled: () => true,
    resolveSessionSpeakerLimit: () => ({ maxSpeakers: 4, gated: false }),
    getLiveSpeakerProfiles: () => [],
    oldestPendingLocalSystemAudio: () => null,
    applyLiveIdentificationToRows: () => {},
    _syncAutoSpeakerDisplayCount: () => {},
    setInterval: () => 1,
    debugLogger: { warn() {} },
    liveSpeakerIdentifier: {
      isAvailable: () => true,
      start: async (cb) => {
        onIdentified = cb;
        return true;
      },
    },
  };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)}; globalThis.startLive = startLiveSpeakerIdentification;`,
    context
  );

  const win = {
    isDestroyed: () => false,
    webContents: { send: (ch, payload) => sent.push({ ch, payload }) },
  };
  await context.startLive(win, "native");
  context.meetingLiveSpeakerStartedAt = 100_000;

  // Speech window at sample offsets [2.0s, 4.0s] (after the 30s gap -> epoch [132_000, 134_000]).
  onIdentified({
    speakerId: "speaker_0",
    startTime: 1.5,
    endTime: 4.5,
    speechStartTime: 2.0,
    speechEndTime: 4.0,
  });

  assert.equal(sent.length, 1);
  const { payload } = sent[0];
  assert.equal(payload.startTime, 131_500);
  assert.equal(payload.endTime, 134_500);
  assert.equal(payload.speechStartTime, 132_000);
  assert.equal(payload.speechEndTime, 134_000);
  assert.ok(payload.speechEndTime > payload.speechStartTime);
});

// Runs main's real 1-on-1 link: naming the remote voice, linking it to the attendee at stop
// without training their voice, and undoing the link when Shared mic is turned on.
function oneOnOneHarness({ cloud = false } = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const start = source.indexOf("const ONE_ON_ONE_BIND_MIN_TURNS =");
  const end = source.indexOf("const dispatchMeetingAudioBuffer =", start);
  assert.ok(start >= 0 && end > start);

  const { LiveSpeakerIdentifier } = require("../../src/helpers/liveSpeakerIdentifier");
  const identifier = new LiveSpeakerIdentifier();
  const embedding = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  // 1-on-1 meetings resolve maxSpeakers = Math.max(1, expectedCount - 1) = 1.
  identifier.setMaxSpeakers(1);
  const speakerId = identifier._assignSpeakerId(embedding);
  const saved = [];
  const blended = [];
  const cleared = [];
  const context = {
    meetingOneOnOneAttendee: { displayName: "Jordan", email: "jordan@acme.com" },
    meetingOneOnOneProfileBound: false,
    meetingOneOnOneLink: null,
    meetingOneOnOneConfirmedTurns: 0,
    meetingOneOnOneConfirmedSeconds: 0,
    meetingSpeakerIndexBase: 0,
    meetingLiveSpeakerState: null,
    meetingLiveIdentifications: [],
    meetingDiarizationSegments: [],
    _gatewayOnlineDiarizationActive: cloud,
    meetingGatewaySpeakerEmbeddings: new Map(cloud ? [[speakerId, embedding]] : []),
    meetingGatewaySpeakerNames: new Map(),
    meetingGatewaySpeakerProfiles: new Map(),
    meetingGatewaySpeakerNoteIds: new Map(),
    activeMeetingSpeakerConfig: { expectedCount: 2, enabled: true },
    resolveDiarizationEnabled: () => true,
    getLiveSpeakerProfiles: () => [],
    canAutoRelabelSpeaker: require("../../src/helpers/speakerAssignmentPolicy")
      .canAutoRelabelSpeaker,
    liveSpeakerIdentifier: identifier,
    databaseManager: {
      linkSpeakerProfile: (name, email) => {
        saved.push({ name, email });
        return { id: 42, display_name: name, email };
      },
      upsertSpeakerProfile: (name, email, voice) => {
        blended.push({ name, email, byteLength: voice?.byteLength });
        return { id: 42, display_name: name, email };
      },
    },
    broadcastToWindows: (channel, data) => cleared.push({ channel, ...data }),
    debugLogger: { warn() {} },
    Buffer,
    Float32Array,
  };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)};
     globalThis.hear = bindOneOnOneAttendeeToSpeaker;
     globalThis.saveVoiceprint = saveOneOnOneVoiceprint;`,
    context
  );
  return {
    context,
    identifier,
    speakerId,
    saved,
    blended,
    cleared,
    hear: (from, to) =>
      context.hear(speakerId, { finalized: true, speechStartTime: from, speechEndTime: to }),
    unlink: () => context._unlinkOneOnOneAttendee(),
    name: () =>
      cloud
        ? context.meetingGatewaySpeakerNames.get(speakerId)
        : identifier.getTransientState()[speakerId].displayName,
    // The identifier stops, and hands over its state, before the voiceprint is saved.
    stop() {
      if (!cloud) context.meetingLiveSpeakerState = identifier.getTransientState();
      context.saveVoiceprint();
      return cloud
        ? context.meetingGatewaySpeakerProfiles.get(speakerId)
        : context.meetingLiveSpeakerState[speakerId].profileId;
    },
  };
}

for (const cloud of [false, true]) {
  const where = cloud ? "on Cloud" : "on this device";

  test(`a 1-on-1 attendee's voice is named during the call and linked to them when it ends, without training it, ${where}`, () => {
    const run = oneOnOneHarness({ cloud });

    // Shared mic: the attendee may be in the room, so the remote voice isn't theirs to enroll.
    run.context.activeMeetingSpeakerConfig.sharedMic = true;
    for (const start of [0, 10, 20]) run.hear(start, start + 9);
    assert.ok(!run.name());
    run.context.activeMeetingSpeakerConfig.sharedMic = false;

    // Turn 1 (5s): below min turns / min seconds threshold
    run.hear(0, 5);
    assert.ok(!run.name());
    // Turn 2 (5s, cumulative 10s >= 8s and 2 turns >= 2)
    run.hear(6, 11);
    assert.equal(run.name(), "Jordan");
    assert.deepEqual(run.saved, [], "the call can still turn out to be shared");

    assert.equal(run.stop(), 42);
    assert.deepEqual(run.saved, [{ name: "Jordan", email: "jordan@acme.com" }]);
    run.context.saveVoiceprint();
    assert.equal(run.saved.length, 1);
    assert.deepEqual(run.blended, []);
  });

  test(`turning Shared mic on mid-call undoes the 1-on-1 link, ${where}`, () => {
    const run = oneOnOneHarness({ cloud });
    const { context, speakerId } = run;
    run.hear(0, 5);
    run.hear(6, 11);
    const row = (extra) => ({ speaker: speakerId, speakerName: "Jordan", ...extra });
    context.meetingDiarizationSegments = [
      row(),
      row({ speakerLocked: true }),
      row({ speakerName: "Sam" }),
    ];
    context.meetingLiveIdentifications = [{ speakerId, displayName: "Jordan" }];

    run.unlink();
    assert.ok(!run.name());
    assert.deepEqual(
      context.meetingDiarizationSegments.map((segment) => segment.speakerName),
      [undefined, "Jordan", "Sam"],
      "only the assumed name goes"
    );
    assert.equal(context.meetingLiveIdentifications[0].displayName, null);
    assert.deepEqual(run.cleared, [
      { channel: "meeting-speaker-name-cleared", speakerId, displayName: "Jordan" },
    ]);
    assert.ok(run.stop() == null);
    assert.deepEqual(run.saved, []);
  });

  test(`Shared mic turned on and off again can link the attendee afresh, ${where}`, () => {
    const run = oneOnOneHarness({ cloud });
    run.hear(0, 5);
    run.hear(6, 11);
    run.unlink();
    run.hear(12, 20);
    assert.ok(!run.name(), "what was heard before the toggle no longer counts");
    run.hear(21, 22);
    assert.equal(run.name(), "Jordan");
    run.stop();
    assert.equal(run.saved.length, 1);
  });

  test(`a name the user gave outlives the toggle and is not enrolled as the attendee, ${where}`, () => {
    const run = oneOnOneHarness({ cloud });
    run.hear(0, 5);
    run.hear(6, 11);
    if (cloud) {
      run.context.meetingGatewaySpeakerNames.set(run.speakerId, "Sam");
      run.context.meetingGatewaySpeakerNoteIds.set(run.speakerId, 7);
    } else {
      run.identifier.mapSpeaker(run.speakerId, null, "Sam", 7);
    }
    run.stop();
    assert.deepEqual(run.saved, []);
    run.unlink();
    assert.equal(run.name(), "Sam");
    assert.deepEqual(run.cleared, []);
  });
}

test("_retroactiveMapping broadcasts note-updated when updating a note transcript", async () => {
  const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
  const originalLoad = Module._load;
  const broadcasts = [];
  const electronStub = {
    app: {
      getPath: () => os.tmpdir(),
      getName: () => "test",
      getVersion: () => "0.0.0",
      isPackaged: false,
      on: () => {},
    },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
    net: {},
    BrowserWindow: class {
      static getAllWindows() {
        return [
          {
            isDestroyed: () => false,
            webContents: { send: (ch, data) => broadcasts.push({ ch, data }) },
          },
        ];
      }
    },
    shell: {},
    dialog: {},
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    session: { fromPartition: () => ({}) },
    clipboard: {},
    nativeImage: {},
    globalShortcut: {},
    utilityProcess: {},
    MessageChannelMain: class {},
  };
  const { bufferToFloat32 } = require("../../src/helpers/speakerEmbeddings");
  const speakerEmbeddingsStub = {
    bufferToFloat32,
    cosineSimilarity: (a, b) => a.reduce((sum, v, i) => sum + v * b[i], 0),
  };

  Module._load = function (req, parent, isMain) {
    if (req === "electron") return electronStub;
    if (parent?.filename === handlersModulePath && req === "./windowBroadcast") {
      return { broadcastToWindows: (ch, data) => broadcasts.push({ ch, data }) };
    }
    if (parent?.filename === handlersModulePath && req === "./speakerEmbeddings") {
      return speakerEmbeddingsStub;
    }
    return originalLoad.call(this, req, parent, isMain);
  };

  try {
    delete require.cache[handlersModulePath];
    const IPCHandlers = require(handlersModulePath);
    const profile = {
      id: 5,
      display_name: "Alice",
      embedding: vecBuf([1, 0]),
      embedding_version: EMBEDDING_VERSION,
    };
    const storedNote = {
      id: 42,
      transcript: JSON.stringify([{ source: "system", speaker: "speaker_0", text: "hello" }]),
    };
    const instance = Object.assign(Object.create(IPCHandlers.prototype), {
      databaseManager: {
        getSpeakerProfiles: () => [profile],
        getNotesWithUnmappedSpeakers: () => [42],
        getNoteSpeakerEmbeddings: () => [{ speaker_id: "speaker_0", embedding: vecBuf([1, 0]) }],
        getSpeakerMappings: () => [],
        setSpeakerMapping: () => {},
        getNote: () => storedNote,
        updateNote: (_id, patch) => {
          storedNote.transcript = patch.transcript;
        },
      },
    });
    instance._retroactiveMapping(profile);
    await new Promise((resolve) => setImmediate(resolve));
    const updatedBroadcast = broadcasts.find((b) => b.ch === "note-updated");
    assert.ok(updatedBroadcast, "_retroactiveMapping must broadcast note-updated");
    assert.equal(updatedBroadcast.data.id, 42);
    assert.equal(JSON.parse(updatedBroadcast.data.transcript)[0].speakerName, "Alice");
  } finally {
    Module._load = originalLoad;
  }
});

test("_tryAutoLabelOneOnOne honors recorded diarized cluster durations, rejects separated short blips, handles CJK fallback, and broadcasts profile updates", async () => {
  const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
  const originalLoad = Module._load;
  const broadcasts = [];
  const mirrored = [];
  const electronStub = {
    app: {
      getPath: () => os.tmpdir(),
      getName: () => "test",
      getVersion: () => "0.0.0",
      isPackaged: false,
      on: () => {},
    },
    ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
    net: {},
    BrowserWindow: class {
      static getAllWindows() {
        return [
          {
            isDestroyed: () => false,
            webContents: { send: (ch, data) => broadcasts.push({ ch, data }) },
          },
        ];
      }
    },
    shell: {},
    dialog: {},
    screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
    systemPreferences: { getMediaAccessStatus: () => "granted" },
    session: { fromPartition: () => ({}) },
    clipboard: {},
    nativeImage: {},
    globalShortcut: {},
    utilityProcess: {},
    MessageChannelMain: class {},
  };

  Module._load = function (req, parent, isMain) {
    if (req === "electron") return electronStub;
    if (parent?.filename === handlersModulePath && req === "./windowBroadcast") {
      return { broadcastToWindows: (ch, data) => broadcasts.push({ ch, data }) };
    }
    return originalLoad.call(this, req, parent, isMain);
  };

  try {
    delete require.cache[handlersModulePath];
    const IPCHandlers = require(handlersModulePath);

    const run = async ({ transcript, clusterDurations = null, updatedProfileNoteIds = [] }) => {
      const upserts = [];
      const links = [];
      let tookIds = 0;
      const note = {
        id: 7,
        participants: JSON.stringify([{ displayName: "Bob", email: "bob@example.com" }]),
        transcript: JSON.stringify(transcript),
      };
      const otherNote = { id: 88, transcript: "[]", deleted_at: null };
      const instance = Object.assign(Object.create(IPCHandlers.prototype), {
        _diarizationClusterDurationsByNote: new Map(),
        _asyncMirrorWrite: (n) => mirrored.push(n.id),
        databaseManager: {
          getNote: (id) => (id === 88 ? otherNote : note),
          getGoogleAccounts: () => [],
          getNoteSpeakerEmbeddings: () => [{ speaker_id: "speaker_0", embedding: vecBuf([1, 0]) }],
          getSpeakerMappings: () => [],
          upsertSpeakerProfile: (...args) => {
            upserts.push(args);
            return {
              id: 99,
              display_name: args[0],
              email: args[1],
              embedding_version: EMBEDDING_VERSION,
            };
          },
          linkSpeakerProfile: (...args) => {
            links.push(args);
            return { id: 99, display_name: args[0], email: args[1] };
          },
          takeLastUpdatedProfileNoteIds: () => {
            tookIds += 1;
            return updatedProfileNoteIds;
          },
          setSpeakerMapping: () => {},
          updateNote: () => {},
        },
        _retroactiveMapping: () => {},
      });
      instance._tryAutoLabelOneOnOne(7, clusterDurations);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(upserts.length, 0);
      return { links, tookIds };
    };

    // Two 1-second blips 15 seconds apart with recorded cluster duration 2s -> REJECTED.
    const shortCluster = await run({
      transcript: [
        { source: "system", speaker: "speaker_0", timestamp: 0, text: "hi" },
        { source: "system", speaker: "speaker_0", timestamp: 15, text: "bye" },
      ],
      clusterDurations: new Map([["speaker_0", 2]]),
    });
    assert.equal(shortCluster.links.length, 0);

    // Same blips without clusterDurations and without endTimestamp -> NOT bypassed by 15s span.
    const blipsNoDurations = await run({
      transcript: [
        { source: "system", speaker: "speaker_0", timestamp: 0, text: "hi" },
        { source: "system", speaker: "speaker_0", timestamp: 15, text: "bye" },
      ],
    });
    assert.equal(blipsNoDurations.links.length, 0);

    // Long unspaced CJK speech without endTimestamp -> Intl.Segmenter counts >= 20 words -> ENROLLED.
    const cjk = await run({
      transcript: [
        {
          source: "system",
          speaker: "speaker_0",
          timestamp: 0,
          text: "今日はお時間をいただきありがとうございます。プロジェクトの進捗状況と来週のスケジュール、そして品質改善の計画について詳しく確認させてください。",
        },
      ],
      updatedProfileNoteIds: [88],
    });
    assert.equal(cjk.links.length, 1);
    assert.equal(
      cjk.tookIds,
      1,
      "broadcastUpdatedProfileNotes must use takeLastUpdatedProfileNoteIds"
    );
    assert.ok(
      broadcasts.some((b) => b.ch === "note-updated" && b.data.id === 88),
      "profile note update must be broadcast"
    );
    assert.ok(mirrored.includes(88), "profile note update must mirror via _asyncMirrorWrite");

    // Diarized cluster duration >= 10s enrolls cleanly even when endTimestamp was stripped.
    const longCluster = await run({
      transcript: [{ source: "system", speaker: "speaker_0", timestamp: 0, text: "hello" }],
      clusterDurations: new Map([["speaker_0", 12.5]]),
    });
    assert.equal(longCluster.links.length, 1);
  } finally {
    Module._load = originalLoad;
  }
});

test("mid-meeting Label Speakers toggle OFF discards active diarization spools immediately", () => {
  const IPCHandlers = require("../../src/helpers/ipcHandlers");
  let discarded = 0;
  let started = 0;
  const instance = Object.assign(Object.create(IPCHandlers.prototype), {
    activeMeetingSpeakerConfig: { enabled: true, expectedCount: 2, auto: true },
    _applyLiveSpeakerLimit: () => {},
    _discardMeetingDiarizationSpools: () => {
      discarded += 1;
    },
    _ensureLiveSpeakerIdentificationRunning: () => {
      started += 1;
    },
  });

  instance._setSessionSpeakerConfig({ enabled: false });
  assert.equal(discarded, 1);
  assert.equal(started, 0);
  instance._setSessionSpeakerConfig({ enabled: true });
  assert.equal(discarded, 1);
  assert.equal(started, 1);
});

test("R2-H2: set-speaker-mapping links an existing person without blending, creates one only from a valid embedding, and catches errors", async () => {
  const { bufferToFloat32, normalizeEmbedding } = require("../../src/helpers/speakerEmbeddings");
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../src/helpers/ipcHandlers.js"),
    "utf8"
  );
  const startIdx = source.indexOf('ipcMain.handle(\n      "set-speaker-mapping"');
  const endIdx = source.indexOf('ipcMain.handle("remove-speaker-mapping"', startIdx);
  assert.ok(startIdx >= 0 && endIdx > startIdx);
  const slice = source.slice(startIdx, endIdx);

  const handlers = new Map();
  let upsertCalls = 0;
  let linkCalls = 0;
  let mappingCalls = 0;
  let shouldThrow = false;
  let existingPerson = { id: 202 };
  let storedEmbedding = Buffer.alloc(16); // all zeros -> invalid embedding

  const target = {
    _activeMeetingNoteId: null,
    databaseManager: {
      getNoteSpeakerEmbeddings: () => {
        if (shouldThrow) throw new Error("db exploded");
        return [{ speaker_id: "speaker_0", embedding: storedEmbedding }];
      },
      upsertSpeakerProfile: () => {
        upsertCalls += 1;
        return { id: 101 };
      },
      linkSpeakerProfile: () => {
        linkCalls += 1;
        return existingPerson;
      },
      setSpeakerMapping: () => {
        mappingCalls += 1;
      },
    },
    broadcastUpdatedProfileNotes() {},
    _retroactiveMapping() {},
  };

  vm.runInNewContext(`(function () { ${slice} }).call(target)`, {
    target,
    Buffer,
    bufferToFloat32,
    normalizeEmbedding,
    liveSpeakerIdentifier: { getSpeakerEmbedding: () => null, mapSpeaker() {} },
    debugLogger: { error() {} },
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
  });
  const setSpeakerMapping = handlers.get("set-speaker-mapping");
  assert.ok(setSpeakerMapping);

  storedEmbedding = vecBuf([1, 0, 0, 0]);
  const existingRes = await setSpeakerMapping({}, 1, "speaker_0", "Alice", null, null);
  assert.equal(existingRes.success, true);
  assert.equal(existingRes.profileId, 202);
  assert.equal(upsertCalls, 0, "an existing person's voice is never blended");
  assert.equal(linkCalls, 1);
  assert.equal(mappingCalls, 1);

  existingPerson = null;
  storedEmbedding = Buffer.alloc(16);
  const zeroRes = await setSpeakerMapping({}, 1, "speaker_0", "Alice", null, null);
  assert.equal(zeroRes.success, true);
  assert.equal(zeroRes.profileId, null);
  assert.equal(upsertCalls, 0);
  assert.equal(mappingCalls, 2);

  storedEmbedding = vecBuf([NaN, 1, 0, 0]);
  const nanRes = await setSpeakerMapping({}, 1, "speaker_0", "Alice", null, null);
  assert.equal(nanRes.success, true);
  assert.equal(nanRes.profileId, null);
  assert.equal(upsertCalls, 0);

  storedEmbedding = vecBuf([1, 0, 0, 0]);
  const newRes = await setSpeakerMapping({}, 1, "speaker_0", "Alice", null, null);
  assert.equal(newRes.success, true);
  assert.equal(newRes.profileId, 101);
  assert.equal(upsertCalls, 1);

  // Errors are caught and returned cleanly rather than rejecting IPC.
  shouldThrow = true;
  const errRes = await setSpeakerMapping({}, 1, "speaker_0", "Alice", null, null);
  assert.equal(errRes.success, false);
  assert.match(errRes.error, /db exploded/);
});

test("R2-M5: _diarizationClusterDurationsByNote skips null embeddings, caps at 32 notes, and cleans up on deleteNoteInternal", () => {
  const source = fs.readFileSync(
    path.resolve(__dirname, "../../src/helpers/ipcHandlers.js"),
    "utf8"
  );
  assert.match(
    source,
    /if \(noteId != null && speakerEmbeddingsMap\)/,
    "cluster durations must only be recorded when speakerEmbeddingsMap is non-null"
  );
  assert.match(
    source,
    /this\._diarizationClusterDurationsByNote\.size >= 32/,
    "cluster durations map must evict oldest entry at cap 32"
  );
  const deleteStart = source.indexOf("deleteNoteInternal(id) {");
  const deleteEnd = source.indexOf("module.exports = IPCHandlers;", deleteStart);
  assert.ok(deleteStart >= 0 && deleteEnd > deleteStart);
  const deleteSlice = source.slice(deleteStart, deleteEnd);
  assert.match(deleteSlice, /this\._diarizationClusterDurationsByNote\?\.delete\(id\)/);
});
