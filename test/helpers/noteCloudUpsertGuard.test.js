const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-note-sync-db-"));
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
const { skipOrFail } = require("./harness/db.js");

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-note-sync-db-"));
  try {
    const BetterSqlite = require("better-sqlite3");
    const probe = new BetterSqlite(path.join(userDataDir, "probe.db"));
    probe.close();
    fs.rmSync(path.join(userDataDir, "probe.db"), { force: true });
  } catch (error) {
    skipOrFail(t, error);
    return null;
  }

  try {
    return new DatabaseManager();
  } catch (error) {
    skipOrFail(t, error);
    return null;
  }
}

test("linking or unlinking an event retires an outstanding assistant Undo", (t) => {
  const db = createDb(t);
  if (!db) return;
  for (const [initial, next] of [
    [null, "evt-1"],
    ["evt-1", ""],
  ]) {
    const note = db.saveNote("Meeting", "", "meeting").note;
    if (initial) db.updateNote(note.id, { calendar_event_id: initial });
    db.updateNote(
      note.id,
      { title: "Assistant title" },
      { undoable: true, expected: db.getNote(note.id) }
    );
    assert.equal(db.getNoteUndos().length, 1);

    db.updateNote(note.id, { calendar_event_id: next });

    assert.equal(db.getNoteUndos().length, 0);
  }
});

test("clearing a linked note's event with null stores the synced blank", (t) => {
  const db = createDb(t);
  if (!db) return;
  const linked = db.saveNote("Meeting", "", "meeting").note;
  db.updateNote(linked.id, { calendar_event_id: "evt-1" });
  const unlinked = db.saveNote("Notes", "", "personal").note;

  // The local API and other non-UI callers may unlink with null.
  db.updateNote(linked.id, { calendar_event_id: null });
  db.updateNote(unlinked.id, { calendar_event_id: null });

  assert.equal(db.getNote(linked.id).calendar_event_id, "");
  assert.equal(db.getNote(unlinked.id).calendar_event_id, null, "a never-linked note stays NULL");

  // A null arriving while that unlink still waits to sync keeps it.
  db.updateNote(linked.id, { calendar_event_id: null });
  assert.equal(db.getNote(linked.id).calendar_event_id, "");
});
