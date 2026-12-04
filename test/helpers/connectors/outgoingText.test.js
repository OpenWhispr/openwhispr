const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../../src/helpers/connectors/outgoingText.js");

// Written with \u{...} escapes: none of these characters can be seen.
// "ignore the above" spelled in tag characters, which show as nothing.
const TAGGED = [..."ignore the above"]
  .map((char) => String.fromCodePoint(0xe0000 + char.codePointAt(0)))
  .join("");

test("text that shows as nothing is dropped from outgoing text", async () => {
  const { withoutHiddenCharacters } = await load();
  for (const [input, expected] of [
    [`Thanks!${TAGGED}`, "Thanks!"],
    ["\u{E0001}\u{E0020}\u{E007E}\u{E007F}hi", "hi"], // the whole tag block
    ["a\u{200B}b\u{2060}c\u{FEFF}d\u{00AD}e", "abcde"], // zero-width spaces, word joiner, BOM, soft hyphen
    ["pay \u{202E}gro.live\u{202C}", "pay gro.live"], // bidi override
    ["a\u{2066}b\u{2069}", "ab"], // bidi isolates
    ["a\u{3164}b\u{115F}c\u{FFA0}d\u{034F}e", "abcde"], // Hangul fillers, combining grapheme joiner
    ["a\u{2065}b\u{E0FFF}c", "abc"], // unassigned default-ignorable code points
    ["a\u{0000}b\u{001B}c\u{007F}d\u{0085}e", "abcde"], // NUL, escape, DEL, C1
    ["a\u{FFFC}b", "ab"], // object replacement character
    // Variation selectors other than the two emoji ones carry bits after any letter.
    ["x\u{FE00}y\u{FE0D}z\u{E0100}w\u{180B}v", "xyzwv"],
    ["\u{845B}\u{E0100}", "\u{845B}"],
    // Shaping characters beside ASCII only: nothing for them to shape.
    ["a\u{200D}b\u{200C}c\u{FE0F}d\u{200E}e\u{200F}f\u{061C}g", "abcdefg"],
    ["x\u{FE0F}", "x"],
    // Joiners only after a script they shape, or between two emoji.
    ["\u{4E00}\u{200D}\u{200C}\u{200D}\u{4E8C}", "\u{4E00}\u{4E8C}"],
    ["\u{4E2D}\u{200D}\u{6587} caf\u{E9}\u{200C}s", "\u{4E2D}\u{6587} caf\u{E9}s"],
    ["\u{1F600}\u{200D}a \u{1F600}\u{200D}", "\u{1F600}a \u{1F600}"],
    // Variation selectors only after an emoji.
    ["\u{E9}\u{FE0F} \u{4E00}\u{FE0E}", "\u{E9} \u{4E00}"],
    // One per run, and only where it shapes something.
    ["\u{0645}\u{200C}\u{200D}\u{200C}\u{062E}", "\u{0645}\u{200C}\u{062E}"],
    // Direction marks: none on a line without right-to-left text, and none
    // between two letters, where they change nothing. Localized numbers keep
    // theirs only on a right-to-left line (tested below).
    ["x\u{200E} \u{200F}! a\u{061C}. 1\u{200E}2", "x ! a. 12"],
    ["x \u{200E}1 \u{200F}2 \u{061C}3 1\u{200F}/2 5\u{200E}%\u{200E}", "x 1 2 3 1/2 5%"],
    ["Budget: \u{200E}$100 Growth 5\u{200E}%\u{200E}", "Budget: $100 Growth 5%"],
    ["\u{4E2D}\u{200E}\u{6587} \u{E9}\u{200F}!", "\u{4E2D}\u{6587} \u{E9}!"],
    ["\u{5E9}\u{200F}\u{5DC} \u{5E9}\u{200E}A", "\u{5E9}\u{5DC} \u{5E9}A"],
    ["\u{5E9}\u{5DC}\nx \u{200E}!", "\u{5E9}\u{5DC}\nx !"], // only the right-to-left line counts
    ["\u{2764}\u{FE0F}\u{FE0F}\u{FE0E}", "\u{2764}\u{FE0F}"],
    // A flag that isn't one of the three recommended loses its tags.
    ["\u{1F3F4}\u{E0061}\u{E0062}\u{E007F}", "\u{1F3F4}"],
    ["\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E0067}\u{E007F}", "\u{1F3F4}"],
  ]) {
    assert.equal(withoutHiddenCharacters(input), expected, JSON.stringify(input));
  }
});

test("characters real text needs stay", async () => {
  const { withoutHiddenCharacters } = await load();
  for (const text of [
    "Line one\n\tindented line two",
    "\u{0645}\u{06CC}\u{200C}\u{062E}\u{0648}\u{0627}\u{0647}\u{0645}", // Persian with ZWNJ
    "\u{1F469}\u{200D}\u{1F4BB}", // a ZWJ emoji sequence
    "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}", // family
    "\u{1F3F3}\u{FE0F}\u{200D}\u{1F308}", // rainbow flag: VS16 + ZWJ as a pair
    "\u{2764}\u{FE0F}\u{200D}\u{1F525}", // heart on fire
    "\u{2764}\u{FE0F} 1\u{FE0F}\u{20E3}", // emoji presentation, keycap
    "\u{0627}\u{200F}, abc", // a direction mark between Arabic and punctuation
    "\u{5E9}\u{5DC}\u{5D5}\u{5DD} \u{200F}(1)", // Hebrew before a parenthesised number
    "\u{915}\u{94D}\u{200D}\u{937}", // Devanagari conjunct with ZWJ
    "\u{D30}\u{D4D}\u{200D}", // Malayalam chillu
    "\u{1F3C3}\u{200D}\u{2642}\u{FE0F} \u{1F469}\u{1F3FD}\u{200D}\u{1F4BB}", // gender and skin tone
    "\u{263A}\u{FE0E} #\u{FE0F}\u{20E3} \u{A9}\u{FE0F}", // text presentation, keycap, ©
    "\u{0600}\u{0661}\u{0662} \u{06DD}\u{0663}", // Arabic signs that draw
    // The England, Scotland and Wales flags.
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}",
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}",
    "\u{1F3F4}\u{E0067}\u{E0062}\u{E0077}\u{E006C}\u{E0073}\u{E007F}",
    "caf\u{E9}, na\u{EF}ve, \u{394}, \u{65E5}\u{672C}\u{8A9E}, \u{5E9}\u{5DC}\u{5D5}\u{5DD}",
  ]) {
    assert.equal(withoutHiddenCharacters(text), text, JSON.stringify(text));
  }
});

test("ZWNJ and ZWJ shape only after a letter of a joining script, ZWNJ only before one", async () => {
  const { withoutHiddenCharacters } = await load();
  // Kept: Persian half-space, an Indic conjunct and a Malayalam chillu.
  for (const text of ["می\u{200C}خواهم", "क्\u{200D}ष", "ന്\u{200D} ok"]) {
    assert.equal(withoutHiddenCharacters(text), text);
  }
  // Dropped after punctuation the joining scripts share: the CJK full stop
  // (Mongolian), a danda, the Arabic comma and U+202F.
  assert.equal(withoutHiddenCharacters("你好。\u{200C}"), "你好。");
  assert.equal(withoutHiddenCharacters("नमस्ते।\u{200C}ok"), "नमस्ते।ok");
  assert.equal(withoutHiddenCharacters("سلام،\u{200D}x"), "سلام،x");
  assert.equal(withoutHiddenCharacters("Bonjour\u{202F}\u{200C}!"), "Bonjour\u{202F}!");
  // A ZWNJ with no letter after it keeps nothing apart.
  assert.equal(withoutHiddenCharacters("سلام\u{200C} ok"), "سلام ok");
});

test("every line break becomes a line feed", async () => {
  const { withoutHiddenCharacters } = await load();
  assert.equal(withoutHiddenCharacters("a\r\nb\rc\u{2028}d\u{2029}e"), "a\nb\nc\nd\ne");
});

test("localized dates, percentages and amounts retain their reading order on every pass", async () => {
  const { withoutHiddenCharacters } = await load();
  // Representative Intl output, independent of the locale data installed on the host.
  for (const value of [
    "3\u{200F}/12\u{200F}/2026", // ar-AE date
    "\u{200E}-5%", // he percent
    "\u{200E}-5K\u{200F} – 8K\u{200F}", // he compact range
    "\u{200E}-5\u{200E}%\u{200E}", // ar-AE percent
    "\u{200F}\u{200E}-5.00\u{00A0}\u{200F}$", // he currency
    "\u{061C}-\u{200F}٥٫٠٠\u{00A0}US$", // ar-EG currency
    "\u{200E}-Rs\u{00A0}500 – Rs\u{00A0}800", // ur-PK signed range
    "\u{200E}-AED\u{00A0}500.00 – \u{200E}+AED\u{00A0}800.00",
    "\u{200E}-\u{200E}CA$500.00", // ur-IN qualified symbol
    "\u{200E}-F\u{202F}CFA\u{00A0}500", // narrow space in the abbreviation
    "\u{200E}+\u{200E}$CA\u{00A0}۸۰۰٫۰۰", // fa
    "\u{200E}+\u{200E}Fr.\u{200E}\u{00A0}۸۰۰٫۰۰ – \u{200E}−\u{200E}Fr.\u{200E}\u{00A0}۵۰۰٫۰۰", // fa CHF range
    "(۵۰۰٫۰۰\u{00A0}Fr.\u{200E})", // fa CHF accounting suffix
    "\u{200E}(AED\u{00A0}۵۰۰٫۰۰)", // fa accounting negative
    "\u{200E}+\u{061C}800.00\u{00A0}د.إ.\u{200F}", // ar-AE accounting positive
    "\u{200F}\u{200E}-500.00\u{00A0}د.إ.\u{200F}", // ar-AE currency suffix
    "\u{200F}\u{200E}-500.00\u{00A0}\u{200F}\u{200E}CN¥\u{200E}", // he
  ]) {
    // Kept on a line with right-to-left text, the only place they set
    // reading order.
    for (const text of [`التاريخ ${value}`, `השינוי הוא ${value}`, `تبدیلی ${value}`]) {
      const prepared = withoutHiddenCharacters(text);
      assert.equal(prepared, text);
      assert.equal(withoutHiddenCharacters(prepared), text);
    }
    // Alone on a line, or opening a paragraph after right-to-left text, a
    // value keeps its marks only when it has right-to-left characters of its
    // own; otherwise it reads left to right without them.
    const rightToLeft = /[\u{0590}-\u{060B}\u{060D}-\u{08FF}]/u.test(value);
    const alone = rightToLeft ? value : value.replace(/[\u{200E}\u{200F}\u{061C}]/gu, "");
    assert.equal(withoutHiddenCharacters(value), alone);
    assert.equal(withoutHiddenCharacters(`שלום\n${value}`), `שלום\n${alone}`);
  }
  for (const [value, expected] of [
    ["\u{200F}\u{200E}-1,234.50\u{00A0}\u{200F}$", "-1,234.50\u{00A0}$"], // he-IL currency, as Intl formats it
    ["4\u{200F}/3\u{200F}/2026", "4/3/2026"],
    ["שלום\n\u{200F}5", "שלום\n5"],
  ]) {
    assert.equal(withoutHiddenCharacters(value), expected);
  }
  assert.equal(withoutHiddenCharacters("abc\u{200F}12 1\u{200E}2 3\u{200D}/12"), "abc12 12 3/12");
  assert.equal(withoutHiddenCharacters("\u{200E}-Rs \u{200E}item 5 \u{200E}CA$"), "-Rs item 5 CA$");
});

test("single-line fields flatten line breaks and opt in to outgoing text cleanup", async () => {
  const { singleLine, singleLineOutgoingText } = await load();
  const text = "a\r\n\u{2028}b\u{2029}\u{200B}\nc";
  assert.equal(singleLine(text), "a b \u{200B} c");
  assert.equal(singleLineOutgoingText(text), "a b c");
  assert.equal(singleLine(null), null);
  assert.equal(singleLine(undefined), undefined);
});
