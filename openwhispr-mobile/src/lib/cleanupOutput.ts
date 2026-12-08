// Mirrors desktop `src/utils/cleanupOutput.ts`: rejects empty, runaway, or duplicated cleanup
// outputs so the caller preserves the original raw transcript.

const cleanupLabel =
  /^(?:Cleaned transcript:|\*\*Cleaned transcript:\*\*|\*\*Cleaned transcript\*\*:)$/i;

const wordSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter('und', { granularity: 'word' })
    : null;

function comparisonTokens(text: string): string[] {
  const normalized = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’]/gu, '')
    .replace(/\p{P}/gu, ' ');
  if (wordSegmenter) {
    return Array.from(wordSegmenter.segment(normalized))
      .filter((segment) => segment.isWordLike)
      .map((segment) => segment.segment);
  }
  return normalized.split(/\s+/u).filter(Boolean);
}

export class CleanupOutputInvalidError extends Error {
  readonly code = 'CLEANUP_OUTPUT_INVALID';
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
    outputTokens.length > rawTokens.length * RUNAWAY_WORD_RATIO
  ) {
    throw new CleanupOutputInvalidError(
      'AI cleanup returned far more text than was dictated. The original text was kept.',
      'runaway_output',
    );
  }
}
