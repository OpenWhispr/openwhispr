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
  startRecording,
  useMeetingRecordingStore,
  type MeetingAudioSource,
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
  noteSessionId?: string,
  audioSource?: MeetingAudioSource
): Promise<StartRecordingResult> {
  return startRecording({
    ...getMeetingNoteRecordingArgs(note),
    recorderName,
    noteSessionId,
    startSource,
    canAutoStart,
    audioSource,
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
      const result = await window.electronAPI.saveNote(
        t("notes.list.untitledNote"),
        "",
        "personal",
        null,
        null,
        folderId,
        spaceId
      );
      if (!result.success || !result.note) return;
      setActiveContext(result.note.space_id, result.note.folder_id);
      revealContainer(result.note.space_id, result.note.folder_id);
      setActiveNoteId(result.note.id);
      if (recordingAllowed && !isRecording && canAutoStart()) {
        void startRecordingForNote(result.note, undefined, "new-note", canAutoStart);
      }
    },
    [t, recordingAllowed, isRecording, canAutoStart]
  );

  const createNote = useCallback(
    () => createNoteIn(activeContext?.spaceId ?? null, activeContext?.folderId ?? null),
    [activeContext, createNoteIn]
  );

  return { createNote, createNoteIn };
}
