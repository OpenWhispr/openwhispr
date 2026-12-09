import { useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check, Copy, RefreshCw } from "../icons";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui/dialog";
import { answerParticipantNoticePrompt } from "../../stores/meetingParticipantNotice";
import type {
  MeetingParticipantNoticePrompt,
  ParticipantNoticeFallbackReason,
} from "../../types/electron";

type CopyState = "idle" | "copied" | "copiedLimited" | "failed";

const REASON_KEYS: Record<ParticipantNoticeFallbackReason, string> = {
  permission_denied: "notes.meeting.participantNoticeReasons.permissionDenied",
  unsupported_platform: "notes.meeting.participantNoticeReasons.unsupportedPlatform",
  unsupported_client: "notes.meeting.participantNoticeReasons.unsupportedClient",
  no_active_meeting: "notes.meeting.participantNoticeReasons.noActiveMeeting",
  lobby_waiting: "notes.meeting.participantNoticeReasons.lobbyWaiting",
  ambiguous_meeting: "notes.meeting.participantNoticeReasons.ambiguousMeeting",
  chat_disabled: "notes.meeting.participantNoticeReasons.chatDisabled",
  private_chat_only: "notes.meeting.participantNoticeReasons.privateChatOnly",
  draft_present: "notes.meeting.participantNoticeReasons.draftPresent",
  delivery_uncertain: "notes.meeting.participantNoticeReasons.deliveryUncertain",
  chat_unavailable: "notes.meeting.participantNoticeReasons.chatUnavailable",
};

// Never offer automatic retry on uncertain delivery (risk of double-posting) or unsupported clients.
const RETRYABLE_REASONS = new Set<ParticipantNoticeFallbackReason>([
  "permission_denied",
  "no_active_meeting",
  "lobby_waiting",
  "ambiguous_meeting",
  "chat_disabled",
  "private_chat_only",
  "draft_present",
  "chat_unavailable",
]);

export function MeetingParticipantNoticeDialog({
  prompt,
}: {
  prompt: MeetingParticipantNoticePrompt;
}): ReactElement {
  const { t } = useTranslation();
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const handleCopy = async (): Promise<void> => {
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
    try {
      if (window.electronAPI?.writeClipboard) {
        const result = await window.electronAPI.writeClipboard(prompt.notice);
        if (!result?.success) {
          setCopyState("failed");
          return;
        }
        setCopyState(result.xwaylandOnly ? "copiedLimited" : "copied");
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(prompt.notice);
        setCopyState("copied");
      } else {
        setCopyState("failed");
        return;
      }
      resetTimerRef.current = setTimeout(() => {
        setCopyState("idle");
        resetTimerRef.current = null;
      }, 2500);
    } catch {
      setCopyState("failed");
    }
  };

  const cancel = (): void => answerParticipantNoticePrompt(prompt.sessionId, "cancel");
  const confirm = (): void => answerParticipantNoticePrompt(prompt.sessionId, "confirm");
  const retry = (): void => answerParticipantNoticePrompt(prompt.sessionId, "retry");

  const reasonKey = REASON_KEYS[prompt.reason] ?? REASON_KEYS.chat_unavailable;
  const canRetry = RETRYABLE_REASONS.has(prompt.reason);

  return (
    <Dialog open onOpenChange={(open) => !open && cancel()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("notes.meeting.participantNoticeRequired")}</DialogTitle>
          <DialogDescription>{t(reasonKey)}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          <div className="rounded-lg border border-border/80 bg-muted/40 p-3">
            <div className="flex items-start justify-between gap-3">
              <p className="text-sm text-foreground select-text">{prompt.notice}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0 gap-1.5"
                onClick={() => void handleCopy()}
              >
                {copyState === "copied" || copyState === "copiedLimited" ? (
                  <>
                    <Check className="h-3.5 w-3.5" />
                    {t("notes.meeting.participantNoticeCopiedLabel")}
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    {t("notes.meeting.copyParticipantNotice")}
                  </>
                )}
              </Button>
            </div>
            {copyState === "copiedLimited" && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t("notes.meeting.participantNoticeCopiedLimited")}
              </p>
            )}
            {copyState === "failed" && (
              <p className="mt-2 text-xs text-destructive">
                {t("notes.meeting.participantNoticeCopyFailed")}
              </p>
            )}
          </div>

          <p className="text-xs text-muted-foreground">
            {t("notes.meeting.participantNoticeInstructions")}
          </p>
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="ghost" onClick={cancel}>
            {t("common.cancel")}
          </Button>
          {canRetry && (
            <Button type="button" variant="outline" className="gap-1.5" onClick={retry}>
              <RefreshCw className="h-3.5 w-3.5" />
              {t("notes.meeting.retryParticipantNotice")}
            </Button>
          )}
          <Button type="button" variant="default" onClick={confirm}>
            {t("notes.meeting.confirmParticipantNotice")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
