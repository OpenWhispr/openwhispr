// Postgres errors, reported the way SQLite reports them.
//
// database.js reacts to two of them by hand: it swallows "duplicate column"
// while adding columns one at a time, and it checks SQLITE_CONSTRAINT_UNIQUE
// plus the offending column list when a folder name collides. Those strings
// are the contract, so the Postgres backend produces them rather than asking
// the caller to learn a second error vocabulary.

const CODE_MAP = new Map([
  ["23505", "SQLITE_CONSTRAINT_UNIQUE"],
  ["23503", "SQLITE_CONSTRAINT_FOREIGNKEY"],
  ["23502", "SQLITE_CONSTRAINT_NOTNULL"],
  ["23514", "SQLITE_CONSTRAINT_CHECK"],
  ["23P01", "SQLITE_CONSTRAINT"],
  ["42701", "SQLITE_ERROR"],
  ["42P07", "SQLITE_ERROR"],
  ["42P01", "SQLITE_ERROR"],
  ["42703", "SQLITE_ERROR"],
  ["25006", "SQLITE_READONLY"],
]);

function sqliteMessage(described) {
  const { code, message, table, column, constraint } = described;
  switch (code) {
    case "42701":
      // "column "x" of relation "y" already exists" -> the SQLite wording the
      // schema builder's catch block looks for.
      return `duplicate column name: ${column || extractQuoted(message) || ""}`.trim();
    case "42P07":
      return `table ${extractQuoted(message) || table || ""} already exists`.trim();
    case "42P01":
      return `no such table: ${extractQuoted(message) || ""}`.trim();
    case "42703":
      return `no such column: ${extractQuoted(message) || ""}`.trim();
    case "23505":
      // The columns behind the constraint are filled in by the caller, which
      // keeps a map of them; see PgDatabase#_nameCollidedColumns.
      return `UNIQUE constraint failed: ${constraint || "unknown index"}`;
    case "23502":
      return `NOT NULL constraint failed: ${[table, column].filter(Boolean).join(".")}`;
    case "25006":
      // PRAGMA query_only maps to a read-only transaction; the app and its
      // tests recognise the SQLite wording.
      return "attempt to write a readonly database";
    case "23503":
      return "FOREIGN KEY constraint failed";
    case "23514":
      return `CHECK constraint failed: ${constraint || table || ""}`.trim();
    default:
      return message;
  }
}

function extractQuoted(message) {
  const match = /"([^"]+)"/.exec(String(message || ""));
  return match ? match[1] : null;
}

/**
 * Turn the worker's description of a Postgres error into an Error shaped like
 * the one better-sqlite3 would have thrown, keeping the original text and
 * SQLSTATE for anything that wants the real cause.
 */
function toSqliteError(described) {
  if (!described) return new Error("Unknown database error");
  if (described instanceof Error) return described;
  const error = new Error(sqliteMessage(described) || described.message);
  error.code = CODE_MAP.get(described.code) || "SQLITE_ERROR";
  error.pgCode = described.code;
  error.pgMessage = described.message;
  error.pgDetail = described.detail;
  error.pgConstraint = described.constraint;
  return error;
}

module.exports = { toSqliteError, sqliteMessage };
