const { net } = require("electron");
const debugLogger = require("./debugLogger");
const GoogleCalendarOAuth = require("./googleCalendarOAuth");
const CalendarSyncScope = require("./calendarSyncScope");
const CalendarSyncInterval = require("./calendarSyncInterval");
const { CALENDAR_LOOKBACK_MS } = require("./calendarCacheWindow");
const { extractMeetingUrl } = require("./meetingJoinUrl");
const { broadcastToWindows } = require("./windowBroadcast");

const CALENDAR_API_BASE = "https://www.googleapis.com/calendar/v3";
const ALL_DAY_TIMEZONE_PADDING_MS = 48 * 60 * 60 * 1000;

// Sync tokens pin the full sync's timeMin/timeMax window, so discard them
// after a day to keep the lookahead covering the 31-day availability horizon.
const SYNC_LOOKAHEAD_MS = 33 * 24 * 60 * 60 * 1000;
const SYNC_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const GOOGLE_RESPONSE_STATUSES = new Set(["accepted", "declined", "tentative", "needsAction"]);

function googleAttendeesOmitted(item, accessRole, userIsOrganizer) {
  // events.list supplies the visibility of the calendar on each response page.
  // Private event details may be redacted even without attendeesOmitted.
  const privateDetailsHidden =
    (accessRole === "reader" || accessRole === "writerWithoutPrivateAccess") &&
    (item.visibility === "private" ||
      item.visibility === "confidential" ||
      (!item.organizer && !item.attendees && !item.summary));
  return (
    accessRole === "freeBusyReader" ||
    accessRole === "none" ||
    privateDetailsHidden ||
    item.attendeesOmitted === true ||
    (item.guestsCanSeeOtherGuests === false && !userIsOrganizer) ||
    Boolean(item.attendees?.some((attendee) => attendee.additionalGuests > 0))
  );
}

// The browser opens an event link under its default Google account, so with
// several signed in it finds no such event; authuser picks the calendar's own.
function eventWebLink(htmlLink, accountEmail) {
  if (!htmlLink) return null;
  if (!accountEmail) return htmlLink;
  try {
    const url = new URL(htmlLink);
    url.searchParams.set("authuser", accountEmail);
    return url.toString();
  } catch {
    return htmlLink;
  }
}

class GoogleCalendarManager {
  constructor(databaseManager, windowManager, reminderScheduler) {
    this.databaseManager = databaseManager;
    this.windowManager = windowManager;
    this.reminderScheduler = reminderScheduler;
    this.oauth = new GoogleCalendarOAuth(databaseManager);
    this.accounts = new Map();
    // Until settings arrive, preserve saved selections and default only new
    // calendars to primary. Pruning earlier can erase linked history.
    this.primaryOnly = null;
    this._syncAbort = new CalendarSyncScope();
    this.syncRunner = new CalendarSyncInterval(() => this.syncEvents(), {
      intervalMs: 2 * 60 * 1000,
      maxIntervalMs: 30 * 60 * 1000,
      logScope: "gcal",
    });
  }

  start() {
    this._started = true;
    const signal = this._syncAbort.signal;
    this._loadAccounts();
    if (this.accounts.size === 0) return;

    this.fetchCalendars(null, signal)
      .then(() => this.syncEvents(signal))
      .catch((err) => {
        if (!signal.aborted)
          debugLogger.error("Initial calendar sync failed", { error: err.message }, "gcal");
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
    try {
      if (this._started) this.start();
      else this._loadAccounts();
    } finally {
      // Use the list just loaded. A failed read must still remove the
      // previous account's addresses and refresh its meetings in every window.
      this._broadcastAccountsChanged([...this.accounts.values()]);
      broadcastToWindows("gcal-events-synced", {});
      this.reminderScheduler.scheduleNextMeeting();
    }
  }

  isConnected() {
    return this.accounts.size > 0;
  }

  addAccount(email) {
    this.accounts.set(email, { email });
  }

  removeAccount(email) {
    this._syncAbort.retire(email);
    this.accounts.delete(email);
    this.databaseManager.removeGoogleAccount(email);
    this._broadcastAccountsChanged();

    if (this.accounts.size === 0) {
      this.syncRunner.stop();
      this.reminderScheduler.reset("google");
      this.reminderScheduler.scheduleNextMeeting();
    }
  }

  async startOAuth({ signal } = {}) {
    const scope = this._syncAbort;
    const result = await this.oauth.startOAuthFlow({ signal });
    signal?.throwIfAborted();
    // Saved for the account that started the connect; it must still be the
    // signed-in one.
    if (!this.databaseManager.getGoogleTokensByEmail(result.email)) {
      throw new Error("The OpenWhispr account changed before the calendar connected");
    }
    scope.retire(result.email);
    const syncSignal = scope.forLogin(result.email);
    this.addAccount(result.email);

    const followupSignal = signal ? AbortSignal.any([signal, syncSignal]) : syncSignal;
    try {
      await this.fetchCalendars(result.email, followupSignal);
      followupSignal.throwIfAborted();
      await this.syncEvents(followupSignal);
      followupSignal.throwIfAborted();
      this.reminderScheduler.scheduleNextMeeting();
      this.syncRunner.start();
      this._broadcastAccountsChanged();
    } catch (error) {
      if (!followupSignal.aborted) throw error;
      // The renderer must not add a login already removed or replaced, nor
      // one an account switch took out of scope while it synced.
      if (
        syncSignal.aborted &&
        (!scope.signal.aborted || !this.databaseManager.getGoogleTokensByEmail(result.email))
      ) {
        return { success: false, error: "oauth_cancelled" };
      }
    }

    return result;
  }

  async revokeTokens(accountId) {
    try {
      const tokens = this.databaseManager
        .getAllGoogleTokens()
        .filter((login) => accountId === undefined || login.account_id === accountId);
      // The refresh token: the access token has usually expired by now, and
      // Google refuses to revoke an expired one. Revoking either ends the grant.
      await Promise.allSettled(
        tokens.map((login) => this.oauth.revokeToken(login.refresh_token || login.access_token))
      );
      // A revoked grant can never sync again, so its login goes now: the
      // caller may stop before removing the account's rows (a sign-in that
      // changed meanwhile), which would otherwise keep it stored.
      const forgotten = this.databaseManager.forgetRevokedGoogleLogins?.(tokens) ?? [];
      for (const email of forgotten) {
        this._syncAbort.retire(email);
        this.accounts.delete(email);
      }
      if (forgotten.length > 0) this._broadcastAccountsChanged();
    } catch (err) {
      debugLogger.error("Error revoking Google tokens", { error: err.message }, "gcal");
    }
  }

  async revokeAllTokens() {
    await this.revokeTokens();
    this._clearAll();
  }

  // Reset app data only: every account's logins and what they synced.
  _clearAll() {
    this._haltSync();
    this.accounts.clear();
    this.databaseManager.clearGoogleCalendarData();
    this.reminderScheduler.reset("google");
    this.reminderScheduler.scheduleNextMeeting();
    this._broadcastAccountsChanged();
  }

  // Without an address, every login the signed-in account sees.
  disconnect(email) {
    const emails = email ? [email] : this.getAccounts().map((account) => account.email);
    for (const address of emails) this.removeAccount(address);
  }

  getConnectionStatus() {
    const accounts = this.databaseManager.getGoogleAccounts();
    return {
      connected: accounts.length > 0,
      accounts,
      // Backwards compat
      email: accounts[0]?.email || null,
    };
  }

  getAccounts() {
    return this.databaseManager.getGoogleAccounts();
  }

  async fetchCalendars(accountEmail = null, signal = this._syncAbort.signal) {
    const emails = accountEmail ? [accountEmail] : this._getAccountEmails();
    const allCalendars = [];

    const requests = emails.map((email) => ({
      email,
      loginSignal: this._syncAbort.forLogin(email, signal),
    }));
    for (const { email, loginSignal } of requests) {
      try {
        loginSignal.throwIfAborted();
        const data = await this._apiGet("/users/me/calendarList", email, loginSignal);
        loginSignal.throwIfAborted();
        const calendars = (data.items || []).map((item) => ({
          id: item.id,
          summary: item.summary,
          description: item.description || null,
          background_color: item.backgroundColor || null,
          is_primary: item.primary === true,
        }));
        this.databaseManager.saveGoogleCalendars(calendars, email, this.primaryOnly ?? true);
        allCalendars.push(...calendars);
      } catch (err) {
        signal.throwIfAborted();
        if (loginSignal.aborted) {
          if (emails.length === 1) throw err;
          continue;
        }
        debugLogger.error("Error fetching calendars", { email, error: err.message }, "gcal");
      }
    }

    signal.throwIfAborted();
    if (this.primaryOnly === null) return allCalendars;
    this.databaseManager.applyPrimaryOnlyToSelection(this.primaryOnly);
    this._syncAbort.resetSelection();
    this.databaseManager.removeEventsFromDeselectedCalendars("google");
    return allCalendars;
  }

  async syncEvents(signal = this._syncAbort.signal) {
    signal.throwIfAborted();
    const selectedCalendars = this.databaseManager.getSelectedCalendars();
    if (selectedCalendars.length === 0) return this.reminderScheduler.scheduleNextMeeting();

    const requests = this._syncAbort.calendars(selectedCalendars, signal);
    for (const { calendar, signal: loginSignal } of requests) {
      try {
        loginSignal.throwIfAborted();
        await this._syncCalendar(calendar, loginSignal);
      } catch (err) {
        signal.throwIfAborted();
        if (loginSignal.aborted) continue;
        debugLogger.error(
          "Error syncing calendar",
          { calendarId: calendar.id, error: err.message },
          "gcal"
        );
      }
    }

    signal.throwIfAborted();
    broadcastToWindows("gcal-events-synced", {});
    this.reminderScheduler.scheduleNextMeeting();
  }

  async _syncCalendar(calendar, signal = this._syncAbort.forCalendar(calendar)) {
    const accountEmail = calendar.account_email;

    const buildFullParams = () =>
      new URLSearchParams({
        singleEvents: "true",
        orderBy: "startTime",
        timeMin: new Date(Date.now() - CALENDAR_LOOKBACK_MS).toISOString(),
        timeMax: new Date(
          Date.now() + SYNC_LOOKAHEAD_MS + ALL_DAY_TIMEZONE_PADDING_MS
        ).toISOString(),
      });

    const hasFreshToken = Boolean(
      calendar.sync_token && calendar.sync_token_expires_at > Date.now()
    );
    let isFullSync = !hasFreshToken;
    let tokenExpiresAt = hasFreshToken
      ? calendar.sync_token_expires_at
      : Date.now() + SYNC_TOKEN_TTL_MS;
    let baseParams = isFullSync
      ? buildFullParams()
      : new URLSearchParams({
          singleEvents: "true",
          syncToken: calendar.sync_token,
        });
    let pageToken = null;
    let nextSyncToken = null;
    const allItems = [];

    while (true) {
      const params = new URLSearchParams(baseParams);
      if (pageToken) params.set("pageToken", pageToken);

      let data;
      try {
        data = await this._apiGet(
          `/calendars/${encodeURIComponent(calendar.id)}/events?${params.toString()}`,
          accountEmail,
          signal
        );
        signal.throwIfAborted();
      } catch (err) {
        signal.throwIfAborted();
        // 410 Gone means syncToken is invalid; fall back to full sync
        if (err.statusCode === 410 && !pageToken && !isFullSync) {
          isFullSync = true;
          tokenExpiresAt = Date.now() + SYNC_TOKEN_TTL_MS;
          baseParams = buildFullParams();
          continue;
        }
        throw err;
      }

      if (data.items) {
        for (const item of data.items) allItems.push({ item, accessRole: data.accessRole });
      }
      pageToken = data.nextPageToken || null;
      if (data.nextSyncToken) {
        nextSyncToken = data.nextSyncToken;
      }

      if (!pageToken) break;
    }

    const toUpsert = [];
    const toRemove = [];
    const contactsToUpsert = [];
    const notContacts = [];
    const ownEmail = (accountEmail || "").toLowerCase();
    // Google's self flag marks the calendar's owner: the user (possibly under
    // an alias) on their primary calendar, a colleague on a shared one.
    const selfIsUser = Boolean(calendar.is_primary) || calendar.id === accountEmail;

    for (const { item, accessRole } of allItems) {
      if (item.status === "cancelled") {
        toRemove.push(item.id);
        continue;
      }

      const isAllDay = !item.start?.dateTime;
      const userIsOrganizer =
        (selfIsUser && item.organizer?.self === true) ||
        item.organizer?.email?.toLowerCase() === ownEmail;
      const selfAttendee = selfIsUser
        ? item.attendees?.find((attendee) => attendee.self === true)
        : item.attendees?.find((attendee) => attendee.email?.toLowerCase() === ownEmail);
      toUpsert.push({
        id: item.id,
        calendar_id: calendar.id,
        provider: "google",
        summary: item.summary || null,
        start_time: item.start?.dateTime || item.start?.date,
        end_time: item.end?.dateTime || item.end?.date,
        is_all_day: isAllDay,
        status: item.status || "confirmed",
        availability_status: item.transparency === "transparent" ? "free" : "busy",
        self_response_status: GOOGLE_RESPONSE_STATUSES.has(selfAttendee?.responseStatus)
          ? selfAttendee.responseStatus
          : "unknown",
        hangout_link: item.hangoutLink || extractMeetingUrl([item.location, item.description]),
        conference_data: item.conferenceData ? JSON.stringify(item.conferenceData) : null,
        organizer_email: item.organizer?.email || null,
        web_link: eventWebLink(item.htmlLink, accountEmail),
        attendees_count: item.attendees?.length || 0,
        attendees_omitted: googleAttendeesOmitted(item, accessRole, userIsOrganizer),
        attendees: item.attendees
          ? JSON.stringify(
              item.attendees.map((a) => ({
                email: a.email,
                displayName: a.displayName || null,
                responseStatus: a.responseStatus || null,
                // Stored self means the user, as on Microsoft and Apple; on a
                // shared calendar Google's flag marks the calendar's owner.
                self: selfIsUser ? a.self === true : a.email?.toLowerCase() === ownEmail,
                ...(a.resource ? { resource: true } : {}),
              }))
            )
          : null,
      });

      if (item.attendees) {
        for (const a of item.attendees) {
          if (!a.email) continue;
          // Rooms and the user's own addresses aren't people to write to.
          const isUser = a.email.toLowerCase() === ownEmail || (a.self && selfIsUser);
          if (a.resource || isUser) notContacts.push(a.email);
          else contactsToUpsert.push({ email: a.email, displayName: a.displayName || null });
        }
      }
    }

    // A full sync has no incremental baseline, so deletions that happened
    // while the sync token was invalid never arrive as cancelled items —
    // prune what the fresh snapshot no longer contains.
    if (isFullSync) {
      this.databaseManager.removeStaleCalendarEvents(
        "google",
        calendar.id,
        toUpsert.map((event) => event.id),
        accountEmail
      );
    }
    if (toUpsert.length > 0) this.databaseManager.upsertCalendarEvents(toUpsert, accountEmail);
    if (toRemove.length > 0)
      this.databaseManager.removeCalendarEvents(toRemove, "google", calendar.id, accountEmail);
    if (nextSyncToken) {
      this.databaseManager.updateCalendarSyncToken(
        calendar.id,
        nextSyncToken,
        tokenExpiresAt,
        accountEmail
      );
    }
    this.databaseManager.syncCalendarContacts(
      "google",
      accountEmail,
      contactsToUpsert,
      notContacts
    );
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
          debugLogger.error("Post-wake sync failed", { error: err.message }, "gcal");
      });
  }

  syncOnFocus() {
    if (!this.isConnected() || !this.syncRunner.timer) return;
    this.syncRunner.syncOnFocus();
  }

  getCalendars() {
    return this.databaseManager.getGoogleCalendars();
  }

  async setCalendarSelection(calendarId, isSelected) {
    const signal = this._syncAbort.signal;
    this.databaseManager.updateCalendarSelection(calendarId, isSelected);
    this._syncAbort.resetSelection();
    if (!isSelected) this.databaseManager.removeEventsFromDeselectedCalendars("google");
    await this.syncEvents(signal);
    signal.throwIfAborted();
    this.syncRunner.notifySuccess();
    this.reminderScheduler.scheduleNextMeeting();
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
      this.databaseManager.getSelectedCalendars().every((c) => c.is_primary)
    )
      return;

    await this.fetchCalendars(null, signal);
    signal.throwIfAborted();
    if (!restoring) this.reminderScheduler.reset("google");
    await this.syncEvents(signal);
    signal.throwIfAborted();
    this.reminderScheduler.scheduleNextMeeting();
    broadcastToWindows("gcal-events-synced", {});
  }

  async getUpcomingEvents(windowMinutes, options) {
    return this.databaseManager.getUpcomingEvents(windowMinutes, options);
  }

  _loadAccounts() {
    const accounts = this.databaseManager.getGoogleAccounts();
    this.accounts.clear();
    for (const account of accounts) {
      this.accounts.set(account.email, account);
    }
  }

  _getAccountEmails() {
    return Array.from(this.accounts.keys());
  }

  _broadcastAccountsChanged(accounts = this.getAccounts()) {
    broadcastToWindows("gcal-connection-changed", { accounts });
  }

  async _apiGet(path, accountEmail = null, signal = this._syncAbort.signal) {
    signal.throwIfAborted();
    const accessToken = await this.oauth.getValidAccessToken(accountEmail);
    signal.throwIfAborted();
    const urlString = path.startsWith("http") ? path : `${CALENDAR_API_BASE}${path}`;

    const response = await net.fetch(urlString, {
      method: "GET",
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      useSessionCookies: false,
    });
    const text = await response.text();
    signal.throwIfAborted();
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

module.exports = GoogleCalendarManager;
