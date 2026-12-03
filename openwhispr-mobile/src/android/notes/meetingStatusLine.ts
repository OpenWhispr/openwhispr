import { isManagedMeetingAudioUri } from '@/lib/transcriptAudio';
import type { Note } from '@/android/shared/data';
import { partNow, type MeetingWork } from './meetingWork';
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
        : work.stage === 'speakers'
          ? t('rowSeparatingSpeakers')
          : t(work.summary ? 'rowWritingSummary' : 'rowFinishing');
    const part =
      work.stage === 'transcribing' && work.part
        ? t('partOf', { done: partNow(work.part), total: work.part.total })
        : null;
    return { text: part ? `${step} · ${part}` : step, accent: true };
  }
  if (note.noteType !== 'meeting' || !isManagedMeetingAudioUri(note.id, note.sourceFile))
    return null;
  if (note.transcriptionStatus === 'idle') return { text: t('rowSavedForLater'), accent: false };
  if (note.transcriptionStatus === 'failed') {
    // Loaded on use, so a list row doesn't load the notes database until a meeting failed.
    const { notesRepository } =
      require('@/android/shared/data') as typeof import('@/android/shared/data');
    const partial = notesRepository.getSegments(note.id).some((segment) => segment.text?.trim());
    return { text: t(partial ? 'rowTranscriptIncomplete' : 'rowCouldntTranscribe'), accent: false };
  }
  return null;
}
