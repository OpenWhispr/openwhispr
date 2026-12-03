import { create } from 'zustand';

/**
 * Figma R2c / R3·3: a meeting being transcribed after it was recorded (On device after Stop, a
 * Try again, Transcribe now, or one picked up after the app closed mid-way). The note opens at
 * once and its card follows this job: `transcribing` with how far the phone has got, then
 * `speakers`, then `summary` while the title and summary are written.
 */
export type MeetingWorkStage = 'transcribing' | 'speakers' | 'summary';
export type MeetingWork = {
  stage: MeetingWorkStage;
  /** Windows decoded of the recording's total, when it's long enough to have more than one. */
  part?: { done: number; total: number };
  /** A Try again or a resumed run: the card says so. */
  retrying: boolean;
  /** Transcribed on this phone (On device, a private note) rather than by Cloud. */
  onPhone: boolean;
  /** Separating speakers is waiting for the speaker model to finish downloading. */
  speakerModel: boolean;
  /** A summary will be written at the end; without one the card shows no summary step. */
  summary: boolean;
};

/** The part being decoded now: `done` windows are finished, so the phone is on the next one. */
export function partNow(part: { done: number; total: number }): number {
  return Math.min(part.done + 1, part.total);
}

export const useMeetingWork = create<{ jobs: Record<number, MeetingWork> }>(() => ({ jobs: {} }));

const running = new Map<number, Promise<void>>();
const POLL_MS = 400;

function update(noteId: number, change: Partial<MeetingWork>) {
  useMeetingWork.setState((state) => {
    const job = state.jobs[noteId];
    // The poll runs every 400 ms: an unchanged job keeps its object, so nothing re-renders.
    const changed = (Object.keys(change) as (keyof MeetingWork)[]).some(
      (key) => JSON.stringify(job?.[key]) !== JSON.stringify(change[key]),
    );
    return job && changed ? { jobs: { ...state.jobs, [noteId]: { ...job, ...change } } } : state;
  });
}

// Loaded on use, so a list row reading a job doesn't load the notes database.
const notes = () =>
  (require('@/android/shared/data') as typeof import('@/android/shared/data')).notesRepository;

function stageOf(noteId: number): MeetingWorkStage {
  const status = notes().getTranscriptionStatus(noteId);
  return status === 'diarizing' ? 'speakers' : status === 'done' ? 'summary' : 'transcribing';
}

export function useMeetingWorkJob(noteId: number | null | undefined): MeetingWork | null {
  return useMeetingWork((state) => (noteId != null ? (state.jobs[noteId] ?? null) : null));
}

/**
 * Runs `work` (the meeting pipeline or a retry) for a note and publishes its stage until it
 * settles. One run per note: a second call while one runs gets the first. The work's own errors
 * reach the caller; the note's status (`failed`) is what the card shows afterwards.
 */
export function runMeetingWork(
  noteId: number,
  work: () => Promise<void>,
  options: {
    retrying?: boolean;
    onPhone: boolean;
    /** The recording it transcribes, so the phone's progress counts only while it decodes it. */
    audioUri?: string | null;
    speakerModelLoading?: () => boolean;
    /** Whether the summary will be written (Cloud or a text model on the phone). */
    willSummarize?: () => Promise<boolean>;
  },
): Promise<void> {
  const existing = running.get(noteId);
  if (existing) return existing;
  useMeetingWork.setState((state) => ({
    jobs: {
      ...state.jobs,
      [noteId]: {
        stage: 'transcribing',
        retrying: options.retrying ?? false,
        onPhone: options.onPhone,
        speakerModel: false,
        summary: false,
      },
    },
  }));
  options
    .willSummarize?.()
    .then((summary) => update(noteId, { summary }))
    .catch(() => undefined);
  // The phone decodes one recording at a time; its progress is this job's only while the
  // recording it decodes is this note's (not a meeting queued behind it, or a dictation).
  const { dictationEvents } =
    require('../../../modules/android-dictation/src') as typeof import('../../../modules/android-dictation/src');
  const { speechJobUri } = require('../speechJob') as typeof import('../speechJob');
  const audio = options.audioUri ?? null;
  const progress = dictationEvents?.addListener('onSpeechProgress', ({ done, total }) => {
    const job = useMeetingWork.getState().jobs[noteId];
    if (job?.stage === 'transcribing' && total > 1 && audio != null && speechJobUri() === audio)
      update(noteId, { part: { done, total } });
  });
  const poll = setInterval(() => {
    const stage = stageOf(noteId);
    update(noteId, {
      stage,
      speakerModel: stage === 'speakers' && (options.speakerModelLoading?.() ?? false),
    });
  }, POLL_MS);
  const promise = (async () => {
    try {
      await work();
    } finally {
      clearInterval(poll);
      progress?.remove();
      running.delete(noteId);
      useMeetingWork.setState((state) => {
        const jobs = { ...state.jobs };
        delete jobs[noteId];
        return { jobs };
      });
    }
  })();
  running.set(noteId, promise);
  return promise;
}
