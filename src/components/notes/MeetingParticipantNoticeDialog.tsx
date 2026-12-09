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
import { isRetryableParticipantNoticeReason } from "../../helpers/meetingRecordingPolicy";
import {
  answerParticipantNoticePrompt,
  useMeetingParticipantNotice,
} from "../../stores/meetingParticipantNotice";
import type {
  MeetingParticipantNoticePrompt,
  ParticipantNoticeFallbackReason,
} from "../../types/electron";

type CopyWarning = "none" | "copiedLimited" | "failed";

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

export function MeetingParticipantNoticeDialog({
  prompt,
}: {
  prompt: MeetingParticipantNoticePrompt;
}): ReactElement {
  const { t } = useTranslation();
  const titleRef = useRef<HTMLHeadingElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const retrying = useMeetingParticipantNotice((s) => s.retrying);
  const [copiedFlash, setCopiedFlash] = useState(false);
  const [copyWarning, setCopyWarning] = useState<CopyWarning>("none");
  const [srAnnouncement, setSrAnnouncement] = useState("");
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
          setCopiedFlash(false);
          setCopyWarning("failed");
          setSrAnnouncement(t("notes.meeting.participantNoticeCopyFailed"));
          return;
        }
        setCopiedFlash(true);
        if (result.xwaylandOnly) {
          setCopyWarning("copiedLimited");
          setSrAnnouncement(t("notes.meeting.participantNoticeCopiedLimited"));
        } else {
          setCopyWarning("none");
          setSrAnnouncement(t("notes.meeting.participantNoticeCopied"));
        }
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(prompt.notice);
        setCopiedFlash(true);
        setCopyWarning("none");
        setSrAnnouncement(t("notes.meeting.participantNoticeCopied"));
      } else {
        setCopiedFlash(false);
        setCopyWarning("failed");
        setSrAnnouncement(t("notes.meeting.participantNoticeCopyFailed"));
        return;
      }
      resetTimerRef.current = setTimeout(() => {
        setCopiedFlash(false);
        resetTimerRef.current = null;
      }, 2500);
    } catch {
      setCopiedFlash(false);
      setCopyWarning("failed");
      setSrAnnouncement(t("notes.meeting.participantNoticeCopyFailed"));
    }
  };

  const cancel = (): void => answerParticipantNoticePrompt(prompt.sessionId, "cancel");
  const confirm = (): void => answerParticipantNoticePrompt(prompt.sessionId, "confirm");
  const retry = (): void => answerParticipantNoticePrompt(prompt.sessionId, "retry");

  const reasonKey = REASON_KEYS[prompt.reason] ?? REASON_KEYS.chat_unavailable;
  const canRetry = isRetryableParticipantNoticeReason(prompt.reason);
  const showOpenSettings =
    prompt.reason === "permission_denied" && Boolean(window.electronAPI?.openAccessibilitySettings);

  return (
    <Dialog open onOpenChange={(open) => !open && cancel()}>
      <DialogContent
        className="sm:max-w-md"
        hideCloseButton
        onPointerDownOutside={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          titleRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle ref={titleRef} tabIndex={-1} className="outline-none">
            {t("notes.meeting.participantNoticeRequired")}
          </DialogTitle>
          <DialogDescription>{t(reasonKey)}</DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {showOpenSettings && (
            <div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={retrying}
                onClick={() => void window.electronAPI?.openAccessibilitySettings?.()}
              >
                {t("upcoming.openSettings")}
              </Button>
            </div>
          )}

          <p className="text-xs text-muted-foreground">
            {t("notes.meeting.participantNoticeInstructions")}
          </p>

          <div className="rounded-lg border border-border/80 bg-muted/40 p-3">
            <div className="flex items-start justify-between gap-3">
              <p className="text-sm text-foreground select-text">{prompt.notice}</p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="shrink-0 gap-1.5"
                disabled={retrying}
                onClick={() => void handleCopy()}
              >
                {copiedFlash ? (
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
            {copyWarning === "copiedLimited" && (
              <p role="status" aria-live="polite" className="mt-2 text-xs text-muted-foreground">
                {t("notes.meeting.participantNoticeCopiedLimited")}
              </p>
            )}
            {copyWarning === "failed" && (
              <p role="alert" className="mt-2 text-xs text-destructive">
                {t("notes.meeting.participantNoticeCopyFailed")}
              </p>
            )}
            <span role="status" aria-live="polite" className="sr-only">
              {srAnnouncement}
            </span>
          </div>
        </div>

        <DialogFooter className="gap-2 sm:gap-2">
          <Button type="button" variant="ghost" onClick={cancel}>
            {t("common.cancel")}
          </Button>
          {canRetry && (
            <Button
              type="button"
              variant="outline"
              className="gap-1.5"
              disabled={retrying}
              onClick={retry}
            >
              <RefreshCw className={retrying ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
              {t("notes.meeting.retryParticipantNotice")}
            </Button>
          )}
          <Button type="button" variant="default" disabled={retrying} onClick={confirm}>
            {t("notes.meeting.confirmParticipantNotice")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
