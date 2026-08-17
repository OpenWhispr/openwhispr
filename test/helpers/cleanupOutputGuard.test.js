const test = require("node:test");
const assert = require("node:assert/strict");

const importGuard = () => import("../../src/utils/cleanupOutputGuard.js");

test("accepts output shorter than input unconditionally", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "Um, so I think we should, like, go with option two";
  const output = "I think we should go with option two";
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, true);
});

test("accepts output equal in length to input unconditionally", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "hello world";
  const output = "Hello world";
  assert.equal(input.length, output.length);
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, true);
  assert.equal(result.reason, null);
});

test("rejects the recorded Spanish reply-instead-of-cleanup regression", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "Vamos con el diagnóstico de nuevo desde cero";
  const output =
    "Vamos a comenzar de nuevo con el diagnóstico desde el principio. ¿Cuál es el problema que estás experimentando?";
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "growth_exceeds_bound");
  assert.equal(result.metrics.inputLength, 44);
  assert.equal(result.metrics.outputLength, 111);
  assert.equal(result.metrics.maxAllowedLength, 68);
});

test("accepts legitimate growth on long input with low novelty", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const base =
    "the quarterly revenue projections need to be reviewed before the meeting tomorrow afternoon with the finance team so we can finalize the budget allocations for next year and make sure everyone is aligned on the numbers before presenting to the board of directors next week during the annual review session";
  let input = base;
  while (input.length < 500) input += " " + base;
  input = input.slice(0, 500);
  const output = input + ", and prepare a short executive brief.";
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, true);
});

test("rejects a short novel reply that stays within the growth bound", async () => {
  const { evaluateCleanupOutput, CLEANUP_GROWTH_SLACK_CHARS, CLEANUP_GROWTH_FRACTION } =
    await importGuard();
  const input = "Please schedule a meeting for tomorrow at three pm";
  const output = "Sure thing I will get that meeting booked for you right away";
  // Sanity: output must be within the growth bound but still be rejected.
  const maxAllowed =
    input.length +
    Math.max(CLEANUP_GROWTH_SLACK_CHARS, Math.ceil(input.length * CLEANUP_GROWTH_FRACTION));
  assert.ok(output.length <= maxAllowed);
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "excessive_novel_content");
});

test("accepts grown output with fewer than 4 unique tokens (novelty skipped)", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "yes";
  const output = "Yes yes yes indeed";
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, true);
});

test("rejects empty or whitespace-only output", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "Please clean this transcript up";
  const result = evaluateCleanupOutput(input, "   ");
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "empty_output");
});

test("rejects a non-Spanish, non-English reply purely on growth/novelty math", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "Привет как дела";
  const output =
    "Здравствуйте! Сегодня отличная погода, и я думаю, что мы могли бы прогуляться в парке позже.";
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, false);
  assert.ok(["growth_exceeds_bound", "excessive_novel_content"].includes(result.reason));
});

test("rejects a Chinese chat-style reply within the growth bound (novelty via CJK segmentation)", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "今天天气怎么样";
  const output = "今天天气很好，你想去公园散步吗";
  assert.ok(output.length <= input.length + 24);
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, false);
  assert.equal(result.reason, "excessive_novel_content");
});

test("rejects a Japanese chat-style reply within the growth bound", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "明日の会議は何時ですか";
  const output = "申し訳ありませんが、予定情報にアクセスできません";
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, false);
  assert.ok(["growth_exceeds_bound", "excessive_novel_content"].includes(result.reason));
});

test("accepts a legitimate Chinese cleanup that only adds punctuation", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "今天天气很好 我们去公园散步吧";
  const output = "今天天气很好，我们去公园散步吧。";
  const result = evaluateCleanupOutput(input, output);
  assert.equal(result.accepted, true);
});

test("accepts any output when input is a non-string value (never throws)", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  assert.doesNotThrow(() => evaluateCleanupOutput(null, "anything at all"));
  assert.doesNotThrow(() => evaluateCleanupOutput(undefined, "anything at all"));
  assert.doesNotThrow(() => evaluateCleanupOutput(42, "anything at all"));
  const resultNull = evaluateCleanupOutput(null, "anything at all");
  assert.equal(resultNull.accepted, true);
  const resultNumber = evaluateCleanupOutput(42, "anything at all");
  assert.equal(resultNumber.accepted, true);
});

test("accepts any output when input is an empty string", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const result = evaluateCleanupOutput("", "anything at all, however long it grew to be");
  assert.equal(result.accepted, true);
});

test("REQ-4: filler removal is accepted (shrink)", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "Um, so I think we should, like, go with option two";
  const output = "I think we should go with option two";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});

test("REQ-4: punctuation added with small growth is accepted", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "hello how are you today";
  const output = "Hello, how are you today?";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});

test("REQ-4: spoken-punctuation conversion is accepted (shrink)", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "send the report comma then follow up period";
  const output = "Send the report, then follow up.";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});

test("REQ-4: self-correction is accepted (shrink)", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "meet at three no wait four pm";
  const output = "meet at four pm";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});

test("REQ-4: dictionary spelling correction near-equal length is accepted", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "i use open whisper every day";
  const output = "I use OpenWhispr every day";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});

test("REQ-4: short input gaining punctuation is accepted, distinct from the rejection fixture", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "ok lets go";
  const output = "Ok, lets go.";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});

test("REQ-4: French filler removal is accepted", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "euh je pense qu on devrait euh faire ca";
  const output = "je pense qu on devrait faire ca";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});

test("REQ-4: German capitalization/punctuation-only fix is accepted", async () => {
  const { evaluateCleanupOutput } = await importGuard();
  const input = "guten morgen wie geht es dir";
  const output = "Guten Morgen, wie geht es dir?";
  assert.equal(evaluateCleanupOutput(input, output).accepted, true);
});
