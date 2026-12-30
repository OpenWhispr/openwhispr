import { useEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { CornerDownLeft, Mic, Phone, SelectRegion, Square, X } from "../icons";
import { cn } from "../lib/utils";
import { ICON_BUTTON } from "../chat/interactions/cardStyles";
import { useAgentWindowDrag } from "./useAgentWindowDrag";

interface AgentComposerProps {
  draft: string;
  onDraftChange: (draft: string) => void;
  onSubmit: (text: string) => void;
  placeholder: string;
  /** A reply is being written: Send waits, and Stop ends it. */
  busy: boolean;
  /** The reply waits on a question the text can answer, so Send works meanwhile. */
  answering?: boolean;
  /** Absent while a card waits on the user or sends: the card carries the turn then. */
  onStop?: () => void;
  /** In the modal the composer carries Close and Mic; above the pill they are the pill's. */
  onClose?: () => void;
  onMic?: () => void;
  /** Starts a voice call in this chat; the draft waits here for the call to end. */
  onCall?: () => void;
  /** Opens clean-crop screen region selection for this request. */
  onSelectRegion?: () => void;
  regionDisabled?: boolean;
  /** True when a manual screen region is attached so Send works even with an empty draft. */
  hasAttachment?: boolean;
  /** Called on Backspace with an empty draft to clear the pending screen attachment. */
  onBackspaceEmpty?: () => void;
  /** A take is still transcribing, or a reply is running. */
  micDisabled: boolean;
  /** A take is still transcribing, or a reply is running, even one a take may answer. */
  callDisabled?: boolean;
  /** Voice input is unavailable with this transcription provider. */
  micUnavailableHint?: string;
  /** Takes the keyboard once the window has it. */
  focused: boolean;
  /** Rides above the text (the selected context it will be sent with). */
  header?: ReactNode;
  /** Floating typing layout: allows moving the assistant window by dragging the panel chrome. */
  draggable?: boolean;
  style?: CSSProperties;
  className?: string;
}

/** The agent's typed input: the draft, with Close and Mic on the left and Send (or Stop) on the right. */
export function AgentComposer({
  draft,
  onDraftChange,
  onSubmit,
  placeholder,
  busy,
  answering = false,
  onStop,
  onClose,
  onMic,
  onCall,
  onSelectRegion,
  regionDisabled = false,
  hasAttachment = false,
  onBackspaceEmpty,
  micDisabled,
  callDisabled = false,
  micUnavailableHint,
  focused,
  header,
  draggable = false,
  style,
  className,
}: AgentComposerProps) {
  const { t } = useTranslation();
  const dragHandlers = useAgentWindowDrag();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const canSend = (answering || !busy) && (draft.trim().length > 0 || hasAttachment);

  useEffect(() => {
    if (!focused) return;
    const frame = requestAnimationFrame(() => {
      const input = inputRef.current;
      if (!input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
    return () => cancelAnimationFrame(frame);
  }, [focused]);

  const submit = () => {
    if (!canSend) return;
    onSubmit(draft.trim());
  };

  return (
    <div
      style={style}
      className={cn(
        "flex flex-col rounded-[22px] border border-default bg-surface-secondary px-3 pt-3 pb-2 shadow-[var(--shadow-card)]",
        draggable && "cursor-grab active:cursor-grabbing",
        className
      )}
      {...(draggable ? dragHandlers : undefined)}
    >
      {header}
      {/* As tall as the draft, up to six lines, then it scrolls; never under one line. */}
      <textarea
        ref={inputRef}
        dir="auto"
        rows={1}
        value={draft}
        onChange={(event) => onDraftChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          } else if (
            event.key === "Backspace" &&
            !event.repeat &&
            !draft &&
            hasAttachment &&
            onBackspaceEmpty &&
            !event.nativeEvent.isComposing
          ) {
            event.preventDefault();
            onBackspaceEmpty();
          }
        }}
        placeholder={placeholder}
        aria-label={placeholder}
        className="input-inline field-sizing-content max-h-36 min-h-6 flex-1 cursor-text resize-none border-0 bg-transparent px-1 text-base leading-6 text-primary caret-brand-solid outline-none placeholder:text-secondary/70"
      />
      {micUnavailableHint && (
        <p className="px-1 pb-1 text-[11px] text-secondary">{micUnavailableHint}</p>
      )}
      <div className="flex items-center gap-2 pt-1">
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label={t("agentWindow.actions.close")}
            title={t("agentWindow.actions.close")}
            className={ICON_BUTTON}
          >
            <X size={16} />
          </button>
        )}
        {onSelectRegion && (
          <button
            type="button"
            onClick={onSelectRegion}
            disabled={regionDisabled}
            aria-label={t("agentWindow.actions.selectScreenRegion")}
            title={t("agentWindow.actions.selectScreenRegion")}
            className={ICON_BUTTON}
          >
            <SelectRegion size={16} />
          </button>
        )}
        <div className="ms-auto flex items-center gap-2">
          {onCall && (
            <button
              type="button"
              onClick={onCall}
              disabled={callDisabled}
              aria-label={t("agentWindow.call.actions.start")}
              title={t("agentWindow.call.actions.start")}
              className={ICON_BUTTON}
            >
              <Phone size={16} />
            </button>
          )}
          {onMic && (
            <button
              type="button"
              onClick={onMic}
              disabled={micDisabled || Boolean(micUnavailableHint)}
              aria-label={t("agentWindow.actions.speak")}
              title={micUnavailableHint ?? t("agentWindow.actions.speak")}
              className={ICON_BUTTON}
            >
              <Mic size={16} />
            </button>
          )}
          <button
            type="button"
            onClick={submit}
            disabled={!canSend}
            aria-label={t("agentMode.input.send")}
            title={t("agentMode.input.send")}
            className="flex h-6 w-8 shrink-0 items-center justify-center rounded-full bg-brand-solid text-on-solid transition-[filter,opacity] hover:brightness-110 focus:outline-none focus-visible:ring-2 focus-visible:ring-focus/40 disabled:opacity-40 disabled:hover:brightness-100"
          >
            <CornerDownLeft size={16} className="rtl:scale-x-[-1]" />
          </button>
          {busy && onStop && (
            <button
              type="button"
              onClick={onStop}
              aria-label={t("agentWindow.actions.stop")}
              title={t("agentWindow.actions.stop")}
              className={cn(
                ICON_BUTTON,
                "bg-text-primary/10 text-primary hover:bg-text-primary/15 dark:bg-surface-tertiary"
              )}
            >
              <Square size={14} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
