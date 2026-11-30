/**
 * Measurements the debug log takes of text it never writes. Each returns counts or flags only, so
 * a tester's log can say "the provider used 3 of the 30 dictionary words" or "cleanup came back
 * three times longer" without containing a word of either text.
 */

const fold = (text: string) =>
  text.normalize('NFC').toLocaleLowerCase().replace(/\s+/g, ' ').trim();

// Letters and digits in any script; a dictionary word only counts where it stands as a whole word.
const WORD_CHAR = /[\p{L}\p{N}]/u;

function containsWord(haystack: string, needle: string): boolean {
  if (!needle) return false;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return false;
    const before = at > 0 ? haystack[at - 1] : '';
    const after = haystack[at + needle.length] ?? '';
    // Scripts written without spaces (CJK, Thai) have no word edges to check.
    const spaced =
      /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Arabic}\p{Script=Hebrew}]/u.test(
        needle,
      );
    if (!spaced || (!WORD_CHAR.test(before) && !WORD_CHAR.test(after))) return true;
    from = at + 1;
  }
}

/** How many of [words] appear, as whole words and ignoring case, in [text]. */
export function countWordHits(text: string, words: readonly string[]): number {
  if (!text || !words.length) return 0;
  const haystack = fold(text);
  let hits = 0;
  for (const word of new Set(words.map(fold).filter(Boolean)))
    if (containsWord(haystack, word)) hits++;
  return hits;
}

/** Cleanup output longer than this many times its input (and by more than a sentence) reads as "too long". */
export const CLEANUP_TOO_LONG_RATIO = 2;
const CLEANUP_TOO_LONG_SLACK = 120;
// Openers a model uses when it talks about the text instead of returning it.
const LEAD_INS =
  /^(?:sure|certainly|of course|okay|here(?:'s| is| are)|the (?:cleaned|corrected|edited)|cleaned(?:-up)? (?:text|version|transcript)|i (?:have|'ve) (?:cleaned|corrected))\b/i;

export interface CleanupChecks {
  /** out_chars / in_chars, two decimals. */
  ratio: number;
  too_long: boolean;
  /** The reply repeats a sentence of the cleanup instructions, or opens like a reply about the text. */
  echo: boolean;
  /** `prompt_sentence` or `lead_in` when [echo]. */
  echo_kind?: 'prompt_sentence' | 'lead_in';
}

/**
 * Flags a cleanup reply that looks wrong. Log-only: nothing is rejected because of it. [instructions]
 * is the cleanup prompt without the dictionary, so a dictionary word in the output isn't an echo.
 */
export function cleanupChecks(input: string, output: string, instructions = ''): CleanupChecks {
  const ratio = input.length ? Math.round((output.length / input.length) * 100) / 100 : 0;
  const too_long =
    output.length > input.length * CLEANUP_TOO_LONG_RATIO &&
    output.length - input.length > CLEANUP_TOO_LONG_SLACK;
  const reply = fold(output);
  const inputFolded = fold(input);
  const sentences = instructions
    .split(/(?<=[.!?:])\s+|\n+/)
    .map(fold)
    .filter((sentence) => sentence.length >= 30 && !inputFolded.includes(sentence));
  if (sentences.some((sentence) => reply.includes(sentence)))
    return { ratio, too_long, echo: true, echo_kind: 'prompt_sentence' };
  // An input that itself starts this way ("Sure, I'll be there") isn't an echo.
  if (LEAD_INS.test(output.trim()) && !LEAD_INS.test(input.trim()))
    return { ratio, too_long, echo: true, echo_kind: 'lead_in' };
  return { ratio, too_long, echo: false };
}
