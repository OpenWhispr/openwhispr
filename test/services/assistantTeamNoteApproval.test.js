const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// database.js is loaded once and keeps the app it was given, so each test points it at its own
// profile through this.
let profileDirectory = null;

function openDatabase(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "ow-assistant-note-writes-"));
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

async function setup(t) {
  const database = openDatabase(t);
  const privateId = database.getPrivateSpaceId();
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getSpaces: async () => database.getSpaces(),
        getPrivateSpaceId: async () => database.getPrivateSpaceId(),
        getNote: async (id) => database.getNote(id),
        updateNote: async (id, updates, options) => database.updateNote(id, updates, options),
        saveNote: async (...args) => database.saveNote(...args.slice(0, 7)),
        getFolders: async (spaceId) => database.getFolders(spaceId),
        createFolder: async (name, spaceId, _guard, parentId) =>
          database.createFolder(name, spaceId, parentId),
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-assistant-note-writes-" });
  const { createToolRegistry } = await vite.ssrLoadModule("/services/tools/index.ts");
  const tools = () =>
    createToolRegistry({
      calendarConnected: false,
      productHelpEnabled: false,
      scopeSpaceIds: [privateId],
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
  const notesIn = (spaceId) =>
    database.db
      .prepare("SELECT * FROM notes WHERE space_id = ? AND deleted_at IS NULL")
      .all(spaceId);
  return { database, privateId, tools, context, notesIn };
}

test("Private writes need no card and are written at once", async (t) => {
  const { tools, context, privateId, notesIn, database } = await setup(t);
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
});
