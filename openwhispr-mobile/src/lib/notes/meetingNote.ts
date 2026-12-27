import type { Note } from '@/data/types';
import { calendarEventKeyFromNote } from '@/lib/calendar/upcomingMeetings';

export const MEETING_NOTE_UNAVAILABLE =
  "Couldn't record into this note. Reopen it and check its transcript and privacy settings.";

// A pull can supply a full transcript while the device-local status still reads idle.
// The editor and the final start check must agree even after a sync during the prompt.
export function canRecordIntoMeetingNote(
  note: Note,
  userId: string | undefined,
  inPersonalSpace: boolean,
  hasSegments: boolean,
): boolean {
  const owned =
    note.ownerUserId != null
      ? note.ownerUserId === userId
      : note.remoteId == null || inPersonalSpace;
  return (
    owned &&
    !note.leftTeam &&
    note.deletedAt == null &&
    note.noteType === 'meeting' &&
    (note.transcriptionStatus ?? 'idle') === 'idle' &&
    !hasSegments &&
    !note.sourceFile &&
    !note.transcript &&
    !note.conflictServerNote &&
    calendarEventKeyFromNote(note.calendarEventId) != null
  );
}
