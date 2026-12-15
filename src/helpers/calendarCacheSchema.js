const CALENDAR_SCHEMA = {
  google_calendars: `CREATE TABLE IF NOT EXISTS google_calendars (
    id TEXT NOT NULL,
    summary TEXT NOT NULL,
    description TEXT,
    is_primary INTEGER NOT NULL DEFAULT 0,
    background_color TEXT,
    is_selected INTEGER NOT NULL DEFAULT 1,
    sync_token TEXT,
    sync_token_expires_at INTEGER,
    account_email TEXT NOT NULL DEFAULT '',
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, account_email)
  )`,
  microsoft_calendars: `CREATE TABLE IF NOT EXISTS microsoft_calendars (
    id TEXT NOT NULL,
    summary TEXT NOT NULL,
    background_color TEXT,
    is_selected INTEGER NOT NULL DEFAULT 1,
    is_primary INTEGER NOT NULL DEFAULT 0,
    sync_token TEXT,
    sync_token_expires_at INTEGER,
    account_email TEXT NOT NULL DEFAULT '',
    kept_for_notes INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, account_email)
  )`,
  calendar_events: `CREATE TABLE IF NOT EXISTS calendar_events (
    id TEXT NOT NULL,
    calendar_id TEXT NOT NULL,
    provider TEXT NOT NULL DEFAULT 'google',
    account_email TEXT NOT NULL DEFAULT '',
    attendees TEXT,
    attendees_omitted INTEGER NOT NULL DEFAULT 0,
    organizer_self INTEGER NOT NULL DEFAULT 0,
    web_link TEXT,
    summary TEXT,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    is_all_day INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'confirmed',
    availability_status TEXT NOT NULL DEFAULT 'unknown',
    self_response_status TEXT NOT NULL DEFAULT 'unknown',
    hangout_link TEXT,
    conference_data TEXT,
    organizer_email TEXT,
    attendees_count INTEGER DEFAULT 0,
    synced_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (id, provider, account_email, calendar_id)
  )`,
};

// Legacy calendar lists could change a calendar's owner without fetching
// its events. Google links carry the syncing login (see eventWebLink).
// If that login still exists, keep its historical copy even if a different
// login last fetched the calendar list. It stays hidden until the right
// calendar returns. Without the link only a primary identifies its login,
// unless nothing can be mixed up: on a device with one Google login every
// copy is that login's, even one whose calendar row is gone or names none.
function legacyGoogleEventOwner(calendarId, email, isPrimary, webLink, onlyLogin) {
  if (webLink) {
    try {
      const login = new URL(webLink).searchParams.get("authuser");
      if (login) return login;
    } catch {
      // Older caches can contain a non-URL link.
    }
  }
  return isPrimary || calendarId === email || onlyLogin ? email : null;
}

// Run after the individual legacy columns have been added. Public IDs and
// notes.calendar_event_id stay unchanged even when a copy needs a fresh sync.
function migrateCalendarCache(db) {
  db.transaction(() => {
    for (const [table, schema] of Object.entries(CALENDAR_SCHEMA)) {
      const columns = db.pragma(`table_info(${table})`);
      if (columns.some(({ name, pk }) => name === "account_email" && pk)) continue;
      db.exec(`ALTER TABLE ${table} RENAME TO old_cache`);
      db.exec(schema);
      const fields = columns.filter(({ name }) => name !== "account_email").map(({ name }) => name);
      if (table === "calendar_events") {
        db.function("legacy_google_owner", { deterministic: true }, legacyGoogleEventOwner);
      }
      const email =
        table === "calendar_events"
          ? `CASE provider
             WHEN 'google' THEN COALESCE((
               SELECT login.google_email FROM google_calendars cal
               JOIN google_calendar_tokens login ON login.google_email =
                 legacy_google_owner(
                   cal.id, cal.account_email, cal.is_primary, old_cache.web_link,
                   (SELECT COUNT(*) FROM google_calendar_tokens) = 1
                 )
               WHERE cal.id = old_cache.calendar_id
             ), (
               SELECT google_email FROM google_calendar_tokens
               WHERE (SELECT COUNT(*) FROM google_calendar_tokens) = 1
                 AND legacy_google_owner(NULL, google_email, 0, old_cache.web_link, 1) = google_email
             ))
             WHEN 'microsoft' THEN (SELECT account_email FROM microsoft_calendars WHERE id = old_cache.calendar_id)
           END`
          : "account_email";
      db.exec(`INSERT INTO ${table} (${fields.join(", ")}, account_email)
               SELECT ${fields.join(", ")}, COALESCE(${email}, '') FROM old_cache;
               DROP TABLE old_cache`);
      if (table === "calendar_events") {
        // Copies no login can be named for. Rows in the sync window come
        // back with the next full sync under the same ID.
        db.exec("DELETE FROM calendar_events WHERE provider = 'google' AND account_email = ''");
      } else {
        // Incremental responses cannot restore copies overwritten by another login.
        db.exec(`UPDATE ${table} SET sync_token = NULL, sync_token_expires_at = NULL`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_events_by_calendar
               ON calendar_events(provider, account_email, calendar_id);
             CREATE UNIQUE INDEX IF NOT EXISTS idx_apple_event_id
               ON calendar_events(id) WHERE provider = 'apple'`);
  })();
}

module.exports = { CALENDAR_SCHEMA, migrateCalendarCache };
