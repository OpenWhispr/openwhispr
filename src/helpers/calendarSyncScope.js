// Account switches and policy stops retire all requests. Disconnecting or
// replacing one login must leave other logins and open consent flows alone.
class CalendarSyncScope extends AbortController {
  constructor() {
    super();
    this.logins = new Map();
  }

  forLogin(email, parent = this.signal) {
    if (!this.logins.has(email)) this.logins.set(email, new AbortController());
    return AbortSignal.any([parent, this.logins.get(email).signal]);
  }

  retire(email) {
    this.logins.get(email)?.abort();
    this.logins.delete(email);
  }

  // Capture the login for every cached cursor before the first await.
  calendars(rows, parent) {
    return rows.map((calendar) => ({
      calendar,
      signal: this.forLogin(calendar.account_email, parent),
    }));
  }
}

module.exports = CalendarSyncScope;
