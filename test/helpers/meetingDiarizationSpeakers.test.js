const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const diarizationModulePath = require.resolve("../../src/helpers/diarization");
const originalLoad = Module._load;

const electronStub = {
  app: {
    getPath: () => os.tmpdir(),
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
  net: {},
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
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

// Voices per cluster id; dot product stands in for cosine on unit vectors.
let voices = new Map();
let voicesUnreadable = false;
let embeddingModelAvailable = false;
let profiles = [];
let extractCentroidCalls = 0;
const { bufferToFloat32 } = require("../../src/helpers/speakerEmbeddings");
// Who really speaks when, for per-line voices: [from, to, voice] in seconds.
let lineVoices = [];
const speakerEmbeddingsStub = {
  bufferToFloat32,
  isAvailable: () => embeddingModelAvailable,
  openWindowReader: () => ({
    embed: async (start, end) => {
      const mid = (start + end) / 2;
      const hit = lineVoices.find(([from, to]) => mid >= from && mid < to);
      return hit ? new Float32Array(hit[2]) : null;
    },
    close: () => {},
  }),
  extractClusterCentroids: async () => {
    extractCentroidCalls += 1;
    if (voicesUnreadable) throw new Error("ONNX worker crashed");
    return voices;
  },
  cosineSimilarity: (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0),
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath && request === "./speakerEmbeddings") {
    return speakerEmbeddingsStub;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const START_MS = 1_760_000_000_000;
let IPCHandlers;
let DiarizationManager;
let tmpDir;

test.before(() => {
  delete require.cache[handlersModulePath];
  delete require.cache[diarizationModulePath];
  IPCHandlers = require(handlersModulePath);
  DiarizationManager = require(diarizationModulePath);
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-meeting-diarize-test-"));
});

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// Turns of `seconds` every 20 s, alternating between the given clusters.
function turns(speakers, count, seconds) {
  return Array.from({ length: count }, (_, i) => ({
    start: i * 20,
    end: i * 20 + seconds,
    speaker: speakers[i % speakers.length],
  }));
}

// Runs the post-call path the way stopping a meeting does, with one transcript
// line per diarized turn of 2 s or more, and returns the labelled lines.
function diarizeMeeting(
  diarizerOutput,
  {
    sessionConfig = null,
    source = "system",
    liveSpeakerState = null,
    liveLabel = {},
    lines = null,
    note = null,
  } = {}
) {
  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async () => {
      const wavPath = path.join(tmpDir, `meeting-${Date.now()}-${Math.random()}.wav`);
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 600));
      return wavPath;
    },
    diarize: async () => diarizerOutput,
  });
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => note,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => profiles,
    },
    _diarizationSpeakerReservations: new Map(),
  });
  const transcript = (lines || diarizerOutput.filter((turn) => turn.end - turn.start >= 2)).map(
    (turn, i) => ({
      id: `line-${i}`,
      text: `line ${i}`,
      source,
      timestamp: START_MS + turn.start * 1000,
      ...(lines ? { endTimestamp: START_MS + turn.end * 1000 } : {}),
      ...liveLabel,
    })
  );

  return new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "session",
      path.join(tmpDir, "meeting.pcm"),
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, payload) => resolve(payload) } },
      liveSpeakerState,
      sessionConfig,
      note ? 42 : null,
      source
    );
  }).then((payload) => ({
    lines: payload.segments,
    splitLiveSpeakers: payload.splitLiveSpeakers,
    speakerEmbeddings: payload.speakerEmbeddings,
    reconciledLiveSpeakerIds: payload.reconciledLiveSpeakerIds,
  }));
}

const speakersOf = (lines) =>
  [...new Set(lines.map((line) => line.speaker).filter(Boolean))].sort();

test.beforeEach(() => {
  voices = new Map();
  voicesUnreadable = false;
  embeddingModelAvailable = false;
  profiles = [];
  extractCentroidCalls = 0;
  lineVoices = [];
});

// Per-line voices: a short reply inside the other speaker's diarized turn gets
// its own speaker, and a close call stays provisional with its best guess.
test("each line takes the speaker of its own voice after the call", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  // Diarization: speaker_00 talks 0–20 s (and missed the reply at 8 s), speaker_01 20–40 s.
  const output = [
    { start: 0, end: 20, speaker: "speaker_00" },
    { start: 20, end: 40, speaker: "speaker_01" },
  ];
  lineVoices = [
    [0, 7.8, [1, 0]],
    [7.8, 9, [0, 1]],
    [9, 20, [1, 0]],
    [20, 34, [0, 1]],
    [34, 36, [0.72, 0.69]],
    [36, 40, [0, 1]],
  ];
  const { lines, speakerEmbeddings } = await diarizeMeeting(output, {
    lines: [
      { start: 0, end: 7.5 },
      { start: 8, end: 8.6 }, // "Ja."
      { start: 9.2, end: 19 },
      { start: 20, end: 33 },
      { start: 34.2, end: 35.6 }, // a close call
      { start: 36, end: 40 },
    ],
  });
  const at = (s) => lines.find((line) => line.timestamp === s);
  assert.equal(at(0).speaker, "speaker_0");
  assert.equal(at(8).speaker, "speaker_1");
  assert.equal(at(8).speakerIsPlaceholder, false);
  assert.equal(at(9.2).speaker, "speaker_0");
  assert.equal(at(34.2).speakerIsPlaceholder, true);
  assert.equal(at(34.2).speakerStatus, "provisional");
  assert.ok(["speaker_0", "speaker_1"].includes(at(34.2).speaker));
  // The renderer reads endTimestamp as epoch ms; the per-line seconds stay in main.
  assert.ok(lines.every((line) => line.endTimestamp === undefined));
  // Profile voices come from sure lines only.
  assert.deepEqual(speakerEmbeddings.speaker_1, [0, 1]);
});

test("without per-line voices the diarization turns decide, as before", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 10, 8));
  assert.deepEqual(speakersOf(lines), ["speaker_0", "speaker_1"]);
  assert.ok(lines.every((line) => !line.speakerIsPlaceholder));
});

// #2641: with the count left at its default, every remote voice ended up as
// one speaker, however many people spoke.
test("a call with three remote voices keeps all three when no count is set", async () => {
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_01", [0, 1, 0]],
    ["speaker_02", [0, 0, 1]],
  ]);

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01", "speaker_02"], 30, 8));

  assert.equal(speakersOf(lines).length, 3);
});

test("one remote voice split across clusters stays one speaker", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0.8, 0.6]],
  ]);

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8));

  assert.deepEqual(speakersOf(lines), ["speaker_0"]);
});

test("a one-on-one call's backchannel slivers stay with the one remote voice", async () => {
  const output = [
    ...turns(["speaker_00"], 40, 12),
    { start: 13, end: 14.5, speaker: "speaker_01" },
    { start: 33, end: 34.5, speaker: "speaker_01" },
  ];
  voices = new Map([["speaker_00", [1, 0]]]);

  const { lines } = await diarizeMeeting(output);

  assert.deepEqual(speakersOf(lines), ["speaker_0"]);
});

// A count set by hand is an upper bound on the speakers (#2021).
test("a count set by hand bounds the speakers instead of forcing the cluster count", async () => {
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_01", [0, 1, 0]],
    ["speaker_02", [0.3, 0.45, 0.84]],
  ]);
  const output = [
    ...turns(["speaker_00", "speaker_01"], 30, 8),
    { start: 610, end: 616, speaker: "speaker_02" },
    { start: 630, end: 636, speaker: "speaker_02" },
  ];

  const { lines } = await diarizeMeeting(output, {
    sessionConfig: { enabled: true, expectedCount: 3, explicit: true },
  });

  assert.equal(speakersOf(lines).length, 2);
  const labelAt = (seconds) => lines.find((line) => line.timestamp === seconds).speaker;
  assert.equal(labelAt(610), labelAt(20), "the third voice joins the nearer of the two");
});

// Sherpa splits even one voice into many clusters; without voices to merge them,
// a call with no count can't be told from a group call.
test("when voices can't be read, a call with no count keeps one remote speaker", async () => {
  voicesUnreadable = true;

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01", "speaker_02"], 30, 8));

  assert.equal(speakersOf(lines).length, 1);
});

// A cluster whose voice can't be read (only sub-1.5 s turns, or a failed
// extraction) can't be told from a split of the one voice that was read.
test("a cluster without a readable voice doesn't split a one-on-one call", async () => {
  voices = new Map([["speaker_00", [1, 0]]]);
  const output = [
    ...turns(["speaker_00"], 30, 8),
    ...turns(["speaker_01"], 10, 3).map((turn) => ({
      ...turn,
      start: turn.start + 10,
      end: turn.end + 10,
    })),
  ];

  const { lines } = await diarizeMeeting(output);

  assert.deepEqual(speakersOf(lines), ["speaker_0"]);
});

// The cap counts voices, so a cluster without one, however long, mustn't take
// the place of a second voice.
test("a long cluster without a readable voice doesn't fold a second voice into the first", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  const output = [
    ...turns(["speaker_00"], 30, 8),
    ...turns(["speaker_02"], 30, 3).map((turn) => ({
      ...turn,
      start: turn.start + 10,
      end: turn.end + 10,
    })),
    ...turns(["speaker_01"], 10, 8).map((turn) => ({
      ...turn,
      start: turn.start + 600,
      end: turn.end + 600,
    })),
  ];

  const { lines } = await diarizeMeeting(output);

  const labelAt = (seconds) => lines.find((line) => line.timestamp === seconds).speaker;
  assert.notEqual(labelAt(600), labelAt(0));
});

// In person, the mic track carries the user, and short replies beside them are
// someone else, not slivers of one voice.
test("an in-person session keeps a brief second voice beside the user", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  const output = [
    ...turns(["speaker_00"], 40, 12),
    { start: 13, end: 15, speaker: "speaker_01" },
    { start: 33, end: 35, speaker: "speaker_01" },
  ];

  const { lines } = await diarizeMeeting(output, { source: "mic" });

  assert.equal(speakersOf(lines).length, 2);
});

// With no count, live identification labels every remote line with its one
// speaker, and that speaker's name with it. After the split the name belongs
// to the voice it matches only.
test("a live speaker's name stays only on the voice it matches once the call is split", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    liveSpeakerState: { speaker_0: { displayName: "Bob", embedding: [1, 0] } },
    liveLabel: { speaker: "speaker_0", speakerName: "Bob" },
  });

  const namesBySpeaker = new Map();
  for (const line of lines) {
    namesBySpeaker.set(
      line.speaker,
      new Set([...(namesBySpeaker.get(line.speaker) ?? []), line.speakerName])
    );
  }
  assert.deepEqual([...namesBySpeaker].map(([speaker, names]) => [speaker, [...names]]).sort(), [
    ["speaker_0", ["Bob"]],
    ["speaker_1", [null]],
  ]);
});

// Automatic mode names several remote speakers live; after the call each name
// must land on the cluster with that speaker's voice, whatever order the
// diarizer numbered them in.
test("names set on two live speakers carry to their matching after-call voices", async () => {
  embeddingModelAvailable = true;
  const voiceOf = { A: [1, 0, 0], B: [0, 1, 0], C: [0, 0, 1] };
  const clusterVoices = { speaker_00: "B", speaker_01: "A", speaker_02: "C" };
  voices = new Map(
    Object.entries(clusterVoices).map(([cluster, voice]) => [cluster, voiceOf[voice]])
  );
  const output = turns(Object.keys(clusterVoices), 30, 8);

  const result = await diarizeMeeting(output, {
    liveSpeakerState: {
      speaker_0: { displayName: "Ana", embedding: voiceOf.A },
      speaker_1: { displayName: "Bea", embedding: voiceOf.B },
    },
  });

  // Every line of a voice must carry the same name, so a voice with mixed names
  // reads as a list and fails the comparison.
  const namesByVoice = ({ lines }) => {
    const names = {};
    for (const turn of output) {
      const line = lines.find((candidate) => candidate.timestamp === turn.start);
      const voice = clusterVoices[turn.speaker];
      names[voice] = [...new Set([...(names[voice] ?? []), line.speakerName ?? null])];
    }
    return Object.fromEntries(
      Object.entries(names).map(([voice, voiceNames]) => [
        voice,
        voiceNames.length === 1 ? voiceNames[0] : voiceNames,
      ])
    );
  };
  assert.deepEqual(namesByVoice(result), { A: "Ana", B: "Bea", C: null });
});

test("live names stay when the voices can't be read to place them", async () => {
  embeddingModelAvailable = true;
  voicesUnreadable = true;

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    sessionConfig: { enabled: true, expectedCount: 3, explicit: true },
    liveSpeakerState: { speaker_0: { displayName: "Bob", embedding: [1, 0] } },
    liveLabel: { speaker: "speaker_0", speakerName: "Bob" },
  });

  assert.equal(speakersOf(lines).length, 2);
  assert.deepEqual([...new Set(lines.map((line) => line.speakerName))], ["Bob"]);
});

// Without live identification (macOS loopback), the renderer still names a 1:1
// call's remote lines after the attendee. With one voice there is nothing to
// place, so that name stays.
test("a single remote voice keeps its name when live identification didn't run", async () => {
  embeddingModelAvailable = true;
  voices = new Map([["speaker_00", [1, 0]]]);

  const { lines } = await diarizeMeeting(turns(["speaker_00"], 30, 8), {
    sessionConfig: { enabled: true, expectedCount: 2, explicit: true },
    liveLabel: { speaker: "speaker_0", speakerName: "Alice" },
  });

  assert.deepEqual([...new Set(lines.map((line) => line.speakerName))], ["Alice"]);
});

// The renderer names lines from live identifications that main never stored a
// name for, and keeps a line's old value for an undefined field. Every line of
// a voice that matches no live speaker must carry an explicit null.
test("lines main holds no name for still clear the renderer's copy after a split", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    liveSpeakerState: { speaker_0: { displayName: "Bob", embedding: [1, 0] } },
    liveLabel: { speaker: "speaker_0" },
  });

  const unmatched = lines.filter((line) => line.speaker === "speaker_1");
  assert.ok(unmatched.length > 0);
  assert.ok(unmatched.every((line) => line.speakerName === null));
});

test("two people in person stay apart even when their voices are close", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0.6, 0.8]],
  ]);

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    source: "mic",
  });

  assert.equal(speakersOf(lines).length, 2);
});

// The one-on-one rule is for calls with no count: someone told there are more
// people keeps a second voice, however briefly it speaks.
test("a count set by hand keeps a brief second remote voice", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  const output = [
    ...turns(["speaker_00"], 40, 12),
    { start: 13, end: 15, speaker: "speaker_01" },
    { start: 33, end: 35, speaker: "speaker_01" },
  ];

  const { lines } = await diarizeMeeting(output, {
    sessionConfig: { enabled: true, expectedCount: 3, explicit: true },
  });

  assert.equal(speakersOf(lines).length, 2);
});

test("a live name goes to the voice it sounds most like, not the first one close enough", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [0.62, 0.78, 0]],
    ["speaker_01", [0.9, -0.3, 0.3]],
  ]);

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    liveSpeakerState: { speaker_0: { displayName: "Bob", embedding: [1, 0, 0] } },
    liveLabel: { speaker: "speaker_0", speakerName: "Bob" },
  });

  const namesOf = (speaker) => [
    ...new Set(lines.filter((line) => line.speaker === speaker).map((line) => line.speakerName)),
  ];
  assert.deepEqual(namesOf("speaker_1"), ["Bob"]);
  assert.deepEqual(namesOf("speaker_0"), [null]);
});

// With no count, the live speaker is the first remote voice heard. When live
// identification left it unnamed, that voice still gets a stored profile's name.
test("a voice matched to an unnamed live speaker still takes its profile's name", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  profiles = [
    { id: 7, display_name: "Alice", embedding: Buffer.from(new Float32Array([1, 0]).buffer) },
  ];

  const { lines } = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    liveSpeakerState: { speaker_0: { displayName: null, embedding: [0.9, 0.1] } },
    liveLabel: { speaker: "speaker_0" },
  });

  const namesOf = (speaker) => [
    ...new Set(lines.filter((line) => line.speaker === speaker).map((line) => line.speakerName)),
  ];
  assert.deepEqual(namesOf("speaker_0"), ["Alice"]);
});

const startingAt = (seconds, turnList) =>
  turnList.map((turn) => ({ ...turn, start: turn.start + seconds, end: turn.end + seconds }));
const speakerAt = (lines, seconds) => lines.find((line) => line.timestamp === seconds).speaker;

// A count is a ceiling, but it also says how many people to expect: the rules
// that tidy up a call with no count mustn't take one of them away.
test("a count set by hand keeps a quiet third remote voice", async () => {
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_01", [0, 1, 0]],
    ["speaker_02", [0, 0, 1]],
  ]);
  const output = [
    ...turns(["speaker_00"], 20, 12),
    ...startingAt(13, turns(["speaker_01"], 20, 6)),
    ...startingAt(600, turns(["speaker_02"], 6, 2.5)),
  ];

  const { lines } = await diarizeMeeting(output, {
    sessionConfig: { enabled: true, expectedCount: 4, explicit: true },
  });

  assert.equal(speakersOf(lines).length, 3);
  assert.notEqual(speakerAt(lines, 600), speakerAt(lines, 0));
  assert.notEqual(speakerAt(lines, 600), speakerAt(lines, 13));
});

test("a count set by hand keeps two remote voices apart when they only sound alike", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0.55, 0.835]],
  ]);
  const output = turns(["speaker_00", "speaker_01"], 30, 8);

  const counted = await diarizeMeeting(output, {
    sessionConfig: { enabled: true, expectedCount: 3, explicit: true },
  });
  assert.equal(speakersOf(counted.lines).length, 2);

  const uncounted = await diarizeMeeting(output);
  assert.equal(speakersOf(uncounted.lines).length, 1);
});

test("with a count, a cluster without a readable voice doesn't take a voice's place", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  const output = [
    ...turns(["speaker_00"], 25, 12),
    ...startingAt(13, turns(["speaker_02"], 30, 3)),
    ...startingAt(600, turns(["speaker_01"], 5, 10)),
  ];

  const { lines } = await diarizeMeeting(output, {
    sessionConfig: { enabled: true, expectedCount: 3, explicit: true },
  });

  assert.equal(speakersOf(lines).length, 2);
  assert.notEqual(speakerAt(lines, 600), speakerAt(lines, 0));
});

test("CAM++ cluster centroids are extracted only once per meeting (reused across merge/cap/renumber)", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0.99, 0.14]],
    ["speaker_02", [0, 1]],
  ]);
  const output = [
    ...turns(["speaker_00"], 10, 6),
    ...startingAt(200, turns(["speaker_01"], 5, 6)),
    ...startingAt(320, turns(["speaker_02"], 10, 6)),
  ];

  const { lines } = await diarizeMeeting(output);

  assert.equal(
    extractCentroidCalls,
    1,
    "Pass 2 must reuse Pass 1 centroids without re-running CAM++"
  );
  assert.equal(speakersOf(lines).length, 2);
});

// With no count a one-on-one is the likeliest call. A sliver clustering splits
// off the one remote voice can sound unlike the rest of it.
test("a sliver split off a one-on-one's voice doesn't become a second speaker", async () => {
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0.4, 0.917]],
  ]);
  const output = [
    ...turns(["speaker_00"], 24, 12),
    ...startingAt(13, turns(["speaker_01"], 6, 2.5)),
  ];

  const { lines } = await diarizeMeeting(output);

  assert.deepEqual(speakersOf(lines), ["speaker_0"]);
});

// The renderer locks a name the user gave a live speaker onto every line that
// speaker labelled, and main can't see the lock. It tells the renderer which
// voice the name went to, so the lock comes off the other voices.
test("a split tells the renderer which voice each live speaker's name went to", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [0, 1]],
    ["speaker_01", [1, 0]],
  ]);
  const liveSpeakerState = { speaker_0: { displayName: "Bob", embedding: [1, 0] } };
  const liveLabel = { speaker: "speaker_0", speakerName: "Bob" };

  const split = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    liveSpeakerState,
    liveLabel,
  });
  assert.deepEqual(split.splitLiveSpeakers, { speaker_0: { speaker: "speaker_1", name: "Bob" } });

  const oneVoice = await diarizeMeeting(turns(["speaker_01"], 30, 8), {
    liveSpeakerState,
    liveLabel,
  });
  assert.equal(oneVoice.splitLiveSpeakers, undefined);
});

test("a movable You name follows the matched voice when two offline speaker IDs swap", async () => {
  const { mergeSessionDiarization } = await import("../../src/utils/diarizationCompletion.ts");
  const { isSelfSideSegment } = await import("../../src/utils/transcriptSpeakerState.ts");
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [0, 1]],
    ["speaker_01", [1, 0]],
  ]);
  const result = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    liveSpeakerState: {
      speaker_0: { displayName: "Recorder Profile", embedding: [1, 0] },
      speaker_1: { displayName: "Bea", embedding: [0, 1] },
    },
  });
  assert.equal(result.splitLiveSpeakers, undefined);
  assert.deepEqual(result.reconciledLiveSpeakerIds, {
    speaker_0: "speaker_1",
    speaker_1: "speaker_0",
  });
  // Both rows provisionally displayed the mapped self voice before the stop.
  const existing = result.lines.map((row) => ({
    ...row,
    speaker: "speaker_0",
    speakerName: "You",
    speakerNameFromUser: true,
  }));
  const { segments } = mergeSessionDiarization({
    existing,
    seedLength: 0,
    segments: result.lines,
    reconciledLiveSpeakerIds: result.reconciledLiveSpeakerIds,
  });
  for (const row of segments) {
    const self = row.speaker === "speaker_1";
    assert.equal(row.speakerName, self ? "You" : "Bea");
    assert.equal(isSelfSideSegment(row, {}, "You"), self);
  }
});

// Names the user gave without a lock (local-model lines, lines only carried onto
// a speaker) must survive as a locked name would when their voice matches nothing.
test("a user's name on unlocked lines stays when its live speaker matched no voice", async () => {
  const { mergeSessionDiarization } = await import("../../src/utils/diarizationCompletion.ts");
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [0, 1]],
    ["speaker_01", [1, 0]],
  ]);
  const result = await diarizeMeeting(turns(["speaker_00", "speaker_01"], 30, 8), {
    liveSpeakerState: {
      speaker_0: { displayName: "Ann", embedding: [1, 0] },
      speaker_2: { displayName: "Bob", embedding: [-1, 0] },
    },
  });
  assert.deepEqual(result.reconciledLiveSpeakerIds, { speaker_0: "speaker_1" });

  const heardAs = (row) =>
    row.speaker === "speaker_1"
      ? { speaker: "speaker_0", speakerName: "Ann" }
      : { speaker: "speaker_2", speakerName: "Bob" };
  const existing = result.lines.map((row) => ({
    ...row,
    ...heardAs(row),
    speakerNameFromUser: true,
  }));
  const { segments } = mergeSessionDiarization({
    existing,
    seedLength: 0,
    segments: result.lines,
    reconciledLiveSpeakerIds: result.reconciledLiveSpeakerIds,
  });
  for (const row of segments) {
    assert.equal(row.speakerName, row.speaker === "speaker_1" ? "Ann" : "Bob");
  }
});

test("after a split, a user's unlocked name stays only where its voice is or none matched", async () => {
  const { mergeSessionDiarization } = await import("../../src/utils/diarizationCompletion.ts");
  const row = (id, speaker, speakerName) => ({
    id,
    text: id,
    source: "system",
    timestamp: START_MS,
    speaker,
    speakerName,
    speakerNameFromUser: true,
  });
  const { segments } = mergeSessionDiarization({
    existing: [
      row("ann-voice", "speaker_0", "Ann"),
      row("other-voice", "speaker_0", "Ann"),
      row("bob", "speaker_2", "Bob"),
    ],
    seedLength: 0,
    segments: [
      { ...row("ann-voice", "speaker_1", null), speakerNameFromUser: undefined },
      { ...row("other-voice", "speaker_3", null), speakerNameFromUser: undefined },
      { ...row("bob", "speaker_4", null), speakerNameFromUser: undefined },
    ],
    splitLiveSpeakers: { speaker_0: { speaker: "speaker_1", name: "Ann" } },
  });
  assert.deepEqual(
    segments.map((segment) => segment.speakerName ?? null),
    ["Ann", null, "Bob"]
  );
});

// Automatic mode confirmed four remote voices, then one attendee was added to
// the note: its count of two must not fold the four into one (#2641).
const oneAttendee = { participants: JSON.stringify([{ email: "guest@example.com" }]) };
const liveSpeakers = (count) =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`speaker_${i}`, {}]));
const fourVoices = () => {
  voices = new Map([
    ["speaker_00", [1, 0, 0, 0]],
    ["speaker_01", [0, 1, 0, 0]],
    ["speaker_02", [0, 0, 1, 0]],
    ["speaker_03", [0, 0, 0, 1]],
  ]);
  return [
    ...turns(["speaker_00"], 20, 12),
    ...startingAt(13, turns(["speaker_01"], 20, 6)),
    ...startingAt(400, turns(["speaker_02"], 10, 8)),
    ...startingAt(600, turns(["speaker_03"], 6, 2.5)),
  ];
};

test("attendees added mid-call don't fold the voices live identification confirmed", async () => {
  const kept = await diarizeMeeting(fourVoices(), {
    note: oneAttendee,
    liveSpeakerState: liveSpeakers(4),
  });
  assert.equal(speakersOf(kept.lines).length, 4, "the quiet fourth voice included");

  const listOnly = await diarizeMeeting(fourVoices(), { note: oneAttendee });
  assert.equal(speakersOf(listOnly.lines).length, 1, "without live speakers the list decides");
});

test("a voice live identification split in two is still one speaker after the call", async () => {
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_01", [0.8, 0.6, 0]],
    ["speaker_02", [0, 0, 1]],
  ]);
  const output = [
    ...turns(["speaker_00"], 20, 12),
    ...startingAt(13, turns(["speaker_01"], 20, 6)),
    ...startingAt(400, turns(["speaker_02"], 10, 8)),
  ];

  const { lines } = await diarizeMeeting(output, {
    note: oneAttendee,
    liveSpeakerState: liveSpeakers(4),
  });

  assert.equal(speakersOf(lines).length, 2);
  assert.equal(speakerAt(lines, 13), speakerAt(lines, 0));
});

test("splitLiveSpeakers is populated when 2 live speakers map to 2 offline speakers with a moved turn", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0]],
    ["speaker_01", [0, 1]],
  ]);
  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async () => {
      const wavPath = path.join(tmpDir, `meeting-moved-${Date.now()}.wav`);
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 60));
      return wavPath;
    },
    diarize: async () => [
      { start: 0, end: 8, speaker: "speaker_00" },
      { start: 10, end: 18, speaker: "speaker_01" },
      { start: 20, end: 28, speaker: "speaker_01" },
    ],
  });
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  // 2 live speakers ("speaker_0" = Josh, "speaker_1" = Bea) and 2 offline speakers:
  // turn 2 was mislabeled "speaker_0" live, and offline diarization moved it to speaker_1!
  const transcript = [
    {
      id: "t1",
      text: "Hey Chad, ready?",
      source: "system",
      timestamp: START_MS + 1000,
      endTimestamp: START_MS + 7000,
      speaker: "speaker_0",
      speakerName: "Josh",
    },
    {
      id: "t2",
      text: "Yeah, push it.",
      source: "system",
      timestamp: START_MS + 11000,
      endTimestamp: START_MS + 17000,
      speaker: "speaker_0",
      speakerName: "Josh",
    },
    {
      id: "t3",
      text: "Awesome, deploying now.",
      source: "system",
      timestamp: START_MS + 21000,
      endTimestamp: START_MS + 27000,
      speaker: "speaker_1",
      speakerName: "Bea",
    },
  ];
  const liveSpeakerState = {
    speaker_0: { displayName: "Josh", embedding: [1, 0] },
    speaker_1: { displayName: "Bea", embedding: [0, 1] },
  };

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "session-2x2-split",
      path.join(tmpDir, "meeting.pcm"),
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, data) => resolve(data) } },
      liveSpeakerState,
      null,
      null,
      "system"
    );
  });

  assert.ok(
    payload.splitLiveSpeakers,
    "splitLiveSpeakers must be populated even when 2 live -> 2 offline"
  );
  assert.deepEqual(payload.splitLiveSpeakers.speaker_0, { speaker: "speaker_0", name: "Josh" });
  assert.equal(payload.segments[0].speaker, "speaker_0");
  assert.equal(payload.segments[0].speakerName, "Josh");
  assert.equal(payload.segments[1].speaker, "speaker_1");
  assert.equal(payload.segments[1].speakerName, "Bea");
});

test("online gemini-gateway diarization finalizes in 0 ms without spawning sherpa-onnx-diarize and splits rapid handoff turns", async () => {
  let diarizeSpawned = false;
  const savedEmbeddings = [];
  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => false, // Even without local sherpa-onnx binary/models, gateway online finalizes!
    convertRawPcmToWav: async () => {
      diarizeSpawned = true;
      throw new Error("should not convert raw PCM when gateway online diarization succeeded");
    },
    diarize: async () => {
      diarizeSpawned = true;
      return [];
    },
  });
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [
        {
          id: 5,
          display_name: "Chad",
          email: "chad@acme.com",
          embedding: Buffer.from(new Float32Array([0, 1]).buffer),
        },
      ],
      getSpeakerMappings: () => [],
      remapSpeakers: () => {},
      saveNoteSpeakerEmbeddings: (noteId, buffers) => savedEmbeddings.push({ noteId, buffers }),
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    {
      id: "rapid-1",
      text: "Ready to ship? Yeah, push it.",
      source: "system",
      timestamp: START_MS,
      endTimestamp: START_MS + 4500,
      sentenceTimings: [
        { text: "Ready to ship?", startOffsetMs: 0, endOffsetMs: 2100 },
        { text: "Yeah, push it.", startOffsetMs: 2200, endOffsetMs: 4500 },
      ],
    },
  ];
  const gatewayOnlineDiarization = {
    turns: [
      { speaker: "speaker_0", startMs: START_MS, endMs: START_MS + 2100, tentative: false },
      { speaker: "speaker_1", startMs: START_MS + 2200, endMs: START_MS + 4500, tentative: false },
    ],
    speakerEmbeddings: {
      speaker_0: [1, 0],
      speaker_1: [0, 1],
    },
    speakerDurations: { speaker_0: 2.1, speaker_1: 2.3 },
    liveSpeakerState: {
      speaker_0: { displayName: "Josh", profileId: 1, noteId: 77, embedding: [1, 0] },
      speaker_1: { displayName: null, profileId: null, noteId: 77, embedding: [0, 1] },
    },
  };

  let sentSynchronously = null;
  handlers._startOrSkipDiarization(
    "session-gateway-0ms",
    null,
    START_MS,
    transcript,
    {
      isDestroyed: () => false,
      webContents: {
        send: (_ch, data) => {
          sentSynchronously = data;
        },
      },
    },
    gatewayOnlineDiarization.liveSpeakerState,
    { enabled: true },
    77,
    "system",
    0,
    [],
    null,
    gatewayOnlineDiarization
  );

  assert.equal(diarizeSpawned, false, "must not spawn local sherpa-onnx-diarize");
  assert.ok(sentSynchronously, "finalizes synchronously in 0 ms");
  assert.equal(
    sentSynchronously.segments.length,
    2,
    "rapid 4.5s two-speaker turn split into 2 parts"
  );
  assert.equal(sentSynchronously.segments[0].text, "Ready to ship?");
  assert.equal(sentSynchronously.segments[0].speaker, "speaker_0");
  assert.equal(sentSynchronously.segments[0].speakerName, "Josh");
  assert.equal(sentSynchronously.segments[1].text, "Yeah, push it.");
  assert.equal(sentSynchronously.segments[1].speaker, "speaker_1");
  assert.equal(sentSynchronously.segments[1].speakerName, "Chad");
  assert.equal(savedEmbeddings.length, 1);
  assert.deepEqual(Object.keys(savedEmbeddings[0].buffers).sort(), ["speaker_0", "speaker_1"]);
});

// A count lowered mid-call only binds what Cloud hears next, so the voices it already told
// apart are folded after the call, as a local recording's are.
test("a speaker count the user set folds Cloud's extra voices after the call", () => {
  const START_MS = 1_770_000_000_000;
  const at = (seconds) => START_MS + seconds * 1000;
  const run = (sessionConfig) => {
    const durations = [];
    const saved = [];
    const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
      diarizationManager: Object.assign(new DiarizationManager(), { isAvailable: () => false }),
      speakerDiarizationEnabled: true,
      databaseManager: {
        getNote: () => null,
        getGoogleAccounts: () => [],
        getSpeakerProfiles: () => [],
        getSpeakerMappings: () => [],
        remapSpeakers: () => {},
        saveNoteSpeakerEmbeddings: (_noteId, voices) => saved.push(Object.keys(voices).sort()),
      },
      _recordDiarizationClusterDurations: (_noteId, seconds) => durations.push(seconds),
      _diarizationSpeakerReservations: new Map(),
    });
    const heard = [
      ["speaker_0", 0, 30],
      ["speaker_1", 40, 60],
      // Closest to speaker_1.
      ["speaker_2", 70, 75],
    ];
    let payload = null;
    handlers._startOrSkipDiarization(
      "session-gateway-cap",
      null,
      START_MS,
      heard.map(([speaker, from, to]) => ({
        id: speaker,
        text: `${speaker} talking`,
        source: "system",
        speaker,
        timestamp: at(from),
        endTimestamp: at(to),
      })),
      { isDestroyed: () => false, webContents: { send: (_channel, data) => (payload = data) } },
      null,
      { enabled: true, ...sessionConfig },
      77,
      "system",
      0,
      [],
      null,
      {
        turns: heard.map(([speaker, from, to]) => ({
          speaker,
          startMs: at(from),
          endMs: at(to),
        })),
        speakerEmbeddings: {
          speaker_0: [1, 0, 0],
          speaker_1: [0, 1, 0],
          speaker_2: [0, 0.8, 0.6],
        },
        speakerDurations: { speaker_0: 30, speaker_1: 20, speaker_2: 5 },
        liveSpeakerState: null,
      }
    );
    return { speakers: payload.segments.map((row) => row.speaker), durations, saved };
  };

  const explicit = run({ expectedCount: 3, explicit: true });
  assert.deepEqual(explicit.speakers, ["speaker_0", "speaker_1", "speaker_1"]);
  assert.deepEqual(explicit.durations, [{ speaker_0: 30, speaker_1: 25 }]);
  assert.deepEqual(explicit.saved, [["speaker_0", "speaker_1"]]);

  // Invitees only estimate who spoke, and a count that fits folds nobody.
  for (const config of [{ expectedCount: 3 }, { expectedCount: 4, explicit: true }]) {
    const kept = run(config);
    assert.deepEqual(kept.speakers, ["speaker_0", "speaker_1", "speaker_2"]);
    assert.deepEqual(kept.durations, [{ speaker_0: 30, speaker_1: 20, speaker_2: 5 }]);
  }
});

test("gateway online diarization assigns single-speaker turns via pickSpeakerForWindow, keeps non-negative mic-first timestamps, and lets in-person mic sessions use local PCM diarization", async () => {
  const START_MS = 1_770_000_100_000;
  let localDiarizeCalled = false;
  const fakePcm = path.join(tmpDir, "in-person-mic.pcm");
  fs.writeFileSync(fakePcm, Buffer.alloc(16000 * 2 * 4));

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager: Object.assign(new DiarizationManager(), {
      isAvailable: () => true,
      convertRawPcmToWav: async () => fakePcm,
      diarize: async () => {
        localDiarizeCalled = true;
        return [
          { start: 0, end: 2.0, speaker: "speaker_00" },
          { start: 2.2, end: 4.0, speaker: "speaker_01" },
        ];
      },
      extractClusterEmbeddings: async () => new Map(),
    }),
    speakerEmbeddings: { isModelAvailable: () => false },
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
      getSpeakerMappings: () => [],
      remapSpeakers: () => {},
      saveNoteSpeakerEmbeddings: () => {},
    },
    _diarizationSpeakerReservations: new Map(),
  });

  // 1) Remote call where "You" speaks 2s before the first remote turn, plus a short 1.8s unsplit remote turn.
  let callResult = null;
  handlers._startOrSkipDiarization(
    "session-gateway-mic-first",
    null,
    null,
    [
      { id: "m1", text: "Hey everyone.", source: "mic", timestamp: START_MS - 2000 },
      {
        id: "s1",
        text: "Hey!",
        source: "system",
        timestamp: START_MS,
        endTimestamp: START_MS + 1800,
      },
    ],
    {
      isDestroyed: () => false,
      webContents: { send: (_ch, data) => (callResult = data) },
    },
    {
      speaker_0: { displayName: "Alex", profileId: 10, noteId: 88, embedding: [1, 0] },
    },
    { enabled: true },
    88,
    "system",
    0,
    [],
    null,
    {
      turns: [
        { speaker: "speaker_0", startMs: START_MS, endMs: START_MS + 1800, tentative: false },
      ],
      speakerEmbeddings: { speaker_0: [1, 0] },
      speakerDurations: { speaker_0: 1.8 },
    }
  );
  assert.ok(callResult);
  assert.ok(callResult.segments[0].timestamp >= 0, "mic-first timestamp must never be negative");
  assert.equal(callResult.segments[1].speaker, "speaker_0");
  assert.equal(callResult.segments[1].speakerName, "Alex");

  // 2) In-person session (`diarizedSource === "mic"` with mic speech) must NOT be hijacked by a stray system turn.
  const inPersonResult = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "session-in-person-cloud",
      fakePcm,
      START_MS,
      [
        { id: "ip1", text: "First person in room.", source: "mic", timestamp: START_MS + 200 },
        { id: "ip2", text: "Second person in room.", source: "mic", timestamp: START_MS + 2400 },
      ],
      {
        isDestroyed: () => false,
        webContents: { send: (_ch, data) => resolve(data) },
      },
      null,
      { enabled: true, expectedCount: 2, explicit: true },
      89,
      "mic",
      0,
      [],
      null,
      {
        turns: [
          { speaker: "speaker_0", startMs: START_MS, endMs: START_MS + 500, tentative: false },
        ],
        speakerEmbeddings: { speaker_0: [1, 0] },
        speakerDurations: { speaker_0: 0.5 },
      }
    );
  });
  assert.equal(localDiarizeCalled, true, "in-person Cloud session must diarize mic PCM locally");
  assert.deepEqual(
    inPersonResult.segments.map((s) => s.speaker),
    ["speaker_0", "speaker_1"]
  );
});

test("dev-mode diarization model lookup requires all required files from speakerDetection.json so partial folders never shadow cache", () => {
  const {
    EMBEDDING_MODEL_FILE,
    SEGMENTATION_MODEL_FILE,
    SILERO_VAD_MODEL_FILE,
  } = require("../../src/constants/speakerDetection.json");
  const { SpeakerEmbeddings } = require("../../src/helpers/speakerEmbeddings");

  const partialDevDir = fs.mkdtempSync(path.join(tmpDir, "dev-models-partial-"));
  const completeDevDir = fs.mkdtempSync(path.join(tmpDir, "dev-models-complete-"));
  const cacheDir = fs.mkdtempSync(path.join(tmpDir, "cache-models-"));

  // Partial folder only has silero_vad.onnx + segmentation, missing EMBEDDING_MODEL_FILE.
  fs.mkdirSync(path.join(partialDevDir, path.dirname(SEGMENTATION_MODEL_FILE)), {
    recursive: true,
  });
  fs.writeFileSync(path.join(partialDevDir, SEGMENTATION_MODEL_FILE), "seg");
  fs.writeFileSync(path.join(partialDevDir, SILERO_VAD_MODEL_FILE), "vad");

  // Complete folder has all 3 required files.
  for (const rel of [SEGMENTATION_MODEL_FILE, EMBEDDING_MODEL_FILE, SILERO_VAD_MODEL_FILE]) {
    const full = path.join(completeDevDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, "ok");
  }

  const manager = new DiarizationManager();
  manager.getBundledModelsDir = () => null;

  manager.getDevModelsDir = () => partialDevDir;
  assert.equal(
    manager.getVadModelPath(),
    path.join(manager.getModelsDir(), SILERO_VAD_MODEL_FILE),
    "partial dev folder must not shadow user cache directory"
  );

  manager.getDevModelsDir = () => completeDevDir;
  assert.equal(
    manager.getVadModelPath(),
    path.join(completeDevDir, SILERO_VAD_MODEL_FILE),
    "complete dev folder resolves diarization models in dev mode"
  );
  assert.equal(manager.isModelDownloaded(), true);

  const embeddings = new SpeakerEmbeddings();
  embeddings.getDevModelsDir = () => partialDevDir;
  assert.notEqual(embeddings.getModelPath(), path.join(partialDevDir, EMBEDDING_MODEL_FILE));
  embeddings.getDevModelsDir = () => completeDevDir;
  assert.equal(embeddings.getModelPath(), path.join(completeDevDir, EMBEDDING_MODEL_FILE));
  void cacheDir;
});

test("hybrid meeting with shared mic auto-clusters 5 in-room voices alongside 2 remote voices without capping to 2", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0, 0, 0, 0, 0, 0]],
    ["speaker_01", [0, 1, 0, 0, 0, 0, 0]],
    ["speaker_10", [0, 0, 1, 0, 0, 0, 0]],
    ["speaker_11", [0, 0, 0, 1, 0, 0, 0]],
    ["speaker_12", [0, 0, 0, 0, 1, 0, 0]],
    ["speaker_13", [0, 0, 0, 0, 0, 1, 0]],
    ["speaker_14", [0, 0, 0, 0, 0, 0, 1]],
  ]);

  const systemPcmPath = path.join(tmpDir, "hybrid-sys.pcm");
  const micPcmPath = path.join(tmpDir, "hybrid-mic.pcm");
  fs.writeFileSync(systemPcmPath, Buffer.alloc(1024));
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const systemTurns = [
    { start: 0, end: 8, speaker: "speaker_00" },
    { start: 20, end: 28, speaker: "speaker_01" },
  ];
  const micTurns = [
    { start: 10, end: 18, speaker: "speaker_10" },
    { start: 30, end: 38, speaker: "speaker_11" },
    { start: 40, end: 48, speaker: "speaker_12" },
    { start: 50, end: 58, speaker: "speaker_13" },
    { start: 60, end: 68, speaker: "speaker_14" },
  ];

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async (pcmPath) => {
      const wavPath = path.join(
        tmpDir,
        `${path.basename(pcmPath, ".pcm")}-${Date.now()}-${Math.random()}.wav`
      );
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 120));
      return wavPath;
    },
    diarize: async (wavPath) => (wavPath.includes("hybrid-mic") ? micTurns : systemTurns),
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    { id: "sys-0", text: "remote one", source: "system", timestamp: START_MS + 1000 },
    { id: "mic-0", text: "room one", source: "mic", timestamp: START_MS + 11000 },
    { id: "sys-1", text: "remote two", source: "system", timestamp: START_MS + 21000 },
    { id: "mic-1", text: "room two", source: "mic", timestamp: START_MS + 31000 },
    { id: "mic-2", text: "room three", source: "mic", timestamp: START_MS + 41000 },
    { id: "mic-3", text: "room four", source: "mic", timestamp: START_MS + 51000 },
    { id: "mic-4", text: "room five", source: "mic", timestamp: START_MS + 61000 },
  ];

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "hybrid-5-room",
      systemPcmPath,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 2, auto: true, sharedMic: true },
      77,
      "system",
      0,
      [],
      null,
      null,
      { pcmPath: micPcmPath, startedAt: START_MS, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["sys-0"], "speaker_0");
  assert.equal(byId["sys-1"], "speaker_1");
  assert.deepEqual(
    [byId["mic-0"], byId["mic-1"], byId["mic-2"], byId["mic-3"], byId["mic-4"]],
    ["speaker_2", "speaker_3", "speaker_4", "speaker_5", "speaker_6"]
  );
  assert.deepEqual(Object.keys(payload.speakerEmbeddings).sort(), [
    "speaker_0",
    "speaker_1",
    "speaker_2",
    "speaker_3",
    "speaker_4",
    "speaker_5",
    "speaker_6",
  ]);
  assert.equal(handlers._diarizationSpeakerReservations.get("hybrid-5-room")?.ceiling, 7);
});

test("hybrid shared mic drops unreferenced echo-bleed clusters and softens a single real mic speaker to you", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_10", [0, 1, 0]],
    ["speaker_11", [0, 0, 1]],
  ]);

  const systemPcmPath = path.join(tmpDir, "bleed-sys.pcm");
  const micPcmPath = path.join(tmpDir, "bleed-mic.pcm");
  fs.writeFileSync(systemPcmPath, Buffer.alloc(1024));
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async (pcmPath) => {
      const wavPath = path.join(
        tmpDir,
        `${path.basename(pcmPath, ".pcm")}-${Date.now()}-${Math.random()}.wav`
      );
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 60));
      return wavPath;
    },
    diarize: async (wavPath) =>
      wavPath.includes("bleed-mic")
        ? [
            // speaker_11 is remote loudspeaker bleed whose mic text was already deduped.
            { start: 0, end: 8, speaker: "speaker_11" },
            { start: 20, end: 28, speaker: "speaker_10" },
          ]
        : [{ start: 0, end: 8, speaker: "speaker_00" }],
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    {
      id: "sys-0",
      text: "remote speaker talking loudly",
      source: "system",
      timestamp: START_MS + 1000,
    },
    {
      id: "mic-bleed",
      text: "remote speaker talking loudly",
      source: "mic",
      timestamp: START_MS + 1500,
      likelyRenderBleed: true,
    },
    { id: "mic-real", text: "just me speaking here", source: "mic", timestamp: START_MS + 21000 },
  ];

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "hybrid-bleed-soften",
      systemPcmPath,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 2, auto: true, sharedMic: true },
      78,
      "system",
      0,
      [],
      null,
      null,
      { pcmPath: micPcmPath, startedAt: START_MS, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["mic-bleed"], undefined, "echo duplicate mic row is removed");
  assert.equal(byId["sys-0"], "speaker_0");
  assert.equal(byId["mic-real"], "you", "single surviving in-room speaker softens to you");
  assert.deepEqual(Object.keys(payload.speakerEmbeddings), ["speaker_0"]);
});

test("hybrid shared mic works with Cloud gateway online diarization and keeps pre-toggle mic rows as you", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_10", [0, 0, 1, 0]],
    ["speaker_11", [0, 0, 0, 1]],
  ]);

  const micPcmPath = path.join(tmpDir, "gw-hybrid-mic.pcm");
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const savedEmbeddings = [];
  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async () => {
      const wavPath = path.join(tmpDir, `gw-hybrid-mic-${Date.now()}-${Math.random()}.wav`);
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 60));
      return wavPath;
    },
    diarize: async () => [
      // Relative to micStartedAt (START_MS + 30_000): 0..8s => 30..38s, 12..20s => 42..50s
      { start: 0, end: 8, speaker: "speaker_10" },
      { start: 12, end: 20, speaker: "speaker_11" },
    ],
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
      getSpeakerMappings: () => [],
      saveNoteSpeakerEmbeddings: (noteId, buffers) =>
        savedEmbeddings.push({ noteId, keys: Object.keys(buffers).sort() }),
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    { id: "sys-0", text: "hello from remote", source: "system", timestamp: START_MS + 2000 },
    // Spoken at t=5s, well before shared mic was toggled on at t=30s.
    {
      id: "mic-early",
      text: "early line before toggle",
      source: "mic",
      timestamp: START_MS + 5000,
    },
    { id: "mic-a", text: "first person in room", source: "mic", timestamp: START_MS + 31000 },
    { id: "mic-b", text: "second person in room", source: "mic", timestamp: START_MS + 43000 },
  ];

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "gw-hybrid-session",
      null,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 2, auto: true, sharedMic: true },
      79,
      "system",
      0,
      [],
      null,
      {
        turns: [{ speaker: "speaker_0", startMs: START_MS + 1000, endMs: START_MS + 6000 }],
        speakerEmbeddings: { speaker_0: [1, 0, 0, 0] },
        speakerDurations: { speaker_0: 5 },
      },
      { pcmPath: micPcmPath, startedAt: START_MS + 30_000, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["sys-0"], "speaker_0");
  assert.equal(byId["mic-early"], "you", "pre-toggle mic speech stays labeled you");
  assert.equal(byId["mic-a"], "speaker_1");
  assert.equal(byId["mic-b"], "speaker_2");
  assert.deepEqual(Object.keys(payload.speakerEmbeddings).sort(), [
    "speaker_0",
    "speaker_1",
    "speaker_2",
  ]);
  assert.deepEqual(savedEmbeddings.at(-1), {
    noteId: 79,
    keys: ["speaker_0", "speaker_1", "speaker_2"],
  });
});

test("hybrid shared mic handles negative micOffsetSec when mic starts before system audio", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_10", [0, 1, 0]],
    ["speaker_11", [0, 0, 1]],
  ]);

  const systemPcmPath = path.join(tmpDir, "neg-offset-sys.pcm");
  const micPcmPath = path.join(tmpDir, "neg-offset-mic.pcm");
  fs.writeFileSync(systemPcmPath, Buffer.alloc(1024));
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async (pcmPath) => {
      const wavPath = path.join(
        tmpDir,
        `${path.basename(pcmPath, ".pcm")}-${Date.now()}-${Math.random()}.wav`
      );
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 60));
      return wavPath;
    },
    diarize: async (wavPath) =>
      wavPath.includes("neg-offset-mic")
        ? [
            // Relative to micStartedAt (START_MS - 15_000): 1..6s => -14..-9s, 7..12s => -8..-3s
            { start: 1, end: 6, speaker: "speaker_10" },
            { start: 7, end: 12, speaker: "speaker_11" },
          ]
        : [{ start: 0, end: 8, speaker: "speaker_00" }],
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    // Both in-room speakers talked BEFORE systemStartedAt (START_MS).
    {
      id: "mic-pre-sys-a",
      text: "room intro one",
      source: "mic",
      timestamp: START_MS - 13_000,
      endTimestamp: START_MS - 10_000,
    },
    {
      id: "mic-pre-sys-b",
      text: "room intro two",
      source: "mic",
      timestamp: START_MS - 7_000,
      endTimestamp: START_MS - 4_000,
    },
    { id: "sys-0", text: "remote joined", source: "system", timestamp: START_MS + 1000 },
  ];

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "hybrid-neg-offset",
      systemPcmPath,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 2, auto: true, sharedMic: true },
      80,
      "system",
      0,
      [],
      null,
      null,
      { pcmPath: micPcmPath, startedAt: START_MS - 15_000, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["sys-0"], "speaker_0");
  assert.equal(byId["mic-pre-sys-a"], "speaker_1");
  assert.equal(byId["mic-pre-sys-b"], "speaker_2");
});

test("hybrid shared mic never snaps near-boundary or Deepgram pre-toggle mic rows to post-toggle speakers", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_10", [0, 1, 0]],
    ["speaker_11", [0, 0, 1]],
  ]);

  const systemPcmPath = path.join(tmpDir, "pos-offset-sys.pcm");
  const micPcmPath = path.join(tmpDir, "pos-offset-mic.pcm");
  fs.writeFileSync(systemPcmPath, Buffer.alloc(1024));
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async (pcmPath) => {
      const wavPath = path.join(
        tmpDir,
        `${path.basename(pcmPath, ".pcm")}-${Date.now()}-${Math.random()}.wav`
      );
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 60));
      return wavPath;
    },
    diarize: async (wavPath) =>
      wavPath.includes("pos-offset-mic")
        ? [
            // Relative to micStartedAt (START_MS + 30_000): 0..8s => 30..38s, 10..18s => 40..48s
            { start: 0, end: 8, speaker: "speaker_10" },
            { start: 10, end: 18, speaker: "speaker_11" },
          ]
        : [{ start: 0, end: 8, speaker: "speaker_00" }],
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    { id: "sys-0", text: "remote line", source: "system", timestamp: START_MS + 1000 },
    // Ends 1s before micStartedAt (inside the 5s nearest-speaker window).
    {
      id: "mic-near-boundary",
      text: "just before toggle",
      source: "mic",
      timestamp: START_MS + 28_000,
      endTimestamp: START_MS + 29_000,
    },
    // Non-ranged Deepgram row before toggle whose nextStart is after toggle.
    {
      id: "mic-deepgram-pre",
      text: "deepgram before toggle",
      source: "mic",
      timestamp: START_MS + 25_000,
      timestampIsSpeechStart: false,
    },
    { id: "mic-after-a", text: "post toggle one", source: "mic", timestamp: START_MS + 31_000 },
    { id: "mic-after-b", text: "post toggle two", source: "mic", timestamp: START_MS + 41_000 },
  ];

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "hybrid-pos-offset",
      systemPcmPath,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 2, auto: true, sharedMic: true },
      81,
      "system",
      0,
      [],
      null,
      null,
      { pcmPath: micPcmPath, startedAt: START_MS + 30_000, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["mic-near-boundary"], "you");
  assert.equal(byId["mic-deepgram-pre"], "you");
  assert.equal(byId["mic-after-a"], "speaker_1");
  assert.equal(byId["mic-after-b"], "speaker_2");
});

test("heavy remote loudspeaker bleed in mic PCM is filtered before cap/collapse and locked rows cannot keep bleed clusters", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_00", [1, 0, 0, 0]],
    ["speaker_10", [0, 1, 0, 0]], // massive remote bleed
    ["speaker_11", [0, 0, 1, 0]], // real in-room Alice
    ["speaker_12", [0, 0, 0, 1]], // real in-room Bob
  ]);

  const systemPcmPath = path.join(tmpDir, "heavy-bleed-sys.pcm");
  const micPcmPath = path.join(tmpDir, "heavy-bleed-mic.pcm");
  fs.writeFileSync(systemPcmPath, Buffer.alloc(1024));
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async (pcmPath) => {
      const wavPath = path.join(
        tmpDir,
        `${path.basename(pcmPath, ".pcm")}-${Date.now()}-${Math.random()}.wav`
      );
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 240));
      return wavPath;
    },
    diarize: async (wavPath) =>
      wavPath.includes("heavy-bleed-mic")
        ? [
            // 180s of remote bleed dominating the mic WAV, plus two real in-room speakers (20s & 10s).
            { start: 0, end: 180, speaker: "speaker_10" },
            { start: 190, end: 210, speaker: "speaker_11" },
            { start: 215, end: 225, speaker: "speaker_12" },
          ]
        : [{ start: 0, end: 180, speaker: "speaker_00" }],
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    { id: "sys-0", text: "long remote presentation", source: "system", timestamp: START_MS + 1000 },
    {
      id: "mic-alice",
      text: "in room alice question",
      source: "mic",
      timestamp: START_MS + 195_000,
      // Even if a mic row was locked to speaker_0, probe must ignore locks.
      speaker: "speaker_0",
      speakerLocked: true,
    },
    {
      id: "mic-alice-2",
      text: "in room alice follow up",
      source: "mic",
      timestamp: START_MS + 200_000,
    },
    { id: "mic-bob", text: "in room bob answer", source: "mic", timestamp: START_MS + 217_000 },
  ];

  // Explicit expectedCount: 3 (1 remote + 2 in-room => micCap = 2). If bleed wasn't dropped
  // before capping, capSpeakerClustersByVoice(2) would drop Bob!
  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "hybrid-heavy-bleed",
      systemPcmPath,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 3, explicit: true, sharedMic: true },
      82,
      "system",
      0,
      [],
      null,
      null,
      { pcmPath: micPcmPath, startedAt: START_MS, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["sys-0"], "speaker_0");
  assert.equal(byId["mic-alice-2"], "speaker_1");
  assert.equal(byId["mic-bob"], "speaker_2");
});

test("gateway hybrid without gateway embeddings omits reconciledLiveSpeakerIds and reserves speaker ceiling while async mic runs", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_10", [1, 0]],
    ["speaker_11", [0, 1]],
  ]);

  const micPcmPath = path.join(tmpDir, "gw-noemb-mic.pcm");
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  let releaseMicDiarize;
  const micDiarizeGate = new Promise((resolve) => {
    releaseMicDiarize = resolve;
  });

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async () => {
      const wavPath = path.join(tmpDir, `gw-noemb-mic-${Date.now()}-${Math.random()}.wav`);
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 60));
      return wavPath;
    },
    diarize: async () => {
      await micDiarizeGate;
      return [
        { start: 0, end: 8, speaker: "speaker_10" },
        { start: 10, end: 18, speaker: "speaker_11" },
      ];
    },
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
      getSpeakerMappings: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    { id: "sys-0", text: "remote line", source: "system", timestamp: START_MS + 1000 },
    { id: "mic-0", text: "room one", source: "mic", timestamp: START_MS + 2000 },
    { id: "mic-1", text: "room two", source: "mic", timestamp: START_MS + 12_000 },
  ];

  const payloadPromise = new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "gw-noemb-reserve",
      null,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 2, auto: true, sharedMic: true },
      83,
      "system",
      0,
      [],
      null,
      {
        turns: [{ speaker: "speaker_0", startMs: START_MS + 500, endMs: START_MS + 4000 }],
        speakerEmbeddings: {},
        speakerDurations: {},
      },
      { pcmPath: micPcmPath, startedAt: START_MS, captureClock: null }
    );
  });

  // While async mic diarization is still in flight, reservation must already include MAX_SPEAKER_COUNT.
  const inflightCeiling = handlers._diarizationSpeakerReservations.get("gw-noemb-reserve")?.ceiling;
  assert.ok(inflightCeiling >= 8, `expected upfront reservation >= 8, got ${inflightCeiling}`);

  releaseMicDiarize();
  const payload = await payloadPromise;

  assert.equal(payload.reconciledLiveSpeakerIds, undefined);
  assert.equal(handlers._diarizationSpeakerReservations.get("gw-noemb-reserve")?.ceiling, 3);
});

test("unreferenced bleed cluster is pruned before mergeClustersByVoice so it cannot merge with or lower threshold for real in-room voices", async () => {
  embeddingModelAvailable = true;
  // Two distinct in-room voices with cosine similarity 0.6 (< 0.7 high-certainty bar, >= 0.5 over-cap bar),
  // plus a heavy unreferenced bleed cluster that would otherwise push groups.length (3) > micCap (2).
  voices = new Map([
    ["speaker_00", [1, 0, 0]],
    ["speaker_10", [0, 0, 1]], // unreferenced bleed
    ["speaker_11", [0, 1, 0]], // real in-room Alice
    ["speaker_12", [0, 0.6, 0.8]], // real in-room Bob (cos=0.6 with Alice, cos=0.8 with bleed!)
  ]);

  const systemPcmPath = path.join(tmpDir, "pre-merge-bleed-sys.pcm");
  const micPcmPath = path.join(tmpDir, "pre-merge-bleed-mic.pcm");
  fs.writeFileSync(systemPcmPath, Buffer.alloc(1024));
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async (pcmPath) => {
      const wavPath = path.join(
        tmpDir,
        `${path.basename(pcmPath, ".pcm")}-${Date.now()}-${Math.random()}.wav`
      );
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 120));
      return wavPath;
    },
    diarize: async (wavPath) =>
      wavPath.includes("pre-merge-bleed-mic")
        ? [
            { start: 0, end: 40, speaker: "speaker_10" },
            { start: 50, end: 65, speaker: "speaker_11" },
            { start: 70, end: 85, speaker: "speaker_12" },
          ]
        : [{ start: 0, end: 40, speaker: "speaker_00" }],
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    { id: "sys-0", text: "remote talking", source: "system", timestamp: START_MS + 1000 },
    { id: "mic-a", text: "alice in room", source: "mic", timestamp: START_MS + 52_000 },
    { id: "mic-b", text: "bob in room", source: "mic", timestamp: START_MS + 72_000 },
  ];

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "hybrid-bleed-pre-merge",
      systemPcmPath,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 3, explicit: true, sharedMic: true },
      84,
      "system",
      0,
      [],
      null,
      null,
      { pcmPath: micPcmPath, startedAt: START_MS, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["sys-0"], "speaker_0");
  assert.equal(byId["mic-a"], "speaker_1");
  assert.equal(byId["mic-b"], "speaker_2");
});

test("gateway hybrid still delivers results if saveNoteSpeakerEmbeddings throws", async () => {
  embeddingModelAvailable = true;
  voices = new Map([
    ["speaker_10", [0, 1, 0]],
    ["speaker_11", [0, 0, 1]],
  ]);

  const micPcmPath = path.join(tmpDir, "gw-save-err-mic.pcm");
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));

  const diarizationManager = Object.assign(new DiarizationManager(), {
    isAvailable: () => true,
    convertRawPcmToWav: async () => {
      const wavPath = path.join(tmpDir, `gw-save-err-mic-${Date.now()}-${Math.random()}.wav`);
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 60));
      return wavPath;
    },
    diarize: async () => [
      { start: 0, end: 8, speaker: "speaker_10" },
      { start: 10, end: 18, speaker: "speaker_11" },
    ],
  });

  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager,
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
      getSpeakerMappings: () => [],
      saveNoteSpeakerEmbeddings: () => {
        throw new Error("SQLITE_BUSY");
      },
    },
    _diarizationSpeakerReservations: new Map(),
  });

  const transcript = [
    { id: "sys-0", text: "remote line", source: "system", timestamp: START_MS + 1000 },
    { id: "mic-0", text: "room one", source: "mic", timestamp: START_MS + 2000 },
    { id: "mic-1", text: "room two", source: "mic", timestamp: START_MS + 12_000 },
  ];

  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "gw-save-err",
      null,
      START_MS,
      transcript,
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      null,
      { enabled: true, expectedCount: 2, auto: true, sharedMic: true },
      85,
      "system",
      0,
      [],
      null,
      {
        turns: [{ speaker: "speaker_0", startMs: START_MS + 500, endMs: START_MS + 4000 }],
        speakerEmbeddings: { speaker_0: [1, 0, 0] },
        speakerDurations: { speaker_0: 3.5 },
      },
      { pcmPath: micPcmPath, startedAt: START_MS, captureClock: null }
    );
  });

  const byId = Object.fromEntries(payload.segments.map((s) => [s.id, s.speaker]));
  assert.equal(byId["sys-0"], "speaker_0");
  assert.equal(byId["mic-0"], "speaker_1");
  assert.equal(byId["mic-1"], "speaker_2");
});

// Runs a Shared mic call through the post-call path: rows are
// [id, source, start, end] in seconds, and the result maps each id to its speaker.
async function labelSharedMicCall({
  systemTurns,
  micTurns,
  rows,
  sessionConfig = { enabled: true, expectedCount: 2, auto: true },
  liveSpeakerState = null,
}) {
  embeddingModelAvailable = true;
  const systemPcmPath = path.join(tmpDir, "shared-sys.pcm");
  const micPcmPath = path.join(tmpDir, "shared-mic.pcm");
  fs.writeFileSync(systemPcmPath, Buffer.alloc(1024));
  fs.writeFileSync(micPcmPath, Buffer.alloc(1024));
  const handlers = Object.assign(Object.create(IPCHandlers.prototype), {
    diarizationManager: Object.assign(new DiarizationManager(), {
      isAvailable: () => true,
      convertRawPcmToWav: async (pcmPath) => {
        const wavPath = `${pcmPath}-${Math.random()}.wav`;
        fs.writeFileSync(wavPath, Buffer.alloc(32000 * 120));
        return wavPath;
      },
      diarize: async (wavPath) => (wavPath.includes("shared-mic") ? micTurns : systemTurns),
    }),
    speakerDiarizationEnabled: true,
    databaseManager: {
      getNote: () => null,
      getGoogleAccounts: () => [],
      getSpeakerProfiles: () => [],
    },
    _diarizationSpeakerReservations: new Map(),
  });
  const payload = await new Promise((resolve) => {
    handlers._startOrSkipDiarization(
      "shared",
      systemPcmPath,
      START_MS,
      rows.map(([id, source, start, end]) => ({
        id,
        source,
        text: `${id} line`,
        timestamp: START_MS + start * 1000,
        // Deepgram only says where a line's audio starts.
        ...(end == null
          ? { timestampIsSpeechStart: false }
          : { endTimestamp: START_MS + end * 1000 }),
      })),
      { isDestroyed: () => false, webContents: { send: (_channel, p) => resolve(p) } },
      liveSpeakerState,
      { ...sessionConfig, sharedMic: true },
      null,
      "system",
      0,
      [],
      null,
      null,
      { pcmPath: micPcmPath, startedAt: START_MS, captureClock: null }
    );
  });
  return Object.fromEntries(payload.segments.map((row) => [row.id, row.speaker]));
}

// The remote side's echo through the room's loudspeaker scores 0.8 against it.
const ECHO_CALL = {
  systemTurns: [{ start: 50, end: 90, speaker: "speaker_00" }],
  micTurns: [
    { start: 0, end: 20, speaker: "speaker_10" },
    { start: 22, end: 40, speaker: "speaker_11" },
    { start: 50, end: 90, speaker: "speaker_12" },
    { start: 60, end: 61.5, speaker: "speaker_10" },
  ],
  rows: [
    ["owner", "mic", 0, 20],
    ["guest", "mic", 22, 40],
    ["remote", "system", 50, 90],
    ["reply", "mic", 60, 61.5],
  ],
};
const echoCallVoices = () =>
  new Map([
    ["speaker_00", [1, 0, 0, 0]],
    ["speaker_10", [0, 1, 0, 0]],
    ["speaker_11", [0, 0, 1, 0]],
    ["speaker_12", [0.8, 0, 0, 0.6]],
  ]);

for (const [label, sessionConfig] of [
  ["no count", { enabled: true, expectedCount: 2, auto: true }],
  ["a count of three", { enabled: true, expectedCount: 3, explicit: true }],
]) {
  test(`with ${label}, a reply over the loudspeaker stays with the person who said it`, async () => {
    voices = echoCallVoices();
    assert.deepEqual(await labelSharedMicCall({ ...ECHO_CALL, sessionConfig }), {
      owner: "speaker_1",
      guest: "speaker_2",
      remote: "speaker_0",
      reply: "speaker_1",
    });
  });
}

test("a line with no end time isn't given to the echo of the remote turn after it", async () => {
  voices = echoCallVoices();
  const labels = await labelSharedMicCall({
    systemTurns: [{ start: 4, end: 60, speaker: "speaker_00" }],
    micTurns: [
      { start: 0, end: 3, speaker: "speaker_10" },
      { start: 4, end: 60, speaker: "speaker_12" },
      { start: 61, end: 66, speaker: "speaker_11" },
      { start: 70, end: 76, speaker: "speaker_10" },
    ],
    rows: [
      ["owner", "mic", 0],
      ["remote", "system", 4],
      ["guest", "mic", 61],
      ["owner again", "mic", 70],
    ],
  });
  assert.deepEqual(labels, {
    owner: "speaker_1",
    remote: "speaker_0",
    guest: "speaker_2",
    "owner again": "speaker_1",
  });
});

test("a sound with no readable voice never takes a place in the room from a person", async () => {
  voices = echoCallVoices();
  const { owner, guest, remote } = await labelSharedMicCall({
    systemTurns: ECHO_CALL.systemTurns,
    micTurns: [
      { start: 0, end: 20, speaker: "speaker_10" },
      { start: 22, end: 30, speaker: "speaker_11" },
      { start: 31, end: 45, speaker: "speaker_13" },
    ],
    rows: [
      ["owner", "mic", 0, 20],
      ["guest", "mic", 22, 30],
      ["noise", "mic", 31, 45],
      ["remote", "system", 50, 90],
    ],
    sessionConfig: { enabled: true, expectedCount: 3, explicit: true },
  });
  assert.deepEqual([owner, guest, remote], ["speaker_1", "speaker_2", "speaker_0"]);
});

test("someone alone in the room stays You when they reply over the loudspeaker", async () => {
  voices = echoCallVoices();
  const alone = {
    systemTurns: ECHO_CALL.systemTurns,
    micTurns: ECHO_CALL.micTurns.filter((turn) => turn.speaker !== "speaker_11"),
    rows: ECHO_CALL.rows.filter(([id]) => id !== "guest"),
  };
  assert.deepEqual(await labelSharedMicCall(alone), {
    owner: "you",
    remote: "speaker_0",
    reply: "you",
  });
});

test("a person in the room never takes the id of a live speaker merged away after the call", async () => {
  voices = echoCallVoices();
  const labels = await labelSharedMicCall({
    ...ECHO_CALL,
    liveSpeakerState: {
      speaker_0: { displayName: "Ana", embedding: [1, 0, 0, 0] },
      speaker_1: { displayName: "Ana", embedding: [0.75, 0, 0, 0.66] },
    },
  });
  assert.deepEqual(labels, {
    owner: "speaker_2",
    guest: "speaker_3",
    remote: "speaker_0",
    reply: "speaker_2",
  });
});
