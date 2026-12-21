// A Postgres connection wearing better-sqlite3's interface.
//
// Everything database.js asks of its handle lands here: prepare(), exec(),
// pragma(), function(), transaction(), close() and the inTransaction flag. The
// SQL itself is translated on the way through (sqliteDialect.js for
// statements, sqliteDdl.js for schema), so the app's queries stay written in
// the dialect the SQLite backend still runs.

const { BOOTSTRAP_SQL } = require("./pgRuntime");
const { PgStatement } = require("./pgStatement");
const { SyncPgClient } = require("./syncClient");
const {
  qualifyColumns,
  qualifyConflictUpdate,
  splitStatements,
  translateStatement,
} = require("./sqliteDialect");
const {
  appendColumnToStoredSql,
  describeDdl,
  isDdl,
  quoteIdent,
  translateDdlStatement,
  translateFtsInsert,
} = require("./sqliteDdl");

// db.function() registrations that pgRuntime.js already provides as real
// Postgres functions. Anything else has no equivalent and must not be
// silently ignored.
const PROVIDED_FUNCTIONS = new Set(["fold_key", "mobile_google_event_id"]);

const STATEMENT_CACHE_LIMIT = 1000;

const SIMPLE_PRAGMAS = new Map([
  ["journal_mode", "wal"],
  ["synchronous", 1],
  ["temp_store", 2],
  ["cache_size", -2000],
  ["busy_timeout", 5000],
  ["locking_mode", "normal"],
  ["auto_vacuum", 0],
  ["encoding", "UTF-8"],
]);

class PgDatabase {
  constructor(options = {}) {
    this.options = options;
    this.name = options.label || "postgres";
    this.memory = false;
    this.readonly = false;
    this.open = true;
    this.transactionDepth = 0;
    this.savepointCounter = 0;
    this.foreignKeysEnabled = true;
    this.droppedForeignKeys = [];
    this.statements = new Map();
    this.context = { ftsTables: new Map(), triggerTables: new Map() };
    this.tableInfo = new Map();
    this.uniqueIndexColumns = new Map();

    this.client = new SyncPgClient({
      connection: options.connection,
      schema: options.schema || "public",
      connectTimeoutMs: options.connectTimeoutMs,
      queryTimeoutMs: options.queryTimeoutMs,
      statementTimeoutMs: options.statementTimeoutMs,
      bufferBytes: options.bufferBytes,
    });

    this.client.query(BOOTSTRAP_SQL);
    this._loadSchemaContext();
  }

  // fts5 tables and trigger owners survive restarts in the catalog, so a
  // second launch knows about them without replaying the schema first.
  _loadSchemaContext() {
    const fts = this.client.query(
      `SELECT c.relname AS table_name,
              array_agg(a.attname::text ORDER BY a.attnum) FILTER (
                WHERE a.atttypid <> 'tsvector'::regtype AND a.attname <> 'rowid') AS columns
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
        WHERE n.nspname = current_schema() AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM pg_attribute t
                       WHERE t.attrelid = c.oid AND t.attname = 'tsv'
                         AND t.atttypid = 'tsvector'::regtype)
        GROUP BY c.relname`
    );
    for (const row of fts.rows) this.context.ftsTables.set(row.table_name, row.columns || []);

    const triggers = this.client.query(
      `SELECT t.tgname AS name, c.relname AS table_name
         FROM pg_trigger t
         JOIN pg_class c ON c.oid = t.tgrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND NOT t.tgisinternal`
    );
    for (const row of triggers.rows) this.context.triggerTables.set(row.name, row.table_name);

    this._loadUniqueIndexes();
  }

  // ---------------------------------------------------------------- SQL ----

  translate(sql) {
    const ftsRewrite = translateFtsInsert(sql, this.context);
    if (ftsRewrite) return { text: ftsRewrite, paramNames: null };
    return translateStatement(sql);
  }

  execute(text, values) {
    try {
      return this.client.query(text, values);
    } catch (error) {
      throw this._nameCollidedColumns(error);
    }
  }

  // SQLite names the columns that clashed and Postgres names the constraint.
  // The lookup cannot happen after the fact — the statement may have failed
  // inside a transaction, which can answer nothing further — so the map is
  // built up front and refreshed whenever the schema changes.
  _nameCollidedColumns(error) {
    if (!error || error.pgCode !== "23505" || !error.pgConstraint) return error;
    const columns = this.uniqueIndexColumns.get(error.pgConstraint);
    if (!columns) return error;
    error.message = `UNIQUE constraint failed: ${columns.join(", ")}`;
    return error;
  }

  _loadUniqueIndexes() {
    this.uniqueIndexColumns = new Map();
    const result = this.client.query(
      `SELECT i.relname AS index_name, c.relname AS table_name,
              array_agg(a.attname::text ORDER BY k.ordinality) AS columns
         FROM pg_index ix
         JOIN pg_class i ON i.oid = ix.indexrelid
         JOIN pg_class c ON c.oid = ix.indrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ordinality) ON true
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
        WHERE ix.indisunique AND n.nspname = current_schema()
        GROUP BY i.relname, c.relname`
    );
    for (const row of result.rows) {
      this.uniqueIndexColumns.set(
        row.index_name,
        row.columns.map((column) => `${row.table_name}.${column}`)
      );
    }
  }

  prepare(sql) {
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = new PgStatement(this, sql);
    // Translation is the expensive part and most call sites reuse their text,
    // so statements are cached — but some are built with a placeholder list
    // sized to the call, so the cache is bounded rather than unbounded.
    if (this.statements.size >= STATEMENT_CACHE_LIMIT) {
      const oldest = this.statements.keys().next().value;
      this.statements.delete(oldest);
    }
    this.statements.set(sql, statement);
    return statement;
  }

  exec(sql) {
    const pieces = [];
    let touchedSchema = false;
    for (const statement of splitStatements(sql)) {
      if (isDdl(statement)) {
        touchedSchema = true;
        pieces.push(...this._schemaStatements(statement));
      } else {
        const translated = this.translate(statement);
        pieces.push(this._finishInsert(translated));
      }
    }
    if (pieces.length) this.client.query(pieces.join(";\n"));
    if (touchedSchema) {
      this.tableInfo.clear();
      this._loadUniqueIndexes();
    }
    return this;
  }

  // A schema statement becomes one or more Postgres statements, plus the
  // bookkeeping that keeps sqlite_master readable.
  _schemaStatements(statement) {
    const described = describeDdl(statement);
    const translated = translateDdlStatement(statement, this.context);
    const pieces = [...translated];
    if (described) pieces.push(...this._masterUpdates(described, statement));
    if (described && described.action === "drop" && described.type === "table") {
      return this._dropTableStatements(described.name, pieces);
    }
    return pieces;
  }

  // SQLite drops a table and leaves other tables' REFERENCES clauses pointing
  // at nothing; Postgres refuses while any of them exist. CASCADE is the
  // nearest equivalent, and while PRAGMA foreign_keys is OFF — how SQLite's
  // table rebuilds swap a table out — the keys that go are noted so they can
  // be put back when it comes on again.
  _dropTableStatements(table, pieces) {
    const cascaded = pieces.map((piece) =>
      /^\s*drop\s+table/i.test(piece) && !/cascade/i.test(piece) ? `${piece} CASCADE` : piece
    );
    if (this.foreignKeysEnabled) return cascaded;
    const inbound = this.client.query(
      `SELECT c.relname AS table_name, con.conname AS name,
              pg_get_constraintdef(con.oid) AS definition
         FROM pg_constraint con
         JOIN pg_class c ON c.oid = con.conrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE con.contype = 'f' AND n.nspname = current_schema()
          AND con.confrelid = to_regclass($1) AND con.conrelid <> con.confrelid`,
      [table]
    );
    for (const row of inbound.rows) this.droppedForeignKeys.push(row);
    return cascaded;
  }

  _masterUpdates(described, originalSql) {
    const literal = (value) =>
      value === null || value === undefined ? "NULL" : `'${String(value).replace(/'/g, "''")}'`;
    switch (described.action) {
      case "create":
        return [
          `INSERT INTO ow_sqlite_master (type, name, tbl_name, sql) VALUES (` +
            `${literal(described.type)}, ${literal(described.name)}, ` +
            `${literal(described.tblName)}, ${literal(originalSql.trim())}) ` +
            `ON CONFLICT (type, name) DO NOTHING`,
        ];
      case "drop":
        return [
          `DELETE FROM ow_sqlite_master WHERE name = ${literal(described.name)}` +
            (described.type === "table" ? ` OR tbl_name = ${literal(described.name)}` : ""),
        ];
      case "rename":
        return [
          `UPDATE ow_sqlite_master SET name = ${literal(described.newName)}, ` +
            `tbl_name = ${literal(described.newName)} WHERE name = ${literal(described.name)} ` +
            `AND type = 'table'`,
          `UPDATE ow_sqlite_master SET tbl_name = ${literal(described.newName)} ` +
            `WHERE tbl_name = ${literal(described.name)}`,
        ];
      case "addColumn": {
        const current = this.client.query(
          "SELECT sql FROM ow_sqlite_master WHERE type = 'table' AND name = $1",
          [described.name]
        );
        if (!current.rows.length) return [];
        const updated = appendColumnToStoredSql(current.rows[0].sql, described.columnDef);
        return [
          `UPDATE ow_sqlite_master SET sql = ${literal(updated)} ` +
            `WHERE type = 'table' AND name = ${literal(described.name)}`,
        ];
      }
      default:
        return [];
    }
  }

  _finishInsert(translated) {
    if (!translated.insertAction) return translated.text;
    return (
      translated.text +
      this.conflictClause(translated.insertAction, translated.insertTable, translated.insertColumns)
    );
  }

  // ------------------------------------------------------------ catalog ----

  _describeTable(table) {
    if (this.tableInfo.has(table)) return this.tableInfo.get(table);
    // Partial unique indexes count too: the app keeps one on actions(client_id)
    // WHERE client_id IS NOT NULL, and a conflict there is just as real.
    const uniques = this.client.query(
      `SELECT ix.indisprimary AS is_primary,
              pg_get_expr(ix.indpred, ix.indrelid) AS predicate,
              array_agg(a.attname::text ORDER BY k.ordinality) AS columns
         FROM pg_index ix
         JOIN pg_class c ON c.oid = ix.indrelid
         JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ordinality) ON true
         JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum
        WHERE c.oid = to_regclass($1) AND ix.indisunique
        GROUP BY ix.indexrelid, ix.indisprimary, ix.indpred, ix.indrelid`,
      [table]
    );
    const generated = this.client.query(
      `SELECT a.attname AS name
         FROM pg_attribute a
        WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
          AND (a.attidentity <> '' OR pg_get_serial_sequence(to_regclass($1)::text, a.attname) IS NOT NULL)
        LIMIT 1`,
      [table]
    );
    const columns = this.client.query(
      `SELECT a.attname AS name
         FROM pg_attribute a
        WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
        ORDER BY a.attnum`,
      [table]
    );
    const info = {
      columns: columns.rows.map((row) => row.name),
      uniques: uniques.rows
        .map((row) => ({
          primary: row.is_primary === 1,
          columns: row.columns,
          predicate: row.predicate || null,
        }))
        // A whole-table index is the better conflict target; a partial one
        // only applies where its predicate holds.
        .sort(
          (a, b) =>
            Number(b.primary) - Number(a.primary) ||
            Number(Boolean(a.predicate)) - Number(Boolean(b.predicate))
        ),
      generatedKey: generated.rows.length ? generated.rows[0].name : null,
    };
    this.tableInfo.set(table, info);
    return info;
  }

  // An upsert's DO UPDATE reads columns of the row already stored; see
  // qualifyConflictUpdate for why they need naming.
  qualifyUpsert(text, table) {
    if (!table) return text;
    try {
      return qualifyConflictUpdate(text, table, this.tableColumns(table));
    } catch {
      return text;
    }
  }

  tableColumns(table) {
    const described = this._describeTable(table);
    return described.columns;
  }

  generatedKeyColumn(table) {
    try {
      return this._describeTable(table).generatedKey;
    } catch {
      return null;
    }
  }

  /**
   * The ON CONFLICT clause that stands in for SQLite's INSERT OR IGNORE /
   * INSERT OR REPLACE. IGNORE needs no target; REPLACE needs the unique index
   * it would have collided with, which comes from the live catalog.
   */
  conflictClause(action, table, columns) {
    if (action === "ignore") return " ON CONFLICT DO NOTHING";
    if (!table) return "";
    const info = this._describeTable(table);
    const inserted = new Set(columns || []);
    const target = info.uniques.find((unique) => unique.columns.every((c) => inserted.has(c)));
    if (!target) return " ON CONFLICT DO NOTHING";
    const assignments = (columns || [])
      .filter((column) => !target.columns.includes(column))
      .map((column) => `${quoteIdent(column)} = excluded.${quoteIdent(column)}`);
    const conflictTarget =
      `(${target.columns.map(quoteIdent).join(", ")})` +
      (target.predicate ? ` WHERE ${target.predicate}` : "");
    if (!assignments.length) return ` ON CONFLICT ${conflictTarget} DO NOTHING`;
    return ` ON CONFLICT ${conflictTarget} DO UPDATE SET ${assignments.join(", ")}`;
  }

  /**
   * The condition that stands in for UPDATE OR IGNORE.
   *
   * SQLite skips any row whose update would break a uniqueness constraint and
   * updates the rest. Postgres has no such clause, so the rows that would
   * collide are excluded up front: for each unique index the statement could
   * disturb, the row is kept only if no other row already holds the values it
   * is about to take.
   */
  ignoreConflictsClause(table, assignments) {
    if (!table || !assignments || !assignments.length) return "";
    const info = this._describeTable(table);
    const columns = info.columns;
    const assigned = new Map(assignments.map((one) => [one.column, one.expression]));
    const quotedTable = quoteIdent(table);
    const guards = [];
    for (const unique of info.uniques) {
      if (!unique.columns.some((column) => assigned.has(column))) continue;
      const comparisons = unique.columns.map((column) => {
        const value = assigned.has(column)
          ? qualifyColumns(assigned.get(column), table, columns)
          : `${quotedTable}.${quoteIdent(column)}`;
        return `ow_conflict.${quoteIdent(column)} IS NOT DISTINCT FROM (${value})`;
      });
      // A partial index only collides where its predicate holds, and inside the
      // subquery the bare columns of that predicate are the candidate row's.
      if (unique.predicate) comparisons.push(`(${unique.predicate})`);
      guards.push(
        `NOT EXISTS (SELECT 1 FROM ${quotedTable} ow_conflict WHERE ` +
          `${comparisons.join(" AND ")} AND ow_conflict.ctid <> ${quotedTable}.ctid)`
      );
    }
    return guards.join(" AND ");
  }

  // ------------------------------------------------------------- pragma ----

  pragma(source, options = {}) {
    const rows = this._pragma(String(source).trim());
    if (options.simple) {
      if (!rows.length) return undefined;
      const values = Object.values(rows[0]);
      return values.length ? values[0] : undefined;
    }
    return rows;
  }

  _pragma(source) {
    const assignment = /^([a-z_]+)\s*=\s*(.+)$/i.exec(source);
    if (assignment) return this._setPragma(assignment[1].toLowerCase(), assignment[2].trim());
    const call = /^([a-z_]+)\s*\(\s*'?([^')]*)'?\s*\)$/i.exec(source);
    if (call) return this._callPragma(call[1].toLowerCase(), call[2].trim());
    const name = source.toLowerCase();
    if (name === "user_version") {
      const result = this.client.query(
        "SELECT value AS user_version FROM ow_schema_meta WHERE key = 'user_version'"
      );
      return result.rows.length ? result.rows : [{ user_version: 0 }];
    }
    if (name === "foreign_keys") return [{ foreign_keys: this.foreignKeysEnabled ? 1 : 0 }];
    if (name === "query_only") return [{ query_only: this.readonly ? 1 : 0 }];
    if (SIMPLE_PRAGMAS.has(name)) return [{ [name]: SIMPLE_PRAGMAS.get(name) }];
    return [];
  }

  _setPragma(name, rawValue) {
    const value = rawValue.replace(/;$/, "").trim();
    if (name === "user_version") {
      this.client.query(
        "INSERT INTO ow_schema_meta (key, value) VALUES ('user_version', $1) " +
          "ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        [Number(value)]
      );
      return [];
    }
    if (name === "foreign_keys") {
      const enable = /^(on|true|1|yes)$/i.test(value);
      this._setForeignKeys(enable);
      return [];
    }
    if (name === "query_only") {
      const readOnly = /^(on|true|1|yes)$/i.test(value);
      this.client.query(`SET default_transaction_read_only = ${readOnly ? "on" : "off"}`);
      this.readonly = readOnly;
      return [];
    }
    // journal_mode, synchronous and friends describe how SQLite writes to a
    // file. Postgres has its own answers and none of them are the app's call.
    if (SIMPLE_PRAGMAS.has(name)) return [{ [name]: SIMPLE_PRAGMAS.get(name) }];
    return [];
  }

  _setForeignKeys(enable) {
    if (enable === this.foreignKeysEnabled) return;
    this.foreignKeysEnabled = enable;
    if (!enable) {
      this.client.query("SET session_replication_role = 'replica'");
      return;
    }
    this.client.query("SET session_replication_role = 'origin'");
    // Put back the keys that had to go so a referenced table could be dropped.
    const pending = this.droppedForeignKeys.splice(0);
    for (const constraint of pending) {
      try {
        this.client.query(
          `ALTER TABLE ${quoteIdent(constraint.table_name)} ` +
            `ADD CONSTRAINT ${quoteIdent(constraint.name)} ${constraint.definition}`
        );
      } catch {
        // The rebuilt table may no longer satisfy the old key; SQLite would
        // not have re-checked it either.
      }
    }
  }

  _callPragma(name, argument) {
    const table = argument.replace(/^['"]|['"]$/g, "");
    if (name === "table_info") {
      const result = this.client.query(
        `SELECT (a.attnum - 1) AS cid, a.attname AS name,
                upper(format_type(a.atttypid, a.atttypmod)) AS type,
                CASE WHEN a.attnotnull THEN 1 ELSE 0 END AS notnull,
                pg_get_expr(d.adbin, d.adrelid) AS dflt_value,
                CASE WHEN k.ordinality IS NULL THEN 0 ELSE k.ordinality END AS pk
           FROM pg_attribute a
           LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
           LEFT JOIN pg_index ix ON ix.indrelid = a.attrelid AND ix.indisprimary
           LEFT JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ordinality)
                  ON k.attnum = a.attnum
          WHERE a.attrelid = to_regclass($1) AND a.attnum > 0 AND NOT a.attisdropped
          ORDER BY a.attnum`,
        [table]
      );
      return result.rows;
    }
    if (name === "index_list") {
      const result = this.client.query(
        `SELECT (row_number() OVER (ORDER BY i.relname) - 1) AS seq, i.relname AS name,
                CASE WHEN ix.indisunique THEN 1 ELSE 0 END AS unique,
                CASE WHEN ix.indisprimary THEN 'pk' ELSE 'c' END AS origin,
                CASE WHEN ix.indpred IS NULL THEN 0 ELSE 1 END AS partial
           FROM pg_index ix
           JOIN pg_class i ON i.oid = ix.indexrelid
          WHERE ix.indrelid = to_regclass($1)`,
        [table]
      );
      return result.rows;
    }
    if (name === "index_info") {
      const result = this.client.query(
        `SELECT (k.ordinality - 1) AS seqno, (a.attnum - 1) AS cid, a.attname AS name
           FROM pg_index ix
           JOIN pg_class i ON i.oid = ix.indexrelid
           JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ordinality) ON true
           JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = k.attnum
          WHERE i.relname = $1 AND i.relnamespace = current_schema()::regnamespace
          ORDER BY k.ordinality`,
        [table]
      );
      return result.rows;
    }
    if (name === "foreign_key_list") return [];
    return [];
  }

  // -------------------------------------------------------- transactions ----

  transaction(fn) {
    const database = this;
    const wrapped = function runInTransaction(...args) {
      const depth = database.transactionDepth;
      const savepoint = depth > 0 ? `ow_sp_${(database.savepointCounter += 1)}` : null;
      database.client.query(savepoint ? `SAVEPOINT ${savepoint}` : "BEGIN");
      database.transactionDepth = depth + 1;
      try {
        const result = fn.apply(this, args);
        database.client.query(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
        database.transactionDepth = depth;
        return result;
      } catch (error) {
        database.transactionDepth = depth;
        try {
          database.client.query(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}` : "ROLLBACK");
          if (savepoint) database.client.query(`RELEASE SAVEPOINT ${savepoint}`);
        } catch {
          // A connection that died mid-transaction has already rolled back.
        }
        throw error;
      }
    };
    // SQLite's BEGIN flavours differ only in when the write lock is taken;
    // Postgres takes locks as the statements run, so all three are the same.
    wrapped.default = wrapped;
    wrapped.deferred = wrapped;
    wrapped.immediate = wrapped;
    wrapped.exclusive = wrapped;
    return wrapped;
  }

  get inTransaction() {
    return this.transactionDepth > 0;
  }

  // ------------------------------------------------------------- misc ----

  /**
   * better-sqlite3 lets the app push a JavaScript function into the engine.
   * Postgres runs in another process, so the equivalents are installed as SQL
   * functions by pgRuntime.js; anything else has to be an error rather than a
   * query that quietly returns the wrong rows.
   */
  function(name, ...rest) {
    if (PROVIDED_FUNCTIONS.has(name)) return this;
    const implementation = rest[rest.length - 1];
    if (typeof implementation !== "function") {
      throw new TypeError("Expected a function to register");
    }
    throw new Error(
      `The Postgres backend has no equivalent for the custom SQL function "${name}". ` +
        "Add it to src/helpers/db/pgRuntime.js."
    );
  }

  aggregate(name) {
    throw new Error(`The Postgres backend cannot register the aggregate "${name}"`);
  }

  loadExtension() {
    throw new Error("The Postgres backend does not load SQLite extensions");
  }

  backup() {
    throw new Error("Use pg_dump to back up the Postgres backend");
  }

  close() {
    if (!this.open) return this;
    this.open = false;
    this.statements.clear();
    this.client.close();
    return this;
  }
}

module.exports = { PgDatabase };
