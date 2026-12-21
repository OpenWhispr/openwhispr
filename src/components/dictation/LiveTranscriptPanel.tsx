import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Check, ChevronDown, ClipboardCheck, Copy, X } from "../icons";
import { useTranslation } from "react-i18next";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import { splitTranscriptForShimmer } from "../../utils/liveTranscriptPresentation";

export type LiveTranscriptPhase = "listening" | "live" | "cleanup" | "final";

interface LiveTranscriptPanelProps {
  text: string;
  measurementText: string;
  phase: LiveTranscriptPhase;
  processing: boolean;
  controlsVisible: boolean;
  contentVisible: boolean;
  onCollapse: () => void;
  onHoldChange?: (held: boolean) => void;
  /** While recording: stop and edit the transcript before it is pasted. */
  onBeginEdit?: () => void;
  /** The transcript was clicked; the final text may still be on its way. */
  editing?: boolean;
  /** Set once the stopped take's final text is ready to edit. */
  editText?: string | null;
  onEditChange?: (text: string) => void;
  onEditCommit?: () => void;
  onEditCancel?: () => void;
}

const COPIED_RESET_MS = 1600;

export function LiveTranscriptPanel({
  text,
  measurementText,
  phase,
  processing,
  controlsVisible,
  contentVisible,
  onCollapse,
  onHoldChange,
  onBeginEdit,
  editing = false,
  editText = null,
  onEditChange,
  onEditCommit,
  onEditCancel,
}: LiveTranscriptPanelProps) {
  const { t } = useTranslation();
  const editorOpen = editing && editText !== null;
  const canBeginEdit = Boolean(onBeginEdit) && !editing;
  const [draft, setDraft] = useState("");
  const editorRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!editorOpen) return;
    setDraft(editText ?? "");
    const frame = requestAnimationFrame(() => {
      const editor = editorRef.current;
      if (!editor) return;
      // Caret at the end, view at the start: a long message scrolls from there.
      editor.setSelectionRange(editor.value.length, editor.value.length);
      editor.focus({ preventScroll: true });
      const scroller = editor.closest("[data-panel-scroll-region]");
      if (scroller) scroller.scrollTop = 0;
    });
    return () => cancelAnimationFrame(frame);
  }, [editorOpen, editText]);
  // The editor is as tall as its text, so nothing hides inside it: the panel
  // grows with the draft and, past its height limit, the whole region scrolls.
  useLayoutEffect(() => {
    const editor = editorRef.current;
    if (!editorOpen || !editor) return;
    editor.style.height = "auto";
    editor.style.height = `${editor.scrollHeight}px`;
  }, [editorOpen, draft, contentVisible]);
  const {
    scrollRef,
    handleScroll,
    handleWheel,
    handleTouchStart,
    handleTouchMove,
    handleTouchEnd,
  } = useStickToBottom<HTMLDivElement>(text, { resetToTop: !text, paused: editorOpen });
  // While correcting, Copy takes what is in the editor, not the old preview.
  const copyText = editorOpen ? draft : text;
  const { copied, copy: handleCopy } = useCopyFeedback(copyText, { resetMs: COPIED_RESET_MS });
  const shouldShimmer =
    Boolean(text) &&
    !editorOpen &&
    (phase === "live" || phase === "cleanup" || processing || editing);
  const shimmerParts = useMemo(
    () => (shouldShimmer ? splitTranscriptForShimmer(text) : { settled: text, active: "" }),
    [shouldShimmer, text]
  );

  return (
    <>
      <main
        ref={scrollRef}
        onScroll={handleScroll}
        onWheel={handleWheel}
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
        onMouseEnter={() => onHoldChange?.(true)}
        onMouseLeave={() => onHoldChange?.(false)}
        data-panel-scroll-region
        className={`agent-chat-scroll ${editorOpen ? "live-transcript-editing" : ""} min-h-0 flex-auto overflow-y-auto overscroll-contain px-5 pb-3 pt-8 transition-[opacity,transform] duration-150 ease-out ${
          contentVisible
            ? "translate-y-0 opacity-100"
            : "pointer-events-none translate-y-2 opacity-0"
        }`}
        aria-label={t("transcriptionPreview.label")}
        aria-busy={shouldShimmer}
        aria-hidden={!contentVisible}
        aria-live="polite"
      >
        <div>
          {editorOpen ? (
            <textarea
              ref={editorRef}
              dir="auto"
              value={draft}
              rows={1}
              spellCheck={false}
              onChange={(event) => {
                setDraft(event.target.value);
                onEditChange?.(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  onEditCancel?.();
                } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                  event.preventDefault();
                  onEditCommit?.();
                }
              }}
              aria-label={t("transcriptionPreview.edit")}
              className="block w-full resize-none overflow-hidden border-0 bg-transparent p-0 text-base leading-relaxed text-primary outline-none"
            />
          ) : text ? (
            <p
              dir="auto"
              onClick={canBeginEdit ? onBeginEdit : undefined}
              title={canBeginEdit ? t("transcriptionPreview.clickToEdit") : undefined}
              className={`select-text whitespace-pre-wrap break-words text-base leading-relaxed text-primary ${
                canBeginEdit ? "cursor-text" : ""
              }`}
            >
              <span>{shimmerParts.settled}</span>
              {shimmerParts.active && (
                <span className="inline-response-shimmer">{shimmerParts.active}</span>
              )}
            </p>
          ) : (
            <p className="text-base leading-relaxed text-secondary/55">
              {t("transcriptionPreview.waitingForInput")}
            </p>
          )}
        </div>
      </main>

      <footer
        className="flex h-16 shrink-0 items-center justify-end px-4"
        onMouseEnter={() => onHoldChange?.(true)}
        onMouseLeave={() => onHoldChange?.(false)}
      >
        <div
          className={`flex items-center gap-2 transition-[opacity,transform] duration-150 ease-out ${
            controlsVisible
              ? "translate-x-0 opacity-100"
              : "pointer-events-none translate-x-2 rtl:-translate-x-2 opacity-0"
          }`}
          aria-hidden={!controlsVisible}
        >
          {editorOpen && (
            <>
              <button
                type="button"
                onClick={() => onEditCancel?.()}
                className="inline-flex size-9 items-center justify-center rounded-full border border-default/35 bg-surface-secondary text-secondary shadow-[var(--shadow-card)] transition-colors hover:border-default/60 hover:text-primary"
                aria-label={t("transcriptionPreview.editDiscard")}
                title={t("transcriptionPreview.editDiscard")}
              >
                <X className="size-4" />
              </button>
              <button
                type="button"
                onClick={() => onEditCommit?.()}
                className="inline-flex h-9 items-center gap-1.5 rounded-full border border-default/35 bg-surface-secondary px-3 text-sm text-primary shadow-[var(--shadow-card)] transition-colors hover:border-default/60 hover:bg-surface-tertiary"
              >
                <ClipboardCheck className="size-4" />
                {t("transcriptionPreview.editPaste")}
              </button>
            </>
          )}
          <button
            type="button"
            onClick={() => void handleCopy()}
            disabled={!controlsVisible || !copyText.trim()}
            tabIndex={controlsVisible ? 0 : -1}
            className="inline-flex size-9 items-center justify-center rounded-full border border-default/35 bg-surface-secondary text-secondary shadow-[var(--shadow-card)] transition-colors hover:border-default/60 hover:text-primary disabled:pointer-events-none disabled:opacity-35"
            aria-label={copied ? t("transcriptionPreview.copied") : t("transcriptionPreview.copy")}
          >
            {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          </button>
          {/* A collapsed editor could not be reopened; Discard closes it. */}
          <button
            type="button"
            hidden={editorOpen}
            onClick={onCollapse}
            disabled={!controlsVisible}
            tabIndex={controlsVisible ? 0 : -1}
            className="inline-flex size-9 items-center justify-center rounded-full border border-default/35 bg-surface-secondary text-primary shadow-[var(--shadow-card)] transition-colors hover:border-default/60 hover:bg-surface-tertiary disabled:pointer-events-none"
            aria-label={t("transcriptionPreview.collapse", { defaultValue: "Collapse transcript" })}
          >
            <ChevronDown className="size-4" />
          </button>
        </div>
      </footer>

      <div
        data-panel-size-source
        className="pointer-events-none absolute inset-x-5 top-0 invisible pb-3 pt-8"
        aria-hidden="true"
      >
        <p dir="auto" className="whitespace-pre-wrap break-words text-base leading-relaxed">
          {editorOpen ? `${draft}\n` : measurementText || t("transcriptionPreview.waitingForInput")}
        </p>
      </div>
    </>
  );
}
