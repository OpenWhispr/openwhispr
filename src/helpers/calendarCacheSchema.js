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

// Run after the individual legacy columns have been added. Public IDs (including
// notes.calendar_event_id) stay unchanged. Old events belong to the only copy
// of their calendar we had; orphan rows stay unattributed and invisible.
function migrateCalendarCache(db) {
  db.transaction(() => {
    for (const [table, schema] of Object.entries(CALENDAR_SCHEMA)) {
      const columns = db.pragma(`table_info(${table})`);
      if (columns.some(({ name, pk }) => name === "account_email" && pk)) continue;
      db.exec(`ALTER TABLE ${table} RENAME TO old_cache`);
      db.exec(schema);
      const fields = columns.filter(({ name }) => name !== "account_email").map(({ name }) => name);
      // A subscriber could have overwritten another login's primary calendar
      // without replacing its events. Leave such copies hidden until resynced.
      const email =
        table === "calendar_events"
          ? `CASE provider
             WHEN 'google' THEN (
               SELECT account_email FROM google_calendars cal WHERE cal.id = old_cache.calendar_id
                 AND (cal.id = cal.account_email OR NOT EXISTS (
                   SELECT 1 FROM google_calendar_tokens WHERE google_email = cal.id
                 ))
             )
             WHEN 'microsoft' THEN (SELECT account_email FROM microsoft_calendars WHERE id = old_cache.calendar_id)
           END`
          : "account_email";
      db.exec(`INSERT INTO ${table} (${fields.join(", ")}, account_email)
               SELECT ${fields.join(", ")}, COALESCE(${email}, '') FROM old_cache;
               DROP TABLE old_cache`);
      if (table !== "calendar_events") {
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
