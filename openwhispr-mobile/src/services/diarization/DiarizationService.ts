import { speakerCapFor, type Diarizer } from '@/lib/diarization/diarizer';
import { assertTransition } from '@/lib/diarization/transcriptionStatus';
import {
  whisperSegmentsToWords,
  diarizationToTurns,
  speakerLabelFor,
} from '@/lib/diarization/diarizationBridge';
import { mergeWordsWithSpeakers } from '@/lib/diarization/mergeSegments';
import { endsWithSentence } from '@/lib/diarization/sentenceBoundaries';
import { applyProvisional } from '@/lib/diarization/speakerState';
import { evaluateMeetingTranscript } from '@/lib/notes/meetingHallucinationFilter';
import { UNSPACED_SCRIPT } from '@/lib/unspacedScripts';
import type { TranscriptionResponse, TranscriptionStatus } from '@/types';
import type { NewSegment, NewSpeaker, Speaker } from '@/data/types';

/**
 * A speaker heard for less than this between two stretches of one other speaker is taken as
 * that speaker (desktop's limit for an isolated flip). Replies and the last segment are kept.
 * Caller can override via ProcessMeetingInput.minSegmentMs.
 */
export const DEFAULT_MIN_SEGMENT_MS = 800;

export interface DiarizationDeps {
  transcribe: (
    audioUri: string,
    opts: {
      wordTimestamps: boolean;
      segmentTimestamps?: boolean;
      modelName?: string;
      language?: string;
    },
  ) => Promise<TranscriptionResponse>;
  diarizer: Diarizer;
  repo: {
    getTranscriptionStatus(noteId: number): TranscriptionStatus;
    getSpeakers(noteId: number): Speaker[];
    replaceSegments(noteId: number, segments: NewSegment[]): void;
    upsertSpeakers(noteId: number, rows: NewSpeaker[]): void;
    updateSpeaker(id: number, updates: Partial<Speaker>): void;
    setTranscriptionStatus(noteId: number, status: TranscriptionStatus): void;
  };
}

/**
 * Adds a provisional speaker row for each label the note doesn't have yet. Existing rows are
 * never touched, which keeps names and locks the user set.
 */
export const insertNewSpeakers = (
  noteId: number,
  labels: Iterable<string>,
  repo: Pick<DiarizationDeps['repo'], 'getSpeakers' | 'upsertSpeakers'>,
): void => {
  const existingLabels = new Set(repo.getSpeakers(noteId).map((s) => s.speakerLabel));
  const newLabels = [...new Set(labels)].filter((l) => !existingLabels.has(l));
  const newSpeakers: NewSpeaker[] = newLabels.map((label) => {
    // Route through applyProvisional so new speakers always carry the canonical provisional state.
    const state = applyProvisional({}, { displayName: null });
    return {
      noteId,
      speakerLabel: label,
      displayName: state.displayName ?? null,
      speakerStatus: state.speakerStatus ?? 'provisional',
      // speakerLocked is an integer (0/1) in SQLite; boolean→int boundary map lives here.
      speakerLocked: state.speakerLocked ? 1 : 0,
    };
  });
  if (newSpeakers.length > 0) repo.upsertSpeakers(noteId, newSpeakers);
};

export interface ProcessMeetingInput {
  noteId: number;
  wavUri: string;
  expectedSpeakerCount?: number;
  modelName?: string;
  language?: string;
  /** The languages spoken in the meeting, for the hallucination filter. Empty or absent = unknown. */
  languages?: readonly string[];
  minSegmentMs?: number;
  /** Skip speaker separation (e.g. local call import when diarizer model is not downloaded). */
  skipDiarization?: boolean;
  /** Checked before persisting segments/speakers/status so deleted notes or account switches don't write orphan rows. */
  shouldAbort?: () => boolean;
}

export interface ProcessMeetingResult {
  speakerEmbeddingsByLabel: Record<string, number[]>;
}

const UNDIARIZED_PAUSE_BREAK_MS = 1_500;
const UNDIARIZED_SENTENCE_PAUSE_MS = 600;
const UNDIARIZED_MAX_SEGMENT_MS = 20_000;
const UNDIARIZED_MAX_WORDS = 35;
const UNDIARIZED_UTTERANCE_AVG_DURATION_MS = 1_500;

function isWordLevelSegments(
  segments: Array<{ text: string; startMs: number; endMs: number }>,
  segmentGranularity?: TranscriptionResponse['segmentGranularity'],
): boolean {
  if (segmentGranularity === 'utterance') return false;
  if (segmentGranularity === 'word') return true;
  if (segments.length <= 1) return false;

  const hasUnspacedScript = segments.some((seg) => UNSPACED_SCRIPT.test(seg.text));
  if (hasUnspacedScript) {
    const totalNonWsChars = segments.reduce(
      (sum, seg) => sum + seg.text.replace(/\s+/g, '').length,
      0,
    );
    const hasSentencePunctuation = segments.some((seg) => /[.!?。！？]/.test(seg.text));
    if (hasSentencePunctuation || totalNonWsChars / segments.length > 3) {
      return false;
    }
  }

  const totalWords = segments.reduce(
    (sum, seg) => sum + seg.text.split(/\s+/).filter(Boolean).length,
    0,
  );
  if (totalWords / segments.length > 2) return false;

  const sentenceEndingCount = segments.filter((seg) => endsWithSentence(seg.text)).length;
  if (sentenceEndingCount / segments.length > 0.5) return false;

  const avgDurationMs =
    segments.reduce((sum, seg) => sum + Math.max(0, seg.endMs - seg.startMs), 0) / segments.length;
  if (avgDurationMs >= UNDIARIZED_UTTERANCE_AVG_DURATION_MS) return false;

  return true;
}

/**
 * Converts timed Whisper/Parakeet segments into timestamped speakerless note segments.
 * When the engine emits per-word tokens (Parakeet tokenTimings or Whisper maxLen=1), merges
 * adjacent words into natural sentence/pause-bounded chunks instead of one row per word.
 */
function buildUndiarizedSegments(
  noteId: number,
  rawSegments: TranscriptionResponse['segments'],
  segmentGranularity?: TranscriptionResponse['segmentGranularity'],
): NewSegment[] {
  const nonEmpty = (rawSegments ?? [])
    .map((seg) => ({
      text: seg.text.trim(),
      startMs: Math.max(0, seg.t0 * 10),
      endMs: Math.max(0, seg.t0, seg.t1) * 10,
    }))
    .filter((seg) => seg.text.length > 0);
  if (nonEmpty.length === 0) return [];

  if (!isWordLevelSegments(nonEmpty, segmentGranularity)) {
    return nonEmpty.map((seg) => ({
      noteId,
      text: seg.text,
      startMs: seg.startMs,
      endMs: seg.endMs,
      speakerLabel: null,
    }));
  }

  const grouped: NewSegment[] = [];
  let parts: string[] = [];
  let segStartMs = nonEmpty[0].startMs;
  let segEndMs = nonEmpty[0].endMs;

  const flush = (): void => {
    if (parts.length === 0) return;
    grouped.push({
      noteId,
      text: parts.join(' ').replace(/\s+([.,!?;:])/g, '$1'),
      startMs: segStartMs,
      endMs: segEndMs,
      speakerLabel: null,
    });
    parts = [];
  };

  for (const token of nonEmpty) {
    if (parts.length > 0) {
      const gapMs = token.startMs - segEndMs;
      const prevEndsSentence = endsWithSentence(parts[parts.length - 1]);
      const spanMs = token.endMs - segStartMs;
      if (
        gapMs >= UNDIARIZED_PAUSE_BREAK_MS ||
        (prevEndsSentence && gapMs >= UNDIARIZED_SENTENCE_PAUSE_MS) ||
        spanMs >= UNDIARIZED_MAX_SEGMENT_MS ||
        parts.length >= UNDIARIZED_MAX_WORDS
      ) {
        flush();
        segStartMs = token.startMs;
        segEndMs = token.endMs;
      } else {
        segEndMs = Math.max(segEndMs, token.endMs);
      }
    } else {
      segStartMs = token.startMs;
      segEndMs = token.endMs;
    }
    parts.push(token.text);
  }
  flush();
  return grouped;
}

// On-device engines report no log-probabilities and the recording has no level trace here, so
// only the filter's rules that need no audio evidence drop a segment: stock phrases, annotations
// and wrong-script fragments. Whether a repeat was said ("no no no no no", a chant) or is a
// decoder loop can't be told without the audio, so a repeat is kept whole.
const REPETITION_REASONS = new Set(['repetition_loop', 'repetition_loop_trimmed']);

const withoutHallucinations = (
  segments: NewSegment[],
  languages: readonly string[],
): NewSegment[] =>
  segments.flatMap((segment) => {
    const decision = evaluateMeetingTranscript(segment.text ?? '', { languages });
    if (decision.reason && REPETITION_REASONS.has(decision.reason)) return [segment];
    return decision.action === 'drop' ? [] : [{ ...segment, text: decision.text }];
  });

const NO_SPEECH_MESSAGE = 'No speech was detected in this recording.';

export const processMeeting = async (
  input: ProcessMeetingInput,
  deps: DiarizationDeps,
): Promise<ProcessMeetingResult> => {
  const { noteId, wavUri } = input;
  const speakerCap = speakerCapFor(input.expectedSpeakerCount);
  const minSegmentMs = input.minSegmentMs ?? DEFAULT_MIN_SEGMENT_MS;
  const languages = input.languages ?? [];

  // Seed from the note's REAL current status (handles re-diarize from a terminal state), and assert
  // every transition so an illegal jump throws.
  let current: TranscriptionStatus = deps.repo.getTranscriptionStatus(noteId);
  const advance = (next: TranscriptionStatus): void => {
    assertTransition(current, next);
    deps.repo.setTranscriptionStatus(noteId, next);
    current = next;
  };

  let entered = false;
  try {
    if (current !== 'transcribing') {
      advance('transcribing');
    }
    entered = true;
    const transcription = await deps.transcribe(wavUri, {
      // Request utterance-level segment timestamps when skipping diarization so Whisper keeps
      // natural BPE word/CJK spacing (maxLen=0) while Parakeet still supplies timed tokens.
      wordTimestamps: !input.skipDiarization,
      ...(input.skipDiarization ? { segmentTimestamps: true } : {}),
      modelName: input.modelName,
      language: input.language,
    });
    if (input.shouldAbort?.()) {
      return { speakerEmbeddingsByLabel: {} };
    }

    if (input.skipDiarization) {
      const timedSegments = buildUndiarizedSegments(
        noteId,
        transcription.segments,
        transcription.segmentGranularity,
      );
      const fallbackText = transcription.text?.trim();
      const transcribed: NewSegment[] =
        timedSegments.length > 0
          ? timedSegments
          : fallbackText
            ? [{ noteId, text: fallbackText, startMs: 0, endMs: 0, speakerLabel: null }]
            : [];
      const segments = withoutHallucinations(transcribed, languages);
      if (segments.length === 0) {
        throw new Error(NO_SPEECH_MESSAGE);
      }
      deps.repo.replaceSegments(noteId, segments);
      advance('done');
      return { speakerEmbeddingsByLabel: {} };
    }

    const words = whisperSegmentsToWords(transcription.segments ?? []);
    if (words.length === 0) {
      // Guard: no word timestamps means we cannot build a speaker-labelled transcript.
      // Fail loudly instead of persisting an empty "done" meeting.
      throw new Error(
        'No word timestamps from transcription; cannot build a speaker-labelled transcript.',
      );
    }

    advance('diarizing');
    const diarization = await deps.diarizer.diarize(wavUri, speakerCap);
    if (input.shouldAbort?.()) {
      return { speakerEmbeddingsByLabel: {} };
    }
    const turns = diarizationToTurns(diarization);
    const speakerEmbeddingsByLabel = Object.fromEntries(
      Object.entries(diarization.embeddings).map(([id, embedding]) => [
        speakerLabelFor(Number(id)),
        embedding,
      ]),
    );

    const merged = mergeWordsWithSpeakers(words, turns, { minSegmentMs });

    const segments = withoutHallucinations(
      merged.map((seg) => ({
        noteId,
        text: seg.text,
        startMs: seg.startMs,
        endMs: seg.endMs,
        speakerLabel: seg.speakerLabel,
      })),
      languages,
    );
    if (segments.length === 0) {
      throw new Error(NO_SPEECH_MESSAGE);
    }
    deps.repo.replaceSegments(noteId, segments);

    insertNewSpeakers(
      noteId,
      segments.flatMap((segment) => (segment.speakerLabel ? [segment.speakerLabel] : [])),
      deps.repo,
    );

    advance('done');
    return { speakerEmbeddingsByLabel };
  } catch (error) {
    // Only mark failed if this run actually entered 'transcribing' and the note is still live.
    if (entered && !input.shouldAbort?.()) {
      deps.repo.setTranscriptionStatus(noteId, 'failed');
    }
    throw error;
  }
};
