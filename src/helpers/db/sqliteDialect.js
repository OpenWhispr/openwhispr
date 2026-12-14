// SQLite SQL in, Postgres SQL out.
//
// database.js holds ~770 prepared statements written in SQLite's dialect, and
// rewriting them by hand would fork the file permanently. Instead every
// statement passes through here on its way to the server, so the SQLite
// backend stays the source of truth and the Postgres backend tracks it.
//
// The translation is token-based rather than regex-based: a naive
// s/datetime(/ow_datetime(/ also rewrites the word inside a note's text
// literal. tokenize() separates code from strings, quoted identifiers and
// comments, and only code is touched.

const FUNCTION_RENAMES = new Map([
  ["datetime", "ow_datetime"],
  ["date", "ow_date"],
  ["time", "ow_time"],
  ["julianday", "ow_julianday"],
  ["strftime", "ow_strftime"],
  ["randomblob", "ow_randomblob"],
  ["random", "ow_random"],
  ["hex", "ow_hex"],
  ["json_valid", "ow_json_valid"],
  ["json_type", "ow_json_type"],
  ["json_each", "ow_json_each"],
  ["json_array_length", "ow_json_array_length"],
  ["json_extract", "ow_json_extract"],
  ["trim", "btrim"],
  ["instr", "ow_instr"],
  ["substr", "ow_substr"],
  ["total", "ow_total"],
]);

// SQLite overloads max()/min(): one argument is the aggregate, several is the
// scalar pick. Postgres splits them into max()/GREATEST and min()/LEAST.
// SQLite's UPDATE conflict clauses. Only IGNORE is used by the app; the rest
// are recognised so they cannot reach Postgres as a syntax error.
const UPDATE_ACTIONS = new Set(["ignore", "replace", "abort", "fail", "rollback"]);

const SCALAR_PICKS = new Map([
  ["max", "GREATEST"],
  ["min", "LEAST"],
]);

const WORD_RE = /[A-Za-z_\u0080-\uFFFF][A-Za-z0-9_$\u0080-\uFFFF]*/y;
const NUMBER_RE = /[0-9]+(\.[0-9]+)?([eE][+-]?[0-9]+)?|\.[0-9]+/y;

// Words that can follow AS without being an alias, so CAST(x AS Integer) is
// left alone by the alias-quoting rule.
const TYPE_WORDS = new Set([
  "integer",
  "int",
  "bigint",
  "smallint",
  "text",
  "blob",
  "bytea",
  "real",
  "numeric",
  "decimal",
  "boolean",
  "date",
  "datetime",
  "timestamp",
  "varchar",
  "char",
  "double",
  "float",
  "identity",
  "select",
]);

function tokenize(sql) {
  const tokens = [];
  let i = 0;
  const push = (type, value) => tokens.push({ type, value });
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      let j = i;
      while (j < sql.length && /\s/.test(sql[j])) j += 1;
      push("ws", sql.slice(i, j));
      i = j;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      const end = sql.indexOf("\n", i);
      const stop = end === -1 ? sql.length : end;
      push("comment", sql.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      const stop = end === -1 ? sql.length : end + 2;
      push("comment", sql.slice(i, stop));
      i = stop;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      push("string", sql.slice(i, Math.min(j + 1, sql.length)));
      i = j + 1;
      continue;
    }
    if (ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === close && sql[j + 1] === close && close !== "]") j += 2;
        else if (sql[j] === close) break;
        else j += 1;
      }
      // Backticks and brackets are SQLite-only quoting; Postgres wants "".
      const inner = sql.slice(i + 1, j);
      push("qident", ch === '"' ? sql.slice(i, j + 1) : `"${inner.replace(/"/g, '""')}"`);
      i = j + 1;
      continue;
    }
    if (ch === "?") {
      NUMBER_RE.lastIndex = i + 1;
      const numbered = NUMBER_RE.exec(sql);
      if (numbered && numbered.index === i + 1) {
        push("param", sql.slice(i, i + 1 + numbered[0].length));
        i += 1 + numbered[0].length;
      } else {
        push("param", "?");
        i += 1;
      }
      continue;
    }
    if (ch === "@" || ch === ":" || ch === "$") {
      WORD_RE.lastIndex = i + 1;
      const name = WORD_RE.exec(sql);
      if (name && name.index === i + 1) {
        push("param", sql.slice(i, i + 1 + name[0].length));
        i += 1 + name[0].length;
        continue;
      }
    }
    NUMBER_RE.lastIndex = i;
    const number = NUMBER_RE.exec(sql);
    if (number && number.index === i) {
      push("number", number[0]);
      i += number[0].length;
      continue;
    }
    WORD_RE.lastIndex = i;
    const word = WORD_RE.exec(sql);
    if (word && word.index === i) {
      push("word", word[0]);
      i += word[0].length;
      continue;
    }
    push("punct", ch);
    i += 1;
  }
  return tokens;
}

function render(tokens) {
  return tokens.map((token) => token.value).join("");
}

const isCode = (token) => token.type !== "ws" && token.type !== "comment";

function nextCodeIndex(tokens, from) {
  for (let i = from; i < tokens.length; i += 1) if (isCode(tokens[i])) return i;
  return -1;
}

function prevCodeIndex(tokens, from) {
  for (let i = from; i >= 0; i -= 1) if (isCode(tokens[i])) return i;
  return -1;
}

const wordIs = (token, text) =>
  Boolean(token) && token.type === "word" && token.value.toLowerCase() === text;

const punctIs = (token, text) => Boolean(token) && token.type === "punct" && token.value === text;

// Index of the ')' closing the '(' at `open`.
function matchParen(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// How many top-level arguments sit between `open` and `close`.
function argumentCount(tokens, open, close) {
  if (nextCodeIndex(tokens, open + 1) === close) return 0;
  let depth = 0;
  let count = 1;
  for (let i = open + 1; i < close; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && punctIs(tokens[i], ",")) count += 1;
  }
  return count;
}

// Start of the simple expression ending at `end`: a dotted identifier, or a
// parenthesised group. Used to wrap the left side of `col IN (SELECT value
// FROM json_each(?))`, whose values arrive as text.
function expressionStart(tokens, end) {
  let i = end;
  if (punctIs(tokens[i], ")")) {
    let depth = 0;
    for (; i >= 0; i -= 1) {
      if (punctIs(tokens[i], ")")) depth += 1;
      else if (punctIs(tokens[i], "(")) {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    return i;
  }
  while (i >= 0) {
    const dot = prevCodeIndex(tokens, i - 1);
    if (dot >= 0 && punctIs(tokens[dot], ".")) {
      const owner = prevCodeIndex(tokens, dot - 1);
      if (owner >= 0 && (tokens[owner].type === "word" || tokens[owner].type === "qident")) {
        i = owner;
        continue;
      }
    }
    break;
  }
  return i;
}

// Whether a token range reads as a condition rather than a value: it holds a
// comparison or a boolean connective somewhere inside.
const CONDITION_WORDS = new Set([
  "and",
  "or",
  "not",
  "is",
  "like",
  "ilike",
  "in",
  "exists",
  "between",
]);
const CONDITION_PUNCT = new Set(["=", "<", ">"]);

function holdsCondition(tokens, start, end) {
  for (let i = start; i <= end; i += 1) {
    // An earlier rewrite may have widened a keyword, so `IS NOT` now reads as
    // the single token `IS DISTINCT FROM`; the first word still names it.
    if (tokens[i].type === "word" && CONDITION_WORDS.has(leadingWord(tokens[i].value))) return true;
    if (tokens[i].type === "punct" && CONDITION_PUNCT.has(tokens[i].value)) return true;
  }
  return false;
}

const leadingWord = (value) => String(value).trim().split(/\s+/)[0].toLowerCase();

// The top-level argument ranges of a call, as [first, last] token indexes.
function argumentRanges(tokens, open, close) {
  const ranges = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < close; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && punctIs(tokens[i], ",")) {
      ranges.push([from, i - 1]);
      from = i + 1;
    }
  }
  if (nextCodeIndex(tokens, from) !== -1 && from < close) ranges.push([from, close - 1]);
  return ranges;
}

// `coalesce(folder_id, '')` reads a missing number as the empty string, which
// SQLite is happy to do and Postgres is not: it unifies the arguments to one
// type first. Where an empty string is one of the alternatives the intent is a
// text comparison, so the rest are cast to match.
function unifyCoalesceTypes(tokens, open, close) {
  const ranges = argumentRanges(tokens, open, close);
  if (ranges.length < 2) return;
  const isStringLiteral = ([start, end]) => {
    const first = nextCodeIndex(tokens, start);
    return (
      first !== -1 &&
      first <= end &&
      tokens[first].type === "string" &&
      prevCodeIndex(tokens, end) === first
    );
  };
  if (!ranges.some(isStringLiteral)) return;
  // A placeholder takes its type from the literal beside it, and wrapping one
  // would hide it from the parameter pass that still has to number it.
  const holdsParameter = ([start, end]) => {
    for (let i = start; i <= end; i += 1) {
      if (tokens[i].type === "param" || tokens[i].type === "bound") return true;
    }
    return false;
  };
  for (const range of ranges) {
    if (isStringLiteral(range) || holdsParameter(range)) continue;
    const first = nextCodeIndex(tokens, range[0]);
    const last = prevCodeIndex(tokens, range[1]);
    if (first === -1 || last === -1 || first > last) continue;
    tokens[first].value = `CAST(${tokens[first].value}`;
    tokens[last].value = `${tokens[last].value} AS text)`;
  }
}

// SQLite's `->>` takes a '$.a.b' path where Postgres takes a key. The path
// form is the only one the app uses, so it becomes an explicit extraction.
function rewriteJsonPathOperators(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (!punctIs(tokens[i], "-")) continue;
    let arrow = 1;
    let next = nextCodeIndex(tokens, i + 1);
    if (!punctIs(tokens[next], ">")) continue;
    let last = next;
    const after = nextCodeIndex(tokens, next + 1);
    if (punctIs(tokens[after], ">")) {
      arrow = 2;
      last = after;
    }
    const pathIndex = nextCodeIndex(tokens, last + 1);
    const path = tokens[pathIndex];
    if (!path || path.type !== "string" || !path.value.startsWith("'$")) continue;
    const target = prevCodeIndex(tokens, i - 1);
    if (target < 0) continue;
    const start = expressionStart(tokens, target);
    tokens[start].value = `ow_json_extract(${tokens[start].value}`;
    tokens[target].value = `${tokens[target].value}, ${path.value})`;
    for (let j = i; j <= pathIndex; j += 1) tokens[j].value = "";
    void arrow;
    // SQLite compares the extracted value as whatever it is; the extraction
    // returns text here, so a number it is compared with becomes one too.
    const operator = nextCodeIndex(tokens, pathIndex + 1);
    const operand = operator === -1 ? -1 : nextCodeIndex(tokens, operator + 1);
    if (
      operator !== -1 &&
      operand !== -1 &&
      tokens[operator].type === "punct" &&
      ["=", "<", ">"].includes(tokens[operator].value) &&
      tokens[operand].type === "number"
    ) {
      tokens[operand].value = `'${tokens[operand].value}'`;
      tokens[operand].type = "string";
    }
  }
}

// SQLite lets a CASE return 1 from one branch and a comparison from another.
// Postgres unifies the branch types, so a bare 0/1 beside a condition becomes
// the boolean it stood for.
function balanceCaseBranches(tokens) {
  const BOOLEAN_WORDS = new Set([
    "and",
    "or",
    "not",
    "is",
    "like",
    "ilike",
    "in",
    "exists",
    "between",
  ]);
  const BOOLEAN_PUNCT = new Set(["=", "<", ">"]);
  for (let i = 0; i < tokens.length; i += 1) {
    if (!wordIs(tokens[i], "case")) continue;
    const branches = caseResultBranches(tokens, i);
    if (branches.length < 2) continue;
    const isCondition = ([start, end]) => {
      for (let j = start; j <= end; j += 1) {
        if (tokens[j].type === "word" && BOOLEAN_WORDS.has(leadingWord(tokens[j].value)))
          return true;
        if (tokens[j].type === "punct" && BOOLEAN_PUNCT.has(tokens[j].value)) return true;
      }
      return false;
    };
    const literalFlag = ([start, end]) => {
      const only = nextCodeIndex(tokens, start);
      if (only === -1 || only > end || prevCodeIndex(tokens, end) !== only) return null;
      if (tokens[only].type !== "number") return null;
      if (tokens[only].value === "1") return "true";
      if (tokens[only].value === "0") return "false";
      return null;
    };
    if (!branches.some(isCondition)) continue;
    for (const branch of branches) {
      const flag = literalFlag(branch);
      if (!flag) continue;
      tokens[nextCodeIndex(tokens, branch[0])].value = flag;
    }
  }
}

// The THEN and ELSE results of one CASE, as [first, last] token ranges.
function caseResultBranches(tokens, caseIndex) {
  const branches = [];
  let depth = 0;
  let start = -1;
  for (let i = caseIndex + 1; i < tokens.length; i += 1) {
    if (wordIs(tokens[i], "case")) depth += 1;
    else if (wordIs(tokens[i], "end")) {
      if (depth === 0) {
        if (start !== -1) branches.push([start, i - 1]);
        return branches;
      }
      depth -= 1;
    } else if (depth === 0 && (wordIs(tokens[i], "then") || wordIs(tokens[i], "else"))) {
      if (start !== -1) branches.push([start, i - 1]);
      start = i + 1;
    } else if (depth === 0 && wordIs(tokens[i], "when") && start !== -1) {
      branches.push([start, i - 1]);
      start = -1;
    }
  }
  return branches;
}

// SQLite lets a grouped query select a column it never grouped by and takes
// that column from an arbitrary row of the group. Postgres refuses unless the
// column is functionally dependent on the grouping key, which it is not across
// a join. Those columns are wrapped in ow_any_value, which picks one value per
// group without splitting the groups that adding them to GROUP BY would.
function wrapUngroupedColumns(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (!wordIs(tokens[i], "group")) continue;
    if (!wordIs(tokens[nextCodeIndex(tokens, i + 1)], "by")) continue;
    const select = enclosingSelect(tokens, i);
    if (select === -1) continue;
    // GROUP BY has already collapsed the rows, so a DISTINCT on top adds
    // nothing — and under it Postgres demands every ORDER BY expression in
    // the select list, which SQLite never did.
    const distinct = nextCodeIndex(tokens, select + 1);
    if (wordIs(tokens[distinct], "distinct")) tokens[distinct].value = "";
    const grouped = new Set(
      groupByItems(tokens, nextCodeIndex(tokens, i + 1) + 1).map((text) => text.toLowerCase())
    );
    for (const [start, end] of selectListItems(tokens, select)) {
      const first = nextCodeIndex(tokens, start);
      const last = prevCodeIndex(tokens, end);
      if (first === -1 || last === -1 || first > last) continue;
      const column = plainColumnRange(tokens, first, last);
      if (!column) continue;
      if (grouped.has(column.text.toLowerCase())) continue;
      tokens[first].value = `ow_any_value(${tokens[first].value}`;
      // Wrapping would otherwise rename the result column after the function.
      const bareName = column.text.split(".").pop().replace(/^"|"$/g, "");
      const alias = column.endIndex === last ? ` AS "${bareName}"` : "";
      tokens[column.endIndex].value = `${tokens[column.endIndex].value})${alias}`;
    }
  }
}

// The SELECT that owns a clause, at the same parenthesis depth.
function enclosingSelect(tokens, from) {
  let depth = 0;
  for (let i = from; i >= 0; i -= 1) {
    if (punctIs(tokens[i], ")")) depth += 1;
    else if (punctIs(tokens[i], "(")) {
      if (depth === 0) return -1;
      depth -= 1;
    } else if (depth === 0 && wordIs(tokens[i], "select")) return i;
  }
  return -1;
}

// Each top-level item of a SELECT list, as [first, last] token ranges.
function selectListItems(tokens, selectIndex) {
  let depth = 0;
  let end = tokens.length;
  for (let i = selectIndex + 1; i < tokens.length; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && wordIs(tokens[i], "from")) {
      end = i;
      break;
    }
  }
  const items = [];
  depth = 0;
  let from = selectIndex + 1;
  for (let i = from; i < end; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && punctIs(tokens[i], ",")) {
      items.push([from, i - 1]);
      from = i + 1;
    }
  }
  if (from < end) items.push([from, end - 1]);
  return items;
}

function groupByItems(tokens, start) {
  const stops = new Set(["having", "order", "limit", "offset", "window", "union", "returning"]);
  let depth = 0;
  let end = tokens.length;
  for (let i = start; i < tokens.length; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) {
      if (depth === 0) {
        end = i;
        break;
      }
      depth -= 1;
    } else if (
      depth === 0 &&
      tokens[i].type === "word" &&
      stops.has(tokens[i].value.toLowerCase())
    ) {
      end = i;
      break;
    }
  }
  return render(tokens.slice(start, end))
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

// The column a SELECT item names, when the item is nothing but a column
// reference (optionally aliased). Anything else — an aggregate, a subquery, an
// expression — Postgres can judge for itself.
function plainColumnRange(tokens, first, last) {
  const code = [];
  for (let i = first; i <= last; i += 1) {
    if (tokens[i].type !== "ws" && tokens[i].type !== "comment") code.push(i);
  }
  let end = code.length - 1;
  // Drop a trailing alias, with or without AS.
  if (end >= 1 && (tokens[code[end]].type === "word" || tokens[code[end]].type === "qident")) {
    if (wordIs(tokens[code[end - 1]], "as")) end -= 2;
    else if (end >= 2 && punctIs(tokens[code[end - 1]], ".")) {
      // part of a dotted reference, not an alias
    } else if (tokens[code[end - 1]].type === "word" || tokens[code[end - 1]].type === "qident") {
      end -= 1;
    }
  }
  const parts = code.slice(0, end + 1);
  if (!parts.length) return null;
  const isName = (index) => tokens[index].type === "word" || tokens[index].type === "qident";
  if (parts.length === 1 && isName(parts[0])) {
    return { text: tokens[parts[0]].value, endIndex: parts[0] };
  }
  if (
    parts.length === 3 &&
    isName(parts[0]) &&
    punctIs(tokens[parts[1]], ".") &&
    isName(parts[2])
  ) {
    return {
      text: `${tokens[parts[0]].value}.${tokens[parts[2]].value}`,
      endIndex: parts[2],
    };
  }
  return null;
}

// SQLite reads any value as a truth value, so a condition the app already
// knows the answer to reaches the database as a literal (`CASE WHEN 0 THEN …`,
// or an `AND 1` from a scope builder with nothing to narrow), and a flag
// column stands in for a test (`CASE WHEN is_all_day THEN …`). Postgres wants
// the boolean each one stands for.
const CONDITION_OPENERS = new Set(["and", "or", "not", "where", "when", "having", "on"]);
const CONDITION_ENDERS = new Set([
  "and",
  "or",
  "then",
  "order",
  "group",
  "limit",
  "offset",
  "having",
  "union",
  "returning",
  "window",
  "where",
  "join",
  "left",
  "right",
  "inner",
  "outer",
  "full",
  "cross",
  "natural",
  "else",
  "end",
  "when",
]);

function booleanizeLiteralConditions(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].type !== "number") continue;
    let before = prevCodeIndex(tokens, i - 1);
    let after = nextCodeIndex(tokens, i + 1);
    // A literal wrapped in its own parentheses is still the condition.
    if (punctIs(tokens[before], "(") && punctIs(tokens[after], ")")) {
      before = prevCodeIndex(tokens, before - 1);
      after = nextCodeIndex(tokens, after + 1);
    }
    if (before === -1 || tokens[before].type !== "word") continue;
    if (!CONDITION_OPENERS.has(tokens[before].value.toLowerCase())) continue;
    const ends =
      after === -1 ||
      punctIs(tokens[after], ")") ||
      punctIs(tokens[after], ";") ||
      (tokens[after].type === "word" && CONDITION_ENDERS.has(tokens[after].value.toLowerCase()));
    if (!ends) continue;
    tokens[i].value = Number(tokens[i].value) === 0 ? "false" : "true";
  }
}

// `CASE WHEN is_all_day THEN …` tests a flag the way SQLite does. Postgres
// needs the comparison spelled out — but only in a searched CASE, since a
// simple `CASE kind WHEN 'x'` compares values, not conditions.
function booleanizeWhenValues(tokens) {
  for (let i = 0; i < tokens.length; i += 1) {
    if (!wordIs(tokens[i], "case")) continue;
    const firstWhen = findCaseWhen(tokens, i);
    if (firstWhen === -1) continue;
    // A simple CASE puts its subject between CASE and WHEN.
    if (nextCodeIndex(tokens, i + 1) !== firstWhen) continue;
    for (const [start, end] of caseConditions(tokens, i)) {
      const first = nextCodeIndex(tokens, start);
      const last = prevCodeIndex(tokens, end);
      if (first === -1 || last === -1 || first > last) continue;
      if (holdsCondition(tokens, first, last)) continue;
      if (tokens[first].type === "number" && first === last) continue;
      tokens[first].value = `(${tokens[first].value}`;
      tokens[last].value = `${tokens[last].value}) <> 0`;
    }
  }
}

function findCaseWhen(tokens, caseIndex) {
  let depth = 0;
  for (let i = caseIndex + 1; i < tokens.length; i += 1) {
    if (wordIs(tokens[i], "case")) depth += 1;
    else if (wordIs(tokens[i], "end")) {
      if (depth === 0) return -1;
      depth -= 1;
    } else if (depth === 0 && wordIs(tokens[i], "when")) return i;
  }
  return -1;
}

// The condition of each WHEN in one CASE, as [first, last] token ranges.
function caseConditions(tokens, caseIndex) {
  const ranges = [];
  let depth = 0;
  let start = -1;
  for (let i = caseIndex + 1; i < tokens.length; i += 1) {
    if (wordIs(tokens[i], "case")) depth += 1;
    else if (wordIs(tokens[i], "end")) {
      if (depth === 0) break;
      depth -= 1;
    } else if (depth === 0 && wordIs(tokens[i], "when")) start = i + 1;
    else if (depth === 0 && wordIs(tokens[i], "then") && start !== -1) {
      ranges.push([start, i - 1]);
      start = -1;
    }
  }
  return ranges;
}

// `? IS NULL` asks only whether a value was supplied, and SQLite needs no more
// than that. Postgres has to know the parameter's type before it can plan the
// comparison, so a placeholder used nowhere else is told it is text.
function typeNullChecks(tokens) {
  const uses = new Map();
  for (const token of tokens) {
    if (token.type === "bound") uses.set(token.value, (uses.get(token.value) || 0) + 1);
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "bound" || uses.get(token.value) !== 1) continue;
    let next = nextCodeIndex(tokens, i + 1);
    if (!wordIs(tokens[next], "is")) continue;
    next = nextCodeIndex(tokens, next + 1);
    if (wordIs(tokens[next], "not")) next = nextCodeIndex(tokens, next + 1);
    if (!wordIs(tokens[next], "null")) continue;
    token.value = `${token.value}::text`;
  }
}

// Walks out from a json_each call to the `IN (` that encloses it.
function findJsonEachSubselect(tokens, callIndex) {
  let depth = 0;
  for (let i = callIndex; i >= 0; i -= 1) {
    if (punctIs(tokens[i], ")")) depth += 1;
    else if (punctIs(tokens[i], "(")) {
      if (depth === 0) {
        const keyword = prevCodeIndex(tokens, i - 1);
        if (wordIs(tokens[keyword], "in")) return keyword;
        return null;
      }
      depth -= 1;
    }
  }
  return null;
}

function castInOperand(tokens, inIndex) {
  let end = prevCodeIndex(tokens, inIndex - 1);
  // `col NOT IN (…)`: the operand is on the other side of the NOT.
  if (wordIs(tokens[end], "not")) end = prevCodeIndex(tokens, end - 1);
  if (end < 0) return;
  const start = expressionStart(tokens, end);
  if (start < 0) return;
  tokens[start].value = `CAST(${tokens[start].value}`;
  tokens[end].value = `${tokens[end].value} AS text)`;
}

/**
 * Translate one SQLite statement into Postgres.
 *
 * Returns the rewritten text plus what the caller still needs: `insertAction`
 * ('ignore' or 'replace') for an INSERT OR … whose ON CONFLICT clause has to
 * be built from the live catalog, and parameter names for named binding.
 */
function translateStatement(sql) {
  const tokens = tokenize(sql);
  const paramNames = [];
  const named = new Map();
  let paramCount = 0;
  let insertAction = null;
  let insertTable = null;
  let insertColumns = null;
  let updateAction = null;
  let updateTable = null;
  let ftsMatchParam = null;
  let ftsMatchAlias = null;

  const nextPlaceholder = () => {
    paramCount += 1;
    return `$${paramCount}`;
  };

  // Turns one SQLite placeholder into its Postgres number, and marks the token
  // as code so a later rewrite (the FTS one) can wrap it without the parameter
  // pass seeing it twice.
  const bindParam = (token) => {
    if (token.value === "?") {
      token.value = nextPlaceholder();
      paramNames.push(null);
    } else if (/^\?[0-9]+$/.test(token.value)) {
      // Numbered SQLite parameters already map one-to-one.
      const index = Number(token.value.slice(1));
      paramCount = Math.max(paramCount, index);
      token.value = `$${index}`;
      paramNames[index - 1] = null;
    } else {
      const name = token.value.slice(1);
      if (named.has(name)) {
        token.value = named.get(name);
      } else {
        const placeholder = nextPlaceholder();
        named.set(name, placeholder);
        paramNames.push(name);
        token.value = placeholder;
      }
    }
    token.type = "bound";
    return token.value;
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];

    if (token.type === "param") {
      bindParam(token);
      continue;
    }

    if (token.type !== "word") continue;
    const lower = token.value.toLowerCase();

    // INSERT OR IGNORE / INSERT OR REPLACE -> ON CONFLICT, appended later once
    // the conflict target is known.
    if (lower === "insert") {
      let cursor = nextCodeIndex(tokens, i + 1);
      if (wordIs(tokens[cursor], "or")) {
        const actionIndex = nextCodeIndex(tokens, cursor + 1);
        const action = tokens[actionIndex] && tokens[actionIndex].value.toLowerCase();
        if (action === "ignore" || action === "replace") {
          insertAction = action;
          for (let j = cursor; j <= actionIndex; j += 1) tokens[j].value = "";
          cursor = nextCodeIndex(tokens, actionIndex + 1);
        }
      }
      if (wordIs(tokens[cursor], "into")) {
        const tableIndex = nextCodeIndex(tokens, cursor + 1);
        const tableToken = tokens[tableIndex];
        if (tableToken && (tableToken.type === "word" || tableToken.type === "qident")) {
          insertTable = tableToken.value.replace(/^"|"$/g, "");
          const open = nextCodeIndex(tokens, tableIndex + 1);
          if (punctIs(tokens[open], "(")) {
            const close = matchParen(tokens, open);
            insertColumns = tokens
              .slice(open + 1, close)
              .filter((t) => t.type === "word" || t.type === "qident")
              .map((t) => t.value.replace(/^"|"$/g, ""));
          }
        }
      }
      continue;
    }

    // Postgres folds an unquoted alias to lower case, so `AS spokenDurationMs`
    // would reach the app as spokendurationms. Quote the ones that care.
    if (lower === "as") {
      const aliasIndex = nextCodeIndex(tokens, i + 1);
      const alias = tokens[aliasIndex];
      if (
        alias &&
        alias.type === "word" &&
        /[A-Z]/.test(alias.value) &&
        /[a-z]/.test(alias.value) &&
        !TYPE_WORDS.has(alias.value.toLowerCase())
      ) {
        alias.value = `"${alias.value}"`;
        alias.type = "qident";
      }
      continue;
    }

    // UPDATE OR IGNORE has no Postgres spelling; the rows it would skip are
    // excluded by a guard the caller builds from the catalog instead.
    if (lower === "update") {
      let cursor = nextCodeIndex(tokens, i + 1);
      if (wordIs(tokens[cursor], "or")) {
        const actionIndex = nextCodeIndex(tokens, cursor + 1);
        const action = tokens[actionIndex] && tokens[actionIndex].value.toLowerCase();
        if (UPDATE_ACTIONS.has(action)) {
          updateAction = action;
          tokens[cursor].value = "";
          tokens[actionIndex].value = "";
          cursor = nextCodeIndex(tokens, actionIndex + 1);
        }
      }
      const table = tokens[cursor];
      if (table && (table.type === "word" || table.type === "qident")) {
        updateTable = table.value.replace(/^"|"$/g, "");
      }
      continue;
    }

    if (lower === "current_timestamp") {
      token.value = "ow_now()";
      continue;
    }

    // SQLite's LIKE is case-insensitive for ASCII; Postgres's is not.
    if (lower === "like") {
      token.value = "ILIKE";
      continue;
    }

    // `a IS b` compares NULLs as equal in SQLite. Postgres needs IS [NOT]
    // DISTINCT FROM for that, except against the NULL literal.
    if (lower === "is") {
      const after = nextCodeIndex(tokens, i + 1);
      if (wordIs(tokens[after], "not")) {
        const target = nextCodeIndex(tokens, after + 1);
        if (!wordIs(tokens[target], "null") && !wordIs(tokens[target], "distinct")) {
          token.value = "IS DISTINCT FROM";
          tokens[after].value = "";
        }
      } else if (
        after >= 0 &&
        !wordIs(tokens[after], "null") &&
        !wordIs(tokens[after], "true") &&
        !wordIs(tokens[after], "false") &&
        !wordIs(tokens[after], "distinct")
      ) {
        token.value = "IS NOT DISTINCT FROM";
      }
      continue;
    }

    // `notes_fts MATCH ?` -> tsvector match, and `ORDER BY notes_fts.rank` ->
    // ts_rank over the same query (see pgRuntime.js for ow_fts_query).
    if (lower === "match") {
      const left = prevCodeIndex(tokens, i - 1);
      const right = nextCodeIndex(tokens, i + 1);
      if (left >= 0 && right >= 0) {
        ftsMatchAlias = tokens[left].value;
        ftsMatchParam =
          tokens[right].type === "param" ? bindParam(tokens[right]) : tokens[right].value;
        tokens[left].value = `${ftsMatchAlias}.tsv`;
        token.value = "@@";
        tokens[right].value = `ow_fts_query(${ftsMatchParam})`;
        tokens[right].type = "bound";
      }
      continue;
    }

    if (lower === "rank" && ftsMatchAlias) {
      const dot = prevCodeIndex(tokens, i - 1);
      const owner = dot >= 0 ? prevCodeIndex(tokens, dot - 1) : -1;
      if (punctIs(tokens[dot], ".") && tokens[owner] && tokens[owner].value === ftsMatchAlias) {
        tokens[owner].value = `ts_rank(${ftsMatchAlias}.tsv, ow_fts_query(${ftsMatchParam}))`;
        tokens[dot].value = "";
        token.value = " DESC";
      }
      continue;
    }

    const open = nextCodeIndex(tokens, i + 1);
    if (!punctIs(tokens[open], "(")) continue;
    const previous = prevCodeIndex(tokens, i - 1);
    // A word before '(' is only a call when it isn't a column reference.
    if (punctIs(tokens[previous], ".")) continue;

    if (SCALAR_PICKS.has(lower)) {
      const close = matchParen(tokens, open);
      if (close > 0 && argumentCount(tokens, open, close) > 1) {
        token.value = SCALAR_PICKS.get(lower);
      } else if (close > 0 && holdsCondition(tokens, open + 1, close - 1)) {
        // SQLite takes the max of a comparison as the max of its 0 and 1;
        // Postgres has no max(boolean). Only a condition is wrapped, so
        // max() over text keeps its own meaning.
        tokens[open].value = "(ow_num(";
        tokens[close].value = "))";
      }
      continue;
    }

    // SQLite sums and averages booleans as 0/1; Postgres has no such
    // aggregate, so the argument is normalised first (see ow_num).
    if (lower === "sum" || lower === "avg") {
      const close = matchParen(tokens, open);
      if (close > 0 && argumentCount(tokens, open, close) === 1) {
        tokens[open].value = "(ow_num(";
        tokens[close].value = "))";
      }
      continue;
    }

    if (lower === "coalesce" || lower === "ifnull") {
      const close = matchParen(tokens, open);
      if (close > 0) unifyCoalesceTypes(tokens, open, close);
      token.value = "coalesce";
      continue;
    }

    if (FUNCTION_RENAMES.has(lower)) {
      token.value = FUNCTION_RENAMES.get(lower);
      if (lower === "json_each") {
        // `col IN (SELECT value FROM json_each(?))` compares a bigint column
        // with the array's text elements; cast the column to match.
        const subselect = findJsonEachSubselect(tokens, i);
        if (subselect) castInOperand(tokens, subselect);
      }
    }
  }

  // A line comment would swallow the rest of the statement once newlines
  // collapse, so comments go before anything else is rendered.
  for (const token of tokens) if (token.type === "comment") token.value = " ";
  rewriteJsonPathOperators(tokens);
  wrapUngroupedColumns(tokens);
  booleanizeLiteralConditions(tokens);
  booleanizeWhenValues(tokens);
  balanceCaseBranches(tokens);
  typeNullChecks(tokens);
  const text = render(tokens).replace(/\s+/g, " ").trim();
  const update = updateAction ? describeUpdate(tokens) : null;
  return {
    text,
    updateAction,
    updateTable,
    updateAssignments: update ? update.assignments : null,
    updateHasWhere: update ? update.hasWhere : false,
    hasConflictUpdate: /\bon\s+conflict\b[\s\S]*\bdo\s+update\b/i.test(text),
    paramNames: paramNames.some((name) => name) ? paramNames : null,
    paramCount,
    insertAction,
    insertTable,
    insertColumns,
  };
}

/**
 * Qualify the columns an upsert reads back.
 *
 * In `ON CONFLICT (name) DO UPDATE SET enabled = COALESCE(@enabled, enabled)`
 * SQLite reads the bare `enabled` as the row already stored. Postgres has both
 * that row and `excluded` in scope and calls the reference ambiguous, so the
 * stored row is named explicitly. The assignment targets on the left of each
 * `=` stay bare, which is what Postgres requires there.
 */
function qualifyConflictUpdate(sql, table, columns) {
  if (!table || !columns || !columns.length) return sql;
  const known = new Set(columns);
  const tokens = tokenize(sql);
  const prefix = `${table.includes('"') ? table : `"${table}"`}.`;

  let start = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    if (!wordIs(tokens[i], "conflict")) continue;
    const doIndex = findWordAfter(tokens, i, "do");
    if (doIndex === -1) continue;
    const updateIndex = nextCodeIndex(tokens, doIndex + 1);
    if (!wordIs(tokens[updateIndex], "update")) continue;
    const setIndex = nextCodeIndex(tokens, updateIndex + 1);
    if (!wordIs(tokens[setIndex], "set")) continue;
    start = setIndex + 1;
    break;
  }
  if (start === -1) return sql;

  let depth = 0;
  let expectingTarget = true;
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (punctIs(token, "(")) depth += 1;
    else if (punctIs(token, ")")) depth -= 1;
    else if (depth === 0 && punctIs(token, ",")) {
      expectingTarget = true;
      continue;
    }
    if (token.type !== "word") continue;
    if (expectingTarget) {
      // The column being assigned; Postgres wants it unqualified.
      expectingTarget = false;
      continue;
    }
    if (!known.has(token.value)) continue;
    const before = prevCodeIndex(tokens, i - 1);
    const after = nextCodeIndex(tokens, i + 1);
    if (punctIs(tokens[before], ".") || punctIs(tokens[after], ".")) continue;
    if (punctIs(tokens[after], "(")) continue;
    token.value = prefix + token.value;
  }
  return render(tokens);
}

function findWordAfter(tokens, from, word) {
  for (let i = from + 1; i < tokens.length; i += 1) {
    if (wordIs(tokens[i], word)) return i;
  }
  return -1;
}

// What an UPDATE sets, and whether it already has a WHERE to extend.
function describeUpdate(tokens) {
  const assignments = [];
  let hasWhere = false;
  let setIndex = -1;
  let depth = 0;
  let end = tokens.length;
  for (let i = 0; i < tokens.length; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && setIndex === -1 && wordIs(tokens[i], "set")) setIndex = i;
    else if (depth === 0 && setIndex !== -1 && wordIs(tokens[i], "where")) {
      hasWhere = true;
      end = i;
      break;
    } else if (depth === 0 && setIndex !== -1 && wordIs(tokens[i], "returning")) {
      end = i;
      break;
    }
  }
  if (setIndex === -1) return { assignments, hasWhere };
  depth = 0;
  let from = setIndex + 1;
  const pieces = [];
  for (let i = from; i < end; i += 1) {
    if (punctIs(tokens[i], "(")) depth += 1;
    else if (punctIs(tokens[i], ")")) depth -= 1;
    else if (depth === 0 && punctIs(tokens[i], ",")) {
      pieces.push([from, i - 1]);
      from = i + 1;
    }
  }
  if (from < end) pieces.push([from, end - 1]);
  for (const [start, stop] of pieces) {
    const column = nextCodeIndex(tokens, start);
    const equals = column === -1 ? -1 : nextCodeIndex(tokens, column + 1);
    if (column === -1 || equals === -1 || !punctIs(tokens[equals], "=")) continue;
    assignments.push({
      column: tokens[column].value.replace(/^"|"$/g, ""),
      expression: render(tokens.slice(equals + 1, stop + 1)).trim(),
    });
  }
  return { assignments, hasWhere };
}

/**
 * Qualify bare column references with their table.
 *
 * An expression lifted out of an UPDATE's SET clause is re-read inside a
 * subquery, where a bare column name would bind to the subquery's own table
 * rather than the row being updated.
 */
function qualifyColumns(sql, table, columns) {
  if (!table || !columns || !columns.length) return sql;
  const known = new Set(columns);
  const tokens = tokenize(sql);
  const prefix = `${table.includes('"') ? table : `"${table}"`}.`;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.type !== "word" || !known.has(token.value)) continue;
    const before = prevCodeIndex(tokens, i - 1);
    const after = nextCodeIndex(tokens, i + 1);
    if (punctIs(tokens[before], ".") || punctIs(tokens[after], ".")) continue;
    if (punctIs(tokens[after], "(")) continue;
    token.value = prefix + token.value;
  }
  return render(tokens);
}

// Split a script into statements on top-level semicolons, so exec() can send a
// multi-statement string and each piece can be translated on its own.
//
// A CREATE TRIGGER is one statement even though its BEGIN … END body is full
// of semicolons, so the split tracks trigger bodies rather than counting
// punctuation alone.
function splitStatements(sql) {
  const tokens = tokenize(sql);
  const statements = [];
  let depth = 0;
  let current = [];
  let statementWords = [];
  let inTriggerBody = false;
  let caseDepth = 0;

  const flush = () => {
    const text = render(current).trim();
    if (text) statements.push(text);
    current = [];
    statementWords = [];
    inTriggerBody = false;
    caseDepth = 0;
  };

  for (const token of tokens) {
    if (token.type === "word") {
      const word = token.value.toLowerCase();
      if (statementWords.length < 4) statementWords.push(word);
      const isTrigger = statementWords[0] === "create" && statementWords.includes("trigger");
      if (isTrigger && !inTriggerBody && word === "begin") inTriggerBody = true;
      else if (inTriggerBody && word === "case") caseDepth += 1;
      else if (inTriggerBody && word === "end") {
        if (caseDepth > 0) caseDepth -= 1;
        else {
          current.push(token);
          flush();
          continue;
        }
      }
    }
    if (punctIs(token, "(")) depth += 1;
    else if (punctIs(token, ")")) depth -= 1;
    if (punctIs(token, ";") && depth === 0 && !inTriggerBody) {
      flush();
      continue;
    }
    current.push(token);
  }
  const tail = render(current).trim();
  if (tail) statements.push(tail);
  return statements;
}

module.exports = {
  argumentCount,
  qualifyColumns,
  qualifyConflictUpdate,
  matchParen,
  nextCodeIndex,
  prevCodeIndex,
  punctIs,
  render,
  splitStatements,
  tokenize,
  translateStatement,
  wordIs,
};
