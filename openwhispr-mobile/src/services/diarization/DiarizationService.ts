import type { Diarizer } from '@/lib/diarization/diarizer';
import { assertTransition } from '@/lib/diarization/transcriptionStatus';
import {
  whisperSegmentsToWords,
  diarizationToTurns,
  speakerLabelFor,
} from '@/lib/diarization/diarizationBridge';
import { mergeWordsWithSpeakers } from '@/lib/diarization/mergeSegments';
import { applyProvisional } from '@/lib/diarization/speakerState';
import type { TranscriptionResponse, TranscriptionStatus } from '@/types';
import type { NewSegment, NewSpeaker, Speaker } from '@/data/types';

/**
 * Tuned blip-absorption threshold passed to mergeWordsWithSpeakers for meeting transcriptions.
 * Absorbs speaker blips shorter than this duration into the preceding segment.
 * Caller can override via ProcessMeetingInput.minSegmentMs.
 */
export const DEFAULT_MIN_SEGMENT_MS = 1500;

export interface DiarizationDeps {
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
  minSegmentMs?: number;
  /** Skip speaker separation (e.g. local call import when diarizer model is not downloaded). */
  skipDiarization?: boolean;
  /** Checked before persisting segments/speakers/status so deleted notes or account switches don't write orphan rows. */
  shouldAbort?: () => boolean;
}

export interface ProcessMeetingResult {
  speakerEmbeddingsByLabel: Record<string, number[]>;
}

export const processMeeting = async (
  input: ProcessMeetingInput,
  deps: DiarizationDeps,
): Promise<ProcessMeetingResult> => {
  const { noteId, wavUri } = input;
  const countHint = input.expectedSpeakerCount ?? 0;
  const minSegmentMs = input.minSegmentMs ?? DEFAULT_MIN_SEGMENT_MS;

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
    advance('transcribing');
    entered = true;
    const transcription = await deps.transcribe(wavUri, {
      wordTimestamps: !input.skipDiarization,
      modelName: input.modelName,
      language: input.language,
    });
    if (input.shouldAbort?.()) {
      return { speakerEmbeddingsByLabel: {} };
    }

    if (input.skipDiarization) {
      const timedSegments: NewSegment[] = (transcription.segments ?? [])
        .map((seg) => ({
          noteId,
          text: seg.text.trim(),
          startMs: Math.max(0, seg.t0 * 10),
          endMs: Math.max(seg.t0, seg.t1) * 10,
          speakerLabel: null,
        }))
        .filter((seg) => seg.text.length > 0);
      const fallbackText = transcription.text?.trim();
      const segments: NewSegment[] =
        timedSegments.length > 0
          ? timedSegments
          : fallbackText
            ? [{ noteId, text: fallbackText, startMs: 0, endMs: 0, speakerLabel: null }]
            : [];
      if (segments.length === 0) {
        throw new Error('No speech was detected in this recording.');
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
    const diarization = await deps.diarizer.diarize(wavUri, countHint);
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

    const segments: NewSegment[] = merged.map((seg) => ({
      noteId,
      text: seg.text,
      startMs: seg.startMs,
      endMs: seg.endMs,
      speakerLabel: seg.speakerLabel,
    }));
    deps.repo.replaceSegments(noteId, segments);

    insertNewSpeakers(
      noteId,
      merged.map((s) => s.speakerLabel),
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
