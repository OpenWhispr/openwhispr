// What the Postgres backend has to get right that the rest of the suite does
// not look at directly: the types it hands back, the SQLite idioms it stands
// in for, and the errors it reports.
//
// Runs only when the suite is pointed at a server:
//   OPENWHISPR_DB_BACKEND=postgres OPENWHISPR_DATABASE_URL=postgres://… npm test

const test = require("node:test");
const assert = require("node:assert/strict");

const { createDb, postgresConfigured } = require("./harness/db.js");

const usingPostgres = postgresConfigured();

function pgTest(name, fn) {
  test(name, (t) => {
    if (!usingPostgres) {
      t.skip("set OPENWHISPR_DATABASE_URL to run the Postgres backend tests");
      return;
    }
    return fn(t);
  });
}

pgTest("a saved transcription comes back with SQLite's shapes", (t) => {
  const db = createDb(t);
  if (!db) return;
  const saved = db.saveTranscription("hello world", "hello  world");
  assert.equal(typeof saved.id, "number");
  assert.ok(saved.id > 0);

  const [row] = db.getTranscriptions(10);
  assert.equal(row.id, saved.id);
  assert.equal(row.text, "hello world");
  // DATETIME columns stay text, exactly as SQLite stores them.
  assert.match(row.created_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  // An INTEGER flag is a number, never a boolean.
  assert.equal(row.has_audio, 0);
});

pgTest("ids keep counting up after a row is inserted with one of its own", (t) => {
  const db = createDb(t);
  if (!db) return;
  const first = db.saveTranscription("one");
  db.db
    .prepare("INSERT INTO transcriptions (id, text, status) VALUES (?, ?, 'completed')")
    .run(first.id + 500, "explicit");
  const next = db.saveTranscription("two");
  assert.ok(next.id > first.id + 500, `expected an id past the explicit one, got ${next.id}`);
});

pgTest("a null id still generates one, the way a null rowid does", (t) => {
  const db = createDb(t);
  if (!db) return;
  const result = db.db
    .prepare("INSERT INTO transcriptions (id, text, status) VALUES (?, ?, 'completed')")
    .run(null, "nulled");
  assert.ok(result.lastInsertRowid > 0);
  assert.equal(result.changes, 1);
});

pgTest("a blob round-trips as a Buffer", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { note } = db.saveNote("Speakers", "Transcript body");
  const embedding = Buffer.from(new Float32Array([0.25, -0.5, 0.75]).buffer);
  assert.equal(db.saveNoteSpeakerEmbeddings(note.id, { "speaker-1": embedding }).success, true);

  const [stored] = db.getNoteSpeakerEmbeddings(note.id);
  assert.ok(Buffer.isBuffer(stored.embedding));
  assert.deepEqual(stored.embedding, embedding);
  // Buffers come out of a shared pool, so decode through the view's own window.
  const decoded = new Float32Array(
    stored.embedding.buffer,
    stored.embedding.byteOffset,
    stored.embedding.byteLength / 4
  );
  assert.deepEqual(Array.from(decoded), [0.25, -0.5, 0.75]);
});

pgTest("INSERT OR REPLACE overwrites the row on its unique key", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { note } = db.saveNote("Mapping", "Body");
  db.saveNoteSpeakerEmbeddings(note.id, { "speaker-1": Buffer.from([1, 2, 3]) });
  db.saveNoteSpeakerEmbeddings(note.id, { "speaker-1": Buffer.from([4, 5, 6]) });

  const rows = db.getNoteSpeakerEmbeddings(note.id);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].embedding, Buffer.from([4, 5, 6]));
});

pgTest("note search runs through the full-text index", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveNote("Quarterly planning", "Budget review with the platform team");
  db.saveNote("Grocery list", "Apples and oranges");

  const hits = db.searchNotes("budget");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].title, "Quarterly planning");

  // Prefix matching, the way buildNoteSearchQuery asks for it.
  assert.equal(db.searchNotes("plat").length, 1);
  assert.equal(db.searchNotes("nothinghere").length, 0);
});

pgTest("editing a note updates what search finds", (t) => {
  const db = createDb(t);
  if (!db) return;
  const { note } = db.saveNote("Draft", "Original wording");
  assert.equal(db.searchNotes("original").length, 1);

  db.updateNote(note.id, { content: "Replacement wording" });
  assert.equal(db.searchNotes("original").length, 0);
  assert.equal(db.searchNotes("replacement").length, 1);

  db.deleteNote(note.id);
  assert.equal(db.searchNotes("replacement").length, 0);
});

pgTest("a rolled-back transaction leaves nothing behind", (t) => {
  const db = createDb(t);
  if (!db) return;
  const before = db.getTranscriptions(50).length;
  const failing = db.db.transaction(() => {
    db.saveTranscription("kept until the throw");
    throw new Error("deliberate");
  });
  assert.throws(failing, /deliberate/);
  assert.equal(db.getTranscriptions(50).length, before);
  assert.equal(db.db.inTransaction, false);
});

pgTest("a nested transaction rolls back to its savepoint only", (t) => {
  const db = createDb(t);
  if (!db) return;
  const inner = db.db.transaction(() => {
    db.saveTranscription("inner");
    throw new Error("inner failed");
  });
  const outer = db.db.transaction(() => {
    db.saveTranscription("outer");
    try {
      inner();
    } catch {
      // The outer work survives its child's rollback.
    }
  });
  outer();

  const texts = db.getTranscriptions(50).map((row) => row.text);
  assert.ok(texts.includes("outer"));
  assert.ok(!texts.includes("inner"));
});

pgTest("PRAGMA user_version is readable and writable", (t) => {
  const db = createDb(t);
  if (!db) return;
  // initDatabase walks the migration ladder, so it has already moved.
  const current = db.db.pragma("user_version", { simple: true });
  assert.equal(typeof current, "number");
  db.db.pragma("user_version = 42");
  assert.equal(db.db.pragma("user_version", { simple: true }), 42);
});

pgTest("PRAGMA table_info describes a table", (t) => {
  const db = createDb(t);
  if (!db) return;
  const columns = db.db.pragma("table_info(transcriptions)");
  const names = columns.map((column) => column.name);
  assert.ok(names.includes("id"));
  assert.ok(names.includes("text"));
  assert.equal(columns.find((column) => column.name === "id").pk, 1);
});

pgTest("sqlite_master reports the schema the app wrote", (t) => {
  const db = createDb(t);
  if (!db) return;
  const row = db.db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transcriptions'")
    .get();
  assert.match(row.sql, /CREATE TABLE IF NOT EXISTS transcriptions/);
  // Columns added later are appended, as SQLite appends them.
  assert.match(row.sql, /route_kind TEXT/);
});

pgTest("a unique violation reports the columns that collided", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.db.exec("CREATE TABLE IF NOT EXISTS pg_unique_probe (a TEXT, b TEXT)");
  db.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS pg_unique_probe_ab ON pg_unique_probe(a, b)");
  db.db.prepare("INSERT INTO pg_unique_probe (a, b) VALUES (?, ?)").run("x", "y");

  assert.throws(
    () => db.db.prepare("INSERT INTO pg_unique_probe (a, b) VALUES (?, ?)").run("x", "y"),
    (error) => {
      assert.equal(error.code, "SQLITE_CONSTRAINT_UNIQUE");
      assert.match(
        error.message,
        /UNIQUE constraint failed: pg_unique_probe\.a, pg_unique_probe\.b/
      );
      return true;
    }
  );
});

pgTest("adding a column that exists reports it the way SQLite does", (t) => {
  const db = createDb(t);
  if (!db) return;
  assert.throws(
    () => db.db.exec("ALTER TABLE transcriptions ADD COLUMN text TEXT"),
    /duplicate column/
  );
});

pgTest("date arithmetic prunes by age", (t) => {
  const db = createDb(t);
  if (!db) return;
  const old = db.saveTranscription("ancient");
  const fresh = db.saveTranscription("recent");
  db.db
    .prepare("UPDATE transcriptions SET created_at = datetime('now', '-60 days') WHERE id = ?")
    .run(old.id);

  db.deleteTranscriptionsExpiredBefore(30);
  const remaining = db.getTranscriptions(50).map((row) => row.id);
  assert.ok(remaining.includes(fresh.id));
  assert.ok(!remaining.includes(old.id));
});

pgTest("pluck returns the first column of each row", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.saveTranscription("one");
  db.saveTranscription("two");
  const texts = db.db.prepare("SELECT text FROM transcriptions ORDER BY id").pluck().all();
  assert.deepEqual(texts, ["one", "two"]);
});

pgTest("a custom function the backend cannot provide is an error, not a wrong answer", (t) => {
  const db = createDb(t);
  if (!db) return;
  // The two the app registers are provided as real Postgres functions.
  assert.doesNotThrow(() => db.db.function("fold_key", () => null));
  assert.throws(() => db.db.function("some_new_helper", () => null), /no equivalent/);
});

pgTest("case folding agrees between SQL and JavaScript", (t) => {
  const db = createDb(t);
  if (!db) return;
  db.setDictionary(["École"]);
  assert.deepEqual(db.getDictionary(), ["École"]);
  // A second casing of the same word folds onto the first.
  db.setDictionary(["École", "école"]);
  assert.equal(db.getDictionary().length, 1);
});
