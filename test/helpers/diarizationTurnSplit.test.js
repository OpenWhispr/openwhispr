const test = require("node:test");
const assert = require("node:assert/strict");
const {
  splitIntoSentenceSpans,
  estimateSentenceTimeRanges,
  splitMultiSpeakerTurn,
} = require("../../src/helpers/diarizationTurnSplit");

const SPEAKER_MAP = new Map([
  ["speaker_00", "speaker_0"],
  ["speaker_01", "speaker_1"],
  ["speaker_02", "speaker_2"],
]);

const sentencesOf = (text) => splitIntoSentenceSpans(text).map((span) => span.text);

const split = (segment, diarizationSegments) =>
  splitMultiSpeakerTurn(segment, diarizationSegments, {
    segStart: segment.timestamp,
    segEnd: segment.endTimestamp,
    speakerMap: SPEAKER_MAP,
    maxNearestDistance: 5,
  });

const systemRow = (text, timestamp, endTimestamp, extra = {}) => ({
  id: "segment-1",
  text,
  source: "system",
  timestamp,
  endTimestamp,
  ...extra,
});

// Four sentences of equal length, so each takes a quarter of the turn without anchors.
const FOUR = "Alpha one two. Bravo one two. Delta one two. Gamma one two.";

test("sentences end at punctuation, not at abbreviations, initials or decimals", () => {
  assert.deepEqual(
    sentencesOf('Dr. Smith met J. Doe at 3.5 miles. "Are you sure?" Yes, e.g. yesterday! '),
    ["Dr. Smith met J. Doe at 3.5 miles.", '"Are you sure?"', "Yes, e.g. yesterday!"]
  );
  assert.deepEqual(sentencesOf("Did it ship? No. We are waiting on QA."), [
    "Did it ship?",
    "No.",
    "We are waiting on QA.",
  ]);
  assert.deepEqual(sentencesOf("We met at 9 a.m. today. Fine."), [
    "We met at 9 a.m. today.",
    "Fine.",
  ]);
  assert.deepEqual(sentencesOf("Wait…what did you say"), ["Wait…what did you say"]);
  assert.deepEqual(sentencesOf("Just one sentence"), ["Just one sentence"]);
  assert.deepEqual(sentencesOf("   "), []);
});

test("sentences end in CJK, Arabic and Devanagari text", () => {
  assert.deepEqual(sentencesOf("今日は晴れています。明日も晴れるでしょうか？そうですね！"), [
    "今日は晴れています。",
    "明日も晴れるでしょうか？",
    "そうですね！",
  ]);
  assert.deepEqual(sentencesOf("你好!今天天气很好?是的."), ["你好!", "今天天气很好?", "是的."]);
  assert.deepEqual(sentencesOf("هل أنت متأكد؟ نعم بالتأكيد."), ["هل أنت متأكد؟", "نعم بالتأكيد."]);
  assert.deepEqual(sentencesOf("यह ठीक है। हाँ बिल्कुल।"), ["यह ठीक है।", "हाँ बिल्कुल।"]);
});

test("sentence spans are offsets into the trimmed text", () => {
  const text = "  First one.  Second one. ";
  const trimmed = text.trim();
  for (const span of splitIntoSentenceSpans(text)) {
    assert.equal(trimmed.slice(span.start, span.end), span.text);
  }
});

test("a turn two speakers share is cut where the speaker changes, with each part's times", () => {
  const parts = split(systemRow(FOUR, 0, 20), [
    { start: 0, end: 10, speaker: "speaker_00" },
    { start: 10, end: 20, speaker: "speaker_01" },
  ]);

  assert.deepEqual(
    parts.map((part) => ({
      text: part.text,
      speaker: part.speaker,
      timestamp: part.timestamp,
      endTimestamp: part.endTimestamp,
    })),
    [
      // The space between the second and third sentences takes the time around 10 s.
      {
        text: "Alpha one two. Bravo one two.",
        speaker: "speaker_0",
        timestamp: 0,
        endTimestamp: 9.831,
      },
      {
        text: "Delta one two. Gamma one two.",
        speaker: "speaker_1",
        timestamp: 10.169,
        endTimestamp: 20,
      },
    ]
  );
  for (const part of parts) {
    assert.equal(part.splitGroupId, "segment-1");
    assert.equal(part.splitParentText, FOUR);
    assert.equal(part.speakerStatus, "confirmed");
  }
  assert.equal(new Set(parts.map((part) => part.id)).size, 2);
});

test("the parts hold the row's text exactly, with no spaces added between CJK sentences", () => {
  const text = "今日は晴れています。明日も晴れるでしょう。そうですね。本当にそう思います。";
  const parts = split(systemRow(text, 0, 10), [
    { start: 0, end: 5, speaker: "speaker_00" },
    { start: 5, end: 10, speaker: "speaker_01" },
  ]);
  assert.equal(parts.length, 2);
  assert.equal(parts.map((part) => part.text).join(""), text);

  const spaced = "First   sentence here.\nSecond one here. Third by other. Fourth by other.";
  const spacedParts = split(systemRow(spaced, 0, 12), [
    { start: 0, end: 6, speaker: "speaker_00" },
    { start: 6, end: 12, speaker: "speaker_01" },
  ]);
  assert.equal(spacedParts[0].text, "First   sentence here.\nSecond one here.");
});

test("a turn shorter than 8 s is never split", () => {
  const halves = (end) => [
    { start: 0, end: end / 2, speaker: "speaker_00" },
    { start: end / 2, end, speaker: "speaker_01" },
  ];
  assert.equal(split(systemRow(FOUR, 0, 7.9), halves(7.9)), null);
  assert.equal(split(systemRow(FOUR, 0, 8), halves(8)).length, 2);
});

test("a second speaker needs 1.5 s in the turn to split it", () => {
  const withSecondSpeakerFor = (seconds) => [
    { start: 0, end: 20 - seconds, speaker: "speaker_00" },
    { start: 20 - seconds, end: 20, speaker: "speaker_01" },
  ];
  assert.equal(split(systemRow(FOUR, 0, 20), withSecondSpeakerFor(1.4)), null);
  // Only the last sentence (15-20 s) can go to a speaker heard for its last 5 s.
  const parts = split(systemRow(FOUR, 0, 20), withSecondSpeakerFor(5));
  assert.deepEqual(
    parts.map((part) => part.speaker),
    ["speaker_0", "speaker_1"]
  );
});

test("a speaker heard only briefly never takes a sentence", () => {
  // speaker_02's 1 s is the only speech in the second sentence (5-10 s).
  const parts = split(systemRow(FOUR, 0, 20), [
    { start: 0, end: 5, speaker: "speaker_00" },
    { start: 7, end: 8, speaker: "speaker_02" },
    { start: 10, end: 20, speaker: "speaker_01" },
  ]);
  assert.deepEqual(
    parts.map((part) => part.speaker),
    ["speaker_0", "speaker_1"]
  );
});

test("an isolated flip under 0.8 s stays with the speaker around it", () => {
  // "Ok." takes ~0.6 s of this 20 s turn. speaker_00 talks through it, and
  // speaker_01, heard at length later, overlaps it a little more.
  const text =
    "Alpha alpha alpha alpha alpha alpha. Ok. Bravo bravo bravo bravo. Delta delta delta.";
  const [, ok] = splitIntoSentenceSpans(text);
  const okStart = (ok.start / text.length) * 20;
  const okEnd = (ok.end / text.length) * 20;
  const diarization = (flipOverlapsFirstSpeaker) => [
    { start: 0, end: flipOverlapsFirstSpeaker ? okStart + 0.25 : okStart, speaker: "speaker_00" },
    { start: okStart, end: okEnd, speaker: "speaker_01" },
    { start: okEnd, end: 15, speaker: "speaker_00" },
    { start: 15, end: 20, speaker: "speaker_01" },
  ];

  assert.deepEqual(
    split(systemRow(text, 0, 20), diarization(true)).map((part) => part.speaker),
    ["speaker_0", "speaker_1"],
    "the first speaker was still heard in the flip, so it keeps the sentence"
  );
  assert.deepEqual(
    split(systemRow(text, 0, 20), diarization(false)).map((part) => part.speaker),
    ["speaker_0", "speaker_1", "speaker_0", "speaker_1"],
    "a flip only the other speaker was heard in is theirs"
  );
});

test("a sentence no speaker is near takes the previous sentence's speaker", () => {
  // Nothing is heard in the third sentence (10-15 s) or within reach of it.
  const parts = splitMultiSpeakerTurn(
    systemRow(FOUR, 0, 20),
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 5, end: 10, speaker: "speaker_01" },
      { start: 15, end: 20, speaker: "speaker_00" },
    ],
    { segStart: 0, segEnd: 20, speakerMap: SPEAKER_MAP, maxNearestDistance: 1 }
  );
  assert.deepEqual(
    parts.map((part) => part.text),
    ["Alpha one two.", "Bravo one two. Delta one two.", "Gamma one two."]
  );
});

test("the provider's sentence times move the cut away from the character-proportional guess", () => {
  // The first sentence took 15 of the 20 seconds.
  const [first] = splitIntoSentenceSpans(FOUR);
  const diarization = [
    { start: 0, end: 15, speaker: "speaker_00" },
    { start: 15, end: 20, speaker: "speaker_01" },
  ];

  const timed = split(
    systemRow(FOUR, 0, 20, { sentenceTimings: [{ charEnd: first.end, at: 15 }] }),
    diarization
  );
  assert.deepEqual(
    timed.map((part) => [part.text, part.timestamp]),
    [
      ["Alpha one two.", 0],
      ["Bravo one two. Delta one two. Gamma one two.", 15.111],
    ]
  );
  assert.equal(timed[0].sentenceTimings, undefined);

  const proportional = split(systemRow(FOUR, 0, 20), diarization);
  assert.equal(proportional[0].text, "Alpha one two. Bravo one two. Delta one two.");
});

test("sentence times that are out of order, out of range or past the text are ignored", () => {
  const text = "One. Two. Three.";
  const spans = splitIntoSentenceSpans(text);
  const ranges = estimateSentenceTimeRanges(spans, text.length, 10, 20, [
    { charEnd: 4, at: 14 },
    { charEnd: 9, at: 12 },
    { charEnd: 999, at: 16 },
    { charEnd: 9, at: 25 },
    null,
  ]);
  assert.deepEqual(ranges[0], { start: 10, end: 14 });
  assert.ok(ranges[1].start > 14 && ranges[1].end < 20);
  assert.equal(ranges[2].end, 20);
});

test("sentences that arrived together share the time before the batch, not just the first", () => {
  const text = "One one. Two two. Three three.";
  const spans = splitIntoSentenceSpans(text);
  const ranges = estimateSentenceTimeRanges(spans, text.length, 0, 20, [
    { charEnd: spans[0].end, at: 15 },
    { charEnd: spans[1].end, at: 15 },
  ]);
  assert.ok(ranges[0].end < 10, "the first sentence doesn't take the whole 15 s");
  assert.equal(ranges[1].end, 15);
});

test("the row's name stays with the voice heard longest and is cleared on the others", () => {
  const parts = split(
    systemRow(FOUR, 0, 20, {
      speaker: "speaker_0",
      speakerName: "Alice",
      suggestedName: "Al",
      suggestedProfileId: 7,
    }),
    [
      { start: 0, end: 15, speaker: "speaker_00" },
      { start: 15, end: 20, speaker: "speaker_01" },
    ]
  );
  assert.equal(parts[0].speakerName, "Alice");
  assert.equal(parts[0].suggestedName, "Al");
  // null, which the renderer reads as cleared; undefined would keep the old name.
  assert.equal(parts[1].speakerName, null);
  assert.equal(parts[1].suggestedName, null);
  assert.equal(parts[1].suggestedProfileId, null);
});

test("a locked row, one sentence, or one speaker is left whole", () => {
  const twoSpeakers = [
    { start: 0, end: 10, speaker: "speaker_00" },
    { start: 10, end: 20, speaker: "speaker_01" },
  ];
  assert.equal(
    split(systemRow(FOUR, 0, 20, { speakerLocked: true, speakerLockSource: "user" }), twoSpeakers),
    null
  );
  assert.equal(split(systemRow("No sentence break in this row at all", 0, 20), twoSpeakers), null);
  assert.equal(split(systemRow(FOUR, 0, 20), [{ start: 0, end: 20, speaker: "speaker_00" }]), null);
});
