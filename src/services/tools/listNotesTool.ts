import { getValidatedAuthGeneration } from "../../lib/authRequestContext";
import type { ContainerScope } from "../../types/chat";
import type { NoteItem, SpaceItem } from "../../types/electron";
import { withoutAttendeesFence } from "../../utils/noteAttendees";
import type { NoteScope } from "./noteScope";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import { availableFolders, findFolder, folderLabels, namesPrivate, resolveSpace } from "./utils";

const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 100;
const PREVIEW_LENGTH = 240;
const CANCELLED_LIST: ToolResult = { success: false, data: null, displayText: "" };
const NOTE_TYPES = new Set(["personal", "meeting", "upload"]);

interface ListNotesToolOptions {
  fixedScope?: ContainerScope;
  scopeSpaceIds: readonly number[];
  protectNotes?: NoteScope["protectNotes"];
}

function isNoteEmpty(note: NoteItem): boolean {
  return !(note.content?.trim() || note.enhanced_content?.trim() || note.transcript?.trim());
}

export function createListNotesTool(options: ListNotesToolOptions): ToolDefinition {
  const { fixedScope } = options;
  const scopeSpaceIds = new Set(options.scopeSpaceIds);

  const filterProperties = fixedScope
    ? {}
    : {
        folder: {
          type: "string",
          description:
            'Folder name or "Parent / Child" label to list notes inside that folder. Cannot be combined with unfiled: true.',
        },
        unfiled: {
          type: "boolean",
          description: "True to list only unfiled root notes (notes not inside any folder).",
        },
        space: {
          type: "string",
          description: "Optional space name (e.g. Private or a teamspace name).",
        },
      };

  return {
    name: "list_notes",
    description: fixedScope
      ? "List notes in the folder or space the user is currently viewing, newest first, including each note's ID, title, type, timestamps, preview, and whether it is empty."
      : "List notes in the user's library, a specific folder, or unfiled root notes, newest first. Use this to browse a folder, audit unfiled notes, or find empty/duplicate notes before organizing or deleting them.",
    parameters: {
      type: "object",
      properties: {
        ...filterProperties,
        note_type: {
          type: "string",
          enum: ["personal", "meeting", "upload"],
          description: "Optional note type filter",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIST_LIMIT,
          description: `Maximum number of notes to return (default ${DEFAULT_LIST_LIMIT}, max ${MAX_LIST_LIMIT})`,
        },
      },
      additionalProperties: false,
    },
    readOnly: true,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const authGeneration = getValidatedAuthGeneration();
      const isCurrent = (): boolean =>
        !context?.signal.aborted && getValidatedAuthGeneration() === authGeneration;
      if (!isCurrent()) return CANCELLED_LIST;

      const limit =
        typeof args.limit === "number" && Number.isFinite(args.limit)
          ? Math.min(Math.max(Math.floor(args.limit), 1), MAX_LIST_LIMIT)
          : DEFAULT_LIST_LIMIT;
      const noteType =
        typeof args.note_type === "string" && NOTE_TYPES.has(args.note_type)
          ? args.note_type
          : null;
      const unfiled = fixedScope ? false : args.unfiled === true;
      const folderName =
        !fixedScope && typeof args.folder === "string" && args.folder.trim()
          ? args.folder.trim()
          : undefined;
      const spaceName =
        !fixedScope && typeof args.space === "string" && args.space.trim()
          ? args.space.trim()
          : undefined;

      if (unfiled && folderName) {
        return {
          success: false,
          data: null,
          displayText: "Pass either folder or unfiled: true, not both",
        };
      }

      try {
        const [allSpaces, allFolders] = await Promise.all([
          window.electronAPI.getSpaces?.() ?? Promise.resolve([]),
          window.electronAPI.getFolders?.() ?? Promise.resolve([]),
        ]);
        if (!isCurrent()) return CANCELLED_LIST;

        const spaces = allSpaces.filter((s) => scopeSpaceIds.has(s.id));
        let selectedSpace: SpaceItem | undefined;
        let targetSpaceIds: number[];

        if (fixedScope) {
          selectedSpace = spaces.find((s) => s.id === fixedScope.spaceId);
          targetSpaceIds = selectedSpace ? [selectedSpace.id] : [];
        } else if (spaceName) {
          const resolved = resolveSpace(spaces, spaceName);
          if (!resolved.error) {
            selectedSpace = resolved.space;
            targetSpaceIds =
              selectedSpace.kind === "private"
                ? spaces.filter((s) => s.kind === "private").map((s) => s.id)
                : [selectedSpace.id];
          } else if (namesPrivate(spaceName)) {
            targetSpaceIds = spaces.filter((s) => s.kind === "private").map((s) => s.id);
            selectedSpace = spaces.find((s) => s.kind === "private");
          } else {
            return { success: false, data: null, displayText: resolved.error };
          }
        } else {
          targetSpaceIds = [...scopeSpaceIds];
        }

        if (targetSpaceIds.length === 0) {
          return {
            success: true,
            data: JSON.stringify({ count: 0, notes: [] }),
            displayText: "No notes found",
          };
        }

        const scopedFolders = allFolders.filter((f) => targetSpaceIds.includes(f.space_id));
        let folderId: number | null = fixedScope?.folderId ?? null;
        let resolvedFolderLabel: string | null = null;

        if (folderName) {
          const matched = findFolder(scopedFolders, folderName);
          if (!matched) {
            return {
              success: false,
              data: null,
              displayText: `Folder "${folderName}" not found. ${availableFolders(scopedFolders)}`,
            };
          }
          folderId = matched.id;
          targetSpaceIds = [matched.space_id];
          selectedSpace = spaces.find((s) => s.id === matched.space_id) ?? selectedSpace;
        }

        const labelByFolderId = new Map(
          folderLabels(allFolders.filter((f) => scopeSpaceIds.has(f.space_id))).map(
            ({ folder, label }) => [folder.id, label]
          )
        );
        if (folderId != null) {
          resolvedFolderLabel = labelByFolderId.get(folderId) ?? folderName ?? null;
        }

        let rawNotes: NoteItem[];
        if (folderId != null) {
          rawNotes = await window.electronAPI.getNotes(
            noteType,
            limit,
            folderId,
            null,
            targetSpaceIds
          );
        } else if (unfiled || (fixedScope && fixedScope.folderId == null)) {
          // database.js treats (folderId = null, spaceId != null) as root-only (folder_id IS NULL).
          const perSpace = await Promise.all(
            targetSpaceIds.map((sid) =>
              window.electronAPI.getNotes(noteType, limit, null, sid, [sid])
            )
          );
          rawNotes = perSpace
            .flat()
            .filter((note) => note.folder_id == null)
            .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")))
            .slice(0, limit);
        } else {
          rawNotes = await window.electronAPI.getNotes(noteType, limit, null, null, targetSpaceIds);
        }

        if (!isCurrent()) return CANCELLED_LIST;
        const inScope = rawNotes.filter(
          (note) => !note.deleted_at && targetSpaceIds.includes(note.space_id)
        );
        await options.protectNotes?.(inScope);
        if (!isCurrent()) return CANCELLED_LIST;

        const spaceNameById = new Map(spaces.map((s) => [s.id, s.name]));
        const notes = inScope.map((note) => ({
          id: note.id,
          title: withoutAttendeesFence(note.title),
          folder_id: note.folder_id,
          folder: note.folder_id == null ? null : (labelByFolderId.get(note.folder_id) ?? null),
          space: spaceNameById.get(note.space_id) ?? null,
          type: note.note_type,
          empty: isNoteEmpty(note),
          created_at: note.created_at,
          updated_at: note.updated_at,
          preview: withoutAttendeesFence(
            (note.enhanced_content || note.content || "").slice(0, PREVIEW_LENGTH)
          ),
        }));

        const where = resolvedFolderLabel
          ? ` in "${resolvedFolderLabel}"`
          : unfiled
            ? " (unfiled)"
            : selectedSpace
              ? ` in ${selectedSpace.name}`
              : "";
        const displayText =
          notes.length === 0
            ? `No notes${where}`
            : `Listed ${notes.length} ${notes.length === 1 ? "note" : "notes"}${where}`;

        return {
          success: true,
          data: JSON.stringify({ count: notes.length, notes }),
          displayText,
        };
      } catch (error) {
        return {
          success: false,
          data: null,
          displayText: `Failed to list notes: ${(error as Error).message}`,
        };
      }
    },
  };
}
