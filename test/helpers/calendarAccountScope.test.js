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

// What a connect and its first sync store.
function connectGoogle(db, email) {
  db.saveGoogleTokens({
    google_email: email,
    access_token: `access-${email}`,
    refresh_token: `refresh-${email}`,
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
  });
  db.saveGoogleCalendars([{ id: email, summary: email, is_primary: true }], email);
}

function syncGoogleMeeting(db, email, id, summary, attendee) {
  db.upsertCalendarEvents([meeting("google", email, id, summary, [email, attendee])]);
  db.syncCalendarContacts("google", email, [{ email: attendee, displayName: null }], []);
}

function connectMicrosoft(db, email) {
  db.saveMicrosoftTokens({
    microsoft_email: email,
    access_token: `access-${email}`,
    refresh_token: `refresh-${email}`,
    expires_at: Date.now() + 3_600_000,
    scope: "calendar",
  });
  db.saveMicrosoftCalendars([{ id: `ms-${email}`, summary: "Calendar", is_primary: true }], email);
}

// Alice connects Google and Microsoft calendars and syncs a meeting from each.
function seedLogins(db) {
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

test("a legacy Outlook reconnect rebuilds its cache but keeps the meetings notes link to", async (t) => {
  let db = openDb(t);
  if (!db) return;
  seedLogins(db);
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
  });
  assert.equal(db.getCalendarEventById("outlook").summary, "Outlook sync");
  assert.deepEqual(db.getSelectedMicrosoftCalendars(), []);
  assert.deepEqual(db.getLinkableCalendarEvents(), []);
  assert.equal(db.getContactLookupSources().meetings.length, 0);
  // Primary-only never deselects it, which would prune the kept meeting.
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
    db.getLinkableCalendarEvents().map((row) => row.summary),
    ["Outlook sync"]
  );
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

test("upgrading keeps an old secondary-calendar meeting without a link only on a one-login device", (t) => {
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
  connectGoogle(db, ALICE);
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.upsertCalendarEvents([old("linked standup"), old("other standup")], ALICE);
  link(db, "linked standup");
  db = reopenSingleCopyCache(t, db);
  assert.equal(db.getCalendarEventById("linked standup").summary, "linked standup");
  assert.equal(db.getCalendarEventById("other standup").summary, "other standup");
  db.db.close();

  // Several logins: no copy falls back to the lister, not even one a note
  // links to, since the note may be another account's.
  db = openDb(t);
  connectGoogle(db, ALICE);
  connectGoogle(db, bob);
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], ALICE);
  db.upsertCalendarEvents([old("linked review"), old("unlinked review")], ALICE);
  link(db, "linked review");
  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  assert.equal(
    db.db.prepare("SELECT COUNT(*) AS n FROM calendar_events WHERE calendar_id = ?").get(team).n,
    0
  );
});

test("upgrading with one Google login drops copies whose link names a login that is gone", (t) => {
  const team = "team@group.calendar.google.com";
  const bob = "bob+work@example.org";
  const copy = (id, email) => ({
    ...meeting("google", team, id, id, []),
    start_time: inMinutes(-20000),
    end_time: inMinutes(-19970),
    web_link: email
      ? `https://calendar.google.com/calendar/event?authuser=${encodeURIComponent(email)}`
      : null,
  });
  let db = openDb(t);
  if (!db) return;
  connectGoogle(db, bob);
  db.saveGoogleCalendars([{ id: team, summary: "Team" }], bob);
  // Alice's disconnected login synced "gone"; the calendar row names Bob.
  db.upsertCalendarEvents([copy("gone", ALICE), copy("bob's", bob), copy("unlinked", null)], bob);
  db = reopenSingleCopyCache(t, db);
  t.after(() => db.db.close());
  assert.equal(db.getCalendarEventById("gone"), null);
  assert.equal(db.getCalendarEventById("bob's").summary, "bob's");
  assert.equal(db.getCalendarEventById("unlinked").summary, "unlinked");
});

test("upgrading with one Google login keeps meetings whose calendar names no login", (t) => {
  const old = (calendar, id) => ({
    ...meeting("google", calendar, id, id, []),
    start_time: inMinutes(-20000),
    end_time: inMinutes(-19970),
  });
  let db = openDb(t);
  if (!db) return;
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
  assert.deepEqual(
    stored.map((row) => row.account_email),
    [ALICE, ALICE, ALICE, ALICE]
  );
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
