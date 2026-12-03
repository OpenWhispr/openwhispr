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
// Kept: the shaping characters real text needs (ZWNJ in Persian, ZWJ and the
// emoji variation selectors in emoji, the direction marks in bidi text), one
// per run beside non-ASCII text. Exceptions are localized numeric formats
// and the VS16 + ZWJ pair in emoji like the rainbow flag. Visible Arabic
// signs (U+0600-U+0605, U+06DD) and the England, Scotland and Wales flags
// stay too.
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
const CURRENCY_MARKS =
  /(?<=\p{Script=Arabic}\.\p{Script=Arabic}\.)\u{200F}|(?<=\p{Nd}\p{Zs})\u{200F}\u{200E}\p{L}{1,3}\p{Sc}\u{200E}/u;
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
const LINE_BREAKS = /\r\n?|[\u{2028}\u{2029}]/gu;

function isNonAscii(code) {
  return !Number.isNaN(code) && code > 0x7f;
}

/** @param {string} text */
export function withoutHiddenCharacters(text) {
  if (typeof text !== "string") return text;
  return text
    .replace(LINE_BREAKS, "\n")
    .replace(FLAG_OR_UNSEEN, (match, flag) => flag ?? "")
    .replace(SHAPING_RUN, (run, localized, offset, whole) => {
      if (localized) return localized;
      const besideNonAscii =
        isNonAscii(whole.charCodeAt(offset - 1)) ||
        isNonAscii(whole.charCodeAt(offset + run.length));
      if (!besideNonAscii) return "";
      return run.startsWith(EMOJI_JOIN) ? EMOJI_JOIN : run[0];
    });
}

/** @param {string} text */
export function singleLine(text) {
  return text.replace(/[\r\n\u{2028}\u{2029}]+/gu, " ");
}

/** @param {string} text */
export function singleLineOutgoingText(text) {
  return singleLine(withoutHiddenCharacters(text));
}
