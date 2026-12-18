import { useEffect, useState } from "react";
import type { MeetingRecordingInfo } from "../types/people";

export interface MeetingRecordingState {
  hasRecording: boolean;
  expiresAt: number | null;
}

const EMPTY: MeetingRecordingState = { hasRecording: false, expiresAt: null };

export function summarizeRecordingInfo(info: Partial<MeetingRecordingInfo> | null | undefined) {
  const recordings = info?.recordings ?? [];
  if (recordings.length === 0) return EMPTY;
  const expiries = recordings
    .map((recording) => recording.expiresAt)
    .filter((value): value is number => Number.isFinite(value));
  return {
    hasRecording: true,
    expiresAt: expiries.length > 0 ? Math.min(...expiries) : null,
  };
}

export function useMeetingRecordingInfo(noteId: number | undefined, enabled = true) {
  const [state, setState] = useState<MeetingRecordingState>(EMPTY);

  useEffect(() => {
    if (noteId == null || !enabled) {
      setState(EMPTY);
      return;
    }
    let cancelled = false;
    const load = () => {
      window.electronAPI
        ?.getMeetingRecordingInfo?.(noteId)
        .then((info) => {
          if (!cancelled) setState(info?.success ? summarizeRecordingInfo(info) : EMPTY);
        })
        .catch(() => {
          if (!cancelled) setState(EMPTY);
        });
    };
    load();
    const offReady = window.electronAPI?.onMeetingRecordingReady?.((payload) => {
      if (payload?.noteId === noteId) load();
    });
    const offPeople = window.electronAPI?.onPeopleChanged?.(load);
    return () => {
      cancelled = true;
      offReady?.();
      offPeople?.();
    };
  }, [noteId, enabled]);

  return state;
}
