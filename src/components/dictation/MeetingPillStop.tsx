import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Square } from "../icons";
import { cn } from "../lib/utils";
import { VOICE_PILL_CANCEL } from "../../helpers/voicePillPresentation";

const { size: STOP_BUTTON_SIZE, gap: STOP_BUTTON_GAP } = VOICE_PILL_CANCEL;

interface MeetingPillStopProps {
  /** The recording this pill shows; main ignores a stop for any other. */
  generation: number;
}

/** Stops the meeting recording from the floating pill, in the dictation cancel's slot. */
export function MeetingPillStop({ generation }: MeetingPillStopProps) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  const label = t("notes.editor.stop");

  const stop = async () => {
    if (pending) return;
    setPending(true);
    try {
      await window.electronAPI?.meetingIndicatorStop?.(generation);
    } catch {
      // The control panel's own stop still works; nothing to surface here.
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className="relative shrink-0"
      style={{ width: STOP_BUTTON_GAP + STOP_BUTTON_SIZE, height: STOP_BUTTON_SIZE }}
    >
      <button
        type="button"
        aria-label={label}
        title={label}
        disabled={pending}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          void stop();
        }}
        className={cn(
          "absolute right-0 top-0 flex items-center justify-center rounded-full border border-brand-solid/30 bg-surface-secondary text-brand-solid shadow-sm transition-colors hover:bg-surface-tertiary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40",
          pending && "cursor-not-allowed opacity-60"
        )}
        style={{ width: STOP_BUTTON_SIZE, height: STOP_BUTTON_SIZE }}
      >
        <Square size={12} fill="currentColor" aria-hidden="true" />
      </button>
    </div>
  );
}
