import { useTranslation } from "react-i18next";
import { Loader2, Pause, Play } from "../icons";
import { cn } from "../lib/utils";
import { formatClock, useLineAudio, type LineAudioSource } from "../../hooks/useLineAudio";

interface VoicePlayerProps {
  source: LineAudioSource | null;
  autoPlay?: boolean;
  compact?: boolean;
  fallbackDurationMs?: number | null;
  showUnavailable?: boolean;
  className?: string;
}

export function VoicePlayer({
  source,
  autoPlay = false,
  compact = false,
  fallbackDurationMs = null,
  showUnavailable = true,
  className,
}: VoicePlayerProps) {
  const { t } = useTranslation();
  const { status, currentMs, durationMs, toggle, seek } = useLineAudio(source, {
    autoPlay,
    lazy: compact,
  });
  const total = durationMs || fallbackDurationMs || 0;
  const progress = total > 0 ? Math.min(1, currentMs / total) : 0;

  if (status === "unavailable") {
    return showUnavailable ? (
      <span className={cn("text-[11px] text-tertiary", className)}>
        {t("notes.review.noRecording")}
      </span>
    ) : null;
  }

  const playing = status === "playing";
  const button = (
    <button
      type="button"
      onClick={toggle}
      disabled={status === "loading"}
      aria-label={playing ? t("notes.review.pause") : t("notes.review.play")}
      title={playing ? t("notes.review.pause") : t("notes.review.play")}
      className="shrink-0 inline-flex h-6 w-6 items-center justify-center rounded-full bg-brand-solid text-on-solid outline-none transition-opacity hover:opacity-90 focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-60"
    >
      {status === "loading" ? (
        <Loader2 size={12} className="animate-spin" />
      ) : playing ? (
        <Pause size={11} />
      ) : (
        <Play size={11} />
      )}
    </button>
  );
  if (compact) return button;
  return (
    <div className={cn("flex items-center gap-2 min-w-0", className)}>
      {button}
      <div
        role="slider"
        tabIndex={0}
        aria-label={t("notes.review.position")}
        aria-valuemin={0}
        aria-valuemax={Math.round(total / 1000)}
        aria-valuenow={Math.round(currentMs / 1000)}
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          if (rect.width > 0) seek((event.clientX - rect.left) / rect.width);
        }}
        onKeyDown={(event) => {
          if (total <= 0) return;
          if (event.key === "ArrowRight") seek((currentMs + 1000) / total);
          if (event.key === "ArrowLeft") seek((currentMs - 1000) / total);
        }}
        className="relative h-1.5 flex-1 min-w-16 cursor-pointer rounded-full bg-text-primary/10 outline-none focus-visible:ring-2 focus-visible:ring-focus"
      >
        <div
          className="absolute inset-y-0 start-0 rounded-full bg-brand-solid"
          style={{ width: `${progress * 100}%` }}
        />
      </div>
      <span className="shrink-0 text-[11px] tabular-nums text-secondary">
        {formatClock(currentMs)} / {formatClock(total)}
      </span>
    </div>
  );
}
