// ESM like emailCompose.js: shared with the renderer (the approval card's
// edits, the compose preview) and loaded by the main-process connectors
// through require(esm).

// Text a connector sends (an email's subject and body, a Slack message, an
// issue or comment) loses what the card or compose window draws as nothing,
// so what goes out is what the user saw. Dropped: controls other than tab and
// line feed, format characters (tag characters that hide ASCII, zero-width
// spaces, bidi overrides, the BOM, soft hyphens), the other default-ignorable
// code points (variation selectors, Hangul fillers, the combining grapheme
// joiner) and the object replacement character. Every line break becomes a
// line feed: a lone CR and Unicode's line and paragraph separators may show
// as nothing.
//
// Kept: the shaping characters real text needs, one per run and only where
// they do something, so they can't carry hidden data through ordinary text.
// ZWNJ and ZWJ follow a letter of a script that joins or forms conjuncts
// (Persian, Arabic, the Indic scripts), ZWNJ only before another letter; ZWJ
// also joins two emoji. VS15 and VS16 follow an emoji (an ASCII keycap base
// only before the keycap). The direction marks stay only on a line with
// right-to-left text, beside a digit, punctuation or space next to non-ASCII
// text, where they set reading order; between two letters they change
// nothing. Localized numeric formats keep their marks on such a line, as
// does the VS16 + ZWJ pair in emoji like the rainbow flag. Visible Arabic signs
// (U+0600-U+0605, U+06DD) and the England,
// Scotland and Wales flags stay too.
const SHAPING = "\u{FE0E}-\u{FE0F}\u{200C}-\u{200F}\u{061C}";
const DRAWN_FORMAT = "\u{0600}-\u{0605}\u{06DD}";
const UNSEEN = `(?![\\t\\n${SHAPING}${DRAWN_FORMAT}])[\\p{Cc}\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u{FFFC}]`;
const TAG = (letters) =>
  [...letters].map((letter) => `\\u{${(0xe0000 + letter.codePointAt(0)).toString(16)}}`).join("");
const SUBDIVISION_FLAG = `\\u{1F3F4}(?:${["gbeng", "gbsct", "gbwls"].map(TAG).join("|")})\\u{E007F}`;
const FLAG_OR_UNSEEN = new RegExp(`(${SUBDIVISION_FLAG})|${UNSEEN}`, "gu");
// Intl uses direction marks even with ASCII digits. Losing them can reverse
// day and month or move a minus sign to the other side of a percentage.
const DATE_MARK = /(?<=\d)\u{200F}(?=\/\d)/u;
const PERCENT_MARKS = /(?<=\d)\u{200E}%\u{200E}/u;
// A sign or accounting parenthesis can precede a symbol, a qualified
// symbol (CA$, $CA) or a short abbreviation joined to the digits by a
// nonbreaking space (Rs, AED). Without the leading mark, Urdu ranges can
// put the minus on the other endpoint.
const NUMBER_MARK = /(?<![\p{L}\p{N}])(?:\u{200F}\u{200E}(?=[+-])|[\u{200E}\u{200F}\u{061C}])/u;
const SIGN = /[+(\u{2212}-][\u{200E}\u{200F}\u{061C}]?/u;
const CURRENCY_PREFIX =
  /\p{L}{0,3}\p{Sc}\p{Zs}?|\p{Sc}?\p{L}[\p{L}.]{0,4}(?:\u{202F}\p{L}{1,3})?\u{200E}?[\u{00A0}\u{202F}]/u;
const NUMBER_PREFIX = `${NUMBER_MARK.source}(?=(?:${SIGN.source})?(?:${CURRENCY_PREFIX.source})?\\p{Nd})`;
// Arabic abbreviations end in a dot and RLM. Hebrew can wrap a
// qualified currency symbol in LRMs after the amount's RLM.
// A symbol after the amount takes an RLM before it (Hebrew).
const CURRENCY_MARKS =
  /(?<=\p{Script=Arabic}\.\p{Script=Arabic}\.)\u{200F}|(?<=\p{Nd}\p{Zs})\u{200F}(?:\u{200E}\p{L}{1,3}\p{Sc}\u{200E}|(?=\p{Sc}))/u;
// A dotted Latin abbreviation (Fr. in Persian) ends with LRM on
// either side of the amount, including inside accounting parentheses.
const ABBREVIATION_SUFFIX = /(?<=\p{Nd}[\u{00A0}\u{202F}]\p{Script=Latin}{1,4}\.)\u{200E}/u;
// Hebrew compact amounts use RLM after the magnitude to order ranges.
const COMPACT_SUFFIX = /(?<=\d[KMBT])\u{200F}/u;
const LOCALIZED = [
  DATE_MARK.source,
  PERCENT_MARKS.source,
  NUMBER_PREFIX,
  CURRENCY_MARKS.source,
  ABBREVIATION_SUFFIX.source,
  COMPACT_SUFFIX.source,
];
const SHAPING_RUN = new RegExp(`(${LOCALIZED.join("|")})(?![${SHAPING}])|[${SHAPING}]+`, "gu");
const EMOJI_JOIN = "\u{FE0F}\u{200D}";
const DIRECTION_MARK_RUN = /[\u{200E}\u{200F}\u{061C}]/gu;
const DIRECTION_MARKS = new Set(["\u{200E}", "\u{200F}", "\u{061C}"]);
const VARIATION_SELECTORS = new Set(["\u{FE0E}", "\u{FE0F}"]);
// Right-to-left characters (bidi classes R and AL, with the Arabic digits),
// assigned yet or not. ALM (U+061C) sits in the Arabic block but is a mark.
export const RIGHT_TO_LEFT =
  /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF\u{10800}-\u{10FFF}\u{1E800}-\u{1EFFF}]/u;
const RIGHT_TO_LEFT_TEXT = new RegExp(`(?!\\u{061C})${RIGHT_TO_LEFT.source}`, "u");
// Scripts whose letters ZWNJ and ZWJ shape: cursive joining scripts and the
// Brahmic scripts with conjuncts. Script_Extensions covers their shared marks.
const JOINING_SCRIPT = new RegExp(
  `[${[
    "Arabic",
    "Syriac",
    "Nko",
    "Mandaic",
    "Manichaean",
    "Mongolian",
    "Phags_Pa",
    "Psalter_Pahlavi",
    "Sogdian",
    "Old_Uyghur",
    "Adlam",
    "Hanifi_Rohingya",
    "Devanagari",
    "Bengali",
    "Gurmukhi",
    "Gujarati",
    "Oriya",
    "Tamil",
    "Telugu",
    "Kannada",
    "Malayalam",
    "Sinhala",
    "Tibetan",
    "Myanmar",
    "Khmer",
    "Tirhuta",
    "Grantha",
    "Newa",
    "Sharada",
    "Kaithi",
    "Brahmi",
    "Balinese",
    "Javanese",
  ]
    .map((script) => `\\p{scx=${script}}`)
    .join("")}]`,
  "u"
);
const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u{FE0F}|\u{E007F}/u;
const PICTOGRAPHIC = /\p{Extended_Pictographic}/u;
const SHOWS_AS_EMOJI = /\p{Emoji}/u;
const LETTER = /[\p{L}\p{M}]/u;
const LINE_BREAKS = /\r\n?|[\u{2028}\u{2029}]/gu;

function isNonAscii(character) {
  return character !== undefined && character.codePointAt(0) > 0x7f;
}

// The one shaping character a run keeps, or "" when it would do nothing.
function keptShaping(run, before, after, rightToLeftLine) {
  const mark = run[0];
  if (DIRECTION_MARKS.has(mark)) {
    const besideNonAscii = isNonAscii(before) || isNonAscii(after);
    const besideNeutral =
      before === undefined || after === undefined || !LETTER.test(before) || !LETTER.test(after);
    return rightToLeftLine && besideNonAscii && besideNeutral ? mark : "";
  }
  if (VARIATION_SELECTORS.has(mark)) {
    if (before === undefined || !SHOWS_AS_EMOJI.test(before)) return "";
    // A keycap: an ASCII digit, # or * with VS16 and U+20E3.
    if (!isNonAscii(before) && after !== "\u{20E3}") return "";
    const emojiJoin = run.startsWith(EMOJI_JOIN) && after !== undefined && PICTOGRAPHIC.test(after);
    return emojiJoin ? EMOJI_JOIN : mark;
  }
  // Only a letter or mark joins: punctuation the scripts share (dandas, the
  // Arabic comma, U+202F, CJK full stops through Mongolian) doesn't.
  const joinsScript = before !== undefined && LETTER.test(before) && JOINING_SCRIPT.test(before);
  // ZWNJ only keeps two letters apart; ZWJ after a virama also forms a chillu
  // at the end of a Malayalam word, so it needs no letter after it.
  if (mark === "\u{200C}")
    return joinsScript && after !== undefined && LETTER.test(after) ? mark : "";
  const joinsEmoji =
    before !== undefined && EMOJI.test(before) && after !== undefined && PICTOGRAPHIC.test(after);
  return joinsScript || joinsEmoji ? mark : "";
}

function withoutUnusedShaping(line) {
  const rightToLeftLine = RIGHT_TO_LEFT_TEXT.test(line);
  return line.replace(SHAPING_RUN, (run, localized, offset) => {
    // A localized match can hold visible text between its marks (5\u{200E}%\u{200E}).
    // Kept only on a line with right-to-left text; elsewhere the line reads
    // left to right without them, so only the visible text stays.
    if (localized) return rightToLeftLine ? localized : localized.replace(DIRECTION_MARK_RUN, "");
    const previous = offset > 0 ? lastCharacter(line, offset) : undefined;
    const next = line.codePointAt(offset + run.length);
    return keptShaping(
      run,
      previous,
      next === undefined ? undefined : String.fromCodePoint(next),
      rightToLeftLine
    );
  });
}

// The whole character (a surrogate pair included) that ends before offset.
function lastCharacter(text, offset) {
  const low = text.charCodeAt(offset - 1);
  if (offset >= 2 && low >= 0xdc00 && low <= 0xdfff) {
    const high = text.charCodeAt(offset - 2);
    if (high >= 0xd800 && high <= 0xdbff) return text.slice(offset - 2, offset);
  }
  return text[offset - 1];
}

/** @param {string} text */
export function withoutHiddenCharacters(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(LINE_BREAKS, "\n")
    .replace(FLAG_OR_UNSEEN, (match, flag) => flag ?? "")
    .split("\n")
    .map(withoutUnusedShaping)
    .join("\n");
}

/** @param {string} text */
export function singleLine(text) {
  if (typeof text !== "string") return text;
  return text.replace(/[\r\n\u{2028}\u{2029}]+/gu, " ");
}

/** @param {string} text */
export function singleLineOutgoingText(text) {
  return singleLine(withoutHiddenCharacters(text));
}
