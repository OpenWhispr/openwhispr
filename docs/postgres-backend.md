# Using Postgres instead of SQLite

OpenWhispr stores dictations, notes, folders, dictionary entries, snippets,
calendar caches and sync state in a single SQLite file. This fork can put all
of it in Postgres instead, without changing how the app is written: the same
`DatabaseManager` runs on either backend.

SQLite remains the default. Nothing changes for an install that does not ask
for Postgres.

## Turning it on

Point the app at a server:

```bash
export OPENWHISPR_DATABASE_URL="postgres://openwhispr:secret@localhost:5432/openwhispr"
npm run dev
```

Naming a connection is enough — the backend switches on its own. To be
explicit, or to force SQLite back on a machine where the variable is set:

```bash
export OPENWHISPR_DB_BACKEND=postgres   # or: sqlite
```

For a packaged app, where exporting a variable is awkward, write a
`database.json` into the app's data folder (`~/.config/OpenWhispr` on Linux,
`~/Library/Application Support/OpenWhispr` on macOS,
`%APPDATA%\OpenWhispr` on Windows):

```json
{
  "backend": "postgres",
  "url": "postgres://openwhispr:secret@localhost:5432/openwhispr",
  "schema": "openwhispr"
}
```

The environment wins over the file when both are set.

### Everything you can set

| Variable                             | `database.json` key  | Meaning                                                        |
| ------------------------------------ | -------------------- | -------------------------------------------------------------- |
| `OPENWHISPR_DB_BACKEND`              | `backend`            | `postgres` or `sqlite`                                         |
| `OPENWHISPR_DATABASE_URL`            | `url`                | Any libpq connection string                                    |
| `OPENWHISPR_DB_SCHEMA`               | `schema`             | Schema to own the tables (default `openwhispr`)                |
| `OPENWHISPR_DB_CONNECT_TIMEOUT_MS`   | `connectTimeoutMs`   | How long to wait for the first connection (default 30000)      |
| `OPENWHISPR_DB_QUERY_TIMEOUT_MS`     | `queryTimeoutMs`     | How long a single statement may block the app (default 120000) |
| `OPENWHISPR_DB_STATEMENT_TIMEOUT_MS` | `statementTimeoutMs` | Server-side `statement_timeout`, 0 to leave it alone           |
| `OPENWHISPR_DB_BUFFER_BYTES`         | `bufferBytes`        | Shared result buffer (default 8 MiB)                           |

The app's two databases get their own schemas: the main one uses `schema`, and
the activation bookkeeping uses `<schema>_activation`. In development mode the
names gain a `_dev` suffix, mirroring `transcriptions-dev.db`.

The role the app connects as needs `CREATE` on the database (it creates its own
schema on first run) and ownership of that schema thereafter.

## Moving an existing database across

```bash
node scripts/migrate-sqlite-to-postgres.js \
  --sqlite ~/.config/OpenWhispr/transcriptions.db \
  --postgres postgres://openwhispr:secret@localhost:5432/openwhispr
```

Add `--dry-run` first to see the row counts without writing anything.

The script does not translate the schema. It runs the app's own
`initDatabase()` against Postgres, so the target is built by the same code path
a fresh install uses, and then copies rows table by table with foreign keys
held off. Afterwards it moves every identity sequence past the ids it copied
and rebuilds the note search index. Run it with the app closed.

The original SQLite file is opened read-only and is never modified, so it stays
there as a fallback: unset `OPENWHISPR_DATABASE_URL` and the app is back on it.

## How it works

`src/helpers/db/` holds the whole of it. Nothing above that directory knows
which backend is running.

| File                            | What it does                                                       |
| ------------------------------- | ------------------------------------------------------------------ |
| `config.js`                     | Decides the backend from the environment and `database.json`       |
| `index.js`                      | `openDatabase()` — returns better-sqlite3 or the Postgres stand-in |
| `pgDatabase.js`                 | `prepare`/`exec`/`pragma`/`transaction`/`function`/`close`         |
| `pgStatement.js`                | `run`/`get`/`all`/`pluck`, `changes` and `lastInsertRowid`         |
| `sqliteDialect.js`              | Statement translation, token by token                              |
| `sqliteDdl.js`                  | Schema translation: tables, indexes, triggers, fts5                |
| `pgRuntime.js`                  | SQLite's functions, written as Postgres functions                  |
| `syncClient.js` / `pgWorker.js` | The synchronous bridge to node-postgres                            |

### Synchronous, like better-sqlite3

`database.js` is synchronous from end to end — roughly 770 prepared statements
whose results are read on the next line. node-postgres is asynchronous and
cannot be otherwise, so the client runs on a worker thread and the calling
thread blocks on `Atomics.wait` until the answer is written back into a
`SharedArrayBuffer`. The caller blocks either way; that is what better-sqlite3
already does.

The cost is a round trip per statement: about 0.5 ms against a local server,
against roughly 0.01 ms for SQLite. Dictation and note editing do not notice.
A first launch against a remote server will: `initDatabase()` runs the whole
migration ladder, which is a few hundred statements.

### What the translation handles

Written in SQLite's dialect, run as Postgres:

- `?`, `?NNN` and `@name` placeholders become `$1`, `$2`, …
- `INSERT OR IGNORE` / `INSERT OR REPLACE` become `ON CONFLICT` clauses, with
  the conflict target read from the live catalog
- `a IS b` becomes `IS [NOT] DISTINCT FROM`, while `IS NULL` is left alone
- `LIKE` becomes `ILIKE`, matching SQLite's case-insensitive default
- `datetime`, `date`, `julianday`, `strftime`, `substr`, `hex`, `randomblob`,
  `random`, `instr`, `json_each`, `json_valid`, `json_type`, `json_extract`,
  `json_array_length` and `total` are reimplemented in `pgRuntime.js` with
  SQLite's semantics, including negative `substr` offsets and SQLite's date
  modifiers
- `value ->> '$.a.b'` becomes an explicit extraction, since Postgres's `->>`
  takes a key rather than a path
- `coalesce(folder_id, '')` casts its other arguments to text, which SQLite
  does implicitly and Postgres refuses to do at all
- a `CASE` returning `1` from one branch and a comparison from another settles
  on the boolean it meant
- `max(a, b)` and `min(a, b)` become `GREATEST` / `LEAST`; the one-argument
  aggregates stay
- `sum(x IS NOT 'y')` keeps SQLite's 0/1 arithmetic
- a camel-cased `AS alias` is quoted so Postgres does not fold it to lower case
- bare columns inside `ON CONFLICT … DO UPDATE` are qualified, which SQLite
  resolves to the stored row and Postgres otherwise calls ambiguous
- `?` compared only with `IS NULL` is given a type, which SQLite never needs

Schema statements:

- `INTEGER PRIMARY KEY [AUTOINCREMENT]` becomes an identity column, with
  triggers that fill in an explicit `NULL` id and keep the sequence ahead of
  explicitly inserted ids — both things SQLite's rowid does by itself
- `DATETIME` columns stay `text`. SQLite stores them as strings and the app
  parses them as strings everywhere; a real timestamp column would hand the
  driver `Date` objects and change every comparison in the app
- `BLOB` becomes `bytea`, `REAL` becomes `double precision`
- `CREATE TRIGGER … BEGIN … END` becomes a plpgsql function plus the trigger
  that calls it, with the `WHEN` clause moved inside (the app's conditions use
  `EXISTS` subqueries, which Postgres rejects in a trigger's own `WHEN`)
- the `notes_fts` fts5 virtual table becomes a real table with a generated
  `tsvector` column and a GIN index; `MATCH` becomes `@@` and
  `ORDER BY notes_fts.rank` becomes `ts_rank(…) DESC`

Emulated SQLite surfaces:

- `PRAGMA user_version` is a row in `ow_schema_meta`
- `PRAGMA table_info`, `index_list` and `index_info` read the Postgres catalogs
- `PRAGMA foreign_keys = OFF` sets `session_replication_role`, and drops the
  inbound foreign keys of any table dropped while it is off, restoring them
  when it goes back on — which is what makes SQLite's table-rebuild migrations
  work. That setting also silences ordinary triggers in Postgres, which the
  SQLite pragma never did, so every translated trigger is created as
  `ENABLE ALWAYS` and only the key checks are suppressed
- `PRAGMA query_only` sets `default_transaction_read_only`
- the session's time zone is set to the app's, because SQLite's `localtime`
  follows the process while Postgres follows the session — otherwise a day
  boundary would fall where the server sits rather than where the user is
- `sqlite_master` is a view over the original SQLite DDL, recorded as each
  statement is translated, because the app reads its own schema back to decide
  whether an old table still carries a `UNIQUE` it has since dropped
- `sqlite_sequence` is a writable view over the identity sequences
- Postgres errors are reported with SQLite's wording and codes, so the schema
  builder's `duplicate column` check and the folder-name `SQLITE_CONSTRAINT_UNIQUE`
  check keep working

### Differences worth knowing

- **`INSERT OR REPLACE` is an upsert, not a delete-and-insert.** SQLite drops
  the conflicting row and inserts a new one, so unlisted columns revert to
  their defaults. Here they keep their values. Every use in the app lists every
  column, so the two agree, but a new one need not.
- **An UPDATE does not see its own writes.** SQLite evaluates a subquery
  against the table as the statement has changed it so far; Postgres evaluates
  it against the snapshot the statement started from. One guard in the app
  relies on that — two pulled chats that name each other as parent both get
  linked here, where SQLite links only the first. It takes a cloud state that
  should not occur, and nothing follows the chain further than one step.
- **Connections.** Every open database handle is one connection, held for as
  long as the handle lives. An app instance keeps two (the main database and
  the activation bookkeeping), which is nothing for a server — but a test run
  opens one per database it creates, so point the suite at a server with room
  (`max_connections`) rather than a default-sized one.
- **Concurrency.** One app instance holds one connection per handle, as it
  holds one SQLite file. Several instances can now share a database, but the app was written
  for a single writer and does no cross-process coordination beyond what the
  server enforces.
- **No SQLite extensions.** `loadExtension` and custom aggregates throw.
  `db.function()` is accepted only for the two functions the app registers,
  which `pgRuntime.js` provides; anything new has to be added there, and
  anything else is an error rather than a query that quietly returns the wrong
  rows.
- **Backups** are `pg_dump`'s job; `db.backup()` throws.

## Running the tests against Postgres

The database-backed suite runs against either backend. With a server
available:

```bash
OPENWHISPR_DB_BACKEND=postgres \
OPENWHISPR_DATABASE_URL=postgres://postgres@127.0.0.1:5432/postgres \
npm run test:postgres
```

Each `createDb()` takes a throwaway schema, and the schemas are dropped when
the file finishes, so tests stay as isolated as a tmpdir made them. A test that
reopens its handle to prove something survives a restart should use the
harness's `reopenDb()` rather than constructing a driver itself.

Expect it to be slower than the SQLite run: every `createDb()` replays the
whole migration ladder against the server. `--test-concurrency=4` keeps a
laptop from thrashing, and the server wants a generous `max_connections` —
the suite opens a database per test and a default 100 runs out. `test/helpers/postgresBackend.test.js`
covers what the rest of the suite does not look at directly — returned types,
blob round-trips, full-text search, savepoints, the pragma emulation and the
error shapes — and skips when no connection is configured.

`test/helpers/sqliteDialect.test.js` tests the translator itself and needs no
database.
