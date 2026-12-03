import type { ToolDefinition, ToolExecutionContext, ToolResult } from "./ToolRegistry";
import {
  guardApprovedDestination,
  planFolder,
  type FolderDestination,
  resolveApprovedFolder,
  resolveFolderId,
  teamspaceMatches,
} from "./utils";
import { captureNoteWriteGuard, noteScopeCheck, type NoteScope } from "./noteScope";
import { syncService } from "../SyncService.js";
import {
  noteAudience,
  othersCanRead,
  resolveCloudNoteAudience,
  resolveNoteAudience,
  staysPrivate,
  type NoteAudience,
} from "./noteAudience";
import { NoteSharingService } from "../NoteSharingService";
import {
  MAX_NOTE_CARDS_PER_ANSWER,
  NOTE_CARD_SLOT,
  approvalAudience,
  approvalUnavailableResult,
  failedNoteWrite,
  noteCardResult,
} from "./noteApproval";
import {
  requestNoteApproval,
  type NoteApprovalAudience,
  type NoteCommitResult,
  type NoteFieldChange,
} from "../../stores/noteApprovalStore";
import { joinFolderPath } from "../../components/notes/shared";
import type { NoteItem, NoteWriteGuard } from "../../types/electron";

// Concurrent calls in one answer must see each other's approved edits. Keep the turn's
// place in line while a card is open, but release the note lock so other chats can edit.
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

const isClearFields = (value: unknown): value is Array<"content" | "summary"> =>
  Array.isArray(value) && value.every((field) => field === "content" || field === "summary");

/** update_note, changing only notes in `scope`: any other id reads as not found. */
export function createUpdateNoteTool(scope: NoteScope): ToolDefinition {
  const inScope = noteScopeCheck(scope);
  return {
    name: "update_note",
    description:
      "Updates a note's title, personal content, AI summary, or folder. Read get_note first to identify the field that contains the text being edited; content and summary are separate documents. Supply only the changed field, never the combined note context or transcript. Before moving to a folder, call list_folders and reuse an existing folder when its topic fits; only pass a new name when nothing existing fits. Use the note ID from context if provided; otherwise search_notes first. An edit of a note other people read (in a teamspace, or shared) is saved only after the user approves it on a card that shows the change: the card is the confirmation, so call update_note with the complete change right away and never first ask whether to make it.",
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
          items: { type: "string", enum: ["content", "summary"] },
          description:
            "Fields to empty, only when the user asks to clear the field or to remove text that is all of it. For any other section removal, supply the remaining text instead. Never infer clear intent from an empty optional field.",
        },
        folder: {
          type: "string",
          description:
            'Folder to move the note to: a plain folder name, or the "Parent / Child" label list_folders shows for a subfolder. Created automatically if it does not exist; a new subfolder needs an existing parent.',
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
        return invalid('clear_fields (an array of "content" and/or "summary")');
      }
      const isBlank = (value: unknown): value is string =>
        typeof value === "string" && !value.trim();
      const title = typeof args.title === "string" && args.title.trim() ? args.title : undefined;
      const folderName =
        typeof args.folder === "string" && args.folder.trim() ? args.folder : undefined;
      const updates: Parameters<typeof window.electronAPI.updateNote>[1] = {};
      const ignoredFields: string[] = [];
      if (title) updates.title = title;
      else if (isBlank(args.title)) ignoredFields.push("title");
      if (!folderName && isBlank(args.folder)) ignoredFields.push("folder");
      for (const field of ["content", "summary"] as const) {
        const value = args[field];
        const clear = clearFields.includes(field);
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
            "No changes supplied. Blank fields are ignored; to empty content or summary (a requested clear, or a removal that leaves nothing), use clear_fields.",
        };
      }

      const pendingGuard = captureNoteWriteGuard(scope).catch(() => null);
      const releaseTurn = context?.messageId ? await lockNote(id, context.messageId) : undefined;
      let unlock: (() => void) | undefined;
      let folderCreated = false;
      try {
        const writeGuard = await pendingGuard;
        if (writeGuard === null)
          return {
            success: false,
            data: null,
            displayText: "Note write account could not be verified",
          };
        if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        let note: NoteItem | undefined;
        let audience: NoteAudience | undefined;
        let checked: { note: NoteItem; audience: NoteAudience } | undefined;
        for (let attempt = 0; ; attempt++) {
          unlock = await lockNote(id);
          if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
          const current = await window.electronAPI.getNote(id);
          if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
          if (!current || !inScope(current)) {
            return { success: false, data: null, displayText: `Note with ID ${id} not found` };
          }
          if (current.deleted_at) {
            return {
              success: false,
              data: null,
              displayText: `Note with ID ${id} is in the trash`,
            };
          }

          await scope.protectNotes?.([current]);
          if (context?.signal.aborted) return { success: false, data: null, displayText: "" };

          // A note other people read (a teamspace's, or a shared one) changes only after the
          // user approves it on a card; sync would take the edit to them.
          const spaces = (await window.electronAPI.getSpaces?.()) ?? [];
          if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
          const space = spaces.find((candidate) => candidate.id === current.space_id);
          const local = noteAudience(space, current);
          if (local.kind !== "private" || !current.cloud_id) {
            note = current;
            audience = local;
            break;
          }
          // A backed-up Private note may be shared from another device. The check is a
          // network request, so it runs without the note lock, and its answer stands only
          // while the note's sharing state is still the one it was asked about.
          if (checked && sameSharing(checked.note, current)) {
            note = current;
            audience = checked.audience;
            break;
          }
          if (attempt >= 2) {
            return {
              success: false,
              data: null,
              displayText: "The note's sharing changed while it was being checked. Try again.",
            };
          }
          unlock();
          unlock = undefined;
          checked = {
            note: current,
            audience: await resolveNoteAudience(
              space,
              current,
              NoteSharingService.getShareSettings,
              context?.signal
            ),
          };
          if (context?.signal.aborted) return { success: false, data: null, displayText: "" };
        }
        if (othersCanRead(audience)) {
          unlock?.();
          unlock = undefined;
          return await updateWithApproval(note, approvalAudience(audience), {
            sharedCloudId:
              audience.kind === "shared" && audience.remoteShared ? note.cloud_id : null,
            updates,
            clearFields,
            folderName,
            ignoredFields,
            writeGuard,
            scope,
            context,
            inScope,
          });
        }

        if (folderName) {
          // Folder resolution stays within the note's space so a move by name
          // never drags the note into another space.
          let approved: FolderDestination | undefined;
          if (note.cloud_id) {
            // A folder lookup can outlast the sharing check, and a remote change won't
            // necessarily appear in main's local note snapshot. Look the folder up, check
            // again without the note lock, and create a missing folder only once the note
            // is still the one read, so a refused move leaves no folder behind.
            const plan = await planFolder(folderName, note.space_id);
            if (plan.error) return { success: false, data: null, displayText: plan.error };
            approved = plan.folder;
            unlock?.();
            unlock = undefined;
            const now = await resolveCloudNoteAudience(
              note.cloud_id,
              NoteSharingService.getShareSettings,
              context?.signal
            );
            if (context?.signal.aborted) throw new Error("Note operation cancelled.");
            if (!staysPrivate(now)) throw new Error("Sharing changed. Request approval again.");
            unlock = await lockNote(id);
            const current = await window.electronAPI.getNote(id);
            if (!current || current.deleted_at || !inScope(current)) {
              throw new Error(`Note with ID ${id} was deleted.`);
            }
            if (!sameNote(current, note)) {
              throw new Error("Note changed. Read it again before editing.");
            }
            note = current;
          }
          const resolved = await resolveFolderId(
            folderName,
            {
              createIfMissing: true,
              writeGuard,
              signal: context?.signal,
              onNoteWrite: context?.onNoteWrite,
              ...(approved && { approved }),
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
            ...(clearFields.length && {
              clear_fields: clearFields.map((field) =>
                field === "summary" ? "enhanced_content" : "content"
              ),
            }),
          },
          {
            undoable: true,
            expected: note,
            turn: context?.messageId,
            ...(writeGuard ? { writeGuard } : {}),
          }
        );

        if (!result.success) throw new Error(result.error || "The note was not saved.");

        syncService.debouncedPush("note", id);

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

// What makes a note the one the card showed: main's undo journal guards the same fields, and
// a share or unshare changes who reads it. A pull stores an empty field as NULL.
const CARD_FIELDS = [
  "title",
  "content",
  "enhanced_content",
  "enhancement_prompt",
  "enhancement_template_id",
  "enhanced_at_content_hash",
  "folder_id",
  "space_id",
  "transcript",
  "participants",
  "calendar_event_id",
  "deleted_at",
  "client_note_id",
  "account_id",
  "owner_user_id",
  "note_type",
  "created_at",
  "is_shared",
  "share_token",
  "left_team",
];
const fieldText = (note: NoteItem, field: string): string =>
  String((note as unknown as Record<string, unknown>)[field] ?? "");
const sameNote = (a: NoteItem, b: NoteItem): boolean =>
  (!a.left_team || fieldText(a, "cloud_id") === fieldText(b, "cloud_id")) &&
  CARD_FIELDS.every((field) => fieldText(a, field) === fieldText(b, field));

// The fields that decide who reads a note, as noteAudience reads them.
const sameSharing = (a: NoteItem, b: NoteItem): boolean =>
  (["space_id", "cloud_id", "is_shared", "share_token", "left_team"] as const).every(
    (field) => fieldText(a, field) === fieldText(b, field)
  );

type NoteUpdates = Parameters<typeof window.electronAPI.updateNote>[1];

async function confirmRemoteShare(cloudId: string): Promise<NoteCommitResult> {
  const now = await resolveCloudNoteAudience(cloudId, NoteSharingService.getShareSettings);
  if (now.kind === "unreachable" || now.kind === "unknown") return { ok: false, error: "failed" };
  if (now.kind !== "shared" || !now.remoteShared) return { ok: false, error: "changed" };
  return { ok: true };
}

async function folderLabel(note: NoteItem): Promise<string> {
  if (note.folder_id == null) return "";
  const folders = (await window.electronAPI.getFolders(note.space_id).catch(() => [])) ?? [];
  const folder = folders.find((candidate) => candidate.id === note.folder_id);
  const parent =
    folder?.parent_folder_id != null
      ? folders.find((candidate) => candidate.id === folder.parent_folder_id)
      : undefined;
  if (!folder) return "";
  return parent ? joinFolderPath(parent.name, folder.name) : folder.name;
}

interface ApprovalArgs {
  sharedCloudId?: string | null;
  updates: NoteUpdates;
  clearFields: Array<"content" | "summary">;
  folderName: string | undefined;
  ignoredFields: string[];
  writeGuard: NoteWriteGuard | undefined;
  scope: NoteScope;
  context: ToolExecutionContext | undefined;
  inScope: (note: Pick<NoteItem, "id" | "space_id">) => boolean;
}

/**
 * An edit of a note other people read: the card shows each changed field before and after,
 * and only Save writes it, through the same guarded write as any assistant edit. The note's
 * lock is let go while the card waits, and Save checks the note is still as the card showed it.
 */
async function updateWithApproval(
  note: NoteItem,
  audience: NoteApprovalAudience,
  {
    sharedCloudId,
    updates,
    clearFields,
    folderName,
    ignoredFields,
    writeGuard,
    scope,
    context,
    inScope,
  }: ApprovalArgs
): Promise<ToolResult> {
  if (!context || !scope.askApproval) return approvalUnavailableResult("update", audience);
  const plan = folderName ? await planFolder(folderName, note.space_id) : null;
  if (plan?.error) return { success: false, data: null, displayText: plan.error };
  const folder = plan?.folder;

  const changes: NoteFieldChange[] = [];
  if (updates.title !== undefined && updates.title !== note.title) {
    changes.push({ field: "title", before: note.title ?? "", after: updates.title });
  }
  if (updates.content !== undefined) {
    changes.push({ field: "content", before: note.content ?? "", after: updates.content ?? "" });
  }
  if (updates.enhanced_content !== undefined) {
    changes.push({
      field: "summary",
      before: note.enhanced_content ?? "",
      after: updates.enhanced_content ?? "",
    });
  }
  if (folder && (folder.folderId == null || folder.folderId !== note.folder_id)) {
    changes.push({ field: "folder", before: await folderLabel(note), after: folder.label });
  }
  if (context.signal.aborted) return { success: false, data: null, displayText: "" };
  if (!context.claimTurnSlot(NOTE_CARD_SLOT, MAX_NOTE_CARDS_PER_ANSWER)) {
    return {
      success: false,
      data: null,
      displayText: "Only three note cards per answer. Nothing was written.",
    };
  }
  const title = updates.title || note.title;

  let folderCreated = false;
  const commit = async (): Promise<NoteCommitResult> => {
    const release = await lockNote(note.id);
    try {
      const current = await window.electronAPI.getNote(note.id);
      if (!current || current.deleted_at || !inScope(current) || !sameNote(current, note)) {
        return { ok: false, error: "changed" };
      }
      if (sharedCloudId) {
        if (current.cloud_id !== sharedCloudId) return { ok: false, error: "changed" };
        // Refuse a stale card before creating its folder.
        const confirmed = await confirmRemoteShare(sharedCloudId);
        if (!confirmed.ok) return confirmed;
      }
      if (
        audience.kind === "team" &&
        !(await teamspaceMatches(note.space_id, audience.spaceName))
      ) {
        return { ok: false, error: "changed" };
      }
      const approvedGuard = guardApprovedDestination(
        writeGuard,
        audience.kind === "team" ? audience.spaceName : undefined,
        folder
      );
      if (folderName && folder) {
        const resolved = await resolveApprovedFolder(folderName, note.space_id, folder, {
          scope,
          messageId: context.messageId,
          writeGuard: approvedGuard,
        });
        if (resolved.error !== undefined) {
          return { ok: false, error: resolved.changed ? "changed" : "failed" };
        }
        updates.folder_id = resolved.folderId;
        folderCreated = resolved.created;
        // A remote revocation during folder resolution won't appear in the
        // local snapshot. Recheck before enabling shared sync on this copy.
        if (sharedCloudId) {
          const confirmed = await confirmRemoteShare(sharedCloudId);
          if (!confirmed.ok) return confirmed;
        }
      }
      const result = await window.electronAPI.updateNote(
        note.id,
        {
          ...updates,
          ...(clearFields.length && {
            clear_fields: clearFields.map((field) =>
              field === "summary" ? "enhanced_content" : "content"
            ),
          }),
        },
        {
          undoable: true,
          expected: note,
          turn: context.messageId,
          ...(sharedCloudId && { sharedCloudId }),
          ...(approvedGuard && { writeGuard: approvedGuard }),
        }
      );
      if (!result.success) {
        // Main refuses a note changed since it was read, or a folder gone from its space.
        const changed = /changed|no longer available|deleted|not found/i.test(result.error ?? "");
        return { ok: false, error: changed ? "changed" : "failed" };
      }
      syncService.debouncedPush("note", note.id);
      return { ok: true };
    } finally {
      release();
    }
  };

  const outcome = await requestNoteApproval(
    context,
    {
      kind: "update",
      audience,
      title,
      noteId: note.id,
      changes,
      ...(folder && folder.folderId == null ? { newFolder: true } : {}),
    },
    commit
  );
  const card = { kind: "update" as const, title, audience };
  if (outcome.state !== "saved") {
    return noteCardResult(outcome, {
      ...card,
      createdFolder: folderCreated ? folder?.label : undefined,
    });
  }
  const suffix = folderCreated ? ` (moved to new folder "${folderName}")` : "";
  return noteCardResult(outcome, card, {
    id: note.id,
    data: {
      id: note.id,
      title,
      ignoredFields,
      updatedFields: Object.keys(updates).map((field) =>
        field === "enhanced_content" ? "summary" : field
      ),
      ...(ignoredFields.length > 0 && { guidance: ignoredFieldsGuidance(ignoredFields) }),
    },
    displayText: `Updated note: "${title}"${suffix}`,
  });
}
