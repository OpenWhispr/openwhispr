// The cloud keeps some dictations without a client id: uploads, and dictations
// from older clients. Builds that matched pulled rows only by client id stored
// another copy of each one on every full pull, and history counted every copy.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb } = require("./harness/db.js");
const DatabaseManager = require("../../src/helpers/database.js");
const {
  installBrowserGlobals,
  resetBrowserGlobals,
  enableSync,
  establishValidatedAuth,
  stopSyncTimers,
  window: windowStub,
} = require("./harness/browserGlobals.js");
const { createElectronApi } = require("./harness/electronApiBridge.js");
const { createFakeCloud } = require("./harness/fakeCloud.js");
const { joinTeamSpace } = require("./harness/teamSpace.js");
const { SyncService } = require("../../src/services/SyncService.ts");

const CREATED_AT = "2026-03-01T10:00:00.000Z";

function copiesOf(db, cloudId) {
  return db.db.prepare("SELECT * FROM transcriptions WHERE cloud_id = ? ORDER BY id").all(cloudId);
}

function counterIds(db) {
  return db.db
    .prepare("SELECT event_id FROM analytics_events WHERE deleted_at IS NULL ORDER BY event_id")
    .all()
    .map((row) => row.event_id);
}

function backfillAll(db) {
  let batch;
  do batch = db.backfillAnalyticsHistoryBatch();
  while (!batch.complete);
}

function blankCloudRow(id, text = "three pulled words") {
  return { id, client_transcription_id: null, text, status: "completed", created_at: CREATED_AT };
}

test("a cloud row with no client id is stored and counted once however often it is pulled", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("account-a");

  db.upsertTranscriptionFromCloud(blankCloudRow("cloud-1"));
  db.upsertTranscriptionFromCloud(blankCloudRow("cloud-1"));

  const [row, ...extra] = copiesOf(db, "cloud-1");
  assert.equal(extra.length, 0);
  assert.equal(row.client_transcription_id, "cloud-1", "the copy takes the cloud id as its own");
  assert.equal(row.account_id, "account-a");
  assert.equal(db.getTranscriptionByCloudId("cloud-1").id, row.id);

  backfillAll(db);
  backfillAll(db);
  assert.deepEqual(counterIds(db), ["cloud-1"]);
});

test("a copy an older build stored is found by its cloud id rather than copied again", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db
    .prepare(
      `INSERT INTO transcriptions (
         text, status, client_transcription_id, cloud_id, sync_status, created_at,
         legacy_unattributed
       ) VALUES ('three pulled words', 'completed', 'older-copy', 'cloud-2', 'synced', ?, 1)`
    )
    .run(CREATED_AT);
  db.setActiveAccountId("account-a");

  db.upsertTranscriptionFromCloud(blankCloudRow("cloud-2"));

  const [row, ...extra] = copiesOf(db, "cloud-2");
  assert.equal(extra.length, 0);
  assert.equal(row.client_transcription_id, "older-copy", "its id, and so its counter, stay");
  assert.equal(row.account_id, "account-a", "the cloud match proves whose it is");
});

test("another account's cleared copy of the cloud row doesn't stand in for this account's", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db
    .prepare(
      `INSERT INTO transcriptions (
         text, status, client_transcription_id, cloud_id, sync_status, created_at,
         account_id, deleted_at
       ) VALUES ('three pulled words', 'completed', 'cleared-copy', 'cloud-3', 'pending', ?,
                 'account-b', '2026-11-01 10:00:00')`
    )
    .run(CREATED_AT);
  db.setActiveAccountId("account-a");

  db.upsertTranscriptionFromCloud(blankCloudRow("cloud-3"));

  assert.equal(db.getTranscriptionByCloudId("cloud-3")?.account_id, "account-a");
  assert.equal(copiesOf(db, "cloud-3").length, 2, "account B's tombstone stays its own");
});

test("launch merges stored copies, keeps one counter each, and pushes no delete", (t) => {
  const db = createDb(t);
  if (!db) return;

  const insert = db.db.prepare(
    `INSERT INTO transcriptions (
       text, status, client_transcription_id, cloud_id, sync_status, created_at,
       account_id, legacy_unattributed, has_audio, deleted_at, timestamp
     ) VALUES (?, 'completed', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  const copy = (clientId, cloudId, overrides = {}) => {
    const row = {
      text: "same words here",
      syncStatus: "synced",
      accountId: null,
      hasAudio: 0,
      deletedAt: null,
      timestamp: "2026-03-01 10:00:00.000Z",
      ...overrides,
    };
    insert.run(
      row.text,
      clientId,
      cloudId,
      row.syncStatus,
      CREATED_AT,
      row.accountId,
      row.accountId ? 0 : 1,
      row.hasAudio,
      row.deletedAt,
      row.timestamp
    );
  };

  // Two copies from before attribution and the account's own, later one.
  copy("a-1", "cloud-a");
  copy("a-2", "cloud-a");
  copy("a-3", "cloud-a", { accountId: "account-a" });
  // Anything that could tell copies apart leaves the group alone.
  copy("b-1", "cloud-b");
  copy("b-2", "cloud-b", { text: "other words here" });
  copy("c-1", "cloud-c", { deletedAt: "2026-04-20 18:59:05", syncStatus: "pending" });
  copy("c-2", "cloud-c");
  copy("d-1", "cloud-d", { hasAudio: 1 });
  copy("d-2", "cloud-d");
  copy("e-1", "cloud-e", { accountId: "account-a" });
  copy("e-2", "cloud-e", { accountId: "account-b" });
  copy("f-1", "cloud-f");
  // The copy that holds the counter is the one kept.
  copy("g-1", "cloud-g");
  copy("g-2", "cloud-g", { accountId: "account-a" });
  // A copy an older build dated to its pull keeps the dictation's own date.
  copy("h-1", "cloud-h", { accountId: "account-a", timestamp: "2026-04-22 18:34:03" });
  copy("h-2", "cloud-h");
  backfillAll(db);
  db.db.prepare("DELETE FROM analytics_events WHERE event_id = 'g-2'").run();
  const untouched = ["cloud-b", "cloud-c", "cloud-d", "cloud-e", "cloud-f"].map((id) =>
    copiesOf(db, id)
  );
  db.db.close();

  const reopened = new DatabaseManager();
  try {
    assert.deepEqual(
      copiesOf(reopened, "cloud-a").map((row) => row.client_transcription_id),
      ["a-3"],
      "the account's own copy stays"
    );
    assert.deepEqual(
      copiesOf(reopened, "cloud-g").map((row) => row.client_transcription_id),
      ["g-1"]
    );
    assert.deepEqual(
      copiesOf(reopened, "cloud-h").map((row) => [row.client_transcription_id, row.timestamp]),
      [["h-1", "2026-03-01 10:00:00.000Z"]]
    );
    assert.deepEqual(
      ["cloud-b", "cloud-c", "cloud-d", "cloud-e", "cloud-f"].map((id) => copiesOf(reopened, id)),
      untouched
    );
    assert.deepEqual(counterIds(reopened), [
      "a-3",
      "b-1",
      "b-2",
      "c-2",
      "d-1",
      "d-2",
      "e-1",
      "e-2",
      "f-1",
      "g-1",
      "h-1",
    ]);
    assert.equal(
      reopened.db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM transcriptions WHERE deleted_at IS NOT NULL)
                + (SELECT COUNT(*) FROM analytics_events WHERE deleted_at IS NOT NULL) AS n`
        )
        .get().n,
      1,
      "only the tombstone that was already there; nothing new to push"
    );
  } finally {
    reopened.db.close();
  }
});

async function setupSync(t) {
  const db = createDb(t);
  if (!db) return null;
  resetBrowserGlobals();
  installBrowserGlobals();
  enableSync();
  const cloud = createFakeCloud();
  joinTeamSpace(db, cloud);
  windowStub.electronAPI = createElectronApi(db, { cloud });
  await establishValidatedAuth();
  const service = new SyncService();
  t.after(() => stopSyncTimers(service));
  return { db, cloud, service };
}

test("full pulls of a cloud row with no client id keep one copy, and its delete reaches it", async (t) => {
  const ctx = await setupSync(t);
  if (!ctx) return;
  const { db, cloud, service } = ctx;
  const upload = cloud.seedTranscription({
    client_transcription_id: null,
    text: "an uploaded recording",
    created_at: CREATED_AT,
  });

  await service.syncAll(true);
  await service.pullTranscriptions(true);
  await service.pullTranscriptions(true);
  assert.equal(copiesOf(db, upload.id).length, 1);

  // A copy an older build stored, which launch left because its text differs.
  db.db
    .prepare(
      `INSERT INTO transcriptions (text, status, client_transcription_id, cloud_id, sync_status,
         created_at, account_id)
       SELECT 'an earlier text', status, 'older-copy', cloud_id, 'synced', created_at, account_id
       FROM transcriptions WHERE cloud_id = ?`
    )
    .run(upload.id);

  cloud.deleteTranscription(upload.id);
  await service.syncAll(true);
  assert.equal(copiesOf(db, upload.id).length, 0, "every copy goes with the cloud row");
});
