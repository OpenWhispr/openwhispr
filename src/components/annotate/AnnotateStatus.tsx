import { useEffect, useRef, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Loader2, Mic, MicOff } from "../icons";
import { cn } from "../lib/utils";

/** What the take is doing, as the overlay sees it. */
export type AnnotateVoicePhase = "listening" | "transcribing" | "delivering" | "off";

interface AnnotateStatusProps {
  phase: AnnotateVoicePhase;
  /** Seconds recorded so far. */
  elapsed: number;
  readLevel: () => number;
  /** An `annotate.status.*` key explaining why there is no take, or null. */
  noticeKey: string | null;
}

function formatElapsed(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(safe / 60);
  return `${minutes}:${String(safe % 60).padStart(2, "0")}`;
}

/**
 * The voice take's state under the toolbar: listening with a level meter and
 * the time, transcribing, delivering, or why nothing records. Announced
 * politely; under reduced motion the meter is hidden and the label and the
 * timer carry the state.
 */
export default function AnnotateStatus({
  phase,
  elapsed,
  readLevel,
  noticeKey,
}: AnnotateStatusProps): ReactElement {
  const { t } = useTranslation();
  const barRef = useRef<HTMLSpanElement | null>(null);
  const readLevelRef = useRef(readLevel);
  readLevelRef.current = readLevel;

  useEffect(() => {
    if (phase !== "listening") return undefined;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    if (reduced || typeof requestAnimationFrame !== "function") return undefined;
    let frame = 0;
    const tick = () => {
      const level = Math.min(1, Math.max(0, readLevelRef.current() * 4));
      barRef.current?.style.setProperty("--annotate-level", level.toFixed(3));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [phase]);

  let icon: ReactElement | null = null;
  let label = "";
  if (phase === "listening") {
    icon = <Mic aria-hidden="true" className="text-primary" />;
    label = t("annotate.status.listening");
  } else if (phase === "transcribing" || phase === "delivering") {
    icon = <Loader2 aria-hidden="true" className="animate-spin motion-reduce:animate-none" />;
    label = t(
      phase === "transcribing" ? "annotate.status.transcribing" : "annotate.status.delivering"
    );
  } else if (noticeKey) {
    icon = <MicOff aria-hidden="true" className="text-muted-foreground" />;
    label = t(noticeKey);
  }

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-10 flex justify-center px-3">
      <div
        role="status"
        aria-live="polite"
        className={cn(
          "annotate-toolbar flex max-w-full items-center gap-2 rounded-full px-3 py-1.5 text-xs [&_svg]:size-3.5 [&_svg]:shrink-0",
          !label && "sr-only"
        )}
      >
        {icon}
        <span>{label}</span>
        {phase === "listening" && (
          <>
            <span
              aria-hidden="true"
              className="annotate-level block h-1 w-12 overflow-hidden rounded-full"
            >
              <span ref={barRef} className="annotate-level-bar block h-full w-full rounded-full" />
            </span>
            <span aria-hidden="true" dir="ltr" className="tabular-nums text-muted-foreground">
              {formatElapsed(elapsed)}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
