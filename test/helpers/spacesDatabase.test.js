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
const { claimPostgresSchema, postgresConfigured } = require("./harness/db.js");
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
  // Postgres has no native binding to probe, and each database needs a
  // schema of its own; see test/helpers/harness/db.js.
  if (postgresConfigured()) {
    claimPostgresSchema();
  } else {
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
  }

  try {
    const database = new DatabaseManager();
    database.setActiveAccountId("test-account");
    return database;
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
}

let nextTestTeamSpaceId = 0;

function createTestTeamSpace(db, { name, emoji = null } = {}) {
  const maxOrder = db.db.prepare("SELECT MAX(sort_order) AS max_order FROM spaces").get();
  const result = db.db
    .prepare(
      "INSERT INTO spaces (client_space_id, kind, name, emoji, sort_order, workspace_id) VALUES (?, 'team', ?, ?, ?, 'test-workspace')"
    )
    .run(`test-team-space-${++nextTestTeamSpaceId}`, name, emoji, (maxOrder?.max_order ?? 0) + 1);
  db.db
    .prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, ?)")
    .run(result.lastInsertRowid, "test-account");
  return { success: true, space: db.getSpace(result.lastInsertRowid) };
}

test("the mirror's containers span every account and leave deleted rows out", (t) => {
  const db = createDb(t);
  if (!db) return;

  const { space } = createTestTeamSpace(db, { name: "Engineering" });
  db.db.prepare("UPDATE spaces SET workspace_id = ? WHERE id = ?").run("w-1", space.id);
  const kept = db.createFolder("General", space.id).folder;
  const removed = db.createFolder("Old", space.id).folder;
  db.deleteFolder(removed.id);
  db.setActiveAccountId("another-account");
  db.createFolder("Theirs");

  const { spaces, folders, workspaceNames } = db.getMirrorContainers();

  assert.deepEqual(workspaceNames, {});
  assert.equal(spaces.find((row) => row.id === space.id).workspace_id, "w-1");
  assert.ok(spaces.some((row) => row.kind === "private"));
  assert.ok(folders.some((row) => row.id === kept.id));
  assert.ok(folders.some((row) => row.name === "Theirs" && row.account_id === "another-account"));
  assert.equal(
    folders.some((row) => row.id === removed.id),
    false
  );
});

test("saving workspace names reports how many changed", (t) => {
  const db = createDb(t);
  if (!db) return;

  const first = [
    { id: "w-1", name: "Acme" },
    { id: "w-2", name: "Beta" },
  ];
  assert.equal(db.setWorkspaceNames(first), 2);
  assert.equal(db.setWorkspaceNames(first), 0);
  assert.equal(db.setWorkspaceNames([{ id: "w-1", name: "Acme Inc" }]), 1);
  assert.deepEqual(db.getMirrorContainers().workspaceNames, { "w-1": "Acme Inc", "w-2": "Beta" });
});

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

test("the mirror's existence check sees every account's notes", (t) => {
  const db = createDb(t);
  if (!db) return;

  const mine = db.saveNote("Mine", "content").note;
  db.setActiveAccountId("another-account");
  const theirs = db.saveNote("Theirs", "content").note;

  assert.deepEqual(
    db.getExistingNoteIds([mine.id, theirs.id, 987654]).sort((left, right) => left - right),
    [mine.id, theirs.id].sort((left, right) => left - right)
  );
});

test("deleting an account forgets workspace names no space on the device uses", (t) => {
  const db = createDb(t);
  if (!db) return;

  const { space } = createTestTeamSpace(db, { name: "Engineering" });
  db.db.prepare("UPDATE spaces SET workspace_id = ? WHERE id = ?").run("w-used", space.id);
  db.setWorkspaceNames([
    { id: "w-used", name: "Kept" },
    { id: "w-gone", name: "Forgotten" },
  ]);

  db.deleteAccountData("test-account");

  assert.deepEqual(db.getMirrorContainers().workspaceNames, { "w-used": "Kept" });
});

test("the mirror's note lookup includes deleted notes but not another account's", (t) => {
  const db = createDb(t);
  if (!db) return;

  const mine = db.saveNote("Mine", "content").note;
  const deleted = db.saveNote("Gone", "content").note;
  db.deleteNote(deleted.id);
  const soft = db.saveNote("Tombstoned", "content").note;
  db.db.prepare("UPDATE notes SET deleted_at = datetime('now') WHERE id = ?").run(soft.id);
  db.setActiveAccountId("another-account");
  const theirs = db.saveNote("Theirs", "content").note;
  db.setActiveAccountId("test-account");

  const ids = db
    .getNotesForMirror([mine.id, deleted.id, soft.id, theirs.id, 987654])
    .map((row) => row.id)
    .sort((left, right) => left - right);

  assert.equal(ids.includes(mine.id), true);
  assert.equal(ids.includes(soft.id), true);
  assert.equal(ids.includes(theirs.id), false);
  assert.equal(ids.includes(987654), false);
});

test("spaces migration is idempotent across launches", (t) => {
  const db = createDb(t);
  if (!db) return;

  const foldersSql = db.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'folders'")
    .get().sql;
  assert.ok(
    !foldersSql.includes("UNIQUE"),
    "folders rebuild should drop the UNIQUE(name) constraint"
  );
  db.db.close();

  const db2 = new DatabaseManager();
  const rerunSql = db2.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'folders'")
    .get().sql;
  assert.equal(rerunSql, foldersSql, "second launch must not rebuild folders again");

  const noteColumns = db2.db.pragma("table_info('notes')").map((col) => col.name);
  assert.ok(noteColumns.includes("space_id"));
  const folderColumns = db2.db.pragma("table_info('folders')").map((col) => col.name);
  assert.ok(folderColumns.includes("space_id"));

  const indexes = db2.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'folders'")
    .all()
    .map((row) => row.name);
  assert.ok(indexes.includes("idx_folders_client_folder_id"));
  assert.ok(indexes.includes("idx_folders_space_legacy_name"));
  assert.ok(indexes.includes("idx_folders_space_account_name"));

  const privates = db2.db
    .prepare("SELECT COUNT(*) as count FROM spaces WHERE kind = 'private'")
    .get();
  assert.equal(privates.count, 1);
});

function folderIndexNames(sqlite) {
  return sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'folders'")
    .all()
    .map((row) => row.name);
}

test("relaunch succeeds when two accounts have same-named folders in one space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db._standInPrivateSpaceId();
  const insertFolder = db.db.prepare(
    "INSERT INTO folders (name, space_id, account_id, client_folder_id) VALUES (?, ?, ?, ?)"
  );
  for (const accountId of ["account-a", "account-b"]) {
    for (const name of ["Personal", "Meetings", "Videos"]) {
      insertFolder.run(name, privateId, accountId, `${accountId}-${name}`);
    }
  }
  db.db.close();

  const db2 = new DatabaseManager();
  t.after(() => db2.db.close());
  assert.ok(!folderIndexNames(db2.db).includes("idx_folders_space_name"));
  const personalCount = db2.db
    .prepare("SELECT COUNT(*) AS count FROM folders WHERE space_id = ? AND name = 'Personal'")
    .get(privateId).count;
  assert.equal(personalCount, 3, "legacy row plus one per account");
});

test("an old database with globally unique folder names migrates to per-account indexes", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db.close();
  const dbPath = path.join(userDataDir, "transcriptions.db");
  fs.rmSync(dbPath, { force: true });

  const BetterSqlite = require("better-sqlite3");
  const legacy = new BetterSqlite(dbPath);
  legacy.exec(`
    CREATE TABLE folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO folders (name, is_default, sort_order) VALUES ('Personal', 1, 0), ('Work', 0, 1);
  `);
  legacy.close();

  const migrated = new DatabaseManager();
  t.after(() => migrated.db.close());
  const foldersSql = migrated.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'folders'")
    .get().sql;
  assert.ok(!foldersSql.includes("UNIQUE"));
  const indexes = folderIndexNames(migrated.db);
  assert.ok(!indexes.includes("idx_folders_space_name"));
  assert.ok(indexes.includes("idx_folders_space_legacy_name"));
  assert.ok(indexes.includes("idx_folders_space_account_name"));

  const privateId = migrated.getPrivateSpaceId();
  const work = migrated.db.prepare("SELECT * FROM folders WHERE name = 'Work'").get();
  assert.equal(work.space_id, privateId);
  assert.equal(work.account_id, null);
  assert.throws(
    () =>
      migrated.db.prepare("INSERT INTO folders (name, space_id) VALUES ('Work', ?)").run(privateId),
    /UNIQUE constraint failed/,
    "legacy folder names stay unique per space"
  );
});

// Private spaces per account (user_version 6). The v5 shape is one private row
// that every account's notes share; these helpers build it on a fresh database.
const SEEDED_AT = "2026-01-02 03:04:05";

function seedFolder(
  sqlite,
  spaceId,
  { name, accountId = null, isDefault = 0, sortOrder = 0, cloudId = null, deletedAt = null }
) {
  return Number(
    sqlite
      .prepare(
        `INSERT INTO folders (name, is_default, sort_order, client_folder_id, cloud_id, sync_status, deleted_at, space_id, account_id)
         VALUES (?, ?, ?, ?, ?, 'synced', ?, ?, ?)`
      )
      .run(name, isDefault, sortOrder, randomUUID(), cloudId, deletedAt, spaceId, accountId)
      .lastInsertRowid
  );
}

function seedNote(
  sqlite,
  spaceId,
  {
    title,
    accountId = null,
    folderId = null,
    cloudId = null,
    deletedAt = null,
    ownerUserId = null,
    cloudCreateAttempted = 0,
    cloudCreatePending = null,
  }
) {
  return Number(
    sqlite
      .prepare(
        `INSERT INTO notes (title, content, client_note_id, cloud_id, sync_status, deleted_at, folder_id, space_id, account_id, updated_at, owner_user_id, cloud_create_attempted, cloud_create_pending)
         VALUES (?, '', ?, ?, 'synced', ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        title,
        randomUUID(),
        cloudId,
        deletedAt,
        folderId,
        spaceId,
        accountId,
        SEEDED_AT,
        ownerUserId,
        cloudCreateAttempted,
        cloudCreatePending
      ).lastInsertRowid
  );
}

function seedChat(
  sqlite,
  { title, accountId, spaceId = null, folderId = null, legacyUnattributed = 0 }
) {
  return Number(
    sqlite
      .prepare(
        "INSERT INTO agent_conversations (title, space_id, folder_id, client_conversation_id, account_id, legacy_unattributed) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(title, spaceId, folderId, randomUUID(), accountId, legacyUnattributed).lastInsertRowid
  );
}

function seededFolderId(sqlite, name) {
  return sqlite
    .prepare("SELECT id FROM folders WHERE name = ? AND is_default = 1 AND account_id IS NULL")
    .get(name).id;
}

// Closes the database as a v5 build left it and opens it again with this build.
function relaunchFromVersion5(t, db) {
  const sqlite = db.db;
  sqlite.exec("DROP INDEX IF EXISTS idx_spaces_private_identity");
  sqlite.exec("DROP INDEX IF EXISTS idx_spaces_private_default");
  for (const column of ["account_id", "is_default_private"]) {
    if (sqlite.pragma("table_info('spaces')").some((existing) => existing.name === column)) {
      sqlite.exec(`ALTER TABLE spaces DROP COLUMN ${column}`);
    }
  }
  sqlite.pragma("user_version = 5");
  sqlite.close();
  return relaunch(t);
}

function relaunch(t) {
  const next = new DatabaseManager();
  t.after(() => {
    if (next.db.open) next.db.close();
  });
  return next;
}

function privateRows(sqlite) {
  return sqlite
    .prepare("SELECT id, account_id, workspace_id FROM spaces WHERE kind = 'private' ORDER BY id")
    .all();
}

function pendingRowId(sqlite, accountId) {
  return sqlite
    .prepare(
      "SELECT id FROM spaces WHERE kind = 'private' AND account_id = ? AND workspace_id IS NULL"
    )
    .get(accountId)?.id;
}

function noteRow(sqlite, id) {
  return sqlite
    .prepare(
      "SELECT id, space_id, folder_id, account_id, sync_status, updated_at, cloud_id, owner_user_id, left_team, deleted_at FROM notes WHERE id = ?"
    )
    .get(id);
}

function assertPlacementQueued(actual, previous, placement) {
  assert.notEqual(actual.updated_at, previous.updated_at);
  assert.deepEqual(actual, {
    ...previous,
    ...placement,
    sync_status: "pending",
    updated_at: actual.updated_at,
  });
}

function folderRow(sqlite, id) {
  return sqlite.prepare("SELECT * FROM folders WHERE id = ?").get(id);
}

function assertEveryRowInItsFolderSpace(sqlite) {
  assert.deepEqual(
    sqlite
      .prepare(
        "SELECT n.id FROM notes n JOIN folders f ON f.id = n.folder_id WHERE n.space_id IS NOT f.space_id"
      )
      .all(),
    [],
    "every note's folder is in the note's own space"
  );
  assert.deepEqual(
    sqlite
      .prepare(
        "SELECT c.id FROM agent_conversations c JOIN folders f ON f.id = c.folder_id WHERE c.space_id IS NOT f.space_id"
      )
      .all(),
    [],
    "every folder chat is in its folder's space"
  );
}

test("migration 6 gives each account its own pending private space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  const aWork = seedFolder(sqlite, standInId, { name: "Work", accountId: "a" });
  const bWork = seedFolder(sqlite, standInId, { name: "Work", accountId: "b" });
  const legacyFolder = seedFolder(sqlite, standInId, { name: "Legacy" });
  const aNotes = [
    seedNote(sqlite, standInId, { title: "a root", accountId: "a" }),
    seedNote(sqlite, standInId, { title: "a work", accountId: "a", folderId: aWork }),
  ];
  const bNotes = [
    seedNote(sqlite, standInId, { title: "b root", accountId: "b" }),
    seedNote(sqlite, standInId, { title: "b work", accountId: "b", folderId: bWork }),
  ];
  const nullNotes = [
    seedNote(sqlite, standInId, { title: "signed out" }),
    seedNote(sqlite, standInId, { title: "legacy", folderId: legacyFolder }),
  ];
  const before = new Map(
    [...aNotes, ...bNotes, ...nullNotes].map((id) => [id, noteRow(sqlite, id)])
  );

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  assert.equal(after.pragma("user_version", { simple: true }), 7);

  const rows = privateRows(after);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { id: standInId, account_id: null, workspace_id: null });
  const aRow = pendingRowId(after, "a");
  const bRow = pendingRowId(after, "b");
  assert.ok(aRow && bRow && aRow !== bRow && aRow !== standInId && bRow !== standInId);

  for (const id of aNotes) {
    assert.deepEqual(noteRow(after, id), { ...before.get(id), space_id: aRow });
  }
  for (const id of bNotes) {
    assert.deepEqual(noteRow(after, id), { ...before.get(id), space_id: bRow });
  }
  for (const id of nullNotes) {
    assert.deepEqual(noteRow(after, id), before.get(id));
  }
  assert.equal(folderRow(after, aWork).space_id, aRow);
  assert.equal(folderRow(after, aWork).account_id, "a");
  assert.equal(folderRow(after, bWork).space_id, bRow);
  assert.equal(folderRow(after, legacyFolder).space_id, standInId);
  assert.deepEqual(
    after
      .prepare(
        "SELECT DISTINCT account_id FROM notes WHERE space_id = ? UNION SELECT DISTINCT account_id FROM folders WHERE space_id = ?"
      )
      .all(standInId, standInId),
    [{ account_id: null }],
    "the stand-in keeps only rows with no account"
  );
  assertEveryRowInItsFolderSpace(after);
});

// Only the stand-in's rows split: a teamspace's notes, folders and chats stay where they are,
// whoever's account a row carries.
test("migration 6 leaves teamspace notes, folders and chats untouched", (t) => {
  const db = createDb(t);
  if (!db) return;
  const sqlite = db.db;
  const standInId = db._standInPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const teamFolder = seedFolder(sqlite, team.id, { name: "Specs", cloudId: "cloud-specs" });
  const ownedTeamFolder = seedFolder(sqlite, team.id, { name: "Mine", accountId: "a" });
  const teamNotes = [
    seedNote(sqlite, team.id, { title: "team root", cloudId: "cloud-1" }),
    seedNote(sqlite, team.id, { title: "team filed", folderId: teamFolder, cloudId: "cloud-2" }),
    seedNote(sqlite, team.id, { title: "carries a", accountId: "a", folderId: ownedTeamFolder }),
  ];
  const teamChat = seedChat(sqlite, { title: "Specs chat", accountId: "a", folderId: teamFolder });
  // A private note of a's, so the split has an account to move.
  seedNote(sqlite, standInId, { title: "a's own", accountId: "a" });
  const notesBefore = new Map(teamNotes.map((id) => [id, noteRow(sqlite, id)]));
  const foldersBefore = new Map(
    [teamFolder, ownedTeamFolder].map((id) => [id, folderRow(sqlite, id)])
  );
  const chatBefore = chatRow(sqlite, teamChat);

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  assert.ok(pendingRowId(after, "a"), "the split ran");
  for (const id of teamNotes) assert.deepEqual(noteRow(after, id), notesBefore.get(id));
  for (const id of [teamFolder, ownedTeamFolder]) {
    assert.deepEqual(folderRow(after, id), foldersBefore.get(id));
  }
  assert.deepEqual(chatRow(after, teamChat), chatBefore);
});

test("migration 6 is idempotent across launches", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const meetings = seededFolderId(db.db, "Meetings");
  seedNote(db.db, standInId, { title: "a", accountId: "a", folderId: meetings });
  seedNote(db.db, standInId, { title: "b", accountId: "b", folderId: meetings });
  seedNote(db.db, standInId, { title: "signed out", folderId: meetings });

  const first = relaunchFromVersion5(t, db);
  const spaces = privateRows(first.db);
  const notes = first.db.prepare("SELECT * FROM notes ORDER BY id").all();
  const folders = first.db.prepare("SELECT * FROM folders ORDER BY id").all();
  assert.equal(spaces.length, 3);
  first.db.close();

  const second = relaunch(t);
  assert.deepEqual(privateRows(second.db), spaces);
  assert.deepEqual(second.db.prepare("SELECT * FROM notes ORDER BY id").all(), notes);
  assert.deepEqual(second.db.prepare("SELECT * FROM folders ORDER BY id").all(), folders);
});

test("the identity index refuses a second private row for the same account and workspace", (t) => {
  const db = createDb(t);
  if (!db) return;
  const insert = db.db.prepare(
    "INSERT INTO spaces (client_space_id, kind, name, account_id, workspace_id, deleted_at) VALUES (?, 'private', 'Personal', ?, ?, ?)"
  );
  const unique = /UNIQUE constraint failed/;

  assert.throws(() => insert.run(randomUUID(), null, null, null), unique, "a second stand-in");
  insert.run(randomUUID(), "a", null, null);
  assert.throws(() => insert.run(randomUUID(), "a", null, null), unique, "a second pending row");
  insert.run(randomUUID(), "a", "w1", null);
  assert.throws(() => insert.run(randomUUID(), "a", "w1", null), unique);
  insert.run(randomUUID(), "a", "w2", null);
  insert.run(randomUUID(), "b", "w1", null);
  insert.run(randomUUID(), "a", "w1", "2026-01-01T00:00:00Z");
  db.db
    .prepare(
      "INSERT INTO spaces (client_space_id, kind, name, account_id, workspace_id) VALUES (?, 'team', 'Team', 'a', 'w1')"
    )
    .run(randomUUID());
});

test("migration 6 keeps attributed folder ids and cloud ids", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  const personal = seededFolderId(sqlite, "Personal");
  const meetings = seededFolderId(sqlite, "Meetings");
  const videos = seededFolderId(sqlite, "Videos");
  sqlite
    .prepare(
      "UPDATE folders SET account_id = 'a', cloud_id = 'cloud-' || id, sync_status = 'synced' WHERE id IN (?, ?)"
    )
    .run(personal, meetings);
  const notes = [
    seedNote(sqlite, standInId, { title: "one", accountId: "a", folderId: personal }),
    seedNote(sqlite, standInId, { title: "two", accountId: "a", folderId: personal }),
    seedNote(sqlite, standInId, {
      title: "meeting",
      accountId: "a",
      folderId: meetings,
      cloudId: "cloud-note",
    }),
  ];
  const foldersBefore = new Map([personal, meetings].map((id) => [id, folderRow(sqlite, id)]));
  const notesBefore = new Map(notes.map((id) => [id, noteRow(sqlite, id)]));

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  const aRow = pendingRowId(after, "a");
  assert.equal(privateRows(after).length, 2);

  for (const id of [personal, meetings]) {
    assert.deepEqual(folderRow(after, id), {
      ...foldersBefore.get(id),
      space_id: aRow,
      account_id: "a",
    });
  }
  for (const id of notes) {
    assert.deepEqual(noteRow(after, id), { ...notesBefore.get(id), space_id: aRow });
  }
  const emptyVideos = folderRow(after, videos);
  assert.equal(emptyVideos.space_id, standInId, "an empty seeded folder stays in the stand-in");
  assert.equal(emptyVideos.account_id, null);
  assert.equal(
    after.prepare("SELECT COUNT(*) AS count FROM folders WHERE space_id = ?").get(aRow).count,
    2,
    "no folder is copied"
  );
  assertEveryRowInItsFolderSpace(after);
});

test("migration 6 gives each account its own copy of a folder they share", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  const meetings = seededFolderId(sqlite, "Meetings");
  sqlite.prepare("UPDATE folders SET cloud_id = 'cloud-meetings' WHERE id = ?").run(meetings);
  const meetingsBefore = folderRow(sqlite, meetings);
  const aNote = seedNote(sqlite, standInId, { title: "a", accountId: "a", folderId: meetings });
  const bNote = seedNote(sqlite, standInId, { title: "b", accountId: "b", folderId: meetings });
  const nullNote = seedNote(sqlite, standInId, { title: "signed out", folderId: meetings });
  const notesBefore = new Map([aNote, bNote, nullNote].map((id) => [id, noteRow(sqlite, id)]));

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  assert.deepEqual(folderRow(after, meetings), meetingsBefore, "the shared folder stays put");
  assert.deepEqual(after.prepare("SELECT id FROM notes WHERE folder_id = ?").all(meetings), [
    { id: nullNote },
  ]);
  assert.deepEqual(noteRow(after, nullNote), notesBefore.get(nullNote));

  for (const [accountId, noteId] of [
    ["a", aNote],
    ["b", bNote],
  ]) {
    const home = pendingRowId(after, accountId);
    const copy = after
      .prepare("SELECT * FROM folders WHERE space_id = ? AND name = 'Meetings'")
      .get(home);
    assert.ok(copy, `${accountId} gets its own Meetings`);
    assert.equal(copy.account_id, accountId);
    assert.equal(copy.is_default, meetingsBefore.is_default);
    assert.equal(copy.sort_order, meetingsBefore.sort_order);
    assert.equal(copy.cloud_id, null);
    assert.equal(copy.sync_status, "synced");
    assert.equal(copy.deleted_at, null);
    assert.notEqual(copy.client_folder_id, meetingsBefore.client_folder_id);
    assert.deepEqual(noteRow(after, noteId), {
      ...notesBefore.get(noteId),
      space_id: home,
      folder_id: copy.id,
    });
  }
  assertEveryRowInItsFolderSpace(after);

  // The copy holds a's note, so a's next backup uploads it.
  migrated.setActiveAccountId("a");
  assert.equal(migrated.queueUnlinkedPrivateFolders(), 1);
  assert.equal(
    after
      .prepare("SELECT sync_status FROM folders WHERE space_id = ? AND name = 'Meetings'")
      .get(pendingRowId(after, "a")).sync_status,
    "pending"
  );
});

test("migration 6 moves soft-deleted rows and private root chats with their account", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  const personal = seededFolderId(sqlite, "Personal");
  seedNote(sqlite, standInId, { title: "signed out", folderId: personal });
  const deletedAt = "2026-01-03T00:00:00Z";
  const goneFolder = seedFolder(sqlite, standInId, {
    name: "Gone",
    accountId: "a",
    cloudId: "cloud-gone",
    deletedAt,
  });
  const goneChild = seedNote(sqlite, standInId, {
    title: "gone child",
    accountId: "a",
    folderId: goneFolder,
    cloudId: "cloud-gone-child",
    deletedAt,
  });
  const tombstone = seedNote(sqlite, standInId, {
    title: "tombstone",
    accountId: "a",
    folderId: personal,
    cloudId: "cloud-tombstone",
    deletedAt,
  });
  const aRootChat = seedChat(sqlite, { title: "a root", accountId: "a", spaceId: standInId });
  const aFolderChat = seedChat(sqlite, {
    title: "a in Personal",
    accountId: "a",
    spaceId: standInId,
    folderId: personal,
  });
  const nullRootChat = seedChat(sqlite, {
    title: "signed out",
    accountId: null,
    spaceId: standInId,
  });
  const noteChat = seedChat(sqlite, { title: "on a note", accountId: "a" });
  const notesBefore = new Map([goneChild, tombstone].map((id) => [id, noteRow(sqlite, id)]));

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  const aRow = pendingRowId(after, "a");
  const aPersonal = after
    .prepare("SELECT id FROM folders WHERE space_id = ? AND account_id = 'a' AND name = 'Personal'")
    .get(aRow).id;

  assert.equal(folderRow(after, goneFolder).space_id, aRow);
  assert.equal(folderRow(after, goneFolder).deleted_at, deletedAt);
  assert.equal(folderRow(after, goneFolder).cloud_id, "cloud-gone");
  assert.deepEqual(noteRow(after, goneChild), { ...notesBefore.get(goneChild), space_id: aRow });
  assert.deepEqual(noteRow(after, tombstone), {
    ...notesBefore.get(tombstone),
    space_id: aRow,
    folder_id: aPersonal,
  });

  const chat = (id) =>
    after.prepare("SELECT space_id, folder_id FROM agent_conversations WHERE id = ?").get(id);
  assert.deepEqual(chat(aRootChat), { space_id: aRow, folder_id: null });
  assert.deepEqual(chat(aFolderChat), { space_id: aRow, folder_id: aPersonal });
  assert.deepEqual(chat(nullRootChat), { space_id: standInId, folder_id: null });
  assert.deepEqual(chat(noteChat), { space_id: null, folder_id: null });
  assertEveryRowInItsFolderSpace(after);
});

test("migration 6 moves a folder whole when its only other rows are chats from before attribution", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  const meetings = seededFolderId(sqlite, "Meetings");
  const meetingsBefore = folderRow(sqlite, meetings);
  const aNote = seedNote(sqlite, standInId, { title: "a", accountId: "a", folderId: meetings });
  // Every container chat from before #2924 reads as unattributed until the
  // account's sign-in claims it, which comes after this launch's migration.
  const legacyChat = seedChat(sqlite, {
    title: "before attribution",
    accountId: null,
    spaceId: standInId,
    folderId: meetings,
    legacyUnattributed: 1,
  });

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  const aRow = pendingRowId(after, "a");
  assert.deepEqual(folderRow(after, meetings), {
    ...meetingsBefore,
    space_id: aRow,
    account_id: "a",
  });
  assert.equal(noteRow(after, aNote).folder_id, meetings);
  assert.equal(noteRow(after, aNote).space_id, aRow);
  assert.deepEqual(
    after
      .prepare(
        "SELECT space_id, folder_id, account_id, legacy_unattributed FROM agent_conversations WHERE id = ?"
      )
      .get(legacyChat),
    { space_id: aRow, folder_id: meetings, account_id: null, legacy_unattributed: 1 },
    "the chat follows its folder and waits for the sign-in claim"
  );
  assertEveryRowInItsFolderSpace(after);
});

test("migration 6 still splits a folder holding a chat written signed out", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  const meetings = seededFolderId(sqlite, "Meetings");
  const aNote = seedNote(sqlite, standInId, { title: "a", accountId: "a", folderId: meetings });
  const signedOutChat = seedChat(sqlite, {
    title: "signed out",
    accountId: null,
    spaceId: standInId,
    folderId: meetings,
  });

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  const aRow = pendingRowId(after, "a");
  assert.equal(folderRow(after, meetings).space_id, standInId);
  const aMeetings = after
    .prepare("SELECT id FROM folders WHERE space_id = ? AND account_id = 'a' AND name = 'Meetings'")
    .get(aRow).id;
  assert.notEqual(aMeetings, meetings);
  assert.equal(noteRow(after, aNote).folder_id, aMeetings);
  assert.deepEqual(
    after
      .prepare("SELECT space_id, folder_id FROM agent_conversations WHERE id = ?")
      .get(signedOutChat),
    { space_id: standInId, folder_id: meetings }
  );
  assertEveryRowInItsFolderSpace(after);
});

test("migration 6 leaves other owners' rows beside the folders it moves", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  // a's own folder holding a note written signed out.
  const aWork = seedFolder(sqlite, standInId, { name: "Work", accountId: "a" });
  const strayNote = seedNote(sqlite, standInId, { title: "signed out", folderId: aWork });
  // The seeded Personal used only by a, while a already has its own Personal.
  const personal = seededFolderId(sqlite, "Personal");
  const aPersonal = seedFolder(sqlite, standInId, { name: "Personal", accountId: "a" });
  const aInSeeded = seedNote(sqlite, standInId, { title: "a", accountId: "a", folderId: personal });
  // A folder deleted on the server's say-so, still holding a's and a signed-out note.
  const deletedAt = "2026-01-03T00:00:00Z";
  const gone = seedFolder(sqlite, standInId, { name: "Gone", cloudId: "cloud-gone", deletedAt });
  const aGone = seedNote(sqlite, standInId, {
    title: "a gone",
    accountId: "a",
    folderId: gone,
    deletedAt,
  });
  seedNote(sqlite, standInId, { title: "signed out gone", folderId: gone, deletedAt });

  const migrated = relaunchFromVersion5(t, db);
  const after = migrated.db;
  const aRow = pendingRowId(after, "a");

  assert.equal(folderRow(after, aWork).space_id, aRow);
  const nullWork = after
    .prepare("SELECT * FROM folders WHERE space_id = ? AND account_id IS NULL AND name = 'Work'")
    .get(standInId);
  assert.ok(nullWork, "the signed-out note gets a Work of its own in the stand-in");
  assert.equal(noteRow(after, strayNote).folder_id, nullWork.id);
  assert.equal(noteRow(after, strayNote).space_id, standInId);

  assert.equal(folderRow(after, aPersonal).space_id, aRow);
  assert.equal(folderRow(after, personal).space_id, standInId);
  assert.equal(noteRow(after, aInSeeded).folder_id, aPersonal);
  assert.equal(noteRow(after, aInSeeded).space_id, aRow);

  assert.equal(folderRow(after, gone).space_id, standInId);
  assert.equal(noteRow(after, aGone).folder_id, gone);
  assert.equal(noteRow(after, aGone).space_id, standInId);
  assertEveryRowInItsFolderSpace(after);
});

test("migration 6 cut short completes on the next launch", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  const meetings = seededFolderId(sqlite, "Meetings");
  const aNote = seedNote(sqlite, standInId, { title: "a", accountId: "a", folderId: meetings });
  const bNote = seedNote(sqlite, standInId, { title: "b", accountId: "b", folderId: meetings });
  seedNote(sqlite, standInId, { title: "signed out", folderId: meetings });
  // Stops the run after account a's rows have moved, partway through b's.
  sqlite.exec(`
    CREATE TRIGGER cut_migration_short BEFORE UPDATE OF space_id ON notes
    WHEN NEW.account_id = 'b' BEGIN SELECT RAISE(ABORT, 'cut short'); END
  `);
  const notesBefore = sqlite.prepare("SELECT * FROM notes ORDER BY id").all();
  const foldersBefore = sqlite.prepare("SELECT * FROM folders ORDER BY id").all();
  const logged = t.mock.method(debugLogger, "error", () => {});

  const interrupted = relaunchFromVersion5(t, db);
  assert.deepEqual(
    logged.mock.calls.map((call) => call.arguments.slice(0, 2)),
    [["Splitting the private space by account failed", { error: "cut short" }]],
    "the launch opens the database and logs the failure"
  );
  logged.mock.restore();
  assert.equal(interrupted.db.pragma("user_version", { simple: true }), 5);
  assert.equal(privateRows(interrupted.db).length, 1, "nothing of the cut-short run is kept");
  assert.deepEqual(interrupted.db.prepare("SELECT * FROM notes ORDER BY id").all(), notesBefore);
  assert.deepEqual(
    interrupted.db.prepare("SELECT * FROM folders ORDER BY id").all(),
    foldersBefore
  );
  interrupted.db.exec("DROP TRIGGER cut_migration_short");
  interrupted.db.close();

  const completed = relaunch(t);
  assert.equal(completed.db.pragma("user_version", { simple: true }), 7);
  assert.equal(privateRows(completed.db).length, 3);
  assert.equal(noteRow(completed.db, aNote).space_id, pendingRowId(completed.db, "a"));
  assert.equal(noteRow(completed.db, bNote).space_id, pendingRowId(completed.db, "b"));
  assertEveryRowInItsFolderSpace(completed.db);
});

test("migration 6 reuses an account's pending row a stopped run already made", (t) => {
  const db = createDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const sqlite = db.db;
  try {
    sqlite.exec("ALTER TABLE spaces ADD COLUMN account_id TEXT");
  } catch (err) {
    if (!err.message.includes("duplicate column")) throw err;
  }
  const aRow = Number(
    sqlite
      .prepare(
        "INSERT INTO spaces (client_space_id, kind, name, sort_order, sync_status, account_id) VALUES (?, 'private', 'Personal', 0, 'synced', 'a')"
      )
      .run(randomUUID()).lastInsertRowid
  );
  const aWork = seedFolder(sqlite, aRow, { name: "Work", accountId: "a" });
  const aMoved = seedNote(sqlite, aRow, { title: "a moved", accountId: "a", folderId: aWork });
  const aLeft = seedNote(sqlite, standInId, { title: "a left", accountId: "a" });
  const bNote = seedNote(sqlite, standInId, { title: "b", accountId: "b" });
  sqlite.pragma("user_version = 5");
  sqlite.close();

  const completed = relaunch(t);
  const after = completed.db;
  assert.equal(after.pragma("user_version", { simple: true }), 7);
  assert.equal(privateRows(after).length, 3);
  assert.equal(pendingRowId(after, "a"), aRow);
  assert.equal(noteRow(after, aMoved).space_id, aRow);
  assert.equal(noteRow(after, aMoved).folder_id, aWork);
  assert.equal(noteRow(after, aLeft).space_id, aRow);
  assert.equal(noteRow(after, bNote).space_id, pendingRowId(after, "b"));
});

test("pre-migration rows are backfilled into the private space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db._standInPrivateSpaceId();
  assert.ok(privateId);
  // Rows with no account are seen in the stand-in only while signed out.
  db.setActiveAccountId(null);
  assert.ok(db.getFolders().length > 0);

  for (const folder of db.getFolders()) {
    assert.equal(folder.space_id, privateId);
  }
  for (const note of db.getNotes()) {
    assert.equal(note.space_id, privateId);
  }

  // Simulate rows written before the spaces migration existed.
  db.db
    .prepare("INSERT INTO folders (name, client_folder_id) VALUES ('Legacy', 'legacy-folder')")
    .run();
  db.db
    .prepare(
      "INSERT INTO notes (title, content, client_note_id) VALUES ('Legacy', '', 'legacy-note')"
    )
    .run();
  db.db.close();

  const db2 = new DatabaseManager();
  const legacyFolder = db2.db
    .prepare("SELECT * FROM folders WHERE client_folder_id = 'legacy-folder'")
    .get();
  assert.equal(legacyFolder.space_id, privateId);
  const legacyNote = db2.db
    .prepare("SELECT * FROM notes WHERE client_note_id = 'legacy-note'")
    .get();
  assert.equal(legacyNote.space_id, privateId);
});

test("folder names are unique per space, not globally", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Design" });
  assert.ok(team.success);
  assert.equal(team.space.kind, "team");

  const inPrivate = db.createFolder("Projects");
  assert.ok(inPrivate.success);
  assert.equal(inPrivate.folder.space_id, db.getPrivateSpaceId());

  const inTeam = db.createFolder("Projects", team.space.id);
  assert.ok(inTeam.success, "same name in another space must be allowed");
  assert.equal(inTeam.folder.space_id, team.space.id);

  assert.equal(db.createFolder("Projects").success, false);
  assert.equal(db.createFolder("Projects", team.space.id).success, false);
});

test("updateNote forces space_id to follow folder_id (D2)", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Eng" }).space;
  const teamFolder = db.createFolder("Docs", team.id).folder;

  const { note } = db.saveNote("Move me", "content");
  assert.equal(note.space_id, privateId);

  const moved = db.updateNote(note.id, { folder_id: teamFolder.id, space_id: privateId });
  assert.equal(moved.note.folder_id, teamFolder.id);
  assert.equal(moved.note.space_id, team.id, "folder's space must win over an explicit space_id");

  const detached = db.updateNote(note.id, { folder_id: null, space_id: privateId });
  assert.equal(detached.note.folder_id, null);
  assert.equal(detached.note.space_id, privateId);

  const retitled = db.updateNote(note.id, { title: "kept" });
  assert.equal(
    retitled.note.space_id,
    privateId,
    "space must not change without folder/space updates"
  );
});

test("purgeSpace leaves zero residue for the space and spares the private space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Secret" }).space;
  const teamFolder = db.createFolder("Vault", team.id).folder;

  const teamNote = db.saveNote(
    "Team plan",
    "classified zebracorn intel",
    "personal",
    null,
    null,
    teamFolder.id
  ).note;
  assert.equal(teamNote.space_id, team.id);
  db.markNoteSynced(teamNote.id, "cloud-team-note");
  const draft = db.saveNote(
    "Draft",
    "unsent yeti prose",
    "personal",
    null,
    null,
    teamFolder.id
  ).note;
  const privateNote = db.saveNote("Mine", "private groundhog data").note;

  const seedMapping = db.db.prepare(
    "INSERT INTO speaker_mappings (note_id, speaker_id, display_name) VALUES (?, ?, ?)"
  );
  const seedEmbedding = db.db.prepare(
    "INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, ?, ?)"
  );
  for (const note of [teamNote, privateNote]) {
    seedMapping.run(note.id, "spk_0", "Alice");
    seedEmbedding.run(note.id, "spk_0", Buffer.from(new Float32Array([0.1, 0.2]).buffer));
  }

  const result = db.purgeSpace(team.id);
  assert.ok(result.success);
  assert.deepEqual(result.noteIds, [teamNote.id]);
  assert.equal(result.spaceId, team.id);

  // Never-synced notes exist nowhere else — relocated, not destroyed.
  assert.equal(result.relocatedCount, 1);
  assert.deepEqual(result.relocatedTitles, ["Draft"]);
  assert.deepEqual(
    result.relocatedNotes.map((n) => n.id),
    [draft.id]
  );
  const relocated = db.getNote(draft.id);
  assert.equal(relocated.space_id, privateId);
  assert.equal(relocated.folder_id, null);
  assert.equal(relocated.sync_status, "pending");

  const count = (sql, ...args) => db.db.prepare(sql).get(...args).count;
  assert.equal(count("SELECT COUNT(*) as count FROM notes WHERE space_id = ?", team.id), 0);
  assert.equal(count("SELECT COUNT(*) as count FROM folders WHERE space_id = ?", team.id), 0);
  assert.equal(count("SELECT COUNT(*) as count FROM spaces WHERE id = ?", team.id), 0);
  assert.equal(
    count("SELECT COUNT(*) as count FROM speaker_mappings WHERE note_id = ?", teamNote.id),
    0
  );
  assert.equal(
    count("SELECT COUNT(*) as count FROM note_speaker_embeddings WHERE note_id = ?", teamNote.id),
    0
  );
  assert.equal(
    count("SELECT COUNT(*) as count FROM notes_fts WHERE notes_fts MATCH 'zebracorn'"),
    0
  );
  assert.equal(count("SELECT COUNT(*) as count FROM notes_fts WHERE notes_fts MATCH 'yeti'"), 1);

  assert.equal(count("SELECT COUNT(*) as count FROM notes WHERE space_id = ?", privateId), 2);
  assert.equal(
    count("SELECT COUNT(*) as count FROM speaker_mappings WHERE note_id = ?", privateNote.id),
    1
  );
  assert.equal(
    count("SELECT COUNT(*) as count FROM notes_fts WHERE notes_fts MATCH 'groundhog'"),
    1
  );

  const refused = db.purgeSpace(privateId);
  assert.equal(refused.success, false);
  assert.equal(count("SELECT COUNT(*) as count FROM spaces WHERE id = ?", privateId), 1);
});

test("purgeSpace retires team-note chats and preserves chats for relocated drafts", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Secret" }).space;
  const folder = db.createFolder("Vault", team.id).folder;

  const clean = db.saveNote("Team plan", "server copy", "personal", null, null, folder.id).note;
  db.markNoteSynced(clean.id, "cloud-note-1");
  const localChat = db.createAgentConversation("Local team chat", clean.id);
  db.addAgentMessage(localChat.id, "user", "local classified chat");
  const syncedChat = db.createAgentConversation("Synced team chat", clean.id);
  db.markConversationSynced(syncedChat.id, "cloud-conversation-1");
  db.addAgentMessage(syncedChat.id, "assistant", "synced classified chat");

  const draft = db.saveNote("Draft", "unpushed work", "personal", null, null, folder.id).note;
  // Exercise defensive normalization for a legacy note chat that also carries
  // redundant team-container scope.
  const draftChat = db.createAgentConversation("Draft chat", draft.id, team.id, folder.id);
  db.addAgentMessage(draftChat.id, "user", "keep with my draft");

  const privateNote = db.saveNote("Mine", "personal").note;
  const privateChat = db.createAgentConversation("Private chat", privateNote.id);
  db.addAgentMessage(privateChat.id, "user", "keep private");

  db.markFolderSynced(folder.id, "cloud-folder-revoked-during-delete");
  assert.equal(db.deleteFolder(folder.id).success, true);
  assert.equal(db.purgeSpace(team.id).success, true);

  const count = (sql, ...args) => db.db.prepare(sql).get(...args).count;
  assert.equal(
    count("SELECT COUNT(*) AS count FROM agent_conversations WHERE id = ?", localChat.id),
    0,
    "a never-synced team-note chat has no cloud row to retire"
  );
  assert.equal(
    count("SELECT COUNT(*) AS count FROM agent_messages WHERE conversation_id = ?", localChat.id),
    0
  );

  const tombstone = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(syncedChat.id);
  assert.ok(tombstone.deleted_at, "a synced team-note chat leaves a cloud delete tombstone");
  assert.equal(tombstone.sync_status, "pending");
  assert.equal(
    count("SELECT COUNT(*) AS count FROM agent_messages WHERE conversation_id = ?", syncedChat.id),
    0,
    "team chat content is removed even while its cloud delete is pending"
  );
  assert.deepEqual(db.getConversationsForNote(clean.id), []);
  assert.ok(!db.getAgentConversations().some((conversation) => conversation.id === syncedChat.id));

  const relocatedDraft = db.getNote(draft.id);
  assert.equal(relocatedDraft.space_id, privateId);
  assert.equal(relocatedDraft.folder_id, null);
  const keptDraftChat = db.getAgentConversation(draftChat.id);
  assert.equal(keptDraftChat.note_id, draft.id);
  assert.equal(keptDraftChat.space_id, null);
  assert.equal(keptDraftChat.folder_id, null);
  assert.equal(keptDraftChat.deleted_at, null);
  assert.equal(keptDraftChat.messages.length, 1);

  assert.equal(db.getAgentConversation(privateChat.id).messages.length, 1);
});

test("purgeSpace destructive mode removes dirty team notes and chats without relocation", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Old account" }).space;
  const folder = db.createFolder("Secrets", team.id).folder;

  const dirty = db.saveNote(
    "Pending team edit",
    "old-account content",
    "personal",
    null,
    null,
    folder.id
  ).note;
  db.markNoteSynced(
    dirty.id,
    "cloud-dirty-account-note",
    "2026-07-29T10:00:00.000Z",
    "old-account-user"
  );
  db.updateNote(dirty.id, { content: "old-account content edited offline" });
  assert.equal(db.getNote(dirty.id).sync_status, "pending");

  const noteChat = db.createAgentConversation("Old account note chat", dirty.id);
  db.markConversationSynced(noteChat.id, "cloud-old-account-note-chat");
  db.addAgentMessage(noteChat.id, "user", "old-account private message");
  const containerChat = db.createAgentConversation(
    "Old account folder chat",
    null,
    team.id,
    folder.id
  );
  db.markConversationSynced(containerChat.id, "cloud-old-account-folder-chat");
  db.addAgentMessage(containerChat.id, "assistant", "old-account scoped response");
  db.markFolderSynced(folder.id, "cloud-old-account-folder");
  assert.equal(db.deleteFolder(folder.id).success, true);
  assert.ok(
    db.db
      .prepare(
        "SELECT 1 FROM optimistic_folder_delete_rows WHERE folder_id = ? AND entity_type = 'folder'"
      )
      .get(folder.id),
    "fixture includes an unresolved optimistic folder delete"
  );

  const privateNote = db.saveNote("Device note", "keep local device content").note;
  const privateChat = db.createAgentConversation("Device chat", privateNote.id);
  db.addAgentMessage(privateChat.id, "user", "keep this message");

  const result = db.purgeSpace(team.id, { mode: "destructive" });
  assert.equal(result.success, true);
  assert.deepEqual(result.noteIds, [dirty.id]);
  assert.equal(result.relocatedCount, 0);
  assert.deepEqual(result.relocatedNotes, []);

  const count = (sql, ...args) => db.db.prepare(sql).get(...args).count;
  assert.equal(count("SELECT COUNT(*) AS count FROM notes WHERE id = ?", dirty.id), 0);
  assert.equal(
    count("SELECT COUNT(*) AS count FROM notes WHERE space_id = ?", privateId),
    1,
    "a dirty team note must not fork into Personal during an account transition"
  );
  for (const conversation of [noteChat, containerChat]) {
    assert.equal(
      count("SELECT COUNT(*) AS count FROM agent_conversations WHERE id = ?", conversation.id),
      0,
      "even a synced chat must be hard-deleted rather than left as a cloud-delete tombstone"
    );
    assert.equal(
      count(
        "SELECT COUNT(*) AS count FROM agent_messages WHERE conversation_id = ?",
        conversation.id
      ),
      0
    );
  }
  assert.equal(db.getAgentConversation(privateChat.id).messages.length, 1);
  assert.equal(
    count(
      "SELECT COUNT(*) AS count FROM optimistic_folder_delete_rows WHERE folder_id = ?",
      folder.id
    ),
    0,
    "account-destructive purge clears rollback metadata"
  );

  // A late editor flush is UPDATE-only. Once destructive purge commits, it
  // cannot recreate the deleted note under Personal or any other space.
  const lateSave = db.updateNote(dirty.id, {
    title: "Late old-account save",
    content: "must not reappear",
  });
  assert.equal(lateSave.note, undefined);
  assert.equal(count("SELECT COUNT(*) AS count FROM notes WHERE id = ?", dirty.id), 0);
  assert.equal(count("SELECT COUNT(*) AS count FROM notes WHERE space_id = ?", privateId), 1);
});

test("saveNote resolves default folders within the target space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Ops" }).space;
  db.db
    .prepare(
      "INSERT INTO folders (name, is_default, sort_order, space_id, client_folder_id) VALUES ('Meetings', 1, 0, ?, 'team-meetings')"
    )
    .run(team.id);

  const privateMeetingsFolder = db.getMeetingsFolder();
  const teamMeetingsFolder = db.getMeetingsFolder(team.id);
  assert.ok(privateMeetingsFolder);
  assert.ok(teamMeetingsFolder);
  assert.notEqual(teamMeetingsFolder.id, privateMeetingsFolder.id);

  const privateMeeting = db.saveNote("Standup", "notes", "meeting").note;
  assert.equal(privateMeeting.folder_id, privateMeetingsFolder.id);
  assert.equal(privateMeeting.space_id, privateId);

  const teamMeeting = db.saveNote("Sync", "notes", "meeting", null, null, null, team.id).note;
  assert.equal(teamMeeting.folder_id, teamMeetingsFolder.id);
  assert.equal(teamMeeting.space_id, team.id);

  // No matching default folder in the team space → note keeps the space, no folder.
  const teamDoc = db.saveNote("Doc", "body", "personal", null, null, null, team.id).note;
  assert.equal(teamDoc.folder_id, null);
  assert.equal(teamDoc.space_id, team.id);
});

test("moveFolderToSpace moves the folder and its live notes in one transaction", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const folder = db.createFolder("Campaigns").folder;
  const filed = db.saveNote("Plan", "body", "personal", null, null, folder.id).note;
  const loose = db.saveNote("Loose", "body").note;

  const moved = db.moveFolderToSpace(folder.id, team.id);
  assert.ok(moved.success);
  assert.equal(moved.folder.space_id, team.id);
  assert.equal(moved.folder.sync_status, "pending");
  assert.deepEqual(
    moved.notes.map((n) => n.id),
    [filed.id]
  );

  const movedNote = db.getNote(filed.id);
  assert.equal(movedNote.space_id, team.id);
  assert.equal(movedNote.folder_id, folder.id, "notes keep their folder link");
  assert.equal(movedNote.sync_status, "pending");
  assert.equal(db.getNote(loose.id).space_id, privateId, "notes outside the folder stay put");

  const duplicate = db.createFolder("Campaigns").folder;
  assert.equal(
    db.moveFolderToSpace(duplicate.id, team.id).success,
    false,
    "a same-named folder in the target space blocks the move"
  );

  const meetings = db.getMeetingsFolder();
  assert.equal(db.moveFolderToSpace(meetings.id, team.id).success, false);
});

test("getNotes with spaceId and no folderId lists only the space's root notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Ops" }).space;
  const folder = db.createFolder("Docs", team.id).folder;
  const rootNote = db.saveNote("Root", "body", "personal", null, null, null, team.id).note;
  db.saveNote("Filed", "body", "personal", null, null, folder.id);

  const rootNotes = db.getNotes(null, 50, null, team.id);
  assert.deepEqual(
    rootNotes.map((n) => n.id),
    [rootNote.id]
  );

  const folderNotes = db.getNotes(null, 50, folder.id);
  assert.equal(folderNotes.length, 1);
  assert.equal(folderNotes[0].title, "Filed");
});

test("pending queues split by space kind", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Sales" }).space;
  const privateFolder = db.createFolder("Ideas").folder;
  const teamFolder = db.createFolder("Pipeline", team.id).folder;
  const privateNote = db.saveNote("Mine", "body").note;
  const teamNote = db.saveNote("Ours", "body", "personal", null, null, null, team.id).note;

  assert.deepEqual(
    db.getPendingNotes("team").map((n) => n.id),
    [teamNote.id]
  );
  assert.ok(db.getPendingNotes("private").some((n) => n.id === privateNote.id));
  assert.ok(!db.getPendingNotes("private").some((n) => n.id === teamNote.id));
  assert.equal(
    db.getPendingNotes().length,
    db.getPendingNotes("private").length + db.getPendingNotes("team").length
  );

  assert.deepEqual(
    db.getPendingFolders("team").map((f) => f.id),
    [teamFolder.id]
  );
  assert.ok(db.getPendingFolders("private").some((f) => f.id === privateFolder.id));
  assert.equal(
    db.getPendingFolders().length,
    db.getPendingFolders("private").length + db.getPendingFolders("team").length
  );
});

test("space-root notes keep folder_id NULL across relaunches", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Team" }).space;
  const teamRoot = db.saveNote("Team root", "body", "personal", null, null, null, team.id).note;
  assert.equal(teamRoot.folder_id, null);
  const privateRoot = db.saveNote("Mine", "body").note;
  db.updateNote(privateRoot.id, { folder_id: null, space_id: privateId });
  db.db
    .prepare("UPDATE notes SET sync_status = 'synced' WHERE id IN (?, ?)")
    .run(teamRoot.id, privateRoot.id);
  const snapshot = db.db
    .prepare(
      "SELECT id, folder_id, space_id, sync_status, updated_at FROM notes WHERE id IN (?, ?) ORDER BY id"
    )
    .all(teamRoot.id, privateRoot.id);
  db.db.close();

  const db2 = new DatabaseManager();
  const relaunched = db2.db
    .prepare(
      "SELECT id, folder_id, space_id, sync_status, updated_at FROM notes WHERE id IN (?, ?) ORDER BY id"
    )
    .all(teamRoot.id, privateRoot.id);
  assert.deepEqual(
    relaunched,
    snapshot,
    "relaunch must not backfill space-root notes into a folder"
  );
  for (const note of relaunched) {
    assert.equal(note.folder_id, null);
  }
});

test("hard deletes clean speaker rows", (t) => {
  const db = createDb(t);
  if (!db) return;
  const seedSpeakerRows = (noteId) => {
    db.db
      .prepare(
        "INSERT INTO speaker_mappings (note_id, speaker_id, display_name) VALUES (?, 'spk_0', 'Alice')"
      )
      .run(noteId);
    db.db
      .prepare(
        "INSERT INTO note_speaker_embeddings (note_id, speaker_id, embedding) VALUES (?, 'spk_0', ?)"
      )
      .run(noteId, Buffer.from(new Float32Array([0.1, 0.2]).buffer));
  };
  const residue = (noteId) =>
    db.db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM speaker_mappings WHERE note_id = ?) + (SELECT COUNT(*) FROM note_speaker_embeddings WHERE note_id = ?) as count"
      )
      .get(noteId, noteId).count;

  const solo = db.saveNote("Solo", "body").note;
  seedSpeakerRows(solo.id);
  assert.ok(db.hardDeleteNote(solo.id).success);
  assert.equal(residue(solo.id), 0);

  const hardFolder = db.createFolder("Hard").folder;
  const hardNote = db.saveNote("Filed", "body", "personal", null, null, hardFolder.id).note;
  seedSpeakerRows(hardNote.id);
  assert.ok(db.hardDeleteFolder(hardFolder.id).success);
  assert.equal(residue(hardNote.id), 0);

  const softFolder = db.createFolder("Soft").folder;
  const softNote = db.saveNote("Filed too", "body", "personal", null, null, softFolder.id).note;
  seedSpeakerRows(softNote.id);
  assert.ok(db.deleteFolder(softFolder.id).success);
  assert.equal(residue(softNote.id), 0);
});

test("upsertFolderFromCloud converges on a same-space name collision", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Shared" }).space;
  const local = db.createFolder("Projects", team.id).folder;

  const cloud = {
    client_folder_id: "cf-remote",
    id: "cloud-folder-1",
    name: "Projects",
    sort_order: 7,
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-02T00:00:00.000Z",
  };
  const converged = db.upsertFolderFromCloud(cloud, team.id);
  assert.equal(converged.id, local.id, "must adopt the existing live folder, not insert");
  assert.equal(converged.client_folder_id, "cf-remote");
  assert.equal(converged.cloud_id, "cloud-folder-1");
  assert.equal(converged.sort_order, 7);
  assert.equal(converged.name, "Projects");
  assert.equal(converged.sync_status, "synced");
  assert.equal(db.getFolders(team.id).filter((f) => f.name === "Projects").length, 1);

  // DO UPDATE branch: the cloud folder is renamed to a name held by another
  // live local folder in the same space — the holder adopts the identity and
  // the stale tracker is forked instead of wedging the pull.
  const other = db.createFolder("Roadmap", team.id).folder;
  const renamed = db.upsertFolderFromCloud(
    { ...cloud, name: "Roadmap", updated_at: "2026-07-03T00:00:00.000Z" },
    team.id
  );
  assert.equal(renamed.id, other.id);
  assert.equal(renamed.client_folder_id, "cf-remote");
  assert.equal(renamed.cloud_id, "cloud-folder-1");
  const forked = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(local.id);
  assert.notEqual(forked.client_folder_id, "cf-remote");
  assert.equal(forked.cloud_id, null);
  assert.equal(forked.sync_status, "pending");
});

test("upsertFolderFromCloud un-nests a folder the pull moves to another space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const parent = db.createFolder("Client A", team.id).folder;
  const child = db.createFolder("Q1", team.id, parent.id).folder;
  db.markFolderSynced(child.id, "cloud-q1");

  const moved = db.upsertFolderFromCloud(
    {
      client_folder_id: child.client_folder_id,
      id: "cloud-q1",
      name: "Q1",
      sort_order: 1,
      created_at: "2026-07-01T00:00:00.000Z",
      updated_at: "2026-07-02T00:00:00.000Z",
    },
    privateId
  );
  assert.equal(moved.space_id, privateId);
  assert.equal(moved.parent_folder_id, null);
  assert.deepEqual(db.deleteFolder(parent.id).folderIds, [parent.id]);
});

test("upsertFolderFromCloud keeps a subfolder's parent when both moved to the same space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const parent = db.createFolder("Client A", team.id).folder;
  const child = db.createFolder("Q1", team.id, parent.id).folder;
  const stray = db.createFolder("Q2", team.id, parent.id).folder;
  const videos = db.createFolder("Videos", team.id, parent.id).folder;
  db.markFolderSynced(parent.id, "cloud-client-a");
  db.markFolderSynced(child.id, "cloud-q1");
  db.markFolderSynced(stray.id, "cloud-q2");
  db.markFolderSynced(videos.id, "cloud-videos");
  const pulled = (folder, name) => ({
    client_folder_id: folder.client_folder_id,
    id: `cloud-${name.toLowerCase().replace(" ", "-")}`,
    name,
    sort_order: 1,
    parent_folder_id: "cloud-client-a",
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-02T00:00:00.000Z",
  });

  // The parent hasn't moved yet: the child can't keep it across spaces.
  const early = db.upsertFolderFromCloud(pulled(stray, "Q2"), privateId);
  assert.equal(early.space_id, privateId);
  assert.equal(early.parent_folder_id, null);

  db.upsertFolderFromCloud(
    { ...pulled(parent, "Client A"), parent_folder_id: null, id: "cloud-client-a" },
    privateId
  );
  const moved = db.upsertFolderFromCloud(pulled(child, "Q1"), privateId);
  assert.equal(moved.space_id, privateId);
  assert.equal(moved.parent_folder_id, parent.id, "it moved with its parent");
  assert.equal(
    db.upsertFolderFromCloud(pulled(videos, "Videos"), privateId).parent_folder_id,
    null,
    "a default's name stays top-level in Private"
  );
});

test("upsertFolderFromCloud never takes over a namesake that is another cloud folder", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", W1_ACTIVE);
  db.bindDefaultPrivateSpace("w1");
  const home = db.getDefaultPrivateSpaceId();
  const placed = db.upsertFolderFromCloud(
    {
      id: "cloud-placed",
      client_folder_id: "cf-placed",
      name: "Projects",
      sort_order: 1,
      private_workspace_id: "w1",
      created_at: "2026-11-01T00:00:00.000Z",
      updated_at: "2026-11-01T00:00:00.000Z",
    },
    home
  );
  const note = db.saveNote("Filed", "body", "personal", null, null, placed.id, home).note;
  // Backed up before placement, beside it on the server.
  const legacy = db.upsertFolderFromCloud(
    {
      id: "cloud-legacy",
      client_folder_id: "cf-legacy",
      name: "Projects",
      sort_order: 2,
      private_workspace_id: null,
      created_at: "2026-11-02T00:00:00.000Z",
      updated_at: "2026-11-02T00:00:00.000Z",
    },
    null
  );
  assert.notEqual(legacy.id, placed.id);
  assert.equal(legacy.cloud_id, "cloud-legacy");
  assert.equal(legacy.name, "Projects (2)");
  assert.deepEqual(
    { cloud_id: folderRow(db.db, placed.id).cloud_id, name: folderRow(db.db, placed.id).name },
    { cloud_id: "cloud-placed", name: "Projects" }
  );
  assert.equal(db.getNote(note.id).folder_id, placed.id);

  // Pulled again, it keeps the name it has here.
  const again = db.upsertFolderFromCloud(
    {
      id: "cloud-legacy",
      client_folder_id: "cf-legacy",
      name: "Projects",
      sort_order: 3,
      private_workspace_id: null,
      created_at: "2026-11-02T00:00:00.000Z",
      updated_at: "2026-11-03T00:00:00.000Z",
    },
    null
  );
  assert.equal(again.id, legacy.id);
  assert.equal(again.name, "Projects (2)");
  assert.equal(folderRow(db.db, placed.id).cloud_id, "cloud-placed");
});

test("pending vector purges persist across relaunches until cleared", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.addPendingVectorPurge(42);
  db.addPendingVectorPurge(42);
  db.addPendingVectorPurge(7);
  assert.deepEqual(
    db
      .getPendingVectorPurges()
      .map((row) => row.space_id)
      .sort((a, b) => a - b),
    [7, 42]
  );
  db.db.close();

  const db2 = new DatabaseManager();
  assert.equal(db2.getPendingVectorPurges().length, 2, "queue must survive a relaunch");
  db2.clearPendingVectorPurge(42);
  assert.deepEqual(
    db2.getPendingVectorPurges().map((row) => row.space_id),
    [7]
  );
});

test("setSpaceSyncStatus flips a space's sync_status", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Docs" }).space;

  const settled = db.setSpaceSyncStatus(team.id, "synced");
  assert.ok(settled.success);
  assert.equal(settled.space.id, team.id);
  assert.equal(settled.space.sync_status, "synced");
  assert.equal(db.getSpaces().find((s) => s.id === team.id).sync_status, "synced");

  assert.ok(db.setSpaceSyncStatus(team.id, "pending").success);
  assert.equal(db.getSpaces().find((s) => s.id === team.id).sync_status, "pending");

  assert.equal(db.setSpaceSyncStatus(99999, "synced").success, false);
});

// D31: a team row the cloud already holds never becomes private by a move. Copy to Private
// makes a private copy instead.
test("a synced team note moved to private is refused", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const privateFolder = db.createFolder("Ideas", privateId).folder;
  const team = createTestTeamSpace(db, { name: "Sales" }).space;
  const note = db.saveNote("Comp review", "body", "personal", null, null, null, team.id).note;
  db.markNoteSynced(note.id, "cloud-note-1");
  const before = db.getNote(note.id);

  const bySpace = db.updateNote(note.id, { space_id: privateId, folder_id: null });
  assert.equal(bySpace.success, false);
  assert.equal(bySpace.code, "team_row_synced");
  // A private folder takes the note to its space (D2): refused the same way.
  const byFolder = db.updateNote(note.id, { folder_id: privateFolder.id });
  assert.equal(byFolder.success, false);
  assert.equal(byFolder.code, "team_row_synced");

  assert.deepEqual(db.getNote(note.id), before, "nothing about the note changed");
  assert.ok(!db.getPendingNotes("team").some((n) => n.id === note.id));
});

test("an unsynced team note still moves to private", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Sales" }).space;
  const local = db.saveNote("Local", "body", "personal", null, null, null, team.id).note;

  const moved = db.updateNote(local.id, { space_id: privateId, folder_id: null });
  assert.equal(moved.success, true);
  assert.equal(moved.note.space_id, privateId);
  assert.equal(moved.note.left_team, 0, "no server copy to retract");
  assert.ok(!db.getPendingNotes("team").some((n) => n.id === local.id));
});

test("a fork of a synced team note still lands in private", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Sales" }).space;
  const note = db.saveNote("Stub", "body", "personal", null, null, null, team.id).note;
  db.markNoteSynced(note.id, "cloud-note-2");

  // A fork drops the cloud link in the same write, so the row leaves no cloud identity behind.
  const forked = db.updateNote(note.id, {
    space_id: privateId,
    folder_id: null,
    client_note_id: "forked-client-id",
    cloud_id: null,
  });
  assert.equal(forked.success, true);
  assert.equal(forked.note.space_id, privateId);
  assert.equal(forked.note.cloud_id, null);
  assert.equal(forked.note.left_team, 0);
});

test("a synced team folder, or one holding a synced note, moved to private is refused", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const folderRow = (id) => db.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);

  const synced = db.createFolder("Campaigns", team.id).folder;
  db.markFolderSynced(synced.id, "cloud-folder-1");
  const syncedBefore = folderRow(synced.id);
  const refused = db.moveFolderToSpace(synced.id, privateId);
  assert.equal(refused.success, false);
  assert.equal(refused.code, "team_row_synced");
  assert.deepEqual(folderRow(synced.id), syncedBefore);

  // A folder the cloud doesn't hold yet, but one of its notes it does.
  const holding = db.createFolder("Launch", team.id).folder;
  const cloudNote = db.saveNote("Plan", "body", "personal", null, null, holding.id).note;
  db.markNoteSynced(cloudNote.id, "cloud-note-1");
  const localNote = db.saveNote("Draft", "body", "personal", null, null, holding.id).note;
  const holdingRefused = db.moveFolderToSpace(holding.id, privateId);
  assert.equal(holdingRefused.success, false);
  assert.equal(holdingRefused.code, "team_row_synced");
  assert.equal(folderRow(holding.id).space_id, team.id);
  assert.equal(db.getNote(cloudNote.id).space_id, team.id);
  assert.equal(db.getNote(localNote.id).space_id, team.id);

  // Nothing of it in the cloud yet: the folder and its notes move.
  const local = db.createFolder("Drafts", team.id).folder;
  const draft = db.saveNote("Sketch", "body", "personal", null, null, local.id).note;
  assert.ok(db.moveFolderToSpace(local.id, privateId).success);
  assert.equal(folderRow(local.id).space_id, privateId);
  assert.equal(folderRow(local.id).left_team, 0);
  assert.equal(db.getNote(draft.id).space_id, privateId);
  assert.ok(!db.getPendingFolders("team").some((f) => f.id === local.id));
});

// A move must update the existing Backup row instead of leaving a second personal copy.
function giveBackupCloudCopy(db, noteId, cloudId) {
  db.markNoteSynced(noteId, cloudId, "2026-06-01T10:00:00.000Z", "test-account");
  db.db
    .prepare(
      "UPDATE notes SET cloud_revision = 4, updated_by_user_id = 'test-account', cloud_create_attempted = 1, cloud_create_pending = 'pending-key', cloud_create_rejected = 1 WHERE id = ?"
    )
    .run(noteId);
  return db.getNote(noteId);
}

function assertPreservedCloudIdentity(note, before) {
  for (const key of [
    "client_note_id",
    "cloud_id",
    "cloud_updated_at",
    "cloud_revision",
    "owner_user_id",
    "updated_by_user_id",
    "cloud_create_rejected",
    "cloud_create_pending",
    "cloud_create_attempted",
  ]) {
    assert.equal(note[key], before[key], `${key} survives the move`);
  }
  assert.equal(note.sync_status, "pending");
}

test("a private note keeps its Backup cloud identity when moving into a teamspace", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const teamFolder = db.createFolder("Specs", team.id).folder;

  const bySpace = db.saveNote("Plan", "body", "personal", null, null, null, privateId).note;
  const bySpaceBefore = giveBackupCloudCopy(db, bySpace.id, "backup-cloud-1");
  const moved = db.updateNote(bySpace.id, { space_id: team.id, folder_id: null });
  assert.equal(moved.success, true);
  assert.equal(moved.note.space_id, team.id);
  assertPreservedCloudIdentity(moved.note, bySpaceBefore);

  // A teamspace folder takes the note to its space (D2): the same.
  const byFolder = db.saveNote("Notes", "body", "personal", null, null, null, privateId).note;
  const byFolderBefore = giveBackupCloudCopy(db, byFolder.id, "backup-cloud-2");
  const filed = db.updateNote(byFolder.id, { folder_id: teamFolder.id });
  assert.equal(filed.note.space_id, team.id);
  assertPreservedCloudIdentity(filed.note, byFolderBefore);

  const pending = db.getPendingNotes("team").map((n) => n.id);
  assert.ok(pending.includes(bySpace.id) && pending.includes(byFolder.id));
});

// A create whose answer never came may have left the key on the server too.
test("a private note whose create may have reached the server keeps its key into a teamspace", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const note = db.saveNote("Plan", "body", "personal", null, null, null, privateId).note;
  db.db.prepare("UPDATE notes SET cloud_create_attempted = 1 WHERE id = ?").run(note.id);
  note.cloud_create_attempted = 1;

  const moved = db.updateNote(note.id, { space_id: team.id, folder_id: null });
  assertPreservedCloudIdentity(moved.note, note);
});

// Keeping the key also preserves create idempotency for notes not yet uploaded.
test("a private note not yet uploaded keeps its key into a teamspace", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const note = db.saveNote("Plan", "body", "personal", null, null, null, privateId).note;

  const moved = db.updateNote(note.id, { space_id: team.id, folder_id: null });
  assert.equal(moved.note.space_id, team.id);
  assertPreservedCloudIdentity(moved.note, note);
});

test("a never-sent private note moved with its folder into a teamspace keeps its key", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const folder = db.createFolder("Imported calls", privateId).folder;
  const note = db.saveNote("Call", "body", "meeting", null, null, folder.id).note;

  assert.ok(db.moveFolderToSpace(folder.id, team.id).success);
  const moved = db.getNote(note.id);
  assert.equal(moved.space_id, team.id);
  assertPreservedCloudIdentity(moved, note);
  const folderRow = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(folderRow.client_folder_id, folder.client_folder_id, "the folder keeps its key");
});

test("a shared private note keeps its cloud id when it moves into a teamspace", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const note = db.saveNote("Shared", "body", "personal", null, null, null, privateId).note;
  db.markNoteSynced(note.id, "shared-cloud-1", "2026-06-01T10:00:00.000Z", "test-account");
  db.updateNoteShareState(note.id, { is_shared: 1 });

  const moved = db.updateNote(note.id, { space_id: team.id, folder_id: null });
  assert.equal(moved.success, true);
  // Its guests' row is the one that becomes the team's.
  assert.equal(moved.note.cloud_id, "shared-cloud-1");
  assert.equal(moved.note.client_note_id, note.client_note_id);
  assert.equal(moved.note.owner_user_id, "test-account");
});

test("confirmed tombstone recovery renews a team note without losing current edits or filing", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const folder = db.createFolder("Specs", team.id).folder;
  const note = db.saveNote("Plan", "Current content", "personal", null, null, folder.id).note;
  giveBackupCloudCopy(db, note.id, "deleted-backup");
  db.updateNote(note.id, { content: "Edited while the request was pending" });

  const result = db.renewNoteCloudIdentity(note.id, note.client_note_id, "deleted-backup", team.id);
  assert.equal(result.success, true);
  assert.notEqual(result.note.client_note_id, note.client_note_id);
  assert.equal(result.note.cloud_id, null);
  assert.equal(result.note.cloud_revision, null);
  assert.equal(result.note.cloud_create_pending, null);
  assert.equal(result.note.cloud_create_attempted, 0);
  assert.equal(result.note.content, "Edited while the request was pending");
  assert.equal(result.note.space_id, team.id);
  assert.equal(result.note.folder_id, folder.id);
  assert.equal(result.note.sync_status, "pending");
  assert.equal(
    db.renewNoteCloudIdentity(note.id, note.client_note_id, "deleted-backup", team.id).success,
    false
  );
});

test("tombstone recovery refuses deleted, private, foreign-account and changed-scope rows", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const note = db.saveNote("Plan", "body", "personal", null, null, null, team.id).note;
  assert.equal(
    db.renewNoteCloudIdentity(note.id, note.client_note_id, null, team.id + 1).success,
    false
  );
  const privateNote = db.saveNote("Private", "body").note;
  assert.equal(
    db.renewNoteCloudIdentity(
      privateNote.id,
      privateNote.client_note_id,
      null,
      privateNote.space_id
    ).success,
    false
  );
  db.db.prepare("UPDATE notes SET deleted_at = CURRENT_TIMESTAMP WHERE id = ?").run(note.id);
  assert.equal(
    db.renewNoteCloudIdentity(note.id, note.client_note_id, null, team.id).success,
    false
  );
  db.setActiveAccountId("another-account");
  assert.equal(
    db.renewNoteCloudIdentity(note.id, note.client_note_id, null, team.id).success,
    false
  );
  assert.equal(
    db.db.prepare("SELECT client_note_id FROM notes WHERE id = ?").get(note.id).client_note_id,
    note.client_note_id
  );
});

test("a private folder moved into a teamspace preserves its and its notes' Backup cloud identities", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const folder = db.createFolder("Research", privateId).folder;
  db.markFolderSynced(folder.id, "backup-folder-1");
  const leftover = db.saveNote("Leftover", "body", "personal", null, null, folder.id).note;
  const leftoverBefore = giveBackupCloudCopy(db, leftover.id, "backup-cloud-1");
  const shared = db.saveNote("Shared", "body", "personal", null, null, folder.id).note;
  db.markNoteSynced(shared.id, "shared-cloud-1", "2026-06-01T10:00:00.000Z", "test-account");
  db.updateNoteShareState(shared.id, { is_shared: 1 });

  const moved = db.moveFolderToSpace(folder.id, team.id);
  assert.equal(moved.success, true);

  const folderRow = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(folderRow.space_id, team.id);
  assert.equal(folderRow.client_folder_id, folder.client_folder_id);
  assert.equal(folderRow.cloud_id, "backup-folder-1");
  assert.equal(folderRow.sync_status, "pending");
  assertPreservedCloudIdentity(db.getNote(leftover.id), leftoverBefore);
  assert.equal(db.getNote(shared.id).cloud_id, "shared-cloud-1");
  assert.equal(db.getNote(shared.id).client_note_id, shared.client_note_id);
  assert.equal(db.getNote(shared.id).space_id, team.id);
});

test("markNoteSyncedIfUnchanged settles an exact identity and push snapshot", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Doc", "v1").note;
  db.markNoteSynced(note.id, "cloud-1", "2026-07-29T08:00:00.000Z", "owner-1");
  db.updateNote(note.id, { content: "v2" });
  const snapshot = db.getNote(note.id);

  const settled = db.markNoteSyncedIfUnchanged(
    note.id,
    snapshot,
    "cloud-1",
    "2026-07-29T09:00:00.000Z",
    "owner-1"
  );
  assert.equal(settled.outcome, "synced");
  assert.equal(settled.changes, 1);
  assert.equal(db.getNote(note.id).sync_status, "synced");
  assert.equal(db.getNote(note.id).cloud_id, "cloud-1");
  assert.equal(db.getNote(note.id).cloud_updated_at, "2026-07-29T09:00:00.000Z");
});

test("markNoteSyncedIfUnchanged keeps a same-second newer edit pending and advances its base", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Doc", "v1").note;
  db.markNoteSynced(note.id, "cloud-1", "2026-07-29T08:00:00.000Z", "owner-1");
  db.updateNote(note.id, { content: "v2" });
  const snapshot = db.getNote(note.id);

  // Do not touch updated_at: SQLite timestamps have second precision, so the
  // full pushed snapshot—not the timestamp—must detect this newer edit.
  db.db
    .prepare("UPDATE notes SET content = 'v3', sync_status = 'pending' WHERE id = ?")
    .run(note.id);
  const stale = db.markNoteSyncedIfUnchanged(
    note.id,
    snapshot,
    "cloud-1",
    "2026-07-29T09:00:00.000Z",
    "owner-2"
  );
  assert.equal(stale.outcome, "pending");
  assert.equal(stale.changes, 0);
  const current = db.getNote(note.id);
  assert.equal(current.content, "v3");
  assert.equal(current.sync_status, "pending", "the mid-flight edit must still push");
  assert.equal(current.cloud_id, "cloud-1");
  assert.equal(current.cloud_updated_at, "2026-07-29T09:00:00.000Z");
  assert.equal(current.owner_user_id, "owner-2");

  // Reverting the local content to the first request's bytes does not make a
  // late, older response safe to settle: the newer base proves PATCH 2 may be
  // what the server currently stores.
  db.db
    .prepare("UPDATE notes SET content = ?, sync_status = 'pending', updated_at = ? WHERE id = ?")
    .run(snapshot.content, snapshot.updated_at, note.id);
  const late = db.markNoteSyncedIfUnchanged(
    note.id,
    snapshot,
    "cloud-1",
    "2026-07-29T08:30:00.000Z",
    "owner-2"
  );
  assert.equal(late.outcome, "pending");
  assert.equal(db.getNote(note.id).sync_status, "pending");
  assert.equal(
    db.getNote(note.id).cloud_updated_at,
    "2026-07-29T09:00:00.000Z",
    "an out-of-order response must not regress the newer server base"
  );
});

test("markNoteSyncedIfUnchanged rejects a late PATCH response after an in-place identity fork", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Team draft", "v1").note;
  db.markNoteSynced(note.id, "team-cloud-id", "2026-07-29T08:00:00.000Z", "team-owner");
  db.updateNote(note.id, { content: "unpushed team edit" });
  const teamSnapshot = db.getNote(note.id);

  db.updateNote(note.id, {
    content: "Personal fork",
    client_note_id: "personal-fork-client-id",
    cloud_id: null,
    cloud_updated_at: null,
    owner_user_id: null,
    updated_by_user_id: null,
  });
  const forked = db.getNote(note.id);
  const rejected = db.markNoteSyncedIfUnchanged(
    note.id,
    teamSnapshot,
    "team-cloud-id",
    "2026-07-29T09:00:00.000Z",
    "team-owner"
  );

  assert.equal(rejected.outcome, "identity-changed");
  assert.equal(rejected.changes, 0);
  const afterResponse = db.getNote(note.id);
  assert.equal(afterResponse.client_note_id, forked.client_note_id);
  assert.equal(afterResponse.content, "Personal fork");
  assert.equal(afterResponse.cloud_id, null);
  assert.equal(afterResponse.cloud_updated_at, null);
  assert.equal(afterResponse.owner_user_id, null);
  assert.equal(afterResponse.sync_status, "pending");
});

test("acknowledgeNoteCreate settles only the exact create snapshot", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Doc", "v1").note;

  const settled = db.acknowledgeNoteCreate(
    note.id,
    note,
    "cloud-create-1",
    "2026-07-29T10:00:00.000Z",
    "owner-1"
  );
  assert.equal(settled.outcome, "synced");
  assert.deepEqual(
    {
      cloud_id: db.getNote(note.id).cloud_id,
      cloud_updated_at: db.getNote(note.id).cloud_updated_at,
      owner_user_id: db.getNote(note.id).owner_user_id,
      sync_status: db.getNote(note.id).sync_status,
    },
    {
      cloud_id: "cloud-create-1",
      cloud_updated_at: "2026-07-29T10:00:00.000Z",
      owner_user_id: "owner-1",
      sync_status: "synced",
    }
  );
  const ambiguous = db.acknowledgeNoteCreate(
    note.id,
    note,
    "different-cloud-id",
    "2026-07-29T10:01:00.000Z",
    "owner-1"
  );
  assert.equal(ambiguous.outcome, "unresolved");
  assert.equal(
    db.getNote(note.id).cloud_id,
    "cloud-create-1",
    "an ambiguous response must not replace or delete the adopted identity"
  );

  const racing = db.saveNote("Racing", "v1").note;
  // Keep updated_at identical to the request snapshot: the acknowledgement
  // must compare pushed fields too, because SQLite timestamps have only
  // second precision and two edits can otherwise look unchanged.
  db.db
    .prepare("UPDATE notes SET content = 'v2', sync_status = 'pending' WHERE id = ?")
    .run(racing.id);
  const pending = db.acknowledgeNoteCreate(
    racing.id,
    racing,
    "cloud-create-2",
    "2026-07-29T11:00:00.000Z",
    "owner-2"
  );
  const afterRace = db.getNote(racing.id);
  assert.equal(pending.outcome, "pending");
  assert.equal(afterRace.content, "v2");
  assert.equal(afterRace.cloud_id, "cloud-create-2", "the next PATCH must target the created row");
  assert.equal(afterRace.cloud_updated_at, "2026-07-29T11:00:00.000Z");
  assert.equal(afterRace.owner_user_id, "owner-2");
  assert.equal(afterRace.sync_status, "pending", "the intervening edit must still push");

  const partial = db.saveNote("Migration", "body").note;
  const partialAck = db.acknowledgeNoteCreate(
    partial.id,
    partial,
    "migration-cloud-id",
    "2026-07-29T11:30:00.000Z",
    null,
    { settleIfUnchanged: false }
  );
  const afterPartial = db.getNote(partial.id);
  assert.equal(partialAck.outcome, "pending");
  assert.equal(afterPartial.cloud_id, "migration-cloud-id");
  assert.equal(
    afterPartial.sync_status,
    "pending",
    "a partial migration create must still receive a full PATCH"
  );

  const recreated = db.saveNote("Fork", "local copy").note;
  db.markNoteSynced(recreated.id, "old-cloud-id", "2026-07-28T09:00:00.000Z", "old-owner");
  db.updateNote(recreated.id, {
    client_note_id: "forked-client-note-id",
    cloud_id: null,
    sync_status: "pending",
  });
  const forkSnapshot = db.getNote(recreated.id);
  assert.equal(forkSnapshot.cloud_updated_at, "2026-07-28T09:00:00.000Z");
  assert.equal(forkSnapshot.owner_user_id, "old-owner");

  const recreatedAck = db.acknowledgeNoteCreate(
    recreated.id,
    forkSnapshot,
    "new-cloud-id",
    null,
    null
  );
  const afterRecreate = db.getNote(recreated.id);
  assert.equal(recreatedAck.outcome, "synced");
  assert.equal(afterRecreate.cloud_id, "new-cloud-id");
  assert.equal(
    afterRecreate.cloud_updated_at,
    null,
    "a null create base must clear the old identity's revision"
  );
  assert.equal(
    afterRecreate.owner_user_id,
    null,
    "a null create owner must clear the old identity's owner"
  );
});

test("acknowledgeNoteCreate never mutates an identity forked by purgeSpace", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Create race" }).space;
  const note = db.saveNote("Draft", "team work", "personal", null, null, null, team.id).note;
  const originalClientNoteId = note.client_note_id;

  const purge = db.purgeSpace(team.id);
  assert.equal(purge.success, true);
  const forked = db.getNote(note.id);
  assert.notEqual(forked.client_note_id, originalClientNoteId);
  assert.equal(forked.space_id, db.getPrivateSpaceId());

  const ack = db.acknowledgeNoteCreate(
    note.id,
    note,
    "stale-team-cloud-id",
    "2026-07-29T12:00:00.000Z",
    "owner-3"
  );
  const afterAck = db.getNote(note.id);
  assert.equal(ack.outcome, "orphaned", "the caller may delete the stale cloud create");
  assert.equal(afterAck.client_note_id, forked.client_note_id);
  assert.equal(afterAck.cloud_id, null);
  assert.equal(afterAck.owner_user_id, null);
  assert.equal(afterAck.space_id, db.getPrivateSpaceId());
  assert.equal(afterAck.sync_status, "pending");
});

test("acknowledgeNoteCreate queues a team-to-Personal move for scope retraction", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Move race" }).space;
  const note = db.saveNote("Draft", "team work", "personal", null, null, null, team.id).note;

  db.updateNote(note.id, { space_id: db.getPrivateSpaceId(), folder_id: null });
  const ack = db.acknowledgeNoteCreate(
    note.id,
    note,
    "team-cloud-id",
    "2026-07-29T13:00:00.000Z",
    "owner-4"
  );
  const moved = db.getNote(note.id);
  assert.equal(ack.outcome, "pending");
  assert.equal(moved.cloud_id, "team-cloud-id");
  assert.equal(moved.left_team, 1);
  assert.ok(
    db.getPendingNotes("team").some((candidate) => candidate.id === note.id),
    "the retraction must push even when personal backup is disabled"
  );
});

test("cloud_updated_at follows the pull, edit, push, and conflict lifecycle", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const firstCloudRevision = "2026-07-20T10:00:00.000Z";
  const pushedCloudRevision = "2026-07-20T11:00:00.000Z";
  const conflictCloudRevision = "2026-07-20T12:00:00.000Z";

  const pulled = db.upsertNoteFromCloud(
    {
      id: "cloud-lifecycle-1",
      client_note_id: "client-lifecycle-1",
      title: "Lifecycle",
      content: "cloud v1",
      created_at: firstCloudRevision,
      updated_at: firstCloudRevision,
    },
    null,
    privateId
  );
  assert.equal(pulled.cloud_updated_at, firstCloudRevision, "pull establishes the PATCH base");

  db.updateNote(pulled.id, { content: "local v2" });
  const pushSnapshot = db.getNote(pulled.id);
  assert.equal(pushSnapshot.sync_status, "pending");
  assert.equal(
    pushSnapshot.cloud_updated_at,
    firstCloudRevision,
    "local edits preserve the last observed server revision"
  );

  const settled = db.markNoteSyncedIfUnchanged(
    pulled.id,
    pushSnapshot,
    pulled.cloud_id,
    pushedCloudRevision
  );
  assert.equal(settled.changes, 1);
  assert.equal(db.getNote(pulled.id).sync_status, "synced");
  assert.equal(db.getNote(pulled.id).cloud_updated_at, pushedCloudRevision);

  db.updateNote(pulled.id, { content: "local v3" });
  const racingSnapshot = db.getNote(pulled.id);
  db.db
    .prepare(
      "UPDATE notes SET content = 'local v4', sync_status = 'pending', updated_at = datetime('now', '+1 hour') WHERE id = ?"
    )
    .run(pulled.id);
  const raced = db.markNoteSyncedIfUnchanged(
    pulled.id,
    racingSnapshot,
    pulled.cloud_id,
    conflictCloudRevision
  );
  assert.equal(raced.changes, 0);
  assert.equal(db.getNote(pulled.id).sync_status, "pending");
  assert.equal(
    db.getNote(pulled.id).cloud_updated_at,
    conflictCloudRevision,
    "a delivered PATCH advances the base even when a newer local edit stays pending"
  );

  db.setNoteCloudBase(pulled.id, "2026-07-20T13:00:00.000Z");
  assert.equal(db.getNote(pulled.id).sync_status, "pending");
  assert.equal(db.getNote(pulled.id).cloud_updated_at, "2026-07-20T13:00:00.000Z");

  db.markNoteSynced(pulled.id, "forked-cloud-id", null);
  assert.equal(
    db.getNote(pulled.id).cloud_updated_at,
    null,
    "a fork recreated under a new cloud id cannot retain the old row's base"
  );
});

test("markFolderSyncedIfUnchanged compares the full pushed folder snapshot", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Design").folder;
  const readFolder = () => db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  db.markFolderSynced(folder.id, "cloud-folder-1");
  db.renameFolder(folder.id, "Design queued");
  const exactSnapshot = readFolder();

  const settled = db.markFolderSyncedIfUnchanged(folder.id, exactSnapshot, "cloud-folder-1");
  assert.equal(settled.outcome, "synced");
  assert.equal(settled.changes, 1);
  assert.equal(readFolder().sync_status, "synced");
  assert.equal(readFolder().cloud_id, "cloud-folder-1");

  db.renameFolder(folder.id, "Design v2");
  const racingSnapshot = readFolder();
  // Simulate a second rename landing in the same SQLite timestamp tick while
  // the PATCH is in flight. Timestamp-only guards cannot distinguish this.
  db.db
    .prepare("UPDATE folders SET name = 'Design v3', sync_status = 'pending' WHERE id = ?")
    .run(folder.id);
  assert.equal(readFolder().updated_at, racingSnapshot.updated_at);
  const stale = db.markFolderSyncedIfUnchanged(folder.id, racingSnapshot, "cloud-folder-1");
  assert.equal(stale.outcome, "pending");
  assert.equal(stale.changes, 0);
  assert.equal(readFolder().sync_status, "pending", "the mid-flight rename must still push");
  assert.equal(readFolder().name, "Design v3");
});

test("folder PATCH acknowledgement never mutates an in-place revocation fork", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Folder PATCH race" }).space;
  const folder = db.createFolder("Team designs", team.id).folder;
  db.markFolderSynced(folder.id, "old-cloud-folder");
  db.renameFolder(folder.id, "Team designs queued");
  const snapshot = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);

  const relocation = db.relocateRevokedFolder(folder.id, privateId, true);
  assert.equal(relocation.success, true);
  const forked = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.notEqual(forked.client_folder_id, snapshot.client_folder_id);
  assert.equal(forked.cloud_id, null);

  const ack = db.markFolderSyncedIfUnchanged(folder.id, snapshot, "old-cloud-folder");
  const afterAck = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(ack.outcome, "identity-changed");
  assert.equal(ack.changes, 0);
  assert.deepEqual(afterAck, forked);

  const adoptAck = db.acknowledgeFolderCreate(
    folder.id,
    snapshot,
    snapshot.cloud_id,
    "canonical-old-client-folder",
    "old-cloud-folder",
    "2026-07-29T13:30:00.000Z"
  );
  assert.equal(adoptAck.outcome, "identity-changed");
  assert.equal(adoptAck.changes, 0);
  assert.deepEqual(
    db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id),
    forked,
    "a late pull-side identity adoption must not overwrite the fork either"
  );
});

test("acknowledgeFolderCreate settles an exact snapshot and adopts collision identity", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Collision candidate").folder;
  const snapshot = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  const cloudUpdatedAt = "2026-07-29T14:00:00.000Z";

  const ack = db.acknowledgeFolderCreate(
    folder.id,
    snapshot,
    snapshot.cloud_id,
    "cloud-winner-client-folder",
    "cloud-winner-folder",
    cloudUpdatedAt
  );
  const linked = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(ack.outcome, "synced");
  assert.equal(ack.changes, 1);
  assert.equal(linked.client_folder_id, "cloud-winner-client-folder");
  assert.equal(linked.cloud_id, "cloud-winner-folder");
  assert.equal(linked.sync_status, "synced");
  assert.equal(linked.updated_at, cloudUpdatedAt);
});

test("acknowledgeFolderCreate guards pull-side adoption with the pre-request cloud id", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Already linked").folder;
  db.markFolderSynced(folder.id, "cloud-linked-folder");
  db.renameFolder(folder.id, "Already linked queued");
  const snapshot = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);

  const ack = db.acknowledgeFolderCreate(
    folder.id,
    snapshot,
    snapshot.cloud_id,
    "canonical-linked-client-folder",
    "cloud-linked-folder",
    "2026-07-29T14:30:00.000Z"
  );
  const adopted = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(ack.outcome, "synced");
  assert.equal(ack.changes, 1);
  assert.equal(adopted.client_folder_id, "canonical-linked-client-folder");
  assert.equal(adopted.cloud_id, "cloud-linked-folder");
  assert.equal(adopted.sync_status, "synced");
});

test("acknowledgeFolderCreate adopts onto a newer same-identity edit without settling it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Roadmap").folder;
  const snapshot = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);

  db.db
    .prepare("UPDATE folders SET name = 'Roadmap v2', sync_status = 'pending' WHERE id = ?")
    .run(folder.id);
  const ack = db.acknowledgeFolderCreate(
    folder.id,
    snapshot,
    snapshot.cloud_id,
    folder.client_folder_id,
    "cloud-roadmap",
    "2026-07-29T15:00:00.000Z"
  );
  const linked = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(linked.updated_at, snapshot.updated_at, "the edit shares the request timestamp");
  assert.equal(ack.outcome, "pending");
  assert.equal(ack.changes, 1);
  assert.equal(linked.name, "Roadmap v2");
  assert.equal(linked.cloud_id, "cloud-roadmap");
  assert.equal(linked.sync_status, "pending");
});

test("acknowledgeFolderCreate queues a team-to-Personal move for scope retraction", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Folder move race" }).space;
  const folder = db.createFolder("Moving folder", team.id).folder;
  const snapshot = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);

  const move = db.moveFolderToSpace(folder.id, db.getPrivateSpaceId());
  assert.equal(move.success, true);
  const ack = db.acknowledgeFolderCreate(
    folder.id,
    snapshot,
    snapshot.cloud_id,
    folder.client_folder_id,
    "team-folder-created-in-flight",
    "2026-07-29T15:30:00.000Z"
  );
  const moved = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(ack.outcome, "pending");
  assert.equal(moved.cloud_id, "team-folder-created-in-flight");
  assert.equal(moved.left_team, 1);
  assert.ok(
    db.getPendingFolders("team").some((candidate) => candidate.id === folder.id),
    "the scope retraction must push even when personal backup is disabled"
  );
});

test("acknowledgeFolderCreate never reattaches a folder forked during the request", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Folder create race" }).space;
  const folder = db.createFolder("Fresh team folder", team.id).folder;
  const snapshot = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);

  const relocation = db.relocateRevokedFolder(folder.id, privateId, true);
  assert.equal(relocation.success, true);
  const forked = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.notEqual(forked.client_folder_id, snapshot.client_folder_id);

  const ack = db.acknowledgeFolderCreate(
    folder.id,
    snapshot,
    snapshot.cloud_id,
    snapshot.client_folder_id,
    "stale-team-cloud-folder",
    "2026-07-29T16:00:00.000Z"
  );
  const afterAck = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id);
  assert.equal(ack.outcome, "identity-changed");
  assert.equal(ack.changes, 0);
  assert.deepEqual(afterAck, forked);
  assert.equal(afterAck.cloud_id, null);
  assert.equal(afterAck.sync_status, "pending");
});

test("relocateRevokedFolder preserves dirty children and hard-deletes server-owned ones", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Ops" }).space;
  const folder = db.createFolder("Q3 calls", team.id).folder;
  db.markFolderSynced(folder.id, "cloud-folder-1");

  const clean = db.saveNote("Recap", "server copy", "personal", null, null, folder.id).note;
  db.markNoteSynced(clean.id, "cloud-note-1");
  const dirty = db.saveNote("Edits", "unpushed work", "personal", null, null, folder.id).note;
  db.markNoteSynced(dirty.id, "cloud-note-2", "2026-07-28T07:00:00.000Z", "revoked-folder-owner");
  db.updateNote(dirty.id, { content: "unpushed work v2" });
  db.updateNoteShareState(dirty.id, { is_shared: 1, share_token: "revoked-folder-token" });
  const draft = db.saveNote("Draft", "never synced", "personal", null, null, folder.id).note;
  const cleanChat = db.createAgentConversation("Clean note chat", clean.id);
  db.markConversationSynced(cleanChat.id, "cloud-conversation-1");
  db.addAgentMessage(cleanChat.id, "user", "revoked team content");
  const dirtyChat = db.createAgentConversation("Dirty note chat", dirty.id, team.id, folder.id);
  db.addAgentMessage(dirtyChat.id, "user", "keep this local edit");
  db.db
    .prepare(
      "INSERT INTO speaker_mappings (note_id, speaker_id, display_name) VALUES (?, 'spk_0', 'Alice')"
    )
    .run(clean.id);

  // Clean folder: the row is deleted, only dirty/never-synced children survive.
  const result = db.relocateRevokedFolder(folder.id, privateId, false);
  assert.ok(result.success);
  assert.equal(result.folder, null);
  assert.deepEqual(result.deletedNoteIds, [clean.id]);
  assert.deepEqual(
    result.relocatedNotes.map((n) => n.id).sort((a, b) => a - b),
    [dirty.id, draft.id]
  );
  assert.equal(db.getNote(clean.id), null);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) as count FROM speaker_mappings WHERE note_id = ?").get(clean.id)
      .count,
    0
  );
  assert.equal(db.db.prepare("SELECT * FROM folders WHERE id = ?").get(folder.id), undefined);
  for (const survivor of [db.getNote(dirty.id), db.getNote(draft.id)]) {
    assert.equal(survivor.space_id, privateId);
    assert.equal(survivor.folder_id, null);
    assert.equal(survivor.cloud_id, null);
    assert.equal(survivor.sync_status, "pending");
  }
  assert.notEqual(db.getNote(dirty.id).client_note_id, dirty.client_note_id, "identity forked");
  assert.equal(db.getNote(dirty.id).cloud_updated_at, null, "fork clears the old cloud base");
  assert.equal(db.getNote(dirty.id).owner_user_id, null, "fork clears the old owner");
  assert.equal(db.getNote(dirty.id).is_shared, 0, "forked note is private");
  assert.equal(db.getNote(dirty.id).share_token, null, "forked note drops its share token");
  const retiredChat = db.db
    .prepare("SELECT * FROM agent_conversations WHERE id = ?")
    .get(cleanChat.id);
  assert.ok(retiredChat.deleted_at, "the removed note's synced chat is retired");
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS count FROM agent_messages WHERE conversation_id = ?")
      .get(cleanChat.id).count,
    0,
    "revoked team chat content is removed"
  );
  assert.deepEqual(db.getConversationsForNote(clean.id), []);
  const relocatedChat = db.getAgentConversation(dirtyChat.id);
  assert.equal(relocatedChat.note_id, dirty.id);
  assert.equal(relocatedChat.space_id, null);
  assert.equal(relocatedChat.folder_id, null);
  assert.equal(relocatedChat.messages.length, 1, "the dirty note's chat follows its Personal fork");

  // Dirty folder: preserved in Personal with a forked identity, children keep
  // their folder link, and a name collision falls back to a suffixed rename.
  db.createFolder("Projects");
  const team2 = createTestTeamSpace(db, { name: "Design" }).space;
  const dirtyFolder = db.createFolder("Projects", team2.id).folder;
  db.markFolderSynced(dirtyFolder.id, "cloud-folder-2");
  db.renameFolder(dirtyFolder.id, "Projects");
  const child = db.saveNote("Spec", "body", "personal", null, null, dirtyFolder.id).note;

  const preserved = db.relocateRevokedFolder(dirtyFolder.id, privateId, true);
  assert.ok(preserved.success);
  assert.equal(preserved.folder.name, "Projects (2)");
  assert.equal(preserved.folder.space_id, privateId);
  assert.equal(preserved.folder.cloud_id, null);
  assert.equal(preserved.folder.sync_status, "pending");
  assert.notEqual(preserved.folder.client_folder_id, dirtyFolder.client_folder_id);
  const movedChild = db.getNote(child.id);
  assert.equal(movedChild.space_id, privateId);
  assert.equal(movedChild.folder_id, dirtyFolder.id, "children keep the preserved folder link");
  assert.equal(movedChild.cloud_id, null);
});

test("getFolderNoteCounts attributes space-root notes per space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Ops" }).space;
  const folder = db.createFolder("Docs", team.id).folder;
  db.saveNote("Filed", "body", "personal", null, null, folder.id);
  db.saveNote("Root A", "body", "personal", null, null, null, team.id);
  db.saveNote("Root B", "body", "personal", null, null, null, team.id);
  const tombstoned = db.saveNote("Gone", "body", "personal", null, null, null, team.id).note;
  db.markNoteSynced(tombstoned.id, "cloud-note-gone");
  db.deleteNote(tombstoned.id);

  const counts = db.getFolderNoteCounts();
  const folderRow = counts.find((c) => c.folder_id === folder.id);
  assert.equal(folderRow.space_id, team.id);
  assert.equal(folderRow.count, 1);

  const teamRootRow = counts.find((c) => c.folder_id === null && c.space_id === team.id);
  assert.equal(teamRootRow.count, 2, "space-root notes count per space, excluding tombstones");
  assert.ok(
    !counts.some((c) => c.folder_id === null && c.space_id === privateId),
    "no root row for spaces without root notes"
  );
});

test("folders rebuild succeeds on a legacy DB with notes referencing folders", (t) => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-spaces-db-"));
  let legacy;
  try {
    const BetterSqlite = require("better-sqlite3");
    legacy = new BetterSqlite(path.join(userDataDir, "transcriptions.db"));
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return;
    }
    throw error;
  }

  // Pre-migration shape: folders still carries the table-level UNIQUE(name)
  // and notes rows reference them. better-sqlite3 enables foreign_keys by
  // default, so the rebuild's DROP TABLE used to throw on exactly this DB.
  legacy.exec(`
    CREATE TABLE folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT 'Untitled Note',
      content TEXT NOT NULL DEFAULT '',
      note_type TEXT NOT NULL DEFAULT 'personal',
      source_file TEXT,
      audio_duration_seconds REAL,
      folder_id INTEGER REFERENCES folders(id),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    INSERT INTO folders (name, is_default, sort_order) VALUES ('Personal', 1, 0), ('Projects', 0, 1);
    INSERT INTO notes (title, content, folder_id) VALUES
      ('Legacy note one', 'body', 1),
      ('Legacy note two', 'body', 2),
      ('Legacy note three', 'body', 2);
  `);
  legacy.close();

  const db = new DatabaseManager();

  const foldersSql = db.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'folders'")
    .get().sql;
  assert.ok(!foldersSql.includes("UNIQUE"), "rebuild dropped the UNIQUE(name) constraint");
  assert.equal(
    db.db.pragma("foreign_keys", { simple: true }),
    1,
    "foreign key enforcement is restored after the rebuild"
  );

  const privateId = db.getPrivateSpaceId();
  const notes = db.db.prepare("SELECT title, folder_id, space_id FROM notes ORDER BY id").all();
  assert.equal(notes.length, 3, "all legacy notes survive the rebuild");
  assert.deepEqual(
    notes.map((n) => n.folder_id),
    [1, 2, 2],
    "notes keep their folder references"
  );
  assert.ok(
    notes.every((n) => n.space_id === privateId),
    "legacy notes are backfilled into the private space"
  );
  const folders = db.db.prepare("SELECT id, name, space_id FROM folders ORDER BY id").all();
  // init may seed additional defaults (e.g. "Videos"); the legacy folders
  // must survive with their ids intact.
  assert.deepEqual(
    folders.filter((f) => ["Personal", "Projects"].includes(f.name)).map((f) => f.id),
    [1, 2],
    "both legacy folders survive with their ids"
  );
  assert.ok(
    folders.every((f) => f.space_id === privateId),
    "all folders are backfilled into the private space"
  );
  db.db.close();
});

test("purgeSpace preserves dirty cloud-backed notes with forked identities", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Revoked" }).space;
  const folder = db.createFolder("Ops", team.id).folder;

  const dirty = db.saveNote(
    "Edited offline",
    "walrus intel",
    "personal",
    null,
    null,
    folder.id
  ).note;
  db.markNoteSynced(dirty.id, "cloud-dirty-note", "2026-07-28T08:00:00.000Z", "old-team-owner");
  db.updateNote(dirty.id, { content: "walrus intel v2" });
  db.updateNoteShareState(dirty.id, { is_shared: 1, share_token: "purged-space-token" });
  const errored = db.saveNote(
    "Errored push",
    "narwhal notes",
    "personal",
    null,
    null,
    folder.id
  ).note;
  db.markNoteSynced(errored.id, "cloud-error-note", "2026-07-28T08:30:00.000Z", "old-team-owner");
  db.updateNote(errored.id, { content: "narwhal v2" });
  db.markNoteSyncError(errored.id);
  const clean = db.saveNote("Clean", "synced beluga", "personal", null, null, folder.id).note;
  db.markNoteSynced(clean.id, "cloud-clean-note");
  const before = { dirty: db.getNote(dirty.id), errored: db.getNote(errored.id) };

  const result = db.purgeSpace(team.id);
  assert.ok(result.success);
  assert.equal(result.relocatedCount, 2);

  // Unpushed edits ('pending' and 'error') survive in the private space as
  // forked personal notes; only the clean server-owned copy is destroyed.
  for (const [id, prior] of [
    [dirty.id, before.dirty],
    [errored.id, before.errored],
  ]) {
    const relocated = db.getNote(id);
    assert.equal(relocated.space_id, privateId);
    assert.equal(relocated.folder_id, null);
    assert.equal(relocated.cloud_id, null);
    assert.equal(relocated.cloud_updated_at, null);
    assert.equal(relocated.owner_user_id, null);
    assert.equal(relocated.sync_status, "pending");
    assert.equal(relocated.left_team, 0);
    assert.notEqual(relocated.client_note_id, prior.client_note_id);
    assert.equal(relocated.is_shared, 0);
    assert.equal(relocated.share_token, null);
  }
  const count = (sql, ...args) => db.db.prepare(sql).get(...args).count;
  assert.equal(count("SELECT COUNT(*) as count FROM notes WHERE id = ?", clean.id), 0);
});

test("purgeSpace survives tombstones in other spaces referencing its folders", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Movers" }).space;

  // Deleting a note keeps folder_id on the tombstone; moving the folder into
  // the team afterwards leaves a cross-space reference that must not abort
  // the purge on the notes→folders FK.
  const folder = db.createFolder("Shared docs", privateId).folder;
  const note = db.saveNote("Doomed", "tombstone gazelle", "personal", null, null, folder.id).note;
  db.markNoteSynced(note.id, "cloud-tombstone-note");
  db.deleteNote(note.id);
  db.moveFolderToSpace(folder.id, team.id);

  const result = db.purgeSpace(team.id);
  assert.ok(result.success);

  const tombstone = db.db.prepare("SELECT * FROM notes WHERE id = ?").get(note.id);
  assert.ok(tombstone.deleted_at, "the tombstone survives — its cloud delete still has to push");
  assert.equal(tombstone.folder_id, null);
  assert.ok(db.getPendingNoteDeletes().some((n) => n.id === note.id));
  const count = (sql, ...args) => db.db.prepare(sql).get(...args).count;
  assert.equal(count("SELECT COUNT(*) as count FROM folders WHERE space_id = ?", team.id), 0);
  assert.equal(count("SELECT COUNT(*) as count FROM spaces WHERE id = ?", team.id), 0);
});

test("getPendingNotes includes error rows so failed pushes retry", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Retry me", "flaky ferret").note;
  db.markNoteSyncError(note.id);

  assert.ok(db.getPendingNotes().some((n) => n.id === note.id));
  assert.ok(db.getPendingNotes("private").some((n) => n.id === note.id));
});

test("upsertSpaceFromCloud inserts as pending and never flips status on update", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = db.upsertSpaceFromCloud({ id: "team-1", name: "Cloud team", workspace_id: "ws-1" });
  assert.equal(team.sync_status, "pending", "new spaces need a content backfill");

  // A second mirror pass before the backfill completes must not settle it.
  const again = db.upsertSpaceFromCloud({ id: "team-1", name: "Renamed" });
  assert.equal(again.sync_status, "pending");

  db.setSpaceSyncStatus(team.id, "synced");
  const after = db.upsertSpaceFromCloud({ id: "team-1", name: "Renamed again" });
  assert.equal(after.sync_status, "synced");
});

test("upsertSpaceFromCloud round-trips the teams mirror as a parsed array", (t) => {
  const db = createDb(t);
  if (!db) return;
  const teams = [{ id: "team-1", name: "Design", my_role: "admin" }];
  const space = db.upsertSpaceFromCloud({
    id: "space-1",
    name: "Design space",
    workspace_id: "ws-1",
    teams,
  });
  assert.deepEqual(space.teams, teams);
  assert.deepEqual(db.getSpaces().find((s) => s.id === space.id).teams, teams);
  assert.deepEqual(db.getSpaceByCloudSpaceId("space-1").teams, teams);

  // A corrupt column must degrade to an empty array, never throw.
  db.db.prepare("UPDATE spaces SET teams = 'not json' WHERE id = ?").run(space.id);
  assert.deepEqual(db.getSpaces().find((s) => s.id === space.id).teams, []);
});

test("upsertSpaceFromCloud mirrors the direct role and clears it when the grant goes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const created = db.upsertSpaceFromCloud({
    id: "space-1",
    name: "Design space",
    workspace_id: "ws-1",
    my_role: "admin",
    my_direct_role: "admin",
    teams: [],
  });
  assert.equal(created.my_direct_role, "admin");
  assert.equal(db.getSpaceByCloudSpaceId("space-1").my_direct_role, "admin");

  // Access now flows only through a team: the effective role survives, the
  // direct grant must not linger and keep "Leave space" offered.
  const updated = db.upsertSpaceFromCloud({
    id: "space-1",
    name: "Design space",
    workspace_id: "ws-1",
    my_role: "member",
    teams: [{ id: "team-1", name: "Design", my_role: "member" }],
  });
  assert.equal(updated.id, created.id);
  assert.equal(updated.my_role, "member");
  assert.equal(updated.my_direct_role, null);
});

test("upsertSpaceFromCloud stores and returns capabilities", (t) => {
  const db = createDb(t);
  if (!db) return;
  const capabilities = {
    edit_notes: true,
    manage_members: false,
    manage_settings: false,
    leave: true,
  };
  const created = db.upsertSpaceFromCloud({
    id: "space-1",
    name: "Design space",
    workspace_id: "ws-1",
    teams: [],
    capabilities,
  });
  assert.deepEqual(created.capabilities, capabilities);
  assert.deepEqual(db.getSpaceByCloudSpaceId("space-1").capabilities, capabilities);

  // A later pass replaces the stored object.
  const promoted = { edit_notes: true, manage_members: true, manage_settings: true, leave: true };
  const updated = db.upsertSpaceFromCloud({
    id: "space-1",
    name: "Design space",
    workspace_id: "ws-1",
    teams: [],
    capabilities: promoted,
  });
  assert.equal(updated.id, created.id);
  assert.deepEqual(updated.capabilities, promoted);
});

test("space rows without capabilities read as null", (t) => {
  const db = createDb(t);
  if (!db) return;
  // An older API sends no capabilities at all.
  const created = db.upsertSpaceFromCloud({
    id: "space-1",
    name: "Design space",
    workspace_id: "ws-1",
    teams: [],
  });
  assert.equal(created.capabilities, null);

  const capabilities = {
    edit_notes: true,
    manage_members: false,
    manage_settings: false,
    leave: false,
  };
  db.upsertSpaceFromCloud({ id: "space-1", name: "Design space", teams: [], capabilities });
  // Dropping the field on the next pass must not leave stale capabilities behind.
  assert.equal(
    db.upsertSpaceFromCloud({ id: "space-1", name: "Design space", teams: [] }).capabilities,
    null
  );

  // A corrupt column degrades to null, never throws.
  db.db.prepare("UPDATE spaces SET capabilities = 'not json' WHERE id = ?").run(created.id);
  assert.equal(db.getSpaces().find((s) => s.id === created.id).capabilities, null);
});

test("upsertSpaceFromCloud adopts a pre-spaces row via its single backfilled team", (t) => {
  const db = createDb(t);
  if (!db) return;
  // A row mirrored before the spaces refactor: keyed by cloud_team_id only.
  db.db
    .prepare(
      "INSERT INTO spaces (client_space_id, cloud_team_id, kind, name, sort_order, sync_status) VALUES ('legacy-client-id', 'team-1', 'team', 'Legacy', 1, 'synced')"
    )
    .run();
  const legacyId = db.db.prepare("SELECT id FROM spaces WHERE cloud_team_id = 'team-1'").get().id;

  const adopted = db.upsertSpaceFromCloud({
    id: "team-1",
    name: "Legacy",
    workspace_id: "ws-1",
    teams: [{ id: "team-1", name: "Legacy team", my_role: "member" }],
  });
  assert.equal(adopted.id, legacyId, "local id survives so chats and tree state keep working");
  assert.equal(adopted.cloud_space_id, "team-1");
  assert.equal(adopted.sync_status, "synced", "adoption must not trigger a backfill storm");

  // Idempotent: the next pass hits the cloud_space_id key, no duplicate row.
  const again = db.upsertSpaceFromCloud({
    id: "team-1",
    name: "Legacy",
    teams: [{ id: "team-1", name: "Legacy team", my_role: "member" }],
  });
  assert.equal(again.id, legacyId);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) as count FROM spaces WHERE kind = 'team'").get().count,
    1
  );
});

test("upsertSpaceFromCloud never adopts by team for multi-team spaces", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db
    .prepare(
      "INSERT INTO spaces (client_space_id, cloud_team_id, kind, name, sort_order, sync_status) VALUES ('legacy-client-id', 'team-1', 'team', 'Legacy', 1, 'synced')"
    )
    .run();

  const fresh = db.upsertSpaceFromCloud({
    id: "space-9",
    name: "Multi",
    teams: [
      { id: "team-1", name: "A", my_role: "member" },
      { id: "team-2", name: "B", my_role: null },
    ],
  });
  assert.notEqual(fresh.client_space_id, "legacy-client-id");
  assert.equal(fresh.sync_status, "pending", "a genuinely new space still backfills");
});

test("a deferred create receipt retains team retraction while personal backup is off", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Deferred move" }).space;
  const note = db.saveNote("Draft", "team work", "personal", null, null, null, team.id).note;
  db.updateNote(note.id, { space_id: db.getPrivateSpaceId(), folder_id: null });
  const ack = db.acknowledgeNoteCreate(note.id, note, "team-cloud", null, null, {
    requiresReconciliation: true,
  });
  assert.equal(ack.outcome, "awaiting-cloud");
  assert.equal(db.getNote(note.id).left_team, 1);
  assert.ok(db.getPendingNotes("team").some((candidate) => candidate.id === note.id));
});

test("createFolder nests one level deep in the parent's space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const client = db.createFolder("Client A").folder;
  const quarter = db.createFolder("Q1", null, client.id);
  assert.ok(quarter.success);
  assert.equal(quarter.folder.parent_folder_id, client.id);
  assert.equal(quarter.folder.space_id, client.space_id);

  assert.equal(
    db.createFolder("Week 1", null, quarter.folder.id).error,
    "Subfolders cannot contain folders"
  );
  assert.equal(db.createFolder("Elsewhere", team.id, client.id).error, "Parent folder not found");
  assert.equal(db.createFolder("Ghost", null, 999999).error, "Parent folder not found");
  assert.equal(
    db.createFolder("Client A", null, client.id).success,
    false,
    "names stay unique per space across both levels"
  );
  assert.ok(db.createFolder("Notes", null, db.getMeetingsFolder().id).success);
});

test("setFolderParent nests and un-nests, refusing defaults and parents", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const client = db.createFolder("Client A").folder;
  const quarter = db.createFolder("Q1").folder;
  db.markFolderSynced(quarter.id, "cloud-q1");

  const nested = db.setFolderParent(quarter.id, client.id);
  assert.ok(nested.success);
  assert.equal(nested.folder.parent_folder_id, client.id);
  assert.equal(nested.folder.sync_status, "pending");

  assert.equal(
    db.setFolderParent(client.id, db.createFolder("Other").folder.id).error,
    "Folders that contain subfolders cannot be nested"
  );
  assert.equal(
    db.setFolderParent(db.getMeetingsFolder().id, client.id).error,
    "Cannot nest default folders"
  );
  const teamFolder = db.createFolder("Roadmap", team.id).folder;
  assert.equal(db.setFolderParent(teamFolder.id, client.id).error, "Parent folder not found");

  const unnested = db.setFolderParent(quarter.id, null);
  assert.ok(unnested.success);
  assert.equal(unnested.folder.parent_folder_id, null);
});

// What a refusal of a default folder's name for a subfolder in Private says.
function reservedNameOf(result) {
  return result.success === false && result.code === "reserved_folder_name"
    ? result.reservedName
    : null;
}

test("a subfolder in Private can't take a default folder's name; a teamspace's can", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const client = db.createFolder("Client A").folder;
  const teamClient = db.createFolder("Client B", team.id).folder;

  for (const name of ["Personal", "Meetings", "Videos"]) {
    assert.equal(reservedNameOf(db.createFolder(name, null, client.id)), name);
  }
  assert.ok(db.createFolder("meetings", null, client.id).success, "names compare exactly");
  const videos = db.createFolder("Videos").folder;
  assert.ok(videos, "a top-level folder may take a default's name");
  const quarter = db.createFolder("Q1", null, client.id).folder;
  assert.equal(reservedNameOf(db.renameFolder(quarter.id, "Personal")), "Personal");
  assert.equal(reservedNameOf(db.setFolderParent(videos.id, client.id)), "Videos");
  const folder = (id) => db.getFolders().find((f) => f.id === id);
  assert.equal(folder(quarter.id).name, "Q1");
  assert.equal(folder(videos.id).parent_folder_id, null);

  assert.ok(db.createFolder("Meetings", team.id, teamClient.id).success);
  const teamQuarter = db.createFolder("Q1", team.id, teamClient.id).folder;
  assert.ok(db.renameFolder(teamQuarter.id, "Personal").success);
  const teamVideos = db.createFolder("Videos", team.id).folder;
  assert.ok(db.setFolderParent(teamVideos.id, teamClient.id).success);

  // A teamspace folder whose subfolder holds a default's name can't bring it into Private.
  const moving = db.moveFolderToSpace(teamClient.id, privateId);
  assert.ok(["Meetings", "Personal"].includes(reservedNameOf(moving)));
  assert.equal(folder(teamClient.id).space_id, team.id, "it stays in its teamspace");
});

test("a Private's defaults are found at the top level only, so a subfolder never takes their notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({ activeWorkspaceId: "ws-other", defaultWorkspaceId: "ws-default" });
  const spaceId = db.getPrivateSpaceId("ws-other");
  const projects = db.createFolder("Projects", spaceId).folder;
  assert.equal(reservedNameOf(db.createFolder("Meetings", spaceId, projects.id)), "Meetings");
  const standup = db.saveNote("Standup", "x", "meeting", null, null, null, spaceId).note;
  const meetings = db.getFolders(spaceId).find((f) => f.id === standup.folder_id);
  assert.equal(meetings.name, "Meetings");
  assert.equal(meetings.is_default, 1);
  assert.equal(meetings.parent_folder_id, null);

  // A subfolder an older build left holding a default's name keeps that name from a
  // default (names are unique per space across both levels), and takes none of its notes.
  const legacyId = db.getPrivateSpaceId("ws-legacy");
  const archive = db.createFolder("Archive", legacyId).folder;
  const leftover = Number(
    db.db
      .prepare(
        `INSERT INTO folders (name, sort_order, space_id, parent_folder_id, client_folder_id, account_id, sync_status)
         VALUES ('Meetings', 9, ?, ?, ?, 'test-account', 'synced')`
      )
      .run(legacyId, archive.id, randomUUID()).lastInsertRowid
  );
  const retro = db.saveNote("Retro", "x", "meeting", null, null, null, legacyId).note;
  assert.equal(retro.folder_id, null, "filed at the root, not in Archive / Meetings");
  assert.equal(db.getMeetingsFolder(legacyId), null);
  assert.equal(db.copyNoteToSpace(standup.id, legacyId).folder_id, null);
  assert.ok(db.getFolders(legacyId).some((f) => f.id === leftover && f.parent_folder_id));
});

test("imports go to a top-level Imported folder, never a subfolder of that name", (t) => {
  const db = createDb(t);
  if (!db) return;
  const archive = db.createFolder("Archive").folder;
  const nested = db.createFolder("Imported", null, archive.id).folder;
  const imported = db.importNotes([
    {
      clientNoteId: "granola-nested",
      title: "Imported",
      content: "",
      sourceFile: null,
      transcript: null,
      participants: null,
      createdAt: null,
    },
  ]);
  assert.equal(imported.imported, 1);
  assert.notEqual(imported.folderId, nested.id);
  assert.equal(db.getNote(imported.noteIds[0]).folder_id, imported.folderId);
});

test("a pulled Private folder with a default's name stays top-level; a teamspace's nests", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const projects = db.createFolder("Projects").folder;
  const meetings = db.createFolder("Meetings").folder;
  const quarter = db.createFolder("Q1", null, projects.id).folder;
  const roadmap = db.createFolder("Roadmap", team.id).folder;
  const teamMeetings = db.createFolder("Meetings", team.id).folder;
  for (const [folder, cloudId] of [
    [projects, "c-projects"],
    [meetings, "c-meetings"],
    [quarter, "c-quarter"],
    [roadmap, "c-roadmap"],
    [teamMeetings, "c-team-meetings"],
  ]) {
    db.markFolderSynced(folder.id, cloudId);
  }
  // Another device renamed Q1 to a default's name.
  db.upsertFolderFromCloud({
    client_folder_id: quarter.client_folder_id,
    id: "c-quarter",
    name: "Personal",
    sort_order: 1,
    parent_folder_id: "c-projects",
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-02T00:00:00.000Z",
  });

  const link = (folder, cloudId, parentCloudId) => ({
    cloudId,
    parentCloudId,
    snapshot: db.getFolderByClientId(folder.client_folder_id),
  });
  const changed = db.applyCloudFolderParents([
    link(meetings, "c-meetings", "c-projects"),
    link(quarter, "c-quarter", "c-projects"),
    link(teamMeetings, "c-team-meetings", "c-roadmap"),
  ]);
  const parentOf = (id) => db.getFolderByCloudId(id).parent_folder_id;
  assert.equal(parentOf("c-meetings"), null);
  assert.equal(parentOf("c-quarter"), null, "a subfolder renamed to a default's name moves up");
  assert.equal(parentOf("c-team-meetings"), roadmap.id);
  assert.deepEqual(
    changed.map((f) => f.id).sort((a, b) => a - b),
    [quarter.id, teamMeetings.id].sort((a, b) => a - b)
  );
});

test("a pulled Private subfolder with a default's name becomes the unsent local default", (t) => {
  const db = createDb(t);
  if (!db) return;
  const spaceId = db.getPrivateSpaceId();
  const localDefault = db.getMeetingsFolder(spaceId);
  const cloudRow = (fields) => ({
    client_folder_id: randomUUID(),
    sort_order: 1,
    created_at: "2026-07-01T00:00:00.000Z",
    updated_at: "2026-07-02T00:00:00.000Z",
    ...fields,
  });
  db.upsertFolderFromCloud(cloudRow({ id: "c-projects", name: "Projects" }), spaceId);
  const pulled = db.upsertFolderFromCloud(
    cloudRow({ id: "c-meetings", name: "Meetings", parent_folder_id: "c-projects" }),
    spaceId
  );
  assert.equal(pulled.id, localDefault.id, "the cloud folder holds the name, so the default is it");
  assert.equal(pulled.name, "Meetings");
  assert.equal(pulled.cloud_id, "c-meetings");
  assert.equal(pulled.parent_folder_id, null);
  assert.deepEqual(
    db
      .getFolders(spaceId)
      .filter((f) => f.name.startsWith("Meetings"))
      .map((f) => f.id),
    [localDefault.id]
  );
});

test("deleteFolder takes its subfolders and their notes along, each with its own journal", (t) => {
  const db = createDb(t);
  if (!db) return;
  const localParent = db.createFolder("Drafts").folder;
  const localChild = db.createFolder("Old", null, localParent.id).folder;
  const localNote = db.saveNote("Draft", "body", "personal", null, null, localChild.id).note;
  const localDelete = db.deleteFolder(localParent.id);
  assert.deepEqual(localDelete.folderIds, [localChild.id, localParent.id]);
  assert.deepEqual(localDelete.noteIds, [localNote.id]);
  assert.equal(db.db.prepare("SELECT 1 FROM folders WHERE id = ?").get(localChild.id), undefined);
  assert.equal(db.getNote(localNote.id), null);

  const parent = db.createFolder("Client A").folder;
  const child = db.createFolder("Q1", null, parent.id).folder;
  db.markFolderSynced(parent.id, "cloud-parent");
  db.markFolderSynced(child.id, "cloud-child");
  const filed = db.saveNote("Plan", "body", "personal", null, null, child.id).note;

  const result = db.deleteFolder(parent.id);
  assert.ok(result.success);
  assert.deepEqual(result.folderIds, [child.id, parent.id]);
  assert.deepEqual(result.noteIds, [filed.id]);
  const journaled = db.db
    .prepare(
      "SELECT DISTINCT folder_id FROM optimistic_folder_delete_rows WHERE entity_type = 'folder' ORDER BY folder_id"
    )
    .all()
    .map((row) => row.folder_id);
  assert.deepEqual(
    journaled,
    [parent.id, child.id].sort((a, b) => a - b)
  );
  assert.deepEqual(
    db.getPendingFolderDeletes().map((f) => f.id),
    [child.id, parent.id],
    "subfolders push their DELETE before the parent's"
  );

  assert.ok(db.restoreFolderAfterDeniedDelete(child.id).success);
  assert.equal(db.getFolders().find((f) => f.id === child.id)?.parent_folder_id, parent.id);
});

test("moveFolderToSpace moves a parent with its subfolders; a subfolder alone goes top-level", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const parent = db.createFolder("Client A").folder;
  const child = db.createFolder("Q1", null, parent.id).folder;
  const filed = db.saveNote("Plan", "body", "personal", null, null, child.id).note;

  const moved = db.moveFolderToSpace(parent.id, team.id);
  assert.ok(moved.success);
  assert.deepEqual(
    moved.notes.map((n) => n.id),
    [filed.id]
  );
  const movedChild = db.getFolders(team.id).find((f) => f.id === child.id);
  assert.equal(movedChild.space_id, team.id);
  assert.equal(movedChild.parent_folder_id, parent.id);
  assert.equal(movedChild.sync_status, "pending");
  assert.equal(db.getNote(filed.id).space_id, team.id);

  const privateParent = db.createFolder("Inbox").folder;
  const taken = db.createFolder("Roadmap", null, privateParent.id).folder;
  db.createFolder("Roadmap", team.id);
  assert.equal(
    db.moveFolderToSpace(privateParent.id, team.id).success,
    false,
    "a subfolder's name taken in the target space blocks the move"
  );

  const alone = db.moveFolderToSpace(child.id, db.getPrivateSpaceId());
  assert.ok(alone.success);
  assert.equal(alone.folder.parent_folder_id, null);

  // A synced subfolder, or a synced note in one, keeps the whole folder in its
  // teamspace (D31).
  const sibling = db.createFolder("Q2", team.id, parent.id).folder;
  db.markFolderSynced(sibling.id, "cloud-q2");
  const folderRefused = db.moveFolderToSpace(parent.id, privateId);
  assert.equal(folderRefused.success, false);
  assert.equal(folderRefused.code, "team_row_synced");
  assert.equal(db.getFolders(team.id).find((f) => f.id === sibling.id).space_id, team.id);

  const clientB = db.createFolder("Client B", team.id).folder;
  const clientBChild = db.createFolder("Q3", team.id, clientB.id).folder;
  const budget = db.saveNote("Budget", "body", "personal", null, null, clientBChild.id).note;
  db.markNoteSynced(budget.id, "cloud-budget");
  const noteRefused = db.moveFolderToSpace(clientB.id, privateId);
  assert.equal(noteRefused.success, false);
  assert.equal(noteRefused.code, "team_row_synced");
  assert.equal(db.getNote(budget.id).space_id, team.id);

  // Nothing of it in the cloud yet: the folder, its subfolders and their notes
  // move, still nested.
  const clientC = db.createFolder("Client C", team.id).folder;
  const clientCChild = db.createFolder("Q4", team.id, clientC.id).folder;
  const sketch = db.saveNote("Sketch", "body", "personal", null, null, clientCChild.id).note;
  const leaving = db.moveFolderToSpace(clientC.id, privateId);
  assert.ok(leaving.success);
  assert.deepEqual(
    leaving.notes.map((n) => n.id),
    [sketch.id]
  );
  const carried = db.getFolders(privateId).find((f) => f.id === clientCChild.id);
  assert.equal(carried.parent_folder_id, clientC.id, "leaving a team, subfolders stay nested");
  assert.equal(carried.left_team, 0);
  assert.equal(db.getNote(sketch.id).space_id, privateId);
  assert.ok(taken);
});

test("scoped note search includes a folder's subfolders", (t) => {
  const db = createDb(t);
  if (!db) return;
  const parent = db.createFolder("Client A").folder;
  const child = db.createFolder("Q1", null, parent.id).folder;
  const own = db.saveNote("Kickoff budget", "budget", "personal", null, null, parent.id).note;
  const nested = db.saveNote("Q1 budget", "budget", "personal", null, null, child.id).note;
  db.saveNote("Unrelated budget", "budget");

  assert.deepEqual(
    db.getNoteIdsInScope(null, parent.id).sort((a, b) => a - b),
    [own.id, nested.id].sort((a, b) => a - b)
  );
  assert.deepEqual(db.getNoteIdsInScope(null, child.id), [nested.id]);
  assert.deepEqual(
    db
      .searchNotes("budget", 10, null, parent.id)
      .map((n) => n.id)
      .sort((a, b) => a - b),
    [own.id, nested.id].sort((a, b) => a - b)
  );
  assert.deepEqual(
    db.getNotes(null, 100, parent.id).map((n) => n.id),
    [own.id],
    "a folder's own list stays direct"
  );
});

test("applyCloudFolderParents links pulled subfolders and keeps invalid ones top-level", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const parent = db.createFolder("Client A").folder;
  const child = db.createFolder("Q1").folder;
  const grandchild = db.createFolder("Week 1").folder;
  const teamFolder = db.createFolder("Roadmap", team.id).folder;
  const pending = db.createFolder("Drafts").folder;
  for (const [folder, cloudId] of [
    [parent, "c-parent"],
    [child, "c-child"],
    [grandchild, "c-grandchild"],
    [teamFolder, "c-team"],
  ]) {
    db.markFolderSynced(folder.id, cloudId);
  }
  db.db.prepare("UPDATE folders SET cloud_id = 'c-pending' WHERE id = ?").run(pending.id);

  const changed = db.applyCloudFolderParents([
    {
      cloudId: "c-grandchild",
      parentCloudId: "c-child",
      snapshot: db.getFolderByClientId(grandchild.client_folder_id),
    },
    {
      cloudId: "c-child",
      parentCloudId: "c-parent",
      snapshot: db.getFolderByClientId(child.client_folder_id),
    },
    {
      cloudId: "c-team",
      parentCloudId: "c-parent",
      snapshot: db.getFolderByClientId(teamFolder.client_folder_id),
    },
    {
      cloudId: "c-pending",
      parentCloudId: "c-parent",
      snapshot: db.getFolderByClientId(pending.client_folder_id),
    },
  ]);
  const parentOf = (id) => db.getFolders().find((f) => f.id === id).parent_folder_id;
  assert.equal(parentOf(child.id), parent.id);
  assert.equal(parentOf(grandchild.id), null, "a subfolder can't become a parent");
  assert.equal(parentOf(teamFolder.id), null, "a parent in another space is refused");
  assert.equal(parentOf(pending.id), null, "an unpushed local row keeps its own parent");
  assert.deepEqual(
    changed.map((f) => f.id).sort((a, b) => a - b),
    [child.id, grandchild.id].sort((a, b) => a - b)
  );
  assert.equal(changed.find((f) => f.id === grandchild.id).parent_folder_id, null);

  db.applyCloudFolderParents([
    {
      cloudId: "c-child",
      parentCloudId: null,
      snapshot: db.getFolderByClientId(child.client_folder_id),
    },
  ]);
  assert.equal(parentOf(child.id), null);

  db.applyCloudFolderParents([
    {
      cloudId: "c-grandchild",
      parentCloudId: "c-parent",
      snapshot: db.getFolderByClientId(grandchild.client_folder_id),
    },
  ]);
  db.applyCloudFolderParents([
    {
      cloudId: "c-child",
      parentCloudId: "c-grandchild",
      snapshot: db.getFolderByClientId(child.client_folder_id),
    },
    {
      cloudId: "c-grandchild",
      parentCloudId: null,
      snapshot: db.getFolderByClientId(grandchild.client_folder_id),
    },
  ]);
  assert.equal(
    parentOf(child.id),
    grandchild.id,
    "a link to a parent un-nested later in the same pull still lands"
  );
  assert.equal(parentOf(grandchild.id), null);
});

test("applyCloudFolderParents un-nests the pending end of a too-deep chain", (t) => {
  const db = createDb(t);
  if (!db) return;
  const client = db.createFolder("Client A").folder;
  const quarter = db.createFolder("Q1").folder;
  const archive = db.createFolder("Archive").folder;
  db.markFolderSynced(client.id, "c-client");
  db.markFolderSynced(quarter.id, "c-quarter");
  db.markFolderSynced(archive.id, "c-archive");
  db.setFolderParent(client.id, archive.id);

  db.applyCloudFolderParents([
    {
      cloudId: "c-quarter",
      parentCloudId: "c-client",
      snapshot: db.getFolderByClientId(quarter.client_folder_id),
    },
  ]);
  const folder = (id) => db.getFolders().find((f) => f.id === id);
  assert.equal(folder(quarter.id).parent_folder_id, client.id, "the server's nesting stands");
  assert.equal(folder(client.id).parent_folder_id, null);
  assert.equal(folder(client.id).sync_status, "pending", "the un-nest pushes");
});

test("a parent's hard delete frees its children", (t) => {
  const db = createDb(t);
  if (!db) return;
  const parent = db.createFolder("Client A").folder;
  const other = db.createFolder("Q2", null, parent.id).folder;
  assert.ok(db.hardDeleteFolder(parent.id).success);
  assert.equal(db.getFolders().find((f) => f.id === other.id)?.parent_folder_id, null);
});

test("relocateRevokedFolder leaves subfolders top-level in the team", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const parent = db.createFolder("Client A", team.id).folder;
  const child = db.createFolder("Q1", team.id, parent.id).folder;
  const sibling = db.createFolder("Q2", team.id, parent.id).folder;
  for (const folder of [parent, child, sibling]) {
    db.markFolderSynced(folder.id, `cloud-${folder.id}`);
    db.db.prepare("UPDATE folders SET sync_status = 'pending' WHERE id = ?").run(folder.id);
  }

  const first = db.relocateRevokedFolder(child.id, privateId, true);
  assert.equal(first.folder.space_id, privateId);
  assert.equal(first.folder.parent_folder_id, null, "its parent is still in the team space");

  db.relocateRevokedFolder(parent.id, privateId, true);
  const left = db.db.prepare("SELECT * FROM folders WHERE id = ?").get(sibling.id);
  assert.equal(left.space_id, team.id);
  assert.equal(left.parent_folder_id, null);
});

const noteRows = (db, id) =>
  db.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE id = ?").get(id).n;

test("a draft a space purge moves to Personal after a create attempt is removed on delete", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Ops" }).space;
  const draft = db.saveNote("Draft", "never uploaded", "personal", null, null, null, team.id).note;
  db.markNoteCreatesAttempted([draft.client_note_id]);

  assert.equal(db.purgeSpace(team.id).success, true);
  assert.notEqual(db.getNote(draft.id).client_note_id, draft.client_note_id);

  assert.deepEqual(db.deleteNote(draft.id), { success: true, id: draft.id });
  assert.equal(noteRows(db, draft.id), 0);
});

test("a draft moved out of a revoked folder after a create attempt is removed on delete", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Ops" }).space;
  const folder = db.createFolder("Calls", team.id).folder;
  db.markFolderSynced(folder.id, "cloud-folder-revoked");
  const draft = db.saveNote("Draft", "never uploaded", "personal", null, null, folder.id).note;
  db.markNoteCreatesAttempted([draft.client_note_id]);

  assert.ok(db.relocateRevokedFolder(folder.id, db.getPrivateSpaceId(), true).success);
  assert.notEqual(db.getNote(draft.id).client_note_id, draft.client_note_id);

  assert.deepEqual(db.deleteNote(draft.id), { success: true, id: draft.id });
  assert.equal(noteRows(db, draft.id), 0);
});

test("a note given a new identity after a create attempt is removed on delete", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Forked", "body").note;
  db.markNoteCreatesAttempted([note.client_note_id]);
  db.updateNote(note.id, { client_note_id: randomUUID(), cloud_id: null });

  assert.deepEqual(db.deleteNote(note.id), { success: true, id: note.id });
  assert.equal(noteRows(db, note.id), 0);
});

test("a note that loses its cloud link but keeps its identity stays a tombstone on delete", (t) => {
  const db = createDb(t);
  if (!db) return;
  const note = db.saveNote("Refused", "body").note;
  db.markNoteCreatesAttempted([note.client_note_id]);
  db.updateNote(note.id, { cloud_id: null, cloud_updated_at: null });

  assert.deepEqual(db.deleteNote(note.id), { success: true, id: note.id });
  assert.ok(db.getNote(note.id).deleted_at);
});

const rawNote = (db, id) => db.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) ?? null;

// A cloud-backed note as the sync layer leaves it, in the given state.
function syncedNote(db, title, folderId, overrides = {}) {
  const note = db.saveNote(title, `${title} body`, "personal", null, null, folderId).note;
  const columns = {
    cloud_id: `cloud-${title}`,
    cloud_updated_at: "2026-01-01T00:00:00.000Z",
    sync_status: "synced",
    ...overrides,
  };
  db.db
    .prepare(
      `UPDATE notes SET ${Object.keys(columns)
        .map((key) => `${key} = ?`)
        .join(", ")} WHERE id = ?`
    )
    .run(...Object.values(columns), note.id);
  return rawNote(db, note.id);
}

const rawFolder = (db, id) => db.db.prepare("SELECT * FROM folders WHERE id = ?").get(id) ?? null;

test("a pulled folder delete unfiles every note in place and removes only the folder", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  db.markFolderSynced(folder.id, "cloud-client");
  const edited = syncedNote(db, "Edited", folder.id, { sync_status: "pending" });
  const unsent = db.saveNote("Unsent", "only here", "personal", null, null, folder.id).note;
  const clean = syncedNote(db, "Clean", folder.id);
  const linking = syncedNote(db, "Linking", folder.id, { sync_status: "folder_link_pending" });
  const deleted = syncedNote(db, "Deleted", folder.id);
  db.deleteNote(deleted.id);
  const editedChat = db.createAgentConversation("Edited chat", edited.id);
  const cleanChat = db.createAgentConversation("Clean chat", clean.id);

  const result = db.hardDeleteFolder(folder.id, { preserveDirtyNotes: true });

  assert.equal(result.success, true);
  assert.deepEqual(result.noteIds, [], "no note's file goes with the folder");
  assert.deepEqual(result.preservedNotes, []);
  const kept = [edited, unsent, clean, linking].map((note) => note.id).sort();
  assert.deepEqual(result.unfiledNotes.map((note) => note.id).sort(), kept);
  assert.deepEqual(result.relocatedNotes.map((note) => note.id).sort(), kept);
  assert.equal(rawFolder(db, folder.id), null);

  for (const [note, status] of [
    [edited, "pending"],
    [unsent, "pending"],
    [clean, "synced"],
    [linking, "synced"],
  ]) {
    const row = rawNote(db, note.id);
    assert.equal(row.deleted_at, null, `${note.title} is still a note`);
    assert.equal(row.folder_id, null);
    assert.equal(row.space_id, note.space_id, `${note.title} stays in its space`);
    assert.equal(row.client_note_id, note.client_note_id, `${note.title} keeps its identity`);
    assert.equal(row.cloud_id, note.cloud_id ?? null, `${note.title} keeps its cloud note`);
    assert.equal(row.sync_status, status);
  }
  assert.equal(rawNote(db, edited.id).cloud_id, "cloud-Edited", "the same cloud note, not a copy");
  assert.equal(rawNote(db, edited.id).content, "Edited body");
  const tombstone = rawNote(db, deleted.id);
  assert.ok(tombstone.deleted_at);
  assert.equal(tombstone.folder_id, null);
  assert.ok(
    db.getPendingNoteDeletes().some((note) => note.id === deleted.id),
    "its own delete still goes up"
  );

  assert.equal(db.getAgentConversation(editedChat.id).note_id, edited.id);
  assert.equal(db.getAgentConversation(cleanChat.id).note_id, clean.id);
});

test("a pulled delete of a team folder keeps its notes in the team, unfiled", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const folder = db.createFolder("Plans", team.id).folder;
  db.markFolderSynced(folder.id, "cloud-plans");
  const edited = syncedNote(db, "Edited", folder.id, { sync_status: "error" });

  const result = db.hardDeleteFolder(folder.id, { preserveDirtyNotes: true });

  assert.deepEqual(result.preservedNotes, []);
  const row = rawNote(db, edited.id);
  assert.equal(row.space_id, team.id);
  assert.equal(row.folder_id, null);
  assert.equal(row.cloud_id, "cloud-Edited");
  assert.equal(row.sync_status, "error");
});

test("a pulled delete after this device deleted the folder brings nothing back", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  db.markFolderSynced(folder.id, "cloud-client");
  const edited = syncedNote(db, "Edited", folder.id, { sync_status: "pending" });
  const unsent = db.saveNote("Unsent", "held", "personal", null, null, folder.id).note;
  const privateCount = () =>
    db.db
      .prepare("SELECT COUNT(*) AS count FROM notes WHERE folder_id IS NULL AND deleted_at IS NULL")
      .get().count;
  const before = privateCount();
  assert.equal(db.deleteFolder(folder.id).success, true);
  // A write that reached the hidden folder late is still inside the delete.
  const late = db.saveNote("Late", "stale write").note;
  db.db.prepare("UPDATE notes SET folder_id = ? WHERE id = ?").run(folder.id, late.id);

  const result = db.hardDeleteFolder(folder.id, { preserveDirtyNotes: true });

  assert.equal(result.success, true);
  assert.deepEqual(result.preservedNotes, []);
  assert.equal(rawNote(db, edited.id), null);
  assert.equal(rawNote(db, unsent.id), null);
  assert.equal(rawNote(db, late.id), null);
  assert.equal(privateCount(), before);
});

test("a pulled delete leaves other accounts' notes unforked and undeleted", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Shared device").folder;
  db.markFolderSynced(folder.id, "cloud-shared-device");
  const theirs = syncedNote(db, "Theirs", folder.id, {
    sync_status: "pending",
    account_id: "other-account",
  });
  const mine = syncedNote(db, "Mine", folder.id, { sync_status: "pending" });

  const result = db.hardDeleteFolder(folder.id, { preserveDirtyNotes: true });

  assert.deepEqual(
    result.unfiledNotes.map((note) => note.id),
    [mine.id]
  );
  assert.equal(rawNote(db, mine.id).cloud_id, "cloud-Mine");
  const released = rawNote(db, theirs.id);
  assert.equal(released.folder_id, null);
  assert.equal(released.cloud_id, "cloud-Theirs", "another account's note is never forked");
  assert.equal(released.client_note_id, theirs.client_note_id);
  assert.ok(!result.noteIds.includes(theirs.id));
});

test("relocating a revoked folder leaves other accounts' notes unforked and undeleted", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Shared device").folder;
  db.markFolderSynced(folder.id, "cloud-shared-device-relocate");
  const theirsDirty = syncedNote(db, "TheirsDirty", folder.id, {
    sync_status: "pending",
    account_id: "other-account",
  });
  const theirsClean = syncedNote(db, "TheirsClean", folder.id, { account_id: "other-account" });
  const mine = syncedNote(db, "MineDirty", folder.id, { sync_status: "pending" });

  const result = db.relocateRevokedFolder(folder.id, db.getPrivateSpaceId(), false);

  assert.equal(result.success, true);
  assert.deepEqual(
    result.relocatedNotes.map((note) => note.title),
    [mine.title]
  );
  assert.ok(!result.deletedNoteIds.includes(theirsClean.id));
  assert.deepEqual(
    result.releasedNotes.map((note) => note.id).sort(),
    [theirsDirty.id, theirsClean.id].sort()
  );
  for (const theirs of [theirsDirty, theirsClean]) {
    const released = rawNote(db, theirs.id);
    assert.equal(released.folder_id, null);
    assert.equal(released.account_id, "other-account");
    assert.equal(released.client_note_id, theirs.client_note_id);
    assert.equal(released.cloud_id, theirs.cloud_id);
  }
});

test("a pulled folder delete needs no Private space to keep unsent notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const folder = db.createFolder("Plans", team.id).folder;
  db.markFolderSynced(folder.id, "cloud-plans");
  const edited = syncedNote(db, "Edited", folder.id, { sync_status: "pending" });
  t.mock.method(db, "_forkPrivateSpaceId", () => null);

  assert.equal(db.hardDeleteFolder(folder.id, { preserveDirtyNotes: true }).success, true);

  assert.equal(rawNote(db, edited.id).folder_id, null);
  assert.equal(rawNote(db, edited.id).space_id, team.id);
});

test("a push acknowledgement whose folder isn't the row's keeps the link owed", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  const created = db.saveNote("Created", "body", "personal", null, null, folder.id).note;
  const patched = syncedNote(db, "Patched", folder.id, { sync_status: "pending" });
  // The folder got its cloud id while both pushes were in flight.
  db.markFolderSynced(folder.id, "cloud-client");
  const unfiled = { folder_id: null, content: "body", enhanced_content: null };

  const createAck = db.acknowledgeNoteCreate(created.id, created, "cloud-created", null, null, {
    cloudNote: { ...unfiled, id: "cloud-created", client_note_id: created.client_note_id },
  });
  assert.equal(createAck.outcome, "synced");
  assert.equal(rawNote(db, created.id).sync_status, "folder_link_pending");

  const patchAck = db.markNoteSyncedIfUnchanged(
    patched.id,
    rawNote(db, patched.id),
    "cloud-Patched",
    "2026-01-02T00:00:00.000Z",
    null,
    null,
    { ...unfiled, id: "cloud-Patched", content: "Patched body" }
  );
  assert.equal(patchAck.outcome, "synced");
  assert.equal(rawNote(db, patched.id).sync_status, "folder_link_pending");

  // A response naming the row's folder settles it.
  db.db.prepare("UPDATE notes SET sync_status = 'pending' WHERE id = ?").run(patched.id);
  db.markNoteSyncedIfUnchanged(
    patched.id,
    rawNote(db, patched.id),
    "cloud-Patched",
    "2026-01-03T00:00:00.000Z",
    null,
    null,
    { id: "cloud-Patched", folder_id: "cloud-client", content: "Patched body" }
  );
  assert.equal(rawNote(db, patched.id).sync_status, "synced");
});

test("a note saved into a folder whose delete is pending lands at the top of its space", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const privateFolder = db.createFolder("Client").folder;
  const teamFolder = db.createFolder("Plans", team.id).folder;
  db.markFolderSynced(privateFolder.id, "cloud-client");
  db.markFolderSynced(teamFolder.id, "cloud-plans");
  assert.equal(db.deleteFolder(privateFolder.id).success, true);
  assert.equal(db.deleteFolder(teamFolder.id).success, true);

  const recorded = db.saveNote("Recording", "transcript", "meeting", null, 60, privateFolder.id);
  const uploaded = db.saveNote("Upload", "text", "personal", null, null, teamFolder.id);

  assert.deepEqual(recorded.folderFallback, {
    reason: "folder_deleted",
    folderId: privateFolder.id,
  });
  assert.equal(recorded.note.folder_id, null);
  assert.equal(recorded.note.space_id, rawFolder(db, privateFolder.id).space_id);
  assert.equal(uploaded.note.folder_id, null);
  assert.equal(uploaded.note.space_id, team.id);
  // The confirmed deletes take neither.
  db.hardDeleteFolder(privateFolder.id);
  db.hardDeleteFolder(teamFolder.id);
  assert.equal(rawNote(db, recorded.note.id).deleted_at, null);
  assert.equal(rawNote(db, uploaded.note.id).deleted_at, null);
  assert.equal(db.saveNote("Plain", "x", "personal").folderFallback, undefined);
});

test("a guarded Private create keeps the pending-delete fallback; an approved one refuses", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateSpaceId = db.getPrivateSpaceId();
  const folder = db.createFolder("Client").folder;
  db.markFolderSynced(folder.id, "cloud-client");
  assert.equal(db.deleteFolder(folder.id).success, true);

  // The assistant's Private create_note passes a write guard without a destination.
  const guarded = db.saveNote(
    "Assistant",
    "text",
    "personal",
    null,
    null,
    folder.id,
    privateSpaceId,
    null,
    {}
  );
  assert.equal(guarded.success, true);
  assert.deepEqual(guarded.folderFallback, { reason: "folder_deleted", folderId: folder.id });
  assert.equal(guarded.note.folder_id, null);
  assert.equal(guarded.note.space_id, privateSpaceId);

  // A create approved on a card for that folder doesn't land elsewhere.
  const approved = db.saveNote(
    "Approved",
    "text",
    "personal",
    null,
    null,
    folder.id,
    privateSpaceId,
    null,
    { destination: { folder: { name: "Client", parentId: null } } }
  );
  assert.deepEqual(approved, { success: false, error: "Note destination changed" });
});

test("an approved teamspace create refuses its folder once that folder's delete is pending", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const folder = db.createFolder("Plans", team.id).folder;
  db.markFolderSynced(folder.id, "cloud-plans");
  // The shape guardApprovedDestination gives a team card: the teamspace and its folder.
  const destination = { teamName: "Growth", folder: { name: "Plans", parentId: null } };
  const create = (title) =>
    db.saveNote(title, "text", "personal", null, null, folder.id, team.id, null, {
      destination,
    });

  const before = create("Before the delete");
  assert.equal(before.success, true);
  assert.equal(before.note.folder_id, folder.id);

  assert.equal(db.deleteFolder(folder.id).success, true);
  assert.deepEqual(create("After the delete"), {
    success: false,
    error: "Note destination changed",
  });
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM notes WHERE title = 'After the delete'").get().n,
    0
  );
});

test("a note can't be moved into a folder whose delete is pending", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  db.markFolderSynced(folder.id, "cloud-client");
  const note = db.saveNote("Loose", "body").note;
  assert.equal(db.deleteFolder(folder.id).success, true);

  assert.deepEqual(db.updateNote(note.id, { folder_id: folder.id }), {
    success: false,
    error: "Folder not found",
  });
  assert.equal(rawNote(db, note.id).folder_id, note.folder_id);
});

test("a write into a deleted note is refused and leaves the tombstone as it was", (t) => {
  const db = createDb(t);
  if (!db) return;
  const deleted = syncedNote(db, "Deleted", null);
  db.deleteNote(deleted.id);
  const folder = db.createFolder("Client").folder;
  db.markFolderSynced(folder.id, "cloud-client");
  const held = syncedNote(db, "Held", folder.id);
  db.deleteFolder(folder.id);
  const tombstone = rawNote(db, deleted.id);
  const heldRow = rawNote(db, held.id);

  for (const row of [tombstone, heldRow]) {
    assert.deepEqual(db.updateNote(row.id, { content: "a late save" }), {
      success: false,
      error: "Note was deleted",
      code: "note_deleted",
    });
    assert.deepEqual(rawNote(db, row.id), row);
  }
});

// A cloud-backed parent holding a subfolder the server has never seen, with a
// never-sent note, a note whose create was attempted, and one with a cloud id.
function parentWithUnsyncedSubfolder(db, spaceId = null) {
  const parent = db.createFolder("Client", spaceId).folder;
  db.markFolderSynced(parent.id, "cloud-client");
  const parentNote = syncedNote(db, "Parent note", parent.id);
  const subfolder = db.createFolder("Q1", spaceId, parent.id).folder;
  const neverSent = db.saveNote("Never sent", "local", "personal", null, null, subfolder.id).note;
  const attempted = db.saveNote("Attempted", "maybe", "personal", null, null, subfolder.id).note;
  db.markNoteCreatesAttempted([attempted.client_note_id]);
  const uploaded = syncedNote(db, "Uploaded", subfolder.id);
  const chat = db.createAgentConversation("Never sent chat", neverSent.id);
  assert.equal(db.deleteFolder(parent.id).success, true);
  return { parent, parentNote, subfolder, neverSent, attempted, uploaded, chat };
}

test("a parent's pending delete hides its unsynced subfolder without ever sending it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { parent, subfolder, neverSent } = parentWithUnsyncedSubfolder(db);

  assert.ok(rawFolder(db, subfolder.id).deleted_at);
  assert.ok(rawNote(db, neverSent.id).deleted_at);
  assert.ok(!db.getFolders().some((folder) => folder.id === subfolder.id));
  assert.deepEqual(
    db.getPendingFolderDeletes().map((folder) => folder.id),
    [parent.id]
  );
  assert.ok(!db.getPendingFolders().some((folder) => folder.id === subfolder.id));
});

test("a refused delete restores the unsynced subfolder nested, with its notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { parent, subfolder, neverSent, attempted, uploaded, chat } =
    parentWithUnsyncedSubfolder(db);

  const restored = db.restoreFolderAfterDeniedDelete(parent.id);

  assert.equal(restored.success, true);
  assert.deepEqual(
    restored.subfolders.map((folder) => folder.id),
    [subfolder.id]
  );
  const row = rawFolder(db, subfolder.id);
  assert.equal(row.deleted_at, null);
  assert.equal(row.parent_folder_id, parent.id);
  assert.equal(row.sync_status, "pending");
  for (const note of [neverSent, attempted, uploaded]) {
    const noteRow = rawNote(db, note.id);
    assert.equal(noteRow.deleted_at, null);
    assert.equal(noteRow.folder_id, subfolder.id);
    assert.ok(restored.notes.some((restoredNote) => restoredNote.id === note.id));
  }
  assert.equal(rawNote(db, uploaded.id).sync_status, "synced");
  assert.equal(db.getAgentConversation(chat.id).deleted_at, null);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM optimistic_folder_delete_rows").get().count,
    0
  );
});

test("a confirmed delete removes the unsynced subfolder and tombstones what the server may hold", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { parent, parentNote, subfolder, neverSent, attempted, uploaded, chat } =
    parentWithUnsyncedSubfolder(db);

  const result = db.hardDeleteFolder(parent.id);

  assert.equal(result.success, true);
  assert.equal(rawFolder(db, parent.id), null);
  assert.equal(rawFolder(db, subfolder.id), null);
  assert.equal(rawNote(db, parentNote.id), null, "the parent's cascade covers its own notes");
  assert.equal(rawNote(db, neverSent.id), null);
  assert.deepEqual(db.getConversationsForNote(neverSent.id), []);
  assert.ok(!db.getAgentConversations().some((conversation) => conversation.id === chat.id));

  for (const note of [attempted, uploaded]) {
    const tombstone = rawNote(db, note.id);
    assert.ok(tombstone.deleted_at, `${note.title} keeps a tombstone`);
    assert.equal(tombstone.folder_id, null);
    assert.equal(tombstone.sync_status, "pending");
  }
  assert.deepEqual(
    db.getPendingNoteDeletes().map((note) => note.id),
    [uploaded.id]
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM optimistic_folder_delete_rows").get().count,
    0
  );
});

test("a restart with a parent's delete pending keeps the unsynced subfolder restorable", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { parent, subfolder, neverSent, chat } = parentWithUnsyncedSubfolder(db);

  db.db.close();
  const reopened = new DatabaseManager();
  t.after(() => reopened.db.close());
  reopened.setActiveAccountId("test-account");
  reopened._removeNeverSyncedTombstones();

  assert.ok(rawFolder(reopened, subfolder.id).deleted_at);
  assert.ok(rawNote(reopened, neverSent.id).deleted_at, "journaled rows survive the migration");
  assert.deepEqual(
    reopened.getPendingFolderDeletes().map((folder) => folder.id),
    [parent.id]
  );

  assert.equal(reopened.restoreFolderAfterDeniedDelete(parent.id).success, true);
  assert.equal(rawFolder(reopened, subfolder.id).parent_folder_id, parent.id);
  assert.equal(rawNote(reopened, neverSent.id).deleted_at, null);
  assert.equal(reopened.getAgentConversation(chat.id).deleted_at, null);
});

test("a name clash says where the name is already used", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const client = db.createFolder("Client A").folder;
  const quarter = db.createFolder("2024", null, client.id).folder;
  const other = db.createFolder("Client B").folder;
  const plans = db.createFolder("Plans").folder;
  const notes = db.createFolder("Notes", null, plans.id).folder;
  db.createFolder("Notes", team.id);

  const nestedClash = {
    success: false,
    error: "A folder with that name already exists",
    takenName: "2024",
    takenInFolderId: client.id,
  };
  assert.deepEqual(db.createFolder("2024", null, other.id), nestedClash);
  assert.deepEqual(db.createFolder("2024"), nestedClash);
  assert.deepEqual(db.renameFolder(other.id, "2024"), nestedClash);
  assert.deepEqual(db.createFolder("Client A", null, other.id), {
    success: false,
    error: "A folder with that name already exists",
    takenName: "Client A",
    takenInFolderId: null,
  });
  // The clash is with the subfolder a parent would bring along.
  const moved = db.moveFolderToSpace(plans.id, team.id);
  assert.equal(moved.success, false);
  assert.equal(moved.takenName, notes.name);
  assert.equal(moved.takenInFolderId, null);
  assert.equal(quarter.parent_folder_id, client.id);
});

test("a subfolder name taken meanwhile restores it under a free name, with its parent", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { parent, subfolder } = parentWithUnsyncedSubfolder(db);
  // The hidden row blocks its name in the UI, so the clash arrives from a pull.
  db.db.prepare("UPDATE folders SET name = 'Elsewhere' WHERE id = ?").run(subfolder.id);
  db.createFolder("Q1");
  db.db.prepare("UPDATE folders SET name = 'Q1' WHERE id = ?").run(subfolder.id);

  const restored = db.restoreFolderAfterDeniedDelete(parent.id);

  assert.equal(restored.success, true);
  assert.equal(rawFolder(db, parent.id).deleted_at, null, "the parent isn't kept hidden");
  const back = rawFolder(db, subfolder.id);
  assert.equal(back.deleted_at, null);
  assert.equal(back.name, "Q1 (2)");
  assert.equal(back.parent_folder_id, parent.id);
});

test("a teamspace parent's own name clash still refuses, and leaves the delete held", (t) => {
  const db = createDb(t);
  if (!db) return;
  // A Private parent comes back renamed instead; a teamspace folder's name is
  // the team's, so its clash waits for the user.
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const { parent, subfolder } = parentWithUnsyncedSubfolder(db, team.id);
  const parentName = rawFolder(db, parent.id).name;
  db.db.prepare("UPDATE folders SET name = 'Elsewhere' WHERE id = ?").run(parent.id);
  db.createFolder(parentName, team.id);
  db.db.prepare("UPDATE folders SET name = ? WHERE id = ?").run(parentName, parent.id);

  const restored = db.restoreFolderAfterDeniedDelete(parent.id);

  assert.equal(restored.success, false);
  assert.equal(restored.reason, "name-taken");
  assert.ok(rawFolder(db, parent.id).deleted_at);
  assert.ok(rawFolder(db, subfolder.id).deleted_at);
});

test("a pulled delete of a folder the cloud never linked keeps its uploaded notes live", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  const uploaded = syncedNote(db, "Uploaded", folder.id);

  const result = db.hardDeleteFolder(folder.id, { preserveDirtyNotes: true });

  assert.deepEqual(result.noteIds, [], "its mirror file must not be deleted");
  assert.deepEqual(result.preservedNotes, []);
  assert.deepEqual(
    result.unfiledNotes.map((note) => note.id),
    [uploaded.id]
  );
  const kept = rawNote(db, uploaded.id);
  assert.equal(kept.deleted_at, null, "nobody chose to delete this note");
  assert.equal(kept.folder_id, null);
  assert.equal(kept.sync_status, "synced", "nothing is queued, so no DELETE goes up");
  assert.equal(kept.client_note_id, uploaded.client_note_id);
});

test("this device's own delete of a never-synced folder still tombstones its uploaded notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  const uploaded = syncedNote(db, "Uploaded", folder.id);

  db.deleteFolder(folder.id);

  const tombstone = rawNote(db, uploaded.id);
  assert.ok(tombstone.deleted_at);
  assert.equal(tombstone.sync_status, "pending");
});

test("a pulled delete unfiles a note still sending its folder link, without forking it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  db.markFolderSynced(folder.id, "cloud-client");
  const linking = syncedNote(db, "Linking", folder.id, { sync_status: "folder_link_pending" });

  const result = db.hardDeleteFolder(folder.id, { preserveDirtyNotes: true });

  assert.deepEqual(result.preservedNotes, []);
  const kept = rawNote(db, linking.id);
  assert.equal(kept.folder_id, null);
  assert.equal(kept.sync_status, "synced");
  assert.equal(kept.cloud_id, "cloud-Linking", "the same cloud note, not a copy");
});

test("relocating a folder the cloud never linked keeps its uploaded notes on this device", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const folder = db.createFolder("Client", team.id).folder;
  const uploaded = syncedNote(db, "Uploaded", folder.id);
  db.db.prepare("UPDATE notes SET space_id = ? WHERE id = ?").run(team.id, uploaded.id);

  const result = db.relocateRevokedFolder(folder.id, db.getPrivateSpaceId(), false);

  assert.equal(result.success, true);
  assert.deepEqual(result.deletedNoteIds, []);
  const kept = rawNote(db, uploaded.id);
  assert.equal(kept.deleted_at, null);
  assert.equal(kept.folder_id, null);
  assert.equal(kept.space_id, team.id, "it's still the cloud's note in that space");
});

test("revoking a space settles a held parent and its unsynced subfolder in any order", (t) => {
  for (const reversed of [false, true]) {
    const db = createDb(t);
    if (!db) return;
    const team = createTestTeamSpace(db, { name: "Growth" }).space;
    const parent = db.createFolder("Plans", team.id).folder;
    db.markFolderSynced(parent.id, "cloud-plans");
    const subfolder = db.createFolder("Q1", team.id, parent.id).folder;
    const unsent = db.saveNote("Unsent", "keep", "personal", null, null, subfolder.id).note;
    assert.equal(db.deleteFolder(parent.id).success, true);
    if (reversed) {
      const rows = db.db.prepare("SELECT * FROM optimistic_folder_delete_rows").all();
      db.db.prepare("DELETE FROM optimistic_folder_delete_rows").run();
      const insert = db.db.prepare(
        "INSERT INTO optimistic_folder_delete_rows (folder_id, entity_type, entity_id, original_sync_status, original_deleted_at, original_updated_at) VALUES (?, ?, ?, ?, ?, ?)"
      );
      for (const row of rows.reverse()) {
        insert.run(
          row.folder_id,
          row.entity_type,
          row.entity_id,
          row.original_sync_status,
          row.original_deleted_at,
          row.original_updated_at
        );
      }
    }

    assert.equal(db.purgeSpace(team.id).success, true);
    const kept = db.getNote(unsent.id);
    assert.equal(kept.deleted_at, null);
    assert.equal(kept.space_id, db.getPrivateSpaceId());
  }
});

test("a never-synced folder finalizes now, but a note the server may hold keeps a tombstone", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Offline").folder;
  const neverSent = db.saveNote("Never sent", "local", "personal", null, null, folder.id).note;
  const uploaded = syncedNote(db, "Uploaded", folder.id);
  const attempted = db.saveNote("Attempted", "maybe", "personal", null, null, folder.id).note;
  db.markNoteCreatesAttempted([attempted.client_note_id]);

  const result = db.deleteFolder(folder.id);

  assert.equal(result.success, true);
  assert.equal(rawFolder(db, folder.id), null);
  assert.equal(rawNote(db, neverSent.id), null);
  assert.deepEqual(result.noteIds.sort(), [neverSent.id, uploaded.id, attempted.id].sort());
  for (const note of [uploaded, attempted]) {
    const tombstone = rawNote(db, note.id);
    assert.ok(tombstone.deleted_at);
    assert.equal(tombstone.folder_id, null);
    assert.equal(tombstone.sync_status, "pending");
  }
  assert.deepEqual(
    db.getPendingNoteDeletes().map((note) => note.id),
    [uploaded.id]
  );
});

test("getSubfolders, delete and move skip a child sitting in another space", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const parent = db.createFolder("Client").folder;
  const stray = db.createFolder("Stray", team.id).folder;
  const note = db.saveNote("Stray note", "keep", "personal", null, null, stray.id).note;
  db.db.prepare("UPDATE folders SET parent_folder_id = ? WHERE id = ?").run(parent.id, stray.id);
  const shown = db.createFolder("Shown", null, parent.id).folder;

  assert.deepEqual(
    db.getSubfolders(parent.id).map((folder) => folder.id),
    [shown.id]
  );

  const otherTeam = createTestTeamSpace(db, { name: "Other" }).space;
  const moved = db.moveFolderToSpace(parent.id, otherTeam.id);
  assert.equal(moved.success, true);
  assert.equal(rawFolder(db, stray.id).space_id, team.id, "the stray stays where it is");
  assert.equal(rawFolder(db, shown.id).space_id, otherTeam.id);

  const deleted = db.deleteFolder(parent.id);
  assert.equal(deleted.success, true);
  assert.deepEqual(deleted.folderIds.sort(), [shown.id, parent.id].sort());
  const survivor = rawFolder(db, stray.id);
  assert.equal(survivor.deleted_at, null);
  assert.equal(survivor.parent_folder_id, null, "the foreign key lets go of the deleted parent");
  assert.equal(rawNote(db, note.id).deleted_at, null);
});

test("a folder's first cloud id queues its uploaded notes once, without touching updated_at", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  const uploaded = syncedNote(db, "Uploaded", folder.id, { updated_at: "2026-01-01 00:00:00" });
  const draft = db.saveNote("Draft", "unsent", "personal", null, null, folder.id).note;
  const tombstone = syncedNote(db, "Tombstone", folder.id, {
    deleted_at: "2026-01-01 00:00:00",
    sync_status: "pending",
  });
  const elsewhere = syncedNote(db, "Elsewhere", null);
  const noBase = syncedNote(db, "No base", folder.id, { cloud_updated_at: null });

  const result = db.acknowledgeFolderCreate(
    folder.id,
    db.getFolderByClientId(folder.client_folder_id),
    null,
    folder.client_folder_id,
    "cloud-client",
    "2026-06-01T00:00:00.000Z"
  );
  assert.equal(result.outcome, "synced");

  const queued = rawNote(db, uploaded.id);
  assert.equal(queued.sync_status, "folder_link_pending");
  assert.equal(queued.updated_at, "2026-01-01 00:00:00");
  assert.equal(rawNote(db, draft.id).sync_status, "pending");
  assert.equal(rawNote(db, tombstone.id).sync_status, "pending");
  assert.equal(rawNote(db, elsewhere.id).sync_status, "synced");
  assert.equal(rawNote(db, noBase.id).sync_status, "synced", "its PATCH would have no guard");
  assert.ok(db.getPendingNotes().some((note) => note.id === uploaded.id));

  db.db.prepare("UPDATE notes SET sync_status = 'synced' WHERE id = ?").run(uploaded.id);
  db.renameFolder(folder.id, "Client renamed");
  const again = db.acknowledgeFolderCreate(
    folder.id,
    db.getFolderByClientId(folder.client_folder_id),
    "cloud-client",
    folder.client_folder_id,
    "cloud-client",
    "2026-06-02T00:00:00.000Z"
  );
  assert.equal(again.outcome, "synced");
  assert.equal(rawNote(db, uploaded.id).sync_status, "synced", "only the first cloud id queues");
});

test("a folder adopting a cloud row on a name collision queues its uploaded notes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const team = createTestTeamSpace(db, { name: "Growth" }).space;
  const local = db.createFolder("Plans", team.id).folder;
  const uploaded = syncedNote(db, "Uploaded", local.id);

  db.upsertFolderFromCloud(
    {
      id: "cloud-plans",
      client_folder_id: "client-from-elsewhere",
      name: "Plans",
      sort_order: 0,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-02T00:00:00.000Z",
    },
    team.id
  );

  assert.equal(rawFolder(db, local.id).cloud_id, "cloud-plans");
  assert.equal(rawNote(db, uploaded.id).sync_status, "folder_link_pending");
});

test("a local edit turns a queued folder link into an ordinary pending note", (t) => {
  const db = createDb(t);
  if (!db) return;
  const folder = db.createFolder("Client").folder;
  const uploaded = syncedNote(db, "Uploaded", folder.id, { sync_status: "folder_link_pending" });

  db.markNoteSyncError(uploaded.id);
  assert.equal(rawNote(db, uploaded.id).sync_status, "folder_link_pending");

  db.updateNote(uploaded.id, { title: "Edited" });
  assert.equal(rawNote(db, uploaded.id).sync_status, "pending");
});

test("a pulled copy with no folder keeps a queued link and the folder that owes it", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateSpaceId = db.getPrivateSpaceId();
  const linked = db.createFolder("Linked").folder;
  db.markFolderSynced(linked.id, "cloud-linked");
  const queued = syncedNote(db, "Queued", linked.id, { sync_status: "folder_link_pending" });
  const waiting = db.createFolder("Waiting").folder;
  const unfiled = syncedNote(db, "Unfiled", waiting.id);
  const filedElsewhere = syncedNote(db, "Moved", linked.id);
  const copy = (note, extra = {}) => ({
    id: note.cloud_id,
    client_note_id: note.client_note_id,
    title: `${note.title} v2`,
    content: "newer",
    folder_id: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-06-01T00:00:00.000Z",
    ...extra,
  });

  db.upsertNoteFromCloud(copy(queued), null, privateSpaceId);
  const queuedRow = rawNote(db, queued.id);
  assert.equal(queuedRow.title, "Queued v2");
  assert.equal(queuedRow.folder_id, linked.id);
  assert.equal(queuedRow.sync_status, "folder_link_pending");

  db.upsertNoteFromCloud(copy(unfiled), null, privateSpaceId);
  assert.equal(rawNote(db, unfiled.id).folder_id, waiting.id);
  assert.equal(rawNote(db, unfiled.id).sync_status, "synced");

  db.upsertNoteFromCloud(copy(filedElsewhere), null, privateSpaceId);
  assert.equal(rawNote(db, filedElsewhere.id).folder_id, null, "a linked folder's note follows");
});

test("a re-parent still applies after the page's tombstone nulled the old parent, but no other change does", (t) => {
  const db = createDb(t);
  if (!db) return;
  const oldParent = db.createFolder("Old").folder;
  const newParent = db.createFolder("New").folder;
  const child = db.createFolder("Child", null, oldParent.id).folder;
  db.markFolderSynced(oldParent.id, "c-old");
  db.markFolderSynced(newParent.id, "c-new");
  db.markFolderSynced(child.id, "c-child");
  const snapshot = rawFolder(db, child.id);
  db.db
    .prepare("UPDATE folders SET sync_status = 'synced' WHERE id IN (?, ?, ?)")
    .run(oldParent.id, newParent.id, child.id);
  const synced = { ...snapshot, sync_status: "synced" };

  // The parent is still a live folder here, so a NULL parent is a real change.
  db.db.prepare("UPDATE folders SET parent_folder_id = NULL WHERE id = ?").run(child.id);
  db.applyCloudFolderParents([{ cloudId: "c-child", parentCloudId: "c-new", snapshot: synced }]);
  assert.equal(rawFolder(db, child.id).parent_folder_id, null);

  // Another column moved too: stale, whatever happened to the parent.
  db.hardDeleteFolder(oldParent.id);
  db.db.prepare("UPDATE folders SET name = 'Renamed' WHERE id = ?").run(child.id);
  db.applyCloudFolderParents([{ cloudId: "c-child", parentCloudId: "c-new", snapshot: synced }]);
  assert.equal(rawFolder(db, child.id).parent_folder_id, null);

  db.db.prepare("UPDATE folders SET name = 'Child' WHERE id = ?").run(child.id);
  db.applyCloudFolderParents([{ cloudId: "c-child", parentCloudId: "c-new", snapshot: synced }]);
  assert.equal(rawFolder(db, child.id).parent_folder_id, newParent.id);
});

test("applyCloudFolderParents returns un-nests before nests", (t) => {
  const db = createDb(t);
  if (!db) return;
  const top = db.createFolder("Top").folder;
  const middle = db.createFolder("Middle").folder;
  const leaf = db.createFolder("Leaf", null, middle.id).folder;
  for (const [folder, cloudId] of [
    [top, "c-top"],
    [middle, "c-middle"],
    [leaf, "c-leaf"],
  ]) {
    db.markFolderSynced(folder.id, cloudId);
  }

  const changed = db.applyCloudFolderParents([
    { cloudId: "c-middle", parentCloudId: "c-top", snapshot: rawFolder(db, middle.id) },
  ]);

  assert.deepEqual(
    changed.map((folder) => [folder.id, folder.parent_folder_id]),
    [
      [leaf.id, null],
      [middle.id, top.id],
    ]
  );
});

test("a backfill link adopts a pending row with no parent, and only that", (t) => {
  const db = createDb(t);
  if (!db) return;
  const parent = db.createFolder("Parent").folder;
  const other = db.createFolder("Other").folder;
  const flat = db.createFolder("Flat").folder;
  const nested = db.createFolder("Nested", null, other.id).folder;
  for (const [folder, cloudId] of [
    [parent, "c-parent"],
    [other, "c-other"],
    [flat, "c-flat"],
    [nested, "c-nested"],
  ]) {
    db.markFolderSynced(folder.id, cloudId);
  }
  db.renameFolder(flat.id, "Flat renamed");
  db.renameFolder(nested.id, "Nested renamed");
  const link = (cloudId, folder, adoptIfPending) => ({
    cloudId,
    parentCloudId: "c-parent",
    snapshot: rawFolder(db, folder.id),
    adoptIfPending,
  });

  db.applyCloudFolderParents([link("c-flat", flat, false)]);
  assert.equal(
    rawFolder(db, flat.id).parent_folder_id,
    null,
    "an ordinary pull keeps pending rows"
  );

  db.applyCloudFolderParents([link("c-flat", flat, true), link("c-nested", nested, true)]);
  const adopted = rawFolder(db, flat.id);
  assert.equal(adopted.parent_folder_id, parent.id);
  assert.equal(adopted.sync_status, "pending");
  assert.equal(adopted.name, "Flat renamed");
});

// Private spaces per workspace and account (Task 2).

// A device nobody has signed in to yet: no account rows, signed out.
function createFreshDeviceDb(t) {
  const db = createDb(t);
  if (!db) return null;
  db.setActiveAccountId(null);
  db.db.prepare("DELETE FROM device_accounts").run();
  t.after(() => {
    if (db.db.open) db.db.close();
  });
  return db;
}

function spaceIdentity(sqlite, id) {
  return {
    ...sqlite
      .prepare("SELECT kind, account_id, workspace_id, deleted_at FROM spaces WHERE id = ?")
      .get(id),
  };
}

function privateSpaceIds(db) {
  return db
    .getSpaces()
    .filter((space) => space.kind === "private")
    .map((space) => space.id);
}

function chatRow(sqlite, id) {
  return {
    ...sqlite
      .prepare("SELECT space_id, folder_id, account_id FROM agent_conversations WHERE id = ?")
      .get(id),
  };
}

function signIn(db, accountId, scope = null) {
  db.setActiveAccountId(accountId);
  if (scope) db.setActiveWorkspaceScope(scope);
}

const W2_ACTIVE = { activeWorkspaceId: "w2", defaultWorkspaceId: "w1" };
const W1_ACTIVE = { activeWorkspaceId: "w1", defaultWorkspaceId: "w1" };

test("getPrivateSpaceId resolves the active workspace's private space for the active account", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", W2_ACTIVE);

  const w2 = db.getPrivateSpaceId();
  assert.deepEqual(spaceIdentity(db.db, w2), {
    kind: "private",
    account_id: "a",
    workspace_id: "w2",
    deleted_at: null,
  });
  assert.equal(db.getPrivateSpaceId(), w2, "made once");
  assert.equal(db.getPrivateSpaceId("w2"), w2);

  db.setActiveWorkspaceScope(W1_ACTIVE);
  const pending = db.getPrivateSpaceId();
  assert.equal(
    pending,
    pendingRowId(db.db, "a"),
    "the default workspace starts as the pending row"
  );
  assert.equal(db.getDefaultPrivateSpaceId(), pending);
  assert.equal(db.getPrivateSpaceId("w2"), w2, "a named workspace wins over the active one");
  db.setActiveWorkspaceScope({ activeWorkspaceId: null, defaultWorkspaceId: null });
  assert.equal(db.getPrivateSpaceId(), pending, "an unknown workspace resolves to the default row");

  db.setActiveWorkspaceScope(W1_ACTIVE);
  db.bindDefaultPrivateSpace("w1");
  assert.equal(db.getPrivateSpaceId(), pending, "the same row, now bound");
  assert.equal(db.getDefaultPrivateSpaceId(), pending);
  assert.deepEqual(spaceIdentity(db.db, pending), {
    kind: "private",
    account_id: "a",
    workspace_id: "w1",
    deleted_at: null,
  });
  assert.equal(pendingRowId(db.db, "a"), undefined);

  // Another account starts from its own default, never the last account's workspaces.
  signIn(db, "b");
  const bDefault = db.getPrivateSpaceId();
  assert.deepEqual(spaceIdentity(db.db, bDefault), {
    kind: "private",
    account_id: "b",
    workspace_id: null,
    deleted_at: null,
  });
});

// D40, D43: a login or start-minimized launch has no control panel to publish a scope, so main
// starts from the account's last accepted one; the bridge's next publish still wins.
test("a launch with no published scope files a meeting note into the last active workspace's Private", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", W2_ACTIVE);
  db.bindDefaultPrivateSpace("w1");
  const w2 = db.getPrivateSpaceId();
  const w1 = db.getDefaultPrivateSpaceId();
  db.db.close();

  const relaunched = new DatabaseManager();
  t.after(() => {
    if (relaunched.db.open) relaunched.db.close();
  });
  relaunched.setActiveAccountId("a", { atLaunch: true });
  assert.equal(relaunched.activeWorkspaceId, "w2");
  assert.equal(relaunched.defaultWorkspaceId, "w1");
  const meeting = relaunched.saveNote("Standup", "", "meeting").note;
  assert.equal(
    meeting.space_id,
    w2,
    "the meeting lands where the workspace the user left shows it"
  );
  assert.equal(relaunched.getDefaultPrivateSpaceId(), w1);

  relaunched.setActiveWorkspaceScope(W1_ACTIVE);
  assert.equal(relaunched.getPrivateSpaceId(), w1, "the bridge's publish overrides it");
});

// D43: an account change in a running session lands the renderer on the default workspace (it
// forgets its own saved choice), so main forgets the workspaces too until the bridge publishes.
test("an account change in a running session files into the default's Private until a publish", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", W2_ACTIVE);
  db.bindDefaultPrivateSpace("w1");
  const w2 = db.getPrivateSpaceId();
  const w1 = db.getDefaultPrivateSpaceId();

  for (const away of [null, "b"]) {
    const label = away ? "back from another account" : "signed out and in again";
    signIn(db, away);
    signIn(db, "a");
    assert.equal(db.activeWorkspaceId, null, label);
    assert.equal(db.defaultWorkspaceId, null, label);
    const meeting = db.saveNote("Standup", "", "meeting").note;
    assert.equal(meeting.space_id, w1, `${label}: where the open workspace shows it`);
    db.setActiveWorkspaceScope(W2_ACTIVE);
    assert.equal(db.getPrivateSpaceId(), w2, `${label}: the publish moves it on`);
  }
});

test("an account's saved workspace scope never applies to another account", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", W2_ACTIVE);
  const aW2 = db.getPrivateSpaceId();

  signIn(db, "b");
  assert.equal(db.activeWorkspaceId, null);
  assert.equal(db.defaultWorkspaceId, null);
  signIn(db, null);
  assert.equal(db.activeWorkspaceId, null, "signed out has no workspace scope");
  db.db.close();

  const asB = relaunch(t);
  asB.setActiveAccountId("b", { atLaunch: true });
  assert.equal(asB.activeWorkspaceId, null, "a launch as B restores nothing of A's");
  assert.equal(asB.defaultWorkspaceId, null);
  const bNote = asB.saveNote("B's meeting", "", "meeting").note;
  assert.notEqual(bNote.space_id, aW2);
  assert.equal(spaceIdentity(asB.db, bNote.space_id).account_id, "b");
  asB.db.close();

  const asA = relaunch(t);
  asA.setActiveAccountId("a", { atLaunch: true });
  assert.equal(asA.activeWorkspaceId, "w2", "A's launch gets its own back");
  assert.equal(asA.getPrivateSpaceId(), aW2);
});

test("deleting an account forgets its saved workspace scope", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", W2_ACTIVE);
  db.deleteAccountData("a");
  db.db.close();

  const relaunched = relaunch(t);
  relaunched.setActiveAccountId("a", { atLaunch: true });
  assert.equal(relaunched.activeWorkspaceId, null);
  assert.equal(relaunched.defaultWorkspaceId, null);
});

// A workspace the account has lost since only costs a Private row the next successful list
// relocates (D18); nothing refuses to start.
test("a saved scope naming a workspace the account lost still starts", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", { activeWorkspaceId: "gone", defaultWorkspaceId: "w1" });
  db.bindDefaultPrivateSpace("w1");
  db.db.close();

  const relaunched = new DatabaseManager();
  t.after(() => {
    if (relaunched.db.open) relaunched.db.close();
  });
  relaunched.setActiveAccountId("a", { atLaunch: true });
  const note = relaunched.saveNote("Call", "", "meeting").note;
  assert.equal(spaceIdentity(relaunched.db, note.space_id).workspace_id, "gone");
  assert.equal(relaunched.relocatePrivateSpace("gone").notes, 1);
  assert.equal(relaunched.getNote(note.id).space_id, relaunched.getDefaultPrivateSpaceId());
});

test("signed out resolves the stand-in", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  db.setActiveWorkspaceScope(W2_ACTIVE);

  assert.equal(db.getPrivateSpaceId(), standInId);
  assert.equal(db.getPrivateSpaceId("w2"), standInId);
  assert.equal(db.getDefaultPrivateSpaceId(), standInId);
  db.bindDefaultPrivateSpace("w1");
  assert.deepEqual(privateRows(db.db), [{ id: standInId, account_id: null, workspace_id: null }]);
  assert.equal(db.saveNote("Signed out", "").note.space_id, standInId);
});

test("getSpaces lists only the active account's private spaces", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  signIn(db, "a", W2_ACTIVE);
  const aW2 = db.getPrivateSpaceId();
  const aDefault = db.getDefaultPrivateSpaceId();
  signIn(db, "b");
  const bDefault = db.getPrivateSpaceId();

  signIn(db, "a", W2_ACTIVE);
  assert.deepEqual(privateSpaceIds(db), [aW2, aDefault], "the active workspace's Private first");
  db.setActiveWorkspaceScope(W1_ACTIVE);
  assert.deepEqual(privateSpaceIds(db), [aDefault, aW2]);
  assert.equal(db.getSpace(bDefault), null);
  assert.equal(db.getSpace(standInId), null);

  signIn(db, "b");
  assert.deepEqual(privateSpaceIds(db), [bDefault]);
  assert.equal(db.getSpace(aW2), null);
  assert.equal(db.getSpace(aDefault), null);

  signIn(db, null);
  assert.deepEqual(privateSpaceIds(db), [standInId]);
  assert.equal(db.getSpace(standInId).id, standInId);
  assert.equal(db.getSpace(aDefault), null);
  assert.equal(db.getSpace(bDefault), null);
});

test("NULL-account private notes are visible only while signed out", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const signedOut = db.saveNote("Signed out", "").note;
  assert.equal(signedOut.space_id, standInId);
  assert.equal(signedOut.account_id, null);
  assert.ok(db.getNote(signedOut.id));
  assert.ok(db.getFolders().some((folder) => folder.space_id === standInId));

  signIn(db, "a", W1_ACTIVE);
  assert.equal(db.getNote(signedOut.id), null);
  assert.deepEqual(
    db.getNotes(null, 100).map((note) => note.id),
    []
  );
  assert.equal(
    db.getFolders().some((folder) => folder.space_id === standInId),
    false,
    "the stand-in's folders are hidden too"
  );
  assert.equal(db.getMeetingsFolder(standInId), null);
  assert.throws(() =>
    db.saveNote("Into the stand-in", "", "personal", null, null, null, standInId)
  );
  const own = db.saveNote("A's note", "").note;
  assert.equal(own.account_id, "a");

  signIn(db, null);
  assert.ok(db.getNote(signedOut.id));
  assert.equal(db.getNote(own.id), null, "signed out never sees an account's notes");
});

test("bindDefaultPrivateSpace merges into an existing row for that workspace", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", { activeWorkspaceId: null, defaultWorkspaceId: null });
  const pending = db.getPrivateSpaceId();
  const pendingMeeting = db.saveNote("Before the list loaded", "", "meeting").note;
  const pendingIdea = db.saveNote("An idea", "").note;
  // A default folder some cloud holds can't just disappear: it stays, renamed.
  db.db
    .prepare("UPDATE folders SET cloud_id = 'cloud-personal' WHERE id = ?")
    .run(pendingIdea.folder_id);
  const pendingProjects = db.createFolder("Projects").folder;
  const meetingsChat = seedChat(db.db, {
    title: "Meetings chat",
    accountId: "a",
    spaceId: pending,
    folderId: pendingMeeting.folder_id,
  });
  const pendingChat = seedChat(db.db, { title: "Root chat", accountId: "a", spaceId: pending });
  const folderChat = seedChat(db.db, {
    title: "Projects chat",
    accountId: "a",
    spaceId: pending,
    folderId: pendingProjects.id,
  });

  // The active workspace was known before the default was.
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w1", defaultWorkspaceId: null });
  const w1 = db.getPrivateSpaceId();
  assert.notEqual(w1, pending);
  const w1Meeting = db.saveNote("After", "", "meeting").note;
  const w1PersonalBefore = db.db
    .prepare("SELECT id FROM folders WHERE space_id = ? AND name = 'Personal' AND is_default = 1")
    .get(w1).id;
  const w1Projects = db.createFolder("Projects").folder;
  const before = noteRow(db.db, pendingMeeting.id);

  db.bindDefaultPrivateSpace("w1");

  assert.ok(spaceIdentity(db.db, pending).deleted_at, "the pending row is retired");
  assert.equal(db.getDefaultPrivateSpaceId(), w1);
  // Default folders fold into the target's own: one Meetings, one Personal.
  assert.deepEqual(noteRow(db.db, pendingMeeting.id), {
    ...before,
    space_id: w1,
    folder_id: w1Meeting.folder_id,
  });
  assert.equal(folderRow(db.db, pendingMeeting.folder_id), undefined, "the emptied default goes");
  assert.deepEqual(chatRow(db.db, meetingsChat), {
    space_id: w1,
    folder_id: w1Meeting.folder_id,
    account_id: "a",
  });
  const kept = folderRow(db.db, w1Meeting.folder_id);
  assert.deepEqual(
    { name: kept.name, is_default: kept.is_default, space_id: kept.space_id },
    { name: "Meetings", is_default: 1, space_id: w1 }
  );
  assert.equal(db.getMeetingsFolder().id, w1Meeting.folder_id);
  // The cloud-linked Personal survives and takes the place of w1's unlinked one.
  assert.equal(folderRow(db.db, w1PersonalBefore), undefined, "the unlinked default goes");
  assert.equal(noteRow(db.db, pendingIdea.id).folder_id, pendingIdea.folder_id);
  const cloudPersonal = folderRow(db.db, pendingIdea.folder_id);
  assert.deepEqual(
    {
      name: cloudPersonal.name,
      is_default: cloudPersonal.is_default,
      space_id: cloudPersonal.space_id,
      cloud_id: cloudPersonal.cloud_id,
    },
    { name: "Personal", is_default: 1, space_id: w1, cloud_id: "cloud-personal" }
  );
  assert.deepEqual(accountFolderNames(db.db, "a"), ["Meetings", "Personal", "Projects"]);
  // Both rows are the same Private (D41): every namesake folds, never a " (2)".
  assert.equal(folderRow(db.db, pendingProjects.id), undefined, "the emptied namesake goes");
  assert.equal(folderRow(db.db, w1Projects.id).name, "Projects");
  assert.deepEqual(chatRow(db.db, pendingChat), { space_id: w1, folder_id: null, account_id: "a" });
  assert.deepEqual(chatRow(db.db, folderChat), {
    space_id: w1,
    folder_id: w1Projects.id,
    account_id: "a",
  });
  assert.deepEqual(privateSpaceIds(db), [w1]);
  assertEveryRowInItsFolderSpace(db.db);
});

// D41: a Private made for the active workspace while main couldn't tell it is the default, then
// bound as the default, is the same Private as the pending row. Its folders and the pending row's
// become one each, notes and chats together; a cloud-linked folder survives the fold.
test("the default's bind folds same-named folders into one instead of renaming them", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", { activeWorkspaceId: null, defaultWorkspaceId: null });
  const pending = db.getPrivateSpaceId();
  const pendingProjects = db.createFolder("Projects").folder;
  const early = db.saveNote("Early", "", "personal", null, null, pendingProjects.id).note;
  const pendingArchive = db.createFolder("Archive").folder;
  db.markFolderSynced(pendingArchive.id, "cloud-archive");
  const archived = db.saveNote("Old", "", "personal", null, null, pendingArchive.id).note;
  const pendingChat = seedChat(db.db, {
    title: "Projects chat",
    accountId: "a",
    spaceId: pending,
    folderId: pendingProjects.id,
  });

  db.setActiveWorkspaceScope({ activeWorkspaceId: "w1", defaultWorkspaceId: null });
  const w1 = db.getPrivateSpaceId();
  assert.notEqual(w1, pending);
  const w1Projects = db.createFolder("Projects").folder;
  const late = db.saveNote("Late", "", "personal", null, null, w1Projects.id).note;
  const w1Archive = db.createFolder("Archive").folder;
  const filed = db.saveNote("Filed", "", "personal", null, null, w1Archive.id).note;

  db.bindDefaultPrivateSpace("w1");

  assert.deepEqual(accountFolderNames(db.db, "a"), ["Archive", "Projects"]);
  assert.equal(noteRow(db.db, early.id).folder_id, w1Projects.id);
  assert.equal(noteRow(db.db, late.id).folder_id, w1Projects.id);
  assert.equal(noteRow(db.db, early.id).space_id, w1);
  assert.deepEqual(chatRow(db.db, pendingChat), {
    space_id: w1,
    folder_id: w1Projects.id,
    account_id: "a",
  });
  // The cloud-linked Archive survives and takes the unlinked one's notes.
  assert.equal(folderRow(db.db, w1Archive.id), undefined);
  assert.equal(noteRow(db.db, filed.id).folder_id, pendingArchive.id);
  assert.equal(noteRow(db.db, archived.id).folder_id, pendingArchive.id);
  assert.equal(folderRow(db.db, pendingArchive.id).space_id, w1);
  assert.equal(folderRow(db.db, pendingArchive.id).cloud_id, "cloud-archive");
  assert.equal(db.defaultWorkspaceId, "w1");
  assertEveryRowInItsFolderSpace(db.db);
});

// A failed bind leaves main's default where it was: setting it first would point every later
// note at a workspace whose Private the rolled-back transaction never bound.
test("a bind that fails leaves main's default workspace unchanged", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", { activeWorkspaceId: null, defaultWorkspaceId: null });
  const pending = db.getPrivateSpaceId();
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w1", defaultWorkspaceId: null });
  db.getPrivateSpaceId();
  t.mock.method(db, "_mergePrivateSpace", () => {
    throw new Error("disk I/O error");
  });
  t.mock.method(debugLogger, "error", () => {});
  assert.throws(() => db.bindDefaultPrivateSpace("w1"), /disk I\/O error/);
  assert.equal(db.defaultWorkspaceId, null);
  db.setActiveWorkspaceScope({ activeWorkspaceId: null, defaultWorkspaceId: null });
  assert.equal(db.getDefaultPrivateSpaceId(), pending, "the pending row is still the default");
});

test("claimSignedOutPrivateNotes moves signed-out notes to the signed-in account's default", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const sqlite = db.db;
  const standInId = db._standInPrivateSpaceId();
  // The account already has an Ideas folder from an earlier session.
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const aIdeas = db.createFolder("Ideas").folder;
  signIn(db, null);

  const seeded = ["Personal", "Meetings", "Videos"].map((name) => seededFolderId(sqlite, name));
  const meeting = db.saveNote("Signed-out meeting", "", "meeting").note;
  const root = seedNote(sqlite, standInId, { title: "At the root", cloudId: "cloud-root" });
  const ideas = db.createFolder("Ideas").folder;
  const idea = db.saveNote("Idea", "", "personal", null, null, ideas.id).note;
  const empty = db.createFolder("Empty").folder;
  const rootChat = db.createAgentConversation("Root chat", null, standInId);
  const meetingsChat = db.createAgentConversation("Meetings chat", null, standInId, seeded[1]);
  const ideasChat = db.createAgentConversation("Ideas chat", null, standInId, ideas.id);
  const legacyChat = seedChat(sqlite, {
    title: "From before attribution",
    accountId: null,
    spaceId: standInId,
    folderId: empty.id,
    legacyUnattributed: 1,
  });

  signIn(db, "a", W1_ACTIVE);
  db.claimSignedOutLocalRows();
  db.claimLegacyRowsOfOnlyAccount();
  assert.deepEqual(db.claimSignedOutPrivateNotes(), { notes: 3, folders: 1 });

  const aMeetings = db.getMeetingsFolder().id;
  assert.notEqual(aMeetings, seeded[1]);
  assert.deepEqual(
    {
      ...sqlite
        .prepare("SELECT space_id, folder_id, account_id FROM notes WHERE id = ?")
        .get(meeting.id),
    },
    { space_id: home, folder_id: aMeetings, account_id: "a" }
  );
  assert.deepEqual(
    {
      ...sqlite
        .prepare("SELECT space_id, folder_id, account_id, cloud_id FROM notes WHERE id = ?")
        .get(root),
    },
    { space_id: home, folder_id: null, account_id: "a", cloud_id: "cloud-root" }
  );
  const movedIdeas = folderRow(sqlite, ideas.id);
  assert.deepEqual(
    {
      space_id: movedIdeas.space_id,
      account_id: movedIdeas.account_id,
      name: movedIdeas.name,
      client_folder_id: movedIdeas.client_folder_id,
    },
    { space_id: home, account_id: "a", name: "Ideas (2)", client_folder_id: ideas.client_folder_id }
  );
  assert.equal(folderRow(sqlite, aIdeas.id).name, "Ideas");
  assert.equal(noteRow(sqlite, idea.id).space_id, home);
  assert.equal(noteRow(sqlite, idea.id).folder_id, ideas.id);
  for (const id of [...seeded, empty.id]) {
    assert.deepEqual(
      { space_id: folderRow(sqlite, id).space_id, account_id: folderRow(sqlite, id).account_id },
      { space_id: standInId, account_id: null },
      `folder ${id} stays in the stand-in`
    );
  }
  assert.deepEqual(chatRow(sqlite, rootChat.id), {
    space_id: home,
    folder_id: null,
    account_id: "a",
  });
  assert.deepEqual(chatRow(sqlite, meetingsChat.id), {
    space_id: home,
    folder_id: aMeetings,
    account_id: "a",
  });
  assert.deepEqual(chatRow(sqlite, ideasChat.id), {
    space_id: home,
    folder_id: ideas.id,
    account_id: "a",
  });
  assert.deepEqual(chatRow(sqlite, legacyChat), {
    space_id: home,
    folder_id: null,
    account_id: "a",
  });
  for (const id of [meeting.id, root, idea.id])
    assert.ok(db.getNote(id), `note ${id} is the account's`);
  assertEveryRowInItsFolderSpace(sqlite);

  assert.deepEqual(db.claimSignedOutPrivateNotes(), { notes: 0, folders: 0 }, "nothing is left");
});

test("claimSignedOutPrivateNotes leaves them on a device another account has used", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  signIn(db, "b");
  signIn(db, null);
  const note = db.saveNote("Signed out", "").note;
  const chat = db.createAgentConversation("Signed-out chat", null, standInId);

  signIn(db, "a", W1_ACTIVE);
  db.claimSignedOutLocalRows();
  assert.deepEqual(db.claimSignedOutPrivateNotes(), { notes: 0, folders: 0 });
  assert.deepEqual(
    { space_id: noteRow(db.db, note.id).space_id, account_id: noteRow(db.db, note.id).account_id },
    { space_id: standInId, account_id: null }
  );
  assert.equal(db.getNote(note.id), null);
  // #2924 gave the chat to this account at sign-in, so it leaves the stand-in.
  assert.deepEqual(chatRow(db.db, chat.id), {
    space_id: db.getDefaultPrivateSpaceId(),
    folder_id: null,
    account_id: "a",
  });

  signIn(db, null);
  assert.ok(db.getNote(note.id), "still there signed out");
});

test("saveNote without a space lands in the active workspace's Private, in its own Meetings folder", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInMeetings = seededFolderId(db.db, "Meetings");
  signIn(db, "a", W2_ACTIVE);
  const w2 = db.getPrivateSpaceId();

  const meeting = db.saveNote("Standup", "", "meeting").note;
  assert.equal(meeting.space_id, w2);
  assert.equal(meeting.account_id, "a");
  const meetings = folderRow(db.db, meeting.folder_id);
  assert.deepEqual(
    {
      name: meetings.name,
      is_default: meetings.is_default,
      space_id: meetings.space_id,
      account_id: meetings.account_id,
    },
    { name: "Meetings", is_default: 1, space_id: w2, account_id: "a" }
  );
  assert.notEqual(meeting.folder_id, standInMeetings);
  assert.equal(db.getMeetingsFolder().id, meeting.folder_id);
  const personal = db.saveNote("Idea", "").note;
  assert.equal(folderRow(db.db, personal.folder_id).name, "Personal");
  assert.equal(personal.space_id, w2);

  // An existing default is reused: nothing is made twice.
  db.ensureDefaultFolders(w2);
  assert.equal(
    db.db
      .prepare(
        "SELECT COUNT(*) AS count FROM folders WHERE space_id = ? AND name IN ('Personal', 'Meetings')"
      )
      .get(w2).count,
    2
  );
  assert.equal(db.createFolder("Projects").folder.space_id, w2);
  const imported = db.importNotes([
    {
      clientNoteId: "granola-1",
      title: "Imported",
      content: "",
      sourceFile: null,
      transcript: null,
      participants: null,
      createdAt: null,
    },
  ]);
  assert.equal(imported.imported, 1);
  assert.equal(
    db.db.prepare("SELECT space_id FROM notes WHERE client_note_id = 'granola-1'").get().space_id,
    w2
  );
  assert.equal(folderRow(db.db, standInMeetings).space_id, db._standInPrivateSpaceId());
});

test("deleteAccountData removes the account's private space rows", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  signIn(db, "b");
  const bNote = db.saveNote("B's note", "").note;
  signIn(db, "a", W2_ACTIVE);
  const aW2 = db.getPrivateSpaceId();
  const aDefault = db.getDefaultPrivateSpaceId();
  const aNote = db.saveNote("A's note", "", "meeting").note;
  const aChat = db.createAgentConversation("A's chat", null, aDefault);

  const result = db.deleteAccountData("a");

  assert.ok(result.deletedNoteIds.includes(aNote.id));
  assert.deepEqual(
    db.db.prepare("SELECT id FROM spaces WHERE account_id = 'a'").all(),
    [],
    "every private row of the account goes"
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM spaces WHERE id IN (?, ?)").get(aW2, aDefault)
      .count,
    0
  );
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS count FROM folders WHERE space_id IN (?, ?)")
      .get(aW2, aDefault).count,
    0
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM agent_conversations WHERE id = ?").get(aChat.id)
      .count,
    0
  );
  assert.ok(noteRow(db.db, bNote.id), "another account's note stays");
  assert.ok(spaceIdentity(db.db, bNote.space_id).kind === "private");
  assert.ok(spaceIdentity(db.db, standInId).kind === "private");
});

// M11: a merge or claim moves a folder whose delete is still held with its own name, so the
// Private it lands in can hold a live folder of that name. A denied delete then brings it back
// under a free name rather than leaving it deleted for good.
test("a denied delete brings a private folder back renamed when its name is taken", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const sqlite = db.db;
  signIn(db, "a", W1_ACTIVE);
  const home = db.getPrivateSpaceId();
  const held = seedFolder(sqlite, home, { name: "Projects", accountId: "a", cloudId: "cloud-p" });
  const note = seedNote(sqlite, home, { title: "inside", accountId: "a", folderId: held });
  const journal = sqlite.prepare(
    `INSERT INTO optimistic_folder_delete_rows
       (folder_id, entity_type, entity_id, original_sync_status, original_deleted_at, original_updated_at)
     VALUES (?, ?, ?, 'synced', NULL, ?)`
  );
  journal.run(held, "folder", held, SEEDED_AT);
  journal.run(held, "note", note, SEEDED_AT);
  sqlite
    .prepare(
      "UPDATE notes SET deleted_at = datetime('now'), sync_status = 'folder_delete_pending' WHERE id = ?"
    )
    .run(note);
  sqlite
    .prepare(
      "UPDATE folders SET deleted_at = datetime('now'), sync_status = 'pending' WHERE id = ?"
    )
    .run(held);
  // What a merge leaves: a live folder of that name beside the held one.
  const live = seedFolder(sqlite, home, { name: "Projects", accountId: "a" });

  const restored = db.restoreFolderAfterDeniedDelete(held);

  assert.equal(restored.success, true);
  const row = folderRow(sqlite, held);
  assert.equal(row.deleted_at, null);
  assert.equal(row.name, "Projects (2)");
  assert.equal(folderRow(sqlite, live).name, "Projects");
  assert.equal(noteRow(sqlite, note).deleted_at, null);
  assert.equal(noteRow(sqlite, note).folder_id, held);
});

// A teamspace folder's name is the team's: a local rename would fight the server's copy, so a
// taken name there still waits for the user.
test("a denied delete still waits on a taken name in a teamspace", (t) => {
  const db = createDb(t);
  if (!db) return;
  const sqlite = db.db;
  const team = createTestTeamSpace(db, { name: "Design" }).space;
  const held = seedFolder(sqlite, team.id, { name: "Specs", cloudId: "cloud-specs" });
  sqlite
    .prepare(
      `INSERT INTO optimistic_folder_delete_rows
         (folder_id, entity_type, entity_id, original_sync_status, original_deleted_at, original_updated_at)
       VALUES (?, 'folder', ?, 'synced', NULL, ?)`
    )
    .run(held, held, SEEDED_AT);
  sqlite
    .prepare(
      "UPDATE folders SET deleted_at = datetime('now'), sync_status = 'pending' WHERE id = ?"
    )
    .run(held);
  seedFolder(sqlite, team.id, { name: "Specs" });

  const restored = db.restoreFolderAfterDeniedDelete(held);
  assert.equal(restored.success, false);
  assert.equal(restored.reason, "name-taken");
  assert.equal(folderRow(sqlite, held).name, "Specs");
});

test("a folder delete the split left in the stand-in still finishes or rolls back once signed in", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const sqlite = db.db;
  const standInId = db._standInPrivateSpaceId();
  signIn(db, "b");
  signIn(db, null);
  const journal = sqlite.prepare(
    `INSERT INTO optimistic_folder_delete_rows
       (folder_id, entity_type, entity_id, original_sync_status, original_deleted_at, original_updated_at)
     VALUES (?, ?, ?, 'synced', NULL, ?)`
  );
  // Deleted by account a before the split; a legacy note shared the folder, so
  // the split kept it whole in the stand-in.
  const heldFolder = () => {
    const folder = seedFolder(sqlite, standInId, {
      name: `Shared ${randomUUID()}`,
      cloudId: randomUUID(),
    });
    const notes = [
      seedNote(sqlite, standInId, { title: "legacy", folderId: folder, cloudId: randomUUID() }),
      seedNote(sqlite, standInId, {
        title: "a's",
        accountId: "a",
        folderId: folder,
        cloudId: randomUUID(),
      }),
    ];
    journal.run(folder, "folder", folder, SEEDED_AT);
    for (const id of notes) {
      journal.run(folder, "note", id, SEEDED_AT);
      sqlite
        .prepare(
          "UPDATE notes SET deleted_at = datetime('now'), sync_status = 'folder_delete_pending' WHERE id = ?"
        )
        .run(id);
    }
    sqlite
      .prepare(
        "UPDATE folders SET deleted_at = datetime('now'), sync_status = 'pending' WHERE id = ?"
      )
      .run(folder);
    return { folder, notes };
  };
  const confirmed = heldFolder();
  const denied = heldFolder();
  const live = seedFolder(sqlite, standInId, { name: "Live", cloudId: "cf-live" });

  // An account with nothing in them can't push their delete.
  signIn(db, "b");
  assert.deepEqual(db.getPendingFolderDeletes(), []);
  assert.equal(db.hardDeleteFolder(confirmed.folder).success, false);

  signIn(db, "a", W1_ACTIVE);
  const pendingDeletes = db.getPendingFolderDeletes().map((folder) => folder.id);
  assert.ok(pendingDeletes.includes(confirmed.folder));
  assert.ok(pendingDeletes.includes(denied.folder));
  assert.equal(pendingDeletes.includes(live), false);

  assert.equal(db.hardDeleteFolder(confirmed.folder).success, true);
  assert.equal(folderRow(sqlite, confirmed.folder), undefined);
  for (const id of confirmed.notes) assert.equal(noteRow(sqlite, id), undefined);

  assert.equal(db.restoreFolderAfterDeniedDelete(denied.folder).success, true);
  assert.equal(folderRow(sqlite, denied.folder).deleted_at, null);
  // a's note comes back in its own copy of the folder, where a can see it, as the split files it.
  const [legacyNote, aNote] = denied.notes;
  assert.equal(noteRow(sqlite, legacyNote).folder_id, denied.folder);
  const restoredNote = db.getNote(aNote);
  assert.equal(restoredNote.deleted_at, null);
  assert.equal(restoredNote.space_id, db.getDefaultPrivateSpaceId());
  assert.deepEqual(
    db.getFolders().find((folder) => folder.id === restoredNote.folder_id)?.name,
    folderRow(sqlite, denied.folder).name
  );
  assert.equal(
    sqlite.prepare("SELECT COUNT(*) AS count FROM optimistic_folder_delete_rows").get().count,
    0
  );

  // A live stand-in folder stays out of the signed-in account's reach.
  assert.equal(db.deleteFolder(live).success, false);
  assert.equal(db.hardDeleteFolder(live).success, false);
});

// Every account folder and private row in the account's own spaces, by name.
function accountFolderNames(sqlite, accountId) {
  return sqlite
    .prepare(
      `SELECT f.name FROM folders f JOIN spaces s ON s.id = f.space_id
       WHERE s.kind = 'private' AND s.account_id = ? AND f.deleted_at IS NULL
       ORDER BY f.name`
    )
    .all(accountId)
    .map((row) => row.name);
}

function retiredPrivateRows(sqlite) {
  return sqlite
    .prepare(
      "SELECT COUNT(*) AS count FROM spaces WHERE kind = 'private' AND deleted_at IS NOT NULL"
    )
    .get().count;
}

// What main does at sign-in, the spaces the window loads, then what the
// renderer sends once its workspace list is known.
function signInAsRendererDoes(db, accountId, defaultWorkspaceId) {
  db.setActiveAccountId(accountId);
  db.claimSignedOutLocalRows();
  db.claimLegacyRowsOfOnlyAccount();
  db.claimSignedOutPrivateNotes();
  db.getSpaces();
  db.setActiveWorkspaceScope({ activeWorkspaceId: defaultWorkspaceId, defaultWorkspaceId });
  db.bindDefaultPrivateSpace(defaultWorkspaceId);
}

test("an account that bound its default before finds that row again at the next sign-in", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signInAsRendererDoes(db, "a", "w1");
  const home = db.getDefaultPrivateSpaceId();
  const ownMeeting = db.saveNote("A's meeting", "", "meeting").note;
  signIn(db, null);
  const signedOutMeeting = db.saveNote("Recorded signed out", "", "meeting").note;

  signInAsRendererDoes(db, "a", "w1");

  assert.equal(db.getDefaultPrivateSpaceId(), home);
  assert.deepEqual(
    {
      space_id: noteRow(db.db, signedOutMeeting.id).space_id,
      folder_id: noteRow(db.db, signedOutMeeting.id).folder_id,
      account_id: noteRow(db.db, signedOutMeeting.id).account_id,
    },
    { space_id: home, folder_id: ownMeeting.folder_id, account_id: "a" },
    "the signed-out meeting joins the account's own Meetings"
  );
  assert.deepEqual(accountFolderNames(db.db, "a"), ["Meetings", "Personal"]);
  assert.equal(pendingRowId(db.db, "a"), undefined, "no pending row is made again");
  assert.equal(retiredPrivateRows(db.db), 0, "and none is left behind");
});

test("a relaunch that asks for the Meetings folder before the bind makes no second set", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signInAsRendererDoes(db, "a", "w1");
  const home = db.getDefaultPrivateSpaceId();
  const meetings = db.saveNote("A's meeting", "", "meeting").note.folder_id;
  db.db.close();

  const relaunched = relaunch(t);
  relaunched.setActiveAccountId("a");
  assert.equal(relaunched.getMeetingsFolder().id, meetings);
  assert.equal(relaunched.getDefaultPrivateSpaceId(), home);
  relaunched.setActiveWorkspaceScope(W1_ACTIVE);
  relaunched.bindDefaultPrivateSpace("w1");

  assert.deepEqual(accountFolderNames(relaunched.db, "a"), ["Meetings", "Personal"]);
  assert.equal(pendingRowId(relaunched.db, "a"), undefined);
  assert.equal(retiredPrivateRows(relaunched.db), 0);
});

test("a new default workspace takes the default; the old one keeps its Private", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signInAsRendererDoes(db, "a", "w1");
  const w1 = db.getDefaultPrivateSpaceId();
  const w1Note = db.saveNote("Kept in w1", "").note;

  // Ownership of w1 was transferred; the server made w2 the new default.
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w2", defaultWorkspaceId: "w2" });
  db.bindDefaultPrivateSpace("w2");
  const w2 = db.getDefaultPrivateSpaceId();

  assert.notEqual(w2, w1);
  assert.deepEqual(spaceIdentity(db.db, w2), {
    kind: "private",
    account_id: "a",
    workspace_id: "w2",
    deleted_at: null,
  });
  assert.deepEqual(spaceIdentity(db.db, w1), {
    kind: "private",
    account_id: "a",
    workspace_id: "w1",
    deleted_at: null,
  });
  assert.equal(noteRow(db.db, w1Note.id).space_id, w1, "w1's Private stays where it was");
  assert.equal(db.getPrivateSpaceId("w1"), w1);

  // After an account change the default is found without the renderer's scope.
  signIn(db, "b");
  signIn(db, "a");
  assert.equal(db.getDefaultPrivateSpaceId(), w2);
  assert.equal(db.getPrivateSpaceId(), w2);
  assert.equal(pendingRowId(db.db, "a"), undefined);
});

// A pending row and a row for w1 made because the active workspace was known
// before the default.
function pendingAndW1(db) {
  signIn(db, "a", { activeWorkspaceId: null, defaultWorkspaceId: null });
  const pending = db.getPrivateSpaceId();
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w1", defaultWorkspaceId: null });
  const w1 = db.getPrivateSpaceId();
  return { pending, w1 };
}

test("a cloud-linked default folder survives the merge and takes in the target's notes", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { pending, w1 } = pendingAndW1(db);
  const linkedNote = db.saveNote("Pending idea", "", "personal", null, null, null, pending).note;
  const linked = folderRow(db.db, linkedNote.folder_id);
  db.db
    .prepare("UPDATE folders SET cloud_id = 'cloud-personal', sync_status = 'synced' WHERE id = ?")
    .run(linked.id);
  const unlinkedNote = db.saveNote("W1 idea", "", "personal", null, null, null, w1).note;
  const unlinked = unlinkedNote.folder_id;
  const chat = seedChat(db.db, {
    title: "W1 chat",
    accountId: "a",
    spaceId: w1,
    folderId: unlinked,
  });

  db.bindDefaultPrivateSpace("w1");

  assert.equal(folderRow(db.db, unlinked), undefined, "the unlinked default is retired");
  const survivor = folderRow(db.db, linked.id);
  assert.deepEqual(
    {
      name: survivor.name,
      is_default: survivor.is_default,
      space_id: survivor.space_id,
      account_id: survivor.account_id,
      cloud_id: survivor.cloud_id,
      client_folder_id: survivor.client_folder_id,
      sync_status: survivor.sync_status,
    },
    {
      name: "Personal",
      is_default: 1,
      space_id: w1,
      account_id: "a",
      cloud_id: "cloud-personal",
      client_folder_id: linked.client_folder_id,
      sync_status: "synced",
    }
  );
  for (const id of [linkedNote.id, unlinkedNote.id]) {
    assert.deepEqual(
      { space_id: noteRow(db.db, id).space_id, folder_id: noteRow(db.db, id).folder_id },
      { space_id: w1, folder_id: linked.id }
    );
  }
  assert.deepEqual(chatRow(db.db, chat), { space_id: w1, folder_id: linked.id, account_id: "a" });
  assert.equal(db.saveNote("Next idea", "").note.folder_id, linked.id);
  assert.deepEqual(accountFolderNames(db.db, "a"), ["Meetings", "Personal"]);
  assertEveryRowInItsFolderSpace(db.db);
});

test("a default folder folds into a same-named folder the user made in the target", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { pending, w1 } = pendingAndW1(db);
  const pendingMeeting = db.saveNote(
    "Pending meeting",
    "",
    "meeting",
    null,
    null,
    null,
    pending
  ).note;
  const userMeetings = db.createFolder("Meetings", w1).folder;
  assert.equal(userMeetings.is_default, 0);

  db.bindDefaultPrivateSpace("w1");

  assert.equal(folderRow(db.db, pendingMeeting.folder_id), undefined);
  assert.equal(noteRow(db.db, pendingMeeting.id).folder_id, userMeetings.id);
  assert.equal(noteRow(db.db, pendingMeeting.id).space_id, w1);
  assert.equal(db.getMeetingsFolder().id, userMeetings.id);
  assert.deepEqual(accountFolderNames(db.db, "a"), ["Meetings", "Personal"]);
});

test("binding and relocating a Private with subfolders in it never throws", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { pending, w1 } = pendingAndW1(db);
  // A parent that folds into its namesake (D41) hands it its subfolder.
  const folded = db.createFolder("Clients", pending).folder;
  const foldedChild = db.createFolder("Acme", pending, folded.id).folder;
  const foldedNote = db.saveNote("Acme plan", "", "personal", null, null, foldedChild.id).note;
  const namesake = db.createFolder("Clients", w1).folder;
  // A parent that moves takes its subfolder along.
  const moved = db.createFolder("Projects", pending).folder;
  const movedChild = db.createFolder("Launch", pending, moved.id).folder;

  db.bindDefaultPrivateSpace("w1");

  assert.equal(folderRow(db.db, folded.id), undefined);
  assert.equal(folderRow(db.db, foldedChild.id).space_id, w1);
  assert.equal(folderRow(db.db, foldedChild.id).parent_folder_id, namesake.id);
  assert.equal(folderRow(db.db, foldedChild.id).sync_status, "pending");
  assert.equal(noteRow(db.db, foldedNote.id).folder_id, foldedChild.id);
  assert.ok(folderRow(db.db, namesake.id));
  assert.equal(folderRow(db.db, movedChild.id).space_id, w1);
  assert.equal(folderRow(db.db, movedChild.id).parent_folder_id, moved.id);
  assertEveryRowInItsFolderSpace(db.db);

  db.setActiveWorkspaceScope({ activeWorkspaceId: "w2", defaultWorkspaceId: "w1" });
  const lost = db.createFolder("Lost").folder;
  const lostChild = db.createFolder("Lost child", null, lost.id).folder;
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w1", defaultWorkspaceId: "w1" });
  db.relocatePrivateSpace("w2", null);

  assert.equal(folderRow(db.db, lostChild.id).space_id, w1);
  assert.equal(folderRow(db.db, lostChild.id).parent_folder_id, lost.id);
  assertEveryRowInItsFolderSpace(db.db);
});

test("a merge folds subfolders only into the same-named subfolder of their parent's survivor", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { pending, w1 } = pendingAndW1(db);
  const syncedFolder = (name, space, parent = null, cloudId = null) => {
    const folder = db.createFolder(name, space, parent).folder;
    if (cloudId) db.markFolderSynced(folder.id, cloudId);
    return folderRow(db.db, folder.id);
  };
  // Both sides hold Clients/Acme; w1 also holds a top-level "Beta", and the
  // pending side's Clients holds a subfolder "Beta".
  const pendingClients = syncedFolder("Clients", pending);
  const pendingAcme = syncedFolder("Acme", pending, pendingClients.id);
  const pendingBeta = syncedFolder("Beta", pending, pendingClients.id, "cloud-pending-beta");
  const acmeNote = db.saveNote("Acme plan", "", "personal", null, null, pendingAcme.id).note;
  const betaNote = db.saveNote("Beta plan", "", "personal", null, null, pendingBeta.id).note;
  const w1Clients = syncedFolder("Clients", w1, null, "cloud-w1-clients");
  const w1Acme = syncedFolder("Acme", w1, w1Clients.id);
  const w1Beta = syncedFolder("Beta", w1, null, "cloud-w1-beta");
  const w1BetaNote = db.saveNote("W1 beta", "", "personal", null, null, w1Beta.id).note;

  db.bindDefaultPrivateSpace("w1");

  // Clients folds into w1's linked one, Acme into w1's Acme under it.
  assert.equal(folderRow(db.db, pendingClients.id), undefined);
  assert.equal(folderRow(db.db, pendingAcme.id), undefined);
  assert.equal(noteRow(db.db, acmeNote.id).folder_id, w1Acme.id);
  assert.equal(folderRow(db.db, w1Acme.id).parent_folder_id, w1Clients.id);
  // A subfolder never folds into a top-level namesake: Beta stays nested,
  // renamed since names are unique in a space, and its nesting is queued.
  const beta = folderRow(db.db, pendingBeta.id);
  assert.equal(beta.space_id, w1);
  assert.equal(beta.parent_folder_id, w1Clients.id);
  assert.equal(beta.name, "Beta (2)");
  assert.equal(beta.sync_status, "pending");
  assert.equal(beta.cloud_id, "cloud-pending-beta");
  assert.equal(noteRow(db.db, betaNote.id).folder_id, pendingBeta.id);
  assert.equal(folderRow(db.db, w1Beta.id).parent_folder_id, null);
  assert.equal(noteRow(db.db, w1BetaNote.id).folder_id, w1Beta.id);
  assertEveryRowInItsFolderSpace(db.db);
});

test("a merge that retires the target's folder moves its subfolders to the survivor", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { pending, w1 } = pendingAndW1(db);
  // The pending side's Clients is cloud-linked, w1's is not: w1's is retired.
  const pendingClients = db.createFolder("Clients", pending).folder;
  db.markFolderSynced(pendingClients.id, "cloud-clients");
  const w1Clients = db.createFolder("Clients", w1).folder;
  const w1Child = db.createFolder("Q1", w1, w1Clients.id).folder;
  db.markFolderSynced(w1Child.id, "cloud-q1");
  const childNote = db.saveNote("Q1 plan", "", "personal", null, null, w1Child.id).note;
  const parentNote = db.saveNote("Clients plan", "", "personal", null, null, w1Clients.id).note;

  db.bindDefaultPrivateSpace("w1");

  assert.equal(folderRow(db.db, w1Clients.id), undefined);
  const survivor = folderRow(db.db, pendingClients.id);
  assert.equal(survivor.space_id, w1);
  assert.equal(survivor.name, "Clients");
  const child = folderRow(db.db, w1Child.id);
  assert.equal(child.parent_folder_id, pendingClients.id, "never left top-level");
  assert.equal(child.sync_status, "pending", "its new nesting syncs");
  assert.equal(noteRow(db.db, childNote.id).folder_id, w1Child.id);
  assert.equal(noteRow(db.db, parentNote.id).folder_id, pendingClients.id);
  assertEveryRowInItsFolderSpace(db.db);
});

test("relocating a lost workspace's Private keeps a default's subfolders nested", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a", { activeWorkspaceId: "w1", defaultWorkspaceId: "w1" });
  db.bindDefaultPrivateSpace("w1");
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w2", defaultWorkspaceId: "w1" });
  const w2 = db.getPrivateSpaceId();
  const lostPersonal = db.saveNote("Lost idea", "", "personal").note;
  const personalChild = db.createFolder("Ideas", w2, lostPersonal.folder_id).folder;
  const childNote = db.saveNote("Idea", "", "personal", null, null, personalChild.id).note;
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w1", defaultWorkspaceId: "w1" });
  const w1 = db.getDefaultPrivateSpaceId();
  const w1Personal = db.saveNote("Home idea", "", "personal").note.folder_id;

  db.relocatePrivateSpace("w2", null);

  // The unlinked default folds into w1's Personal, which takes its subfolder.
  assert.equal(folderRow(db.db, lostPersonal.folder_id), undefined);
  assert.equal(noteRow(db.db, lostPersonal.id).folder_id, w1Personal);
  const child = folderRow(db.db, personalChild.id);
  assert.equal(child.space_id, w1);
  assert.equal(child.parent_folder_id, w1Personal);
  assert.equal(noteRow(db.db, childNote.id).folder_id, personalChild.id);
  assertEveryRowInItsFolderSpace(db.db);
});

test("a known default workspace without a row yet wins over the account's earlier default", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signInAsRendererDoes(db, "a", "w1");
  const w1 = db.getDefaultPrivateSpaceId();

  // The default moved to w2, and the scope arrived before the bind.
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w2", defaultWorkspaceId: "w2" });
  assert.notEqual(db.getPrivateSpaceId("w2"), w1);
  assert.notEqual(db.getPrivateSpaceId(), w1);
  const note = db.saveNote("During the switch", "", "meeting").note;
  assert.notEqual(note.space_id, w1);

  db.bindDefaultPrivateSpace("w2");

  const w2 = db.getDefaultPrivateSpaceId();
  assert.equal(noteRow(db.db, note.id).space_id, w2);
  assert.deepEqual(spaceIdentity(db.db, w2), {
    kind: "private",
    account_id: "a",
    workspace_id: "w2",
    deleted_at: null,
  });
  assert.equal(spaceIdentity(db.db, w1).workspace_id, "w1");
  assert.equal(pendingRowId(db.db, "a"), undefined);
});

// Copies, private moves and relocations (Task 3).

// A teamspace of a workspace, joined by the account.
function teamSpaceIn(db, workspaceId, { accountId = "a", name = "Team" } = {}) {
  const id = Number(
    db.db
      .prepare(
        "INSERT INTO spaces (client_space_id, kind, name, workspace_id) VALUES (?, 'team', ?, ?)"
      )
      .run(randomUUID(), name, workspaceId).lastInsertRowid
  );
  db.db
    .prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, ?)")
    .run(id, accountId);
  return id;
}

// The account's default Private (w1, bound) and w2's, with w2 active.
function defaultAndW2(db) {
  signInAsRendererDoes(db, "a", "w1");
  const home = db.getDefaultPrivateSpaceId();
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w2", defaultWorkspaceId: "w1" });
  return { home, w2: db.getPrivateSpaceId() };
}

function pick(row, keys) {
  return Object.fromEntries(keys.map((key) => [key, row[key]]));
}

const COPIED_FIELDS = [
  "title",
  "content",
  "enhanced_content",
  "enhancement_prompt",
  "note_type",
  "source_file",
  "audio_duration_seconds",
  "transcript",
  "participants",
  "calendar_event_id",
  "created_at",
];

function speakerRows(sqlite, noteId) {
  return {
    mappings: sqlite
      .prepare(
        "SELECT speaker_id, profile_id, display_name FROM speaker_mappings WHERE note_id = ? ORDER BY speaker_id"
      )
      .all(noteId)
      .map((row) => ({ ...row })),
    embeddings: sqlite
      .prepare(
        "SELECT speaker_id, embedding, embedding_version FROM note_speaker_embeddings WHERE note_id = ? ORDER BY speaker_id"
      )
      .all(noteId)
      .map((row) => ({ ...row })),
  };
}

// A team meeting note as a teammate shared it: synced, owned, shared by link,
// with a summary, a transcript, named speakers and a calendar link.
function sharedTeamMeeting(db, teamSpaceId) {
  const folder = db.createFolder("Standups", teamSpaceId).folder;
  const transcript = JSON.stringify([
    { speaker: "speaker_0", speakerName: "Ada", text: "Ship it", start: 0, end: 1.5 },
    { speaker: "speaker_1", text: "Agreed", start: 1.5, end: 2 },
  ]);
  const note = db.saveNote(
    "Standup",
    "quokka notes",
    "meeting",
    "standup.webm",
    61,
    folder.id,
    null,
    transcript
  ).note;
  db.updateNote(note.id, {
    enhanced_content: "quokka summary",
    enhancement_prompt: "Summarize",
    participants: '[{"email":"ada@example.com","name":"Ada"}]',
    calendar_event_id: "event-1",
  });
  db.markNoteSynced(note.id, "cloud-team-note", "2026-11-01T00:00:00.000Z", "owner-user");
  db.updateNoteShareState(note.id, { is_shared: 1, share_token: "team-token" });
  db.setSpeakerMapping(note.id, "speaker_0", null, "Ada");
  db.saveNoteSpeakerEmbeddings(note.id, {
    speaker_0: Buffer.from(new Float32Array([0.1, 0.2]).buffer),
  });
  return db.getNote(note.id);
}

test("copyNoteToSpace copies a team note into Private without its cloud identity", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home, w2 } = defaultAndW2(db);
  const team = teamSpaceIn(db, "w2");
  const source = sharedTeamMeeting(db, team);
  const original = { ...db.db.prepare("SELECT * FROM notes WHERE id = ?").get(source.id) };
  const sourceSpeakers = speakerRows(db.db, source.id);
  db.db.prepare("DELETE FROM pending_vector_changes").run();

  const copy = db.copyNoteToSpace(source.id, w2);

  assert.notEqual(copy.id, source.id);
  assert.notEqual(copy.client_note_id, source.client_note_id);
  assert.deepEqual(pick(copy, COPIED_FIELDS), pick(original, COPIED_FIELDS));
  assert.deepEqual(
    pick(copy, [
      "space_id",
      "folder_id",
      "account_id",
      "cloud_id",
      "cloud_updated_at",
      "cloud_revision",
      "is_shared",
      "share_token",
      "owner_user_id",
      "created_by_user_id",
      "updated_by_user_id",
      "left_team",
      "sync_status",
      "deleted_at",
    ]),
    {
      space_id: w2,
      folder_id: db.getMeetingsFolder(w2).id,
      account_id: "a",
      cloud_id: null,
      cloud_updated_at: null,
      cloud_revision: null,
      is_shared: 0,
      share_token: null,
      owner_user_id: null,
      created_by_user_id: null,
      updated_by_user_id: null,
      left_team: 0,
      sync_status: "pending",
      deleted_at: null,
    }
  );
  assert.equal(copy.content_sync_operation, "set");
  assert.equal(copy.enhanced_content_sync_operation, "set");
  assert.deepEqual(speakerRows(db.db, copy.id), sourceSpeakers, "speakers and voices come along");
  assert.equal(
    db.getNoteSpeakerEmbeddings(copy.id).length,
    1,
    "the copied voice keeps its embedding version, so matching still reads it"
  );
  assert.deepEqual(
    { ...db.db.prepare("SELECT * FROM notes WHERE id = ?").get(source.id) },
    original,
    "the team's copy is untouched"
  );
  assert.deepEqual(speakerRows(db.db, source.id), sourceSpeakers);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM notes_fts WHERE notes_fts MATCH 'quokka'").get()
      .count,
    2,
    "the copy is searchable as a note of its own"
  );
  assert.deepEqual(
    db.db
      .prepare("SELECT note_id FROM pending_vector_changes")
      .all()
      .map((row) => row.note_id),
    [copy.id]
  );

  // Into a folder of the target, or the default's Private.
  const ideas = db.createFolder("Ideas", home).folder;
  const filed = db.copyNoteToSpace(source.id, home, ideas.id);
  assert.deepEqual(pick(filed, ["space_id", "folder_id", "account_id"]), {
    space_id: home,
    folder_id: ideas.id,
    account_id: "a",
  });

  // Only into a Private section of the account's own, and only a live note.
  signIn(db, "b");
  const bHome = db.getDefaultPrivateSpaceId();
  signIn(db, "a", { activeWorkspaceId: "w2", defaultWorkspaceId: "w1" });
  assert.equal(db.copyNoteToSpace(source.id, bHome), null);
  assert.equal(db.copyNoteToSpace(source.id, team), null, "a copy goes to Private");
  assert.equal(db.copyNoteToSpace(source.id, w2, ideas.id), null, "a folder of another space");
  db.deleteNote(copy.id);
  assert.equal(db.copyNoteToSpace(copy.id, home), null);
  assertEveryRowInItsFolderSpace(db.db);
});

test("the copy survives purging the source teamspace", (t) => {
  for (const mode of ["preserve-dirty", "destructive"]) {
    const db = createFreshDeviceDb(t);
    if (!db) return;
    const { w2 } = defaultAndW2(db);
    const team = teamSpaceIn(db, "w2");
    const source = sharedTeamMeeting(db, team);
    const copy = db.copyNoteToSpace(source.id, w2);

    assert.equal(db.purgeSpace(team, { mode }).success, true);

    assert.equal(db.getNote(source.id), null, `${mode}: the team's note goes`);
    const kept = db.getNote(copy.id);
    assert.deepEqual(
      pick(kept, ["space_id", "account_id", "cloud_id", "is_shared", "share_token"]),
      { space_id: w2, account_id: "a", cloud_id: null, is_shared: 0, share_token: null },
      `${mode}: the copy stays, unshared and unsynced`
    );
    assert.equal(kept.content, "quokka notes");
    assert.equal(speakerRows(db.db, copy.id).mappings.length, 1);
  }
});

test("a private move queues placement Backup without changing cloud identity", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home, w2 } = defaultAndW2(db);
  // One the device never uploaded, and one Backup did.
  const local = db.saveNote("Local", "", "personal", null, null, null, home).note;
  const backedUp = db.saveNote("Backed up", "", "personal", null, null, null, home).note;
  db.markNoteSynced(backedUp.id, "cloud-personal-1");
  db.db
    .prepare("UPDATE notes SET sync_status = 'synced', updated_at = ? WHERE id IN (?, ?)")
    .run(SEEDED_AT, local.id, backedUp.id);
  const before = [local.id, backedUp.id].map((id) => noteRow(db.db, id));

  for (const { id } of before) {
    assert.equal(db.updateNote(id, { space_id: w2, folder_id: null }).success, true);
  }

  for (const prior of before) {
    assertPlacementQueued(noteRow(db.db, prior.id), prior, { space_id: w2, folder_id: null });
  }

  // A folder moves the same way, its notes and chats with it.
  const projects = db.createFolder("Projects", home).folder;
  const plan = db.saveNote("Plan", "", "personal", null, null, projects.id).note;
  db.db.prepare("UPDATE folders SET sync_status = 'synced' WHERE id = ?").run(projects.id);
  db.db
    .prepare("UPDATE notes SET sync_status = 'synced', updated_at = ? WHERE id = ?")
    .run(SEEDED_AT, plan.id);
  const chat = seedChat(db.db, {
    title: "Projects chat",
    accountId: "a",
    spaceId: home,
    folderId: projects.id,
  });
  const planBefore = noteRow(db.db, plan.id);

  const moved = db.moveFolderToSpace(projects.id, w2);

  assert.equal(moved.success, true);
  assert.deepEqual(
    pick(folderRow(db.db, projects.id), ["space_id", "account_id", "sync_status", "left_team"]),
    { space_id: w2, account_id: "a", sync_status: "pending", left_team: 0 }
  );
  assertPlacementQueued(noteRow(db.db, plan.id), planBefore, { space_id: w2 });
  assert.deepEqual(chatRow(db.db, chat), { space_id: w2, folder_id: projects.id, account_id: "a" });
  assertEveryRowInItsFolderSpace(db.db);

  // Never into another account's Private.
  signIn(db, "b");
  const bHome = db.getDefaultPrivateSpaceId();
  signIn(db, "a", { activeWorkspaceId: "w2", defaultWorkspaceId: "w1" });
  assert.deepEqual(db.updateNote(local.id, { space_id: bHome, folder_id: null }), {
    success: false,
    error: "Space not found",
  });
  assert.equal(db.moveFolderToSpace(projects.id, bHome).success, false);
  assert.equal(noteRow(db.db, local.id).space_id, w2);
  assert.equal(folderRow(db.db, projects.id).space_id, w2);
});

test("explicit cloud placement moves personal notes and folders, including back to default", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home, w2 } = defaultAndW2(db);
  const folder = {
    id: "cloud-folder",
    client_folder_id: "client-folder",
    name: "Backup project",
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
  };
  const localFolder = db.upsertFolderFromCloud(folder, home);
  const note = {
    id: "cloud-note",
    client_note_id: "client-note",
    title: "Backed up",
    content: "body",
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    revision: 1,
  };
  const localNote = db.upsertNoteFromCloud(note, localFolder.id, home);

  db.upsertFolderFromCloud({ ...folder, private_workspace_id: "w2" }, w2);
  db.upsertNoteFromCloud({ ...note, private_workspace_id: "w2", revision: 2 }, localFolder.id, w2);
  assert.equal(db.getNote(localNote.id).space_id, w2);
  assert.equal(folderRow(db.db, localFolder.id).space_id, w2);

  // An older server that omits placement cannot undo the known arrangement.
  db.upsertFolderFromCloud(folder, home);
  db.upsertNoteFromCloud({ ...note, revision: 3 }, localFolder.id, home);
  assert.equal(db.getNote(localNote.id).space_id, w2);
  assert.equal(folderRow(db.db, localFolder.id).space_id, w2);

  db.upsertFolderFromCloud({ ...folder, private_workspace_id: "w1" }, home);
  db.upsertNoteFromCloud(
    { ...note, private_workspace_id: "w1", revision: 4 },
    localFolder.id,
    home
  );
  assert.equal(db.getNote(localNote.id).space_id, home);
  assert.equal(folderRow(db.db, localFolder.id).space_id, home);
  assert.equal(db.getNote(localNote.id).cloud_id, note.id);
});

test("placement backfill reads only the active account's clean Private rows and changes none", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home, w2 } = defaultAndW2(db);
  const folder = db.createFolder("Backfill", w2).folder;
  const note = db.saveNote("Backfill", "current content", "personal", null, null, folder.id).note;
  db.markNoteSynced(note.id, "cloud-note", "2026-01-01", "a", 7);
  db.markFolderSynced(folder.id, "cloud-folder");
  const before = db.getNote(note.id);
  signIn(db, "b");
  const foreign = db.saveNote("Other account", "leave alone").note;
  db.markNoteSynced(foreign.id, "foreign-cloud");
  signIn(db, "a", W1_ACTIVE);
  const candidates = db.getPrivatePlacementBackupCandidates();
  const restored = db.upsertNoteFromCloud(
    {
      id: "restored-cloud",
      client_note_id: "restored-client",
      title: "Legacy restored",
      content: "no original placement",
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    },
    null,
    home
  );
  const restoredFolder = db.upsertFolderFromCloud(
    {
      id: "restored-folder-cloud",
      client_folder_id: "restored-folder-client",
      name: "Legacy restored folder",
      created_at: "2026-01-01",
      updated_at: "2026-01-01",
    },
    home
  );
  const result = db.getPrivatePlacementBackupRows(candidates);
  assert.equal(result.success, true);
  assert.deepEqual(result.notes, [
    { id: note.id, cloud_id: "cloud-note", client_id: note.client_note_id, workspace_id: "w2" },
  ]);
  assert.ok(
    result.folders.some(
      (row) => row.id === folder.id && row.cloud_id === "cloud-folder" && row.workspace_id === "w2"
    )
  );
  assert.equal(
    result.folders.some((row) => row.id === restoredFolder.id),
    false
  );
  assert.deepEqual(db.getNote(note.id), before);
  assert.equal(folderRow(db.db, folder.id).sync_status, "synced");
  assert.equal(noteRow(db.db, foreign.id).sync_status, "synced");
  assert.equal(db.getNote(restored.id).sync_status, "synced");
  assert.equal(db.getDefaultPrivateSpaceId(), home);
});

test("placement backfill waits for the default Private row to bind after workspace scope arrives", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a");
  const note = db.saveNote("Existing backup", "keep placement pending").note;
  db.markNoteSynced(note.id, "cloud-existing");
  const before = db.getNote(note.id);
  const candidates = db.getPrivatePlacementBackupCandidates();

  db.setActiveWorkspaceScope(W1_ACTIVE);
  assert.equal(db.getPrivatePlacementBackupRows(candidates).success, false);
  assert.deepEqual(db.getNote(note.id), before);

  db.bindDefaultPrivateSpace("w1");
  const result = db.getPrivatePlacementBackupRows(candidates);
  assert.equal(result.success, true);
  // The default's own rows need none: the server reads no placement as the default.
  assert.deepEqual(result.notes, []);
  assert.equal(db.getSpace(db.getNote(note.id).space_id).workspace_id, "w1");
});

test("relocatePrivateSpace moves a lost workspace's notes into the default and renames collisions", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home, w2 } = defaultAndW2(db);
  db.setActiveWorkspaceScope(W1_ACTIVE);
  const homeMeeting = db.saveNote("Home meeting", "", "meeting").note;
  db.createFolder("Projects", home);
  db.setActiveWorkspaceScope({ activeWorkspaceId: "w2", defaultWorkspaceId: "w1" });
  const w2Meeting = db.saveNote("W2 meeting", "", "meeting").note;
  const w2Projects = db.createFolder("Projects").folder;
  const w2Plan = db.saveNote("Plan", "", "personal", null, null, w2Projects.id).note;
  // A root note with no account, as a relocation before this build left one.
  const w2Root = seedNote(db.db, w2, { title: "Root" });
  const w2Deleted = seedNote(db.db, w2, {
    title: "Deleted",
    accountId: "a",
    folderId: w2Projects.id,
    deletedAt: SEEDED_AT,
  });
  const rootChat = seedChat(db.db, { title: "Root chat", accountId: "a", spaceId: w2 });
  const projectsChat = seedChat(db.db, {
    title: "Projects chat",
    accountId: "a",
    spaceId: w2,
    folderId: w2Projects.id,
  });
  db.db
    .prepare("UPDATE notes SET sync_status = 'synced', updated_at = ? WHERE space_id = ?")
    .run(SEEDED_AT, w2);
  const before = Object.fromEntries(
    [w2Meeting.id, w2Plan.id, w2Root, w2Deleted].map((id) => [id, noteRow(db.db, id)])
  );

  // The default's own Private, or a workspace with none, has nothing to move.
  assert.deepEqual(db.relocatePrivateSpace("w1", null), { notes: 0, folders: 0 });
  assert.deepEqual(db.relocatePrivateSpace("w9", null), { notes: 0, folders: 0 });
  assert.equal(spaceIdentity(db.db, home).deleted_at, null);

  db.setActiveWorkspaceScope(W1_ACTIVE);
  assert.deepEqual(db.relocatePrivateSpace("w2", null), { notes: 3, folders: 1 });

  assert.ok(spaceIdentity(db.db, w2).deleted_at, "the lost workspace's Private is retired");
  assert.deepEqual(privateSpaceIds(db), [home]);
  // Its Meetings and Personal join the default's own; other folders keep a name of their own.
  assertPlacementQueued(noteRow(db.db, w2Meeting.id), before[w2Meeting.id], {
    space_id: home,
    folder_id: homeMeeting.folder_id,
  });
  assertPlacementQueued(noteRow(db.db, w2Plan.id), before[w2Plan.id], { space_id: home });
  assertPlacementQueued(noteRow(db.db, w2Root), before[w2Root], {
    space_id: home,
    account_id: "a",
  });
  assert.deepEqual(noteRow(db.db, w2Deleted), { ...before[w2Deleted], space_id: home });
  assert.deepEqual(pick(folderRow(db.db, w2Projects.id), ["name", "space_id", "account_id"]), {
    name: "Projects (2)",
    space_id: home,
    account_id: "a",
  });
  assert.deepEqual(accountFolderNames(db.db, "a"), [
    "Meetings",
    "Personal",
    "Projects",
    "Projects (2)",
  ]);
  assert.deepEqual(chatRow(db.db, rootChat), { space_id: home, folder_id: null, account_id: "a" });
  assert.deepEqual(chatRow(db.db, projectsChat), {
    space_id: home,
    folder_id: w2Projects.id,
    account_id: "a",
  });
  assertEveryRowInItsFolderSpace(db.db);

  // Into a named workspace's Private too.
  const w3Note = db.saveNote(
    "In w3",
    "",
    "personal",
    null,
    null,
    null,
    db.getPrivateSpaceId("w3")
  ).note;
  assert.deepEqual(db.relocatePrivateSpace("w3", "w4"), { notes: 1, folders: 2 });
  assert.equal(noteRow(db.db, w3Note.id).space_id, db.getPrivateSpaceId("w4"));

  // Signed out, nothing moves.
  signIn(db, null);
  assert.deepEqual(db.relocatePrivateSpace("w4", null), { notes: 0, folders: 0 });
});

test("purgeSpace forks dirty notes into that workspace's Private with the active account id", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home, w2 } = defaultAndW2(db);
  const draftIn = (workspaceId, title) => {
    const team = teamSpaceIn(db, workspaceId);
    return { team, note: db.saveNote(title, "", "personal", null, null, null, team).note };
  };
  const placed = (id) => pick(noteRow(db.db, id), ["space_id", "folder_id", "account_id"]);

  const inW2 = draftIn("w2", "W2 draft");
  const inOther = draftIn("w9", "Draft in a workspace main doesn't know");
  assert.equal(inW2.note.account_id, null, "team notes carry no account");
  assert.equal(db.purgeSpace(inW2.team).success, true);
  assert.equal(db.purgeSpace(inOther.team).success, true);

  assert.deepEqual(placed(inW2.note.id), { space_id: w2, folder_id: null, account_id: "a" });
  assert.deepEqual(placed(inOther.note.id), { space_id: home, folder_id: null, account_id: "a" });

  // Right after an account change in a running session main knows no workspace: the default
  // (D43; only a launch restores the saved scope).
  signIn(db, "b");
  signIn(db, "a");
  const unscoped = draftIn("w2", "Before the scope arrives");
  assert.equal(db.purgeSpace(unscoped.team).success, true);
  assert.deepEqual(placed(unscoped.note.id), { space_id: home, folder_id: null, account_id: "a" });
  assert.equal(db.getPrivateSpaceId("w2"), w2, "no second Private was made for w2");
});

test("relocateRevokedFolder files what it keeps under the account", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home } = defaultAndW2(db);
  db.createFolder("Ops", home);
  const team = teamSpaceIn(db, "w1");
  const folder = db.createFolder("Ops", team).folder;
  db.markFolderSynced(folder.id, "cloud-ops");
  const draft = db.saveNote("Draft", "", "personal", null, null, folder.id).note;

  const result = db.relocateRevokedFolder(folder.id, home, true);

  assert.equal(result.success, true);
  assert.deepEqual(pick(result.folder, ["name", "space_id", "account_id"]), {
    name: "Ops (2)",
    space_id: home,
    account_id: "a",
  });
  assert.deepEqual(pick(noteRow(db.db, draft.id), ["space_id", "folder_id", "account_id"]), {
    space_id: home,
    folder_id: folder.id,
    account_id: "a",
  });
  assertEveryRowInItsFolderSpace(db.db);

  // Only into a Private section of the account's own.
  const other = db.createFolder("Other", team).folder;
  signIn(db, "b");
  const bHome = db.getDefaultPrivateSpaceId();
  signIn(db, "a");
  assert.equal(db.relocateRevokedFolder(other.id, bHome, true).success, false);
  assert.equal(db.relocateRevokedFolder(other.id, team, true).success, false);
  assert.equal(folderRow(db.db, other.id).space_id, team);
});

test("merging at launch detaches a team note's other edit into its workspace's Private", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  // The account has a Private for w2 already, and none for w9.
  const { home, w2 } = defaultAndW2(db);
  const insertCopy = (spaceId, cloudId, fields) =>
    Number(
      db.db
        .prepare(
          `INSERT INTO notes (title, content, client_note_id, cloud_id, cloud_revision, sync_status, space_id)
           VALUES ('Copy', ?, ?, ?, ?, ?, ?)`
        )
        .run(
          fields.content,
          randomUUID(),
          cloudId,
          fields.revision,
          fields.status ?? "synced",
          spaceId
        ).lastInsertRowid
    );
  // Two copies of one team note: the current one, and an edit never pushed.
  const copiesIn = (workspaceId, cloudId) => {
    const team = teamSpaceIn(db, workspaceId);
    insertCopy(team, cloudId, { content: "current", revision: 5 });
    return insertCopy(team, cloudId, { content: "unpushed", revision: 3, status: "pending" });
  };
  const inW2 = copiesIn("w2", "cloud-1");
  const inW9 = copiesIn("w9", "cloud-2");
  signIn(db, null);
  db.db.close();

  // Copies merge when the database opens, before anyone signs in.
  const relaunched = relaunch(t);
  assert.equal(relaunched.activeAccountId, null);
  const placed = (id) => pick(noteRow(relaunched.db, id), ["space_id", "folder_id", "account_id"]);

  assert.deepEqual(placed(inW2), { space_id: w2, folder_id: null, account_id: "a" });
  assert.deepEqual(
    placed(inW9),
    { space_id: home, folder_id: null, account_id: "a" },
    "a workspace without a Private here goes to the default's"
  );
  assert.equal(
    relaunched.db
      .prepare(
        "SELECT COUNT(*) AS count FROM spaces WHERE kind = 'private' AND workspace_id = 'w9'"
      )
      .get().count,
    0,
    "no Private is made for a workspace the account may have lost"
  );
});

test("a cloud personal row lands in the default private space", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const { home, w2 } = defaultAndW2(db);
  const at = "2026-11-01T00:00:00.000Z";

  const folder = db.upsertFolderFromCloud({
    id: "cloud-folder-1",
    client_folder_id: randomUUID(),
    name: "Imported",
    sort_order: 3,
    created_at: at,
    updated_at: at,
  });
  assert.deepEqual(pick(folder, ["space_id", "account_id"]), { space_id: home, account_id: "a" });
  const note = db.upsertNoteFromCloud(
    {
      id: "cloud-note-1",
      client_note_id: randomUUID(),
      title: "Imported",
      content: "body",
      created_at: at,
      updated_at: at,
    },
    folder.id
  );
  assert.deepEqual(pick(note, ["space_id", "folder_id", "account_id"]), {
    space_id: home,
    folder_id: folder.id,
    account_id: "a",
  });

  // A pull never moves a row between the account's own Private sections.
  const filed = db.saveNote("Filed in w2", "", "personal", null, null, null, w2).note;
  db.markNoteSynced(filed.id, "cloud-note-2");
  const pulled = db.upsertNoteFromCloud(
    {
      id: "cloud-note-2",
      client_note_id: filed.client_note_id,
      title: "Renamed elsewhere",
      content: "",
      created_at: at,
      updated_at: at,
    },
    folder.id,
    home
  );
  assert.deepEqual(pick(pulled, ["space_id", "folder_id", "account_id", "title"]), {
    space_id: w2,
    folder_id: filed.folder_id,
    account_id: "a",
    title: "Renamed elsewhere",
  });
  const kept = db.createFolder("Kept", w2).folder;
  db.markFolderSynced(kept.id, "cloud-folder-2");
  const pulledFolder = db.upsertFolderFromCloud(
    {
      id: "cloud-folder-2",
      client_folder_id: kept.client_folder_id,
      name: "Kept",
      sort_order: 4,
      created_at: at,
      updated_at: at,
    },
    home
  );
  assert.deepEqual(pick(pulledFolder, ["space_id", "account_id", "sort_order"]), {
    space_id: w2,
    account_id: "a",
    sort_order: 4,
  });
  assertEveryRowInItsFolderSpace(db.db);
});

test("note and folder moves reject a team in another workspace", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "workspace-a",
    defaultWorkspaceId: "workspace-a",
  });
  db.bindDefaultPrivateSpace("workspace-a");
  const source = db.getDefaultPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Other workspace" }).space;
  db.db.prepare("UPDATE spaces SET workspace_id = ? WHERE id = ?").run("workspace-b", team.id);
  const target = db.createFolder("Target", team.id).folder;
  const note = db.saveNote("Private", "body", "personal", null, null, null, source).note;
  const folder = db.createFolder("Source", source).folder;
  assert.equal(db.updateNote(note.id, { space_id: team.id }).success, false);
  assert.equal(db.updateNote(note.id, { folder_id: target.id }).success, false);
  assert.equal(db.moveFolderToSpace(folder.id, team.id).success, false);
  assert.equal(db.getNote(note.id).space_id, source);
});

test("pending Private cannot move to a team before the default workspace is known", (t) => {
  const db = createDb(t);
  if (!db) return;
  const privateId = db.getDefaultPrivateSpaceId();
  const team = createTestTeamSpace(db, { name: "Team" }).space;
  const note = db.saveNote("Pending", "body", "personal", null, null, null, privateId).note;
  assert.equal(db.updateNote(note.id, { space_id: team.id }).success, false);
  db.setActiveWorkspaceScope({ defaultWorkspaceId: "test-workspace" });
  assert.equal(db.updateNote(note.id, { space_id: team.id }).success, true);
});

test("a backed-up note keeps its identity after a team move and database reopen", (t) => {
  let db = createDb(t);
  if (!db) return;
  db.setActiveWorkspaceScope({
    activeWorkspaceId: "test-workspace",
    defaultWorkspaceId: "test-workspace",
  });
  db.bindDefaultPrivateSpace("test-workspace");
  const privateId = db.getDefaultPrivateSpaceId();
  const remote = {
    id: "old-cloud",
    client_note_id: "old-client",
    title: "Private",
    content: "body",
  };
  const note = db.upsertNoteFromCloud(remote, null, privateId);
  const team = createTestTeamSpace(db, { name: "Team" }).space;
  assert.equal(db.updateNote(note.id, { space_id: team.id }).success, true);
  db.db.close();
  db = new DatabaseManager();
  t.after(() => db.db.close());
  db.setActiveAccountId("test-account");
  assert.equal(db.getNote(note.id).cloud_id, remote.id);
  assert.equal(db.getNote(note.id).client_note_id, remote.client_note_id);
  assert.equal(db.getNote(note.id).sync_status, "pending");
  assert.equal(db.getNote(note.id).space_id, team.id);
});

// Ownerless notes on a shared device (device notes).

// A device another account ("b") has used, signed out so a test can seed stand-in
// notes before an account signs in.
function createSharedMacDb(t) {
  const db = createFreshDeviceDb(t);
  if (!db) return null;
  signIn(db, "b");
  signIn(db, null);
  return db;
}

test("getDeviceNotes lists only eligible stand-in notes on a shared device", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const meetings = seededFolderId(db.db, "Meetings");
  const eligibleInFolder = seedNote(db.db, standInId, { title: "m", folderId: meetings });
  const eligibleRoot = seedNote(db.db, standInId, { title: "root" });
  seedNote(db.db, standInId, { title: "cloud", cloudId: "c1" });
  seedNote(db.db, standInId, { title: "owned", ownerUserId: "b" });
  seedNote(db.db, standInId, { title: "deleted", deletedAt: SEEDED_AT });
  seedNote(db.db, standInId, { title: "attempted", cloudCreateAttempted: 1 });
  seedNote(db.db, standInId, { title: "pending", cloudCreatePending: "x" });
  signIn(db, "a", W1_ACTIVE);

  const { folders, notes } = db.getDeviceNotes();
  assert.deepEqual(notes.map((note) => note.id).sort(), [eligibleInFolder, eligibleRoot].sort());
  assert.deepEqual(folders, [{ id: meetings, name: "Meetings", is_default: 1, noteCount: 1 }]);
});

test("getDeviceNotes is empty signed out and on a single-account device", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  seedNote(db.db, standInId, { title: "n" });
  assert.deepEqual(db.getDeviceNotes(), { folders: [], notes: [] });

  const single = createFreshDeviceDb(t);
  if (!single) return;
  seedNote(single.db, single._standInPrivateSpaceId(), { title: "n" });
  signIn(single, "a", W1_ACTIVE);
  single.claimSignedOutPrivateNotes();
  assert.deepEqual(single.getDeviceNotes(), { folders: [], notes: [] });
});

test("eligible notes stay out of the account's normal reads", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const id = seedNote(db.db, db._standInPrivateSpaceId(), { title: "n" });
  signIn(db, "a", W1_ACTIVE);

  assert.equal(db.getNote(id), null);
  assert.ok(!db.getNotes().some((note) => note.id === id));
  assert.ok(!db.getPendingNotes().some((note) => note.id === id));
  assert.ok(!db.getSpaces().some((space) => space.id === db._standInPrivateSpaceId()));
  assert.equal(db.getDeviceNote(id).id, id);
  signIn(db, null);
  assert.equal(db.getDeviceNote(id), null);
});

test("moveDeviceNotesToPrivate joins the account's folder of that name", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const standInMeetings = seededFolderId(db.db, "Meetings");
  const id = seedNote(db.db, standInId, { title: "m", folderId: standInMeetings });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  db.ensureDefaultFolders(home);
  const aMeetings = db._privateFolderNamed(home, "a", "Meetings");
  const before = noteRow(db.db, id);
  const standInBefore = folderRow(db.db, standInMeetings);
  const clientNoteId = db.db.prepare("SELECT client_note_id FROM notes WHERE id = ?").get(id);

  const { moved, skipped } = db.moveDeviceNotesToPrivate({ noteIds: [id] });

  assert.equal(skipped, 0);
  assert.equal(moved.length, 1);
  assert.equal(moved[0].account_id, "a");
  assert.equal(moved[0].space_id, home);
  assert.equal(moved[0].folder_id, aMeetings);
  assert.equal(moved[0].sync_status, before.sync_status);
  assert.equal(moved[0].updated_at, before.updated_at);
  assert.equal(moved[0].client_note_id, clientNoteId.client_note_id);
  assert.deepEqual(folderRow(db.db, standInMeetings), standInBefore);
  assertEveryRowInItsFolderSpace(db.db);
});

test("moveDeviceNotesToPrivate creates a missing folder and keeps root notes at the root", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas", sortOrder: 7 });
  const inIdeas = seedNote(db.db, standInId, { title: "i", folderId: ideas });
  const root = seedNote(db.db, standInId, { title: "r" });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();

  const { moved } = db.moveDeviceNotesToPrivate({ noteIds: [inIdeas, root] });

  const byId = new Map(moved.map((note) => [note.id, note]));
  const created = folderRow(db.db, byId.get(inIdeas).folder_id);
  assert.equal(created.name, "Ideas");
  assert.equal(created.account_id, "a");
  assert.equal(created.space_id, home);
  assert.equal(created.sort_order, 7);
  assert.equal(byId.get(root).folder_id, null);
  assert.equal(folderRow(db.db, ideas).space_id, standInId);
  assertEveryRowInItsFolderSpace(db.db);
});

test("moveDeviceNotesToPrivate by folder moves only eligible notes", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  seedNote(db.db, standInId, { title: "ok", folderId: ideas });
  const cloud = seedNote(db.db, standInId, { title: "cloud", folderId: ideas, cloudId: "c1" });
  signIn(db, "a", W1_ACTIVE);

  const { moved } = db.moveDeviceNotesToPrivate({ folderId: ideas });

  assert.equal(moved.length, 1);
  const stayed = noteRow(db.db, cloud);
  assert.equal(stayed.account_id, null);
  assert.equal(stayed.folder_id, ideas);
});

test("moveDeviceNotesToPrivate skips notes that stopped being eligible", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const eligible = seedNote(db.db, standInId, { title: "e" });
  const gone = seedNote(db.db, standInId, { title: "g", cloudId: "c1" });

  signIn(db, "a", W1_ACTIVE);
  const { moved, skipped } = db.moveDeviceNotesToPrivate({ noteIds: [eligible, gone] });
  assert.equal(moved.length, 1);
  assert.equal(skipped, 1);
});

test("moveDeviceNotesToPrivate into a workspace main doesn't know uses the default's Private", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const first = seedNote(db.db, standInId, { title: "1" });
  const second = seedNote(db.db, standInId, { title: "2" });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const rowsBefore = privateRows(db.db).length;

  const unknown = db.moveDeviceNotesToPrivate({ noteIds: [first], workspaceId: "unknown-ws" });
  assert.equal(unknown.moved[0].space_id, home);
  assert.equal(privateRows(db.db).length, rowsBefore);

  db.setActiveWorkspaceScope(W2_ACTIVE);
  const known = db.moveDeviceNotesToPrivate({ noteIds: [second], workspaceId: "w2" });
  assert.equal(known.moved[0].space_id, db.getPrivateSpaceId("w2"));
});

test("moveDeviceNotesToPrivate does nothing signed out or on a single-account device", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const id = seedNote(db.db, db._standInPrivateSpaceId(), { title: "n" });
  assert.deepEqual(db.moveDeviceNotesToPrivate({ noteIds: [id] }), { moved: [], skipped: 1 });

  const single = createFreshDeviceDb(t);
  if (!single) return;
  const singleId = seedNote(single.db, single._standInPrivateSpaceId(), { title: "n" });
  signIn(single, "a", W1_ACTIVE);
  single.claimSignedOutPrivateNotes();
  assert.deepEqual(single.moveDeviceNotesToPrivate({ noteIds: [singleId] }), {
    moved: [],
    skipped: 1,
  });
});

test("moveDeviceNotesToPrivate files every note in a chosen Private folder", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  const inIdeas = seedNote(db.db, standInId, { title: "i", folderId: ideas });
  const root = seedNote(db.db, standInId, { title: "r" });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const archive = seedFolder(db.db, home, { name: "Archive", accountId: "a" });
  const foldersBefore = db.db.prepare("SELECT COUNT(*) AS n FROM folders").get().n;

  const { moved, skipped } = db.moveDeviceNotesToPrivate({
    noteIds: [inIdeas, root],
    targetFolderId: archive,
  });

  assert.equal(skipped, 0);
  assert.deepEqual(
    moved.map((note) => [note.id, note.space_id, note.folder_id, note.account_id]),
    [
      [inIdeas, home, archive, "a"],
      [root, home, archive, "a"],
    ]
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM folders").get().n,
    foldersBefore,
    "no folder named after the stand-in's is made"
  );
  assertEveryRowInItsFolderSpace(db.db);
});

test("moveDeviceNotesToPrivate moves nothing into a folder that isn't the account's live Private folder", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const id = seedNote(db.db, standInId, { title: "n" });
  const standInFolder = seedFolder(db.db, standInId, { name: "Ideas" });
  const othersFolder = seedFolder(db.db, db._insertPrivateSpace("b", "wb"), {
    name: "B's",
    accountId: "b",
  });
  signIn(db, "a", W1_ACTIVE);
  const deleted = seedFolder(db.db, db.getDefaultPrivateSpaceId(), {
    name: "Gone",
    accountId: "a",
    deletedAt: SEEDED_AT,
  });
  const before = noteRow(db.db, id);

  for (const targetFolderId of [standInFolder, othersFolder, deleted, 99999]) {
    assert.deepEqual(db.moveDeviceNotesToPrivate({ noteIds: [id], targetFolderId }), {
      moved: [],
      skipped: 1,
      code: "folder_unavailable",
    });
  }
  assert.deepEqual(noteRow(db.db, id), before);
});

// A cloud copy of folder "Ideas" whose client key the signed-out stand-in's
// folder holds here: the folder this account backed up before the split.
const CLOUD_IDEAS = {
  id: "cloud-ideas",
  client_folder_id: "key-ideas",
  name: "Ideas",
  is_default: false,
  sort_order: 4,
  space_id: null,
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-02-01T00:00:00.000Z",
};

function seedStandInIdeas(db) {
  return Number(
    db.db
      .prepare(
        `INSERT INTO folders (name, is_default, sort_order, client_folder_id, cloud_id, sync_status, space_id)
         VALUES ('Ideas', 0, 4, 'key-ideas', 'cloud-ideas', 'synced', ?)`
      )
      .run(db._standInPrivateSpaceId()).lastInsertRowid
  );
}

function teamSpaceWithMembers(db, cloudSpaceId, members) {
  const id = Number(
    db.db
      .prepare(
        `INSERT INTO spaces (client_space_id, cloud_space_id, kind, name, sort_order, workspace_id)
         VALUES (?, ?, 'team', ?, 5, 'w1')`
      )
      .run(`client-${cloudSpaceId}`, cloudSpaceId, cloudSpaceId).lastInsertRowid
  );
  for (const member of members) {
    db.db
      .prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, ?)")
      .run(id, member);
  }
  return id;
}

test("a pull moves a team folder from a teamspace the account isn't in, without a copy", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const left = teamSpaceWithMembers(db, "team-left", ["b"]);
  const joined = teamSpaceWithMembers(db, "team-joined", ["a", "b"]);
  const moved = seedFolder(db.db, left, { name: "Plans", cloudId: "cloud-plans" });
  db.db.prepare("UPDATE folders SET client_folder_id = 'key-plans' WHERE id = ?").run(moved);
  signIn(db, "a", W1_ACTIVE);

  // Another member moved the folder into the teamspace both accounts are in.
  db.upsertFolderFromCloud(
    {
      id: "cloud-plans",
      client_folder_id: "key-plans",
      name: "Plans",
      space_id: "team-joined",
      sort_order: 1,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-02-01T00:00:00.000Z",
    },
    joined
  );

  const linked = db.db.prepare("SELECT * FROM folders WHERE cloud_id = 'cloud-plans'").all();
  assert.equal(linked.length, 1, "one row stands for the cloud folder");
  assert.equal(linked[0].id, moved);
  assert.equal(linked[0].space_id, joined);
});

test("a pull takes over an empty stand-in folder the account has no copy of", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInIdeas = seedStandInIdeas(db);
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();

  db.upsertFolderFromCloud(CLOUD_IDEAS, home);

  const linked = db.db.prepare("SELECT * FROM folders WHERE cloud_id = 'cloud-ideas'").all();
  assert.equal(linked.length, 1);
  assert.equal(linked[0].id, standInIdeas);
  assert.equal(linked[0].space_id, home);
  assert.equal(linked[0].account_id, "a");
});

test("a pull leaves a stand-in folder that holds notes, filing the cloud folder under a key of its own", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInIdeas = seedStandInIdeas(db);
  const note = seedNote(db.db, db._standInPrivateSpaceId(), { title: "n", folderId: standInIdeas });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const standInBefore = folderRow(db.db, standInIdeas);

  db.upsertFolderFromCloud(CLOUD_IDEAS, home);

  assert.deepEqual(folderRow(db.db, standInIdeas), standInBefore);
  assert.equal(noteRow(db.db, note).folder_id, standInIdeas);
  const own = db.db
    .prepare("SELECT * FROM folders WHERE cloud_id = 'cloud-ideas' AND account_id = 'a'")
    .all();
  assert.equal(own.length, 1);
  assert.equal(own[0].space_id, home);
  assert.notEqual(own[0].client_folder_id, "key-ideas");
  assertEveryRowInItsFolderSpace(db.db);
});

test("the sole-account claim joins a stand-in folder into the account's copy of that cloud folder", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standInIdeas = seedStandInIdeas(db);
  const note = seedNote(db.db, db._standInPrivateSpaceId(), { title: "n", folderId: standInIdeas });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  // The account's copy, linked by cloud id under a key of its own and renamed since.
  const copy = seedFolder(db.db, home, {
    name: "Ideas renamed",
    accountId: "a",
    cloudId: "cloud-ideas",
  });

  db.claimSignedOutPrivateNotes();

  assert.equal(noteRow(db.db, note).folder_id, copy);
  assert.equal(noteRow(db.db, note).account_id, "a");
  assert.equal(
    db.db
      .prepare(
        "SELECT COUNT(*) AS n FROM folders WHERE cloud_id = 'cloud-ideas' AND account_id = 'a'"
      )
      .get().n,
    1,
    "no second folder of the account stands for the cloud folder"
  );
  assert.equal(folderRow(db.db, standInIdeas).space_id, db._standInPrivateSpaceId());
  assertEveryRowInItsFolderSpace(db.db);
});

test("on a shared device the sign-in claim takes only notes the cloud says are the account's", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const meetings = seededFolderId(db.db, "Meetings");
  const owned = seedNote(db.db, standInId, {
    title: "owned",
    folderId: meetings,
    cloudId: "c1",
    ownerUserId: "a",
  });
  const tombstone = seedNote(db.db, standInId, {
    title: "gone",
    cloudId: "c2",
    ownerUserId: "a",
    deletedAt: SEEDED_AT,
  });
  const theirs = seedNote(db.db, standInId, { title: "theirs", cloudId: "c3", ownerUserId: "b" });
  const ownerless = seedNote(db.db, standInId, { title: "ownerless", folderId: meetings });
  const backedUp = seedNote(db.db, standInId, { title: "backed up", cloudId: "c4" });
  const foldersBefore = db.db.prepare("SELECT * FROM folders ORDER BY id").all();
  signIn(db, "a", W1_ACTIVE);

  assert.deepEqual(db.claimSignedOutPrivateNotes(), { notes: 2, folders: 0 });

  const home = db.getDefaultPrivateSpaceId();
  for (const id of [owned, tombstone]) {
    const row = noteRow(db.db, id);
    assert.equal(row.space_id, home);
    assert.equal(row.account_id, "a");
  }
  assert.equal(folderRow(db.db, noteRow(db.db, owned).folder_id).name, "Meetings");
  assert.notEqual(noteRow(db.db, owned).folder_id, meetings);
  for (const id of [theirs, ownerless, backedUp]) {
    assert.equal(noteRow(db.db, id).space_id, standInId);
    assert.equal(noteRow(db.db, id).account_id, null);
  }
  assert.deepEqual(
    db.db
      .prepare(
        "SELECT * FROM folders WHERE id IN (" + foldersBefore.map((f) => f.id) + ") ORDER BY id"
      )
      .all(),
    foldersBefore
  );
  assertEveryRowInItsFolderSpace(db.db);
});

test("getStandInOwnershipCandidates lists backed-up notes with no owner, once per account", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const id = seedNote(db.db, standInId, { title: "n", cloudId: "c1" });
  seedNote(db.db, standInId, { title: "owned", cloudId: "c2", ownerUserId: "b" });
  seedNote(db.db, standInId, { title: "local" });
  signIn(db, "a", W1_ACTIVE);

  assert.deepEqual(db.getStandInOwnershipCandidates(), [{ id, cloud_id: "c1" }]);
  db.resolveStandInOwnership(id, "c1", false);
  assert.deepEqual(db.getStandInOwnershipCandidates(), []);
  signIn(db, "b", W1_ACTIVE);
  assert.deepEqual(db.getStandInOwnershipCandidates(), [{ id, cloud_id: "c1" }]);
});

test("resolveStandInOwnership claims an owned note into the default Private", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const meetings = seededFolderId(db.db, "Meetings");
  const id = seedNote(db.db, db._standInPrivateSpaceId(), {
    title: "n",
    folderId: meetings,
    cloudId: "c1",
  });
  signIn(db, "a", W1_ACTIVE);

  assert.equal(db.resolveStandInOwnership(id, "c1", true).claimed, true);
  const row = noteRow(db.db, id);
  assert.equal(row.account_id, "a");
  assert.equal(row.owner_user_id, "a");
  assert.equal(row.cloud_id, "c1");
  assert.equal(row.space_id, db.getDefaultPrivateSpaceId());
  assert.equal(folderRow(db.db, row.folder_id).name, "Meetings");
  assert.deepEqual(db.resolveStandInOwnership(id, "c1", true), { claimed: false });
});

test("resolveStandInOwnership refuses a note whose cloud id changed", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const id = seedNote(db.db, standInId, { title: "n", cloudId: "c1" });
  signIn(db, "a", W1_ACTIVE);
  const before = noteRow(db.db, id);

  assert.deepEqual(db.resolveStandInOwnership(id, "other", true), { claimed: false });
  assert.deepEqual(noteRow(db.db, id), before);
});

test("resolveStandInOwnership returns the claimed note row", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const id = seedNote(db.db, db._standInPrivateSpaceId(), { title: "n", cloudId: "c1" });
  signIn(db, "a", W1_ACTIVE);

  const result = db.resolveStandInOwnership(id, "c1", true);
  assert.equal(result.claimed, true);
  assert.equal(result.note.id, id);
  assert.equal(result.note.account_id, "a");
  assert.equal(result.note.owner_user_id, "a");
});

function accountFolderNamed(sqlite, spaceId, name) {
  return sqlite
    .prepare("SELECT * FROM folders WHERE space_id = ? AND account_id = 'a' AND name = ?")
    .all(spaceId, name);
}

test("a deleted note the sign-in claim takes never makes a folder", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  const tombstone = seedNote(db.db, standInId, {
    title: "gone",
    folderId: ideas,
    cloudId: "c1",
    ownerUserId: "a",
    deletedAt: SEEDED_AT,
  });
  signIn(db, "a", W1_ACTIVE);

  db.claimSignedOutPrivateNotes();

  const home = db.getDefaultPrivateSpaceId();
  assert.equal(noteRow(db.db, tombstone).space_id, home);
  assert.equal(noteRow(db.db, tombstone).folder_id, null);
  assert.deepEqual(accountFolderNamed(db.db, home, "Ideas"), []);
});

test("a deleted note joins the account's live folder of that name", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  const tombstone = seedNote(db.db, standInId, {
    title: "gone",
    folderId: ideas,
    cloudId: "c1",
    deletedAt: SEEDED_AT,
  });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const aIdeas = seedFolder(db.db, home, { name: "Ideas", accountId: "a" });

  assert.equal(db.resolveStandInOwnership(tombstone, "c1", true).claimed, true);
  assert.equal(noteRow(db.db, tombstone).folder_id, aIdeas);
});

test("resolveStandInOwnership files a deleted owned note at the root when the account has no such folder", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  const tombstone = seedNote(db.db, standInId, {
    title: "gone",
    folderId: ideas,
    cloudId: "c1",
    deletedAt: SEEDED_AT,
  });
  signIn(db, "a", W1_ACTIVE);

  assert.equal(db.resolveStandInOwnership(tombstone, "c1", true).claimed, true);
  const home = db.getDefaultPrivateSpaceId();
  assert.equal(noteRow(db.db, tombstone).space_id, home);
  assert.equal(noteRow(db.db, tombstone).folder_id, null);
  assert.deepEqual(accountFolderNamed(db.db, home, "Ideas"), []);
});

test("a note in a deleted stand-in folder moves to the root", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const old = seedFolder(db.db, standInId, { name: "Old", deletedAt: SEEDED_AT });
  const id = seedNote(db.db, standInId, { title: "n", folderId: old });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  seedFolder(db.db, home, { name: "Old", accountId: "a" });

  const { moved } = db.moveDeviceNotesToPrivate({ noteIds: [id] });

  assert.equal(moved[0].folder_id, null);
  assert.equal(accountFolderNamed(db.db, home, "Old").length, 1);
});

test("a folder made for a moved note steps around a namesake whose delete is pending", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  const id = seedNote(db.db, standInId, { title: "n", folderId: ideas });
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const held = seedFolder(db.db, home, {
    name: "Ideas",
    accountId: "a",
    deletedAt: SEEDED_AT,
  });
  db.db
    .prepare(
      `INSERT INTO optimistic_folder_delete_rows
         (folder_id, entity_type, entity_id, original_sync_status, original_deleted_at, original_updated_at)
       VALUES (?, 'folder', ?, 'synced', NULL, ?)`
    )
    .run(held, held, SEEDED_AT);

  const { moved } = db.moveDeviceNotesToPrivate({ noteIds: [id] });

  assert.notEqual(moved[0].folder_id, held);
  assert.equal(folderRow(db.db, moved[0].folder_id).name, "Ideas (2)");
});

// A stand-in "Ideas" holding `count` notes, with the account's own "Ideas"
// in its Private waiting on a delete: its name is taken but nothing live has it.
function seedIdeasBehindPendingDelete(db, { count, ownerUserId = null }) {
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  const noteIds = Array.from({ length: count }, (_, index) =>
    seedNote(db.db, standInId, { title: `n${index}`, folderId: ideas, ownerUserId })
  );
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const held = seedFolder(db.db, home, { name: "Ideas", accountId: "a", deletedAt: SEEDED_AT });
  db.db
    .prepare(
      `INSERT INTO optimistic_folder_delete_rows
         (folder_id, entity_type, entity_id, original_sync_status, original_deleted_at, original_updated_at)
       VALUES (?, 'folder', ?, 'synced', NULL, ?)`
    )
    .run(held, held, SEEDED_AT);
  return { ideas, noteIds, home, held };
}

function assertOneFolderHoldsAll(db, { noteIds, home, held }) {
  const created = db.db
    .prepare("SELECT * FROM folders WHERE space_id = ? AND account_id = 'a' AND id != ?")
    .all(home, held);
  assert.deepEqual(
    created.map((folder) => folder.name),
    ["Ideas (2)"]
  );
  for (const id of noteIds) assert.equal(noteRow(db.db, id).folder_id, created[0].id);
}

test("a folder move of several notes makes one folder while a namesake's delete is pending", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const seeded = seedIdeasBehindPendingDelete(db, { count: 3 });

  db.moveDeviceNotesToPrivate({ folderId: seeded.ideas });

  assertOneFolderHoldsAll(db, seeded);
});

test("a multi-note move makes one folder while a namesake's delete is pending", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const seeded = seedIdeasBehindPendingDelete(db, { count: 3 });

  db.moveDeviceNotesToPrivate({ noteIds: seeded.noteIds });

  assertOneFolderHoldsAll(db, seeded);
});

test("the shared-device sign-in claim makes one folder while a namesake's delete is pending", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  // Seeded after sign-in so the claim runs once the pending delete exists.
  const standInId = db._standInPrivateSpaceId();
  const ideas = seedFolder(db.db, standInId, { name: "Ideas" });
  const noteIds = [0, 1].map((index) =>
    seedNote(db.db, standInId, { title: `n${index}`, folderId: ideas, ownerUserId: "a" })
  );
  signIn(db, "a", W1_ACTIVE);
  const home = db.getDefaultPrivateSpaceId();
  const held = seedFolder(db.db, home, { name: "Ideas", accountId: "a", deletedAt: SEEDED_AT });
  db.db
    .prepare(
      `INSERT INTO optimistic_folder_delete_rows
         (folder_id, entity_type, entity_id, original_sync_status, original_deleted_at, original_updated_at)
       VALUES (?, 'folder', ?, 'synced', NULL, ?)`
    )
    .run(held, held, SEEDED_AT);

  db.claimSignedOutPrivateNotes();

  assertOneFolderHoldsAll(db, { noteIds, home, held });
});

test("ownership checks are empty signed out and on a single-account device", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  seedNote(db.db, db._standInPrivateSpaceId(), { title: "n", cloudId: "c1" });
  assert.deepEqual(db.getStandInOwnershipCandidates(), []);

  const single = createFreshDeviceDb(t);
  if (!single) return;
  seedNote(single.db, single._standInPrivateSpaceId(), { title: "n", cloudId: "c1" });
  signIn(single, "a", W1_ACTIVE);
  assert.deepEqual(single.getStandInOwnershipCandidates(), []);
});

test("deleteAccountData drops the account's ownership checks", (t) => {
  const db = createSharedMacDb(t);
  if (!db) return;
  const id = seedNote(db.db, db._standInPrivateSpaceId(), { title: "n", cloudId: "c1" });
  signIn(db, "a", W1_ACTIVE);
  db.resolveStandInOwnership(id, "c1", false);

  db.deleteAccountData("a");

  const { count } = db.db
    .prepare("SELECT COUNT(*) AS count FROM stand_in_ownership_checks WHERE account_id = 'a'")
    .get();
  assert.equal(count, 0);
});

test("migration leaves a cloud folder unclaimed when only another account's notes use it", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standIn = db._standInPrivateSpaceId();
  const folderId = seededFolderId(db.db, "Personal");
  db.db.prepare("UPDATE folders SET cloud_id = 'unknown-owner-folder' WHERE id = ?").run(folderId);
  const noteId = seedNote(db.db, standIn, {
    title: "Misrouted note",
    accountId: "b",
    folderId,
    cloudId: "b-note",
    ownerUserId: "b",
  });

  const migrated = relaunchFromVersion5(t, db);
  const folder = folderRow(migrated.db, folderId);
  const note = noteRow(migrated.db, noteId);
  assert.equal(folder.account_id, null);
  assert.equal(folder.space_id, standIn);
  assert.equal(folder.cloud_id, "unknown-owner-folder");
  assert.equal(note.account_id, "b");
  assert.equal(note.space_id, pendingRowId(migrated.db, "b"));
  assert.notEqual(note.folder_id, folderId);
  assert.equal(folderRow(migrated.db, note.folder_id).cloud_id, null);
  assertEveryRowInItsFolderSpace(migrated.db);
});

test("launch repair places a cloud-bound legacy note in its recorded owner's private space", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standIn = db._standInPrivateSpaceId();
  const folderId = seededFolderId(db.db, "Personal");
  db.db.prepare("UPDATE folders SET cloud_id = 'unknown-owner-folder' WHERE id = ?").run(folderId);
  const noteId = seedNote(db.db, standIn, {
    title: "Backed up",
    folderId,
    cloudId: "account-a-note",
    ownerUserId: "a",
  });
  const deviceNoteId = seedNote(db.db, standIn, { title: "Only local", folderId });
  db.db.close();

  const reopened = relaunch(t);
  const repaired = noteRow(reopened.db, noteId);
  assert.equal(repaired.account_id, "a");
  assert.equal(repaired.space_id, pendingRowId(reopened.db, "a"));
  assert.equal(repaired.sync_status, "pending");
  assert.equal(folderRow(reopened.db, folderId).account_id, null);
  assert.equal(noteRow(reopened.db, deviceNoteId).space_id, standIn);
  reopened.db.prepare("UPDATE notes SET title = 'Latest edit' WHERE id = ?").run(noteId);
  assert.deepEqual(
    reopened.takeAccountRepairNotes().map(({ id, title }) => ({ id, title })),
    [{ id: noteId, title: "Latest edit" }]
  );
  reopened._repairCloudBoundLegacyRows();
  assert.deepEqual(reopened.takeAccountRepairNotes(), []);
  signIn(reopened, "b");
  assert.equal(reopened.getNote(noteId), null);
  signIn(reopened, "a");
  assert.equal(reopened.getNote(noteId).id, noteId);
  assertEveryRowInItsFolderSpace(reopened.db);
});

test("repair failure leaves legacy rows intact and retries on the next launch", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const noteId = seedNote(db.db, db._standInPrivateSpaceId(), {
    title: "Preserved",
    cloudId: "a-note",
    ownerUserId: "a",
  });
  const before = noteRow(db.db, noteId);
  db.db.exec(`CREATE TRIGGER interrupt_account_repair BEFORE UPDATE OF account_id ON notes
    WHEN NEW.account_id = 'a' BEGIN SELECT RAISE(ABORT, 'repair interrupted'); END`);
  db.db.close();
  const logged = t.mock.method(debugLogger, "error", () => {});
  const interrupted = relaunch(t);
  assert.deepEqual(noteRow(interrupted.db, noteId), before);
  assert.ok(
    logged.mock.calls.some(({ arguments: args }) => args[0] === "Legacy row account repair failed")
  );
  interrupted.db.exec("DROP TRIGGER interrupt_account_repair");
  interrupted.db.close();
  const completed = relaunch(t);
  assert.equal(noteRow(completed.db, noteId).account_id, "a");
});

test("folder acknowledgement never attributes another cloud owner's legacy notes", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a");
  const home = db.getPrivateSpaceId();
  const folderId = seedFolder(db.db, home, { name: "Legacy folder" });
  const mine = seedNote(db.db, home, {
    title: "Mine",
    folderId,
    cloudId: "a-note",
    ownerUserId: "a",
  });
  const theirs = seedNote(db.db, home, {
    title: "Theirs",
    folderId,
    cloudId: "b-note",
    ownerUserId: "b",
  });
  const unknown = seedNote(db.db, home, { title: "Unknown", folderId, cloudId: "unknown-note" });
  const device = seedNote(db.db, home, { title: "Device", folderId });

  db.markFolderSynced(folderId, "a-folder");

  assert.equal(folderRow(db.db, folderId).account_id, "a");
  assert.equal(noteRow(db.db, mine).account_id, "a");
  for (const id of [theirs, unknown, device]) assert.equal(noteRow(db.db, id).account_id, null);
  db._repairCloudBoundLegacyRows();
  assert.equal(noteRow(db.db, theirs).account_id, "b");
  assert.equal(noteRow(db.db, theirs).space_id, pendingRowId(db.db, "b"));
});

test("note acknowledgement attributes an unclaimed row in the account's private space", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a");
  const noteId = seedNote(db.db, db.getPrivateSpaceId(), { title: "Legacy draft" });
  const snapshot = db.db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId);

  const ack = db.acknowledgeNoteCreate(noteId, snapshot, "a-note", SEEDED_AT, "a");

  assert.equal(ack.outcome, "synced");
  assert.equal(noteRow(db.db, noteId).account_id, "a");
  signIn(db, "b");
  assert.equal(db.getNote(noteId), null);
});

test("private default lookups prefer the account's row over an unclaimed namesake", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a");
  const home = db.getPrivateSpaceId();
  seedFolder(db.db, home, { name: "Personal", isDefault: 1, cloudId: "unknown-folder" });
  seedFolder(db.db, home, { name: "Meetings", isDefault: 1, cloudId: "unknown-meetings" });
  const personal = seedFolder(db.db, home, { name: "Personal", isDefault: 1, accountId: "a" });
  const meetings = seedFolder(db.db, home, { name: "Meetings", isDefault: 1, accountId: "a" });

  db.ensureAccountDefaultFolders();

  assert.equal(db.saveNote("Mine", "").note.folder_id, personal);
  assert.equal(db.getMeetingsFolder().id, meetings);
  assert.deepEqual(
    db
      .getFolders()
      .map(({ id }) => id)
      .sort(),
    [personal, meetings].sort()
  );
});

test("account deletion releases foreign and device notes before deleting their private space", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "b");
  const bHome = db.getPrivateSpaceId();
  signIn(db, "a");
  const own = db.saveNote("A note", "").note;
  const foreign = seedNote(db.db, own.space_id, {
    title: "B note",
    accountId: "b",
    folderId: own.folder_id,
  });
  const device = seedNote(db.db, own.space_id, { title: "Device note", folderId: own.folder_id });
  const chat = seedChat(db.db, {
    title: "B note chat",
    accountId: "b",
    folderId: own.folder_id,
    spaceId: own.space_id,
  });
  db.db.prepare("UPDATE agent_conversations SET note_id = ? WHERE id = ?").run(foreign, chat);

  const result = db.deleteAccountData("a");

  assert.deepEqual(result.deletedNoteIds, [own.id]);
  assert.deepEqual(result.relocatedNotes.map(({ id }) => id).sort(), [foreign, device].sort());
  assert.equal(noteRow(db.db, foreign).space_id, bHome);
  assert.equal(noteRow(db.db, foreign).folder_id, null);
  assert.equal(noteRow(db.db, device).space_id, db._standInPrivateSpaceId());
  assert.equal(noteRow(db.db, device).folder_id, null);
  assert.ok(db.db.prepare("SELECT id FROM agent_conversations WHERE id = ?").get(chat));
  assert.equal(db.db.prepare("SELECT id FROM spaces WHERE id = ?").get(own.space_id), undefined);
  signIn(db, "b");
  assert.ok(db.getNotes().some(({ id }) => id === foreign));
  signIn(db, null);
  assert.ok(db.getNotes().some(({ id }) => id === device));
});

test("proven-foreign defaults are replaced in each affected private workspace", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "b", W1_ACTIVE);
  const activeHome = db.getPrivateSpaceId();
  const otherHome = db.getPrivateSpaceId("w2");
  const emptyHome = db.getPrivateSpaceId("w3");
  const notes = [];
  for (const [spaceId, cloudId] of [
    [activeHome, "foreign-personal-w1"],
    [otherHome, "foreign-personal-w2"],
  ]) {
    const folderId = seedFolder(db.db, spaceId, { name: "Personal", isDefault: 1, cloudId });
    notes.push(seedNote(db.db, spaceId, { title: cloudId, accountId: "b", folderId }));
  }

  db.ensureAccountDefaultFolders(["foreign-personal-w1", "foreign-personal-w2"]);

  for (const noteId of notes) {
    const note = noteRow(db.db, noteId);
    const folder = folderRow(db.db, note.folder_id);
    assert.equal(folder.account_id, "b");
    assert.equal(folder.cloud_id, null);
    assert.equal(folder.space_id, note.space_id);
    assert.equal(note.sync_status, "pending");
  }
  assert.equal(db.getFolders().filter(({ name }) => name === "Personal").length, 2);
  assert.equal(db.getFolders(emptyHome).length, 0, "unaffected empty workspaces stay lazy");
  assert.deepEqual(
    db
      .takeAccountRepairNotes()
      .map(({ id }) => id)
      .sort(),
    notes.sort()
  );
  db.ensureAccountDefaultFolders(["foreign-personal-w1", "foreign-personal-w2"]);
  assert.deepEqual(db.takeAccountRepairNotes(), []);
});

test("sole-account sign-in preserves an unproven cloud folder and files its notes separately", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standIn = db._standInPrivateSpaceId();
  const folderId = seedFolder(db.db, standIn, { name: "Ideas", cloudId: "unknown-folder" });
  const noteId = seedNote(db.db, standIn, { title: "Device draft", folderId });
  signIn(db, "a", W1_ACTIVE);

  db.claimSignedOutPrivateNotes();

  const note = noteRow(db.db, noteId);
  const source = folderRow(db.db, folderId);
  assert.equal(source.account_id, null);
  assert.equal(source.space_id, standIn);
  assert.equal(source.cloud_id, "unknown-folder");
  assert.equal(note.account_id, "a");
  assert.equal(note.space_id, db.getDefaultPrivateSpaceId());
  assert.notEqual(note.folder_id, folderId);
  assert.equal(folderRow(db.db, note.folder_id).cloud_id, null);
  assert.deepEqual(db.claimSignedOutPrivateNotes(), { notes: 0, folders: 0 });
});

test("account deletion preserves unowned folders and foreign container chats from its space", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "b");
  const bHome = db.getPrivateSpaceId();
  signIn(db, "a");
  const aHome = db.getPrivateSpaceId();
  const unclaimed = seedFolder(db.db, aHome, { name: "Legacy cloud", cloudId: "b-cloud-folder" });
  const foreign = seedFolder(db.db, aHome, { name: "B folder", accountId: "b" });
  const deviceNote = seedNote(db.db, aHome, { title: "Device draft", folderId: unclaimed });
  const foreignNote = seedNote(db.db, aHome, {
    title: "B draft",
    folderId: foreign,
    accountId: "b",
  });
  const bChat = seedChat(db.db, {
    title: "B local history",
    accountId: "b",
    spaceId: aHome,
    folderId: unclaimed,
  });
  const deviceChat = seedChat(db.db, {
    title: "Device local history",
    accountId: null,
    spaceId: aHome,
    folderId: unclaimed,
  });
  db.db
    .prepare(
      "INSERT INTO agent_messages (conversation_id, role, content) VALUES (?, 'user', 'Kept')"
    )
    .run(bChat);

  const result = db.deleteAccountData("a");

  assert.deepEqual(result.deletedFolderIds, []);
  assert.equal(folderRow(db.db, unclaimed).space_id, db._standInPrivateSpaceId());
  assert.equal(folderRow(db.db, unclaimed).account_id, null);
  assert.equal(folderRow(db.db, unclaimed).cloud_id, "b-cloud-folder");
  assert.equal(folderRow(db.db, foreign).space_id, bHome);
  assert.equal(noteRow(db.db, deviceNote).folder_id, unclaimed);
  assert.equal(noteRow(db.db, foreignNote).folder_id, foreign);
  assert.deepEqual(chatRow(db.db, bChat), { account_id: "b", space_id: bHome, folder_id: null });
  assert.deepEqual(chatRow(db.db, deviceChat), {
    account_id: null,
    space_id: db._standInPrivateSpaceId(),
    folder_id: unclaimed,
  });
  assert.equal(
    db.db.prepare("SELECT content FROM agent_messages WHERE conversation_id = ?").get(bChat)
      .content,
    "Kept"
  );
  assertEveryRowInItsFolderSpace(db.db);
});

test("a repaired foreign note's chat survives deleting its previous container account", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "a");
  const own = db.saveNote("A note", "").note;
  const noteId = seedNote(db.db, own.space_id, {
    title: "B legacy",
    folderId: own.folder_id,
    cloudId: "b-note",
    ownerUserId: "b",
  });
  const chatId = seedChat(db.db, {
    title: "B note chat",
    accountId: "b",
    spaceId: own.space_id,
  });
  db.db.prepare("UPDATE agent_conversations SET note_id = ? WHERE id = ?").run(noteId, chatId);

  db._repairCloudBoundLegacyRows();
  db.deleteAccountData("a");

  assert.equal(noteRow(db.db, noteId).account_id, "b");
  assert.deepEqual(chatRow(db.db, chatId), { account_id: "b", space_id: null, folder_id: null });
});

test("a proven-foreign legacy Videos default gets an owned replacement only in its workspace", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "b", W1_ACTIVE);
  const home = db.getPrivateSpaceId();
  const other = db.getPrivateSpaceId("w2");
  const legacy = seedFolder(db.db, home, { name: "Videos", isDefault: 1, cloudId: "a-videos" });
  const noteId = seedNote(db.db, home, { title: "B video", accountId: "b", folderId: legacy });

  db.ensureAccountDefaultFolders(["a-videos"]);

  const visible = db.getFolders(home).filter(({ name }) => name === "Videos");
  assert.equal(visible.length, 1);
  assert.equal(visible[0].account_id, "b");
  assert.notEqual(visible[0].id, legacy);
  assert.equal(noteRow(db.db, noteId).folder_id, visible[0].id);
  assert.equal(folderRow(db.db, legacy).cloud_id, "a-videos");
  db.ensureDefaultFolders(other);
  assert.equal(
    db.getFolders(other).some(({ name }) => name === "Videos"),
    false
  );
});

test("default repair failures keep startup available and leave repair eligible to retry", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  signIn(db, "b");
  const home = db.getPrivateSpaceId();
  const folderId = seedFolder(db.db, home, { name: "Personal", isDefault: 1, cloudId: "a-folder" });
  const noteId = seedNote(db.db, home, { title: "Misplaced", accountId: "b", folderId });
  db.db.exec(`CREATE TRIGGER interrupt_default_repair BEFORE UPDATE OF folder_id ON notes
    BEGIN SELECT RAISE(ABORT, 'repair interrupted'); END`);
  t.mock.method(debugLogger, "error", () => {});

  assert.doesNotThrow(() => db.ensureAccountDefaultFolders(["a-folder"]));
  assert.equal(noteRow(db.db, noteId).folder_id, folderId);
  assert.deepEqual(db.takeAccountRepairNotes(), []);
  assert.equal(
    db.db
      .prepare("SELECT COUNT(*) AS count FROM folders WHERE space_id = ? AND account_id = 'b'")
      .get(home).count,
    0
  );
  db.db.exec("DROP TRIGGER interrupt_default_repair");
  db.ensureAccountDefaultFolders(["a-folder"]);
  assert.notEqual(noteRow(db.db, noteId).folder_id, folderId);
  assert.deepEqual(
    db.takeAccountRepairNotes().map(({ id }) => id),
    [noteId]
  );
});

test("owners discovered during upgrade repair disable sole-account signed-out visibility", (t) => {
  const db = createFreshDeviceDb(t);
  if (!db) return;
  const standIn = db._standInPrivateSpaceId();
  const knownOwner = seedNote(db.db, standIn, {
    title: "A cloud note",
    cloudId: "a-cloud-note",
    ownerUserId: "a",
  });
  const sharedDraft = seedNote(db.db, standIn, { title: "Shared device draft" });
  assert.deepEqual(db.db.prepare("SELECT account_id FROM device_accounts").all(), []);

  const upgraded = relaunchFromVersion5(t, db);
  assert.equal(noteRow(upgraded.db, knownOwner).account_id, "a");
  signIn(upgraded, "b");
  assert.equal(upgraded.hasOtherAccountRows(), true);
  assert.deepEqual(upgraded.claimSignedOutPrivateNotes(), { notes: 0, folders: 0 });
  assert.equal(noteRow(upgraded.db, sharedDraft).account_id, null);
  upgraded.db
    .prepare("INSERT INTO transcriptions (text, account_id) VALUES ('B private history', 'b')")
    .run();
  const bChat = seedChat(upgraded.db, { title: "B private chat", accountId: "b" });
  assert.ok(upgraded.getTranscriptions().some(({ text }) => text === "B private history"));
  assert.ok(upgraded.getAgentConversation(bChat));

  signIn(upgraded, null);

  assert.deepEqual(upgraded.getAccountScope(), { accountId: null, visibleAccountId: null });
  assert.equal(
    upgraded.getTranscriptions().some(({ text }) => text === "B private history"),
    false
  );
  assert.equal(upgraded.getAgentConversation(bChat), null);
  assert.ok(upgraded.getNote(sharedDraft));
  assert.deepEqual(
    upgraded.db.prepare("SELECT account_id FROM device_accounts ORDER BY account_id").all(),
    [{ account_id: "a" }, { account_id: "b" }]
  );
});
