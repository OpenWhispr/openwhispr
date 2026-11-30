import type { StartRecordingArgs } from "../stores/meetingRecordingStore";
import type { NoteItem } from "../types/electron";
import { parseSeedSegments } from "../utils/parseTranscriptSegments";
import { isExplicitSpeakerCount, resolveExpectedSpeakerCount } from "../utils/participants";
import { isMeetingAutoEndEligible } from "./meetingRecordingSession";

export function getMeetingNoteRecordingArgs(note: NoteItem | null): StartRecordingArgs {
  return {
    noteId: note?.id ?? null,
    noteTitle: note?.title ?? null,
    folderId: note?.folder_id ?? null,
    seedSegments: parseSeedSegments(note?.transcript),
    diarizationEnabled: note?.diarization_enabled == null ? null : note.diarization_enabled === 1,
    expectedCount: resolveExpectedSpeakerCount(note),
    expectedCountIsExplicit: isExplicitSpeakerCount(note?.expected_speaker_count),
    autoEndEligible: isMeetingAutoEndEligible(note),
  };
}
