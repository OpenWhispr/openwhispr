// Google and Microsoft calendar logins belong to the OpenWhispr account that connected them:
// another account on the same device, or the signed-out view, must neither see nor sync them,
// nor read the meetings, attendees and contacts they synced.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

let userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-calendar-scope-"));
const originalLoad = Module._load;

Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") {
    return {
      app: {
        getPath: () => userDataDir,
        getAppPath: () => process.cwd(),
        isReady: () => false,
      },
      net: {},
      BrowserWindow: { getAllWindows: () => [] },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

process.env.NODE_ENV = "test";

const DatabaseManager = require("../../src/helpers/database.js");
const GoogleCalendarManager = require("../../src/helpers/googleCalendarManager.js");

const ALICE = "alice@example.com";
const ALICE_MS = "alice@contoso.example";

function isNativeBindingUnavailable(error) {
  const message = String(error?.message || error);
  return (
    message.includes("NODE_MODULE_VERSION") ||
    message.includes("Could not locate the bindings file")
  );
}

function openDb(t, { fresh = true } = {}) {
  if (fresh) userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-calendar-scope-"));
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

function inMinutes(minutes) {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function meeting(provider, calendarId, id, summary, attendees) {
  return {
    id,
    calendar_id: calendarId,
    provider,
    summary,
    start_time: inMinutes(30),
    end_time: inMinutes(60),
    is_all_day: false,
    status: "confirmed",
    attendees_count: attendees.length,
    attendees: JSON.stringify(attendees.map((email) => ({ email }))),
  };
}

// What a connect and its first sync store, for whichever account is signed in.
function connectGoogle(db, email, accountId = db.activeAccountId) {
  db.saveGoogleTokens({
    google_email: email,
    access_token: `access-${email}`,
    refresh_token: `refresh-${email}`,
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
    account_id: accountId,
  });
  db.saveGoogleCalendars([{ id: email, summary: email, is_primary: true }], email);
}

function syncGoogleMeeting(db, email, id, summary, attendee) {
  db.upsertCalendarEvents([meeting("google", email, id, summary, [email, attendee])]);
  db.syncCalendarContacts("google", email, [{ email: attendee, displayName: null }], []);
}

function connectMicrosoft(db, email, accountId = db.activeAccountId) {
  db.saveMicrosoftTokens({
    microsoft_email: email,
    access_token: `access-${email}`,
    refresh_token: `refresh-${email}`,
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
    account_id: accountId,
  });
  db.saveMicrosoftCalendars([{ id: `ms-${email}`, summary: "Calendar", is_primary: true }], email);
}

// Everything the calendar UI, reminders, the assistant and autocomplete read.
function visibleCalendarData(db) {
  return {
    googleAccounts: db.getGoogleAccounts().map((row) => row.email),
    microsoftAccounts: db.getMicrosoftAccounts().map((row) => row.email),
    googleToken: Boolean(db.getGoogleTokensByEmail(ALICE)),
    anyGoogleToken: Boolean(db.getGoogleTokens()),
    microsoftToken: Boolean(db.getMicrosoftTokensByEmail(ALICE_MS)),
    googleCalendars: db.getGoogleCalendars().map((row) => row.id),
    selectedGoogleCalendars: db.getSelectedCalendars().map((row) => row.id),
    selectedMicrosoftCalendars: db.getSelectedMicrosoftCalendars().map((row) => row.id),
    upcoming: db
      .getUpcomingEvents(1440)
      .map((event) => event.summary)
      .sort(),
    linkable: db
      .getLinkableCalendarEvents()
      .map((event) => event.summary)
      .sort(),
    inRange: db
      .getCalendarEventsInRange(inMinutes(0), inMinutes(120), ["google", "microsoft", "apple"])
      .map((event) => event.summary)
      .sort(),
    byId: db.getCalendarEventById("termination")?.summary ?? null,
    contacts: db.searchContacts("law").map((contact) => contact.email),
    lookupContacts: db
      .getContactLookupSources()
      .contacts.map((contact) => contact.email)
      .sort(),
    lookupMeetings: db.getContactLookupSources().meetings.length,
  };
}

const NOTHING = {
  googleAccounts: [],
  microsoftAccounts: [],
  googleToken: false,
  anyGoogleToken: false,
  microsoftToken: false,
  googleCalendars: [],
  selectedGoogleCalendars: [],
  selectedMicrosoftCalendars: [],
  upcoming: [],
  linkable: [],
  inRange: [],
  byId: null,
  contacts: [],
  lookupContacts: [],
  lookupMeetings: 0,
};

const ALICES = {
  googleAccounts: [ALICE],
  microsoftAccounts: [ALICE_MS],
  googleToken: true,
  anyGoogleToken: true,
  microsoftToken: true,
  googleCalendars: [ALICE],
  selectedGoogleCalendars: [ALICE],
  selectedMicrosoftCalendars: [`ms-${ALICE_MS}`],
  upcoming: ["Outlook sync", "Termination meeting: Bob"],
  linkable: ["Outlook sync", "Termination meeting: Bob"],
  inRange: ["Outlook sync", "Termination meeting: Bob"],
  byId: "Termination meeting: Bob",
  contacts: ["employment-lawyer@lawfirm.example"],
  lookupContacts: ["employment-lawyer@lawfirm.example", "partner@contoso.example"],
  lookupMeetings: 2,
};

// Account A connects Google and Microsoft calendars and syncs a meeting from each.
function seedAccountA(db) {
  db.setActiveAccountId("account-a");
  connectGoogle(db, ALICE);
  syncGoogleMeeting(
    db,
    ALICE,
    "termination",
    "Termination meeting: Bob",
    "employment-lawyer@lawfirm.example"
  );
  connectMicrosoft(db, ALICE_MS);
  db.upsertCalendarEvents([
    meeting("microsoft", `ms-${ALICE_MS}`, "outlook", "Outlook sync", ["partner@contoso.example"]),
  ]);
  db.syncCalendarContacts(
    "microsoft",
    ALICE_MS,
    [{ email: "partner@contoso.example", displayName: null }],
    []
  );
}

test("a second account sees none of the first account's calendar logins, meetings or contacts", (t) => {
  const db = openDb(t);
  if (!db) return;
  seedAccountA(db);
  assert.deepEqual(visibleCalendarData(db), ALICES);

  db.setActiveAccountId(null);
  db.setActiveAccountId("account-b");
  assert.deepEqual(visibleCalendarData(db), NOTHING);

  // Nor can it change or disconnect them by naming them.
  db.updateCalendarSelection(ALICE, false);
  db.applyPrimaryOnlyToSelection(false);
  assert.equal(db.removeGoogleAccount(ALICE).success, false);
  assert.equal(db.removeMicrosoftAccount(ALICE_MS).success, false);

  db.setActiveAccountId("account-a");
  assert.deepEqual(visibleCalendarData(db), ALICES);
  db.db.close();
});

test("signed out sees only logins connected signed out, never an account's", (t) => {
  const db = openDb(t);
  if (!db) return;
  seedAccountA(db);

  db.setActiveAccountId(null);
  assert.deepEqual(visibleCalendarData(db), NOTHING);

  connectGoogle(db, "guest@example.com");
  syncGoogleMeeting(db, "guest@example.com", "guest-meeting", "Guest sync", "friend@example.org");
  assert.deepEqual(
    db.getGoogleAccounts().map((row) => row.email),
    ["guest@example.com"]
  );
  assert.deepEqual(
    db.getUpcomingEvents(1440).map((event) => event.summary),
    ["Guest sync"]
  );
  assert.deepEqual(
    db.searchContacts("").map((contact) => contact.email),
    ["friend@example.org"]
  );

  // Another account has used this device, so the guest's login stays with
  // the signed-out view rather than joining whoever signs in.
  db.setActiveAccountId("account-b");
  assert.equal(db.claimSignedOutCalendarLogins(), 0);
  assert.deepEqual(db.getGoogleAccounts(), []);
  assert.deepEqual(db.getUpcomingEvents(1440), []);
  db.db.close();
});

test("on a device nobody else used, a login connected signed out joins the account that signs in", (t) => {
  const db = openDb(t);
  if (!db) return;
  connectGoogle(db, ALICE);
  syncGoogleMeeting(db, ALICE, "termination", "Termination meeting: Bob", "lawyer@example.org");

  db.setActiveAccountId("account-a");
  assert.equal(db.claimSignedOutCalendarLogins(), 1);
  assert.deepEqual(
    db.getGoogleAccounts().map((row) => row.email),
    [ALICE]
  );

  db.setActiveAccountId(null);
  assert.deepEqual(db.getGoogleAccounts(), []);
  db.setActiveAccountId("account-b");
  assert.deepEqual(db.getGoogleAccounts(), []);
  db.db.close();
});

test("an Apple Calendar event stays device-wide, and an out-of-scope Google copy doesn't hide it", (t) => {
  const db = openDb(t);
  if (!db) return;
  seedAccountA(db);
  db.db.prepare("INSERT INTO apple_calendars (id, title) VALUES (?, ?)").run("apple-cal", "Home");
  db.upsertCalendarEvents([
    { ...meeting("apple", "apple-cal", "apple-copy", "Termination meeting: Bob", []) },
  ]);

  db.setActiveAccountId("account-b");
  const upcoming = db.getUpcomingEvents(1440);
  assert.deepEqual(
    upcoming.map((event) => [event.provider, event.summary]),
    [["apple", "Termination meeting: Bob"]]
  );

  db.setActiveAccountId("account-a");
  assert.deepEqual(
    db
      .getUpcomingEvents(1440)
      .map((event) => event.provider)
      .sort(),
    ["google", "microsoft"]
  );
  db.db.close();
});

test("connecting an address another account connected moves the login, and a refresh keeps its owner", (t) => {
  const db = openDb(t);
  if (!db) return;
  db.setActiveAccountId("account-a");
  connectGoogle(db, ALICE);

  db.updateGoogleTokens(db.getGoogleTokensByEmail(ALICE).id, {
    access_token: "refreshed",
    refresh_token: "refresh",
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
  });
  db.setActiveAccountId("account-b");
  assert.deepEqual(db.getGoogleAccounts(), []);

  connectGoogle(db, ALICE);
  assert.deepEqual(
    db.getGoogleAccounts().map((row) => row.email),
    [ALICE]
  );
  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getGoogleAccounts(), []);

  // A refresh of a login disconnected while it ran doesn't bring it back.
  db.setActiveAccountId("account-b");
  const loginId = db.getGoogleTokensByEmail(ALICE).id;
  db.removeGoogleAccount(ALICE);
  db.updateGoogleTokens(loginId, {
    access_token: "late",
    refresh_token: "refresh",
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
  });
  assert.deepEqual(db.getAllGoogleTokens(), []);
  db.db.close();
});

for (const [provider, OAuth] of [
  ["Google", require("../../src/helpers/googleCalendarOAuth")],
  ["Microsoft", require("../../src/helpers/microsoftCalendarOAuth")],
]) {
  test(`${provider} refreshes belong to the original login even across switches and reconnects`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    t.after(() => db.db.close());
    const oauth = new OAuth(db);
    const read = () => db[`get${provider}TokensByEmail`](ALICE);
    const connect = (owner) => {
      db.setActiveAccountId(owner);
      db[`save${provider}Tokens`]({
        [`${provider.toLowerCase()}_email`]: ALICE,
        account_id: owner,
        scope: "calendar",
        access_token: "expired",
        refresh_token: owner,
        expires_at: 0,
      });
    };

    // A switch alone must retain the rotation for the original login.
    connect("account-a");
    oauth.refreshAccessToken = async () => ({ access_token: "renewed", expires_in: 60 });
    const first = oauth.getValidAccessToken(ALICE);
    db.setActiveAccountId("account-b");
    await first;
    assert.equal(read(), null);
    db.setActiveAccountId("account-a");
    assert.equal(read().access_token, "renewed");

    // B reconnects and refreshes the same address before A's next refresh finishes.
    const pending = Promise.withResolvers();
    oauth.refreshAccessToken = (refreshToken) =>
      refreshToken === "account-a"
        ? pending.promise
        : Promise.resolve({ access_token: "fresh-b", expires_in: 3600 });
    const stale = oauth.getValidAccessToken(ALICE);
    connect("account-b");
    const fresh = oauth.getValidAccessToken(ALICE);
    pending.resolve({ access_token: "stale-a", refresh_token: "rotated-a", expires_in: 3600 });
    await Promise.all([
      assert.rejects(stale, /login changed during refresh/),
      fresh.then((accessToken) => assert.equal(accessToken, "fresh-b")),
    ]);
    assert.equal(read().access_token, "fresh-b");
    assert.equal(read().refresh_token, "account-b");
  });
}

test("an Outlook address only transfers cached data to the same Microsoft identity", (t) => {
  const db = openDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  seedAccountA(db);
  const tokens = db.getMicrosoftTokensByEmail(ALICE_MS);
  const identity = { tenant_id: "work", object_id: "employee" };
  const login = { ...tokens, ...identity };
  // A token rotation can fill in identity claims on a pre-upgrade login.
  assert.equal(db.updateMicrosoftTokens(tokens.id, login).success, true);
  db.saveMicrosoftOwnAddresses(ALICE_MS, ["alias@example.org"]);
  db.setActiveAccountId("account-b");
  const reconnect = (claims) =>
    db.saveMicrosoftTokens({ ...login, account_id: "account-b", ...claims });
  for (const conflict of [{ tenant_id: "personal" }, { object_id: "other" }, { tenant_id: null }]) {
    assert.equal(reconnect(conflict).error, "microsoft_identity_conflict");
    assert.deepEqual(db.getMicrosoftAccounts(), []);
    assert.deepEqual(db.getUpcomingEvents(60), []);
    assert.deepEqual(db.searchContacts("partner"), []);
  }
  db.setActiveAccountId("account-a");
  assert.equal(db.getMicrosoftTokensByEmail(ALICE_MS).id, tokens.id);
  assert.equal(db.getCalendarEventById("outlook").summary, "Outlook sync");
  assert.equal(
    db.updateMicrosoftTokens(tokens.id, { ...login, object_id: "other" }).success,
    false
  );
  db.setActiveAccountId("account-b");
  assert.equal(reconnect(identity).success, true);
  assert.notEqual(db.getMicrosoftTokensByEmail(ALICE_MS).id, tokens.id);
  assert.equal(db.getCalendarEventById("outlook").summary, "Outlook sync");
  assert.deepEqual(db.getMicrosoftOwnAddresses(ALICE_MS), ["alias@example.org"]);
  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getMicrosoftAccounts(), []);
});

test("a legacy Outlook reconnect rebuilds its cache but keeps the meetings notes link to", async (t) => {
  let db = openDb(t);
  if (!db) return;
  seedAccountA(db);
  const note = db.saveNote("Outlook sync", "Notes", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "outlook" });
  db.saveMicrosoftCalendars([{ id: "other", summary: "Other" }], ALICE_MS);
  db.upsertCalendarEvents([meeting("microsoft", "other", "unlinked", "Unlinked", [])], ALICE_MS);
  db.saveMicrosoftOwnAddresses(ALICE_MS, ["old-alias@example.org"]);
  const tokens = db.getMicrosoftTokensByEmail(ALICE_MS);
  db.updateMicrosoftTokens(tokens.id, { ...tokens, tenant_id: "work" });
  db.db.exec("ALTER TABLE microsoft_calendar_tokens DROP COLUMN object_id");
  db.db.close();
  db = openDb(t, { fresh: false });
  db.setActiveAccountId("account-a");
  assert.equal(db.getMicrosoftTokensByEmail(ALICE_MS).object_id, null);
  assert.equal(db.getCalendarEventById("outlook").summary, "Outlook sync");
  const MicrosoftCalendarManager = require("../../src/helpers/microsoftCalendarManager");
  const manager = new MicrosoftCalendarManager(db, { scheduleNextMeeting() {} });
  t.after(() => {
    manager.stop();
    db.db.close();
  });
  manager.accountChanged();
  const pending = Promise.withResolvers();
  manager._apiGet = () => pending.promise;
  const stale = manager.fetchCalendars();
  manager.oauth.startOAuthFlow = async () => {
    db.saveMicrosoftTokens({ ...tokens, tenant_id: "work", object_id: "employee" });
    return { success: true, email: ALICE_MS };
  };
  manager._apiGet = async () => ({ value: [] });
  await manager.startOAuth();
  pending.resolve({ value: [{ id: "old", name: "Old calendar" }] });
  await assert.rejects(stale, { name: "AbortError" });
  // Only the calendar holding the linked meeting stays, kept for the note:
  // not primary, with no cursor, and neither synced nor listed.
  assert.deepEqual(
    db.db
      .prepare("SELECT id, sync_token, is_primary, kept_for_notes FROM microsoft_calendars")
      .all()
      .map((row) => ({ ...row })),
    [{ id: `ms-${ALICE_MS}`, sync_token: null, is_primary: 0, kept_for_notes: 1 }]
  );
  assert.deepEqual(db.getSelectedMicrosoftCalendars(), []);
  assert.deepEqual(db.getMicrosoftOwnAddresses(ALICE_MS), []);
  assert.deepEqual(db.searchContacts("partner"), []);
  assert.equal(db.getNote(note.id).calendar_event_id, "outlook");
  assert.equal(db.getCalendarEventById("outlook").summary, "Outlook sync");
  assert.equal(db.getCalendarEventById("unlinked"), null);
  db.upsertCalendarEvents(
    [meeting("microsoft", `ms-${ALICE_MS}`, "outlook", "Restored", [])],
    ALICE_MS
  );
  assert.equal(db.getCalendarEventById(db.getNote(note.id).calendar_event_id).summary, "Restored");
});

test("a calendar kept for notes isn't synced, listed or read for contacts until listed again", (t) => {
  const db = openDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  db.setActiveAccountId("account-a");
  connectMicrosoft(db, ALICE_MS);
  db.upsertCalendarEvents(
    [
      meeting("microsoft", `ms-${ALICE_MS}`, "outlook", "Outlook sync", [
        "partner@contoso.example",
      ]),
    ],
    ALICE_MS
  );
  db.syncCalendarContacts(
    "microsoft",
    ALICE_MS,
    [{ email: "partner@contoso.example", displayName: null }],
    []
  );
  const note = db.saveNote("Outlook sync", "Notes", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "outlook" });
  db.db.exec("UPDATE microsoft_calendar_tokens SET object_id = NULL");
  // The address now belongs to another identity, which lists no calendars yet.
  db.saveMicrosoftTokens({
    microsoft_email: ALICE_MS,
    access_token: "new",
    refresh_token: "new",
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
    tenant_id: "work",
    object_id: "someone-else",
    account_id: "account-a",
  });
  assert.equal(db.getCalendarEventById("outlook").summary, "Outlook sync");
  assert.deepEqual(db.getSelectedMicrosoftCalendars(), []);
  assert.deepEqual(db.getUpcomingEvents(1440), []);
  assert.deepEqual(db.getActiveEvents(), []);
  assert.deepEqual(db.getLinkableCalendarEvents(), []);
  assert.equal(db.getContactLookupSources().meetings.length, 0);
  // Pruning deselected calendars never takes the kept meeting.
  db.applyMicrosoftPrimaryOnlyToSelection(true);
  db.removeEventsFromDeselectedCalendars("microsoft");
  assert.equal(db.getCalendarEventById("outlook").summary, "Outlook sync");

  // The provider lists it again: it syncs and shows like any other.
  db.saveMicrosoftCalendars(
    [{ id: `ms-${ALICE_MS}`, summary: "Calendar", is_primary: true }],
    ALICE_MS
  );
  assert.deepEqual(
    db.getSelectedMicrosoftCalendars().map((row) => [row.id, row.is_primary]),
    [[`ms-${ALICE_MS}`, 1]]
  );
  assert.deepEqual(
    db.getUpcomingEvents(1440).map((row) => row.summary),
    ["Outlook sync"]
  );
});

test("a legacy Outlook reconnect keeps only meetings the reconnecting account's notes link to", (t) => {
  const db = openDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  db.setActiveAccountId("account-a");
  connectMicrosoft(db, ALICE_MS);
  db.upsertCalendarEvents(
    [
      meeting("microsoft", `ms-${ALICE_MS}`, "a-meeting", "A's meeting", []),
      meeting("microsoft", `ms-${ALICE_MS}`, "b-meeting", "B's meeting", []),
    ],
    ALICE_MS
  );
  const aNote = db.saveNote("A", "Notes", "meeting").note;
  db.updateNote(aNote.id, { calendar_event_id: "a-meeting" });
  db.setActiveAccountId("account-b");
  const bNote = db.saveNote("B", "Notes", "meeting").note;
  db.updateNote(bNote.id, { calendar_event_id: "b-meeting" });
  db.db.exec("UPDATE microsoft_calendar_tokens SET object_id = NULL");
  // B connects the address A synced with.
  db.saveMicrosoftTokens({
    microsoft_email: ALICE_MS,
    access_token: "b",
    refresh_token: "b",
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
    tenant_id: "work",
    object_id: "employee",
    account_id: "account-b",
  });
  assert.equal(db.getCalendarEventById("a-meeting"), null);
  assert.equal(db.getCalendarEventById("b-meeting").summary, "B's meeting");
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE id = 'a-meeting'").get().n,
    0
  );
});

test("revoking a login's grant forgets that login, but never a reconnect made since", (t) => {
  const db = openDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  db.setActiveAccountId("deleted");
  connectGoogle(db, ALICE);
  syncGoogleMeeting(db, ALICE, "termination", "Termination meeting: Bob", "lawyer@law.example");
  const bob = "bob@example.org";
  connectGoogle(db, bob);
  const revoked = db.getAllGoogleTokens();
  // Bob reconnects while the revoke runs: a fresh row with a fresh grant.
  connectGoogle(db, bob);
  db.setActiveAccountId("next");
  assert.deepEqual(db.forgetRevokedGoogleLogins(revoked), [ALICE]);
  assert.deepEqual(
    db.getAllGoogleTokens().map((login) => login.google_email),
    [bob]
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE account_email = ?").get(ALICE).n,
    0
  );
});

test("deleting an account removes its calendar logins and what they synced", (t) => {
  const db = openDb(t);
  if (!db) return;
  seedAccountA(db);
  db.setActiveAccountId("account-b");
  connectGoogle(db, "bob@example.com");

  db.setActiveAccountId("account-a");
  db.deleteAccountData("account-a");
  assert.deepEqual(
    db.getAllGoogleTokens().map((row) => row.google_email),
    ["bob@example.com"]
  );
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE provider != 'apple'").get().n,
    0
  );
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM microsoft_calendar_tokens").get().n, 0);
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM contacts WHERE email LIKE '%lawfirm%'").get().n,
    0
  );
  db.db.close();
});

// A database from before logins recorded their account: the columns and the
// user_version 7 step are gone, and device_accounts holds `accounts`.
function reopenAsLegacy(t, accounts) {
  const db = openDb(t);
  if (!db) return null;
  db.setActiveAccountId(null);
  connectGoogle(db, ALICE);
  syncGoogleMeeting(db, ALICE, "termination", "Termination meeting: Bob", "lawyer@example.org");
  connectMicrosoft(db, ALICE_MS);
  for (const table of ["google_calendar_tokens", "microsoft_calendar_tokens"]) {
    db.db.exec(`ALTER TABLE ${table} DROP COLUMN account_id`);
    db.db.exec(`ALTER TABLE ${table} DROP COLUMN legacy_unattributed`);
  }
  db.db.exec("DELETE FROM device_accounts");
  for (const accountId of accounts) {
    db.db.prepare("INSERT INTO device_accounts (account_id) VALUES (?)").run(accountId);
  }
  db.db.pragma("user_version = 6");
  db.db.close();
  return openDb(t, { fresh: false });
}

test("legacy logins on a device with one recorded account become that account's", (t) => {
  const db = reopenAsLegacy(t, ["account-a"]);
  if (!db) return;
  assert.equal(db.db.pragma("user_version", { simple: true }), 7);

  assert.deepEqual(db.getGoogleAccounts(), []);
  db.setActiveAccountId("account-b");
  assert.deepEqual(db.getGoogleAccounts(), []);
  assert.deepEqual(db.getUpcomingEvents(1440), []);

  db.setActiveAccountId("account-a");
  assert.deepEqual(
    db.getGoogleAccounts().map((row) => row.email),
    [ALICE]
  );
  assert.deepEqual(
    db.getMicrosoftAccounts().map((row) => row.email),
    [ALICE_MS]
  );
  assert.deepEqual(
    db.getUpcomingEvents(1440).map((event) => event.summary),
    ["Termination meeting: Bob"]
  );
  db.db.close();
});

test("legacy logins on a device no account used stay with the signed-out user", (t) => {
  const db = reopenAsLegacy(t, []);
  if (!db) return;
  assert.deepEqual(
    db.getGoogleAccounts().map((row) => row.email),
    [ALICE]
  );
  db.setActiveAccountId("account-a");
  assert.equal(db.claimSignedOutCalendarLogins(), 2);
  assert.deepEqual(
    db.getGoogleAccounts().map((row) => row.email),
    [ALICE]
  );
  db.db.close();
});

test("legacy logins on a device several accounts used show to nobody until connected again", (t) => {
  const db = reopenAsLegacy(t, ["account-a", "account-b"]);
  if (!db) return;
  for (const accountId of [null, "account-a", "account-b"]) {
    db.setActiveAccountId(accountId);
    assert.equal(db.claimSignedOutCalendarLogins(), 0);
    assert.deepEqual(db.getGoogleAccounts(), [], `visible to ${accountId}`);
    assert.deepEqual(db.getMicrosoftAccounts(), [], `visible to ${accountId}`);
    assert.deepEqual(db.getUpcomingEvents(1440), [], `visible to ${accountId}`);
    assert.deepEqual(db.searchContacts("lawyer"), [], `visible to ${accountId}`);
  }

  db.setActiveAccountId("account-b");
  connectGoogle(db, ALICE);
  assert.deepEqual(
    db.getGoogleAccounts().map((row) => row.email),
    [ALICE]
  );
  assert.deepEqual(
    db.getUpcomingEvents(1440).map((event) => event.summary),
    ["Termination meeting: Bob"]
  );
  db.setActiveAccountId("account-a");
  assert.deepEqual(db.getGoogleAccounts(), []);
  db.db.close();
});

test("an account change stops syncing the previous account's logins and picks up the next one's", async (t) => {
  const db = openDb(t);
  if (!db) return;
  seedAccountA(db);
  const reminderScheduler = { scheduleNextMeeting() {}, reset() {} };
  const manager = new GoogleCalendarManager(db, null, reminderScheduler);
  const requests = [];
  manager._apiGet = async (requestPath, email) => {
    requests.push({ email, account: db.activeAccountId });
    if (requestPath.startsWith("/users/me/calendarList")) {
      return { items: [{ id: email, summary: email, primary: true }] };
    }
    return { items: [], nextSyncToken: "sync" };
  };
  t.after(() => manager.stop());

  manager.start();
  await manager.syncEvents();
  assert.equal(manager.isConnected(), true);
  assert.ok(requests.length > 0);
  assert.ok(requests.every((request) => request.email === ALICE));

  db.setActiveAccountId(null);
  db.setActiveAccountId("account-b");
  manager.accountChanged();
  requests.length = 0;
  await manager.syncEvents();
  assert.equal(manager.isConnected(), false);
  assert.deepEqual(manager.getConnectionStatus().accounts, []);
  assert.deepEqual(requests, []);
  // The previous account's token can't be fetched under this one either.
  await assert.rejects(manager.oauth.getValidAccessToken(ALICE), /No Google tokens/);

  db.setActiveAccountId("account-a");
  manager.accountChanged();
  await manager.syncEvents();
  assert.equal(manager.isConnected(), true);
  assert.ok(requests.some((request) => request.email === ALICE));
  assert.ok(requests.every((request) => request.account === "account-a"));
  db.db.close();
});

test("autocomplete offers a contact stored before sources only where nobody else could have synced it", (t) => {
  const db = openDb(t);
  if (!db) return;
  db.db
    .prepare("INSERT INTO contacts (email, display_name) VALUES (?, ?)")
    .run("old-attendee@example.org", "Old Attendee");

  assert.equal(db.searchContacts("old").length, 1, "signed out, no account ever used the device");
  db.setActiveAccountId("account-a");
  assert.equal(db.searchContacts("old").length, 1, "the device's only account");
  db.setActiveAccountId(null);
  assert.equal(db.searchContacts("old").length, 0, "signed out after an account used it");
  db.setActiveAccountId("account-b");
  assert.equal(db.searchContacts("old").length, 0, "a second account");
  db.db.close();
});

test("both invitees keep their meeting, reminder and note link after incremental sync", async (t) => {
  const db = openDb(t);
  if (!db) return;
  const CalendarReminderScheduler = require("../../src/helpers/calendarReminderScheduler");
  const scheduler = new CalendarReminderScheduler(db);
  const manager = new GoogleCalendarManager(db, null, scheduler);
  t.after(() => {
    manager.stop();
    scheduler.stop();
    db.db.close();
  });
  const delivered = [];
  scheduler.meetingDetectionEngine = {
    handleCalendarReminder: (event) => delivered.push(event.summary),
  };
  const start = inMinutes(0.75);
  manager._apiGet = async (path, email) => ({
    items: path.includes("syncToken=")
      ? []
      : [
          {
            id: "invite",
            summary: email,
            start: { dateTime: start },
            end: { dateTime: inMinutes(45) },
            attendees: [{ email: "guest@example.org" }],
          },
        ],
    nextSyncToken: email,
  });

  const bob = "bob@example.org";
  for (const email of [ALICE, bob]) {
    db.setActiveAccountId(email);
    connectGoogle(db, email);
    await manager.syncEvents();
  }
  db.setActiveAccountId(ALICE);
  await manager.syncEvents();
  assert.deepEqual(delivered, [ALICE, bob]);
  assert.deepEqual(
    db.getUpcomingEvents(60).map((event) => event.summary),
    [ALICE]
  );
  assert.equal(db.getCalendarEventById("invite").summary, ALICE);

  db.setActiveAccountId(bob);
  manager._apiGet = async () => ({ items: [{ id: "invite", status: "cancelled" }] });
  await manager.syncEvents();
  assert.equal(db.getCalendarEventById("invite"), null);
  db.setActiveAccountId(ALICE);
  assert.equal(db.getCalendarEventById("invite").summary, ALICE);
});

test("subscribing to another login's primary calendar shares neither cache nor cursor", async (t) => {
  const db = openDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  const bob = "bob@example.org";
  const manager = new GoogleCalendarManager(db, null, { scheduleNextMeeting() {} });
  manager._apiGet = async (path, email) => {
    if (path.includes("calendarList")) {
      return {
        items: [
          {
            id: ALICE,
            summary: ALICE,
            primary: email === ALICE,
            backgroundColor: email === ALICE ? "#111111" : "#222222",
          },
        ],
      };
    }
    return {
      items: path.includes("syncToken=")
        ? []
        : [
            {
              id: "invite",
              summary: email === ALICE ? "Planning" : "Busy",
              start: { dateTime: inMinutes(30) },
              end: { dateTime: inMinutes(60) },
            },
          ],
      nextSyncToken: email,
    };
  };
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  await manager.fetchCalendars(ALICE);
  await manager.syncEvents();
  const note = db.saveNote("Planning", "Notes", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "invite" });
  db.setActiveAccountId("b");
  connectGoogle(db, bob);
  await manager.fetchCalendars(bob);
  manager.primaryOnly = false;
  await manager.fetchCalendars(bob);
  const shared = db.getSelectedCalendars().find((row) => row.id === ALICE);
  assert.equal(shared.sync_token, null);
  assert.equal(db.getCalendarEventById("invite"), null);
  await manager._syncCalendar(shared);
  assert.equal(db.getCalendarEventById("invite").summary, "Busy");
  assert.equal(db.getLinkableCalendarEvents()[0].calendar_color, "#222222");

  manager.primaryOnly = true;
  await manager.fetchCalendars(bob);
  manager.primaryOnly = false;
  await manager.fetchCalendars(bob);
  const reselected = db.getSelectedCalendars().find((row) => row.id === ALICE);
  assert.equal(reselected.sync_token, null);
  await manager._syncCalendar(reselected);
  db.removeStaleCalendarEvents("google", ALICE, [], bob);
  assert.equal(db.getCalendarEventById("invite"), null);
  await manager._syncCalendar(shared);
  db.deleteAccountData("b");
  db.setActiveAccountId("a");
  assert.equal(db.getSelectedCalendars()[0].sync_token, ALICE);
  await manager.syncEvents();
  assert.equal(db.getCalendarEventById("invite").summary, "Planning");
  assert.equal(db.getLinkableCalendarEvents()[0].calendar_color, "#111111");
});

test("multiple visible logins return one copy per invitation and disconnect independently", (t) => {
  const db = openDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  const bob = "bob@example.org";
  for (const email of [ALICE, bob]) {
    connectGoogle(db, email);
    db.saveGoogleCalendars([{ id: ALICE, summary: "Shared" }], email);
    db.upsertCalendarEvents([meeting("google", ALICE, "invite", email, [])], email);
  }
  assert.deepEqual(
    db.getUpcomingEvents(60).map((event) => event.summary),
    [ALICE]
  );
  assert.equal(db.getCalendarEventById("invite").summary, ALICE);
  db.removeGoogleAccount(ALICE);
  assert.equal(db.getCalendarEventById("invite").summary, bob);
});

function reopenSingleCopyCache(t, db) {
  for (const table of ["google_calendars", "microsoft_calendars", "calendar_events"]) {
    db.db.exec(`CREATE TABLE old_rows AS SELECT * FROM ${table};
      DROP TABLE ${table};
      ALTER TABLE old_rows RENAME TO ${table};
      CREATE UNIQUE INDEX old_${table}_key ON ${table}(id)`);
  }
  db.db.exec("ALTER TABLE calendar_events DROP COLUMN account_email");
  db.db.close();
  return openDb(t, { fresh: false });
}

test("legacy team meetings need a matching login even if a note keeps an old copy", (t) => {
  let db = openDb(t);
  if (!db) return;
  const team = "team@group.calendar.google.com";
  const bob = "bob+work@example.org";
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  const archived = db.saveNote("History", "Keep historical link", "meeting").note;
  db.updateNote(archived.id, { calendar_event_id: "historic" });
  db.setActiveAccountId("b");
  connectGoogle(db, bob);
  // B fetched the calendar list last. Some details still came from A's sync.
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], bob);
  const linked = (id, email, calendar = team) => ({
    ...meeting("google", calendar, id, id, [email]),
    web_link: `https://calendar.google.com/calendar/event?authuser=${encodeURIComponent(email)}`,
  });
  db.upsertCalendarEvents(
    [
      linked("A detail", ALICE),
      { ...linked("historic", ALICE), start_time: inMinutes(-12000), end_time: inMinutes(-11970) },
      linked("disconnected", "unknown@example.org"),
      linked("B detail", bob),
      linked("wrong primary", ALICE, bob),
      meeting("google", team, "unknown", "Unattributed details", [ALICE]),
    ],
    bob
  );
  const note = db.saveNote("Meeting", "Keep", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "A detail" });

  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  db.setActiveAccountId("b");
  assert.deepEqual(
    db.getUpcomingEvents(60).map((row) => row.summary),
    ["B detail"]
  );
  assert.deepEqual(
    db.getLinkableCalendarEvents().map((row) => row.summary),
    ["B detail"]
  );
  const id = db.getNote(note.id).calendar_event_id;
  assert.equal(id, "A detail");
  assert.equal(db.getCalendarEventById(id), null);
  db.removeStaleCalendarEvents("google", team, [], bob);
  assert.equal(db.getCalendarEventById(id), null);
  db.upsertCalendarEvents([meeting("google", team, id, "Busy", [])], bob);
  assert.equal(db.getCalendarEventById(id).summary, "Busy");
  db.setActiveAccountId("a");
  const historicId = db.getNote(archived.id).calendar_event_id;
  assert.equal(db.getCalendarEventById(historicId), null, "A has no team calendar yet");
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.removeStaleCalendarEvents("google", team, [], ALICE);
  assert.equal(db.getCalendarEventById(historicId).summary, "historic");
  assert.equal(db.getCalendarEventById("disconnected"), null);
  db.setActiveAccountId("b");
  assert.equal(db.getCalendarEventById(historicId), null);
});

test("upgrading keeps an old secondary-calendar meeting without a link when nothing can be mixed up", (t) => {
  const team = "team@group.calendar.google.com";
  const bob = "bob+work@example.org";
  const old = (id) => ({
    ...meeting("google", team, id, id, [ALICE]),
    start_time: inMinutes(-20000),
    end_time: inMinutes(-19970),
  });
  const link = (db, id) => {
    const note = db.saveNote(id, "Keep", "meeting").note;
    db.updateNote(note.id, { calendar_event_id: id });
  };

  // One Google login: every copy is its own, linked or not.
  let db = openDb(t);
  if (!db) return;
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.upsertCalendarEvents([old("linked standup"), old("other standup")], ALICE);
  link(db, "linked standup");
  db = reopenSingleCopyCache(t, db);
  db.setActiveAccountId("a");
  assert.equal(db.getCalendarEventById("linked standup").summary, "linked standup");
  assert.equal(db.getCalendarEventById("other standup").summary, "other standup");
  db.db.close();

  // Several logins: only a copy a note links to falls back to the lister,
  // since no later sync can bring it back past the window.
  db = openDb(t);
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  connectGoogle(db, bob);
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.upsertCalendarEvents([old("linked review"), old("unlinked review")], ALICE);
  link(db, "linked review");
  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  db.setActiveAccountId("a");
  assert.equal(db.getCalendarEventById("linked review").summary, "linked review");
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE id = 'unlinked review'").get().n,
    0
  );
});

test("upgrading gives an unlinked old shared-calendar meeting to no other account's login", (t) => {
  const team = "team@group.calendar.google.com";
  const bob = "bob+work@example.org";
  const old = (id) => ({
    ...meeting("google", team, id, `${id} by alice`, ["guest@example.org"]),
    start_time: inMinutes(-20000),
    end_time: inMinutes(-19970),
  });
  let db = openDb(t);
  if (!db) return;
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  // Alice fetched these before the window moved on, so they carry no link.
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.upsertCalendarEvents([old("mine"), old("colleague's"), old("trashed")], ALICE);
  const mine = db.saveNote("Mine", "Keep", "meeting").note;
  db.updateNote(mine.id, { calendar_event_id: "mine" });
  // A colleague's teamspace note syncs here and links the same Google event.
  const teamSpace = db.db
    .prepare(
      "INSERT INTO spaces (client_space_id, kind, name, sort_order, workspace_id) VALUES ('team', 'team', 'Team', 99, 'ws')"
    )
    .run().lastInsertRowid;
  db.db.prepare("INSERT INTO space_accounts (space_id, account_id) VALUES (?, 'b')").run(teamSpace);
  db.db
    .prepare(
      "INSERT INTO notes (title, space_id, account_id, calendar_event_id) VALUES ('Colleague', ?, 'b', ?)"
    )
    .run(teamSpace, "colleague's");
  db.setActiveAccountId("b");
  connectGoogle(db, bob);
  // B's login listed the shared calendar last; the table keeps one row.
  db.db.prepare("UPDATE google_calendars SET account_email = ? WHERE id = ?").run(bob, team);
  db.setActiveAccountId("a");
  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  const stored = db.db
    .prepare("SELECT id, account_email FROM calendar_events WHERE calendar_id = ?")
    .all(team)
    .map((row) => ({ ...row }));
  assert.deepEqual(stored, [], "no copy of alice's details lands under bob");
  db.setActiveAccountId("b");
  assert.deepEqual(db.getLinkableCalendarEvents(), []);
  assert.equal(db.getCalendarEventById("mine"), null);
});

test("upgrading falls back to the lister only for its own account's live personal notes", (t) => {
  const team = "team@group.calendar.google.com";
  const bob = "bob+work@example.org";
  const old = (id) => ({
    ...meeting("google", team, id, id, []),
    start_time: inMinutes(-20000),
    end_time: inMinutes(-19970),
  });
  let db = openDb(t);
  if (!db) return;
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  connectGoogle(db, bob);
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.upsertCalendarEvents([old("kept"), old("trashed")], ALICE);
  for (const id of ["kept", "trashed"]) {
    const note = db.saveNote(id, "Keep", "meeting").note;
    db.updateNote(note.id, { calendar_event_id: id });
    // In the trash: a synced note's delete keeps the row until the cloud confirms.
    if (id === "trashed") {
      db.db.prepare("UPDATE notes SET deleted_at = datetime('now') WHERE id = ?").run(note.id);
    }
  }
  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  const stored = db.db
    .prepare("SELECT id, account_email FROM calendar_events WHERE calendar_id = ? ORDER BY id")
    .all(team)
    .map((row) => ({ ...row }));
  assert.deepEqual(stored, [{ id: "kept", account_email: ALICE }]);
});

test("upgrading a cache whose logins predate attribution reads their owner after it", (t) => {
  const team = "team@group.calendar.google.com";
  const bob = "bob+work@example.org";
  let db = openDb(t);
  if (!db) return;
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  connectGoogle(db, bob);
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.upsertCalendarEvents(
    [{ ...meeting("google", team, "old", "old", []), end_time: inMinutes(-19970) }],
    ALICE
  );
  const note = db.saveNote("old", "Keep", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "old" });
  // As stored before logins recorded their account; "a" is the only one recorded.
  db.db.exec(
    "UPDATE google_calendar_tokens SET account_id = NULL, legacy_unattributed = 1; PRAGMA user_version = 6"
  );
  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  db.setActiveAccountId("a");
  assert.equal(db.getCalendarEventById("old").summary, "old");
});

test("upgrading with one Google login keeps a linked meeting whose calendar names no login", (t) => {
  const old = (calendar, id) => ({
    ...meeting("google", calendar, id, id, []),
    start_time: inMinutes(-20000),
    end_time: inMinutes(-19970),
  });
  let db = openDb(t);
  if (!db) return;
  db.setActiveAccountId("a");
  connectGoogle(db, ALICE);
  db.saveGoogleCalendars([{ id: "unnamed", summary: "Unnamed" }], ALICE);
  db.upsertCalendarEvents(
    [
      old("gone", "linked gone"),
      old("gone", "unlinked gone"),
      old("unnamed", "linked unnamed"),
      old("unnamed", "unlinked unnamed"),
    ],
    ALICE
  );
  for (const id of ["linked gone", "linked unnamed"]) {
    const note = db.saveNote(id, "Keep", "meeting").note;
    db.updateNote(note.id, { calendar_event_id: id });
  }
  db.db.exec("DELETE FROM google_calendars WHERE id = 'gone'");
  db.db.exec("UPDATE google_calendars SET account_email = '' WHERE id = 'unnamed'");
  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  const stored = db.db
    .prepare("SELECT id, account_email FROM calendar_events ORDER BY id")
    .all()
    .map((row) => ({ ...row }));
  assert.deepEqual(stored, [
    { id: "linked gone", account_email: ALICE },
    { id: "linked unnamed", account_email: ALICE },
  ]);
});

test("upgrading the single-copy cache preserves public IDs and invalidates old cursors once", (t) => {
  let db = openDb(t);
  if (!db) return;
  connectGoogle(db, ALICE);
  syncGoogleMeeting(db, ALICE, "invite", "Planning", "guest@example.org");
  const note = db.saveNote("Planning", "Keep", "meeting").note;
  db.updateNote(note.id, { calendar_event_id: "invite" });
  db.updateCalendarSyncToken(ALICE, "old", Date.now() + 60000);
  const bob = "bob@example.org";
  connectGoogle(db, bob);
  syncGoogleMeeting(db, bob, "ambiguous", "Private planning", "guest@example.org");
  db.db
    .prepare("UPDATE google_calendars SET account_email = ?, is_primary = 0 WHERE id = ?")
    .run(ALICE, bob);
  db = reopenSingleCopyCache(t, db);
  assert.equal(db.getCalendarEventById(db.getNote(note.id).calendar_event_id).summary, "Planning");
  assert.equal(db.getCalendarEventById("ambiguous"), null);
  db.upsertCalendarEvents([meeting("google", bob, "ambiguous", "Busy", [])], ALICE);
  assert.equal(db.getCalendarEventById("ambiguous").summary, "Busy");
  assert.equal(db.getSelectedCalendars()[0].sync_token, null);
  db.updateCalendarSyncToken(ALICE, "fresh", Date.now() + 60000);
  db.db.close();
  db = openDb(t, { fresh: false });
  assert.equal(db.getSelectedCalendars().find((row) => row.id === ALICE).sync_token, "fresh");
  db.db.close();
});

test("Outlook delta cursors, occurrence backfills and removals use the exact login", (t) => {
  const db = openDb(t);
  if (!db) return;
  t.after(() => db.db.close());
  const bob = "bob@contoso.example";
  for (const email of [ALICE_MS, bob]) {
    connectMicrosoft(db, email);
    db.saveMicrosoftCalendars([{ id: "work", summary: email }], email);
    db.upsertCalendarEvents([meeting("microsoft", "work", "occurrence", email, [])], email);
    db.updateMicrosoftCalendarSyncToken("work", email, Date.now() + 60000, email);
  }
  const calendars = db.getSelectedMicrosoftCalendars().filter((cal) => cal.id === "work");
  assert.equal(calendars.length, 2);
  for (const calendar of calendars) {
    assert.equal(calendar.sync_token, calendar.account_email);
    const cached = db.getCalendarEventById("occurrence", { provider: "microsoft", ...calendar });
    assert.equal(cached.summary, calendar.account_email);
  }
  db.removeCalendarEvents(["occurrence"], "microsoft", "work", ALICE_MS);
  db.removeMicrosoftAccount(ALICE_MS);
  assert.equal(db.getCalendarEventById("occurrence").summary, bob);
});

for (const provider of ["google", "microsoft"]) {
  function managerFor(t, db) {
    const scheduler = { scheduleNextMeeting() {}, reset() {} };
    const MicrosoftCalendarManager = require("../../src/helpers/microsoftCalendarManager");
    const manager =
      provider === "google"
        ? new GoogleCalendarManager(db, null, scheduler)
        : new MicrosoftCalendarManager(db, scheduler);
    t.after(() => {
      manager.stop();
      db.db.close();
    });
    return manager;
  }

  test(`${provider} a connect an account switch interrupts isn't reported to the next account`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    const manager = managerFor(t, db);
    const connect = provider === "google" ? connectGoogle : connectMicrosoft;
    db.setActiveAccountId("account-a");
    manager.accountChanged();
    const listing = Promise.withResolvers();
    manager._apiGet = () => listing.promise;
    manager.oauth.startOAuthFlow = async () => {
      connect(db, ALICE, "account-a");
      return { success: true, email: ALICE };
    };
    const adding = manager.startOAuth();
    // B signs in while A's new login fetches its calendars.
    await new Promise((resolve) => setImmediate(resolve));
    db.setActiveAccountId("account-b");
    manager.accountChanged();
    listing.resolve({ items: [], value: [] });
    assert.deepEqual(await adding, { success: false, error: "oauth_cancelled" });
    db.setActiveAccountId("account-a");
    const tokens =
      provider === "google"
        ? db.getGoogleTokensByEmail(ALICE)
        : db.getMicrosoftTokensByEmail(ALICE);
    assert.equal(tokens.account_id, "account-a", "the login stays with A");
  });

  test(`${provider} a connect a policy stop interrupts still reports the login it kept`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    const manager = managerFor(t, db);
    const connect = provider === "google" ? connectGoogle : connectMicrosoft;
    db.setActiveAccountId("account-a");
    manager.accountChanged();
    const listing = Promise.withResolvers();
    manager._apiGet = () => listing.promise;
    manager.oauth.startOAuthFlow = async () => {
      connect(db, ALICE, "account-a");
      return { success: true, email: ALICE };
    };
    const adding = manager.startOAuth();
    await new Promise((resolve) => setImmediate(resolve));
    manager.stop();
    listing.resolve({ items: [], value: [] });
    assert.equal((await adding).email, ALICE);
  });

  test(`${provider} a note keeps a missing meeting's details without a reminder`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    const manager = managerFor(t, db);
    const google = provider === "google";
    (google ? connectGoogle : connectMicrosoft)(db, ALICE);
    const id = google ? ALICE : `ms-${ALICE}`;
    const event = meeting(provider, id, "linked", "Planning", [ALICE]);
    db.upsertCalendarEvents([{ ...event, attendees_omitted: true }], ALICE);
    const { note } = db.saveNote("Agenda", "Body", "meeting");
    db.updateNote(note.id, { calendar_event_id: event.id });
    manager._apiGet = async () => ({ items: [], value: [] });
    await manager.syncEvents();
    assert.deepEqual(db.getUpcomingEvents(60), []);
    assert.equal(
      db.getCalendarEventById(db.getNote(note.id).calendar_event_id).summary,
      "Planning"
    );
    db.upsertCalendarEvents([event], ALICE);
    assert.equal(db.getUpcomingEvents(60)[0].id, event.id);
  });

  test(`${provider} transferring a login back retains linked history outside the sync window`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    const manager = managerFor(t, db);
    const google = provider === "google";
    const save = google ? db.saveGoogleTokens : db.saveMicrosoftTokens;
    const transfer = (owner) => {
      db.setActiveAccountId(owner);
      save.call(db, {
        [`${provider}_email`]: ALICE,
        account_id: owner,
        tenant_id: "work",
        object_id: "employee",
        access_token: "access",
        refresh_token: "refresh",
        expires_at: 0,
        scope: "calendar",
      });
      manager.accountChanged();
    };
    transfer("a");
    const calendars = [{ id: ALICE, summary: "Primary", is_primary: true }];
    if (google) db.saveGoogleCalendars(calendars, ALICE);
    else db.saveMicrosoftCalendars(calendars, ALICE);
    const past = {
      ...meeting(provider, ALICE, "archive", "Quarterly", [ALICE]),
      start_time: inMinutes(-14400),
      end_time: inMinutes(-14340),
    };
    const future = meeting(provider, ALICE, "upcoming", "Planning", [ALICE]);
    db.upsertCalendarEvents([past, future, { ...past, id: "unlinked" }], ALICE);
    const notes = [past, future].map((event) => {
      const { note } = db.saveNote(event.summary, "Body", "meeting");
      db.updateNote(note.id, { calendar_event_id: event.id });
      return note.id;
    });

    manager._apiGet = async () => ({ items: [], value: [] });
    transfer("b");
    await manager.syncEvents();
    assert.deepEqual(db.getUpcomingEvents(60), []);
    assert.equal(db.getCalendarEventById("unlinked"), null);
    transfer("a");
    await manager.syncEvents();
    assert.equal(
      db.getCalendarEventById(db.getNote(notes[0]).calendar_event_id).summary,
      "Quarterly"
    );
    assert.equal(db.getCalendarEventById(db.getNote(notes[1]).calendar_event_id), null);
  });

  test(`${provider} startup preserves secondary history until settings arrive`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    const manager = managerFor(t, db);
    const google = provider === "google";
    (google ? connectGoogle : connectMicrosoft)(db, ALICE);
    const calendars = [{ id: "team", summary: "Team", is_primary: false }];
    if (google) db.saveGoogleCalendars(calendars, ALICE);
    else db.saveMicrosoftCalendars(calendars, ALICE);
    db.upsertCalendarEvents(
      [
        {
          ...meeting(provider, "team", "archive", "Quarterly", [ALICE]),
          start_time: inMinutes(-14400),
          end_time: inMinutes(-14340),
        },
      ],
      ALICE
    );
    const note = db.saveNote("Notes", "Body", "meeting").note;
    db.updateNote(note.id, { calendar_event_id: "archive" });

    manager._apiGet = async (path) => {
      if (path.includes("calendarList") || path.startsWith("/me/calendars?")) {
        const rows = ["team", "new"].map((id) => ({ id, summary: id, name: id }));
        return { items: rows, value: rows };
      }
      return { items: [], value: [] };
    };
    const selected = () =>
      (google ? db.getSelectedCalendars() : db.getSelectedMicrosoftCalendars()).map((c) => c.id);
    manager.start();
    await new Promise(setImmediate);
    assert.ok(selected().includes("team"));
    assert.ok(!selected().includes("new"));
    await manager.setPrimaryOnly(false);
    assert.ok(selected().includes("new"));
    assert.equal(
      db.getCalendarEventById(db.getNote(note.id).calendar_event_id).summary,
      "Quarterly"
    );
  });

  test(`${provider} a slow sync cannot restore a deselected meeting or cursor`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    const manager = managerFor(t, db);
    const google = provider === "google";
    (google ? connectGoogle : connectMicrosoft)(db, ALICE);
    const id = google ? ALICE : `ms-${ALICE}`;
    const calendars = [{ id, summary: "Team", is_primary: false }];
    if (google) db.saveGoogleCalendars(calendars, ALICE);
    else db.saveMicrosoftCalendars(calendars, ALICE);
    manager.primaryOnly = false;
    manager.accountChanged();
    const response = Promise.withResolvers();
    manager._apiGet = () => response.promise;
    const pending = manager.syncEvents();
    manager._apiGet = async () => ({ items: [], value: [] });
    await manager.setPrimaryOnly(true);
    const item = {
      id: "removed",
      start: { dateTime: inMinutes(20), timeZone: "UTC" },
      end: { dateTime: inMinutes(40), timeZone: "UTC" },
    };
    response.resolve({
      items: [item],
      value: [item],
      nextSyncToken: "old",
      "@odata.deltaLink": "old",
    });
    await pending;
    assert.deepEqual(db.getUpcomingEvents(60), []);
    await manager.setPrimaryOnly(false);
    const selected = google ? db.getSelectedCalendars() : db.getSelectedMicrosoftCalendars();
    assert.equal(selected[0].sync_token, null);
  });

  test(`${provider} unlink cancels only that login's snapshots during another sign-in`, async (t) => {
    const db = openDb(t);
    if (!db) return;
    const manager = managerFor(t, db);
    const bob = "bob@example.org";
    const third = "third@example.org";
    const guest = "removed@example.org";
    const connect = provider === "google" ? connectGoogle : connectMicrosoft;
    const selected = () =>
      provider === "google" ? db.getSelectedCalendars() : db.getSelectedMicrosoftCalendars();
    connect(db, ALICE);
    connect(db, bob);
    manager.accountChanged();
    const response = Promise.withResolvers();
    manager._apiGet = () => response.promise;
    const stale = manager._syncCalendar(selected().find((row) => row.account_email === bob));
    const consent = Promise.withResolvers();
    manager.oauth.startOAuthFlow = () => consent.promise;
    const adding = manager.startOAuth();
    manager.disconnect(bob);
    response.resolve({
      items: [
        {
          id: "removed",
          start: { dateTime: inMinutes(20) },
          end: { dateTime: inMinutes(40) },
          attendees: [{ email: guest }],
        },
      ],
      value: [{ id: "removed", attendees: [{ emailAddress: { address: guest } }] }],
    });
    await assert.rejects(stale, { name: "AbortError" });
    manager._apiGet = async (path, email) => {
      if (path.includes("calendarList"))
        return { items: [{ id: email, summary: email, primary: true }] };
      if (path.startsWith("/me/calendars?"))
        return { value: [{ id: email, name: email, isDefaultCalendar: true }] };
      return { items: [], value: [] };
    };
    const save = provider === "google" ? db.saveGoogleTokens : db.saveMicrosoftTokens;
    save.call(db, {
      [`${provider}_email`]: third,
      access_token: "access",
      refresh_token: "refresh",
      expires_at: 0,
      scope: "calendar",
    });
    consent.resolve({ success: true, email: third });
    assert.equal((await adding).success, true);
    assert.deepEqual(
      selected()
        .map((row) => row.account_email)
        .sort(),
      [ALICE, third]
    );
    connect(db, bob);
    assert.equal(db.getCalendarEventById("removed"), null);
    assert.deepEqual(db.searchContacts(guest), []);
  });
}
