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

  db.updateGoogleTokens(ALICE, {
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
  db.removeGoogleAccount(ALICE);
  db.updateGoogleTokens(ALICE, {
    access_token: "late",
    refresh_token: "refresh",
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
  });
  assert.deepEqual(db.getAllGoogleTokens(), []);
  db.db.close();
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
