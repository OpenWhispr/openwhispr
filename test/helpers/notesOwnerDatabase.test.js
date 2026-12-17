const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-notes-owner-db-"));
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
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-notes-owner-db-"));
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
    return new DatabaseManager();
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
}

test("getOwnNoteByCalendarEventId never matches a note whose event link was removed", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Weekly sync", "", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "event-1" });
  db.updateNote(note.id, { calendar_event_id: "" });

  assert.equal(db.getNote(note.id).calendar_event_id, "");
  assert.equal(db.getOwnNoteByCalendarEventId(""), null);
  assert.equal(db.getOwnNoteByCalendarEventId(null), null);

  db.db.close();
});

test("getOwnNoteByCalendarEventId resumes the newest note for an event", (t) => {
  const db = createDb(t);
  if (!db) return;
  const insert = db.db.prepare(
    `INSERT INTO notes (title, content, client_note_id, space_id, calendar_event_id, created_at)
     VALUES (?, '', ?, ?, ?, ?)`
  );
  const spaceId = db.getPrivateSpaceId();
  insert.run("newer", "c-1", spaceId, "event-many", "2026-07-01 10:05:00");
  insert.run("older", "c-2", spaceId, "event-many", "2026-07-01T10:00:00.000Z");

  assert.equal(db.getOwnNoteByCalendarEventId("event-many")?.title, "newer");

  db.db.close();
});
