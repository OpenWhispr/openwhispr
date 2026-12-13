// Account switches and policy stops retire all requests. Disconnecting or
// replacing one login must leave other logins and open consent flows alone.
class CalendarSyncScope extends AbortController {
  constructor() {
    super();
    this.logins = new Map();
    this.selection = new AbortController();
  }

  forLogin(email, parent = this.signal) {
    if (!this.logins.has(email)) this.logins.set(email, new AbortController());
    return AbortSignal.any([parent, this.logins.get(email).signal]);
  }

  retire(email) {
    this.logins.get(email)?.abort();
    this.logins.delete(email);
  }

  // Applying a new selection prunes rows and cursors before a fresh sync.
  // Retire older event requests without cancelling list or consent requests.
  resetSelection() {
    this.selection.abort();
    this.selection = new AbortController();
  }

  forCalendar(calendar, parent) {
    return AbortSignal.any([this.forLogin(calendar.account_email, parent), this.selection.signal]);
  }

  // Capture the login and selection for every cursor before the first await.
  calendars(rows, parent) {
    return rows.map((calendar) => ({
      calendar,
      signal: this.forCalendar(calendar, parent),
    }));
  }
}

module.exports = CalendarSyncScope;
