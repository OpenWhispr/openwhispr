import React, { useEffect, useRef } from 'react';
import { useAuthStore } from '@/android/store/useAuthStore';
import { meetingOnDevice } from './meetingRouting';
import { requiresRealAccount } from '@/android/lib/accountAccess';
import { RecordingView } from './notes/RecordingView';
import { notesT } from './notes/strings';
import i18n from './strings';
import { useNotesStore } from '@/android/store/useNotesStore';
import { formatNoteMetaDate } from '@/android/lib/notes/noteMeta';
import { requestMeetingSheet } from './notes/meetingSheetRequest';

/** How long a start from the Notes Start sheet waits for its calendar event to load. */
const AUTOSTART_WAIT_MS = 1500;

/** Whether this meeting can start without anything more from the user. */
function canStartNow(user: Parameters<typeof requiresRealAccount>[0]): boolean {
  if (meetingOnDevice()) return true;
  const { meetingKey } =
    require('./providers/liveMeeting') as typeof import('./providers/liveMeeting');
  return !!meetingKey() || !requiresRealAccount(user);
}

/**
 * The recorder before it records. Started from the Record a meeting sheet (Figma R0), it shows
 * the recording view at once in "Starting" (R5·2) and begins; opened any other way (a link
 * without the sheet, or a meeting that needs a sign-in), it goes back to Notes and opens that
 * sheet, so no setup page or stock header ever shows.
 */
export function MeetingSetup({
  onStart,
  autoStart = false,
  ready = true,
  title,
  place,
}: {
  onStart: () => void;
  /** Where it was started from, so the sheet it goes back to files it there. */
  place?: { folderId?: number; spaceId?: number; eventId?: number };
  /** A start is under way; the view already reads "Starting". */
  busy?: boolean;
  /** Started from the Notes Start sheet (Figma R0): begin at once instead of asking again. */
  autoStart?: boolean;
  /** Whatever the start needs has loaded (the picked calendar event); waits at most 1.5 s. */
  ready?: boolean;
  title?: string | null;
}) {
  const user = useAuthStore((state) => state.user);
  const canStart = canStartNow(user);
  const started = useRef(false);
  const sentBack = useRef(false);
  const startRef = useRef(onStart);
  startRef.current = onStart;
  const placeRef = useRef(place);
  placeRef.current = place;
  useEffect(() => {
    if (started.current || sentBack.current) return;
    if (!autoStart || !canStart) {
      sentBack.current = true;
      requestMeetingSheet(null, placeRef.current);
      return;
    }
    const go = () => {
      if (started.current) return;
      started.current = true;
      startRef.current();
    };
    // After the recorder's own mount effects, which reset its start generation and would
    // otherwise cancel a start made during the same commit.
    const timer = setTimeout(go, ready ? 50 : AUTOSTART_WAIT_MS);
    return () => clearTimeout(timer);
  }, [autoStart, canStart, ready]);
  return <StartingView title={title} place={place} />;
}

/** Figma R5·2's chips before the note exists: today's date and the folder it will go in. */
function useStartingChips(place?: { folderId?: number; spaceId?: number }): string[] {
  const folders = useNotesStore((state) => state.folders);
  const getSpaceFolders = useNotesStore((state) => state.getSpaceFolders);
  const date = formatNoteMetaDate(new Date(), new Date(), {
    language: i18n.language,
    today: notesT('today'),
    yesterday: notesT('yesterday'),
  });
  const choices = place?.spaceId != null ? getSpaceFolders(place.spaceId) : folders;
  const folder =
    place?.folderId != null
      ? choices.find((value) => value.id === place.folderId)
      : folders.find((value) => value.name.trim().toLowerCase() === 'meetings');
  return folder ? [date, folder.name] : [date];
}

/** The recording view while the microphone starts (or the note is about to open). */
export function StartingView({
  title,
  status = 'starting',
  place,
}: {
  title?: string | null;
  status?: 'starting' | 'saving';
  place?: { folderId?: number; spaceId?: number };
}) {
  const chips = useStartingChips(place);
  return (
    <RecordingView
      status={status}
      elapsedSeconds={0}
      title={title?.trim() || notesT('untitled')}
      chips={chips}
      rawNotes=""
      onChangeRawNotes={() => {}}
      transcript={null}
      onStop={() => {}}
      keyboardHeight={0}
    />
  );
}
