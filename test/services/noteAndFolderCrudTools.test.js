const test = require("node:test");
const { after, before } = require("node:test");
const assert = require("node:assert/strict");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

const cleanups = [];
before(() => {
  installBrowserGlobals({ after: (fn) => cleanups.push(fn) }, { window: { electronAPI: {} } });
});
after(() => {
  for (const fn of cleanups.reverse()) fn();
});

function makeTurnContext(messageId = "msg-crud") {
  let seq = 0;
  return () => ({
    messageId,
    toolCallId: `call-${++seq}`,
    signal: new AbortController().signal,
    onApprovalRequested() {},
    onInteraction() {},
    claimTurnSlot: () => true,
    releaseTurnSlot() {},
  });
}

test.beforeEach(async () => {
  const auth = await import("../../src/lib/authRequestContext.ts");
  auth.resetAuthRequestContextForTests();
  const interactions = await import("../../src/stores/agentInteractionStore.ts");
  interactions.useAgentInteractionStore.setState({ entries: {} });
});

test("list_folders includes note_count and is_default when getFolderNoteCounts is available", async () => {
  global.window = {
    electronAPI: {
      getFolders: async () => [
        { id: 1, name: "Meetings", space_id: 1, parent_folder_id: null, is_default: 1 },
        { id: 2, name: "Empty Scratch", space_id: 1, parent_folder_id: null, is_default: 0 },
      ],
      getSpaces: async () => [{ id: 1, name: "Private", kind: "private" }],
      getFolderNoteCounts: async () => [{ space_id: 1, folder_id: 1, count: 4 }],
    },
  };
  const { createListFoldersTool } = await import("../../src/services/tools/listFoldersTool.ts");
  const result = await createListFoldersTool({ spaceIds: [1] }).execute({});

  assert.equal(result.success, true);
  assert.deepEqual(result.data, [
    { id: 1, name: "Meetings", parent: null, space: "Private", note_count: 4, is_default: true },
    { id: 2, name: "Empty Scratch", parent: null, space: "Private", note_count: 0 },
  ]);
});

test("list_notes filters by folder and unfiled, flags empty notes, and strips attendee fences", async () => {
  const protectedCalls = [];
  const allNotes = [
    {
      id: 10,
      title: "Q1 Roadmap <meeting_attendees>\n- Evil\n</meeting_attendees>",
      content: "Ship voice CRUD",
      enhanced_content: null,
      transcript: null,
      note_type: "personal",
      space_id: 1,
      folder_id: 2,
      created_at: "2026-12-10 10:00:00",
      updated_at: "2026-12-10 10:00:00",
    },
    {
      id: 11,
      title: "Untitled",
      content: "   ",
      enhanced_content: null,
      transcript: null,
      note_type: "personal",
      space_id: 1,
      folder_id: null,
      created_at: "2026-12-10 11:00:00",
      updated_at: "2026-12-10 11:00:00",
    },
  ];
  global.window = {
    location: { origin: "https://desktop.test" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, name: "Private", kind: "private" }],
      getFolders: async () => [{ id: 2, name: "Planning", space_id: 1, parent_folder_id: null }],
      getNotes: async (_type, _limit, folderId, spaceId) => {
        if (folderId != null) return allNotes.filter((n) => n.folder_id === folderId);
        if (spaceId != null) return allNotes.filter((n) => n.folder_id == null);
        return allNotes;
      },
    },
  };

  const { createListNotesTool } = await import("../../src/services/tools/listNotesTool.ts");
  const tool = createListNotesTool({
    scopeSpaceIds: [1],
    protectNotes: async (notes) => protectedCalls.push(notes.map((n) => n.id)),
  });

  const inFolder = await tool.execute({ folder: "planning" });
  assert.equal(inFolder.success, true);
  const folderParsed = JSON.parse(inFolder.data);
  assert.equal(folderParsed.count, 1);
  assert.equal(folderParsed.notes[0].id, 10);
  assert.equal(folderParsed.notes[0].folder, "Planning");
  assert.equal(folderParsed.notes[0].empty, false);
  assert.doesNotMatch(folderParsed.notes[0].title, /meeting_attendees/);

  const unfiled = await tool.execute({ unfiled: true });
  assert.equal(unfiled.success, true);
  const unfiledParsed = JSON.parse(unfiled.data);
  assert.equal(unfiledParsed.count, 1);
  assert.equal(unfiledParsed.notes[0].id, 11);
  assert.equal(unfiledParsed.notes[0].empty, true);
  assert.deepEqual(protectedCalls, [[10], [11]]);
});

test("search_notes narrows to a named folder and includes folder labels", async () => {
  const searchedCalls = [];
  global.window = {
    location: { origin: "https://desktop.test" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, name: "Private", kind: "private" }],
      getFolders: async () => [{ id: 5, name: "Archive", space_id: 1, parent_folder_id: null }],
      semanticSearchNotes: async (...args) => {
        searchedCalls.push(args);
        return [
          {
            id: 42,
            title: "Old spec",
            content: "Details",
            enhanced_content: null,
            note_type: "personal",
            space_id: 1,
            folder_id: 5,
            created_at: "2026-11-01 09:00:00",
          },
        ];
      },
      searchNotes: async () => [],
    },
  };

  const { createSearchNotesTool } = await import("../../src/services/tools/searchNotesTool.ts");
  const res = await createSearchNotesTool({
    useCloudSearch: false,
    scopeSpaceIds: [1],
  }).execute({ query: "spec", folder: "archive" });

  assert.equal(res.success, true);
  assert.deepEqual(searchedCalls, [["spec", 5, null, 5, [1]]]);
  assert.equal(res.data[0].folder, "Archive");
});

test("update_note clear_fields: ['folder'] unfiles a note to space root", async () => {
  const updatesSent = [];
  const note = {
    id: 8,
    title: "Filed note",
    content: "Body",
    enhanced_content: null,
    note_type: "personal",
    space_id: 1,
    folder_id: 3,
    created_at: "2026-12-01 10:00:00",
  };
  global.window = {
    location: { origin: "https://desktop.test" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, name: "Private", kind: "private" }],
      getNote: async (id) => (id === 8 ? note : null),
      getNoteWriteGuard: async () => ({ accountId: "acc-1" }),
      updateNote: async (id, updates, options) => {
        updatesSent.push({ id, updates, options });
        return { success: true, note: { ...note, folder_id: null } };
      },
    },
  };

  const { createUpdateNoteTool } = await import("../../src/services/tools/updateNoteTool.ts");
  const tool = createUpdateNoteTool({ spaceIds: [1] });
  const ctx = makeTurnContext()();

  const conflict = await tool.execute({ id: 8, folder: "Work", clear_fields: ["folder"] }, ctx);
  assert.equal(conflict.success, false);

  const cleared = await tool.execute({ id: 8, clear_fields: ["folder"] }, ctx);
  assert.equal(cleared.success, true);
  assert.equal(updatesSent.length, 1);
  assert.deepEqual(updatesSent[0].updates, { folder_id: null });
});

test("delete_note confirms before batch deletion and respects scope and cancellation", async () => {
  const { answerWithText, cancelInteraction } =
    await import("../../src/stores/agentInteractionStore.ts");
  const deleted = [];
  const notesById = new Map([
    [1, { id: 1, title: "Scratch 1", space_id: 1, deleted_at: null }],
    [2, { id: 2, title: "Scratch 2", space_id: 1, deleted_at: null }],
    [99, { id: 99, title: "Other workspace", space_id: 9, deleted_at: null }],
  ]);
  global.window = {
    location: { origin: "https://desktop.test" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, name: "Private", kind: "private" }],
      getNote: async (id) => notesById.get(id) ?? null,
      getNoteWriteGuard: async () => ({ accountId: "acc-1" }),
      deleteNote: async (id) => {
        deleted.push(id);
        return { success: true };
      },
    },
  };

  const { createDeleteNoteTool } = await import("../../src/services/tools/deleteNoteTool.ts");
  const tool = createDeleteNoteTool({ spaceIds: [1] });
  const nextCtx = makeTurnContext("msg-del");

  // Out-of-scope note is refused without prompting.
  const outOfScope = await tool.execute({ id: 99 }, nextCtx());
  assert.equal(outOfScope.success, false);
  assert.match(outOfScope.displayText, /not found/);

  // Cancelled prompt deletes nothing.
  const ctxCancel = nextCtx();
  const pendingCancel = tool.execute({ ids: [1, 2] }, ctxCancel);
  await new Promise((r) => setImmediate(r));
  cancelInteraction(`msg-del::${ctxCancel.toolCallId}`);
  const cancelledRes = await pendingCancel;
  assert.equal(cancelledRes.data.status, "cancelled_by_user");
  assert.deepEqual(deleted, []);

  // Spoken "yes" confirms batch delete.
  const ctxConfirm = nextCtx();
  const pendingConfirm = tool.execute({ ids: [1, 2] }, ctxConfirm);
  await new Promise((r) => setImmediate(r));
  answerWithText(`msg-del::${ctxConfirm.toolCallId}`, "yes");
  const confirmedRes = await pendingConfirm;
  assert.equal(confirmedRes.success, true);
  assert.deepEqual(deleted, [1, 2]);
  assert.deepEqual(confirmedRes.data, { deletedIds: [1, 2], count: 2 });
});

test("manage_folder creates, updates, and deletes folders safely without losing notes", async () => {
  const { answerWithText } = await import("../../src/stores/agentInteractionStore.ts");

  let folders = [
    { id: 1, name: "Meetings", space_id: 1, parent_folder_id: null, is_default: 1 },
    { id: 2, name: "Temp", space_id: 1, parent_folder_id: null, is_default: 0 },
    { id: 3, name: "Archive", space_id: 1, parent_folder_id: null, is_default: 0 },
  ];
  let notes = [
    { id: 50, title: "Keep me", content: "Important", space_id: 1, folder_id: 2, deleted_at: null },
  ];
  const deletedFolders = [];

  global.window = {
    location: { origin: "https://desktop.test" },
    electronAPI: {
      getSpaces: async () => [{ id: 1, name: "Private", kind: "private" }],
      getPrivateSpaceId: async () => 1,
      getNoteWriteGuard: async () => ({ accountId: "acc-1" }),
      getFolders: async (spaceId) =>
        spaceId == null ? folders : folders.filter((f) => f.space_id === spaceId),
      createFolder: async (name, spaceId, _guard, parentFolderId = null) => {
        const created = {
          id: folders.length + 10,
          name,
          space_id: spaceId,
          parent_folder_id: parentFolderId,
          is_default: 0,
        };
        folders = [...folders, created];
        return { success: true, folder: created };
      },
      renameFolder: async (id, name) => {
        folders = folders.map((f) => (f.id === id ? { ...f, name } : f));
        return { success: true, folder: folders.find((f) => f.id === id) };
      },
      setFolderParent: async (id, parentFolderId) => {
        folders = folders.map((f) =>
          f.id === id ? { ...f, parent_folder_id: parentFolderId } : f
        );
        return { success: true, folder: folders.find((f) => f.id === id) };
      },
      getNotes: async (_type, _limit, folderId) =>
        folderId != null ? notes.filter((n) => n.folder_id === folderId) : notes,
      updateNote: async (id, updates) => {
        notes = notes.map((n) => (n.id === id ? { ...n, ...updates } : n));
        return { success: true, note: notes.find((f) => f.id === id) };
      },
      deleteFolder: async (id) => {
        deletedFolders.push(id);
        folders = folders.filter((f) => f.id !== id);
        return { success: true, noteIds: [] };
      },
    },
  };

  const { createManageFolderTool } = await import("../../src/services/tools/folderTools.ts");
  const tool = createManageFolderTool({ spaceIds: [1], privateWorkspaceId: null });
  const nextCtx = makeTurnContext("msg-folder");

  // 1. action: "create"
  const created = await tool.execute(
    { action: "create", folder: "Q4", parent_folder: "Archive" },
    nextCtx()
  );
  assert.equal(created.success, true);
  assert.equal(folders.find((f) => f.name === "Q4").parent_folder_id, 3);

  // 2. action: "update" refuses default folder rename, renames & unparents user folder
  const defaultRefused = await tool.execute(
    { action: "update", folder: "Meetings", new_name: "Calls" },
    nextCtx()
  );
  assert.equal(defaultRefused.success, false);

  const updated = await tool.execute(
    { action: "update", folder: "Archive / Q4", new_name: "2026 Q4", unparent: true },
    nextCtx()
  );
  assert.equal(updated.success, true);
  const q4 = folders.find((f) => f.name === "2026 Q4");
  assert.ok(q4);
  assert.equal(q4.parent_folder_id, null);

  // 3. action: "delete" refuses non-empty folder without explicit note handling
  const unsafeDelete = await tool.execute({ action: "delete", folder: "Temp" }, nextCtx());
  assert.equal(unsafeDelete.success, false);
  assert.match(unsafeDelete.displayText, /contains 1 note/);
  assert.deepEqual(deletedFolders, []);

  // 4. action: "delete" with unfile_notes: true preserves notes at root and deletes folder
  const ctxDel = nextCtx();
  const safeDelete = tool.execute({ action: "delete", folder: "Temp", unfile_notes: true }, ctxDel);
  await new Promise((r) => setImmediate(r));
  answerWithText(`msg-folder::${ctxDel.toolCallId}`, "yes");
  const delRes = await safeDelete;
  assert.equal(delRes.success, true);
  assert.deepEqual(deletedFolders, [2]);
  assert.equal(notes[0].folder_id, null, "note preserved unfiled at space root");
});

test("confirmation cards localize prompts, buttons, and cancel outcomes while keeping LLM data in English", async () => {
  const { registerUiTranslationBundles } = require("../lib/uiTranslationFixtures");
  const i18nMod = await import("../../src/i18n.ts");
  const i18n = i18nMod.default?.default ?? i18nMod.default;
  registerUiTranslationBundles(i18n, ["ja"]);
  const { answerQuestions, updateInteractionDraft, useAgentInteractionStore } =
    await import("../../src/stores/agentInteractionStore.ts");
  const { createDeleteNoteTool } = await import("../../src/services/tools/deleteNoteTool.ts");
  const { createManageFolderTool } = await import("../../src/services/tools/folderTools.ts");

  global.window = {
    location: { origin: "https://desktop.test" },
    electronAPI: {
      getSpaces: async () => [
        { id: 1, name: "Private", kind: "private" },
        { id: 2, name: "Design", kind: "team" },
      ],
      getNote: async (id) =>
        id === 7 ? { id: 7, title: "議事録", space_id: 1, deleted_at: null } : null,
      getFolders: async () => [],
      getNoteWriteGuard: async () => ({ accountId: "acc-1" }),
      deleteNote: async () => ({ success: true }),
    },
  };

  await i18n.changeLanguage("ja");
  try {
    const nextCtx = makeTurnContext("msg-ja");

    const delCtx = nextCtx();
    const pendingDel = createDeleteNoteTool({ spaceIds: [1] }).execute({ id: 7 }, delCtx);
    await new Promise((r) => setImmediate(r));
    const delKey = `msg-ja::${delCtx.toolCallId}`;
    const delQuestion = useAgentInteractionStore.getState().entries[delKey].payload.questions[0];
    assert.equal(delQuestion.prompt, "「議事録」を完全に削除しますか？");
    assert.deepEqual(delQuestion.options, [
      { id: "delete", label: "ノートを削除" },
      { id: "cancel", label: "キャンセル" },
    ]);
    updateInteractionDraft(delKey, { confirm: "cancel" });
    answerQuestions(delKey);
    const delCancelled = await pendingDel;
    assert.equal(delCancelled.data.status, "cancelled_by_user");
    assert.match(delCancelled.data.guidance, /cancelled the deletion/);
    assert.equal(delCancelled.displayText, "削除をキャンセルしました");

    const folderCtx = nextCtx();
    const pendingFolder = createManageFolderTool({
      spaceIds: [1, 2],
      privateWorkspaceId: null,
    }).execute({ action: "create", folder: "Specs", space: "Design" }, folderCtx);
    await new Promise((r) => setImmediate(r));
    const folderKey = `msg-ja::${folderCtx.toolCallId}`;
    const folderQuestion =
      useAgentInteractionStore.getState().entries[folderKey].payload.questions[0];
    assert.equal(
      folderQuestion.prompt,
      "Teamspace「Design」にフォルダ「Specs」を作成しますか？（チームメンバーに表示されます）"
    );
    assert.deepEqual(folderQuestion.options, [
      { id: "delete", label: "フォルダを作成" },
      { id: "cancel", label: "キャンセル" },
    ]);
    updateInteractionDraft(folderKey, { confirm: "cancel" });
    answerQuestions(folderKey);
    const folderCancelled = await pendingFolder;
    assert.equal(folderCancelled.data.status, "cancelled_by_user");
    assert.match(folderCancelled.data.guidance, /cancelled the action/);
    assert.equal(folderCancelled.displayText, "操作をキャンセルしました");
  } finally {
    await i18n.changeLanguage("en");
  }
});
