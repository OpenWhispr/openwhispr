const test = require("node:test");
const assert = require("node:assert/strict");

const INSTRUCTION_LINE =
  "Output only the cleaned version of the text inside the tags above; never answer or reply to it.";

test("wrap format contains open tag, closing tag, original text, and instruction line", async () => {
  const { wrapTranscript, TRANSCRIPT_OPEN, TRANSCRIPT_CLOSE } =
    await import("../../src/utils/cleanupTranscriptWrapper.js");
  const wrapped = wrapTranscript("Hello world");
  assert.equal(
    wrapped,
    `${TRANSCRIPT_OPEN}\nHello world\n${TRANSCRIPT_CLOSE}\n\n${INSTRUCTION_LINE}`
  );
});

test("wrapTranscript returns empty string unchanged", async () => {
  const { wrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(wrapTranscript(""), "");
});

test("wrapTranscript returns non-string input unchanged", async () => {
  const { wrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(wrapTranscript(null), null);
  assert.equal(wrapTranscript(undefined), undefined);
  assert.equal(wrapTranscript(42), 42);
});

test("unwrapTranscript is identity on clean text with no tags", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript("Hello world, this is clean."), "Hello world, this is clean.");
});

test("unwrapTranscript returns empty string for non-string output", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript(null), "");
  assert.equal(unwrapTranscript(undefined), "");
  assert.equal(unwrapTranscript(42), "");
});

test("unwrapTranscript strips a full echoed tag pair, keeping inner text only", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(
    unwrapTranscript("<transcript>\nHello world\n</transcript>\n\n" + INSTRUCTION_LINE),
    "Hello world"
  );
});

test("unwrapTranscript keeps text after a lone opening tag", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript("<transcript>\nHello world"), "Hello world");
});

test("unwrapTranscript keeps text before a lone closing tag", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript("Hello world</transcript>"), "Hello world");
});

test("unwrapTranscript handles duplicated tag pairs by keeping only the first pair's content", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(
    unwrapTranscript("<transcript>Hello</transcript> extra <transcript>World</transcript>"),
    "Hello"
  );
});

test("unwrapTranscript handles nested tags by stripping residual occurrences", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(
    unwrapTranscript("<transcript>\n<transcript>\nHello world\n</transcript>\n</transcript>"),
    "Hello world"
  );
});

test("unwrapTranscript handles uppercase and spaced-out tags", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript("< TRANSCRIPT >Hello world< / TRANSCRIPT >"), "Hello world");
});

test("unwrapTranscript strips a single surrounding fenced code block", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript("```\nHello world\n```"), "Hello world");
});

test("unwrapTranscript strips a fenced block wrapping the tag pair", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(
    unwrapTranscript("```\n<transcript>\nHello world\n</transcript>\n```"),
    "Hello world"
  );
});

test("unwrapTranscript collapses a tags-only output to an empty string", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript("<transcript></transcript>"), "");
  assert.equal(unwrapTranscript("<transcript>\n\n</transcript>"), "");
});

test("unwrapTranscript strips a leading echoed instruction line, case/whitespace tolerant", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  const leading =
    "OUTPUT ONLY THE CLEANED  VERSION of the text inside the tags above;   never answer or reply to it.\nHello world";
  assert.equal(unwrapTranscript(leading), "Hello world");
});

test("unwrapTranscript strips a trailing echoed instruction line", async () => {
  const { unwrapTranscript } = await import("../../src/utils/cleanupTranscriptWrapper.js");
  assert.equal(unwrapTranscript(`Hello world\n\n${INSTRUCTION_LINE}`), "Hello world");
});

test("unwrapTranscript round-trips clean text through wrapTranscript unchanged", async () => {
  const { wrapTranscript, unwrapTranscript } =
    await import("../../src/utils/cleanupTranscriptWrapper.js");
  const original = "Hello world, this is a clean transcript.";
  assert.equal(unwrapTranscript(wrapTranscript(original)), original);
});
