import { create } from "zustand";
import type { ToolExecutionContext } from "../services/tools/ToolRegistry";
import { APPROVAL_TTL_MS, approvalKey } from "./connectorApprovalStore";

// A note card asks before the assistant writes a note other people read: one it creates in a
// teamspace, or an edit of a teamspace note or a shared note. It writes on this computer
// through the notes IPC, and sync takes the note to the people who read it, so nothing is
// written before Save. Notes only the user reads never get a card.

export type NoteApprovalState =
  | "pending"
  | "saving"
  | "saved"
  | "declined"
  | "failed"
  /** Save refused: the note or where it goes changed after the card was made. */
  | "outdated"
  | "not_saved";

/** Who reads the note besides the user, as the card names them. */
export type NoteApprovalAudience =
  { kind: "team"; spaceName: string } | { kind: "shared" } | { kind: "unknown" };

export type NoteChangeField = "title" | "content" | "summary" | "folder";

export interface NoteFieldChange {
  field: NoteChangeField;
  before: string;
  after: string;
}

interface NoteApprovalBase {
  /** approvalKey(messageId, toolCallId). */
  key: string;
  messageId: string;
  toolCallId: string;
  state: NoteApprovalState;
  audience: NoteApprovalAudience;
  title: string;
}

/** A new note in a teamspace. */
export interface NoteCreateApproval extends NoteApprovalBase {
  kind: "create";
  content: string;
  /** The folder it goes in, and whether Save creates that folder. */
  folder: { label: string; isNew: boolean } | null;
}

/** A change to a note other people read. */
export interface NoteUpdateApproval extends NoteApprovalBase {
  kind: "update";
  noteId: number;
  changes: NoteFieldChange[];
  /** The folder Save would create for a move. */
  newFolder?: boolean;
}

export type NoteApprovalEntry = NoteCreateApproval | NoteUpdateApproval;

type DistributiveOmit<T, K extends keyof never> = T extends unknown ? Omit<T, K> : never;
type NoteApprovalRequest = DistributiveOmit<
  NoteApprovalEntry,
  "key" | "messageId" | "toolCallId" | "state"
>;

/** What the write behind a card came to; the tool keeps the details for its result. */
export type NoteCommitResult = { ok: true } | { ok: false; error: "changed" | "failed" };

export type NoteApprovalOutcome =
  | { state: "saved" }
  | { state: "declined" }
  | { state: "failed" }
  | { state: "changed" }
  | { state: "not_saved"; reason: "expired" | "conversation_ended" | "duplicate_tool_call" };

export const useNoteApprovalStore = create<{ entries: Record<string, NoteApprovalEntry> }>(() => ({
  entries: {},
}));

interface PendingResolution {
  resolve: (outcome: NoteApprovalOutcome) => void;
  commit: () => Promise<NoteCommitResult>;
  timer: ReturnType<typeof setTimeout>;
  detach: () => void;
}

// Promise resolvers and the write stay outside zustand state: they are not renderable.
const resolutions = new Map<string, PendingResolution>();

function entryFor(key: string): NoteApprovalEntry | undefined {
  return useNoteApprovalStore.getState().entries[key];
}

function patchState(key: string, state: NoteApprovalState): void {
  useNoteApprovalStore.setState((store) => {
    const entry = store.entries[key];
    if (!entry) return store;
    return { entries: { ...store.entries, [key]: { ...entry, state } } };
  });
}

function settle(key: string, outcome: NoteApprovalOutcome, state: NoteApprovalState): void {
  const pending = resolutions.get(key);
  if (!pending) return;
  resolutions.delete(key);
  clearTimeout(pending.timer);
  pending.detach();
  patchState(key, state);
  pending.resolve(outcome);
}

// The turn ending and expiry withdraw only a card still pending: a save in progress finishes,
// and its card shows how it went.
function withdraw(key: string, reason: "conversation_ended" | "expired"): void {
  if (entryFor(key)?.state !== "pending") return;
  settle(key, { state: "not_saved", reason }, "not_saved");
}

/**
 * Shows a card for a note write and waits for the user: `commit` runs only after Save, and
 * checks again that the note and its destination are as the card showed them.
 */
export function requestNoteApproval(
  context: ToolExecutionContext,
  request: NoteApprovalRequest,
  commit: () => Promise<NoteCommitResult>
): Promise<NoteApprovalOutcome> {
  const { messageId, toolCallId, signal } = context;
  const key = approvalKey(messageId, toolCallId);
  if (signal.aborted) return Promise.resolve({ state: "not_saved", reason: "conversation_ended" });
  // A second request for the same message and tool call must never steal the first card.
  if (resolutions.has(key)) {
    return Promise.resolve({ state: "not_saved", reason: "duplicate_tool_call" });
  }
  context.onNoteWrite?.();
  return new Promise((resolve) => {
    const onAbort = (): void => withdraw(key, "conversation_ended");
    signal.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => withdraw(key, "expired"), APPROVAL_TTL_MS);
    resolutions.set(key, {
      resolve,
      commit,
      timer,
      detach: () => signal.removeEventListener("abort", onAbort),
    });
    const entry = { ...request, key, messageId, toolCallId, state: "pending" } as NoteApprovalEntry;
    useNoteApprovalStore.setState((store) => ({ entries: { ...store.entries, [key]: entry } }));
    context.onApprovalRequested();
  });
}

export async function saveNoteApproval(key: string): Promise<void> {
  const pending = resolutions.get(key);
  if (!pending || entryFor(key)?.state !== "pending") return;
  patchState(key, "saving");
  const result: NoteCommitResult = await pending
    .commit()
    .catch(() => ({ ok: false, error: "failed" }) as const);
  if (!("error" in result)) settle(key, { state: "saved" }, "saved");
  else if (result.error === "changed") settle(key, { state: "changed" }, "outdated");
  else settle(key, { state: "failed" }, "failed");
}

export function declineNoteApproval(key: string): void {
  if (entryFor(key)?.state !== "pending") return;
  settle(key, { state: "declined" }, "declined");
}
