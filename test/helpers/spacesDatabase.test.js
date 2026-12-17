const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-spaces-db-"));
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
const debugLogger = require("../../src/helpers/debugLogger");

function isNativeBindingUnavailable(error) {
  const message = String(error?.message || error);
  return (
    message.includes("NODE_MODULE_VERSION") ||
    message.includes("Could not locate the bindings file")
  );
}

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-spaces-db-"));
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
test("the mirror's record of written files is kept per location", (t) => {
  const db = createDb(t);
  if (!db) return;

  db.recordMirrorFile("/a", {
    relPath: "Private notes/1-x.md",
    ownerId: 1,
    kind: "note",
    hash: "h1",
  });
  db.recordMirrorFile("/a", {
    relPath: "Private notes/1-x.md",
    ownerId: 1,
    kind: "note",
    hash: "h2",
  });
  db.recordMirrorFile("/a", { relPath: "Private notes/Work", ownerId: 7, kind: "dir", hash: null });
  db.recordMirrorFile("/b", {
    relPath: "Private notes/1-x.md",
    ownerId: 1,
    kind: "note",
    hash: "h3",
  });

  assert.deepEqual(db.getMirrorFiles("/a", 1), [
    { relPath: "Private notes/1-x.md", ownerId: 1, kind: "note", hash: "h2" },
  ]);
  assert.equal(db.getMirrorFiles("/a").length, 2);
  db.forgetMirrorFile("/a", "Private notes/1-x.md");
  assert.deepEqual(
    db.getMirrorFiles("/a").map((entry) => entry.kind),
    ["dir"]
  );
  assert.equal(db.getMirrorFiles("/b").length, 1);
});

test("the mirror's note summaries flag a transcript without loading it", (t) => {
  const db = createDb(t);
  if (!db) return;

  const plain = db.saveNote("Plain", "content").note;
  const empty = db.saveNote("Empty", "c", "personal", null, null, null, null, "[]").note;
  const withTranscript = db.saveNote(
    "Call",
    "c",
    "meeting",
    null,
    null,
    null,
    null,
    JSON.stringify([{ text: "hi" }])
  ).note;
  const gone = db.saveNote("Gone", "content").note;
  db.deleteNote(gone.id);
  const notArrays = ["null", "{}", "[ ]", "not json"].map(
    (transcript) => db.saveNote("Odd", "c", "personal", null, null, null, null, transcript).note
  );

  const byId = new Map(db.getMirrorNoteSummaries().map((row) => [row.id, row]));
  assert.equal(byId.get(plain.id).has_transcript, 0);
  assert.equal(byId.get(empty.id).has_transcript, 0);
  assert.equal(byId.get(withTranscript.id).has_transcript, 1);
  assert.equal(byId.get(withTranscript.id).title, "Call");
  assert.equal(byId.has(gone.id), false);
  for (const note of notArrays) assert.equal(byId.get(note.id).has_transcript, 0);
  assert.equal("content" in byId.get(plain.id), false);
});

test("v8 folds cached notes and chats without changing ids or losing subfolders", (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const db = manager.db;
  const local = manager.getPrivateSpaceId();
  const team = db
    .prepare("INSERT INTO spaces(kind,client_space_id,name) VALUES ('team',?,'Lab')")
    .run(randomUUID()).lastInsertRowid;
  const personal = db
    .prepare(
      "INSERT INTO spaces(kind,client_space_id,name,account_id) VALUES ('private',?,'Personal','old')"
    )
    .run(randomUUID()).lastInsertRowid;
  const insert = db.prepare(
    "INSERT INTO folders(space_id,client_folder_id,name,parent_folder_id) VALUES (?,?,?,?)"
  );
  const root = insert.run(personal, randomUUID(), "Personal", null).lastInsertRowid;
  const sub = insert.run(personal, randomUUID(), "Research", root).lastInsertRowid;
  const note = manager.saveNote("Legacy", "one", "personal", null, null, sub).note;
  const shared = manager.saveNote("Shared", "two", "personal", null, null, null, team).note;
  const chat = manager.createAgentConversation("Project", null, personal, root);
  db.prepare("UPDATE notes SET is_shared=1, share_token='old', account_id='old' WHERE id=?").run(
    note.id
  );
  db.pragma("user_version = 7");
  manager.db.close();
  for (let i = 0; i < 2; i++) {
    const reopened = new DatabaseManager();
    assert.equal(reopened.db.pragma("user_version", { simple: true }), 8);
    assert.deepEqual(
      reopened.getSpaces().map((s) => s.id),
      [local]
    );
    const folders = reopened.getFolders();
    const dest = folders.find((f) => f.name === "Personal").id;
    assert.equal(folders.filter((f) => f.name === "Personal").length, 1);
    assert.equal(folders.find((f) => f.id === sub).parent_folder_id, dest);
    assert.equal(reopened.getNote(note.id).folder_id, sub);
    assert.equal(reopened.getNote(note.id).share_token, null);
    assert.equal(reopened.getNote(shared.id).folder_id, folders.find((f) => f.name === "Lab").id);
    assert.equal(reopened.getAgentConversation(chat.id).folder_id, dest);
    reopened.db.close();
  }
});

function seedPersonalRows(db) {
  const dictionary = db.prepare(
    "INSERT INTO custom_dictionary(word,source,account_id,cloud_id,deleted_at) VALUES (?,?,?,?,?)"
  );
  dictionary.run("Kubernetes", "learned", "acct-a", "c-1", null);
  dictionary.run("kubernetes", "manual", "acct-b", "c-2", null);
  dictionary.run("OpenWhispr", "manual", null, null, null);
  dictionary.run("Gone", "manual", "acct-a", "c-3", "2026-12-01 10:00:00");
  const snippet = db.prepare(
    "INSERT INTO snippets(trigger,replacement,account_id,cloud_id,deleted_at,updated_at) VALUES (?,?,?,?,?,?)"
  );
  snippet.run("sig", "Best, A", "acct-a", "s-1", null, "2026-11-01 10:00:00");
  snippet.run("SIG", "Best, B", "acct-b", "s-2", null, "2026-12-01 10:00:00");
  snippet.run("addr", "1 Main St", null, null, null, "2026-10-01 10:00:00");
  snippet.run("old", "removed", "acct-a", "s-3", "2026-12-02 10:00:00", "2026-12-02 10:00:00");
  const event = db.prepare(
    "INSERT INTO analytics_events(event_id,account_id,occurred_at,local_date,word_count,mode,sync_status,deleted_at) VALUES (?,?,?,?,?,?,?,?)"
  );
  event.run(
    randomUUID(),
    "acct-a",
    "2026-12-01T10:00:00Z",
    "2026-12-01",
    10,
    "local",
    "synced",
    null
  );
  event.run(
    randomUUID(),
    "acct-b",
    "2026-12-02T10:00:00Z",
    "2026-12-02",
    5,
    "local",
    "pending",
    null
  );
  event.run(randomUUID(), null, "2026-12-03T10:00:00Z", "2026-12-03", 2, "local", "pending", null);
  event.run(
    randomUUID(),
    "acct-a",
    "2026-12-04T10:00:00Z",
    "2026-12-04",
    99,
    "local",
    "pending",
    "2026-12-05"
  );
  db.prepare(
    "INSERT INTO analytics_clear_requests(account_id,cleared_through,synced) VALUES ('acct-a','2026-11-01',0)"
  ).run();
  db.prepare(
    "INSERT INTO analytics_account_clear_state(account_scope,cleared_through) VALUES ('acct-a','2026-11-02T00:00:00.000Z'),('','2026-10-01T00:00:00.000Z')"
  ).run();
  const transcription = db.prepare(
    "INSERT INTO transcriptions(text,client_transcription_id,account_id,cloud_id,legacy_unattributed,deleted_at) VALUES (?,?,?,?,?,?)"
  );
  transcription.run("from a", randomUUID(), "acct-a", "t-1", 0, null);
  transcription.run("from b", randomUUID(), "acct-b", null, 0, null);
  transcription.run("legacy", randomUUID(), null, "t-2", 2, null);
  transcription.run("cleared", randomUUID(), "acct-a", "t-3", 0, "2026-12-01 10:00:00");
  const receipt = db.prepare(
    "INSERT INTO connector_actions(id,account_id,connector,action,kind,state) VALUES (?,?,'slack','send_message','approval','sent')"
  );
  receipt.run(randomUUID(), "acct-a");
  receipt.run(randomUUID(), "acct-b");
  receipt.run(randomUUID(), "local-device");
  const skill = db.prepare(
    "INSERT INTO skills(name,enabled,client_skill_id,cloud_id,deleted_at) VALUES (?,1,?,?,?)"
  );
  skill.run("kept", randomUUID(), "k-1", null);
  skill.run("removed", randomUUID(), "k-2", "2026-12-01 10:00:00");
}

test("v8 merges every account's dictionary, snippets, history and Insights into one list", (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const db = manager.db;
  seedPersonalRows(db);
  const note = manager.saveNote("Undo", "body").note;
  db.exec(`DROP TABLE assistant_note_undo;
    CREATE TABLE assistant_note_undo (note_id INTEGER PRIMARY KEY, token TEXT NOT NULL UNIQUE,
      account_id TEXT, previous TEXT NOT NULL, created_at INTEGER NOT NULL)`);
  db.prepare(
    "INSERT INTO assistant_note_undo(note_id,token,account_id,previous,created_at) VALUES (?,?,?,?,?)"
  ).run(note.id, randomUUID(), "acct-a", "{}", Date.now());
  db.pragma("user_version = 7");
  db.close();

  for (let i = 0; i < 2; i++) {
    const reopened = new DatabaseManager();
    const rdb = reopened.db;
    assert.equal(rdb.pragma("user_version", { simple: true }), 8);
    assert.deepEqual(reopened.getDictionary(), ["Kubernetes", "OpenWhispr"]);
    assert.equal(
      rdb.prepare("SELECT source FROM custom_dictionary WHERE word='Kubernetes'").get().source,
      "manual"
    );
    assert.deepEqual(
      reopened
        .getSnippets()
        .map((s) => `${s.trigger}=${s.replacement}`)
        .sort(),
      ["SIG=Best, B", "addr=1 Main St"]
    );
    assert.equal(reopened.getAnalyticsSummary().totalWords, 17);
    assert.deepEqual(
      reopened
        .getTranscriptions(10)
        .map((row) => row.text)
        .sort(),
      ["from a", "from b", "legacy"]
    );
    for (const table of [
      "custom_dictionary",
      "snippets",
      "transcriptions",
      "agent_conversations",
      "analytics_events",
    ]) {
      assert.equal(
        rdb.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id IS NOT NULL`).get().n,
        0,
        table
      );
      assert.equal(
        rdb.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE deleted_at IS NOT NULL`).get().n,
        0,
        table
      );
    }
    for (const table of ["custom_dictionary", "snippets", "transcriptions", "skills"]) {
      assert.equal(
        rdb.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE cloud_id IS NOT NULL`).get().n,
        0,
        table
      );
    }
    assert.equal(
      rdb.prepare("SELECT COUNT(*) AS n FROM transcriptions WHERE legacy_unattributed <> 0").get()
        .n,
      0
    );
    assert.equal(reopened.listRecentConnectorActions("slack", 10, "local-device").length, 3);
    assert.deepEqual(
      reopened.getSkillStates().map((s) => s.name),
      ["kept"]
    );
    assert.equal(rdb.prepare("SELECT COUNT(*) AS n FROM skills").get().n, 1);
    assert.equal(rdb.prepare("SELECT COUNT(*) AS n FROM analytics_clear_requests").get().n, 0);
    assert.deepEqual(
      rdb.prepare("SELECT account_scope, cleared_through FROM analytics_account_clear_state").all(),
      [{ account_scope: "", cleared_through: "2026-11-02T00:00:00.000Z" }]
    );
    assert.equal(rdb.prepare("SELECT COUNT(*) AS n FROM assistant_note_undo").get().n, 0);
    rdb.close();
  }
});

test("v8 merges casings of a word or trigger beyond ASCII", (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const db = manager.db;
  const word = db.prepare(
    "INSERT INTO custom_dictionary(word,source,account_id) VALUES (?,'manual',?)"
  );
  word.run("école", "acct-a");
  word.run("École", "acct-b");
  word.run("straße", "acct-a");
  word.run("STRAẞE", "acct-b");
  const snippet = db.prepare(
    "INSERT INTO snippets(trigger,replacement,account_id,updated_at) VALUES (?,?,?,?)"
  );
  snippet.run("éta", "old", "acct-a", "2026-11-01 10:00:00");
  snippet.run("ÉTA", "new", "acct-b", "2026-12-01 10:00:00");
  db.pragma("user_version = 7");
  db.close();

  const reopened = new DatabaseManager();
  assert.deepEqual(reopened.getDictionary(), ["école", "straße"]);
  assert.deepEqual(
    reopened.getSnippets().map((s) => `${s.trigger}=${s.replacement}`),
    ["ÉTA=new"]
  );
  reopened.db.close();
});

test("v8 rolls back when the fold fails and leaves the v7 data as it was", (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const db = manager.db;
  const before = manager.getPrivateSpaceId();
  const other = db
    .prepare(
      "INSERT INTO spaces(kind,client_space_id,name,account_id) VALUES ('private',?,'Personal','old')"
    )
    .run(randomUUID()).lastInsertRowid;
  const kept = manager.saveNote("Kept", "body", "personal", null, null, null, other).note;
  db.prepare("UPDATE notes SET account_id='old', cloud_id='n-1' WHERE id=?").run(kept.id);
  seedPersonalRows(db);
  db.pragma("user_version = 7");
  db.close();

  const original = DatabaseManager.prototype.ensureDefaultFolders;
  DatabaseManager.prototype.ensureDefaultFolders = function failing(spaceId) {
    if (this.db.pragma("user_version", { simple: true }) < 8 && spaceId === before) {
      throw new Error("fold failed");
    }
    return original.apply(this, arguments);
  };
  try {
    assert.throws(() => new DatabaseManager(), /fold failed/);
  } finally {
    DatabaseManager.prototype.ensureDefaultFolders = original;
  }

  const BetterSqlite = require("better-sqlite3");
  const raw = new BetterSqlite(path.join(userDataDir, "transcriptions.db"));
  assert.equal(raw.pragma("user_version", { simple: true }), 7);
  assert.equal(raw.prepare("SELECT space_id FROM notes WHERE id=?").get(kept.id).space_id, other);
  assert.equal(
    raw.prepare("SELECT account_id FROM notes WHERE id=?").get(kept.id).account_id,
    "old"
  );
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM custom_dictionary").get().n, 4);
  raw.close();

  const recovered = new DatabaseManager();
  assert.equal(recovered.db.pragma("user_version", { simple: true }), 8);
  assert.equal(recovered.getNote(kept.id).space_id, before);
  recovered.db.close();
});

test("v8 folds into a new local space when the device has only account spaces", (t) => {
  const manager = createDb(t);
  if (!manager) return;
  const db = manager.db;
  const standIn = manager.getPrivateSpaceId();
  const account = db
    .prepare(
      "INSERT INTO spaces(kind,client_space_id,name,account_id,workspace_id) VALUES ('private',?,'Personal','acct-a','w-1')"
    )
    .run(randomUUID()).lastInsertRowid;
  db.prepare("UPDATE folders SET space_id=?, account_id='acct-a' WHERE space_id=?").run(
    account,
    standIn
  );
  const note = manager.saveNote("Mine", "body", "personal", null, null, null, account).note;
  db.prepare("DELETE FROM spaces WHERE id=?").run(standIn);
  db.pragma("user_version = 7");
  db.close();

  const reopened = new DatabaseManager();
  const local = reopened.getPrivateSpaceId();
  assert.notEqual(local, null);
  assert.deepEqual(
    reopened.getSpaces().map((s) => s.id),
    [local]
  );
  assert.equal(reopened.getNote(note.id).space_id, local);
  const names = reopened
    .getFolders()
    .filter((f) => f.parent_folder_id == null)
    .map((f) => f.name);
  assert.equal(names.filter((name) => name === "Personal").length, 1);
  assert.equal(names.filter((name) => name === "Meetings").length, 1);
  reopened.db.close();
});
