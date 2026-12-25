import { joinFolderPath, splitFolderPath } from "../../components/notes/shared";
import i18n from "../../i18n";
import { syncService } from "../SyncService.js";
import { readActiveWorkspaceId } from "../../stores/workspaceStore";
import type { FolderItem, NoteItem, NoteWriteGuard, SpaceItem } from "../../types/electron";
import { confirmDestructiveAction } from "./destructiveConfirmation";
import { captureNoteWriteGuard, type NoteScope } from "./noteScope";
import { activePrivateSpaceId } from "./privateSpace";
import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import {
  availableFolders,
  findFolder,
  folderLabels,
  namesPrivate,
  resolveFolderId,
  resolveScopedSpace,
  resolveSpace,
} from "./utils";

const failure = (displayText: string): ToolResult => ({ success: false, data: null, displayText });

function resolveScopedFolder(
  folders: FolderItem[],
  spaces: SpaceItem[],
  folderName: string,
  spaceName?: string
): { folder: FolderItem; space: SpaceItem | undefined; error?: undefined } | { error: string } {
  let candidateSpaces = spaces;
  if (spaceName?.trim()) {
    const resolved = resolveScopedSpace(spaces, spaceName);
    if (resolved.error) return { error: resolved.error };
    candidateSpaces =
      resolved.space.kind === "private"
        ? spaces.filter((s) => s.kind === "private")
        : [resolved.space];
  }

  const spaceIds = new Set(candidateSpaces.map((s) => s.id));
  const candidates = folders.filter((f) => spaceIds.has(f.space_id));
  const trimmed = folderName.trim();
  const normalized = trimmed.toLowerCase();

  if (!spaceName?.trim()) {
    const labeled = folderLabels(candidates);
    const exactMatches = candidates.filter((f) => f.name.toLowerCase() === normalized);
    const labelMatches = labeled
      .filter(({ label }) => label.toLowerCase() === normalized)
      .map(({ folder }) => folder);
    const matches = exactMatches.length > 0 ? exactMatches : labelMatches;
    const distinctSpaces = new Set(matches.map((m) => m.space_id));
    if (distinctSpaces.size > 1) {
      const spaceNames = [...distinctSpaces]
        .map((id) => spaces.find((s) => s.id === id)?.name ?? String(id))
        .join(", ");
      return {
        error: `Folder "${trimmed}" exists in multiple spaces (${spaceNames}). Pass space to disambiguate.`,
      };
    }
  }

  const matched = findFolder(candidates, trimmed);
  if (!matched) {
    return { error: `Folder "${trimmed}" not found. ${availableFolders(candidates)}` };
  }
  return {
    folder: matched,
    space: spaces.find((s) => s.id === matched.space_id),
  };
}

async function relocateNotesBeforeFolderDelete(
  notes: NoteItem[],
  targetFolderId: number | null,
  writeGuard: NoteWriteGuard | undefined
): Promise<string | null> {
  for (const note of notes) {
    const res = await window.electronAPI.updateNote(
      note.id,
      { folder_id: targetFolderId },
      writeGuard ? { writeGuard } : undefined
    );
    if (!res.success) {
      return (
        res.error || `Could not relocate note "${note.title || note.id}" before folder deletion`
      );
    }
    syncService.debouncedPush("note", note.id);
  }
  return null;
}

export function createManageFolderTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);
  const activeWorkspaceId =
    scope.privateWorkspaceId !== undefined ? scope.privateWorkspaceId : readActiveWorkspaceId();

  return {
    name: "manage_folder",
    description:
      "Create, rename, nest/unparent, move across spaces, or delete a note folder. Call list_folders first to check existing folders and note_count. When action is delete and the folder contains notes, you MUST specify unfile_notes: true (keep notes at root), move_notes_to (relocate notes first), or delete_contents: true (permanently delete notes inside too). Built-in default folders cannot be renamed, moved, or deleted.",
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
        space: {
          type: "string",
          description: "Optional space name (omit for Private, or pass a teamspace name)",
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
        target_space: {
          type: "string",
          description: "For update: space name to move the folder and its notes into",
        },
        unfile_notes: {
          type: "boolean",
          description:
            "For delete: true to preserve notes inside by moving them to the space root first",
        },
        move_notes_to: {
          type: "string",
          description:
            "For delete: existing or new folder in the same space to relocate notes into first",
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
      const spaceArg = typeof args.space === "string" ? args.space.trim() : "";
      const parentArg = typeof args.parent_folder === "string" ? args.parent_folder.trim() : "";

      if (action !== "create" && action !== "update" && action !== "delete") {
        return failure('Invalid action: pass "create", "update", or "delete"');
      }
      if (!folderArg) return failure("Folder name cannot be empty");

      try {
        const writeGuard = await captureNoteWriteGuard(scope);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const [allFolders, allSpaces] = await Promise.all([
          window.electronAPI.getFolders(),
          window.electronAPI.getSpaces?.() ?? Promise.resolve([]),
        ]);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const scopedSpaces = allSpaces.filter((s) => scopeSpaceIds.has(s.id));
        const scopedFolders = allFolders.filter((f) => scopeSpaceIds.has(f.space_id));

        if (action === "create") {
          let targetSpaceId: number | null = null;
          let teamSpace: SpaceItem | undefined;
          if (spaceArg) {
            const teamspaces = scopedSpaces.filter((s) => s.kind === "team");
            const resolved = resolveSpace(teamspaces, spaceArg);
            if (!resolved.error) {
              teamSpace = resolved.space;
              targetSpaceId = teamSpace.id;
            } else if (!namesPrivate(spaceArg)) {
              return failure(resolved.error);
            }
          }
          if (targetSpaceId == null) {
            targetSpaceId = await activePrivateSpaceId(
              activeWorkspaceId,
              scopeSpaceIds,
              scope.privateCreationAllowed
            );
            if (targetSpaceId == null)
              return failure("The turn's private note scope is unavailable");
          }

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

          if (teamSpace) {
            const refused = await confirmDestructiveAction(context, {
              kind: "action",
              prompt: i18n.t("agentMode.confirmation.createFolderTeamspacePrompt", {
                folder: fullLabel,
                space: teamSpace.name,
              }),
              confirmLabel: i18n.t("agentMode.confirmation.createFolderConfirm"),
            });
            if (refused) return refused;
          }

          const resolved = await resolveFolderId(
            fullLabel,
            {
              createIfMissing: true,
              writeGuard,
              signal: context?.signal,
              onNoteWrite: context?.onNoteWrite,
            },
            targetSpaceId
          );
          if (resolved.error) return failure(resolved.error);

          syncService.debouncedPush("folder", resolved.folderId);
          return {
            success: true,
            data: {
              id: resolved.folderId,
              label: fullLabel,
              created: resolved.created,
              space: teamSpace?.name ?? null,
            },
            displayText: resolved.created
              ? `Created folder "${fullLabel}"${teamSpace ? ` in ${teamSpace.name}` : ""}`
              : `Folder "${fullLabel}" already exists`,
          };
        }

        const located = resolveScopedFolder(
          scopedFolders,
          scopedSpaces,
          folderArg,
          spaceArg || undefined
        );
        if ("error" in located) return failure(located.error);
        const { folder, space } = located;

        if (action === "update") {
          const newName = typeof args.new_name === "string" ? args.new_name.trim() : "";
          const unparent = args.unparent === true;
          const targetSpaceArg =
            typeof args.target_space === "string" ? args.target_space.trim() : "";

          if (parentArg && unparent) {
            return failure("Pass either parent_folder or unparent: true, not both");
          }
          if (!newName && !parentArg && !unparent && !targetSpaceArg) {
            return failure(
              "Provide at least one change: new_name, parent_folder, unparent: true, or target_space"
            );
          }
          if (folder.is_default && (newName || targetSpaceArg)) {
            return failure(
              `"${folder.name}" is a built-in default folder and cannot be renamed or moved`
            );
          }

          let destinationSpace: SpaceItem | undefined;
          if (targetSpaceArg) {
            const resolved = resolveScopedSpace(scopedSpaces, targetSpaceArg);
            if (resolved.error) return failure(resolved.error);
            destinationSpace = resolved.space;
          }

          if (space?.kind === "team" || destinationSpace?.kind === "team") {
            const summaryParts = [
              newName ? i18n.t("agentMode.confirmation.folderChangeRename", { name: newName }) : "",
              parentArg
                ? i18n.t("agentMode.confirmation.folderChangeNest", { parent: parentArg })
                : "",
              unparent ? i18n.t("agentMode.confirmation.folderChangeUnparent") : "",
              destinationSpace
                ? i18n.t("agentMode.confirmation.folderChangeMoveSpace", {
                    space: destinationSpace.name,
                  })
                : "",
            ].filter(Boolean);
            const refused = await confirmDestructiveAction(context, {
              kind: "action",
              prompt: i18n.t("agentMode.confirmation.updateFolderTeamspacePrompt", {
                folder: folder.name,
                changes: summaryParts.join(", "),
              }),
              confirmLabel: i18n.t("agentMode.confirmation.updateFolderConfirm"),
            });
            if (refused) return refused;
          }

          const changesDone: string[] = [];
          context?.onNoteWrite?.();

          let activeSpaceId = folder.space_id;
          if (destinationSpace && destinationSpace.id !== folder.space_id) {
            const moved = await window.electronAPI.moveFolderToSpace(
              folder.id,
              destinationSpace.id
            );
            if (!moved.success) {
              return failure(moved.error || "Could not move folder to target space");
            }
            activeSpaceId = destinationSpace.id;
            changesDone.push(`moved to ${destinationSpace.name}`);
          }

          if (parentArg || unparent) {
            let nextParentId: number | null = null;
            if (parentArg) {
              const spaceFolders = await window.electronAPI.getFolders(activeSpaceId);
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
            const reparented = await window.electronAPI.setFolderParent(
              folder.id,
              nextParentId,
              writeGuard
            );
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

          if (destinationSpace) syncService.requestSyncAll("manual");
          else syncService.debouncedPush("folder", folder.id);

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

        if (notesInside.length > 0) {
          await scope.protectNotes?.(notesInside);
        } else if (space?.kind === "private") {
          await scope.protectNotes?.([], true);
        }
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        if (notesInside.length > 0 && modeCount === 0) {
          return failure(
            `Folder "${folder.name}" contains ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"}` +
              (subfolders.length > 0
                ? ` across ${subfolders.length} ${subfolders.length === 1 ? "subfolder" : "subfolders"}`
                : "") +
              '. Call manage_folder with action: "delete" and unfile_notes: true to keep the notes at the space root, move_notes_to to relocate them first, or delete_contents: true if the user wants the notes deleted too.'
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
            ? space?.kind === "team"
              ? i18n.t("agentMode.confirmation.folderTargetSubfoldersTeam", {
                  folder: folder.name,
                  count: subfolders.length,
                  space: space.name,
                })
              : i18n.t("agentMode.confirmation.folderTargetSubfolders", {
                  folder: folder.name,
                  count: subfolders.length,
                })
            : space?.kind === "team"
              ? i18n.t("agentMode.confirmation.folderTargetTeam", {
                  folder: folder.name,
                  space: space.name,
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

        const latestGuard = await captureNoteWriteGuard(scope);
        if ((writeGuard || latestGuard) && latestGuard?.accountId !== writeGuard?.accountId) {
          return failure("Account changed before deletion; nothing was deleted");
        }

        context?.onNoteWrite?.();
        let relocatedToLabel: string | null = null;

        if (notesInside.length > 0 && !deleteContents) {
          let targetFolderId: number | null = null;
          if (moveNotesTo) {
            const targetResolved = await resolveFolderId(
              moveNotesTo,
              { createIfMissing: true, writeGuard: latestGuard, signal: context?.signal },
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
            targetFolderId,
            latestGuard
          );
          if (relocationError) return failure(relocationError);
        }

        const deleted = await window.electronAPI.deleteFolder(folder.id);
        if (!deleted.success) {
          return failure(deleted.error || `Could not delete folder "${folder.name}"`);
        }

        syncService.requestSyncAll("manual");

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
