import type { StartRecordingArgs } from "../stores/meetingRecordingStore";
import type { NoteItem } from "../types/electron";
import { extractAttendeeKeytermNames } from "../utils/noteAttendees";
import { isExplicitSpeakerCount, resolveExpectedSpeakerCount } from "../utils/participants";
import { isMeetingAutoEndEligible } from "./meetingRecordingSession";

export function getMeetingNoteRecordingArgs(note: NoteItem | null): StartRecordingArgs {
  return {
    noteId: note?.id ?? null,
    noteTitle: note?.title ?? null,
    folderId: note?.folder_id ?? null,
    noteTranscript: note?.transcript ?? null,
    expectedCount: resolveExpectedSpeakerCount(note),
    expectedCountIsExplicit: isExplicitSpeakerCount(note?.expected_speaker_count),
    attendeeNames: extractAttendeeKeytermNames(note?.participants),
    autoEndEligible: isMeetingAutoEndEligible(note),
  };
}
