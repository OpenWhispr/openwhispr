// Transcriptions, chats, dictionary words and snippets are per-account cloud
// data, but used to live in device-global SQLite tables. After an account
// switch the next account saw, edited and pushed the previous one's rows with
// its own token: a dictionary or snippet PATCH 404'd on the other account's
// cloud id, the 404 cleared it, and the next pass re-created the row in the
// wrong account. Rows a signed-out account left pending were uploaded the
// same way. Real DatabaseManager and SyncService; only HTTP is faked, with one
// fake cloud per account.

const test = require("node:test");
const fs = require("node:fs");
const assert = require("node:assert/strict");

const { createDb, postgresConfigured } = require("./harness/db.js");
const {
  installBrowserGlobals,
  resetBrowserGlobals,
  enableSync,
  establishValidatedAuth,
  stopSyncTimers,
  localStorage: localStorageStub,
  window: windowStub,
} = require("./harness/browserGlobals.js");
const { createElectronApi } = require("./harness/electronApiBridge.js");
const { createAccountCloud } = require("./harness/fakeCloud.js");
const { createCloudApiRequestHandler } = require("../../src/helpers/cloudApiRequest.js");
const { SyncService } = require("../../src/services/SyncService.ts");

// What useAuth leaves behind on an account boundary: the main process scopes
// the local rows to the account and the renderer holds a validated session
// for it.
async function signInAs(t, db, cloud, accountId) {
  db.setActiveAccountId(accountId);
  windowStub.electronAPI = createElectronApi(db, { cloud, snippets: true });
  await establishValidatedAuth(accountId);
  const service = new SyncService();
  t.after(() => stopSyncTimers(service));
  return service;
}

function setup(t) {
  const db = createDb(t);
  if (!db) return null;
  resetBrowserGlobals();
  installBrowserGlobals();
  enableSync();
  return db;
}

// Signed out, a device only one account has ever used keeps that account's rows
// in view. A second account having signed in here is what hides them.
function markDeviceShared(db) {
  db.setActiveAccountId("account-b");
  db.setActiveAccountId(null);
}

test("a dictionary word another account pulled is neither shown to nor re-created by the next account", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const cloudB = createAccountCloud();
  const bWord = cloudB.seedDictionaryEntry({ word: "Kubernetes", client_dict_id: "b-dict" });

  const accountB = await signInAs(t, db, cloudB, "account-b");
  await accountB.syncAll(true);
  assert.deepEqual(db.getDictionary(), ["Kubernetes"], "B's word reaches the device for B");

  const accountA = await signInAs(t, db, cloudA, "account-a");
  await accountA.syncAll(true);
  assert.deepEqual(db.getDictionary(), [], "A must not see B's dictionary");

  // A recases the word as the settings list would if B's row were visible.
  db.applyDictionaryChanges({ add: ["KUBERNETES"] });
  await accountA.syncAll(true);
  await accountA.syncAll(true);

  assert.equal(
    cloudA.dictionary().some((row) => row.client_dict_id === bWord.client_dict_id),
    false,
    "B's dictionary row must never be re-created in A's cloud"
  );
  assert.equal(
    cloudA.logFor("/api/dictionary/update").length,
    0,
    "A never PATCHes B's cloud id with A's token"
  );

  await signInAs(t, db, cloudB, "account-b");
  const bRow = db.getDictionaryEntryByClientId(bWord.client_dict_id);
  assert.equal(bRow?.word, "Kubernetes", "B's own row is untouched");
  assert.equal(bRow?.cloud_id, bWord.id);
  assert.equal(bRow?.sync_status, "synced");
});

test("two accounts on one device can each hold the same dictionary word", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudB = createAccountCloud();
  const bWord = cloudB.seedDictionaryEntry({ word: "Kubernetes", client_dict_id: "b-dict" });

  db.setActiveAccountId("account-a");
  db.applyDictionaryChanges({ add: ["Kubernetes"] });
  const accountB = await signInAs(t, db, cloudB, "account-b");
  await accountB.syncAll(true);

  assert.deepEqual(db.getDictionary(), ["Kubernetes"]);
  assert.equal(db.getDictionaryEntryByClientId("b-dict")?.cloud_id, bWord.id);
  db.setActiveAccountId("account-a");
  const [aRow] = db.getPendingDictionary();
  assert.equal(aRow?.word, "Kubernetes", "A's own copy keeps its pending upload");
  assert.equal(aRow?.cloud_id, null, "A's copy never adopts B's cloud identity");
});

test("a snippet another account pulled is neither shown to nor re-created by the next account", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const cloudB = createAccountCloud();
  const bSnippet = cloudB.seedSnippet({
    trigger: "addr",
    replacement: "B's home address",
    client_snippet_id: "b-snippet",
  });

  const accountB = await signInAs(t, db, cloudB, "account-b");
  await accountB.syncAll(true);
  assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "B's home address" }]);

  const accountA = await signInAs(t, db, cloudA, "account-a");
  await accountA.syncAll(true);
  assert.deepEqual(db.getSnippets(), [], "A must not see B's snippets");

  db.setSnippets([{ trigger: "addr", replacement: "A's office address" }]);
  await accountA.syncAll(true);
  await accountA.syncAll(true);

  assert.equal(
    cloudA.snippets().some((row) => row.client_snippet_id === bSnippet.client_snippet_id),
    false,
    "B's snippet row must never be re-created in A's cloud"
  );
  assert.equal(cloudA.logFor("/api/snippets/update").length, 0);
  assert.deepEqual(
    cloudA.snippets().map((row) => row.replacement),
    ["A's office address"],
    "A's own snippet still uploads"
  );

  await signInAs(t, db, cloudB, "account-b");
  assert.deepEqual(
    db.getSnippets(),
    [{ trigger: "addr", replacement: "B's home address" }],
    "A's snippet with the same trigger neither replaced nor deleted B's"
  );
});

test("transcriptions another account dictated or pulled stay out of the next account's history and cloud", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();

  db.setActiveAccountId("account-b");
  db.upsertTranscriptionFromCloud({
    id: "b-cloud-trans",
    client_transcription_id: "b-pulled",
    text: "B's pulled dictation",
    created_at: "2026-10-01T09:00:00.000Z",
  });
  // Dictated by B while offline, so it never reached B's cloud.
  db.saveTranscription("B's offline dictation", null, { clientTranscriptionId: "b-pending" });

  const accountA = await signInAs(t, db, cloudA, "account-a");
  assert.deepEqual(db.getTranscriptions(), [], "A must not see B's history");
  await accountA.syncAll(true);

  const uploaded = cloudA
    .logFor("/api/transcriptions/batch-create")
    .flatMap((call) => call.body.transcriptions.map((row) => row.client_transcription_id));
  assert.deepEqual(uploaded, [], "B's pending dictation must not upload with A's token");

  db.clearTranscriptions();
  db.setActiveAccountId("account-b");
  assert.deepEqual(
    db
      .getTranscriptions()
      .map((row) => row.text)
      .sort(),
    ["B's offline dictation", "B's pulled dictation"],
    "A's Clear history leaves B's rows alone"
  );
});

test("chats another account pulled or started stay out of the next account's lists and cloud", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const cloudB = createAccountCloud();
  cloudB.seedConversation({
    client_conversation_id: "b-conversation",
    title: "B's chat",
    created_at: "2026-10-01T09:00:00.000Z",
    updated_at: "2026-10-01T09:00:00.000Z",
    messages: [{ role: "user", content: "hello from B", created_at: "2026-10-01T09:00:00.000Z" }],
  });

  const accountB = await signInAs(t, db, cloudB, "account-b");
  await accountB.syncAll(true);
  const pulled = db.getConversationByClientId("b-conversation");
  assert.equal(pulled?.title, "B's chat");
  const local = db.createAgentConversation("B's unsynced chat");

  const accountA = await signInAs(t, db, cloudA, "account-a");
  assert.deepEqual(db.getAgentConversations(), [], "A must not list B's chats");
  assert.deepEqual(db.getAgentConversationsWithPreview(), []);
  assert.equal(db.getAgentConversation(pulled.id), null, "A cannot open B's chat by id");
  assert.equal(db.getConversationByClientId("b-conversation"), null);
  assert.equal(db.deleteAgentConversation(local.id)?.success, false, "A cannot delete B's chat");

  await accountA.syncAll(true);
  assert.equal(
    cloudA.logFor("/api/conversations/create").length,
    0,
    "B's unsynced chat must not upload with A's token"
  );
});

test("a chat's create attempt and another account's moved words stay out of this account's writes", (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  db.applyDictionaryChanges({ add: ["Kubernetes"] });
  db.markDictionaryWordsShared(["Kubernetes"], "2026-10-01T00:00:00.000Z");
  const chat = db.createAgentConversation("A's chat");

  db.setActiveAccountId("account-b");
  assert.deepEqual(db.getMovedDictionaryWords(), []);
  assert.deepEqual(db.getDictionaryEntriesByWords(["Kubernetes"]), []);
  assert.deepEqual(db.markDictionaryWordsShared(["Kubernetes"], "2026-10-02T00:00:00.000Z"), {
    marked: [],
  });
  assert.deepEqual(db.retireMovedDictionaryWords(["Kubernetes"]), { retired: [] });
  assert.deepEqual(db.markConversationCreateAttempted(chat.id), { success: false });

  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getMovedDictionaryWords(), ["Kubernetes"]);
  assert.deepEqual(db.retireMovedDictionaryWords(["Kubernetes"]), { retired: ["Kubernetes"] });

  db.setActiveAccountId("account-b");
  assert.deepEqual(db.reviveRetiredDictionaryWords(["Kubernetes"]), { revived: [] });
  db.setActiveAccountId("account-a");
  assert.deepEqual(db.reviveRetiredDictionaryWords(["Kubernetes"]), { revived: ["Kubernetes"] });
});

test("a legacy row's claim still takes the cloud's shared_at and revives a retired fallback", (t) => {
  const db = setup(t);
  if (!db) return;
  const at = "2026-10-01T10:00:00.000Z";
  db.db
    .prepare(
      `INSERT INTO custom_dictionary (word, client_dict_id, cloud_id, sync_status, updated_at, deleted_at, fallback_retired)
       VALUES ('Moved', 'moved-dict', 'moved-cloud', 'synced', ?, NULL, 0),
              ('Retired', 'retired-dict', 'retired-cloud', 'synced', ?, ?, 1),
              ('Deleted', 'deleted-dict', 'deleted-cloud', 'pending', ?, ?, 0)`
    )
    .run(at, at, at, at, at);
  db.setActiveAccountId("account-a");
  const pull = (id, word) =>
    db.upsertDictionaryFromCloud({
      id: `${id}-cloud`,
      client_dict_id: `${id}-dict`,
      word,
      source: "manual",
      shared_at: id === "moved" ? "2026-10-20T10:00:00.000Z" : null,
      created_at: at,
      updated_at: at,
    });

  const moved = pull("moved", "Moved");
  assert.equal(moved.account_id, "account-a");
  assert.equal(moved.shared_at, "2026-10-20T10:00:00.000Z");
  const retired = pull("retired", "Retired");
  assert.equal(retired.account_id, "account-a");
  assert.equal(retired.deleted_at, null, "a live cloud row wins over this device's guess");
  const deleted = pull("deleted", "Deleted");
  assert.equal(deleted.account_id, "account-a");
  assert.notEqual(deleted.deleted_at, null, "a user's own delete still stands");
});

test("rows written before account attribution stay visible to every account", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId(null);
  db.saveTranscription("legacy dictation");
  db.applyDictionaryChanges({ add: ["legacy-word"] });
  db.setSnippets([{ trigger: "sig", replacement: "legacy signature" }]);
  db.createAgentConversation("legacy chat");

  for (const accountId of ["account-a", "account-b"]) {
    db.setActiveAccountId(accountId);
    assert.deepEqual(
      db.getTranscriptions().map((row) => row.text),
      ["legacy dictation"]
    );
    assert.deepEqual(db.getDictionary(), ["legacy-word"]);
    assert.deepEqual(db.getSnippets(), [{ trigger: "sig", replacement: "legacy signature" }]);
    assert.deepEqual(
      db.getAgentConversations().map((row) => row.title),
      ["legacy chat"]
    );
  }
});

test("deleting an account erases its transcriptions, chats, words and snippets only", async (t) => {
  const db = setup(t);
  if (!db) return;
  for (const accountId of ["account-a", "account-b"]) {
    db.setActiveAccountId(accountId);
    db.saveTranscription(`${accountId} dictation`);
    db.applyDictionaryChanges({ add: [`${accountId}-word`] });
    db.setSnippets([{ trigger: `${accountId}-sig`, replacement: "signature" }]);
    const conversation = db.createAgentConversation(`${accountId} chat`);
    db.addAgentMessage(conversation.id, "user", "hello");
  }

  db.setActiveAccountId("account-a");
  db.deleteAccountData("account-a");

  const count = (table, accountId) =>
    db.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE account_id = ?`).get(accountId).n;
  for (const table of ["transcriptions", "custom_dictionary", "snippets", "agent_conversations"]) {
    assert.equal(count(table, "account-a"), 0, `${table} rows of the deleted account are gone`);
    assert.equal(count(table, "account-b"), 1, `${table} rows of the other account remain`);
  }
  assert.equal(
    db.db
      .prepare(
        "SELECT COUNT(*) AS n FROM agent_messages WHERE conversation_id NOT IN (SELECT id FROM agent_conversations)"
      )
      .get().n,
    0,
    "no orphaned chat messages are left behind"
  );
});

test("an unattributed word whose cloud row 404s is never re-created, and its owner claims it", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const cloudB = createAccountCloud();
  // Before attribution, B's pulled word looked like anyone's; A then recased it.
  const bWord = cloudB.seedDictionaryEntry({ word: "Kubernetes", client_dict_id: "b-dict" });
  db.db
    .prepare(
      `INSERT INTO custom_dictionary (word, source, client_dict_id, cloud_id, sync_status, updated_at)
       VALUES ('KUBERNETES', 'manual', ?, ?, 'pending', datetime('now'))`
    )
    .run(bWord.client_dict_id, bWord.id);
  // B's dictation from the same time is what shows another account used this device.
  db.db.prepare("INSERT INTO transcriptions (text, account_id) VALUES ('b', 'account-b')").run();

  const accountA = await signInAs(t, db, cloudA, "account-a");
  await accountA.syncAll(true);
  await accountA.syncAll(true);
  assert.equal(cloudA.dictionary().length, 0, "the 404 must not copy the word into A's cloud");
  const kept = db.getDictionaryEntryByClientId(bWord.client_dict_id);
  assert.equal(kept?.cloud_id, bWord.id, "the row keeps the cloud id its owner can still update");
  assert.equal(kept?.sync_status, "pending");

  const accountB = await signInAs(t, db, cloudB, "account-b");
  await accountB.syncAll(true);
  assert.equal(cloudB.dictionary()[0].word, "KUBERNETES", "the owner's pass delivers the edit");
  assert.equal(db.getDictionaryEntryByClientId(bWord.client_dict_id)?.account_id, "account-b");
  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getDictionary(), [], "once claimed, the word leaves A's view");
});

test("a dictionary from before per-account words upgrades in place", async (t) => {
  // The upgrade starts from a SQLite file written by an older build, which
  // only the SQLite backend reads.
  if (postgresConfigured()) {
    t.skip("rebuilds a legacy SQLite file in place");
    return;
  }
  const db = setup(t);
  if (!db) return;
  const DatabaseManager = db.constructor;
  const dbPath = db.db.name;
  db.db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${dbPath}${suffix}`, { force: true });

  const BetterSqlite = require("better-sqlite3");
  const legacy = new BetterSqlite(dbPath);
  legacy.exec(`
    CREATE TABLE custom_dictionary (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      word TEXT NOT NULL UNIQUE,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    ALTER TABLE custom_dictionary ADD COLUMN client_dict_id TEXT;
    ALTER TABLE custom_dictionary ADD COLUMN cloud_id TEXT;
    INSERT INTO custom_dictionary (word, client_dict_id, cloud_id) VALUES ('Alpha', 'alpha-client', 'alpha-cloud');
    INSERT INTO custom_dictionary (word, client_dict_id) VALUES ('Beta', 'beta-client');
    INSERT INTO custom_dictionary (word, client_dict_id) VALUES ('Gamma', 'gamma-client');
    DELETE FROM custom_dictionary WHERE word = 'Gamma';
  `);
  legacy.close();

  const upgraded = new DatabaseManager();
  t.after(() => upgraded.db?.close());
  assert.equal(
    upgraded.db
      .prepare(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE name LIKE 'sqlite_autoindex_custom_dictionary%'"
      )
      .get().n,
    0,
    "the device-wide UNIQUE(word) is gone"
  );
  upgraded.setActiveAccountId("account-a");
  assert.deepEqual(
    upgraded.getDictionary(),
    ["Alpha", "Beta"],
    "every word survives, unattributed"
  );
  assert.equal(upgraded.getDictionaryEntryByClientId("alpha-client")?.cloud_id, "alpha-cloud");

  upgraded.setActiveAccountId("account-b");
  upgraded.upsertDictionaryFromCloud({ id: "b-cloud", client_dict_id: "b-client", word: "Delta" });
  upgraded.setActiveAccountId("account-a");
  upgraded.applyDictionaryChanges({ add: ["Delta"] });
  const delta = upgraded.db
    .prepare(
      "SELECT account_id, client_dict_id FROM custom_dictionary WHERE word = 'Delta' ORDER BY id"
    )
    .all();
  assert.deepEqual(
    delta.map((row) => row.account_id),
    ["account-b", "account-a"],
    "both accounts hold their own Delta"
  );
  assert.ok(delta[1].client_dict_id, "the client id trigger still fills new rows");
  assert.ok(
    upgraded.db.prepare("SELECT MAX(id) AS id FROM custom_dictionary").get().id > 4,
    "AUTOINCREMENT does not reuse the deleted word's id"
  );
});

test("reconstructed Insights counters stay with the account that dictated them", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.setActiveAccountId("account-b");
  db.upsertTranscriptionFromCloud({
    id: "b-cloud-trans",
    client_transcription_id: "b-pulled",
    text: "three spoken words",
    created_at: "2026-10-01T09:00:00.000Z",
  });
  db.setActiveAccountId("account-a");

  db.backfillAnalyticsHistoryBatch();

  assert.equal(
    db.db.prepare("SELECT account_id FROM analytics_events WHERE event_id = 'b-pulled'").get()
      ?.account_id,
    "account-b"
  );
  assert.equal(
    db.countUnclaimedAnalyticsEvents(),
    0,
    "A's Insights opt-in has nothing of B's to claim"
  );
});

test("a word or snippet re-added while signed out stays hidden behind the account's own and never breaks its sync", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  cloudA.seedDictionaryEntry({ word: "OpenWhispr", client_dict_id: "a-dict" });
  cloudA.seedSnippet({ trigger: "addr", replacement: "A's address", client_snippet_id: "a-snip" });

  markDeviceShared(db);
  const accountA = await signInAs(t, db, cloudA, "account-a");
  await accountA.syncAll(true);

  // Signed out, the account's rows are out of scope: startup re-adds the agent
  // name and the user types the same trigger again.
  db.setActiveAccountId(null);
  assert.deepEqual(db.getDictionary(), []);
  db.applyDictionaryChanges({ add: ["OpenWhispr"] });
  db.setSnippets([{ trigger: "addr", replacement: "typed while signed out" }]);

  const accountA2 = await signInAs(t, db, cloudA, "account-a");
  assert.deepEqual(db.getDictionary(), ["OpenWhispr"], "the word is listed once");
  assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "A's address" }]);
  assert.deepEqual(db.getPendingDictionary(), [], "the hidden copy is never pushed");
  assert.deepEqual(db.getPendingSnippets(), []);

  await accountA2.syncAll(true);
  assert.equal(cloudA.dictionary().length, 1);
  assert.equal(cloudA.snippets().length, 1);

  db.applyDictionaryChanges({ remove: ["OpenWhispr"] });
  assert.deepEqual(db.getDictionary(), [], "removing the word removes it from the list");
});

test("another account's pull never takes over a word or snippet someone already synced", async (t) => {
  const db = setup(t);
  if (!db) return;
  // From before attribution: account A's synced word and snippet.
  db.db
    .prepare(
      `INSERT INTO custom_dictionary (word, client_dict_id, cloud_id, sync_status, legacy_unattributed)
       VALUES ('foo', 'a-dict', 'a-cloud', 'synced', 1)`
    )
    .run();
  db.db
    .prepare(
      `INSERT INTO snippets (trigger, replacement, client_snippet_id, cloud_id, sync_status, legacy_unattributed)
       VALUES ('addr', 'A''s address', 'a-snip', 'a-snip-cloud', 'synced', 1)`
    )
    .run();
  const cloudB = createAccountCloud();
  cloudB.seedDictionaryEntry({ word: "Foo", client_dict_id: "b-dict" });
  cloudB.seedSnippet({ trigger: "addr", replacement: "B's address", client_snippet_id: "b-snip" });

  const accountB = await signInAs(t, db, cloudB, "account-b");
  await accountB.syncAll(true);
  assert.deepEqual(db.getDictionary(), ["Foo"], "B sees its own word, once");
  assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "B's address" }]);

  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getDictionary(), ["foo"], "A's word is still A's");
  assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "A's address" }]);
  assert.equal(db.getDictionaryEntryByClientId("a-dict")?.cloud_id, "a-cloud");
});

test("pushing a row from before attribution doesn't hand it to the pushing account", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.saveTranscription("dictated before the upgrade", null, { clientTranscriptionId: "legacy" });
  db.db.prepare("UPDATE transcriptions SET legacy_unattributed = 1").run();
  db.saveTranscription("dictated signed out", null, { clientTranscriptionId: "signed-out" });
  const cloudB = createAccountCloud();

  const accountB = await signInAs(t, db, cloudB, "account-b");
  await accountB.syncAll(true);

  const owner = (clientId) =>
    db.db
      .prepare("SELECT account_id FROM transcriptions WHERE client_transcription_id = ?")
      .get(clientId).account_id;
  assert.equal(owner("legacy"), null, "an upload proves nothing about who dictated it");
  assert.equal(owner("signed-out"), "account-b", "a signed-out dictation joins the account");
  db.setActiveAccountId("account-a");
  assert.deepEqual(
    db.getTranscriptions().map((row) => row.client_transcription_id),
    ["legacy"],
    "the other account still sees the legacy row"
  );
});

test("an account switch while a push is in flight neither claims the row nor cleans up the cloud copy", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  db.setActiveAccountId("account-a");
  db.applyDictionaryChanges({ add: ["Kubernetes"] });
  db.setActiveAccountId(null);
  db.saveTranscription("dictated signed out", null, { clientTranscriptionId: "signed-out" });

  const accountA = await signInAs(t, db, cloudA, "account-a");
  // The cloud answers each create after the user has switched to account B.
  const switchAccount = () => {
    db.setActiveAccountId("account-b");
    windowStub.electronAPI.authState.generation += 1;
    return false;
  };
  cloudA.failWith((call) => call.path === "/api/transcriptions/batch-create" && switchAccount());
  cloudA.failWith((call) => call.path === "/api/dictionary/batch-create" && switchAccount());
  await accountA.syncAll(true);

  const transcription = db.db
    .prepare("SELECT account_id, sync_status FROM transcriptions WHERE client_transcription_id = ?")
    .get("signed-out");
  assert.equal(transcription.account_id, null, "account B never claims A's upload");
  assert.equal(transcription.sync_status, "pending");
  assert.equal(cloudA.logFor("/api/dictionary/delete").length, 0, "no cleanup after a stale ack");
  db.setActiveAccountId("account-a");
  assert.equal(db.getPendingDictionary()[0]?.word, "Kubernetes", "A's word stays pending for A");
});

for (const status of [200, 404]) {
  test(`a stale snippet delete completion after HTTP ${status} preserves the next account's restored edit`, async (t) => {
    const db = setup(t);
    if (!db) return;
    const cloudA = createAccountCloud();
    const remote = cloudA.seedSnippet({ trigger: "addr", replacement: "Shared address" });
    db.upsertSnippetFromCloud(remote);
    const accountA = await signInAs(t, db, cloudA, "account-a");
    db.setSnippets([]);
    if (status === 404) {
      cloudA.failWith((call) => call.path === "/api/snippets/delete", { status: 404 });
    }

    const api = windowStub.electronAPI;
    const hardDelete = api.hardDeleteSnippet;
    const restored = [{ trigger: "addr", replacement: "B's restored address" }];
    api.hardDeleteSnippet = async (...args) => {
      db.setActiveAccountId("account-b");
      api.authState.generation += 1;
      db.setSnippets(restored);
      return hardDelete(...args);
    };
    await accountA.pushSnippetDeletes();

    assert.equal(cloudA.logFor("/api/snippets/delete").length, 1);
    assert.deepEqual(db.getSnippets(), restored, "A's stale completion cannot delete B's edit");
  });
}

test("clearing one account's history leaves another account's Insights rebuildable", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("account-b");
  db.saveTranscription("B dictated this one", null, { clientTranscriptionId: "b-1" });
  db.setActiveAccountId("account-a");
  db.saveTranscription("A dictated this one", null, { clientTranscriptionId: "a-1" });

  db.clearTranscriptions();
  db.backfillAnalyticsHistoryBatch();

  const events = db.db.prepare("SELECT event_id, account_id FROM analytics_events").all();
  assert.deepEqual(events, [{ event_id: "b-1", account_id: "account-b" }]);
});

test("a cached list is seeded only into a database that has never held one", (t) => {
  const db = createDb(t);
  if (!db) return;
  assert.equal(db.seedDictionary(["Kubernetes"]).seeded, true);
  assert.equal(db.seedSnippets([{ trigger: "addr", replacement: "A's address" }]).seeded, true);

  db.db.prepare("UPDATE custom_dictionary SET account_id = 'account-a'").run();
  db.db.prepare("UPDATE snippets SET account_id = 'account-a'").run();
  db.setActiveAccountId("account-b");
  assert.equal(db.seedDictionary(["Kubernetes"]).seeded, false);
  assert.equal(db.seedSnippets([{ trigger: "addr", replacement: "A's address" }]).seeded, false);
  assert.deepEqual(db.getDictionary(), [], "A's cached words never land in B");
  assert.deepEqual(db.getSnippets(), []);
});

test("an older build can still open a database where two accounts share a trigger", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  db.setSnippets([{ trigger: "addr", replacement: "A" }]);
  db.setActiveAccountId("account-b");
  db.setSnippets([{ trigger: "addr", replacement: "B" }]);
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM snippets").get().n, 2);

  // What every build before per-account triggers runs at launch.
  assert.doesNotThrow(() =>
    db.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_snippets_trigger_lower_active ON snippets(lower(trigger)) WHERE deleted_at IS NULL"
    )
  );
});

test("a word or snippet the account removes stays removed, with no signed-out copy left to resurface", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  cloudA.seedDictionaryEntry({ word: "OpenWhispr", client_dict_id: "a-dict" });
  cloudA.seedSnippet({ trigger: "addr", replacement: "A's address", client_snippet_id: "a-addr" });
  const signature = cloudA.seedSnippet({
    trigger: "sig",
    replacement: "A's signature",
    client_snippet_id: "a-sig",
  });

  markDeviceShared(db);
  const accountA = await signInAs(t, db, cloudA, "account-a");
  await accountA.syncAll(true);
  db.setActiveAccountId(null);
  db.applyDictionaryChanges({ add: ["OpenWhispr"] });
  db.setSnippets([
    { trigger: "addr", replacement: "typed while signed out" },
    { trigger: "sig", replacement: "typed while signed out" },
  ]);

  const accountA2 = await signInAs(t, db, cloudA, "account-a");
  await accountA2.syncAll(true);
  // Removed here, and deleted on another device.
  db.applyDictionaryChanges({ remove: ["OpenWhispr"] });
  db.setSnippets([{ trigger: "sig", replacement: "A's signature" }]);
  await cloudA.request({
    method: "DELETE",
    path: "/api/snippets/delete",
    body: { id: signature.id },
  });
  await accountA2.syncAll(true);
  await accountA2.syncAll(true);

  assert.deepEqual(db.getDictionary(), [], "the word stays removed once its delete syncs");
  assert.deepEqual(db.getSnippets(), [], "so do both snippets");
  assert.deepEqual(db.getPendingDictionary(), [], "no hidden copy is left to upload");
  assert.deepEqual(db.getPendingSnippets(), []);
  const live = (rows) => rows.filter((row) => !row.deleted_at);
  assert.deepEqual(live(cloudA.dictionary()), [], "nothing is re-created in A's cloud");
  assert.deepEqual(live(cloudA.snippets()), []);
  db.setActiveAccountId(null);
  assert.deepEqual(db.getDictionary(), [], "the signed-out copy went with the account's word");
});

for (const signedOut of [false, true]) {
  test(`removing a word or snippet after a 404 keeps its legacy twin hidden ${signedOut ? "signed out" : "signed in"}`, async (t) => {
    const db = setup(t);
    if (!db) return;
    if (!signedOut) markDeviceShared(db);
    db.db
      .prepare(
        `INSERT INTO custom_dictionary (word, client_dict_id, cloud_id, sync_status, legacy_unattributed)
         VALUES ('Same', 'legacy-word', 'legacy-cloud-word', 'synced', 1)`
      )
      .run();
    db.db
      .prepare(
        `INSERT INTO snippets (trigger, replacement, client_snippet_id, cloud_id, sync_status, legacy_unattributed)
         VALUES ('addr', 'Legacy address', 'legacy-snippet', 'legacy-cloud-snippet', 'synced', 1)`
      )
      .run();
    const cloudA = createAccountCloud();
    const createdAt = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const word = cloudA.seedDictionaryEntry({
      word: "Same",
      client_dict_id: "a-word",
      created_at: createdAt,
      updated_at: createdAt,
    });
    const snippet = cloudA.seedSnippet({
      trigger: "addr",
      replacement: "A's address",
      client_snippet_id: "a-snippet",
      created_at: createdAt,
      updated_at: createdAt,
    });
    const accountA = await signInAs(t, db, cloudA, "account-a");
    await accountA.syncAll(true);
    assert.deepEqual(db.getDictionary(), ["Same"]);
    assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "A's address" }]);

    // Another device deleted these yesterday. Today's local edits survive the
    // old cloud tombstones and their PATCH 404s queue recreation next pass.
    cloudA.setClock(() => new Date(Date.now() - 86_400_000).toISOString());
    await cloudA.request({
      method: "DELETE",
      path: "/api/dictionary/delete",
      body: { id: word.id },
    });
    await cloudA.request({
      method: "DELETE",
      path: "/api/snippets/delete",
      body: { id: snippet.id },
    });
    db.applyDictionaryChanges({ add: ["SAME"] });
    db.setSnippets([{ trigger: "addr", replacement: "A's edited address" }]);
    await accountA.syncAll(true);
    assert.equal(db.getPendingDictionary()[0]?.cloud_id, null);
    assert.equal(db.getPendingSnippets()[0]?.cloud_id, null);
    assert.equal(cloudA.logFor("/api/dictionary/update").length, 1);
    assert.equal(cloudA.logFor("/api/snippets/update").length, 1);

    // A sole account keeps its rows visible and editable after signing out.
    if (signedOut) db.setActiveAccountId(null);
    assert.deepEqual(db.applyDictionaryChanges({ remove: ["SAME"] }), {
      success: true,
      added: 0,
      removed: 1,
    });
    assert.equal(db.setSnippets([]).success, true);
    assert.deepEqual(
      { words: db.getDictionary(), snippets: db.getSnippets() },
      { words: [], snippets: [] },
      "removing the owned rows must not reveal their cloud-linked legacy twins"
    );
    db.setActiveAccountId("account-a");
    assert.deepEqual(db.getPendingDictionary(), []);
    assert.deepEqual(db.getPendingSnippets(), []);
    assert.deepEqual(db.getPendingDictionaryDeletes(), []);
    assert.deepEqual(db.getPendingSnippetDeletes(), []);
    await accountA.syncAll(true);
    assert.deepEqual(db.getDictionary(), []);
    assert.deepEqual(db.getSnippets(), []);

    // The tombstone only hides the legacy copy for A; nobody proved that the
    // legacy copy belongs to A, so another account must still have it.
    db.setActiveAccountId("account-b");
    assert.deepEqual(db.getDictionary(), ["Same"]);
    assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "Legacy address" }]);
    db.setActiveAccountId("account-a");
    assert.equal(db.applyDictionaryChanges({ add: ["Same"] }).added, 1);
    db.setSnippets([{ trigger: "addr", replacement: "A's restored address" }]);
    assert.deepEqual(db.getDictionary(), ["Same"], "A can explicitly re-add the deleted word");
    assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "A's restored address" }]);
  });
}

for (const switchDuring of ["fetch", "json"]) {
  test(`a chat created during an account switch in ${switchDuring} stays with its sender`, async (t) => {
    const db = setup(t);
    if (!db) return;
    const cloudA = createAccountCloud();
    const chat = db.createAgentConversation("Started signed out");
    db.addAgentMessage(chat.id, "user", "hello", null);
    db.addAgentMessage(chat.id, "assistant", "hello back", null);

    const accountA = await signInAs(t, db, cloudA, "account-a");
    const api = windowStub.electronAPI;
    const request = api.cloudApiRequest;
    const switchAccount = () => {
      db.setActiveAccountId("account-b");
      api.authState.generation += 1;
    };
    const createRequest = createCloudApiRequestHandler({
      getApiUrl: () => "https://api.openwhispr.test",
      getAppVersion: () => "1.2.3",
      tokenStore: {
        getState: () => ({
          token: api.authState.generation === 0 ? "token-a" : "token-b",
          generation: api.authState.generation,
        }),
      },
      proxyFetch: async (_url, options) => {
        assert.equal(options.headers.Authorization, "Bearer token-a");
        const result = await cloudA.request({
          method: options.method,
          path: "/api/conversations/create",
          body: JSON.parse(options.body),
        });
        if (switchDuring === "fetch") switchAccount();
        return {
          ok: true,
          status: 200,
          json: async () => {
            if (switchDuring === "json") switchAccount();
            return result.data;
          },
        };
      },
    });
    api.cloudApiRequest = (options) =>
      options.path === "/api/conversations/create" ? createRequest(options) : request(options);
    await accountA.syncAll(true);

    const row = db.db
      .prepare("SELECT account_id, cloud_id, sync_status FROM agent_conversations WHERE id = ?")
      .get(chat.id);
    assert.equal(row.account_id, "account-a", "the chat is A's: its cloud copy is in A's cloud");
    assert.ok(row.cloud_id, "the row is linked to that copy");
    assert.equal(row.sync_status, "synced");
    assert.equal(cloudA.logFor("/api/conversations/delete").length, 0, "A's copy is kept");
    assert.deepEqual(db.getAgentConversations(), [], "B never sees A's chat");

    const accountA2 = await signInAs(t, db, cloudA, "account-a");
    await accountA2.syncAll(true);
    assert.equal(
      cloudA.logFor("/api/conversations/create").length,
      1,
      "A's next pass doesn't create the chat, and its messages, a second time"
    );
  });
}

for (const boundary of ["getSnippetForCloudMerge", "hardDeleteSnippet"]) {
  test(`a stale snippet tombstone stops at ${boundary} without advancing its cursor`, async (t) => {
    const db = setup(t);
    if (!db) return;
    const cloudA = createAccountCloud();
    const tombstone = cloudA.seedSnippet({
      trigger: "addr",
      replacement: "A's address",
      client_snippet_id: "a-snippet",
    });
    db.setActiveAccountId("account-b");
    db.upsertSnippetFromCloud({
      id: "b-cloud",
      trigger: "addr",
      replacement: "B's address",
      client_snippet_id: "b-snippet",
    });
    const accountA = await signInAs(t, db, cloudA, "account-a");
    db.upsertSnippetFromCloud(tombstone);
    await cloudA.request({
      method: "DELETE",
      path: "/api/snippets/delete",
      body: { id: tombstone.id },
    });
    const since = "2026-10-01T00:00:00.000Z";
    localStorageStub.setItem("lastSyncedAt.snippets", since);
    localStorageStub.setItem("lastSyncedAt.snippets.id", "before-page");

    const api = windowStub.electronAPI;
    const operation = api[boundary];
    api[boundary] = async (...args) => {
      db.setActiveAccountId("account-b");
      api.authState.generation += 1;
      return operation(...args);
    };
    await accountA.pullSnippets();

    assert.deepEqual(db.getSnippets(), [{ trigger: "addr", replacement: "B's address" }]);
    assert.equal(localStorageStub.getItem("lastSyncedAt.snippets"), since);
    assert.equal(localStorageStub.getItem("lastSyncedAt.snippets.id"), "before-page");
    db.setActiveAccountId("account-a");
    assert.ok(
      db.getSnippetForCloudMerge(tombstone),
      "the stale page did not delete A's row either"
    );
  });
}

test("a snippet pull preserves the next account's cursor after its final lookup completes", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const snippet = cloudA.seedSnippet({
    trigger: "addr",
    replacement: "A's address",
    client_snippet_id: "a-snippet",
    created_at: "2026-10-03T00:00:00.000Z",
    updated_at: "2026-10-03T00:00:00.000Z",
  });
  const accountA = await signInAs(t, db, cloudA, "account-a");
  db.upsertSnippetFromCloud(snippet);
  const api = windowStub.electronAPI;
  const lookup = api.getSnippetForCloudMerge;
  api.getSnippetForCloudMerge = async (...args) => {
    const local = await lookup(...args);
    db.setActiveAccountId("account-b");
    api.authState.generation += 1;
    localStorageStub.setItem("lastSyncedAt.snippets", "2026-10-01T00:00:00.000Z");
    localStorageStub.setItem("lastSyncedAt.snippets.id", "b-cursor");
    return local;
  };

  await accountA.pullSnippets();

  assert.equal(localStorageStub.getItem("lastSyncedAt.snippets"), "2026-10-01T00:00:00.000Z");
  assert.equal(localStorageStub.getItem("lastSyncedAt.snippets.id"), "b-cursor");
});

for (const kind of ["conversations", "transcriptions", "dictionary"]) {
  for (const boundary of ["lookup", "delete", "empty-page"]) {
    test(`a stale ${kind} tombstone stops at ${boundary} without changing rows or cursors`, async (t) => {
      const db = setup(t);
      if (!db) return;
      let row;
      if (kind === "conversations") {
        row = db.createAgentConversation("Legacy chat");
        // A chat's tombstone speaks only for the copy linked to it.
        db.db
          .prepare("UPDATE agent_conversations SET cloud_id = 'cloud-a' WHERE id = ?")
          .run(row.id);
      }
      if (kind === "transcriptions") row = db.saveTranscription("Legacy dictation").transcription;
      if (kind === "dictionary") {
        db.applyDictionaryChanges({ add: ["Legacy"] });
        [row] = db.getPendingDictionary();
      }
      const table = {
        conversations: "agent_conversations",
        transcriptions: "transcriptions",
        dictionary: "custom_dictionary",
      }[kind];
      const clientKey = {
        conversations: "client_conversation_id",
        transcriptions: "client_transcription_id",
        dictionary: "client_dict_id",
      }[kind];
      const accountA = await signInAs(t, db, createAccountCloud(), "account-a");
      const since = "2026-10-01T00:00:00.000Z";
      localStorageStub.setItem(`lastSyncedAt.${kind}`, since);
      if (kind === "dictionary") localStorageStub.setItem("lastSyncedAt.dictionary.id", "before");
      const api = windowStub.electronAPI;
      const switchAccount = () => {
        db.setActiveAccountId("account-b");
        api.authState.generation += 1;
        localStorageStub.setItem(`lastSyncedAt.${kind}`, "2026-10-02T00:00:00.000Z");
        if (kind === "dictionary")
          localStorageStub.setItem("lastSyncedAt.dictionary.id", "account-b");
      };
      api.cloudApiRequest = async () => {
        if (boundary === "empty-page") switchAccount();
        return {
          success: true,
          data: {
            [kind === "dictionary" ? "entries" : kind]:
              boundary === "empty-page"
                ? []
                : // Newer than any pending local edit, which a tombstone must not outrun.
                  [
                    {
                      id: "cloud-a",
                      [clientKey]: row[clientKey],
                      deleted_at: since,
                      updated_at: "2099-01-01T00:00:00.000Z",
                    },
                  ],
            hasMore: false,
          },
        };
      };
      if (boundary !== "empty-page") {
        const operationName = {
          conversations:
            boundary === "lookup" ? "getConversationByClientId" : "hardDeleteConversation",
          transcriptions:
            boundary === "lookup" ? "getTranscriptionByClientId" : "hardDeleteTranscription",
          dictionary: boundary === "lookup" ? "getDictionaryByClientId" : "hardDeleteDictionary",
        }[kind];
        const operation = api[operationName];
        api[operationName] = async (...args) => {
          switchAccount();
          return operation(...args);
        };
      }
      await accountA[`pull${kind[0].toUpperCase()}${kind.slice(1)}`]();

      assert.ok(db.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(row.id));
      assert.equal(localStorageStub.getItem(`lastSyncedAt.${kind}`), "2026-10-02T00:00:00.000Z");
      if (kind === "dictionary") {
        assert.equal(localStorageStub.getItem("lastSyncedAt.dictionary.id"), "account-b");
      }
    });
  }
}

test("matching legacy pulls claim ownership without overwriting local edits or deletions", async (t) => {
  const db = setup(t);
  if (!db) return;
  db.saveTranscription("locally edited text", "local raw text", {
    clientTranscriptionId: "legacy-transcription",
  });
  db.applyDictionaryChanges({ add: ["local-word"] });
  db.setSnippets([{ trigger: "local-trigger", replacement: "local replacement" }]);
  const chat = db.createAgentConversation("local title");
  db.addAgentMessage(chat.id, "user", "local message");
  const updatedAt = "2026-10-03 00:00:00";
  const tables = ["transcriptions", "custom_dictionary", "snippets", "agent_conversations"];
  for (const table of tables) {
    db.db
      .prepare(`UPDATE ${table} SET cloud_id = ?, legacy_unattributed = 1, sync_status = 'pending'`)
      .run(`${table}-cloud`);
    if (table !== "transcriptions") {
      db.db.prepare(`UPDATE ${table} SET updated_at = ?`).run(updatedAt);
    }
  }
  db.db.prepare("UPDATE snippets SET deleted_at = ?").run(updatedAt);
  db.db.prepare("UPDATE agent_conversations SET deleted_at = ?").run(updatedAt);
  const before = tables.map((table) => db.db.prepare(`SELECT * FROM ${table}`).get());
  const messagesBefore = db.getAgentMessages(chat.id);
  const payloads = {
    transcriptions: {
      id: "transcriptions-cloud",
      client_transcription_id: "legacy-transcription",
      text: "old cloud text",
      raw_text: "old cloud raw text",
      status: "failed",
      created_at: "2026-10-01T00:00:00.000Z",
    },
    dictionary: {
      id: "custom_dictionary-cloud",
      client_dict_id: before[1].client_dict_id,
      word: "cloud-word",
      source: "learned",
      updated_at: "2026-10-03T00:00:00.000Z",
    },
    snippets: {
      id: "snippets-cloud",
      client_snippet_id: before[2].client_snippet_id,
      trigger: "cloud-trigger",
      replacement: "cloud replacement",
      updated_at: "2026-10-01T00:00:00.000Z",
    },
    conversations: {
      id: "agent_conversations-cloud",
      client_conversation_id: before[3].client_conversation_id,
      title: "cloud title",
      updated_at: "2026-10-05T00:00:00.000Z",
      messages: [{ role: "user", content: "old cloud message" }],
    },
  };
  const accountA = await signInAs(t, db, createAccountCloud(), "account-a");
  windowStub.electronAPI.cloudApiRequest = async ({ path }) => {
    const kind = path.split("/")[2];
    return {
      success: true,
      data: { [kind === "dictionary" || kind === "snippets" ? "entries" : kind]: [payloads[kind]] },
    };
  };

  await accountA.pullTranscriptions();
  await accountA.pullDictionary();
  await accountA.pullSnippets();
  await accountA.pullConversations();

  for (const [index, table] of tables.entries()) {
    assert.deepEqual(
      db.db.prepare(`SELECT * FROM ${table}`).get(),
      {
        ...before[index],
        account_id: "account-a",
      },
      `${table}: only ownership changes`
    );
  }
  assert.deepEqual(db.getAgentMessages(chat.id), messagesBefore);
  db.setActiveAccountId("account-b");
  assert.deepEqual(db.getTranscriptions(), [], "B no longer sees A's proven history");
  assert.deepEqual(db.getDictionary(), []);
  assert.deepEqual(db.getSnippets(), []);
  assert.deepEqual(db.getAgentConversations(), []);
});

test("a pull page that lands after the account changed is not written for the next account", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  cloudA.seedDictionaryEntry({ word: "Kubernetes", client_dict_id: "a-dict" });
  cloudA.seedConversation({
    client_conversation_id: "a-chat",
    title: "A's chat",
    messages: [{ role: "user", content: "hello from A" }],
  });
  markDeviceShared(db);
  // A signs out while the first page of a pull is on its way back.
  let signOutDuring = null;
  cloudA.failWith((call) => {
    if (!signOutDuring || !call.path.startsWith(signOutDuring)) return false;
    signOutDuring = null;
    db.setActiveAccountId(null);
    windowStub.electronAPI.authState.generation += 1;
    return false;
  });
  for (const pull of ["/api/conversations/list", "/api/dictionary/list"]) {
    signOutDuring = pull;
    const accountA = await signInAs(t, db, cloudA, "account-a");
    await accountA.syncAll(true);
  }

  db.setActiveAccountId(null);
  assert.deepEqual(db.getAgentConversations(), [], "A's chat is not left for everyone to see");
  assert.deepEqual(db.getDictionary(), [], "nor is A's word");
  assert.equal(localStorageStub.getItem("lastSyncedAt.dictionary"), null, "the cursor stays put");

  cloudA.clearFailures();
  const accountA3 = await signInAs(t, db, cloudA, "account-a");
  await accountA3.syncAll(true);
  assert.deepEqual(db.getDictionary(), ["Kubernetes"], "A's next pull delivers them");
  assert.equal(db.getConversationByClientId("a-chat")?.account_id, "account-a");
});

test("an unattributed row whose PATCH 404s waits for an edit, and the account's own is re-created", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  // An unattributed word and snippet carrying another account's cloud ids, and
  // A's own word whose cloud row was purged.
  db.db
    .prepare(
      `INSERT INTO custom_dictionary (word, client_dict_id, cloud_id, sync_status, updated_at)
       VALUES ('Kubernetes', 'b-dict', 'b-cloud', 'pending', '2026-10-01 09:00:00')`
    )
    .run();
  db.db
    .prepare(
      `INSERT INTO snippets (trigger, replacement, client_snippet_id, cloud_id, sync_status, updated_at)
       VALUES ('addr', 'B''s address', 'b-snip', 'b-snip-cloud', 'pending', '2026-10-01 09:00:00')`
    )
    .run();
  db.db
    .prepare(
      `INSERT INTO custom_dictionary (word, client_dict_id, cloud_id, sync_status, account_id)
       VALUES ('Terraform', 'a-dict', 'purged', 'pending', 'account-a')`
    )
    .run();
  // Another account has used this device, so a null row's cloud id may be theirs.
  db.db.prepare("INSERT INTO transcriptions (text, account_id) VALUES ('b', 'account-b')").run();

  const accountA = await signInAs(t, db, cloudA, "account-a");
  await accountA.syncAll(true);
  await accountA.syncAll(true);
  await accountA.syncAll(true);
  const patches = (path) => cloudA.logFor(path).filter((call) => call.body?.id !== "purged").length;
  assert.equal(patches("/api/dictionary/update"), 1, "the dead PATCH is not repeated");
  assert.equal(patches("/api/snippets/update"), 1);
  assert.deepEqual(
    cloudA.dictionary().map((row) => row.word),
    ["Terraform"],
    "only A's own word is re-created"
  );

  db.applyDictionaryChanges({ add: ["KUBERNETES"] });
  await accountA.syncAll(true);
  assert.equal(patches("/api/dictionary/update"), 2, "an edit tries again");
});

// A legacy row on a device another account has used, as it looks after this
// device uploaded it for whichever account synced first.
function seedUploadedLegacyTranscription(db, cloudId) {
  db.setActiveAccountId(null);
  db.saveTranscription("legacy dictation", null, { clientTranscriptionId: `client-${cloudId}` });
  db.db
    .prepare(
      "UPDATE transcriptions SET cloud_id = ?, sync_status = 'synced', legacy_unattributed = 2 WHERE client_transcription_id = ?"
    )
    .run(cloudId, `client-${cloudId}`);
}

test("Clear history deletes a legacy row's cloud copy from the account that holds it", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const inA = cloudA.seedTranscription({ client_transcription_id: "a-copy", text: "legacy" });
  seedUploadedLegacyTranscription(db, inA.id);
  db.setActiveAccountId("account-b");
  db.saveTranscription("B's own dictation");

  const accountA = await signInAs(t, db, cloudA, "account-a");
  db.clearTranscriptions();
  assert.deepEqual(db.getTranscriptions(), [], "gone from A's history at once");
  await accountA.syncAll(true);

  assert.equal(
    cloudA.transcriptions().find((row) => row.id === inA.id)?.deleted_at != null,
    true,
    "the dialog promises it leaves A's account too"
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM transcriptions WHERE cloud_id = ?").get(inA.id).n,
    0,
    "the tombstone is gone once the delete lands"
  );
});

test("A's Clear history can't reach a legacy row's copy in B's cloud", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const cloudB = createAccountCloud();
  const inB = cloudB.seedTranscription({ client_transcription_id: "b-copy", text: "legacy" });
  seedUploadedLegacyTranscription(db, inB.id);
  db.setActiveAccountId("account-b");
  db.saveTranscription("B's own dictation");

  await signInAs(t, db, cloudA, "account-a");
  db.clearTranscriptions();

  db.setActiveAccountId("account-b");
  assert.equal(
    db.getPendingTranscriptionDeletes().some((row) => row.cloud_id === inB.id),
    false,
    "the tombstone is A's to push, so B's next pass can't delete B's copy"
  );

  const accountA = await signInAs(t, db, cloudA, "account-a");
  await accountA.syncAll(true);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM transcriptions WHERE cloud_id = ?").get(inB.id).n,
    0
  );
  assert.equal(cloudB.transcriptions().find((row) => row.id === inB.id)?.deleted_at ?? null, null);
});

test("retention tombstones an expired legacy row for the account that clears it", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const inA = cloudA.seedTranscription({ client_transcription_id: "a-old", text: "legacy" });
  seedUploadedLegacyTranscription(db, inA.id);
  db.db.prepare("UPDATE transcriptions SET created_at = datetime('now', '-90 days')").run();
  db.setActiveAccountId("account-b");
  db.saveTranscription("B's own dictation");

  const accountA = await signInAs(t, db, cloudA, "account-a");
  db.deleteTranscriptionsExpiredBefore(30);
  await accountA.syncAll(true);

  assert.equal(cloudA.transcriptions().find((row) => row.id === inA.id)?.deleted_at != null, true);
});

test("a pull claims an unattributed chat without replacing messages the cloud lacks", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  // From before chats carried an owner: uploaded to A's cloud, continued here since.
  const seedLegacyChat = (title, syncStatus) => {
    const chat = db.createAgentConversation(title);
    db.addAgentMessage(chat.id, "user", "first");
    db.addAgentMessage(chat.id, "assistant", "only on this device");
    const copy = cloudA.seedConversation({
      client_conversation_id: chat.client_conversation_id,
      title,
      updated_at: "2099-01-01T00:00:00.000Z",
      messages: [{ role: "user", content: "first" }],
    });
    db.db
      .prepare(
        "UPDATE agent_conversations SET cloud_id = ?, sync_status = ?, legacy_unattributed = 1 WHERE id = ?"
      )
      .run(copy.id, syncStatus, chat.id);
    return chat;
  };
  const chats = [seedLegacyChat("Longer here", "synced"), seedLegacyChat("Edited here", "pending")];
  const accountA = await signInAs(t, db, cloudA, "account-a");

  await accountA.pullConversations();

  for (const chat of chats) {
    const row = db.getAgentConversation(chat.id);
    assert.equal(row.account_id, "account-a", `${row.title}: A's cloud returned it`);
    assert.deepEqual(
      row.messages.map((message) => message.content),
      ["first", "only on this device"],
      `${row.title}: a newer, shorter cloud copy replaces nothing`
    );
  }
  db.setActiveAccountId("account-b");
  assert.deepEqual(db.getAgentConversations(), [], "and B no longer sees A's chats");
});

test("a linked chat's missing messages never go out under the next sign-in", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const accountA = await signInAs(t, db, cloudA, "account-a");
  const chat = db.createAgentConversation("A's chat");
  db.addAgentMessage(chat.id, "user", "sent");
  await accountA.syncAll(true);
  db.addAgentMessage(chat.id, "assistant", "A's unsent reply");
  db.db.prepare("UPDATE agent_conversations SET sync_status = 'pending'").run();
  const cloudCopy = () =>
    cloudA.conversation(chat.client_conversation_id).messages.map((message) => message.content);

  // B signs in, and its session is validated, once the pass has read A's chat.
  const api = windowStub.electronAPI;
  const read = api.getAgentConversation;
  api.getAgentConversation = async (id) => {
    const row = await read(id);
    db.setActiveAccountId("account-b");
    api.authState.generation += 1;
    await establishValidatedAuth("account-b");
    return row;
  };
  await accountA.pushPendingConversations();

  assert.equal(cloudA.logFor("/api/conversations/messages").length, 0, "nothing was sent");
  assert.deepEqual(cloudCopy(), ["sent"]);
  assert.equal(
    db.db.prepare("SELECT sync_status FROM agent_conversations").get().sync_status,
    "pending"
  );

  await (await signInAs(t, db, cloudA, "account-a")).syncAll(true);
  assert.deepEqual(cloudCopy(), ["sent", "A's unsent reply"], "A's own pass delivers it");
});

test("a signed-out chat edited during its first create is linked and claimed for its sender", async (t) => {
  const db = setup(t);
  if (!db) return;
  const chat = db.createAgentConversation("Started signed out");
  db.addAgentMessage(chat.id, "user", "first");
  const cloudA = createAccountCloud();
  const accountA = await signInAs(t, db, cloudA, "account-a");
  const api = windowStub.electronAPI;
  const request = api.cloudApiRequest;
  api.cloudApiRequest = async (options) => {
    const result = await request(options);
    if (options.path === "/api/conversations/create") {
      api.cloudApiRequest = request;
      db.addAgentMessage(chat.id, "assistant", "added while the create was in flight");
    }
    return result;
  };

  await accountA.syncAll(true);

  const row = db.getAgentConversation(chat.id);
  assert.equal(row.account_id, "account-a");
  assert.equal(row.sync_status, "synced");
  assert.equal(cloudA.logFor("/api/conversations/delete").length, 0, "the copy is never deleted");
  assert.deepEqual(
    cloudA.conversation(row.client_conversation_id).messages.map((message) => message.content),
    ["first", "added while the create was in flight"]
  );
  db.setActiveAccountId("account-b");
  assert.equal(db.getAgentConversation(chat.id), null, "the next account never gets it");
});

test("a retry refused before it was sent keeps the earlier attempt on record", async (t) => {
  const db = setup(t);
  if (!db) return;
  const cloudA = createAccountCloud();
  const accountA = await signInAs(t, db, cloudA, "account-a");
  const chat = db.createAgentConversation("Sent once already");
  db.addAgentMessage(chat.id, "user", "may be in the cloud");
  // An earlier create left with these messages and its answer never arrived.
  db.markConversationCreateAttempted(chat.id);
  const api = windowStub.electronAPI;
  const mark = api.markConversationCreateAttempted;
  api.markConversationCreateAttempted = async (...args) => {
    const result = await mark(...args);
    api.authState.generation += 1;
    return result;
  };

  await accountA.syncAll(true);

  assert.equal(cloudA.logFor("/api/conversations/create").length, 0, "this retry never left");
  assert.equal(
    db.db.prepare("SELECT cloud_create_attempted AS a FROM agent_conversations").get().a,
    1,
    "so the next one still goes without the messages the first may have stored"
  );
});
