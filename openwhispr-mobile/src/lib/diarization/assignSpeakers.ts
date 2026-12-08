import { UNKNOWN_SPEAKER_LABEL } from './diarizationBridge';
import type { SpeakerTurn } from './mergeSegments';

const LONG_BACKFILL_STRETCH_MS = 15_000;
const MIN_VOICED_OVERLAP_MS = 200;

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
  // Long backfilled stretches can hold several speakers, so keep the >50% span requirement there.
  // Normal realtime utterances include server VAD prefix/silence padding around tight speech turns,
  // so assign when one speaker holds >50% of the voiced speech inside the utterance.
  if (
    durationMs <= LONG_BACKFILL_STRETCH_MS &&
    totalVoicedMs > 0 &&
    bestMs * 2 > totalVoicedMs &&
    bestMs >= Math.min(MIN_VOICED_OVERLAP_MS, durationMs * 0.15)
  ) {
    return best;
  }
  return null;
};

/**
 * Each segment takes the label of the turn it overlaps most, when that speaker covers more than
 * half of it; otherwise (and with no overlap) it is unlabelled. Text and timing are untouched.
 */
export function assignSpeakersToSegments<
  T extends { startMs: number; endMs: number; speakerLabel?: string | null },
>(segments: T[], turns: SpeakerTurn[]): (T & { speakerLabel: string | null })[] {
  return segments.map((segment) => ({
    ...segment,
    speakerLabel: labelFor(segment.startMs, segment.endMs, turns),
  }));
}
