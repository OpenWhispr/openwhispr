import type { NoteApprovalAudience, NoteApprovalOutcome } from "../../stores/noteApprovalStore";
import type { ToolResult } from "./ToolRegistry";
import type { NoteAudience } from "./noteAudience";

/** One answer may show at most this many note cards. */
export const NOTE_CARD_SLOT = "note_card";
export const MAX_NOTE_CARDS_PER_ANSWER = 3;

/** Automatic writes have no card, but a folder created before a failed write still exists. */
export function failedNoteWrite(
  kind: "create" | "update",
  error: unknown,
  createdFolder?: string
): ToolResult {
  const reason = error instanceof Error ? error.message : String(error);
  return {
    success: false,
    data: createdFolder ? { createdFolder } : null,
    displayText:
      `Failed to ${kind} note: ${reason}` +
      (createdFolder ? ` The folder "${createdFolder}" was created.` : ""),
  };
}

/**
 * A note card's outcome, saved with the chat as the call's metadata: a reopened chat rebuilds
 * the card from it, and later turns read whether the note was written. It holds the title and
 * the teamspace's name, never the note's text. `id` is there only once the note was written,
 * so only then does the chat offer to open it.
 */
export interface NoteCardRecord {
  card: "note";
  kind: "create" | "update";
  status: "saved" | "declined" | "failed" | "outdated" | "not_saved";
  title: string;
  audience: NoteApprovalAudience["kind"];
  /** The teamspace the note is in; null for a shared note or one the app couldn't place. */
  spaceName: string | null;
  /** The approved folder was created, but the subsequent note write failed. */
  createdFolder?: string;
  message: string;
  id?: number;
}

export function approvalAudience(audience: NoteAudience): NoteApprovalAudience {
  return audience.kind === "team"
    ? { kind: "team", spaceName: audience.spaceName }
    : { kind: audience.kind === "shared" ? "shared" : "unknown" };
}

function whereText(audience: NoteApprovalAudience): string {
  return audience.kind === "team"
    ? `the teamspace "${audience.spaceName}", which its members read`
    : audience.kind === "shared"
      ? "a note shared with other people"
      : "a note other people may read";
}

/** Where no card can be shown (a chat without them, or a call outside a chat). */
export function approvalUnavailableResult(
  kind: "create" | "update",
  audience: NoteApprovalAudience
): ToolResult {
  const action = kind === "create" ? "Creating a note in" : "Editing";
  const alternative =
    kind === "create"
      ? " Create it in Private instead (omit space), or tell the user to ask for it in the main chat, where they can approve it."
      : " Tell the user to make the change in the note, or to ask for it in the main chat, where they can approve it.";
  return {
    success: false,
    data: null,
    displayText: `${action} ${whereText(audience)} needs the user's approval on a card, which this chat can't show. Nothing was written.${alternative}`,
  };
}

function outcomeText(outcome: NoteApprovalOutcome, kind: "create" | "update"): string {
  const noun = kind === "create" ? "note" : "change";
  switch (outcome.state) {
    case "saved":
      return kind === "create"
        ? "The user approved it on the card and the note was created."
        : "The user approved it on the card and the note was updated.";
    case "declined":
      return `The user declined the ${noun} on the card. Nothing was written. Don't try it again unless the user asks.`;
    case "changed":
      return "The note was not saved because it or its destination changed. Read it again before proposing the change again.";
    case "failed":
      return `The ${noun} couldn't be saved. Say so and offer to try again.`;
    case "not_saved":
      return "Nothing was written.";
  }
}

const RECORD_STATUS = {
  saved: "saved",
  declined: "declined",
  failed: "failed",
  changed: "outdated",
  not_saved: "not_saved",
} as const;

/**
 * The tool result for a note card: an object, so it is saved as the call's metadata (see
 * NoteCardRecord). `saved` adds what the write reports to the model.
 */
export function noteCardResult(
  outcome: NoteApprovalOutcome,
  card: {
    kind: "create" | "update";
    title: string;
    audience: NoteApprovalAudience;
    createdFolder?: string;
  },
  saved?: { id: number; data?: Record<string, unknown>; displayText: string }
): ToolResult {
  const record: NoteCardRecord = {
    card: "note",
    kind: card.kind,
    status: RECORD_STATUS[outcome.state],
    title: card.title,
    audience: card.audience.kind,
    spaceName: card.audience.kind === "team" ? card.audience.spaceName : null,
    ...(card.createdFolder && { createdFolder: card.createdFolder }),
    message:
      outcomeText(outcome, card.kind) +
      (card.createdFolder ? " Tell the user the new folder was created." : ""),
    ...(outcome.state === "saved" && saved ? { id: saved.id } : {}),
  };
  if (outcome.state === "saved" && saved) {
    return { success: true, data: { ...saved.data, ...record }, displayText: saved.displayText };
  }
  return { success: true, data: record, displayText: "" };
}
