import type { ToolCallInfo } from "./types";

const NOTE_WRITE_TOOLS = new Set(["create_note", "update_note"]);

/** A failed note write that still created its folder says so in its data. */
export function createdNoteFolder(name: string, data: unknown): boolean {
  return (
    NOTE_WRITE_TOOLS.has(name) &&
    typeof (data as { createdFolder?: unknown } | null)?.createdFolder === "string"
  );
}

const DIRECT_NOTE_FOLDER_WRITE_TOOLS = new Set(["delete_note", "manage_folder"]);

/** Regeneration replaces the answer, but can't undo a note write or a folder creation. */
export function wroteNoteOrFolder(call: ToolCallInfo): boolean {
  if (DIRECT_NOTE_FOLDER_WRITE_TOOLS.has(call.name)) {
    const meta = Array.isArray(call.metadata) ? undefined : call.metadata;
    return (
      call.status === "completed" && !call.failed && meta != null && typeof meta.status !== "string"
    );
  }
  if (!NOTE_WRITE_TOOLS.has(call.name)) return false;
  if (createdNoteFolder(call.name, call.metadata)) return true;
  const id = Array.isArray(call.metadata) ? undefined : call.metadata?.id;
  return call.status === "completed" && !call.failed && typeof id === "number" && id > 0;
}
