const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// mergeWithTranscript is pure, but diarization.js pulls in helpers that reach
// for electron at load time. Stub the pieces they touch so the merge rules can
// be exercised outside Electron.
require.cache[require.resolve("electron")] = {
  exports: {
    app: {
      getPath: () => "/tmp",
      getAppPath: () => process.cwd(),
      isPackaged: false,
    },
    net: {},
  },
};

const DiarizationManager = require("../../src/helpers/diarization.js");
const DeepgramStreaming = require("../../src/helpers/deepgramStreaming.js");
const {
  MAX_FRESH_CHUNK_MS,
  bufferEntriesDurationMs,
  localBufferEntry,
  describeLocalChunk,
} = require("../../src/helpers/meetingLocalChunk.js");
const { isSystemEchoCandidate } = require("../../src/helpers/meetingMicHoldback");
const {
  fragmentFilterLanguages,
  createMeetingHallucinationGuard,
} = require("../../src/helpers/meetingFragmentFilter");
const {
  pickSpeakerForRange,
  pickIdentificationForPoint,
} = require("../../src/helpers/speakerRangeMatch");
const { applyConfirmedSpeaker } = require("../../src/helpers/speakerAssignmentPolicy");

const systemSegment = (timestamp, text) => ({ source: "system", timestamp, text });
const micSegment = (timestamp, text) => ({ source: "mic", timestamp, text });

test("a segment between clusters takes the nearest cluster within 5 s, not the first", () => {
  const manager = new DiarizationManager();

  // Midpoint 51.25s: 46.25s past speaker_0, 2.75s before speaker_1 (within 5 s cap).
  const merged = manager.mergeWithTranscript(
    [systemSegment(50, "so where did we land on pricing")],
    [
      { start: 0, end: 5, speaker: "speaker_0" },
      { start: 54, end: 64, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("a silent-gap segment more than 5 s from every cluster stays unlabeled instead of snapping", () => {
  const manager = new DiarizationManager();

  // Midpoint 51.25s: 46.25s past speaker_0, 8.75s before speaker_1 (both > 5 s).
  const merged = manager.mergeWithTranscript(
    [systemSegment(50, "so where did we land on pricing")],
    [
      { start: 0, end: 5, speaker: "speaker_0" },
      { start: 60, end: 70, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, null);
  assert.equal(merged[0].speakerName, null);
  assert.equal(merged[0].speakerStatus, null);
  assert.equal(merged[0].speakerIsPlaceholder, false);
});

test("a row followed by a pause keeps its own speaker, not the busier one after it", () => {
  const manager = new DiarizationManager();

  // Five words take about 2 s; the next row only arrives at 30 s.
  const merged = manager.mergeWithTranscript(
    [systemSegment(10, "yes I agree with that"), systemSegment(30, "so as I was saying")],
    [
      { start: 10, end: 12.5, speaker: "speaker_0" },
      { start: 12.5, end: 34, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_0");
  assert.equal(merged[1].speaker, "speaker_1");
});

test("a row written without spaces is measured by its words", () => {
  const manager = new DiarizationManager();

  // About 11 words, so about 4 s of speech, not a single space-separated word.
  const merged = manager.mergeWithTranscript(
    [systemSegment(10, "我们下周三下午再来讨论这个预算问题吧"), systemSegment(30, "好的")],
    [
      { start: 8, end: 10.8, speaker: "speaker_0" },
      { start: 10.8, end: 14.5, speaker: "speaker_1" },
      { start: 14.5, end: 30, speaker: "speaker_2" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("a last row stamped just before the recording starts still covers its words", () => {
  const manager = new DiarizationManager();

  // Ten words take about 4 s and reach well into speaker_1; a fixed 2.5 s
  // window would end at 2 s and pick speaker_0.
  const merged = manager.mergeWithTranscript(
    [systemSegment(-0.5, "hello there everyone how are you all doing this morning")],
    [
      { start: -2, end: 1, speaker: "speaker_0" },
      { start: 1, end: 4, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("a segment past the last cluster belongs to that cluster only within 5 s", () => {
  const manager = new DiarizationManager();
  const clusters = [
    { start: 0, end: 5, speaker: "speaker_0" },
    { start: 60, end: 70, speaker: "speaker_1" },
  ];

  const near = manager.mergeWithTranscript(
    [systemSegment(71, "one last thing before we wrap")],
    clusters
  );
  assert.equal(near[0].speaker, "speaker_1");

  const far = manager.mergeWithTranscript(
    [systemSegment(100, "one last thing before we wrap")],
    clusters
  );
  assert.equal(far[0].speaker, null);
});

test("the largest overlapping cluster still wins over the nearest one", () => {
  const manager = new DiarizationManager();

  // The segment spans 50s–52.5s. speaker_0 overlaps 0.5s and starts exactly at
  // the segment, so it is both the first cluster and a zero-distance match;
  // speaker_1 overlaps 2s and must win on overlap.
  const merged = manager.mergeWithTranscript(
    [systemSegment(50, "that matches what I saw")],
    [
      { start: 50, end: 50.5, speaker: "speaker_0" },
      { start: 50.5, end: 53, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("mic segments stay owned by you and survive an empty diarization run", () => {
  const manager = new DiarizationManager();

  const withClusters = manager.mergeWithTranscript(
    [{ source: "mic", timestamp: 1, text: "morning" }],
    [{ start: 0, end: 5, speaker: "speaker_0" }]
  );
  assert.equal(withClusters[0].speaker, "you");

  const withoutClusters = manager.mergeWithTranscript([systemSegment(1, "morning")], []);
  assert.equal(withoutClusters[0].speaker, undefined);
});

test("mic segments stay owned by you under an explicit system diarizedSource", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [micSegment(1, "morning")],
    [{ start: 0, end: 5, speaker: "speaker_0" }],
    { diarizedSource: "system" }
  );

  assert.equal(merged[0].speaker, "you");
});

test("mic mode assigns mic segments to clusters by overlap and nearest distance", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [
      micSegment(1, "so what did everyone think of the draft"),
      // Midpoint 51.25s: 46.25s past speaker_00, 2.75s before speaker_01.
      micSegment(50, "honestly the second section needs work"),
    ],
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 54, end: 64, speaker: "speaker_01" },
    ],
    { diarizedSource: "mic" }
  );

  assert.equal(merged[0].speaker, "speaker_0");
  assert.equal(merged[1].speaker, "speaker_1");
});

test("mic mode with a single cluster keeps the mic track as you", () => {
  // A call where the remote party never speaks audibly diarizes the mic track;
  // its lone cluster is the user, not a stranger named speaker_0.
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [micSegment(1, "hello can you hear me"), micSegment(30, "okay I will follow up by email")],
    [{ start: 0, end: 40, speaker: "speaker_00" }],
    { diarizedSource: "mic" }
  );

  assert.equal(merged[0].speaker, "you");
  assert.equal(merged[1].speaker, "you");
});

test("mic mode leaves system segments unlabeled", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [systemSegment(1, "notification ding"), micSegment(2, "as I was saying")],
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 10, end: 20, speaker: "speaker_01" },
    ],
    { diarizedSource: "mic" }
  );

  assert.equal(merged[0].speaker, undefined);
  assert.equal(merged[1].speaker, "speaker_0");
});

test("mic mode still dedupes bleed-flagged mic echoes of system text first", () => {
  const manager = new DiarizationManager();

  const { kept } = manager.splitMicEchoDuplicates([
    systemSegment(10, "the quarterly revenue forecast slipped again"),
    {
      ...micSegment(10.5, "the quarterly revenue forecast slipped again"),
      likelyRenderBleed: true,
    },
  ]);
  const merged = manager.mergeWithTranscript(
    kept,
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 10, end: 20, speaker: "speaker_01" },
    ],
    { diarizedSource: "mic" }
  );

  assert.equal(merged.length, 1);
  assert.equal(merged[0].source, "system");
});

test("a resumed session's clusters are numbered from its speaker index base", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [systemSegment(1, "picking this back up"), systemSegment(11, "sounds good")],
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 10, end: 15, speaker: "speaker_01" },
    ],
    { speakerIndexBase: 3 }
  );

  assert.deepEqual(
    merged.map((segment) => segment.speaker),
    ["speaker_3", "speaker_4"]
  );
});

const MEETING_START_MS = 1800000000000;
const ipcSource = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
const meetingSection = (startMarker, endMarker) => {
  const start = ipcSource.indexOf(startMarker);
  const end = ipcSource.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `${startMarker} not found in ipcHandlers.js`);
  return ipcSource.slice(start, end);
};

// Run the real producer, final sender and storage closure. Only inference,
// audio conversion and holdback timers are replaced; held emitters stay real.
function meetingRowsHarness({ holdMic = false } = {}) {
  const segments = [];
  const sent = [];
  const pending = [];
  let now = MEETING_START_MS;
  let decodedText = "";
  const win = {
    isDestroyed: () => false,
    webContents: { send: (channel, payload) => sent.push({ channel, payload }) },
  };
  const context = {
    Buffer,
    DeepgramStreaming,
    Date: { now: () => now },
    meetingDiarizationSegments: segments,
    meetingLiveIdentifications: [],
    pickSpeakerForRange,
    pickIdentificationForPoint,
    applyConfirmedSpeaker,
    meetingLocalTranscript: "",
    meetingLocalMode: false,
    meetingLocalBuffers: { mic: [], system: [] },
    meetingLocalWin: win,
    meetingLocalProvider: "nvidia",
    meetingLocalModel: "parakeet",
    meetingLocalLanguage: "en",
    meetingConnectionOptions: { language: "en" },
    fragmentFilterLanguages,
    _meetingHallucinationGuard: createMeetingHallucinationGuard({ languages: ["en"] }),
    LOCAL_MEETING_CHUNK_INTERVAL_MS: 5000,
    LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS: 6000,
    STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS: 3000,
    _audioFeaturePolicy: { activeFailure: () => null },
    parakeetManager: {
      transcribeLocalParakeet: async () => ({ success: true, text: decodedText }),
    },
    MAX_FRESH_CHUNK_MS,
    bufferEntriesDurationMs,
    describeLocalChunk,
    downsample24kTo16k: (buffer) => buffer,
    pcm16ToWav: (buffer) => buffer,
    computeChunkStats: () => ({ rms: 0.2, peak: 0.5, sampleCount: 80000 }),
    resolveMicChunkAction: () => ({ action: "send" }),
    isSherpaLocalProvider: () => true,
    isLocalModelPolicyRefusal: () => false,
    assertMeetingAllowed() {},
    debugLogger: { debug() {}, error() {} },
    isSystemEchoCandidate,
    shouldSuppressMicTranscriptSegment: () => ({ suppress: false }),
    shouldSkipDuplicateMicSegment: () => false,
    hasRiskyMicDuplicateProfile: () => holdMic,
    queuePendingMicFinal: (entry) => pending.push(entry),
    removePendingMicFinalsFor: () => [],
    removeRacingMicEntriesFor: () => [],
  };
  vm.createContext(context);
  vm.runInContext(
    `
    ${meetingSection("const appendMeetingLocalTranscript =", "function flushPendingMicFinals(")}
    ${meetingSection("const transcribeLocalMeetingChunk =", "const transcribeAllLocalBuffers =")}
    ${meetingSection("const attachMeetingStreamingHandlers =", "const resetMeetingReconnectAudio =")}
    globalThis.transcribeLocal = transcribeLocalMeetingChunk;
    globalThis.attachStreaming = attachMeetingStreamingHandlers;
    `,
    context
  );
  return {
    segments,
    sent,
    transcribe: async (source, text, seconds) => {
      context.meetingLocalMode = true;
      now = MEETING_START_MS + seconds * 1000;
      decodedText = text;
      // Batches are consecutive 5 s spans and a decode finishes a little after its
      // batch ends, so the batch that `seconds` completes is the one before it.
      const batchStartSeconds = (Math.floor(seconds / 5) - 1) * 5;
      context.meetingLocalBuffers[source] = [
        localBufferEntry(Buffer.alloc(24000 * 2 * 5), {
          capturedAt: MEETING_START_MS + batchStartSeconds * 1000,
        }),
      ];
      await context.transcribeLocal(source);
    },
    attach: (streaming, source) => context.attachStreaming(streaming, win, source),
    release: () => {
      now = MEETING_START_MS + 20000;
      for (const entry of pending.splice(0)) entry.emit(entry);
    },
  };
}

const normalizedMeetingRows = (segments) =>
  segments.map((segment) => ({
    ...segment,
    timestamp: (segment.timestamp - MEETING_START_MS) / 1000,
    ...(segment.endTimestamp === undefined
      ? {}
      : { endTimestamp: (segment.endTimestamp - MEETING_START_MS) / 1000 }),
  }));
const rowContents = (segments) =>
  segments.map(({ text, source, timestamp, endTimestamp }) => ({
    text,
    source,
    timestamp,
    ...(endTimestamp === undefined ? {} : { endTimestamp }),
  }));

for (const source of ["system", "mic"]) {
  const held = source === "mic";
  test(`local ${held ? "held mic" : "system"} rows keep the speaker from their own audio`, async () => {
    const harness = meetingRowsHarness({ holdMic: held });
    await harness.transcribe(source, "Good morning.", 5.1);
    await harness.transcribe(source, "Morning. Shall we discuss the budget today?", 10.1);
    if (held) assert.equal(harness.segments.length, 0);
    harness.release();

    const expectedRows = [
      { source, timestamp: 0, endTimestamp: 5, text: "Good morning." },
      {
        source,
        timestamp: 5,
        endTimestamp: 10,
        text: "Morning. Shall we discuss the budget today?",
      },
    ];
    const rows = normalizedMeetingRows(harness.segments);
    assert.deepEqual(rowContents(rows), expectedRows);
    const sentFinals = harness.sent.filter(({ payload }) => payload.type === "final");
    assert.deepEqual(
      rowContents(normalizedMeetingRows(sentFinals.map(({ payload }) => payload))),
      expectedRows
    );

    // Rows carry their audio's range, not their decode time. The reply's audio
    // [5, 10] overlaps speaker_0 for 3.8 s and speaker_1 for 1.2 s.
    const merged = new DiarizationManager().mergeWithTranscript(
      rows,
      [
        { start: 4, end: 5, speaker: "speaker_0" },
        { start: 5, end: 6.2, speaker: "speaker_1" },
        { start: 6.2, end: 10, speaker: "speaker_0" },
      ],
      { diarizedSource: source }
    );
    assert.deepEqual(rowContents(merged), expectedRows);
    assert.deepEqual(
      merged.map((segment) => segment.speaker),
      ["speaker_0", "speaker_0"]
    );
  });

  test(`Deepgram ${held ? "held mic" : "system"} rows retain speech after leading silence`, () => {
    const harness = meetingRowsHarness({ holdMic: held });
    const streaming = new DeepgramStreaming();
    streaming.sessionStartedAt = MEETING_START_MS;
    harness.attach(streaming, source);
    streaming.handleMessage(
      JSON.stringify({
        type: "Results",
        start: 10,
        duration: 4.6,
        is_final: true,
        speech_final: true,
        channel: {
          alternatives: [{ transcript: "Yes.", words: [{ word: "yes", start: 14, end: 14.5 }] }],
        },
      })
    );
    streaming.handleMessage(
      JSON.stringify({
        type: "Results",
        start: 14.6,
        duration: 3.4,
        is_final: true,
        speech_final: true,
        channel: {
          alternatives: [
            {
              transcript: "Let us get started.",
              words: [
                { word: "let", start: 15, end: 15.2 },
                { word: "us", start: 15.3, end: 15.5 },
                { word: "get", start: 15.6, end: 16 },
                { word: "started", start: 16.1, end: 17 },
              ],
            },
          ],
        },
      })
    );
    if (held) assert.equal(harness.segments.length, 0);
    harness.release();

    const expectedRows = [
      { source, timestamp: 10, text: "Yes." },
      { source, timestamp: 14.6, text: "Let us get started." },
    ];
    const rows = normalizedMeetingRows(harness.segments);
    assert.deepEqual(rowContents(rows), expectedRows);
    const sentFinals = harness.sent.filter(({ payload }) => payload.type === "final");
    assert.deepEqual(
      rowContents(normalizedMeetingRows(sentFinals.map(({ payload }) => payload))),
      expectedRows
    );
    const merged = new DiarizationManager().mergeWithTranscript(
      rows,
      [
        { start: 7, end: 10, speaker: "speaker_0" },
        { start: 14, end: 14.5, speaker: "speaker_1" },
        { start: 15, end: 18, speaker: "speaker_2" },
      ],
      { diarizedSource: source }
    );
    assert.deepEqual(rowContents(merged), expectedRows);
    assert.deepEqual(
      merged.map((segment) => segment.speaker),
      ["speaker_1", "speaker_2"]
    );
  });
}

test("speech-start streaming rows still exclude a later speaker during a pause", () => {
  const harness = meetingRowsHarness();
  const streaming = { completedSegments: [] };
  harness.attach(streaming, "system");
  for (const [seconds, text] of [
    [10, "yes I agree with that"],
    [30, "so as I was saying"],
  ]) {
    streaming.completedSegments.push(text);
    streaming.onFinalTranscript(
      streaming.completedSegments.join(" "),
      MEETING_START_MS + seconds * 1000
    );
  }
  const rows = normalizedMeetingRows(harness.segments);
  assert.deepEqual(rowContents(rows), [
    systemSegment(10, "yes I agree with that"),
    systemSegment(30, "so as I was saying"),
  ]);
  const merged = new DiarizationManager().mergeWithTranscript(rows, [
    { start: 10, end: 12.5, speaker: "speaker_0" },
    { start: 12.5, end: 34, speaker: "speaker_1" },
  ]);
  assert.deepEqual(
    merged.map((segment) => segment.speaker),
    ["speaker_0", "speaker_1"]
  );
});

const rangedDiarization = [
  { speaker: "speaker_00", start: 0, end: 5 },
  { speaker: "speaker_01", start: 5, end: 10 },
];

test("a ranged row takes the speaker of its own audio", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [
      { text: "first", source: "system", timestamp: 0.2, endTimestamp: 4.8 },
      { text: "second", source: "system", timestamp: 5.1, endTimestamp: 9.7 },
    ],
    rangedDiarization
  );

  assert.deepEqual(
    merged.map((row) => row.speaker),
    ["speaker_0", "speaker_1"]
  );
});

test("a ranged row spanning two speakers takes the one covering more of it", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [{ text: "long", source: "system", timestamp: 3, endTimestamp: 9 }],
    rangedDiarization
  );

  assert.equal(merged[0].speaker, "speaker_1");
});

test("fragmented segments from one speaker sum their overlap against an utterance", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [{ text: "split across pause", source: "system", timestamp: 0, endTimestamp: 6 }],
    [
      { speaker: "speaker_00", start: 0, end: 1.8 },
      { speaker: "speaker_01", start: 1.8, end: 4.1 },
      { speaker: "speaker_00", start: 4.1, end: 6.0 },
    ]
  );

  // speaker_00 covers 1.8 + 1.9 = 3.7 s vs speaker_01's 2.3 s.
  assert.equal(merged[0].speaker, "speaker_0");
});

test("beyond nearest-speaker cap explicitly nulls stale live speaker fields", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [
      {
        source: "system",
        timestamp: 50,
        text: "stale live row far from clusters",
        speaker: "speaker_0",
        speakerName: "Alice",
        speakerStatus: "provisional",
        speakerIsPlaceholder: true,
        suggestedName: "Alice",
        suggestedProfileId: 7,
      },
    ],
    [
      { start: 0, end: 5, speaker: "speaker_0" },
      { start: 65, end: 75, speaker: "speaker_1" },
    ]
  );

  assert.equal(merged[0].speaker, null);
  assert.equal(merged[0].speakerName, null);
  assert.equal(merged[0].speakerStatus, null);
  assert.equal(merged[0].speakerIsPlaceholder, false);
  assert.equal(merged[0].suggestedName, null);
  assert.equal(merged[0].suggestedProfileId, null);
});

test("pre-toggle segments ending at or before t=0 do not snap to the first diarized cluster", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [
      {
        source: "system",
        timestamp: -4,
        endTimestamp: -1,
        text: "spoken before diarization started",
        speaker: "speaker_0",
        speakerName: "Stale",
        speakerStatus: "provisional",
        speakerIsPlaceholder: true,
      },
      {
        source: "system",
        timestamp: -1,
        endTimestamp: 0,
        text: "ended right at t=0",
      },
      {
        source: "system",
        timestamp: 0.5,
        endTimestamp: 3.5,
        text: "spoken after diarization started",
      },
    ],
    [{ start: 0, end: 5, speaker: "speaker_00" }]
  );

  assert.equal(merged[0].speaker, null);
  assert.equal(merged[0].speakerName, null);
  assert.equal(merged[0].speakerStatus, null);
  assert.equal(merged[0].speakerIsPlaceholder, false);
  assert.equal(merged[1].speaker, null);
  assert.equal(merged[2].speaker, "speaker_0");
});

test("capSpeakerClustersByVoice skips centroid blending for low-similarity forced folds and blends high-similarity folds", () => {
  const { capSpeakerClustersByVoice } = require("../../src/helpers/diarizationPolicy");
  const dot = (a, b) => a.reduce((sum, value, i) => sum + value * b[i], 0);
  const segments = [
    { start: 0, end: 10, speaker: "speaker_0" },
    { start: 10, end: 18, speaker: "speaker_1" },
    { start: 18, end: 24, speaker: "speaker_2" },
  ];

  // Dissimilar extra cluster (bestSimilarity = 0.2 < 0.45): relabels without poisoning target centroid.
  const lowSimCentroids = new Map([
    ["speaker_0", [1, 0, 0]],
    ["speaker_1", [0, 1, 0]],
    ["speaker_2", [0.1, 0.2, 0.9746794]],
  ]);
  const lowCapped = capSpeakerClustersByVoice(segments, 2, lowSimCentroids, dot);
  assert.equal(lowCapped[2].speaker, "speaker_1");
  assert.equal(lowSimCentroids.has("speaker_2"), false);
  assert.deepEqual(lowSimCentroids.get("speaker_1"), [0, 1, 0]);

  // High-similarity extra cluster (bestSimilarity = 0.8 >= 0.45): blends and L2-normalizes target centroid.
  const highSimCentroids = new Map([
    ["speaker_0", [1, 0, 0]],
    ["speaker_1", [0, 1, 0]],
    ["speaker_2", [0.6, 0.8, 0]],
  ]);
  const highCapped = capSpeakerClustersByVoice(segments, 2, highSimCentroids, dot);
  assert.equal(highCapped[2].speaker, "speaker_1");
  assert.equal(highSimCentroids.has("speaker_2"), false);
  const blended = highSimCentroids.get("speaker_1");
  assert.ok(blended[0] > 0 && blended[1] > 0.9);
  const norm = Math.sqrt(blended.reduce((sum, v) => sum + v * v, 0));
  assert.ok(Math.abs(norm - 1) < 1e-6);
});

test("R2-M6: mergeWithTranscript preserves already-locked segments beyond nearest-speaker cap and before t=0", () => {
  const manager = new DiarizationManager();
  const merged = manager.mergeWithTranscript(
    [
      {
        source: "system",
        timestamp: -3,
        endTimestamp: -1,
        text: "locked pre-toggle segment",
        speaker: "speaker_0",
        speakerName: "Alice",
        speakerStatus: "locked",
        speakerLocked: true,
        speakerLockSource: "user",
      },
      {
        source: "system",
        timestamp: 50,
        text: "locked far-gap segment",
        speaker: "speaker_1",
        speakerName: "Bob",
        speakerStatus: "locked",
        speakerLocked: true,
        speakerLockSource: "user",
      },
    ],
    [{ start: 0, end: 5, speaker: "speaker_0" }]
  );

  assert.equal(merged[0].speaker, "speaker_0");
  assert.equal(merged[0].speakerName, "Alice");
  assert.equal(merged[0].speakerStatus, "locked");
  assert.equal(merged[0].speakerLocked, true);

  assert.equal(merged[1].speaker, "speaker_1");
  assert.equal(merged[1].speakerName, "Bob");
  assert.equal(merged[1].speakerStatus, "locked");
  assert.equal(merged[1].speakerLocked, true);
});

const SHARED_TURN = "Alpha one two. Bravo one two. Delta one two. Gamma one two.";

test("a row with its own speech range that two speakers share becomes a row per speaker", () => {
  const manager = new DiarizationManager();

  const merged = manager.mergeWithTranscript(
    [
      { id: "segment-0", source: "system", timestamp: 0, endTimestamp: 20, text: SHARED_TURN },
      { id: "segment-1", source: "system", timestamp: 21, endTimestamp: 23, text: "Next row." },
    ],
    [
      { start: 0, end: 10, speaker: "speaker_00" },
      { start: 10, end: 23, speaker: "speaker_01" },
    ]
  );

  assert.deepEqual(
    merged.map((row) => [row.text, row.speaker]),
    [
      ["Alpha one two. Bravo one two.", "speaker_0"],
      ["Delta one two. Gamma one two.", "speaker_1"],
      ["Next row.", "speaker_1"],
    ]
  );
});

// Deepgram rows carry no end or speech onset, and their time is rounded while
// the capture's isn't, so a first row can read as starting just before the audio.
test("a first row rounded to just before the audio keeps its speaker", () => {
  const manager = new DiarizationManager();
  const speakersFrom = (startSec, options) =>
    manager
      .mergeWithTranscript(
        [startSec - 0.0003, startSec + 5].map((timestamp) => ({
          ...systemSegment(timestamp, "A row."),
          timestampIsSpeechStart: false,
        })),
        [{ start: startSec, end: startSec + 9, speaker: "speaker_00" }],
        options
      )
      .map((row) => row.speaker);

  assert.deepEqual(speakersFrom(0), ["speaker_0", "speaker_0"]);
  assert.deepEqual(speakersFrom(12, { diarizationStartSec: 12 }), ["speaker_0", "speaker_0"]);
});

test("a row without its own speech range is never split", () => {
  const manager = new DiarizationManager();
  const laterSpeakers = [
    { start: 0, end: 10, speaker: "speaker_00" },
    { start: 11, end: 20, speaker: "speaker_01" },
    { start: 21, end: 30, speaker: "speaker_02" },
  ];

  // Stamped when it finished: its window runs to the next row, over audio
  // spoken after it, so the speakers heard there say nothing about its sentences.
  const completionTimed = manager.mergeWithTranscript(
    [
      { source: "system", timestamp: 10, timestampIsSpeechStart: false, text: SHARED_TURN },
      { source: "system", timestamp: 30, timestampIsSpeechStart: false, text: "Later row." },
    ],
    laterSpeakers
  );
  assert.equal(completionTimed.length, 2);
  assert.equal(completionTimed[0].text, SHARED_TURN);

  // Stamped at its onset only: its end is an estimate from the word count.
  const onsetTimed = manager.mergeWithTranscript(
    [{ source: "system", timestamp: 0, text: `${SHARED_TURN} ${SHARED_TURN} ${SHARED_TURN}` }],
    laterSpeakers
  );
  assert.equal(onsetTimed.length, 1);
});

test("streaming finals store sentenceTimings only for unmodified text, update on replaceText, and omit them from renderer events", () => {
  const harness = meetingRowsHarness();
  const streaming = { completedSegments: ["Alpha one. Bravo two."] };
  harness.attach(streaming, "system");

  const timings = [{ charEnd: 10, atMs: MEETING_START_MS + 4000 }];
  streaming.onFinalTranscript("Alpha one. Bravo two.", MEETING_START_MS, MEETING_START_MS + 10000, {
    sentenceTimings: timings,
  });
  assert.deepEqual(harness.segments[0].sentenceTimings, timings);
  const finalEvent = harness.sent.find((e) => e.payload?.type === "final")?.payload;
  assert.ok(finalEvent, "final renderer event sent");
  assert.equal(
    "sentenceTimings" in finalEvent,
    false,
    "renderer final event never carries internal sentenceTimings"
  );

  // replaceText without sentenceTimings clears stale offsets on the stored segment.
  streaming.completedSegments.push("Alpha one, bravo two.");
  streaming.onFinalTranscript("Alpha one, bravo two.", MEETING_START_MS, MEETING_START_MS + 10000, {
    replaceText: "Alpha one. Bravo two.",
  });
  assert.equal(harness.segments[0].text, "Alpha one, bravo two.");
  assert.equal(harness.segments[0].sentenceTimings, undefined);
});
