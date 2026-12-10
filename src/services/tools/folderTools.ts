import { joinFolderPath, splitFolderPath } from "../../components/notes/shared";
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
  resolveSpace,
} from "./utils";

function failure(displayText: string): ToolResult {
  return { success: false, data: null, displayText };
}

function resolveScopedFolder(
  folders: FolderItem[],
  spaces: SpaceItem[],
  folderName: string,
  spaceName?: string
): { folder: FolderItem; space: SpaceItem | undefined; error?: undefined } | { error: string } {
  let candidateSpaces = spaces;
  if (spaceName?.trim()) {
    const resolved = resolveSpace(spaces, spaceName);
    if (!resolved.error) {
      candidateSpaces =
        resolved.space.kind === "private"
          ? spaces.filter((s) => s.kind === "private")
          : [resolved.space];
    } else if (namesPrivate(spaceName)) {
      candidateSpaces = spaces.filter((s) => s.kind === "private");
      if (candidateSpaces.length === 0) return { error: resolved.error };
    } else {
      return { error: resolved.error };
    }
  }

  const spaceIds = new Set(candidateSpaces.map((s) => s.id));
  const candidates = folders.filter((f) => spaceIds.has(f.space_id));
  const trimmed = folderName.trim();
  const normalized = trimmed.toLowerCase();

  // Check for ambiguity across multiple spaces when space was omitted.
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

export function createCreateFolderTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);
  const activeWorkspaceId =
    scope.privateWorkspaceId !== undefined ? scope.privateWorkspaceId : readActiveWorkspaceId();

  return {
    name: "create_folder",
    description:
      'Create a new note folder or subfolder (e.g. "Projects" or "Projects / Q1", or pass parent_folder). Call list_folders first to avoid creating near-duplicates. Omit space for Private; creating a folder in a teamspace asks the user to confirm first.',
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            'Name of the new folder, or "Parent / Child" to create a subfolder under an existing top-level folder',
        },
        parent_folder: {
          type: "string",
          description: "Optional existing top-level folder name to nest this subfolder under",
        },
        space: {
          type: "string",
          description: "Omit for Private, or pass a scoped teamspace name",
        },
      },
      required: ["name"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const rawName = typeof args.name === "string" ? args.name.trim() : "";
      const rawParent = typeof args.parent_folder === "string" ? args.parent_folder.trim() : "";
      const spaceName = typeof args.space === "string" ? args.space.trim() : "";
      if (!rawName) return failure("Folder name cannot be empty");

      try {
        const writeGuard = await captureNoteWriteGuard(scope);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const allSpaces = (await window.electronAPI.getSpaces?.()) ?? [];
        const scopedSpaces = allSpaces.filter((s) => scopeSpaceIds.has(s.id));
        let targetSpaceId: number | null = null;
        let teamSpace: SpaceItem | undefined;

        if (spaceName) {
          const teamspaces = scopedSpaces.filter((s) => s.kind === "team");
          const resolved = resolveSpace(teamspaces, spaceName);
          if (!resolved.error) {
            teamSpace = resolved.space;
            targetSpaceId = teamSpace.id;
          } else if (!namesPrivate(spaceName)) {
            return failure(resolved.error);
          }
        }

        if (targetSpaceId == null) {
          targetSpaceId = await activePrivateSpaceId(
            activeWorkspaceId,
            scopeSpaceIds,
            scope.privateCreationAllowed
          );
          if (targetSpaceId == null) {
            return failure("The turn's private note scope is unavailable");
          }
        }

        const spaceFolders = await window.electronAPI.getFolders(targetSpaceId);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const fullLabel = rawParent ? joinFolderPath(rawParent, rawName) : rawName;
        const already = findFolder(spaceFolders, fullLabel);
        if (already) {
          return {
            success: true,
            data: { id: already.id, name: already.name, alreadyExisted: true },
            displayText: `Folder "${fullLabel}" already exists`,
          };
        }

        const split = rawParent
          ? { parentName: rawParent, name: rawName }
          : splitFolderPath(rawName);
        if (split) {
          const parent = spaceFolders.find(
            (f) =>
              f.parent_folder_id == null && f.name.toLowerCase() === split.parentName.toLowerCase()
          );
          if (!parent) {
            return failure(
              `Parent folder "${split.parentName}" not found. ${availableFolders(spaceFolders)}`
            );
          }
        }

        if (teamSpace) {
          const refused = await confirmDestructiveAction(context, {
            prompt: `Create folder "${fullLabel}" in teamspace "${teamSpace.name}" (visible to team members)?`,
            confirmLabel: "Create folder",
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
      } catch (error) {
        return failure(`Failed to create folder: ${(error as Error).message}`);
      }
    },
  };
}

export function createUpdateFolderTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);

  return {
    name: "update_folder",
    description:
      "Rename a note folder, nest it under a top-level parent folder, promote a subfolder to top-level (unparent: true), or move a folder to another space. Built-in default folders cannot be renamed or moved.",
    parameters: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: 'Current folder name or "Parent / Child" label',
        },
        space: {
          type: "string",
          description: "Optional space name if needed to disambiguate the folder",
        },
        new_name: {
          type: "string",
          description: "New name for the folder",
        },
        parent_folder: {
          type: "string",
          description: "Top-level folder in the same space to nest this folder under",
        },
        unparent: {
          type: "boolean",
          description: "True to promote a subfolder to a top-level folder",
        },
        target_space: {
          type: "string",
          description:
            "Target space name (e.g. Private or a teamspace) to move the folder and its notes into",
        },
      },
      required: ["folder"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const folderArg = typeof args.folder === "string" ? args.folder.trim() : "";
      const spaceArg = typeof args.space === "string" ? args.space.trim() : undefined;
      const newName = typeof args.new_name === "string" ? args.new_name.trim() : "";
      const parentArg = typeof args.parent_folder === "string" ? args.parent_folder.trim() : "";
      const unparent = args.unparent === true;
      const targetSpaceArg = typeof args.target_space === "string" ? args.target_space.trim() : "";

      if (!folderArg) return failure("Provide the folder name to update");
      if (parentArg && unparent) {
        return failure("Pass either parent_folder or unparent: true, not both");
      }
      if (!newName && !parentArg && !unparent && !targetSpaceArg) {
        return failure(
          "Provide at least one change: new_name, parent_folder, unparent: true, or target_space"
        );
      }

      try {
        const writeGuard = await captureNoteWriteGuard(scope);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const [allFolders, allSpaces] = await Promise.all([
          window.electronAPI.getFolders(),
          window.electronAPI.getSpaces?.() ?? Promise.resolve([]),
        ]);
        const scopedSpaces = allSpaces.filter((s) => scopeSpaceIds.has(s.id));
        const scopedFolders = allFolders.filter((f) => scopeSpaceIds.has(f.space_id));

        const located = resolveScopedFolder(scopedFolders, scopedSpaces, folderArg, spaceArg);
        if ("error" in located) return failure(located.error);
        const { folder, space: currentSpace } = located;

        if (folder.is_default && (newName || targetSpaceArg)) {
          return failure(
            `"${folder.name}" is a built-in default folder and cannot be renamed or moved`
          );
        }

        let destinationSpace: SpaceItem | undefined;
        if (targetSpaceArg) {
          const resolved = resolveSpace(scopedSpaces, targetSpaceArg);
          if (!resolved.error) {
            destinationSpace = resolved.space;
          } else if (namesPrivate(targetSpaceArg)) {
            destinationSpace = scopedSpaces.find((s) => s.kind === "private");
            if (!destinationSpace) return failure(resolved.error);
          } else {
            return failure(resolved.error);
          }
        }

        const touchesTeam = currentSpace?.kind === "team" || destinationSpace?.kind === "team";
        if (touchesTeam) {
          const summaryParts = [
            newName ? `rename to "${newName}"` : "",
            parentArg ? `nest under "${parentArg}"` : "",
            unparent ? "promote to top-level" : "",
            destinationSpace ? `move to "${destinationSpace.name}"` : "",
          ].filter(Boolean);
          const refused = await confirmDestructiveAction(context, {
            prompt: `Update folder "${folder.name}" (${summaryParts.join(", ")})? Teamspace members will see this change.`,
            confirmLabel: "Update folder",
          });
          if (refused) return refused;
        }

        const changesDone: string[] = [];
        context?.onNoteWrite?.();

        let activeSpaceId = folder.space_id;
        if (destinationSpace && destinationSpace.id !== folder.space_id) {
          const moved = await window.electronAPI.moveFolderToSpace(folder.id, destinationSpace.id);
          if (!moved.success)
            return failure(moved.error || "Could not move folder to target space");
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
      } catch (error) {
        return failure(`Failed to update folder: ${(error as Error).message}`);
      }
    },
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

export function createDeleteFolderTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);

  return {
    name: "delete_folder",
    description:
      "Delete a note folder (and any subfolders) after user confirmation. If the folder contains notes, you MUST specify how to handle them: unfile_notes: true to keep the notes at the space root, move_notes_to to relocate them into another folder first, or delete_contents: true only when the user wants every note inside permanently deleted too. Built-in default folders cannot be deleted.",
    parameters: {
      type: "object",
      properties: {
        folder: {
          type: "string",
          description: 'Folder name or "Parent / Child" label to delete',
        },
        space: {
          type: "string",
          description: "Optional space name to disambiguate the folder",
        },
        unfile_notes: {
          type: "boolean",
          description:
            "True to keep notes inside the folder by moving them out to the space root before deleting the folder",
        },
        move_notes_to: {
          type: "string",
          description:
            "Existing or new folder in the same space to move the folder's notes into before deleting it",
        },
        delete_contents: {
          type: "boolean",
          description:
            "True ONLY when the user wants all notes inside the folder (and its subfolders) permanently deleted along with the folder",
        },
      },
      required: ["folder"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(
      args: Record<string, unknown>,
      context?: ToolExecutionContext
    ): Promise<ToolResult> {
      const folderArg = typeof args.folder === "string" ? args.folder.trim() : "";
      const spaceArg = typeof args.space === "string" ? args.space.trim() : undefined;
      const unfileNotes = args.unfile_notes === true;
      const moveNotesTo = typeof args.move_notes_to === "string" ? args.move_notes_to.trim() : "";
      const deleteContents = args.delete_contents === true;

      if (!folderArg) return failure("Provide the folder name to delete");
      const modeCount = Number(unfileNotes) + Number(Boolean(moveNotesTo)) + Number(deleteContents);
      if (modeCount > 1) {
        return failure(
          "Pass at most one of unfile_notes: true, move_notes_to, or delete_contents: true"
        );
      }

      try {
        const writeGuard = await captureNoteWriteGuard(scope);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

        const [allFolders, allSpaces] = await Promise.all([
          window.electronAPI.getFolders(),
          window.electronAPI.getSpaces?.() ?? Promise.resolve([]),
        ]);
        const scopedSpaces = allSpaces.filter((s) => scopeSpaceIds.has(s.id));
        const scopedFolders = allFolders.filter((f) => scopeSpaceIds.has(f.space_id));

        const located = resolveScopedFolder(scopedFolders, scopedSpaces, folderArg, spaceArg);
        if ("error" in located) return failure(located.error);
        const { folder, space } = located;

        if (folder.is_default) {
          return failure(`"${folder.name}" is a built-in default folder and cannot be deleted`);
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
          return {
            success: false,
            data: null,
            displayText:
              `Folder "${folder.name}" contains ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"}` +
              (subfolders.length > 0
                ? ` across ${subfolders.length} ${subfolders.length === 1 ? "subfolder" : "subfolders"}`
                : "") +
              ". Deleting a folder directly deletes the notes inside it. Call delete_folder again with unfile_notes: true to keep the notes at the space root, move_notes_to to relocate them into another folder first, or delete_contents: true if the user wants the notes deleted too.",
          };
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

        const subfolderText =
          subfolders.length > 0
            ? ` and ${subfolders.length} ${subfolders.length === 1 ? "subfolder" : "subfolders"}`
            : "";
        const impactText =
          notesInside.length === 0
            ? " (empty)"
            : deleteContents
              ? ` and PERMANENTLY DELETE ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"} inside it`
              : moveNotesTo
                ? ` (moving ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"} to "${moveNotesTo}" first)`
                : ` (keeping ${notesInside.length} ${notesInside.length === 1 ? "note" : "notes"} unfiled at root)`;
        const spaceText = space?.kind === "team" ? ` in teamspace "${space.name}"` : "";

        const refused = await confirmDestructiveAction(context, {
          prompt: `Delete folder "${folder.name}"${subfolderText}${spaceText}${impactText}?`,
          confirmLabel:
            notesInside.length > 0 && deleteContents
              ? `Delete folder & ${notesInside.length} notes`
              : "Delete folder",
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
              {
                createIfMissing: true,
                writeGuard: latestGuard,
                signal: context?.signal,
              },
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
        return failure(`Failed to delete folder: ${(error as Error).message}`);
      }
    },
  };
}
