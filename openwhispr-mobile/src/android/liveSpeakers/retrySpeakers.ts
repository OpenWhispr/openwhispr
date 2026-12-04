/**
 * Speakers for a meeting transcribed again from its recording (Try again, Transcribe now). The
 * new transcript replaces the saved lines, so without this every label is lost and the meeting
 * becomes one "Unknown speaker" block.
 *
 * - A provider that labels speakers (Deepgram, AssemblyAI, OpenAI's diarize model) returns turns:
 *   each of its speakers takes the saved label it overlaps most, so "Speaker 2" and any name given
 *   stay on that person.
 * - A transcript with no timings (OpenWhispr Cloud, Gemini, an OpenAI key whose diarize model
 *   failed) is matched to the saved lines word by word: a sentence the saved lines also hold keeps
 *   their speaker and time; one they missed (the network was down) gets the time between its
 *   neighbours and no speaker, which the on-phone speaker pass then fills in from the recording.
 *   It is only as good as the saved lines' times (an OpenAI live meeting's drift after a
 *   reconnect shifts its speakers), hence the diarize model for OpenAI keys.
 *
 * The result has the live meeting's shape, so `saveLiveSpeakers` and `runSpeakerPass` take it.
 */
import type { SpeakerTurn } from '@/android/providers/mobileProviders';
import type { RealtimeUtterance } from '@/android/shared/services/transcription/realtimeEvents';
import type { LineSpan } from './lineClock';

export interface SavedLine {
  text: string;
  startMs: number;
  endMs: number;
  speakerLabel: string | null;
}

export interface RetryLines {
  utterances: RealtimeUtterance[];
  result: {
    labels: Record<string, string>;
    spans: Record<string, LineSpan>;
    providerLabelled: boolean;
  };
}

interface Line {
  text: string;
  startMs: number;
  endMs: number;
  label: string | null;
  providerSpeaker: string | null;
  estimated: boolean;
}

// How far ahead of the last match a word may be found in the saved lines. Words only the retry
// heard (the offline stretch) match nothing and leave the place in the saved lines where it was.
const LOOKAHEAD_WORDS = 40;

const SENTENCES = /[^.!?。！？]+[.!?。！？]+["')\]]*\s*|[^.!?。！？]+$/g;

const normalize = (word: string) =>
  word.toLowerCase().replace(/[.,!?;:"'“”‘’()[\]{}…—–\-。！？、，]/g, '');

const overlap = (a: { startMs: number; endMs: number }, b: { startMs: number; endMs: number }) =>
  Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));

/** The next `speaker_N` no saved label or speaker row uses. */
function labelMaker(known: Iterable<string | null>) {
  let next =
    Math.max(
      -1,
      ...[...known]
        .map((label) => Number((label ?? '').replace('speaker_', '')))
        .filter((value) => Number.isInteger(value)),
    ) + 1;
  return () => `speaker_${next++}`;
}

/**
 * Each provider speaker → the saved label it shares the most time with, else a new one. In a
 * recording sent in parts (`2:A`) each part names its speakers afresh, so the labels are matched
 * part by part, and a part's speaker that matches none gets no label: the speaker pass gives it
 * one from the recording, rather than every part adding new people.
 */
function turnLines(
  turns: SpeakerTurn[],
  saved: SavedLine[],
  known: string[],
  inParts: boolean,
): Line[] {
  const part = (speaker: string) => (inParts ? speaker.slice(0, speaker.indexOf(':')) : '');
  const shared = new Map<string, number>();
  for (const turn of turns)
    for (const line of saved) {
      if (!line.speakerLabel) continue;
      const amount = overlap(turn, line);
      if (!amount) continue;
      const key = JSON.stringify([turn.speaker, line.speakerLabel]);
      shared.set(key, (shared.get(key) ?? 0) + amount);
    }
  const mapping = new Map<string, string | null>();
  const taken = new Set<string>();
  [...shared.entries()]
    .sort((a, b) => b[1] - a[1])
    .forEach(([key]) => {
      const [speaker, label] = JSON.parse(key) as [string, string];
      const claim = JSON.stringify([part(speaker), label]);
      if (mapping.has(speaker) || taken.has(claim)) return;
      mapping.set(speaker, label);
      taken.add(claim);
    });
  const fresh = labelMaker([...known, ...saved.map((line) => line.speakerLabel)]);
  return turns.map((turn) => {
    if (!mapping.has(turn.speaker)) mapping.set(turn.speaker, inParts ? null : fresh());
    return {
      text: turn.text,
      startMs: turn.startMs,
      endMs: turn.endMs,
      label: mapping.get(turn.speaker)!,
      providerSpeaker: inParts ? null : turn.speaker,
      estimated: false,
    };
  });
}

/** The retry's sentences, placed and labelled by the saved lines they match. */
function alignedLines(text: string, durationMs: number, saved: SavedLine[]): Line[] {
  const savedWords = saved.flatMap((line) => {
    const words = line.text.split(/\s+/).filter(Boolean);
    const step = (line.endMs - line.startMs) / Math.max(1, words.length);
    return words.map((word, index) => ({
      norm: normalize(word),
      startMs: line.startMs + index * step,
      endMs: line.startMs + (index + 1) * step,
      label: line.speakerLabel,
    }));
  });
  const sentences = (text.match(SENTENCES) ?? [text]).map((sentence) => sentence.trim());
  const words = sentences.flatMap((sentence, index) =>
    sentence
      .split(/\s+/)
      .map((word) => ({ sentence: index, norm: normalize(word) }))
      .filter((word) => word.norm),
  );
  const matches: (typeof savedWords)[number][][] = sentences.map(() => []);
  let position = 0;
  words.forEach((word, index) => {
    const end = Math.min(savedWords.length, position + LOOKAHEAD_WORDS);
    for (let at = position; at < end; at++) {
      if (savedWords[at].norm !== word.norm) continue;
      // Away from the expected place, the next word must match too, so a common word ("the")
      // in a stretch only the retry heard doesn't pull the place past what the saved lines hold.
      if (at > position && words[index + 1]?.norm !== savedWords[at + 1]?.norm) continue;
      matches[word.sentence].push(savedWords[at]);
      position = at + 1;
      break;
    }
  });

  const lines: (Line & { placed: boolean })[] = sentences.map((sentence, index) => {
    const found = matches[index];
    const votes = new Map<string, number>();
    for (const word of found)
      if (word.label) votes.set(word.label, (votes.get(word.label) ?? 0) + 1);
    const label = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    return {
      text: sentence,
      startMs: found.length ? Math.round(found[0].startMs) : 0,
      endMs: found.length ? Math.round(found[found.length - 1].endMs) : 0,
      label,
      providerSpeaker: null,
      estimated: !found.length,
      placed: found.length > 0,
    };
  });

  // Sentences the saved lines missed share the time between their placed neighbours by length.
  for (let first = 0; first < lines.length; first++) {
    if (lines[first].placed) continue;
    let last = first;
    while (last + 1 < lines.length && !lines[last + 1].placed) last++;
    const from = first > 0 ? lines[first - 1].endMs : 0;
    const to = Math.max(from, last + 1 < lines.length ? lines[last + 1].startMs : durationMs);
    const run = lines.slice(first, last + 1);
    const total = run.reduce((sum, line) => sum + line.text.length, 0) || 1;
    let before = 0;
    for (const line of run) {
      line.startMs = Math.round(from + (before / total) * (to - from));
      before += line.text.length;
      line.endMs = Math.round(from + (before / total) * (to - from));
    }
    first = last;
  }

  // Neighbouring sentences of one speaker (or of none) make one line, as live lines are.
  const merged: Line[] = [];
  for (const { placed, ...line } of lines) {
    if (!line.text) continue;
    const previous = merged[merged.length - 1];
    if (previous && previous.label === line.label && previous.estimated === !placed) {
      previous.text = `${previous.text} ${line.text}`;
      previous.endMs = Math.max(previous.endMs, line.endMs);
    } else merged.push({ ...line, estimated: !placed });
  }
  return merged;
}

export function retryLines(input: {
  noteId: number;
  text: string;
  durationMs: number;
  turns?: SpeakerTurn[];
  /** The turns come from a recording sent in parts (TranscriptionService). */
  turnsInParts?: boolean;
  saved: SavedLine[];
  /** Every speaker row's label, so a new speaker never takes a removed one's name. */
  knownLabels?: string[];
}): RetryLines {
  const saved = input.saved.filter((line) => line.text.trim());
  // The provider's length of the recording; Cloud reports none, so the saved lines' end.
  const durationMs =
    input.durationMs > 0 ? input.durationMs : Math.max(0, ...saved.map((line) => line.endMs));
  const lines: Line[] = input.turns?.length
    ? turnLines(input.turns, saved, input.knownLabels ?? [], !!input.turnsInParts)
    : saved.length
      ? alignedLines(input.text.trim(), durationMs, saved)
      : [
          {
            text: input.text.trim(),
            startMs: 0,
            endMs: durationMs,
            label: null,
            providerSpeaker: null,
            estimated: true,
          },
        ];
  const result: RetryLines['result'] = {
    labels: {},
    spans: {},
    // Speakers named in parts don't carry across parts: the speaker pass settles them.
    providerLabelled: !!input.turns?.length && !input.turnsInParts,
  };
  const utterances = lines.map((line, index): RealtimeUtterance => {
    const itemId = `recovered-${input.noteId}-${index}`;
    if (line.label) result.labels[itemId] = line.label;
    result.spans[itemId] = {
      itemId,
      startMs: line.startMs,
      endMs: line.endMs,
      estimated: line.estimated,
      providerSpeaker: line.providerSpeaker,
    };
    return { itemId, text: line.text, startMs: line.startMs, endMs: line.endMs };
  });
  return { utterances, result };
}
