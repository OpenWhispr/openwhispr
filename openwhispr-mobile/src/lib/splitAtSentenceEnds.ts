// Mirrors desktop `src/utils/splitAtSentenceEnds.ts` for long-dictation chunked cleanup.
const SENTENCE_BREAK = /(?<=[.!?…]["'”’)\]]*)\s+/u;

const wordsOf = (text: string): string[] => text.split(/\s+/u).filter(Boolean);

/**
 * Cuts text into parts of at most `maxWords` words, breaking at sentence ends.
 * Text within the limit comes back whole and untouched. A single unpunctuated run over
 * the limit is split cleanly between words.
 */
export function splitAtSentenceEnds(text: string, maxWords: number): string[] {
  if (wordsOf(text).length <= maxWords) return [text];

  const parts: string[] = [];
  let sentences: string[] = [];
  let wordCount = 0;
  const flush = (): void => {
    if (sentences.length > 0) parts.push(sentences.join(' '));
    sentences = [];
    wordCount = 0;
  };

  for (const sentence of text.trim().split(SENTENCE_BREAK)) {
    const words = wordsOf(sentence);
    if (words.length > maxWords) {
      flush();
      for (let start = 0; start < words.length; start += maxWords) {
        parts.push(words.slice(start, start + maxWords).join(' '));
      }
      continue;
    }
    if (wordCount + words.length > maxWords) flush();
    sentences.push(sentence);
    wordCount += words.length;
  }
  flush();
  return parts;
}
