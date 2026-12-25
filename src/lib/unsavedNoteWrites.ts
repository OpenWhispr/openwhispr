import type { NoteItem } from "../types/electron";
import {
  carriesTypedText,
  type PendingNoteUpdates,
  type PendingNoteWrite,
} from "./noteEditorPendingSave";
import {
  notifyLocalNoteDeleted,
  registerLocalNoteDeleted,
  registerUnsavedWritesReset,
  runUnsavedWritesResets,
  setNoteSaveSettler,
} from "./noteSaveSettling";

export { notifyLocalNoteDeleted, registerLocalNoteDeleted, registerUnsavedWritesReset };

// Note saves sent but not known to be stored. One that fails is kept here, past the editor that
// made it, shown again when its note is, and tried again at quit; a newer save of the same fields
// replaces it.

export const TEXT_FIELDS = ["title", "content", "enhanced_content"] as const;
type StoredText = Pick<NoteItem, (typeof TEXT_FIELDS)[number]>;

interface UnsavedWrite {
  readonly noteId: number;
  updates: PendingNoteUpdates;
  readonly send: SendNoteWrite<unknown>;
  readonly copy: (write: PendingNoteWrite) => Promise<boolean>;
  state: "saving" | "failed" | "retrying";
  /** The note as its editor had it from the store when these edits began. */
  readonly opened: StoredText | null;
  /** The note changed elsewhere since, so its editor doesn't show these edits: they get a copy. */
  apart?: boolean;
  /** The note vanished elsewhere and rescuing to a copy failed: retry on later note saves. */
  vanished?: boolean;
}

/** `kept`: the text is stored, in the note or a copy of it, or the user deleted the note. */
type SendNoteWrite<T> = (
  write: PendingNoteWrite
) => Promise<{ result: T; kept: boolean; storedOnNote?: boolean; vanished?: boolean }>;

type NoteEditorFlush = (noteId?: number, reason?: "quit" | "sync") => void;
type DetachedSaveFailureHandler = (text: string) => void;

const SETTLE_LIMIT_MS = 5000;

const unsaved = new Set<UnsavedWrite>();
const running = new Map<Promise<unknown>, number>();
// The normalized text last saved to each note row here, which the store may not have returned yet.
const lastSaved = new Map<number, Partial<StoredText>>();
let flushEditor: NoteEditorFlush | null = null;
let onDetachedSaveFailed: DetachedSaveFailureHandler | null = null;

const isDetached = (entry: UnsavedWrite): boolean => Boolean(entry.apart || entry.vanished);

function formatDetachedFailedEdits(entries: UnsavedWrite[]): string {
  return entries
    .map((entry) =>
      TEXT_FIELDS.map((field) => (entry.updates[field] ?? "").trim())
        .filter(Boolean)
        .join("\n\n")
    )
    .filter(Boolean)
    .join("\n\n---\n\n");
}

/** Registers a handler called when quit/sign-out saving still leaves hidden failed edits unsaved. */
export function registerDetachedSaveFailureHandler(
  handler: DetachedSaveFailureHandler | null
): () => void {
  onDetachedSaveFailed = handler;
  return () => {
    if (onDetachedSaveFailed === handler) onDetachedSaveFailed = null;
  };
}

const readStored = async (noteId: number): Promise<NoteItem | null | undefined> => {
  try {
    return await window.electronAPI.getNote(noteId);
  } catch {
    return undefined;
  }
};

/** Clears all account-scoped in-memory note write tracking on sign-out or account switch. */
export function resetUnsavedNoteWrites(): void {
  unsaved.clear();
  running.clear();
  lastSaved.clear();
  runUnsavedWritesResets();
}

export function recordNoteSaved(noteId: number, updates: PendingNoteUpdates): void {
  const next: Partial<StoredText> = { ...lastSaved.get(noteId) };
  for (const field of TEXT_FIELDS) {
    if (field in updates) {
      next[field] = fieldValueOf(updates, field);
    }
  }
  lastSaved.set(noteId, next);
}

export function clearLastSavedNote(noteId: number): void {
  lastSaved.delete(noteId);
}

/**
 * A newer save, a discard of what the editor shows, or the note's deletion (no fields named) takes
 * these over.
 */
export function dropUnsavedNoteWrites(noteId: number, savedFields?: readonly string[]): void {
  if (!savedFields) lastSaved.delete(noteId);
  for (const entry of unsaved) {
    if (entry.noteId !== noteId) continue;
    if (!savedFields) {
      unsaved.delete(entry);
      continue;
    }
    // A newer save or a discard covers only what the editor showed.
    if (isDetached(entry)) continue;
    const { clear_fields: clears, ...updates } = entry.updates;
    const left = Object.entries(updates).filter(([field]) => !savedFields.includes(field));
    if (left.length === 0) {
      unsaved.delete(entry);
      continue;
    }
    const clearsLeft = clears?.filter((field) => !savedFields.includes(field)) ?? [];
    entry.updates = {
      ...Object.fromEntries(left),
      ...(clearsLeft.length > 0 && { clear_fields: clearsLeft }),
    };
  }
}

function run<T>(entry: UnsavedWrite, send: SendNoteWrite<T>): Promise<T> {
  const attempt = async () => {
    let kept = false;
    try {
      const sent = await send({ noteId: entry.noteId, updates: entry.updates });
      kept = sent.kept;
      return sent.result;
    } finally {
      if (kept) {
        unsaved.delete(entry);
      } else {
        entry.state = "failed";
      }
    }
  };
  const save = attempt().finally(() => running.delete(save));
  running.set(save, entry.noteId);
  return save;
}

export function sendNoteWrite<T>(
  write: PendingNoteWrite,
  opened: StoredText | null,
  send: SendNoteWrite<T>,
  copy: (write: PendingNoteWrite) => Promise<boolean>
): Promise<T> {
  dropUnsavedNoteWrites(write.noteId, Object.keys(write.updates));
  const entry: UnsavedWrite = {
    ...write,
    opened,
    send: async (current) => {
      const sent = await send(current);
      if (sent.vanished) entry.vanished = true;
      if (sent.storedOnNote ?? sent.kept) {
        if (unsaved.has(entry)) recordNoteSaved(current.noteId, current.updates);
        retryFailedNoteCopies();
      }
      return sent;
    },
    copy,
    state: "saving",
  };
  unsaved.add(entry);
  return run(entry, entry.send as SendNoteWrite<T>);
}

const fieldValueOf = (text: Partial<PendingNoteUpdates>, field: (typeof TEXT_FIELDS)[number]) =>
  field !== "title" && text.clear_fields?.includes(field) ? "" : (text[field] ?? "");

// A note changed since (another device's edit), or that may have been, keeps its text; these edits
// go to a copy. A rename or a clear has no text for a copy, so not knowing doesn't stop it.
// Compared with what the editor had, never with a read made after the failure: that one may already
// hold the other device's edit.
function changedSince({ noteId, opened, updates }: UnsavedWrite, note: StoredText): boolean {
  if (!opened) return carriesTypedText(updates);
  // `updates` too: a save can be stored and still report a failure.
  const known: Array<Partial<PendingNoteUpdates>> = [opened, updates, lastSaved.get(noteId) ?? {}];
  return TEXT_FIELDS.some(
    (field) =>
      field in updates &&
      !known.some((text) => field in text && fieldValueOf(text, field) === (note[field] ?? ""))
  );
}

function retry(entry: UnsavedWrite): void {
  entry.state = "retrying";
  const send: SendNoteWrite<unknown> = async ({ noteId }) => {
    // Once apart, always: even if the note is later deleted elsewhere, these edits must go to their
    // own copy rather than entry.send (which could overwrite a newer rescued copy).
    if (entry.apart) {
      return {
        result: null,
        kept: await entry.copy({ noteId, updates: entry.updates }),
        storedOnNote: false,
      };
    }
    const note = await readStored(noteId);
    // A newer save or a discard took these edits over during the read.
    if (!unsaved.has(entry)) return { result: null, kept: true, storedOnNote: false };
    if (note === undefined) return { result: null, kept: false, storedOnNote: false };
    const write = { noteId, updates: entry.updates };
    const changed = Boolean(note) && !note.deleted_at && changedSince(entry, note);
    if (changed) entry.apart = true;
    return changed
      ? { result: null, kept: await entry.copy(write), storedOnNote: false }
      : entry.send(write);
  };
  // A failure is kept again, and saveNoteEdits reports it.
  void run(entry, send).catch(() => {});
}

// No editor shows edits kept apart or whose note vanished, so nothing else would try their copy
// again before quit. A save that went through means notes can be stored again.
export function retryFailedNoteCopies(): void {
  for (const entry of unsaved) {
    if (isDetached(entry) && entry.state === "failed") retry(entry);
  }
}

/**
 * The note as its editor shows it: with the edits not stored yet, so that typing goes on from them
 * rather than replacing them. Edits to a note changed elsewhere since go to a copy now, and
 * already-detached failed edits for this note are tried again.
 */
export function withUnsavedEdits(note: NoteItem): NoteItem {
  let shown = note;
  for (const entry of unsaved) {
    if (entry.noteId !== note.id) continue;
    // A first attempt still under way may yet be stored.
    if (entry.apart || (entry.state !== "saving" && changedSince(entry, note))) {
      entry.apart = true;
      if (entry.state === "failed") retry(entry);
      continue;
    }
    if (entry.vanished) {
      if (entry.state === "failed") retry(entry);
      continue;
    }
    const { clear_fields: _clears, ...edits } = entry.updates;
    shown = { ...shown, ...edits };
  }
  return shown;
}

/** Whether edits its editor shows failed to save, and aren't being tried again. */
export function hasFailedNoteWrite(noteId: number): boolean {
  return [...unsaved].some(
    (entry) => entry.noteId === noteId && entry.state === "failed" && !isDetached(entry)
  );
}

/** Whether a first-attempt save for this note is currently in flight. */
export function hasSavingNoteWrite(noteId: number): boolean {
  return [...unsaved].some(
    (entry) => entry.noteId === noteId && entry.state === "saving" && !isDetached(entry)
  );
}

/** Whether any visible local write for this note is still in flight or waiting to retry. */
export function hasActiveUnsavedWrites(noteId: number): boolean {
  return [...unsaved].some((entry) => entry.noteId === noteId && !isDetached(entry));
}

/** The open editor's own pending edits; null when no editor is open. */
export function setNoteEditorFlush(flush: NoteEditorFlush | null): void {
  flushEditor = flush;
}

const matchingRunning = (noteId?: number): Promise<unknown>[] => {
  const pending: Promise<unknown>[] = [];
  for (const [promise, id] of running) {
    if (noteId == null || id === noteId) pending.push(promise);
  }
  return pending;
};

/** Awaits in-flight saves and retries failed writes for one note (or all); false when any remain failed. */
export async function flushNoteWrites(noteId?: number): Promise<boolean> {
  let retried = false;
  for (;;) {
    const active = matchingRunning(noteId);
    if (active.length > 0) {
      await Promise.allSettled(active);
      continue;
    }
    const failed = [...unsaved].filter(
      (entry) =>
        (noteId == null || entry.noteId === noteId) &&
        entry.state === "failed" &&
        !isDetached(entry)
    );
    if (failed.length === 0) return true;
    if (retried) return false;
    retried = true;
    failed.forEach(retry);
  }
}

/**
 * Flushes pending edits and retries failed saves for one note (or all notes) before a sync pull.
 * Bounded so a hung save never blocks sync indefinitely. Returns true if unpersisted writes remain.
 */
export async function settleLocalNoteSaves(noteId?: number): Promise<boolean> {
  flushEditor?.(noteId, "sync");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      flushNoteWrites(noteId),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SETTLE_LIMIT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
  return noteId != null
    ? hasActiveUnsavedWrites(noteId)
    : [...unsaved].some((entry) => !isDetached(entry));
}

setNoteSaveSettler(settleLocalNoteSaves);

/** Saves every note edit, trying a failed one once more. False when one still isn't stored. */
export async function saveNoteEdits(): Promise<boolean> {
  let retried = false;
  for (;;) {
    flushEditor?.(undefined, "quit");
    if (running.size > 0) {
      await Promise.allSettled(running.keys());
      continue;
    }
    const failed = [...unsaved].filter((entry) => entry.state === "failed");
    if (failed.length === 0) return true;
    if (retried) {
      const detachedText = formatDetachedFailedEdits(failed.filter(isDetached));
      if (detachedText) onDetachedSaveFailed?.(detachedText);
      return false;
    }
    retried = true;
    failed.forEach(retry);
  }
}

if (typeof window !== "undefined") {
  window.electronAPI?.onNoteDeleted?.(({ id, deletedHere }) => {
    if (deletedHere) dropUnsavedNoteWrites(id);
  });
  window.electronAPI?.onFolderDeleted?.(({ noteIds, deletedHere }) => {
    if (deletedHere) noteIds?.forEach((id) => dropUnsavedNoteWrites(id));
  });
  // Never return a value from this listener: Electron treats one as refusing the unload.
  window.addEventListener("beforeunload", () => {
    void saveNoteEdits();
  });
  // Main calls this at quit: its before-quit ends in app.exit, which skips beforeunload.
  window.savePendingNoteEdits = saveNoteEdits;
  window.settleNoteSaves = settleLocalNoteSaves;
}
