const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const managerModulePath = require.resolve("../../src/helpers/microsoftCalendarManager.js");
const originalLoad = Module._load;

function loadManagerModule({ fetchImpl } = {}) {
  delete require.cache[managerModulePath];
  Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === "electron") {
      return {
        net: fetchImpl ? { fetch: fetchImpl } : {},
        BrowserWindow: { getAllWindows: () => [] },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(managerModulePath);
  } finally {
    Module._load = originalLoad;
  }
}

test("normalizeGraphDateTime converts Graph timestamps to SQLite-parseable UTC", () => {
  const { normalizeGraphDateTime } = loadManagerModule();

  assert.equal(
    normalizeGraphDateTime({ dateTime: "2026-07-20T17:00:00.0000000" }),
    "2026-07-20T17:00:00Z"
  );
  assert.equal(normalizeGraphDateTime({ dateTime: "2026-07-20T17:00:00" }), "2026-07-20T17:00:00Z");
});

test("normalizeGraphDateTime keeps only the date for all-day events", () => {
  const { normalizeGraphDateTime } = loadManagerModule();

  assert.equal(
    normalizeGraphDateTime({ dateTime: "2026-07-22T00:00:00.0000000" }, true),
    "2026-07-22"
  );
});

test("_mapEvent stores all-day events as date-only local calendar days", () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const manager = new MicrosoftCalendarManager({}, {});

  const mapped = manager._mapEvent(
    {
      id: "evt-ooo",
      subject: "Out of office",
      start: { dateTime: "2026-07-22T00:00:00.0000000" },
      end: { dateTime: "2026-07-23T00:00:00.0000000" },
      isAllDay: true,
      isCancelled: false,
      showAs: "oof",
    },
    { id: "cal-1", account_email: "me@example.com" }
  );

  assert.equal(mapped.start_time, "2026-07-22");
  assert.equal(mapped.end_time, "2026-07-23");
  assert.equal(mapped.is_all_day, true);
  assert.equal(mapped.availability_status, "unavailable");
});

test("_mapEvent maps a Graph event to the shared calendar_events shape", () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const manager = new MicrosoftCalendarManager({}, {});
  const calendar = { id: "cal-1", account_email: "Me@Example.com" };

  const mapped = manager._mapEvent(
    {
      id: "evt-1",
      subject: "Standup",
      start: { dateTime: "2026-07-20T17:00:00.0000000" },
      end: { dateTime: "2026-07-20T17:30:00.0000000" },
      isAllDay: false,
      isCancelled: false,
      showAs: "workingElsewhere",
      responseStatus: { response: "declined" },
      onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/meetup-join/abc" },
      organizer: { emailAddress: { address: "organizer@example.com" } },
      webLink: "https://outlook.office365.com/owa/?itemid=abc",
      attendees: [
        {
          emailAddress: { address: "me@example.com", name: "Me" },
          status: { response: "tentativelyAccepted" },
        },
        { emailAddress: { address: "other@example.com" }, status: { response: "notResponded" } },
      ],
    },
    calendar
  );

  assert.equal(mapped.provider, "microsoft");
  assert.equal(mapped.summary, "Standup");
  assert.equal(mapped.start_time, "2026-07-20T17:00:00Z");
  assert.equal(mapped.status, "confirmed");
  assert.equal(mapped.availability_status, "free");
  assert.equal(mapped.self_response_status, "declined");
  assert.equal(mapped.hangout_link, "https://teams.microsoft.com/l/meetup-join/abc");
  assert.equal(mapped.organizer_email, "organizer@example.com");
  assert.equal(mapped.web_link, "https://outlook.office365.com/owa/?itemid=abc");
  assert.equal(mapped.attendees_count, 2);

  const attendees = JSON.parse(mapped.attendees);
  assert.deepEqual(attendees[0], {
    email: "me@example.com",
    displayName: "Me",
    responseStatus: "tentative",
    self: true,
  });
  assert.deepEqual(attendees[1], {
    email: "other@example.com",
    displayName: null,
    responseStatus: "needsAction",
    self: false,
  });
});

test("_mapEvent falls back to a meeting link found in location or body text", () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const manager = new MicrosoftCalendarManager({}, {});

  const mapped = manager._mapEvent(
    {
      id: "evt-2",
      subject: "External call",
      start: { dateTime: "2026-07-21T09:00:00.0000000" },
      end: { dateTime: "2026-07-21T10:00:00.0000000" },
      isAllDay: false,
      isCancelled: true,
      bodyPreview: "Join here: https://example.zoom.us/j/123456789.",
    },
    { id: "cal-1", account_email: "me@example.com" }
  );

  assert.equal(mapped.status, "cancelled");
  assert.equal(mapped.hangout_link, "https://example.zoom.us/j/123456789");
  assert.equal(mapped.attendees, null);
});

function createManager(MicrosoftCalendarManager, upserted, contacts = [], overrides = {}) {
  return new MicrosoftCalendarManager(
    {
      removeStaleCalendarEvents: () => {},
      upsertCalendarEvents: (events) => upserted.push(...events),
      removeCalendarEvents: () => {},
      updateMicrosoftCalendarSyncToken: () => {},
      syncCalendarContacts: (_provider, _accountEmail, rows) => contacts.push(...rows),
      getCalendarEventById: () => null,
      getMicrosoftOwnAddresses: () => [],
      ...overrides,
    },
    {}
  );
}

const STRIPPED_OCCURRENCE = {
  id: "occ-1",
  type: "occurrence",
  seriesMasterId: "master-1",
  start: { dateTime: "2026-07-20T09:25:00.0000000" },
  end: { dateTime: "2026-07-20T09:30:00.0000000" },
};

test("_syncCalendar backfills stripped recurring occurrences from their series master", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const upserted = [];
  const contacts = [];
  const tokenWrites = [];
  const manager = createManager(MicrosoftCalendarManager, upserted, contacts, {
    updateMicrosoftCalendarSyncToken: (id, token, expiresAt) =>
      tokenWrites.push({ id, token, expiresAt }),
  });

  const masterFetches = [];
  manager._apiGet = async (url) => {
    if (url.includes("/calendarView/delta")) {
      return {
        "@odata.deltaLink": "delta-link",
        value: [
          STRIPPED_OCCURRENCE,
          {
            ...STRIPPED_OCCURRENCE,
            id: "occ-2",
            start: { dateTime: "2026-07-21T09:25:00.0000000" },
            end: { dateTime: "2026-07-21T09:30:00.0000000" },
          },
          {
            id: "evt-1",
            subject: "One-off",
            start: { dateTime: "2026-07-20T17:00:00.0000000" },
            end: { dateTime: "2026-07-20T17:30:00.0000000" },
          },
        ],
      };
    }
    masterFetches.push(url);
    return {
      id: "master-1",
      subject: "Standup",
      isAllDay: false,
      webLink: "https://outlook.office365.com/owa/?itemid=master-1",
      onlineMeeting: { joinUrl: "https://teams.microsoft.com/l/meetup-join/abc" },
      organizer: { emailAddress: { address: "organizer@example.com" } },
      attendees: [
        {
          emailAddress: { address: "teammate@example.com", name: "Teammate" },
          status: { response: "accepted" },
        },
      ],
    };
  };

  await manager._syncCalendar({ id: "cal-1", account_email: "me@example.com" });

  assert.equal(masterFetches.length, 1);
  assert.match(masterFetches[0], /^\/me\/calendars\/cal-1\/events\/master-1\?\$select=/);
  assert.ok(
    new URL(masterFetches[0], "https://graph.microsoft.com").searchParams
      .get("$select")
      .split(",")
      .includes("webLink"),
    "the master fetch asks for its web link"
  );

  const occurrence = upserted.find((event) => event.id === "occ-1");
  assert.equal(occurrence.summary, "Standup");
  assert.equal(occurrence.start_time, "2026-07-20T09:25:00Z");
  assert.equal(occurrence.hangout_link, "https://teams.microsoft.com/l/meetup-join/abc");
  assert.equal(occurrence.organizer_email, "organizer@example.com");
  assert.equal(occurrence.web_link, "https://outlook.office365.com/owa/?itemid=master-1");
  assert.equal(occurrence.attendees_count, 1);
  assert.equal(upserted.find((event) => event.id === "occ-2").summary, "Standup");
  assert.equal(upserted.find((event) => event.id === "evt-1").summary, "One-off");
  assert.ok(contacts.some((contact) => contact.email === "teammate@example.com"));
  assert.ok(tokenWrites[0].expiresAt > Date.now() + 6 * 24 * 60 * 60 * 1000);
});

test("_syncCalendar inserts a never-seen stripped occurrence bare when the series master fetch fails", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const upserted = [];
  const manager = createManager(MicrosoftCalendarManager, upserted);

  manager._apiGet = async (url) => {
    if (url.includes("/calendarView/delta")) {
      return { "@odata.deltaLink": "delta-link", value: [STRIPPED_OCCURRENCE] };
    }
    throw new Error("master gone");
  };

  await manager._syncCalendar({ id: "cal-1", account_email: "me@example.com" });

  assert.equal(upserted.length, 1);
  assert.equal(upserted[0].id, "occ-1");
  assert.equal(upserted[0].summary, null);
  assert.equal(upserted[0].attendees_omitted, true);
  assert.equal(upserted[0].start_time, "2026-07-20T09:25:00Z");
});

test("_syncCalendar shortens the delta token TTL when a master fetch fails", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const upserted = [];
  const tokenWrites = [];
  const manager = createManager(MicrosoftCalendarManager, upserted, [], {
    updateMicrosoftCalendarSyncToken: (id, token, expiresAt) =>
      tokenWrites.push({ id, token, expiresAt }),
  });

  manager._apiGet = async (url) => {
    if (url.includes("/calendarView/delta")) {
      return { "@odata.deltaLink": "delta-link", value: [STRIPPED_OCCURRENCE] };
    }
    throw new Error("master gone");
  };

  await manager._syncCalendar({ id: "cal-1", account_email: "me@example.com" });

  assert.equal(tokenWrites.length, 1);
  assert.ok(
    tokenWrites[0].expiresAt <= Date.now() + 10 * 60 * 1000,
    `expected a shortened TTL, got expiry ${tokenWrites[0].expiresAt - Date.now()}ms out`
  );
});

// A bare stub has attendees_count 0 and no join link, which the reminder
// scheduler treats as a time block — it must not overwrite a full row.
test("_syncCalendar keeps the stored row when a stripped occurrence's master fetch fails", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const upserted = [];
  const staleKeepLists = [];
  const manager = createManager(MicrosoftCalendarManager, upserted, [], {
    getCalendarEventById: (id) => (id === "occ-1" ? { id, summary: "Standup" } : null),
    removeStaleCalendarEvents: (_provider, _calendarId, keepIds) => staleKeepLists.push(keepIds),
  });

  manager._apiGet = async (url) => {
    if (url.includes("/calendarView/delta")) {
      return {
        "@odata.deltaLink": "delta-link",
        value: [
          STRIPPED_OCCURRENCE,
          {
            id: "evt-1",
            subject: "One-off",
            start: { dateTime: "2026-07-20T17:00:00.0000000" },
            end: { dateTime: "2026-07-20T17:30:00.0000000" },
          },
        ],
      };
    }
    throw new Error("master gone");
  };

  // No sync_token → full sync, so the stale prune runs and must spare occ-1.
  await manager._syncCalendar({ id: "cal-1", account_email: "me@example.com" });

  assert.deepEqual(
    upserted.map((event) => event.id),
    ["occ-1", "evt-1"]
  );
  assert.equal(upserted[0].attendees_omitted, true);
  assert.equal(upserted[0].summary, "Standup");
  assert.deepEqual(staleKeepLists, [["occ-1", "evt-1"]]);
});

test("_syncCalendar flags rooms and resources and keeps them and the user out of contacts", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const upserted = [];
  const synced = [];
  const manager = createManager(MicrosoftCalendarManager, upserted, [], {
    syncCalendarContacts: (...args) => synced.push(args),
  });
  manager._apiGet = async () => ({
    "@odata.deltaLink": "delta-link",
    value: [
      {
        id: "evt-room",
        subject: "Planning",
        start: { dateTime: "2026-07-20T17:00:00.0000000" },
        end: { dateTime: "2026-07-20T17:30:00.0000000" },
        attendees: [
          {
            type: "required",
            emailAddress: { address: "ana@example.com", name: "Ana" },
            status: { response: "accepted" },
          },
          {
            type: "resource",
            emailAddress: { address: "boardroom@example.com", name: "Boardroom" },
            status: { response: "accepted" },
          },
          {
            type: "required",
            emailAddress: { address: "Me@example.com", name: "Me" },
            status: { response: "organizer" },
          },
        ],
      },
    ],
  });

  await manager._syncCalendar({ id: "cal-1", account_email: "me@example.com" });

  const attendees = JSON.parse(upserted[0].attendees);
  assert.equal(attendees[0].resource, undefined);
  assert.equal(attendees[1].resource, true);
  // Rows older builds stored for the room and the user are purged.
  assert.deepEqual(synced, [
    [
      "microsoft",
      "me@example.com",
      [{ email: "ana@example.com", displayName: "Ana" }],
      ["boardroom@example.com", "Me@example.com"],
    ],
  ]);
});

test("_syncCalendar keeps the user's other Microsoft addresses out of contacts", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const synced = [];
  const manager = createManager(MicrosoftCalendarManager, [], [], {
    getMicrosoftOwnAddresses: (email) =>
      email === "cpiha@corp.test" ? ["chad.piha@corp.test"] : [],
    syncCalendarContacts: (...args) => synced.push(args),
  });
  manager._apiGet = async () => ({
    "@odata.deltaLink": "delta-link",
    value: [
      {
        id: "evt-1",
        subject: "Planning",
        start: { dateTime: "2026-07-20T17:00:00.0000000" },
        end: { dateTime: "2026-07-20T17:30:00.0000000" },
        attendees: [
          { type: "required", emailAddress: { address: "ana@corp.test", name: "Ana" } },
          { type: "required", emailAddress: { address: "Chad.Piha@corp.test", name: "Chad" } },
        ],
      },
    ],
  });

  await manager._syncCalendar({ id: "cal-1", account_email: "cpiha@corp.test" });

  assert.deepEqual(synced[0].slice(2), [
    [{ email: "ana@corp.test", displayName: "Ana" }],
    ["Chad.Piha@corp.test"],
  ]);
});

test("fetchCalendars stores the account's mail, sign-in name and SMTP aliases", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const saved = [];
  const cleaned = [];
  const manager = new MicrosoftCalendarManager(
    {
      saveMicrosoftCalendars: () => {},
      saveMicrosoftOwnAddresses: (email, addresses) => saved.push([email, addresses]),
      syncCalendarContacts: (...args) => cleaned.push(args),
      applyMicrosoftPrimaryOnlyToSelection: () => {},
      removeEventsFromDeselectedCalendars: () => {},
    },
    {}
  );
  const paths = [];
  manager._apiGet = async (path) => {
    paths.push(path);
    if (path.startsWith("/me/calendars")) return { value: [] };
    return {
      mail: "Chad.Piha@corp.test",
      userPrincipalName: "cpiha@corp.test",
      proxyAddresses: ["SMTP:Chad.Piha@corp.test", "smtp:chad@old-corp.test", "SIP:chad@corp.test"],
    };
  };

  await manager.fetchCalendars("cpiha@corp.test");

  assert.deepEqual(saved, [
    ["cpiha@corp.test", ["chad.piha@corp.test", "cpiha@corp.test", "chad@old-corp.test"]],
  ]);
  assert.deepEqual(cleaned, [["microsoft", "cpiha@corp.test", [], saved[0][1]]]);
  assert.ok(paths.includes("/me?$select=mail,userPrincipalName,proxyAddresses"));
});

test("fetchCalendars still saves the calendars when the address lookup fails", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const savedCalendars = [];
  const manager = new MicrosoftCalendarManager(
    {
      saveMicrosoftCalendars: (calendars) => savedCalendars.push(...calendars),
      saveMicrosoftOwnAddresses: () => assert.fail("nothing to save"),
      applyMicrosoftPrimaryOnlyToSelection: () => {},
      removeEventsFromDeselectedCalendars: () => {},
    },
    {}
  );
  manager._apiGet = async (path) => {
    if (path.startsWith("/me?")) throw new Error("API error 400");
    return { value: [{ id: "cal-1", name: "Calendar", isDefaultCalendar: true }] };
  };

  const calendars = await manager.fetchCalendars("me@outlook.test");

  assert.equal(calendars.length, 1);
  assert.equal(savedCalendars.length, 1);
});

test("a stripped occurrence keeps details but applies explicit RSVP after master failure", async () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const original = {
    id: "occ-1",
    calendar_id: "cal-1",
    provider: "microsoft",
    summary: "Standup",
    start_time: "2026-10-01T10:00:00Z",
    end_time: "2026-10-01T11:00:00Z",
    is_all_day: 0,
    status: "confirmed",
    availability_status: "busy",
    self_response_status: "accepted",
    hangout_link: "https://teams.live.com/meet/123",
    attendees_count: 1,
    attendees: '[{"email":"guest@example.com"}]',
  };
  const upserted = [];
  const manager = createManager(MicrosoftCalendarManager, upserted, [], {
    getCalendarEventById: () => original,
  });
  manager._apiGet = async (url) => {
    if (!url.includes("/calendarView/delta")) throw new Error("master unavailable");
    return {
      value: [{ ...STRIPPED_OCCURRENCE, responseStatus: { response: "declined" } }],
    };
  };
  await manager._syncCalendar({ id: "cal-1", account_email: "me@example.com" });
  assert.deepEqual(upserted, [
    { ...original, attendees_omitted: true, self_response_status: "declined" },
  ]);
});

test("_deltaUrl starts CALENDAR_LOOKBACK_DAYS back", () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const { CALENDAR_LOOKBACK_MS } = require("../../src/helpers/calendarCacheWindow.js");
  const manager = new MicrosoftCalendarManager({}, {});

  const params = new URL(manager._deltaUrl("cal-1"), "https://graph.microsoft.com").searchParams;

  const now = Date.now();
  assert.ok(
    Math.abs(Date.parse(params.get("startDateTime")) - (now - CALENDAR_LOOKBACK_MS)) < 5_000
  );
  assert.ok(Math.abs(Date.parse(params.get("endDateTime")) - (now + 38 * 86_400_000)) < 5_000);
});

test("Outlook hidden lists are incomplete for guests and complete for the organizer", () => {
  const MicrosoftCalendarManager = loadManagerModule();
  const manager = new MicrosoftCalendarManager({}, {});
  const invite = {
    start: { dateTime: "2026-07-20T10:00:00" },
    end: { dateTime: "2026-07-20T11:00:00" },
    attendees: [],
    hideAttendees: true,
  };
  for (const isOrganizer of [false, true]) {
    assert.equal(manager._mapEvent({ ...invite, isOrganizer }, {}).attendees_omitted, !isOrganizer);
  }
});

function createReconnectManager(
  t,
  { emails = ["expired@corp.test", "works@corp.test"], fetchImpl } = {}
) {
  const MicrosoftCalendarManager = loadManagerModule({ fetchImpl });
  const activeEmails = [...emails];
  const scheduled = [];
  const manager = new MicrosoftCalendarManager(
    {
      getMicrosoftAccounts: () => activeEmails.map((email) => ({ email })),
      getMicrosoftTokensByEmail: (email) =>
        activeEmails.includes(email)
          ? {
              id: 1,
              email,
              access_token: "cached",
              refresh_token: "old",
              expires_at: Date.now() + 60 * 60 * 1000,
            }
          : null,
      getSelectedMicrosoftCalendars: () =>
        activeEmails.flatMap((email) =>
          email === "expired@corp.test"
            ? [
                { id: "cal-1", account_email: email },
                { id: "cal-2", account_email: email },
              ]
            : [{ id: "cal-3", account_email: email }]
        ),
      saveMicrosoftCalendars: () => {},
      removeMicrosoftAccount: (email) => {
        const idx = activeEmails.indexOf(email);
        if (idx !== -1) activeEmails.splice(idx, 1);
      },
    },
    {
      scheduleNextMeeting: () => scheduled.push(true),
      reset: () => {},
    }
  );
  if (t) t.after(() => manager.stop());
  manager._loadAccounts();
  manager._refreshOwnAddresses = async () => {};
  const broadcasts = [];
  manager._broadcastAccountsChanged = () => broadcasts.push(manager.getAccounts());
  return { manager, broadcasts, scheduled, activeEmails };
}

test("a login Microsoft refuses is reported once and not retried until it is reconnected", async (t) => {
  const { manager, broadcasts } = createReconnectManager(t);
  const synced = [];
  let refused = true;
  manager._syncCalendar = async (calendar) => {
    synced.push(calendar.id);
    if (refused && calendar.account_email === "expired@corp.test") {
      throw Object.assign(new Error("Token refresh failed"), { needsReconnect: true });
    }
  };

  await manager.syncEvents();
  await manager.syncEvents();

  assert.deepEqual(synced, ["cal-1", "cal-3", "cal-3"]);
  const accounts = [
    { email: "expired@corp.test", needsReconnect: true },
    { email: "works@corp.test" },
  ];
  assert.deepEqual(broadcasts, [accounts]);
  assert.deepEqual(manager.getConnectionStatus(), { connected: true, accounts });
  assert.equal(manager.isConnected(), true);

  refused = false;
  synced.length = 0;
  manager.oauth.startOAuthFlow = async () => ({ success: true, email: "expired@corp.test" });
  manager._apiGet = async () => ({ value: [] });
  await manager.startOAuth();

  assert.deepEqual(synced, ["cal-1", "cal-2", "cal-3"]);
  assert.deepEqual(manager.getAccounts(), [
    { email: "expired@corp.test" },
    { email: "works@corp.test" },
  ]);
});

test("when every Microsoft account needs reconnect, sync stops and isConnected is false", async (t) => {
  const { manager, broadcasts, scheduled } = createReconnectManager(t, {
    emails: ["expired@corp.test"],
  });
  manager.syncRunner.start();
  assert.ok(manager.syncRunner.timer);

  const synced = [];
  manager._syncCalendar = async (calendar) => {
    synced.push(calendar.id);
    throw Object.assign(new Error("Token refresh failed"), { needsReconnect: true });
  };

  await manager.syncEvents();
  await manager.syncEvents();

  assert.deepEqual(synced, ["cal-1"]);
  assert.equal(broadcasts.length, 1);
  assert.equal(manager.isConnected(), false);
  assert.equal(manager.getConnectionStatus().connected, false);
  assert.equal(manager.syncRunner.timer, null);
  assert.equal(scheduled.length, 0);

  // A stop -> start cycle must not revive syncRunner while every account still needs reconnect.
  manager.stop();
  manager.start();
  assert.equal(manager.syncRunner.timer, null);
});

test("fetchCalendars flags a refused login and still loads the others", async (t) => {
  const { manager, broadcasts } = createReconnectManager(t);
  const requested = [];
  manager._apiGet = async (path, email) => {
    requested.push(email);
    if (email === "expired@corp.test") {
      throw Object.assign(new Error("Token refresh failed"), { needsReconnect: true });
    }
    return { value: [] };
  };

  await manager.fetchCalendars();
  await manager.fetchCalendars();

  assert.deepEqual(requested, ["expired@corp.test", "works@corp.test", "works@corp.test"]);
  assert.equal(broadcasts.length, 1);
});

test("_refreshOwnAddresses flags a refused login instead of swallowing it", async (t) => {
  const { manager, broadcasts } = createReconnectManager(t, { emails: ["expired@corp.test"] });
  delete manager._refreshOwnAddresses;
  manager._apiGet = async (path) => {
    if (path.startsWith("/me/calendars")) return { value: [] };
    throw Object.assign(new Error("Token refresh failed"), { needsReconnect: true });
  };

  await manager.fetchCalendars();

  assert.deepEqual(broadcasts, [[{ email: "expired@corp.test", needsReconnect: true }]]);
  assert.equal(manager.isConnected(), false);
});

test("_backfillStrippedOccurrences aborts immediately on needsReconnect and flags the account", async (t) => {
  const { manager, broadcasts } = createReconnectManager(t, { emails: ["expired@corp.test"] });
  const masterRequests = [];
  let upsertedEvents = 0;
  let updatedSyncTokens = 0;
  manager.databaseManager.getMicrosoftOwnAddresses = () => [];
  manager.databaseManager.upsertCalendarEvents = () => {
    upsertedEvents += 1;
  };
  manager.databaseManager.removeStaleCalendarEvents = () => {};
  manager.databaseManager.syncCalendarContacts = () => {};
  manager.databaseManager.updateMicrosoftCalendarSyncToken = () => {
    updatedSyncTokens += 1;
  };
  manager._apiGet = async (path) => {
    if (path.includes("calendarView/delta")) {
      return {
        value: [
          {
            id: "occ-1",
            seriesMasterId: "m-1",
            start: { dateTime: "2026-07-20T10:00:00" },
            end: { dateTime: "2026-07-20T11:00:00" },
          },
          {
            id: "occ-2",
            seriesMasterId: "m-2",
            start: { dateTime: "2026-07-21T10:00:00" },
            end: { dateTime: "2026-07-21T11:00:00" },
          },
        ],
        "@odata.deltaLink": "https://graph.microsoft.com/v1.0/delta-next",
      };
    }
    masterRequests.push(path);
    throw Object.assign(new Error("Token refresh failed"), { needsReconnect: true });
  };

  await manager.syncEvents();

  assert.equal(masterRequests.length, 1);
  assert.equal(upsertedEvents, 0);
  assert.equal(updatedSyncTokens, 0);
  assert.deepEqual(broadcasts, [[{ email: "expired@corp.test", needsReconnect: true }]]);
});

test("a Graph 401 forces token refresh: retries on success, throws without flagging on repeated 401, and flags on invalid_grant", async (t) => {
  // Path 1: 401 -> forceRefresh succeeds -> retry with new Bearer token succeeds.
  const authHeaders = [];
  const okCase = createReconnectManager(t, {
    emails: ["works@corp.test"],
    fetchImpl: async (_url, init) => {
      authHeaders.push(init.headers.Authorization);
      if (authHeaders.length === 1) {
        return {
          status: 401,
          text: async () => JSON.stringify({ error: { message: "Expired" } }),
        };
      }
      return { status: 200, text: async () => JSON.stringify({ value: [] }) };
    },
  });
  okCase.manager.oauth.refreshAccessToken = async () => ({
    access_token: "fresh-token",
    expires_in: 3600,
  });
  okCase.manager.databaseManager.updateMicrosoftTokens = () => ({ success: true });
  const data = await okCase.manager._apiGet("/me/calendars", "works@corp.test");
  assert.deepEqual(data, { value: [] });
  assert.deepEqual(authHeaders, ["Bearer cached", "Bearer fresh-token"]);
  assert.deepEqual(okCase.broadcasts, []);

  // Path 2: 401 -> forceRefresh succeeds -> second 401 throws API error 401 without flagging.
  let repeatedCalls = 0;
  const repeatCase = createReconnectManager(t, {
    emails: ["works@corp.test"],
    fetchImpl: async () => {
      repeatedCalls += 1;
      return {
        status: 401,
        text: async () => JSON.stringify({ error: { message: "Still unauthorized" } }),
      };
    },
  });
  repeatCase.manager.oauth.refreshAccessToken = async () => ({
    access_token: "fresh-token",
    expires_in: 3600,
  });
  repeatCase.manager.databaseManager.updateMicrosoftTokens = () => ({ success: true });
  await assert.rejects(
    () => repeatCase.manager._apiGet("/me/calendars", "works@corp.test"),
    (err) => err.statusCode === 401 && !err.needsReconnect
  );
  assert.equal(repeatedCalls, 2);

  // Path 3: 401 -> forceRefresh refused with invalid_grant -> flags needsReconnect.
  let refusedCalls = 0;
  const refusedCase = createReconnectManager(t, {
    emails: ["expired@corp.test"],
    fetchImpl: async () => {
      refusedCalls += 1;
      return {
        status: 401,
        text: async () => JSON.stringify({ error: { message: "InvalidAuthenticationToken" } }),
      };
    },
  });
  refusedCase.manager.oauth.refreshAccessToken = async () => ({
    error: "invalid_grant",
    error_description: "AADSTS70043: revoked",
  });

  await refusedCase.manager.syncEvents();

  assert.equal(refusedCalls, 1);
  assert.deepEqual(refusedCase.broadcasts, [
    [{ email: "expired@corp.test", needsReconnect: true }],
  ]);
});

test("removeAccount stops syncRunner when removing the last healthy account and clears _needsReconnect", async (t) => {
  const { manager } = createReconnectManager(t);
  manager.syncRunner.start();
  manager._flagIfLoginGone(
    "expired@corp.test",
    Object.assign(new Error("Token refresh failed"), { needsReconnect: true })
  );
  assert.equal(manager._needsReconnect.has("expired@corp.test"), true);
  assert.ok(manager.syncRunner.timer);

  // Removing the last healthy account while an expired account remains stops syncRunner.
  manager.removeAccount("works@corp.test");
  assert.equal(manager.syncRunner.timer, null);
  assert.equal(manager.isConnected(), false);

  manager.removeAccount("expired@corp.test");
  assert.equal(manager._needsReconnect.has("expired@corp.test"), false);

  manager._flagIfLoginGone(
    "other@corp.test",
    Object.assign(new Error("Token refresh failed"), { needsReconnect: true })
  );
  assert.equal(manager._needsReconnect.has("other@corp.test"), true);

  manager.accountChanged();
  assert.equal(manager._needsReconnect.size, 0);
});

test("startOAuth resumes syncRunner on follow-up failure/cancel and preserves immediate re-flag", async (t) => {
  const { manager, broadcasts } = createReconnectManager(t, { emails: ["expired@corp.test"] });
  manager._flagIfLoginGone(
    "expired@corp.test",
    Object.assign(new Error("Token refresh failed"), { needsReconnect: true })
  );
  broadcasts.length = 0;

  let passedHint;
  manager.oauth.startOAuthFlow = async ({ loginHint } = {}) => {
    passedHint = loginHint;
    return { success: true, email: "expired@corp.test" };
  };
  manager.fetchCalendars = async () => {
    throw new Error("db write failed");
  };

  await assert.rejects(
    () => manager.startOAuth({ loginHint: "expired@corp.test" }),
    /db write failed/
  );
  assert.equal(passedHint, "expired@corp.test");
  assert.deepEqual(broadcasts, [[{ email: "expired@corp.test" }]]);
  assert.ok(manager.syncRunner.timer);

  // Caller cancels follow-up sync without stopping the manager: broadcast and syncRunner resume.
  manager._flagIfLoginGone(
    "expired@corp.test",
    Object.assign(new Error("Token refresh failed"), { needsReconnect: true })
  );
  assert.equal(manager.syncRunner.timer, null);
  broadcasts.length = 0;
  const controller = new AbortController();
  manager.fetchCalendars = async () => {
    controller.abort();
  };
  const result = await manager.startOAuth({ signal: controller.signal });
  assert.deepEqual(result, { success: true, email: "expired@corp.test" });
  assert.deepEqual(broadcasts, [[{ email: "expired@corp.test" }]]);
  assert.ok(manager.syncRunner.timer);

  // Follow-up fetchCalendars immediately re-flags needsReconnect: syncRunner stays stopped
  // and startOAuth reports needsReconnect so the caller window cannot clobber it.
  manager.syncRunner.stop();
  manager.fetchCalendars = async (email) => {
    manager._flagIfLoginGone(
      email,
      Object.assign(new Error("Token refresh failed"), { needsReconnect: true })
    );
  };
  const reflagged = await manager.startOAuth();
  assert.deepEqual(reflagged, {
    success: true,
    email: "expired@corp.test",
    needsReconnect: true,
  });
  assert.equal(manager.syncRunner.timer, null);
});

test("a stale in-flight refusal finishing after reconnect does not re-flag the login", async (t) => {
  const { manager, broadcasts } = createReconnectManager(t, { emails: ["expired@corp.test"] });
  let releaseStale;
  const staleEntered = new Promise((resolve) => {
    manager._syncCalendar = async () => {
      resolve();
      await new Promise((r) => {
        releaseStale = r;
      });
      throw Object.assign(new Error("Token refresh failed"), { needsReconnect: true });
    };
  });

  const staleSync = manager.syncEvents();
  await staleEntered;

  manager.oauth.startOAuthFlow = async () => ({ success: true, email: "expired@corp.test" });
  manager.fetchCalendars = async () => {};
  manager._syncCalendar = async () => {};
  await manager.startOAuth();
  broadcasts.length = 0;

  releaseStale();
  await staleSync;

  assert.equal(manager._needsReconnect.has("expired@corp.test"), false);
  assert.deepEqual(broadcasts, []);
});

test("a sync error that may pass is retried and asks for nothing", async (t) => {
  const { manager, broadcasts } = createReconnectManager(t);
  const synced = [];
  manager._syncCalendar = async (calendar) => {
    synced.push(calendar.id);
    throw new Error("API error 503");
  };

  await manager.syncEvents();
  await manager.syncEvents();

  assert.equal(synced.length, 6);
  assert.deepEqual(broadcasts, []);
});
