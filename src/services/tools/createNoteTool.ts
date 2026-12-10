import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import {
  guardApprovedDestination,
  planFolder,
  resolveApprovedFolder,
  resolveFolderId,
  resolveSpace,
  teamspaceMatches,
} from "./utils";
import { syncService } from "../SyncService.js";
import { readActiveWorkspaceId } from "../../stores/workspaceStore";
import { listedDefaultWorkspaceId } from "../../lib/assistantNoteScope";
import { knownDefaultWorkspaceId } from "../../lib/workspaceSelection";
import i18n from "../../i18n";
import { captureNoteWriteGuard, type NoteScope } from "./noteScope";
import { requestNoteApproval, type NoteCommitResult } from "../../stores/noteApprovalStore";
import {
  MAX_NOTE_CARDS_PER_ANSWER,
  NOTE_CARD_SLOT,
  approvalAudience,
  approvalUnavailableResult,
  failedNoteWrite,
  noteCardResult,
} from "./noteApproval";
import type { NoteItem, NoteWriteGuard, SpaceItem } from "../../types/electron";

// "Personal" (the name older builds gave it), "Private" or the UI language's name for it.
function namesPrivate(spaceName: string): boolean {
  const name = spaceName.trim().toLowerCase();
  return (
    name === "personal" ||
    name === "private" ||
    name === i18n.t("meetingNotification.folders.private").toLowerCase()
  );
}

/**
 * The active workspace's Private: its own row when it has one. Without one, main makes it only when
 * the workspace is known not to be the default; otherwise main's unnamed Private is used, which,
 * while main's workspace scope lags, is the bound default or the pending row. A row is never made
 * for a workspace main can't yet tell is the default (D37): the bind would later merge the
 * pending row into it.
 */
async function activePrivateSpaceId(
  activeWorkspaceId: string | null,
  scopeSpaceIds: ReadonlySet<number>,
  privateCreationAllowed?: boolean
): Promise<number | null> {
  const api = window.electronAPI;
  if (activeWorkspaceId == null) {
    const privateId = (await api.getPrivateSpaceId?.()) ?? null;
    return privateId != null && scopeSpaceIds.has(privateId) ? privateId : null;
  }
  const spaces = (await api.getSpaces?.()) ?? [];
  const knownDefault = knownDefaultWorkspaceId(listedDefaultWorkspaceId(), spaces);
  const notTheDefault =
    privateCreationAllowed ?? (knownDefault != null && knownDefault !== activeWorkspaceId);
  const own = spaces.find(
    (space) => space.kind === "private" && space.workspace_id === activeWorkspaceId
  );
  if (own) return scopeSpaceIds.has(own.id) || notTheDefault ? own.id : null;
  const privateId =
    (await (notTheDefault
      ? api.getPrivateSpaceId?.(activeWorkspaceId)
      : api.getPrivateSpaceId?.())) ?? null;
  return privateId != null && (notTheDefault || scopeSpaceIds.has(privateId)) ? privateId : null;
}

/**
 * create_note, filing only where the turn's other note tools can read: the teamspaces in `scope`
 * (never another workspace's, where the note would sync) and the active workspace's Private.
 */
export function createCreateNoteTool(scope: NoteScope): ToolDefinition {
  const scopeSpaceIds = new Set(scope.spaceIds);
  const activeWorkspaceId =
    scope.privateWorkspaceId !== undefined ? scope.privateWorkspaceId : readActiveWorkspaceId();
  return {
    name: "create_note",
    description:
      "Always call list_folders first. Reuse an existing folder whenever one is a reasonable semantic fit for the note's topic (e.g. a story goes into an existing 'Stories' folder), even if the user didn't name it. Only pass a new folder name when nothing existing fits. Creates a note with title, content, optional folder (auto-created if missing), and optional space. When space is omitted, the note AND its folder always stay in the user's private space — folder names never match team folders. Omit space for Private. Explicit names refer to scoped teamspaces (visible to their members), including teamspaces named Private or Personal; an unmatched Private alias uses Private. A note in a teamspace is created only after the user approves it on a card that shows it: the card is the confirmation, so call create_note with the complete note right away and never first ask whether to create it.",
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
            'Folder for the note, resolved within the target space: a plain folder name, or the "Parent / Child" label list_folders shows for a subfolder. Created automatically if it does not exist; a new subfolder needs an existing parent.',
        },
        space: {
          type: "string",
          description:
            "Omit for Private. Explicit names select scoped teamspaces, even those named Private or Personal.",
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
      const spaceName = args.space as string | undefined;
      let folderCreated = false;

      try {
        const writeGuard = await captureNoteWriteGuard(scope);
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        if (spaceName?.trim()) {
          const spaces = (await window.electronAPI.getSpaces?.()) ?? [];
          const teamspaces = spaces.filter(
            (space) => space.kind === "team" && scopeSpaceIds.has(space.id)
          );
          const resolved = resolveSpace(teamspaces, spaceName);
          if (!resolved.error) {
            // Its members read it, and sync takes it to them: the user approves it first.
            return await createInTeamspace(resolved.space, {
              title,
              content,
              folderName,
              writeGuard,
              scope,
              context,
            });
          }
          if (!namesPrivate(spaceName)) {
            return { success: false, data: null, displayText: resolved.error };
          }
        }
        // No space argument, or an unmatched Private alias, means the active workspace's
        // Private: folder resolution must never match a team folder, or the note
        // would silently inherit the team audience (D2 derives space from folder).
        const spaceId = await activePrivateSpaceId(
          activeWorkspaceId,
          scopeSpaceIds,
          scope.privateCreationAllowed
        );
        if (spaceId == null)
          return {
            success: false,
            data: null,
            displayText: "The turn’s private note scope is unavailable",
          };

        let folderId: number | null = null;

        if (folderName) {
          const resolved = await resolveFolderId(
            folderName,
            {
              createIfMissing: true,
              writeGuard,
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
        const result = await saveNoteIn(title, content, folderId, spaceId, writeGuard);

        if (!result.success || !result.note) {
          throw new Error("The note was not saved.");
        }

        // Stop prevents model delivery, but cannot undo an already committed write.
        await scope.protectNotes?.([result.note]).catch((error) => {
          if (!context?.signal.aborted) throw error;
        });
        syncService.debouncedPush("note", result.note.id);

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

type SaveNoteArgs = Parameters<typeof window.electronAPI.saveNote>;

function saveNoteIn(
  title: string,
  content: string,
  folderId: number | null,
  spaceId: number,
  writeGuard: NoteWriteGuard | undefined
): ReturnType<typeof window.electronAPI.saveNote> {
  const noteArgs: SaveNoteArgs = [title, content, "personal", null, null, folderId, spaceId];
  if (writeGuard) {
    noteArgs[7] = null;
    noteArgs[8] = writeGuard;
  }
  return window.electronAPI.saveNote(...noteArgs);
}

/**
 * A note in a teamspace: the card shows it, and only Save writes it (and its new folder, if
 * any). Save checks again that the teamspace is still the one the card named and in reach.
 */
async function createInTeamspace(
  space: SpaceItem,
  {
    title,
    content,
    folderName,
    writeGuard,
    scope,
    context,
  }: {
    title: string;
    content: string;
    folderName: string | undefined;
    writeGuard: NoteWriteGuard | undefined;
    scope: NoteScope;
    context: ToolExecutionContext | undefined;
  }
): Promise<ToolResult> {
  const audience = approvalAudience({ kind: "team", spaceName: space.name });
  if (!context || !scope.askApproval) return approvalUnavailableResult("create", audience);
  const plan = folderName ? await planFolder(folderName, space.id) : null;
  if (plan?.error) return { success: false, data: null, displayText: plan.error };
  const folder = plan?.folder;
  if (context.signal.aborted) return { success: false, data: null, displayText: "" };
  if (!context.claimTurnSlot(NOTE_CARD_SLOT, MAX_NOTE_CARDS_PER_ANSWER)) {
    return {
      success: false,
      data: null,
      displayText: "Only three note cards per answer. Nothing was written.",
    };
  }

  let saved: NoteItem | null = null;
  let folderCreated = false;
  const commit = async (): Promise<NoteCommitResult> => {
    if (!scope.spaceIds.includes(space.id) || !(await teamspaceMatches(space.id, space.name))) {
      return { ok: false, error: "changed" };
    }
    const approvedGuard = guardApprovedDestination(writeGuard, space.name, folder);
    let folderId: number | null = null;
    if (folderName && folder) {
      const resolved = await resolveApprovedFolder(folderName, space.id, folder, {
        scope,
        messageId: context.messageId,
        writeGuard: approvedGuard,
      });
      if (resolved.error !== undefined) {
        return { ok: false, error: resolved.changed ? "changed" : "failed" };
      }
      folderId = resolved.folderId;
      folderCreated = resolved.created;
    }
    const result = await saveNoteIn(title, content, folderId, space.id, approvedGuard);
    if (!result.success || !result.note) {
      return {
        ok: false,
        error: result.error === "Note destination changed" ? "changed" : "failed",
      };
    }
    const note = result.note;
    saved = note;
    await scope.protectNotes?.([note]).catch(() => {});
    syncService.debouncedPush("note", note.id);
    return { ok: true };
  };

  const outcome = await requestNoteApproval(
    context,
    {
      kind: "create",
      audience,
      title,
      content,
      folder: folder ? { label: folder.label, isNew: folder.folderId == null } : null,
    },
    commit
  );
  // Assigned by commit, which TypeScript can't see run.
  const written = saved as NoteItem | null;
  if (outcome.state === "saved" && written) {
    const suffix = folderCreated ? ` in new folder "${folderName}"` : "";
    return noteCardResult(
      outcome,
      { kind: "create", title: written.title, audience },
      {
        id: written.id,
        data: { folder_id: written.folder_id },
        displayText: `Created note: "${written.title}" in ${space.name}${suffix}`,
      }
    );
  }
  return noteCardResult(outcome, {
    kind: "create",
    title,
    audience,
    createdFolder: folderCreated ? folder?.label : undefined,
  });
}
