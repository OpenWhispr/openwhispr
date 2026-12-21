// Schema statements, translated from SQLite to Postgres.
//
// initDatabase() builds its schema the SQLite way: CREATE TABLE IF NOT EXISTS
// followed by a long run of ALTER TABLE ADD COLUMN calls whose duplicate-column
// errors are caught and ignored. All of that survives translation; what has to
// change is types (SQLite's are advisory, Postgres's are not), AUTOINCREMENT,
// triggers (Postgres needs a function behind each one) and the fts5 virtual
// table, which becomes a real table with a tsvector column.
//
// Parsing walks the code tokens but always slices the original token array, so
// the text handed on keeps its whitespace: dropping it first turns PRIMARY KEY
// into PRIMARYKEY.

const {
  matchParen,
  punctIs,
  render,
  tokenize,
  translateStatement,
  wordIs,
} = require("./sqliteDialect");

// DATETIME stays text on purpose: SQLite stores these as strings and the app
// reads them as strings everywhere (dbTimestamp.js). A real timestamp column
// would hand the driver Date objects and change every comparison in the app.
const TYPE_MAP = new Map([
  ["integer", "bigint"],
  ["int", "bigint"],
  ["bigint", "bigint"],
  ["smallint", "smallint"],
  ["tinyint", "smallint"],
  ["boolean", "bigint"],
  ["text", "text"],
  ["clob", "text"],
  ["varchar", "text"],
  ["char", "text"],
  ["nvarchar", "text"],
  ["blob", "bytea"],
  ["real", "double precision"],
  ["float", "double precision"],
  ["double", "double precision"],
  ["double precision", "double precision"],
  ["numeric", "numeric"],
  ["decimal", "numeric"],
  ["date", "text"],
  ["datetime", "text"],
  ["timestamp", "text"],
]);

const COLUMN_CONSTRAINT_STARTS = new Set([
  "primary",
  "not",
  "null",
  "unique",
  "check",
  "default",
  "collate",
  "references",
  "generated",
  "as",
  "autoincrement",
]);

const TABLE_CONSTRAINT_STARTS = new Set(["primary", "unique", "check", "foreign", "constraint"]);

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

// PRAGMA foreign_keys = OFF becomes session_replication_role = replica, which
// stops ordinary triggers as well as foreign keys. SQLite's pragma never
// touched triggers, so every trigger this file creates is marked to fire
// regardless of the role, leaving only the key checks suppressed.
const alwaysFire = (table, trigger) =>
  `ALTER TABLE ${quoteIdent(table)} ENABLE ALWAYS TRIGGER ${quoteIdent(trigger)}`;
const bareName = (token) => String(token.value).replace(/^"|"$/g, "");

// Token positions that carry meaning, so parsing can step over whitespace and
// comments while slices keep them.
function codePositions(tokens) {
  const positions = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== "ws" && tokens[i].type !== "comment") positions.push(i);
  }
  return positions;
}

function parse(sql) {
  const tokens = tokenize(sql);
  const positions = codePositions(tokens);
  return {
    tokens,
    positions,
    // The nth code token, and where it sits in the full array.
    at: (n) => tokens[positions[n]],
    index: (n) => positions[n],
    count: positions.length,
    find: (predicate, from = 0) => {
      for (let n = from; n < positions.length; n += 1) {
        if (predicate(tokens[positions[n]], n)) return n;
      }
      return -1;
    },
  };
}

function isDdl(sql) {
  return /^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)*(create|alter|drop|reindex|vacuum|analyze)\b/i.test(
    sql
  );
}

function leadingWords(sql, count) {
  const parsed = parse(sql);
  const words = [];
  for (let n = 0; n < Math.min(count, parsed.count); n += 1) {
    words.push(String(parsed.at(n).value).toLowerCase());
  }
  return words.join(" ");
}

// Top-level comma-separated items between two positions in the full array.
function splitTopLevel(tokens, start, end) {
  const items = [];
  let depth = 0;
  let from = start;
  for (let i = start; i < end; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && punctIs(tokens[i], ",")) {
      items.push(tokens.slice(from, i));
      from = i + 1;
    }
  }
  if (from < end) items.push(tokens.slice(from, end));
  return items.filter((item) => item.some((t) => t.type !== "ws" && t.type !== "comment"));
}

// One item from a CREATE TABLE body: a column definition, or a table
// constraint that only needs its expression translated.
function translateColumnDefinition(itemTokens, identityColumns) {
  const positions = codePositions(itemTokens);
  if (!positions.length) return null;
  const first = String(itemTokens[positions[0]].value).toLowerCase();
  if (TABLE_CONSTRAINT_STARTS.has(first)) return translateStatement(render(itemTokens)).text;

  const name = bareName(itemTokens[positions[0]]);
  let cursor = 1;
  const typeWords = [];
  while (cursor < positions.length) {
    const token = itemTokens[positions[cursor]];
    const word = String(token.value).toLowerCase();
    if (token.type !== "word" || COLUMN_CONSTRAINT_STARTS.has(word)) break;
    typeWords.push(word);
    cursor += 1;
    // Skip a length or precision suffix such as VARCHAR(255): Postgres gets text.
    if (cursor < positions.length && punctIs(itemTokens[positions[cursor]], "(")) {
      const close = matchParen(itemTokens, positions[cursor]);
      while (cursor < positions.length && positions[cursor] <= close) cursor += 1;
    }
  }

  const restStart = cursor < positions.length ? positions[cursor] : itemTokens.length;
  const restText = render(itemTokens.slice(restStart)).trim();
  const restLower = restText.toLowerCase();
  const declared = typeWords.join(" ");
  const mapped = TYPE_MAP.get(declared) || TYPE_MAP.get(typeWords[0]) || declared || "text";

  // SQLite's INTEGER PRIMARY KEY is the rowid: it generates ids whether or not
  // AUTOINCREMENT is spelled out, so both become an identity column.
  if ((mapped === "bigint" || !declared) && /^primary\s+key\b/.test(restLower)) {
    identityColumns.push(name);
    const tail = translateStatement(
      restText.replace(/^primary\s+key/i, "").replace(/\bAUTOINCREMENT\b/gi, "")
    ).text;
    return `${quoteIdent(name)} bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY ${tail}`.trim();
  }

  const constraints = translateStatement(restText.replace(/\bAUTOINCREMENT\b/gi, "")).text;
  return `${quoteIdent(name)} ${mapped} ${constraints}`.trim();
}

function translateCreateTable(sql) {
  const parsed = parse(sql);
  const openCode = parsed.find((token) => punctIs(token, "("));
  if (openCode === -1) return [translateStatement(sql).text];
  // CREATE TABLE … AS SELECT has no column list to rewrite.
  if (wordIs(parsed.at(openCode - 1), "as")) return [translateStatement(sql).text];

  const tableName = bareName(parsed.at(openCode - 1));
  let ifNotExists = false;
  for (let n = 0; n < openCode; n += 1) if (wordIs(parsed.at(n), "exists")) ifNotExists = true;

  const open = parsed.index(openCode);
  const close = matchParen(parsed.tokens, open);
  const identityColumns = [];
  const items = splitTopLevel(parsed.tokens, open + 1, close)
    .map((item) => translateColumnDefinition(item, identityColumns))
    .filter(Boolean);

  // Every SQLite table that is not itself keyed by an integer still has a
  // rowid, and the app orders by it to mean "most recently inserted". Postgres
  // has no such column, so one is declared.
  const names = new Set(items.map((item) => /^"([^"]+)"/.exec(item)?.[1]));
  if (!identityColumns.length && !names.has("rowid")) {
    items.push('"rowid" bigint GENERATED BY DEFAULT AS IDENTITY');
  }

  const tail = render(parsed.tokens.slice(close + 1)).trim();
  const statements = [
    `CREATE TABLE ${ifNotExists ? "IF NOT EXISTS " : ""}${quoteIdent(tableName)} (\n  ` +
      `${items.join(",\n  ")}\n)${tail ? ` ${tail}` : ""}`,
  ];

  // A null id means "generate one" in SQLite, and cloud pulls insert explicit
  // ids; both need help from a trigger here.
  for (const column of identityColumns) {
    const fill = `ow_fill_${tableName}_${column}`;
    const bump = `ow_identity_${tableName}_${column}`;
    statements.push(
      `DROP TRIGGER IF EXISTS ${quoteIdent(fill)} ON ${quoteIdent(tableName)}`,
      `CREATE TRIGGER ${quoteIdent(fill)} BEFORE INSERT ON ${quoteIdent(tableName)} ` +
        `FOR EACH ROW EXECUTE FUNCTION ow_fill_identity('${column}')`,
      alwaysFire(tableName, fill),
      `DROP TRIGGER IF EXISTS ${quoteIdent(bump)} ON ${quoteIdent(tableName)}`,
      `CREATE TRIGGER ${quoteIdent(bump)} AFTER INSERT ON ${quoteIdent(tableName)} ` +
        `FOR EACH ROW EXECUTE FUNCTION ow_bump_identity('${column}')`,
      alwaysFire(tableName, bump)
    );
  }
  return statements;
}

function translateAlterTable(sql) {
  const parsed = parse(sql);
  const addCode = parsed.find((token) => wordIs(token, "add"));
  if (addCode === -1) return [translateStatement(sql).text];
  const tableName = bareName(parsed.at(2));
  let defCode = addCode + 1;
  if (wordIs(parsed.at(defCode), "column")) defCode += 1;
  const identityColumns = [];
  const definition = translateColumnDefinition(
    parsed.tokens.slice(parsed.index(defCode)),
    identityColumns
  );
  return [`ALTER TABLE ${quoteIdent(tableName)} ADD COLUMN ${definition}`];
}

// fts5 virtual table -> a real table carrying a generated tsvector. The app
// keeps writing to it through the same triggers; see sqliteDialect.js for the
// MATCH and rank rewrites on the read side.
function translateCreateFtsTable(sql, context) {
  const parsed = parse(sql);
  const usingCode = parsed.find((token) => wordIs(token, "using"));
  const tableName = bareName(parsed.at(usingCode - 1));
  const openCode = parsed.find((token) => punctIs(token, "("), usingCode);
  const columns = [];
  if (openCode !== -1) {
    const open = parsed.index(openCode);
    const close = matchParen(parsed.tokens, open);
    for (const item of splitTopLevel(parsed.tokens, open + 1, close)) {
      // fts5 options (content='notes', tokenize=…) are settings, not columns.
      if (item.some((token) => punctIs(token, "="))) continue;
      const code = codePositions(item);
      if (code.length) columns.push(bareName(item[code[0]]));
    }
  }
  if (context) context.ftsTables.set(tableName, columns);

  const columnDefs = columns.map((column) => `${quoteIdent(column)} text`).join(",\n  ");
  const vectorArgs = columns.map((column) => quoteIdent(column)).join(", ");
  return [
    `CREATE TABLE IF NOT EXISTS ${quoteIdent(tableName)} (\n` +
      `  "rowid" bigint PRIMARY KEY,\n  ${columnDefs},\n` +
      `  "tsv" tsvector GENERATED ALWAYS AS (ow_fts_vector(${vectorArgs})) STORED\n)`,
    `CREATE INDEX IF NOT EXISTS ${quoteIdent(`${tableName}_tsv_idx`)} ` +
      `ON ${quoteIdent(tableName)} USING GIN ("tsv")`,
  ];
}

const TRIGGER_EVENTS = ["insert", "update", "delete"];

// SQLite puts the trigger body inline; Postgres needs it in a function. The
// WHEN clause moves into the body too, because the app's conditions use EXISTS
// subqueries, which Postgres rejects in a trigger's own WHEN.
function translateCreateTrigger(sql, context) {
  const parsed = parse(sql);
  let n = 1; // past CREATE
  while (wordIs(parsed.at(n), "temp") || wordIs(parsed.at(n), "temporary")) n += 1;
  n += 1; // past TRIGGER
  if (wordIs(parsed.at(n), "if")) n += 3; // IF NOT EXISTS
  const name = bareName(parsed.at(n));
  n += 1;

  let timing = "AFTER";
  if (wordIs(parsed.at(n), "before")) {
    timing = "BEFORE";
    n += 1;
  } else if (wordIs(parsed.at(n), "after")) {
    n += 1;
  } else if (wordIs(parsed.at(n), "instead")) {
    timing = "INSTEAD OF";
    n += 2;
  }

  const event = String(parsed.at(n).value).toLowerCase();
  if (!TRIGGER_EVENTS.includes(event)) throw new Error(`unsupported trigger event in ${name}`);
  n += 1;
  let updateColumns = "";
  if (event === "update" && wordIs(parsed.at(n), "of")) {
    n += 1;
    const columns = [];
    while (n < parsed.count && !wordIs(parsed.at(n), "on")) {
      const token = parsed.at(n);
      if (token.type === "word" || token.type === "qident") {
        columns.push(quoteIdent(bareName(token)));
      }
      n += 1;
    }
    updateColumns = ` OF ${columns.join(", ")}`;
  }
  while (n < parsed.count && !wordIs(parsed.at(n), "on")) n += 1;
  n += 1;
  const table = bareName(parsed.at(n));
  n += 1;
  if (context) context.triggerTables.set(name, table);

  // FOR EACH ROW is implied in SQLite and required in Postgres.
  if (wordIs(parsed.at(n), "for")) n += 3;

  const beginCode = parsed.find((token) => wordIs(token, "begin"), n);
  let condition = null;
  if (wordIs(parsed.at(n), "when")) {
    condition = translateStatement(
      render(parsed.tokens.slice(parsed.index(n + 1), parsed.index(beginCode)))
    ).text;
  }

  // The body runs to the matching END, stepping over any CASE … END inside it.
  let depth = 0;
  let endCode = -1;
  for (let j = beginCode + 1; j < parsed.count; j += 1) {
    if (wordIs(parsed.at(j), "case")) depth += 1;
    else if (wordIs(parsed.at(j), "end")) {
      if (depth === 0) {
        endCode = j;
        break;
      }
      depth -= 1;
    }
  }
  const bodyTokens = parsed.tokens.slice(
    parsed.index(beginCode + 1),
    endCode === -1 ? parsed.tokens.length : parsed.index(endCode)
  );
  const translated = splitTriggerBody(bodyTokens)
    .map((statement) => translateTriggerStatement(statement, context))
    .filter(Boolean);

  const returnValue = timing === "BEFORE" ? (event === "delete" ? "OLD" : "NEW") : "NULL";
  const functionName = `${name}_ow_fn`;
  const body = condition
    ? `  IF ${condition} THEN\n    ${translated.join(";\n    ")};\n  END IF;`
    : `  ${translated.join(";\n  ")}${translated.length ? ";" : ""}`;

  return [
    `CREATE OR REPLACE FUNCTION ${quoteIdent(functionName)}() RETURNS trigger\n` +
      `LANGUAGE plpgsql AS $ow_trigger$\nBEGIN\n${body}\n  RETURN ${returnValue};\nEND;\n$ow_trigger$`,
    `DROP TRIGGER IF EXISTS ${quoteIdent(name)} ON ${quoteIdent(table)}`,
    `CREATE TRIGGER ${quoteIdent(name)} ${timing} ${event.toUpperCase()}${updateColumns} ` +
      `ON ${quoteIdent(table)} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(functionName)}()`,
    alwaysFire(table, name),
  ];
}

function splitTriggerBody(tokens) {
  const statements = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && punctIs(tokens[i], ";")) {
      statements.push(tokens.slice(from, i));
      from = i + 1;
    }
  }
  if (from < tokens.length) statements.push(tokens.slice(from));
  return statements.map((statement) => render(statement).trim()).filter(Boolean);
}

function translateTriggerStatement(sql, context) {
  return translateFtsInsert(sql, context) || translateStatement(sql).text;
}

/**
 * fts5 external-content tables take their delete command as a row:
 *   INSERT INTO notes_fts(notes_fts, rowid, …) VALUES ('delete', old.id, …)
 * There is no such protocol on a plain table, so the command becomes the
 * DELETE it stands for, and an ordinary insert becomes an upsert.
 */
function translateFtsInsert(sql, context) {
  if (!context || !context.ftsTables.size) return null;
  const parsed = translateStatement(sql);
  if (!parsed.insertTable || !context.ftsTables.has(parsed.insertTable)) return null;
  const columns = parsed.insertColumns || [];
  if (columns[0] === parsed.insertTable) {
    const values = valuesList(sql);
    if (!values || values.length < 2) return null;
    const rowid = translateStatement(values[1]).text;
    return `DELETE FROM ${quoteIdent(parsed.insertTable)} WHERE "rowid" = ${rowid}`;
  }
  const updates = columns
    .filter((column) => column !== "rowid")
    .map((column) => `${quoteIdent(column)} = excluded.${quoteIdent(column)}`);
  if (!updates.length) return `${parsed.text} ON CONFLICT ("rowid") DO NOTHING`;
  return `${parsed.text} ON CONFLICT ("rowid") DO UPDATE SET ${updates.join(", ")}`;
}

// The expressions inside the VALUES (…) of a single-row INSERT.
function valuesList(sql) {
  const parsed = parse(sql);
  const valuesCode = parsed.find((token) => wordIs(token, "values"));
  if (valuesCode === -1) return null;
  const open = parsed.index(valuesCode + 1);
  if (!punctIs(parsed.tokens[open], "(")) return null;
  const close = matchParen(parsed.tokens, open);
  return splitTopLevel(parsed.tokens, open + 1, close).map((item) => render(item).trim());
}

/**
 * Translate one schema statement, which may expand into several Postgres ones.
 * `context` carries the fts5 tables and trigger owners seen so far.
 */
function translateDdlStatement(sql, context) {
  const head = leadingWords(sql, 6);
  if (/^create (?:temp |temporary )?virtual table/.test(head)) {
    return translateCreateFtsTable(sql, context);
  }
  if (/^create (?:temp |temporary )?trigger/.test(head))
    return translateCreateTrigger(sql, context);
  if (/^create (?:temp |temporary )?table/.test(head)) return translateCreateTable(sql);
  if (/^create (?:unique )?index/.test(head)) {
    // Index expressions can hold SQLite functions, but the shape is the same.
    return [translateStatement(sql).text];
  }
  if (/^alter table/.test(head) && /\badd\b/.test(head)) return translateAlterTable(sql);
  if (/^drop trigger/.test(head)) {
    // SQLite drops a trigger by name alone; Postgres wants its table.
    const parsed = parse(sql);
    const name = bareName(parsed.at(parsed.count - 1));
    const table = context && context.triggerTables.get(name);
    return table ? [`DROP TRIGGER IF EXISTS ${quoteIdent(name)} ON ${quoteIdent(table)}`] : [];
  }
  if (/^(vacuum|analyze|reindex)/.test(head)) return [];
  return [translateStatement(sql).text];
}

/**
 * What a schema statement does, in sqlite_master's terms: which object it
 * creates, renames or drops. pgDatabase.js keeps that table in step so the
 * app can read its own schema back the way SQLite would show it.
 */
function describeDdl(sql) {
  const parsed = parse(sql);
  if (!parsed.count) return null;
  const head = String(parsed.at(0).value).toLowerCase();

  if (head === "create") {
    let n = 1;
    while (
      wordIs(parsed.at(n), "temp") ||
      wordIs(parsed.at(n), "temporary") ||
      wordIs(parsed.at(n), "unique") ||
      wordIs(parsed.at(n), "virtual")
    ) {
      n += 1;
    }
    const kind = String(parsed.at(n).value).toLowerCase();
    n += 1;
    if (wordIs(parsed.at(n), "if")) n += 3;
    const name = bareName(parsed.at(n));
    let tblName = name;
    if (kind === "index" || kind === "trigger") {
      const onCode = parsed.find((token) => wordIs(token, "on"), n);
      if (onCode !== -1) tblName = bareName(parsed.at(onCode + 1));
    }
    if (!["table", "index", "trigger", "view"].includes(kind)) return null;
    return { action: "create", type: kind, name, tblName };
  }

  if (head === "drop") {
    const kind = String(parsed.at(1).value).toLowerCase();
    let n = 2;
    if (wordIs(parsed.at(n), "if")) n += 2;
    return { action: "drop", type: kind, name: bareName(parsed.at(n)) };
  }

  if (head === "alter") {
    const name = bareName(parsed.at(2));
    const renameCode = parsed.find((token) => wordIs(token, "rename"));
    if (renameCode !== -1 && wordIs(parsed.at(renameCode + 1), "to")) {
      return {
        action: "rename",
        type: "table",
        name,
        newName: bareName(parsed.at(renameCode + 2)),
      };
    }
    const addCode = parsed.find((token) => wordIs(token, "add"));
    if (addCode !== -1) {
      let defCode = addCode + 1;
      if (wordIs(parsed.at(defCode), "column")) defCode += 1;
      return {
        action: "addColumn",
        type: "table",
        name,
        columnDef: render(parsed.tokens.slice(parsed.index(defCode))).trim(),
      };
    }
  }
  return null;
}

// SQLite appends a new column to the CREATE statement it has stored, and one
// migration copies a table by reading that text back.
function appendColumnToStoredSql(storedSql, columnDef) {
  if (!storedSql) return storedSql;
  const close = storedSql.lastIndexOf(")");
  if (close === -1) return storedSql;
  return `${storedSql.slice(0, close).replace(/\s+$/, "")}, ${columnDef}${storedSql.slice(close)}`;
}

module.exports = {
  appendColumnToStoredSql,
  describeDdl,
  isDdl,
  quoteIdent,
  splitTopLevel,
  translateAlterTable,
  translateCreateFtsTable,
  translateCreateTable,
  translateCreateTrigger,
  translateDdlStatement,
  translateFtsInsert,
  TYPE_MAP,
};
