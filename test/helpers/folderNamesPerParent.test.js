// Folder names are unique among siblings, so Client A/2024 and Client B/2024 can
// share a space once a pull brings them. Every path that takes a subfolder to
// the top level must then survive a top-level folder of its name.

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

const { createDb } = require("./harness/db.js");
const DatabaseManager = require("../../src/helpers/database.js");

const ACCOUNT = "account-a";

function setup(t) {
  const db = createDb(t);
  if (!db) return null;
  db.setActiveAccountId(ACCOUNT);
  return db;
}

// A pulled row, written as the pull leaves it: local creates refuse a name
// taken anywhere in the space.
function pulledFolder(db, { name, spaceId, parentId = null, accountId = null }) {
  const id = db.db
    .prepare(
      `INSERT INTO folders (name, space_id, parent_folder_id, account_id, client_folder_id, cloud_id, sync_status)
       VALUES (?, ?, ?, ?, ?, ?, 'synced')`
    )
    .run(name, spaceId, parentId, accountId, randomUUID(), `cloud-${randomUUID()}`).lastInsertRowid;
  return folder(db, id);
}

const folder = (db, id) => db.db.prepare("SELECT * FROM folders WHERE id = ?").get(id) ?? null;
const note = (db, id) => db.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) ?? null;

function syncedNote(db, title, folderId, spaceId) {
  const saved = db.saveNote(title, "body", "personal", null, null, folderId, spaceId).note;
  db.db
    .prepare("UPDATE notes SET cloud_id = ?, sync_status = 'synced' WHERE id = ?")
    .run(`cloud-note-${saved.id}`, saved.id);
  return note(db, saved.id);
}

function teamSpace(db, name = "Team") {
  const id = db.db
    .prepare(
      "INSERT INTO spaces (client_space_id, kind, name, sort_order, workspace_id, cloud_space_id) VALUES (?, 'team', ?, 1, 'workspace-1', ?)"
    )
    .run(randomUUID(), name, `cloud-space-${randomUUID()}`).lastInsertRowid;
  db.db.prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, ?)").run(id, ACCOUNT);
  return db.getSpace(id);
}

// Clients A and B with a "2024" each, and a top-level "2024" beside them.
function twoClients(db, spaceId, accountId) {
  const clientA = pulledFolder(db, { name: "Client A", spaceId, accountId });
  const clientB = pulledFolder(db, { name: "Client B", spaceId, accountId });
  const yearA = pulledFolder(db, { name: "2024", spaceId, accountId, parentId: clientA.id });
  const yearB = pulledFolder(db, { name: "2024", spaceId, accountId, parentId: clientB.id });
  const top = pulledFolder(db, { name: "2024", spaceId, accountId });
  return { clientA, clientB, yearA, yearB, top };
}

test("folder names are unique among siblings, not across the space", (t) => {
  const db = setup(t);
  if (!db) return;
  const spaceId = db.getPrivateSpaceId();
  const { clientA } = twoClients(db, spaceId, ACCOUNT);

  assert.throws(
    () => pulledFolder(db, { name: "2024", spaceId, accountId: ACCOUNT }),
    /UNIQUE constraint failed/,
    "top-level folders stay unique among themselves"
  );
  assert.throws(
    () => pulledFolder(db, { name: "2024", spaceId, accountId: ACCOUNT, parentId: clientA.id }),
    /UNIQUE constraint failed/,
    "so do a parent's subfolders"
  );
});

const OLD_TOP_LEVEL_INDEXES = [
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_space_legacy_name ON folders(space_id, name) WHERE deleted_at IS NULL AND account_id IS NULL",
  "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_space_account_name ON folders(space_id, account_id, name) WHERE deleted_at IS NULL AND account_id IS NOT NULL",
];

test("a database from an older build gets names scoped to the parent, and an older build still opens it", (t) => {
  const db = setup(t);
  if (!db) return;
  const sqlite = db.db;
  // As 1.12 left it: names unique per space at any level.
  sqlite.exec("DROP INDEX idx_folders_space_legacy_name");
  sqlite.exec("DROP INDEX idx_folders_space_account_name");
  sqlite.exec("DROP INDEX idx_folders_subfolder_legacy_name");
  sqlite.exec("DROP INDEX idx_folders_subfolder_account_name");
  for (const statement of OLD_TOP_LEVEL_INDEXES) sqlite.exec(statement);
  const spaceId = db.getPrivateSpaceId();
  sqlite.close();

  const next = new DatabaseManager();
  t.after(() => next.db.open && next.db.close());
  next.setActiveAccountId(ACCOUNT);
  const indexSql = (name) =>
    next.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?").get(name)
      ?.sql ?? "";
  for (const name of [
    "idx_folders_space_legacy_name",
    "idx_folders_space_account_name",
    "idx_folders_subfolder_legacy_name",
    "idx_folders_subfolder_account_name",
  ]) {
    assert.match(indexSql(name), /parent_folder_id/, `${name} is scoped to the parent`);
  }
  twoClients(next, spaceId, ACCOUNT);
  twoClients(next, spaceId, null);

  // An older build runs its index statements at every launch; they find the
  // indexes by name and leave them, so it still opens this database.
  for (const statement of OLD_TOP_LEVEL_INDEXES) next.db.exec(statement);
  next.db.close();
  const again = new DatabaseManager();
  t.after(() => again.db.open && again.db.close());
  assert.equal(
    again.db.prepare("SELECT COUNT(*) AS count FROM folders WHERE name = '2024'").get().count,
    6
  );
});

test("a subfolder never moves beside a namesake here, unless a refused parent sends it up renamed", (t) => {
  const db = setup(t);
  if (!db) return;
  const spaceId = db.getPrivateSpaceId();
  const { clientA, yearB } = twoClients(db, spaceId, ACCOUNT);
  const clientC = db.createFolder("Client C", spaceId).folder;

  assert.deepEqual(db.setFolderParent(yearB.id, null), {
    success: false,
    error: "A folder with that name already exists",
    takenName: "2024",
    takenInFolderId: null,
  });
  assert.deepEqual(db.setFolderParent(yearB.id, clientA.id), {
    success: false,
    error: "A folder with that name already exists",
    takenName: "2024",
    takenInFolderId: clientA.id,
  });
  assert.equal(folder(db, yearB.id).sync_status, "synced", "a refused move changes nothing");

  const intoC = db.setFolderParent(yearB.id, clientC.id);
  assert.equal(intoC.success, true, "nothing under Client C has the name");
  assert.equal(intoC.folder.name, "2024");

  const unnested = db.setFolderParent(yearB.id, null, { renameOnClash: true });
  assert.equal(unnested.success, true);
  assert.equal(unnested.folder.parent_folder_id, null);
  assert.equal(unnested.folder.name, "2024 (2)");
  assert.equal(unnested.folder.sync_status, "pending", "the new name goes up with the move");
});

for (const preserveFolder of [false, true]) {
  test(`a revoked teamspace parent lifts its subfolder beside a top-level namesake (${preserveFolder ? "folder kept" : "folder dropped"})`, (t) => {
    const db = setup(t);
    if (!db) return;
    const team = teamSpace(db);
    const { clientB, yearA, yearB, top } = twoClients(db, team.id, null);
    const kept = syncedNote(db, "B's plan", yearB.id, team.id);
    const topNote = syncedNote(db, "Top plan", top.id, team.id);

    const result = db.relocateRevokedFolder(clientB.id, db.getPrivateSpaceId(), preserveFolder);

    assert.equal(result.success, true);
    const lifted = folder(db, yearB.id);
    assert.equal(lifted.space_id, team.id);
    assert.equal(lifted.parent_folder_id, null);
    assert.equal(lifted.name, "2024 (2)");
    assert.equal(lifted.cloud_id, yearB.cloud_id);
    assert.equal(folder(db, top.id).name, "2024");
    assert.equal(folder(db, yearA.id).name, "2024");
    assert.equal(note(db, kept.id).folder_id, yearB.id);
    assert.equal(note(db, kept.id).deleted_at, null);
    assert.equal(note(db, topNote.id).folder_id, top.id);
  });
}

test("purging a teamspace with same-named subfolders and a top-level namesake", (t) => {
  const db = setup(t);
  if (!db) return;
  const team = teamSpace(db);
  // Ids in the order that lifts a subfolder beside the top-level "2024" when
  // its parent's row goes first.
  const { yearA, yearB } = twoClients(db, team.id, null);

  const result = db.purgeSpace(team.id);

  assert.equal(result.success, true);
  for (const row of [yearA, yearB]) assert.equal(folder(db, row.id), null);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM folders WHERE space_id = ?").get(team.id).count,
    0
  );
});

test("deleting the account removes its same-named subfolders and their notes", (t) => {
  const db = setup(t);
  if (!db) return;
  const spaceId = db.getPrivateSpaceId();
  const { yearB } = twoClients(db, spaceId, ACCOUNT);
  const inYearB = db.saveNote("B's plan", "body", "personal", null, null, yearB.id).note;

  db.deleteAccountData(ACCOUNT);

  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM folders WHERE account_id = ?").get(ACCOUNT).count,
    0
  );
  assert.equal(note(db, inYearB.id), null);
});

test("a folder the server moves into another space keeps its name beside a subfolder namesake there", (t) => {
  const db = setup(t);
  if (!db) return;
  const from = teamSpace(db, "From");
  const to = teamSpace(db, "To");
  const clientB = pulledFolder(db, { name: "Client B", spaceId: from.id });
  const yearB = pulledFolder(db, { name: "2024", spaceId: from.id, parentId: clientB.id });
  const kept = syncedNote(db, "B's plan", yearB.id, from.id);
  const clientA = pulledFolder(db, { name: "Client A", spaceId: to.id });
  pulledFolder(db, { name: "2024", spaceId: to.id, parentId: clientA.id });
  const cloudRow = {
    id: yearB.cloud_id,
    client_folder_id: yearB.client_folder_id,
    name: "2024",
    is_default: false,
    sort_order: 3,
    parent_folder_id: null,
    created_at: "2026-11-01T10:00:00.000Z",
    updated_at: "2026-11-02T10:00:00.000Z",
  };

  const moved = db.upsertFolderFromCloud(cloudRow, to.id);
  assert.equal(moved.id, yearB.id);
  assert.equal(moved.space_id, to.id);
  assert.equal(moved.parent_folder_id, null);
  assert.equal(moved.name, "2024", "only a subfolder holds the name there");
  assert.equal(note(db, kept.id).folder_id, yearB.id);

  // With a top-level "2024" there too, it comes under a free name instead.
  const back = db.upsertFolderFromCloud(
    { ...cloudRow, updated_at: "2026-11-03T10:00:00.000Z" },
    from.id
  );
  pulledFolder(db, { name: "2024", spaceId: to.id });
  const again = db.upsertFolderFromCloud(
    { ...cloudRow, updated_at: "2026-11-04T10:00:00.000Z" },
    to.id
  );
  assert.equal(back.id, yearB.id);
  assert.equal(again.id, yearB.id);
  assert.equal(again.space_id, to.id);
  assert.equal(again.name, "2024 (2)");
  assert.equal(again.cloud_id, yearB.cloud_id);
  assert.equal(note(db, kept.id).folder_id, yearB.id);
});

test("a pulled subfolder joins the unlinked namesake under its own parent, never one elsewhere", (t) => {
  const db = setup(t);
  if (!db) return;
  const team = teamSpace(db);
  const clientB = pulledFolder(db, { name: "Client B", spaceId: team.id });
  const elsewhere = pulledFolder(db, { name: "Q1", spaceId: team.id, parentId: clientB.id });
  const clientA = pulledFolder(db, { name: "Client A", spaceId: team.id });
  // Made here before its first push, and on another device too.
  const mine = pulledFolder(db, { name: "Q1", spaceId: team.id, parentId: clientA.id });
  db.db
    .prepare("UPDATE folders SET cloud_id = NULL, sync_status = 'pending' WHERE id = ?")
    .run(mine.id);

  const stored = db.upsertFolderFromCloud(
    {
      id: "cloud-q1-a",
      client_folder_id: "cf-q1-other-device",
      name: "Q1",
      is_default: false,
      sort_order: 4,
      parent_folder_id: clientA.cloud_id,
      created_at: "2026-11-01T10:00:00.000Z",
      updated_at: "2026-11-01T10:00:00.000Z",
    },
    team.id
  );

  assert.equal(stored.id, mine.id, "the local namesake under Client A takes the cloud row");
  assert.equal(stored.cloud_id, "cloud-q1-a");
  assert.equal(stored.name, "Q1");
  assert.equal(stored.parent_folder_id, clientA.id);
  assert.equal(folder(db, elsewhere.id).cloud_id, elsewhere.cloud_id);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS count FROM folders WHERE name LIKE 'Q1%'").get().count,
    2
  );
});

test("a parent link gives back only a copy's name, and never a default's", (t) => {
  const db = setup(t);
  if (!db) return;
  const team = teamSpace(db);
  const renamed = pulledFolder(db, { name: "Thoughts", spaceId: team.id });
  const copy = pulledFolder(db, { name: "Ideas (2)", spaceId: team.id });
  const link = (row, name) => ({
    cloudId: row.cloud_id,
    parentCloudId: null,
    snapshot: row,
    adoptIfPending: false,
    name,
  });

  db.applyCloudFolderParents([link(renamed, "Ideas"), link(copy, "Ideas")]);
  assert.equal(folder(db, renamed.id).name, "Thoughts", "another name is the user's");
  assert.equal(folder(db, copy.id).name, "Ideas");

  const spaceId = db.getPrivateSpaceId();
  const personal = pulledFolder(db, { name: "Personal (2)", spaceId, accountId: ACCOUNT });
  db.db.prepare("UPDATE folders SET is_default = 1 WHERE id = ?").run(personal.id);
  db.applyCloudFolderParents([link(folder(db, personal.id), "Personal")]);
  assert.equal(folder(db, personal.id).name, "Personal (2)");
});

test("a parent link a later link frees the way for keeps its name, even with no cloud name to restore", (t) => {
  const db = setup(t);
  if (!db) return;
  const team = teamSpace(db);
  const clientA = pulledFolder(db, { name: "Client A", spaceId: team.id });
  const clientB = pulledFolder(db, { name: "Client B", spaceId: team.id });
  const clientC = pulledFolder(db, { name: "Client C", spaceId: team.id });
  const yearA = pulledFolder(db, { name: "2024", spaceId: team.id, parentId: clientA.id });
  const yearB = pulledFolder(db, { name: "2024", spaceId: team.id, parentId: clientB.id });
  // B's "2024" moves to Client C, and A's takes its place under Client B; the
  // links list A's first, and say nothing of names (an older version's).
  const link = (row, parent) => ({
    cloudId: row.cloud_id,
    parentCloudId: parent.cloud_id,
    snapshot: row,
    adoptIfPending: false,
  });

  db.applyCloudFolderParents([link(yearA, clientB), link(yearB, clientC)]);

  assert.equal(folder(db, yearA.id).parent_folder_id, clientB.id);
  assert.equal(folder(db, yearA.id).name, "2024");
  assert.equal(folder(db, yearB.id).parent_folder_id, clientC.id);
  assert.equal(folder(db, yearB.id).name, "2024");
});

test("a folder found by name is the top-level one, never a guess between subfolders", (t) => {
  const db = setup(t);
  if (!db) return;
  const spaceId = db.getPrivateSpaceId();
  const clientA = pulledFolder(db, { name: "Client A", spaceId, accountId: ACCOUNT });
  const clientB = pulledFolder(db, { name: "Client B", spaceId, accountId: ACCOUNT });
  const named = () => db._privateFolderNamed(spaceId, ACCOUNT, "2024");

  const yearA = pulledFolder(db, {
    name: "2024",
    spaceId,
    accountId: ACCOUNT,
    parentId: clientA.id,
  });
  assert.equal(named(), yearA.id, "the only folder of that name stands for it");
  pulledFolder(db, { name: "2024", spaceId, accountId: ACCOUNT, parentId: clientB.id });
  assert.equal(named(), null, "two clients' folders: no guess");
  const top = pulledFolder(db, { name: "2024", spaceId, accountId: ACCOUNT });
  assert.equal(named(), top.id);
});

test("a signed-out note joins the account's top-level namesake, not a client's subfolder", (t) => {
  const db = createDb(t);
  if (!db) return;
  // Written signed out, in the stand-in's copy of a cloud folder "2024" that
  // has no link at home: its notes join the account's folder of that name.
  const standInId = db.getPrivateSpaceId();
  const standInYear = db.createFolder("2024", standInId).folder;
  db.db
    .prepare("UPDATE folders SET cloud_id = 'cloud-old-2024', sync_status = 'synced' WHERE id = ?")
    .run(standInYear.id);
  const draft = db.saveNote("Draft", "body", "personal", null, null, standInYear.id).note;
  db.setActiveAccountId(ACCOUNT);
  const home = db.getPrivateSpaceId();
  const clientA = pulledFolder(db, { name: "Client A", spaceId: home, accountId: ACCOUNT });
  const clientB = pulledFolder(db, { name: "Client B", spaceId: home, accountId: ACCOUNT });
  pulledFolder(db, { name: "2024", spaceId: home, accountId: ACCOUNT, parentId: clientA.id });
  pulledFolder(db, { name: "2024", spaceId: home, accountId: ACCOUNT, parentId: clientB.id });

  db.claimSignedOutPrivateNotes();

  const filed = folder(db, note(db, draft.id).folder_id);
  assert.equal(filed.space_id, home);
  assert.equal(filed.parent_folder_id, null, "neither client's 2024 takes it");
  assert.equal(filed.name, "2024");
  assert.equal(note(db, draft.id).deleted_at, null);
});
