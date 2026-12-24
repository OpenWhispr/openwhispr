// A copy of desktop's src/helpers/sentenceBoundaries.js: update it by hand when that changes.

const ABBREVIATIONS = new Set([
  'mr',
  'mrs',
  'ms',
  'dr',
  'prof',
  'sr',
  'jr',
  'st',
  'vs',
  'etc',
  'fig',
  'inc',
  'ltd',
  'corp',
  'e.g',
  'i.e',
  'u.s',
  'u.k',
  'a.m',
  'p.m',
]);

// Negative lookbehinds keep repeated punctuation linear rather than quadratic.
const BOUNDARY_RE =
  /(?<![.!?؟।…])([.!?؟।…]+["'”’)\]]*)(?=\s+\S)|(?<![。！？])([。！？]+["'”’）」』】]*)(?=\s*[^。！？\s”’）」』】])|(?<![.!?])([.!?]+)(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])/gu;
const SENTENCE_END_RE = /[.!?؟।…。！？]["'”’)\]）」』】]*$/u;
const WORD_BEFORE_PERIOD_RE = /(?<![\p{L}\p{M}\p{N}'’])([A-Za-z]+(?:\.[A-Za-z]+)*)$/u;
const ABBREVIATION_LOOKBACK = 16;

// Also matches single-letter initials like "J.".
function followsAbbreviation(text: string, periodIndex: number): boolean {
  const before = text.slice(Math.max(0, periodIndex - ABBREVIATION_LOOKBACK), periodIndex);
  const word = before.match(WORD_BEFORE_PERIOD_RE)?.[1].toLowerCase();
  return word !== undefined && (word.length === 1 || ABBREVIATIONS.has(word));
}

/** Offsets just past each sentence that another sentence follows. */
export function findSentenceBoundaries(text: string): number[] {
  const boundaries: number[] = [];
  for (const match of text.matchAll(BOUNDARY_RE)) {
    const token = match[1] || match[2] || match[3];
    if (
      token[0] === '.' &&
      !/[.!?؟।…]/.test(token[1] || '') &&
      followsAbbreviation(text, match.index)
    ) {
      continue;
    }
    boundaries.push(match.index + token.length);
  }
  return boundaries;
}

export function endsWithSentence(text: string): boolean {
  const match = text.match(SENTENCE_END_RE);
  return (
    match?.index !== undefined &&
    !(text[match.index] === '.' && followsAbbreviation(text, match.index))
  );
}
