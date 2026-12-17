const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-container-db-"));
const originalLoad = Module._load;

Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath: () => userDataDir,
        getAppPath: () => process.cwd(),
        isReady: () => false,
      },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

process.env.NODE_ENV = "test";

const DatabaseManager = require("../../src/helpers/database.js");

function isNativeBindingUnavailable(error) {
  const message = String(error?.message || error);
  return (
    message.includes("NODE_MODULE_VERSION") ||
    message.includes("Could not locate the bindings file")
  );
}

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-container-db-"));
  try {
    const BetterSqlite = require("better-sqlite3");
    const probe = new BetterSqlite(path.join(userDataDir, "probe.db"));
    probe.close();
    fs.rmSync(path.join(userDataDir, "probe.db"), { force: true });
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }

  try {
    const database = new DatabaseManager();
    return database;
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
}

test("container scope migration is idempotent across launches", (t) => {
  const db = createDb(t);
  if (!db) return;

  const columns = db.db.pragma("table_info('agent_conversations')").map((col) => col.name);
  assert.ok(columns.includes("space_id"));
  assert.ok(columns.includes("folder_id"));

  const noteColumns = db.db.pragma("table_info('notes')").map((col) => col.name);
  assert.ok(noteColumns.includes("updated_by_user_id"));
  assert.ok(
    db.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'optimistic_folder_delete_rows'"
      )
      .get()
  );

  db.db.close();

  const db2 = new DatabaseManager();
  const indexes = db2.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'agent_conversations'"
    )
    .all()
    .map((row) => row.name);
  assert.ok(indexes.includes("idx_agent_conversations_container"));
  assert.ok(
    db2.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'optimistic_folder_delete_rows'"
      )
      .get()
  );
});

test("createAgentConversation stores container scope", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Docs", space.id).folder;

  const folderConv = db.createAgentConversation("Docs", null, space.id, folder.id);
  assert.equal(folderConv.space_id, space.id);
  assert.equal(folderConv.folder_id, folder.id);

  const spaceConv = db.createAgentConversation("Eng", null, space.id);
  assert.equal(spaceConv.space_id, space.id);
  assert.equal(spaceConv.folder_id, null);

  const globalConv = db.createAgentConversation("Global");
  assert.equal(globalConv.space_id, null);
  assert.equal(globalConv.folder_id, null);
  assert.equal(globalConv.note_id, null);
});

test("getConversationsForContainer separates folder and space-root scopes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Docs", space.id).folder;

  const folderConv = db.createAgentConversation("Folder chat", null, space.id, folder.id);
  const spaceConv = db.createAgentConversation("Space chat", null, space.id);
  db.createAgentConversation("Global chat");
  db.addAgentMessage(folderConv.id, "user", "hello");

  const folderList = db.getConversationsForContainer(space.id, folder.id);
  assert.equal(folderList.length, 1);
  assert.equal(folderList[0].id, folderConv.id);
  assert.equal(folderList[0].message_count, 1);

  const spaceList = db.getConversationsForContainer(space.id, null);
  assert.equal(spaceList.length, 1, "space root must exclude folder-scoped conversations");
  assert.equal(spaceList[0].id, spaceConv.id);
  assert.equal(spaceList[0].message_count, 0);
});

test("getConversationsForContainer excludes deleted conversations", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());

  const conv = db.createAgentConversation("Doomed", null, space.id);
  db.db
    .prepare("UPDATE agent_conversations SET deleted_at = datetime('now') WHERE id = ?")
    .run(conv.id);

  assert.equal(db.getConversationsForContainer(space.id, null).length, 0);
});

test("global conversation lists and search exclude space and folder chats", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Docs", space.id).folder;
  const note = db.saveNote("Roadmap source", "body").note;

  const global = db.createAgentConversation("Roadmap global");
  const archivedGlobal = db.createAgentConversation("Roadmap archived");
  const noteScoped = db.createAgentConversation("Roadmap note", note.id);
  const spaceScoped = db.createAgentConversation("Roadmap space", null, space.id);
  const folderScoped = db.createAgentConversation("Roadmap folder", null, space.id, folder.id);
  db.archiveAgentConversation(archivedGlobal.id);
  db.addAgentMessage(global.id, "user", "roadmap");
  db.addAgentMessage(noteScoped.id, "user", "roadmap");
  db.addAgentMessage(spaceScoped.id, "user", "roadmap");
  db.addAgentMessage(folderScoped.id, "user", "roadmap");

  assert.deepEqual(
    new Set(db.getAgentConversations().map((conversation) => conversation.id)),
    new Set([global.id, archivedGlobal.id, noteScoped.id])
  );
  assert.deepEqual(
    new Set(db.getAgentConversationsWithPreview().map((conversation) => conversation.id)),
    new Set([noteScoped.id, global.id])
  );
  assert.deepEqual(
    db.getAgentConversationsWithPreview(50, 0, true).map((conversation) => conversation.id),
    [archivedGlobal.id]
  );
  assert.deepEqual(
    new Set(db.searchAgentConversations("roadmap").map((conversation) => conversation.id)),
    new Set([global.id, noteScoped.id])
  );
  assert.equal(db.getConversationsForContainer(space.id, null)[0].id, spaceScoped.id);
  assert.equal(db.getConversationsForContainer(space.id, folder.id)[0].id, folderScoped.id);
});

test("searchNotes filters by folder", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Docs", space.id).folder;

  db.saveNote("Roadmap planning", "quarterly roadmap", "personal", null, null, folder.id, space.id);
  db.saveNote("Roadmap ideas", "more roadmap", "personal", null, null, null, space.id);

  const spaceHits = db.searchNotes("roadmap", 10, space.id);
  assert.equal(spaceHits.length, 2);

  const folderHits = db.searchNotes("roadmap", 10, space.id, folder.id);
  assert.equal(folderHits.length, 1);
  assert.equal(folderHits[0].folder_id, folder.id);
});

test("getNotesForSpace includes foldered notes, unlike the root-only getNotes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Docs", space.id).folder;

  const rootNote = db.saveNote("Root", "", "personal", null, null, null, space.id).note;
  db.updateNote(rootNote.id, { folder_id: null });
  const folderNote = db.saveNote("Foldered", "", "personal", null, null, folder.id, space.id).note;
  db.deleteNote(folderNote.id);
  const keptNote = db.saveNote("Kept", "", "personal", null, null, folder.id, space.id).note;

  const rootOnly = db.getNotes(null, 50, null, space.id);
  assert.deepEqual(
    rootOnly.map((n) => n.id),
    [rootNote.id]
  );

  const all = db.getNotesForSpace(space.id);
  assert.deepEqual(new Set(all.map((n) => n.id)), new Set([rootNote.id, keptNote.id]));
});

test("getNoteIdsInFolder excludes deleted notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Docs", space.id).folder;

  const kept = db.saveNote("Kept", "", "personal", null, null, folder.id, space.id).note;
  const removed = db.saveNote("Removed", "", "personal", null, null, folder.id, space.id).note;
  db.deleteNote(removed.id);

  assert.deepEqual(db.getNoteIdsInFolder(folder.id), [kept.id]);
});

test("getNoteIdsInScope validates vector candidates against the current SQLite scope", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Docs", space.id).folder;
  const otherFolder = db.createFolder("Other", space.id).folder;

  const root = db.saveNote("Root", "", "personal", null, null, null, space.id).note;
  const filed = db.saveNote("Filed", "", "personal", null, null, folder.id, space.id).note;
  const deleted = db.saveNote("Deleted", "", "personal", null, null, null, space.id).note;
  db.deleteNote(deleted.id);

  assert.deepEqual(new Set(db.getNoteIdsInScope(space.id)), new Set([root.id, filed.id]));
  assert.deepEqual(db.getNoteIdsInScope(space.id, folder.id), [filed.id]);
  assert.deepEqual(db.getNoteIdsInScope(space.id, otherFolder.id), []);
  assert.deepEqual(
    db.getNoteIdsInScope(space.id, null, [root.id, deleted.id]),
    [root.id],
    "stale vector candidates are filtered by live local scope"
  );
});

test("deleting a folder scrubs its notes' chats and its own chats", (t) => {
  const db = createDb(t);
  if (!db) return;
  const space = db.getSpace(db.getPrivateSpaceId());
  const folder = db.createFolder("Specs", space.id).folder;
  const childNote = db.saveNote(
    "Folder note",
    "sensitive body",
    "personal",
    null,
    null,
    folder.id
  ).note;
  const noteConv = db.createAgentConversation("Note-only chat", childNote.id);
  db.addAgentMessage(noteConv.id, "user", "note-scoped sensitive content");
  const folderConv = db.createAgentConversation("Specs chat", null, space.id, folder.id);
  db.addAgentMessage(folderConv.id, "user", "delete must scrub this");
  const keptConv = db.createAgentConversation("Space chat", null, space.id);

  assert.equal(db.deleteFolder(folder.id).success, true);
  assert.equal(db.getNote(childNote.id), null);
  assert.equal(db.getAgentConversation(noteConv.id), null);
  assert.equal(db.getAgentMessages(noteConv.id).length, 0);
  assert.deepEqual(db.getConversationsForNote(childNote.id), []);
  assert.equal(db.getAgentConversation(folderConv.id), null);
  assert.equal(db.getAgentMessages(folderConv.id).length, 0);
  assert.deepEqual(
    db.getConversationsForContainer(space.id, null).map((row) => row.id),
    [keptConv.id]
  );
});

test("the chat list and chat search say which note a chat came from", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Q3 planning sync", "body").note;
  const fromNote = db.createAgentConversation("Onboarding decisions · Q3 planning sync", note.id);
  const plain = db.createAgentConversation("Summarize my week");
  db.addAgentMessage(fromNote.id, "user", "What did we decide?");

  const rows = (list) => Object.fromEntries(list.map((row) => [row.id, row]));
  for (const list of [
    db.getAgentConversationsWithPreview(),
    db.searchAgentConversations("decid"),
  ]) {
    const byId = rows(list);
    assert.equal(byId[fromNote.id].note_id, note.id);
    assert.equal(byId[fromNote.id].note_title, "Q3 planning sync");
    assert.equal(byId[fromNote.id].note_deleted_at, null);
  }
  assert.equal(rows(db.getAgentConversationsWithPreview())[plain.id].note_id, null);
});

test("deleting a never-synced chat removes it with every message", (t) => {
  const db = createDb(t);
  if (!db) return;
  const chat = db.createAgentConversation("Private chat");
  db.addAgentMessage(chat.id, "user", "one");
  db.addAgentMessage(chat.id, "assistant", "two");

  assert.deepEqual(db.deleteAgentConversation(chat.id), { success: true });

  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM agent_conversations WHERE id = ?").get(chat.id).n,
    0
  );
  assert.equal(db.getAgentMessages(chat.id).length, 0);
  assert.deepEqual(db.deleteAgentConversation(chat.id), { success: false });
});
