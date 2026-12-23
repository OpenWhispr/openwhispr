import type { NoteItem } from "../types/electron";
import {
  carriesTypedText,
  type PendingNoteUpdates,
  type PendingNoteWrite,
} from "./noteEditorPendingSave";

// Note saves sent but not known to be stored. One that fails is kept here, past the editor that
// made it, shown again when its note is, and tried again at quit; a newer save of the same fields
// replaces it.

const TEXT_FIELDS = ["title", "content", "enhanced_content"] as const;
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
}

/** `kept`: the text is stored, in the note or a copy of it, or the user deleted the note. */
type SendNoteWrite<T> = (write: PendingNoteWrite) => Promise<{ result: T; kept: boolean }>;

const unsaved = new Set<UnsavedWrite>();
const running = new Set<Promise<unknown>>();
// The text last saved from each note here, which the store may not have given its editor back yet.
const lastSaved = new Map<number, PendingNoteUpdates>();
let flushEditor: (() => void) | null = null;

const readStored = async (noteId: number): Promise<NoteItem | null | undefined> => {
  try {
    return await window.electronAPI.getNote(noteId);
  } catch {
    return undefined;
  }
};

/** A newer save, or a discard of the note's edits (no fields named), takes these over. */
export function dropUnsavedNoteWrites(noteId: number, savedFields?: readonly string[]): void {
  const fields: readonly string[] = savedFields ?? TEXT_FIELDS;
  for (const entry of unsaved) {
    // A newer save holds only what its editor showed.
    if (entry.noteId !== noteId || (savedFields && entry.apart)) continue;
    const { clear_fields: clears, ...updates } = entry.updates;
    const left = Object.entries(updates).filter(([field]) => !fields.includes(field));
    if (left.length === 0) {
      unsaved.delete(entry);
      continue;
    }
    const clearsLeft = clears?.filter((field) => !fields.includes(field)) ?? [];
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
  running.add(save);
  return save;
}

export function sendNoteWrite<T>(
  write: PendingNoteWrite,
  opened: StoredText | null,
  send: SendNoteWrite<T>,
  copy: (write: PendingNoteWrite) => Promise<boolean>
): Promise<T> {
  dropUnsavedNoteWrites(write.noteId, Object.keys(write.updates));
  const sendAndNote: SendNoteWrite<T> = async (current) => {
    const sent = await send(current);
    if (sent.kept) {
      lastSaved.set(current.noteId, { ...lastSaved.get(current.noteId), ...current.updates });
    }
    return sent;
  };
  const entry: UnsavedWrite = { ...write, opened, send: sendAndNote, copy, state: "saving" };
  unsaved.add(entry);
  return run(entry, sendAndNote);
}

// A note changed since (another device's edit), or that may have been, keeps its text; these edits
// go to a copy. A rename or a clear has no text for a copy, so not knowing doesn't stop it.
// Compared with what the editor had, never with a read made after the failure: that one may already
// hold the other device's edit.
function changedSince({ noteId, opened, updates }: UnsavedWrite, note: StoredText): boolean {
  if (!opened) return carriesTypedText(updates);
  // `updates` too: a save can be stored and still report a failure.
  const known = [opened, updates, lastSaved.get(noteId) ?? {}];
  return TEXT_FIELDS.some(
    (field) =>
      field in updates &&
      !known.some((text) => field in text && (text[field] ?? "") === (note[field] ?? ""))
  );
}

function retry(entry: UnsavedWrite): void {
  entry.state = "retrying";
  const send: SendNoteWrite<unknown> = async ({ noteId }) => {
    const note = await readStored(noteId);
    // A newer save or a discard took these edits over during the read.
    if (!unsaved.has(entry)) return { result: null, kept: true };
    if (note === undefined) return { result: null, kept: false };
    const write = { noteId, updates: entry.updates };
    // Once apart, always: a later save of the note holds the newer text, not these edits.
    const changed = note && !note.deleted_at && (entry.apart || changedSince(entry, note));
    return changed ? { result: null, kept: await entry.copy(write) } : entry.send(write);
  };
  // A failure is kept again, and saveNoteEdits reports it.
  void run(entry, send).catch(() => {});
}

/**
 * The note as its editor shows it: with the edits not stored yet, so that typing goes on from them
 * rather than replacing them. Edits to a note changed elsewhere since go to a copy now.
 */
export function withUnsavedEdits(note: NoteItem): NoteItem {
  let shown = note;
  for (const entry of unsaved) {
    if (entry.noteId !== note.id || entry.apart) continue;
    // A first attempt still under way may yet be stored.
    if (entry.state !== "saving" && changedSince(entry, note)) {
      entry.apart = true;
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
    (entry) => entry.noteId === noteId && entry.state === "failed" && !entry.apart
  );
}

/** The open editor's own pending edits; null when no editor is open. */
export function setNoteEditorFlush(flush: (() => void) | null): void {
  flushEditor = flush;
}

/** Sends the open editor's pending edits, and waits for the saves under way. */
export async function settleNoteSaves(): Promise<void> {
  flushEditor?.();
  await Promise.allSettled(running);
}

/** Saves every note edit, trying a failed one once more. False when one still isn't stored. */
export async function saveNoteEdits(): Promise<boolean> {
  let retried = false;
  for (;;) {
    flushEditor?.();
    if (running.size > 0) {
      await Promise.allSettled(running);
      continue;
    }
    const failed = [...unsaved].filter((entry) => entry.state === "failed");
    if (failed.length === 0) return true;
    if (retried) return false;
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
}
