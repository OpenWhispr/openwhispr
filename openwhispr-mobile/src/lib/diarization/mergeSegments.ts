import { endsWithSentence } from './sentenceBoundaries';

export interface Word {
  text: string;
  startMs: number;
  endMs: number;
  /**
   * False for a token that continues the word before it (a word piece, punctuation, or any
   * token of a script written without spaces): it joins that word with no space.
   */
  startsWord?: boolean;
}

export interface SpeakerTurn {
  speakerLabel: string;
  startMs: number;
  endMs: number;
}

export interface MergedSegment {
  text: string;
  startMs: number;
  endMs: number;
  speakerLabel: string;
}

interface LabeledWord extends Word {
  speakerLabel: string;
}

/** Scripts written without spaces, where any token can open a new speaker's turn. */
const UNSPACED_SCRIPT =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

const ENDS_WITH_QUESTION = /[?？؟]["'”’)\]）」』】]*$/u;

const overlapMs = (aStart: number, aEnd: number, bStart: number, bEnd: number): number =>
  Math.max(0, Math.min(aEnd, bEnd) - Math.max(aStart, bStart));

const bestTurnLabel = (word: Word, turns: SpeakerTurn[]): string | null => {
  let best: string | null = null;
  let bestOverlap = 0;
  for (const turn of turns) {
    const ov = overlapMs(word.startMs, word.endMs, turn.startMs, turn.endMs);
    if (ov > bestOverlap) {
      bestOverlap = ov;
      best = turn.speakerLabel;
    }
  }
  return best;
};

const joinTexts = (before: string, word: Word): string =>
  word.startsWord === false ? `${before}${word.text}` : `${before} ${word.text}`;

const groupConsecutive = (words: LabeledWord[]): LabeledWord[] => {
  const segments: LabeledWord[] = [];
  for (const word of words) {
    const last = segments[segments.length - 1];
    if (last && last.speakerLabel === word.speakerLabel) {
      last.text = joinTexts(last.text, word);
      last.endMs = word.endMs;
    } else {
      segments.push({ ...word });
    }
  }
  return segments;
};

// A segment under the minimum between two segments of one other speaker is diarizer noise
// inside that speaker's sentence, so it takes their label: desktop's rule for an isolated
// flip. A reply is never noise: the last segment, one that ends a sentence ("Yes."), and one
// that answers a question all keep their speaker. Iterates to convergence, since joining
// A-b-A gives the segments around it new neighbours; each effective pass removes segments, so
// the loop is bounded by initial.length.
const absorbShortBlips = (initial: LabeledWord[], minSegmentMs: number): LabeledWord[] => {
  if (minSegmentMs === 0) return initial;

  let segments = initial;
  for (let pass = 0; pass < initial.length; pass++) {
    if (segments.length <= 2) break;

    let changed = false;
    const relabeled = segments.map((seg, i) => {
      const prev = segments[i - 1];
      const next = segments[i + 1];
      if (!prev || !next) return seg;
      if (prev.speakerLabel !== next.speakerLabel || prev.speakerLabel === seg.speakerLabel) {
        return seg;
      }
      if (seg.endMs - seg.startMs >= minSegmentMs) return seg;
      if (endsWithSentence(seg.text) || ENDS_WITH_QUESTION.test(prev.text)) return seg;
      changed = true;
      return { ...seg, speakerLabel: prev.speakerLabel };
    });
    if (!changed) break;
    segments = groupConsecutive(relabeled);
  }
  return segments;
};

/**
 * Align time-stamped words to diarizer speaker turns and return merged segments.
 *
 * Each word takes the speaker whose turn overlaps it most. A token that continues a word (a
 * word piece or punctuation) stays with that word's speaker, except in scripts written without
 * spaces, where every token is its own word.
 *
 * Blip absorption is opt-in: with the default `minSegmentMs = 0` the output mirrors the
 * diarizer's turns literally.
 */
export const mergeWordsWithSpeakers = (
  words: Word[],
  turns: SpeakerTurn[],
  opts: { minSegmentMs?: number } = {},
): MergedSegment[] => {
  if (words.length === 0) return [];
  const minSegmentMs = opts.minSegmentMs ?? 0;

  let prevLabel = turns[0]?.speakerLabel ?? 'speaker_0';
  const labeled: LabeledWord[] = words.map((word, index) => {
    const continuesWord =
      index > 0 && word.startsWord === false && !UNSPACED_SCRIPT.test(word.text);
    const label = continuesWord ? prevLabel : (bestTurnLabel(word, turns) ?? prevLabel);
    prevLabel = label;
    return { ...word, speakerLabel: label };
  });

  return absorbShortBlips(groupConsecutive(labeled), minSegmentMs).map((segment) => ({
    text: segment.text,
    startMs: segment.startMs,
    endMs: segment.endMs,
    speakerLabel: segment.speakerLabel,
  }));
};
