// ESM like emailCompose.js: shared with the renderer (the approval card's
// edits) and loaded by the main-process connectors through require(esm).

// Text a connector sends from an approval card (an email's subject and body,
// a Slack message) loses what shows as nothing, so Send sends exactly what
// the card shows. The set is queryResult.js's for incoming text: controls
// other than tab and line feed, and every format character (tag characters
// that hide ASCII, zero-width spaces, bidi marks, the BOM, soft hyphens),
// plus the other default-ignorable code points (Hangul fillers, the combining
// grapheme joiner, unassigned ones). ZWNJ and ZWJ stay: Persian words and
// emoji need them.
const HIDDEN_CHARACTER = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
// One variation selector after a visible character stays (emoji
// presentation, CJK ideographic variants, Mongolian letter forms). One with
// nothing visible before it, or a run of them, only carries hidden data.
const VARIATION_SELECTOR = /[\u180B-\u180D\u180F\uFE00-\uFE0F\u{E0100}-\u{E01EF}]/u;
const NO_BASE = /[\s\u200C\u200D]/u;

/** @param {string} text */
export function withoutHiddenCharacters(text) {
  if (typeof text !== "string") return text;
  let kept = "";
  let afterBase = false;
  // A lone CR shows as a line break, so it stays one.
  for (const char of text.replace(/\r\n?/g, "\n")) {
    if (VARIATION_SELECTOR.test(char)) {
      if (afterBase) kept += char;
      afterBase = false;
    } else if (HIDDEN_CHARACTER.test(char)) {
      afterBase = false;
    } else {
      kept += char;
      afterBase = !NO_BASE.test(char);
    }
  }
  return kept;
}
