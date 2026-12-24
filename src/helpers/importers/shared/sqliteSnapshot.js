import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

/**
 * Convert a SQLite primary-key / ID column value to a stable string.
 * CoreData/SwiftData stores UUIDs as 16-byte BLOBs (`Buffer`/`Uint8Array`),
 * which `String(buf)` would corrupt into U+FFFD replacement characters.
 */
export function sqliteIdToString(value) {
  if (value == null) return "";
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return Buffer.from(value).toString("hex");
  }
  return String(value).trim();
}

/**
 * Copy a competitor's SQLite database (plus companion `-wal` so uncommitted WAL
 * rows are visible) asynchronously into a disposable temp directory, open the
 * temp copy read-write so SQLite cleanly recovers WAL frames and rebuilds `-shm`,
 * immediately enforce `PRAGMA query_only = ON`, invoke `callback(db, schema)`,
 * and clean up unconditionally. Never locks or mutates the competitor's live DB.
 */
// Above 512 MB (e.g. multi-GB Wispr Flow DBs with raw WAV BLOBs), open read-only
// directly instead of copying gigabytes into os.tmpdir().
const MAX_SQLITE_SNAPSHOT_COPY_BYTES = 512 * 1024 * 1024;

export async function withSqliteSnapshot(dbFilePath, callback) {
  const Database = require("better-sqlite3");
  const stat = await fsp.stat(dbFilePath);

  if (stat.size > MAX_SQLITE_SNAPSHOT_COPY_BYTES) {
    let db = null;
    try {
      db = new Database(dbFilePath, { readonly: true, fileMustExist: true });
      db.pragma("query_only = ON");
      db.pragma("busy_timeout = 2000");
      const schema = inspectSqliteSchema(db);
      return await callback(db, schema);
    } finally {
      try {
        db?.close();
      } catch {
        // Best-effort close.
      }
    }
  }

  const tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "openwhispr-import-sqlite-"));
  const baseName = path.basename(dbFilePath);
  const snapshotPath = path.join(tempDir, baseName);
  let db = null;

  try {
    await fsp.copyFile(dbFilePath, snapshotPath);
    const walPath = `${dbFilePath}-wal`;
    if (fs.existsSync(walPath)) {
      try {
        await fsp.copyFile(walPath, `${snapshotPath}-wal`);
      } catch {
        // A racing WAL checkpoint can remove -wal mid-copy; base file still opens cleanly.
      }
    }

    // Open disposable temp copy without readonly so SQLite can recover -wal and rebuild -shm.
    db = new Database(snapshotPath, { fileMustExist: true });
    db.pragma("query_only = ON");
    const schema = inspectSqliteSchema(db);
    return await callback(db, schema);
  } finally {
    try {
      db?.close();
    } catch {
      // Best-effort close.
    }
    try {
      await fsp.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

/**
 * Introspect all user tables and their column names from an open SQLite handle.
 * Skips virtual tables backed by missing extensions instead of aborting.
 */
export function inspectSqliteSchema(db) {
  const schema = new Map();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all();

  for (const { name } of tables) {
    if (typeof name !== "string" || !name) continue;
    try {
      const escaped = name.replace(/"/g, '""');
      const cols = db.prepare(`PRAGMA table_info("${escaped}")`).all();
      schema.set(
        name,
        cols.map((col) => col.name).filter((colName) => typeof colName === "string")
      );
    } catch {
      // Virtual table with an unavailable extension module — skip safely.
    }
  }
  return schema;
}

const normalizeIdentifier = (name) =>
  String(name ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

export function findSqliteTable(schema, candidates) {
  const wanted = candidates.map(normalizeIdentifier);
  for (const candidate of wanted) {
    for (const [tableName, columns] of schema.entries()) {
      if (normalizeIdentifier(tableName) === candidate) {
        return { tableName, columns };
      }
    }
  }
  return null;
}

export function findSqliteColumn(columns, candidates) {
  const wanted = candidates.map(normalizeIdentifier);
  for (const candidate of wanted) {
    const match = columns.find((col) => normalizeIdentifier(col) === candidate);
    if (match) return match;
  }
  return null;
}

export function quoteSqliteIdentifier(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`;
}
