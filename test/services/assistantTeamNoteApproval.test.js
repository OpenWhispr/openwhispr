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
        createFolder: async (name, spaceId, _guard, parentId) =>
          database.createFolder(name, spaceId, parentId),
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
  const nextCard = (messageId, toolCallId) =>
    new Promise((resolve) => {
      const unsubscribe = approvals.useNoteApprovalStore.subscribe((state) => {
        const entry = Object.values(state.entries).find(
          (candidate) =>
            candidate.state === "pending" &&
            (!messageId || candidate.messageId === messageId) &&
            (!toolCallId || candidate.toolCallId === toolCallId)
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
  assert.equal(database.getNote(note.id).is_shared, 0);
  assert.deepEqual(pushes, []);
  await approvals.saveNoteApproval(card.key);
  assert.equal((await running).data.status, "saved");
  assert.equal(database.getNote(note.id).content, "After");
  assert.equal(database.getNote(note.id).is_shared, 1);
  assert.deepEqual(
    database.getPendingNotes("syncable").map((n) => n.id),
    [note.id]
  );
  assert.deepEqual(pushes, [["note", note.id]]);
  const undo = database.getNoteUndos().find((edit) => edit.noteId === note.id);
  assert.equal(database.undoNoteUpdate(undo.token).success, true);
  assert.equal(database.getNote(note.id).content, "Before");
  assert.equal(database.getNote(note.id).is_shared, 1);
});

// The share read and the access read are separate requests. A failed lookup leaves a
// Private note private only when nothing could be learned; any other answer asks first.
const PRIVATE_SHARE = { share: { visibility: "private" }, invitations: [] };
const answer = (data) => ({ success: true, data });
const failure = (status, code) => ({ success: false, error: "refused", status, code });
for (const [label, reply, asks] of [
  [
    "an access list that fails after the share read",
    (path) => (path.endsWith("/share") ? answer(PRIVATE_SHARE) : failure(503)),
    true,
  ],
  [
    "an access list that times out after the share read",
    (path) => (path.endsWith("/share") ? answer(PRIVATE_SHARE) : failure(0)),
    true,
  ],
  ["a 403 such as SSO_REQUIRED", () => failure(403, "SSO_REQUIRED"), true],
  ["a visibility this build doesn't know", () => answer({ share: { visibility: "org" } }), true],
  ["a missing visibility", () => answer({ share: {} }), true],
  ["a 5xx on the share read", () => failure(503, "SERVER_ERROR"), false],
  ["a 404: no cloud copy", () => failure(404, "not_found"), false],
  ["signed out", () => failure(0, "AUTH_CONTEXT_UNVALIDATED"), false],
  ["an expired session", () => failure(401, "AUTH_EXPIRED"), false],
  ["a network error", () => failure(0, "ECONNRESET"), false],
  [
    "an access API that isn't deployed yet",
    (path) => (path.endsWith("/share") ? answer(PRIVATE_SHARE) : failure(404)),
    false,
  ],
]) {
  test(`${label} on a backed-up Private note ${asks ? "asks first" : "saves without a card"}`, async (t) => {
    const { database, privateId, tools, context, nextCard, approvals, pushes } = await setup(t);
    const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
    database.updateNoteCloudId(note.id, "cloud-plan");
    globalThis.window.electronAPI.cloudApiRequest = async ({ path }) => reply(path);
    const shown = nextCard();
    const running = tools()
      .get("update_note")
      .execute({ id: note.id, content: "After" }, context());
    const first = await Promise.race([shown, running]);
    if (asks) {
      assert.deepEqual(first.audience, { kind: "unknown" });
      assert.equal(database.getNote(note.id).content, "Before");
      assert.deepEqual(pushes, []);
      approvals.declineNoteApproval(first.key);
      assert.equal((await running).data.status, "declined");
      assert.equal(database.getNote(note.id).is_shared, 0);
    } else {
      assert.equal(first.success, true, first.displayText);
      assert.equal(database.getNote(note.id).content, "After");
      assert.deepEqual(Object.keys(approvals.useNoteApprovalStore.getState().entries), []);
    }
  });
}

test("a move whose recheck reads a share but fails its access list is refused", async (t) => {
  const { database, privateId, tools, context, pushes } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
  database.updateNoteCloudId(note.id, "cloud-plan");
  let accessReads = 0;
  globalThis.window.electronAPI.cloudApiRequest = async ({ path }) => {
    if (path.endsWith("/share")) return answer(PRIVATE_SHARE);
    // The first access read (before the move) answers; the recheck's fails.
    return ++accessReads === 1
      ? answer({ my_permission: "owner", grants: [] })
      : failure(504, "GATEWAY_TIMEOUT");
  };
  const result = await tools()
    .get("update_note")
    .execute({ id: note.id, content: "After", folder: "Plans" }, context());
  assert.equal(result.success, false);
  assert.match(result.displayText, /Sharing changed/);
  assert.equal(database.getNote(note.id).content, "Before");
  assert.ok(!database.getFolders(privateId).some((f) => f.name === "Plans"));
  assert.deepEqual(pushes, []);
});

test("a revoked remote share never opts an unshared note into sync", async (t) => {
  const { database, privateId, tools, context, nextCard, approvals, pushes } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
  database.updateNoteCloudId(note.id, "cloud-plan");
  let visibility = "link";
  globalThis.window.electronAPI.cloudApiRequest = async () => ({
    success: true,
    data: { share: { visibility }, access: { my_permission: "owner", grants: [] } },
  });
  const shown = nextCard();
  const running = tools().get("update_note").execute({ id: note.id, content: "After" }, context());
  const card = await shown;
  visibility = "private";
  await approvals.saveNoteApproval(card.key);
  assert.equal((await running).data.status, "outdated");
  assert.equal(database.getNote(note.id).is_shared, 0);
  assert.equal(database.getNote(note.id).content, "Before");
  assert.deepEqual(pushes, []);
});

for (const outcome of ["revoked", "unavailable"]) {
  test(`a remote share ${outcome} during an approved move never enables sync`, async (t) => {
    const { database, privateId, tools, context, nextCard, approvals, pushes } = await setup(t);
    const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
    database.updateNoteCloudId(note.id, "cloud-plan");
    const api = globalThis.window.electronAPI;
    let visibility = "link";
    api.cloudApiRequest = async () => {
      if (visibility === "private" && outcome === "unavailable") throw new Error("Offline");
      return {
        success: true,
        data: { share: { visibility }, access: { my_permission: "owner", grants: [] } },
      };
    };
    api.createFolder = async (name, spaceId) => {
      visibility = "private";
      return database.createFolder(name, spaceId);
    };
    const shown = nextCard();
    const running = tools()
      .get("update_note")
      .execute({ id: note.id, content: "After", folder: "Plans" }, context());
    await approvals.saveNoteApproval((await shown).key);
    const { data } = await running;
    assert.equal(data.status, outcome === "revoked" ? "outdated" : "failed");
    assert.equal(data.createdFolder, "Plans");
    const current = database.getNote(note.id);
    assert.equal(current.content, "Before");
    assert.equal(current.folder_id, note.folder_id);
    assert.equal(current.is_shared, 0);
    assert.deepEqual(database.getPendingNotes("syncable"), []);
    assert.deepEqual(database.getNoteUndos(), []);
    assert.deepEqual(pushes, []);
  });
}

test("a local share during private folder creation refuses the edit and reports the folder", async (t) => {
  const { database, privateId, tools, context, pushes } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
  const api = globalThis.window.electronAPI;
  api.createFolder = async (name, spaceId) => {
    database.updateNoteShareState(note.id, { is_shared: 1 });
    return database.createFolder(name, spaceId);
  };
  const result = await tools()
    .get("update_note")
    .execute({ id: note.id, content: "After", folder: "Plans" }, context());
  assert.equal(result.success, false);
  assert.match(result.displayText, /folder "Plans" was created/);
  assert.equal(database.getNote(note.id).content, "Before");
  assert.equal(database.getNote(note.id).folder_id, note.folder_id);
  assert.ok(database.getFolders(privateId).some((f) => f.name === "Plans"));
  assert.deepEqual(pushes, []);
});

// A backed-up note's move checks sharing again after the folder lookup and before creating
// the folder, so a refused move leaves no folder behind.
for (const change of ["a remote share", "a local share", "an edit from another chat"]) {
  test(`${change} during a backed-up note's folder lookup refuses the move and creates no folder`, async (t) => {
    const { database, privateId, tools, context, pushes } = await setup(t);
    const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
    database.updateNoteCloudId(note.id, "cloud-plan");
    let visibility = "private";
    const api = globalThis.window.electronAPI;
    api.cloudApiRequest = async () => ({
      success: true,
      data: { share: { visibility }, access: { my_permission: "owner", grants: [] } },
    });
    const created = [];
    api.getFolders = async (spaceId) => {
      if (change === "a remote share") visibility = "link";
      else if (change === "a local share") database.updateNoteShareState(note.id, { is_shared: 1 });
      else database.updateNote(note.id, { title: "Renamed elsewhere" });
      return database.getFolders(spaceId);
    };
    api.createFolder = async (name, spaceId) => {
      created.push(name);
      return database.createFolder(name, spaceId);
    };
    const result = await tools()
      .get("update_note")
      .execute({ id: note.id, content: "After", folder: "Plans" }, context());
    assert.equal(result.success, false);
    assert.match(
      result.displayText,
      change === "an edit from another chat" ? /Note changed/ : /Sharing changed|Note changed/
    );
    assert.doesNotMatch(result.displayText, /was created/);
    assert.equal(database.getNote(note.id).content, "Before");
    assert.equal(database.getNote(note.id).folder_id, note.folder_id);
    assert.deepEqual(created, []);
    assert.ok(!database.getFolders(privateId).some((f) => f.name === "Plans"));
    assert.deepEqual(pushes, []);
  });
}

test("a backed-up note deleted during its move's sharing check is reported deleted", async (t) => {
  const { database, privateId, tools, context, pushes } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
  database.updateNoteCloudId(note.id, "cloud-plan");
  let calls = 0;
  globalThis.window.electronAPI.cloudApiRequest = async () => {
    // The second lookup is the move's recheck; the note goes while it runs.
    if (++calls === 2) database.updateNote(note.id, { deleted_at: "2026-12-03" });
    return {
      success: true,
      data: { share: { visibility: "private" }, access: { my_permission: "owner", grants: [] } },
    };
  };
  const result = await tools()
    .get("update_note")
    .execute({ id: note.id, content: "After", folder: "Plans" }, context());
  assert.equal(result.success, false);
  assert.match(result.displayText, /was deleted/);
  assert.doesNotMatch(result.displayText, /Sharing changed/);
  assert.ok(!database.getFolders(privateId).some((f) => f.name === "Plans"));
  assert.deepEqual(pushes, []);
});

test("an unguarded change during a backed-up note's move recheck still saves the move", async (t) => {
  const { database, privateId, tools, context } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
  database.updateNoteCloudId(note.id, "cloud-plan");
  let calls = 0;
  globalThis.window.electronAPI.cloudApiRequest = async () => {
    // A sync acknowledgement during the recheck: not a guarded field.
    if (++calls === 2) database.updateNote(note.id, { sync_status: "synced" });
    return {
      success: true,
      data: { share: { visibility: "private" }, access: { my_permission: "owner", grants: [] } },
    };
  };
  const result = await tools()
    .get("update_note")
    .execute({ id: note.id, content: "After", folder: "Plans" }, context());
  assert.equal(result.success, true, result.displayText);
  const saved = database.getNote(note.id);
  assert.equal(saved.content, "After");
  assert.equal(saved.folder_id, database.getFolders(privateId).find((f) => f.name === "Plans").id);
});

test("Stop releases a stalled sharing lookup so another chat can edit the same note", async (t) => {
  const { database, privateId, pushes, tools, approvals, context } = await setup(t);
  const note = database.saveNote("Plan", "Before", "personal", null, null, null, privateId).note;
  database.updateNoteCloudId(note.id, "cloud-note");
  const started = Promise.withResolvers();
  const delayed = Promise.withResolvers();
  const response = {
    success: true,
    data: { share: { visibility: "private" }, access: { my_permission: "owner", grants: [] } },
  };
  const lookup = t.mock.fn(async () => response);
  lookup.mock.mockImplementationOnce(() => {
    started.resolve();
    return delayed.promise;
  });
  globalThis.window.electronAPI.cloudApiRequest = lookup;

  const tool = tools().get("update_note");
  const stop = new AbortController();
  const first = tool.execute({ id: note.id, content: "First" }, context(stop.signal));
  await started.promise;
  stop.abort();
  try {
    const cancelled = await Promise.race([first, new Promise((resolve) => setImmediate(resolve))]);
    assert.equal(cancelled?.success, false, "Stop must settle without waiting for the network");
    assert.equal(database.getNote(note.id).content, "Before");
    assert.deepEqual(pushes, []);
    const retry = await tool.execute(
      { id: note.id, content: "Second" },
      { ...context(), messageId: "msg-2" }
    );
    assert.equal(retry.success, true);
  } finally {
    delayed.resolve(response);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(database.getNote(note.id).content, "Second");
  assert.deepEqual(Object.keys(approvals.useNoteApprovalStore.getState().entries), []);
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

test("a failed private create reports the new folder without claiming a saved note", async (t) => {
  const { tools, context, database, privateId, pushes } = await setup(t);
  t.mock.method(globalThis.window.electronAPI, "saveNote", async () => ({ success: false }));
  const result = await tools()
    .get("create_note")
    .execute({ title: "Weekly", content: "Draft", folder: "Checkins" }, context());
  assert.equal(result.success, false);
  assert.deepEqual(result.data, { createdFolder: "Checkins" });
  assert.match(result.displayText, /folder "Checkins" was created/);
  assert.ok(database.getFolders(privateId).some((folder) => folder.name === "Checkins"));
  assert.deepEqual(pushes, []);
});

async function proposeBatch({ tools, context, nextCard, team }, folder, calls) {
  const registry = tools();
  return Promise.all(
    calls.map(async ({ title, id, messageId = "batch" }) => {
      const ctx = { ...context(), messageId };
      const shown = nextCard(messageId, ctx.toolCallId);
      const result = id
        ? registry.get("update_note").execute({ id, folder }, ctx)
        : registry
            .get("create_note")
            .execute({ title, content: title, space: team.name, folder }, ctx);
      const card = await Promise.race([shown, result]);
      assert.equal(card.state, "pending");
      return { card, result };
    })
  );
}

test("sibling cards share the exact new subfolder across simultaneous and later approvals", async (t) => {
  const env = await setup(t);
  const { team, database, approvals, notesIn, pushes } = env;
  const parent = database.createFolder("Projects", team.id).folder;
  const existing = database.saveNote("Annual", "Plan", "personal", null, null, null, team.id).note;
  const createFolder = t.mock.method(globalThis.window.electronAPI, "createFolder");
  const batch = await proposeBatch(env, "Projects / Checkins", [
    { title: "Weekly" },
    { title: "Monthly" },
    { id: existing.id },
  ]);
  assert.equal(createFolder.mock.callCount(), 0);
  assert.deepEqual(pushes, []);
  await Promise.all(batch.slice(0, 2).map(({ card }) => approvals.saveNoteApproval(card.key)));
  await approvals.saveNoteApproval(batch[2].card.key);
  for (const call of batch) assert.equal((await call.result).data.status, "saved");
  assert.equal(createFolder.mock.callCount(), 1);
  const child = database.getFolders(team.id).find((row) => row.name === "Checkins");
  assert.equal(child.parent_folder_id, parent.id);
  assert.deepEqual(
    notesIn(team.id).map((row) => row.folder_id),
    [child.id, child.id, child.id]
  );
  assert.equal(pushes.length, 3);
});

test("a new folder from another answer or a replacement with the same name is outdated", async (t) => {
  const env = await setup(t);
  const { team, database, approvals, notesIn, pushes } = env;
  const [first, sibling, other] = await proposeBatch(env, "Checkins", [
    { title: "Weekly" },
    { title: "Monthly" },
    { title: "Annual", messageId: "another-answer" },
  ]);
  await approvals.saveNoteApproval(first.card.key);
  const saved = (await first.result).data;
  assert.equal(saved.status, "saved");
  await approvals.saveNoteApproval(other.card.key);
  assert.equal((await other.result).data.status, "outdated");
  database.renameFolder(saved.folder_id, "Archived");
  database.createFolder("Checkins", team.id);
  await approvals.saveNoteApproval(sibling.card.key);
  assert.equal((await sibling.result).data.status, "outdated");
  assert.equal(notesIn(team.id).length, 1);
  assert.deepEqual(pushes, [["note", saved.id]]);
});
