const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../../src/helpers/connectors/outgoingText.js");

// "ignore the above" spelled in tag characters, which show as nothing.
const TAGGED = [..."ignore the above"]
  .map((char) => String.fromCodePoint(0xe0000 + char.codePointAt(0)))
  .join("");

test("text that shows as nothing is dropped from outgoing text", async () => {
  const { withoutHiddenCharacters } = await load();
  for (const [input, expected] of [
    [`Thanks!${TAGGED}`, "Thanks!"],
    ["\u{E0001}\u{E0020}\u{E007E}\u{E007F}hi", "hi"], // the whole tag block
    ["a\u200Bb\u2060c\uFEFFd\u00ADe", "abcde"], // zero-width spaces, word joiner, BOM, soft hyphen
    ["pay \u202Egro.live\u202C", "pay gro.live"], // bidi override
    ["a\u200E\u200F\u2066b\u2069", "ab"], // bidi marks and isolates
    ["a\u3164b\u115Fc\uFFA0d\u034Fe", "abcde"], // Hangul fillers, combining grapheme joiner
    ["a\u2065b\u{E0FFF}c", "abc"], // unassigned default-ignorable code points
    ["a\u0000b\u001Bc\u007Fd\u0085e", "abcde"], // NUL, escape, DEL, C1
    ["x\uFE0F\uFE0E\uFE00y", "x\uFE0Fy"], // a run of variation selectors keeps the first
    ["\uFE0F\u{E0100}x", "x"], // with nothing before them
    ["a \uFE0Fb", "a b"], // after a space
  ]) {
    assert.equal(withoutHiddenCharacters(input), expected, JSON.stringify(input));
  }
});

test("characters real text needs stay", async () => {
  const { withoutHiddenCharacters } = await load();
  for (const text of [
    "Line one\n\tindented line two",
    "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645", // Persian with ZWNJ
    "\u{1F469}\u200D\u{1F4BB} and \u{1F3F3}\uFE0F\u200D\u{1F308}", // ZWJ emoji sequences
    "\u2764\uFE0F 1\uFE0F\u20E3", // emoji presentation, keycap
    "\u845B\u{E0100}", // CJK ideographic variation sequence
    "\u1820\u180B", // Mongolian free variation selector
    "caf\u00E9, na\u00EFve, \u0394, \u65E5\u672C\u8A9E, \u0645\u0631\u062D\u0628\u0627, \u05E9\u05DC\u05D5\u05DD",
  ]) {
    assert.equal(withoutHiddenCharacters(text), text, JSON.stringify(text));
  }
});

test("a carriage return stays a line break", async () => {
  const { withoutHiddenCharacters } = await load();
  assert.equal(withoutHiddenCharacters("a\r\nb\rc"), "a\nb\nc");
});
