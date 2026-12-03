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
// emoji variation selectors in emoji, the direction marks in bidi text), but
// only one per run and only beside non-ASCII text, where they have something
// to shape, so plain ASCII can't carry them; a VS16 + ZWJ pair stays a pair
// for emoji ZWJ sequences (a rainbow flag). Also kept: the Arabic signs that
// are format characters but draw (U+0600-U+0605, U+06DD), and the England,
// Scotland and Wales flags, the only emoji tag sequences Unicode recommends.
const SHAPING = "\u{200C}\u{200D}\u{FE0E}\u{FE0F}\u{200E}\u{200F}\u{061C}";
const DRAWN_FORMAT = "\u{0600}-\u{0605}\u{06DD}";
const UNSEEN = `(?![\\t\\n${SHAPING}${DRAWN_FORMAT}])[\\p{Cc}\\p{Cf}\\p{Default_Ignorable_Code_Point}\\u{FFFC}]`;
const TAG = (letters) =>
  [...letters].map((letter) => `\\u{${(0xe0000 + letter.codePointAt(0)).toString(16)}}`).join("");
const SUBDIVISION_FLAG = `\\u{1F3F4}(?:${["gbeng", "gbsct", "gbwls"].map(TAG).join("|")})\\u{E007F}`;
const FLAG_OR_UNSEEN = new RegExp(`(${SUBDIVISION_FLAG})|${UNSEEN}`, "gu");
const SHAPING_RUN = new RegExp(`[${SHAPING}]+`, "gu");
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
    .replace(SHAPING_RUN, (run, offset, whole) => {
      const besideNonAscii =
        isNonAscii(whole.charCodeAt(offset - 1)) ||
        isNonAscii(whole.charCodeAt(offset + run.length));
      if (!besideNonAscii) return "";
      return run.startsWith(EMOJI_JOIN) ? EMOJI_JOIN : run[0];
    });
}
