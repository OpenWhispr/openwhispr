#!/usr/bin/env node
// Copy an existing SQLite database into Postgres.
//
//   node scripts/migrate-sqlite-to-postgres.js \
//     --sqlite ~/.config/OpenWhispr/transcriptions.db \
//     --postgres postgres://user:pass@localhost:5432/openwhispr
//
// The schema is not translated statement by statement here. The app's own
// initDatabase() runs first against Postgres, so the target is built by the
// same code path a fresh install uses, and this script only moves rows. That
// way a migrated database and a new one are the same database.

const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");

// Tables the app rebuilds for itself, and the bookkeeping this backend keeps.
const DERIVED_TABLES = new Set(["notes_fts", "ow_schema_meta", "ow_sqlite_master"]);

function parseArgs(argv) {
  const args = { batchSize: 500 };
  for (let i = 2; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    switch (flag) {
      case "--sqlite":
        args.sqlite = value;
        i += 1;
        break;
      case "--postgres":
      case "--url":
        args.postgres = value;
        i += 1;
        break;
      case "--schema":
        args.schema = value;
        i += 1;
        break;
      case "--batch-size":
        args.batchSize = Number(value);
        i += 1;
        break;
      case "--dry-run":
        args.dryRun = true;
        break;
      case "--help":
      case "-h":
        args.help = true;
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }
  return args;
}

const USAGE = `Copy an OpenWhispr SQLite database into Postgres.

  --sqlite <path>      Source database file (required)
  --postgres <url>     Target connection string (required)
  --schema <name>      Target schema (default: openwhispr)
  --batch-size <n>     Rows per INSERT (default: 500)
  --dry-run            Report what would be copied, then stop
`;

// The app reaches for electron's userData folder; point it at the source
// database's own directory so nothing is written somewhere surprising.
function stubElectron(userDataPath) {
  const originalLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    if (request === "electron") {
      return {
        app: {
          getPath: () => userDataPath,
          getAppPath: () => process.cwd(),
          isReady: () => false,
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
}

function sqliteTables(source) {
  return source
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' " +
        "AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all()
    .map((row) => row.name)
    .filter((name) => !DERIVED_TABLES.has(name) && !name.startsWith("notes_fts"));
}

function postgresColumns(target, table) {
  const result = target.client.query(
    `SELECT a.attname AS name
       FROM pg_attribute a
      WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
        AND a.attgenerated = ''
      ORDER BY a.attnum`,
    [table]
  );
  return result.rows.map((row) => row.name);
}

function copyTable(source, target, table, { batchSize, quote }) {
  const targetColumns = postgresColumns(target, table);
  if (!targetColumns.length) return { table, skipped: "no such table in Postgres" };

  const sourceColumns = source
    .prepare(`PRAGMA table_info(${quote(table)})`)
    .all()
    .map((column) => column.name);
  const shared = targetColumns.filter((column) => sourceColumns.includes(column));
  if (!shared.length) return { table, skipped: "no columns in common" };

  const rows = source.prepare(`SELECT ${shared.map(quote).join(", ")} FROM ${quote(table)}`).all();
  if (!rows.length) return { table, copied: 0 };

  const columnList = shared.map(quote).join(", ");
  let copied = 0;
  for (let offset = 0; offset < rows.length; offset += batchSize) {
    const batch = rows.slice(offset, offset + batchSize);
    const values = [];
    const tuples = batch.map((row) => {
      const placeholders = shared.map((column) => {
        values.push(row[column] === undefined ? null : row[column]);
        return `$${values.length}`;
      });
      return `(${placeholders.join(", ")})`;
    });
    target.client.query(
      `INSERT INTO ${quote(table)} (${columnList}) VALUES ${tuples.join(", ")} ` +
        "ON CONFLICT DO NOTHING",
      values
    );
    copied += batch.length;
  }
  return { table, copied };
}

function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.sqlite || !args.postgres) {
    process.stdout.write(USAGE);
    process.exit(args.help ? 0 : 1);
  }

  const sqlitePath = path.resolve(args.sqlite);
  if (!fs.existsSync(sqlitePath)) throw new Error(`No such database: ${sqlitePath}`);

  const userDataPath = path.dirname(sqlitePath);
  stubElectron(userDataPath);
  process.env.OPENWHISPR_DB_BACKEND = "postgres";
  process.env.OPENWHISPR_DATABASE_URL = args.postgres;
  if (args.schema) process.env.OPENWHISPR_DB_SCHEMA = args.schema;
  // The source file is named by the app's own convention, so match the mode
  // that reads it rather than guessing from the filename.
  if (path.basename(sqlitePath).includes("-dev")) process.env.NODE_ENV = "development";

  const BetterSqlite = require("better-sqlite3");
  const source = new BetterSqlite(sqlitePath, { readonly: true });
  const quote = (name) => `"${String(name).replace(/"/g, '""')}"`;

  const tables = sqliteTables(source);
  process.stdout.write(`Source: ${sqlitePath}\n`);
  for (const table of tables) {
    const { count } = source.prepare(`SELECT COUNT(*) AS count FROM ${quote(table)}`).get();
    process.stdout.write(`  ${table}: ${count} row(s)\n`);
  }
  if (args.dryRun) {
    source.close();
    return;
  }

  // Build the target with the app's own schema code, then move the rows.
  const DatabaseManager = require("../src/helpers/database.js");
  const manager = new DatabaseManager();
  const target = manager.db;

  // Foreign keys and triggers stay out of the way during the copy: the rows
  // were already consistent in SQLite, and derived tables are rebuilt after.
  target.client.query("SET session_replication_role = 'replica'");
  const results = [];
  try {
    target.client.query("BEGIN");
    for (const table of tables) {
      results.push(copyTable(source, target, table, { batchSize: args.batchSize, quote }));
    }
    target.client.query("COMMIT");
  } catch (error) {
    target.client.query("ROLLBACK");
    throw error;
  } finally {
    target.client.query("SET session_replication_role = 'origin'");
  }

  // Identity sequences do not move with the rows.
  target.client.query(
    `DO $migrate$
     DECLARE rec record; seq text; top bigint;
     BEGIN
       FOR rec IN
         SELECT c.relname AS table_name, a.attname AS column_name
           FROM pg_attribute a
           JOIN pg_class c ON c.oid = a.attrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = current_schema() AND c.relkind = 'r'
            AND a.attnum > 0 AND NOT a.attisdropped AND a.attidentity <> ''
       LOOP
         seq := pg_get_serial_sequence(quote_ident(current_schema()) || '.' ||
                                       quote_ident(rec.table_name), rec.column_name);
         CONTINUE WHEN seq IS NULL;
         EXECUTE format('SELECT COALESCE(MAX(%I), 0) FROM %I', rec.column_name, rec.table_name)
           INTO top;
         PERFORM setval(seq, GREATEST(top, 1), top > 0);
       END LOOP;
     END
     $migrate$;`
  );

  // Rebuild the search index from the notes that were just copied.
  target.exec(
    "INSERT OR IGNORE INTO notes_fts(rowid, title, content, enhanced_content) " +
      "SELECT id, COALESCE(title, ''), COALESCE(content, ''), COALESCE(enhanced_content, '') " +
      "FROM notes"
  );

  for (const result of results) {
    if (result.skipped) process.stdout.write(`  skipped ${result.table}: ${result.skipped}\n`);
    else process.stdout.write(`  copied ${result.table}: ${result.copied} row(s)\n`);
  }
  process.stdout.write("Done.\n");

  source.close();
  target.close();
}

try {
  main();
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
