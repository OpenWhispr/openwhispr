const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// The local space (1) is in scope; notes left in other spaces (3, 4) are not.
const SCOPE = [1];

const note = (id, spaceId, title) => ({
  id,
  title,
  content: `${title}: pricing tiers`,
  enhanced_content: null,
  note_type: "personal",
  space_id: spaceId,
  folder_id: null,
  created_at: "2026-11-01 10:00:00",
  updated_at: "2026-11-01 10:00:00",
});
const OWN_PRIVATE = note(11, 1, "Own private plan");
const OTHER_PRIVATE = note(44, 4, "Other space private plan");
const OTHER_SPACE = note(33, 3, "Another space plan");
const NOTES = [OWN_PRIVATE, OTHER_PRIVATE, OTHER_SPACE];

let calls;
test.beforeEach(() => {
  calls = { semantic: [], keyword: [] };
  global.window = {
    location: { origin: "https://desktop.test" },
    electronAPI: {
      // Main is the scope's authority; these answer as if it applied none, the worst case.
      semanticSearchNotes: async (...args) => {
        calls.semantic.push(args);
        return [OTHER_PRIVATE, OWN_PRIVATE, OTHER_SPACE];
      },
      searchNotes: async (...args) => {
        calls.keyword.push(args);
        return [OTHER_PRIVATE, OWN_PRIVATE];
      },
      getNote: async (id) => NOTES.find((candidate) => candidate.id === id) ?? null,
      getSpeakerMappings: async () => [],
      getFolders: async () => [
        { id: 101, name: "Plans", space_id: 1 },
        { id: 104, name: "Other plans", space_id: 4 },
        { id: 103, name: "Old docs", space_id: 3 },
      ],
    },
  };
});

test.afterEach(() => {
  delete global.window;
});

const loadSearch = async () =>
  (await import("../../src/services/tools/searchNotesTool.ts")).createSearchNotesTool;

test("search_notes never returns a note outside its scope", async () => {
  const createSearchNotesTool = await loadSearch();
  const tool = createSearchNotesTool({ scopeSpaceIds: SCOPE });

  const result = await tool.execute({ query: "pricing" });
  assert.deepEqual(
    result.data.map((found) => found.id),
    [OWN_PRIVATE.id]
  );
  assert.doesNotMatch(JSON.stringify(result.data), /Other space/);
  assert.deepEqual(calls.semantic.at(-1).at(-1), SCOPE);

  const outside = await tool.execute({ query: "pricing", folder: "Other plans" });
  assert.equal(outside.success, false);
  assert.equal(outside.displayText, 'Folder "Other plans" not found. Available folders: Plans');
});

test("a keyword fallback keeps the same scope", async () => {
  const createSearchNotesTool = await loadSearch();
  global.window.electronAPI.semanticSearchNotes = async () => {
    throw new Error("index down");
  };
  const result = await createSearchNotesTool({ scopeSpaceIds: SCOPE }).execute({
    query: "pricing",
  });
  assert.deepEqual(
    result.data.map((found) => found.id),
    [OWN_PRIVATE.id]
  );
  assert.deepEqual(calls.keyword.at(-1).at(-1), SCOPE);
});

test("a container chat's search stays inside the scope", async () => {
  const createSearchNotesTool = await loadSearch();
  const hidden = await createSearchNotesTool({
    fixedScope: { spaceId: 4, folderId: null },
    scopeSpaceIds: SCOPE,
  }).execute({ query: "pricing" });
  assert.deepEqual(hidden.data, []);
  assert.deepEqual(calls.semantic.at(-1).at(-1), []);
});

for (const semanticFails of [false, true]) {
  test(`an empty or failed semantic search falls back to keyword (${semanticFails})`, async () => {
    const order = [];
    global.window.electronAPI.semanticSearchNotes = async () => {
      order.push("semantic");
      if (semanticFails) throw new Error("index down");
      return [];
    };
    global.window.electronAPI.searchNotes = async (...args) => {
      order.push("keyword");
      calls.keyword.push(args);
      return [OWN_PRIVATE];
    };
    const create = await loadSearch();
    const result = await create({ scopeSpaceIds: SCOPE }).execute({ query: "pricing" });
    assert.deepEqual(
      result.data.map((row) => row.id),
      [OWN_PRIVATE.id]
    );
    assert.deepEqual(order, ["semantic", "keyword"]);
    assert.deepEqual(calls.keyword[0].at(-1), SCOPE);
  });
}

test("a limit past the maximum is clamped for every strategy", async () => {
  global.window.electronAPI.semanticSearchNotes = async (...args) => {
    calls.semantic.push(args);
    return [];
  };
  global.window.electronAPI.searchNotes = async (...args) => {
    calls.keyword.push(args);
    return [];
  };
  const create = await loadSearch();
  await create({ scopeSpaceIds: SCOPE }).execute({ query: "pricing", limit: 500 });
  assert.equal(calls.semantic[0][1], 50);
  assert.equal(calls.keyword[0][1], 50);
});

test("get_note refuses a note outside its scope and reads the open note", async () => {
  const { createGetNoteTool } = await import("../../src/services/tools/getNoteTool.ts");
  const getNote = createGetNoteTool({ spaceIds: SCOPE });

  const refused = await getNote.execute({ id: OTHER_PRIVATE.id });
  assert.equal(refused.success, false);
  assert.equal(refused.displayText, `Note with ID ${OTHER_PRIVATE.id} not found`);
  assert.equal(refused.data, null);
  assert.equal((await getNote.execute({ id: `${OTHER_SPACE.id}` })).success, false);

  const own = await getNote.execute({ id: OWN_PRIVATE.id });
  assert.equal(own.success, true);
  assert.equal(own.data.title, OWN_PRIVATE.title);

  // A note's own chat reads its note wherever it is: its text is already the chat's subject.
  const openNoteChat = createGetNoteTool({ spaceIds: SCOPE, openNoteId: OTHER_PRIVATE.id });
  assert.equal((await openNoteChat.execute({ id: OTHER_PRIVATE.id })).success, true);
  assert.equal((await openNoteChat.execute({ id: OTHER_SPACE.id })).success, false);
});

test("list_folders lists the folders in scope only", async () => {
  const { createListFoldersTool } = await import("../../src/services/tools/listFoldersTool.ts");
  const result = await createListFoldersTool({ spaceIds: SCOPE }).execute({});
  assert.deepEqual(result.data, [{ id: 101, name: "Plans", parent: null }]);
  assert.doesNotMatch(result.displayText, /Other plans|Old docs/);
});

test("update_note refuses a note outside its scope", async (t) => {
  const updates = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getNote: async (id) => NOTES.find((candidate) => candidate.id === id) ?? null,
        updateNote: async (id, changes) => {
          updates.push({ id, changes });
          return { success: true, note: { ...NOTES.find((n) => n.id === id), ...changes } };
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-update-note-scope-" });
  const { createUpdateNoteTool } = await vite.ssrLoadModule("/services/tools/updateNoteTool.ts");
  const updateNote = createUpdateNoteTool({ spaceIds: SCOPE });

  const refused = await updateNote.execute({ id: OTHER_PRIVATE.id, title: "Renamed" });
  assert.equal(refused.success, false);
  assert.equal(refused.displayText, `Note with ID ${OTHER_PRIVATE.id} not found`);
  assert.deepEqual(updates, []);

  const own = await updateNote.execute({ id: OWN_PRIVATE.id, title: "Renamed" });
  assert.equal(own.success, true);
  assert.deepEqual(updates, [{ id: OWN_PRIVATE.id, changes: { title: "Renamed" } }]);

  const openNoteChat = createUpdateNoteTool({ spaceIds: SCOPE, openNoteId: OTHER_PRIVATE.id });
  assert.equal(
    (await openNoteChat.execute({ id: OTHER_PRIVATE.id, title: "Renamed" })).success,
    true
  );
});
