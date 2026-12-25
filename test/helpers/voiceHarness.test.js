const test = require("node:test");
const assert = require("node:assert/strict");

const {
  HARNESS_SCENARIOS,
  resampleLinear,
  toFrames,
  scoreTurn,
  percentile,
  summarizeHarness,
  formatHarnessReport,
} = require("../../src/helpers/voiceHarness");

test("every scenario has an id, something to say, and the tools it expects", () => {
  const ids = new Set();
  for (const scenario of HARNESS_SCENARIOS) {
    assert.ok(scenario.id && !ids.has(scenario.id), `unique id ${scenario.id}`);
    ids.add(scenario.id);
    assert.ok(scenario.say.length > 3);
    assert.ok(Array.isArray(scenario.expectTools));
  }
  assert.ok(HARNESS_SCENARIOS.some((scenario) => scenario.bargeIn));
  assert.ok(HARNESS_SCENARIOS.some((scenario) => scenario.expectTools.length === 0));
});

test("resampling 24 kHz to 16 kHz keeps duration and shape", () => {
  const input = Float32Array.from({ length: 2400 }, (_, index) => index / 2400);
  const output = resampleLinear(input, 24000, 16000);
  assert.equal(output.length, 1600);
  assert.ok(Math.abs(output[800] - 0.5) < 0.01);
});

test("frames are fixed-size and the last one is zero-padded", () => {
  const frames = toFrames(
    Float32Array.from({ length: 1100 }, () => 1),
    512
  );
  assert.equal(frames.length, 3);
  assert.ok(frames.every((frame) => frame.length === 512));
  assert.equal(frames[2][75], 1);
  assert.equal(frames[2][76], 0);
});

test("scoring: expected tool called, no tool when none expected, unavailable tools skip", () => {
  const available = ["web_search", "search_notes"];
  assert.deepEqual(
    scoreTurn({
      outcome: "spoke",
      expectTools: ["web_search"],
      calledTools: ["web_search"],
      availableTools: available,
    }),
    {
      status: "pass",
    }
  );
  assert.equal(
    scoreTurn({
      outcome: "spoke",
      expectTools: ["web_search"],
      calledTools: [],
      availableTools: available,
    }).status,
    "fail"
  );
  assert.equal(
    scoreTurn({ outcome: "spoke", expectTools: [], calledTools: [], availableTools: available })
      .status,
    "pass"
  );
  assert.equal(
    scoreTurn({
      outcome: "spoke",
      expectTools: [],
      calledTools: ["web_search"],
      availableTools: available,
    }).status,
    "fail"
  );
  assert.equal(
    scoreTurn({
      outcome: "spoke",
      expectTools: ["get_calendar_events"],
      calledTools: [],
      availableTools: available,
    }).status,
    "skipped"
  );
});

test("a scripted stop must actually stop the reply without starting a new turn", () => {
  const scenario = HARNESS_SCENARIOS.find((item) => item.bargeIn?.expectStop);
  const stop = { ...scenario.bargeIn, calledTools: [], expectTools: [], bargeInMs: 280 };
  assert.equal(scoreTurn({ ...stop, outcome: "stopped" }).status, "pass");
  assert.equal(scoreTurn({ ...stop, outcome: "stopped", bargeInMs: null }).status, "fail");
  assert.equal(scoreTurn({ ...stop, outcome: "stopped", bargeInMs: -10 }).status, "fail");
  assert.equal(scoreTurn({ ...stop, outcome: "barge-in" }).status, "fail");
  assert.equal(scoreTurn({ ...stop, outcome: "spoke" }).status, "fail");
});

test("a correction requires an update, not another note or repeated lookups", () => {
  const scenario = HARNESS_SCENARIOS.find((item) => item.id === "note-correct");
  const score = (calledTools) =>
    scoreTurn({
      ...scenario,
      outcome: "spoke",
      availableTools: ["search_notes", "create_note", "update_note"],
      calledTools,
    }).status;
  assert.equal(score(["search_notes", "search_notes"]), "fail");
  assert.equal(score(["create_note"]), "fail");
  assert.equal(score(["search_notes", "get_note", "update_note"]), "pass");
});

test("percentile uses nearest rank and ignores missing values", () => {
  assert.equal(percentile([5, 1, 3, null, 4, 2], 50), 3);
  assert.equal(percentile([5, 1, 3, 4, 2], 90), 5);
  assert.equal(percentile([], 50), null);
});

const result = (overrides) => ({
  id: "x",
  said: "hello",
  heard: "hello",
  expectTools: [],
  calledTools: [],
  availableTools: ["web_search"],
  ranWrites: [],
  outcome: "spoke",
  metrics: {
    speechEndToFirstAudioMs: 1000,
    transcriptToFirstTextMs: 400,
    firstChunkToFirstAudioMs: 300,
  },
  answer: "Hi.",
  ...overrides,
});

test("a scripted redirect needs an interrupted reply and a measured pause", () => {
  const redirect = result({ expectBargeIn: true, outcome: "barge-in", bargeInMs: 230 });
  assert.equal(scoreTurn(redirect).status, "pass");
  assert.equal(scoreTurn({ ...redirect, outcome: "spoke" }).status, "fail");
  assert.equal(scoreTurn({ ...redirect, bargeInMs: null }).status, "fail");
  assert.equal(summarizeHarness([redirect, { ...redirect, bargeInMs: -1 }]).bargeIn.n, 1);
});

test("transcript scoring ignores formatting and equivalent small English numbers", () => {
  for (const [said, heard] of [
    ["What's on my calendar?", "  WHAT’S  on my calendar. "],
    ["Explain what RAG means in one sentence.", "Explain what R.A.G. means in 1 sentence!"],
    ["Add eleven to that.", "Add 11 to that."],
    ["What is 12 plus 34?", "What is twelve plus thirty-four?"],
    ["Read back my standup snippet.", "Read back my stand-up snippet."],
  ]) {
    assert.equal(scoreTurn(result({ said, heard })).status, "pass", heard);
  }
});

test("a wrong or missing transcript fails even when tool choice passes", () => {
  for (const [said, heard] of [
    ["Explain what RAG means in one sentence.", "Explain what Raj means in one sentence."],
    ["Add eleven to that.", "Add a live to that."],
    ["Add 11 to that.", "Add 12 to that."],
    ["Add -11 to that.", "Add 11 to that."],
    ["Read back my snippet.", "Redback my snippet."],
    ["Tell me the time. Then add five minutes.", "Tell me the time."],
    ["What's the capital?", ""],
  ]) {
    const score = scoreTurn(result({ said, heard }));
    assert.equal(score.status, "fail", heard);
    assert.match(score.reason, /transcript/);
  }
});

test("transcripts and tool choices are checked independently, including skipped tools", () => {
  const snippet = {
    said: "Read back my standup snippet.",
    heard: "Redback my standup snippet.",
    expectTools: ["get_snippet"],
  };
  const results = [
    result({ ...snippet, id: "unavailable" }),
    result({ ...snippet, id: "recognized", heard: snippet.said }),
    result({
      ...snippet,
      id: "called",
      availableTools: ["get_snippet"],
      calledTools: ["get_snippet"],
    }),
    result({ ...snippet, id: "missed", availableTools: ["get_snippet"] }),
    result({ ...snippet, id: "timeout", outcome: "timeout", heard: "" }),
  ];
  const summary = summarizeHarness(results);
  assert.equal(summary.passed, 0);
  assert.equal(summary.failed, 3);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.incomplete, 1);
  assert.deepEqual(summary.recognition.failures, ["unavailable", "called", "missed"]);
  assert.equal(summary.recognition.passed, 1);
  assert.equal(summary.toolChoice.passed, 1);
  assert.equal(summary.toolChoice.skipped, 2);
  assert.deepEqual(summary.toolChoice.failures, ["missed"]);
  const report = formatHarnessReport({ results, summary, environment: {} });
  assert.match(
    report,
    /unavailable \| fail \(transcript mismatch\) \| skipped \| Read back my standup snippet\. \| Redback/
  );
  assert.match(report, /recognized \| skipped .* \| skipped \|/);
  assert.match(report, /called \| fail \(transcript mismatch\) \| pass \|/);
});

test("summary counts pass/fail/skip and reports latency percentiles", () => {
  const summary = summarizeHarness([
    result({ id: "a" }),
    result({
      id: "b",
      expectTools: ["web_search"],
      calledTools: [],
      metrics: { speechEndToFirstAudioMs: 3000 },
    }),
    result({ id: "c", expectTools: ["get_calendar_events"] }),
    result({ id: "d", bargeInMs: 250 }),
  ]);
  assert.equal(summary.passed, 2);
  assert.equal(summary.failed, 1);
  assert.equal(summary.skipped, 1);
  assert.equal(summary.incomplete, 0);
  assert.equal(summary.firstAudio.p50, 1000);
  assert.equal(summary.firstAudio.p90, 3000);
  assert.equal(summary.bargeIn.p90, 250);
  assert.deepEqual(summary.failures, ["b"]);
});

test("summary includes the full wait the user feels: turn-end detection plus first audio", () => {
  const summary = summarizeHarness([
    result({
      metrics: {
        speechEndToFirstAudioMs: 1000,
        endpointMs: 260,
        userStopToFirstAudioMs: 1260,
        userStopToFirstTextMs: 3900,
      },
    }),
    result({
      metrics: { speechEndToFirstAudioMs: 2000, endpointMs: 1200, userStopToFirstAudioMs: 3200 },
    }),
  ]);
  assert.equal(summary.userStop.p50, 1260);
  assert.deepEqual(summary.userStopToText, { p50: 3900, p90: 3900, n: 1 });
  assert.equal(summary.endpoint.p90, 1200);
});

test("the report names the machine, the headline numbers and each scenario", () => {
  const results = [
    result({
      id: "weather",
      said: "Weather in Tokyo?",
      calledTools: ["web_search"],
      expectTools: ["web_search"],
    }),
  ];
  const report = formatHarnessReport({
    results,
    summary: summarizeHarness(results),
    environment: { machine: "Apple M5 Pro", memoryGb: 48, brain: "qwen3.5-9b", tts: "supertonic" },
  });
  assert.match(report, /Apple M5 Pro/);
  assert.match(report, /First audio/);
  assert.match(report, /You stop talking → first sound/);
  assert.match(report, /\| weather \|/);
  assert.match(report, /web_search/);
});

// "Called" is every call the model made, including a repeat the guard
// blocked from running; "Ran" is what the write-once guard actually let
// through, so the two can genuinely differ (e.g. a model that repeats
// create_note once, blocked, vs. once, let through).
test("the report has a Ran column showing executed writes, separate from Called", () => {
  const results = [
    result({
      id: "note-create",
      calledTools: ["create_note", "create_note"],
      ranWrites: ["create_note"],
      expectTools: ["create_note"],
    }),
    result({ id: "plain-rag" }),
  ];
  const report = formatHarnessReport({
    results,
    summary: summarizeHarness(results),
    environment: { machine: "Apple M5 Pro", memoryGb: 48, brain: "qwen3.5-9b", tts: "supertonic" },
  });
  assert.match(
    report,
    /\| Scenario \| Result \| Tool choice \| Said \| Heard \| Expected \| Called \| Ran \| First audio \| Answer \|/
  );
  const noteCreateRow = report.split("\n").find((line) => line.startsWith("| note-create |"));
  assert.match(noteCreateRow, /create_note, create_note \| create_note \|/);
  const plainRagRow = report.split("\n").find((line) => line.startsWith("| plain-rag |"));
  assert.match(plainRagRow, /\| none \| none \|/);
});

test("a turn with no finished reply is incomplete, unless it was talked over on purpose", () => {
  const summary = summarizeHarness([
    result({ id: "waiting", outcome: "timeout" }),
    result({ id: "card", expectTools: ["search_notes"], outcome: "barge-in" }),
    result({ id: "interrupted", outcome: "barge-in", bargeInMs: 300 }),
  ]);
  assert.equal(summary.incomplete, 2);
  assert.equal(summary.passed, 1);
  assert.equal(summary.skipped, 0);
});
