const test = require("node:test");
const assert = require("node:assert/strict");
const {
  splitIntoSentenceSpans,
  allocateSentenceWindows,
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

test("a turn shorter than 3 s is never split, while rapid >= 3 s two-speaker handoffs split cleanly", () => {
  const halves = (end) => [
    { start: 0, end: end / 2, speaker: "speaker_00" },
    { start: end / 2, end, speaker: "speaker_01" },
  ];
  assert.equal(split(systemRow(FOUR, 0, 2.9), halves(2.9)), null);
  assert.equal(split(systemRow(FOUR, 0, 3.0), halves(3.0)).length, 2);
});

test("rapid 4.5 s two-speaker back-and-forth splits cleanly", () => {
  const rapidText = "Ready to ship? Yeah, push it.";
  const parts = split(systemRow(rapidText, 10, 14.5), [
    { start: 10, end: 12.1, speaker: "speaker_00" },
    { start: 12.1, end: 14.5, speaker: "speaker_01" },
  ]);
  assert.ok(parts, "4.5 s rapid two-speaker turn should split");
  assert.deepEqual(
    parts.map((part) => ({ text: part.text, speaker: part.speaker })),
    [
      { text: "Ready to ship?", speaker: "speaker_0" },
      { text: "Yeah, push it.", speaker: "speaker_1" },
    ]
  );
});

test("allocateSentenceWindows supports { text, startOffsetMs / startTime, endOffsetMs / endTime } sentenceTimings", () => {
  const rapidText = "Ready to ship? Yeah, push it right now please.";
  // Character-proportional guess would put most of the 5s turn on sentence 2,
  // whereas explicit sentenceTimings place sentence 1 on 10..13.5s and sentence 2 on 13.6..15.0s.
  const diarization = [
    { start: 10, end: 13.5, speaker: "speaker_00" },
    { start: 13.6, end: 15.0, speaker: "speaker_01" },
  ];

  const withOffsetMs = split(
    systemRow(rapidText, 10, 15, {
      sentenceTimings: [
        { text: "Ready to ship?", startOffsetMs: 10_000, endOffsetMs: 13_500 },
        { text: "Yeah, push it right now please.", startOffsetMs: 13_600, endOffsetMs: 15_000 },
      ],
    }),
    diarization
  );
  assert.deepEqual(
    withOffsetMs.map((part) => ({
      text: part.text,
      speaker: part.speaker,
      timestamp: part.timestamp,
      endTimestamp: part.endTimestamp,
    })),
    [
      { text: "Ready to ship?", speaker: "speaker_0", timestamp: 10, endTimestamp: 13.5 },
      {
        text: "Yeah, push it right now please.",
        speaker: "speaker_1",
        timestamp: 13.6,
        endTimestamp: 15,
      },
    ]
  );

  const spans = splitIntoSentenceSpans(rapidText);
  const windows = allocateSentenceWindows(spans, rapidText.length, 10, 15, [
    { text: "Ready to ship?", startTime: 10, endTime: 13.2 },
    { text: "Yeah, push it right now please.", startTime: 13.4, endTime: 15 },
  ]);
  assert.deepEqual(windows, [
    { start: 10, end: 13.2 },
    { start: 13.4, end: 15 },
  ]);
});

test("sentences handle contractions, possessives, ordinals, accented words, ellipses, and repeated dots", () => {
  const { endsWithSentence } = require("../../src/helpers/sentenceBoundaries.js");
  assert.deepEqual(
    splitIntoSentenceSpans("No, I don't. No, I don’t. Actually I think we should ship it.").map(
      (s) => s.text
    ),
    ["No, I don't.", "No, I don’t.", "Actually I think we should ship it."]
  );
  assert.deepEqual(
    splitIntoSentenceSpans("That is Bob's. We launch on the 21st. Then we monitor.").map(
      (s) => s.text
    ),
    ["That is Bob's.", "We launch on the 21st.", "Then we monitor."]
  );
  assert.deepEqual(
    splitIntoSentenceSpans(
      "No tengo información. Das ist schön. Não, então. Nous sommes allés. Nous sommes alle\u0301s. Ok."
    ).map((s) => s.text),
    [
      "No tengo información.",
      "Das ist schön.",
      "Não, então.",
      "Nous sommes allés.",
      "Nous sommes alle\u0301s.",
      "Ok.",
    ]
  );
  assert.deepEqual(
    splitIntoSentenceSpans(
      "Plan A... Next step. Are we meeting at 9 a.m.? Yes. Are you in the U.S.?! Yep."
    ).map((s) => s.text),
    [
      "Plan A...",
      "Next step.",
      "Are we meeting at 9 a.m.?",
      "Yes.",
      "Are you in the U.S.?!",
      "Yep.",
    ]
  );
  assert.equal(endsWithSentence("Meet Dr."), false);
  assert.equal(endsWithSentence("Plan A..."), true);
  assert.equal(endsWithSentence("Are we meeting at 9 a.m.?"), true);
  assert.equal(endsWithSentence("No, I don't."), true);

  // Repeated punctuation must stay linear (not quadratic backtracking) across ASCII & CJK.
  splitIntoSentenceSpans("Warmup. Run.");
  const start = performance.now();
  assert.deepEqual(splitIntoSentenceSpans(`${".".repeat(50_000)}a`), [
    { text: `${".".repeat(50_000)}a`, start: 0, end: 50_001 },
  ]);
  assert.deepEqual(splitIntoSentenceSpans(`${"。".repeat(50_000)}`), [
    { text: `${"。".repeat(50_000)}`, start: 0, end: 50_000 },
  ]);
  assert.ok(performance.now() - start < 1500, "repeated punctuation stayed linear");
});

test("a second speaker needs 1.0 s in the turn to split it", () => {
  const firstEnd = "Alpha alpha alpha alpha alpha alpha alpha.".length;
  const text = "Alpha alpha alpha alpha alpha alpha alpha. Bravo ok.";
  const withSecondSpeakerFor = (seconds) => [
    { start: 0, end: 20 - seconds, speaker: "speaker_00" },
    { start: 20 - seconds, end: 20, speaker: "speaker_01" },
  ];
  const row = systemRow(text, 0, 20, { sentenceTimings: [{ charEnd: firstEnd, at: 19.0 }] });
  assert.equal(split(row, withSecondSpeakerFor(0.9)), null);
  const atThreshold = split(row, withSecondSpeakerFor(1.0));
  assert.deepEqual(
    atThreshold.map((part) => part.speaker),
    ["speaker_0", "speaker_1"]
  );
});

test("a speaker heard only briefly never takes a sentence", () => {
  // speaker_02's 0.8 s is the only speech in the second sentence (5-10 s).
  const parts = split(systemRow(FOUR, 0, 20), [
    { start: 0, end: 5, speaker: "speaker_00" },
    { start: 7, end: 7.8, speaker: "speaker_02" },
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

  // A flip >= 0.8 s is a real interjection, not chatter, even when speaker_00
  // overlaps > 35% of it (45% here, so deleting SHORT_FLIP_MAX_SECONDS fails).
  const longerText = "Alpha alpha alpha alpha. Wait one sec. Bravo bravo bravo bravo. Delta delta.";
  const [, wait] = splitIntoSentenceSpans(longerText);
  const waitStart = (wait.start / longerText.length) * 20;
  const waitEnd = (wait.end / longerText.length) * 20;
  const waitDuration = waitEnd - waitStart;
  assert.ok(waitDuration >= 0.8, "fixture flip must be >= 0.8 s");
  assert.deepEqual(
    split(systemRow(longerText, 0, 20), [
      { start: 0, end: waitStart + waitDuration * 0.45, speaker: "speaker_00" },
      { start: waitStart, end: waitEnd, speaker: "speaker_01" },
      { start: waitEnd, end: 15, speaker: "speaker_00" },
      { start: 15, end: 20, speaker: "speaker_01" },
    ]).map((part) => part.speaker),
    ["speaker_0", "speaker_1", "speaker_0", "speaker_1"],
    "a flip >= 0.8 s stays with the interjecting speaker"
  );
});

test("gap sentences use nearest speaker within reach, or forward/backward neighbor beyond reach", () => {
  // Nothing is heard in the third sentence (10-15 s) or within reach of it -> backward neighbor.
  const backward = splitMultiSpeakerTurn(
    systemRow(FOUR, 0, 20),
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 5, end: 10, speaker: "speaker_01" },
      { start: 15, end: 20, speaker: "speaker_00" },
    ],
    { segStart: 0, segEnd: 20, speakerMap: SPEAKER_MAP, maxNearestDistance: 1 }
  );
  assert.deepEqual(
    backward.map((part) => part.text),
    ["Alpha one two.", "Bravo one two. Delta one two.", "Gamma one two."]
  );

  // Within maxNearestDistance (5 s): midpoint of sentence 3 (12.5 s) is closer to speaker_00 (13.5 s)
  // than to speaker_01 (9.5 s), so nearest-speaker picks speaker_00 instead of backward neighbor.
  const nearest = splitMultiSpeakerTurn(
    systemRow(FOUR, 0, 20),
    [
      { start: 0, end: 5, speaker: "speaker_00" },
      { start: 5, end: 9.5, speaker: "speaker_01" },
      { start: 13.5, end: 20, speaker: "speaker_00" },
    ],
    { segStart: 0, segEnd: 20, speakerMap: SPEAKER_MAP, maxNearestDistance: 5 }
  );
  assert.deepEqual(
    nearest.map((part) => part.text),
    ["Alpha one two.", "Bravo one two.", "Delta one two. Gamma one two."]
  );

  // Leading silent sentence (0-5 s) beyond reach takes the forward neighbor (speaker_01).
  const forward = splitMultiSpeakerTurn(
    systemRow(FOUR, 0, 20),
    [
      { start: 7, end: 12, speaker: "speaker_01" },
      { start: 15, end: 20, speaker: "speaker_00" },
    ],
    { segStart: 0, segEnd: 20, speakerMap: SPEAKER_MAP, maxNearestDistance: 1 }
  );
  assert.deepEqual(
    forward.map((part) => [part.speaker, part.text]),
    [
      ["speaker_1", "Alpha one two. Bravo one two. Delta one two."],
      ["speaker_0", "Gamma one two."],
    ]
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

test("the row's name stays with the voice heard longest (even if not first) and is cleared on the others", () => {
  const row = systemRow(FOUR, 0, 20, {
    speaker: "speaker_0",
    speakerName: "Alice",
    suggestedName: "Al",
    suggestedProfileId: 7,
  });

  const firstLongest = split(row, [
    { start: 0, end: 15, speaker: "speaker_00" },
    { start: 15, end: 20, speaker: "speaker_01" },
  ]);
  assert.equal(firstLongest[0].speakerName, "Alice");
  assert.equal(firstLongest[0].suggestedName, "Al");
  assert.equal(firstLongest[0].suggestedProfileId, 7);
  // null, which the renderer reads as cleared; undefined would keep the old name.
  assert.equal(firstLongest[1].speakerName, null);
  assert.equal(firstLongest[1].suggestedName, null);
  assert.equal(firstLongest[1].suggestedProfileId, null);

  const secondLongest = split(row, [
    { start: 0, end: 5, speaker: "speaker_00" },
    { start: 5, end: 20, speaker: "speaker_01" },
  ]);
  assert.equal(secondLongest[0].speakerName, null);
  assert.equal(secondLongest[0].suggestedName, null);
  assert.equal(secondLongest[0].suggestedProfileId, null);
  assert.equal(secondLongest[1].speakerName, "Alice");
  assert.equal(secondLongest[1].suggestedName, "Al");
  assert.equal(secondLongest[1].suggestedProfileId, 7);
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
