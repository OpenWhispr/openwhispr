import type { Note } from '@/data';
import { isSummaryInProgress } from './summaryStatus';

export type NoteRowStatus =
  | 'recording'
  | 'transcribing'
  | 'waiting-for-connection'
  | 'failed'
  | 'conflict'
  | 'not-synced'
  | 'summarizing';

export type NoteRowStatusTone = 'neutral' | 'red' | 'amber';

export const NOTE_ROW_STATUS_BADGES: Record<
  NoteRowStatus,
  { label: string; tone: NoteRowStatusTone }
> = {
  recording: { label: 'Recording', tone: 'red' },
  transcribing: { label: 'Transcribing', tone: 'neutral' },
  'waiting-for-connection': { label: 'Waiting for connection', tone: 'neutral' },
  failed: { label: 'Transcript failed', tone: 'red' },
  conflict: { label: 'Edited elsewhere', tone: 'amber' },
  'not-synced': { label: 'Not synced', tone: 'amber' },
  summarizing: { label: 'Writing summary', tone: 'neutral' },
};

export interface NoteRowStatusContext {
  /** The note's latest push was refused and nothing has settled it since. */
  pushRejected: boolean;
  /** A failed cloud meeting whose recording goes up by itself once there is a connection. */
  awaitingConnection: boolean;
}

/**
 * The one status a row shows. What is happening to the recording comes first, then what needs
 * the user (a conflict, a note that did not sync), then work that finishes by itself.
 */
export function noteRowStatus(
  note: Pick<
    Note,
    | 'transcriptionStatus'
    | 'conflictServerNote'
    | 'pendingSync'
    | 'pushAttempts'
    | 'isPrivate'
    | 'summaryStatus'
  >,
  { pushRejected, awaitingConnection }: NoteRowStatusContext,
): NoteRowStatus | null {
  switch (note.transcriptionStatus) {
    case 'recording':
      return 'recording';
    case 'transcribing':
    case 'diarizing':
      return 'transcribing';
    case 'failed':
      return awaitingConnection ? 'waiting-for-connection' : 'failed';
    default:
      break;
  }
  if (note.conflictServerNote != null) return 'conflict';
  // A private note never goes up, so it is never behind.
  if (note.isPrivate !== 1 && (pushRejected || (note.pendingSync === 1 && note.pushAttempts > 0))) {
    return 'not-synced';
  }
  if (note.transcriptionStatus === 'done' && isSummaryInProgress(note.summaryStatus)) {
    return 'summarizing';
  }
  return null;
}

export const NOTE_ROW_PREVIEW_LENGTH = 200;

/** What a row shows under its title: the note's text, else the first line of its transcript. */
export function noteRowPreview(
  note: Pick<Note, 'content'>,
  transcriptPreview: string | undefined,
): string {
  const text = note.content.trim() || transcriptPreview?.trim() || 'No additional text';
  return text.replace(/\s+/g, ' ');
}
