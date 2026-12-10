const test = require("node:test");
const assert = require("node:assert/strict");

const {
  createMeetingHallucinationGuard,
  evaluateMeetingTranscript,
  inspectRepetitionLoop,
} = require("../../src/helpers/meetingFragmentFilter");
const { parseSilenceIntervals, chooseSilenceSplitTimes } = require("../../src/helpers/ffmpegUtils");
const { assembleChunkSegments, SILENT_CHUNK } = require("../../src/helpers/cloudChunkPolicy");

test("drops cloud hallucinations emitted over confirmed local silence while keeping audible speech", () => {
  const guard = createMeetingHallucinationGuard({ languages: ["en"] });

  // 2 seconds of silent system audio (0..2000 ms).
  for (let t = 0; t < 2000; t += 100) {
    guard.recordAudioActivity("system", t, t + 100, 0.0004, 0.002);
  }
  const silentDecision = guard.evaluateFinal("We should check the roadmap.", {
    source: "system",
    startMs: 500,
    endMs: 1500,
  });
  assert.equal(silentDecision.action, "drop");
  assert.equal(silentDecision.reason, "no_local_speech");

  // 2 seconds of audible speech (5000..7000 ms).
  for (let t = 5000; t < 7000; t += 100) {
    guard.recordAudioActivity("system", t, t + 100, 0.04, 0.15);
  }
  const speechDecision = guard.evaluateFinal("We should check the roadmap.", {
    source: "system",
    startMs: 5200,
    endMs: 6800,
  });
  assert.equal(speechDecision.action, "keep");
  assert.equal(speechDecision.text, "We should check the roadmap.");
});

test("never drops turns when local audio telemetry has not been recorded for that window", () => {
  const guard = createMeetingHallucinationGuard({ languages: ["en"] });
  const decision = guard.evaluateFinal("Let's review the release checklist.", {
    source: "mic",
    startMs: 10_000,
    endMs: 12_000,
  });
  assert.equal(decision.action, "keep");
});

test("drops non-speech annotations and known Whisper/GPT-4o boilerplate across scripts", () => {
  for (const text of [
    "[Music]",
    "(silence)",
    "♪ ♪",
    "Thank you for watching!",
    "Subtitles by the Amara.org community",
    "ご視聴ありがとうございました。",
    "Спасибо за просмотр",
  ]) {
    const decision = evaluateMeetingTranscript(text, { languages: ["en"] });
    assert.equal(decision.action, "drop", text);
  }
  // Ensure linear-time evaluation on pathological repeated whitespace / music-note strings.
  const pathological = `[Music]${"\t".repeat(10_000)}${"♪".repeat(5_000)}Hello world`;
  const started = Date.now();
  assert.equal(evaluateMeetingTranscript(pathological, { languages: ["en"] }).action, "keep");
  assert.ok(Date.now() - started < 100);
});

test("drops short tail artifacts only when paired with low energy or low logprob, keeping real speech", () => {
  const loud = { observedMs: 1000, activeMs: 800, maxRms: 0.05 };
  const quiet = { observedMs: 1000, activeMs: 300, maxRms: 0.003 };

  assert.equal(
    evaluateMeetingTranscript("Thanks.", {
      languages: ["en"],
      audioTelemetry: loud,
      avgLogprob: -0.2,
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript("Bye.", {
      languages: ["en"],
      audioTelemetry: loud,
      avgLogprob: -0.15,
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript("You.", { languages: ["en"], audioTelemetry: quiet }).action,
    "drop"
  );
  assert.equal(
    evaluateMeetingTranscript("Bye.", { languages: ["en"], avgLogprob: -1.2 }).action,
    "drop"
  );
});

test("logprob confidence gate rejects severe low-confidence hallucinations and keeps normal turns", () => {
  assert.equal(
    evaluateMeetingTranscript("Random hallucinated phrase here.", {
      languages: ["en"],
      avgLogprob: -2.1,
    }).action,
    "drop"
  );
  assert.equal(
    evaluateMeetingTranscript("Short noise.", {
      languages: ["en"],
      avgLogprob: -1.5,
    }).action,
    "drop"
  );
  assert.equal(
    evaluateMeetingTranscript("Short reply.", {
      languages: ["en"],
      avgLogprob: -0.35,
    }).action,
    "keep"
  );
});

test("detects degenerate n-gram repetition loops and trims trailing loops after real speech", () => {
  const pureLoop = inspectRepetitionLoop("I think I think I think I think I think");
  assert.equal(pureLoop.action, "drop");

  const singleWordLoop = inspectRepetitionLoop("the the the the the the");
  assert.equal(singleWordLoop.action, "drop");

  const trailingLoop = inspectRepetitionLoop(
    "We should ship the patch on Friday morning I think I think I think I think"
  );
  assert.equal(trailingLoop.action, "trim");
  assert.equal(trailingLoop.text, "We should ship the patch on Friday morning");

  // Natural repetition of 2–3 words is preserved.
  const natural = inspectRepetitionLoop("No, no, I agree we should ship it.");
  assert.equal(natural.action, "keep");
});

test("auto-language mode infers active scripts after confirmed turns and catches wrong-script blips", () => {
  const guard = createMeetingHallucinationGuard({ languages: [] });
  const turns = [
    "Let's walk through the architecture updates for the quarter.",
    "The streaming pipeline now handles reconnects cleanly without losing audio.",
    "We also added speaker verification for one on one calendar meetings.",
    "Next week we will ship the mobile diarization updates to TestFlight.",
    "Please share any feedback on the rollout metrics before Friday afternoon.",
  ];
  for (const turn of turns) {
    assert.equal(guard.evaluateFinal(turn, { source: "system" }).action, "keep");
  }
  const blip = guard.evaluateFinal("어.", { source: "system" });
  assert.equal(blip.action, "drop");
  assert.equal(blip.reason, "inferred_wrong_script");

  const valid = guard.evaluateFinal("Yes.", { source: "system" });
  assert.equal(valid.action, "keep");
});

test("pure non-Latin meetings drop low-evidence Latin noise while keeping dictionary and universal terms", () => {
  const quiet = { observedMs: 800, activeMs: 300, maxRms: 0.003 };
  assert.equal(
    evaluateMeetingTranscript("sub", {
      languages: ["ja"],
      audioTelemetry: quiet,
      dictionaryTerms: ["OpenWhispr"],
    }).action,
    "drop"
  );
  assert.equal(
    evaluateMeetingTranscript("OK", {
      languages: ["ja"],
      audioTelemetry: quiet,
      dictionaryTerms: ["OpenWhispr"],
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript("OpenWhispr", {
      languages: ["ja"],
      audioTelemetry: quiet,
      dictionaryTerms: ["OpenWhispr"],
    }).action,
    "keep"
  );
});

test("silence split helpers parse FFmpeg silencedetect output and snap splits to longest pauses", () => {
  const stderr = [
    "[silencedetect @ 0x1] silence_start: 231.0",
    "[silencedetect @ 0x1] silence_end: 231.5 | silence_duration: 0.5",
    "[silencedetect @ 0x1] silence_start: 244.0",
    "[silencedetect @ 0x1] silence_end: 246.0 | silence_duration: 2.0",
    "[silencedetect @ 0x1] silence_start: 478.0",
    "[silencedetect @ 0x1] silence_end: 479.2 | silence_duration: 1.2",
  ].join("\n");
  const intervals = parseSilenceIntervals(stderr);
  assert.equal(intervals.length, 3);

  const splits = chooseSilenceSplitTimes(600, 240, intervals, 15);
  assert.deepEqual(splits, [245, 478.6]);

  // No silence near boundary falls back cleanly to nominal segmentDuration.
  assert.deepEqual(chooseSilenceSplitTimes(600, 240, [], 15), [240, 480]);
});

test("assembleChunkSegments shifts sub-segments by chunk offsets and falls back to chunk spans", () => {
  const results = [
    {
      text: "Hello world. How are you?",
      segments: [
        { start: 0.5, end: 2.0, text: "Hello world." },
        { start: 2.5, end: 4.0, text: "How are you?" },
      ],
    },
    SILENT_CHUNK,
    { text: "Third chunk plain text." },
  ];
  const spans = [
    { start: 0, end: 245 },
    { start: 245, end: 478.6 },
    { start: 478.6, end: 600 },
  ];
  assert.deepEqual(assembleChunkSegments(results, spans), [
    { start: 0.5, end: 2.0, text: "Hello world." },
    { start: 2.5, end: 4.0, text: "How are you?" },
    { start: 478.6, end: 600, text: "Third chunk plain text." },
  ]);
});
