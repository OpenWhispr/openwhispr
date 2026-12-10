// Where the sentences of a transcript line end. ESM so the manual split editor
// (renderer) and post-call turn splitting (main, via require(esm)) cut a line at
// the same places.

const ABBREVIATIONS = new Set([
  "mr",
  "mrs",
  "ms",
  "dr",
  "prof",
  "sr",
  "jr",
  "st",
  "vs",
  "etc",
  "fig",
  "inc",
  "ltd",
  "corp",
  "e.g",
  "i.e",
  "u.s",
  "u.k",
  "a.m",
  "p.m",
]);

// Spaced scripts end a sentence at punctuation followed by whitespace; CJK
// punctuation, and ASCII punctuation written straight before CJK text, needs none.
// Negative lookbehinds keep repeated punctuation linear instead of quadratic.
const BOUNDARY_RE =
  /(?<![.!?؟।…])([.!?؟।…]+["'”’)\]]*)(?=\s+\S)|(?<![。！？])([。！？]+["'”’）」』】]*)(?=\s*[^。！？\s”’）」』】])|(?<![.!?])([.!?]+)(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu;
const SENTENCE_END_RE = /[.!?؟।…。！？]["'”’)\]）」』】]*$/u;
const WORD_BEFORE_PERIOD_RE = /(?<![\p{L}\p{M}\p{N}'’])([A-Za-z]+(?:\.[A-Za-z]+)*)$/u;
const ABBREVIATION_LOOKBACK = 16;

// "Dr." and single-letter initials like "J." don't end a sentence.
function followsAbbreviation(text, periodIndex) {
  const before = text.slice(Math.max(0, periodIndex - ABBREVIATION_LOOKBACK), periodIndex);
  const word = before.match(WORD_BEFORE_PERIOD_RE)?.[1].toLowerCase();
  return word !== undefined && (word.length === 1 || ABBREVIATIONS.has(word));
}

/**
 * End offset of every sentence but the last, for text without outer whitespace.
 * @param {string} text
 * @returns {number[]}
 */
export function findSentenceBoundaries(text) {
  const boundaries = [];
  for (const match of text.matchAll(BOUNDARY_RE)) {
    const token = match[1] || match[2] || match[3];
    if (
      token[0] === "." &&
      !/[.!?؟।…]/.test(token[1] || "") &&
      followsAbbreviation(text, match.index)
    ) {
      continue;
    }
    boundaries.push(match.index + token.length);
  }
  return boundaries;
}

/**
 * Whether text stops at sentence-ending punctuation.
 * @param {string} text
 * @returns {boolean}
 */
export function endsWithSentence(text) {
  const match = text.match(SENTENCE_END_RE);
  return !!match && !(text[match.index] === "." && followsAbbreviation(text, match.index));
}
