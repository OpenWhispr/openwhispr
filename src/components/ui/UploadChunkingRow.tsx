import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  clampUploadChunkSeconds,
  MAX_UPLOAD_CHUNK_SECONDS,
  MIN_UPLOAD_CHUNK_SECONDS,
} from "../../utils/audioContainer";
import { Input } from "./input";
import { SettingsRow } from "./SettingsSection";
import { Toggle } from "./toggle";

interface UploadChunkingRowProps {
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
  seconds: number;
  onSecondsChange: (seconds: number) => void;
}

export function UploadChunkingRow({
  enabled,
  onEnabledChange,
  seconds,
  onSecondsChange,
}: UploadChunkingRowProps) {
  const { t } = useTranslation();
  const title = t("transcription.uploadChunking.title");
  const lengthLabel = t("transcription.uploadChunking.secondsLabel");
  const [draft, setDraft] = useState(String(seconds));

  useEffect(() => {
    setDraft(String(seconds));
  }, [seconds]);

  const commitDraft = () => {
    const clamped = clampUploadChunkSeconds(draft);
    setDraft(String(clamped));
    if (clamped !== seconds) {
      onSecondsChange(clamped);
    }
  };

  return (
    <div className="space-y-2 pt-1">
      <SettingsRow label={title} description={t("transcription.uploadChunking.description")}>
        <Toggle ariaLabel={title} checked={enabled} onChange={onEnabledChange} size="sm" />
      </SettingsRow>
      {enabled && (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <p className="text-xs font-medium text-primary">{lengthLabel}</p>
            <p className="text-xs text-secondary">
              {t("transcription.uploadChunking.secondsHint", {
                min: MIN_UPLOAD_CHUNK_SECONDS,
                max: MAX_UPLOAD_CHUNK_SECONDS,
              })}
            </p>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <Input
              dir="ltr"
              type="number"
              aria-label={lengthLabel}
              min={MIN_UPLOAD_CHUNK_SECONDS}
              max={MAX_UPLOAD_CHUNK_SECONDS}
              step={5}
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitDraft}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.currentTarget.blur();
                }
              }}
              className="h-8 w-20 px-2 py-1 text-right text-xs tabular-nums"
            />
            <span className="text-xs text-secondary">s</span>
          </div>
        </div>
      )}
    </div>
  );
}
