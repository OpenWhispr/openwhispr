// A prepared statement with better-sqlite3's surface, backed by Postgres.
//
// database.js uses run/get/all/pluck and reads `changes` and `lastInsertRowid`
// off a run() result, so those are what this provides. The SQL is translated
// once, when the statement is created; anything that needs the live catalog
// (an ON CONFLICT target, or the column to RETURN for lastInsertRowid) is
// resolved on first execution and cached with the statement.

const PLAIN_OBJECT = Object.getPrototypeOf({});

// better-sqlite3 binds numbers, strings, bigints, buffers and null. Everything
// else it rejects; be a little kinder here and convert the obvious cases
// rather than failing a write the SQLite backend would also have failed.
function toBoundValue(value) {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString().replace("T", " ").replace("Z", "");
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return value;
}

function isNamedBinding(value) {
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value) || Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return false;
  if (value instanceof Date) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === PLAIN_OBJECT || prototype === null;
}

// Postgres reports an unresolvable placeholder as either indeterminate or
// ambiguous, depending on where it gave up.
const UNTYPED_PARAMETER_CODES = new Set(["42P08", "42P18"]);

// Give one placeholder a type where it is only tested for nullness.
function typeNullCheck(text, position) {
  const pattern = new RegExp(`\\$${position}(?=\\s+IS\\s+(?:NOT\\s+)?NULL\\b)`, "gi");
  return text.replace(pattern, `$$${position}::text`);
}

class PgStatement {
  constructor(database, source) {
    this.database = database;
    this.source = source;
    // A couple of migrations read their schema through prepare("PRAGMA …")
    // rather than db.pragma(); route those to the same emulation.
    const pragma = /^\s*pragma\s+([\s\S]+?)\s*;?\s*$/i.exec(source);
    if (pragma) {
      this.pragmaSource = pragma[1];
      this.reader = true;
      this._pluck = false;
      return;
    }
    const translated = database.translate(source);
    this.text = translated.text;
    this.paramNames = translated.paramNames;
    this.insertAction = translated.insertAction;
    this.insertTable = translated.insertTable;
    this.insertColumns = translated.insertColumns;
    this.hasConflictUpdate = translated.hasConflictUpdate;
    this.updateAction = translated.updateAction;
    this.updateTable = translated.updateTable;
    this.updateAssignments = translated.updateAssignments;
    this.updateHasWhere = translated.updateHasWhere;
    this._ignoreText = null;
    this.reader = /^\s*(?:select|with|values|table)\b/i.test(translated.text);
    this._pluck = false;
    this._raw = false;
    this._conflictText = null;
    this._returningText = null;
  }

  pluck(toggle = true) {
    this._pluck = toggle !== false;
    return this;
  }

  expand() {
    // better-sqlite3 regroups the row by source table. Nothing in the app asks
    // for it, and quietly ignoring the request would return the wrong shape.
    throw new Error("Statement#expand() is not supported by the Postgres backend");
  }

  raw(toggle = true) {
    this._raw = toggle !== false;
    return this;
  }

  bind() {
    // better-sqlite3 allows pre-binding; nothing here needs it, and silently
    // accepting it would hide the difference.
    throw new Error("Statement#bind() is not supported by the Postgres backend");
  }

  columns() {
    const result = this.database.client.query(`SELECT * FROM (${this.text}) AS t WHERE false`, []);
    return result.fields.map((field) => ({ name: field.name }));
  }

  // The statement text for a given use: an INSERT run() wants its generated id
  // back, while get()/all() take the statement as written.
  _textFor(wantsInsertedId) {
    if (this.hasConflictUpdate && !this._qualified) {
      this._qualified = true;
      this.text = this.database.qualifyUpsert(this.text, this.insertTable);
    }
    if (this.updateAction === "ignore" && this._ignoreText === null) {
      const guard = this.database.ignoreConflictsClause(this.updateTable, this.updateAssignments);
      this._ignoreText = guard ? `${this.updateHasWhere ? " AND" : " WHERE"} ${guard}` : "";
      this.text += this._ignoreText;
    }
    if (this.insertAction && this._conflictText === null) {
      this._conflictText = this.database.conflictClause(
        this.insertAction,
        this.insertTable,
        this.insertColumns
      );
    }
    const base = this.text + (this._conflictText || "");
    if (!wantsInsertedId || !this.insertTable || /\breturning\b/i.test(this.text)) return base;
    if (this._returningText === null) {
      const column = this.database.generatedKeyColumn(this.insertTable);
      this._returningText = column ? ` RETURNING ${JSON.stringify(column)}` : "";
    }
    return base + this._returningText;
  }

  _values(args) {
    if (this.paramNames) {
      const source = args.length === 1 && isNamedBinding(args[0]) ? args[0] : {};
      return this.paramNames.map((name, index) => toBoundValue(name ? source[name] : args[index]));
    }
    const flat = args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
    return flat.map(toBoundValue);
  }

  _shape(rows) {
    if (this._pluck) {
      return rows.map((row) => {
        const keys = Object.keys(row);
        return keys.length ? row[keys[0]] : undefined;
      });
    }
    if (this._raw) return rows.map((row) => Object.values(row));
    return rows;
  }

  /**
   * Run the statement, giving a parameter a type if Postgres asks for one.
   *
   * `? IS NULL` tells SQLite all it needs; Postgres has to know the type
   * before it can plan, and the surrounding uses do not always pin it down
   * (`coalesce($5, tenant_id)` leaves it open). The translator types a
   * placeholder used nowhere else; the rest are named by the error, and the
   * statement keeps the correction.
   */
  _execute(text, values) {
    const wantsInsertedId = text.includes(" RETURNING ");
    let attempt = text;
    // One pass per placeholder at worst: Postgres names them one at a time.
    for (let remaining = values.length + 1; remaining >= 0; remaining -= 1) {
      try {
        return this.database.execute(attempt, values);
      } catch (error) {
        if (!UNTYPED_PARAMETER_CODES.has(error.pgCode)) throw error;
        const position = /parameter \$([0-9]+)/.exec(error.pgMessage || "");
        if (!position) throw error;
        const typed = typeNullCheck(this.text, Number(position[1]));
        if (typed === this.text) throw error;
        this.text = typed;
        attempt = this._textFor(wantsInsertedId);
      }
    }
    throw new Error(`Postgres could not type the parameters of: ${this.source}`);
  }

  run(...args) {
    if (this.pragmaSource) {
      this.database.pragma(this.pragmaSource);
      return { changes: 0, lastInsertRowid: 0 };
    }
    const result = this._execute(this._textFor(true), this._values(args));
    const first = result.rows[0];
    const lastInsertRowid = first ? Number(Object.values(first)[0]) : 0;
    return { changes: result.rowCount, lastInsertRowid };
  }

  get(...args) {
    if (this.pragmaSource) return this._shape(this.database.pragma(this.pragmaSource))[0];
    const result = this._execute(this._textFor(false), this._values(args));
    return this._shape(result.rows)[0];
  }

  all(...args) {
    if (this.pragmaSource) return this._shape(this.database.pragma(this.pragmaSource));
    const result = this._execute(this._textFor(false), this._values(args));
    return this._shape(result.rows);
  }

  // better-sqlite3 streams; this materialises first, which is what every
  // caller in the app does with the result anyway.
  *iterate(...args) {
    yield* this.all(...args);
  }
}

module.exports = { PgStatement, toBoundValue };
