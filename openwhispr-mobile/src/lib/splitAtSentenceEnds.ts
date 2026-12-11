// Mirrors desktop `src/utils/splitAtSentenceEnds.ts` for long-dictation chunked cleanup,
// written without regex lookbehind for Hermes compatibility and with CJK/Thai character budgeting.

// Sentence terminators without lookbehind:
// 1) Fullwidth CJK terminators (。！？) + optional closing quotes/brackets + optional whitespace.
// 2) Western/Arabic terminators (.!?…؟) + optional closing quotes/brackets + required whitespace.
const SENTENCE_END_RE = /(?:[。！？][」』）】》〉"'”’)\]]*\s*|[.!?…؟]["'”’)\]}»›]*\s+)/gu;

// CJK ideographs, kana, and fullwidth punctuation that should not take an ASCII space when joined.
const NO_SPACE_CJK_RE =
  /[\u3000-\u303F\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\uFF01-\uFF60]/;
const THAI_RE = /[\u0E00-\u0E7F]/;

// Scripts whose words are not space-delimited (Han, Kana, Thai); counted at 2 chars ≈ 1 word.
const UNSPACED_CHAR_RE =
  /[\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u0E00-\u0E7F]/g;

export function joinTextSegments(parts: readonly string[]): string {
  if (parts.length <= 1) return parts[0] ?? '';
  let result = '';
  for (const part of parts) {
    if (!part) continue;
    if (!result) {
      result = part;
      continue;
    }
    const prevChar = result[result.length - 1];
    const nextChar = part[0];
    const omitSpace =
      NO_SPACE_CJK_RE.test(prevChar) ||
      NO_SPACE_CJK_RE.test(nextChar) ||
      (THAI_RE.test(prevChar) && THAI_RE.test(nextChar));
    result += omitSpace ? part : ` ${part}`;
  }
  return result;
}

const wordsOf = (text: string): string[] => text.split(/\s+/u).filter(Boolean);

function unitCountOf(text: string): number {
  let units = 0;
  for (const token of wordsOf(text)) {
    const unspacedMatches = token.match(UNSPACED_CHAR_RE);
    if (!unspacedMatches) {
      units += 1;
      continue;
    }
    const cjkUnits = Math.ceil(unspacedMatches.length / 2);
    const otherWordChars = token.replace(UNSPACED_CHAR_RE, '').replace(/[\p{P}\p{S}]/gu, '');
    units += cjkUnits + (otherWordChars.length > 0 ? 1 : 0);
  }
  return units;
}

function splitIntoSentences(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const sentences: string[] = [];
  let start = 0;
  SENTENCE_END_RE.lastIndex = 0;
  let match = SENTENCE_END_RE.exec(trimmed);
  while (match !== null) {
    const end = match.index + match[0].length;
    const slice = trimmed.slice(start, end).trim();
    if (slice) sentences.push(slice);
    start = end;
    match = SENTENCE_END_RE.exec(trimmed);
  }
  if (start < trimmed.length) {
    const tail = trimmed.slice(start).trim();
    if (tail) sentences.push(tail);
  }
  return sentences;
}

function splitOversizedToken(token: string, maxWords: number, maxChars: number): string[] {
  const chars = Array.from(token);
  const hasUnspaced = UNSPACED_CHAR_RE.test(token);
  UNSPACED_CHAR_RE.lastIndex = 0;
  const step = Math.max(1, hasUnspaced ? Math.min(maxChars, maxWords * 2) : maxChars);
  const slices: string[] = [];
  for (let i = 0; i < chars.length; i += step) {
    slices.push(chars.slice(i, i + step).join(''));
  }
  return slices;
}

function splitOversizedSentence(sentence: string, maxWords: number, maxChars: number): string[] {
  const words = wordsOf(sentence);
  const parts: string[] = [];
  let bucket: string[] = [];
  let bucketUnits = 0;
  let bucketChars = 0;

  const flush = (): void => {
    if (bucket.length > 0) parts.push(bucket.join(' '));
    bucket = [];
    bucketUnits = 0;
    bucketChars = 0;
  };

  for (const word of words) {
    const wordUnits = unitCountOf(word);
    if (wordUnits > maxWords || word.length > maxChars) {
      flush();
      for (const slice of splitOversizedToken(word, maxWords, maxChars)) {
        parts.push(slice);
      }
      continue;
    }
    const addedChars = bucket.length > 0 ? word.length + 1 : word.length;
    if (bucketUnits + wordUnits > maxWords || bucketChars + addedChars > maxChars) {
      flush();
    }
    bucket.push(word);
    bucketUnits += wordUnits;
    bucketChars += bucket.length === 1 ? word.length : word.length + 1;
  }
  flush();
  return parts;
}

/**
 * Cuts text into parts of at most `maxWords` word units and `maxChars` characters,
 * breaking at sentence ends (Western, CJK, Arabic). Text within the limits comes back
 * whole and untouched. Unpunctuated runs over the limit split cleanly between words or
 * characters (for unspaced CJK/Thai runs).
 */
export function splitAtSentenceEnds(
  text: string,
  maxWords: number,
  maxChars = maxWords * 6,
): string[] {
  if (maxWords <= 0 || maxChars <= 0) return [text];
  if (unitCountOf(text) <= maxWords && text.length <= maxChars) return [text];

  const parts: string[] = [];
  let sentences: string[] = [];
  let unitCount = 0;
  let charCount = 0;

  const flush = (): void => {
    if (sentences.length > 0) parts.push(joinTextSegments(sentences));
    sentences = [];
    unitCount = 0;
    charCount = 0;
  };

  for (const sentence of splitIntoSentences(text)) {
    const sentenceUnits = unitCountOf(sentence);
    if (sentenceUnits > maxWords || sentence.length > maxChars) {
      flush();
      for (const piece of splitOversizedSentence(sentence, maxWords, maxChars)) {
        parts.push(piece);
      }
      continue;
    }
    const addedChars = sentences.length > 0 ? sentence.length + 1 : sentence.length;
    if (unitCount + sentenceUnits > maxWords || charCount + addedChars > maxChars) {
      flush();
    }
    sentences.push(sentence);
    unitCount += sentenceUnits;
    charCount += sentences.length === 1 ? sentence.length : sentence.length + 1;
  }
  flush();
  return parts;
}
