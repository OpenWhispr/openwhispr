const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const ACCOUNT = "account-a";
const TEAM_SPACE = {
  id: "cloud-engineering",
  workspace_id: "workspace-acme",
  name: "Engineering",
  my_role: "member",
  teams: [],
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
};

// database.js is loaded once and keeps the app it was given, so each test points it at its own
// profile through this.
let profileDirectory = null;

function openDatabase(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ow-team-note-approval-"));
  profileDirectory = directory;
  const originalLoad = Module._load;
  let database;
  try {
    Module._load = function (request, parent, isMain) {
      if (request === "electron")
        return {
          app: {
            getPath: () => profileDirectory,
            getAppPath: () => process.cwd(),
            isReady: () => false,
          },
        };
      return originalLoad.call(this, request, parent, isMain);
    };
    const DatabaseManager = require("../../src/helpers/database.js");
    database = new DatabaseManager();
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => {
    database.db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return database;
}

// Real SQLite, the real note tools and the real card store; only Electron, the sync push and the
// chat turn's context are stood in for.
async function setup(t) {
  const database = openDatabase(t);
  database.setActiveAccountId(ACCOUNT);
  const privateId = database.getPrivateSpaceId();
  const team = database.upsertSpaceFromCloud(TEAM_SPACE);
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getSpaces: async () => database.getSpaces(),
        getPrivateSpaceId: async (workspaceId) => database.getPrivateSpaceId(workspaceId),
        getNote: async (id) => database.getNote(id),
        updateNote: async (id, updates, options) => database.updateNote(id, updates, options),
        saveNote: async (...args) => database.saveNote(...args.slice(0, 7)),
        getFolders: async (spaceId) => database.getFolders(spaceId),
        createFolder: async (name, spaceId) => database.createFolder(name, spaceId),
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-team-note-approval-" });
  const { syncService } = await vite.ssrLoadModule("/services/SyncService.ts");
  const pushes = [];
  t.mock.method(syncService, "debouncedPush", (...args) => pushes.push(args));
  const { createToolRegistry } = await vite.ssrLoadModule("/services/tools/index.ts");
  const approvals = await vite.ssrLoadModule("/stores/noteApprovalStore.ts");
  approvals.useNoteApprovalStore.setState({ entries: {} });
  // A card left pending keeps its 10-minute expiry timer, and with it the process, alive.
  t.after(() => {
    for (const entry of Object.values(approvals.useNoteApprovalStore.getState().entries))
      if (entry.state === "pending") approvals.declineNoteApproval(entry.key);
  });
  const tools = ({ noteApprovals = true } = {}) =>
    createToolRegistry({
      isSignedIn: true,
      cloudBackupEnabled: false,
      calendarConnected: false,
      webSearchEnabled: false,
      productHelpEnabled: false,
      scopeSpaceIds: [privateId, team.id],
      noteApprovals,
    });
  let call = 0;
  const context = (signal = new AbortController().signal) => ({
    messageId: "msg-1",
    toolCallId: `call-${++call}`,
    signal,
    onApprovalRequested() {},
    claimTurnSlot: () => true,
    releaseTurnSlot() {},
  });
  // Resolves with the next card the store shows.
  const nextCard = (messageId) =>
    new Promise((resolve) => {
      const unsubscribe = approvals.useNoteApprovalStore.subscribe((state) => {
        const entry = Object.values(state.entries).find(
          (candidate) =>
            candidate.state === "pending" && (!messageId || candidate.messageId === messageId)
        );
        if (!entry) return;
        unsubscribe();
        resolve(entry);
      });
    });
  const notesIn = (spaceId) =>
    database.db
      .prepare("SELECT * FROM notes WHERE space_id = ? AND deleted_at IS NULL")
      .all(spaceId);
  return { database, privateId, team, pushes, tools, approvals, context, nextCard, notesIn };
}

test("a note shared on another device needs approval before the editor ever opens", async (t) => {
  const { database, privateId, pushes, tools, approvals, context, nextCard } = await setup(t);
  const note = database.upsertNoteFromCloud(
    {
      id: "cloud-note",
      client_note_id: "client-note",
      title: "Plan",
      content: "Before",
      user_id: ACCOUNT,
      created_at: TEAM_SPACE.created_at,
      updated_at: TEAM_SPACE.updated_at,
    },
    null,
    privateId
  );
  assert.equal(note.is_shared, 0);
  assert.equal(note.share_token, null);
  const requests = [];
  globalThis.window.electronAPI.cloudApiRequest = async ({ path, cache }) => {
    requests.push([path, cache]);
    const data = path.endsWith("/share")
      ? { share: { visibility: "link" }, invitations: [] }
      : { my_permission: "owner", grants: [] };
    return { success: true, data };
  };
  const shown = nextCard();
  const running = tools().get("update_note").execute({ id: note.id, content: "After" }, context());
  const card = await Promise.race([shown, running]);
  assert.deepEqual(card.audience, { kind: "shared" });
  assert.deepEqual(requests, [
    ["/api/notes/cloud-note/share", "no-store"],
    ["/api/notes/cloud-note/access", "no-store"],
  ]);
  assert.equal(database.getNote(note.id).content, "Before");
  assert.deepEqual(pushes, []);
  await approvals.saveNoteApproval(card.key);
  assert.equal((await running).data.status, "saved");
  assert.equal(database.getNote(note.id).content, "After");
  assert.deepEqual(pushes, [["note", note.id]]);
});

test("Private writes are unchanged: no card, written and pushed at once", async (t) => {
  const { tools, context, pushes, privateId, notesIn, approvals, database } = await setup(t);
  const registry = tools();

  const created = await registry
    .get("create_note")
    .execute({ title: "Offer letters", content: "Dana: $185k" }, context());
  assert.equal(created.success, true);
  assert.equal(created.data.status, undefined, "no card outcome on a private note");
  assert.deepEqual(
    notesIn(privateId).map((note) => note.title),
    ["Offer letters"]
  );

  const updated = await registry
    .get("update_note")
    .execute({ id: created.data.id, content: "Dana: $190k" }, context());
  assert.equal(updated.success, true);
  assert.equal(database.getNote(created.data.id).content, "Dana: $190k");
  assert.ok(database.getNoteUndos().some((edit) => edit.noteId === created.data.id));
  assert.deepEqual(Object.keys(approvals.useNoteApprovalStore.getState().entries), []);
  assert.equal(pushes.length, 2);
});

test("a teamspace note is created only after the user approves its card", async (t) => {
  const { tools, context, pushes, team, notesIn, approvals, nextCard } = await setup(t);
  const shown = nextCard();
  const running = tools()
    .get("create_note")
    .execute(
      { title: "Q3 planning sync", content: "Dana Wu: $185k base", space: "engineering" },
      context()
    );

  const card = await shown;
  assert.equal(card.kind, "create");
  assert.deepEqual(card.audience, { kind: "team", spaceName: "Engineering" });
  assert.equal(card.title, "Q3 planning sync");
  assert.equal(card.content, "Dana Wu: $185k base");
  assert.deepEqual(notesIn(team.id), [], "nothing is written while the card waits");
  assert.equal(pushes.length, 0, "nothing is pushed while the card waits");

  await approvals.saveNoteApproval(card.key);
  const result = await running;
  assert.equal(result.success, true);
  assert.equal(result.data.card, "note");
  assert.equal(result.data.status, "saved");
  assert.equal(result.data.spaceName, "Engineering");
  const [note] = notesIn(team.id);
  assert.equal(note.content, "Dana Wu: $185k base");
  assert.equal(result.data.id, note.id);
  assert.deepEqual(pushes, [["note", note.id]]);
  assert.equal(approvals.useNoteApprovalStore.getState().entries[card.key].state, "saved");
});

test("Cancel writes nothing, syncs nothing, and tells the model the user declined", async (t) => {
  const { tools, context, pushes, team, notesIn, approvals, nextCard, database } = await setup(t);
  const shown = nextCard();
  const running = tools()
    .get("create_note")
    .execute({ title: "Leak", content: "secret", space: "Engineering", folder: "New" }, context());
  approvals.declineNoteApproval((await shown).key);
  const result = await running;

  assert.equal(result.success, true);
  assert.equal(result.data.status, "declined");
  assert.equal(result.data.id, undefined, "no note to open");
  assert.match(result.data.message, /declined/);
  assert.match(result.data.message, /Don't try it again/);
  assert.deepEqual(notesIn(team.id), []);
  assert.deepEqual(
    database.getFolders(team.id).filter((folder) => folder.name === "New"),
    [],
    "the folder the card named isn't created either"
  );
  assert.equal(pushes.length, 0);
});

test("a chat without cards never writes a teamspace or shared note", async (t) => {
  const { tools, context, pushes, team, privateId, notesIn, database, approvals } = await setup(t);
  const registry = tools({ noteApprovals: false });
  const teamNote = database.saveNote("Retro", "Before", "personal", null, null, null, team.id).note;

  const created = await registry
    .get("create_note")
    .execute({ title: "Leak", content: "secret", space: "Engineering" }, context());
  assert.equal(created.success, false);
  assert.match(created.displayText, /needs the user's approval on a card/);

  const updated = await registry
    .get("update_note")
    .execute({ id: teamNote.id, content: "secret" }, context());
  assert.equal(updated.success, false);
  assert.match(updated.displayText, /needs the user's approval on a card/);

  // Nor does a call outside a chat turn, with cards allowed.
  const outside = await tools()
    .get("create_note")
    .execute({ title: "Leak", content: "secret", space: "Engineering" });
  assert.equal(outside.success, false);

  assert.deepEqual(
    notesIn(team.id).map((note) => [note.title, note.content]),
    [["Retro", "Before"]]
  );
  assert.deepEqual(notesIn(privateId), []);
  assert.equal(pushes.length, 0);
  assert.deepEqual(Object.keys(approvals.useNoteApprovalStore.getState().entries), []);
});

for (const where of ["team", "shared"]) {
  test(`an edit of a ${where} note shows what changes and saves through the guarded write`, async (t) => {
    const { tools, context, pushes, team, privateId, approvals, nextCard, database } =
      await setup(t);
    const spaceId = where === "team" ? team.id : privateId;
    const note = database.saveNote(
      "Retro",
      "Line one\nLine two",
      "personal",
      null,
      null,
      null,
      spaceId
    ).note;
    if (where === "shared")
      database.updateNoteShareState(note.id, { is_shared: 1, share_token: "tok" });

    const shown = nextCard();
    const running = tools()
      .get("update_note")
      .execute({ id: note.id, content: "Line one\nLine 2", title: "Retro notes" }, context());
    const card = await shown;
    assert.equal(card.kind, "update");
    assert.deepEqual(
      card.audience,
      where === "team" ? { kind: "team", spaceName: "Engineering" } : { kind: "shared" }
    );
    assert.deepEqual(card.changes, [
      { field: "title", before: "Retro", after: "Retro notes" },
      { field: "content", before: "Line one\nLine two", after: "Line one\nLine 2" },
    ]);
    assert.equal(database.getNote(note.id).content, "Line one\nLine two");
    assert.equal(pushes.length, 0);

    await approvals.saveNoteApproval(card.key);
    const result = await running;
    assert.equal(result.data.status, "saved");
    assert.deepEqual(result.data.updatedFields, ["title", "content"]);
    const saved = database.getNote(note.id);
    assert.equal(saved.content, "Line one\nLine 2");
    assert.equal(saved.title, "Retro notes");
    // The same journaled write as any assistant edit, so its Undo is offered.
    assert.ok(database.getNoteUndos().some((edit) => edit.noteId === note.id));
    assert.deepEqual(pushes, [["note", note.id]]);
  });
}

test("Save refuses a note that changed after the card was made", async (t) => {
  const { tools, context, pushes, team, approvals, nextCard, database } = await setup(t);
  const note = database.saveNote("Retro", "Before", "personal", null, null, null, team.id).note;
  const shown = nextCard();
  const running = tools()
    .get("update_note")
    .execute({ id: note.id, content: "From the assistant" }, context());
  const card = await shown;

  // The user types in the note (or a pull lands) while the card waits.
  database.updateNote(note.id, { content: "The user's own edit" });
  await approvals.saveNoteApproval(card.key);
  const result = await running;

  assert.equal(result.data.status, "outdated");
  assert.equal(approvals.useNoteApprovalStore.getState().entries[card.key].state, "outdated");
  assert.equal(database.getNote(note.id).content, "The user's own edit");
  assert.equal(pushes.length, 0);
});

test("Save refuses a create whose teamspace was renamed after the card was made", async (t) => {
  const { tools, context, pushes, team, notesIn, approvals, nextCard, database } = await setup(t);
  const shown = nextCard();
  const running = tools()
    .get("create_note")
    .execute({ title: "Plan", content: "Ship", space: "Engineering" }, context());
  const card = await shown;
  database.upsertSpaceFromCloud({ ...TEAM_SPACE, name: "Everyone" });
  await approvals.saveNoteApproval(card.key);

  assert.equal((await running).data.status, "outdated");
  assert.deepEqual(notesIn(team.id), []);
  assert.equal(pushes.length, 0);
});

test("a turn that ends while the card waits writes nothing", async (t) => {
  const { tools, context, pushes, team, notesIn, approvals, nextCard } = await setup(t);
  const controller = new AbortController();
  const shown = nextCard();
  const running = tools()
    .get("create_note")
    .execute({ title: "Plan", content: "Ship", space: "Engineering" }, context(controller.signal));
  const card = await shown;
  controller.abort();
  const result = await running;

  assert.equal(result.data.status, "not_saved");
  assert.equal(approvals.useNoteApprovalStore.getState().entries[card.key].state, "not_saved");
  await approvals.saveNoteApproval(card.key);
  assert.deepEqual(notesIn(team.id), []);
  assert.equal(pushes.length, 0);
});

test("moving an unfiled note shows the new folder before Save and reports it afterward", async (t) => {
  const { tools, context, team, approvals, nextCard, database } = await setup(t);
  const note = database.saveNote("Plan", "Ship", "personal", null, null, null, team.id).note;
  assert.equal(note.folder_id, null);
  const shown = nextCard();
  const running = tools().get("update_note").execute({ id: note.id, folder: "Plans" }, context());
  const card = await shown;
  assert.equal(card.newFolder, true);
  assert.deepEqual(card.changes, [{ field: "folder", before: "", after: "Plans" }]);
  assert.equal(database.getFolders(team.id).length, 0);
  await approvals.saveNoteApproval(card.key);
  const { data } = await running;
  assert.equal(data.status, "saved");
  assert.deepEqual(data.updatedFields, ["folder_id"]);
  assert.equal(database.getNote(note.id).folder_id, database.getFolders(team.id)[0].id);
});

for (const tool of ["create_note", "update_note"]) {
  test(`${tool} refuses a renamed folder without recreating its old name`, async (t) => {
    const { tools, context, pushes, team, notesIn, approvals, nextCard, database } = await setup(t);
    const note = database.saveNote("Plan", "Ship", "personal", null, null, null, team.id).note;
    const folder = database.createFolder("Plans", team.id).folder;
    const args =
      tool === "create_note"
        ? { title: "New plan", content: "Ship", space: team.name }
        : { id: note.id };
    const shown = nextCard();
    const running = tools()
      .get(tool)
      .execute({ ...args, folder: "Plans" }, context());
    const card = await shown;
    database.renameFolder(folder.id, "Archived");
    await approvals.saveNoteApproval(card.key);
    assert.equal((await running).data.status, "outdated");
    assert.deepEqual(
      database.getFolders(team.id).map((row) => row.name),
      ["Archived"]
    );
    assert.equal(database.getNote(note.id).folder_id, null);
    assert.equal(notesIn(team.id).length, 1);
    assert.deepEqual(pushes, []);
  });
}

test("a late edit preserves the user's text and reports the approved folder already created", async (t) => {
  const { tools, context, pushes, team, approvals, nextCard, database } = await setup(t);
  const note = database.saveNote("Plan", "Ship", "personal", null, null, null, team.id).note;
  const shown = nextCard();
  const running = tools()
    .get("update_note")
    .execute({ id: note.id, content: "Wait", folder: "Plans" }, context());
  const card = await shown;
  globalThis.window.electronAPI.updateNote = async (id, updates, options) => {
    database.updateNote(id, { content: "My edit" });
    return database.updateNote(id, updates, options);
  };
  await approvals.saveNoteApproval(card.key);
  const { data } = await running;
  assert.equal(data.status, "outdated");
  assert.equal(data.createdFolder, "Plans");
  assert.match(data.message, /folder was created/);
  assert.equal(database.getNote(note.id).content, "My edit");
  assert.equal(database.getNote(note.id).folder_id, null);
  assert.equal(database.getFolders(team.id)[0].name, "Plans");
  assert.deepEqual(pushes, []);
});

test("Save refuses an edit after the teamspace is renamed", async (t) => {
  const { tools, context, pushes, team, approvals, nextCard, database } = await setup(t);
  const note = database.saveNote("Plan", "Ship", "personal", null, null, null, team.id).note;
  const shown = nextCard();
  const running = tools()
    .get("update_note")
    .execute({ id: note.id, content: "Wait", folder: "Plans" }, context());
  const card = await shown;
  database.upsertSpaceFromCloud({ ...TEAM_SPACE, name: "Everyone" });
  await approvals.saveNoteApproval(card.key);
  assert.equal((await running).data.status, "outdated");
  assert.equal(database.getNote(note.id).content, "Ship");
  assert.deepEqual(database.getFolders(team.id), []);
  assert.deepEqual(pushes, []);
});

test("concurrent edits from the same answer show the next card against the approved note", async (t) => {
  const { tools, context, team, approvals, nextCard, database } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, team.id).note;
  const tool = tools().get("update_note");
  const shown = nextCard();
  const rename = tool.execute({ id: note.id, title: "Roadmap" }, context());
  const edit = tool.execute({ id: note.id, content: "After" }, context());
  const first = await shown;
  const next = nextCard();
  await approvals.saveNoteApproval(first.key);
  assert.equal((await rename).data.status, "saved");
  const second = await next;
  assert.equal(second.title, "Roadmap");
  assert.deepEqual(second.changes, [{ field: "content", before: "Before", after: "After" }]);
  await approvals.saveNoteApproval(second.key);
  assert.equal((await edit).data.status, "saved");
  assert.equal(database.getNote(note.id).content, "After");
  assert.equal(database.getNote(note.id).title, "Roadmap");
  assert.equal(database.getNoteUndos().filter((edit) => edit.noteId === note.id).length, 1);
});

test("Stop withdraws queued edits without blocking another chat's card", async (t) => {
  const { tools, context, team, approvals, nextCard, database } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, team.id).note;
  const tool = tools().get("update_note");
  const controller = new AbortController();
  const shown = nextCard();
  const first = tool.execute({ id: note.id, title: "Roadmap" }, context(controller.signal));
  const queued = tool.execute({ id: note.id, summary: "Summary" }, context(controller.signal));
  await shown;
  const otherShown = nextCard("other-chat");
  const other = tool.execute(
    { id: note.id, content: "After" },
    { ...context(), messageId: "other-chat" }
  );
  const otherCard = await otherShown;
  controller.abort();
  assert.equal((await first).data.status, "not_saved");
  assert.equal((await queued).success, false);
  assert.equal(Object.keys(approvals.useNoteApprovalStore.getState().entries).length, 2);
  await approvals.saveNoteApproval(otherCard.key);
  assert.equal((await other).data.status, "saved");
  assert.equal(database.getNote(note.id).title, "Plan");
  assert.equal(database.getNote(note.id).content, "After");
});
