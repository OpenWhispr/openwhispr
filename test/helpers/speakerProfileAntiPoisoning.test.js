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
    prepare: (sql) => ({
      get: (...args) => {
        if (sql.includes("WHERE id = ?")) return rows.find((r) => r.id === args[0]);
        if (sql.includes("WHERE lower(email) = ? AND id != ?")) {
          return rows.find((r) => r.email?.toLowerCase() === args[0] && r.id !== args[1]);
        }
        if (sql.includes("WHERE lower(email) = ?")) {
          return rows.find((r) => r.email?.toLowerCase() === args[0]);
        }
        if (sql.includes("WHERE display_name = ?")) {
          return rows.find((r) => r.display_name === args[0]);
        }
        return undefined;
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
  return Object.assign(Object.create(DatabaseManager.prototype), { db });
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

test("_tryAutoLabelOneOnOne only enrolls when exactly 1 unmapped remote cluster has >= 10s of speech", async () => {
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
          setSpeakerMapping: (...args) => mappings.push(args),
          updateNote: (id, patch) => updates.push({ id, patch }),
        },
        _retroactiveMapping: () => {},
      });
      instance._tryAutoLabelOneOnOne(7);
      await new Promise((resolve) => setImmediate(resolve));
      return { upserts, mappings, updates };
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
    assert.equal(twoClusters.upserts.length, 0, "must never enroll when >1 remote cluster exists");

    // Case 2: 1 unmapped cluster with only 4 seconds of speech -> too short to enroll.
    const tooShort = await runAutoLabel({
      embeddings: [{ speaker_id: "speaker_0", embedding: vecBuf([1, 0]) }],
      transcript: [
        { source: "system", speaker: "speaker_0", timestamp: 0, endTimestamp: 4, text: "hi there" },
      ],
    });
    assert.equal(tooShort.upserts.length, 0, "must not enroll cluster with < 10 s of speech");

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
    assert.equal(valid.upserts.length, 1);
    assert.equal(valid.mappings.length, 1);
    assert.equal(valid.updates.length, 1);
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
  const fakeStream = {};
  const context = {
    meetingClockByPcm: new WeakMap([[fakeStream, clock]]),
    meetingDiarizationStream: fakeStream,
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

test("bindOneOnOneAttendeeToSpeaker enrolls an unenrolled 1-on-1 attendee even when maxSpeakers === 1", () => {
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const start = source.indexOf("const ONE_ON_ONE_BIND_MIN_TURNS =");
  const end = source.indexOf("const startLiveSpeakerIdentification =", start);
  assert.ok(start >= 0 && end > start);

  const upserted = [];
  const mapped = [];
  const embedding = new Float32Array([0.5, 0.5, 0.5, 0.5]);
  const context = {
    meetingOneOnOneAttendee: { displayName: "Jordan", email: "jordan@acme.com" },
    meetingOneOnOneProfileBound: false,
    meetingOneOnOneConfirmedTurns: 0,
    meetingOneOnOneConfirmedSeconds: 0,
    activeMeetingSpeakerConfig: { expectedCount: 2, enabled: true },
    resolveDiarizationEnabled: () => true,
    getLiveSpeakerProfiles: () => [],
    liveSpeakerIdentifier: {
      // 1-on-1 meetings resolve maxSpeakers = Math.max(1, expectedCount - 1) = 1.
      maxSpeakers: 1,
      getConfirmedSpeakerCount: () => 1,
      getSpeakerEmbedding: () => embedding,
      mapSpeaker: (speakerId, profileId, name, noteId) =>
        mapped.push({ speakerId, profileId, name, noteId }),
    },
    databaseManager: {
      upsertSpeakerProfile: (name, email, buf) => {
        upserted.push({ name, email, byteLength: buf.byteLength });
        return { id: 42, display_name: name, email };
      },
    },
    debugLogger: { warn() {} },
    Buffer,
  };
  vm.createContext(context);
  vm.runInContext(
    `${source.slice(start, end)}; globalThis.bindOneOnOne = bindOneOnOneAttendeeToSpeaker;`,
    context
  );

  // Turn 1 (5s): below min turns / min seconds threshold -> not yet enrolled
  context.bindOneOnOne("speaker_0", { finalized: true, speechStartTime: 0, speechEndTime: 5 });
  assert.equal(upserted.length, 0);

  // Turn 2 (5s, cumulative 10s >= 8s and 2 turns >= 2) -> enrolls and maps speaker_0 to Jordan
  context.bindOneOnOne("speaker_0", { finalized: true, speechStartTime: 6, speechEndTime: 11 });
  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].name, "Jordan");
  assert.equal(upserted[0].email, "jordan@acme.com");
  assert.equal(mapped.length, 1);
  assert.equal(mapped[0].profileId, 42);
  assert.equal(context.meetingOneOnOneProfileBound, true);
});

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
  const speakerEmbeddingsStub = {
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
