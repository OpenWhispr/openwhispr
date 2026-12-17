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

test("v8 folds cached notes and chats without changing ids or losing subfolders",t=>{
 const manager=createDb(t); if(!manager)return;
 const db=manager.db;
 const local=manager.getPrivateSpaceId();
 const team=db.prepare("INSERT INTO spaces(kind,client_space_id,name) VALUES ('team',?,'Lab')").run(randomUUID()).lastInsertRowid;
 const personal=db.prepare("INSERT INTO spaces(kind,client_space_id,name,account_id) VALUES ('private',?,'Personal','old')").run(randomUUID()).lastInsertRowid;
 const insert=db.prepare("INSERT INTO folders(space_id,client_folder_id,name,parent_folder_id) VALUES (?,?,?,?)");
 const root=insert.run(personal,randomUUID(),"Personal",null).lastInsertRowid;
 const sub=insert.run(personal,randomUUID(),"Research",root).lastInsertRowid;
 const note=manager.saveNote("Legacy","one","personal",null,null,sub).note;
 const shared=manager.saveNote("Shared","two","personal",null,null,null,team).note;
 const chat=manager.createAgentConversation("Project",null,personal,root);
 db.prepare("UPDATE notes SET is_shared=1, share_token='old', account_id='old' WHERE id=?").run(note.id);
 db.pragma("user_version = 7");
 manager.db.close();
 for(let i=0;i<2;i++){
  const reopened=new DatabaseManager();
  assert.equal(reopened.db.pragma("user_version",{simple:true}),8);
  assert.deepEqual(reopened.getSpaces().map(s=>s.id),[local]);
  const folders=reopened.getFolders();
  const dest=folders.find(f=>f.name==="Personal").id;
  assert.equal(folders.filter(f=>f.name==="Personal").length,1);
  assert.equal(folders.find(f=>f.id===sub).parent_folder_id,dest);
  assert.equal(reopened.getNote(note.id).folder_id,sub);
  assert.equal(reopened.getNote(note.id).share_token,null);
  assert.equal(reopened.getNote(shared.id).folder_id,folders.find(f=>f.name==="Lab").id);
  assert.equal(reopened.getAgentConversation(chat.id).folder_id,dest);
  reopened.db.close();
 }
});
