import type { AgentWindowLayout } from "../../types/electron";
import type { AgentSelectionContext } from "../../utils/agentSelectionContext";
import type { InteractionPayload } from "../../types/agentInteractions";
import { approvalKey, type ApprovalEntry } from "../../stores/connectorApprovalStore";
import type { SkillApprovalEntry } from "../../stores/skillApprovalStore";
import type { NoteApprovalEntry } from "../../stores/noteApprovalStore";
import type { InteractionEntry } from "../../stores/agentInteractionStore";
import type { ChatImageAttachment, Message, ToolCallInfo } from "../chat/types";

export type AgentInputMode = "voice" | "keyboard";

/**
 * A voice call's surface: its pill in place of the agent pill, its transcript
 * in place of the modal's composer. The call's own lifetime (starting, mic,
 * speaking) lives in useVoiceCall; this is only what the window shows.
 */
export interface AgentCallSurface {
  /** The call ended in the transcript, which stays readable until the user moves on. */
  stopped: boolean;
  /** The call's settings show above its pill, or over the transcript. */
  settings: boolean;
  /** Where the window goes back to when the call ends from its compact pill. */
  returnTo: { layout: AgentWindowLayout; input: AgentInputMode };
}

/**
 * The agent window's shell: which layout shows, how the user is giving input,
 * and what rides with the next request. The draft and the selected context
 * survive every layout and input change; only a send or a close clears what
 * belongs to one request.
 */
export interface AgentWindowState {
  visible: boolean;
  layout: AgentWindowLayout;
  input: AgentInputMode;
  /** The typed request in progress. A spoken request never consumes it. */
  draft: string;
  selectedContext: AgentSelectionContext | null;
  /** A screenshot taken when the hotkey was pressed. */
  attachment: ChatImageAttachment | null;
  /** An i18n key the pill shows in place of its waveform. */
  notice: string | null;
  call: AgentCallSurface | null;
}

export type AgentWindowAction =
  | { type: "show"; layout: AgentWindowLayout; input: AgentInputMode }
  | { type: "expand" }
  /** pending: a card is waiting on the user, so the pill waits for its answer. */
  | { type: "collapse"; pending?: boolean }
  /** pending: the card opens in the modal, with the composer. */
  | { type: "useKeyboard"; pending?: boolean }
  /**
   * A card arrived while compact: one that asks something shows above the
   * pill. From the typing layout (or a card above the pill with keyboard
   * input), where the keyboard has to stay with the window and with a draft,
   * an answer card, or a card that asks while a draft is written, opens in
   * the modal instead; otherwise an answer card waits behind the pill.
   */
  | { type: "showCard"; asks: boolean }
  /** The standalone card is answered or gone. */
  | { type: "cardSettled" }
  | { type: "useVoice" }
  | { type: "setDraft"; draft: string }
  | { type: "appendDraft"; text: string }
  | { type: "setContext"; context: AgentSelectionContext | null }
  | { type: "setAttachment"; attachment: ChatImageAttachment | null }
  | {
      type: "submitted";
      typed: boolean;
      draft: string;
      preserveDraft?: boolean;
      selectedContext: AgentSelectionContext | null;
      attachment: ChatImageAttachment | null;
    }
  | {
      type: "held";
      text: string;
      context: AgentSelectionContext | null;
      attachment: ChatImageAttachment | null;
    }
  | { type: "notice"; notice: string | null }
  /** A call starts in the chat on screen: the transcript if the modal shows, else its pill. */
  | { type: "startCall" }
  /** The call ended: the transcript shows it Stopped; the compact pill goes back to where it came from. */
  | { type: "endCall" }
  /** Out of a Stopped transcript (or a call that never started), to typing in the chat. */
  | { type: "leaveCall" }
  | { type: "callSettings"; open: boolean }
  /**
   * The compact call: its pill alone, or something above it (its settings, a
   * card, why it couldn't start). The window derives which from what shows.
   */
  | { type: "callCompact"; standalone: boolean }
  | { type: "hide" };

export const INITIAL_AGENT_WINDOW_STATE: AgentWindowState = {
  visible: false,
  layout: "pill",
  input: "voice",
  draft: "",
  selectedContext: null,
  attachment: null,
  notice: null,
  call: null,
};

// Collapsing the modal goes back to the compact layout of the current input.
const compactLayout = (input: AgentInputMode): AgentWindowLayout =>
  input === "keyboard" ? "typing" : "pill";

export function agentWindowReducer(
  state: AgentWindowState,
  action: AgentWindowAction
): AgentWindowState {
  switch (action.type) {
    case "show":
      return {
        ...state,
        visible: true,
        layout: state.visible && state.layout === "modal" ? "modal" : action.layout,
        input: action.input,
        notice: null,
      };
    case "expand":
      return {
        ...state,
        layout: "modal",
        call: state.call ? { ...state.call, settings: false } : null,
      };
    case "collapse":
      // A call's compact layout follows what shows above its pill (callCompact).
      // Minimizing a stopped call leaves the stopped call rather than stranding a dead pill.
      if (state.call) {
        if (state.call.stopped) {
          return {
            ...state,
            call: null,
            input: state.call.returnTo.input,
            layout: action.pending ? "pill" : compactLayout(state.call.returnTo.input),
          };
        }
        return { ...state, layout: "pill" };
      }
      return { ...state, layout: action.pending ? "pill" : compactLayout(state.input) };
    case "useKeyboard":
      return {
        ...state,
        input: "keyboard",
        layout: action.pending ? "modal" : state.layout === "pill" ? "typing" : state.layout,
        notice: null,
      };
    case "showCard": {
      if (state.layout === "modal" || state.call) return state;
      // The keyboard stays with the window (and with a draft) from the typing
      // layout, or from a card above the pill the user is typing on.
      const typing =
        state.layout === "typing" || (state.layout === "standalone" && state.input === "keyboard");
      if (typing && (!action.asks || state.draft.trim() !== "")) {
        return { ...state, layout: "modal" };
      }
      return { ...state, layout: action.asks ? "standalone" : "pill" };
    }
    case "cardSettled":
      if (state.call) return state;
      return state.layout === "standalone"
        ? { ...state, layout: compactLayout(state.input) }
        : state;
    case "useVoice":
      return {
        ...state,
        input: "voice",
        layout: state.layout === "typing" ? "pill" : state.layout,
        notice: null,
      };
    case "setDraft":
      return { ...state, draft: action.draft };
    case "appendDraft": {
      const draft = state.draft.trim();
      return { ...state, draft: draft ? `${draft} ${action.text}` : action.text };
    }
    case "setContext":
      return { ...state, selectedContext: action.context };
    case "setAttachment":
      return { ...state, attachment: action.attachment };
    case "submitted":
      // A typed request is answered in the modal at once; a spoken one thinks
      // in the pill until the answer has something to show.
      return {
        ...state,
        layout: action.typed ? "modal" : state.layout,
        draft:
          action.typed && !action.preserveDraft && state.draft === action.draft ? "" : state.draft,
        selectedContext:
          state.selectedContext === action.selectedContext ? null : state.selectedContext,
        attachment: state.attachment === action.attachment ? null : state.attachment,
        notice: null,
      };
    case "held": {
      // A request that arrived while a reply runs waits in the composer, with
      // what it brought, for the user to send.
      const draft = state.draft.trim();
      return {
        ...state,
        input: "keyboard",
        layout: state.layout === "pill" ? "typing" : state.layout,
        draft: draft ? `${draft} ${action.text}` : action.text,
        selectedContext: action.context ?? state.selectedContext,
        attachment: action.attachment ?? state.attachment,
        notice: null,
      };
    }
    case "notice":
      return { ...state, notice: action.notice };
    case "startCall":
      return {
        ...state,
        visible: true,
        layout: state.layout === "modal" ? "modal" : "pill",
        notice: null,
        call: {
          stopped: false,
          settings: false,
          returnTo: { layout: state.layout, input: state.input },
        },
      };
    case "endCall": {
      if (!state.call) return state;
      if (state.layout === "modal") {
        return { ...state, call: { ...state.call, stopped: true, settings: false } };
      }
      const { layout, input } = state.call.returnTo;
      return {
        ...state,
        call: null,
        input,
        layout: layout === "pill" ? "pill" : compactLayout(input),
      };
    }
    case "leaveCall":
      if (!state.call) return state;
      return state.layout === "modal"
        ? { ...state, call: null, input: "keyboard" }
        : {
            ...state,
            call: null,
            input: state.call.returnTo.input,
            layout:
              state.call.returnTo.layout === "pill"
                ? "pill"
                : compactLayout(state.call.returnTo.input),
          };
    case "callSettings":
      return state.call ? { ...state, call: { ...state.call, settings: action.open } } : state;
    case "callCompact":
      if (!state.call || state.layout === "modal") return state;
      return { ...state, layout: action.standalone ? "standalone" : "pill" };
    case "hide":
      return {
        ...state,
        visible: false,
        layout: "pill",
        input: "voice",
        selectedContext: null,
        attachment: null,
        notice: null,
        call: null,
      };
  }
}

/**
 * A card waiting on typed input (an ask_user text answer, an API key). Windows
 * and Linux give the window the keyboard only when it asks, so it has to ask
 * for these even after a spoken request.
 */
export function awaitsTypedAnswer(messages: ReadonlyArray<Pick<Message, "toolCalls">>): boolean {
  return messages.some((message) =>
    message.toolCalls?.some(({ interaction }) => {
      if (interaction?.state !== "pending") return false;
      const { payload } = interaction;
      return (
        payload.kind === "apiKey" ||
        (payload.kind === "questions" &&
          payload.questions.some((question) => question.kind === "text"))
      );
    })
  );
}

export interface PendingCard {
  /** The stores' key for the tool call. */
  key: string;
  /**
   * This card: an interaction and the answer card that follows it on the
   * same tool call are different cards.
   */
  id: string;
  messageId: string;
  toolCall: ToolCallInfo;
  /** The interaction's kind; null for an answer card. */
  interaction: InteractionPayload["kind"] | null;
}

/**
 * The cards a running turn waits on the user for, in order: an interaction (a
 * question, a connect, …) still open, or an answer card waiting on Send or on
 * a Retry. Only cards of the messages on screen count. A card restored from a
 * turn that ended counts only with `includeRestored`: no turn waits on it, but
 * the composer can still answer it.
 */
export function findPendingCards(
  messages: ReadonlyArray<Pick<Message, "id" | "toolCalls">>,
  interactions: Readonly<Record<string, Pick<InteractionEntry, "state" | "payload" | "restored">>>,
  approvals: Readonly<Record<string, Pick<ApprovalEntry, "state" | "awaitingRetry">>>,
  {
    includeRestored = false,
    skillApprovals = {},
    noteApprovals = {},
  }: {
    includeRestored?: boolean;
    skillApprovals?: Readonly<Record<string, Pick<SkillApprovalEntry, "state">>>;
    noteApprovals?: Readonly<Record<string, Pick<NoteApprovalEntry, "state">>>;
  } = {}
): PendingCard[] {
  const cards: PendingCard[] = [];
  for (const message of messages) {
    for (const toolCall of message.toolCalls ?? []) {
      const key = approvalKey(message.id, toolCall.id);
      const card = { key, messageId: message.id, toolCall };
      const interaction = interactions[key];
      if (
        interaction &&
        interaction.state !== "settled" &&
        (includeRestored || !interaction.restored)
      ) {
        const { kind } = interaction.payload;
        cards.push({ ...card, id: `${key}:${kind}`, interaction: kind });
      } else if (skillApprovals[key]?.state === "pending") {
        cards.push({ ...card, id: `${key}:skill`, interaction: null });
      } else if (noteApprovals[key]?.state === "pending") {
        cards.push({ ...card, id: `${key}:note`, interaction: null });
      } else if (approvals[key]?.state === "pending" || approvals[key]?.awaitingRetry) {
        cards.push({ ...card, id: `${key}:approval`, interaction: null });
      }
    }
  }
  return cards;
}

/** The first card a running turn waits on the user for (see findPendingCards). */
export function findPendingCard(...args: Parameters<typeof findPendingCards>): PendingCard | null {
  return findPendingCards(...args)[0] ?? null;
}

/**
 * The waiting card a spoken reply answers: the only card waiting, if it is a
 * question or an answer card waiting on Send (not one asking to connect
 * first). With several waiting, a yes or no could mean any of them.
 */
export function voiceReplyCard(
  cards: readonly PendingCard[],
  approvals: Readonly<Record<string, Pick<ApprovalEntry, "state" | "reconnect">>>
): PendingCard | null {
  if (cards.length !== 1) return null;
  const [card] = cards;
  if (card.interaction === "questions") return card;
  const approval = card.interaction === null ? approvals[card.key] : undefined;
  return approval?.state === "pending" && !approval.reconnect ? card : null;
}

/**
 * What the chat shows: a fork shows its own turns, under the chip that opens
 * the chat it came from. The copied history stays in the fork and goes with
 * every request; it shows only when that chat is gone, and the chip with it.
 * Until the fork has a turn of its own, a copied last reply whose question
 * (or other card) was left unanswered shows too: the fork can still answer it,
 * so it never waits unseen.
 */
export function shownMessages<T extends Pick<Message, "toolCalls">>(
  messages: T[],
  forkOrigin: { parentTitle: string | null; copiedMessageCount: number } | null
): T[] {
  if (!forkOrigin?.parentTitle) return messages;
  const copied = forkOrigin.copiedMessageCount;
  const waits =
    copied === messages.length &&
    messages[copied - 1]?.toolCalls?.some((call) => call.interaction?.state === "interrupted");
  return messages.slice(waits ? copied - 1 : copied);
}

export type AgentPillPlacement = "compact" | "typing" | "modal";
export type AgentPillStatus =
  "idle" | "listening" | "transcribing" | "waiting" | "thinking" | "streaming";
export type AgentPillButton = "expand" | "region" | "call" | "mic" | "keyboard" | "stop" | "close";

export interface AgentPillControls {
  waveform: boolean;
  /** "Thinking…" in place of the Sound bars. */
  thinking: boolean;
  /** "Waiting for answer" in place of the Sound bars. */
  waiting: boolean;
  buttons: AgentPillButton[];
}

/**
 * The pill's controls for where it shows and what is happening. Expand only
 * exists outside the modal; the typing layout swaps Keyboard for Mic. Call
 * starts a voice call while nothing else runs, or in place of a take still listening.
 * "Thinking…" covers transcribing and a reply with nothing to show yet; in the
 * modal that reply can already be stopped. Waiting for an answer, the pill
 * offers the keyboard (and Expand) to reach the card. When `canSelectRegion`
 * is true, voice-first pills include a quiet screen-region trigger alongside
 * Mic/Keyboard (typing already shows it inside the composer).
 */
export function resolveAgentPillControls(
  placement: AgentPillPlacement,
  status: AgentPillStatus,
  options: { canSelectRegion?: boolean; selectingRegion?: boolean } = {}
): AgentPillControls {
  const controls = (buttons: AgentPillButton[], shows: Partial<AgentPillControls> = {}) => ({
    waveform: false,
    thinking: false,
    waiting: false,
    ...shows,
    buttons,
  });
  // While the screen-region crop overlay is open over an elevated recording pill,
  // keep the pill as a minimal live waveform + Close indicator so Expand/Keyboard
  // can't pop a panel on top of the frozen crop screen.
  if (options.selectingRegion) {
    return controls(["close"], status === "listening" ? { waveform: true } : {});
  }
  if (placement === "typing") return controls(["expand", "call", "mic", "close"]);
  const expand: AgentPillButton[] = placement === "compact" ? ["expand"] : [];
  const region: AgentPillButton[] = options.canSelectRegion ? ["region"] : [];
  switch (status) {
    case "listening":
      return controls([...expand, ...region, "call", "keyboard", "close"], { waveform: true });
    case "transcribing":
      return controls(["keyboard", "close"], { thinking: true });
    case "waiting":
      return controls(["keyboard", ...expand, "close"], { waiting: true });
    case "thinking":
      return controls(
        placement === "modal" ? ["keyboard", "stop", "close"] : ["keyboard", "close"],
        { thinking: true }
      );
    case "streaming":
      return controls([...expand, "keyboard", "stop", "close"]);
    case "idle":
      return controls([...expand, ...region, "call", "mic", "keyboard", "close"]);
  }
}
