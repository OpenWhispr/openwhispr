import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import { activePrivateSpaceId } from "./privateSpace";
import { resolveFolderId } from "./utils";
import type { NoteScope } from "./noteScope";
import { failedNoteWrite } from "./noteWrite";

/** create_note, filing in the local space the turn's other note tools read. */
export function createCreateNoteTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);
  return {
    name: "create_note",
    description:
      "Always call list_folders first. Reuse an existing folder whenever one is a reasonable semantic fit for the note's topic (e.g. a story goes into an existing 'Stories' folder), even if the user didn't name it. Only pass a new folder name when nothing existing fits. Creates a note with title, content and an optional folder (auto-created if missing).",
    parameters: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "The title of the note",
        },
        content: {
          type: "string",
          description: "The content of the note",
        },
        folder: {
          type: "string",
          description:
            'Folder for the note: a plain folder name, or the "Parent / Child" label list_folders shows for a subfolder. Created automatically if it does not exist; a new subfolder needs an existing parent.',
        },
      },
      required: ["title", "content"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const title = args.title as string;
      const content = args.content as string;
      const folderName = args.folder as string | undefined;
      let folderCreated = false;

      try {
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        const spaceId = await activePrivateSpaceId(scopeSpaceIds);
        if (spaceId == null)
          return {
            success: false,
            data: null,
            displayText: "The turn’s note scope is unavailable",
          };

        let folderId: number | null = null;

        if (folderName) {
          const resolved = await resolveFolderId(
            folderName,
            {
              createIfMissing: true,
              signal: context?.signal,
              onNoteWrite: context?.onNoteWrite,
            },
            spaceId
          );
          if (resolved.error) {
            return { success: false, data: null, displayText: resolved.error };
          }
          folderId = resolved.folderId;
          folderCreated = resolved.created;
        }

        if (context?.signal.aborted) throw new Error("Note operation cancelled.");
        context?.onNoteWrite?.();
        const result = await saveNoteIn(title, content, folderId, spaceId);

        if (!result.success || !result.note) {
          throw new Error("The note was not saved.");
        }

        const suffix = folderCreated ? ` in new folder "${folderName}"` : "";
        return {
          success: true,
          data: { id: result.note.id, title: result.note.title, folder_id: folderId },
          displayText: `Created note: "${title}"${suffix}`,
        };
      } catch (error) {
        return failedNoteWrite("create", error, folderCreated ? folderName : undefined);
      }
    },
  };
}

function saveNoteIn(
  title: string,
  content: string,
  folderId: number | null,
  spaceId: number
): ReturnType<typeof window.electronAPI.saveNote> {
  return window.electronAPI.saveNote(title, content, "personal", null, null, folderId, spaceId);
}
