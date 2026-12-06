const test = require("node:test");
const assert = require("node:assert/strict");
const {
  splitPasteChunks,
  PASTE_CHUNK_MAX_CHARS,
  PASTE_CHUNK_MAX_LINE_BREAKS,
} = require("../../src/helpers/pasteChunks");

const lineBreaks = (text) => (text.match(/\r\n|\r|\n/g) || []).length;

function assertPieces(text, pieces, options = {}) {
  const maxChars = options.maxChars ?? PASTE_CHUNK_MAX_CHARS;
  const maxLineBreaks = options.maxLineBreaks ?? PASTE_CHUNK_MAX_LINE_BREAKS;
  assert.equal(pieces.join(""), text);
  for (const piece of pieces) {
    assert.ok(piece.length > 0);
    assert.ok(piece.length <= maxChars, `piece of ${piece.length} characters`);
    assert.ok(lineBreaks(piece) <= maxLineBreaks, `piece with ${lineBreaks(piece)} line breaks`);
  }
}

test("text within both limits is one piece", () => {
  assert.deepEqual(splitPasteChunks("Hello world"), ["Hello world"]);
  assert.deepEqual(splitPasteChunks("a\nb\nc"), ["a\nb\nc"]);
  const full = "x".repeat(PASTE_CHUNK_MAX_CHARS);
  assert.deepEqual(splitPasteChunks(full), [full]);
});

test("empty and non-string input pass through", () => {
  assert.deepEqual(splitPasteChunks(""), [""]);
  assert.deepEqual(splitPasteChunks(undefined), [undefined]);
});

test("long prose splits after a space and joins back exactly", () => {
  const text = Array.from({ length: 400 }, (_, index) => `word${index}`).join(" ");
  const pieces = splitPasteChunks(text);
  assertPieces(text, pieces);
  assert.ok(pieces.length > 1);
  for (const piece of pieces.slice(0, -1)) assert.match(piece, / $/);
});

test("a piece holds at most the allowed line breaks and ends after one", () => {
  const text = "One.\n\nTwo.\n\nThree.\n\nFour.";
  const pieces = splitPasteChunks(text);
  assertPieces(text, pieces);
  assert.deepEqual(pieces, ["One.\n\n", "Two.\n\n", "Three.\n\nFour."]);
});

test("a CRLF pair counts as one line break and is never split", () => {
  const text = "a\r\nb\r\nc\r\nd";
  assert.deepEqual(splitPasteChunks(text), ["a\r\nb\r\n", "c\r\nd"]);

  const atLimit = "x".repeat(PASTE_CHUNK_MAX_CHARS - 1) + "\r\n" + "y".repeat(10);
  const pieces = splitPasteChunks(atLimit);
  assertPieces(atLimit, pieces);
  for (const piece of pieces) {
    assert.ok(!piece.endsWith("\r") || !piece.startsWith("\n"));
  }
  assert.ok(pieces.every((piece) => !piece.startsWith("\n")));
});

test("text without spaces is cut hard, never inside a surrogate pair", () => {
  const text = "a" + "😀".repeat(PASTE_CHUNK_MAX_CHARS);
  const pieces = splitPasteChunks(text);
  assertPieces(text, pieces);
  for (const piece of pieces) {
    assert.equal(piece, piece.toWellFormed());
  }

  const cjk = "漢".repeat(PASTE_CHUNK_MAX_CHARS * 2 + 5);
  const cjkPieces = splitPasteChunks(cjk);
  assertPieces(cjk, cjkPieces);
  assert.deepEqual(
    cjkPieces.map((piece) => piece.length),
    [PASTE_CHUNK_MAX_CHARS, PASTE_CHUNK_MAX_CHARS, 5]
  );
});

test("custom limits apply", () => {
  const text = "aa bb cc dd ee";
  const pieces = splitPasteChunks(text, { maxChars: 6 });
  assertPieces(text, pieces, { maxChars: 6 });
  assert.deepEqual(pieces, ["aa bb ", "cc dd ", "ee"]);

  const lines = "1\n2\n3";
  assert.deepEqual(splitPasteChunks(lines, { maxLineBreaks: 1 }), ["1\n", "2\n3"]);
});
