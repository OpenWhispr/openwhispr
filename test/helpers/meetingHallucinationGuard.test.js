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

test("C4: quiet audible speech above 0.0015 RMS or 0.006 peak is kept, and uncertain bounds skip no_local_speech drops", () => {
  const guard = createMeetingHallucinationGuard({ languages: ["en"] });

  // Quiet audible speech in [0.0015, 0.0025) RMS is considered active.
  for (let t = 0; t < 1500; t += 100) {
    guard.recordAudioActivity("mic", t, t + 100, 0.0018, 0.005);
  }
  assert.equal(
    guard.evaluateFinal("Quiet local speaker sentence.", {
      source: "mic",
      startMs: 200,
      endMs: 1200,
    }).action,
    "keep"
  );

  // Quiet audible speech clearing 0.006 peak floor (below 0.012) is also active.
  for (let t = 3000; t < 4500; t += 100) {
    guard.recordAudioActivity("mic", t, t + 100, 0.001, 0.008);
  }
  assert.equal(
    guard.evaluateFinal("Soft consonant audio.", {
      source: "mic",
      startMs: 3200,
      endMs: 4200,
    }).action,
    "keep"
  );

  // Confirmed silence window (10000..12000 ms).
  for (let t = 10_000; t < 12_000; t += 100) {
    guard.recordAudioActivity("system", t, t + 100, 0.0004, 0.002);
  }

  // Missing endMs (Deepgram / Corti / direct Gemini) does not hard-drop on Rule 4.
  assert.equal(
    guard.evaluateFinal("Legitimate turn without end timestamp.", {
      source: "system",
      startMs: 10_500,
      endMs: null,
    }).action,
    "keep"
  );

  // timestampIsSpeechStart === false does not hard-drop on Rule 4 even when endMs is present.
  assert.equal(
    guard.evaluateFinal("Arrival-stamped turn after speech ended.", {
      source: "system",
      startMs: 10_500,
      endMs: 11_500,
      timestampIsSpeechStart: false,
    }).action,
    "keep"
  );

  // Properly bounded endTimestamp still drops confirmed silence hallucinations.
  const boundedSilent = guard.evaluateFinal("Hallucination over true silence.", {
    source: "system",
    startMs: 10_500,
    endTimestamp: 11_500,
    timestampIsSpeechStart: true,
  });
  assert.equal(boundedSilent.action, "drop");
  assert.equal(boundedSilent.reason, "no_local_speech");
});

test("H4: auto-language script inference allows Latin, groups CJK/Hangul families, detects expanded scripts, and skips unindexed scripts", () => {
  // Japanese Hiragana-only confirmed turns still allow Han, Katakana, and Latin while dropping Korean.
  const jaGuard = createMeetingHallucinationGuard({ languages: [] });
  for (const turn of [
    "きょうはあたらしいきのうのけいかくをはなします",
    "らいしゅうのりりーすにむけてじゅんびをすすめます",
    "てすとのけっかはとてもあんていしていました",
    "もんだいがなければきんようびにこうかいします",
    "しつもんがあればいつでもれんらくしてください",
  ]) {
    assert.equal(jaGuard.evaluateFinal(turn, { source: "system" }).action, "keep");
  }
  assert.equal(jaGuard.evaluateFinal("了解。", { source: "system" }).action, "keep");
  assert.equal(jaGuard.evaluateFinal("オーケー", { source: "system" }).action, "keep");
  assert.equal(jaGuard.evaluateFinal("OK", { source: "system" }).action, "keep");
  const jaWrong = jaGuard.evaluateFinal("어.", { source: "system" });
  assert.equal(jaWrong.action, "drop");
  assert.equal(jaWrong.reason, "inferred_wrong_script");

  // Korean Hangul turns allow Hanja (Han) and Latin while dropping Hiragana blips.
  const koGuard = createMeetingHallucinationGuard({ languages: [] });
  for (const turn of [
    "오늘은 새로운 기능 출시 일정을 함께 확인하겠습니다",
    "테스트 결과가 안정적으로 나와서 다음 주에 배포합니다",
    "회의 중에 나온 의견은 문서에 바로 정리해 두겠습니다",
    "추가로 필요한 작업이 있으면 금요일 전까지 알려주세요",
    "다음 미팅에서는 성능 측정 지표를 같이 살펴보겠습니다",
  ]) {
    assert.equal(koGuard.evaluateFinal(turn, { source: "system" }).action, "keep");
  }
  assert.equal(koGuard.evaluateFinal("了解", { source: "system" }).action, "keep");
  assert.equal(koGuard.evaluateFinal("API", { source: "system" }).action, "keep");
  const koWrong = koGuard.evaluateFinal("うん。", { source: "system" });
  assert.equal(koWrong.action, "drop");
  assert.equal(koWrong.reason, "inferred_wrong_script");

  // Expanded DETECTABLE_SCRIPTS: Tamil meeting keeps Tamil short replies and drops unrelated scripts.
  const taGuard = createMeetingHallucinationGuard({ languages: [] });
  for (const turn of [
    "இன்று நாம் புதிய வெளியீட்டு திட்டத்தை பற்றி விரிவாக பேசுவோம்",
    "அடுத்த வாரம் அனைத்து சோதனைகளும் முடிந்து தயாரிப்பு தயாராகும்",
    "பயனர் கருத்துகளை சேகரித்து உடனடியாக மேம்பாடுகளை செய்வோம்",
    "குழு உறுப்பினர்கள் அனைவரும் தங்களது பணிகளை சரியான நேரத்தில் முடித்தனர்",
    "வெள்ளிக்கிழமை மாலைக்குள் இறுதி அறிக்கையை அனைவருக்கும் அனுப்புவோம்",
  ]) {
    assert.equal(taGuard.evaluateFinal(turn, { source: "system" }).action, "keep");
  }
  assert.equal(taGuard.evaluateFinal("சரி", { source: "system" }).action, "keep");
  assert.equal(taGuard.evaluateFinal("어.", { source: "system" }).reason, "inferred_wrong_script");

  // Unindexed script (Cherokee) mixed with English never falsely locks onto Latin-only.
  const unindexedGuard = createMeetingHallucinationGuard({ languages: [] });
  for (const turn of [
    "Cherokee team update ᎣᏏᏲ ᏙᎯᏧ ᎠᏂᏴᏫᏯ roadmap review today",
    "Cherokee release notes ᎣᏏᏲ ᏙᎯᏧ ᎠᏂᏴᏫᏯ checklist ready now",
    "Cherokee audio quality ᎣᏏᏲ ᏙᎯᏧ ᎠᏂᏴᏫᏯ metrics look great",
    "Cherokee meeting recap ᎣᏏᏲ ᏙᎯᏧ ᎠᏂᏴᏫᏯ action items done",
    "Cherokee follow up ᎣᏏᏲ ᏙᎯᏧ ᎠᏂᏴᏫᏯ scheduled for Friday",
  ]) {
    assert.equal(unindexedGuard.evaluateFinal(turn, { source: "system" }).action, "keep");
  }
  assert.equal(unindexedGuard.evaluateFinal("ᎣᏏᏲ", { source: "system" }).action, "keep");
});

test("M4: leading repetition loops trim cleanly when substantial speech follows, while dominant loops drop", () => {
  const leadingTrim = inspectRepetitionLoop(
    "um um um um um We should ship the patch on Friday morning before launch."
  );
  assert.equal(leadingTrim.action, "trim");
  assert.equal(leadingTrim.text, "We should ship the patch on Friday morning before launch.");

  const dominantLeading = inspectRepetitionLoop("um um um um um yes sure");
  assert.equal(dominantLeading.action, "drop");

  // Devanagari combining vowel marks stay intact so distinct inflections don't false-match.
  const distinctHindi = inspectRepetitionLoop("करता करते करती करो करें");
  assert.equal(distinctHindi.action, "keep");
});

test("M5: Cyrillic boilerplate, combining marks, unspaced CJK/Thai word counting, and non-Latin pure numbers", () => {
  // NFKD-normalized Cyrillic boilerplate ("й" -> "и") matches reliably.
  const ruBoilerplate = evaluateMeetingTranscript("Подписывайтесь на канал!", {
    languages: ["ru"],
  });
  assert.equal(ruBoilerplate.action, "drop");
  assert.equal(ruBoilerplate.reason, "known_boilerplate");

  // Combining marks in Devanagari aren't split into fake extra words (stays <= 4 words for Rule 8).
  const hindiShortLowConf = evaluateMeetingTranscript("नमस्ते दोस्त", {
    languages: ["hi"],
    avgLogprob: -1.5,
  });
  assert.equal(hindiShortLowConf.action, "drop");
  assert.equal(hindiShortLowConf.reason, "low_logprob_fragment");

  // Unspaced CJK and Thai full sentences count > 4 words, avoiding false Rule 8 fragment drops.
  const loud = { observedMs: 1000, activeMs: 800, maxRms: 0.05 };
  assert.equal(
    evaluateMeetingTranscript("今日は新しい機能のリリース計画について話し合いましょう", {
      languages: ["ja"],
      audioTelemetry: loud,
      avgLogprob: -1.5,
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript("สวัสดีครับวันนี้เราจะมาประชุมเรื่องแผนงานไตรมาสนี้", {
      languages: ["th"],
      audioTelemetry: loud,
      avgLogprob: -1.5,
    }).action,
    "keep"
  );
  // Short 2-char CJK fragment still drops on low logprob.
  assert.equal(
    evaluateMeetingTranscript("うん", {
      languages: ["ja"],
      audioTelemetry: loud,
      avgLogprob: -1.5,
    }).reason,
    "low_logprob_fragment"
  );

  // Pure numbers in pure non-Latin meetings are never dropped by Rule 7.
  const quiet = { observedMs: 800, activeMs: 300, maxRms: 0.003 };
  for (const numeric of ["500", "2026", "3.5"]) {
    assert.equal(
      evaluateMeetingTranscript(numeric, { languages: ["ja"], audioTelemetry: quiet }).action,
      "keep",
      numeric
    );
  }
});

test("L4: boilerplate prefixes only drop short or low-evidence turns, keeping long high-confidence sentences", () => {
  const loud = { observedMs: 1000, activeMs: 800, maxRms: 0.05 };
  const quiet = { observedMs: 1000, activeMs: 300, maxRms: 0.003 };
  const longSentence =
    "Translated by our localization team before Friday's release so everyone can review it.";

  assert.equal(
    evaluateMeetingTranscript(longSentence, {
      languages: ["en"],
      audioTelemetry: loud,
      avgLogprob: -0.2,
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript(longSentence, {
      languages: ["en"],
      audioTelemetry: quiet,
    }).reason,
    "known_boilerplate"
  );
  assert.equal(
    evaluateMeetingTranscript(longSentence, {
      languages: ["en"],
      audioTelemetry: loud,
      avgLogprob: -1.2,
    }).reason,
    "known_boilerplate"
  );
  assert.equal(
    evaluateMeetingTranscript("Translated by John Doe", {
      languages: ["en"],
      audioTelemetry: loud,
      avgLogprob: -0.2,
    }).reason,
    "known_boilerplate"
  );
});

test("evaluateFinal reuses reset dictionary terms when omitted or unchanged and applies overrides", () => {
  const guard = createMeetingHallucinationGuard({
    languages: ["ja"],
    dictionaryTerms: ["OpenWhispr"],
  });
  const quiet = { observedMs: 800, activeMs: 300, maxRms: 0.003 };

  assert.equal(guard.evaluateFinal("OpenWhispr", { audioTelemetry: quiet }).action, "keep");
  assert.equal(
    guard.evaluateFinal("OpenWhispr", {
      audioTelemetry: quiet,
      dictionaryTerms: ["OpenWhispr"],
    }).action,
    "keep"
  );
  assert.equal(
    guard.evaluateFinal("OpenWhispr", {
      audioTelemetry: quiet,
      dictionaryTerms: [],
    }).reason,
    "non_latin_low_evidence_latin"
  );
});

test("R1-M4: boundsUncertain telemetry disables lowEnergy drops", () => {
  const uncertainQuiet = {
    observedMs: 800,
    activeMs: 300,
    maxRms: 0.002,
    boundsUncertain: true,
  };
  assert.equal(
    evaluateMeetingTranscript("Thank you.", {
      languages: ["en"],
      audioTelemetry: uncertainQuiet,
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript("You.", {
      languages: ["en"],
      audioTelemetry: uncertainQuiet,
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript("Thanks for watching our engineering demo and Q&A session today", {
      languages: ["en"],
      audioTelemetry: uncertainQuiet,
    }).action,
    "keep"
  );
});

test("R1-L2: multi-word dictionary terms containing single-letter tokens survive pure non-Latin Rule 7", () => {
  const quiet = { observedMs: 800, activeMs: 300, maxRms: 0.003 };
  assert.equal(
    evaluateMeetingTranscript("Model X", {
      languages: ["ja"],
      audioTelemetry: quiet,
      dictionaryTerms: ["Model X"],
    }).action,
    "keep"
  );
  assert.equal(
    evaluateMeetingTranscript("Model Y", {
      languages: ["ja"],
      audioTelemetry: quiet,
      dictionaryTerms: ["Model X"],
    }).reason,
    "non_latin_low_evidence_latin"
  );
});
