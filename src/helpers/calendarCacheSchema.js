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
// unless nothing can be mixed up: a device with one Google login, or an event
// the lister's own OpenWhispr account links from a personal note, which no
// later sync restores once it is past the window. Those fall back to the
// login that listed the calendar.
function legacyGoogleEventOwner(calendarId, email, isPrimary, webLink, fallBackToLister) {
  if (webLink) {
    try {
      const login = new URL(webLink).searchParams.get("authuser");
      if (login) return login;
    } catch {
      // Older caches can contain a non-URL link.
    }
  }
  return isPrimary || calendarId === email || fallBackToLister ? email : null;
}

// A live personal note (in a private space, never a teamspace, whose notes
// other accounts sync too) of the OpenWhispr account that owns the login that
// listed the calendar. A login whose owner is still unknown (a device several
// accounts used) matches nobody. A note with no account is its private
// space's, or the signed-out user's in the stand-in.
const LISTER_ACCOUNT_LINKS_EVENT = `EXISTS (
  SELECT 1 FROM notes
  JOIN spaces note_space ON note_space.id = notes.space_id AND note_space.kind = 'private'
  JOIN google_calendar_tokens lister ON lister.google_email = cal.account_email
   AND lister.legacy_unattributed = 0
  WHERE notes.calendar_event_id = old_cache.id AND notes.deleted_at IS NULL
    AND COALESCE(notes.account_id, note_space.account_id, '') = COALESCE(lister.account_id, '')
)`;

// Run after the individual legacy columns have been added, and after notes,
// spaces and the legacy login attribution (user_version 7) are in place,
// since the fallback above reads them. Public IDs and notes.calendar_event_id
// stay unchanged even when a copy needs a fresh sync.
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
                     OR ${LISTER_ACCOUNT_LINKS_EVENT}
                 )
               WHERE cal.id = old_cache.calendar_id
             ), (
               -- No calendar row, or none naming its login: with one Google
               -- login a meeting a live note links to can only be its own.
               SELECT google_email FROM google_calendar_tokens
               WHERE (SELECT COUNT(*) FROM google_calendar_tokens) = 1
                 AND NOT EXISTS (SELECT 1 FROM google_calendars named
                                  WHERE named.id = old_cache.calendar_id
                                    AND COALESCE(named.account_email, '') != '')
                 AND EXISTS (SELECT 1 FROM notes WHERE notes.calendar_event_id = old_cache.id
                               AND notes.deleted_at IS NULL)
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
