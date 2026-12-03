import type { DiarizationResult, Diarizer } from '@/android/shared/lib/diarization/diarizer';
import { assertTransition } from '@/android/shared/lib/diarization/transcriptionStatus';
import {
  whisperSegmentsToWords,
  diarizationToTurns,
  speakerLabelFor,
} from '@/android/shared/lib/diarization/diarizationBridge';
import { mergeWordsWithSpeakers, type Word } from '@/android/shared/lib/diarization/mergeSegments';
import { dlog } from '@/android/lib/debugLog';
import { applyProvisional } from '@/android/shared/lib/diarization/speakerState';
import type { TranscriptionResponse, TranscriptionStatus } from '@/android/types';
import type { NewSegment, NewSpeaker, Speaker } from '@/data/types';

/**
 * Tuned blip-absorption threshold passed to mergeWordsWithSpeakers for meeting transcriptions.
 * Absorbs speaker blips shorter than this duration into the preceding segment.
 * Caller can override via ProcessMeetingInput.minSegmentMs.
 */
export const DEFAULT_MIN_SEGMENT_MS = 1500;

export interface DiarizationDeps {
  /** Throws when the owning account/mode/job is no longer current. */
  checkpoint?: () => void;
  transcribe: (
    audioUri: string,
    opts: { wordTimestamps: boolean; modelName?: string; language?: string },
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

export interface ProcessMeetingInput {
  noteId: number;
  wavUri: string;
  expectedSpeakerCount?: number;
  modelName?: string;
  language?: string;
  minSegmentMs?: number;
}

export interface ProcessMeetingResult {
  speakerEmbeddingsByLabel: Record<string, number[]>;
}

/** A pause this long starts a new line in a transcript without speakers. */
const PAUSE_MS = 1500;

/** Lines of a transcript without speakers: a new one after a sentence ends or a long pause. */
export const wordsWithoutSpeakers = (noteId: number, words: Word[]): NewSegment[] => {
  const segments: NewSegment[] = [];
  let line: { text: string; startMs: number; endMs: number } | null = null;
  for (const word of words) {
    if (line && word.startMs - line.endMs < PAUSE_MS && !/[.!?]$/.test(line.text)) {
      line.text = `${line.text} ${word.text}`;
      line.endMs = word.endMs;
      continue;
    }
    if (line) segments.push({ noteId, ...line, speakerLabel: null });
    line = { text: word.text, startMs: word.startMs, endMs: word.endMs };
  }
  if (line) segments.push({ noteId, ...line, speakerLabel: null });
  return segments;
};

export const processMeeting = async (
  input: ProcessMeetingInput,
  deps: DiarizationDeps,
): Promise<ProcessMeetingResult> => {
  const checkpoint = deps.checkpoint ?? (() => {});
  checkpoint();
  const { noteId, wavUri } = input;
  const countHint = input.expectedSpeakerCount ?? 0;
  const minSegmentMs = input.minSegmentMs ?? DEFAULT_MIN_SEGMENT_MS;

  // Seed from the note's REAL current status (handles re-diarize from a terminal state), and assert
  // every transition so an illegal jump throws.
  let current: TranscriptionStatus = deps.repo.getTranscriptionStatus(noteId);
  const advance = (next: TranscriptionStatus): void => {
    checkpoint();
    assertTransition(current, next);
    deps.repo.setTranscriptionStatus(noteId, next);
    current = next;
  };

  try {
    advance('transcribing');
    const transcription = await deps.transcribe(wavUri, {
      wordTimestamps: true,
      modelName: input.modelName,
      language: input.language,
    });
    checkpoint();
    const words = whisperSegmentsToWords(transcription.segments ?? []);
    if (words.length === 0) {
      // Guard: no word timestamps means we cannot build a speaker-labelled transcript.
      // Fail loudly instead of persisting an empty "done" meeting.
      throw new Error(
        'No word timestamps from transcription; cannot build a speaker-labelled transcript.',
      );
    }

    advance('diarizing');
    let diarization: DiarizationResult;
    try {
      diarization = await deps.diarizer.diarize(wavUri, countHint);
    } catch (error) {
      checkpoint();
      // No speaker model (it never arrived, or an older app build can't run it): the transcript
      // is still the meeting's, so it's kept without speakers rather than thrown away.
      dlog.failure('meet', 'diarize', error, { kept: 'transcript' });
      deps.repo.replaceSegments(noteId, wordsWithoutSpeakers(noteId, words));
      advance('done');
      return { speakerEmbeddingsByLabel: {} };
    }
    checkpoint();
    const turns = diarizationToTurns(diarization);
    const speakerEmbeddingsByLabel = Object.fromEntries(
      Object.entries(diarization.embeddings).map(([id, embedding]) => [
        speakerLabelFor(Number(id)),
        embedding,
      ]),
    );

    const merged = mergeWordsWithSpeakers(words, turns, { minSegmentMs });

    const segments: NewSegment[] = merged.map((seg) => ({
      noteId,
      text: seg.text,
      startMs: seg.startMs,
      endMs: seg.endMs,
      speakerLabel: seg.speakerLabel,
    }));
    deps.repo.replaceSegments(noteId, segments);

    // Insert only speakers that don't already exist; never touch existing rows (preserves locks).
    const existingLabels = new Set(deps.repo.getSpeakers(noteId).map((s) => s.speakerLabel));
    const newLabels = [...new Set(merged.map((s) => s.speakerLabel))].filter(
      (l) => !existingLabels.has(l),
    );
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
    if (newSpeakers.length > 0) deps.repo.upsertSpeakers(noteId, newSpeakers);

    advance('done');
    return { speakerEmbeddingsByLabel };
  } catch (error) {
    // A changed account may now expose another database. Never mark its row failed.
    checkpoint();
    // Record failure directly (not via advance): failure must always be recordable regardless of
    // intermediate state, and must not mask the original error by re-running assertTransition.
    deps.repo.setTranscriptionStatus(noteId, 'failed');
    throw error;
  }
};
