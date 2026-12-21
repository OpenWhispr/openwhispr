import type { WhisperSegment } from '../../types';

/** Scripts written without spaces, whose tokens never open with one. */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/**
 * whisper.cpp with `maxLen: 1` returns one segment per token, and a token that opens a word
 * starts with a space ("" + " going" + "," + " un" + "believ" + "able"). Marks each token with
 * whether it starts a word, so the pieces of a word and its punctuation are joined back without
 * spaces. Tokens that carry no spaces at all, in a script that uses them, are left unmarked:
 * the engine gave no word boundaries, so each stays a word.
 */
export function markWordStarts(tokens: readonly WhisperSegment[]): WhisperSegment[] {
  const hasWordBoundaries = tokens.some(
    (token, index) => (index > 0 && /^\s/.test(token.text)) || UNSPACED_SCRIPT.test(token.text),
  );
  if (!hasWordBoundaries) return [...tokens];
  return tokens.map((token, index) => ({
    ...token,
    startsWord: index === 0 || /^\s/.test(token.text),
  }));
}
