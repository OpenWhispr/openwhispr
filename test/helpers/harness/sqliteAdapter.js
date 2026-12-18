const { DatabaseSync } = require("node:sqlite");

function createSqliteAdapter(raw) {
  let txDepth = 0;
  let spCounter = 0;
  return {
    prepare: (sql) => raw.prepare(sql),
    exec: (sql) => raw.exec(sql),
    transaction:
      (fn) =>
      (...args) => {
        const spName = txDepth > 0 ? `sp_${++spCounter}` : null;
        raw.exec(spName ? `SAVEPOINT ${spName}` : "BEGIN");
        txDepth += 1;
        try {
          const result = fn(...args);
          txDepth -= 1;
          raw.exec(spName ? `RELEASE SAVEPOINT ${spName}` : "COMMIT");
          return result;
        } catch (err) {
          txDepth -= 1;
          raw.exec(spName ? `ROLLBACK TO SAVEPOINT ${spName}` : "ROLLBACK");
          throw err;
        }
      },
    close: () => raw.close(),
  };
}

const SPEAKER_SCHEMA = `
  CREATE TABLE spaces (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL DEFAULT 'private',
    account_id TEXT,
    workspace_id TEXT
  );
  CREATE TABLE notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    title TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL DEFAULT '',
    transcript TEXT,
    participants TEXT,
    note_type TEXT DEFAULT 'personal',
    account_id TEXT,
    space_id INTEGER NOT NULL DEFAULT 1,
    folder_id INTEGER,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    deleted_at DATETIME
  );
  CREATE TABLE speaker_profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    display_name TEXT NOT NULL,
    email TEXT,
    embedding BLOB NOT NULL,
    embedding_version INTEGER,
    sample_count INTEGER DEFAULT 1,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE TABLE speaker_mappings (
    note_id INTEGER NOT NULL,
    speaker_id TEXT NOT NULL,
    profile_id INTEGER,
    display_name TEXT NOT NULL,
    PRIMARY KEY (note_id, speaker_id)
  );
  CREATE TABLE note_speaker_embeddings (
    note_id INTEGER NOT NULL,
    speaker_id TEXT NOT NULL,
    embedding BLOB NOT NULL,
    embedding_version INTEGER,
    PRIMARY KEY (note_id, speaker_id)
  );
`;

function createSpeakerSqlite(t) {
  const raw = new DatabaseSync(":memory:");
  raw.exec(SPEAKER_SCHEMA);
  raw.prepare("INSERT INTO spaces (id, kind) VALUES (1, 'private')").run();
  if (t) t.after(() => raw.close());
  return { raw, db: createSqliteAdapter(raw) };
}

module.exports = { createSqliteAdapter, createSpeakerSqlite, SPEAKER_SCHEMA };
