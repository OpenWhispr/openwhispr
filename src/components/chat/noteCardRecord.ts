import type { NoteCardRecord } from "../../services/tools/noteApproval";
import { approvalKey } from "../../stores/connectorApprovalStore";
import type { NoteApprovalEntry } from "../../stores/noteApprovalStore";
import type { Message, ToolCallInfo } from "./types";

/** The note tools that show a card before writing a note other people read. */
export const NOTE_CARD_TOOLS = new Set(["create_note", "update_note"]);

const STATUSES = new Set<NoteCardRecord["status"]>([
  "saved",
  "declined",
  "failed",
  "outdated",
  "not_saved",
]);
const AUDIENCES = new Set<NoteCardRecord["audience"]>(["team", "shared", "unknown"]);

/** Reads a note card's outcome from a tool result's data or a saved call's metadata. */
export function noteCardRecordFrom(name: string, data: unknown): NoteCardRecord | null {
  if (!NOTE_CARD_TOOLS.has(name)) return null;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const { card, kind, status, title, audience, spaceName, message, id, createdFolder } =
    data as Record<string, unknown>;
  if (card !== "note") return null;
  if (kind !== "create" && kind !== "update") return null;
  if (!STATUSES.has(status as NoteCardRecord["status"])) return null;
  if (!AUDIENCES.has(audience as NoteCardRecord["audience"])) return null;
  if (typeof title !== "string") return null;
  return {
    card: "note",
    kind,
    status: status as NoteCardRecord["status"],
    title,
    audience: audience as NoteCardRecord["audience"],
    spaceName: typeof spaceName === "string" ? spaceName : null,
    message: typeof message === "string" ? message : "",
    ...(typeof createdFolder === "string" && { createdFolder }),
    ...(typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { id } : {}),
  };
}

/** A call's note card outcome, or null for a call that showed no card. */
export function readNoteCardRecord(call: ToolCallInfo): NoteCardRecord | null {
  return noteCardRecordFrom(call.name, call.metadata);
}

export function createdNoteFolder(name: string, data: unknown): boolean {
  return (
    NOTE_CARD_TOOLS.has(name) &&
    typeof (data as { createdFolder?: unknown } | null)?.createdFolder === "string"
  );
}

const DIRECT_NOTE_FOLDER_WRITE_TOOLS = new Set([
  "delete_note",
  "create_folder",
  "update_folder",
  "delete_folder",
]);

/** Regeneration replaces the answer, but can't undo a note write or a folder creation. */
export function wroteNoteOrFolder(call: ToolCallInfo): boolean {
  if (DIRECT_NOTE_FOLDER_WRITE_TOOLS.has(call.name)) {
    const meta = Array.isArray(call.metadata) ? undefined : call.metadata;
    return (
      call.status === "completed" && !call.failed && meta != null && typeof meta.status !== "string"
    );
  }
  if (!NOTE_CARD_TOOLS.has(call.name)) return false;
  const card = readNoteCardRecord(call);
  if (card) return card.status === "saved" || Boolean(card.createdFolder);
  if (createdNoteFolder(call.name, call.metadata)) return true;
  // A private write returns the note ID without a card.
  const id = Array.isArray(call.metadata) ? undefined : call.metadata?.id;
  return call.status === "completed" && !call.failed && typeof id === "number" && id > 0;
}

export function isSavingNote(
  message: Message,
  entries: Record<string, NoteApprovalEntry>
): boolean {
  return Boolean(
    message.toolCalls?.some((call) => entries[approvalKey(message.id, call.id)]?.state === "saving")
  );
}
