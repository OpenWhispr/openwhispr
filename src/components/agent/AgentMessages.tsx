import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  Check,
  CopyRounded,
  CornerDownLeft,
  GitFork,
  RefreshCw,
  TextSelect,
  Volume,
} from "../icons";
import { cn } from "../lib/utils";
import { MarkdownRenderer } from "../ui/MarkdownRenderer";
import { TechnicalErrorDetails } from "../ui/TechnicalErrorDetails";
import { HelpEvidence } from "../chat/GroundedHelpEvidence";
import { extractHelpEvidence } from "../chat/helpEvidence";
import { helpAnswerPlainText } from "../chat/helpEvidenceText";
import { ToolCallCard, TurnNotes } from "../chat/ChatMessage";
import { visibleToolCalls } from "../chat/toolCallText";
import type { Message, ToolCallInfo } from "../chat/types";
import type { ForkOrigin } from "../chat/useChatPersistence";
import { useStickToBottom } from "../../hooks/useStickToBottom";
import { useCopyFeedback } from "../../hooks/useCopyFeedback";
import { approvalKey, useConnectorApprovalStore } from "../../stores/connectorApprovalStore";
import { useAgentInteractionStore } from "../../stores/agentInteractionStore";
import { useSkillApprovalStore } from "../../stores/skillApprovalStore";
import { readSkillCardRecord } from "../chat/skillCardRecord";
import { isSavingNote, readNoteCardRecord, wroteNoteOrFolder } from "../chat/noteCardRecord";
import { useNoteApprovalStore } from "../../stores/noteApprovalStore";
import { isDesktopControlReleaseEnabled } from "../../config/desktopControlRelease";
import { openProviderSettings } from "../../utils/describeProviderError";
import { getSelectionInside } from "../../utils/assistantSelection";
import { AgentProgressRow } from "./AgentProgressRow";
import { placeSelectionToolbar, type ToolbarAnchor } from "./selectionToolbarPlacement";
import { ForkOriginChip, SelectedContextBlock } from "./AgentContext";

export interface ReadAloud {
  available: boolean;
  speakingId: string | null;
  toggle: (id: string, markdown: string) => void;
}

export interface InsertAction {
  assistantId: string;
  insert?: () => void;
  inserting?: boolean;
}

interface AssistantMessageProps {
  insertAction?: InsertAction | null;
  message: Message;
  latest: boolean;
  /** A reply is running, so nothing new may start from this one. */
  busy: boolean;
  readAloud: ReadAloud;
  onRegenerate: (message: Message) => void;
  onFork: (messageId: string) => void;
  onContinue: () => void;
}

const ACTION_BUTTON =
  "flex size-7 items-center justify-center rounded-full text-secondary transition-colors hover:bg-text-primary/10 hover:text-primary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40 disabled:opacity-40 disabled:hover:bg-transparent";

function ResponseActions({
  insertAction,
  message,
  latest,
  busy,
  readAloud,
  onRegenerate,
  onFork,
}: Omit<AssistantMessageProps, "onContinue">) {
  const { t, i18n } = useTranslation();
  const helpEvidence = extractHelpEvidence(message.toolCalls);
  const { copied, copyText, confirmCopied } = useCopyFeedback(message.content);
  const speaking = readAloud.speakingId === message.id;
  const savingNote = useNoteApprovalStore(
    (state) => latest && isSavingNote(message, state.entries)
  );

  const copy = async () => {
    const text = helpAnswerPlainText(message.content, helpEvidence, t, i18n?.resolvedLanguage);
    if (await copyText(text.trim())) confirmCopied(message.content);
  };

  return (
    // Laid out from the first words of the reply but shown once it ends, so
    // the answer doesn't jump up when it does.
    <div className={cn("-ms-2 flex items-center gap-0.5", message.isStreaming && "invisible")}>
      {latest && (
        <button
          type="button"
          onClick={() => onRegenerate(message)}
          disabled={busy || savingNote}
          aria-label={t("agentWindow.actions.regenerate")}
          title={t("agentWindow.actions.regenerate")}
          className={ACTION_BUTTON}
        >
          <RefreshCw size={15} />
        </button>
      )}
      <button
        type="button"
        onClick={() => void copy()}
        aria-label={t(copied ? "common.copied" : "common.copy")}
        title={t(copied ? "common.copied" : "common.copy")}
        className={cn(ACTION_BUTTON, copied && "w-auto gap-1 px-2 text-primary")}
      >
        {copied ? <Check size={15} className="text-green-solid" /> : <CopyRounded size={15} />}
        {copied && (
          <span className="text-xs" aria-live="polite">
            {t("common.copied")}
          </span>
        )}
      </button>
      {insertAction &&
        (insertAction.insert ? (
          <button
            type="button"
            onPointerDown={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.preventDefault()}
            onClick={insertAction.insert}
            disabled={busy || savingNote || Boolean(insertAction.inserting)}
            className={cn(ACTION_BUTTON, "w-auto px-2 text-xs font-medium")}
          >
            {t("agentWindow.actions.insert")}
          </button>
        ) : (
          <span role="status" className="px-2 text-xs text-secondary">
            {t("agentWindow.actions.insertFailed")}
          </span>
        ))}
      {message.dbId != null && (
        <button
          type="button"
          onClick={() => onFork(message.id)}
          disabled={busy}
          aria-label={t("chat.fork")}
          title={t("chat.fork")}
          className={ACTION_BUTTON}
        >
          <GitFork size={15} />
        </button>
      )}
      {readAloud.available && (
        <button
          type="button"
          onClick={() => readAloud.toggle(message.id, message.content)}
          aria-pressed={speaking}
          aria-label={t(
            speaking ? "agentWindow.actions.stopReading" : "agentWindow.actions.readAloud"
          )}
          title={t(speaking ? "agentWindow.actions.stopReading" : "agentWindow.actions.readAloud")}
          className={cn(ACTION_BUTTON, speaking && "bg-brand-solid/15 text-brand-solid")}
        >
          <Volume size={15} />
        </button>
      )}
      {latest && !insertAction && (
        <span className="ms-auto flex items-center gap-1.5 text-[13px] text-secondary/80">
          <TextSelect size={14} />
          {t("agentWindow.selectionHint")}
        </span>
      )}
    </div>
  );
}

// The calls of a reply that show a card, or what one came to. Joined into a
// string, so each selector returns the same value until a card comes or goes.
function useStepsWithCards(messageId: string, steps: ToolCallInfo[]): Set<string> {
  const withCards = (entries: Record<string, unknown>) =>
    steps
      .filter((step) => entries[approvalKey(messageId, step.id)])
      .map((step) => step.id)
      .join("\n");
  const approvals = useConnectorApprovalStore((state) => withCards(state.entries));
  const interactions = useAgentInteractionStore((state) => withCards(state.entries));
  const skills = useSkillApprovalStore((state) => withCards(state.entries));
  const notes = useNoteApprovalStore((state) => withCards(state.entries));
  return new Set(`${approvals}\n${interactions}\n${skills}\n${notes}`.split("\n").filter(Boolean));
}

type AnswerPart = { step: ToolCallInfo } | { text: string; start: number };

/**
 * The reply's text with each card where its call came in it. A call saved
 * without its place, or carried from an earlier turn (a regenerated reply
 * keeps its sends), shows its card before the text.
 */
function answerParts(message: Message, cards: ToolCallInfo[]): AnswerPart[] {
  const { content } = message;
  const turnStart = message.turn?.startedAt;
  const parts: AnswerPart[] = [];
  let start = 0;
  for (const step of cards) {
    const thisTurn = turnStart == null || step.startedAt == null || step.startedAt >= turnStart;
    const at = Math.min(Math.max(thisTurn ? (step.textOffset ?? 0) : 0, start), content.length);
    const text = content.slice(start, at);
    if (text.trim()) parts.push({ text, start });
    parts.push({ step });
    start = at;
  }
  const rest = content.slice(start);
  if (rest.trim()) parts.push({ text: rest, start });
  return parts;
}

// Memoized: only the streaming reply's props change while it streams.
const AssistantMessage = memo(function AssistantMessage(props: AssistantMessageProps) {
  const { t } = useTranslation();
  const { message, onContinue } = props;
  const helpEvidence = extractHelpEvidence(message.toolCalls);
  const steps = visibleToolCalls(message.toolCalls);
  const withCards = useStepsWithCards(message.id, steps);
  const parts = answerParts(
    message,
    steps.filter(
      (step) =>
        withCards.has(step.id) ||
        readSkillCardRecord(step) ||
        readNoteCardRecord(step) ||
        // The progress row excludes earlier turns. Keep their private write receipts visible.
        (message.turn &&
          step.startedAt != null &&
          step.startedAt < message.turn.startedAt &&
          wroteNoteOrFolder(step))
    )
  );
  return (
    <div data-agent-message={message.id} className="flex flex-col gap-2">
      <AgentProgressRow message={message} />
      {parts.map((part) =>
        "step" in part ? (
          <ToolCallCard key={part.step.id} messageId={message.id} toolCall={part.step} />
        ) : (
          <div key={`text-${part.start}`} data-agent-answer>
            <MarkdownRenderer
              content={part.text}
              className="text-[15px] leading-snug text-primary selection:bg-brand-solid selection:text-on-solid [&_li]:text-[15px] [&_ol]:space-y-0 [&_p]:text-[15px] [&_ul]:space-y-0"
            />
          </div>
        )
      )}
      {helpEvidence && <HelpEvidence evidence={helpEvidence} />}
      {message.error?.settingsTarget && (
        <button
          type="button"
          onClick={() => openProviderSettings(message.error!.settingsTarget!)}
          className="self-start rounded-sm text-xs font-medium text-brand-solid hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
        >
          {isDesktopControlReleaseEnabled() &&
          (message.error.settingsTarget === "dictationAgent" ||
            message.error.settingsTarget === "agentMode")
            ? t("agentWindow.desktopModes.viewRecommendedModels")
            : t("providerErrors.openSettings")}
        </button>
      )}
      {message.error?.technicalDetails && (
        <TechnicalErrorDetails details={message.error.technicalDetails} />
      )}
      {message.turn && !message.isStreaming && (
        <div className="text-end empty:hidden [&_p]:text-[13px]">
          <TurnNotes
            turn={message.turn}
            failedHere={!!message.error}
            onContinue={props.latest ? onContinue : undefined}
            showReasoning={false}
          />
        </div>
      )}
      {message.content && <ResponseActions {...props} />}
    </div>
  );
});

function UserMessage({ message }: { message: Message }) {
  return (
    <div className="flex flex-col items-end gap-2">
      {message.selectedContext && (
        <SelectedContextBlock
          text={message.selectedContext}
          source={message.selectedContextSource}
          className="self-stretch"
        />
      )}
      <div
        dir="auto"
        className="max-w-[85%] whitespace-pre-wrap rounded-[18px] bg-surface-tertiary px-3 py-2 text-[14px] leading-5 text-primary"
      >
        {message.content}
      </div>
    </div>
  );
}

interface SelectionTarget extends ToolbarAnchor {
  messageId: string;
  text: string;
}

// Text selected inside one answer, and where its toolbar goes.
function readSelection(scroller: HTMLElement | null): SelectionTarget | null {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const start =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;
  const answer = start?.closest("[data-agent-answer]");
  const message = answer?.closest("[data-agent-message]");
  const text = getSelectionInside(answer as HTMLElement | null);
  if (!answer || !message || !text || !scroller) return null;
  return {
    messageId: message.getAttribute("data-agent-message") ?? "",
    text,
    rect: range.getBoundingClientRect(),
    bounds: scroller.getBoundingClientRect(),
  };
}

function SelectionToolbar({
  target,
  busy,
  onFollowUp,
  onForkFrom,
}: {
  target: SelectionTarget;
  busy: boolean;
  onFollowUp?: () => void;
  /** Absent for a reply that isn't saved yet: there is nothing to fork from. */
  onForkFrom?: () => void;
}) {
  const { t } = useTranslation();
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ top: number; left: number } | null>(null);
  // Measured before paint, so it never shows where it doesn't fit, and again
  // when Fork from here appears (the reply was saved) and widens it.
  const forkable = Boolean(onForkFrom);
  useLayoutEffect(() => {
    const toolbar = toolbarRef.current;
    if (toolbar) setPosition(placeSelectionToolbar(target, toolbar.getBoundingClientRect()));
  }, [target, forkable]);
  const item =
    "flex h-full items-center gap-2 px-3.5 text-[15px] text-primary transition-colors hover:bg-text-primary/10 focus:outline-none focus-visible:bg-text-primary/10 disabled:opacity-40";
  return (
    <div
      ref={toolbarRef}
      role="toolbar"
      aria-label={t("agentWindow.selectionToolbar")}
      // Keeps the selection while a button is pressed.
      onMouseDown={(event) => event.preventDefault()}
      className="fixed z-30 flex h-10 items-center overflow-hidden rounded-full border border-default bg-surface-primary shadow-[var(--shadow-card)] dark:bg-surface-secondary"
      style={position ?? { top: 0, left: 0, visibility: "hidden" }}
    >
      {onFollowUp && (
        <button type="button" onClick={onFollowUp} className={item}>
          <CornerDownLeft size={15} className="rtl:scale-x-[-1]" />
          {t("agentWindow.followUp")}
        </button>
      )}
      {onForkFrom && (
        <>
          {onFollowUp && <span className="h-4 w-px bg-border-default" aria-hidden="true" />}
          <button type="button" onClick={onForkFrom} disabled={busy} className={item}>
            <GitFork size={15} />
            {t("agentWindow.forkFromHere")}
          </button>
        </>
      )}
    </div>
  );
}

interface AgentMessageListProps {
  insertAction?: InsertAction | null;
  messages: Message[];
  forkOrigin: ForkOrigin | null;
  onOpenParent: (conversationId: number) => void;
  busy: boolean;
  readAloud: ReadAloud;
  onRegenerate: (message: Message) => void;
  onFork: (messageId: string, selectedText?: string) => void;
  /** Absent in a voice call: its pill has no chip to show a follow-up with. */
  onFollowUp?: (selection: { messageId: string; text: string }) => void;
  onContinue: () => void;
  emptyState: ReactNode;
  /** Offer a way back to the newest line once the reader scrolls up (a call's transcript). */
  backToLatest?: boolean;
}

// Further than this from the bottom, the reader has left the latest messages.
const AWAY_FROM_BOTTOM_PX = 80;

/** The chat, oldest first, scrolling inside the modal and following a reply while at the bottom. */
export function AgentMessageList({
  insertAction,
  messages,
  forkOrigin,
  onOpenParent,
  busy,
  readAloud,
  onRegenerate,
  onFork,
  onFollowUp,
  onContinue,
  emptyState,
  backToLatest = false,
}: AgentMessageListProps) {
  const { t } = useTranslation();
  const { scrollRef, handleScroll, handleWheel, scrollToBottom } =
    useStickToBottom<HTMLDivElement>(messages);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  // The list's height as of its last resize: a scroll event that sees another
  // height was queued before the resize (the bottom pin), not the reader's.
  const viewportHeightRef = useRef(0);
  const [selection, setSelection] = useState<SelectionTarget | null>(null);
  const visible = messages.filter((message) => message.role !== "tool");
  const lastId = visible.at(-1)?.id;
  const selectionSaved =
    selection != null && messages.some((m) => m.id === selection.messageId && m.dbId != null);

  useEffect(() => {
    const node = scrollRef.current;
    if (!node) return;
    const measure = () => {
      viewportHeightRef.current = node.clientHeight;
      if (backToLatest) {
        setAwayFromBottom(
          node.scrollHeight - node.scrollTop - node.clientHeight > AWAY_FROM_BOTTOM_PX
        );
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    if (node.firstElementChild) observer.observe(node.firstElementChild);
    return () => observer.disconnect();
  }, [backToLatest, scrollRef]);

  useEffect(() => {
    const update = () => setSelection(readSelection(scrollRef.current));
    const clearIfCollapsed = () => {
      if (window.getSelection()?.isCollapsed) setSelection(null);
    };
    document.addEventListener("mouseup", update);
    document.addEventListener("keyup", update);
    document.addEventListener("selectionchange", clearIfCollapsed);
    return () => {
      document.removeEventListener("mouseup", update);
      document.removeEventListener("keyup", update);
      document.removeEventListener("selectionchange", clearIfCollapsed);
    };
  }, [scrollRef]);

  const finishSelection = useCallback(() => {
    window.getSelection()?.removeAllRanges();
    setSelection(null);
  }, []);

  return (
    <div
      ref={scrollRef}
      onScroll={(event) => {
        // The scroll that pins the bottom arrives a frame late; when the list
        // shrank meanwhile (the selected context opening above the composer)
        // it would read as the reader leaving the bottom.
        const node = event.currentTarget;
        if (node.clientHeight === viewportHeightRef.current) handleScroll();
        setAwayFromBottom(
          node.scrollHeight - node.scrollTop - node.clientHeight > AWAY_FROM_BOTTOM_PX
        );
        setSelection(null);
      }}
      onWheel={handleWheel}
      className="agent-chat-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-3"
    >
      {/* One child, so following the bottom sees everything the chat grows by. */}
      <div className="flex min-h-full flex-col">
        {/* A fork shows its own turns under the chip back to the chat it came from. */}
        {forkOrigin?.parentTitle && (
          <div className="flex justify-end pt-1 pb-4">
            <ForkOriginChip
              title={forkOrigin.parentTitle}
              onOpen={() => onOpenParent(forkOrigin.parentConversationId)}
            />
          </div>
        )}
        {visible.length === 0 ? (
          emptyState
        ) : (
          <div className="flex flex-col gap-4">
            {visible.map((message) =>
              message.role === "user" ? (
                <UserMessage key={message.id} message={message} />
              ) : (
                <AssistantMessage
                  key={message.id}
                  message={message}
                  latest={message.id === lastId}
                  insertAction={
                    message.id === lastId &&
                    !message.isStreaming &&
                    !message.error &&
                    insertAction?.assistantId === message.id
                      ? insertAction
                      : null
                  }
                  busy={busy}
                  readAloud={readAloud}
                  onRegenerate={onRegenerate}
                  onFork={onFork}
                  onContinue={onContinue}
                />
              )
            )}
          </div>
        )}
      </div>
      {backToLatest && awayFromBottom && (
        <button
          type="button"
          onClick={() => {
            scrollToBottom();
            setAwayFromBottom(false);
          }}
          className="sticky bottom-1 z-10 mx-auto mt-2 flex h-8 w-fit items-center rounded-full border border-default bg-surface-secondary px-3.5 text-[13px] text-primary shadow-[var(--shadow-card)] transition-colors hover:bg-surface-tertiary focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/40"
        >
          {t("agentWindow.backToLatest")}
        </button>
      )}
      {selection && (onFollowUp || selectionSaved) && (
        <SelectionToolbar
          target={selection}
          busy={busy}
          onFollowUp={
            onFollowUp &&
            (() => {
              onFollowUp(selection);
              finishSelection();
            })
          }
          onForkFrom={
            selectionSaved
              ? () => {
                  onFork(selection.messageId, selection.text);
                  finishSelection();
                }
              : undefined
          }
        />
      )}
    </div>
  );
}
