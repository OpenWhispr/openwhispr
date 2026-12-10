const test = require("node:test");
const assert = require("node:assert/strict");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const {
  splitIntoSentenceSpans,
  estimateSentenceTimeRanges,
  splitMultiSpeakerTurn,
} = require("../../src/helpers/diarizationTurnSplit");

test("splitIntoSentenceSpans handles abbreviations, initials, CJK, Arabic, and quotes", () => {
  const spans = splitIntoSentenceSpans(
    'Dr. Smith met J. Doe at 3.5 miles. "Are you sure?" Yes, e.g. yesterday! '
  );
  assert.deepEqual(
    spans.map((s) => s.text),
    ["Dr. Smith met J. Doe at 3.5 miles.", '"Are you sure?"', "Yes, e.g. yesterday!"]
  );

  const cjk = splitIntoSentenceSpans("今日は晴れています。明日も晴れるでしょうか？そうですね！");
  assert.deepEqual(
    cjk.map((s) => s.text),
    ["今日は晴れています。", "明日も晴れるでしょうか？", "そうですね！"]
  );

  const ar = splitIntoSentenceSpans("هل أنت متأكد؟ نعم بالتأكيد.");
  assert.deepEqual(
    ar.map((s) => s.text),
    ["هل أنت متأكد؟", "نعم بالتأكيد."]
  );
});

test("splitMultiSpeakerTurn splits a rapid multi-speaker banter block using diarization spans and streaming sentence anchors", () => {
  const text =
    "Mesoamerica is much more advanced than the rest of North America. Larger in scale than the pyramids in Egypt, some of them. Yeah, absolutely, and the cities do not even compare.";
  const spans = splitIntoSentenceSpans(text);
  assert.equal(spans.length, 3);

  // Sentence 1 spoken during 10..20s (speaker_00), sentence 2 during 20..25s (speaker_01),
  // sentence 3 during 25..34s (speaker_00).
  const segment = {
    id: "segment-4",
    text,
    source: "system",
    timestamp: 10,
    endTimestamp: 34,
    sentenceTimings: [
      { charEnd: spans[0].end, at: 20 },
      { charEnd: spans[1].end, at: 25 },
    ],
  };
  const diarizationSegments = [
    { start: 10, end: 20, speaker: "speaker_00" },
    { start: 20.1, end: 25, speaker: "speaker_01" },
    { start: 25.1, end: 34, speaker: "speaker_00" },
  ];
  const speakerMap = new Map([
    ["speaker_00", "speaker_0"],
    ["speaker_01", "speaker_1"],
  ]);

  const parts = splitMultiSpeakerTurn(segment, diarizationSegments, {
    segStart: 10,
    segEnd: 34,
    speakerMap,
  });

  assert.equal(parts.length, 3);
  assert.deepEqual(
    parts.map((p) => ({ speaker: p.speaker, text: p.text })),
    [
      { speaker: "speaker_0", text: spans[0].text },
      { speaker: "speaker_1", text: spans[1].text },
      { speaker: "speaker_0", text: spans[2].text },
    ]
  );
  for (const part of parts) {
    assert.equal(part.splitGroupId, "segment-4");
    assert.equal(part.splitParentText, text);
    assert.equal(part.sentenceTimings, undefined);
  }
});

test("splitMultiSpeakerTurn falls back to proportional timing when no sentenceTimings are present and coalesces adjacent same-speaker sentences", () => {
  const text =
    "First sentence from speaker one. Second sentence also from speaker one. Now speaker two jumps in with a clear reply. And speaker two finishes the thought.";
  const segment = {
    id: "segment-7",
    text,
    source: "system",
    timestamp: 0,
    endTimestamp: 20,
  };
  const diarizationSegments = [
    { start: 0, end: 9.5, speaker: "speaker_00" },
    { start: 9.6, end: 20, speaker: "speaker_01" },
  ];
  const speakerMap = new Map([
    ["speaker_00", "speaker_0"],
    ["speaker_01", "speaker_1"],
  ]);

  const parts = splitMultiSpeakerTurn(segment, diarizationSegments, {
    segStart: 0,
    segEnd: 20,
    speakerMap,
  });

  assert.equal(parts.length, 2);
  assert.equal(parts[0].speaker, "speaker_0");
  assert.equal(
    parts[0].text,
    "First sentence from speaker one. Second sentence also from speaker one."
  );
  assert.equal(parts[1].speaker, "speaker_1");
  assert.equal(
    parts[1].text,
    "Now speaker two jumps in with a clear reply. And speaker two finishes the thought."
  );
});

test("splitMultiSpeakerTurn never shatters a single-speaker monologue on a brief diarization noise blip or a user-locked row", () => {
  const text = "First sentence of a monologue. Second sentence continues. Third sentence finishes.";
  const diarizationWithBlip = [
    { start: 0, end: 14, speaker: "speaker_00" },
    { start: 6, end: 6.5, speaker: "speaker_01" }, // 0.5s blip < 1.0s minSpeakerOverlap
  ];
  const speakerMap = new Map([
    ["speaker_00", "speaker_0"],
    ["speaker_01", "speaker_1"],
  ]);

  assert.equal(
    splitMultiSpeakerTurn(
      { id: "seg-1", text, source: "system", timestamp: 0, endTimestamp: 14 },
      diarizationWithBlip,
      { segStart: 0, segEnd: 14, speakerMap }
    ),
    null
  );

  // User-locked row must stay intact even with two substantial speakers.
  assert.equal(
    splitMultiSpeakerTurn(
      {
        id: "seg-2",
        text,
        source: "system",
        timestamp: 0,
        endTimestamp: 14,
        speakerLocked: true,
        speakerLockSource: "user",
      },
      [
        { start: 0, end: 7, speaker: "speaker_00" },
        { start: 7, end: 14, speaker: "speaker_01" },
      ],
      { segStart: 0, segEnd: 14, speakerMap }
    ),
    null
  );
});

test("estimateSentenceTimeRanges ignores out-of-order or out-of-bounds anchors gracefully", () => {
  const text = "One. Two. Three.";
  const spans = splitIntoSentenceSpans(text);
  const ranges = estimateSentenceTimeRanges(spans, text.length, 10, 20, [
    { charEnd: 4, at: 14 },
    { charEnd: 9, at: 12 }, // non-monotonic -> skipped
    { charEnd: 999, at: 50 }, // out of bounds -> skipped
  ]);
  assert.equal(ranges[0].start, 10);
  assert.equal(ranges[0].end, 14);
  assert.ok(ranges[1].start > 14 && ranges[1].end < 20);
  assert.equal(ranges[2].end, 20);
});

test("GeminiLiveStreaming records streaming sentenceTimings on meeting finals as partials cross sentence boundaries", () => {
  let fakeNow = 100_000;
  const { GeminiLiveStreaming } = require("../../src/helpers/geminiLiveStreaming");
  const streaming = new GeminiLiveStreaming({ now: () => fakeNow });
  streaming.meetingMode = true;
  streaming.sessionStartedAt = 100_000;

  let captured = null;
  streaming.onFinalTranscript = (text, ts, endTs, opts) => {
    captured = { text, ts, endTs, opts };
  };

  // Sentence 1 arrives at t=101s
  fakeNow = 101_000;
  streaming.handleMessage(
    JSON.stringify({
      serverContent: {
        interimInputTranscription: { text: "Hello there." },
      },
    })
  );
  // Sentence 2 starts at t=105s -> stamps sentence 1's end
  fakeNow = 105_000;
  streaming.handleMessage(
    JSON.stringify({
      serverContent: {
        interimInputTranscription: { text: "Hello there. How are you doing?" },
      },
    })
  );
  // Sentence 3 starts at t=111s -> stamps sentence 2's end
  fakeNow = 111_000;
  streaming.handleMessage(
    JSON.stringify({
      serverContent: {
        interimInputTranscription: { text: "Hello there. How are you doing? Great thanks." },
      },
    })
  );
  // Turn finalizes at t=115s
  fakeNow = 115_000;
  streaming.handleMessage(
    JSON.stringify({
      serverContent: {
        inputTranscription: {
          text: "Hello there. How are you doing? Great thanks.",
          speechStartOffsetMs: 1000,
          speechEndOffsetMs: 15000,
        },
      },
    })
  );

  assert.ok(captured);
  assert.equal(captured.opts?.sentenceTimings?.length, 2);
  assert.equal(captured.opts.sentenceTimings[0].atMs, 105_000);
  assert.equal(captured.opts.sentenceTimings[1].atMs, 111_000);
});

test("mergeTranscriptSegments replaces a single live row in place with N auto-split rows and preserves user-locked rows", async () => {
  const { mergeTranscriptSegments } = await import(
    pathToFileURL(path.resolve(__dirname, "../../src/utils/transcriptSpeakerState.ts")).href
  );
  const { mergeSessionDiarization } = await import(
    pathToFileURL(path.resolve(__dirname, "../../src/utils/diarizationCompletion.ts")).href
  );

  const parentText = "Speaker A starts here. Speaker B answers right away.";
  const existing = [
    {
      id: "seg-1",
      text: "Opening remark.",
      source: "mic",
      timestamp: 1_700_000_000_000,
      speaker: "you",
    },
    {
      id: "seg-2",
      text: parentText,
      source: "system",
      timestamp: 1_700_000_005_000,
      speaker: "speaker_0",
      recorderName: "Chad",
    },
    {
      id: "seg-3",
      text: "Closing line.",
      source: "mic",
      timestamp: 1_700_000_020_000,
      speaker: "you",
    },
  ];

  const incoming = [
    { id: "segment-0", text: "Opening remark.", source: "mic", timestamp: 0, speaker: "you" },
    {
      id: "segment-1-part-0",
      text: "Speaker A starts here.",
      source: "system",
      timestamp: 5,
      speaker: "speaker_0",
      splitGroupId: "segment-1",
      splitParentText: parentText,
    },
    {
      id: "segment-1-part-1",
      text: "Speaker B answers right away.",
      source: "system",
      timestamp: 11,
      speaker: "speaker_1",
      splitGroupId: "segment-1",
      splitParentText: parentText,
    },
    { id: "segment-2", text: "Closing line.", source: "mic", timestamp: 20, speaker: "you" },
  ];

  const merged = mergeTranscriptSegments(existing, incoming);
  assert.equal(merged.length, 4);
  assert.equal(merged[1].id, "seg-2");
  assert.equal(merged[1].text, "Speaker A starts here.");
  assert.equal(merged[1].speaker, "speaker_0");
  assert.equal(merged[1].recorderName, "Chad");
  assert.equal(merged[1].splitGroupId, undefined);
  assert.equal(merged[1].splitParentText, undefined);
  assert.equal(merged[2].text, "Speaker B answers right away.");
  assert.equal(merged[2].speaker, "speaker_1");
  assert.equal(merged[2].recorderName, "Chad");
  assert.notEqual(merged[2].id, "seg-2");

  // Resumed-note removedCount reflects net row expansion (-1 when 1 row became 2).
  const sessionRes = mergeSessionDiarization({
    existing,
    seedLength: 0,
    segments: incoming,
  });
  assert.equal(sessionRes.segments.length, 4);
  assert.equal(sessionRes.removedCount, -1);

  // User-locked live row is preserved intact instead of being shattered.
  const lockedExisting = [
    existing[0],
    {
      ...existing[1],
      speakerLocked: true,
      speakerLockSource: "user",
      speakerName: "Alice",
    },
    existing[2],
  ];
  const mergedLocked = mergeTranscriptSegments(lockedExisting, incoming);
  assert.equal(mergedLocked.length, 3);
  assert.equal(mergedLocked[1].text, parentText);
  assert.equal(mergedLocked[1].speakerName, "Alice");
});
