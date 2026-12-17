import { joinFolderPath, splitFolderPath } from "../../components/notes/shared";
import i18n from "../../i18n";
import type { FolderItem, NoteItem } from "../../types/electron";
import { confirmDestructiveAction } from "./destructiveConfirmation";
import type { NoteScope } from "./noteScope";
import { activePrivateSpaceId } from "./privateSpace";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import { availableFolders, findFolder, resolveFolderId } from "./utils";

const failure = (displayText: string): ToolResult => ({ success: false, data: null, displayText });

function resolveScopedFolder(
  folders: FolderItem[],
  folderName: string
): { folder: FolderItem; error?: undefined } | { error: string } {
  const trimmed = folderName.trim();
  const matched = findFolder(folders, trimmed);
  if (!matched) {
    return { error: `Folder "${trimmed}" not found. ${availableFolders(folders)}` };
  }
  return { folder: matched };
}

async function relocateNotesBeforeFolderDelete(
  notes: NoteItem[],
  targetFolderId: number | null
): Promise<string | null> {
  for (const note of notes) {
    const res = await window.electronAPI.updateNote(note.id, { folder_id: targetFolderId });
    if (!res.success) {
      return (
        res.error || `Could not relocate note "${note.title || note.id}" before folder deletion`
      );
    }
  }
  return null;
}

export function createManageFolderTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);

  return {
    name: "manage_folder",
    description:
      "Create, rename, nest/unparent, or delete a note folder. Call list_folders first to check existing folders and note_count. When action is delete and the folder contains notes, you MUST specify unfile_notes: true (keep notes at root), move_notes_to (relocate notes first), or delete_contents: true (permanently delete notes inside too). Built-in default folders cannot be renamed, moved, or deleted.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["create", "update", "delete"],
          description: "Folder operation to perform",
        },
        folder: {
          type: "string",
          description:
            'Target folder name or "Parent / Child" label (for create, the new folder name or path)',
        },
        new_name: {
          type: "string",
          description: "For update: new name for the folder",
        },
        parent_folder: {
          type: "string",
          description: "For create or update: existing top-level folder to nest under",
        },
        unparent: {
          type: "boolean",
          description: "For update: true to promote a subfolder to top-level",
        },
        unfile_notes: {
          type: "boolean",
          description:
            "For delete: true to preserve notes inside by moving them to the top level first",
        },
        move_notes_to: {
          type: "string",
          description: "For delete: existing or new folder to relocate notes into first",
        },
        delete_contents: {
          type: "boolean",
          description:
            "For delete: true ONLY when the user wants all notes inside permanently deleted too",
        },
      },
      required: ["action", "folder"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const action = typeof args.action === "string" ? args.action : "";
      const folderArg = typeof args.folder === "string" ? args.folder.trim() : "";
      const parentArg = typeof args.parent_folder === "string" ? args.parent_folder.trim() : "";

      if (action !== "create" && action !== "update" && action !== "delete") {
        return failure('Invalid action: pass "create", "update", or "delete"');
      }
      if (!folderArg) return failure("Folder name cannot be empty");

      try {
        const allFolders = await window.electronAPI.getFolders();
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const scopedFolders = allFolders.filter((f) => scopeSpaceIds.has(f.space_id));

        if (action === "create") {
          const targetSpaceId = await activePrivateSpaceId(scopeSpaceIds);
          if (targetSpaceId == null) return failure("The turn's note scope is unavailable");

          const spaceFolders = scopedFolders.filter((f) => f.space_id === targetSpaceId);
          const fullLabel = parentArg ? joinFolderPath(parentArg, folderArg) : folderArg;
          const already = findFolder(spaceFolders, fullLabel);
          if (already) {
            return {
              success: true,
              data: { id: already.id, name: already.name, alreadyExisted: true },
              displayText: `Folder "${fullLabel}" already exists`,
            };
          }

          const split = parentArg
            ? { parentName: parentArg, name: folderArg }
            : splitFolderPath(folderArg);
          if (split) {
            const parent = spaceFolders.find(
              (f) =>
                f.parent_folder_id == null &&
                f.name.toLowerCase() === split.parentName.toLowerCase()
            );
            if (!parent) {
              return failure(
                `Parent folder "${split.parentName}" not found. ${availableFolders(spaceFolders)}`
              );
            }
          }

          const resolved = await resolveFolderId(
            fullLabel,
            {
              createIfMissing: true,
              signal: context?.signal,
              onNoteWrite: context?.onNoteWrite,
            },
            targetSpaceId
          );
          if (resolved.error) return failure(resolved.error);

          return {
            success: true,
            data: {
              id: resolved.folderId,
              label: fullLabel,
              created: resolved.created,
            },
            displayText: resolved.created
              ? `Created folder "${fullLabel}"`
              : `Folder "${fullLabel}" already exists`,
          };
        }

        const located = resolveScopedFolder(scopedFolders, folderArg);
        if ("error" in located) return failure(located.error);
        const { folder } = located;

        if (action === "update") {
          const newName = typeof args.new_name === "string" ? args.new_name.trim() : "";
          const unparent = args.unparent === true;

          if (parentArg && unparent) {
            return failure("Pass either parent_folder or unparent: true, not both");
          }
          if (!newName && !parentArg && !unparent) {
            return failure(
              "Provide at least one change: new_name, parent_folder, or unparent: true"
            );
          }
          if (folder.is_default && newName) {
            return failure(
              `"${folder.name}" is a built-in default folder and cannot be renamed or moved`
            );
          }

          const changesDone: string[] = [];
          context?.onNoteWrite?.();

          if (parentArg || unparent) {
            let nextParentId: number | null = null;
            if (parentArg) {
              const spaceFolders = await window.electronAPI.getFolders(folder.space_id);
              const parent = spaceFolders.find(
                (f) =>
                  f.id !== folder.id &&
                  f.parent_folder_id == null &&
                  f.name.toLowerCase() === parentArg.toLowerCase()
              );
              if (!parent) {
                return failure(
                  `Top-level parent folder "${parentArg}" not found. ${availableFolders(spaceFolders)}`
                );
              }
              nextParentId = parent.id;
            }
            const reparented = await window.electronAPI.setFolderParent(folder.id, nextParentId);
            if (!reparented.success) {
              return failure(reparented.error || "Could not update parent folder");
            }
            changesDone.push(parentArg ? `nested under "${parentArg}"` : "promoted to top-level");
          }

          let finalName = folder.name;
          if (newName && newName !== folder.name) {
            const renamed = await window.electronAPI.renameFolder(folder.id, newName);
            if (!renamed.success) return failure(renamed.error || "Could not rename folder");
            finalName = renamed.folder?.name ?? newName;
            changesDone.push(`renamed "${folder.name}" → "${finalName}"`);
          }

          if (changesDone.length === 0) {
            return {
              success: true,
              data: { id: folder.id, name: finalName, unchanged: true },
              displayText: `Folder "${finalName}" is already up to date`,
            };
          }

          return {
            success: true,
            data: { id: folder.id, name: finalName, changes: changesDone },
            displayText: `Updated folder: ${changesDone.join("; ")}`,
          };
        }

        // action === "delete"
        if (folder.is_default) {
          return failure(`"${folder.name}" is a built-in default folder and cannot be deleted`);
        }

        const unfileNotes = args.unfile_notes === true;
        const moveNotesTo = typeof args.move_notes_to === "string" ? args.move_notes_to.trim() : "";
        const deleteContents = args.delete_contents === true;
        const modeCount =
          Number(unfileNotes) + Number(Boolean(moveNotesTo)) + Number(deleteContents);
        if (modeCount > 1) {
          return failure(
            "Pass at most one of unfile_notes: true, move_notes_to, or delete_contents: true"
          );
        }

        const subfolders = scopedFolders.filter((f) => f.parent_folder_id === folder.id);
        const affectedFolderIds = [folder.id, ...subfolders.map((s) => s.id)];
        const notesPerFolder = await Promise.all(
          affectedFolderIds.map((fid) =>
            window.electronAPI.getNotes(null, 100_000, fid, null, [folder.space_id])
          )
        );
        const notesInside = notesPerFolder
          .flat()
          .filter((n) => !n.deleted_at && n.space_id === folder.space_id);

        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        if (notesInside.length > 0 && modeCount === 0) {
          return failure(
            `Folder "${folder.name}" contains ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"}` +
              (subfolders.length > 0
                ? ` across ${subfolders.length} ${subfolders.length === 1 ? "subfolder" : "subfolders"}`
                : "") +
              '. Call manage_folder with action: "delete" and unfile_notes: true to keep the notes at the top level, move_notes_to to relocate them first, or delete_contents: true if the user wants the notes deleted too.'
          );
        }

        if (
          moveNotesTo &&
          affectedFolderIds.some((fid) => {
            const candidate = scopedFolders.find((f) => f.id === fid);
            return candidate?.name.toLowerCase() === moveNotesTo.toLowerCase();
          })
        ) {
          return failure("move_notes_to must name a different folder than the one being deleted");
        }

        const target =
          subfolders.length > 0
            ? i18n.t("agentMode.confirmation.folderTargetSubfolders", {
                folder: folder.name,
                count: subfolders.length,
              })
            : i18n.t("agentMode.confirmation.folderTargetSimple", {
                folder: folder.name,
              });
        const deletePrompt =
          notesInside.length === 0
            ? i18n.t("agentMode.confirmation.deleteFolderEmptyPrompt", { target })
            : deleteContents
              ? i18n.t("agentMode.confirmation.deleteFolderAndNotesPrompt", {
                  target,
                  count: notesInside.length,
                })
              : moveNotesTo
                ? i18n.t("agentMode.confirmation.deleteFolderMoveNotesPrompt", {
                    target,
                    count: notesInside.length,
                    destination: moveNotesTo,
                  })
                : i18n.t("agentMode.confirmation.deleteFolderUnfileNotesPrompt", {
                    target,
                    count: notesInside.length,
                  });

        const refused = await confirmDestructiveAction(context, {
          kind: "delete",
          prompt: deletePrompt,
          confirmLabel:
            notesInside.length > 0 && deleteContents
              ? i18n.t("agentMode.confirmation.deleteFolderWithNotesConfirm", {
                  count: notesInside.length,
                })
              : i18n.t("agentMode.confirmation.deleteFolderConfirm"),
        });
        if (refused) return refused;

        context?.onNoteWrite?.();
        let relocatedToLabel: string | null = null;

        if (notesInside.length > 0 && !deleteContents) {
          let targetFolderId: number | null = null;
          if (moveNotesTo) {
            const targetResolved = await resolveFolderId(
              moveNotesTo,
              { createIfMissing: true, signal: context?.signal },
              folder.space_id
            );
            if (targetResolved.error) return failure(targetResolved.error);
            if (affectedFolderIds.includes(targetResolved.folderId)) {
              return failure("Cannot move notes into the folder being deleted");
            }
            targetFolderId = targetResolved.folderId;
            relocatedToLabel = moveNotesTo;
          }
          const relocationError = await relocateNotesBeforeFolderDelete(
            notesInside,
            targetFolderId
          );
          if (relocationError) return failure(relocationError);
        }

        const deleted = await window.electronAPI.deleteFolder(folder.id);
        if (!deleted.success) {
          return failure(deleted.error || `Could not delete folder "${folder.name}"`);
        }

        const outcomeDetail =
          notesInside.length === 0
            ? ""
            : deleteContents
              ? ` and ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"}`
              : relocatedToLabel
                ? ` (moved ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"} to "${relocatedToLabel}")`
                : ` (unfiled ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"} to root)`;

        return {
          success: true,
          data: {
            deletedFolderId: folder.id,
            name: folder.name,
            relocatedNotes: deleteContents ? 0 : notesInside.length,
            deletedNotes: deleteContents ? notesInside.length : 0,
          },
          displayText: `Deleted folder "${folder.name}"${outcomeDetail}`,
        };
      } catch (error) {
        return failure(`Failed to ${action} folder: ${(error as Error).message}`);
      }
    },
  };
}
