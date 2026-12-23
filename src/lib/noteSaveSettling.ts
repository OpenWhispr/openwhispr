let settle: (() => Promise<void>) | null = null;

/** Called by unsavedNoteWrites as it loads, before any editor can hold an edit. */
export function setNoteSaveSettler(next: () => Promise<void>): void {
  settle = next;
}

/**
 * Sends the open editor's pending edits, and waits for the saves under way. Kept apart from
 * unsavedNoteWrites, which binds window listeners as it loads, so sync can load without them.
 */
export async function settleNoteSaves(): Promise<void> {
  await settle?.();
}
