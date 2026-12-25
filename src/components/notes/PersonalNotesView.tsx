import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Plus, Sparkles } from "../icons";
import { useToast } from "../ui/useToast";
import { PanelResizeHandle } from "../ui/PanelResizeHandle";
import NoteEditor, { type NoteRunOptions } from "./NoteEditor";
import { DeviceNoteView } from "./DeviceNoteView";
import SpacesTree from "./SpacesTree";
import { ContainerOverview } from "./overview/ContainerOverview";
import NotesStructureIntroDialog from "./NotesStructureIntroDialog";
import ActionManagerDialog, { type ActionManagerRequest } from "./ActionManagerDialog";
import AddNotesToFolderDialog from "./AddNotesToFolderDialog";
import { useActionProcessing } from "../../hooks/useActionProcessing";
import {
  runBackgroundAction,
  selectNoteActionState,
  useActionProcessingStore,
} from "../../stores/actionProcessingStore";
import { getActionName } from "../../stores/actionStore";
import { useResizableWidth } from "../../hooks/useResizableWidth";
import type { NoteMoveTarget } from "../../hooks/useNoteDragAndDrop";
import type {
  ActionItem,
  MeetingStartSource,
  NoteItem,
  NoteMutationResult,
  NoteWriteGuard,
} from "../../types/electron";
import { buildNoteRunInput } from "../../helpers/templatePrompts";
import {
  useSettingsStore,
  selectIsCloudNoteFormattingMode,
  selectPolicyEffectiveSettings,
  selectResolvedNoteFormatting,
} from "../../stores/settingsStore";
import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { cn } from "../lib/utils";
import logger from "../../utils/logger";
import {
  parseTranscriptSegments,
  speakerlessTranscriptText,
} from "../../utils/parseTranscriptSegments";
import { serializeTranscriptSegments } from "../../utils/transcriptSpeakerState";
import {
  buildLlmTranscript,
  buildMeetingContext,
  collectKnownPeople,
  type MeetingIdentity,
} from "../../utils/llmTranscript";
import {
  isNoteRecorder,
  noteRecorderUserId,
  recorderLlmLabel,
  resolveNoteRecorder,
  recordingRecorderName,
} from "../../utils/noteRecorder";
import { fetchSpaceRoster } from "../../hooks/useSpaceRoster";
import type { MentionPerson } from "../../utils/mentionMarkdown";
import type { CalendarAttendee, CalendarEvent } from "../../types/calendar";
import {
  useNotes,
  useSpaces,
  useFolders,
  useActiveNote,
  useActiveNoteId,
  useActiveFolderId,
  useActiveContext,
  useIsTreeLoading,
  initializeNotes,
  initializeNotesTree,
  loadFolders,
  setActiveNoteId,
  setActiveContext,
  revealContainer,
  createFolder,
  getNoteFromStore,
  getSpacesValue,
  markNoteDeletedHere,
  markNoteEdited,
  openNote,
  wasNoteDeletedHere,
} from "../../stores/noteStore";
import { useDeviceNotesStore } from "../../stores/deviceNotesStore";
import { useWorkspaceStore } from "../../stores/workspaceStore";
import { isSpaceInWorkspaceScope } from "../../lib/workspaceSelection";
import {
  useMeetingRecordingStore,
  useIsMeetingMode,
  useIsNarrowWindow,
  startRecording as storeStartRecording,
  stopRecording as storeStopRecording,
  lockSpeaker,
  lockSegmentSpeaker,
  setSessionSharedMic,
  setSessionExpectedCount,
  markRecordingNoteDeletedByUser,
  rescueRecordingNote,
} from "../../stores/meetingRecordingStore";
import { startRecordingForNote, useCreateNote } from "../../hooks/useCreateNote";
import { useTeamSpacesCapability } from "../../hooks/useTeamSpacesCapability";
import { useAuth } from "../../hooks/useAuth";
import { usePolicySnapshot, useTranscriptionContextAllowed } from "../../hooks/usePolicy";
import {
  folderMutationErrorDescription,
  folderPathLabel,
  notesEmptyTitleKey,
  orderFoldersAsTree,
} from "./shared";
import { isRegenerableNoteTitle } from "../../helpers/regenerableNoteTitle";
import { getMeetingNoteRecordingArgs } from "../../helpers/meetingRecordingNote";
import { handleMeetingRecordingRequest } from "../../helpers/meetingRecordingRequest";
import { markIntroSeen, NOTES_STRUCTURE_INTRO, shouldShowIntro } from "../../lib/versionedIntro";
import { useModalGate } from "../../stores/modalGateStore";
import type { InvitationNotesEntry } from "../../hooks/useInvitationNotesEntry";
import {
  applyNoteDraftMutation,
  carriesTypedText,
  collectPendingNoteWrites,
  documentSaveUpdates,
  enhancedSaveUpdates,
  planNoteTransition,
  shouldCancelPendingSavesForDelete,
  type NoteEditorDraft,
  type PendingDocumentSnapshot,
  type PendingEnhancedSnapshot,
  type PendingNoteWrite,
} from "../../lib/noteEditorPendingSave";
import {
  TEXT_FIELDS,
  clearLastSavedNote,
  dropUnsavedNoteWrites,
  flushNoteWrites,
  hasActiveUnsavedWrites,
  hasFailedNoteWrite,
  hasSavingNoteWrite,
  notifyLocalNoteDeleted,
  recordNoteSaved,
  registerUnsavedWritesReset,
  retryFailedNoteCopies,
  sendNoteWrite,
  setNoteEditorFlush,
  withUnsavedEdits,
} from "../../lib/unsavedNoteWrites";

function makeContentHash(content: string): string {
  return String(content.length) + "-" + content.slice(0, 50);
}

function parseNoteParticipants(raw: string | null | undefined): CalendarAttendee[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function draftFromNote(stored: NoteItem): NoteEditorDraft {
  const note = withUnsavedEdits(stored);
  return {
    noteId: note.id,
    title: note.title,
    content: note.content,
    enhancedContent: note.enhanced_content ?? null,
  };
}

interface PendingDocumentSave extends PendingDocumentSnapshot {
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingEnhancedSave extends PendingEnhancedSnapshot {
  readonly timer: ReturnType<typeof setTimeout>;
}

type PendingSaveReason = "switch" | "overview" | "unmount" | "quit" | "sync";

// Read about a vanished note when its save is sent. None of it goes into the copy, which holds
// only what the save carried.
interface LostNoteContext {
  // Named in the notice.
  readonly title: string;
  // Where it lived: a Private note's copy stays in that Private.
  readonly spaceId: number | null;
  // undefined: whose note it is was still loading or never read.
  readonly ownerAccountId: string | null | undefined;
  readonly writeGuard: NoteWriteGuard | null;
  readonly ownerPromise: Promise<NoteWriteGuard | null> | null;
}

interface EditCopy {
  note: NoteItem;
  /** The edits it holds. */
  stored: Pick<PendingNoteWrite["updates"], (typeof TEXT_FIELDS)[number]>;
}

// The latest copy made for each note, past the view that made it.
const editCopies = new Map<number, EditCopy>();
registerUnsavedWritesReset(() => editCopies.clear());
// One copy is made at a time, so two failed saves of a note find each other's.
let editCopyQueue: Promise<unknown> = Promise.resolve();

const missingFrom = (copy: EditCopy, updates: PendingNoteWrite["updates"]) =>
  TEXT_FIELDS.filter((field) => field in updates && !(field in copy.stored));

async function addToCopy(
  copy: EditCopy,
  updates: PendingNoteWrite["updates"]
): Promise<NoteItem | null> {
  const missing = Object.fromEntries(
    missingFrom(copy, updates).map((field) => [field, updates[field]])
  );
  if (Object.keys(missing).length === 0) return copy.note;
  const result = await window.electronAPI.updateNote(copy.note.id, missing).catch(() => null);
  if (!result?.success || !result.note) return null;
  copy.stored = { ...copy.stored, ...missing };
  copy.note = result.note;
  return result.note;
}

const sameText = (a: string | null | undefined, b: string | null | undefined) =>
  (a ?? "") === (b ?? "");

/**
 * Later saves of a vanished note go on in its copy, while the text there is what the app last put
 * in it. Null when it isn't: the user wrote in the copy, shared it with a team or deleted it.
 */
async function saveToCopy(
  copyId: number,
  { noteId, updates }: PendingNoteWrite
): Promise<boolean | null> {
  const api = window.electronAPI;
  const row = await api.getNote(copyId).catch(() => undefined);
  if (row === undefined) return false;
  if (!row || row.deleted_at) return null;
  if (getSpacesValue().find((space) => space.id === row.space_id)?.kind === "team") return null;
  const lastStored = () => {
    const copy = editCopies.get(noteId);
    return copy?.note.id === copyId ? copy.stored : {};
  };
  const stored = lastStored();
  const theirs = TEXT_FIELDS.filter(
    (field) =>
      field in updates &&
      !sameText(row[field], stored[field]) &&
      !sameText(row[field], updates[field])
  );
  if (theirs.some((field) => field !== "title")) return null;
  // A copy the user renamed keeps its name.
  const { title, ...text } = updates;
  const write = theirs.includes("title") ? text : updates;
  if (Object.keys(write).length === 0) return true;
  const result = await api.updateNote(copyId, write).catch(() => null);
  if (!result?.success) return false;
  const { clear_fields: _clears, ...saved } = write;
  editCopies.set(noteId, { note: result.note ?? row, stored: { ...lastStored(), ...saved } });
  return true;
}

interface PersonalNotesViewProps {
  onOpenSettings?: (section: string) => void;
  meetingRecordingRequest?: {
    noteId: number;
    folderId: number | null;
    event: any;
    startSource?: MeetingStartSource;
    trigger?: string;
    noteSessionId?: string;
  } | null;
  onMeetingRecordingRequestHandled?: () => void;
  invitationEntry?: InvitationNotesEntry | null;
  onInvitationEntryHandled?: () => void;
  canAutoStartMeeting: () => boolean;
  /** ControlPanel holds the workspace intro until this view has mounted after a join. */
  notesHandOff?: boolean;
  onNotesHandOffDone?: () => void;
}

// The list's CSS cap: 30% of the view it shares with the note.
function notesListMaxWidth(panel: HTMLElement): number {
  const view = panel.parentElement?.parentElement;
  return Math.floor((view?.clientWidth ?? Infinity) * 0.3);
}

export default function PersonalNotesView({
  onOpenSettings,
  meetingRecordingRequest,
  onMeetingRecordingRequestHandled,
  invitationEntry,
  onInvitationEntryHandled,
  canAutoStartMeeting,
  notesHandOff = false,
  onNotesHandOffDone,
}: PersonalNotesViewProps) {
  const isMeetingMode = useIsMeetingMode();
  const isNarrowWindow = useIsNarrowWindow();
  const { t } = useTranslation();
  const { toast } = useToast();
  const notes = useNotes();
  const activeNoteId = useActiveNoteId();
  const isSidePanelLayout = isMeetingMode || (isNarrowWindow && activeNoteId != null);
  const notesListResize = useResizableWidth<HTMLDivElement>({
    storageKey: "notesSidebarWidth",
    edge: "end",
    min: 180,
    max: 420,
    getDragMax: notesListMaxWidth,
  });
  const notesListWidth = notesListResize.width ?? 208;
  const activeFolderId = useActiveFolderId();
  const [isSaving, setIsSaving] = useState(false);
  const [draft, setDraftState] = useState<NoteEditorDraft | null>(null);
  const draftRef = useRef<NoteEditorDraft | null>(null);
  const [managerRequest, setManagerRequest] = useState<ActionManagerRequest | null>(null);
  const [showAddNotesDialog, setShowAddNotesDialog] = useState(false);
  const [pendingSummariesByNote, setPendingSummariesByNote] = useState<Record<number, ActionItem>>(
    {}
  );
  const pendingSummaryEpochRef = useRef(0);
  // The language picked for a queued summary, kept for a run after its note closed.
  const pendingSummaryOptionsRef = useRef<Record<number, NoteRunOptions | undefined>>({});
  const handleQueuePendingSummary = useCallback(
    (noteId: number, action: ActionItem, options?: NoteRunOptions) => {
      pendingSummaryOptionsRef.current[noteId] = options;
      setPendingSummariesByNote((prev) => ({ ...prev, [noteId]: action }));
    },
    []
  );
  const handleClearPendingSummary = useCallback((noteId: number) => {
    setPendingSummariesByNote((prev) => {
      if (!(noteId in prev)) return prev;
      const next = { ...prev };
      delete next[noteId];
      return next;
    });
  }, []);

  useEffect(() => {
    const unsubScope = window.electronAPI?.onDatabaseAccountScopeChanged?.(() => {
      pendingSummaryEpochRef.current += 1;
      setPendingSummariesByNote({});
    });
    const unsubDelete = window.electronAPI?.onNoteDeleted?.(({ id }) => {
      handleClearPendingSummary(id);
    });
    return () => {
      unsubScope?.();
      unsubDelete?.();
    };
  }, [handleClearPendingSummary]);
  const pendingDocumentRef = useRef<PendingDocumentSave | null>(null);
  const pendingEnhancedRef = useRef<PendingEnhancedSave | null>(null);
  // The open note's last stored row and the account it was opened under: where a copy goes, and
  // for whom, should the note vanish before a save lands (see rescueLostNoteWrite).
  const openNoteRowRef = useRef<NoteItem | null>(null);
  // The row its pending edits were typed on, which an update arriving meanwhile doesn't move.
  const editedNoteRowRef = useRef<NoteItem | null>(null);
  const draftOwnerRef = useRef<{ noteId: number; guard: NoteWriteGuard } | null>(null);
  const draftOwnerPromiseRef = useRef<{
    noteId: number;
    promise: Promise<NoteWriteGuard | null>;
  } | null>(null);
  // One copy per vanished note, so its later saves land in that copy.
  const lostNoteCopiesRef = useRef(new Map<number, Promise<NoteItem | null>>());
  // Serialize rescue attempts per note so concurrent refusals reuse one copy and toast once.
  const rescueQueueRef = useRef(new Map<number, Promise<{ kept: boolean; vanished?: boolean }>>());

  const captureDraftOwner = useCallback((noteId: number): Promise<NoteWriteGuard | null> => {
    draftOwnerRef.current = null;
    const promise = Promise.resolve(window.electronAPI.getNoteWriteGuard?.())
      .then((guard) => {
        if (guard && draftRef.current?.noteId === noteId) {
          draftOwnerRef.current = { noteId, guard };
        }
        return guard ?? null;
      })
      .catch(() => null);
    draftOwnerPromiseRef.current = { noteId, promise };
    return promise;
  }, []);

  const commitDraft = useCallback(
    (next: NoteEditorDraft | null) => {
      const previousNoteId = draftRef.current?.noteId ?? null;
      draftRef.current = next;
      setDraftState(next);
      if (next && next.noteId !== previousNoteId) void captureDraftOwner(next.noteId);
    },
    [captureDraftOwner]
  );

  // Read when a save is sent: by the time a refusal comes back, the editor may show another note.
  const lostNoteContext = useCallback((noteId: number): LostNoteContext => {
    const draft = draftRef.current?.noteId === noteId ? draftRef.current : null;
    const row = openNoteRowRef.current?.id === noteId ? openNoteRowRef.current : null;
    const resolvedGuard =
      draftOwnerRef.current?.noteId === noteId ? draftOwnerRef.current.guard : null;
    return {
      title: draft?.title || row?.title || "",
      spaceId: row?.space_id ?? null,
      ownerAccountId: resolvedGuard ? resolvedGuard.accountId : undefined,
      writeGuard: resolvedGuard,
      ownerPromise:
        draftOwnerPromiseRef.current?.noteId === noteId
          ? draftOwnerPromiseRef.current.promise
          : null,
    };
  }, []);

  const notifyLostNoteCopy = useCallback(
    (copy: NoteItem, sourceTitle?: string, reason: "deleted" | "changed" = "deleted") => {
      toast({
        title: t("notes.editor.lostNoteCopy.title"),
        ...(sourceTitle !== undefined && {
          description: t(
            reason === "changed"
              ? "notes.editor.lostNoteCopy.changedDescription"
              : "notes.editor.lostNoteCopy.description",
            {
              title: sourceTitle || t("notes.list.untitled"),
            }
          ),
        }),
        duration: 10000,
        actions: [{ label: t("notes.editor.lostNoteCopy.open"), onClick: () => openNote(copy) }],
      });
    },
    [t, toast]
  );

  // A new note in Private holding only the fields the refused save carried: what was typed here
  // since the last save. As when main keeps unsent work from a note that lost its teamspace,
  // nothing else of the note (its transcript, its summary unless that was being saved) leaves
  // it. Made only for the account that opened the note (a refusal also follows an account
  // switch), and refused by main if the account changes on the way.
  const makeLostNoteCopy = useCallback(
    async (
      write: PendingNoteWrite,
      context: LostNoteContext
    ): Promise<{ copy: NoteItem | null; abandoned?: boolean }> => {
      const api = window.electronAPI;
      const guard = await api.getNoteWriteGuard?.();
      let ownerAccountId = context.ownerAccountId;
      if (ownerAccountId === undefined && context.ownerPromise) {
        const captured = await context.ownerPromise;
        ownerAccountId = captured?.accountId;
      }
      if (!guard || ownerAccountId === undefined) return { copy: null, abandoned: true };
      if (guard.accountId !== ownerAccountId) return { copy: null, abandoned: true };
      const { title = "", content = "", enhanced_content: enhancedContent } = write.updates;
      // The note's other failed save, or an attempt that got only so far, already made a copy. One
      // holding other text in these fields has edits of its own.
      const earlier = editCopies.get(write.noteId);
      if (
        earlier &&
        TEXT_FIELDS.every(
          (field) =>
            !(field in write.updates && field in earlier.stored) ||
            write.updates[field] === earlier.stored[field]
        )
      ) {
        const row = await api.getNote(earlier.note.id).catch(() => undefined);
        if (row === undefined) return { copy: null };
        // One the user has since written in or moved is theirs.
        const untouched =
          row &&
          !row.deleted_at &&
          row.space_id === earlier.note.space_id &&
          missingFrom(earlier, write.updates).every((field) => !row[field]?.trim());
        if (untouched) return { copy: await addToCopy(earlier, write.updates) };
      }
      // Its own Private when it was in one; otherwise main's pick, the active workspace's.
      const source = getSpacesValue().find((space) => space.id === context.spaceId);
      const save = (spaceId: number | null) =>
        api
          .saveNote(title, content, "personal", null, null, null, spaceId, null, guard)
          .catch(() => null);
      let saved = source?.kind === "private" ? await save(source.id) : null;
      if (saved?.code === "AUTH_CONTEXT_CHANGED") return { copy: null, abandoned: true };
      if (!saved?.success) saved = await save(null);
      if (saved?.code === "AUTH_CONTEXT_CHANGED") return { copy: null, abandoned: true };
      if (!saved?.success || !saved.note) return { copy: null };
      const copy: EditCopy = {
        note: saved.note,
        stored: {
          ...("title" in write.updates && { title }),
          ...("content" in write.updates && { content }),
        },
      };
      editCopies.set(write.noteId, copy);
      // Without its summary the copy lacks some of these edits; a retry adds it.
      const finalCopy = enhancedContent?.trim() ? await addToCopy(copy, write.updates) : copy.note;
      return { copy: finalCopy };
    },
    []
  );
  const copyLostNote = useCallback(
    (
      write: PendingNoteWrite,
      context: LostNoteContext
    ): Promise<{ copy: NoteItem | null; abandoned?: boolean }> => {
      const result = editCopyQueue.then(() => makeLostNoteCopy(write, context));
      editCopyQueue = result.catch(() => ({ copy: null }));
      return result;
    },
    [makeLostNoteCopy]
  );

  // A save refused because its note is gone (deleted on another device, with its folder, or
  // with a teamspace the user lost) would drop what was typed since the last save. Those edits
  // go to a new note in Private instead, unless the note was deleted here. False when they are
  // stored nowhere.
  const rescueLostNoteWrite = useCallback(
    (
      write: PendingNoteWrite,
      context: LostNoteContext,
      error?: string
    ): Promise<{ kept: boolean; vanished?: boolean }> => {
      const previous = rescueQueueRef.current.get(write.noteId) ?? Promise.resolve({ kept: true });
      const runRescue = previous
        .catch(() => ({ kept: true }))
        .then(async (): Promise<{ kept: boolean; vanished?: boolean }> => {
          const api = window.electronAPI;
          const row = await api.getNote(write.noteId).catch(() => undefined);
          const stillThere = row === undefined || (row && !row.deleted_at);
          if (stillThere || wasNoteDeletedHere(write.noteId)) {
            logger.warn("Note save refused", { noteId: write.noteId, error }, "notes");
            return { kept: !stillThere };
          }
          // The note being recorded: the edits join the copy the recording goes on in.
          const recordingCopyId = await rescueRecordingNote(write.noteId);
          if (recordingCopyId != null && recordingCopyId !== write.noteId) {
            const saved = await saveToCopy(recordingCopyId, write);
            if (saved === false) {
              logger.warn("Failed to save edits to a recording's new note", { error }, "notes");
            }
            if (saved !== null) return { kept: saved, vanished: !saved };
          }
          const copies = lostNoteCopiesRef.current;
          const earlier = copies.get(write.noteId);
          const earlierCopy = earlier ? await earlier : null;
          if (earlierCopy) {
            const saved = await saveToCopy(earlierCopy.id, write);
            if (saved === false) {
              logger.warn("Failed to save edits to a vanished note's copy", { error }, "notes");
            }
            if (saved !== null) return { kept: saved, vanished: !saved };
          }
          if (!carriesTypedText(write.updates)) {
            logger.warn("Note save refused", { noteId: write.noteId, error }, "notes");
            return { kept: true };
          }
          // The first refusal, or the earlier copy failed or is the user's now: this write makes one.
          const outcome = copyLostNote(write, context);
          const attempt = outcome.then((res) => res.copy);
          copies.set(write.noteId, attempt);
          const { copy, abandoned } = await outcome;
          if (!copy) {
            if (copies.get(write.noteId) === attempt) copies.delete(write.noteId);
            logger.warn(
              "Could not save a vanished note's edits",
              { noteId: write.noteId },
              "notes"
            );
            return { kept: Boolean(abandoned), vanished: !abandoned };
          }
          notifyLostNoteCopy(copy, context.title, "deleted");
          return { kept: true };
        });
      rescueQueueRef.current.set(write.noteId, runRescue);
      void runRescue.finally(() => {
        if (rescueQueueRef.current.get(write.noteId) === runRescue) {
          rescueQueueRef.current.delete(write.noteId);
        }
      });
      return runRescue;
    },
    [copyLostNote, notifyLostNoteCopy]
  );

  // Sends a save; one refused because its note is gone has its edits rescued.
  const writePendingSave = useCallback(
    (write: PendingNoteWrite): Promise<NoteMutationResult | null> => {
      const context = lostNoteContext(write.noteId);
      const opened = editedNoteRowRef.current;
      return sendNoteWrite(
        write,
        opened?.id === write.noteId ? opened : null,
        async (current) => {
          // Posted before the first await so beforeunload still delivers updateNote to main.
          const updateGuard = context.writeGuard?.accountId
            ? { ...context.writeGuard, allowTokenRotation: true }
            : undefined;
          const result = updateGuard
            ? await window.electronAPI.updateNote(current.noteId, current.updates, {
                writeGuard: updateGuard,
              })
            : await window.electronAPI.updateNote(current.noteId, current.updates);
          if (result && !result.success && result.code === "AUTH_CONTEXT_CHANGED") {
            return { result, kept: true, storedOnNote: false };
          }
          const refused = result && !result.success;
          const rescue = refused ? await rescueLostNoteWrite(current, context, result.error) : null;
          return {
            result: result ?? null,
            kept: !refused || Boolean(rescue?.kept),
            storedOnNote: !refused,
            vanished: rescue?.vanished,
          };
        },
        async (current) => {
          if (wasNoteDeletedHere(current.noteId) || !carriesTypedText(current.updates)) return true;
          const { copy, abandoned } = await copyLostNote(current, context);
          if (!copy) return Boolean(abandoned);
          notifyLostNoteCopy(copy, context.title, "changed");
          return true;
        }
      );
    },
    [copyLostNote, lostNoteContext, notifyLostNoteCopy, rescueLostNoteWrite]
  );

  // Conflict-banner Refresh applies an external cloud copy: a queued
  // debounced save would clobber it with the pre-refresh buffer, so the
  // editor cancels pending saves for that note before the copy is applied.
  const cancelPendingSaves = useCallback((noteId: number) => {
    const document = pendingDocumentRef.current;
    if (document?.noteId === noteId) {
      clearTimeout(document.timer);
      pendingDocumentRef.current = null;
    }
    const enhanced = pendingEnhancedRef.current;
    if (enhanced?.noteId === noteId) {
      clearTimeout(enhanced.timer);
      pendingEnhancedRef.current = null;
    }
  }, []);

  // Conflict-banner Keep saves the note's pending edits before advancing the
  // base. They stay pending until written, so a failed save is retried by its
  // own timer and the draft is never replaced by the store copy meanwhile.
  const savePendingNow = useCallback(async (noteId: number) => {
    const document =
      pendingDocumentRef.current?.noteId === noteId ? pendingDocumentRef.current : null;
    const enhanced =
      pendingEnhancedRef.current?.noteId === noteId ? pendingEnhancedRef.current : null;
    for (const write of collectPendingNoteWrites(document, enhanced)) {
      const result = await window.electronAPI.updateNote(write.noteId, write.updates);
      if (!result?.success) throw new Error(result?.error ?? "Note save failed");
      recordNoteSaved(write.noteId, write.updates);
      dropUnsavedNoteWrites(noteId, Object.keys(write.updates));
      retryFailedNoteCopies();
    }
    // Retire only the saves just written; an edit made meanwhile stays pending.
    if (document && pendingDocumentRef.current === document) {
      clearTimeout(document.timer);
      pendingDocumentRef.current = null;
    }
    if (enhanced && pendingEnhancedRef.current === enhanced) {
      clearTimeout(enhanced.timer);
      pendingEnhancedRef.current = null;
    }
    const flushed = await flushNoteWrites(noteId);
    if (!flushed) throw new Error("Note save failed");
  }, []);

  const takePendingSnapshots = useCallback(
    (
      noteId?: number
    ): {
      document: PendingDocumentSnapshot | null;
      enhanced: PendingEnhancedSnapshot | null;
    } => {
      const document =
        noteId == null || pendingDocumentRef.current?.noteId === noteId
          ? pendingDocumentRef.current
          : null;
      const enhanced =
        noteId == null || pendingEnhancedRef.current?.noteId === noteId
          ? pendingEnhancedRef.current
          : null;

      if (document) {
        clearTimeout(document.timer);
        pendingDocumentRef.current = null;
      }
      if (enhanced) {
        clearTimeout(enhanced.timer);
        pendingEnhancedRef.current = null;
      }

      return { document, enhanced };
    },
    []
  );

  const resyncDraftAfterSaveRef = useRef<(noteId: number, saved: NoteItem | undefined) => void>(
    () => {}
  );
  const resyncDraftAfterFailureRef = useRef<(noteId: number) => void>(() => {});

  const persistPendingWrites = useCallback(
    async (writes: PendingNoteWrite[], reason: PendingSaveReason): Promise<void> => {
      await Promise.all(
        writes.map((write) =>
          writePendingSave(write)
            .then((result) => {
              if (result?.success) resyncDraftAfterSaveRef.current(write.noteId, result.note);
              else resyncDraftAfterFailureRef.current(write.noteId);
            })
            .catch((err: unknown) => {
              resyncDraftAfterFailureRef.current(write.noteId);
              logger.warn(
                `Failed to flush note before ${reason}`,
                { error: (err as Error).message },
                "notes"
              );
            })
        )
      );
    },
    [writePendingSave]
  );

  const flushPendingSaves = useCallback(
    (reason: PendingSaveReason, noteId?: number): Promise<void> => {
      const pending = takePendingSnapshots(noteId);
      return persistPendingWrites(
        collectPendingNoteWrites(pending.document, pending.enhanced),
        reason
      );
    },
    [persistPendingWrites, takePendingSnapshots]
  );

  const transitionToNote = useCallback(
    (nextNote: NoteItem | null, reason: Extract<PendingSaveReason, "switch" | "overview">) => {
      const pending = takePendingSnapshots();
      const transition = planNoteTransition(
        nextNote && withUnsavedEdits(nextNote),
        pending.document,
        pending.enhanced
      );
      void persistPendingWrites(transition.writes, reason);
      commitDraft(transition.nextDraft);
    },
    [commitDraft, persistPendingWrites, takePendingSnapshots]
  );
  const policyState = usePolicySnapshot();
  const enterpriseSetupMode = useSettingsStore((s) => s.enterpriseSetupMode);
  const managedNoteFormatting = useManagedScopeResolution("noteFormatting", enterpriseSetupMode);
  const noteFormatting = useSettingsStore(
    useShallow((settings) => {
      const effectiveSettings = selectPolicyEffectiveSettings(settings, policyState);
      return {
        isCloudMode:
          managedNoteFormatting.kind === "manual" &&
          selectIsCloudNoteFormattingMode(effectiveSettings),
        modelId:
          managedNoteFormatting.kind === "managed"
            ? managedNoteFormatting.model
            : selectResolvedNoteFormatting(effectiveSettings).model,
      };
    })
  );
  const isCloudMode = noteFormatting.isCloudMode;
  const effectiveModelId = noteFormatting.modelId;
  const { isSignedIn, user } = useAuth();
  const teamSpacesAvailable = useTeamSpacesCapability(isSignedIn);
  const isTreeLoading = useIsTreeLoading();
  const [structureIntroPending, setStructureIntroPending] = useState(() =>
    shouldShowIntro(localStorage, NOTES_STRUCTURE_INTRO)
  );
  const [showStructureIntro, setShowStructureIntro] = useState(false);

  const isTranscribing = useMeetingRecordingStore((s) => s.isRecording);
  const isStoppingRecording = useMeetingRecordingStore((s) => Boolean(s.isStopping));
  const recordingNoteId = useMeetingRecordingStore((s) => s.recordingNoteId);
  const diarizingNoteIds = useMeetingRecordingStore((s) => s.diarizingNoteIds);
  const completedDiarization = useMeetingRecordingStore((s) => s.completedDiarization);
  const sessionDiarizationEnabled = useMeetingRecordingStore((s) => s.sessionDiarizationEnabled);
  const sessionExpectedCount = useMeetingRecordingStore((s) => s.sessionExpectedCount);
  const sessionSharedMic = useMeetingRecordingStore((s) => s.sessionSharedMic);
  const userTouchedStepper = useMeetingRecordingStore((s) => s.userTouchedStepper);
  const liveSpeakerDetectionActive = useMeetingRecordingStore((s) => s.liveSpeakerDetectionActive);
  const meetingRecordingAllowed = useTranscriptionContextAllowed("meeting");
  const recordingCopy = useMeetingRecordingStore((s) => s.recordingCopy);

  // The recording's note vanished and the recording went on in a new note: said once, here.
  useEffect(() => {
    if (!recordingCopy) return;
    useMeetingRecordingStore.setState({ recordingCopy: null });
    const copy = {
      id: recordingCopy.noteId,
      space_id: recordingCopy.spaceId,
      folder_id: recordingCopy.folderId,
    };
    toast({
      title: t("notes.meeting.recordingCopy.title"),
      description: t("notes.meeting.recordingCopy.description", {
        title: recordingCopy.lostTitle || t("notes.list.untitled"),
      }),
      duration: 10000,
      actions: [{ label: t("notes.meeting.recordingCopy.open"), onClick: () => openNote(copy) }],
    });
  }, [recordingCopy, t, toast]);

  const spaces = useSpaces();
  const viewNoteId = useDeviceNotesStore((s) => s.viewNoteId);
  const folders = useFolders();
  const activeContext = useActiveContext();
  const overviewSpace = useMemo(
    () => (activeContext ? (spaces.find((s) => s.id === activeContext.spaceId) ?? null) : null),
    [activeContext, spaces]
  );
  const overviewFolder = useMemo(
    () =>
      activeContext?.folderId != null
        ? (folders.find((f) => f.id === activeContext.folderId) ?? null)
        : null,
    [activeContext, folders]
  );

  useEffect(() => {
    initializeNotesTree();
  }, []);

  // Due once only the notes tree is still loading; the workspace intro waits for it from then on.
  const structureIntroDue =
    structureIntroPending && isSignedIn && teamSpacesAvailable && !isSidePanelLayout;
  // Arriving via an accepted invitation reopens the structure intro even when
  // this device has already seen it. It opens once per invitation, when no side
  // panel is in the way, and holds the gate until then.
  const [invitationIntroShownFor, setInvitationIntroShownFor] =
    useState<PersonalNotesViewProps["invitationEntry"]>(null);
  const invitationIntroDue =
    invitationEntry != null && !isSidePanelLayout && invitationIntroShownFor !== invitationEntry;
  useModalGate("notesStructureIntroPending", structureIntroDue || invitationIntroDue);

  useEffect(() => {
    if (structureIntroDue && !isTreeLoading) setShowStructureIntro(true);
  }, [structureIntroDue, isTreeLoading]);

  useEffect(() => {
    if (!invitationIntroDue) return;
    setShowStructureIntro(true);
    setInvitationIntroShownFor(invitationEntry);
  }, [invitationIntroDue, invitationEntry]);

  // Releases ControlPanel's hand-off gate in the same render that opens the structure intro just
  // above; a due intro already holds its own gate, so the workspace intro never slips in between.
  useEffect(() => {
    if (notesHandOff) onNotesHandOffDone?.();
  }, [notesHandOff, onNotesHandOffDone]);

  // The acceptance modal starts a sync before navigating here. Once the first
  // space the invitation granted (directly or via a team) appears in the local
  // mirror, take the user to it instead of leaving the newly shared content
  // hidden behind Personal.
  useEffect(() => {
    if (!invitationEntry) return;
    const invitedTeamIds = new Set(invitationEntry.teamIds);
    const invitedSpaceIds = new Set(invitationEntry.spaceIds);
    // Workspace owners/admins receive implicit access, so their invitation
    // may enumerate no grants at all. In that case, open the first accessible
    // team space belonging to the accepted workspace.
    const anyGrant = invitedTeamIds.size === 0 && invitedSpaceIds.size === 0;
    const invitedSpace = spaces.find(
      (space) =>
        space.kind === "team" &&
        space.workspace_id === invitationEntry.workspaceId &&
        space.cloud_space_id != null &&
        (anyGrant ||
          invitedSpaceIds.has(space.cloud_space_id) ||
          space.teams.some((team) => invitedTeamIds.has(team.id)))
    );
    if (!invitedSpace) return;

    setActiveNoteId(null);
    revealContainer(invitedSpace.id, null);
    setActiveContext(invitedSpace.id, null);
    onInvitationEntryHandled?.();
  }, [invitationEntry, onInvitationEntryHandled, spaces]);

  const handleStructureIntroOpenChange = useCallback((open: boolean) => {
    setShowStructureIntro(open);
    if (!open) {
      markIntroSeen(localStorage, NOTES_STRUCTURE_INTRO);
      setStructureIntroPending(false);
    }
  }, []);

  const activeNote = useActiveNote();

  // Derive folder name and calendar event name for the metadata chips
  const activeFolderName = useMemo(() => {
    if (!activeNote?.folder_id) return null;
    const folder = folders.find((f) => f.id === activeNote.folder_id);
    return folder ? folderPathLabel(folder, folders, t) : null;
  }, [activeNote?.folder_id, folders, t]);

  // The editor's move-to-folder chip only offers folders in the note's own
  // space; cross-space moves change the audience and need an explicit confirm.
  const editorFolders = useMemo(
    () =>
      orderFoldersAsTree(
        activeNote ? folders.filter((f) => f.space_id === activeNote.space_id) : folders
      ),
    [activeNote, folders]
  );

  // The linked event's stored row, tagged with the id it was looked up for so a
  // stale lookup never shows against another link.
  const [linkedEventLookup, setLinkedEventLookup] = useState<{
    id: string;
    event: CalendarEvent | null;
  } | null>(null);
  const linkedEventId = activeNote?.calendar_event_id || null;
  useEffect(() => {
    if (!linkedEventId) return;
    let cancelled = false;
    window.electronAPI.gcalGetEvent?.(linkedEventId).then((result) => {
      if (!cancelled) {
        setLinkedEventLookup({ id: linkedEventId, event: result?.success ? result.event : null });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [linkedEventId]);
  const linkedEvent = !linkedEventId
    ? null
    : linkedEventLookup?.id === linkedEventId
      ? linkedEventLookup.event
      : undefined;

  const startRecording = useCallback(() => {
    if (activeNote) handleClearPendingSummary(activeNote.id);
    return startRecordingForNote(
      activeNote ?? null,
      recordingRecorderName(activeNote ?? null, user, t),
      "record-button"
    );
  }, [activeNote, handleClearPendingSummary, user, t]);

  const stopRecording = useCallback(async () => {
    await storeStopRecording();
  }, []);

  useEffect(() => {
    const currentDraft = draftRef.current;

    if (!activeNote) {
      // Space/folder activation shows its overview by clearing activeNoteId.
      if (currentDraft || pendingDocumentRef.current || pendingEnhancedRef.current) {
        transitionToNote(null, "overview");
      }
      return;
    }

    if (!currentDraft || activeNote.id !== currentDraft.noteId) {
      // Captured writes retain the old owner while the complete next draft is
      // installed atomically.
      transitionToNote(activeNote, "switch");
      // After the transition, which reads the previous note's row for its saves.
      openNoteRowRef.current = activeNote;
      editedNoteRowRef.current = activeNote;
      return;
    }

    openNoteRowRef.current = activeNote;
    const hasPendingLocalSave =
      pendingDocumentRef.current?.noteId === activeNote.id ||
      pendingEnhancedRef.current?.noteId === activeNote.id;
    if (!hasPendingLocalSave && !hasSavingNoteWrite(activeNote.id)) {
      // External update (e.g. AI chat tool) — replace the complete draft only
      // when it has no local save pending or in flight.
      commitDraft(draftFromNote(activeNote));
      if (!hasActiveUnsavedWrites(activeNote.id)) {
        clearLastSavedNote(activeNote.id);
      }
      if (!hasFailedNoteWrite(activeNote.id)) {
        editedNoteRowRef.current = activeNote;
      }
    }
  }, [activeNote, commitDraft, transitionToNote]);

  // A save leaves the draft behind any store update it held off (see the
  // effect above). Once nothing is pending for the note, the draft takes the
  // saved row: fields the save did not write carry what a pull or ack applied.
  const resyncDraftAfterSave = useCallback(
    (noteId: number, saved: NoteItem | undefined) => {
      if (
        !saved ||
        saved.id !== noteId ||
        draftRef.current?.noteId !== noteId ||
        pendingDocumentRef.current?.noteId === noteId ||
        pendingEnhancedRef.current?.noteId === noteId
      )
        return;
      commitDraft(draftFromNote(saved));
      if (!hasActiveUnsavedWrites(noteId)) {
        clearLastSavedNote(noteId);
      }
      if (!hasFailedNoteWrite(noteId) && !hasSavingNoteWrite(noteId)) {
        editedNoteRowRef.current = saved;
      }
    },
    [commitDraft]
  );

  // A note changed elsewhere while its save was failing: the draft takes the newer text, and the
  // failed edits go to a copy.
  const resyncDraftAfterFailure = useCallback(
    (noteId: number) => {
      const row = openNoteRowRef.current;
      if (row && hasFailedNoteWrite(noteId)) resyncDraftAfterSave(noteId, row);
    },
    [resyncDraftAfterSave]
  );
  resyncDraftAfterSaveRef.current = resyncDraftAfterSave;
  resyncDraftAfterFailureRef.current = resyncDraftAfterFailure;

  const scheduleDocumentSave = useCallback(
    (
      snapshot: NoteEditorDraft,
      edits: Pick<PendingDocumentSnapshot, "contentEdited" | "clearContent">
    ) => {
      void window.electronAPI.discardNoteUndo?.(snapshot.noteId);
      markNoteEdited(snapshot.noteId);
      const current = pendingDocumentRef.current;
      if (current) clearTimeout(current.timer);

      const pending: PendingDocumentSave = {
        noteId: snapshot.noteId,
        title: snapshot.title,
        content: snapshot.content,
        ...edits,
        timer: setTimeout(async () => {
          if (pendingDocumentRef.current !== pending) return;
          pendingDocumentRef.current = null;
          setIsSaving(true);
          try {
            const result = await writePendingSave({
              noteId: pending.noteId,
              updates: documentSaveUpdates(pending),
            });
            if (result?.success) resyncDraftAfterSave(pending.noteId, result.note);
            else resyncDraftAfterFailure(pending.noteId);
          } catch (err) {
            resyncDraftAfterFailure(pending.noteId);
            logger.warn("Failed to save note", { error: (err as Error).message }, "notes");
          } finally {
            setIsSaving(false);
          }
        }, 1000),
      };
      pendingDocumentRef.current = pending;
    },
    [resyncDraftAfterFailure, resyncDraftAfterSave, writePendingSave]
  );

  const scheduleEnhancedSave = useCallback(
    (snapshot: NoteEditorDraft) => {
      void window.electronAPI.discardNoteUndo?.(snapshot.noteId);
      markNoteEdited(snapshot.noteId);
      const current = pendingEnhancedRef.current;
      if (current) clearTimeout(current.timer);

      const pending: PendingEnhancedSave = {
        noteId: snapshot.noteId,
        enhancedContent: snapshot.enhancedContent,
        timer: setTimeout(async () => {
          if (pendingEnhancedRef.current !== pending) return;
          pendingEnhancedRef.current = null;
          setIsSaving(true);
          try {
            const result = await writePendingSave({
              noteId: pending.noteId,
              updates: enhancedSaveUpdates(pending),
            });
            if (result?.success) resyncDraftAfterSave(pending.noteId, result.note);
            else resyncDraftAfterFailure(pending.noteId);
          } catch (err) {
            resyncDraftAfterFailure(pending.noteId);
            logger.warn(
              "Failed to save enhanced note content",
              { error: (err as Error).message },
              "notes"
            );
          } finally {
            setIsSaving(false);
          }
        }, 1000),
      };
      pendingEnhancedRef.current = pending;
    },
    [resyncDraftAfterFailure, resyncDraftAfterSave, writePendingSave]
  );

  const handleTitleChange = useCallback(
    (sourceNoteId: number, title: string) => {
      const next = applyNoteDraftMutation(draftRef.current, {
        sourceNoteId,
        field: "title",
        value: title,
      });
      if (!next) return;
      commitDraft(next);
      // A title edit before the save fires shares that save, so it keeps an
      // edit or a clear of the notes; on its own it writes only the title.
      const pending =
        pendingDocumentRef.current?.noteId === next.noteId ? pendingDocumentRef.current : null;
      scheduleDocumentSave(next, {
        contentEdited: pending?.contentEdited ?? false,
        clearContent: pending?.clearContent ?? false,
      });
    },
    [commitDraft, scheduleDocumentSave]
  );

  const handleContentChange = useCallback(
    (sourceNoteId: number, content: string) => {
      const next = applyNoteDraftMutation(draftRef.current, {
        sourceNoteId,
        field: "content",
        value: content,
      });
      if (!next) return;
      commitDraft(next);
      scheduleDocumentSave(next, { contentEdited: true, clearContent: !content.trim() });
    },
    [commitDraft, scheduleDocumentSave]
  );

  const handleEnhancedContentChange = useCallback(
    (sourceNoteId: number, content: string) => {
      const next = applyNoteDraftMutation(draftRef.current, {
        sourceNoteId,
        field: "enhancedContent",
        value: content,
      });
      if (!next) return;
      commitDraft(next);
      scheduleEnhancedSave(next);
    },
    [commitDraft, scheduleEnhancedSave]
  );

  const flushPendingSavesRef = useRef(flushPendingSaves);
  flushPendingSavesRef.current = flushPendingSaves;

  useEffect(() => {
    return () => void flushPendingSavesRef.current("unmount");
  }, []);

  useEffect(() => {
    setNoteEditorFlush(
      (noteId, reason) => void flushPendingSavesRef.current(reason ?? "quit", noteId)
    );
    return () => setNoteEditorFlush(null);
  }, []);

  const { createNote, createNoteIn } = useCreateNote(canAutoStartMeeting);

  const handleNotesAdded = useCallback(async () => {
    if (activeFolderId) {
      await initializeNotes(null, 50, activeFolderId);
    }
    loadFolders();
  }, [activeFolderId]);

  const discardNoteEdits = useCallback(
    (noteId: number) => {
      cancelPendingSaves(noteId);
      // Only what the editor shows: edits kept apart from it still go to their copy.
      dropUnsavedNoteWrites(noteId, TEXT_FIELDS);
      clearLastSavedNote(noteId);
    },
    [cancelPendingSaves]
  );

  const handleDelete = useCallback(
    async (id: number) => {
      handleClearPendingSummary(id);
      if (shouldCancelPendingSavesForDelete(draftRef.current?.noteId ?? null, id)) {
        cancelPendingSaves(id);
      }
      // Deleting the note being recorded deletes its transcript too, rather than saving it
      // to a copy as a delete made elsewhere would. Mark deletedHere before IPC so an in-flight
      // save rejected before main's setImmediate broadcast cannot resurrect the note.
      const unmarkRecording = markRecordingNoteDeletedByUser(id);
      const unmarkNote = markNoteDeletedHere(id);
      try {
        const result = await window.electronAPI.deleteNote(id);
        if (result?.success) {
          dropUnsavedNoteWrites(id);
          notifyLocalNoteDeleted(id);
        } else {
          unmarkRecording();
          unmarkNote();
        }
      } catch (error) {
        unmarkRecording();
        unmarkNote();
        throw error;
      }
    },
    [cancelPendingSaves, handleClearPendingSummary]
  );

  // Answers with main's result: the tree tells a refused move (success false) from a done one.
  const handleMoveNote = useCallback(
    async (noteId: number, target: NoteMoveTarget): Promise<NoteMutationResult> => {
      const result = await window.electronAPI.updateNote(noteId, {
        folder_id: target.folderId,
        space_id: target.spaceId,
      });
      // A refused move leaves the open note where it is.
      if (noteId !== activeNoteId || result?.success === false) return result;
      // The view follows the open note within the workspace. Moved to another workspace's
      // Private, the note closes: following it there would switch workspace.
      const { activeWorkspaceId, workspaces, defaultWorkspaceId } = useWorkspaceStore.getState();
      const space = getSpacesValue().find((s) => s.id === target.spaceId);
      if (
        space &&
        isSpaceInWorkspaceScope(space, activeWorkspaceId, workspaces, defaultWorkspaceId)
      ) {
        setActiveContext(target.spaceId, target.folderId);
        revealContainer(target.spaceId, target.folderId);
      } else {
        setActiveNoteId(null);
      }
      return result;
    },
    [activeNoteId]
  );

  const handleMoveToFolder = useCallback(
    async (noteId: number, folderId: number) => {
      const folder = folders.find((f) => f.id === folderId);
      if (!folder) return;
      await handleMoveNote(noteId, { spaceId: folder.space_id, folderId });
    },
    [folders, handleMoveNote]
  );

  const handleCreateFolderAndMove = useCallback(
    async (noteId: number, folderName: string) => {
      const spaceId =
        getNoteFromStore(noteId)?.space_id ??
        (await window.electronAPI.getPrivateSpaceId?.()) ??
        null;
      if (spaceId == null) return;
      const result = await createFolder(folderName, spaceId);
      if (result.success && result.folder) {
        await handleMoveToFolder(noteId, result.folder.id);
      } else if (result.error) {
        toast({
          title: t("notes.folders.couldNotCreate"),
          description: folderMutationErrorDescription(result, folders, t, {
            name: folderName,
            nested: false,
          }),
          variant: "destructive",
        });
      }
    },
    [handleMoveToFolder, toast, t, folders]
  );

  const {
    state: actionProcessingState,
    actionName,
    progress: actionProgress,
    runAction,
    cancel: cancelAction,
  } = useActionProcessing(activeNoteId ?? null);

  const activeNoteRawTranscript = activeNote?.transcript || "";
  const activeDraft = draft?.noteId === activeNote?.id ? draft : null;
  const editorNote = useMemo(
    () =>
      activeNote
        ? {
            ...activeNote,
            title: activeDraft ? activeDraft.title : activeNote.title,
            content: activeDraft ? activeDraft.content : activeNote.content,
            enhanced_content: activeDraft
              ? activeDraft.enhancedContent
              : (activeNote.enhanced_content ?? null),
          }
        : null,
    [activeDraft, activeNote]
  );
  const editorEnhancedContent = editorNote?.enhanced_content ?? null;

  const isEnhancementStale = useMemo(() => {
    if (!editorEnhancedContent || !activeNote?.enhanced_at_content_hash) return false;
    const currentHash = makeContentHash(`${editorNote?.content ?? ""}\n${activeNoteRawTranscript}`);
    return currentHash !== activeNote.enhanced_at_content_hash;
  }, [
    activeNote?.enhanced_at_content_hash,
    activeNoteRawTranscript,
    editorEnhancedContent,
    editorNote?.content,
  ]);

  const handleExportNote = useCallback(
    async (format: "md" | "txt") => {
      if (!activeNoteId) return;
      await window.electronAPI.exportNote(activeNoteId, format);
    },
    [activeNoteId]
  );

  const handleExportTranscript = useCallback(
    async (format: "txt" | "srt" | "json" | "md", recorderLabel?: string) => {
      if (!activeNoteId) return;
      await window.electronAPI.exportTranscript(activeNoteId, format, { recorderLabel });
    },
    [activeNoteId]
  );

  const handledMeetingRequest = useRef<typeof meetingRecordingRequest>(null);
  useEffect(() => {
    if (
      !meetingRecordingRequest ||
      activeNoteId !== meetingRecordingRequest.noteId ||
      activeNote?.id !== meetingRecordingRequest.noteId ||
      handledMeetingRequest.current === meetingRecordingRequest
    )
      return;
    handledMeetingRequest.current = meetingRecordingRequest;
    const note = activeNote;
    void handleMeetingRecordingRequest({
      args: {
        ...getMeetingNoteRecordingArgs(note),
        noteSessionId: meetingRecordingRequest.noteSessionId,
        recorderName: recordingRecorderName(note, user, t),
        startSource: meetingRecordingRequest.startSource,
      },
      trigger: meetingRecordingRequest.trigger,
      canAutoStart: canAutoStartMeeting,
      onSuppressed: () =>
        meetingRecordingRequest.noteSessionId
          ? window.electronAPI?.meetingNoteOpenedWithoutRecording?.(
              meetingRecordingRequest.noteSessionId
            )
          : undefined,
      startRecording: (args) => {
        handleClearPendingSummary(note.id);
        return storeStartRecording(args);
      },
      restoreFromMeetingMode: async () => {
        await window.electronAPI?.restoreFromMeetingMode?.();
      },
      onHandled: () => onMeetingRecordingRequestHandled?.(),
    }).catch((error) => {
      logger.warn(
        "Failed to handle automatic meeting recording request",
        { error: (error as Error).message },
        "meeting"
      );
    });
  }, [
    meetingRecordingRequest,
    canAutoStartMeeting,
    activeNoteId,
    activeNote,
    handleClearPendingSummary,
    onMeetingRecordingRequestHandled,
    user,
    t,
  ]);

  // Final and periodic transcript persistence live in MeetingRecordingMount /
  // the store — this view can be unmounted when an auto-end stop fires.
  const isActiveNoteRecording = isTranscribing && recordingNoteId === activeNote?.id;
  const isActiveNoteStopping = isStoppingRecording && recordingNoteId === activeNote?.id;

  const runNoteActionForNote = useCallback(
    async (
      targetNote: NoteItem,
      action: ActionItem,
      options?: NoteRunOptions & {
        transcriptOverride?: string | null;
        expectedEpoch?: number;
      }
    ) => {
      const {
        recordingNoteId: liveNoteId,
        transcript: liveTranscript,
        isTranscribing: liveIsTranscribing,
      } = useMeetingRecordingStore.getState();
      const latestStoredTranscript =
        options?.transcriptOverride ||
        getNoteFromStore(targetNote.id)?.transcript ||
        targetNote.transcript ||
        "";
      const rawTranscript =
        (liveIsTranscribing && liveNoteId === targetNote.id ? liveTranscript : "") ||
        latestStoredTranscript;
      const noteContent = targetNote.content;
      const noteEnhancedContent = targetNote.enhanced_content ?? null;
      const hasNotes = !!noteContent.trim();
      if (!hasNotes && !rawTranscript) return;
      // Uploads made before their text moved into the transcript keep it as the
      // note's text with no transcript; newer ones whose provider named no
      // speakers store it as segments without any. Either way nothing shows who
      // speaks, so it runs as a plain transcript (#2666).
      const transcriptInContent = !rawTranscript && targetNote.note_type === "upload";
      const segments = parseTranscriptSegments(rawTranscript);
      const speakerlessText = speakerlessTranscriptText(segments);
      const transcriptText = transcriptInContent ? noteContent : (speakerlessText ?? rawTranscript);

      let formattedTranscript = "";
      let meetingContext = "";
      let isMeetingNote = false;
      let hasPlainTranscript = false;
      let knownPeople: MentionPerson[] = [];
      if (transcriptText) {
        const recordedByUser = isNoteRecorder(targetNote, user?.id);
        const noteSpace = spaces.find((s) => s.id === targetNote.space_id);
        const recorderId = noteRecorderUserId(targetNote);
        const recorder =
          !recordedByUser && recorderId && noteSpace?.kind === "team" && noteSpace.cloud_space_id
            ? ((await fetchSpaceRoster(noteSpace.cloud_space_id).catch(() => [])).find(
                (member) => member.user_id === recorderId
              ) ?? null)
            : null;
        const identity: MeetingIdentity = resolveNoteRecorder({
          recordedByUser,
          user,
          recorder,
          participants: parseNoteParticipants(targetNote.participants),
        });
        if (segments.length > 0 && speakerlessText === null) {
          isMeetingNote = true;
          const mappingRows =
            (await window.electronAPI?.getSpeakerMappings?.(targetNote.id).catch(() => [])) || [];
          const speakerMappings: Record<string, string> = {};
          for (const m of mappingRows) speakerMappings[m.speaker_id] = m.display_name;

          const selfLabel = recorderLlmLabel(identity, recordedByUser, t);
          const viewerLabel = user?.name?.trim() || user?.email?.trim() || t("notes.speaker.you");
          meetingContext = buildMeetingContext(identity, selfLabel);
          formattedTranscript = buildLlmTranscript(
            segments,
            speakerMappings,
            selfLabel,
            t,
            viewerLabel,
            { coalesceTurns: true }
          );
          knownPeople = collectKnownPeople(identity, speakerMappings, segments);
        } else {
          // Plain text shows no speakers, so the run gets no Meeting Context: the model
          // can't tell who "I" is, and an invitee list invites guessed owners. The user
          // and the invitees still turn an owner the transcript names into a mention (#2666).
          hasPlainTranscript = true;
          knownPeople = collectKnownPeople(identity, {}, []);
        }
        if (!formattedTranscript) {
          formattedTranscript = transcriptText;
        }
      }

      const { input, fromSummary, material } = buildNoteRunInput(action, {
        summary: noteEnhancedContent,
        notes: transcriptInContent ? "" : noteContent,
        meetingContext,
        transcript: formattedTranscript,
      });
      if (
        options?.expectedEpoch != null &&
        pendingSummaryEpochRef.current !== options.expectedEpoch
      ) {
        return;
      }
      const contentHash = makeContentHash(`${noteContent}\n${rawTranscript}`);
      const runOptions = {
        isCloudMode,
        modelId: effectiveModelId,
        isMeetingNote,
        hasPlainTranscript,
        knownPeople,
        fromSummary,
        material,
        summaryLanguage: options?.summaryLanguage,
        allowTitleGeneration: isRegenerableNoteTitle(targetNote.title, [
          t("notes.list.untitledNote"),
          t("notes.list.newNote"),
          t("notes.sidebar.newNote"),
        ]),
      };
      if (targetNote.id === activeNoteId) {
        runAction(action, input, contentHash, runOptions);
        return;
      }
      const translated = { ...action, name: getActionName(action, t) };
      runBackgroundAction(targetNote.id, input, contentHash, translated, runOptions, {
        noModel: t("notes.actions.errors.noModel"),
        noEndpoint: t("notes.actions.errors.noEndpoint"),
        actionFailed: t("notes.actions.errors.actionFailed"),
      });
    },
    [activeNoteId, effectiveModelId, isCloudMode, runAction, spaces, t, user]
  );

  const runNoteAction = useCallback(
    (action: ActionItem, options?: NoteRunOptions) => {
      if (!editorNote) return;
      return runNoteActionForNote(editorNote, action, options);
    },
    [editorNote, runNoteActionForNote]
  );

  const pendingNoteActionBusyKey = useActionProcessingStore((s) =>
    Object.keys(pendingSummariesByNote)
      .filter((id) => selectNoteActionState(s, Number(id)).status === "processing")
      .sort()
      .join(",")
  );

  // Drain queued post-diarization summaries for notes whose NoteEditor is currently
  // unmounted (e.g., user switched to another note while diarization was finishing).
  useEffect(() => {
    const entries = Object.entries(pendingSummariesByNote);
    if (entries.length === 0) return;

    for (const [noteIdKey, pendingAction] of entries) {
      const noteId = Number(noteIdKey);
      if (!Number.isFinite(noteId)) continue;
      if (viewNoteId == null && editorNote?.id === noteId) continue;
      if (diarizingNoteIds[noteIdKey]) continue;
      if ((isTranscribing || isStoppingRecording) && recordingNoteId === noteId) continue;
      if (
        selectNoteActionState(useActionProcessingStore.getState(), noteId).status === "processing"
      ) {
        continue;
      }

      const epoch = pendingSummaryEpochRef.current;
      const transcriptOverride =
        completedDiarization?.noteId === noteId && completedDiarization.segments.length > 0
          ? serializeTranscriptSegments(completedDiarization.segments)
          : null;
      handleClearPendingSummary(noteId);

      void (async () => {
        const storedNote =
          getNoteFromStore(noteId) ??
          (await window.electronAPI?.getNote?.(noteId).catch(() => null)) ??
          null;
        if (pendingSummaryEpochRef.current !== epoch || !storedNote || storedNote.deleted_at) {
          return;
        }
        await runNoteActionForNote(storedNote, pendingAction, {
          ...pendingSummaryOptionsRef.current[noteId],
          transcriptOverride,
          expectedEpoch: epoch,
        });
      })();
    }
  }, [
    completedDiarization,
    diarizingNoteIds,
    editorNote?.id,
    handleClearPendingSummary,
    isStoppingRecording,
    isTranscribing,
    pendingNoteActionBusyKey,
    pendingSummariesByNote,
    recordingNoteId,
    runNoteActionForNote,
    viewNoteId,
  ]);

  return (
    <div className="flex h-full">
      <div
        className={cn(
          // A wide list never takes more than 30% of the window, so the note and its chat keep room.
          "max-w-[30%] shrink-0 overflow-hidden transition-[width] duration-300 ease-out",
          // Follows the pointer while it's dragged; the transition is for collapsing.
          notesListResize.isResizing && "transition-none"
        )}
        style={{ width: isSidePanelLayout ? 0 : notesListWidth }}
      >
        <div
          ref={notesListResize.panelRef}
          className="relative max-w-full shrink-0 border-e border-default flex flex-col h-full"
          style={{ width: notesListWidth }}
        >
          <PanelResizeHandle
            edge="end"
            isResizing={notesListResize.isResizing}
            onPointerDown={notesListResize.startResize}
          />
          <div className="px-2 pt-2 pb-1 shrink-0 space-y-0.5">
            <button
              onClick={() => setManagerRequest({ kind: "template" })}
              className={cn(
                "flex items-center gap-2 w-full px-2 py-1.5 rounded-md text-xs",
                "text-primary/85 hover:text-primary hover:bg-text-primary/5",
                "transition-colors duration-150",
                "focus:outline-none focus-visible:ring-1 focus-visible:ring-focus/30"
              )}
            >
              <Sparkles size={14} className="shrink-0" />
              {t("notes.sidebar.templatesAndActions")}
            </button>
          </div>

          <SpacesTree
            onFlushPendingSaves={savePendingNow}
            onDeleteNote={handleDelete}
            onMoveNote={handleMoveNote}
            onCreateFolderAndMove={handleCreateFolderAndMove}
            onNewNote={createNoteIn}
            onShowStructureIntro={() => setShowStructureIntro(true)}
          />
        </div>
      </div>

      <div className="flex-1 flex flex-col min-w-0 min-h-0">
        {viewNoteId != null ? (
          <DeviceNoteView id={viewNoteId} />
        ) : editorNote ? (
          <NoteEditor
            key={editorNote.id}
            note={editorNote}
            onTitleChange={handleTitleChange}
            onContentChange={handleContentChange}
            isSaving={isSaving}
            isRecording={isActiveNoteRecording}
            isProcessing={isActiveNoteStopping}
            recordingAllowed={meetingRecordingAllowed}
            onStartRecording={startRecording}
            onStopRecording={stopRecording}
            onExportNote={handleExportNote}
            onExportTranscript={handleExportTranscript}
            enhancement={
              editorEnhancedContent
                ? {
                    content: editorEnhancedContent,
                    isStale: isEnhancementStale,
                    onChange: handleEnhancedContentChange,
                  }
                : undefined
            }
            onLiveSpeakerLock={lockSpeaker}
            onLiveSegmentLock={lockSegmentSpeaker}
            sessionDiarizationEnabled={sessionDiarizationEnabled}
            sessionExpectedCount={sessionExpectedCount}
            sessionSharedMic={sessionSharedMic}
            userTouchedStepper={userTouchedStepper}
            liveSpeakerDetectionActive={liveSpeakerDetectionActive}
            onSetSessionSharedMic={setSessionSharedMic}
            onSetSessionExpectedCount={setSessionExpectedCount}
            folderName={activeFolderName}
            linkedEvent={linkedEvent}
            folders={editorFolders}
            onMoveToFolder={handleMoveToFolder}
            onCreateFolderAndMove={handleCreateFolderAndMove}
            onCancelPendingSaves={discardNoteEdits}
            onFlushPendingSaves={savePendingNow}
            actionProcessingState={actionProcessingState}
            actionName={actionName}
            actionProgress={actionProgress}
            onCancelAction={cancelAction}
            onRunNoteAction={runNoteAction}
            onManageActions={(kind) => setManagerRequest({ kind })}
            pendingSummaryAction={pendingSummariesByNote[editorNote.id] ?? null}
            onQueuePendingSummary={handleQueuePendingSummary}
            onClearPendingSummary={handleClearPendingSummary}
          />
        ) : activeContext && overviewSpace ? (
          <ContainerOverview
            key={
              activeContext.folderId != null
                ? `f:${activeContext.folderId}`
                : `s:${activeContext.spaceId}`
            }
            space={overviewSpace}
            folder={overviewFolder}
            onOpenNote={setActiveNoteId}
            onNewNote={createNote}
            onAddExisting={activeFolderId != null ? () => setShowAddNotesDialog(true) : undefined}
            onOpenActionManager={setManagerRequest}
          />
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center -mt-6">
            <svg
              className="text-primary mb-5"
              width="72"
              height="64"
              viewBox="0 0 72 64"
              fill="none"
            >
              <rect
                x="22"
                y="2"
                width="32"
                height="42"
                rx="3"
                transform="rotate(6 38 23)"
                fill="currentColor"
                fillOpacity={0.025}
                stroke="currentColor"
                strokeOpacity={0.06}
              />
              <rect
                x="18"
                y="5"
                width="32"
                height="42"
                rx="3"
                transform="rotate(3 34 26)"
                fill="currentColor"
                fillOpacity={0.04}
                stroke="currentColor"
                strokeOpacity={0.08}
              />
              <rect
                x="14"
                y="8"
                width="32"
                height="42"
                rx="3"
                fill="currentColor"
                fillOpacity={0.05}
                stroke="currentColor"
                strokeOpacity={0.1}
              />
              <rect
                x="20"
                y="16"
                width="16"
                height="2"
                rx="1"
                fill="currentColor"
                fillOpacity={0.08}
              />
              <rect
                x="20"
                y="21"
                width="20"
                height="2"
                rx="1"
                fill="currentColor"
                fillOpacity={0.06}
              />
              <rect
                x="20"
                y="26"
                width="12"
                height="2"
                rx="1"
                fill="currentColor"
                fillOpacity={0.05}
              />
              <rect
                x="20"
                y="31"
                width="18"
                height="2"
                rx="1"
                fill="currentColor"
                fillOpacity={0.04}
              />
              <circle
                cx="54"
                cy="50"
                r="5"
                fill="currentColor"
                fillOpacity={0.03}
                stroke="currentColor"
                strokeOpacity={0.06}
              />
              <path
                d="M51.5 50L53 51.5L56.5 48"
                stroke="currentColor"
                strokeOpacity={0.12}
                strokeWidth={1.2}
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            {notes.length === 0 ? (
              <>
                <h3 className="text-xs font-semibold text-primary/60 mb-1">
                  {t(notesEmptyTitleKey(activeFolderId != null))}
                </h3>
                <p className="text-xs text-primary/50 dark:text-primary/45 text-center max-w-55 mb-4">
                  {t("notes.empty.description")}
                </p>
                <div className="flex items-center gap-2">
                  <button
                    onClick={createNote}
                    className="flex items-center gap-1.5 px-4 h-7 rounded-md bg-brand-solid/8 dark:bg-brand-solid/10 border border-brand-solid/12 dark:border-brand-solid/15 text-xs font-medium text-brand-solid/70 hover:bg-brand-solid/12 hover:text-brand-solid hover:border-brand-solid/20 transition-colors"
                  >
                    <Plus size={11} />
                    {t("notes.empty.createNote")}
                  </button>
                  {/* AddNotesToFolderDialog only mounts for folder contexts —
                      space-root empty states offer just "Create note". */}
                  {activeFolderId != null && (
                    <button
                      onClick={() => setShowAddNotesDialog(true)}
                      className="flex items-center gap-1.5 px-4 h-7 rounded-md border border-text-primary/8 text-xs text-primary/45 hover:text-primary/60 hover:border-text-primary/15 hover:bg-text-primary/3 transition-colors"
                    >
                      {t("notes.addToFolder.addExisting")}
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <h3 className="text-xs font-semibold text-primary/60 mb-1">
                  {t("notes.empty.selectTitle")}
                </h3>
                <p className="text-xs text-primary/50 dark:text-primary/45 text-center max-w-50">
                  {t("notes.empty.selectDescription")}
                </p>
              </>
            )}
          </div>
        )}
      </div>

      {activeFolderId && (
        <AddNotesToFolderDialog
          open={showAddNotesDialog}
          onOpenChange={setShowAddNotesDialog}
          targetFolderId={activeFolderId}
          onNotesAdded={handleNotesAdded}
        />
      )}

      <ActionManagerDialog
        open={managerRequest !== null}
        onOpenChange={(open) => !open && setManagerRequest(null)}
        initialKind={managerRequest?.kind ?? "template"}
        initialActionId={managerRequest?.actionId ?? null}
        initialCreate={managerRequest?.create ?? false}
      />

      <NotesStructureIntroDialog
        open={showStructureIntro}
        onOpenChange={handleStructureIntroOpenChange}
      />
    </div>
  );
}
