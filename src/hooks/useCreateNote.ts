import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { MeetingStartSource, NoteItem } from "../types/electron";
import {
  revealContainer,
  setActiveContext,
  setActiveNoteId,
  useActiveContext,
} from "../stores/noteStore";
import {
  cancelPreparedTranscription,
  prepareTranscription,
  startRecording,
  useMeetingRecordingStore,
  type StartRecordingResult,
} from "../stores/meetingRecordingStore";
import { useTranscriptionContextAllowed } from "./usePolicy";
import { getMeetingNoteRecordingArgs } from "../helpers/meetingRecordingNote";

/** Start a meeting recording seeded with the note's transcript and speaker setup. */
export function startRecordingForNote(
  note: NoteItem | null,
  recorderName: string | undefined,
  startSource: MeetingStartSource,
  canAutoStart?: () => boolean,
  noteSessionId?: string
): Promise<StartRecordingResult> {
  return startRecording({
    ...getMeetingNoteRecordingArgs(note),
    recorderName,
    noteSessionId,
    startSource,
    canAutoStart,
  });
}

/**
 * Creates a note, opens it, and starts recording into it unless policy keeps that
 * manual. A null space resolves to the private space in the database, so this works
 * before the Notes tree loads.
 */
export function useCreateNote(canAutoStart: () => boolean) {
  const { t } = useTranslation();
  const activeContext = useActiveContext();
  const isRecording = useMeetingRecordingStore((s) => s.isRecording);
  const recordingAllowed = useTranscriptionContextAllowed("meeting");

  const createNoteIn = useCallback(
    async (spaceId: number | null, folderId: number | null) => {
      let willAutoRecord = recordingAllowed && !isRecording && canAutoStart();
      if (willAutoRecord) {
        // An invalid or non-streaming Note Recording provider can throw while
        // resolving its route. That must not prevent saving/opening the note;
        // skip only the optional automatic recording in that case.
        try {
          void prepareTranscription();
        } catch {
          willAutoRecord = false;
        }
      }
      let result;
      try {
        result = await window.electronAPI.saveNote(
          t("notes.list.untitledNote"),
          "",
          "personal",
          null,
          null,
          folderId,
          spaceId
        );
      } catch (error) {
        if (willAutoRecord) cancelPreparedTranscription();
        throw error;
      }
      if (!result.success || !result.note) {
        if (willAutoRecord) cancelPreparedTranscription();
        return false;
      }
      setActiveContext(result.note.space_id, result.note.folder_id);
      revealContainer(result.note.space_id, result.note.folder_id);
      setActiveNoteId(result.note.id);
      if (willAutoRecord && !isRecording && canAutoStart()) {
        void startRecordingForNote(result.note, undefined, "new-note", canAutoStart);
      } else if (willAutoRecord) {
        cancelPreparedTranscription();
      }
      return true;
    },
    [t, recordingAllowed, isRecording, canAutoStart]
  );

  const createNote = useCallback(
    () => createNoteIn(activeContext?.spaceId ?? null, activeContext?.folderId ?? null),
    [activeContext, createNoteIn]
  );

  return { createNote, createNoteIn };
}
