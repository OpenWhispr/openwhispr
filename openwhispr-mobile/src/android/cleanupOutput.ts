// Rejects empty, runaway, or duplicated cleanup outputs so the caller preserves the raw transcript.

const cleanupLabel =
  /^(?:Cleaned transcript:|\*\*Cleaned transcript:\*\*|\*\*Cleaned transcript\*\*:)$/i;

// CJK (Han, Hiragana, Katakana, Hangul) and Thai scripts where words are not reliably
// space-delimited; tokenize per character when Intl.Segmenter is unavailable (Hermes).
const UNSPACED_SCRIPT_CHAR_RE =
  /[\u3040-\u30FF\u31F0-\u31FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\u0E00-\u0E7F]/u;

let cachedSegmenterCtor: typeof Intl.Segmenter | undefined;
let cachedWordSegmenter: Intl.Segmenter | null = null;

function getWordSegmenter(): Intl.Segmenter | null {
  const ctor = typeof Intl !== 'undefined' ? Intl.Segmenter : undefined;
  if (typeof ctor !== 'function') return null;
  if (ctor !== cachedSegmenterCtor) {
    cachedSegmenterCtor = ctor;
    cachedWordSegmenter = new ctor('und', { granularity: 'word' });
  }
  return cachedWordSegmenter;
}

function comparisonTokens(text: string): string[] {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’]/gu, '')
    .replace(/\p{P}/gu, ' ');
  const segmenter = getWordSegmenter();
  if (segmenter) {
    return Array.from(segmenter.segment(normalized))
      .filter((segment) => segment.isWordLike)
      .map((segment) => segment.segment);
  }
  const tokens: string[] = [];
  for (const part of normalized.split(/\s+/u)) {
    if (!part) continue;
    let run = '';
    for (const char of Array.from(part)) {
      if (UNSPACED_SCRIPT_CHAR_RE.test(char)) {
        if (run) {
          tokens.push(run);
          run = '';
        }
        tokens.push(char);
      } else {
        run += char;
      }
    }
    if (run) tokens.push(run);
  }
  return tokens;
}

export class CleanupOutputInvalidError extends Error {
  readonly code = 'CLEANUP_OUTPUT_INVALID';
  readonly retryable = false;
  readonly reason: 'duplicated_transcript' | 'empty_output' | 'runaway_output';

  constructor(
    message: string,
    reason: 'duplicated_transcript' | 'empty_output' | 'runaway_output',
  ) {
    super(message);
    this.name = 'CleanupOutputInvalidError';
    this.reason = reason;
  }
}

export function assertValidCleanupOutput(rawText: string, output: string): void {
  const originalTokens = comparisonTokens(rawText).filter(
    (token, index, all) => token !== all[index - 1],
  );
  const tokens: string[] = [];
  for (const line of output.split(/\r?\n/u)) {
    if (cleanupLabel.test(line.trim())) continue;
    for (const token of comparisonTokens(line)) tokens.push(token);
  }

  const halfLength = tokens.length / 2;
  if (!Number.isInteger(halfLength) || halfLength < 6) return;
  const copy = tokens.slice(0, halfLength);
  if (!copy.every((token, index) => token === tokens[index + halfLength])) return;

  const rawCounts = new Map<string, number>();
  for (const token of originalTokens) rawCounts.set(token, (rawCounts.get(token) ?? 0) + 1);
  let saidTwice = 0;
  for (const token of copy) {
    const remaining = rawCounts.get(token) ?? 0;
    if (remaining < 2) continue;
    rawCounts.set(token, remaining - 2);
    saidTwice++;
  }
  if (saidTwice * 2 > halfLength) return;

  throw new CleanupOutputInvalidError(
    'AI cleanup repeated the transcript. The original text was kept.',
    'duplicated_transcript',
  );
}

const FILLER_WORDS = new Set(
  'um uh er erm ah hmm mm mhm like so yeah okay ok well right'.split(' '),
);
const MIN_SPOKEN_WORDS_FOR_EMPTY_CHECK = 4;
const RUNAWAY_WORD_RATIO = 1.5;
const RUNAWAY_MIN_WORDS = 8;

export function hasSpokenContent(text: string): boolean {
  return comparisonTokens(text).some((token) => !FILLER_WORDS.has(token));
}

export function assertPlausibleCleanupOutput(rawText: string, output: string): void {
  const rawTokens = comparisonTokens(rawText);
  const outputTokens = comparisonTokens(output);

  if (outputTokens.length === 0) {
    const spoken = rawTokens.filter((token) => !FILLER_WORDS.has(token)).length;
    if (spoken < MIN_SPOKEN_WORDS_FOR_EMPTY_CHECK) return;
    throw new CleanupOutputInvalidError(
      'AI cleanup returned nothing. The original text was kept.',
      'empty_output',
    );
  }

  if (
    outputTokens.length > RUNAWAY_MIN_WORDS &&
    outputTokens.length > Math.ceil(rawTokens.length * RUNAWAY_WORD_RATIO)
  ) {
    throw new CleanupOutputInvalidError(
      'AI cleanup returned far more text than was dictated. The original text was kept.',
      'runaway_output',
    );
  }
}

export const MAX_GGUF_PERSONAL_WORDS = 100;
export const MAX_GGUF_SHARED_WORDS = 50;
export const MAX_GGUF_DICTIONARY_CHARS = 1600;

/**
 * Caps personal and shared dictionary hints for OpenWhispr Text Edit GGUF models so the system
 * prompt, chunked transcript, and output budget stay comfortably within the 4,096-token context.
 */
export function capDictionaryForLocalGguf<T extends { personal: string[]; shared: string[] }>(
  dictionary: T,
): { personal: string[]; shared: string[] } {
  const personal: string[] = [];
  let chars = 0;
  for (const word of dictionary.personal) {
    const trimmed = word.trim();
    if (!trimmed) continue;
    const added = personal.length > 0 ? trimmed.length + 2 : trimmed.length;
    if (personal.length >= MAX_GGUF_PERSONAL_WORDS || chars + added > MAX_GGUF_DICTIONARY_CHARS) {
      break;
    }
    personal.push(word);
    chars += added;
  }

  const shared: string[] = [];
  for (const word of dictionary.shared) {
    const trimmed = word.trim();
    if (!trimmed) continue;
    const added = trimmed.length + 3;
    if (shared.length >= MAX_GGUF_SHARED_WORDS || chars + added > MAX_GGUF_DICTIONARY_CHARS) {
      break;
    }
    shared.push(word);
    chars += added;
  }
  return { personal, shared };
}
