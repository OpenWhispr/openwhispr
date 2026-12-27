import i18n from "../../i18n";
import { NoteSharingService } from "../NoteSharingService";
import { syncService } from "../SyncService.js";
import type { NoteItem } from "../../types/electron";
import { withoutAttendeesFence } from "../../utils/noteAttendees";
import { confirmDestructiveAction } from "./destructiveConfirmation";
import { othersCanRead, resolveNoteAudience, type NoteAudience } from "./noteAudience";
import { captureNoteWriteGuard, noteScopeCheck, type NoteScope } from "./noteScope";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";

const MAX_DELETE_NOTES_BATCH = 25;

function parseNoteIds(args: Record<string, unknown>): number[] | null {
  const parseOne = (value: unknown): number | null => {
    const num =
      typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value.trim()) : value;
    return typeof num === "number" && Number.isSafeInteger(num) && num > 0 ? num : null;
  };

  const collected: number[] = [];
  if (args.id !== undefined && args.id !== null) {
    const single = parseOne(args.id);
    if (single === null) return null;
    collected.push(single);
  }
  if (args.ids !== undefined && args.ids !== null) {
    if (!Array.isArray(args.ids)) return null;
    for (const raw of args.ids) {
      const parsed = parseOne(raw);
      if (parsed === null) return null;
      collected.push(parsed);
    }
  }
  return [...new Set(collected)];
}

function formatNoteTitle(note: NoteItem): string {
  const clean = withoutAttendeesFence(note.title ?? "").trim();
  return clean || i18n.t("agentMode.confirmation.untitledNote", { id: note.id });
}

export function createDeleteNoteTool(scope: NoteScope): ToolDefinition {
  const inScope = noteScopeCheck(scope);
  return {
    name: "delete_note",
    description:
      "Permanently delete one or more notes by ID after the user confirms on a prompt card. Pass id for a single note or ids to batch-delete up to 25 notes in one confirmation. Use search_notes or list_notes first if note IDs are unknown.",
    parameters: {
      type: "object",
      properties: {
        id: {
          type: "number",
          description: "Single note ID to delete",
        },
        ids: {
          type: "array",
          maxItems: MAX_DELETE_NOTES_BATCH,
          items: { type: "number" },
          description: `Batch of note IDs to delete together (up to ${MAX_DELETE_NOTES_BATCH})`,
        },
      },
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const ids = parseNoteIds(args);
      if (!ids || ids.length === 0) {
        return {
          success: false,
          data: null,
          displayText: "Provide a valid positive integer note id or non-empty ids array",
        };
      }
      if (ids.length > MAX_DELETE_NOTES_BATCH) {
        return {
          success: false,
          data: null,
          displayText: `Can delete at most ${MAX_DELETE_NOTES_BATCH} notes at once`,
        };
      }

      try {
        const writeGuard = await captureNoteWriteGuard(scope);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const notes: NoteItem[] = [];
        for (const id of ids) {
          const note = await window.electronAPI.getNote(id);
          if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
          if (!note || note.deleted_at || !inScope(note)) {
            return {
              success: false,
              data: null,
              displayText: `Note with ID ${id} not found`,
            };
          }
          notes.push(note);
        }

        await scope.protectNotes?.(notes);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const spaces = (await window.electronAPI.getSpaces?.()) ?? [];
        const spaceById = new Map(spaces.map((s) => [s.id, s]));
        const audiences: NoteAudience[] = await Promise.all(
          notes.map((note) =>
            resolveNoteAudience(
              spaceById.get(note.space_id),
              note,
              NoteSharingService.getShareAudienceState,
              context?.signal
            )
          )
        );
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const sharedCount = audiences.filter(othersCanRead).length;
        const titles = notes.slice(0, 4).map((note) => `"${formatNoteTitle(note)}"`);
        const moreCount = notes.length - titles.length;
        const titlesList =
          moreCount > 0
            ? i18n.t("agentMode.confirmation.titlesAndMore", {
                titles: titles.join(", "),
                more: moreCount,
              })
            : titles.join(", ");
        const prompt =
          notes.length === 1
            ? sharedCount > 0
              ? i18n.t("agentMode.confirmation.deleteNoteSingleSharedPrompt", {
                  title: formatNoteTitle(notes[0]),
                })
              : i18n.t("agentMode.confirmation.deleteNoteSinglePrompt", {
                  title: formatNoteTitle(notes[0]),
                })
            : sharedCount === 0
              ? i18n.t("agentMode.confirmation.deleteNotesBatchPrompt", {
                  count: notes.length,
                  titles: titlesList,
                })
              : sharedCount === notes.length
                ? i18n.t("agentMode.confirmation.deleteNotesBatchAllSharedPrompt", {
                    count: notes.length,
                    titles: titlesList,
                  })
                : i18n.t("agentMode.confirmation.deleteNotesBatchSomeSharedPrompt", {
                    count: notes.length,
                    titles: titlesList,
                    sharedCount,
                  });

        const refused = await confirmDestructiveAction(context, {
          kind: "delete",
          prompt,
          confirmLabel:
            notes.length === 1
              ? i18n.t("agentMode.confirmation.deleteNoteSingleConfirm")
              : i18n.t("agentMode.confirmation.deleteNotesBatchConfirm", {
                  count: notes.length,
                }),
        });
        if (refused) return refused;

        const latestGuard = await captureNoteWriteGuard(scope);
        if ((writeGuard || latestGuard) && latestGuard?.accountId !== writeGuard?.accountId) {
          return {
            success: false,
            data: null,
            displayText: "Account changed before deletion; nothing was deleted",
          };
        }

        const deletedIds: number[] = [];
        const deletedTitles: string[] = [];
        context?.onNoteWrite?.();
        for (const note of notes) {
          if (context?.signal.aborted) break;
          const fresh = await window.electronAPI.getNote(note.id);
          if (!fresh || fresh.deleted_at || !inScope(fresh)) continue;
          const res = await window.electronAPI.deleteNote(note.id);
          if (res?.success) {
            deletedIds.push(note.id);
            deletedTitles.push(formatNoteTitle(note));
          }
        }

        if (deletedIds.length === 0) {
          return {
            success: false,
            data: null,
            displayText: "Could not delete the requested note(s)",
          };
        }

        syncService.requestSyncAll("manual");

        const displayText =
          deletedIds.length === 1
            ? `Deleted note: "${deletedTitles[0]}"`
            : `Deleted ${deletedIds.length} notes: ${deletedTitles
                .slice(0, 3)
                .map((t) => `"${t}"`)
                .join(
                  ", "
                )}${deletedTitles.length > 3 ? ` and ${deletedTitles.length - 3} more` : ""}`;

        return {
          success: true,
          data: { deletedIds, count: deletedIds.length },
          displayText,
        };
      } catch (error) {
        return {
          success: false,
          data: null,
          displayText: `Failed to delete note: ${(error as Error).message}`,
        };
      }
    },
  };
}
