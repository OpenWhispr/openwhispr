import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AudioLines } from "../icons";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover";
import { isDesktopControlReleaseEnabled } from "../../config/desktopControlRelease";
import { isVoiceStopCommand } from "../../helpers/desktop/voiceStop.mjs";
import type { InstantEvaluateResult } from "../../types/desktopAgent";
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
import {
  isAgentAllowed,
  isDesktopControlAllowed,
  isLlmSelectionAllowed,
  isScreenContextAllowed,
  isTranscriptionSelectionAllowed,
} from "../../stores/policyRules";
import {
  getSettings,
  isCloudDictationAgentMode,
  useSettingsStore,
} from "../../stores/settingsStore";
import { resolveAgentAccessRefusal } from "../../helpers/agentAccessPolicy";
import {
  resolveChatStreamingInference,
  resolveDictationAgentInference,
} from "../../helpers/dictationAgentInference";
import {
  agentScreenRoute,
  currentAgentAttachment,
  subscribeScreenRouteChange,
} from "../../helpers/agentScreenContext";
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
import { ambiguousOverlappingAnswer, spokenCardReply } from "../../utils/spokenCardReply";
import { editSelectedText } from "../../services/editSelectedText";
import { providerSupportsImages } from "../../services/ai/inferenceProviders";
import { getSelectionCaptureDisposition } from "../../helpers/selectionEditing";
import { markdownToPlainText } from "../../helpers/markdownToPlainText";
import {
  hasEnabledAppRules,
  toMainProcessRuleMatchers,
  type ToneAppCategory,
} from "../../config/toneStyle";
import { useSkillApprovalStore } from "../../stores/skillApprovalStore";
import { useNoteApprovalStore } from "../../stores/noteApprovalStore";
import {
  cancelDesktopApproval,
  clearDesktopApprovals,
  settleDesktopApproval,
  upsertDesktopApproval,
  useDesktopApprovalStore,
} from "../../stores/desktopApprovalStore";
import { DesktopApprovalCard } from "../chat/DesktopApprovalCard";
import {
  applyRemoteDesktopModeChange,
  hydrateDesktopMode,
  setDesktopControlMode,
  useDesktopModeStore,
} from "../../stores/desktopModeStore";
import { DesktopModeSelector } from "./DesktopModeSelector";
import { INTERACTION_TOOL_NAMES } from "../../services/tools/interactionTools";
import { captureScreenNow } from "../../services/tools/lookAtScreenTool";
import type { ChatImageAttachment, Message } from "../chat/types";
import type { SendToAIOptions } from "../chat/chatTurnEngine";
import type { VoiceHarnessNotes } from "../../services/voice/voiceToolPolicy";
import { unsentForkContext, type AgentSelectionContext } from "../../utils/agentSelectionContext";
import { getCachedPlatform } from "../../utils/platform";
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
import { usePointerOverContent } from "./usePointerOverContent";
import { useAgentVoice, type AgentVoiceIntent } from "./useAgentVoice";
import {
  assistantIntent,
  canEditHighlightedSelection,
  isLiteralTypingRequest,
  type AssistantIntent,
} from "./assistantDelivery";
import { useAgentChat } from "./useAgentChat";
import { useVoiceCall, type VoiceCallEndReason, type VoiceCallTurn } from "./useVoiceCall";
import {
  DANGLING_CLAUSE_HOLD_MS,
  FILLER_GRACE_MS,
  STILL_WORKING_FILLER_MS,
  completedInstantActionLine,
  detectSpokenLanguage,
  isDanglingSpokenClause,
  isSpokenLanguage,
  onScreenLine,
  openedTargetLine,
  previewInstantActionLine,
  type SpokenLanguage,
} from "../../services/voice/voiceLines";
import { VoicePill, type VoiceCallStatus } from "./VoicePill";
import { VoiceCallSettings } from "./VoiceCallSettings";
import { VoiceCallSetupCard } from "./VoiceCallSetupCard";
import { useVoiceModelDownload } from "./useVoiceModelDownload";
import { useReadAloud } from "./useReadAloud";
import { useAnswerNudge } from "./useAnswerNudge";
import { AgentPill } from "./AgentPill";
import { AgentComposer } from "./AgentComposer";
import { AgentModal, type AgentModalGlow } from "./AgentModal";
import { type InsertAction, AgentMessageList } from "./AgentMessages";
import { ToolCallCard } from "../chat/ChatMessage";
import { CallCardContext } from "../chat/callCardContext";
import { SkillChip } from "../chat/SkillChip";
import { AttachedScreenChip, AttachedScreenLightbox, SelectedContextBlock } from "./AgentContext";

// How long a spoken request waits for the press-time selection and screenshot.
const PRESS_CAPTURE_WAIT_MS = 3000;
// How long a new step may take to show the card it asks with.
const STEP_SETTLE_MS = 300;
const NOTICE_MS = 5000;
// How long a call's transcript takes to grow out of its pill or shrink back into it
// (agent-window.css's call-panel rules).
const CALL_PANEL_MS = 150;
// A call's pill growing out of the agent pill it replaces (agent-window.css's voice-pill-enter),
// from that pill's place: the call's 13 px lift, less half the 2 px the agent pill is taller.
const CALL_ENTER_MS = 260;
const CALL_ENTER_DROP_PX = 12;
// What the agent pill says once a call ends on its own.
const CALL_END_NOTICES: Record<VoiceCallEndReason, string> = {
  meeting: "agentWindow.call.notices.endedForMeeting",
  worker: "agentWindow.call.notices.workerStopped",
  idle: "agentWindow.call.notices.endedIdle",
  "mic-lost": "agentWindow.call.notices.micLost",
};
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
  /** An optional insertion target from the original press. */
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

const questionStep = (key: string): number | undefined =>
  useAgentInteractionStore.getState().entries[key]?.step;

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

function instantOutcome(instant: Extract<InstantEvaluateResult, { matched: true }>) {
  if (instant.executed) return "executed";
  if (
    instant.executionReason === "preview" &&
    (instant.action.kind !== "open" || instant.resolvedTarget)
  ) {
    return "preview";
  }
  return null;
}

const releaseCapture = (sessionId: string | null | undefined) => {
  if (sessionId) void window.electronAPI?.cancelSelectionEdit?.(sessionId).catch(() => {});
};

type DeliveryTarget =
  | { status: "editable"; sessionId: string }
  | {
      status: "selected";
      sessionId: string;
      text: string;
    };

// A call refreshes the foreground app for Slack targeting on each turn.
// Keep the selection local until the transcript explicitly requests an edit.
async function captureCallTarget(probeEditable: boolean): Promise<DeliveryTarget | null> {
  const capture = await window.electronAPI
    ?.captureSelectedText?.(
      probeEditable
        ? { probeEditable: true, refreshTarget: true }
        : { probeEditable: false, refreshTarget: true, readSelection: false }
    )
    .catch(() => null);
  if (capture?.status !== "editable" && capture?.status !== "selected") return null;
  if (probeEditable) return capture;
  releaseCapture(capture.sessionId);
  return null;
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
  const desktopControlReleaseEnabled = isDesktopControlReleaseEnabled();
  const desktopControlAllowed = usePolicyStore(
    (policy) => desktopControlReleaseEnabled && isDesktopControlAllowed(policy)
  );
  const policyStatus = usePolicyStore((policy) => policy.status);
  const policyResolved =
    policyStatus === "idle" || policyStatus === "managed" || policyStatus === "unmanaged";
  // An i18n key explaining why the assistant can't run, shown in the modal.
  const [refusal, setRefusal] = useState<string | null>(null);
  // Allowed again (an organization turned it back on): the chat shows once more.
  useEffect(() => {
    if (agentAllowed) setRefusal(null);
  }, [agentAllowed]);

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
  const { mode, scopedApp, hydrated } = useDesktopModeStore();
  const geminiAllowed = usePolicyStore((policy) => {
    const gemini = { mode: "providers", provider: "gemini" } as const;
    return (
      !policy.localOnly &&
      (policy.status === "managed" || policy.status === "unmanaged") &&
      isLlmSelectionAllowed(policy, gemini) &&
      isTranscriptionSelectionAllowed(policy, gemini)
    );
  });
  const geminiConfigured = useSettingsStore((settings) => {
    if (
      !settings.voiceAgentScreenContext ||
      !settings.geminiApiKey?.trim() ||
      settings.useDictationAgentVisionModel ||
      !settings.useDictationAgent ||
      settings.dictationAgentMode !== "providers" ||
      settings.dictationAgentProvider !== "gemini"
    )
      return false;
    const { config } = resolveChatStreamingInference(settings, {
      inferenceScope: "dictationAgent",
    });
    return (
      config.scope === "dictationAgent" &&
      config.mode === "providers" &&
      config.provider === "gemini"
    );
  });
  const liveEligible =
    canSelectRegion &&
    desktopControlAllowed &&
    geminiAllowed &&
    geminiConfigured &&
    hydrated &&
    mode !== "assist" &&
    Boolean(window.electronAPI?.desktopAgent?.startLiveSession);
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

  // Revoking desktop control policy mid-session immediately resets mode, approvals, and overlays.
  useEffect(() => {
    if (!desktopControlReleaseEnabled || !policyResolved || desktopControlAllowed) return;
    clearDesktopApprovals();
    void window.electronAPI?.desktopAgent?.clearGuide?.().catch(() => {});
    if (useDesktopModeStore.getState().mode !== "assist") {
      void setDesktopControlMode("assist", null);
    }
  }, [desktopControlAllowed, desktopControlReleaseEnabled, policyResolved]);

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
    settled: chatSettled,
    switchChat: openChat,
  } = chat;
  const [editingSelection, setEditingSelection] = useState(false);
  const busy = chatBusy || editingSelection;
  const conversationIdRef = useRef(conversationId);
  conversationIdRef.current = conversationId;
  const chatBusyRef = useRef(chatBusy);
  chatBusyRef.current = chatBusy;
  const editTargetRef = useRef<SelectionEditTarget | null>(null);
  const caretRef = useRef<{ press: number; sessionId: string } | null>(null);
  const caretDeliveryRef = useRef<{
    sessionId: string;
    automatic: boolean;
    showPendingAnswer?: () => void;
  } | null>(null);
  const [insertAction, setInsertAction] = useState<InsertAction | null>(null);
  const cancelCaretDelivery = useCallback(({ showPending = false } = {}): void => {
    const pending = caretDeliveryRef.current;
    const sessionIds = new Set([caretRef.current?.sessionId, pending?.sessionId]);
    setInsertAction(null);
    caretRef.current = null;
    caretDeliveryRef.current = null;
    if (showPending) pending?.showPendingAnswer?.();
    for (const sessionId of sessionIds) releaseCapture(sessionId);
  }, []);
  // Set once the surface exists, below: a pasted answer hides the window and keeps the chat.
  const hideKeepingChatRef = useRef<() => void>(() => {});
  const selectionEditRef = useRef<AbortController | null>(null);
  const screenGeneration = useRef(0);
  useEffect(
    () =>
      subscribeScreenRouteChange(() => {
        screenGeneration.current++;
        window.electronAPI?.invalidateScreenContext?.();
        const attachment = stateRef.current.attachment;
        if (attachment && !attachment.manual) {
          selectionEditRef.current?.abort();
          dispatch({ type: "setAttachment", attachment: null });
        }
      }),
    [dispatch]
  );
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
  const sendJoinedRef = useRef(chat.sendJoined);
  sendJoinedRef.current = chat.sendJoined;
  const recordInstantTurnRef = useRef(chat.recordInstantTurn);
  recordInstantTurnRef.current = chat.recordInstantTurn;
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
  // Any open secret card—including a parallel or restored card—pauses voice call transcription.
  const hasSecretCard = useMemo(
    () =>
      findPendingCards(shown, interactions, approvals, {
        includeRestored: true,
        skillApprovals,
        noteApprovals,
      }).some((card) => card.interaction === "apiKey"),
    [approvals, interactions, noteApprovals, shown, skillApprovals]
  );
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
  const sendingCard = useMemo(() => {
    for (const message of shown) {
      if (!message.isStreaming) continue;
      for (const call of message.toolCalls ?? []) {
        const entry = approvals[approvalKey(message.id, call.id)];
        if (
          entry?.state === "committing" &&
          (message.turn?.startedAt == null ||
            call.startedAt == null ||
            call.startedAt >= message.turn.startedAt)
        ) {
          return entry;
        }
      }
    }
    return null;
  }, [approvals, shown]);
  const standalone = state.layout === "standalone";
  const activeDesktopApproval = useDesktopApprovalStore((s) =>
    desktopControlReleaseEnabled && s.activeApprovalId
      ? (s.entries[s.activeApprovalId] ?? null)
      : null
  );
  const desktopApprovalPending =
    activeDesktopApproval !== null &&
    (activeDesktopApproval.state === "pending" || activeDesktopApproval.state === "confirming");
  const activeDesktopApprovalRef = useRef(activeDesktopApproval);
  activeDesktopApprovalRef.current = activeDesktopApproval;
  const cardSending = sendingCard !== null;
  const cardHolds = pendingCard !== null || cardSending || desktopApprovalPending;
  const offersStop =
    !cardSending &&
    !desktopApprovalPending &&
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
  // Measured before paint, so the window is sized for the card it opens to.
  useLayoutEffect(() => {
    const frame = cardFrameRef.current;
    if (!standalone || !frame) return;
    const measure = () => setCardHeight(Math.ceil(frame.getBoundingClientRect().height));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [standalone, pendingCard?.id, activeDesktopApproval?.approvalId]);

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
    ((state.input === "keyboard" && !state.call) ||
      Boolean(state.call?.settings) ||
      previewAttachmentOpen ||
      ((state.layout === "modal" || standalone) &&
        (cardClicked || awaitsTypedAnswer(messages) || activeDesktopApproval !== null)));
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
      if (activeDesktopApproval) {
        const approvalKey = `desktop:${activeDesktopApproval.approvalId}`;
        if (!shownCardsRef.current.has(approvalKey)) {
          shownCardsRef.current.add(approvalKey);
          const moves =
            stateRef.current.input === "keyboard" && stateRef.current.layout !== "modal";
          if (moves) moveOnItsOwn({ type: "showCard", asks: true });
          else dispatch({ type: "showCard", asks: true });
        }
        return;
      }
      if (standalone && !stateRef.current.call) dispatch({ type: "cardSettled" });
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
  }, [activeDesktopApproval, dispatch, moveOnItsOwn, pendingCard, standalone]);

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
  const cardWaits = pendingCard !== null || activeDesktopApproval !== null;
  useEffect(() => {
    if (cardWaits) cancelCaretDelivery();
  }, [cancelCaretDelivery, cardWaits]);
  useEffect(() => {
    if (replyId === null || expandedRepliesRef.current.has(replyId)) return;
    if (!replyShows && !replyWorks) return;
    // Calls keep controls and cards in the pill. An ordinary spoken answer
    // also opens the transcript, without taking the keyboard from the user.
    if (stateRef.current.call && (!replyShows || cardWaits)) return;
    if (
      caretDeliveryRef.current?.automatic &&
      (chatBusy || (stateRef.current.call && !latest?.error))
    )
      return;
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
  }, [cardWaits, chatBusy, dispatch, latest?.error, replyId, replyShows, replyWorks]);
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

  // Both voice paths bind the reply to the original capture. Only an explicit
  // placement or selection edit holds the panel closed while delivery runs.
  const responseDelivery = useCallback(
    (
      target: DeliveryTarget | null,
      intent: AssistantIntent,
      call?: Pick<VoiceCallTurn, "heard" | "isCurrent">
    ): Pick<SendToAIOptions, "plainTextResponse" | "onComplete" | "onSettled"> => {
      if (!target) return {};
      const { sessionId } = target;
      const automatic = target.status === "selected" ? intent === "edit" : intent === "insert";
      const delivery: {
        sessionId: string;
        automatic: boolean;
        showPendingAnswer?: () => void;
      } = { sessionId, automatic };
      caretDeliveryRef.current = delivery;
      const press = pressRef.current;
      const current = () => caretDeliveryRef.current === delivery && press === pressRef.current;
      let completed = false;
      let started = false;
      return {
        ...(automatic ? { plainTextResponse: true } : {}),
        onComplete: ({ assistantId, content, onlyRead }) => {
          completed = true;
          if (!current()) return;
          const showAnswer = () => {
            delivery.showPendingAnswer = undefined;
            if (call && !expandedRepliesRef.current.has(assistantId)) {
              expandedRepliesRef.current.add(assistantId);
              dispatch({ type: "expand" });
            }
          };
          if (
            !onlyRead ||
            !content.trim() ||
            (call && !call.isCurrent()) ||
            !getSettings().autoPasteEnabled
          ) {
            cancelCaretDelivery();
            showAnswer();
            return;
          }
          const insert = async () => {
            if (started || !current()) return;
            if (!getSettings().autoPasteEnabled) {
              cancelCaretDelivery();
              showAnswer();
              return;
            }
            started = true;
            if (!automatic) {
              // Sync renderer focus state with main's forced focus release on manual Insert
              // so Windows/Linux never desync surfaceFocus from agentWindow.keyboardFocus.
              setCardClicked(false);
              setMovedAway(true);
              setInsertAction((prev) =>
                prev?.assistantId === assistantId ? { ...prev, inserting: true } : prev
              );
            }
            const text = markdownToPlainText(content) || content;
            const api = window.electronAPI;
            const result = await (
              target.status === "selected"
                ? api?.replaceSelectedText?.(sessionId, text, {
                    restoreClipboard: true,
                    allowClipboardFallback: false,
                  })
                : automatic
                  ? api?.pasteAtCapturedTarget?.(sessionId, text)
                  : api?.pasteAtCapturedTarget?.(sessionId, text, { manual: true })
            )?.catch(() => null);
            if (!current()) return;
            if (!result?.success) {
              if (!automatic && target.status === "editable" && result?.code === "modifiers_held") {
                started = false;
                setInsertAction({ assistantId, insert });
                return;
              }
              delivery.showPendingAnswer = undefined;
              caretDeliveryRef.current = null;
              releaseCapture(sessionId);
              setInsertAction({ assistantId });
              showAnswer();
              return;
            }
            delivery.showPendingAnswer = undefined;
            caretDeliveryRef.current = null;
            setInsertAction(null);
            if (result.unconfirmed) {
              // Chromium typedBrowsers use Unicode CGEvent typing for single-line text,
              // which cannot report PASTE_NOT_READ on a blank page — keep the reply
              // visible in the panel instead of auto-hiding it.
              if (automatic) {
                if (call) {
                  showAnswer();
                } else {
                  expandedRepliesRef.current.add(assistantId);
                  if (stateRef.current.layout !== "modal") dispatch({ type: "expand" });
                }
              }
              return;
            }
            if (automatic && call && /^\s*subject:/im.test(text)) {
              showAnswer();
              return;
            }
            expandedRepliesRef.current.add(assistantId);
            if (automatic && !call) hideKeepingChatRef.current();
          };
          if (!automatic) {
            setInsertAction({ assistantId, insert });
            return;
          }
          if (!call) return insert();
          delivery.showPendingAnswer = showAnswer;
          // Do not block speech completion on its own playback.
          void call.heard.then((played) => {
            if (!current()) return;
            if (played && call.isCurrent()) void insert();
            else {
              cancelCaretDelivery();
              showAnswer();
            }
          });
        },
        onSettled: () => {
          if (completed || !current()) return;
          cancelCaretDelivery();
          if (call && automatic && stateRef.current.layout !== "modal") {
            dispatch({ type: "expand" });
          }
        },
      };
    },
    [cancelCaretDelivery, dispatch]
  );

  const instantStopped = useCallback(
    (instant: InstantEvaluateResult | null) => {
      if (!instant?.matched) return false;
      if (instant.executionReason?.startsWith("text_inserted_")) {
        dispatch({ type: "notice", notice: "agentWindow.desktopTextInserted" });
        return true;
      }
      return instant.executionReason === "aborted";
    },
    [dispatch]
  );

  const submit = useCallback(
    (text: string, typed: boolean, extras?: RequestExtras) => {
      if (refuseIfRestricted()) {
        releaseCapture(extras?.caretSessionId);
        return;
      }
      cancelCaretDelivery();
      pressRef.current += 1;
      pressCaptureRef.current = null;
      const current = stateRef.current;
      const selectedContext = extras ? extras.selectedContext : current.selectedContext;
      const attachment = currentAgentAttachment(extras ? extras.attachment : current.attachment);
      // A wake-word command can arrive while a reply runs; it waits rather
      // than being lost or cutting the reply off. A question waiting
      // meanwhile is answered on its card, never with the command, as with
      // a message written before the question came.
      if (busyRef.current) {
        releaseCapture(extras?.caretSessionId);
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
      if (!extras?.continues) {
        window.electronAPI?.agentWindowRequestStarted?.();
        if (isDesktopControlReleaseEnabled()) {
          void window.electronAPI?.desktopAgent?.resetKillswitch?.().catch(() => {});
        }
      }
      stopReading();
      openedByTakeRef.current = false;
      const press = pressRef.current;
      const conversation = conversationIdRef.current;
      const isCurrent = () =>
        press === pressRef.current && conversation === conversationIdRef.current;
      const restoreUnsent = () => {
        if (!isCurrent()) return;
        cancelCaretDelivery();
        busyRef.current = false;
        const latest = stateRef.current;
        if (latest.draft === (typed ? "" : current.draft)) {
          dispatch({
            type: "held",
            text,
            context: latest.selectedContext ?? selectedContext ?? null,
            attachment: currentAgentAttachment(latest.attachment ?? attachment),
          });
        }
        dispatch({ type: "notice", notice: "chat.sendNotStarted" });
      };
      // Explicit screenshot Q&A must stay in the assistant rather than pasting
      // into a background field captured before the prompt was spoken.
      if (!typed) setCardClicked(false);
      const intent = assistantIntent(text);
      const literalTyping = isLiteralTypingRequest(text);
      const caretSessionId =
        attachment?.manual || selectedContext || !getSettings().autoPasteEnabled
          ? undefined
          : extras?.caretSessionId;
      if (!caretSessionId) releaseCapture(extras?.caretSessionId);
      const deliveryIntent: AssistantIntent =
        caretSessionId && intent === "other" && literalTyping ? "insert" : intent;
      void (async () => {
        if (
          !typed &&
          !selectedContext &&
          !attachment &&
          deliveryIntent === "other" &&
          !extras?.continues
        ) {
          if (!isDesktopControlReleaseEnabled()) {
            if (isVoiceStopCommand(text)) {
              if (chatBusyRef.current) cancelTurn();
              releaseCapture(caretSessionId);
              cancelCaretDelivery();
              busyRef.current = chatBusyRef.current;
              return true;
            }
          } else if (window.electronAPI?.desktopAgent?.evaluateInstant) {
            const modeState = useDesktopModeStore.getState();
            const instant = await window.electronAPI.desktopAgent
              .evaluateInstant({
                text,
                mode: modeState.mode,
                modeRevision: modeState.modeRevision,
                scopedApp: modeState.scopedApp,
              })
              .catch(() => null);
            if (!isCurrent()) {
              releaseCapture(caretSessionId);
              return true;
            }
            if (
              (modeState !== useDesktopModeStore.getState() && !instant?.isStop) ||
              instantStopped(instant)
            ) {
              releaseCapture(caretSessionId);
              busyRef.current = chatBusyRef.current;
              return true;
            }
            if (instant?.isStop) {
              void window.electronAPI.desktopAgent
                .abortExecution?.({ reason: "voice_stop" })
                .catch(() => {});
              clearDesktopApprovals();
              if (chatBusyRef.current) cancelTurn();
              releaseCapture(caretSessionId);
              cancelCaretDelivery();
              busyRef.current = chatBusyRef.current;
              return true;
            }
            if (instant?.matched) {
              const suppressCompactExpand = {
                onAssistantId: (assistantId: string) => {
                  if (stateRef.current.layout !== "modal") {
                    expandedRepliesRef.current.add(assistantId);
                  }
                },
              };
              if (instant.pendingApproval) {
                releaseCapture(caretSessionId);
                upsertDesktopApproval(instant.pendingApproval);
                dispatch({
                  type: "submitted",
                  typed,
                  draft: current.draft,
                  selectedContext: current.selectedContext,
                  attachment: current.attachment,
                });
                const saved = await recordInstantTurnRef.current(
                  text,
                  instant.pendingApproval.summary,
                  suppressCompactExpand
                );
                busyRef.current = chatBusyRef.current;
                return saved;
              }
              const outcome = instantOutcome(instant);
              if (outcome) {
                releaseCapture(caretSessionId);
                const replyText =
                  outcome === "preview"
                    ? t("agentWindow.previewInstantAction")
                    : instant.action.kind === "open"
                      ? t("agentWindow.openedTarget", {
                          target: instant.resolvedTarget?.displayName || instant.action.target,
                        })
                      : t("agentWindow.completedInstantAction");
                dispatch({
                  type: "submitted",
                  typed,
                  draft: current.draft,
                  selectedContext: current.selectedContext,
                  attachment: current.attachment,
                });
                const saved = await recordInstantTurnRef.current(
                  text,
                  replyText,
                  suppressCompactExpand
                );
                busyRef.current = chatBusyRef.current;
                return saved;
              }
              if (instant.blockedReason) {
                releaseCapture(caretSessionId);
                busyRef.current = chatBusyRef.current;
                return true;
              }
            }
          }
        }
        dispatch({
          type: "submitted",
          typed,
          draft: current.draft,
          preserveDraft: Boolean(extras?.continues),
          selectedContext: current.selectedContext,
          attachment: current.attachment,
        });
        return sendRef.current(text, {
          ...(selectedContext ? { selectedContext } : {}),
          ...(attachment ? { attachment } : {}),
          ...(caretSessionId && literalTyping ? { suppressDesktopActions: true } : {}),
          ...responseDelivery(
            caretSessionId ? { status: "editable", sessionId: caretSessionId } : null,
            deliveryIntent
          ),
        });
      })().then((sent) => {
        if (!sent) restoreUnsent();
      }, restoreUnsent);
    },
    [
      cancelCaretDelivery,
      cancelTurn,
      responseDelivery,
      dispatch,
      instantStopped,
      refuseIfRestricted,
      stopReading,
      t,
    ]
  );

  const handleTranscript = useCallback(
    async (text: string, intent: AgentVoiceIntent) => {
      // One take at a time: a transcript is the latest take's.
      const take = takeRef.current;
      const dropped = () => take <= droppedTakeRef.current;
      if (dropped()) return;
      if (intent === "draft") {
        cancelCaretDelivery();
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
        attachment: currentAgentAttachment(stateRef.current.attachment),
      };
      // As with the wake word, another app's selection goes to the chat while
      // the Voice Assistant can't edit it.
      if (
        !target ||
        (target.kind === "external" &&
          (!canEditHighlightedSelection(text) ||
            extras.attachment?.manual ||
            extras.selectedContext?.text !== target.text ||
            !resolveDictationAgentInference(getSettings(), {
              isCloudAgent: isCloudDictationAgentMode(),
            }).reachable))
      ) {
        if (target?.kind === "external") releaseCapture(target.sessionId);
        submit(text, false, caret ? { ...extras, caretSessionId: caret.sessionId } : extras);
        return;
      }
      const controller = new AbortController();
      const cancelReplacement = () => {
        if (target.kind === "external") releaseCapture(target.sessionId);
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
          cancelReplacement();
          if (selectionEditRef.current === controller) {
            selectionEditRef.current = null;
            setEditingSelection(false);
          }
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
        cancelReplacement();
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
    [cancelCaretDelivery, dispatch, submit]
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
  const { cancel: cancelTake } = voice;
  // While a turn runs, Mic only answers the card it waits on.
  const micBlocked = (busy && (!replyCard || editingSelection)) || transcribing;

  // Only the utterance whose speech-start read the target may consume it.
  const callCaretRef = useRef<Promise<DeliveryTarget | null> | null>(null);
  // The question card a call's words were spoken to, read when the speech began.
  // "none" means speech began before any question card was shown; null means no speech-start seen.
  const callQuestionRef = useRef<
    { key: string; step: number | undefined; overQuestion: boolean } | "none" | null
  >(null);
  // Latest spoken turn ID that actually passed the dangling-clause hold and dispatched.
  const dispatchedCallTurnIdRef = useRef<string | null>(null);
  const releaseCallCaret = useCallback(() => {
    void callCaretRef.current?.then((target) => releaseCapture(target?.sessionId));
    callCaretRef.current = null;
  }, []);
  useEffect(() => releaseCallCaret, [releaseCallCaret]);

  const harnessNotes = useRef<VoiceHarnessNotes | undefined>(undefined);

  // A spoken turn of a call: sent into the chat on screen with what the next
  // request carries, and answered for speech. A turn still running (talked
  // over, or left from typing) stops first: one stream runs per window.
  const sendSpokenTurn = useCallback(
    async ({
      id,
      replacesTurnId,
      isDangling,
      speakingAgain,
      text,
      speech,
      replyLanguage,
      dryRunWrites,
      joinedRequest,
      isCurrent,
      heard,
      waitForSpeechIdle,
    }: VoiceCallTurn) => {
      if (refuseIfRestricted()) {
        releaseCallCaret();
        speech.onEnd("refused");
        return;
      }
      const interrupts = chatBusyRef.current;
      if (interrupts) cancelTurn();
      cancelCaretDelivery();
      // A late transcript can still refresh Slack context. A fresh probe at
      // this point cannot establish where the request began.
      const caretRead =
        speakingAgain || dryRunWrites ? null : (callCaretRef.current ?? captureCallTarget(false));
      if (!speakingAgain) callCaretRef.current = null;
      const [capture] = await Promise.all([caretRead, chatSettled()]);
      const caretSessionId = capture?.sessionId;
      let current = stateRef.current;
      // Dropped while the old turn stopped (a stop word, another request, New chat): never sent.
      if (!isCurrent() || !current.call || current.call.stopped) {
        releaseCapture(caretSessionId);
        speech.onEnd("stopped");
        return;
      }
      const effectiveRequest = joinedRequest ?? text;
      const uiBaseForHint = i18n.language.split("-")[0];
      const shouldHoldDangling =
        !dryRunWrites &&
        (isDangling ??
          isDanglingSpokenClause(
            effectiveRequest,
            replyLanguage
              ? { language: replyLanguage, fixedLanguage: true }
              : {
                  language: isSpokenLanguage(uiBaseForHint)
                    ? (uiBaseForHint as SpokenLanguage)
                    : null,
                }
          ));
      if (shouldHoldDangling) {
        await new Promise<void>((resolve) => setTimeout(resolve, DANGLING_CLAUSE_HOLD_MS));
        await waitForSpeechIdle?.();
        current = stateRef.current;
        if (!isCurrent() || !current.call || current.call.stopped) {
          releaseCapture(caretSessionId);
          speech.onEnd("stopped");
          return;
        }
      }
      // When the prior half exited during the 280 ms hold above without dispatching,
      // this continuation is the turn's first dispatch (not an in-place rewrite of an older message).
      const replacesDispatchedTurn = Boolean(
        joinedRequest && (!replacesTurnId || dispatchedCallTurnIdRef.current === replacesTurnId)
      );
      if (id) dispatchedCallTurnIdRef.current = id;
      const activeJoinedRequest = replacesDispatchedTurn ? joinedRequest : null;
      const turnText = replacesDispatchedTurn ? text : effectiveRequest;
      const intent = assistantIntent(effectiveRequest);
      const attachment = currentAgentAttachment(current.attachment);
      // A continuation may have started over a different field. Never transfer
      // permission to write from its first half to a newly captured target.
      const target =
        !dryRunWrites &&
        !joinedRequest &&
        !current.selectedContext &&
        !attachment?.manual &&
        getSettings().autoPasteEnabled &&
        (capture?.status === "editable" || intent === "edit")
          ? capture
          : null;
      // Main points this request's Slack posts at the window it was spoken over.
      window.electronAPI?.agentWindowRequestStarted?.();
      if (!activeJoinedRequest && isDesktopControlReleaseEnabled()) {
        void window.electronAPI?.desktopAgent?.resetKillswitch?.().catch(() => {});
      }

      const literalTyping = isLiteralTypingRequest(turnText);
      const deliveryIntent: AssistantIntent =
        target?.status === "editable" && intent === "other" && literalTyping ? "insert" : intent;
      if (!current.selectedContext && !activeJoinedRequest) {
        if (!isDesktopControlReleaseEnabled()) {
          if (isVoiceStopCommand(turnText)) {
            if (chatBusyRef.current) cancelTurn();
            releaseCapture(caretSessionId);
            speech.onEnd("stopped");
            return;
          }
        } else if (
          // Keep unrelated instant commands (including Stop) working over a
          // field. Literal typing must use the captured target too.
          !speakingAgain &&
          deliveryIntent === "other" &&
          !attachment?.manual &&
          window.electronAPI?.desktopAgent?.evaluateInstant
        ) {
          const modeState = useDesktopModeStore.getState();
          const instant = await window.electronAPI.desktopAgent
            .evaluateInstant({
              text: turnText,
              mode: dryRunWrites ? "preview" : modeState.mode,
              modeRevision: modeState.modeRevision,
              scopedApp: modeState.scopedApp,
            })
            .catch(() => null);
          const latest = stateRef.current;
          if (
            !isCurrent() ||
            !latest.call ||
            latest.call.stopped ||
            (modeState !== useDesktopModeStore.getState() && !instant?.isStop) ||
            instantStopped(instant)
          ) {
            releaseCapture(caretSessionId);
            speech.onEnd("stopped");
            return;
          }
          if (instant?.isStop) {
            void window.electronAPI.desktopAgent
              .abortExecution?.({ reason: "voice_stop" })
              .catch(() => {});
            clearDesktopApprovals();
            if (chatBusyRef.current) cancelTurn();
            releaseCapture(caretSessionId);
            speech.onEnd("stopped");
            return;
          }
          if (instant?.matched) {
            const uiBase = i18n.language.split("-")[0];
            const spokenLang: SpokenLanguage =
              replyLanguage ??
              detectSpokenLanguage(turnText) ??
              (isSpokenLanguage(uiBase) ? uiBase : "en");

            if (instant.pendingApproval) {
              announcedCardRef.current = `desktop:${instant.pendingApproval.approvalId}`;
              upsertDesktopApproval(instant.pendingApproval);
              releaseCapture(caretSessionId);
              const spokenReply = onScreenLine(spokenLang, { awaitsApprove: true });
              dispatch({
                type: "submitted",
                typed: false,
                draft: current.draft,
                selectedContext: current.selectedContext,
                attachment: current.attachment,
              });
              const saved = await recordInstantTurnRef.current(turnText, spokenReply);
              if (!saved) {
                speech.onEnd(isCurrent() ? "refused" : "stopped");
                return;
              }
              speech.onText(spokenReply);
              speech.onEnd("complete");
              return;
            }

            const outcome = instantOutcome(instant);
            if (outcome) {
              releaseCapture(caretSessionId);
              const spokenReply =
                outcome === "preview"
                  ? previewInstantActionLine(spokenLang)
                  : instant.action.kind === "open"
                    ? openedTargetLine(
                        instant.resolvedTarget?.displayName || instant.action.target,
                        spokenLang
                      )
                    : completedInstantActionLine(spokenLang);
              dispatch({
                type: "submitted",
                typed: false,
                draft: current.draft,
                selectedContext: current.selectedContext,
                attachment: current.attachment,
              });
              const saved = await recordInstantTurnRef.current(turnText, spokenReply);
              if (!saved) {
                speech.onEnd(isCurrent() ? "refused" : "stopped");
                return;
              }
              if (outcome === "executed") {
                speech.onWriteRun?.(
                  instant.action.kind === "open" ? "open_desktop_target" : "desktop_action",
                  true
                );
              }
              speech.onText(spokenReply);
              speech.onEnd("complete");
              return;
            }

            if (instant.blockedReason) {
              releaseCapture(caretSessionId);
              speech.onEnd("refused");
              return;
            }
          }
        }
      }
      dispatch({
        type: "submitted",
        typed: false,
        draft: current.draft,
        selectedContext: current.selectedContext,
        attachment: current.attachment,
      });
      try {
        if (!target) releaseCapture(caretSessionId);
        const selectedContext =
          target?.status === "selected"
            ? { text: target.text, sourceMessageId: "", source: "external" as const }
            : current.selectedContext;
        const options: SendToAIOptions = {
          ...(selectedContext ? { selectedContext } : {}),
          attachment: attachment ?? undefined,
          ...(target && literalTyping ? { suppressDesktopActions: true } : {}),
          ...responseDelivery(target, deliveryIntent, { heard, isCurrent }),
          voice: {
            replyLanguage,
            speech,
            dryRunWrites,
            dryRunNotes: dryRunWrites ? harnessNotes.current : undefined,
            interrupts: interrupts && !activeJoinedRequest,
            isCurrent,
          },
        };
        // A request a pause cut short is answered whole, in place of its first half.
        const sent = await (activeJoinedRequest
          ? sendJoinedRef.current(activeJoinedRequest, options)
          : sendRef.current(turnText, options));
        // Never sent: the engine never heard of it, so it never ends it.
        if (!sent) {
          if (target && caretDeliveryRef.current?.sessionId === target.sessionId)
            cancelCaretDelivery();
          const stillCurrent = isCurrent();
          speech.onEnd(stillCurrent ? "refused" : "stopped");
          if (stillCurrent) dispatch({ type: "notice", notice: "chat.sendNotStarted" });
        }
      } catch {
        if (target && caretDeliveryRef.current?.sessionId === target.sessionId)
          cancelCaretDelivery();
        speech.onEnd("error");
      }
    },
    [
      cancelCaretDelivery,
      cancelTurn,
      chatSettled,
      releaseCallCaret,
      responseDelivery,
      dispatch,
      i18n.language,
      instantStopped,
      refuseIfRestricted,
    ]
  );

  const voiceCall = useVoiceCall({
    // Said while a question waits, the words answer it as the composer's do,
    // added to what is already picked or typed on the card.
    answersCard: (text, explicitStop) => {
      const card = pendingCardRef.current;
      if (!card) {
        const pendingDesktop = activeDesktopApprovalRef.current;
        if (
          pendingDesktop?.state === "pending" &&
          (explicitStop || spokenCardReply(text) === "no")
        ) {
          void cancelDesktopApproval(pendingDesktop.approvalId);
          return true;
        }
        return false;
      }
      if (card.interaction !== "questions") return false;
      const entry = useAgentInteractionStore.getState().entries[card.key];
      if (entry?.state !== "pending" || entry.payload.kind !== "questions") return false;
      const spokenTo = callQuestionRef.current;
      // Only this first segment could overlap the read-out. Playback paused
      // when it began, even if the next answer started before it decoded.
      if (spokenTo && spokenTo !== "none" && spokenTo.overQuestion) {
        callQuestionRef.current = { ...spokenTo, overQuestion: false };
      }
      if (explicitStop) return true;
      // The card moved on while the user spoke (a pick on it, or another card in
      // its place): the words were for the one before, so the one on screen is asked again.
      // Words that started before any question card appeared belong to barge-in, not the new card.
      if (spokenTo === "none") return false;
      if (
        spokenTo &&
        (spokenTo.key !== card.key ||
          spokenTo.step !== entry.step ||
          (spokenTo.overQuestion &&
            ambiguousOverlappingAnswer(text, entry.payload.questions[entry.step])))
      ) {
        dispatch({ type: "notice", notice: "agentWindow.notices.answerAgain" });
        return true;
      }
      const applied = answerWithText(card.key, text, { append: true });
      if (!applied) return false;
      // Moved on by this answer, not by the user: words already on their way go to the next question.
      if (spokenTo)
        callQuestionRef.current = {
          key: card.key,
          step: questionStep(card.key),
          overQuestion: false,
        };
      return true;
    },
    onSpeechStart: (overQuestion) => {
      setCardClicked(false);
      cancelCaretDelivery({ showPending: true });
      const card = pendingCardRef.current;
      callQuestionRef.current =
        card?.interaction === "questions"
          ? { key: card.key, step: questionStep(card.key), overQuestion }
          : "none";
      releaseCallCaret();
      callCaretRef.current = captureCallTarget(getSettings().autoPasteEnabled);
    },
    onUserTurn: (turn) => void sendSpokenTurn(turn),
    onReplyDropped: (source) => {
      // A server interruption has already aborted the native turn in main.
      if (source !== "live_interruption" && isDesktopControlReleaseEnabled()) {
        void window.electronAPI?.desktopAgent
          ?.abortExecution?.({ reason: "voice_interrupted" })
          .catch(() => {});
      }
      cancelCaretDelivery();
      cancelTurn();
    },
    onEnded: (reason) => {
      cancelCaretDelivery();
      dispatch({ type: "endCall" });
      dispatch({ type: "notice", notice: CALL_END_NOTICES[reason] });
    },
    onTranscriptionFailed: () =>
      dispatch({ type: "notice", notice: "agentWindow.notices.transcriptionFailed" }),
    isBusy: () =>
      busyRef.current ||
      pendingCardRef.current !== null ||
      activeDesktopApprovalRef.current?.state === "pending" ||
      activeDesktopApprovalRef.current?.state === "confirming",
    fillerGraceMs: FILLER_GRACE_MS,
    stillWorkingMs: STILL_WORKING_FILLER_MS,
    isSilentTool: (name) => INTERACTION_TOOL_NAMES.has(name),
  });
  const voiceCallRef = useRef(voiceCall);
  voiceCallRef.current = voiceCall;
  const {
    session: callSession,
    end: endVoiceCall,
    stopReply: stopCallReply,
    setInputHeld: holdCallInput,
  } = voiceCall;
  const callActive = state.call !== null && !state.call.stopped;
  useEffect(() => {
    if (!callActive) releaseCallCaret();
  }, [callActive, releaseCallCaret]);

  const desktopWindowActive = state.visible || busy || callActive;
  useEffect(() => {
    if (!desktopControlReleaseEnabled) return;
    void window.electronAPI?.desktopAgent?.setWindowActive?.(desktopWindowActive).catch(() => {});
  }, [desktopControlReleaseEnabled, desktopWindowActive]);

  // A card asking for a key: nothing said meanwhile is transcribed.
  useEffect(() => {
    holdCallInput(hasSecretCard);
  }, [callSession, hasSecretCard, holdCallInput]);

  // A call says what the card its reply waits on asks: each question of a
  // stack aloud, as it comes up, and of any other card that it is on screen
  // (an answer card, to review and send there).
  const pendingEntry = pendingCard ? interactions[pendingCard.key] : undefined;
  const pendingQuestion =
    pendingEntry?.payload.kind === "questions"
      ? pendingEntry.payload.questions[pendingEntry.step]
      : undefined;
  const cardAnnouncement = pendingCard
    ? `${pendingCard.id}:${pendingQuestion?.id ?? ""}`
    : desktopApprovalPending && activeDesktopApproval
      ? `desktop:${activeDesktopApproval.approvalId}`
      : null;
  const cardAwaitsSend = pendingCard?.interaction === null && pendingCard.key in approvals;
  const cardAwaitsApprove = Boolean(!pendingCard && desktopApprovalPending);
  const announcedCardRef = useRef<string | null>(null);
  const { announce: announceCard, stopQuestionSpeech } = voiceCall;
  useEffect(() => {
    if (!callActive) {
      announcedCardRef.current = null;
      return;
    }
    if (announcedCardRef.current === cardAnnouncement) return;
    stopQuestionSpeech?.();
    announcedCardRef.current = cardAnnouncement;
    if (!cardAnnouncement) return;
    announceCard({
      question: pendingQuestion,
      awaitsSend: cardAwaitsSend,
      awaitsApprove: cardAwaitsApprove,
    });
  }, [
    announceCard,
    callActive,
    cardAnnouncement,
    cardAwaitsApprove,
    cardAwaitsSend,
    pendingQuestion,
    stopQuestionSpeech,
  ]);

  // An answer card sent from the compact call stays above its pill through
  // Sending… and what came of it, as in the transcript, until the next turn
  // or card takes its place, or the call ends.
  const [sentCard, setSentCard] = useState<PendingCard | null>(null);
  useEffect(() => {
    if (!callActive) setSentCard(null);
    else if (pendingCard) setSentCard(pendingCard.interaction === null ? pendingCard : null);
  }, [callActive, pendingCard]);
  const sent =
    sentCard && messages.at(-1)?.id === sentCard.messageId ? approvals[sentCard.key] : undefined;
  // A failed send that offers Retry still waits on the user.
  const sendSettled =
    !sent?.awaitingRetry &&
    (sent?.state === "sent" || sent?.state === "failed" || sent?.state === "unknown");
  const callCard = pendingCard ?? (sent?.state === "committing" || sendSettled ? sentCard : null);
  // A card the user minimized the call's transcript over waits behind the
  // pill, which reads Waiting For Action until its cap brings the card back.
  const [hiddenCallCard, setHiddenCallCard] = useState<string | null>(null);
  // The call's transcript growing out of its pill after Expand, or shrinking back into it before Minimize.
  const [callPanel, setCallPanel] = useState<"entering" | "leaving" | null>(null);
  // The agent pill a call starts from: the call's pill grows out of its width and place.
  const agentPillRef = useRef<HTMLDivElement>(null);
  const [callEnter, setCallEnter] = useState<number | null>(null);
  const callPanelTimerRef = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(callPanelTimerRef.current), []);
  const desktopCardId = activeDesktopApproval
    ? `desktop:${activeDesktopApproval.approvalId}`
    : null;
  const activeCompactCardId = pendingCard?.id ?? desktopCardId ?? callCard?.id ?? null;
  const callCardHidden = activeCompactCardId !== null && activeCompactCardId === hiddenCallCard;

  // The compact call shows what is above its pill (its settings, why it
  // couldn't start, a card), sized before paint so the pill never jumps.
  const callFailed = voiceCall.failure !== null;
  useLayoutEffect(() => {
    const call = state.call;
    if (!call || call.stopped || state.layout === "modal") return;
    const standaloneWanted =
      call.settings ||
      callFailed ||
      ((callCard !== null || activeDesktopApproval !== null) && !callCardHidden);
    if (standaloneWanted !== (state.layout === "standalone")) {
      const action: AgentWindowAction = { type: "callCompact", standalone: standaloneWanted };
      // A card arriving while the user works in another app must not steal OS focus.
      if (standaloneWanted && !call.settings && !callFailed) moveOnItsOwn(action);
      else dispatch(action);
    }
  }, [
    activeDesktopApproval,
    callCard,
    callCardHidden,
    callFailed,
    dispatch,
    moveOnItsOwn,
    state.call,
    state.layout,
  ]);

  // Call on a take still listening drops what it heard: the call starts once
  // the take lets go of the microphone, reading the caret itself at each turn.
  // What the press read (another app's selection, a screenshot) stays for its first request.
  const [callAfterTake, setCallAfterTake] = useState(false);
  const offerLive =
    liveEligible &&
    !state.attachment?.manual &&
    !state.selectedContext &&
    !busy &&
    !pendingCard &&
    !desktopApprovalPending &&
    !listening &&
    !transcribing &&
    !callActive &&
    callSession === "off";
  const startCall = useCallback(
    async (live = false) => {
      if (live && !offerLive) return;
      if (refuseIfRestricted()) return;
      if (
        (stateRef.current.call && !stateRef.current.call.stopped) ||
        callSession !== "off" ||
        transcribing
      )
        return;
      openedByTakeRef.current = false;
      if (listening) {
        pressRef.current += 1;
        cancelCaretDelivery();
        if (!stateRef.current.selectedContext) {
          dispatch({ type: "setAttachment", attachment: null });
        }
        cancelTake();
        setCallAfterTake(true);
        return;
      }
      cancelCaretDelivery();
      stopReading();
      setCallEnter(agentPillRef.current?.getBoundingClientRect().width || null);
      dispatch({ type: "startCall" });
      // Only this explicit gesture can rearm desktop control after an emergency stop.
      if (live) void window.electronAPI?.desktopAgent?.resetKillswitch?.().catch(() => {});
      await voiceCall.start(live ? { liveMultimodal: { mode, scopedApp } } : undefined);
    },
    [
      offerLive,
      mode,
      scopedApp,
      callSession,
      cancelCaretDelivery,
      cancelTake,
      dispatch,
      listening,
      refuseIfRestricted,
      stopReading,
      transcribing,
      voiceCall,
    ]
  );
  useEffect(() => {
    if (!callAfterTake || listening || transcribing) return;
    setCallAfterTake(false);
    void startCall();
  }, [callAfterTake, listening, startCall, transcribing]);

  // Sent from a card saying no model hears the call's language, the user picked
  // another: the call starts again in it. Its settings close, so no later pick
  // lands while it starts, before its session can hear of it.
  useEffect(
    () =>
      useSettingsStore.subscribe((settings, previous) => {
        const current = stateRef.current;
        if (!current.visible || !current.call || current.call.stopped) return;
        const reason = voiceCallRef.current.failure?.reason;
        if (settings.voiceCallLanguage === previous.voiceCallLanguage) return;
        if (
          reason !== "language-model-missing" &&
          reason !== "auto-model-missing" &&
          reason !== "language-unsupported"
        )
          return;
        voiceCallRef.current.clearFailure();
        dispatch({ type: "callSettings", open: false });
        void voiceCallRef.current.start();
      }),
    [dispatch]
  );

  const retryCallRef = useRef(() => {});
  const voiceModelDownload = useVoiceModelDownload({ onReady: () => retryCallRef.current() });
  const { cancel: cancelVoiceModelDownload } = voiceModelDownload;

  const leaveCall = useCallback(() => {
    cancelVoiceModelDownload();
    voiceCallRef.current.clearFailure();
    dispatch({ type: "leaveCall" });
  }, [cancelVoiceModelDownload, dispatch]);

  // End stops the call, what it is saying, and the turn it is running; the chat stays.
  const endCall = useCallback(() => {
    cancelCaretDelivery();
    if (chatBusyRef.current) cancelTurn();
    cancelVoiceModelDownload();
    voiceCallRef.current.clearFailure();
    void endVoiceCall();
    dispatch({ type: "endCall" });
  }, [cancelCaretDelivery, cancelTurn, cancelVoiceModelDownload, dispatch, endVoiceCall]);

  // Consent is for one call with the selected mode, app scope and provider only.
  const liveRequest = voiceCall.liveRequest;
  useEffect(() => {
    if (
      liveRequest &&
      (!liveEligible ||
        hasSecretCard ||
        liveRequest.mode !== mode ||
        liveRequest.scopedApp !== scopedApp)
    ) {
      endCall();
    }
  }, [endCall, hasSecretCard, liveEligible, liveRequest, mode, scopedApp]);

  // The organization turned the assistant off mid-call: the call ends and says
  // why. A policy still loading (a refetch) leaves it running.
  useEffect(() => {
    if (callActive && policyResolved && !agentAllowed) {
      endCall();
      refuseIfRestricted();
    }
  }, [agentAllowed, callActive, endCall, policyResolved, refuseIfRestricted]);

  // A call Stopped in the transcript goes back to typing at the first key
  // typed, as at Back to typing on its pill; the key starts on the draft.
  const callStopped = state.layout === "modal" && Boolean(state.call?.stopped);
  useEffect(() => {
    if (!callStopped) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (
        event.key.length !== 1 ||
        event.metaKey ||
        (event.ctrlKey && !event.getModifierState("AltGraph")) ||
        event.defaultPrevented ||
        // A card's field keeps its keys, and Space still presses a focused button.
        target?.closest("input, textarea, [contenteditable]") ||
        (event.key === " " && target?.closest("button"))
      )
        return;
      event.preventDefault();
      dispatch({ type: "setDraft", draft: stateRef.current.draft + event.key });
      dispatch({ type: "leaveCall" });
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [callStopped, dispatch]);

  // The voice harness (OPENWHISPR_VOICE_HARNESS=1): a call with no mic, once the app settles.
  const { harnessAvailable } = voiceCall;
  const startHarnessRef = useRef(() => {});
  startHarnessRef.current = () => {
    harnessNotes.current = new Map();
    dispatch({ type: "show", layout: "pill", input: "voice" });
    dispatch({ type: "startCall" });
    void voiceCall.start({ harness: true });
  };
  useEffect(() => {
    if (!harnessAvailable) return undefined;
    const timer = setTimeout(() => startHarnessRef.current(), 4000);
    const done = window.electronAPI?.voiceConversation?.onHarnessDone(() => endCall());
    return () => {
      clearTimeout(timer);
      done?.();
    };
  }, [endCall, harnessAvailable]);

  // A notice in a call's cap gives way to its status after a while, busy or not.
  useEffect(() => {
    // Outside a call it waits for the turn to end, except one about a take, which a
    // take answering the waiting card raises while the turn still runs.
    const waitsForTurn = busy && !TAKE_NOTICES.has(state.notice ?? "");
    if (!state.notice || (!callActive && (listening || transcribing || waitsForTurn))) return;
    const timer = setTimeout(() => dispatch({ type: "notice", notice: null }), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [busy, callActive, dispatch, listening, state.notice, transcribing]);

  // A call shows its cards above its pill already.
  const nudge = useAnswerNudge({
    pendingKey: pendingCard?.id ?? null,
    compact: state.layout !== "modal",
    visible: state.visible,
    paused: listening || transcribing || state.call !== null,
    onOpen: () => moveOnItsOwn({ type: "expand" }),
  });
  const { cancel: cancelNudge } = nudge;

  // On macOS a call's pill keeps the transcript's window (agentWindowManager), which never
  // resizes between them; elsewhere the window grows to the transcript and shrinks to the pill.
  const callKeepsTranscriptWindow = getCachedPlatform() === "darwin";
  const inTranscriptWindow =
    callKeepsTranscriptWindow && state.call !== null && state.layout === "pill";
  const pillAttachmentHeight =
    state.layout === "pill" && !state.call && state.attachment?.manual && !selectingRegion ? 54 : 0;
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
    // The call's transcript is the typed modal, so only its compact layouts are sized as a call.
    call: state.call !== null && state.layout !== "modal",
    callKeepsTranscriptWindow,
    // Only the pill that reads "Waiting for answer", a notice, or the listening
    // pill with the screen-region button needs the wider window.
    wide:
      state.layout === "pill" &&
      !state.call &&
      (state.notice !== null ||
        (listening && canSelectRegion && !selectingRegion) ||
        ((pendingCard !== null || desktopApprovalPending) && !listening && !transcribing)),
  });
  // Main lets clicks through the empty part of a call's window (macOS): it hears whether
  // the pointer is over what the window shows, checked again once a new layout is on screen.
  usePointerOverContent(
    callKeepsTranscriptWindow && state.visible,
    `${state.layout}:${state.call !== null}:${surface.shown}`
  );

  // The call's pill grows in once the resized window shows it, and is done CALL_ENTER_MS later.
  useEffect(() => {
    if (callEnter === null) return undefined;
    if (!state.call || state.layout === "modal") {
      setCallEnter(null);
      return undefined;
    }
    if (!surface.shown) return undefined;
    const timer = window.setTimeout(() => setCallEnter(null), CALL_ENTER_MS);
    return () => window.clearTimeout(timer);
  }, [callEnter, state.call, state.layout, surface.shown]);

  // The animation is over once the window shows the layout it led to, or with the call.
  useEffect(() => {
    if (!callPanel) return undefined;
    if (!state.call || !state.visible) {
      setCallPanel(null);
      return undefined;
    }
    const arrived = callPanel === "entering" ? state.layout === "modal" : state.layout !== "modal";
    if (!surface.shown || !arrived) return undefined;
    // Held the animation's length, so the frame that shows the pill again still skips the content's fade-in.
    const timer = window.setTimeout(() => setCallPanel(null), CALL_PANEL_MS);
    return () => window.clearTimeout(timer);
  }, [callPanel, state.call, state.visible, state.layout, surface.shown]);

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
          } else if (capture?.status === "selected") {
            releaseCapture(capture.sessionId);
          } else if (capture?.status === "editable") {
            if (isCurrent() && !stateRef.current.attachment?.manual) {
              caretRef.current = { press, sessionId: capture.sessionId };
            } else {
              releaseCapture(capture.sessionId);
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
      const generation = screenGeneration.current;
      const route = agentScreenRoute();
      const screenshot =
        hasManualAttachment || !route.automatic
          ? Promise.resolve()
          : captureScreenNow(route.preuploadCloud ? { preuploadCloud: true } : undefined).then(
              (image) => {
                if (
                  !image ||
                  !isCurrent() ||
                  generation !== screenGeneration.current ||
                  stateRef.current.attachment?.manual
                )
                  return;
                const attachment = currentAgentAttachment({ ...image, screenRoute: route.key });
                if (attachment) dispatch({ type: "setAttachment", attachment });
              }
            );
      pressCaptureRef.current = Promise.all([selection, screenshot]);
    },
    [cancelCaretDelivery, dispatch]
  );

  const getVoicePhase = useCallback((): "idle" | "opening" | "recording" | "transcribing" => {
    if (typeof voice.getPhase === "function") return voice.getPhase();
    if (voice.opening) return "opening";
    return voice.status;
  }, [voice]);

  const startListening = useCallback(
    async ({ external = false } = {}) => {
      if (refuseIfRestricted()) return;
      const card = external ? null : selectedApprovalField();
      // While a turn runs, a take only edits a selected draft field or answers the waiting card.
      const replyTo = busy && !card ? replyCard : null;
      if ((busy && !card && !replyTo) || editingSelection || getVoicePhase() !== "idle") return;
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
        if (editTargetRef.current?.kind === "external") {
          releaseCapture(editTargetRef.current.sessionId);
        }
        editTargetRef.current = null;
        pressCaptureRef.current = null;
        cancelNudge();
      } else {
        capturePressContext(external, card);
      }
      const thisTake = ++takeRef.current;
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
      const outcome = await voice.start();
      if (outcome !== "started" && takeRef.current === thisTake) {
        pressRef.current += 1;
        pressCaptureRef.current = null;
        cancelCaretDelivery();
        if (editTargetRef.current?.kind === "external") {
          releaseCapture(editTargetRef.current.sessionId);
        }
        editTargetRef.current = null;
        if (!stateRef.current.attachment?.manual) {
          dispatch({ type: "setAttachment", attachment: null });
        }
        dispatch({ type: "setContext", context: null });
      }
      if (outcome === "refused") {
        dispatch({ type: "notice", notice: "agentWindow.notices.dictationActive" });
      }
    },
    [
      busy,
      cancelCaretDelivery,
      cancelNudge,
      capturePressContext,
      dispatch,
      editingSelection,
      getVoicePhase,
      refuseIfRestricted,
      replyCard,
      stopReading,
      voice,
    ]
  );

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
      setCallAfterTake(false);
      releaseCallCaret();
      selectionEditRef.current?.abort();
      selectionEditRef.current = null;
      if (editTargetRef.current?.kind === "external") {
        releaseCapture(editTargetRef.current.sessionId);
      }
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
    [cancelCaretDelivery, cancelTake, clearChatCapture, dispatch, releaseCallCaret]
  );
  const stopRequest = useCallback(() => {
    // An answer stopped on its way to the caret stays in the pill.
    if (caretDeliveryRef.current?.automatic && replyId) expandedRepliesRef.current.add(replyId);
    cancelCaretDelivery();
    if (selectionEditRef.current) dropTake({ clearChat: false });
    else cancelTurn();
  }, [cancelCaretDelivery, cancelTurn, dropTake, replyId]);
  useEffect(() => {
    const reset = (): void => {
      dropTake();
      stopReading();
      cancelVoiceModelDownload();
      void endVoiceCall();
      dispatch({ type: "endCall" });
      dispatch({ type: "setDraft", draft: "" });
    };
    // A take, call, or draft begun on the agent's managed route never goes to another provider.
    const offRoute = subscribeInferenceRouteChange(reset, "dictationAgent");
    const offAuth = subscribeAuthBoundary(reset);
    return () => {
      offRoute();
      offAuth();
    };
  }, [cancelVoiceModelDownload, dispatch, dropTake, endVoiceCall, stopReading]);
  // Bumped when the user opens another chat, so the list starts again at the
  // newest message instead of wherever the previous chat was scrolled.
  const [openedChat, setOpenedChat] = useState(0);

  // A call goes on in the chat opened next; what it was saying belonged to this one.
  const newChat = useCallback(() => {
    stopReading();
    dropTake();
    stopCallReply();
    setOpenedChat((count) => count + 1);
    startNewChat();
  }, [dropTake, startNewChat, stopCallReply, stopReading]);

  const { hide: hideSurface } = surface;
  hideKeepingChatRef.current = () => {
    void hideSurface();
    dispatch({ type: "hide" });
  };
  // A close starts a new chat (the old one stays in the list); Minimize keeps
  // the chat. It starts before the hide, so a command that reaches the window
  // meanwhile goes to the new chat, though the window still ends hidden.
  const close = useCallback(async () => {
    clearDesktopApprovals();
    if (isDesktopControlReleaseEnabled()) {
      void window.electronAPI?.desktopAgent?.clearGuide?.().catch(() => {});
      void window.electronAPI?.desktopAgent
        ?.abortExecution?.({ reason: "window_closed" })
        .catch(() => {});
    }
    cancelVoiceModelDownload();
    void endVoiceCall();
    newChat();
    pressRef.current += 1;
    openedByTakeRef.current = false;
    setRefusal(null);
    await hideSurface();
    dispatch({ type: "hide" });
  }, [cancelVoiceModelDownload, dispatch, endVoiceCall, hideSurface, newChat]);

  // A call already listens: a press or Ask assistant only brings it back into view.
  // A call Stopped in the transcript, or one that couldn't start (its setup card),
  // is left first, so the take or typing shows.
  const showActiveCall = useCallback(() => {
    const call = stateRef.current.call;
    if (!call) return false;
    if (!call.stopped && !voiceCallRef.current.failure) return true;
    cancelVoiceModelDownload();
    voiceCallRef.current.clearFailure();
    dispatch({ type: "leaveCall" });
    return false;
  }, [cancelVoiceModelDownload, dispatch]);

  const triggerHotkeyTake = useCallback(
    ({ external, toggleOff }: { external: boolean; toggleOff: boolean }) => {
      if (refuseIfRestricted()) return;
      setRefusal(null);
      if (showActiveCall()) return;
      const current = stateRef.current;
      const phase = getVoicePhase();
      if (phase === "opening" || phase === "recording") {
        if (toggleOff) voice.stop("submit");
        return;
      }
      // A reply is running: show it, but don't listen over it, unless the take
      // answers the card it waits on or edits a selected draft field.
      if (busy && (editingSelection || (!replyCard && (external || !selectedApprovalField())))) {
        if (!current.visible) dispatch({ type: "show", layout: "modal", input: "voice" });
        return;
      }
      // The last take is about to be sent; main showed the window for nothing.
      if (phase === "transcribing") {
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
      getVoicePhase,
      refuseIfRestricted,
      replyCard,
      showActiveCall,
      startListening,
      voice,
    ]
  );

  const handleHotkey = useCallback(
    ({ external }: { external: boolean }) => {
      triggerHotkeyTake({ external, toggleOff: true });
    },
    [triggerHotkeyTake]
  );

  const handleEscape = useCallback(() => {
    if (isDesktopControlReleaseEnabled()) {
      void window.electronAPI?.desktopAgent?.reportEscape?.().catch(() => {});
    }
    // While the screen-region overlay is open, Esc belongs to the overlay and
    // must not cancel an active voice take via the global cancel hotkey.
    if (selectingRegionRef.current) return;
    if (previewAttachmentOpenRef.current) {
      setPreviewAttachmentOpen(false);
      return;
    }
    const call = stateRef.current.call;
    if (call && !call.stopped) {
      if (call.settings) {
        dispatch({ type: "callSettings", open: false });
      } else if (voiceCallRef.current.failure) {
        leaveCall();
      } else if (cardSending) {
        // As the white Stop does: only what is being said; the send and its outcome go on.
        voiceCallRef.current.stopSpeech();
      } else if (voiceCallRef.current.speaking || busy) {
        // Esc stops the reply first, spoken or still being worked on; the next one ends the call.
        stopCallReply();
        if (chatBusyRef.current) cancelTurn();
      } else {
        endCall();
      }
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
  }, [
    busy,
    cancelTurn,
    cardSending,
    close,
    dispatch,
    dropTake,
    endCall,
    leaveCall,
    listening,
    stopCallReply,
    stopRequest,
    transcribing,
  ]);

  const handleEmergencyStop = useCallback(() => {
    const desktopEngaged =
      useDesktopModeStore.getState().mode !== "assist" || activeDesktopApprovalRef.current !== null;
    clearDesktopApprovals();
    void window.electronAPI?.desktopAgent?.clearGuide?.().catch(() => {});
    if (!desktopEngaged) return;
    if (voiceCallRef.current.liveRequest) {
      endCall();
      return;
    }
    stopCallReply();
    if (chatBusyRef.current) cancelTurn();
    if (selectionEditRef.current || listening || transcribing) dropTake();
    cancelCaretDelivery();
  }, [cancelCaretDelivery, cancelTurn, dropTake, endCall, listening, stopCallReply, transcribing]);

  const handleHumanTakeover = useCallback(() => {
    stopCallReply();
    if (chatBusyRef.current) cancelTurn();
    cancelCaretDelivery();
    dispatch({ type: "notice", notice: "agentWindow.desktopPausedForUser" });
  }, [cancelCaretDelivery, cancelTurn, dispatch, stopCallReply]);

  const cancelOpeningOrActiveTake = useCallback(() => {
    dropTake({ clearChat: false });
    if (openedByTakeRef.current && stateRef.current.layout === "pill") void close();
  }, [close, dropTake]);

  const handlePushStart = useCallback(
    ({ external = true }: { external?: boolean } = {}) => {
      triggerHotkeyTake({ external, toggleOff: false });
    },
    [triggerHotkeyTake]
  );

  const handlePushStop = useCallback(() => {
    const phase = getVoicePhase();
    if (phase === "opening") {
      cancelOpeningOrActiveTake();
      return;
    }
    if (phase === "recording") {
      voice.stop("submit");
    }
  }, [cancelOpeningOrActiveTake, getVoicePhase, voice]);

  const handlePushCancelPreparation = useCallback(() => {
    if (getVoicePhase() === "opening") {
      cancelOpeningOrActiveTake();
    }
  }, [cancelOpeningOrActiveTake, getVoicePhase]);

  const handlePushCancel = useCallback(() => {
    const phase = getVoicePhase();
    if (phase === "opening" || phase === "recording") {
      cancelOpeningOrActiveTake();
    }
  }, [cancelOpeningOrActiveTake, getVoicePhase]);

  // Main's messages, read through a ref so each listener is registered once.
  const handlersRef = useRef({
    hotkey: handleHotkey,
    pushStart: handlePushStart,
    pushStop: handlePushStop,
    pushCancelPreparation: handlePushCancelPreparation,
    pushCancel: handlePushCancel,
    escape: handleEscape,
    emergencyStop: handleEmergencyStop,
    humanTakeover: handleHumanTakeover,
    open: (_layout: AgentWindowLayout) => {},
    command: (_command: AgentWindowCommand) => {},
    dismiss: () => {},
  });
  handlersRef.current = {
    hotkey: handleHotkey,
    pushStart: handlePushStart,
    pushStop: handlePushStop,
    pushCancelPreparation: handlePushCancelPreparation,
    pushCancel: handlePushCancel,
    escape: handleEscape,
    emergencyStop: handleEmergencyStop,
    humanTakeover: handleHumanTakeover,
    open: (layout) => {
      if (refuseIfRestricted()) return;
      setRefusal(null);
      if (showActiveCall()) return;
      setCallAfterTake(false);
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
      // A call can't be running (it holds the mic): one stopped or that couldn't start is left.
      showActiveCall();
      if (!stateRef.current.visible) dispatch({ type: "show", layout: "pill", input: "voice" });
      submit(command.text, false, {
        selectedContext: command.selectedContext
          ? { text: command.selectedContext.text, sourceMessageId: "", source: "external" }
          : null,
        attachment: command.attachment,
      });
    },
    dismiss: () => {
      clearDesktopApprovals();
      if (isDesktopControlReleaseEnabled()) {
        void window.electronAPI?.desktopAgent?.clearGuide?.().catch(() => {});
        void window.electronAPI?.desktopAgent
          ?.abortExecution?.({ reason: "window_dismissed" })
          .catch(() => {});
      }
      cancelVoiceModelDownload();
      void endVoiceCall();
      newChat();
      pressRef.current += 1;
      setRefusal(null);
      surface.forgetBounds();
      dispatch({ type: "hide" });
    },
  };

  useEffect(() => {
    const api = window.electronAPI;
    const releaseEnabled = isDesktopControlReleaseEnabled();
    const disposers = [
      api?.onAgentWindowHotkey?.((payload) => {
        setMovedAway(false);
        handlersRef.current.hotkey(payload);
      }),
      api?.onStartVoiceAgent?.((payload) => {
        setMovedAway(false);
        handlersRef.current.pushStart(payload);
      }),
      api?.onStopVoiceAgent?.(() => {
        handlersRef.current.pushStop();
      }),
      api?.onCancelVoiceAgentPreparation?.(() => {
        handlersRef.current.pushCancelPreparation();
      }),
      api?.onCancelVoiceAgent?.(() => {
        handlersRef.current.pushCancel();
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
      ...(releaseEnabled
        ? [
            api?.desktopAgent?.onEmergencyStop?.(() => handlersRef.current.emergencyStop()),
            api?.desktopAgent?.onHumanTakeover?.(() => handlersRef.current.humanTakeover()),
            api?.desktopAgent?.onApprovalRequested?.((approval) => upsertDesktopApproval(approval)),
            api?.desktopAgent?.onApprovalResolved?.((ev) =>
              settleDesktopApproval(ev.approvalId, ev.status, ev.reason)
            ),
            api?.desktopAgent?.onModeChanged?.((next) => applyRemoteDesktopModeChange(next)),
          ]
        : []),
    ];
    if (releaseEnabled) {
      void hydrateDesktopMode();
    }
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
        stopCallReply();
      });
      if (forkId === null) {
        dispatch({ type: "notice", notice: "chat.forkFailed" });
        return;
      }
      if (forkId === false) return;
      setOpenedChat((count) => count + 1);
    },
    [dispatch, dropTake, fork, stopCallReply, stopReading]
  );

  const regenerate = useCallback(
    (message: Message) => {
      if (refuseIfRestricted()) return;
      cancelCaretDelivery();
      stopReading();
      stopCallReply();
      regenerateReply(message);
    },
    [cancelCaretDelivery, refuseIfRestricted, regenerateReply, stopCallReply, stopReading]
  );

  const followUp = useCallback(
    ({ messageId, text }: { messageId: string; text: string }) =>
      dispatch({ type: "setContext", context: { text, sourceMessageId: messageId } }),
    [dispatch]
  );

  const continueTurn = useCallback(() => {
    stopCallReply();
    submit(t("agentMode.turn.continueMessage"), true, { continues: true });
  }, [stopCallReply, submit, t]);

  const switchChat = useCallback(
    (id: number) => {
      // The chat already open: nothing to stop or drop.
      if (id === conversationId) return;
      void openChat(id, () => {
        stopReading();
        dropTake();
        stopCallReply();
      }).then((opened) => {
        // False: another switch overtook this one and owns the list.
        if (opened === true) setOpenedChat((count) => count + 1);
        else if (opened === null) dispatch({ type: "notice", notice: "chat.openFailed" });
      });
    },
    [conversationId, dispatch, dropTake, openChat, stopCallReply, stopReading]
  );

  // A call speaks its own replies: Read aloud would talk over it.
  const readAloudState = useMemo(
    () => ({
      available: readAloud.available && !callActive,
      speakingId: readAloud.speakingId,
      toggle: readAloud.toggle,
    }),
    [callActive, readAloud.available, readAloud.speakingId, readAloud.toggle]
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
      case "call":
        void startCall();
        return;
      case "region":
        void handleSelectRegion();
        return;
      case "mic":
        void startListening();
        return;
      case "keyboard":
        setCallAfterTake(false);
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
          : (pendingCard && (placement !== "modal" || pendingCard.interaction !== null)) ||
              (desktopApprovalPending && placement !== "modal")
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
          if (editTargetRef.current?.kind === "external") {
            releaseCapture(editTargetRef.current.sessionId);
          }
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
      ref={placement === "modal" ? undefined : agentPillRef}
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
      callDisabled={busy || transcribing}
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
        onCall={inModal ? () => void startCall() : undefined}
        onSelectRegion={canSelectRegion ? () => void handleSelectRegion() : undefined}
        regionDisabled={selectingRegion || busy}
        hasAttachment={hasManualAttachment && !answering}
        onBackspaceEmpty={hasManualAttachment && !answering ? removeManualAttachment : undefined}
        micDisabled={micBlocked}
        callDisabled={busy || transcribing}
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
            {/* The typing pill shows no notices: why a call ended shows here. */}
            {!inModal && notice ? (
              <p className="px-1 pb-1 text-xs text-secondary">{notice}</p>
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
  ) : state.input === "keyboard" && !state.call && !forkOrigin?.parentTitle ? (
    // A fork with nothing of its own yet shows just its chip.
    <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
      <BrandMarkIcon size={22} className="text-brand-solid" />
      <p className="text-lg font-medium text-primary">{t("agentWindow.empty.title")}</p>
      <p className="text-sm text-secondary">{t("agentWindow.empty.description")}</p>
    </div>
  ) : null;

  // The call's cap says what is actually happening, the most pressing first.
  const callStatus: VoiceCallStatus =
    !state.call || state.call.stopped || voiceCall.failure
      ? "stopped"
      : callSession !== "active"
        ? "starting"
        : sendingCard?.preview.verbKey === "email"
          ? "sendingEmail"
          : sendingCard?.preview.verbKey === "slackPost"
            ? "sendingMessage"
            : pendingCard || desktopApprovalPending
              ? "waiting"
              : voiceCall.speaking
                ? "speaking"
                : busy || cardSending
                  ? "working"
                  : voiceCall.micMuted
                    ? "micOff"
                    : "listening";
  const retryCall = () => {
    // A download that finished after the call was left or ended starts nothing.
    const call = stateRef.current.call;
    if (!call || call.stopped) return;
    voiceCall.clearFailure();
    void voiceCall.start();
  };
  retryCallRef.current = retryCall;
  // Minimized over a waiting card, a call keeps that card behind its pill.
  const collapse = () => {
    window.clearTimeout(callPanelTimerRef.current);
    const hiddenId = pendingCard?.id ?? desktopCardId;
    if (state.call && hiddenId) setHiddenCallCard(hiddenId);
    dispatch({ type: "collapse", pending: Boolean(pendingCard || desktopApprovalPending) });
  };
  const collapseRef = useRef(collapse);
  collapseRef.current = collapse;
  // A running call's transcript closes into its pill: the panel shrinks to the pill, then the
  // pill shows alone.
  const minimizeCall = () => {
    if (!callActive || state.layout !== "modal" || callPanel === "leaving") {
      collapse();
      return;
    }
    setCallPanel("leaving");
    window.clearTimeout(callPanelTimerRef.current);
    callPanelTimerRef.current = window.setTimeout(() => {
      const current = stateRef.current;
      if (current.call && !current.call.stopped && current.layout === "modal") {
        collapseRef.current();
      } else {
        setCallPanel(null);
      }
    }, CALL_PANEL_MS);
  };
  const voicePill = (inModal: boolean) => (
    <VoicePill
      status={callStatus}
      geminiLive={Boolean(liveRequest)}
      notice={(callActive && callSession === "active") || state.call?.stopped ? notice : null}
      readLevel={voiceCall.readLevel}
      waveformActive={
        callSession === "active" && ((!voiceCall.micMuted && !hasSecretCard) || voiceCall.speaking)
      }
      micMuted={voiceCall.micMuted}
      sessionControl={voiceCall.speaking ? "stopReply" : "end"}
      settingsOpen={Boolean(state.call?.settings)}
      inModal={inModal}
      onSettings={() => dispatch({ type: "callSettings", open: !state.call?.settings })}
      onTranscript={() => {
        if (state.layout === "modal") {
          minimizeCall();
          return;
        }
        window.clearTimeout(callPanelTimerRef.current);
        setCallPanel("entering");
        dispatch({ type: "expand" });
      }}
      onMic={() => void voiceCall.setMicMuted(!voiceCall.micMuted)}
      onEnd={endCall}
      // Over a waiting or sending card, Stop silences only its read-out: the card and its turn stay.
      onStopReply={
        pendingCard || cardSending || desktopApprovalPending ? voiceCall.stopSpeech : stopCallReply
      }
      onLeave={leaveCall}
      onShowCard={!inModal && callCardHidden ? () => setHiddenCallCard(null) : undefined}
      // Only the transcript's window has room below the call's pill; elsewhere it grows in place.
      enterFrom={
        inModal || callEnter === null
          ? null
          : { width: callEnter, drop: inTranscriptWindow ? CALL_ENTER_DROP_PX : 0 }
      }
    />
  );
  // A question stack's questions still to come show behind it, three at most.
  const questionsBehind =
    pendingEntry?.payload.kind === "questions"
      ? Math.min(3, pendingEntry.payload.questions.length - 1 - pendingEntry.step)
      : 0;
  const wideCallCard = callCard?.interaction === null || callCard?.interaction === "connection";
  // Above the call's pill, the most recent ask first: its settings, why it
  // couldn't start, then the card its turn waits on.
  const callAbovePill = !state.call ? null : state.call.settings ? (
    <VoiceCallSettings onClose={() => dispatch({ type: "callSettings", open: false })} />
  ) : voiceCall.failure ? (
    <VoiceCallSetupCard
      failure={voiceCall.failure}
      modelDownload={voiceModelDownload}
      onRetry={retryCall}
      onChangeLanguage={() => dispatch({ type: "callSettings", open: true })}
      onClose={leaveCall}
    />
  ) : null;

  return (
    <div className="agent-window">
      <div
        className={cn(
          "agent-window-content flex h-full w-full flex-col items-center justify-end",
          (state.layout === "typing" || standalone) && "gap-3",
          // In the transcript's window, the pill sits where the transcript's does: above its
          // border and bottom padding (AgentModal).
          inTranscriptWindow && "pb-[13px]"
        )}
        data-shown={surface.shown}
        data-instant={callPanel !== null || callEnter !== null || undefined}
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
            glow={state.call ? "none" : glow}
            conversationId={conversationId}
            onNewChat={newChat}
            onSelectChat={switchChat}
            onCollapse={minimizeCall}
            headerExtra={
              desktopControlAllowed ? (
                <>
                  <DesktopModeSelector
                    canPrewarm={state.visible && !refusal}
                    busy={busy || callActive || listening || transcribing}
                    imageSupport={providerSupportsImages}
                    hasScreenContext={!!currentAgentAttachment(state.attachment)}
                    onRoutineNotice={(notice) => dispatch({ type: "notice", notice })}
                  />
                  {offerLive && (
                    <Popover>
                      <PopoverTrigger
                        type="button"
                        title="Gemini Live"
                        aria-label="Gemini Live"
                        className="flex size-7 shrink-0 items-center justify-center rounded-full text-secondary hover:bg-surface-secondary hover:text-primary focus-visible:ring-1 focus-visible:ring-focus"
                      >
                        <AudioLines size={15} />
                      </PopoverTrigger>
                      <PopoverContent align="end" className="w-72 space-y-3 p-3 text-sm">
                        <p>{t("agentWindow.geminiLiveConsent")}</p>
                        <button
                          type="button"
                          className="w-full rounded-md bg-brand-solid px-3 py-1.5 font-medium text-white"
                          onClick={() => void startCall(true)}
                        >
                          {t("agentWindow.startGeminiLive")}
                        </button>
                      </PopoverContent>
                    </Popover>
                  )}
                </>
              ) : undefined
            }
            callPanel={callPanel}
            footer={
              state.call ? (
                <div className="relative flex flex-col items-center">
                  {(callAbovePill || activeDesktopApproval) && (
                    <div className="absolute inset-x-0 bottom-full z-20 mb-3 flex justify-center">
                      {callAbovePill ?? (
                        <div className="w-[420px] max-w-full">
                          <DesktopApprovalCard entry={activeDesktopApproval!} />
                        </div>
                      )}
                    </div>
                  )}
                  {/* Shrinking, the pill already wears its compact look. */}
                  {voicePill(callPanel !== "leaving")}
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2">
                  {state.input === "keyboard" && notice && (
                    <p className="self-start px-1 text-xs text-secondary">{notice}</p>
                  )}
                  {activeDesktopApproval && (
                    <div className="w-full">
                      <DesktopApprovalCard entry={activeDesktopApproval} />
                    </div>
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
              )
            }
          >
            <CallCardContext.Provider value={callActive ? "transcript" : null}>
              <AgentMessageList
                key={openedChat}
                messages={refusal ? [] : shown}
                forkOrigin={forkOrigin}
                onOpenParent={switchChat}
                busy={busy}
                readAloud={readAloudState}
                insertAction={insertAction}
                onRegenerate={regenerate}
                onFork={forkMessage}
                onFollowUp={state.call ? undefined : followUp}
                onContinue={continueTurn}
                emptyState={emptyState}
                backToLatest={state.call !== null}
              />
            </CallCardContext.Provider>
          </AgentModal>
        ) : state.layout === "typing" ? (
          <>
            {activeDesktopApproval && (
              <div className="w-[420px] max-w-full">
                <DesktopApprovalCard entry={activeDesktopApproval} />
              </div>
            )}
            {/* A command held while a card waits brings this back; typing here
                stops the timed opening. */}
            <div onKeyDown={nudge.cancel}>{composer(false)}</div>
            {pill("typing")}
          </>
        ) : state.call ? (
          <>
            {standalone && (
              <div ref={cardFrameRef} className="flex max-w-full shrink-0 flex-col items-center">
                {!callAbovePill &&
                  Array.from({ length: questionsBehind }, (_, depth) => (
                    <div
                      key={depth}
                      aria-hidden="true"
                      className="-mb-4 h-6.5 self-stretch rounded-t-2xl border-x border-t border-default/50 bg-surface-secondary"
                      style={{ marginInline: (questionsBehind - depth) * 8 }}
                    />
                  ))}
                <div
                  className={cn(
                    "flex max-h-[520px] max-w-full shrink-0 flex-col",
                    callAbovePill
                      ? "w-[420px] items-center"
                      : "agent-chat-scroll overflow-y-auto rounded-2xl border border-default/50 shadow-[var(--shadow-card)] [&>*>*]:my-0",
                    // An answer or connect card is the call's wide card; a question the narrower one.
                    !callAbovePill && (wideCallCard ? "w-[450px]" : "w-[420px]")
                  )}
                >
                  {callAbovePill ??
                    (pendingCard ? (
                      <CallCardContext.Provider value="compact">
                        <ToolCallCard
                          messageId={pendingCard.messageId}
                          toolCall={pendingCard.toolCall}
                        />
                      </CallCardContext.Provider>
                    ) : activeDesktopApproval ? (
                      <DesktopApprovalCard entry={activeDesktopApproval} frameless />
                    ) : callCard ? (
                      <CallCardContext.Provider value="compact">
                        <ToolCallCard messageId={callCard.messageId} toolCall={callCard.toolCall} />
                      </CallCardContext.Provider>
                    ) : null)}
                </div>
              </div>
            )}
            {voicePill(false)}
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
        ) : standalone && activeDesktopApproval ? (
          <>
            <div
              ref={cardFrameRef}
              className="flex max-h-[400px] w-[420px] shrink-0 flex-col overflow-y-auto rounded-2xl border border-default/50 shadow-[var(--shadow-card)]"
            >
              <DesktopApprovalCard entry={activeDesktopApproval} frameless />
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
