import Database from 'better-sqlite3';

type RawDb = InstanceType<typeof Database>;

// migrate.ts only ever calls execSync/runSync/getAllSync on its `rawDb` handle —
// wrap a real (in-memory) better-sqlite3 database behind that same surface so
// the mocked 'expo-sqlite' module below lets us exercise the REAL runMigrations()
// against a real SQL engine, instead of re-deriving its statements in the test.
function makeFakeExpoDb(raw: RawDb) {
  return {
    execSync: (sql: string): void => {
      raw.exec(sql);
    },
    runSync: (sql: string, ...params: unknown[]) => {
      const info = raw.prepare(sql).run(...params);
      return { changes: info.changes, lastInsertRowId: Number(info.lastInsertRowid) };
    },
    getAllSync: <T>(sql: string, ...params: unknown[]): T[] =>
      raw.prepare(sql).all(...params) as T[],
  };
}

function createFakeLocalStorage(): Storage {
  const store = new Map<string, string>();
  return {
    getItem: (key: string): string | null => store.get(key) ?? null,
    setItem: (key: string, value: string): void => {
      store.set(key, value);
    },
    removeItem: (key: string): void => {
      store.delete(key);
    },
    clear: (): void => {
      store.clear();
    },
    key: (index: number): string | null => Array.from(store.keys())[index] ?? null,
    get length(): number {
      return store.size;
    },
  };
}

describe('runMigrations — spaces', () => {
  let raw: RawDb;

  beforeEach(() => {
    jest.resetModules();
    raw = new Database(':memory:');
    globalThis.localStorage = createFakeLocalStorage();

    jest.doMock('expo-sqlite', () => ({
      openDatabaseSync: () => makeFakeExpoDb(raw),
    }));
    jest.doMock('expo-sqlite/localStorage/install', () => ({}));
  });

  afterEach(() => {
    raw.close();
    Reflect.deleteProperty(globalThis, 'localStorage');
    jest.dontMock('expo-sqlite');
    jest.dontMock('expo-sqlite/localStorage/install');
  });

  function loadMigrate(): typeof import('@/db/migrate') {
    return require('@/db/migrate') as typeof import('@/db/migrate');
  }

  // Mirrors migrate.ts's very first (pre-spaces) CREATE TABLE shape for
  // notes/folders — i.e. before any addColumnIfMissing columns exist — so the
  // "upgrade path" tests below simulate a genuinely pre-existing install
  // rather than an unrealistically bare table.
  function createLegacyNotesAndFolders(): void {
    raw.exec(`
      CREATE TABLE notes (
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

      CREATE TABLE folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        is_default INTEGER DEFAULT 0,
        sort_order INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))
      );
    `);
  }

  function privateSpaces(): Array<{
    id: number;
    client_space_id: string;
    name: string;
    kind: string;
    sort_order: number;
    sync_status: string;
  }> {
    return raw.prepare("SELECT * FROM spaces WHERE kind = 'private'").all() as never[];
  }

  it('fresh install: creates the spaces table and seeds exactly one private space', () => {
    const { runMigrations } = loadMigrate();
    runMigrations();

    const rows = privateSpaces();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Personal',
      kind: 'private',
      sort_order: 0,
      sync_status: 'synced',
    });
    expect(rows[0].client_space_id).toEqual(expect.any(String));
    expect(rows[0].client_space_id.length).toBeGreaterThan(0);
  });

  it('fresh install: default seeded folders/notes are backfilled into the private space', () => {
    const { runMigrations } = loadMigrate();
    runMigrations();

    const privateSpaceId = privateSpaces()[0].id;
    const folderSpaceIds = (
      raw.prepare('SELECT space_id FROM folders').all() as Array<{ space_id: number }>
    ).map((r) => r.space_id);
    // The migration seeds two default folders (Personal, Meetings); both must
    // resolve into the same private space.
    expect(folderSpaceIds.length).toBeGreaterThan(0);
    expect(folderSpaceIds.every((id) => id === privateSpaceId)).toBe(true);
  });

  it('upgrade path: notes/folders that predate this migration get backfilled to the private space', () => {
    // Simulate a device that installed before spaces existed: the pre-spaces
    // notes/folders shape, already populated with real data.
    createLegacyNotesAndFolders();
    raw.exec(`
      INSERT INTO folders (id, name, is_default, sort_order) VALUES (1, 'Personal', 1, 0);
      INSERT INTO notes (id, title, content, folder_id) VALUES (100, 'Pre-existing note', 'hello', 1);
    `);

    const { runMigrations } = loadMigrate();
    runMigrations();

    const privateSpaceId = privateSpaces()[0].id;
    const note = raw.prepare('SELECT space_id FROM notes WHERE id = 100').get() as {
      space_id: number;
    };
    const folder = raw.prepare('SELECT space_id FROM folders WHERE id = 1').get() as {
      space_id: number;
    };
    expect(note.space_id).toBe(privateSpaceId);
    expect(folder.space_id).toBe(privateSpaceId);
  });

  it('new note columns (owner/updated-by/cloud_updated_at/left_team) exist and default sanely after an upgrade', () => {
    createLegacyNotesAndFolders();
    raw.exec("INSERT INTO notes (id, title, content) VALUES (100, 'Pre-existing note', 'hello');");

    const { runMigrations } = loadMigrate();
    runMigrations();

    const note = raw.prepare('SELECT * FROM notes WHERE id = 100').get() as Record<string, unknown>;
    expect(note.owner_user_id).toBeNull();
    expect(note.updated_by_user_id).toBeNull();
    expect(note.cloud_updated_at).toBeNull();
    expect(note.conflict_server_note).toBeNull();
    expect(note.left_team).toBe(0);
  });

  it('conflict_server_note is additive: existing rows keep their data and the column is writable', () => {
    createLegacyNotesAndFolders();
    raw.exec("INSERT INTO notes (id, title, content) VALUES (100, 'Pre-existing note', 'hello');");

    const { runMigrations } = loadMigrate();
    runMigrations();
    raw
      .prepare('UPDATE notes SET conflict_server_note = ? WHERE id = 100')
      .run('{"id":"srv-1","updated_at":"2026-08-24T00:00:00.000Z"}');

    const note = raw
      .prepare('SELECT title, conflict_server_note FROM notes WHERE id = 100')
      .get() as {
      title: string;
      conflict_server_note: string;
    };
    expect(note.title).toBe('Pre-existing note');
    expect(note.conflict_server_note).toBe(
      '{"id":"srv-1","updated_at":"2026-08-24T00:00:00.000Z"}',
    );
  });

  it('running the migration twice is a no-op: no duplicate private space, id and client_space_id stable', () => {
    const { runMigrations } = loadMigrate();
    runMigrations();
    const first = privateSpaces();

    runMigrations();
    const second = privateSpaces();

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(second[0].id).toBe(first[0].id);
    expect(second[0].client_space_id).toBe(first[0].client_space_id);
  });

  it('running the migration twice re-backfills any row a caller nulled out in between', () => {
    const { runMigrations } = loadMigrate();
    runMigrations();

    raw.prepare("INSERT INTO notes (title, content) VALUES ('New note', 'x')").run();
    raw.prepare("UPDATE notes SET space_id = NULL WHERE title = 'New note'").run();

    runMigrations();

    const privateSpaceId = privateSpaces()[0].id;
    const row = raw.prepare("SELECT space_id FROM notes WHERE title = 'New note'").get() as {
      space_id: number;
    };
    expect(row.space_id).toBe(privateSpaceId);
  });

  it('creates unique indexes on client_space_id and (partial) cloud_space_id', () => {
    const { runMigrations } = loadMigrate();
    runMigrations();
    runMigrations();

    const privateSpaceId = privateSpaces()[0].id;
    const clientSpaceId = raw
      .prepare('SELECT client_space_id FROM spaces WHERE id = ?')
      .get(privateSpaceId) as { client_space_id: string };

    // A second insert reusing the same client_space_id must be rejected —
    // proves the unique index survived a second migration run intact.
    expect(() =>
      raw
        .prepare("INSERT INTO spaces (client_space_id, kind, name) VALUES (?, 'team', 'Dup')")
        .run(clientSpaceId.client_space_id),
    ).toThrow(/UNIQUE constraint failed/);

    // Two spaces both carrying a NULL cloud_space_id must be allowed (the
    // partial index only guards non-NULL values).
    expect(() =>
      raw.exec(
        "INSERT INTO spaces (client_space_id, kind, name) VALUES ('other-1', 'team', 'A'); " +
          "INSERT INTO spaces (client_space_id, kind, name) VALUES ('other-2', 'team', 'B');",
      ),
    ).not.toThrow();
  });

  it('does not assign legacy calendar connections to the next signed-in user', () => {
    raw.exec(`
      CREATE TABLE google_calendar_accounts (id INTEGER PRIMARY KEY, google_subject TEXT NOT NULL);
      CREATE UNIQUE INDEX idx_google_calendar_accounts_subject ON google_calendar_accounts(google_subject);
      INSERT INTO google_calendar_accounts VALUES (1, 'old');
    `);
    const { runMigrations } = loadMigrate();
    runMigrations();
    runMigrations();
    expect(raw.prepare('SELECT owner_user_id FROM google_calendar_accounts').get()).toEqual({
      owner_user_id: null,
    });
    raw.exec("UPDATE google_calendar_accounts SET owner_user_id = 'first'");
    raw.exec(
      "INSERT INTO google_calendar_accounts (owner_user_id, google_subject) VALUES ('second', 'old')",
    );
    runMigrations();
    expect(() =>
      raw.exec(
        "INSERT INTO google_calendar_accounts (owner_user_id, google_subject) VALUES ('second','old')",
      ),
    ).toThrow();
  });

  it('adds event type and transparency to stored calendar events, leaving old rows included', () => {
    raw.exec(`
      CREATE TABLE google_calendar_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL,
        calendar_local_id INTEGER NOT NULL,
        google_calendar_id TEXT NOT NULL,
        google_event_id TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL
      );
      INSERT INTO google_calendar_events
        (account_id, calendar_local_id, google_calendar_id, google_event_id, start_at, end_at)
        VALUES (1, 1, 'primary', 'old', '2026-06-24T09:00:00.000Z', '2026-06-24T10:00:00.000Z');
    `);

    const { runMigrations } = loadMigrate();
    runMigrations();
    runMigrations();

    expect(
      raw
        .prepare(
          "SELECT google_event_id, event_type, transparency FROM google_calendar_events WHERE google_event_id = 'old'",
        )
        .get(),
    ).toEqual({ google_event_id: 'old', event_type: null, transparency: null });
  });

  it('creates calendar events with event type and transparency on a fresh install', () => {
    const { runMigrations } = loadMigrate();
    runMigrations();
    const columns = (
      raw.prepare('PRAGMA table_info(google_calendar_events)').all() as { name: string }[]
    ).map((column) => column.name);
    expect(columns).toEqual(expect.arrayContaining(['event_type', 'transparency']));
  });

  it('creates the chat tables', () => {
    const { runMigrations } = loadMigrate();
    runMigrations();

    const columns = (
      raw.prepare('PRAGMA table_info(chat_messages)').all() as { name: string }[]
    ).map((column) => column.name);
    expect(columns).toEqual(expect.arrayContaining(['steps_json', 'sources_json']));

    const conversationColumns = (
      raw.prepare('PRAGMA table_info(chat_conversations)').all() as { name: string }[]
    ).map((column) => column.name);
    expect(conversationColumns).toEqual(['id', 'title', 'created_at', 'updated_at']);
  });
  it('adds Private placement and replays the personal cursors only once', () => {
    createLegacyNotesAndFolders();
    raw.exec(
      "CREATE TABLE sync_state (key TEXT PRIMARY KEY, value TEXT); INSERT INTO sync_state VALUES ('folders.last_sync_at', 'old-cursor'), ('notes.last_sync_at', 'old-notes'), ('dictionary.last_sync_at', 'keep');",
    );
    const { runMigrations } = loadMigrate();
    runMigrations();
    // Rows the API hid from the older build come back on the next personal pull.
    expect(
      raw.prepare("SELECT value FROM sync_state WHERE key='folders.last_sync_at'").get(),
    ).toBeUndefined();
    expect(
      raw.prepare("SELECT value FROM sync_state WHERE key='notes.last_sync_at'").get(),
    ).toBeUndefined();
    expect(
      raw.prepare("SELECT value FROM sync_state WHERE key='dictionary.last_sync_at'").get(),
    ).toEqual({ value: 'keep' });
    expect(raw.prepare('SELECT private_workspace_id FROM folders LIMIT 1').get()).toEqual({
      private_workspace_id: null,
    });
    expect(
      (raw.prepare('PRAGMA table_info(notes)').all() as { name: string }[]).map((c) => c.name),
    ).toContain('private_workspace_id');
    raw.exec(
      "INSERT INTO sync_state VALUES ('folders.last_sync_at', 'new-cursor'), ('notes.last_sync_at', 'new-notes');",
    );
    runMigrations();
    expect(
      raw.prepare("SELECT value FROM sync_state WHERE key='folders.last_sync_at'").get(),
    ).toEqual({ value: 'new-cursor' });
    expect(
      raw.prepare("SELECT value FROM sync_state WHERE key='notes.last_sync_at'").get(),
    ).toEqual({ value: 'new-notes' });
  });
  describe('sync retry and transcript timing columns', () => {
    const columnsOf = (table: string): string[] =>
      (raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

    it('adds them on an upgrade with defaults that leave existing notes due and timed', () => {
      createLegacyNotesAndFolders();
      raw.exec("INSERT INTO notes (title, content) VALUES ('Old', 'body')");
      const { runMigrations } = loadMigrate();
      runMigrations();

      expect(
        raw.prepare('SELECT push_attempts, push_retry_at, recording_started_at FROM notes').get(),
      ).toEqual({ push_attempts: 0, push_retry_at: null, recording_started_at: null });
      expect(columnsOf('transcript_segments')).toContain('untimed');
    });

    it('has them on a fresh install', () => {
      const { runMigrations } = loadMigrate();
      runMigrations();

      expect(columnsOf('notes')).toEqual(
        expect.arrayContaining(['push_attempts', 'push_retry_at', 'recording_started_at']),
      );
      expect(columnsOf('transcript_segments')).toContain('untimed');
    });

    // The database as the build before these columns left it.
    function migrateThenForgetTranscriptRepair(): void {
      const { runMigrations } = loadMigrate();
      runMigrations();
      raw.exec('ALTER TABLE notes DROP COLUMN recording_started_at');
    }

    const OLD_UPLOAD = JSON.stringify([{ text: 'hi', source: 'mic' }]);
    function addMeeting(over: Record<string, unknown>, speakerLabel: string | null): number {
      const row = {
        remote_id: 'remote',
        transcript: OLD_UPLOAD,
        is_private: 0,
        deleted_at: null,
        conflict_server_note: null,
        ...over,
      };
      const id = Number(
        raw
          .prepare(
            `INSERT INTO notes (title, content, note_type, pending_sync, remote_id, transcript, is_private, deleted_at, conflict_server_note)
             VALUES ('Meeting', '', 'meeting', 0, @remote_id, @transcript, @is_private, @deleted_at, @conflict_server_note)`,
          )
          .run(row).lastInsertRowid,
      );
      raw
        .prepare(
          `INSERT INTO transcript_segments (note_id, start_ms, end_ms, text, speaker_label, pending_sync)
           VALUES (?, 0, 900, 'hi', ?, 0)`,
        )
        .run(id, speakerLabel);
      return id;
    }
    const queuedNoteIds = (): number[] =>
      (
        raw
          .prepare('SELECT DISTINCT note_id FROM transcript_segments WHERE pending_sync = 1')
          .all() as { note_id: number }[]
      ).map((row) => row.note_id);

    it('queues one transcript re-push for synced meetings whose unlabelled lines went up as the microphone', () => {
      migrateThenForgetTranscriptRepair();
      const repaired = addMeeting({}, null);
      addMeeting({}, '__mic__');
      addMeeting({ remote_id: null }, null);
      addMeeting({ is_private: 1 }, null);
      addMeeting({ deleted_at: '2026-01-01 00:00:00' }, null);
      addMeeting({ conflict_server_note: '{}' }, null);
      addMeeting({ transcript: JSON.stringify([{ text: 'hi' }]) }, null);
      addMeeting(
        {
          transcript: JSON.stringify([{ text: 'hi', source: 'mic', timestamp: 5 }, { text: 'x' }]),
        },
        null,
      );
      addMeeting({ transcript: null }, null);

      const { runMigrations } = loadMigrate();
      runMigrations();

      expect(queuedNoteIds()).toEqual([repaired]);
    });

    it('does not queue it again on a later launch', () => {
      migrateThenForgetTranscriptRepair();
      addMeeting({}, null);
      const { runMigrations } = loadMigrate();
      runMigrations();
      raw.exec('UPDATE transcript_segments SET pending_sync = 0');

      runMigrations();

      expect(queuedNoteIds()).toEqual([]);
    });
  });

  describe('transcript search index', () => {
    const indexedIds = (pattern: string): number[] =>
      (
        raw.prepare('SELECT rowid FROM notes_fts WHERE transcript_text LIKE ?').all(pattern) as {
          rowid: number;
        }[]
      ).map((row) => row.rowid);

    it('exists after a fresh install and after an upgrade, empty', () => {
      const { runMigrations } = loadMigrate();
      runMigrations();
      expect(raw.prepare('SELECT count(*) AS rows FROM notes_fts').get()).toEqual({ rows: 0 });
      raw.close();

      raw = new Database(':memory:');
      createLegacyNotesAndFolders();
      raw.exec("INSERT INTO notes (title, content) VALUES ('Old', 'body')");
      jest.resetModules();
      loadMigrate().runMigrations();
      expect(raw.prepare('SELECT count(*) AS rows FROM notes_fts').get()).toEqual({ rows: 0 });
    });

    it('keeps what it holds on a later launch, and finds text inside a word', () => {
      const { runMigrations } = loadMigrate();
      runMigrations();
      raw.exec(
        "INSERT INTO notes_fts (rowid, transcript_text) VALUES (7, 'The JavaScript rewrite')",
      );

      runMigrations();

      expect(indexedIds('%script re%')).toEqual([7]);
      expect(indexedIds('%typescript%')).toEqual([]);
    });
  });
});
