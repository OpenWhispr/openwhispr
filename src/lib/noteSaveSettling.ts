type NoteSaveSettler = (noteId?: number) => Promise<boolean | void>;

let settle: NoteSaveSettler | null = null;
const resetCallbacks = new Set<() => void>();
const localNoteDeletedCallbacks = new Set<(noteId: number) => void>();

/** Called by unsavedNoteWrites as it loads, before any editor can hold an edit. */
export function setNoteSaveSettler(next: NoteSaveSettler | null): void {
  settle = next;
}

/**
 * Sends the open editor's pending edits, retries failed writes, and waits for saves under way.
 * Returns true when unpersisted failed writes still remain for the target note.
 * Kept apart from unsavedNoteWrites, which binds window listeners as it loads, so sync and
 * stores can load without binding note-editor window listeners.
 */
export async function settleNoteSaves(noteId?: number): Promise<boolean> {
  return Boolean(await settle?.(noteId));
}

export function registerUnsavedWritesReset(callback: () => void): () => void {
  resetCallbacks.add(callback);
  return () => resetCallbacks.delete(callback);
}

export function runUnsavedWritesResets(): void {
  for (const callback of resetCallbacks) {
    try {
      callback();
    } catch {
      // Best-effort cleanup across listeners.
    }
  }
}

export function registerLocalNoteDeleted(callback: (noteId: number) => void): () => void {
  localNoteDeletedCallbacks.add(callback);
  return () => localNoteDeletedCallbacks.delete(callback);
}

export function notifyLocalNoteDeleted(noteId: number): void {
  for (const callback of localNoteDeletedCallbacks) {
    try {
      callback(noteId);
    } catch {
      // Best-effort cleanup across listeners.
    }
  }
}
