import 'expo-sqlite/localStorage/install';
import * as SQLite from 'expo-sqlite';
import { randomUUID } from '@/lib/uuid';

const rawDb = SQLite.openDatabaseSync('openwhispr_notes.db');

const LEGACY_DICTIONARY_KEY = 'openwhispr_dictionary';

function tryAlter(statement: string) {
  try {
    rawDb.execSync(statement);
  } catch {
    // Column already exists
  }
}

function columnExists(table: string, column: string): boolean {
  const rows = rawDb.getAllSync<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.some((r) => r.name === column);
}

function addColumnIfMissing(table: string, column: string, definition: string): void {
  if (columnExists(table, column)) return;
  tryAlter(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

// One-shot migration: legacy `openwhispr_dictionary` localStorage payload → SQLite.
// Wrapped in a transaction so a single bad row (e.g., lower(word) duplicate
// against the partial unique index) doesn't abort the entire payload and leave
// behind a half-migrated state plus a deleted legacy key.
function migrateDictionaryFromLocalStorage(): void {
  const raw = localStorage.getItem(LEGACY_DICTIONARY_KEY);
  if (!raw) return;

  const existing = rawDb.getAllSync<{ count: number }>(
    'SELECT COUNT(*) as count FROM dictionary_entries',
  );
  if ((existing[0]?.count ?? 0) > 0) {
    localStorage.removeItem(LEGACY_DICTIONARY_KEY);
    return;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    localStorage.removeItem(LEGACY_DICTIONARY_KEY);
    return;
  }
  if (!Array.isArray(parsed)) {
    localStorage.removeItem(LEGACY_DICTIONARY_KEY);
    return;
  }

  type LegacyEntry = { word: string; source?: 'manual' | 'learned'; addedAt?: number | null };
  const nowSql = new Date().toISOString().replace('T', ' ').slice(0, 19);
  // INSERT OR IGNORE on (lower(word)) collisions — legacy data may have
  // duplicates that the new partial unique index would reject.
  const insertSql =
    'INSERT OR IGNORE INTO dictionary_entries (word, source, client_dict_id, pending_sync, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)';

  let committed = false;
  try {
    rawDb.execSync('BEGIN');
    for (const entry of parsed) {
      let word = '';
      let source: 'manual' | 'learned' = 'manual';
      // null preserves the "ancient entry, no addedAt" semantic that the
      // pre-Drizzle store used to exclude rows from "Recently Added".
      let createdAt: string | null = null;
      if (typeof entry === 'string') {
        word = entry.trim();
      } else if (entry && typeof entry === 'object') {
        const e = entry as LegacyEntry;
        if (typeof e.word !== 'string') continue;
        word = e.word.trim();
        if (e.source === 'learned') source = 'learned';
        if (typeof e.addedAt === 'number') {
          createdAt = new Date(e.addedAt).toISOString().replace('T', ' ').slice(0, 19);
        }
      }
      if (!word) continue;
      rawDb.runSync(insertSql, word, source, randomUUID(), createdAt, nowSql);
    }
    rawDb.execSync('COMMIT');
    committed = true;
  } catch {
    try {
      rawDb.execSync('ROLLBACK');
    } catch {
      // Already rolled back or transaction never opened.
    }
    // Leave the legacy key in place so the next launch can retry.
    return;
  }

  if (committed) {
    localStorage.removeItem(LEGACY_DICTIONARY_KEY);
  }
}

// Every install gets exactly one 'private' space (idempotent: only inserted
// when none exists yet), and every notes/folders row without a space defaults
// into it — both fresh rows created before this migration first ran, and any
// row a future addColumnIfMissing leaves NULL.
function seedPrivateSpaceAndBackfillSpaceId(): void {
  const existing = rawDb.getAllSync<{ count: number }>(
    "SELECT COUNT(*) as count FROM spaces WHERE kind = 'private'",
  );
  if ((existing[0]?.count ?? 0) === 0) {
    rawDb.runSync(
      "INSERT INTO spaces (client_space_id, kind, name, sort_order, sync_status) VALUES (?, 'private', 'Personal', 0, 'synced')",
      randomUUID(),
    );
  }

  const privateSpace = rawDb.getAllSync<{ id: number }>(
    "SELECT id FROM spaces WHERE kind = 'private' LIMIT 1",
  );
  const privateSpaceId = privateSpace[0]?.id;
  // Guards a corrupt/edge-case DB state; the insert above should always
  // produce exactly one row by this point.
  if (privateSpaceId == null) return;

  rawDb.runSync('UPDATE notes SET space_id = ? WHERE space_id IS NULL', privateSpaceId);
  rawDb.runSync('UPDATE folders SET space_id = ? WHERE space_id IS NULL', privateSpaceId);
}

export function runMigrations(): void {
  rawDb.execSync(`
    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      is_default INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS notes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL DEFAULT 'Untitled',
      content TEXT NOT NULL DEFAULT '',
      folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
      note_type TEXT DEFAULT 'personal',
      source_file TEXT,
      audio_duration_seconds REAL,
      enhanced_content TEXT,
      enhancement_prompt TEXT,
      enhanced_at_content_hash TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      prompt TEXT NOT NULL,
      is_default INTEGER DEFAULT 0,
      sort_order INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS dictionary_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      word TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','learned')),
      client_dict_id TEXT,
      remote_id TEXT,
      deleted_at TEXT,
      pending_sync INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS snippets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      trigger TEXT NOT NULL,
      replacement TEXT NOT NULL,
      client_snippet_id TEXT,
      remote_id TEXT,
      deleted_at TEXT,
      pending_sync INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS chat_conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      text TEXT NOT NULL,
      steps_json TEXT,
      sources_json TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_chat_messages_conversation ON chat_messages(conversation_id, created_at);

    CREATE TABLE IF NOT EXISTS transcript_segments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      speaker_label TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      client_id TEXT,
      remote_id TEXT,
      deleted_at TEXT,
      pending_sync INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS speakers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_id INTEGER NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      speaker_label TEXT NOT NULL,
      display_name TEXT,
      profile_id INTEGER,
      color TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      speaker_status TEXT,
      speaker_locked INTEGER NOT NULL DEFAULT 0,
      speaker_lock_source TEXT,
      client_id TEXT,
      remote_id TEXT,
      deleted_at TEXT,
      pending_sync INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS speaker_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      display_name TEXT NOT NULL,
      email TEXT,
      is_owner INTEGER NOT NULL DEFAULT 0 CHECK (is_owner IN (0, 1)),
      embedding BLOB NOT NULL,
      sample_count INTEGER NOT NULL DEFAULT 1,
      consent_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS google_calendar_accounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      google_subject TEXT NOT NULL,
      owner_user_id TEXT,
      credential_ref TEXT,
      email TEXT,
      display_name TEXT,
      granted_scopes TEXT,
      status TEXT NOT NULL DEFAULT 'connected' CHECK (status IN ('connected','needs_reconnect','error')),
      last_sync_at TEXT,
      last_error TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS google_calendars (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES google_calendar_accounts(id) ON DELETE CASCADE,
      google_calendar_id TEXT NOT NULL,
      summary TEXT,
      is_primary INTEGER NOT NULL DEFAULT 0,
      access_role TEXT,
      selected INTEGER NOT NULL DEFAULT 0,
      deleted_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS google_calendar_sync_state (
      account_id INTEGER NOT NULL REFERENCES google_calendar_accounts(id) ON DELETE CASCADE,
      resource_type TEXT NOT NULL CHECK (resource_type IN ('calendar_list')),
      sync_token TEXT,
      updated_at TEXT DEFAULT (datetime('now')),
      CONSTRAINT pk_google_calendar_sync_state PRIMARY KEY (account_id, resource_type)
    );

    CREATE TABLE IF NOT EXISTS google_calendar_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES google_calendar_accounts(id) ON DELETE CASCADE,
      calendar_local_id INTEGER NOT NULL REFERENCES google_calendars(id) ON DELETE CASCADE,
      google_calendar_id TEXT NOT NULL,
      google_event_id TEXT NOT NULL,
      ical_uid TEXT,
      summary TEXT,
      description TEXT,
      location TEXT,
      start_at TEXT NOT NULL,
      end_at TEXT NOT NULL,
      all_day INTEGER NOT NULL DEFAULT 0,
      status TEXT,
      organizer_email TEXT,
      creator_email TEXT,
      attendees_json TEXT,
      updated TEXT,
      html_link TEXT,
      event_type TEXT,
      transparency TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    -- A space is a shared container inside a workspace; kind='private' is the
    -- device-local personal space every install seeds exactly one of (below).
    CREATE TABLE IF NOT EXISTS spaces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_space_id TEXT NOT NULL,
      cloud_space_id TEXT,
      workspace_id TEXT,
      workspace_name TEXT,
      kind TEXT NOT NULL CHECK (kind IN ('private','team')),
      name TEXT NOT NULL,
      emoji TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      my_role TEXT,
      member_count INTEGER NOT NULL DEFAULT 0,
      teams TEXT,
      sync_status TEXT NOT NULL DEFAULT 'synced' CHECK (sync_status IN ('synced','pending')),
      deleted_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS folder_delete_journal (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      folder_id INTEGER NOT NULL,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('folder','note')),
      entity_id INTEGER NOT NULL,
      original_deleted_at TEXT,
      original_pending_sync INTEGER NOT NULL,
      original_updated_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_folder_delete_journal_entity
      ON folder_delete_journal(entity_type, entity_id);
    CREATE INDEX IF NOT EXISTS idx_folder_delete_journal_folder
      ON folder_delete_journal(folder_id);
  `);

  // Add columns that may be missing on existing installs
  addColumnIfMissing('notes', 'note_type', "TEXT DEFAULT 'personal'");
  addColumnIfMissing('notes', 'source_file', 'TEXT');
  addColumnIfMissing('notes', 'audio_duration_seconds', 'REAL');
  addColumnIfMissing('notes', 'enhanced_content', 'TEXT');
  addColumnIfMissing('notes', 'enhancement_prompt', 'TEXT');
  addColumnIfMissing('notes', 'enhanced_at_content_hash', 'TEXT');
  addColumnIfMissing('folders', 'sort_order', 'INTEGER DEFAULT 0');

  // Cloud sync additive migrations
  const needsPrivateFolderPlacement = !columnExists('folders', 'private_workspace_id');
  addColumnIfMissing('folders', 'private_workspace_id', 'TEXT');
  addColumnIfMissing('folders', 'client_folder_id', 'TEXT');
  addColumnIfMissing('folders', 'remote_id', 'TEXT');
  addColumnIfMissing('folders', 'deleted_at', 'TEXT');
  addColumnIfMissing('folders', 'pending_sync', 'INTEGER NOT NULL DEFAULT 0');
  // SQLite forbids function defaults (datetime('now')) in ALTER TABLE ADD COLUMN.
  // The CREATE TABLE above carries the default for fresh installs; for existing
  // rows, our repository writes updated_at explicitly on every insert/update.
  addColumnIfMissing('folders', 'updated_at', 'TEXT');

  const needsPrivateNotePlacement = !columnExists('notes', 'private_workspace_id');
  addColumnIfMissing('notes', 'private_workspace_id', 'TEXT');
  addColumnIfMissing('notes', 'client_note_id', 'TEXT');
  addColumnIfMissing('notes', 'remote_id', 'TEXT');
  addColumnIfMissing('notes', 'deleted_at', 'TEXT');
  addColumnIfMissing('notes', 'pending_sync', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('notes', 'is_private', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('notes', 'diarization_enabled', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('notes', 'expected_speaker_count', 'INTEGER');
  addColumnIfMissing('notes', 'transcription_status', "TEXT DEFAULT 'idle'");
  addColumnIfMissing('notes', 'calendar_event_id', 'TEXT');
  addColumnIfMissing('notes', 'participants', 'TEXT');
  addColumnIfMissing('notes', 'transcript', 'TEXT');

  // Spaces: scope columns on notes/folders (no REFERENCES clause — ALTER-added
  // columns stay plain, matching the rest of this file; FK enforcement is off
  // regardless since foreign_keys is never pragma'd on).
  addColumnIfMissing('spaces', 'workspace_name', 'TEXT');
  addColumnIfMissing('notes', 'space_id', 'INTEGER');
  addColumnIfMissing('folders', 'space_id', 'INTEGER');
  addColumnIfMissing('notes', 'owner_user_id', 'TEXT');
  addColumnIfMissing('notes', 'updated_by_user_id', 'TEXT');
  addColumnIfMissing('notes', 'cloud_updated_at', 'TEXT');
  addColumnIfMissing('notes', 'conflict_server_note', 'TEXT');
  addColumnIfMissing('notes', 'left_team', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('notes', 'push_attempts', 'INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing('notes', 'push_retry_at', 'TEXT');
  const needsTranscriptRepush = !columnExists('notes', 'recording_started_at');
  addColumnIfMissing('notes', 'recording_started_at', 'INTEGER');
  addColumnIfMissing('transcript_segments', 'untimed', 'INTEGER NOT NULL DEFAULT 0');
  // Builds before this column uploaded a line with no speaker as the user's microphone, and no
  // line with a time. Such a note still holds its unlabelled lines here, so its transcript is
  // queued once more and the cloud copy is rewritten.
  if (needsTranscriptRepush)
    rawDb.runSync(
      `UPDATE transcript_segments SET pending_sync = 1
       WHERE deleted_at IS NULL AND note_id IN (
         SELECT n.id FROM notes n
         WHERE n.remote_id IS NOT NULL AND n.deleted_at IS NULL AND n.is_private = 0
           AND n.conflict_server_note IS NULL
           AND COALESCE(n.transcription_status, 'idle') IN ('idle', 'done')
           AND n.transcript LIKE '%"source":"mic"%'
           AND n.transcript NOT LIKE '%"timestamp":%'
           AND EXISTS (
             SELECT 1 FROM transcript_segments s
             WHERE s.note_id = n.id AND s.speaker_label IS NULL AND s.deleted_at IS NULL
           )
       )`,
    );
  addColumnIfMissing('dictionary_entries', 'shared_at', 'TEXT');
  addColumnIfMissing('dictionary_entries', 'shared_at_cleared', 'INTEGER NOT NULL DEFAULT 0');
  // Coming up leaves out Focus time, Out of office and free blocks. Rows synced before these were
  // kept stay NULL and count as meetings until the next event sync rewrites them.
  // Legacy connections have no trustworthy owner. Only Google reauthorization claims them.
  addColumnIfMissing('google_calendar_accounts', 'owner_user_id', 'TEXT');
  addColumnIfMissing('google_calendar_accounts', 'credential_ref', 'TEXT');
  addColumnIfMissing('google_calendar_events', 'event_type', 'TEXT');
  addColumnIfMissing('google_calendar_events', 'transparency', 'TEXT');

  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_client_id ON folders(client_folder_id) WHERE client_folder_id IS NOT NULL',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_folders_pending_sync ON folders(pending_sync) WHERE pending_sync = 1',
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_client_id ON notes(client_note_id) WHERE client_note_id IS NOT NULL',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_notes_pending_sync ON notes(pending_sync) WHERE pending_sync = 1',
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_dictionary_client_id ON dictionary_entries(client_dict_id) WHERE client_dict_id IS NOT NULL',
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_dictionary_word_lower ON dictionary_entries(lower(word)) WHERE deleted_at IS NULL',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_dictionary_pending_sync ON dictionary_entries(pending_sync) WHERE pending_sync = 1',
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_snippets_client_id ON snippets(client_snippet_id) WHERE client_snippet_id IS NOT NULL',
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_snippets_trigger_lower ON snippets(lower(trigger)) WHERE deleted_at IS NULL',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_snippets_pending_sync ON snippets(pending_sync) WHERE pending_sync = 1',
  );
  tryAlter('CREATE INDEX IF NOT EXISTS idx_segments_note ON transcript_segments(note_id)');
  tryAlter('CREATE INDEX IF NOT EXISTS idx_speakers_note ON speakers(note_id)');
  // Each note's transcript as one text, for search. Trigrams let a LIKE find any part of a word,
  // as search already does in titles and text, and detail=none keeps the index a fraction of the
  // text's size. Not tryAlter: without this table every transcript write would fail.
  rawDb.execSync(
    "CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(transcript_text, tokenize='trigram', detail=none)",
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_speaker_profiles_owner ON speaker_profiles(is_owner) WHERE is_owner = 1',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_speaker_profiles_email ON speaker_profiles(email) WHERE email IS NOT NULL',
  );
  rawDb.execSync(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_google_calendar_accounts_owner_subject
      ON google_calendar_accounts(owner_user_id, google_subject);
    DROP INDEX IF EXISTS idx_google_calendar_accounts_subject;
  `);
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_google_calendars_account_calendar ON google_calendars(account_id, google_calendar_id)',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_google_calendars_account_selected ON google_calendars(account_id, selected)',
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_google_calendar_events_account_calendar_event ON google_calendar_events(account_id, google_calendar_id, google_event_id)',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_google_calendar_events_account_start ON google_calendar_events(account_id, start_at)',
  );
  tryAlter(
    'CREATE INDEX IF NOT EXISTS idx_google_calendar_events_calendar_window ON google_calendar_events(calendar_local_id, start_at, end_at)',
  );
  tryAlter('CREATE TABLE IF NOT EXISTS sync_state (key TEXT PRIMARY KEY, value TEXT)');
  // Refresh metadata before any default-folder name adoption on the next consented sync.
  if (needsPrivateFolderPlacement)
    rawDb.runSync("DELETE FROM sync_state WHERE key = 'folders.last_sync_at'");
  // This build asks the API for every workspace's Private (private-workspace-placement). Rows
  // an older build's cursors passed while the API hid them come back on the next personal pull.
  if (needsPrivateNotePlacement)
    rawDb.runSync(
      "DELETE FROM sync_state WHERE key IN ('folders.last_sync_at', 'notes.last_sync_at')",
    );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_client_space_id ON spaces(client_space_id)',
  );
  tryAlter(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_cloud_space_id ON spaces(cloud_space_id) WHERE cloud_space_id IS NOT NULL',
  );

  migrateDictionaryFromLocalStorage();

  // Seed default data
  rawDb.execSync(`
    INSERT OR IGNORE INTO folders (id, name, is_default, sort_order) VALUES (1, 'Personal', 1, 0);
    INSERT OR IGNORE INTO folders (id, name, is_default, sort_order) VALUES (2, 'Meetings', 1, 1);

    INSERT OR IGNORE INTO actions (id, name, description, prompt, is_default)
    VALUES (
      1,
      'Generate Notes',
      'Turn rough dictation into clean, structured notes',
      'Transform the provided content into clean, well-structured notes in markdown. Preserve the user''s intent and all substantive information. Remove filler, small talk, false starts, and redundant content. For personal notes, improve grammar and structure for readability. For meeting transcripts, extract key discussion points, decisions, action items, and follow-ups.',
      1
    );

    UPDATE actions
    SET name = 'Generate Notes',
        description = 'Turn rough dictation into clean, structured notes',
        prompt = 'Transform the provided content into clean, well-structured notes in markdown. Preserve the user''s intent and all substantive information. Remove filler, small talk, false starts, and redundant content. For personal notes, improve grammar and structure for readability. For meeting transcripts, extract key discussion points, decisions, action items, and follow-ups.',
        updated_at = datetime('now')
    WHERE id = 1 AND name = 'Clean Up Notes' AND is_default = 1;
  `);

  // Ensure sort_order is set for existing Personal folder
  rawDb.execSync('UPDATE folders SET sort_order = 0 WHERE id = 1');

  seedPrivateSpaceAndBackfillSpaceId();
}
