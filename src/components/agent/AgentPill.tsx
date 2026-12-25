import { useRef, type Ref } from "react";
import { useTranslation } from "react-i18next";
import {
  Keyboard,
  Maximize,
  Mic,
  Phone,
  SelectRegion,
  Square,
  X,
  type IconComponent,
} from "../icons";
import { cn } from "../lib/utils";
import { ICON_BUTTON } from "../chat/interactions/cardStyles";
import { SoundBars } from "./SoundBars";
import { useSoundMeter } from "./useSoundMeter";
import type { AgentPillButton, AgentPillControls } from "./agentWindowState";
import { useAgentWindowDrag } from "./useAgentWindowDrag";

const BUTTONS: Record<AgentPillButton, { icon: IconComponent; label: string }> = {
  expand: { icon: Maximize, label: "agentWindow.actions.expand" },
  region: { icon: SelectRegion, label: "agentWindow.actions.selectScreenRegion" },
  call: { icon: Phone, label: "agentWindow.call.actions.start" },
  mic: { icon: Mic, label: "agentWindow.actions.speak" },
  keyboard: { icon: Keyboard, label: "agentWindow.actions.type" },
  stop: { icon: Square, label: "agentWindow.actions.stop" },
  close: { icon: X, label: "agentWindow.actions.close" },
};

interface AgentPillProps {
  ref?: Ref<HTMLDivElement>;
  controls: AgentPillControls;
  /** The Sound bars follow the microphone only while the take records. */
  recording: boolean;
  readLevel: () => number;
  /** Shown in place of the Sound bars (already translated). */
  notice?: string | null;
  /** The provider or microphone failure behind a voice notice. */
  noticeDetail?: string;
  /** Voice input is unavailable with this transcription provider: Mic is off. */
  micUnavailableHint?: string;
  /** A take is still transcribing, or a reply is running. */
  micDisabled?: boolean;
  /** A take is still transcribing, or a reply is running, even one a take may answer: Call is off. */
  callDisabled?: boolean;
  /** Screen region picker is busy or unavailable for this turn. */
  regionDisabled?: boolean;
  /** A card waits on the user: Expand pulses blue until the modal opens to it. */
  expandCue?: boolean;
  /** Inside the modal the pill is a shade apart from the panel it sits on. */
  inModal?: boolean;
  onAction: (button: AgentPillButton) => void;
  className?: string;
}

/** The agent's pill: what it is doing, then its controls. */
export function AgentPill({
  ref,
  controls,
  recording,
  readLevel,
  notice,
  noticeDetail,
  micUnavailableHint,
  micDisabled = false,
  callDisabled = false,
  regionDisabled = false,
  expandCue = false,
  inModal = false,
  onAction,
  className,
}: AgentPillProps) {
  const { t } = useTranslation();
  const dragHandlers = useAgentWindowDrag();
  const barsRef = useRef<HTMLDivElement>(null);
  useSoundMeter(barsRef, recording, readLevel);
  const hasStatus = Boolean(notice || controls.waiting || controls.thinking || controls.waveform);
  return (
    <div
      ref={ref}
      className={cn(
        "flex h-10 max-w-full cursor-grab items-center rounded-full border border-default pe-1.25 select-none active:cursor-grabbing text-secondary shadow-[var(--shadow-card)]",
        hasStatus ? "ps-2.5" : "ps-1.25",
        inModal
          ? "bg-surface-secondary dark:bg-surface-tertiary"
          : "agent-panel bg-surface-primary",
        className
      )}
      {...dragHandlers}
    >
      {notice ? (
        <span
          className="ms-2.5 max-w-30 truncate text-xs text-primary/80"
          title={noticeDetail ? `${notice}\n${noticeDetail}` : notice}
        >
          {notice}
        </span>
      ) : controls.waiting ? (
        // Truncates where a translation outgrows the window.
        <span
          className="ms-2.5 min-w-0 truncate text-sm text-primary/80 select-none"
          title={t("agentWindow.waitingForAnswer")}
        >
          {t("agentWindow.waitingForAnswer")}
        </span>
      ) : controls.thinking ? (
        <span className="agent-shimmer-text ms-3.5 me-2 min-w-0 truncate text-sm select-none">
          {t("agentMode.input.thinking")}
        </span>
      ) : controls.waveform ? (
        // The bars' own width, with as much space before them as the divider leaves after.
        <span className="flex shrink-0 items-center ps-0.5">
          <SoundBars ref={barsRef} />
        </span>
      ) : null}
      {hasStatus && !controls.thinking && (
        <span className="mx-2.5 h-3.5 w-px shrink-0 bg-border-default" aria-hidden="true" />
      )}
      {!hasStatus && !inModal && (
        <span
          aria-hidden="true"
          className="ms-1 me-0.5 grid shrink-0 grid-cols-2 gap-[2.5px] opacity-35"
        >
          <span className="size-[2px] rounded-full bg-current" />
          <span className="size-[2px] rounded-full bg-current" />
          <span className="size-[2px] rounded-full bg-current" />
          <span className="size-[2px] rounded-full bg-current" />
          <span className="size-[2px] rounded-full bg-current" />
          <span className="size-[2px] rounded-full bg-current" />
        </span>
      )}
      <div className="flex items-center gap-0.5">
        {controls.buttons.map((button) => {
          const { icon: Icon, label } = BUTTONS[button];
          const unavailable = button === "mic" ? micUnavailableHint : undefined;
          return (
            <button
              key={button}
              type="button"
              onClick={() => onAction(button)}
              disabled={
                (button === "mic" && (micDisabled || Boolean(unavailable))) ||
                (button === "call" && callDisabled) ||
                (button === "region" && regionDisabled)
              }
              aria-label={t(label)}
              title={unavailable ?? t(label)}
              className={cn(ICON_BUTTON, button === "expand" && expandCue && "agent-expand-cue")}
            >
              <Icon size={button === "stop" ? 14 : 16} />
            </button>
          );
        })}
      </div>
    </div>
  );
}
