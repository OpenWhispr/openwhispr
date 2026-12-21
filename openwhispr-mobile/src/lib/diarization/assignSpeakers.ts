import { UNKNOWN_SPEAKER_LABEL } from './diarizationBridge';
import type { SpeakerTurn } from './mergeSegments';
import { splitMultiSpeakerTurn } from './turnSplit';

/** Longer rows are backfilled stretches, which can hold several speakers. */
const UTTERANCE_MAX_MS = 15_000;
/** Share of an utterance its speaker must cover: more than a neighbour's tail in the padding. */
const MIN_UTTERANCE_COVERAGE = 0.25;

const overlapMs = (aStart: number, aEnd: number, bStart: number, bEnd: number): number =>
  Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));

const labelFor = (startMs: number, endMs: number, turns: SpeakerTurn[]): string | null => {
  const durationMs = endMs - startMs;
  if (!(durationMs > 0)) return null;
  // Summed per speaker: the engine often splits one person's speech into several turns.
  const bySpeaker = new Map<string, number>();
  let totalVoicedMs = 0;
  for (const turn of turns) {
    if (turn.speakerLabel === UNKNOWN_SPEAKER_LABEL) continue;
    const overlap = overlapMs(startMs, endMs, turn.startMs, turn.endMs);
    if (overlap > 0) {
      bySpeaker.set(turn.speakerLabel, (bySpeaker.get(turn.speakerLabel) ?? 0) + overlap);
      totalVoicedMs += overlap;
    }
  }
  let best: string | null = null;
  let bestMs = 0;
  for (const [label, ms] of bySpeaker) {
    if (ms > bestMs) {
      best = label;
      bestMs = ms;
    }
  }
  if (best === null) return null;
  if (bestMs * 2 > durationMs) return best;
  // A realtime utterance carries server VAD padding around its speech turn, so there the
  // speaker needs most of the voiced time and a real share of the utterance, not half of it.
  const holdsUtterance =
    durationMs <= UTTERANCE_MAX_MS &&
    bestMs * 2 > totalVoicedMs &&
    bestMs >= durationMs * MIN_UTTERANCE_COVERAGE;
  return holdsUtterance ? best : null;
};

export interface AssignSpeakersOptions<T> {
  /**
   * Whether a segment's times are its own measured speech (a provider's speech start and end for
   * exactly this text). Only such a row may be split between speakers: a row timed as a window
   * or an estimate (a backfilled piece, a chunk, a commit's turn) says nothing about where in
   * the audio each sentence was spoken. Desktop's `hasOwnRange` is the same condition.
   */
  hasMeasuredSpeech?: (segment: T) => boolean;
}

/**
 * Each segment takes the label of the speaker whose turns overlap it most, when that speaker
 * covers more than half of it or, in an utterance of at most 15 s, most of its voiced time and
 * a quarter of the utterance; otherwise it is unlabelled. Text and timing are untouched, except
 * for a row with measured speech that two speakers share, which comes back as one row per
 * speaker turn (`splitMultiSpeakerTurn`): only then can the result hold more rows than went in.
 */
export function assignSpeakersToSegments<
  T extends { startMs: number; endMs: number; speakerLabel?: string | null; text?: string | null },
>(
  segments: T[],
  turns: SpeakerTurn[],
  { hasMeasuredSpeech }: AssignSpeakersOptions<T> = {},
): (T & { speakerLabel: string | null })[] {
  return segments.flatMap((segment): (T & { speakerLabel: string | null })[] => {
    const { text } = segment;
    const parts =
      typeof text === 'string' && hasMeasuredSpeech?.(segment)
        ? splitMultiSpeakerTurn({ ...segment, text }, turns)
        : null;
    return parts ?? [{ ...segment, speakerLabel: labelFor(segment.startMs, segment.endMs, turns) }];
  });
}
