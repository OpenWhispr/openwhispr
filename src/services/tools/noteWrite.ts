import type { ToolResult } from "./ToolRegistry";

/** A folder created before a failed write still exists, so the result says so. */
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
