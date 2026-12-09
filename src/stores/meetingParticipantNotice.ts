import { create } from "zustand";
import type {
  MeetingParticipantNoticePrompt,
  ParticipantNoticePromptAction,
} from "../types/electron";

interface MeetingParticipantNoticeState {
  prompt: MeetingParticipantNoticePrompt | null;
}

export const useMeetingParticipantNotice = create<MeetingParticipantNoticeState>(() => ({
  prompt: null,
}));

export function showParticipantNoticePrompt(prompt: MeetingParticipantNoticePrompt): void {
  useMeetingParticipantNotice.setState({ prompt });
}

export function dismissParticipantNoticePrompt(sessionId?: string): void {
  const current = useMeetingParticipantNotice.getState().prompt;
  if (!current) return;
  if (sessionId && current.sessionId !== sessionId) return;
  useMeetingParticipantNotice.setState({ prompt: null });
}

export function answerParticipantNoticePrompt(
  sessionId: string,
  action: ParticipantNoticePromptAction
): void {
  const current = useMeetingParticipantNotice.getState().prompt;
  if (!current || current.sessionId !== sessionId) return;
  useMeetingParticipantNotice.setState({ prompt: null });
  window.electronAPI?.answerMeetingParticipantNotice?.(sessionId, action);
}
