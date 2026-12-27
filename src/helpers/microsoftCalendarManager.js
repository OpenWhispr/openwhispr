const { net } = require("electron");
const debugLogger = require("./debugLogger");
const MicrosoftCalendarOAuth = require("./microsoftCalendarOAuth");
const CalendarSyncScope = require("./calendarSyncScope");
const CalendarSyncInterval = require("./calendarSyncInterval");
const { CALENDAR_LOOKBACK_MS } = require("./calendarCacheWindow");
const { extractMeetingUrl } = require("./meetingJoinUrl");
const { broadcastToWindows } = require("./windowBroadcast");

const GRAPH_API_BASE = "https://graph.microsoft.com/v1.0";

// webLink is the series' page: a stripped occurrence has none of its own, and
// the series is the nearest page to open without a request per occurrence.
const SERIES_MASTER_FIELDS =
  "subject,isAllDay,isCancelled,showAs,responseStatus,onlineMeeting,onlineMeetingUrl,location,bodyPreview,organizer,attendees,hideAttendees,isOrganizer,webLink";

// Graph's deltaLink permanently encodes the calendarView window it was created
// with — it never rolls forward. Sync from CALENDAR_LOOKBACK_MS back to 38 days
// ahead and discard the token after 7 days so coverage never drops below the
// app's 31-day lookahead.
const DELTA_WINDOW_MS = 38 * 24 * 60 * 60 * 1000;
const DELTA_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// A failed series-master backfill can't be retried via delta (unchanged
// occurrences are never re-delivered); a short TTL forces an early full sync.
const BACKFILL_RETRY_TTL_MS = 10 * 60 * 1000;

const AVAILABILITY_STATUS_BY_GRAPH = {
  free: "free",
  workingElsewhere: "free",
  tentative: "tentative",
  busy: "busy",
  oof: "unavailable",
};

const RESPONSE_STATUS_BY_GRAPH = {
  accepted: "accepted",
  declined: "declined",
  tentativelyAccepted: "tentative",
};

// Graph returns "2026-07-20T17:00:00.0000000" — no offset, 7-digit fraction —
// which SQLite's datetime() cannot parse. Events are requested in UTC
// (Prefer: outlook.timezone), so trim the fraction and append "Z". All-day
// events come back as midnight in that zone, not as real instants, so keep
// only the date — date-only rows read as local days, like Google's start.date.
function normalizeGraphDateTime({ dateTime }, isAllDay = false) {
  return isAllDay ? dateTime.slice(0, 10) : `${dateTime.slice(0, 19)}Z`;
}

// calendarView/delta can return recurring-series occurrences as bare
// { id, type, seriesMasterId, start, end } stubs — no subject, attendees,
// or meeting link. Those fields live on the series master.
function isStrippedOccurrence(item) {
  return item.subject === undefined && Boolean(item.seriesMasterId);
}

class MicrosoftCalendarManager {
  constructor(databaseManager, reminderScheduler) {
    this.databaseManager = databaseManager;
    this.reminderScheduler = reminderScheduler;
    this.oauth = new MicrosoftCalendarOAuth(databaseManager);
    this.accounts = new Map();
    // Logins Microsoft refused to refresh; they stop syncing until the user
    // reconnects. Not stored: after a restart the first refresh finds out again.
    this._needsReconnect = new Set();
    // Until settings arrive, preserve saved selections and default only new
    // calendars to primary. Pruning earlier can erase linked history.
    this.primaryOnly = null;
    this._syncAbort = new CalendarSyncScope();
    this.syncRunner = new CalendarSyncInterval(() => this.syncEvents(), {
      intervalMs: 2 * 60 * 1000,
      maxIntervalMs: 30 * 60 * 1000,
      logScope: "mcal",
    });
  }

  start() {
    this._started = true;
    const signal = this._syncAbort.signal;
    this._loadAccounts();
    if (!this._hasHealthyAccount()) return;

    this.fetchCalendars(null, signal)
      .then(() => this.syncEvents(signal))
      .catch((err) => {
        if (!signal.aborted)
          debugLogger.error("Initial calendar sync failed", { error: err.message }, "mcal");
      });

    this.syncRunner.start();
  }

  stop() {
    this._started = false;
    this._haltSync();
  }

  _haltSync() {
    this._syncAbort.abort();
    this._syncAbort = new CalendarSyncScope();
    this.syncRunner.stop();
  }

  // Logins belong to the OpenWhispr account that connected them (see
  // database.js _calendarLoginScope). On a sign-out or account switch the
  // previous account's sync stops mid-request and this account's logins, if
  // any, take over; nothing syncs again unless the manager was started.
  accountChanged() {
    this._haltSync();
    this.accounts.clear();
    this._needsReconnect.clear();
    try {
      if (this._started) this.start();
      else this._loadAccounts();
    } finally {
      // Use the list just loaded. A failed read must still remove the
      // previous account's addresses and refresh its meetings in every window.
      this._broadcastAccountsChanged([...this.accounts.values()]);
      broadcastToWindows("mcal-events-synced", {});
      this.reminderScheduler.scheduleNextMeeting();
    }
  }

  _hasHealthyAccount() {
    for (const email of this.accounts.keys()) {
      if (!this._needsReconnect.has(email)) return true;
    }
    return false;
  }

  isConnected() {
    return this._hasHealthyAccount();
  }

  addAccount(email) {
    this.accounts.set(email, { email });
  }

  removeAccount(email) {
    this._syncAbort.retire(email);
    this.accounts.delete(email);
    this._needsReconnect.delete(email);
    this.databaseManager.removeMicrosoftAccount(email);
    this._broadcastAccountsChanged();

    if (!this._hasHealthyAccount()) {
      this.syncRunner.stop();
    }
    if (this.accounts.size === 0) {
      this.reminderScheduler.reset("microsoft");
      this.reminderScheduler.scheduleNextMeeting();
    }
  }

  async startOAuth({ signal, loginHint } = {}) {
    const scope = this._syncAbort;
    const result = await this.oauth.startOAuthFlow({ signal, loginHint });
    signal?.throwIfAborted();
    // Saved for the account that started the connect; it must still be the
    // signed-in one.
    if (!this.databaseManager.getMicrosoftTokensByEmail(result.email)) {
      throw new Error("The OpenWhispr account changed before the calendar connected");
    }
    scope.retire(result.email);
    const syncSignal = scope.forLogin(result.email);
    this._needsReconnect.delete(result.email);
    this.addAccount(result.email);

    const followupSignal = signal ? AbortSignal.any([signal, syncSignal]) : syncSignal;
    try {
      await this.fetchCalendars(result.email, followupSignal);
      followupSignal.throwIfAborted();
      await this.syncEvents(followupSignal);
      followupSignal.throwIfAborted();
      this.reminderScheduler.scheduleNextMeeting();
      if (this._hasHealthyAccount()) this.syncRunner.start();
      this._broadcastAccountsChanged();
    } catch (error) {
      if (!followupSignal.aborted) {
        if (this._hasHealthyAccount()) this.syncRunner.start();
        this._broadcastAccountsChanged();
        throw error;
      }
      // The renderer must not add a login already removed or replaced, nor
      // one an account switch took out of scope while it synced.
      if (
        syncSignal.aborted &&
        (!scope.signal.aborted || !this.databaseManager.getMicrosoftTokensByEmail(result.email))
      ) {
        return { success: false, error: "oauth_cancelled" };
      }
      // Caller cancelled the follow-up sync without retiring the login; other
      // windows still need the updated connection state and periodic sync.
      if (!syncSignal.aborted) {
        if (this._hasHealthyAccount()) this.syncRunner.start();
        this._broadcastAccountsChanged();
      }
    }

    return this._needsReconnect.has(result.email) ? { ...result, needsReconnect: true } : result;
  }

  // Microsoft has no public token-revocation endpoint for this flow; deleting
  // the local tokens severs access from our side.
  // Without an address, every login the signed-in account sees.
  disconnect(email) {
    const emails = email ? [email] : this.getAccounts().map((account) => account.email);
    for (const address of emails) this.removeAccount(address);
  }

  getConnectionStatus() {
    const accounts = this.getAccounts();
    return { connected: accounts.some((account) => !account.needsReconnect), accounts };
  }

  getAccounts() {
    return this.databaseManager
      .getMicrosoftAccounts()
      .map((account) =>
        this._needsReconnect.has(account.email) ? { ...account, needsReconnect: true } : account
      );
  }

  // Returns whether the error means the login is gone, so that callers can log
  // the first refusal and leave the account alone afterwards.
  _flagIfLoginGone(email, err) {
    if (!err?.needsReconnect) return false;
    if (!this._needsReconnect.has(email)) {
      this._needsReconnect.add(email);
      debugLogger.warn(
        "Microsoft Calendar login needs reconnecting",
        { email, error: err.message },
        "mcal"
      );
      if (this.accounts.size > 0 && !this._hasHealthyAccount()) {
        this.syncRunner.stop();
      }
      this._broadcastAccountsChanged();
    }
    return true;
  }

  async fetchCalendars(accountEmail = null, signal = this._syncAbort.signal) {
    const emails = accountEmail ? [accountEmail] : this._getAccountEmails();
    const allCalendars = [];

    const requests = emails.map((email) => ({
      email,
      loginSignal: this._syncAbort.forLogin(email, signal),
    }));
    for (const { email, loginSignal } of requests) {
      if (this._needsReconnect.has(email)) continue;
      try {
        loginSignal.throwIfAborted();
        const calendars = [];
        let url = "/me/calendars?$select=id,name,hexColor,isDefaultCalendar";
        while (url) {
          const data = await this._apiGet(url, email, loginSignal);
          loginSignal.throwIfAborted();
          for (const item of data.value || []) {
            calendars.push({
              id: item.id,
              summary: item.name,
              background_color: item.hexColor || null,
              is_primary: item.isDefaultCalendar === true,
            });
          }
          url = data["@odata.nextLink"] || null;
        }
        this.databaseManager.saveMicrosoftCalendars(calendars, email, this.primaryOnly ?? true);
        allCalendars.push(...calendars);
      } catch (err) {
        signal.throwIfAborted();
        if (loginSignal.aborted) {
          if (emails.length === 1) throw err;
          continue;
        }
        if (this._flagIfLoginGone(email, err)) continue;
        debugLogger.error("Error fetching calendars", { email, error: err.message }, "mcal");
      }
      try {
        await this._refreshOwnAddresses(email, loginSignal);
      } catch (err) {
        signal.throwIfAborted();
        if (!loginSignal.aborted || emails.length === 1) throw err;
      }
    }

    signal.throwIfAborted();
    if (this.primaryOnly === null) return allCalendars;
    this.databaseManager.applyMicrosoftPrimaryOnlyToSelection(this.primaryOnly);
    this._syncAbort.resetSelection();
    this.databaseManager.removeEventsFromDeselectedCalendars("microsoft");
    return allCalendars;
  }

  async syncEvents(signal = this._syncAbort.signal) {
    signal.throwIfAborted();
    const selectedCalendars = this.databaseManager.getSelectedMicrosoftCalendars();
    if (selectedCalendars.length === 0) return this.reminderScheduler.scheduleNextMeeting();

    const eligible = selectedCalendars.filter(
      (calendar) => !this._needsReconnect.has(calendar.account_email)
    );
    if (eligible.length === 0) return;

    let anyActive = false;
    const requests = this._syncAbort.calendars(eligible, signal);
    for (const { calendar, signal: loginSignal } of requests) {
      if (this._needsReconnect.has(calendar.account_email)) continue;
      try {
        loginSignal.throwIfAborted();
        await this._syncCalendar(calendar, loginSignal);
        anyActive = true;
      } catch (err) {
        signal.throwIfAborted();
        if (loginSignal.aborted) continue;
        if (this._flagIfLoginGone(calendar.account_email, err)) continue;
        anyActive = true;
        debugLogger.error(
          "Error syncing calendar",
          { calendarId: calendar.id, error: err.message },
          "mcal"
        );
      }
    }

    signal.throwIfAborted();
    if (!anyActive) return;
    broadcastToWindows("mcal-events-synced", {});
    this.reminderScheduler.scheduleNextMeeting();
  }

  async _syncCalendar(calendar, signal = this._syncAbort.forCalendar(calendar)) {
    const accountEmail = calendar.account_email;

    const items = [];
    const toRemove = [];
    let deltaLink = null;

    const hasFreshToken = calendar.sync_token && calendar.sync_token_expires_at > Date.now();
    let isFullSync = !hasFreshToken;
    let url = hasFreshToken ? calendar.sync_token : this._deltaUrl(calendar.id);
    let tokenExpiresAt = hasFreshToken
      ? calendar.sync_token_expires_at
      : Date.now() + DELTA_TOKEN_TTL_MS;

    while (url) {
      let data;
      try {
        data = await this._apiGet(url, accountEmail, signal);
        signal.throwIfAborted();
      } catch (err) {
        signal.throwIfAborted();
        // 410 Gone means the delta token expired; fall back to a full sync
        if (err.statusCode === 410 && url === calendar.sync_token) {
          isFullSync = true;
          url = this._deltaUrl(calendar.id);
          tokenExpiresAt = Date.now() + DELTA_TOKEN_TTL_MS;
          continue;
        }
        throw err;
      }

      for (const item of data.value || []) {
        if (item["@removed"]) toRemove.push(item.id);
        else items.push(item);
      }

      deltaLink = data["@odata.deltaLink"] || deltaLink;
      url = data["@odata.nextLink"] || null;
    }

    const events = await this._backfillStrippedOccurrences(items, calendar, signal);
    signal.throwIfAborted();
    if (events.some(isStrippedOccurrence)) {
      tokenExpiresAt = Math.min(tokenExpiresAt, Date.now() + BACKFILL_RETRY_TTL_MS);
    }

    const toUpsert = [];
    const contactsToUpsert = [];
    const notContacts = [];
    const ownAddresses = new Set([
      (accountEmail || "").toLowerCase(),
      ...this.databaseManager.getMicrosoftOwnAddresses(accountEmail),
    ]);
    for (const item of events) {
      // An occurrence still stripped after backfill (master fetch failed) has no
      // subject, attendees, or join link. Overwriting a row a previous sync
      // stored in full would demote that meeting to an untitled time block, so
      // keep its details while applying any explicit RSVP update.
      if (isStrippedOccurrence(item)) {
        const cached = this.databaseManager.getCalendarEventById(item.id, {
          provider: "microsoft",
          id: calendar.id,
          account_email: accountEmail,
        });
        if (cached) {
          toUpsert.push({
            ...cached,
            attendees_omitted: true,
            self_response_status:
              typeof item.responseStatus?.response === "string"
                ? RESPONSE_STATUS_BY_GRAPH[item.responseStatus.response] || "unknown"
                : cached.self_response_status,
          });
          continue;
        }
      }
      toUpsert.push(this._mapEvent(item, calendar));
      for (const a of item.attendees || []) {
        const address = a.emailAddress?.address;
        if (!address) continue;
        // Rooms and the user's own addresses aren't people to write to.
        if (a.type === "resource" || ownAddresses.has(address.toLowerCase())) {
          notContacts.push(address);
        } else {
          contactsToUpsert.push({ email: address, displayName: a.emailAddress.name || null });
        }
      }
    }

    // A full sync has no delta baseline, so deletions that happened while the
    // token was invalid never arrive as @removed — prune what the fresh
    // snapshot no longer contains (kept stripped rows included).
    if (isFullSync) {
      this.databaseManager.removeStaleCalendarEvents(
        "microsoft",
        calendar.id,
        events.map((event) => event.id),
        accountEmail
      );
    }
    if (toUpsert.length > 0) this.databaseManager.upsertCalendarEvents(toUpsert, accountEmail);
    if (toRemove.length > 0)
      this.databaseManager.removeCalendarEvents(toRemove, "microsoft", calendar.id, accountEmail);
    if (deltaLink) {
      this.databaseManager.updateMicrosoftCalendarSyncToken(
        calendar.id,
        deltaLink,
        tokenExpiresAt,
        accountEmail
      );
    }
    this.databaseManager.syncCalendarContacts(
      "microsoft",
      accountEmail,
      contactsToUpsert,
      notContacts
    );
  }

  // Merges each stripped occurrence with its series master (fetched once per
  // series, through its calendar — /me/events/{id} 404s for shared calendars);
  // the occurrence's own id/start/end win. A failed master fetch leaves its
  // occurrences bare instead of failing the calendar's sync; _syncCalendar
  // decides whether a bare stub may be written.
  async _backfillStrippedOccurrences(items, calendar, signal = this._syncAbort.signal) {
    signal.throwIfAborted();
    const masterIds = new Set(
      items.filter(isStrippedOccurrence).map((item) => item.seriesMasterId)
    );
    if (masterIds.size === 0) return items;

    const calendarPath = encodeURIComponent(calendar.id);
    const masters = new Map();
    for (const id of masterIds) {
      try {
        const master = await this._apiGet(
          `/me/calendars/${calendarPath}/events/${encodeURIComponent(id)}?$select=${SERIES_MASTER_FIELDS}`,
          calendar.account_email,
          signal
        );
        signal.throwIfAborted();
        masters.set(id, master);
      } catch (err) {
        signal.throwIfAborted();
        if (err?.needsReconnect) throw err;
        debugLogger.error(
          "Error fetching series master",
          { seriesMasterId: id, error: err.message },
          "mcal"
        );
      }
    }

    return items.map((item) => {
      const master = isStrippedOccurrence(item) ? masters.get(item.seriesMasterId) : null;
      return master ? { ...master, ...item } : item;
    });
  }

  _mapEvent(item, calendar) {
    const attendees = item.attendees || [];
    const accountEmail = (calendar.account_email || "").toLowerCase();
    return {
      id: item.id,
      calendar_id: calendar.id,
      provider: "microsoft",
      summary: item.subject || null,
      start_time: normalizeGraphDateTime(item.start, item.isAllDay),
      end_time: normalizeGraphDateTime(item.end, item.isAllDay),
      is_all_day: item.isAllDay,
      status: item.isCancelled ? "cancelled" : "confirmed",
      availability_status: AVAILABILITY_STATUS_BY_GRAPH[item.showAs] || "unknown",
      self_response_status: RESPONSE_STATUS_BY_GRAPH[item.responseStatus?.response] || "unknown",
      hangout_link:
        item.onlineMeeting?.joinUrl ||
        item.onlineMeetingUrl ||
        extractMeetingUrl([item.location?.displayName, item.bodyPreview]),
      conference_data: null,
      organizer_email: item.organizer?.emailAddress?.address || null,
      web_link: item.webLink || null,
      attendees_count: attendees.length,
      attendees_omitted:
        !Array.isArray(item.attendees) ||
        (item.hideAttendees === true && item.isOrganizer !== true),
      attendees: attendees.length
        ? JSON.stringify(
            attendees.map((a) => ({
              email: a.emailAddress?.address || null,
              displayName: a.emailAddress?.name || null,
              responseStatus: RESPONSE_STATUS_BY_GRAPH[a.status?.response] || "needsAction",
              self: (a.emailAddress?.address || "").toLowerCase() === accountEmail,
              ...(a.type === "resource" ? { resource: true } : {}),
            }))
          )
        : null,
    };
  }

  onWakeFromSleep() {
    if (!this.syncRunner.timer) return;
    const signal = this._syncAbort.signal;
    this.syncEvents(signal)
      .then(() => {
        if (!signal.aborted) this.syncRunner.notifySuccess();
      })
      .catch((err) => {
        if (!signal.aborted)
          debugLogger.error("Post-wake sync failed", { error: err.message }, "mcal");
      });
  }

  syncOnFocus() {
    if (!this.isConnected() || !this.syncRunner.timer) return;
    this.syncRunner.syncOnFocus();
  }

  async setPrimaryOnly(value) {
    const signal = this._syncAbort.signal;
    if (this.primaryOnly === value) return;
    const restoring = this.primaryOnly === null;
    this.primaryOnly = value;
    if (!this.isConnected()) return;

    // The default needs no second provider request at launch when the
    // saved selection already contains only primary calendars.
    if (
      restoring &&
      value &&
      this.databaseManager.getSelectedMicrosoftCalendars().every((c) => c.is_primary)
    )
      return;

    await this.fetchCalendars(null, signal);
    signal.throwIfAborted();
    if (!restoring) this.reminderScheduler.reset("microsoft");
    await this.syncEvents(signal);
    signal.throwIfAborted();
    this.reminderScheduler.scheduleNextMeeting();
    broadcastToWindows("mcal-events-synced", {});
  }

  _loadAccounts() {
    const accounts = this.databaseManager.getMicrosoftAccounts();
    this.accounts.clear();
    for (const account of accounts) {
      this.accounts.set(account.email, account);
    }
  }

  _getAccountEmails() {
    return Array.from(this.accounts.keys());
  }

  // Attendee lists address the user by their primary SMTP address or an
  // alias, which can differ from the sign-in name the account is stored under.
  async _refreshOwnAddresses(email, signal = this._syncAbort.signal) {
    try {
      const me = await this._apiGet(
        "/me?$select=mail,userPrincipalName,proxyAddresses",
        email,
        signal
      );
      signal.throwIfAborted();
      const aliases = (me.proxyAddresses || [])
        .filter((entry) => /^smtp:/i.test(entry))
        .map((entry) => entry.slice("smtp:".length));
      const addresses = [me.mail, me.userPrincipalName, ...aliases]
        .filter((address) => typeof address === "string" && address.includes("@"))
        .map((address) => address.toLowerCase());
      const ownAddresses = [...new Set(addresses)];
      this.databaseManager.saveMicrosoftOwnAddresses(email, ownAddresses);
      // Syncs before this lookup may have stored an alias as a contact.
      this.databaseManager.syncCalendarContacts("microsoft", email, [], ownAddresses);
    } catch (err) {
      signal.throwIfAborted();
      if (this._flagIfLoginGone(email, err)) return;
      debugLogger.warn(
        "Error fetching Microsoft account addresses",
        { email, error: err.message },
        "mcal"
      );
    }
  }

  // calendarView/delta expands recurrences into occurrences and returns a
  // deltaLink for incremental syncs (stored in microsoft_calendars.sync_token).
  _deltaUrl(calendarId) {
    const params = new URLSearchParams({
      startDateTime: new Date(Date.now() - CALENDAR_LOOKBACK_MS).toISOString(),
      endDateTime: new Date(Date.now() + DELTA_WINDOW_MS).toISOString(),
    });
    return `/me/calendars/${encodeURIComponent(calendarId)}/calendarView/delta?${params.toString()}`;
  }

  _broadcastAccountsChanged(accounts = this.getAccounts()) {
    broadcastToWindows("mcal-connection-changed", { accounts });
  }

  async _apiGet(path, accountEmail, signal = this._syncAbort.signal) {
    const urlString = path.startsWith("http") ? path : `${GRAPH_API_BASE}${path}`;
    for (let attempt = 0; attempt < 2; attempt++) {
      signal.throwIfAborted();
      const accessToken = await this.oauth.getValidAccessToken(accountEmail, {
        forceRefresh: attempt > 0,
      });
      signal.throwIfAborted();

      const response = await net.fetch(urlString, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Prefer: 'outlook.timezone="UTC"',
        },
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
        useSessionCookies: false,
      });
      const text = await response.text();
      signal.throwIfAborted();
      if (response.status === 401 && attempt === 0) continue;
      let parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        // Error statuses can arrive with empty or non-JSON bodies; surface the
        // status below instead of masking it as a parse failure.
      }
      if (response.status >= 400) {
        const err = new Error(parsed?.error?.message || `API error ${response.status}`);
        err.statusCode = response.status;
        throw err;
      }
      if (parsed === null) {
        throw new Error(`Invalid JSON response: ${text.slice(0, 200)}`);
      }
      return parsed;
    }
  }
}

module.exports = MicrosoftCalendarManager;
module.exports.normalizeGraphDateTime = normalizeGraphDateTime;
