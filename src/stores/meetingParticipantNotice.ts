import { create } from "zustand";
import type {
  MeetingParticipantNoticePrompt,
  MeetingParticipantNoticeStatus,
  ParticipantNoticePromptAction,
} from "../types/electron";

interface MeetingParticipantNoticeState {
  prompt: MeetingParticipantNoticePrompt | null;
  retrying: boolean;
  statusPhase: MeetingParticipantNoticeStatus["phase"] | null;
}

export const useMeetingParticipantNotice = create<MeetingParticipantNoticeState>(() => ({
  prompt: null,
  retrying: false,
  statusPhase: null,
}));

export function showParticipantNoticePrompt(prompt: MeetingParticipantNoticePrompt): void {
  useMeetingParticipantNotice.setState({ prompt, retrying: false, statusPhase: null });
}

export function updateParticipantNoticeStatus(status: MeetingParticipantNoticeStatus): void {
  const current = useMeetingParticipantNotice.getState().prompt;
  if (!current || current.sessionId !== status.sessionId) return;
  useMeetingParticipantNotice.setState({ statusPhase: status.phase });
}

export function dismissParticipantNoticePrompt(sessionId?: string): void {
  const current = useMeetingParticipantNotice.getState().prompt;
  if (!current) return;
  if (sessionId && current.sessionId !== sessionId) return;
  useMeetingParticipantNotice.setState({ prompt: null, retrying: false, statusPhase: null });
}

export function answerParticipantNoticePrompt(
  sessionId: string,
  action: ParticipantNoticePromptAction
): void {
  const { prompt, retrying } = useMeetingParticipantNotice.getState();
  if (!prompt || prompt.sessionId !== sessionId) return;

  if (action === "retry") {
    if (retrying) return;
    useMeetingParticipantNotice.setState({ retrying: true, statusPhase: "posting" });
    window.electronAPI?.answerMeetingParticipantNotice?.(sessionId, "retry");
    return;
  }

  useMeetingParticipantNotice.setState({ prompt: null, retrying: false, statusPhase: null });
  if (action === "cancel" && retrying) {
    // Abort any in-flight automatic retry / lobby wait in main immediately.
    window.electronAPI?.releaseMeetingRecordingStart?.(sessionId);
  }
  window.electronAPI?.answerMeetingParticipantNotice?.(sessionId, action);
}

/** Called only when MeetingRecordingMount unmounts so main's pending promise never hangs. */
export function cancelActiveParticipantNoticePrompt(): void {
  const { prompt } = useMeetingParticipantNotice.getState();
  if (!prompt) return;
  answerParticipantNoticePrompt(prompt.sessionId, "cancel");
}
