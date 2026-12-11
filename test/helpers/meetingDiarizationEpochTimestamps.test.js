const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

const mockSpeakerEmbeddings = {
  isAvailable: () => false,
  extractClusterCentroids: async () => new Map(),
  cosineSimilarity: (a, b) => {
    let dot = 0;
    for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
    return dot;
  },
};

// ipcHandlers and diarization.js reach for electron at load time; speaker
// embeddings stay off by default so the diarized path needs no ONNX worker.
Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath: () => os.tmpdir(),
        getAppPath: () => process.cwd(),
        getName: () => "test",
        getVersion: () => "0.0.0",
        isPackaged: false,
        on: () => {},
      },
      ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
      net: {},
      BrowserWindow: class BrowserWindow {
        static getAllWindows() {
          return [];
        }
      },
      screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
      systemPreferences: { getMediaAccessStatus: () => "granted" },
      session: { fromPartition: () => ({}) },
      shell: {},
      dialog: {},
      clipboard: {},
      nativeImage: {},
      globalShortcut: {},
      utilityProcess: {},
      MessageChannelMain: class {},
    };
  }
  if (parent?.filename === handlersModulePath && request === "./speakerEmbeddings") {
    return mockSpeakerEmbeddings;
  }
  return originalLoad.call(this, request, parent, isMain);
};

const IPCHandlers = require(handlersModulePath);
const DiarizationManager = require("../../src/helpers/diarization.js");
const { mergeSessionDiarization } = require("../../src/utils/diarizationCompletion.ts");
const { parseTranscriptSegments } = require("../../src/utils/parseTranscriptSegments.ts");
const { serializeTranscriptSegments } = require("../../src/utils/transcriptSpeakerState.ts");

test.after(() => {
  Module._load = originalLoad;
});

// #2781: a few mic rows were saved with epoch-ms timestamps and no speaker.
// Live segments carry Date.now() timestamps; main normalizes its copy to
// seconds, and the renderer merges main's result onto the transcript it
// persisted at stop.

const START_MS = 1792414000000;

// Runs main's real _startOrSkipDiarization and resolves with the payload it
// sends. `outcome` picks the diarized, skipped or failed path.
const runMainDiarization = (
  mainSegments,
  {
    retracted = [],
    outcome = "diarized",
    rawPcmPath = "/nonexistent/meeting.pcm",
    diarizedSource = "system",
    captureClock = null,
    diarizationSegments = [{ start: 0, end: 120, speaker: "speaker_00" }],
    liveSpeakerState = null,
    profileVoices = [],
    reconcileLiveSpeakerState = null,
    onMerge = null,
  } = {}
) =>
  new Promise((resolve) => {
    const diarizationManager = new DiarizationManager();
    diarizationManager.isAvailable = () => outcome !== "skipped";
    diarizationManager.convertRawPcmToWav = async () => {
      if (outcome === "failed") throw new Error("Raw PCM file is empty");
      // The diarized path reads the WAV's size for its duration.
      const wavPath = path.join(os.tmpdir(), `ow-epoch-test-${process.pid}-${Date.now()}.wav`);
      fs.writeFileSync(wavPath, Buffer.alloc(32000 * 120));
      return wavPath;
    };
    diarizationManager.diarize = async () => diarizationSegments;
    if (onMerge) {
      const merge = diarizationManager.mergeWithTranscript.bind(diarizationManager);
      diarizationManager.mergeWithTranscript = (rows, ...rest) => {
        onMerge(rows);
        return merge(rows, ...rest);
      };
    }

    const handlers = Object.create(IPCHandlers.prototype);
    Object.assign(handlers, {
      diarizationManager,
      speakerDiarizationEnabled: outcome !== "disabled",
      _diarizationSpeakerReservations: new Map(),
      // A count, as a note with attendees gives: these recordings have no
      // readable voices, and with no count that leaves one speaker.
      _resolveSpeakerCap: () => 2,
      _speakerProfileVoices: () => profileVoices,
      _reconcileLiveSpeakerState: reconcileLiveSpeakerState ?? (() => new Map()),
    });
    const win = {
      isDestroyed: () => false,
      webContents: { send: (_channel, payload) => resolve(payload) },
    };

    handlers._startOrSkipDiarization(
      "diar-1",
      rawPcmPath,
      START_MS,
      mainSegments,
      win,
      liveSpeakerState,
      null,
      1,
      diarizedSource,
      0,
      retracted,
      captureClock
    );
  });

// The renderer's meeting-diarization-complete listener, from the transcript it
// persisted at stop (serialized and read back from the note).
const runRendererCompletion = (live, payload, seed = []) => {
  assert.ok(payload.segments.length > 0, "the renderer ignores removedSegments without segments");
  const existing = parseTranscriptSegments(serializeTranscriptSegments([...seed, ...live]));
  return mergeSessionDiarization({
    existing,
    seedLength: seed.length,
    segments: payload.segments,
    removedSegments: payload.removedSegments,
  }).segments;
};

const stripIds = (segments) => segments.map(({ id: _id, ...segment }) => segment);
const rows = (segments) => segments.map((segment) => [segment.source, segment.text]);

test("an interrupted PCM copy closes and removes the partial WAV", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-pcm-copy-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const raw = path.join(dir, "meeting.pcm");
  fs.writeFileSync(raw, Buffer.alloc(48000));
  const create = fs.createWriteStream;
  let output;
  t.mock.method(fs, "createWriteStream", (file, options) => {
    output = create(file, options);
    output.once("open", (fd) => {
      fs.writeSync(fd, "RIFF");
      output.destroy(Object.assign(new Error("Disk full"), { code: "ENOSPC" }));
    });
    return output;
  });
  await assert.rejects(new DiarizationManager().convertRawPcmToWav(raw, 24000), { code: "ENOSPC" });
  assert.ok(output.closed);
  assert.equal(fs.existsSync(output.path), false);
  assert.equal(fs.statSync(raw).size, 48000);
});

test("disabled or unavailable diarization removes the recording and delivers the transcript", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-diarization-skip-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rawPcmPath = path.join(dir, "meeting.pcm");
  const segments = [{ source: "mic", text: "Good morning", timestamp: START_MS }];
  for (const outcome of ["disabled", "skipped"]) {
    fs.writeFileSync(rawPcmPath, "audio");
    const result = await runMainDiarization(segments, { outcome, rawPcmPath });
    assert.deepEqual(rows(result.segments), rows(segments));
    assert.equal(fs.existsSync(rawPcmPath), false);
  }
});

test("speaker matching uses wall time across gaps while stored audio stays compact", async () => {
  const { createMeetingCaptureClock } = require("../../src/helpers/meetingCaptureClock");
  const clock = createMeetingCaptureClock();
  clock.append(Buffer.alloc(48000), START_MS);
  clock.append(Buffer.alloc(48000 * 6), START_MS + 60000);
  const payload = await runMainDiarization(
    [
      { text: "After the pause.", source: "system", timestamp: START_MS + 60000 },
      { text: "Another voice.", source: "system", timestamp: START_MS + 64000 },
    ],
    {
      captureClock: clock,
      diarizationSegments: [
        { start: 1, end: 4, speaker: "speaker_00" },
        { start: 4, end: 7, speaker: "speaker_01" },
      ],
    }
  );
  assert.deepEqual(
    payload.segments.map(({ timestamp, speaker }) => [timestamp, speaker]),
    [
      [60, "speaker_0"],
      [64, "speaker_1"],
    ]
  );
});

const assertNoEpochTimestamps = (segments) => {
  for (const segment of segments) {
    assert.ok(
      segment.timestamp == null || segment.timestamp < 1e9,
      `segment "${segment.text}" (${segment.source}) kept epoch timestamp ${segment.timestamp}`
    );
  }
};

const echoed = "let's ship the pricing page on friday";
const liveWithEcho = [
  { id: "seg-1", source: "mic", text: "morning everyone", timestamp: START_MS + 2000 },
  { id: "seg-2", source: "system", text: echoed, timestamp: START_MS + 10000 },
  // Released after holdback with no live match, then confirmed as echo by the
  // post-session dedupe.
  {
    id: "seg-3",
    source: "mic",
    text: echoed,
    timestamp: START_MS + 11000,
    hasBleedEvidence: true,
  },
];

test("a bleed-flagged mic segment that duplicates system text never keeps its epoch timestamp", async () => {
  const payload = await runMainDiarization(stripIds(liveWithEcho));
  const merged = runRendererCompletion(liveWithEcho, payload);

  assertNoEpochTimestamps(merged);
  assert.deepEqual(rows(merged), [
    ["mic", "morning everyone"],
    ["system", echoed],
  ]);
  assert.ok(merged.every((segment) => segment.speaker));
});

const racing = "sounds good to me";
// During disconnect a system final retracted seg-2 in main; the retract event
// arrived after the renderer's stop and was ignored.
const liveWithLateRetract = [
  { id: "seg-1", source: "system", text: "any objections", timestamp: START_MS + 1000 },
  { id: "seg-2", source: "mic", text: racing, timestamp: START_MS + 4000 },
];
const mainAfterLateRetract = [
  { source: "system", text: "any objections", timestamp: START_MS + 1000 },
  { source: "system", text: racing, timestamp: START_MS + 4500 },
];
const lateRetracts = [{ source: "mic", text: racing, timestamp: START_MS + 4000 }];

test("a mic segment retracted after the renderer stopped listening is removed from the note", async () => {
  const payload = await runMainDiarization(mainAfterLateRetract, { retracted: lateRetracts });
  const merged = runRendererCompletion(liveWithLateRetract, payload);

  assertNoEpochTimestamps(merged);
  assert.deepEqual(rows(merged), [
    ["system", "any objections"],
    ["system", racing],
  ]);
});

for (const outcome of ["skipped", "failed"]) {
  test(`${outcome} diarization still drops echo duplicates and late retracts`, async () => {
    const echoPayload = await runMainDiarization(stripIds(liveWithEcho), { outcome });
    assert.deepEqual(rows(runRendererCompletion(liveWithEcho, echoPayload)), [
      ["mic", "morning everyone"],
      ["system", echoed],
    ]);

    const retractPayload = await runMainDiarization(mainAfterLateRetract, {
      retracted: lateRetracts,
      outcome,
    });
    assert.deepEqual(rows(runRendererCompletion(liveWithLateRetract, retractPayload)), [
      ["system", "any objections"],
      ["system", racing],
    ]);
  });
}

test("a resumed note's earlier rows are never removed, even with the same key", async () => {
  // An earlier session's row that happens to share the echo row's key.
  const seed = [{ id: "old-1", source: "mic", text: echoed, timestamp: START_MS + 11000 }];
  const payload = await runMainDiarization(stripIds(liveWithEcho));
  const merged = runRendererCompletion(liveWithEcho, payload, seed);

  assert.deepEqual(rows(merged), [
    ["mic", echoed],
    ["mic", "morning everyone"],
    ["system", echoed],
  ]);
  assert.equal(merged[0].timestamp, START_MS + 11000);
});

test("post-session mic dedupe only looks at system text within 6 seconds", () => {
  const manager = new DiarizationManager();
  const repeated = "can everyone see my screen";
  const system = { source: "system", text: repeated, timestamp: 30 };
  const nearEcho = { source: "mic", text: repeated, timestamp: 33, hasBleedEvidence: true };
  // Said again 10 minutes later: real speech, not an echo.
  const later = { source: "mic", text: repeated, timestamp: 630, hasBleedEvidence: true };

  const { kept, removed } = manager.splitMicEchoDuplicates([system, nearEcho, later]);

  assert.deepEqual(removed, [nearEcho]);
  assert.deepEqual(kept, [system, later]);
});

for (const source of ["system", "mic"]) {
  test(`a completion-timed ${source} row keeps its speaker after epoch normalization and persistence`, async () => {
    const live = [
      { source, text: "yes", timestamp: START_MS + 10000 },
      { source, text: "let's continue", timestamp: START_MS + 15000 },
    ];
    const diarizationSegments = [
      { start: 8, end: 10.8, speaker: "speaker_00" },
      { start: 12, end: 18, speaker: "speaker_01" },
    ];
    // A final-delivery stamp is not a speech start: preserve its previous
    // 10–15 s matching window instead of clipping it to the word estimate.
    const payload = await runMainDiarization(
      live.map((segment) => ({ ...segment, timestampIsSpeechStart: false })),
      { diarizedSource: source, diarizationSegments }
    );
    assert.deepEqual(
      payload.segments.map((segment) => [segment.timestamp, segment.speaker]),
      [
        [10, "speaker_1"],
        [15, "speaker_1"],
      ]
    );

    const speechStartPayload = await runMainDiarization(live, {
      diarizedSource: source,
      diarizationSegments,
    });
    assert.equal(speechStartPayload.segments[0].speaker, "speaker_0");

    const seed = [{ source, text: "earlier session", timestamp: 2, speaker: "speaker_4" }];
    const merged = runRendererCompletion(live, payload, seed);
    const saved = serializeTranscriptSegments(merged);
    const reloaded = parseTranscriptSegments(saved);
    assert.deepEqual(
      reloaded.map((segment) => [segment.text, segment.timestamp, segment.speaker]),
      [
        ["earlier session", 2, "speaker_4"],
        ["yes", 10, "speaker_1"],
        ["let's continue", 15, "speaker_1"],
      ]
    );
    assert.ok(merged.every((segment) => !("timestampIsSpeechStart" in segment)));
    assert.ok(reloaded.every((segment) => !("timestampIsSpeechStart" in segment)));
    assert.equal(saved.includes("timestampIsSpeechStart"), false);
  });
}

for (const outcome of ["diarized", "skipped", "failed"]) {
  test(`${outcome} diarization keeps timing metadata out of completion payloads`, async () => {
    const segments = [
      {
        source: "system",
        text: "a delivery-timed row",
        timestamp: START_MS + 1000,
        timestampIsSpeechStart: false,
      },
      {
        source: "system",
        text: "a speech-start row",
        timestamp: START_MS + 5000,
        timestampIsSpeechStart: true,
      },
    ];
    const retracted = [
      {
        source: "mic",
        text: "retracted echo",
        timestamp: START_MS + 1000,
        timestampIsSpeechStart: false,
      },
    ];
    const payload = await runMainDiarization(segments, { outcome, retracted });

    assert.equal(payload.segments.length, 2);
    assert.equal(payload.removedSegments.length, 1);
    for (const segment of [...payload.segments, ...payload.removedSegments]) {
      assert.equal("timestampIsSpeechStart" in segment, false);
    }
    assert.deepEqual(
      segments.map((segment) => segment.timestampIsSpeechStart),
      [false, true],
      "building the public payload must not mutate the captured timing metadata"
    );
  });
}

test("an epoch end time is normalized with its start, and never sent", async () => {
  const payload = await runMainDiarization(
    [
      {
        source: "system",
        text: "a ranged row",
        timestamp: START_MS + 200,
        endTimestamp: START_MS + 4800,
        speaker: "speaker_0",
      },
    ],
    { outcome: "skipped" }
  );

  const [segment] = payload.segments;
  assert.equal(segment.speaker, "speaker_0");
  assert.equal("endTimestamp" in segment, false);
});

test("the merge receives a ranged row's end in seconds", async () => {
  let mergedRows = null;
  await runMainDiarization(
    [
      {
        source: "system",
        text: "a ranged row",
        timestamp: START_MS + 200,
        endTimestamp: START_MS + 4800,
      },
    ],
    { onMerge: (rows) => (mergedRows = rows) }
  );

  assert.deepEqual([mergedRows[0].timestamp, mergedRows[0].endTimestamp], [0.2, 4.8]);
});

test("epoch sentenceTimings normalize to seconds for turn splitting and are stripped from payloads", async () => {
  const text = "Alpha one two. Bravo one two. Delta one two. Gamma one two.";
  const firstEnd = "Alpha one two.".length;
  const row = {
    source: "system",
    text,
    timestamp: START_MS,
    endTimestamp: START_MS + 20_000,
    sentenceTimings: [{ charEnd: firstEnd, atMs: START_MS + 15_000 }],
  };

  const payload = await runMainDiarization([row], {
    diarizationSegments: [
      { start: 0, end: 15, speaker: "speaker_00" },
      { start: 15, end: 20, speaker: "speaker_01" },
    ],
  });

  // With atMs normalized to 15 s, only sentence 1 lands on speaker_0 (proportional would take 3).
  assert.deepEqual(
    payload.segments.map((seg) => [seg.speaker, seg.text]),
    [
      ["speaker_0", "Alpha one two."],
      ["speaker_1", "Bravo one two. Delta one two. Gamma one two."],
    ]
  );
  for (const seg of payload.segments) {
    assert.equal("sentenceTimings" in seg, false);
  }

  const skipped = await runMainDiarization([row], { outcome: "skipped" });
  assert.equal("sentenceTimings" in skipped.segments[0], false);
});

test("split parts clear live names under offline voices so reconciliation and profile matching name each speaker", async (t) => {
  const aliceVec = new Float32Array([1, 0]);
  const bobVec = new Float32Array([0, 1]);
  const origIsAvailable = mockSpeakerEmbeddings.isAvailable;
  const origExtract = mockSpeakerEmbeddings.extractClusterCentroids;
  mockSpeakerEmbeddings.isAvailable = () => true;
  mockSpeakerEmbeddings.extractClusterCentroids = async () =>
    new Map([
      ["speaker_00", aliceVec],
      ["speaker_01", bobVec],
    ]);
  t.after(() => {
    mockSpeakerEmbeddings.isAvailable = origIsAvailable;
    mockSpeakerEmbeddings.extractClusterCentroids = origExtract;
  });

  // 2 live speakers (Alice named live, Bob unnamed) + 2 offline voices => liveSpeakersSplit is false.
  // A 20 s turn labeled live "Alice" has Alice for 8 s and Bob for 12 s (longer).
  const text = "Alice speaks first here. Bob replies with a much longer explanation right after.";
  const payload = await runMainDiarization(
    [
      {
        source: "system",
        text,
        timestamp: START_MS,
        endTimestamp: START_MS + 20_000,
        speaker: "speaker_0",
        speakerName: "Alice",
        suggestedName: "Stale",
        suggestedProfileId: 99,
      },
    ],
    {
      diarizationSegments: [
        { start: 0, end: 8, speaker: "speaker_00" },
        { start: 8, end: 20, speaker: "speaker_01" },
      ],
      liveSpeakerState: {
        speaker_0: { displayName: "Alice", embedding: Array.from(aliceVec) },
        speaker_1: { displayName: null, embedding: Array.from(bobVec) },
      },
      profileVoices: [{ profile: { id: 42, display_name: "Bob" }, voice: bobVec }],
      reconcileLiveSpeakerState(liveState, embMap, segments) {
        return IPCHandlers.prototype._reconcileLiveSpeakerState.call(
          this,
          liveState,
          embMap,
          segments
        );
      },
    }
  );

  assert.deepEqual(
    payload.segments.map((seg) => ({
      speaker: seg.speaker,
      speakerName: seg.speakerName,
      suggestedName: seg.suggestedName,
      suggestedProfileId: seg.suggestedProfileId,
    })),
    [
      {
        speaker: "speaker_0",
        speakerName: "Alice",
        suggestedName: null,
        suggestedProfileId: null,
      },
      {
        speaker: "speaker_1",
        speakerName: "Bob",
        suggestedName: null,
        suggestedProfileId: null,
      },
    ]
  );
});
