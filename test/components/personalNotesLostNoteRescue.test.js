const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

// The editor saves a second after typing stops. When the open note is deleted
// on another device (or with its folder, or with a teamspace the user lost)
// inside that second, the save is refused and what was typed would be gone: the
// editor saves it as a new note in Private instead, unless the note was deleted
// here. The copy holds only what the save carried, never the rest of the note.
// PersonalNotesView is real; NoteEditor is a stub that exposes its props.

const OWNER = "account-1";
const NOTE = {
  id: 11,
  title: "Standup",
  content: "Notes",
  enhanced_content: "Summary",
  transcript: "[transcript]",
  folder_id: 5,
  space_id: 1,
  note_type: "meeting",
};

const MOCKS = {
  "/ui/useToast": `
    const toast = (props) => { globalThis.__toasts.push(props); return "1"; };
    export const useToast = () => ({ toast, dismiss() {} });
  `,
  "/icons": `export const Plus = () => null; export const Sparkles = () => null;`,
  "./NoteEditor": `
    export default function NoteEditor(props) {
      globalThis.__editorProps = props;
      return null;
    }`,
  "./SpacesTree": `export default (props) => { globalThis.__treeProps = props; return null; };`,
  "/overview/ContainerOverview": `export const ContainerOverview = () => null;`,
  "./NotesStructureIntroDialog": `export default () => null;`,
  "./ActionManagerDialog": `export default () => null;`,
  "./AddNotesToFolderDialog": `export default () => null;`,
  "/hooks/useActionProcessing": `
    export const useActionProcessing = () => ({ state: "idle", actionName: null, runAction() {} });
  `,
  "/hooks/useTeamSpacesCapability": `export const useTeamSpacesCapability = () => false;`,
  "/useAuth": `export const useAuth = () => ({ isLoaded: true, isSignedIn: false, user: null });`,
  "/stores/deviceNotesStore": `
    export const useDeviceNotesStore = (select) => select({ viewNoteId: null });
  `,
  "/stores/noteStore": `
    const note = () => globalThis.__note;
    const spaces = () => globalThis.__spaces;
    export const setActiveNoteId = () => {};
    export const useActiveNoteId = () => note()?.id ?? null;
    export const useActiveNote = () => note();
    export const useNotes = () => [];
    export const useSpaces = () => spaces();
    export const getSpacesValue = () => spaces();
    export const useFolders = () => [];
    export const useActiveFolderId = () => null;
    export const useActiveContext = () => null;
    export const useIsTreeLoading = () => false;
    export const initializeNotes = async () => {};
    export const initializeNotesTree = async () => {};
    export const loadFolders = async () => {};
    export const setActiveContext = () => {};
    export const revealContainer = () => {};
    export const createFolder = async () => ({ success: false });
    export const getNoteFromStore = () => note();
    export const markNoteDeletedHere = () => () => {};
    export const markNoteEdited = () => {};
    export const openNote = (copy) => globalThis.__opened.push(copy);
    export const wasNoteDeletedHere = (id) => globalThis.__deletedHere.has(id);
  `,
};

// A recording store whose answers the tests set: which notes a recording went on in
// (globalThis.__recordingCopies) and the deletes it was told were the user's.
const RECORDING_STORE = `
  import { create } from "zustand";
  export const useMeetingRecordingStore = create(() => ({
    isRecording: false,
    isTranscribing: false,
    recordingNoteId: null,
    recordingCopy: null,
    diarizationSessionId: null,
    sessionDiarizationEnabled: true,
    sessionExpectedCount: 2,
    sessionSharedMic: false,
    userTouchedStepper: false,
    transcript: "",
  }));
  export const useIsMeetingMode = () => false;
  export const useIsNarrowWindow = () => false;
  export const startRecording = async () => true;
  export const stopRecording = async () => ({ stopped: false });
  export const lockSpeaker = () => {};
  export const setSessionSharedMic = () => {};
  export const setSessionExpectedCount = () => {};
  export const markRecordingNoteDeletedByUser = (id) => {
    globalThis.__recordingDeletes.push(["marked", id]);
    return () => globalThis.__recordingDeletes.push(["unmarked", id]);
  };
  export const rescueRecordingNote = async (id) => globalThis.__recordingCopies[id] ?? null;
`;

const PRIVATE = { id: 1, kind: "private", name: "Private" };
const TEAM = { id: 2, kind: "team", name: "Engineering" };

// `stored` is the row main holds for the note: null once it is gone.
async function mountView(t, { stored = null, accountId = OWNER, recording = false } = {}) {
  const calls = [];
  const state = { stored, accountId, nextId: 500, deleteSucceeds: true, copies: new Map() };
  let root;
  globalThis.__note = NOTE;
  globalThis.__spaces = [PRIVATE, TEAM];
  globalThis.__toasts = [];
  globalThis.__opened = [];
  globalThis.__deletedHere = new Set();
  globalThis.__recordingCopies = {};
  globalThis.__recordingDeletes = [];
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    for (const key of [
      "__editorProps",
      "__treeProps",
      "__note",
      "__spaces",
      "__toasts",
      "__opened",
      "__deletedHere",
      "__recordingCopies",
      "__recordingDeletes",
    ]) {
      delete globalThis[key];
    }
  });
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getNoteWriteGuard: async () => ({ accountId: state.accountId, authGeneration: 1 }),
        getNote: async (id) => (id === NOTE.id ? state.stored : (state.copies.get(id) ?? null)),
        updateNote: async (id, updates) => {
          calls.push(["update", id, updates]);
          if (id === NOTE.id) return { success: false, error: "Note not found" };
          const note = { ...state.copies.get(id), id, ...updates };
          state.copies.set(id, note);
          return { success: true, note };
        },
        saveNote: async (...args) => {
          calls.push(["save", ...args]);
          const [title, content, noteType, , , , spaceId, transcript] = args;
          const id = state.nextId++;
          const note = {
            id,
            title,
            content,
            note_type: noteType,
            space_id: spaceId ?? 1,
            transcript,
          };
          state.copies.set(id, note);
          return { success: true, note };
        },
        deleteNote: async () => ({ success: state.deleteSucceeds }),
        discardNoteUndo: async () => {},
      },
      setTimeout: (fn, ms) => setTimeout(fn, ms),
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: recording
      ? "openwhispr-personal-notes-lost-recording-note-"
      : "openwhispr-personal-notes-lost-note-",
    mockModules: recording ? { ...MOCKS, "/stores/meetingRecordingStore": RECORDING_STORE } : MOCKS,
  });
  const { default: PersonalNotesView } = await vite.ssrLoadModule(
    "/components/notes/PersonalNotesView.tsx"
  );
  root = createRoot(container);
  const render = () => React.act(async () => root.render(React.createElement(PersonalNotesView)));
  await render();
  // Lets the editor read whose note it opened.
  await React.act(() => settle(0));
  return { calls, state, render, vite };
}

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const kind = (calls, name) => calls.filter(([entry]) => entry === name);

// The note store drops the deleted note, so the editor closes it and sends its pending save.
async function closeDeletedNote(view) {
  globalThis.__note = null;
  await view.render();
  await React.act(() => settle(20));
}

test("edits to a note deleted elsewhere before they saved go to a new note in Private", async (t) => {
  const view = await mountView(t);
  await React.act(async () => globalThis.__editorProps.onTitleChange(NOTE.id, "Standup notes"));
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed just now"));

  await closeDeletedNote(view);

  const saves = kind(view.calls, "save");
  assert.equal(saves.length, 1, "one copy");
  const [, title, content, noteType, , , folderId, spaceId, transcript, guard] = saves[0];
  assert.equal(title, "Standup notes");
  assert.equal(content, "Typed just now");
  assert.equal(noteType, "personal");
  assert.equal(folderId, null, "the Private's default folder, not the deleted one");
  assert.equal(spaceId, PRIVATE.id, "a Private note stays in its own Private");
  assert.equal(transcript, null, "only what the save carried");
  assert.deepEqual(guard, { accountId: OWNER, authGeneration: 1 }, "main refuses another account");
  assert.deepEqual(
    kind(view.calls, "update").filter(([, id]) => id === 500),
    [],
    "the summary wasn't being saved, so it stays out"
  );

  assert.equal(globalThis.__toasts.length, 1);
  const [toast] = globalThis.__toasts;
  assert.match(toast.description, /Standup notes/);
  toast.actions[0].onClick();
  assert.equal(globalThis.__opened[0].id, 500, "Open goes to the copy");
});

// A teamspace purged (access lost, or deleted) takes its notes: like main keeping unsent work,
// only the typing in flight survives, never the team note's transcript or summary.
test("a team note purged with typing in flight keeps only the typed text, in Private", async (t) => {
  const view = await mountView(t);
  globalThis.__note = { ...NOTE, space_id: TEAM.id };
  await view.render();
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed"));

  await closeDeletedNote(view);

  const saves = kind(view.calls, "save");
  assert.equal(saves.length, 1);
  const [, title, content, noteType, , , , spaceId, transcript] = saves[0];
  assert.deepEqual([title, content, noteType, transcript], [NOTE.title, "Typed", "personal", null]);
  assert.equal(spaceId, null, "main picks the Private");
  assert.deepEqual(
    kind(view.calls, "update").filter(([, id]) => id === 500),
    [],
    "no summary"
  );
});

test("a summary edit in flight is copied alone", async (t) => {
  const view = await mountView(t);
  await React.act(async () =>
    globalThis.__editorProps.enhancement.onChange(NOTE.id, "Edited summary")
  );

  await closeDeletedNote(view);

  const [save] = kind(view.calls, "save");
  assert.deepEqual(save.slice(1, 3), ["", ""], "neither the title nor the notes were being saved");
  assert.deepEqual(kind(view.calls, "update").at(-1), [
    "update",
    500,
    { enhanced_content: "Edited summary" },
  ]);
});

test("a title edit alone isn't worth a copy", async (t) => {
  const view = await mountView(t);
  await React.act(async () => globalThis.__editorProps.onTitleChange(NOTE.id, "Renamed"));

  await closeDeletedNote(view);

  assert.equal(kind(view.calls, "save").length, 0);
  assert.equal(globalThis.__toasts.length, 0);
});

test("a delayed save refused while the note is open makes one copy, and later edits follow it", async (t) => {
  const view = await mountView(t);
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "First"));
  await React.act(() => settle(1100));
  assert.equal(kind(view.calls, "save").length, 1);

  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Second"));
  await React.act(() => settle(1100));

  assert.equal(kind(view.calls, "save").length, 1, "no second copy");
  assert.deepEqual(kind(view.calls, "update").at(-1), [
    "update",
    500,
    { title: NOTE.title, content: "Second" },
  ]);
  assert.equal(globalThis.__toasts.length, 1, "announced once");
});

test("a note deleted here with its folder takes its unsaved edits with it", async (t) => {
  const view = await mountView(t);
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed"));
  globalThis.__deletedHere.add(NOTE.id);

  await closeDeletedNote(view);

  assert.equal(kind(view.calls, "save").length, 0);
  assert.equal(globalThis.__toasts.length, 0);
});

test("a save refused while the note is still there makes no copy", async (t) => {
  const view = await mountView(t, { stored: { ...NOTE, deleted_at: null } });
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed"));

  await closeDeletedNote(view);

  assert.equal(kind(view.calls, "save").length, 0);
});

test("a deleted note's tombstone still gets its edits copied", async (t) => {
  const view = await mountView(t, { stored: { ...NOTE, deleted_at: "2026-11-19 10:00:00" } });
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed"));

  await closeDeletedNote(view);

  assert.equal(kind(view.calls, "save").length, 1);
});

// A save is also refused once another account is signed in; its edits never go to that account.
test("no copy is made for an account other than the one that opened the note", async (t) => {
  const view = await mountView(t);
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed"));
  view.state.accountId = "account-2";

  await closeDeletedNote(view);

  assert.equal(kind(view.calls, "save").length, 0);
  assert.equal(globalThis.__toasts.length, 0);
});

// The recording goes on in a copy of its own (meetingRecordingStoreVanishedNote.test.js): the
// edits join it rather than making a second note.
test("edits to the recording's vanished note go to the note the recording went on in", async (t) => {
  const view = await mountView(t, { recording: true });
  globalThis.__recordingCopies[NOTE.id] = 700;
  view.state.copies.set(700, { id: 700, title: "", content: "", space_id: PRIVATE.id });
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed"));

  await closeDeletedNote(view);

  assert.equal(kind(view.calls, "save").length, 0, "no second note");
  assert.deepEqual(kind(view.calls, "update").at(-1), [
    "update",
    700,
    { title: NOTE.title, content: "Typed" },
  ]);
  assert.equal(globalThis.__toasts.length, 0, "the recording says it moved");
});

test("the recording's move to a new note is announced once, with Open", async (t) => {
  const view = await mountView(t, { recording: true });
  const { useMeetingRecordingStore } = await view.vite.ssrLoadModule(
    "/stores/meetingRecordingStore"
  );

  await React.act(async () =>
    useMeetingRecordingStore.setState({
      recordingCopy: { noteId: 700, spaceId: 1, folderId: 9, lostTitle: "Standup" },
    })
  );

  assert.equal(globalThis.__toasts.length, 1);
  const [toast] = globalThis.__toasts;
  assert.equal(toast.title, "Recording moved to a new note");
  assert.match(toast.description, /Standup/);
  toast.actions[0].onClick();
  assert.deepEqual(globalThis.__opened, [{ id: 700, space_id: 1, folder_id: 9 }]);
  assert.equal(useMeetingRecordingStore.getState().recordingCopy, null, "said once");
});

test("deleting a note here tells the recording, and takes that back if the delete fails", async (t) => {
  const view = await mountView(t, { recording: true });

  await React.act(async () => globalThis.__treeProps.onDeleteNote(NOTE.id));
  assert.deepEqual(globalThis.__recordingDeletes, [["marked", NOTE.id]]);

  view.state.deleteSucceeds = false;
  await React.act(async () => globalThis.__treeProps.onDeleteNote(NOTE.id));
  assert.deepEqual(globalThis.__recordingDeletes.slice(1), [
    ["marked", NOTE.id],
    ["unmarked", NOTE.id],
  ]);
});

test("a failed edit whose note changed elsewhere names the note in its toast and respects local delete", async (t) => {
  const view = await mountView(t, { stored: { ...NOTE, deleted_at: null } });
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed locally"));
  await React.act(() => settle(1100));
  assert.equal(kind(view.calls, "save").length, 0, "still there so no rescue copy yet");

  // Note changes elsewhere while the failed edit is held: copy runs with changed-elsewhere description.
  const updated = { ...NOTE, content: "Changed elsewhere", deleted_at: null };
  view.state.stored = updated;
  globalThis.__note = updated;
  await view.render();
  await React.act(() => settle(20));

  assert.equal(kind(view.calls, "save").length, 1);
  assert.equal(globalThis.__toasts.length, 1);
  assert.match(globalThis.__toasts[0].description, /Standup/);
  assert.match(globalThis.__toasts[0].description, /changed elsewhere/i);

  // If the note is marked deleted here before an apart copy runs, no copy is created.
  await React.act(async () => globalThis.__editorProps.onContentChange(NOTE.id, "Typed again"));
  await React.act(() => settle(1100));
  globalThis.__deletedHere.add(NOTE.id);
  const updated2 = { ...NOTE, content: "Changed again", deleted_at: null };
  view.state.stored = updated2;
  globalThis.__note = updated2;
  await view.render();
  await React.act(() => settle(20));
  assert.equal(kind(view.calls, "save").length, 1, "locally deleted note is not copied");
});
