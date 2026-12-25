// A port of desktop's src/helpers/diarizationTurnSplit.js, without the provider sentence times
// mobile never receives: update it by hand when that changes.
import { UNKNOWN_SPEAKER_LABEL } from './diarizationBridge';
import type { SpeakerTurn } from './mergeSegments';
import { findSentenceBoundaries } from './sentenceBoundaries';

export const MIN_TURN_DURATION_TO_SPLIT_MS = 8000;
/**
 * A sentence's time is its share of the row's characters, which drifts as the row grows. Past
 * this a row is a stretch transcribed in one piece, not an utterance, and is left whole.
 */
export const MAX_TURN_DURATION_TO_SPLIT_MS = 30_000;
export const MIN_MULTI_SPEAKER_OVERLAP_MS = 1500;
const SHORT_FLIP_MAX_MS = 800;
const SHORT_FLIP_KEEP_RATIO = 0.35;
const MAX_NEAREST_SPEAKER_DISTANCE_MS = 5000;

export interface SentenceSpan {
  text: string;
  start: number;
  end: number;
}

/** Sentences as offsets into the trimmed text. */
export function splitIntoSentenceSpans(text: string): SentenceSpan[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  const spans: SentenceSpan[] = [];
  let cursor = 0;
  for (const end of [...findSentenceBoundaries(trimmed), trimmed.length]) {
    const raw = trimmed.slice(cursor, end);
    const start = cursor + (raw.length - raw.trimStart().length);
    spans.push({ text: raw.trim(), start, end });
    cursor = end;
  }
  return spans;
}

const overlapMs = (startMs: number, endMs: number, turn: SpeakerTurn): number =>
  Math.max(0, Math.min(endMs, turn.endMs) - Math.max(startMs, turn.startMs));

interface WindowSpeaker {
  speaker: string | null;
  overlapBySpeaker: Map<string, number>;
  bestOverlap: number;
}

function pickSpeakerForWindow(startMs: number, endMs: number, turns: SpeakerTurn[]): WindowSpeaker {
  const midpoint = (startMs + endMs) / 2;
  const overlapBySpeaker = new Map<string, number>();
  let overlapSpeaker: string | null = null;
  let bestOverlap = 0;
  let nearestSpeaker: string | null = null;
  let nearestDistance = Number.POSITIVE_INFINITY;

  for (const turn of turns) {
    const overlap = overlapMs(startMs, endMs, turn);
    if (overlap > 0) {
      const total = (overlapBySpeaker.get(turn.speakerLabel) ?? 0) + overlap;
      overlapBySpeaker.set(turn.speakerLabel, total);
      if (total > bestOverlap) {
        bestOverlap = total;
        overlapSpeaker = turn.speakerLabel;
      }
    }
    const distance = Math.max(turn.startMs - midpoint, midpoint - turn.endMs, 0);
    if (distance < nearestDistance) {
      nearestDistance = distance;
      nearestSpeaker = turn.speakerLabel;
    }
  }

  const speaker =
    overlapSpeaker ?? (nearestDistance <= MAX_NEAREST_SPEAKER_DISTANCE_MS ? nearestSpeaker : null);
  return { speaker, overlapBySpeaker, bestOverlap };
}

/**
 * One row per consecutive speaker turn, when the row lasts 8 to 30 s, holds two or more
 * sentences and the diarizer heard two or more speakers for 1.5 s each inside it; otherwise
 * null. Only those speakers can take a sentence, an isolated flip under 0.8 s stays with the
 * speaker around it, and the parts hold the row's text exactly.
 */
export function splitMultiSpeakerTurn<T extends { text: string; startMs: number; endMs: number }>(
  segment: T,
  turns: SpeakerTurn[],
): (T & { speakerLabel: string })[] | null {
  const { startMs, endMs } = segment;
  const durationMs = endMs - startMs;
  if (
    !(durationMs >= MIN_TURN_DURATION_TO_SPLIT_MS && durationMs <= MAX_TURN_DURATION_TO_SPLIT_MS)
  ) {
    return null;
  }

  const trimmed = segment.text.trim();
  const sentences = splitIntoSentenceSpans(trimmed);
  if (sentences.length < 2) return null;

  const msBySpeaker = new Map<string, number>();
  for (const turn of turns) {
    if (turn.speakerLabel === UNKNOWN_SPEAKER_LABEL) continue;
    const overlap = overlapMs(startMs, endMs, turn);
    if (overlap > 0) {
      msBySpeaker.set(turn.speakerLabel, (msBySpeaker.get(turn.speakerLabel) ?? 0) + overlap);
    }
  }
  const activeSpeakers = new Set(
    [...msBySpeaker].filter(([, ms]) => ms >= MIN_MULTI_SPEAKER_OVERLAP_MS).map(([label]) => label),
  );
  if (activeSpeakers.size < 2) return null;

  // Only speakers heard at length in this turn can take a sentence.
  const activeTurns = turns.filter((turn) => activeSpeakers.has(turn.speakerLabel));
  // No per-sentence times on mobile: each sentence takes its share of the row's characters.
  const timeAt = (charPos: number): number => startMs + (charPos / trimmed.length) * durationMs;

  const scored = sentences.map((sentence) => {
    const start = timeAt(sentence.start);
    const end = timeAt(sentence.end);
    return { sentence, start, end, ...pickSpeakerForWindow(start, end, activeTurns) };
  });

  for (let i = 0; i < scored.length; i += 1) {
    if (scored[i].speaker) continue;
    scored[i].speaker =
      scored[i - 1]?.speaker ?? scored.slice(i + 1).find((item) => item.speaker)?.speaker ?? null;
  }

  // Keep isolated short A -> B -> A flips with A while A was still heard in them.
  for (let i = 1; i < scored.length - 1; i += 1) {
    const prevSpeaker = scored[i - 1].speaker;
    const current = scored[i];
    if (prevSpeaker === null || prevSpeaker !== scored[i + 1].speaker) continue;
    if (current.speaker === prevSpeaker) continue;
    if (current.end - current.start >= SHORT_FLIP_MAX_MS) continue;
    const prevOverlap = current.overlapBySpeaker.get(prevSpeaker) ?? 0;
    if (current.bestOverlap <= 0 || prevOverlap >= current.bestOverlap * SHORT_FLIP_KEEP_RATIO) {
      current.speaker = prevSpeaker;
    }
  }

  const groups: {
    speaker: string | null;
    textStart: number;
    textEnd: number;
    start: number;
    end: number;
  }[] = [];
  for (const item of scored) {
    const last = groups[groups.length - 1];
    if (last && last.speaker === item.speaker) {
      last.textEnd = item.sentence.end;
      last.end = item.end;
    } else {
      groups.push({
        speaker: item.speaker,
        textStart: item.sentence.start,
        textEnd: item.sentence.end,
        start: item.start,
        end: item.end,
      });
    }
  }
  if (groups.length < 2) return null;

  const parts: (T & { speakerLabel: string })[] = [];
  for (const group of groups) {
    if (group.speaker === null) return null;
    parts.push({
      ...segment,
      text: trimmed.slice(group.textStart, group.textEnd),
      startMs: Math.round(group.start),
      endMs: Math.round(group.end),
      speakerLabel: group.speaker,
    });
  }
  return parts;
}
