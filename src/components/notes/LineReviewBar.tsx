import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Check, ChevronDown, GitFork, X } from "../icons";
import { cn } from "../lib/utils";
import { VoicePlayer } from "../people/VoicePlayer";
import { lineAudioSource } from "../../hooks/useLineAudio";
import type { TranscriptSegment } from "../../stores/meetingRecordingStore";
import { toVoiceLine } from "../../utils/voiceLines";

interface LineReviewBarProps {
  noteId?: number;
  segment: TranscriptSegment;
  nextSegment?: TranscriptSegment;
  canPlay: boolean;
  name?: string;
  isGuess?: boolean;
  selfSide: boolean;
  onConfirm?: () => void;
  onSomeoneElse?: () => void;
  onSplit?: () => void;
  onClose: () => void;
}

export function LineReviewBar({
  noteId,
  segment,
  nextSegment,
  canPlay,
  name,
  isGuess = false,
  selfSide,
  onConfirm,
  onSomeoneElse,
  onSplit,
  onClose,
}: LineReviewBarProps) {
  const { t } = useTranslation();
  const barRef = useRef<HTMLDivElement>(null);
  const source = useMemo(
    () =>
      canPlay ? lineAudioSource(noteId, toVoiceLine(segment), toVoiceLine(nextSegment)) : null,
    [canPlay, noteId, segment, nextSegment]
  );

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    barRef.current?.scrollIntoView({ block: "nearest" });
  }, []);

  const confirmed = Boolean(segment.speakerReviewed) && !isGuess;
  return (
    <div
      ref={barRef}
      role="group"
      aria-label={t("notes.review.barLabel")}
      onClick={(event) => event.stopPropagation()}
      className={cn(
        "mt-1 w-full max-w-[80%] rounded-lg border border-default bg-surface-primary px-2.5 py-2 shadow-sm",
        selfSide ? "self-start" : "self-end"
      )}
    >
      <div className="flex items-center gap-2">
        <VoicePlayer source={source} autoPlay className="flex-1" />
        <button
          type="button"
          onClick={onClose}
          aria-label={t("notes.review.close")}
          title={t("notes.review.close")}
          className="shrink-0 rounded p-0.5 text-secondary outline-none hover:bg-text-primary/5 hover:text-primary focus-visible:ring-1 focus-visible:ring-focus"
        >
          <X size={12} />
        </button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-secondary">{t("notes.review.whoIsThis")}</span>
        {name && onConfirm && (
          <button
            type="button"
            onClick={onConfirm}
            disabled={confirmed}
            className={cn(
              "inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium outline-none focus-visible:ring-1 focus-visible:ring-focus",
              confirmed
                ? "bg-green-surface text-green"
                : "bg-brand-solid text-on-solid hover:opacity-90"
            )}
          >
            <Check size={11} />
            <span dir="auto">
              {confirmed
                ? t("notes.review.confirmedAs", { name })
                : isGuess
                  ? t("notes.review.confirmGuess", { name })
                  : name}
            </span>
          </button>
        )}
        {onSomeoneElse && (
          <button
            type="button"
            onClick={onSomeoneElse}
            className="inline-flex items-center gap-1 rounded-md border border-default px-2 py-0.5 text-[11px] font-medium text-primary outline-none hover:bg-text-primary/5 focus-visible:ring-1 focus-visible:ring-focus"
          >
            {name ? t("notes.review.someoneElse") : t("notes.review.nameSpeaker")}
            <ChevronDown size={11} />
          </button>
        )}
        {onSplit && (
          <button
            type="button"
            onClick={onSplit}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-secondary outline-none hover:bg-text-primary/5 hover:text-primary focus-visible:ring-1 focus-visible:ring-focus"
          >
            <GitFork size={10} />
            {t("notes.speaker.splitShort")}
          </button>
        )}
      </div>
    </div>
  );
}
