const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-connector-actions-db-"));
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
const { createActionLog } = require("../../src/helpers/connectors/actionLog.js");

function isNativeBindingUnavailable(error) {
  const message = String(error?.message || error);
  return (
    message.includes("NODE_MODULE_VERSION") ||
    message.includes("Could not locate the bindings file")
  );
}

// Calendars only show through a login of the signed-in account (or, signed
// out, one connected signed out), so the calendars these tests save come with
// one, as a connect would store it.
function withCalendarLogins(db) {
  for (const provider of ["google", "microsoft"]) {
    const name = provider === "google" ? "Google" : "Microsoft";
    const saveCalendars = db[`save${name}Calendars`].bind(db);
    db[`save${name}Calendars`] = (calendars, accountEmail) => {
      if (accountEmail) {
        db.db
          .prepare(
            `INSERT OR IGNORE INTO ${provider}_calendar_tokens
               (${provider}_email, access_token, refresh_token, expires_at, scope, account_id)
             VALUES (?, 'access', 'refresh', 0, 'scope', ?)`
          )
          .run(accountEmail, db.activeAccountId);
      }
      return saveCalendars(calendars, accountEmail);
    };
  }
  return db;
}

function createDb(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-connector-actions-db-"));
  // Each Postgres database needs a schema of its own;
  // see test/helpers/harness/db.js.
  if (postgresConfigured()) claimPostgresSchema();
  try {
    const db = new DatabaseManager();
    db.setActiveAccountId("account-a");
    return withCalendarLogins(db);
  } catch (error) {
    if (isNativeBindingUnavailable(error)) {
      t.skip("better-sqlite3 native binding is not available for this Node runtime");
      return null;
    }
    throw error;
  }
}

test("an action row moves through its states and lists newest first", (t) => {
  const db = createDb(t);
  if (!db) return;
  const log = createActionLog(db);

  log.insert({
    id: "a1",
    accountId: "account-a",
    connector: "email",
    action: "draft",
    kind: "direct",
    destinationLabel: "gabe@example.com",
    state: "sent",
  });
  log.insert({
    id: "a2",
    accountId: "account-a",
    connector: "slack",
    action: "send_message",
    kind: "approval",
    destinationLabel: "#eng",
    state: "pending",
  });
  log.update("a2", { state: "committing" });
  log.update("a2", { state: "sent", resultUrl: "https://slack.test/p/1" });

  const [row] = log.listRecent("slack", 10, "account-a");
  assert.equal(row.id, "a2");
  assert.equal(row.state, "sent");
  assert.equal(row.resultUrl, "https://slack.test/p/1");
  assert.equal(row.destinationLabel, "#eng");
  assert.equal(log.listRecent("email", 10, "account-a")[0].kind, "direct");
  db.db.close();
});

test("rows interrupted by a quit are reconciled on the next launch", (t) => {
  const db = createDb(t);
  if (!db) return;
  const log = createActionLog(db);
  log.insert({
    id: "p1",
    accountId: "account-a",
    connector: "slack",
    action: "send_message",
    kind: "approval",
    state: "pending",
  });
  log.insert({
    id: "c1",
    accountId: "account-a",
    connector: "slack",
    action: "send_message",
    kind: "approval",
    state: "committing",
  });
  log.insert({
    id: "s1",
    accountId: "account-a",
    connector: "slack",
    action: "send_message",
    kind: "approval",
    state: "sent",
  });

  assert.deepEqual(log.reconcileInterrupted(), { unknown: 1, cancelled: 1, orphaned: 0 });

  const states = Object.fromEntries(
    log.listRecent("slack", 10, "account-a").map((row) => [row.id, row])
  );
  assert.equal(states.c1.state, "unknown");
  assert.equal(states.c1.errorCode, "app_quit");
  assert.equal(states.p1.state, "cancelled");
  assert.equal(states.s1.state, "sent");
  db.db.close();
});

test("a guarded update only moves a row out of the expected state", (t) => {
  const db = createDb(t);
  if (!db) return;
  const log = createActionLog(db);
  log.insert({
    id: "g1",
    accountId: "account-a",
    connector: "slack",
    action: "send_message",
    kind: "approval",
    state: "pending",
  });

  assert.equal(log.update("g1", { state: "committing" }, "pending"), 1);
  assert.equal(log.update("g1", { state: "committing" }, "pending"), 0);
  assert.equal(log.update("missing", { state: "committing" }, "pending"), 0);
  assert.equal(log.update("g1", { state: "sent" }), 1);
  db.db.close();
});

test("a receipt belongs to the account it names, whatever the database scope says", (t) => {
  const db = createDb(t);
  if (!db) return;
  const log = createActionLog(db);
  const draft = (id, accountId, destinationLabel) =>
    log.insert({
      id,
      accountId,
      connector: "email",
      action: "draft",
      kind: "direct",
      destinationLabel,
      state: "sent",
    });

  draft("a1", "account-a", "gabe@example.com");
  // The A -> B gap: B's credential is in use, the database scope still says A.
  draft("b1", "account-b", "dana@example.com");
  // The null-scope gap: signed in as B, database scope not synced yet.
  db.setActiveAccountId(null);
  draft("b2", "account-b", "lee@example.com");

  db.setActiveAccountId("account-a");
  assert.deepEqual(
    log.listRecent("email", 10, "account-a").map((row) => row.id),
    ["a1"]
  );
  assert.deepEqual(
    log.listRecent("email", 10, "account-b").map((row) => row.id),
    ["b2", "b1"]
  );
  assert.deepEqual(log.listRecent("email", 10, null), []);

  db.deleteAccountData("account-a");
  assert.deepEqual(log.listRecent("email", 10, "account-a"), []);
  assert.equal(log.listRecent("email", 10, "account-b").length, 2);
  db.db.close();
});

test("receipts with no account are removed on launch", (t) => {
  const db = createDb(t);
  if (!db) return;
  const log = createActionLog(db);
  log.insert({
    id: "legacy",
    accountId: null,
    connector: "email",
    action: "draft",
    kind: "direct",
    state: "sent",
  });
  log.insert({
    id: "kept",
    accountId: "account-a",
    connector: "email",
    action: "draft",
    kind: "direct",
    state: "sent",
  });

  assert.deepEqual(log.reconcileInterrupted(), { unknown: 0, cancelled: 0, orphaned: 1 });
  assert.deepEqual(
    db.db
      .prepare("SELECT id FROM connector_actions")
      .all()
      .map((row) => row.id),
    ["kept"]
  );
  db.db.close();
});

test("listRecent respects the limit", (t) => {
  const db = createDb(t);
  if (!db) return;
  const log = createActionLog(db);
  for (let i = 0; i < 5; i += 1) {
    log.insert({
      id: `e${i}`,
      accountId: "account-a",
      connector: "email",
      action: "draft",
      kind: "direct",
      state: "sent",
    });
  }
  assert.equal(log.listRecent("email", 3, "account-a").length, 3);
  db.db.close();
});

test("receipts list only for their account and go with it on account deletion", (t) => {
  const db = createDb(t);
  if (!db) return;
  const log = createActionLog(db);
  db.setActiveAccountId("acct-a");

  log.insert({
    id: "a1",
    accountId: "acct-a",
    connector: "slack",
    action: "send_message",
    kind: "approval",
    destinationLabel: "#eng",
    state: "sent",
  });
  log.insert({
    id: "b1",
    accountId: "acct-b",
    connector: "slack",
    action: "send_message",
    kind: "approval",
    destinationLabel: "#ops",
    state: "sent",
  });

  assert.deepEqual(
    log.listRecent("slack", 10, "acct-a").map((row) => row.id),
    ["a1"]
  );
  assert.deepEqual(log.listRecent("slack", 10, null), []);

  db.deleteAccountData("acct-a");
  assert.deepEqual(log.listRecent("slack", 10, "acct-a"), []);
  assert.deepEqual(
    log.listRecent("slack", 10, "acct-b").map((row) => row.id),
    ["b1"]
  );
  db.db.close();
});

test("contact lookup sources cover meetings, synced contacts and the user's accounts", (t) => {
  const db = createDb(t);
  if (!db) return;
  const event = (id, startTime, organizer) => ({
    id,
    calendar_id: "primary",
    provider: "google",
    summary: "Lunch",
    start_time: startTime,
    end_time: startTime,
    is_all_day: false,
    status: "confirmed",
    organizer_email: organizer,
    attendees_count: 1,
    attendees: JSON.stringify([{ email: organizer, displayName: "Someone", self: false }]),
  });
  const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const later = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
  db.saveGoogleCalendars(
    [{ id: "primary", summary: "Chad", is_primary: true }],
    "chad@example.com"
  );
  db.upsertCalendarEvents([
    event("evt-later", later, "later@example.com"),
    event("evt-soon", soon, "soon@example.com"),
    // A meeting the user never had can't count as meeting anyone.
    { ...event("evt-cancelled", soon, "cancelled@example.com"), status: "cancelled" },
    { ...event("evt-declined", soon, "declined@example.com"), self_response_status: "declined" },
  ]);
  db.upsertContacts([{ email: "Priya@Example.com", displayName: "Priya Shah" }], "manual");
  db.saveMicrosoftCalendars([{ id: "work", summary: "Calendar" }], "chad@corp.test");

  const sources = db.getContactLookupSources();

  // The meetings nearest to now come first, so a limit keeps the relevant ones.
  assert.deepEqual(
    sources.meetings.map((row) => row.organizer_email),
    ["soon@example.com", "later@example.com"]
  );
  assert.match(sources.meetings[0].attendees, /Someone/);
  assert.deepEqual(sources.contacts, [{ email: "priya@example.com", display_name: "Priya Shah" }]);
  assert.deepEqual([...sources.excludedEmails].sort(), ["chad@corp.test", "chad@example.com"]);
  db.db.close();
});

test("contacts come most recently synced first, and a sync purges the addresses it keeps out", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveAppleCalendars([{ id: "a-cal", title: "Home" }]);
  db.syncCalendarContacts(
    "apple",
    null,
    [
      { email: "old@example.com", displayName: "Josh Old" },
      { email: "new@example.com", displayName: "Josh New" },
    ],
    []
  );
  db.db
    .prepare("UPDATE contact_sources SET updated_at = '2020-01-01 00:00:00' WHERE email = ?")
    .run("old@example.com");

  assert.deepEqual(
    db.getContactLookupSources().contacts.map((row) => row.email),
    ["new@example.com", "old@example.com"]
  );
  db.syncCalendarContacts("apple", null, [], ["New@Example.com"]);
  assert.deepEqual(
    db.getContactLookupSources().contacts.map((row) => row.email),
    ["old@example.com"]
  );
  db.db.close();
});

test("only meetings on the user's own selected calendars count", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars(
    [
      { id: "me@example.com", summary: "Me" },
      { id: "dana@example.com", summary: "Dana" },
      { id: "team@group.calendar.google.com", summary: "Team" },
    ],
    "me@example.com"
  );
  db.updateCalendarSelection("team@group.calendar.google.com", false);
  db.saveMicrosoftCalendars([{ id: "work", summary: "Calendar" }], "me@corp.test");
  db.saveAppleCalendars([{ id: "home", title: "Home" }]);
  const soon = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const event = (id, provider, calendarId) => ({
    id,
    calendar_id: calendarId,
    provider,
    start_time: soon,
    end_time: soon,
    is_all_day: false,
    status: "confirmed",
    organizer_email: `${id}@example.com`,
    attendees_count: 0,
    attendees: null,
  });
  db.upsertCalendarEvents([
    event("own", "google", "me@example.com"),
    // A colleague's shared calendar: its people come through contacts.
    event("shared", "google", "dana@example.com"),
    event("deselected", "google", "team@group.calendar.google.com"),
    // Left behind by a sync that finished after its account was disconnected.
    event("orphan", "google", "gone@example.com"),
    event("work", "microsoft", "work"),
    event("home", "apple", "home"),
    event("removed", "apple", "removed-calendar"),
  ]);

  assert.deepEqual(
    db
      .getContactLookupSources()
      .meetings.map((row) => row.organizer_email)
      .sort(),
    ["home@example.com", "own@example.com", "work@example.com"]
  );
  db.db.close();
});

function storedContactEmails(db) {
  return db.db
    .prepare("SELECT email FROM contacts ORDER BY email")
    .all()
    .map((row) => row.email);
}

test("contact lookup only sees hand-added contacts and connected accounts' contacts", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars([{ id: "g-cal", summary: "Me" }], "me@gmail.test");
  db.saveMicrosoftCalendars([{ id: "m-cal", summary: "Calendar" }], "me@corp.test");
  db.saveAppleCalendars([{ id: "a-cal", title: "Home" }]);
  db.syncCalendarContacts("google", "me@gmail.test", [{ email: "g@example.com" }], []);
  db.syncCalendarContacts("microsoft", "me@corp.test", [{ email: "m@example.com" }], []);
  db.syncCalendarContacts("apple", null, [{ email: "a@example.com" }], []);
  db.upsertContacts([{ email: "hand@example.com" }], "manual");
  // Synced by both accounts.
  db.syncCalendarContacts("google", "me@gmail.test", [{ email: "both@example.com" }], []);
  db.syncCalendarContacts("microsoft", "me@corp.test", [{ email: "both@example.com" }], []);
  // Stored by an older build, before contacts had a source.
  db.db
    .prepare("INSERT INTO contacts (email, display_name) VALUES (?, ?)")
    .run("lincoln-room@corp.test", "Lincoln Room");

  const lookup = () =>
    db
      .getContactLookupSources()
      .contacts.map((row) => row.email)
      .sort();
  assert.deepEqual(lookup(), [
    "a@example.com",
    "both@example.com",
    "g@example.com",
    "hand@example.com",
    "m@example.com",
  ]);
  // Note-participant autocomplete still offers the legacy row to the device's only account.
  assert.equal(db.searchContacts("lincoln").length, 1);

  const stored = () => storedContactEmails(db);
  db.removeGoogleAccount("me@gmail.test");
  assert.deepEqual(stored(), [
    "a@example.com",
    "both@example.com",
    "hand@example.com",
    "lincoln-room@corp.test",
    "m@example.com",
  ]);
  db.removeMicrosoftAccount("me@corp.test");
  db.clearAppleCalendarData();
  assert.deepEqual(stored(), ["hand@example.com", "lincoln-room@corp.test"]);
  assert.deepEqual(lookup(), ["hand@example.com"]);
  // A snapshot that lands after the disconnect still isn't a connected account.
  db.syncCalendarContacts("apple", null, [{ email: "late@example.com" }], []);
  assert.deepEqual(lookup(), ["hand@example.com"]);
  db.db.close();
});

test("clearing a provider removes every one of its accounts' contacts", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.syncCalendarContacts("google", "a@gmail.test", [{ email: "g1@example.com" }], []);
  db.syncCalendarContacts("google", "b@gmail.test", [{ email: "g2@example.com" }], []);
  db.syncCalendarContacts("microsoft", "a@corp.test", [{ email: "m1@example.com" }], []);
  db.syncCalendarContacts("microsoft", "b@corp.test", [{ email: "m2@example.com" }], []);
  db.upsertContacts([{ email: "hand@example.com" }], "manual");

  db.clearGoogleCalendarData();
  assert.deepEqual(storedContactEmails(db), [
    "hand@example.com",
    "m1@example.com",
    "m2@example.com",
  ]);
  db.clearMicrosoftCalendarData();
  assert.deepEqual(storedContactEmails(db), ["hand@example.com"]);
  db.db.close();
});

test("a hand-added contact stays the user's when a calendar later syncs it", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars([{ id: "g-cal", summary: "Me" }], "me@gmail.test");
  db.upsertContacts([{ email: "hand@example.com" }], "manual");
  db.syncCalendarContacts("google", "me@gmail.test", [{ email: "hand@example.com" }], []);

  db.removeGoogleAccount("me@gmail.test");
  assert.deepEqual(storedContactEmails(db), ["hand@example.com"]);
  assert.deepEqual(
    db.getContactLookupSources().contacts.map((row) => row.email),
    ["hand@example.com"]
  );
  db.db.close();
});

test("a contact another source still has survives a disconnect", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars([{ id: "g-cal", summary: "Me" }], "me@gmail.test");
  db.saveMicrosoftCalendars([{ id: "m-cal", summary: "Calendar" }], "me@corp.test");
  db.saveAppleCalendars([{ id: "a-cal", title: "Me (Google)" }]);
  const josh = [{ email: "josh@example.com", displayName: "Josh" }];
  // Calendar.app mirrors the Google account, and a Microsoft account has him too.
  db.syncCalendarContacts("google", "me@gmail.test", josh, []);
  db.syncCalendarContacts("apple", null, josh, []);
  db.syncCalendarContacts("microsoft", "me@corp.test", josh, []);
  const lookup = () => db.getContactLookupSources().contacts.map((row) => row.email);

  db.clearAppleCalendarData();
  assert.deepEqual(lookup(), ["josh@example.com"]);
  db.removeMicrosoftAccount("me@corp.test");
  assert.deepEqual(lookup(), ["josh@example.com"]);
  db.removeGoogleAccount("me@gmail.test");
  assert.deepEqual(storedContactEmails(db), []);
  db.db.close();
});

test("picking a stored contact for a note doesn't make it a hand-added one", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars([{ id: "g-cal", summary: "Me" }], "me@gmail.test");
  db.syncCalendarContacts("google", "me@gmail.test", [{ email: "synced@example.com" }], []);
  db.db
    .prepare("INSERT INTO contacts (email, display_name) VALUES (?, ?)")
    .run("legacy@example.com", "Legacy");

  db.addManualContact({ email: "Synced@Example.com", displayName: "Synced" });
  db.addManualContact({ email: "legacy@example.com", displayName: null });
  db.addManualContact({ email: "typed@example.com", displayName: null });

  const lookup = () =>
    db
      .getContactLookupSources()
      .contacts.map((row) => row.email)
      .sort();
  assert.deepEqual(lookup(), ["synced@example.com", "typed@example.com"]);
  db.removeGoogleAccount("me@gmail.test");
  assert.deepEqual(storedContactEmails(db), ["legacy@example.com", "typed@example.com"]);
  assert.deepEqual(lookup(), ["typed@example.com"]);
  db.db.close();
});

test("a sync never purges a hand-added address", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.addManualContact({ email: "board@corp.test", displayName: "Board" });
  db.syncCalendarContacts("google", "me@gmail.test", [{ email: "room@corp.test" }], []);

  db.syncCalendarContacts("google", "me@gmail.test", [], ["Board@corp.test", "room@corp.test"]);

  assert.deepEqual(storedContactEmails(db), ["board@corp.test"]);
  db.db.close();
});

test("typing an address known only to another account creates a manual contact here", (t) => {
  const db = createDb(t);
  if (!db) return;
  const email = "friend@example.com";
  db.saveGoogleCalendars([], "me@gmail.test");
  db.syncCalendarContacts("google", "me@gmail.test", [{ email, displayName: "Friend A" }], []);

  db.setActiveAccountId("account-b");
  assert.deepEqual(db.searchContacts(email), []);
  db.addManualContact({ email: "Friend@Example.com" });
  assert.equal(db.searchContacts(email)[0].display_name, null);
  assert.deepEqual(db.searchContacts("Friend A"), []);
  assert.deepEqual(db.getContactLookupSources().contacts, [{ email, display_name: null }]);

  db.setActiveAccountId("account-a");
  assert.equal(db.searchContacts(email)[0].display_name, "Friend A");
  db.removeGoogleAccount("me@gmail.test");
  assert.equal(db.searchContacts(email)[0].display_name, null);
  db.db.close();
});

test("a second login cannot rename or purge another login's attendee", (t) => {
  const db = createDb(t);
  if (!db) return;
  const email = "friend@example.com";
  db.saveGoogleCalendars([], "me@gmail.test");
  db.syncCalendarContacts("google", "me@gmail.test", [{ email, displayName: "Friend A" }], []);
  db.setActiveAccountId("account-b");
  db.saveMicrosoftCalendars([], "me@corp.test");
  db.syncCalendarContacts("microsoft", "me@corp.test", [{ email, displayName: "Friend B" }], []);
  assert.equal(db.searchContacts(email)[0].display_name, "Friend B");
  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getContactLookupSources().contacts, [{ email, display_name: "Friend A" }]);

  db.setActiveAccountId("account-b");
  db.syncCalendarContacts("microsoft", "me@corp.test", [], [email]);
  assert.deepEqual(db.searchContacts(email), []);
  db.setActiveAccountId("account-a");
  assert.equal(db.searchContacts(email)[0].display_name, "Friend A");
  db.db.close();
});

test("upgrading attributes only names with a single known source and can reopen safely", (t) => {
  let db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars([], "me@gmail.test");
  db.db.exec(`
    ALTER TABLE contact_sources DROP COLUMN display_name;
    ALTER TABLE contact_sources DROP COLUMN created_at;
    ALTER TABLE contact_sources DROP COLUMN updated_at;
    INSERT INTO contacts (email, display_name)
      VALUES ('single@example.com', 'Known'), ('shared@example.com', 'Unknown origin');
    INSERT INTO contact_sources (email, source) VALUES
      ('single@example.com', 'google:me@gmail.test'),
      ('shared@example.com', 'google:me@gmail.test'),
      ('shared@example.com', 'manual');
  `);
  db.db.close();
  db = new DatabaseManager();
  db.setActiveAccountId("account-a");
  assert.equal(db.searchContacts("single@")[0].display_name, "Known");
  assert.equal(db.searchContacts("shared@")[0].display_name, null);
  db.syncCalendarContacts(
    "google",
    "me@gmail.test",
    [{ email: "shared@example.com", displayName: "Updated" }],
    []
  );
  db.db.close();
  db = new DatabaseManager();
  db.setActiveAccountId("account-a");
  assert.equal(db.searchContacts("shared@")[0].display_name, "Updated");
  db.setActiveAccountId("account-b");
  assert.equal(db.searchContacts("shared@")[0].display_name, null);
  db.db.close();
});

test("a room flagged anywhere in scope is excluded, even where it isn't flagged", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars(
    [{ id: "me@example.com", summary: "Me", is_primary: true }],
    "me@example.com"
  );
  const event = (id, attendees, extra = {}) => ({
    id,
    calendar_id: "me@example.com",
    provider: "google",
    start_time: new Date().toISOString(),
    end_time: new Date().toISOString(),
    is_all_day: false,
    status: "confirmed",
    attendees_count: attendees.length,
    attendees: JSON.stringify(attendees),
    ...extra,
  });
  db.upsertCalendarEvents([
    // Stored by an older build, before rooms were flagged.
    event("legacy", [{ email: "Lincoln@corp.test", displayName: "Lincoln Room" }]),
    event(
      "declined",
      [{ email: "lincoln@corp.test", displayName: "Lincoln Room", resource: true }],
      { self_response_status: "declined" }
    ),
  ]);

  assert.deepEqual(db.getContactLookupSources().excludedEmails, [
    "me@example.com",
    "lincoln@corp.test",
  ]);

  // One unreadable attendee list must not blank the whole lookup.
  db.db.prepare("UPDATE calendar_events SET attendees = 'not json' WHERE id = 'legacy'").run();
  assert.deepEqual(db.getContactLookupSources().excludedEmails, [
    "me@example.com",
    "lincoln@corp.test",
  ]);
  db.setActiveAccountId("account-b");
  assert.deepEqual(db.getContactLookupSources().excludedEmails, []);
  db.db.close();
});

test("a Microsoft account keeps its tenant and aliases until it's disconnected", (t) => {
  const db = createDb(t);
  if (!db) return;
  const tokens = {
    microsoft_email: "cpiha@corp.test",
    access_token: "access",
    refresh_token: "refresh",
    expires_at: Date.now() + 60_000,
    scope: "scope",
  };
  db.saveMicrosoftTokens({ ...tokens, tenant_id: "tenant-1", account_id: "account-a" });
  // A refresh without an id_token carries no tenant.
  db.updateMicrosoftTokens(db.getMicrosoftTokensByEmail(tokens.microsoft_email).id, tokens);
  db.saveMicrosoftOwnAddresses("cpiha@corp.test", ["chad.piha@corp.test"]);
  db.saveMicrosoftCalendars([{ id: "m-cal", summary: "Calendar" }], "cpiha@corp.test");

  assert.deepEqual(db.getMicrosoftAccounts(), [{ email: "cpiha@corp.test", tenantId: "tenant-1" }]);
  assert.deepEqual(db.getMicrosoftOwnAddresses("cpiha@corp.test"), ["chad.piha@corp.test"]);
  assert.deepEqual(db.getContactLookupSources().excludedEmails, [
    "cpiha@corp.test",
    "chad.piha@corp.test",
  ]);
  db.removeMicrosoftAccount("cpiha@corp.test");
  assert.deepEqual(db.getContactLookupSources().excludedEmails, []);
  db.db.close();
});

test("contact sources from pre-release builds move to contact_sources", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db.exec("ALTER TABLE contacts ADD COLUMN source TEXT");
  db.db
    .prepare("INSERT INTO contacts (email, display_name, source) VALUES (?, ?, ?)")
    .run("josh@example.com", "Josh", "google:me@gmail.test");
  db.db.close();

  const reopened = new DatabaseManager();
  assert.deepEqual(reopened.db.prepare("SELECT email, source FROM contact_sources").all(), [
    { email: "josh@example.com", source: "google:me@gmail.test" },
  ]);
  assert.equal(reopened.db.prepare("SELECT source FROM contacts").get().source, null);
  reopened.db.close();
});

test("upgrading to user_version 3 forces a full calendar re-sync", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveGoogleCalendars([{ id: "primary", summary: "Chad" }], "chad@example.com");
  db.saveMicrosoftCalendars([{ id: "work", summary: "Calendar" }], "chad@corp.test");
  db.updateCalendarSyncToken("primary", "google-token", Date.now() + 60_000);
  db.updateMicrosoftCalendarSyncToken("work", "microsoft-token", Date.now() + 60_000);
  db.db.pragma("user_version = 2");
  db.db.close();

  // Same user data directory: the next launch runs the migration.
  const reopened = new DatabaseManager();
  const tokens = reopened.db
    .prepare(
      "SELECT sync_token FROM google_calendars UNION ALL SELECT sync_token FROM microsoft_calendars"
    )
    .all();
  assert.deepEqual(tokens, [{ sync_token: null }, { sync_token: null }]);
  // Reopening also applies subsequent migrations.
  assert.equal(reopened.db.pragma("user_version", { simple: true }), 7);
  reopened.db.close();
});
