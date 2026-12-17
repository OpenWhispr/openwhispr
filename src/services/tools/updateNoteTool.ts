import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import { resolveFolderId } from "./utils";
import { noteScopeCheck, type NoteScope } from "./noteScope";
import { failedNoteWrite } from "./noteWrite";

// Concurrent calls in one answer must see each other's edits, and other chats wait their turn.
const noteLocks = new Map<number | string, Promise<void>>();

async function lockNote(noteId: number, messageId?: string): Promise<() => void> {
  const id = messageId === undefined ? noteId : `${messageId}:${noteId}`;
  const previous = noteLocks.get(id) ?? Promise.resolve();
  let release = (): void => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const tail = previous.then(() => held);
  noteLocks.set(id, tail);
  await previous;
  return () => {
    release();
    if (noteLocks.get(id) === tail) noteLocks.delete(id);
  };
}

// For the model only (the tool step shows displayText): a blank sent the old way
// to clear a field succeeds without clearing it, so say so plainly.
function ignoredFieldsGuidance(ignoredFields: string[]): string {
  const clearHint = ignoredFields.some((field) => field === "content" || field === "summary")
    ? " To empty content or summary, call update_note again with clear_fields; until then, don't tell the user a field was cleared."
    : "";
  return `Ignored blank ${ignoredFields.join(", ")}: nothing was cleared.${clearHint}`;
}

type ClearableNoteField = "content" | "summary" | "folder";

const isClearFields = (value: unknown): value is ClearableNoteField[] =>
  Array.isArray(value) &&
  value.every((field) => field === "content" || field === "summary" || field === "folder");

/** update_note, changing only notes in `scope`: any other id reads as not found. */
export function createUpdateNoteTool(scope: NoteScope): ToolDefinition {
  const inScope = noteScopeCheck(scope);
  return {
    name: "update_note",
    description:
      'Updates a note\'s title, personal content, AI summary, or folder (or unfiles it from a folder via clear_fields: ["folder"]). Read get_note first to identify the field that contains the text being edited; content and summary are separate documents. Supply only the changed field, never the combined note context or transcript. Before moving to a folder, call list_folders and reuse an existing folder when its topic fits; only pass a new name when nothing existing fits. Use the note ID from context if provided; otherwise search_notes or list_notes first.',
    parameters: {
      type: "object",
      properties: {
        id: {
          type: "number",
          description: "The note ID to update",
        },
        title: {
          type: "string",
          description: "New title for the note (optional)",
        },
        content: {
          type: "string",
          description:
            "Complete replacement of the user's personal notes only, not the AI summary or transcript. Omit unless editing this field. Blank strings are ignored; use clear_fields only when the user explicitly asks to clear the entire field.",
        },
        summary: {
          type: "string",
          description:
            "Complete replacement of the saved AI Summary only. Preserve unrelated sections exactly. Omit unless editing this field. Blank strings are ignored; use clear_fields only when the user explicitly asks to clear the entire field.",
        },
        clear_fields: {
          type: "array",
          items: { type: "string", enum: ["content", "summary", "folder"] },
          description:
            'Fields to empty: "content" or "summary" only when the user asks to clear the entire field, or "folder" to remove the note from its folder (move it to the top level). Never infer clear intent from an empty optional field.',
        },
        folder: {
          type: "string",
          description:
            'Folder to move the note to: a plain folder name, or the "Parent / Child" label list_folders shows for a subfolder. Created automatically if it does not exist; a new subfolder needs an existing parent. To remove a note from its folder instead, pass clear_fields: ["folder"].',
        },
      },
      required: ["id"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      // Models sometimes send the ID as a numeric string, which get_note accepts.
      const id = typeof args.id === "string" && /^\d+$/.test(args.id) ? Number(args.id) : args.id;
      const clearFields: unknown = args.clear_fields ?? [];
      const invalid = (argument: string): ToolResult => ({
        success: false,
        data: null,
        displayText: `Invalid note update argument: ${argument}`,
      });
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return invalid("id");
      const invalidField = ["title", "content", "summary", "folder"].find(
        (key) => args[key] != null && typeof args[key] !== "string"
      );
      if (invalidField) return invalid(invalidField);
      if (!isClearFields(clearFields)) {
        return invalid('clear_fields (an array of "content", "summary", and/or "folder")');
      }
      const isBlank = (value: unknown): value is string =>
        typeof value === "string" && !value.trim();
      const title = typeof args.title === "string" && args.title.trim() ? args.title : undefined;
      const folderName =
        typeof args.folder === "string" && args.folder.trim() ? args.folder : undefined;
      const clearFolder = clearFields.includes("folder");
      if (clearFolder && folderName) {
        return {
          success: false,
          data: null,
          displayText: "Cannot move to a folder and clear folder together",
        };
      }
      const updates: Parameters<typeof window.electronAPI.updateNote>[1] = {};
      const ignoredFields: string[] = [];
      if (title) updates.title = title;
      else if (isBlank(args.title)) ignoredFields.push("title");
      if (clearFolder) updates.folder_id = null;
      else if (!folderName && isBlank(args.folder)) ignoredFields.push("folder");
      const textClearFields = clearFields.filter(
        (field): field is "content" | "summary" => field === "content" || field === "summary"
      );
      for (const field of ["content", "summary"] as const) {
        const value = args[field];
        const clear = textClearFields.includes(field);
        if (clear && typeof value === "string" && value.trim()) {
          return {
            success: false,
            data: null,
            displayText: `Cannot replace and clear ${field} together`,
          };
        }
        if (clear) updates[field === "summary" ? "enhanced_content" : field] = "";
        else if (typeof value === "string" && value.trim())
          updates[field === "summary" ? "enhanced_content" : field] = value;
        else if (isBlank(value)) ignoredFields.push(field);
      }
      if (!Object.keys(updates).length && !folderName) {
        return {
          success: false,
          data: null,
          displayText:
            'No changes supplied. Blank fields are ignored; to empty content or summary (a requested clear, or a removal that leaves nothing), use clear_fields (also accepts "folder" to unfile).',
        };
      }

      const releaseTurn = context?.messageId ? await lockNote(id, context.messageId) : undefined;
      let unlock: (() => void) | undefined;
      let folderCreated = false;
      try {
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        unlock = await lockNote(id);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        const note = await window.electronAPI.getNote(id);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        if (!note || !inScope(note)) {
          return { success: false, data: null, displayText: `Note with ID ${id} not found` };
        }
        if (note.deleted_at) {
          return {
            success: false,
            data: null,
            displayText: `Note with ID ${id} is in the trash`,
          };
        }

        if (folderName) {
          const resolved = await resolveFolderId(
            folderName,
            {
              createIfMissing: true,
              signal: context?.signal,
              onNoteWrite: context?.onNoteWrite,
            },
            note.space_id
          );
          if (resolved.error) {
            return { success: false, data: null, displayText: resolved.error };
          }
          updates.folder_id = resolved.folderId;
          folderCreated = resolved.created;
        }

        if (context?.signal.aborted) throw new Error("Note operation cancelled.");
        context?.onNoteWrite?.();
        const result = await window.electronAPI.updateNote(
          id,
          {
            ...updates,
            ...(textClearFields.length && {
              clear_fields: textClearFields.map((field) =>
                field === "summary" ? "enhanced_content" : "content"
              ),
            }),
          },
          {
            undoable: true,
            expected: note,
            turn: context?.messageId,
          }
        );

        if (!result.success) throw new Error(result.error || "The note was not saved.");

        const suffix = folderCreated ? ` (moved to new folder "${folderName}")` : "";
        return {
          success: true,
          data: {
            id,
            title: title || note.title,
            ignoredFields,
            updatedFields: Object.keys(updates).map((field) =>
              field === "enhanced_content" ? "summary" : field
            ),
            ...(ignoredFields.length > 0 && { guidance: ignoredFieldsGuidance(ignoredFields) }),
          },
          displayText: `Updated note: "${title || note.title}"${suffix}`,
        };
      } catch (error) {
        return failedNoteWrite("update", error, folderCreated ? folderName : undefined);
      } finally {
        unlock?.();
        releaseTurn?.();
      }
    },
  };
}
