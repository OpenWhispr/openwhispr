const assert = require("node:assert/strict");
const test = require("node:test");
const {
  ANALYTICS_ACTIVITY_MONTH_COUNT,
  buildAnalyticsActivityDays,
  calculateStreaks,
  countSpokenWords,
  estimateMinutesSaved,
  inferHistoricalAnalyticsMode,
  resolveAnalyticsMode,
  summarizeAnalyticsDays,
  TYPING_WORDS_PER_MINUTE,
} = require("../../src/helpers/analytics.js");

test("analytics activity covers this month and the previous five calendar months", () => {
  const days = buildAnalyticsActivityDays(
    [
      { date: "2026-03-31", words: 99 },
      { date: "2026-04-01", words: 3 },
      { date: "2026-09-15", words: 7 },
    ],
    new Date(2026, 8, 15, 12)
  );

  assert.equal(ANALYTICS_ACTIVITY_MONTH_COUNT, 6);
  assert.deepEqual(days[0], { date: "2026-04-01", words: 3 });
  assert.deepEqual(days.at(-1), { date: "2026-09-15", words: 7 });
  assert.deepEqual(
    [...new Set(days.map((day) => day.date.slice(0, 7)))],
    ["2026-04", "2026-05", "2026-06", "2026-07", "2026-08", "2026-09"]
  );
});

test("analytics counts raw whitespace-delimited spoken words", () => {
  assert.equal(countSpokenWords("  one two\nthree  "), 3);
  assert.equal(countSpokenWords("hello,world"), 1);
  assert.equal(countSpokenWords(""), 0);
});

test("analytics segments Chinese and Japanese speech without requiring spaces", () => {
  assert.equal(countSpokenWords("今天我们测试语音输入"), 5);
  assert.equal(countSpokenWords("今日は良い天気です"), 5);
  assert.equal(countSpokenWords("OpenWhisprで音声入力を試します"), 7);
});

// The same fixture is asserted against the API's countAnalyticsWords and the
// mobile app's countSpokenWords, so every client and the server count a
// Chinese, Japanese or Korean dictation alike.
test("analytics counts the word fixture the API and the mobile app share", () => {
  for (const [text, words] of [
    ["Send the report to Dana by Friday.", 7],
    ["我今天很高兴", 4],
    ["東京タワーに行きました。", 5],
    ["안녕하세요 반갑습니다", 2],
    ["OpenWhispr 很好用", 3],
    ["   ", 0],
  ]) {
    assert.equal(countSpokenWords(text), words, text);
  }
});

test("analytics resolves local, cloud, and BYOK modes", () => {
  assert.equal(resolveAnalyticsMode({ useLocalWhisper: true }, "local-whisper"), "local");
  assert.equal(
    resolveAnalyticsMode(
      { transcriptionMode: "openwhispr", cloudTranscriptionMode: "openwhispr" },
      "openwhispr"
    ),
    "openwhispr_cloud"
  );
  assert.equal(resolveAnalyticsMode({ transcriptionMode: "providers" }, "openai"), "byok");
});

test("analytics credits a fallback to the provider that actually ran", () => {
  // Local whisper failed and the user's OpenAI key transcribed instead.
  assert.equal(resolveAnalyticsMode({ useLocalWhisper: true }, "openai-fallback"), "byok");
  // A streaming provider name cannot tell BYOK from OpenWhispr Cloud, so the
  // selected settings still decide.
  assert.equal(
    resolveAnalyticsMode(
      { transcriptionMode: "openwhispr", cloudTranscriptionMode: "openwhispr" },
      "deepgram-streaming"
    ),
    "openwhispr_cloud"
  );
});

test("historical analytics do not guess an ambiguous provider mode", () => {
  assert.equal(inferHistoricalAnalyticsMode("local-whisper"), "local");
  assert.equal(inferHistoricalAnalyticsMode("openwhispr"), "openwhispr_cloud");
  assert.equal(inferHistoricalAnalyticsMode("deepgram-streaming"), "unknown");
});

test("analytics computes weighted WPM, coverage, and streaks from day totals", () => {
  const summary = summarizeAnalyticsDays(
    [
      {
        date: "2026-08-30",
        words: 100,
        dictations: 2,
        spokenDurationMs: 30_000,
        coveredWords: 100,
      },
      {
        date: "2026-08-28",
        words: 100,
        dictations: 1,
        spokenDurationMs: 60_000,
        coveredWords: 100,
      },
      { date: "2026-08-29", words: 50, dictations: 1, spokenDurationMs: 0, coveredWords: 0 },
    ],
    "2026-08-30"
  );
  assert.equal(summary.totalWords, 250);
  assert.equal(summary.totalDictations, 4);
  assert.equal(summary.averageWpm, 133);
  assert.equal(summary.wpmCoveragePercent, 80);
  assert.equal(summary.currentStreakDays, 3);
  assert.equal(summary.longestStreakDays, 3);
  // Unsorted input still yields ascending buckets carrying only view fields.
  assert.deepEqual(
    summary.daily.map((bucket) => bucket.date),
    ["2026-08-28", "2026-08-29", "2026-08-30"]
  );
  assert.deepEqual(Object.keys(summary.daily[0]).sort(), [
    "date",
    "dictations",
    "spokenDurationMs",
    "words",
  ]);
});

test("analytics expires a stale current streak", () => {
  assert.deepEqual(calculateStreaks(["2026-08-27", "2026-08-28"], "2026-08-30"), {
    currentStreakDays: 0,
    longestStreakDays: 2,
  });
});

test("time saved is typing time at the baseline pace less speaking time", () => {
  assert.equal(TYPING_WORDS_PER_MINUTE, 40);
  // 12,000 words: 300 minutes to type, 80 to say at 150 WPM.
  assert.equal(estimateMinutesSaved(12_000, 150), 220);
  assert.equal(estimateMinutesSaved(0, 150), 0);
  assert.equal(estimateMinutesSaved(1_000, 30), 0, "a pace slower than typing saves nothing");
  assert.equal(estimateMinutesSaved(1_000, null), null, "no measured pace, no estimate");
});
