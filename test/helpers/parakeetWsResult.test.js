const test = require("node:test");
const assert = require("node:assert/strict");

const {
  parseOfflineMessage,
  parseOfflineResult,
  buildSentenceTimingsFromTokens,
  parseOnlineMessages,
} = require("../../src/helpers/parakeetWsResult");

test("offline sherpa message extracts JSON text", () => {
  assert.equal(parseOfflineMessage(JSON.stringify({ text: "hello world" })), "hello world");
  assert.equal(parseOfflineMessage("2026"), "2026");
});

test("online sherpa messages keep finalized segments and latest partial", () => {
  assert.equal(
    parseOnlineMessages([
      JSON.stringify({ text: "hello", is_final: false, segment: 0 }),
      JSON.stringify({ text: "hello world", is_final: true, segment: 0 }),
      JSON.stringify({ text: "again", is_final: false, segment: 1 }),
    ]),
    "hello world again"
  );
});

test("online sherpa duplicate final keeps a newer segment partial", () => {
  assert.equal(
    parseOnlineMessages([
      JSON.stringify({ text: "hello", is_final: true, segment: 0 }),
      JSON.stringify({ text: "new partial", is_final: false, segment: 1 }),
      JSON.stringify({ text: "hello", is_final: true, segment: 0 }),
    ]),
    "hello new partial"
  );
});

test("online sherpa matching final replaces its partial", () => {
  assert.equal(
    parseOnlineMessages([
      JSON.stringify({ text: "hello", is_final: false, segment: 0 }),
      JSON.stringify({ text: "hello world", is_final: true, segment: 0 }),
    ]),
    "hello world"
  );
});

test("online sherpa parser keeps numeric final text as text", () => {
  assert.equal(
    parseOnlineMessages([JSON.stringify({ text: "2026", is_final: true, segment: 0 })]),
    "2026"
  );
});

test("online sherpa parser ignores JSON scalar control messages", () => {
  assert.equal(
    parseOnlineMessages([
      "null",
      "true",
      JSON.stringify({ text: "hello", is_final: true, segment: 0 }),
    ]),
    "hello"
  );
});

test("online sherpa parser keeps latest partial before ignored trailing messages", () => {
  assert.equal(
    parseOnlineMessages([
      JSON.stringify({ text: "hello", is_final: false, segment: 0 }),
      "null",
      JSON.stringify({ text: "", is_final: false, segment: 0 }),
    ]),
    "hello"
  );
});

test("online sherpa parser tolerates non-string text payloads", () => {
  assert.equal(
    parseOnlineMessages([JSON.stringify({ text: 2026, is_final: true, segment: 0 })]),
    "2026"
  );
});

test("online sherpa parser keeps the latest text when a segment is refined", () => {
  assert.equal(
    parseOnlineMessages([
      JSON.stringify({ text: "the quick", is_final: true, segment: 0 }),
      JSON.stringify({ text: "brown", is_final: true, segment: 1 }),
      JSON.stringify({ text: "the quick fox", is_final: true, segment: 0 }),
    ]),
    "the quick fox brown"
  );
});

test("online sherpa parser treats an identical duplicate final as a no-op", () => {
  assert.equal(
    parseOnlineMessages([
      JSON.stringify({ text: "hello", is_final: true, segment: 0 }),
      JSON.stringify({ text: "world", is_final: true, segment: 1 }),
      JSON.stringify({ text: "hello", is_final: true, segment: 0 }),
    ]),
    "hello world"
  );
});

test("online sherpa parser suppresses a partial for an already-finalized segment", () => {
  assert.equal(
    parseOnlineMessages([
      JSON.stringify({ text: "done", is_final: true, segment: 0 }),
      JSON.stringify({ text: "late partial", is_final: false, segment: 0 }),
    ]),
    "done"
  );
});

test("parseOfflineResult and buildSentenceTimingsFromTokens map multi-sentence subword tokens to millisecond spans", () => {
  const raw = JSON.stringify({
    text: "Where did that come from? That came from Marco Rubio.",
    tokens: [
      " Where",
      " did",
      " that",
      " come",
      " from",
      "?",
      " That",
      " came",
      " from",
      " Marco",
      " Rubio",
      ".",
    ],
    timestamps: [0.12, 0.36, 0.56, 0.76, 0.96, 1.16, 1.84, 2.08, 2.32, 2.56, 2.92, 3.36],
    durations: [0.2, 0.16, 0.16, 0.16, 0.18, 0.08, 0.2, 0.2, 0.2, 0.32, 0.4, 0.08],
  });
  const parsed = parseOfflineResult(raw, "nemo_transducer");
  assert.equal(parsed.text, "Where did that come from? That came from Marco Rubio.");
  assert.equal(parsed.tokenTimings.length, 12);

  const spans = buildSentenceTimingsFromTokens(parsed.text, parsed.tokenTimings);
  assert.deepEqual(spans, [
    { text: "Where did that come from?", startOffsetMs: 120, endOffsetMs: 1240 },
    { text: "That came from Marco Rubio.", startOffsetMs: 1840, endOffsetMs: 3440 },
  ]);

  assert.equal(
    buildSentenceTimingsFromTokens("Single sentence only.", parsed.tokenTimings),
    null,
    "single-sentence chunks skip timing metadata"
  );
});
