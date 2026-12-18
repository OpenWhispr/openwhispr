import { useState } from "react";
import { useTranslation } from "react-i18next";
import { X } from "../icons";
import { VoicePlayer } from "./VoicePlayer";
import { clipAudioSource, formatClock } from "../../hooks/useLineAudio";
import { formatShortDate } from "../../utils/dateFormatting";
import type { VoiceClipItem } from "../../types/people";

const COLLAPSED_COUNT = 5;

interface VoiceClipListProps {
  clips: VoiceClipItem[];
  onRemove: (clipId: number) => void;
}

export function VoiceClipList({ clips, onRemove }: VoiceClipListProps) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const shown = expanded ? clips : clips.slice(0, COLLAPSED_COUNT);

  return (
    <section className="rounded-lg border border-default bg-surface-primary px-3.5 py-3">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium uppercase tracking-wide text-secondary">
          {t("people.clips.title")}
        </h3>
        {clips.length > COLLAPSED_COUNT && (
          <button
            type="button"
            onClick={() => setExpanded((value) => !value)}
            className="text-xs text-brand hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus rounded"
          >
            {expanded
              ? t("people.clips.showFewer")
              : t("people.clips.seeAll", { count: clips.length })}
          </button>
        )}
      </div>
      {clips.length === 0 ? (
        <p className="mt-1.5 text-xs text-tertiary">{t("people.clips.empty")}</p>
      ) : (
        <ul className="mt-1">
          {shown.map((clip, index) => (
            <li
              key={clip.id}
              className={
                index === 0
                  ? "flex items-center gap-2.5 py-1.5"
                  : "flex items-center gap-2.5 border-t border-default py-1.5"
              }
            >
              <VoicePlayer
                compact
                source={clipAudioSource(clip.id)}
                fallbackDurationMs={clip.durationMs}
              />
              <div className="min-w-0 flex-1">
                <p dir="auto" className="truncate text-sm text-primary">
                  {clip.text}
                </p>
                <p className="truncate text-[11px] text-tertiary">
                  {[
                    clip.noteTitle,
                    formatShortDate(clip.createdAt, i18n.language),
                    clip.durationMs ? formatClock(clip.durationMs) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
              <button
                type="button"
                onClick={() => onRemove(clip.id)}
                aria-label={t("people.clips.remove")}
                title={t("people.clips.remove")}
                className="shrink-0 rounded p-1 text-tertiary hover:bg-text-primary/5 hover:text-primary focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus"
              >
                <X size={12} />
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
