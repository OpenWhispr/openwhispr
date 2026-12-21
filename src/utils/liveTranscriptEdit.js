// Click-to-edit for the live transcript. Clicking the transcript while
// recording stops the take and holds the paste until the user has corrected
// the text. One session at a time; the audio hook awaits it before pasting.
const listeners = new Set();
let state = { active: false, finalText: null, draft: "" };
let resolveEdit = null;

const setState = (next) => {
  state = next;
  for (const listener of listeners) listener();
};

export const liveTranscriptEdit = {
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  getState: () => state,
  begin() {
    if (state.active) return;
    setState({ active: true, finalText: null, draft: "" });
  },
  // The transcript has arrived and is being prepared (snippets can take a
  // while), so the edit is not an orphan even though recording is over.
  expectResult() {
    if (!state.active || state.finalText !== null || state.pending) return;
    setState({ ...state, pending: true });
  },
  // Called by the audio hook with the finished transcript. Resolves with the
  // text to paste, or null when the user discarded it.
  awaitEdit(finalText) {
    if (!state.active) return Promise.resolve(finalText);
    setState({ active: true, finalText, draft: finalText });
    return new Promise((resolve) => {
      resolveEdit = resolve;
    });
  },
  setDraft(draft) {
    if (state.active) state = { ...state, draft };
  },
  finish(result) {
    const resolve = resolveEdit;
    resolveEdit = null;
    const wasActive = state.active;
    setState({ active: false, finalText: null, draft: "" });
    // A paste brings its own target forward; without one the app the user
    // was dictating into has to be given the keyboard back.
    if (wasActive) window.electronAPI?.setLiveEditFocus?.(false, result === null);
    resolve?.(result);
  },
  commit() {
    if (!state.active || state.finalText === null) return;
    this.finish(state.draft.trim() || null);
  },
  cancel() {
    this.finish(null);
  },
};
