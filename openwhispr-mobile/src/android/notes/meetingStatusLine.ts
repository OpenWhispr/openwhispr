import { isManagedMeetingAudioUri } from '@/lib/transcriptAudio';
import type { Note } from '@/android/shared/data';
import type { MeetingWork } from './meetingWork';
import type { NotesT } from './strings';

/**
 * Figma R3·4: what a meeting still being worked on says in place of its preview: its step (in
 * the accent), Saved for later, or Couldn't transcribe.
 */
export function meetingStatusLine(
  note: Note,
  work: MeetingWork | null,
  t: NotesT,
): { text: string; accent: boolean } | null {
  if (work) {
    const step =
      work.stage === 'transcribing'
        ? t(work.onPhone ? 'rowTranscribingOnPhone' : 'rowTranscribing')
        : t(
            work.stage === 'summary' && work.summary
              ? 'rowWritingSummary'
              : 'rowSeparatingSpeakers',
          );
    const part =
      work.stage === 'transcribing' && work.part
        ? t('partOf', { done: Math.max(1, work.part.done), total: work.part.total })
        : null;
    return { text: part ? `${step} · ${part}` : step, accent: true };
  }
  if (note.noteType !== 'meeting' || !isManagedMeetingAudioUri(note.id, note.sourceFile))
    return null;
  if (note.transcriptionStatus === 'idle') return { text: t('rowSavedForLater'), accent: false };
  if (note.transcriptionStatus === 'failed')
    return { text: t('rowCouldntTranscribe'), accent: false };
  return null;
}
