import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/utils";
import { BrandMarkIcon } from "../dictation/BrandMarkIcon";
import AssistantNoteUndoListener from "../notes/AssistantNoteUndoListener";
import { mirrorActiveAccountScope } from "../../lib/accountScopeMirror";
import { subscribeAuthBoundary } from "../../lib/authRequestContext";
import { usePolicyStore } from "../../stores/policyStore";
import {
  isInferenceRouteCurrent,
  subscribeInferenceRouteChange,
} from "../../stores/enterpriseIdentityStore";
import { isAgentAllowed, isScreenContextAllowed } from "../../stores/policyRules";
import { getSettings, isCloudDictationAgentMode } from "../../stores/settingsStore";
import { resolveAgentAccessRefusal } from "../../helpers/agentAccessPolicy";
import { resolveDictationAgentInference } from "../../helpers/dictationAgentInference";
import {
  CARDS_WITHOUT_DISMISS,
  answerWithText,
  useAgentInteractionStore,
} from "../../stores/agentInteractionStore";
import {
  approvalKey,
  approveAction,
  cancelApproval,
  updateApprovalDraft,
  useConnectorApprovalStore,
} from "../../stores/connectorApprovalStore";
import { approvalCardFields } from "../../utils/approvalCardFields";
import { spokenCardReply } from "../../utils/spokenCardReply";
import { editSelectedText } from "../../services/editSelectedText";
import { getSelectionCaptureDisposition } from "../../helpers/selectionEditing";
import { markdownToPlainText } from "../../helpers/markdownToPlainText";
import {
  hasEnabledAppRules,
  toMainProcessRuleMatchers,
  type ToneAppCategory,
} from "../../config/toneStyle";
import { useSkillApprovalStore } from "../../stores/skillApprovalStore";
import { useNoteApprovalStore } from "../../stores/noteApprovalStore";
import { INTERACTION_TOOL_NAMES } from "../../services/tools/interactionTools";
import type { ChatImageAttachment, Message } from "../chat/types";
import { unsentForkContext, type AgentSelectionContext } from "../../utils/agentSelectionContext";
import type { AgentWindowCommand, AgentWindowLayout } from "../../types/electron";
import {
  agentWindowReducer,
  awaitsTypedAnswer,
  findPendingCard,
  findPendingCards,
  INITIAL_AGENT_WINDOW_STATE,
  resolveAgentPillControls,
  shownMessages,
  voiceReplyCard,
  type AgentPillButton,
  type AgentPillPlacement,
  type AgentPillStatus,
  type AgentWindowAction,
  type AgentWindowState,
  type PendingCard,
} from "./agentWindowState";
import { useAgentSurface } from "./useAgentSurface";
import { useAgentVoice, type AgentVoiceIntent } from "./useAgentVoice";
import { useAgentChat } from "./useAgentChat";
import { useReadAloud } from "./useReadAloud";
import { useAnswerNudge } from "./useAnswerNudge";
import { AgentPill } from "./AgentPill";
import { AgentComposer } from "./AgentComposer";
import { AgentModal, type AgentModalGlow } from "./AgentModal";
import { AgentMessageList } from "./AgentMessages";
import { ToolCallCard } from "../chat/ChatMessage";
import { SkillChip } from "../chat/SkillChip";
import { AttachedScreenChip, AttachedScreenLightbox, SelectedContextBlock } from "./AgentContext";

// How long a spoken request waits for the press-time selection and screenshot.
const PRESS_CAPTURE_WAIT_MS = 3000;
// How long a new step may take to show the card it asks with.
const STEP_SETTLE_MS = 300;
const NOTICE_MS = 5000;
// Notices about a voice take, never about the turn it may run beside.
const TAKE_NOTICES: ReadonlySet<string> = new Set([
  "agentWindow.notices.nothingHeard",
  "agentWindow.notices.transcriptionFailed",
  "agentWindow.notices.micUnavailable",
  "agentWindow.notices.dictationActive",
  "agentWindow.notices.answerAgain",
]);

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface RequestExtras {
  selectedContext?: AgentSelectionContext | null;
  attachment?: ChatImageAttachment | null;
  /** Another app's writable field from the press, with nothing selected: the answer is typed there. */
  caretSessionId?: string;
  /** Carries on a turn that paused at the step cap, which keeps that turn's press. */
  continues?: boolean;
}

type SelectionEditTarget =
  | {
      kind: "external";
      sessionId: string;
      text: string;
      appCategory: ToneAppCategory | null;
      matchedRuleId?: string | null;
    }
  | {
      kind: "approval";
      key: string;
      actionId: string;
      field: "body" | "subject";
      draftValue: string;
      value: string;
      start: number;
      end: number;
      text: string;
      appCategory: ToneAppCategory;
    };

function selectedApprovalField(): SelectionEditTarget | null {
  const field = document.activeElement;
  if (!(field instanceof window.HTMLTextAreaElement || field instanceof window.HTMLInputElement))
    return null;
  const name = field.getAttribute("data-approval-field");
  if (name !== "body" && name !== "subject") return null;
  const key = field.closest("[data-approval-card]")?.getAttribute("data-approval-card");
  if (!key) return null;
  const entry = useConnectorApprovalStore.getState().entries[key];
  if (!entry || entry.reconnect || (entry.state !== "pending" && !entry.awaitingRetry)) return null;
  if (entry.preview.verbKey !== "email" && entry.preview.verbKey !== "slackPost") return null;
  const start = field.selectionStart ?? 0;
  const end = field.selectionEnd ?? start;
  if (start === end) return null;
  const draftValue = entry.draft.fields?.[name] ?? (name === "body" ? entry.draft.body : undefined);
  if (typeof draftValue !== "string") return null;
  return {
    kind: "approval",
    key,
    actionId: entry.actionId,
    field: name,
    draftValue,
    value: field.value,
    start,
    end,
    text: field.value.slice(start, end),
    appCategory: entry.preview.verbKey === "email" ? "email" : "work",
  };
}

// The take answering a waiting card, and what that card held when it began.
interface ReplyTake {
  cardId: string;
  actionId?: string;
  step?: number;
  /** What the user had picked or typed for the question on screen. */
  input?: string;
}

function questionInput(key: string): string | undefined {
  const entry = useAgentInteractionStore.getState().entries[key];
  if (entry?.payload.kind !== "questions") return undefined;
  const id = entry.payload.questions[entry.step]?.id ?? "";
  return JSON.stringify([entry.draft[id] ?? null, entry.typedAnswers[id] ?? null]);
}

// A spoken reply to the waiting card: a question takes the words as its
// answer, unless the user picked or typed one on the card meanwhile; an
// answer card takes a clear yes as Send and a clear no as Cancel, only while
// it holds the action it held when the take began.
function replyToCard(card: PendingCard, text: string, take: ReplyTake): boolean {
  if (card.interaction === "questions") {
    if (questionInput(card.key) !== take.input) return false;
    answerWithText(card.key, text);
    return true;
  }
  const entry = useConnectorApprovalStore.getState().entries[card.key];
  const reply = spokenCardReply(text);
  if (!entry || entry.actionId !== take.actionId || !reply) return false;
  if (reply === "no") cancelApproval(card.key);
  else if (approvalCardFields(entry).sendBlocked) return false;
  else void approveAction(card.key);
  return true;
}

async function captureRequestScreen(): Promise<ChatImageAttachment | null> {
  if (!getSettings().voiceAgentScreenContext || !isScreenContextAllowed(usePolicyStore.getState()))
    return null;
  try {
    const preuploadCloud = isCloudDictationAgentMode();
    const image = await Promise.race([
      preuploadCloud
        ? window.electronAPI?.captureScreenContext?.({ preuploadCloud: true })
        : window.electronAPI?.captureScreenContext?.(),
      delay(PRESS_CAPTURE_WAIT_MS).then(() => null),
    ]);
    return image
      ? {
          image: image.data,
          mediaType: image.mediaType,
          ...(image.activeWindow ? { activeWindow: image.activeWindow } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

/**
 * The agent window's root (`?agent=true`): the pill, the composer above it and
 * the modal, over one running chat. Recording, the turn, the draft and the
 * selected context all live here, so they survive every layout change.
 */
export default function AgentWindow() {
  const { t, i18n } = useTranslation();
  // Kept in a ref as well, so a request built after an await sees the latest.
  const [state, setState] = useState<AgentWindowState>(INITIAL_AGENT_WINDOW_STATE);
  const stateRef = useRef(state);
  const dispatch = useCallback((action: AgentWindowAction) => {
    stateRef.current = agentWindowReducer(stateRef.current, action);
    setState(stateRef.current);
  }, []);
  const agentAllowed = usePolicyStore(isAgentAllowed);
  const screenContextAllowed = usePolicyStore(isScreenContextAllowed);
  const policyStatus = usePolicyStore((policy) => policy.status);
  const policyResolved =
    policyStatus === "idle" || policyStatus === "managed" || policyStatus === "unmanaged";
  // An i18n key explaining why the assistant can't run, shown in the modal.
  const [refusal, setRefusal] = useState<string | null>(null);
  const [screenCaptureSupported, setScreenCaptureSupported] = useState(true);
  const [selectingRegion, setSelectingRegion] = useState(false);
  const selectingRegionRef = useRef(false);
  selectingRegionRef.current = selectingRegion;
  const [previewAttachmentOpen, setPreviewAttachmentOpen] = useState(false);
  const previewAttachmentOpenRef = useRef(false);
  previewAttachmentOpenRef.current = previewAttachmentOpen;
  const lastCaptureIdRef = useRef<string | null>(null);
  const activeTurnCaptureIdRef = useRef<string | null>(null);
  const activeTurnAttachedCaptureRef = useRef(false);

  useEffect(() => {
    if (!state.attachment?.manual || state.layout !== "modal" || !state.visible) {
      setPreviewAttachmentOpen(false);
    }
  }, [state.attachment, state.layout, state.visible]);

  useEffect(() => {
    if (screenContextAllowed) return;
    if (stateRef.current.attachment || lastCaptureIdRef.current || activeTurnCaptureIdRef.current) {
      lastCaptureIdRef.current = null;
      activeTurnCaptureIdRef.current = null;
      activeTurnAttachedCaptureRef.current = false;
      dispatch({ type: "setAttachment", attachment: null });
      void window.electronAPI?.annotateClearAttachedCapture?.().catch(() => {});
    }
  }, [dispatch, screenContextAllowed]);

  useEffect(() => {
    let active = true;
    void window.electronAPI
      ?.checkScreenRecordingAccess?.()
      .then((access) => {
        if (active && access) setScreenCaptureSupported(access.supported !== false);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  const canSelectRegion =
    agentAllowed && screenContextAllowed && screenCaptureSupported && !refusal;
  const getActiveCaptureId = useCallback(
    () =>
      chatBusyRef.current
        ? activeTurnCaptureIdRef.current
        : (stateRef.current.attachment?.captureId ?? lastCaptureIdRef.current),
    []
  );
  const hasCurrentTurnCapture = useCallback(
    () =>
      chatBusyRef.current
        ? activeTurnAttachedCaptureRef.current
        : Boolean(stateRef.current.attachment?.captureId),
    []
  );

  // The sandboxed window can't resolve a session; policy follows main's account.
  useEffect(() => mirrorActiveAccountScope(), []);

  const onRegenerateFailed = useCallback(
    () => dispatch({ type: "notice", notice: "agentWindow.notices.regenerateFailed" }),
    [dispatch]
  );
  const chat = useAgentChat({
    onRegenerateFailed,
    getActiveCaptureId,
    hasCurrentTurnCapture,
  });
  const {
    busy: chatBusy,
    cancel: cancelTurn,
    conversationId,
    fork,
    forkOrigin,
    messages,
    newChat: startNewChat,
    regenerate: regenerateReply,
    switchChat: openChat,
  } = chat;
  const [editingSelection, setEditingSelection] = useState(false);
  const busy = chatBusy || editingSelection;
  const chatBusyRef = useRef(chatBusy);
  chatBusyRef.current = chatBusy;
  const editTargetRef = useRef<SelectionEditTarget | null>(null);
  const caretRef = useRef<{ press: number; sessionId: string } | null>(null);
  const caretDeliveryRef = useRef<string | null>(null);
  const cancelCaretDelivery = useCallback((): void => {
    const sessionIds = new Set([caretRef.current?.sessionId, caretDeliveryRef.current]);
    caretRef.current = null;
    caretDeliveryRef.current = null;
    for (const sessionId of sessionIds) {
      if (sessionId) void window.electronAPI?.cancelSelectionEdit?.(sessionId).catch(() => {});
    }
  }, []);
  // Set once the surface exists, below: a pasted answer hides the window and keeps the chat.
  const hideKeepingChatRef = useRef<() => void>(() => {});
  const selectionEditRef = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      pressRef.current += 1;
      cancelCaretDelivery();
      selectionEditRef.current?.abort();
      selectionEditRef.current = null;
    },
    [cancelCaretDelivery]
  );
  // A new function every render; read through a ref so callbacks stay stable.
  const sendRef = useRef(chat.send);
  sendRef.current = chat.send;
  const readAloud = useReadAloud(i18n.language);
  const { stop: stopReading } = readAloud;

  // A fork's list leaves out the history it copied (the chip opens it).
  const shown = useMemo(() => shownMessages(messages, forkOrigin), [forkOrigin, messages]);
  // The card the turn waits on: above the pill when it arrives while compact.
  const interactions = useAgentInteractionStore((store) => store.entries);
  const approvals = useConnectorApprovalStore((store) => store.entries);
  const skillApprovals = useSkillApprovalStore((store) => store.entries);
  const noteApprovals = useNoteApprovalStore((store) => store.entries);
  const pendingCards = useMemo(
    () => findPendingCards(shown, interactions, approvals, { skillApprovals, noteApprovals }),
    [approvals, interactions, noteApprovals, shown, skillApprovals]
  );
  const pendingCard = pendingCards[0] ?? null;
  // What the composer answers: a restored question too, though nothing waits on it.
  const answerableCard = useMemo(
    () =>
      findPendingCard(shown, interactions, approvals, {
        includeRestored: true,
        skillApprovals,
        noteApprovals,
      }),
    [approvals, interactions, noteApprovals, shown, skillApprovals]
  );
  // A card waiting on the user or sending carries the turn: the pill reads as
  // at rest. Stop stays only beside a card with no dismiss control of its own
  // (a question, key or settings card); any other card ends the wait itself.
  const cardSending = useMemo(
    () =>
      shown.some(
        (message) =>
          message.isStreaming &&
          message.toolCalls?.some(
            (call) =>
              (message.turn?.startedAt == null ||
                call.startedAt == null ||
                call.startedAt >= message.turn.startedAt) &&
              approvals[approvalKey(message.id, call.id)]?.state === "committing"
          )
      ),
    [approvals, shown]
  );
  const cardHolds = pendingCard !== null || cardSending;
  const offersStop =
    !cardSending &&
    (pendingCard === null ||
      (pendingCard.interaction !== null && CARDS_WITHOUT_DISMISS.has(pendingCard.interaction)));
  // Read when a spoken command arrives, so it can be kept from answering.
  const pendingCardRef = useRef(pendingCard);
  pendingCardRef.current = pendingCard;
  // The card a take answers while the turn waits on it, and the take that answers it.
  const replyCard = voiceReplyCard(pendingCards, approvals);
  const replyCardRef = useRef(replyCard);
  replyCardRef.current = replyCard;
  const replyTakeRef = useRef<ReplyTake | null>(null);
  const cardFrameRef = useRef<HTMLDivElement>(null);
  const [cardHeight, setCardHeight] = useState(0);
  const standalone = state.layout === "standalone";
  // Measured before paint, so the window is sized for the card it opens to.
  useLayoutEffect(() => {
    const frame = cardFrameRef.current;
    if (!standalone || !frame) return;
    const measure = () => setCardHeight(Math.ceil(frame.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [standalone]);

  // A click in the modal or on a standalone card after a spoken request may be
  // into a card's field.
  const cardShown = state.visible && (state.layout === "modal" || standalone);
  const [cardClicked, setCardClicked] = useState(false);
  useEffect(() => {
    if (!cardShown) setCardClicked(false);
  }, [cardShown]);
  // A move the window makes by itself (the timed open, a card from the
  // keyboard layouts) keeps the keyboard only if the window has it, so it
  // never takes it from the app the user went to. The user pointing at the
  // window, the window getting focus, a press of the hotkey or a new spoken
  // command ends that.
  const [movedAway, setMovedAway] = useState(false);
  const moveOnItsOwn = useCallback(
    (action: AgentWindowAction) => {
      setMovedAway(!document.hasFocus());
      dispatch(action);
    },
    [dispatch]
  );
  useEffect(() => {
    const onFocus = () => setMovedAway(false);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  // Who has the keyboard is decided here: the window (asked of main, never
  // after a move made while the user was away), and in it the composer, unless
  // a key card is shown and no message is being written (the key field takes
  // it then). The composer's own focus doesn't follow movedAway, so a user who
  // comes back and clicks a card's field keeps it. A card places the caret
  // inside itself (InteractionCard's useCardFocus).
  const keyboardWanted =
    state.layout !== "pill" &&
    (state.input === "keyboard" ||
      previewAttachmentOpen ||
      ((state.layout === "modal" || standalone) && (cardClicked || awaitsTypedAnswer(messages))));
  const surfaceFocus = keyboardWanted && !movedAway;

  // A card that arrives while compact shows above the pill if it asks
  // something; an answer card waits behind the pill instead (or, from the
  // typing layout, opens in the modal). Once it is answered the window goes
  // back to how it was. A card the user minimized stays behind the pill.
  const shownCardsRef = useRef(new Set<string>());
  const [draftHeldCard, setDraftHeldCard] = useState<string | null>(null);
  useEffect(() => {
    if (!state.draft.trim()) setDraftHeldCard(null);
  }, [state.draft]);
  useEffect(() => {
    if (!pendingCard) {
      if (standalone) dispatch({ type: "cardSettled" });
      return;
    }
    const asks = pendingCard.interaction !== null;
    const fresh = !shownCardsRef.current.has(pendingCard.id);
    shownCardsRef.current.add(pendingCard.id);
    if (!fresh && !(standalone && !asks)) return;
    // A question that arrives while a message is being written isn't answered
    // from the composer until it is emptied: Enter would send the message as the answer.
    if (fresh && pendingCard.interaction === "questions" && stateRef.current.draft.trim()) {
      setDraftHeldCard(pendingCard.key);
    }
    // In the modal the card shows where it is: the window doesn't move.
    const moves = stateRef.current.input === "keyboard" && stateRef.current.layout !== "modal";
    if (moves) moveOnItsOwn({ type: "showCard", asks });
    else dispatch({ type: "showCard", asks });
  }, [dispatch, moveOnItsOwn, pendingCard, standalone]);

  // A reply opens the modal once it has something to show: text, an error, or
  // a step that is doing more than asking the user (D2). A spoken request that
  // asks first keeps its card above the pill, a connector's step that asks to
  // connect included; such a step reports its card just after it starts, so a
  // step gets a moment before it counts. Once per reply: the user opening the
  // modal counts too, so a reply never reopens a modal the user minimized. An
  // answer that may still be typed at the caret stays in the pill until its
  // turn ends; a card waiting on the user means it won't be typed, so the
  // delivery is cancelled and the expand runs again (cardWaits).
  const latest = messages.at(-1);
  const replyId = latest?.role === "assistant" ? latest.id : null;
  const replyShows = replyId !== null && Boolean(latest?.content || latest?.error);
  const replyWorks =
    replyId !== null &&
    Boolean(
      latest?.toolCalls?.some(
        (call) => !INTERACTION_TOOL_NAMES.has(call.name) && call.interaction?.state !== "pending"
      )
    );
  const expandedRepliesRef = useRef(new Set<string>());
  const cardWaits = pendingCard !== null;
  useEffect(() => {
    if (cardWaits) cancelCaretDelivery();
  }, [cancelCaretDelivery, cardWaits]);
  useEffect(() => {
    if (replyId === null || expandedRepliesRef.current.has(replyId)) return;
    if (!replyShows && !replyWorks) return;
    if (chatBusy && caretDeliveryRef.current) return;
    const expand = () => {
      expandedRepliesRef.current.add(replyId);
      if (stateRef.current.layout !== "modal") dispatch({ type: "expand" });
    };
    if (replyShows) {
      expand();
      return;
    }
    const timer = setTimeout(expand, STEP_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [cardWaits, chatBusy, dispatch, replyId, replyShows, replyWorks]);
  useEffect(() => {
    if (state.layout === "modal" && replyId !== null) expandedRepliesRef.current.add(replyId);
  }, [replyId, state.layout]);

  // The press that opened the window owns it until the user does something
  // else: Esc on its take then closes the window again.
  const openedByTakeRef = useRef(false);
  // Pending captures from the press (another app's selection, a screenshot).
  const pressCaptureRef = useRef<Promise<unknown> | null>(null);
  const pressRef = useRef(0);
  // Takes are numbered as they start; every take up to droppedTakeRef was
  // dropped (closed, dismissed, another chat opened) and is never sent, even
  // when a new take starts while its transcript waits on the press capture.
  const takeRef = useRef(0);
  const droppedTakeRef = useRef(0);

  // Read when a request arrives; set at once on a send, before the next render.
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const refuseIfRestricted = useCallback(() => {
    const reason = resolveAgentAccessRefusal({ agentAllowed, policyResolved });
    if (!reason) return false;
    setRefusal(reason);
    dispatch({ type: "show", layout: "modal", input: "keyboard" });
    return true;
  }, [agentAllowed, dispatch, policyResolved]);

  const submit = useCallback(
    (text: string, typed: boolean, extras?: RequestExtras) => {
      if (refuseIfRestricted()) return;
      cancelCaretDelivery();
      pressRef.current += 1;
      pressCaptureRef.current = null;
      const current = stateRef.current;
      const selectedContext = extras ? extras.selectedContext : current.selectedContext;
      const attachment = extras ? extras.attachment : current.attachment;
      // A wake-word command can arrive while a reply runs; it waits rather
      // than being lost or cutting the reply off. A question waiting
      // meanwhile is answered on its card, never with the command, as with
      // a message written before the question came.
      if (busyRef.current) {
        const waiting = pendingCardRef.current;
        if (waiting?.interaction === "questions") setDraftHeldCard(waiting.key);
        dispatch({
          type: "held",
          text,
          context: selectedContext ?? null,
          attachment: attachment ?? null,
        });
        return;
      }
      if (attachment?.captureId) {
        lastCaptureIdRef.current = attachment.captureId;
        activeTurnCaptureIdRef.current = attachment.captureId;
        activeTurnAttachedCaptureRef.current = true;
      } else if (attachment) {
        // A fresh automatic full-screen capture supersedes an older turn's manual capture.
        if (lastCaptureIdRef.current || activeTurnCaptureIdRef.current) {
          void window.electronAPI?.annotateClearAttachedCapture?.().catch(() => {});
        }
        lastCaptureIdRef.current = null;
        activeTurnCaptureIdRef.current = null;
        activeTurnAttachedCaptureRef.current = false;
      } else {
        activeTurnCaptureIdRef.current = lastCaptureIdRef.current;
        activeTurnAttachedCaptureRef.current = false;
      }
      busyRef.current = true;
      // Main points this request's Slack posts at the latest press's window.
      if (!extras?.continues) window.electronAPI?.agentWindowRequestStarted?.();
      stopReading();
      openedByTakeRef.current = false;
      const press = pressRef.current;
      const restoreUnsent = () => {
        if (press !== pressRef.current) return;
        cancelCaretDelivery();
        busyRef.current = false;
        const latest = stateRef.current;
        if (latest.draft === (typed ? "" : current.draft)) {
          dispatch({
            type: "held",
            text,
            context: latest.selectedContext ?? selectedContext ?? null,
            attachment: latest.attachment ?? attachment ?? null,
          });
        }
        dispatch({ type: "notice", notice: "chat.sendNotStarted" });
      };
      // Explicit screenshot Q&A must stay in the assistant rather than pasting
      // into a background field captured before the prompt was spoken.
      if (attachment?.manual && extras?.caretSessionId) {
        void window.electronAPI?.cancelSelectionEdit?.(extras.caretSessionId).catch(() => {});
      }
      const caretSessionId = attachment?.manual ? undefined : extras?.caretSessionId;
      caretDeliveryRef.current = caretSessionId ?? null;
      // An answer that only read is typed into the field the take was spoken
      // over; one that asked or acted, or that a newer take overtook, stays here.
      const deliverToCaret = async ({
        assistantId,
        content,
        onlyRead,
      }: {
        assistantId: string;
        content: string;
        onlyRead: boolean;
      }): Promise<void> => {
        if (!caretSessionId || caretDeliveryRef.current !== caretSessionId) return;
        if (!onlyRead || press !== pressRef.current) {
          cancelCaretDelivery();
          return;
        }
        const result = await window.electronAPI
          ?.pasteAtCapturedTarget?.(caretSessionId, markdownToPlainText(content) || content)
          .catch(() => null);
        if (caretDeliveryRef.current !== caretSessionId) return;
        caretDeliveryRef.current = null;
        if (result?.success && press === pressRef.current) {
          // Typed where it was asked for: the hidden window never expands it.
          expandedRepliesRef.current.add(assistantId);
          hideKeepingChatRef.current();
        }
      };
      void (async () => {
        dispatch({
          type: "submitted",
          typed,
          draft: current.draft,
          selectedContext: current.selectedContext,
          attachment: current.attachment,
        });
        return sendRef.current(text, {
          ...(selectedContext ? { selectedContext } : {}),
          ...(attachment ? { attachment } : {}),
          ...(caretSessionId ? { plainTextResponse: true, onComplete: deliverToCaret } : {}),
        });
      })().then((sent) => {
        if (!sent) restoreUnsent();
      }, restoreUnsent);
    },
    [cancelCaretDelivery, dispatch, refuseIfRestricted, stopReading]
  );

  const handleTranscript = useCallback(
    async (text: string, intent: AgentVoiceIntent) => {
      // One take at a time: a transcript is the latest take's.
      const take = takeRef.current;
      const dropped = () => take <= droppedTakeRef.current;
      if (dropped()) return;
      if (intent === "draft") {
        dispatch({ type: "appendDraft", text });
        return;
      }
      const pending = pressCaptureRef.current;
      pressCaptureRef.current = null;
      const press = pressRef.current;
      if (pending) await Promise.race([pending, delay(PRESS_CAPTURE_WAIT_MS)]);
      if (dropped() || take !== takeRef.current || press !== pressRef.current) return;
      pressRef.current += 1;
      const target = editTargetRef.current;
      editTargetRef.current = null;
      const caret = caretRef.current?.press === press ? caretRef.current : null;
      caretRef.current = null;
      const replyTake = replyTakeRef.current;
      if (!target && replyTake) {
        const card = replyCardRef.current?.id === replyTake.cardId ? replyCardRef.current : null;
        // The card moved to another question while the user spoke: the words
        // were for the one before, so the question it shows is asked again.
        if (
          card?.interaction === "questions" &&
          useAgentInteractionStore.getState().entries[card.key]?.step !== replyTake.step
        ) {
          dispatch({ type: "notice", notice: "agentWindow.notices.answerAgain" });
          return;
        }
        // A card minimized meanwhile is never answered unseen.
        const { visible, layout } = stateRef.current;
        const onScreen = visible && (layout === "modal" || layout === "standalone");
        if (card && onScreen && replyToCard(card, text, replyTake)) return;
        // Not a clear answer, its card is gone or prepared again, or the user
        // answered on the card meanwhile: the words wait in the composer, which
        // a card above the pill has none of, so the modal opens to show it.
        dispatch({ type: "held", text, context: null, attachment: null });
        if (visible && layout === "standalone") dispatch({ type: "expand" });
        return;
      }
      const extras = {
        selectedContext: stateRef.current.selectedContext,
        attachment: stateRef.current.attachment,
      };
      // As with the wake word, another app's selection goes to the chat while
      // the Voice Assistant can't edit it.
      if (
        !target ||
        (target.kind === "external" &&
          (extras.selectedContext?.text !== target.text ||
            !resolveDictationAgentInference(getSettings(), {
              isCloudAgent: isCloudDictationAgentMode(),
            }).reachable))
      ) {
        submit(text, false, caret ? { ...extras, caretSessionId: caret.sessionId } : extras);
        return;
      }
      const controller = new AbortController();
      const cancelReplacement = () => {
        if (target.kind === "external")
          void window.electronAPI?.cancelSelectionEdit?.(target.sessionId).catch(() => {});
      };
      controller.signal.addEventListener("abort", cancelReplacement, { once: true });
      selectionEditRef.current?.abort();
      selectionEditRef.current = controller;
      busyRef.current = true;
      setEditingSelection(true);
      const current = () => !controller.signal.aborted && !dropped();
      try {
        const replacement = await editSelectedText(text, target.text, {
          attachment: extras.attachment,
          appCategory: target.appCategory,
          matchedRuleId: target.kind === "external" ? target.matchedRuleId : null,
          signal: controller.signal,
        });
        if (!current()) return;
        if (replacement === null) {
          busyRef.current = chatBusyRef.current;
          submit(text, false, {
            ...extras,
            selectedContext: extras.selectedContext ?? { text: target.text, sourceMessageId: "" },
          });
          return;
        }
        if (target.kind === "approval") {
          const entry = useConnectorApprovalStore.getState().entries[target.key];
          const value =
            entry?.draft.fields?.[target.field] ??
            (target.field === "body" ? entry?.draft.body : undefined);
          if (
            !entry ||
            entry.actionId !== target.actionId ||
            entry.reconnect ||
            (entry.state !== "pending" && !entry.awaitingRetry) ||
            value !== target.draftValue
          ) {
            dispatch({ type: "notice", notice: "hooks.audioRecording.selectionEditing.changed" });
            return;
          }
          const edited =
            target.value.slice(0, target.start) + replacement + target.value.slice(target.end);
          updateApprovalDraft(
            target.key,
            entry.draft.fields ? { fields: { [target.field]: edited } } : { body: edited }
          );
        } else {
          const result = await window.electronAPI?.replaceSelectedText?.(
            target.sessionId,
            replacement,
            {
              restoreClipboard: true,
              allowClipboardFallback: false,
            }
          );
          if (!current()) return;
          if (!result?.success) {
            dispatch({ type: "held", text: replacement, context: null, attachment: null });
            dispatch({
              type: "notice",
              notice: "hooks.audioRecording.selectionEditing.notAppliedTitle",
            });
            return;
          }
        }
        if (
          lastCaptureIdRef.current ||
          activeTurnCaptureIdRef.current ||
          stateRef.current.attachment?.captureId
        ) {
          lastCaptureIdRef.current = null;
          activeTurnCaptureIdRef.current = null;
          activeTurnAttachedCaptureRef.current = false;
          void window.electronAPI?.annotateClearAttachedCapture?.().catch(() => {});
        }
        dispatch({ type: "setContext", context: null });
        dispatch({ type: "setAttachment", attachment: null });
      } catch {
        if (current()) {
          // The request waits in the composer, so a failed edit loses nothing.
          dispatch({
            type: "held",
            text,
            context: extras.selectedContext,
            attachment: extras.attachment,
          });
          dispatch({
            type: "notice",
            notice: "hooks.audioRecording.selectionEditing.reasoningFailed",
          });
        }
      } finally {
        controller.signal.removeEventListener("abort", cancelReplacement);
        if (selectionEditRef.current === controller) {
          selectionEditRef.current = null;
          busyRef.current = chatBusyRef.current;
          setEditingSelection(false);
        }
      }
    },
    [dispatch, submit]
  );

  const voiceErrorDetail = useRef("");
  const voice = useAgentVoice({
    onTranscript: (text, intent) => void handleTranscript(text, intent),
    onEmpty: () => dispatch({ type: "notice", notice: "agentWindow.notices.nothingHeard" }),
    onError: (message) => {
      voiceErrorDetail.current = message;
      dispatch({ type: "notice", notice: "agentWindow.notices.transcriptionFailed" });
    },
    onMicError: (message) => {
      voiceErrorDetail.current = message;
      dispatch({ type: "notice", notice: "agentWindow.notices.micUnavailable" });
    },
  });
  const listening = voice.status === "recording" || voice.opening;
  const listeningRef = useRef(listening);
  listeningRef.current = listening;
  const voiceStopRef = useRef(voice.stop);
  voiceStopRef.current = voice.stop;
  const transcribing = voice.status === "transcribing";
  // While a turn runs, Mic only answers the card it waits on.
  const micBlocked = (busy && (!replyCard || editingSelection)) || transcribing;

  useEffect(() => {
    // A notice waits for the turn to end, except one about a take, which a
    // take answering the waiting card raises while the turn still runs.
    const waitsForTurn = busy && !TAKE_NOTICES.has(state.notice ?? "");
    if (!state.notice || listening || transcribing || waitsForTurn) return;
    const timer = setTimeout(() => dispatch({ type: "notice", notice: null }), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [busy, dispatch, listening, state.notice, transcribing]);

  const nudge = useAnswerNudge({
    pendingKey: pendingCard?.id ?? null,
    compact: state.layout !== "modal",
    visible: state.visible,
    paused: listening || transcribing,
    onOpen: () => moveOnItsOwn({ type: "expand" }),
  });
  const { cancel: cancelNudge } = nudge;

  const pillAttachmentHeight =
    state.layout === "pill" && state.attachment?.manual && !selectingRegion ? 54 : 0;
  const typingExtraHeight =
    state.layout === "typing"
      ? Math.min(112, (state.attachment?.manual ? 56 : 0) + (state.selectedContext ? 56 : 0))
      : 0;
  const surface = useAgentSurface({
    visible: state.visible,
    layout: state.layout,
    focus: surfaceFocus,
    ...(standalone
      ? { contentHeight: cardHeight }
      : pillAttachmentHeight > 0
        ? { contentHeight: pillAttachmentHeight }
        : typingExtraHeight > 0
          ? { contentHeight: typingExtraHeight }
          : {}),
    // Only the pill that reads "Waiting for answer", a notice, or the listening
    // pill with the screen-region button needs the wider window.
    wide:
      state.layout === "pill" &&
      (state.notice !== null ||
        (listening && canSelectRegion && !selectingRegion) ||
        (pendingCard !== null && !listening && !transcribing)),
  });

  // Another app's selection and a screenshot, read at the press, ride with
  // the request it starts.
  const capturePressContext = useCallback(
    (external: boolean, card: SelectionEditTarget | null) => {
      const press = ++pressRef.current;
      const isCurrent = () => press === pressRef.current;
      editTargetRef.current = card;
      cancelCaretDelivery();
      if (external) dispatch({ type: "setContext", context: null });
      // An explicit user-attached region always supersedes automatic full-screen
      // capture for this turn — never wipe it or double-capture the full desktop.
      const hasManualAttachment = Boolean(stateRef.current.attachment?.manual);
      if (!hasManualAttachment) {
        dispatch({ type: "setAttachment", attachment: null });
      }
      const selection = Promise.resolve(
        external
          ? window.electronAPI?.captureSelectedText?.({
              // Only an answer that can be pasted needs the writable-field probe.
              // Skip probing when a manual screenshot is already attached so Q&A stays in-assistant.
              probeEditable: getSettings().autoPasteEnabled && !hasManualAttachment,
            })
          : null
      )
        .then(async (capture) => {
          if (isCurrent() && capture?.status === "selected") {
            const target: SelectionEditTarget = {
              kind: "external",
              sessionId: capture.sessionId,
              text: capture.text,
              appCategory: null,
              matchedRuleId: null,
            };
            editTargetRef.current = target;
            dispatch({
              type: "setContext",
              context: { text: capture.text, sourceMessageId: "", source: "external" },
            });
            const toneSettings = getSettings();
            if (
              toneSettings.toneStyleEnabled ||
              hasEnabledAppRules(toneSettings.appDictationRules)
            ) {
              const matchers = toMainProcessRuleMatchers(toneSettings.appDictationRules);
              const resolved = await window.electronAPI
                ?.resolveDictationTarget?.(matchers)
                .catch(() => null);
              if (isCurrent() && resolved) {
                target.appCategory = resolved.appCategory ?? null;
                target.matchedRuleId = resolved.matchedRuleId ?? null;
              }
            }
          } else if (capture?.status === "editable") {
            if (isCurrent() && !stateRef.current.attachment?.manual) {
              caretRef.current = { press, sessionId: capture.sessionId };
            } else {
              void window.electronAPI?.cancelSelectionEdit?.(capture.sessionId).catch(() => {});
            }
          } else if (
            isCurrent() &&
            capture &&
            getSelectionCaptureDisposition(capture) !== "standalone"
          ) {
            dispatch({
              type: "notice",
              notice:
                capture.status === "too_large"
                  ? "hooks.audioRecording.selectionEditing.tooLarge"
                  : "hooks.audioRecording.selectionEditing.unavailable",
            });
          }
        })
        .catch(() => {
          if (isCurrent())
            dispatch({
              type: "notice",
              notice: "hooks.audioRecording.selectionEditing.unavailable",
            });
        });
      const screenshot = hasManualAttachment
        ? Promise.resolve()
        : captureRequestScreen().then((attachment) => {
            if (isCurrent() && attachment && !stateRef.current.attachment?.manual) {
              dispatch({ type: "setAttachment", attachment });
            }
          });
      pressCaptureRef.current = Promise.all([selection, screenshot]);
    },
    [cancelCaretDelivery, dispatch]
  );

  const startListening = useCallback(
    async ({ external = false } = {}) => {
      if (refuseIfRestricted()) return;
      const card = external ? null : selectedApprovalField();
      // While a turn runs, a take only edits a selected draft field or answers the waiting card.
      const replyTo = busy && !card ? replyCard : null;
      if (
        (busy && !card && !replyTo) ||
        editingSelection ||
        voice.status !== "idle" ||
        voice.opening
      )
        return;
      if (voice.streamingOnlyProvider) {
        // A realtime-only provider can't transcribe a take: type instead.
        dispatch({ type: "useKeyboard", pending: replyTo !== null });
        return;
      }
      stopReading();
      // A reply to the card reads nothing from the press: no selection, field
      // or screen, and an earlier press's capture still running is dropped.
      // Answering is acting on the card, so its nudge is used up.
      if (replyTo) {
        pressRef.current += 1;
        editTargetRef.current = null;
        pressCaptureRef.current = null;
        cancelNudge();
      } else {
        capturePressContext(external, card);
      }
      takeRef.current += 1;
      replyTakeRef.current = replyTo
        ? {
            cardId: replyTo.id,
            actionId: useConnectorApprovalStore.getState().entries[replyTo.key]?.actionId,
            step: useAgentInteractionStore.getState().entries[replyTo.key]?.step,
            input: questionInput(replyTo.key),
          }
        : null;
      dispatch({ type: "useVoice" });
      // The card a spoken yes would send shows while the user speaks.
      const { layout } = stateRef.current;
      if (replyTo && layout !== "modal" && layout !== "standalone") dispatch({ type: "expand" });
      if ((await voice.start()) === "refused") {
        dispatch({ type: "notice", notice: "agentWindow.notices.dictationActive" });
      }
    },
    [
      busy,
      cancelNudge,
      capturePressContext,
      dispatch,
      editingSelection,
      refuseIfRestricted,
      replyCard,
      stopReading,
      voice,
    ]
  );

  const { cancel: cancelTake } = voice;
  const clearChatCapture = useCallback(() => {
    if (
      lastCaptureIdRef.current ||
      activeTurnCaptureIdRef.current ||
      stateRef.current.attachment?.captureId
    ) {
      lastCaptureIdRef.current = null;
      activeTurnCaptureIdRef.current = null;
      activeTurnAttachedCaptureRef.current = false;
      void window.electronAPI?.annotateClearAttachedCapture?.().catch(() => {});
    }
    dispatch({ type: "setAttachment", attachment: null });
  }, [dispatch]);

  // The take belongs to the chat it was spoken in: opening another drops it.
  // Cancelling a voice take via Esc keeps manually attached regions and stashed chat captures.
  const dropTake = useCallback(
    ({ clearChat = true }: { clearChat?: boolean } = {}) => {
      cancelCaretDelivery();
      selectionEditRef.current?.abort();
      selectionEditRef.current = null;
      editTargetRef.current = null;
      setEditingSelection(false);
      busyRef.current = chatBusyRef.current;
      droppedTakeRef.current = takeRef.current;
      pressRef.current += 1;
      pressCaptureRef.current = null;
      if (clearChat) {
        clearChatCapture();
      } else if (!stateRef.current.attachment?.manual) {
        dispatch({ type: "setAttachment", attachment: null });
      }
      dispatch({ type: "setContext", context: null });
      cancelTake();
    },
    [cancelCaretDelivery, cancelTake, clearChatCapture, dispatch]
  );
  const stopRequest = useCallback(() => {
    // An answer stopped on its way to the caret stays in the pill.
    if (caretDeliveryRef.current && replyId) expandedRepliesRef.current.add(replyId);
    cancelCaretDelivery();
    if (selectionEditRef.current) dropTake({ clearChat: false });
    else cancelTurn();
  }, [cancelCaretDelivery, cancelTurn, dropTake, replyId]);
  useEffect(() => {
    const reset = (): void => {
      dropTake();
      stopReading();
      dispatch({ type: "setDraft", draft: "" });
    };
    // A take or draft begun on the agent's managed route never goes to another provider.
    const offRoute = subscribeInferenceRouteChange(reset, "dictationAgent");
    const offAuth = subscribeAuthBoundary(reset);
    return () => {
      offRoute();
      offAuth();
    };
  }, [dispatch, dropTake, stopReading]);
  // Bumped when the user opens another chat, so the list starts again at the
  // newest message instead of wherever the previous chat was scrolled.
  const [openedChat, setOpenedChat] = useState(0);

  const newChat = useCallback(() => {
    stopReading();
    dropTake();
    setOpenedChat((count) => count + 1);
    startNewChat();
  }, [dropTake, startNewChat, stopReading]);

  const { hide: hideSurface } = surface;
  hideKeepingChatRef.current = () => {
    void hideSurface();
    dispatch({ type: "hide" });
  };
  // A close starts a new chat (the old one stays in the list); Minimize keeps
  // the chat. It starts before the hide, so a command that reaches the window
  // meanwhile goes to the new chat, though the window still ends hidden.
  const close = useCallback(async () => {
    newChat();
    pressRef.current += 1;
    openedByTakeRef.current = false;
    setRefusal(null);
    await hideSurface();
    dispatch({ type: "hide" });
  }, [dispatch, hideSurface, newChat]);

  const handleHotkey = useCallback(
    ({ external }: { external: boolean }) => {
      if (refuseIfRestricted()) return;
      setRefusal(null);
      // The second press sends what was said.
      if (listening) {
        voice.stop("submit");
        return;
      }
      const current = stateRef.current;
      // A reply is running: show it, but don't listen over it, unless the take
      // answers the card it waits on or edits a selected draft field.
      if (busy && (editingSelection || (!replyCard && (external || !selectedApprovalField())))) {
        if (!current.visible) dispatch({ type: "show", layout: "modal", input: "voice" });
        return;
      }
      // The last take is about to be sent; main showed the window for nothing.
      if (voice.status === "transcribing") {
        if (!current.visible) void window.electronAPI?.agentWindowHide?.();
        return;
      }
      if (!current.visible) {
        openedByTakeRef.current = true;
        dispatch({ type: "show", layout: "pill", input: "voice" });
      }
      void startListening({ external });
    },
    [
      busy,
      dispatch,
      editingSelection,
      listening,
      refuseIfRestricted,
      replyCard,
      startListening,
      voice,
    ]
  );

  const handleEscape = useCallback(() => {
    // While the screen-region overlay is open, Esc belongs to the overlay and
    // must not cancel an active voice take via the global cancel hotkey.
    if (selectingRegionRef.current) return;
    if (previewAttachmentOpenRef.current) {
      setPreviewAttachmentOpen(false);
      return;
    }
    if (selectionEditRef.current) {
      dropTake({ clearChat: false });
      return;
    }
    if (listening || transcribing) {
      dropTake({ clearChat: false });
      if (openedByTakeRef.current && stateRef.current.layout === "pill") void close();
      return;
    }
    if (busy) {
      stopRequest();
      return;
    }
    // Selected text (and the toolbar on it) goes first: a close starts a new chat.
    const selection = window.getSelection();
    if (selection && !selection.isCollapsed) {
      selection.removeAllRanges();
      return;
    }
    void close();
  }, [busy, close, dropTake, listening, stopRequest, transcribing]);

  // Main's messages, read through a ref so each listener is registered once.
  const handlersRef = useRef({
    hotkey: handleHotkey,
    escape: handleEscape,
    open: (_layout: AgentWindowLayout) => {},
    command: (_command: AgentWindowCommand) => {},
    dismiss: () => {},
  });
  handlersRef.current = {
    hotkey: handleHotkey,
    escape: handleEscape,
    open: (layout) => {
      if (refuseIfRestricted()) return;
      setRefusal(null);
      // Typing shows no take: what was said so far starts the draft, as Keyboard does.
      if (listening) voice.stop("draft");
      openedByTakeRef.current = false;
      dispatch({ type: "show", layout, input: "keyboard" });
    },
    command: (command) => {
      // Spoken on a managed route this window has since left: it says so rather than answer.
      if (
        command.inferenceRoute !== undefined &&
        !isInferenceRouteCurrent(command.inferenceRoute, "dictationAgent", command.workspaceId)
      ) {
        if (!stateRef.current.visible) dispatch({ type: "show", layout: "pill", input: "voice" });
        dispatch({
          type: "notice",
          notice: "hooks.audioRecording.commandWorkspaceChanged.description",
        });
        return;
      }
      if (refuseIfRestricted()) return;
      setRefusal(null);
      if (!stateRef.current.visible) dispatch({ type: "show", layout: "pill", input: "voice" });
      submit(command.text, false, {
        selectedContext: command.selectedContext
          ? { text: command.selectedContext.text, sourceMessageId: "", source: "external" }
          : null,
        attachment: command.attachment,
      });
    },
    dismiss: () => {
      newChat();
      pressRef.current += 1;
      setRefusal(null);
      surface.forgetBounds();
      dispatch({ type: "hide" });
    },
  };

  useEffect(() => {
    const api = window.electronAPI;
    const disposers = [
      api?.onAgentWindowHotkey?.((payload) => {
        setMovedAway(false);
        handlersRef.current.hotkey(payload);
      }),
      api?.onAgentWindowOpen?.(({ layout }) => {
        setMovedAway(false);
        handlersRef.current.open(layout);
      }),
      api?.onAgentWindowCommand?.((command) => {
        setMovedAway(false);
        handlersRef.current.command(command);
      }),
      api?.onAgentWindowDismiss?.(() => handlersRef.current.dismiss()),
      api?.onCancelHotkeyPressed?.(() => handlersRef.current.escape()),
    ];
    // Registered first, so nothing main sends once it hears this is missed.
    api?.agentWindowReady?.();
    return () => disposers.forEach((dispose) => dispose?.());
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // An IME uses Esc to drop its composition.
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      handlersRef.current.escape();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);

  // A file or link dropped on the window would navigate it away; only text
  // dropped into the composer is taken.
  useEffect(() => {
    const refuseDrop = (event: DragEvent) => {
      const textIntoComposer =
        event.target instanceof HTMLTextAreaElement && !event.dataTransfer?.types.includes("Files");
      if (!textIntoComposer) event.preventDefault();
    };
    document.addEventListener("dragover", refuseDrop);
    document.addEventListener("drop", refuseDrop);
    return () => {
      document.removeEventListener("dragover", refuseDrop);
      document.removeEventListener("drop", refuseDrop);
    };
  }, []);

  // Opening a chat (a fork, a switch, a new one) resets what the next request
  // carries: a fork made from selected text sends it with its first request.
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  useEffect(() => {
    const pending = unsentForkContext(forkOrigin, messagesRef.current);
    dispatch({
      type: "setContext",
      context: pending ? { text: pending, sourceMessageId: "" } : null,
    });
  }, [conversationId, forkOrigin, dispatch]);

  const forkMessage = useCallback(
    async (messageId: string, selectedText?: string) => {
      const message = messagesRef.current.find((m) => m.id === messageId);
      if (!message) return;
      const forkId = await fork(message, selectedText, () => {
        stopReading();
        dropTake();
      });
      if (forkId === null) {
        dispatch({ type: "notice", notice: "chat.forkFailed" });
        return;
      }
      if (forkId === false) return;
      setOpenedChat((count) => count + 1);
    },
    [dispatch, dropTake, fork, stopReading]
  );

  const regenerate = useCallback(
    (message: Message) => {
      if (refuseIfRestricted()) return;
      stopReading();
      regenerateReply(message);
    },
    [refuseIfRestricted, regenerateReply, stopReading]
  );

  const followUp = useCallback(
    ({ messageId, text }: { messageId: string; text: string }) =>
      dispatch({ type: "setContext", context: { text, sourceMessageId: messageId } }),
    [dispatch]
  );

  const continueTurn = useCallback(() => {
    submit(t("agentMode.turn.continueMessage"), true, { continues: true });
  }, [submit, t]);

  const switchChat = useCallback(
    (id: number) => {
      // The chat already open: nothing to stop or drop.
      if (id === conversationId) return;
      void openChat(id, () => {
        stopReading();
        dropTake();
      }).then((opened) => {
        // False: another switch overtook this one and owns the list.
        if (opened === true) setOpenedChat((count) => count + 1);
        else if (opened === null) dispatch({ type: "notice", notice: "chat.openFailed" });
      });
    },
    [conversationId, dispatch, dropTake, openChat, stopReading]
  );

  const readAloudState = useMemo(
    () => ({
      available: readAloud.available,
      speakingId: readAloud.speakingId,
      toggle: readAloud.toggle,
    }),
    [readAloud.available, readAloud.speakingId, readAloud.toggle]
  );

  const removeManualAttachment = useCallback(() => {
    const captureId = stateRef.current.attachment?.captureId ?? null;
    if (captureId && lastCaptureIdRef.current === captureId) {
      lastCaptureIdRef.current = null;
    }
    dispatch({ type: "setAttachment", attachment: null });
    if (captureId) {
      void window.electronAPI?.annotateClearAttachedCapture?.(captureId).catch(() => {});
    }
  }, [dispatch]);

  const openAttachmentPreview = useCallback(() => {
    if (selectingRegionRef.current || !stateRef.current.attachment?.manual) return;
    setPreviewAttachmentOpen(true);
    if (stateRef.current.layout !== "modal") {
      openedByTakeRef.current = false;
      nudge.cancel();
      dispatch({ type: "expand" });
    }
  }, [dispatch, nudge]);

  const handleSelectRegion = useCallback(async () => {
    if (refuseIfRestricted() || !canSelectRegion || selectingRegionRef.current || busy) return;
    // Keep any active voice recording running uninterrupted while the user
    // selects a screen region; Annotate's assistant-attach mode never touches the mic.
    openedByTakeRef.current = false;
    nudge.cancel();
    selectingRegionRef.current = true;
    setSelectingRegion(true);
    try {
      const result = await window.electronAPI?.annotateOpenForAssistant?.();
      if (!stateRef.current.visible) return;
      if (result?.success && result.attachment) {
        // Explicit screenshot Q&A should stay in the assistant instead of pasting
        // into an external field captured before the crop started.
        cancelCaretDelivery();
        if (!busyRef.current) {
          lastCaptureIdRef.current = result.attachment.captureId;
        }
        dispatch({ type: "setAttachment", attachment: result.attachment });
        // Pressing the Voice Assistant hotkey while cropping confirms the region
        // and submits the in-flight voice recording in one seamless step.
        if (result.submitVoice && listeningRef.current) {
          voiceStopRef.current("submit");
        }
      } else if (result?.error === "needs_relaunch") {
        dispatch({ type: "notice", notice: "agentWindow.notices.screenRecordingRelaunch" });
      } else if (result?.error === "permission_required") {
        dispatch({ type: "notice", notice: "agentWindow.notices.screenRecordingRequired" });
      }
    } finally {
      selectingRegionRef.current = false;
      setSelectingRegion(false);
    }
  }, [busy, canSelectRegion, cancelCaretDelivery, dispatch, nudge, refuseIfRestricted]);

  const handlePillAction = (button: AgentPillButton) => {
    // While the full-screen crop overlay is open, the elevated pill only allows Close.
    if (selectingRegionRef.current && button !== "close") return;
    switch (button) {
      case "expand":
        openedByTakeRef.current = false;
        nudge.cancel();
        dispatch({ type: "expand" });
        return;
      case "region":
        void handleSelectRegion();
        return;
      case "mic":
        void startListening();
        return;
      case "keyboard":
        // What was said so far becomes the start of the typed draft.
        if (listening) voice.stop("draft");
        openedByTakeRef.current = false;
        nudge.cancel();
        // A waiting card opens in the modal, with the composer to answer it.
        dispatch({ type: "useKeyboard", pending: Boolean(pendingCard) });
        return;
      case "stop":
        stopRequest();
        return;
      case "close":
        void close();
    }
  };

  const answerStarted =
    latest?.role === "assistant" && Boolean(latest.content || latest.toolCalls?.length);
  // In the modal an answer card is on screen with its own Send, so the pill
  // waits only on an interaction card; outside it, the pill waits on any card.
  // Either way it reads as at rest while an answer card waits or sends. A
  // streaming reply in the modal shows its own progress row, so the pill doesn't.
  const pillStatus = (placement: AgentPillPlacement): AgentPillStatus =>
    listening
      ? "listening"
      : transcribing
        ? "transcribing"
        : editingSelection
          ? "thinking"
          : pendingCard && (placement !== "modal" || pendingCard.interaction !== null)
            ? "waiting"
            : cardHolds
              ? "idle"
              : busy &&
                  !answerStarted &&
                  !(placement === "modal" && latest?.role === "assistant" && latest.isStreaming)
                ? "thinking"
                : busy
                  ? "streaming"
                  : "idle";
  // Full on an empty chat, while the user speaks into it too (modal-empty);
  // faint while a draft is typed into it, or while listening or working in a
  // chat; none at rest or while a card waits on the user.
  const glow: AgentModalGlow =
    messages.length === 0 && !refusal
      ? state.draft.trim()
        ? "soft"
        : "strong"
      : (listening || transcribing || busy) && !cardHolds
        ? "soft"
        : "none";
  const notice = state.notice ? t(state.notice) : null;
  const micHint = voice.streamingOnlyProvider
    ? t("agentMode.input.voiceDraftStreamingOnly")
    : undefined;
  const pendingContext = (compact: boolean) =>
    state.selectedContext && (
      <SelectedContextBlock
        text={state.selectedContext.text}
        source={state.selectedContext.source}
        onRemove={() => {
          editTargetRef.current = null;
          dispatch({ type: "setContext", context: null });
        }}
        compact={compact}
      />
    );

  const pendingAttachment = (compact: boolean) =>
    state.attachment?.manual ? (
      <AttachedScreenChip
        attachment={state.attachment}
        onEdit={canSelectRegion && !busy ? () => void handleSelectRegion() : undefined}
        onRemove={removeManualAttachment}
        onRequestPreview={openAttachmentPreview}
        compact={compact}
      />
    ) : null;

  const pill = (placement: "compact" | "typing" | "modal") => (
    <AgentPill
      controls={resolveAgentPillControls(placement, pillStatus(placement), {
        canSelectRegion,
        selectingRegion,
      })}
      recording={voice.status === "recording"}
      readLevel={voice.readLevel}
      notice={placement === "typing" ? null : notice}
      noticeDetail={
        state.notice === "agentWindow.notices.transcriptionFailed" ||
        state.notice === "agentWindow.notices.micUnavailable"
          ? voiceErrorDetail.current
          : undefined
      }
      micUnavailableHint={micHint}
      micDisabled={micBlocked}
      regionDisabled={selectingRegion || busy}
      expandCue={placement === "compact" && nudge.cue}
      inModal={placement === "modal"}
      onAction={handlePillAction}
    />
  );

  // The composer's text answers the question on screen (D3); a key is never
  // typed here. A restored question shows only in the modal, so only the
  // modal's composer answers it.
  const cardFor = (inModal: boolean) => (inModal ? answerableCard : pendingCard);
  const answerQuestion = (key: string, text: string) => {
    answerWithText(key, text);
    dispatch({ type: "setDraft", draft: "" });
  };

  // The user starting on the waiting card (a click or a key in it, in the
  // modal or above the pill) uses up its timed opening.
  const engageCard = (target: EventTarget) => {
    const card =
      target instanceof Element
        ? target.closest("[data-interaction-card], [data-approval-card]")
        : null;
    const key =
      card?.getAttribute("data-interaction-card") ?? card?.getAttribute("data-approval-card");
    if (pendingCard && key === pendingCard.key) nudge.cancel();
  };

  const composer = (inModal: boolean) => {
    const card = cardFor(inModal);
    const answering = card?.interaction === "questions" && card.key !== draftHeldCard;
    const hasManualAttachment = Boolean(state.attachment?.manual);
    return (
      <AgentComposer
        draft={state.draft}
        onDraftChange={(draft) => dispatch({ type: "setDraft", draft })}
        onSubmit={(text) => {
          const finalText =
            text.trim() ||
            (!answering && hasManualAttachment ? t("annotate.assistantDefaultPrompt") : "");
          if (!finalText) return;
          if (card && answering) answerQuestion(card.key, finalText);
          else submit(finalText, true);
        }}
        placeholder={
          answering
            ? t("agentWindow.composer.answerPlaceholder")
            : inModal && card?.interaction
              ? // A connect, access, key or settings card above: answered there, never here.
                t("agentWindow.composer.cardPlaceholder")
              : inModal && messages.length > 0
                ? t("agentWindow.composer.followUpPlaceholder")
                : t("agentWindow.composer.placeholder")
        }
        busy={busy}
        answering={answering}
        onStop={editingSelection || offersStop ? stopRequest : undefined}
        onClose={inModal ? () => void close() : undefined}
        onMic={inModal ? () => void startListening() : undefined}
        onSelectRegion={canSelectRegion ? () => void handleSelectRegion() : undefined}
        regionDisabled={selectingRegion || busy}
        hasAttachment={hasManualAttachment && !answering}
        onBackspaceEmpty={hasManualAttachment && !answering ? removeManualAttachment : undefined}
        micDisabled={micBlocked}
        micUnavailableHint={micHint}
        focused={
          surface.shown &&
          keyboardWanted &&
          !selectingRegion &&
          !previewAttachmentOpen &&
          (card?.interaction !== "apiKey" || state.draft.trim() !== "")
        }
        header={
          <>
            {chat.pickedSkill && (
              <div className="pb-2">
                <SkillChip name={chat.pickedSkill.displayName} onRemove={chat.removePickedSkill} />
              </div>
            )}
            {!inModal && state.attachment?.manual ? (
              <div className="pb-2">{pendingAttachment(true)}</div>
            ) : null}
            {!inModal && state.selectedContext ? (
              <div className="pb-2">{pendingContext(true)}</div>
            ) : null}
          </>
        }
        draggable={!inModal}
        style={
          !inModal && typingExtraHeight > 0 ? { height: `${145 + typingExtraHeight}px` } : undefined
        }
        className={inModal ? "min-h-21" : "agent-panel h-[145px] w-[510px]"}
      />
    );
  };

  const emptyState = refusal ? (
    <div className="flex flex-1 flex-col items-center justify-center gap-2 px-8 text-center text-sm text-secondary">
      <BrandMarkIcon size={22} className="text-brand-solid" />
      <p dir="auto">{t(refusal)}</p>
    </div>
  ) : state.input === "keyboard" && !forkOrigin?.parentTitle ? (
    // A fork with nothing of its own yet shows just its chip.
    <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
      <BrandMarkIcon size={22} className="text-brand-solid" />
      <p className="text-lg font-medium text-primary">{t("agentWindow.empty.title")}</p>
      <p className="text-sm text-secondary">{t("agentWindow.empty.description")}</p>
    </div>
  ) : null;

  return (
    <div className="agent-window">
      <div
        className={cn(
          "agent-window-content flex h-full w-full flex-col items-center justify-end",
          (state.layout === "typing" || standalone) && "gap-3"
        )}
        data-shown={surface.shown}
        onPointerDown={(event) => {
          if (cardShown) setCardClicked(true);
          setMovedAway(false);
          engageCard(event.target);
        }}
        onKeyDown={(event) => engageCard(event.target)}
      >
        {state.layout === "modal" ? (
          <AgentModal
            bare={messages.length === 0 && state.input === "voice" && !refusal}
            glow={glow}
            conversationId={conversationId}
            onNewChat={newChat}
            onSelectChat={switchChat}
            onCollapse={() => dispatch({ type: "collapse", pending: Boolean(pendingCard) })}
            footer={
              <div className="flex flex-col items-center gap-2">
                {state.input === "keyboard" && notice && (
                  <p className="self-start px-1 text-xs text-secondary">{notice}</p>
                )}
                {state.attachment?.manual && (
                  <div className="w-full">{pendingAttachment(false)}</div>
                )}
                {state.selectedContext && <div className="w-full">{pendingContext(false)}</div>}
                {state.input === "keyboard" ? (
                  <div className="w-full">{composer(true)}</div>
                ) : (
                  pill("modal")
                )}
              </div>
            }
          >
            <AgentMessageList
              key={openedChat}
              messages={refusal ? [] : shown}
              forkOrigin={forkOrigin}
              onOpenParent={switchChat}
              busy={busy}
              readAloud={readAloudState}
              onRegenerate={regenerate}
              onFork={forkMessage}
              onFollowUp={followUp}
              onContinue={continueTurn}
              emptyState={emptyState}
            />
          </AgentModal>
        ) : state.layout === "typing" ? (
          <>
            {/* A command held while a card waits brings this back; typing here
                stops the timed opening. */}
            <div onKeyDown={nudge.cancel}>{composer(false)}</div>
            {pill("typing")}
          </>
        ) : standalone && pendingCard ? (
          <>
            {/* The same card as in the modal, so what the user picked carries
                over. Moving the pointer over it stops the timed opening, as
                starting on it does. Neither focus (the window can be given it)
                nor a card laid out under a resting cursor counts: Chromium
                replays that position as a pointerenter with no movement. */}
            <div
              ref={cardFrameRef}
              onPointerMove={(event) => {
                if (event.movementX || event.movementY) nudge.cancel();
              }}
              className="agent-chat-scroll flex max-h-[400px] w-[420px] shrink-0 flex-col overflow-y-auto rounded-2xl border border-default/50 shadow-[var(--shadow-card)] [&>*>*]:my-0"
            >
              <ToolCallCard messageId={pendingCard.messageId} toolCall={pendingCard.toolCall} />
            </div>
            {pill("compact")}
          </>
        ) : state.attachment?.manual && !selectingRegion ? (
          <div className="flex flex-col items-center gap-2">
            <div className="w-[280px] shrink-0">
              <AttachedScreenChip
                attachment={state.attachment}
                onEdit={canSelectRegion && !busy ? () => void handleSelectRegion() : undefined}
                onRemove={removeManualAttachment}
                onRequestPreview={openAttachmentPreview}
                compact
                className="agent-panel border border-default shadow-[var(--shadow-card)]"
              />
            </div>
            {pill("compact")}
          </div>
        ) : (
          pill("compact")
        )}
        {previewAttachmentOpen && state.attachment?.manual && state.layout === "modal" && (
          <AttachedScreenLightbox
            attachment={state.attachment}
            onClose={() => setPreviewAttachmentOpen(false)}
          />
        )}
      </div>
      {/* The assistant edits notes from here; its Undo shows once this window has focus. */}
      <AssistantNoteUndoListener />
    </div>
  );
}
