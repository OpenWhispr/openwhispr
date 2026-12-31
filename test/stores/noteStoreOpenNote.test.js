const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Personal's default folder holds three notes, but a container loads only its
// newest page: here the two newest. Note 103 sits past it.
const spaces = [{ id: 1, kind: "private", workspace_id: null, name: "Personal" }];
const folders = [{ id: 10, space_id: 1, name: "Personal", is_default: 1 }];
const notes = [
  { id: 101, space_id: 1, folder_id: 10, title: "Newest", deleted_at: null },
  { id: 102, space_id: 1, folder_id: 10, title: "Newer", deleted_at: null },
  { id: 103, space_id: 1, folder_id: 10, title: "Q3 planning sync", deleted_at: null },
  { id: 104, space_id: 1, folder_id: 10, title: "Trashed", deleted_at: "2026-10-29T10:00:00Z" },
];
const PAGE = 2;

async function fixture(t) {
  const getNoteCalls = [];
  installBrowserGlobals(t);
  globalThis.window.electronAPI = {
    getSpaces: async () => spaces,
    getFolders: async () => folders,
    getFolderNoteCounts: async () => [],
    getNotes: async (_type, _limit, folderId) =>
      notes.filter((note) => note.folder_id === folderId && !note.deleted_at).slice(0, PAGE),
    getNote: async (id) => {
      getNoteCalls.push(id);
      return notes.find((note) => note.id === id) ?? null;
    },
  };
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-note-store-open-note-",
    mockModules: {
      "/services/SyncService.js": "export const syncService = { setNoteOpen() {} };",
      "/services/WorkspacesService": "export const WorkspacesService = { list: async () => [] };",
      "/policyStore": `
        export const usePolicyStore = {
          getState: () => ({ accountId: null, authGeneration: null }),
          subscribe: () => () => {},
        };
      `,
      "/enterpriseIdentityStore": `
        export const useEnterpriseIdentityStore = {
          getState: () => ({ clear() {}, refresh() {} }),
        };
      `,
    },
  });
  const store = await vite.ssrLoadModule("/stores/noteStore.ts");
  await store.initializeNotesTree();
  return { store, getNoteCalls };
}

test("opening a note past its folder's loaded page adds it to the folder", async (t) => {
  const { store } = await fixture(t);
  assert.equal(store.getNoteFromStore(103), null);

  store.setActiveNoteId(103);
  await store.ensureNoteLoaded(103);
  assert.equal(store.getNoteFromStore(103)?.title, "Q3 planning sync");
  assert.equal(store.getActiveNoteIdValue(), 103);
});

test("reloading the folder keeps the open note", async (t) => {
  const { store } = await fixture(t);
  store.setActiveNoteId(103);
  await store.ensureNoteLoaded(103);

  await store.loadContainerNotes(store.folderContainerKey(10));
  assert.equal(store.getNoteFromStore(103)?.title, "Q3 planning sync");

  // Once another note is open, a reload drops the one past the page again.
  store.setActiveNoteId(101);
  await store.loadContainerNotes(store.folderContainerKey(10));
  assert.equal(store.getNoteFromStore(103), null);
});

for (const insert of ["addNote", "updateNoteInStore"]) {
  test(`${insert} keeps the older open note when trimming its container`, async (t) => {
    const { store } = await fixture(t);
    store.setActiveNoteId(103);
    await store.ensureNoteLoaded(103);

    for (let id = 200; id < 250; id++) store[insert]({ ...notes[0], id });
    assert.equal(store.getNoteFromStore(103)?.title, "Q3 planning sync");
    assert.equal(store.getActiveNoteIdValue(), 103);
    assert.ok(store.getNoteFromStore(249));

    store.setActiveNoteId(249);
    store[insert]({ ...notes[0], id: 250 });
    assert.equal(store.getNoteFromStore(103), null);
  });
}

test("a loaded note isn't fetched, and a trashed one isn't added", async (t) => {
  const { store, getNoteCalls } = await fixture(t);

  await store.ensureNoteLoaded(101);
  assert.deepEqual(getNoteCalls, []);

  await store.ensureNoteLoaded(104);
  assert.equal(store.getNoteFromStore(104), null);
});

function deferred() {
  const { promise, resolve } = Promise.withResolvers();
  return { promise, resolve };
}

test("deleting a note while its container loads cannot add its earlier snapshot", async (t) => {
  const { store } = await fixture(t);
  const container = deferred();
  const started = deferred();
  let note = { ...notes[2], folder_id: 20 };
  globalThis.window.electronAPI.getNote = async () => note;
  globalThis.window.electronAPI.getNotes = () => {
    started.resolve();
    return container.promise;
  };
  store.setActiveNoteId(note.id);
  const opening = store.ensureNoteLoaded(note.id);
  await started.promise;
  note = { ...note, deleted_at: "2026-11-02T10:00:00Z" };
  store.removeNote(note.id);
  container.resolve([]);
  await opening;
  assert.equal(store.getNoteFromStore(note.id), null);
});

test("account reset cancels an outstanding note lookup", async (t) => {
  const { store } = await fixture(t);
  const lookup = deferred();
  globalThis.window.electronAPI.getNote = () => lookup.promise;
  const opening = store.ensureNoteLoaded(103);
  store.resetForAccountChange();
  lookup.resolve(notes[2]);
  await opening;
  assert.equal(store.getNoteFromStore(103), null);
});

test("account reset cancels a note waiting for its container", async (t) => {
  const { store } = await fixture(t);
  const container = deferred();
  const started = deferred();
  globalThis.window.electronAPI.getNote = async () => ({ ...notes[2], folder_id: 20 });
  globalThis.window.electronAPI.getNotes = () => {
    started.resolve();
    return container.promise;
  };
  const opening = store.ensureNoteLoaded(103);
  await started.promise;
  store.resetForAccountChange();
  container.resolve([]);
  await opening;
  assert.equal(store.getNoteFromStore(103), null);
});

test("reloading refreshes an older open note after its folder changes space", async (t) => {
  const { store } = await fixture(t);
  store.setActiveNoteId(103);
  await store.ensureNoteLoaded(103);
  globalThis.window.electronAPI.getNote = async () => ({ ...notes[2], space_id: 2 });
  await store.loadContainerNotes(store.folderContainerKey(10));
  assert.equal(store.getNoteFromStore(103)?.space_id, 2);
});

for (const [name, refreshed] of [
  ["missing", null],
  ["deleted", { ...notes[2], deleted_at: "2026-11-02T10:00:00Z" }],
  ["moved to another container", { ...notes[2], folder_id: 20 }],
]) {
  test(`reloading drops an older open note that is ${name}`, async (t) => {
    const { store } = await fixture(t);
    store.setActiveNoteId(103);
    await store.ensureNoteLoaded(103);
    globalThis.window.electronAPI.getNote = async () => refreshed;
    await store.loadContainerNotes(store.folderContainerKey(10));
    assert.equal(store.getNoteFromStore(103), null);
  });
}

for (const mutation of ["update", "delete", "account reset", "newer load"]) {
  test(`an older note refresh cannot overwrite ${mutation}`, async (t) => {
    const { store } = await fixture(t);
    store.setActiveNoteId(103);
    await store.ensureNoteLoaded(103);
    const lookup = deferred();
    const started = deferred();
    globalThis.window.electronAPI.getNote = () => {
      started.resolve();
      return lookup.promise;
    };
    const loading = store.loadContainerNotes(store.folderContainerKey(10));
    await started.promise;
    const updated = { ...notes[2], title: "Newer update" };
    if (mutation === "update") store.updateNoteInStore(updated);
    if (mutation === "delete") store.removeNote(103);
    if (mutation === "account reset") store.resetForAccountChange();
    if (mutation === "newer load") {
      globalThis.window.electronAPI.getNotes = async () => [notes[0], updated];
      await store.loadContainerNotes(store.folderContainerKey(10));
    }
    lookup.resolve({ ...notes[2], title: "Stale lookup" });
    await loading;
    assert.equal(
      store.getNoteFromStore(103)?.title ?? null,
      mutation === "update" || mutation === "newer load" ? "Newer update" : null
    );
  });
}

test("openNote invokes the registered view handler and cleanup unregisters it", async (t) => {
  const { store } = await fixture(t);
  let opened = 0;
  const unregister = store.registerOpenNoteHandler(() => {
    opened += 1;
  });
  store.openNote(notes[0]);
  assert.equal(opened, 1);
  unregister();
  store.openNote(notes[0]);
  assert.equal(opened, 1);
});

async function summaryFixture(t) {
  const { store } = await fixture(t);
  store.setActiveNoteId(null);
  globalThis.window.electronAPI.getNotes = async (type, limit, folderId, spaceId, ids, options) => {
    assert.equal(folderId, 10);
    assert.equal(options.view, "overview");
    return notes.slice(0, PAGE).map((row) => ({ ...row, list_only: 1, snippet: "Preview" }));
  };
  await store.loadContainerNotes(store.folderContainerKey(10));
  return store;
}

test("the editor never sees a preview and a jump shares the selection's body lookup", async (t) => {
  const store = await summaryFixture(t);
  const lookup = deferred();
  const calls = [];
  globalThis.window.electronAPI.getNote = (id) => {
    calls.push(id);
    return lookup.promise;
  };
  store.setActiveNoteId(102);
  const loaded = store.ensureNoteLoaded(102);
  assert.deepEqual(calls, [102]);
  assert.equal(store.getNoteFromStore(102), null);
  assert.equal(store.getNoteListItemFromStore(102).snippet, "Preview");
  const full = { ...notes[1], content: "Full original", transcript: "Saved meeting" };
  lookup.resolve(full);
  await loaded;
  assert.deepEqual(store.getNoteFromStore(102), full);
  assert.equal(store.getNoteFromStore(101), null);
  await store.loadContainerNotes(store.folderContainerKey(10));
  assert.deepEqual(store.getNoteFromStore(102), full);
});

for (const mutation of ["edit", "delete", "account reset"]) {
  test(`a deferred editor body cannot overwrite a later ${mutation}`, async (t) => {
    const store = await summaryFixture(t);
    const lookup = deferred();
    globalThis.window.electronAPI.getNote = (id) =>
      id === 102 ? lookup.promise : Promise.resolve(notes[0]);
    store.setActiveNoteId(102);
    const loaded = store.ensureNoteLoaded(102);
    const edited = { ...notes[1], content: "Just typed" };
    if (mutation === "edit") store.updateNoteInStore(edited);
    if (mutation === "delete") store.removeNote(102);
    if (mutation === "account reset") store.resetForAccountChange();
    lookup.resolve({ ...notes[1], content: "Stale" });
    await loaded;
    assert.deepEqual(store.getNoteFromStore(102), mutation === "edit" ? edited : null);
    if (mutation === "delete") {
      assert.equal(store.getActiveNoteIdValue(), 101);
      assert.equal(store.getNoteFromStore(101)?.id, 101);
    }
  });
}

test("a folder reload keeps an editor opened while another body was refreshing", async (t) => {
  const store = await summaryFixture(t);
  store.setActiveNoteId(101);
  await store.ensureNoteLoaded(101);
  const lookup = deferred();
  const started = deferred();
  const second = { ...notes[1], content: "Newer editor" };
  globalThis.window.electronAPI.getNote = async (id) => {
    if (id === 102) return second;
    started.resolve();
    return lookup.promise;
  };
  const reloading = store.loadContainerNotes(store.folderContainerKey(10));
  await started.promise;
  store.setActiveNoteId(102);
  await store.ensureNoteLoaded(102);
  const edit = { ...second, content: "Newer edit" };
  store.updateNoteInStore(edit);
  lookup.resolve(notes[0]);
  await reloading;
  assert.deepEqual(store.getNoteFromStore(102), edit);
});
