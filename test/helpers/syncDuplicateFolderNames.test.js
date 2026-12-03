// Folder names are unique per parent: Client A/2024 and Client B/2024 can sit in
// one space. The server still refuses that today, but once it allows it, a pull
// must keep the two as two local folders, each with its own cloud identity and
// notes, across repeated pulls and later edits.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const {
  installBrowserGlobals,
  resetBrowserGlobals,
  enableSync,
  establishValidatedAuth,
  stopSyncTimers,
  window: browserWindow,
  localStorage: browserLocalStorage,
} = require("./harness/browserGlobals.js");
const { createElectronApi } = require("./harness/electronApiBridge.js");
const { createFakeCloud } = require("./harness/fakeCloud.js");
const { TEAM_ACCOUNT, joinTeamSpace } = require("./harness/teamSpace.js");

installBrowserGlobals();

const loadSync = () => import("../../src/services/SyncService.ts");

async function setupPersonal(t, cloudConfig) {
  resetBrowserGlobals();
  const db = createDb(t);
  if (!db) return null;
  enableSync();
  db.setActiveAccountId(TEAM_ACCOUNT);
  const cloud = createFakeCloud(cloudConfig);
  browserWindow.electronAPI = createElectronApi(db, { cloud });
  await establishValidatedAuth(TEAM_ACCOUNT);
  browserLocalStorage.setItem(`syncCursors.privateBackup:${TEAM_ACCOUNT}`, "1");
  return { db, cloud };
}

async function setupTeam(t, cloudConfig) {
  resetBrowserGlobals();
  const db = createDb(t);
  if (!db) return null;
  enableSync();
  const cloud = createFakeCloud(cloudConfig);
  browserWindow.electronAPI = createElectronApi(db, { cloud });
  const team = joinTeamSpace(db, cloud);
  await establishValidatedAuth();
  return { db, cloud, team };
}

async function sync(t) {
  const { SyncService } = await loadSync();
  const service = new SyncService();
  t.after(() => stopSyncTimers(service));
  await service.syncAll(true);
  return service;
}

const byCloudId = (db, cloudId) =>
  db.db.prepare("SELECT * FROM folders WHERE cloud_id = ?").get(cloudId) ?? null;
const noteByClientId = (db, clientNoteId) =>
  db.db.prepare("SELECT * FROM notes WHERE client_note_id = ?").get(clientNoteId) ?? null;
const liveFoldersNamed = (db, name) =>
  db.db.prepare("SELECT * FROM folders WHERE name = ? AND deleted_at IS NULL").all(name);

// Clients A and B, each with a "2024" subfolder holding one note. With
// childrenFirst, the subfolders are older than their parents, so the pull
// stores them before the parents arrive.
async function seedTwoClients(cloud, { childrenFirst = false } = {}) {
  // Real time, moving on at least a millisecond per write: the order rows were
  // written in is the order a pull reads them, and later edits pass the cursor.
  let last = 0;
  cloud.setClock(() => new Date((last = Math.max(Date.now(), last + 1))).toISOString());
  const clientA = cloud.seedFolder({ client_folder_id: "cf-a", name: "Client A", sort_order: 1 });
  const clientB = cloud.seedFolder({ client_folder_id: "cf-b", name: "Client B", sort_order: 2 });
  const yearA = cloud.seedFolder({
    client_folder_id: "cf-a-2024",
    name: "2024",
    sort_order: 3,
    parent_folder_id: clientA.id,
  });
  const yearB = cloud.seedFolder({
    client_folder_id: "cf-b-2024",
    name: "2024",
    sort_order: 4,
    parent_folder_id: clientB.id,
  });
  if (childrenFirst) {
    // An edit on the server moves the parents past their subfolders.
    for (const parent of [clientA, clientB]) {
      await cloud.request({
        method: "PATCH",
        path: "/api/folders/update",
        body: { id: parent.id, sort_order: parent.sort_order + 10 },
      });
    }
  }
  cloud.seedNote({ client_note_id: "cn-a", title: "A's plan", folder_id: yearA.id });
  cloud.seedNote({ client_note_id: "cn-b", title: "B's plan", folder_id: yearB.id });
  return { clientA, clientB, yearA, yearB };
}

function assertTwoYears(db, { clientA, clientB, yearA, yearB }) {
  const localA = byCloudId(db, yearA.id);
  const localB = byCloudId(db, yearB.id);
  assert.ok(localA && localB, "each cloud folder has a local row");
  assert.notEqual(localA.id, localB.id, "the two cloud folders stay two local folders");
  assert.equal(localA.name, "2024");
  assert.equal(localB.name, "2024", "each keeps its own name, not a disambiguated copy");
  assert.equal(localA.parent_folder_id, byCloudId(db, clientA.id).id);
  assert.equal(localB.parent_folder_id, byCloudId(db, clientB.id).id);
  assert.equal(localA.client_folder_id, "cf-a-2024");
  assert.equal(localB.client_folder_id, "cf-b-2024");
  assert.equal(noteByClientId(db, "cn-a").folder_id, localA.id);
  assert.equal(noteByClientId(db, "cn-b").folder_id, localB.id);
}

for (const childrenFirst of [false, true]) {
  test(`pulled same-named subfolders stay apart (${childrenFirst ? "subfolders first" : "parents first"})`, async (t) => {
    const ctx = await setupPersonal(t);
    if (!ctx) return;
    const { db, cloud } = ctx;
    const seeded = await seedTwoClients(cloud, { childrenFirst });

    await sync(t);
    assertTwoYears(db, seeded);
  });
}

test("pulled same-named teamspace subfolders stay apart", async (t) => {
  const ctx = await setupTeam(t);
  if (!ctx) return;
  const { db, cloud, team } = ctx;
  const seeded = await seedTwoClients(cloud, { childrenFirst: true });

  await sync(t);
  assertTwoYears(db, seeded);
  assert.equal(byCloudId(db, seeded.yearB.id).space_id, team.id);
});

const patchFolder = (cloud, id, updates) =>
  cloud.request({ method: "PATCH", path: "/api/folders/update", body: { id, ...updates } });
const cloudNoteOf = (cloud, clientNoteId) =>
  cloud.notes().find((note) => note.client_note_id === clientNoteId);

// In a teamspace, whose notes sync whole (a Private's stay on the device).
test("same-named subfolders keep their notes across repeated pulls and later edits", async (t) => {
  const ctx = await setupTeam(t);
  if (!ctx) return;
  const { db, cloud } = ctx;
  const seeded = await seedTwoClients(cloud);
  await sync(t);

  // The server touches both, so each pull sends them again.
  for (const pass of [1, 2, 3]) {
    await patchFolder(cloud, seeded.yearA.id, { sort_order: 10 + pass });
    await patchFolder(cloud, seeded.yearB.id, { sort_order: 20 + pass });
    await sync(t);
    assertTwoYears(db, seeded);
  }

  // Edits here go up under each note's own folder, never its namesake's.
  for (const [clientNoteId, title] of [
    ["cn-a", "A, edited"],
    ["cn-b", "B, edited"],
  ]) {
    const { id } = noteByClientId(db, clientNoteId);
    db.updateNote(id, { title });
    // SQLite keeps whole seconds; the cloud's copy was written this second too.
    db.db
      .prepare("UPDATE notes SET updated_at = datetime('now', '+5 seconds') WHERE id = ?")
      .run(id);
  }
  await sync(t);
  assert.equal(cloudNoteOf(cloud, "cn-a").folder_id, seeded.yearA.id);
  assert.equal(cloudNoteOf(cloud, "cn-b").folder_id, seeded.yearB.id);
  assert.equal(cloudNoteOf(cloud, "cn-b").title, "B, edited");

  // A folder edit goes to that folder's own cloud row.
  assert.equal(db.renameFolder(byCloudId(db, seeded.yearB.id).id, "2024 B").success, true);
  await sync(t);
  assert.equal(cloud.folder(seeded.yearB.id).name, "2024 B");
  assert.equal(cloud.folder(seeded.yearB.id).parent_folder_id, seeded.clientB.id);
  assert.equal(cloud.folder(seeded.yearA.id).name, "2024");
  assert.equal(cloud.folder(seeded.yearA.id).parent_folder_id, seeded.clientA.id);
  assert.equal(cloudNoteOf(cloud, "cn-a").folder_id, seeded.yearA.id);
  assert.equal(cloudNoteOf(cloud, "cn-b").folder_id, seeded.yearB.id);
  assert.equal(liveFoldersNamed(db, "2024").length, 1);
});

// Two clients' "2024" subfolders plus a top-level "2024" with a note of its own,
// so any subfolder that goes top-level meets a namesake there.
async function seedWithTopLevelNamesake(cloud) {
  const seeded = await seedTwoClients(cloud);
  const top = cloud.seedFolder({ client_folder_id: "cf-top-2024", name: "2024", sort_order: 5 });
  cloud.seedNote({ client_note_id: "cn-top", title: "Top plan", folder_id: top.id });
  return { ...seeded, top };
}

function assertNotesFiled(db, seeded) {
  assert.equal(noteByClientId(db, "cn-a").folder_id, byCloudId(db, seeded.yearA.id).id);
  assert.equal(noteByClientId(db, "cn-b").folder_id, byCloudId(db, seeded.yearB.id).id);
  assert.equal(noteByClientId(db, "cn-top").folder_id, byCloudId(db, seeded.top.id).id);
  for (const clientNoteId of ["cn-a", "cn-b", "cn-top"]) {
    assert.equal(noteByClientId(db, clientNoteId).deleted_at, null, `${clientNoteId} is kept`);
  }
}

for (const subfolderFirst of [false, true]) {
  test(`a pulled parent delete lifts its subfolder beside a top-level namesake (${subfolderFirst ? "un-nest first" : "delete first"})`, async (t) => {
    const ctx = await setupPersonal(t);
    if (!ctx) return;
    const { db, cloud } = ctx;
    const seeded = await seedWithTopLevelNamesake(cloud);
    await sync(t);
    assert.equal(byCloudId(db, seeded.top.id).name, "2024");

    // As lib/folders-service.ts deleteFolder: live subfolders go top-level.
    const unnest = () => patchFolder(cloud, seeded.yearB.id, { parent_folder_id: null });
    const remove = () =>
      cloud.request({
        method: "DELETE",
        path: "/api/folders/delete",
        body: { id: seeded.clientB.id },
      });
    if (subfolderFirst) await unnest();
    await remove();
    if (!subfolderFirst) await unnest();

    // The delete lands in the pass that brings it, and a later pass changes nothing.
    for (const pass of [1, 2]) {
      await sync(t);
      assert.equal(byCloudId(db, seeded.clientB.id), null, `pass ${pass}: the parent is gone`);
      const lifted = byCloudId(db, seeded.yearB.id);
      assert.equal(lifted.parent_folder_id, null);
      assert.equal(lifted.name, "2024 (2)", "the top-level name is held, so it takes a free one");
      assert.equal(lifted.client_folder_id, "cf-b-2024");
      assert.equal(byCloudId(db, seeded.top.id).name, "2024");
      assert.equal(byCloudId(db, seeded.yearA.id).name, "2024");
      assertNotesFiled(db, seeded);
    }
    assert.equal(cloud.folder(seeded.yearB.id).name, "2024", "the local name is not pushed");
  });
}

test("a subfolder the server moves top-level beside a namesake comes down under a free name", async (t) => {
  const ctx = await setupPersonal(t);
  if (!ctx) return;
  const { db, cloud } = ctx;
  const seeded = await seedWithTopLevelNamesake(cloud);
  await sync(t);

  await patchFolder(cloud, seeded.yearB.id, { parent_folder_id: null });
  await sync(t);
  await sync(t);

  const moved = byCloudId(db, seeded.yearB.id);
  assert.equal(moved.parent_folder_id, null);
  assert.equal(moved.name, "2024 (2)");
  assert.equal(moved.sync_status, "synced");
  assertNotesFiled(db, seeded);
  assert.equal(cloud.logFor("/api/folders/update").length, 1, "nothing is pushed back");
});

test("two same-named subfolders trading parents both keep their names", async (t) => {
  const ctx = await setupPersonal(t);
  if (!ctx) return;
  const { db, cloud } = ctx;
  const seeded = await seedTwoClients(cloud);
  await sync(t);

  await patchFolder(cloud, seeded.yearA.id, { parent_folder_id: seeded.clientB.id });
  await patchFolder(cloud, seeded.yearB.id, { parent_folder_id: seeded.clientA.id });
  await sync(t);

  const yearA = byCloudId(db, seeded.yearA.id);
  const yearB = byCloudId(db, seeded.yearB.id);
  assert.equal(yearA.parent_folder_id, byCloudId(db, seeded.clientB.id).id);
  assert.equal(yearB.parent_folder_id, byCloudId(db, seeded.clientA.id).id);
  assert.equal(yearA.name, "2024");
  assert.equal(yearB.name, "2024");
  assert.equal(noteByClientId(db, "cn-a").folder_id, yearA.id);
  assert.equal(noteByClientId(db, "cn-b").folder_id, yearB.id);
});

test("a chain the pull repairs lifts the subfolder beside a top-level namesake", async (t) => {
  const ctx = await setupPersonal(t);
  if (!ctx) return;
  const { db, cloud } = ctx;
  const seeded = await seedWithTopLevelNamesake(cloud);
  await sync(t);

  // Client B goes under Client A while it still holds its "2024": one level too deep.
  await patchFolder(cloud, seeded.clientB.id, { parent_folder_id: seeded.clientA.id });
  await sync(t);

  assert.equal(
    byCloudId(db, seeded.clientB.id).parent_folder_id,
    byCloudId(db, seeded.clientA.id).id
  );
  const lifted = byCloudId(db, seeded.yearB.id);
  assert.equal(lifted.parent_folder_id, null);
  assert.equal(lifted.name, "2024 (2)");
  assertNotesFiled(db, seeded);
});

test("a subfolder whose parent the server refuses goes top-level under a free name", async (t) => {
  const ctx = await setupPersonal(t);
  if (!ctx) return;
  const { db, cloud } = ctx;
  const seeded = await seedWithTopLevelNamesake(cloud);
  const clientC = cloud.seedFolder({ client_folder_id: "cf-c", name: "Client C", sort_order: 6 });
  await sync(t);

  const yearB = byCloudId(db, seeded.yearB.id);
  const moved = db.setFolderParent(yearB.id, byCloudId(db, clientC.id).id);
  assert.equal(moved.success, true, "no folder under Client C has the name");
  t.mock.method(console, "warn", () => {});
  cloud.failNext(
    (call) => call.path === "/api/folders/update" && call.body?.id === seeded.yearB.id,
    { status: 400, code: "invalid_parent_folder" }
  );
  await sync(t);
  await sync(t);

  const unnested = byCloudId(db, seeded.yearB.id);
  assert.equal(unnested.parent_folder_id, null);
  assert.equal(unnested.name, "2024 (2)");
  assert.equal(unnested.sync_status, "synced");
  assert.equal(cloud.folder(seeded.yearB.id).parent_folder_id, null);
  assert.equal(cloud.folder(seeded.yearB.id).name, "2024 (2)", "its new name goes up with it");
  assert.equal(cloudNoteOf(cloud, "cn-b").folder_id, seeded.yearB.id);
  assertNotesFiled(db, seeded);
});

test("a denied delete of a teamspace subfolder brings it back beside its namesake", async (t) => {
  const ctx = await setupTeam(t);
  if (!ctx) return;
  const { db, cloud } = ctx;
  const seeded = await seedTwoClients(cloud);
  await sync(t);

  const yearB = byCloudId(db, seeded.yearB.id);
  assert.equal(db.deleteFolder(yearB.id).success, true);
  assert.notEqual(noteByClientId(db, "cn-b").deleted_at, null, "hidden while the delete is out");
  cloud.failNext("DELETE /api/folders/delete", { status: 403, code: "folder_access_denied" });
  await sync(t);

  const back = byCloudId(db, seeded.yearB.id);
  assert.equal(back.deleted_at, null, "the namesake under Client A doesn't keep it hidden");
  assert.equal(back.name, "2024");
  assert.equal(back.parent_folder_id, byCloudId(db, seeded.clientB.id).id);
  assert.equal(noteByClientId(db, "cn-b").deleted_at, null);
  assert.equal(noteByClientId(db, "cn-b").folder_id, back.id);
  assert.ok(cloud.folder(seeded.yearB.id), "the cloud folder is still there");
});

test("the parent backfill never takes back an older cloud name over a newer one here", async (t) => {
  const ctx = await setupTeam(t);
  if (!ctx) return;
  const { db, cloud, team } = ctx;
  // The cloud row predates a rename this device made and synced.
  const ideas = cloud.seedFolder({
    client_folder_id: "cf-ideas",
    name: "Ideas",
    sort_order: 1,
    created_at: "2026-07-27T09:00:00.000Z",
    updated_at: "2026-07-27T11:00:00.000Z",
  });
  const local = db.createFolder("Ideas (2)", team.id).folder;
  db.db
    .prepare(
      "UPDATE folders SET client_folder_id = 'cf-ideas', cloud_id = ?, sync_status = 'synced', updated_at = '2026-07-27 12:00:00' WHERE id = ?"
    )
    .run(ideas.id, local.id);

  await sync(t);

  assert.equal(byCloudId(db, ideas.id).name, "Ideas (2)");
});
