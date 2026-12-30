import fs from "node:fs";
import path from "node:path";
import { createEmptyImportBundle } from "../types.js";
import { durationToMs, normalizeDate, parseCsv, parseJsonText } from "../shared/csv.js";
import { deterministicUuid, shortHash } from "../shared/deterministicId.js";
import {
  isLikelyDictionaryTerm,
  mergeImportBundles,
  sanitizeDictionaryWords,
  sanitizeSnippets,
} from "../shared/sanitize.js";
import {
  findSqliteColumn,
  findSqliteTable,
  quoteSqliteIdentifier,
  sqliteIdToString,
  withSqliteSnapshot,
} from "../shared/sqliteSnapshot.js";
import { MAX_ZIP_UNCOMPRESSED_BYTES } from "../shared/zip.js";

const CSV_HEADER_WORDS = new Set([
  "word",
  "words",
  "phrase",
  "term",
  "vocabulary",
  "misspelling",
  "spoken",
  "from",
  "trigger",
  "correction",
  "replacement",
  "written",
  "output",
  "to",
]);

function isLikelyCsvHeader(row) {
  const firstTwo = row
    .slice(0, 2)
    .map((cell) => cell.trim().toLowerCase())
    .filter(Boolean);
  return firstTwo.length > 0 && firstTwo.every((cell) => CSV_HEADER_WORDS.has(cell));
}

function isTruthyFlag(value) {
  return value === 1 || value === true || value === "1" || value === "true";
}

function isDeletedValue(colName, value) {
  if (value == null || value === "" || value === 0 || value === false || value === "0") {
    return false;
  }
  // Timestamp columns like `deletedAt` / `deleted_at` treat any non-empty value as deleted.
  if (colName && /deleted.?at/i.test(colName)) return true;
  return isTruthyFlag(value);
}

/**
 * Extract dictionary, snippets, history, and notes from an already-open read-only
 * Wispr Flow SQLite handle (`flow.sqlite`). Uses schema introspection and explicit
 * column projection so BLOB columns (audio/screenshots) are never read.
 */
export function parseWisprFlowSqlite(db, schema) {
  const bundle = createEmptyImportBundle("wispr-flow", { folderName: "Wispr Flow" });
  const rawWords = [];
  const rawSnippets = [];

  // 1. Dictation History
  const historyTable = findSqliteTable(schema, [
    "History",
    "history",
    "transcriptions",
    "dictations",
  ]);
  if (historyTable) {
    const { tableName, columns } = historyTable;
    const idCol = findSqliteColumn(columns, ["transcriptEntityId", "entityId", "uuid", "id"]);
    const asrCol = findSqliteColumn(columns, ["asrText", "rawText", "rawTranscript"]);
    const formattedCol = findSqliteColumn(columns, ["formattedText", "text", "cleanedText"]);
    const editedCol = findSqliteColumn(columns, ["editedText", "finalText"]);
    const tsCol = findSqliteColumn(columns, ["timestamp", "createdAt", "created_at", "date"]);
    const durCol = findSqliteColumn(columns, ["duration", "audioDuration", "durationMs"]);
    const deletedCol = findSqliteColumn(columns, [
      "isDeleted",
      "deleted",
      "deletedAt",
      "deleted_at",
    ]);
    const modelCol = findSqliteColumn(columns, ["model", "asrModel"]);

    const selectedCols = [
      idCol,
      asrCol,
      formattedCol,
      editedCol,
      tsCol,
      durCol,
      deletedCol,
      modelCol,
    ].filter(Boolean);

    if (selectedCols.length > 0 && (asrCol || formattedCol || editedCol)) {
      const colList = selectedCols.map(quoteSqliteIdentifier).join(", ");
      const rows = db.prepare(`SELECT ${colList} FROM ${quoteSqliteIdentifier(tableName)}`).all();
      const seenIds = new Set();

      for (const row of rows) {
        if (deletedCol && isDeletedValue(deletedCol, row[deletedCol])) continue;
        const edited = editedCol ? String(row[editedCol] ?? "").trim() : "";
        const formatted = formattedCol ? String(row[formattedCol] ?? "").trim() : "";
        const asr = asrCol ? String(row[asrCol] ?? "").trim() : "";
        const text = edited || formatted || asr;
        if (!text) continue;

        const rawId = idCol ? sqliteIdToString(row[idCol]) : "";
        const tsRaw = tsCol ? row[tsCol] : null;
        const timestamp = tsRaw != null ? normalizeDate(tsRaw) : null;
        const key = rawId || shortHash(`${timestamp ?? ""}|${text}`);
        const clientTranscriptionId = deterministicUuid("openwhispr-wispr-flow-tx", key);
        if (seenIds.has(clientTranscriptionId)) continue;
        seenIds.add(clientTranscriptionId);

        bundle.transcriptions.push({
          clientTranscriptionId,
          text,
          rawText: asr && asr !== text ? asr : null,
          audioDurationMs: durCol
            ? durationToMs(row[durCol], /ms$/i.test(durCol) ? "ms" : "auto")
            : null,
          provider: "import:wispr-flow",
          model: modelCol && row[modelCol] ? String(row[modelCol]).trim() : null,
          timestamp,
        });
      }
    }
  }

  // 2. Dictionary (and inline snippets when stored with isSnippet = 1)
  const dictTable = findSqliteTable(schema, [
    "Dictionary",
    "dictionary",
    "DictionaryEntries",
    "Vocabulary",
    "Words",
  ]);
  if (dictTable) {
    const { tableName, columns } = dictTable;
    const phraseCol = findSqliteColumn(columns, [
      "phrase",
      "word",
      "term",
      "spoken",
      "misspelling",
      "trigger",
      "name",
    ]);
    const replacementCol = findSqliteColumn(columns, [
      "replacement",
      "correction",
      "written",
      "expansion",
      "text",
      "output",
    ]);
    const isSnippetCol = findSqliteColumn(columns, ["isSnippet", "is_snippet", "snippet"]);
    const deletedCol = findSqliteColumn(columns, [
      "isDeleted",
      "deleted",
      "deletedAt",
      "deleted_at",
    ]);

    const selectedCols = [phraseCol, replacementCol, isSnippetCol, deletedCol].filter(Boolean);
    if (selectedCols.length > 0 && (phraseCol || replacementCol)) {
      const colList = selectedCols.map(quoteSqliteIdentifier).join(", ");
      const rows = db.prepare(`SELECT ${colList} FROM ${quoteSqliteIdentifier(tableName)}`).all();

      for (const row of rows) {
        if (deletedCol && isDeletedValue(deletedCol, row[deletedCol])) continue;
        const phrase = phraseCol ? String(row[phraseCol] ?? "").trim() : "";
        const replacement = replacementCol ? String(row[replacementCol] ?? "").trim() : "";
        const asSnippet = isSnippetCol ? isTruthyFlag(row[isSnippetCol]) : false;

        if (asSnippet) {
          if (phrase && replacement) {
            rawSnippets.push({ trigger: phrase, replacement });
          }
          continue;
        }

        if (replacement) {
          if (isLikelyDictionaryTerm(replacement)) rawWords.push(replacement);
          if (phrase && phrase.toLowerCase() !== replacement.toLowerCase()) {
            rawSnippets.push({ trigger: phrase, replacement });
          }
        } else if (phrase) {
          rawWords.push(phrase);
        }
      }
    }
  }

  // 3. Dedicated Snippets table (if separate from Dictionary)
  const snippetsTable = findSqliteTable(schema, ["Snippets", "snippets", "Shortcuts", "shortcuts"]);
  if (snippetsTable && snippetsTable.tableName !== dictTable?.tableName) {
    const { tableName, columns } = snippetsTable;
    const triggerCol = findSqliteColumn(columns, ["trigger", "name", "shortcut", "phrase", "key"]);
    const expansionCol = findSqliteColumn(columns, [
      "replacement",
      "expansion",
      "text",
      "body",
      "content",
      "value",
    ]);
    const deletedCol = findSqliteColumn(columns, [
      "isDeleted",
      "deleted",
      "deletedAt",
      "deleted_at",
    ]);
    const selectedCols = [triggerCol, expansionCol, deletedCol].filter(Boolean);

    if (triggerCol && expansionCol) {
      const colList = selectedCols.map(quoteSqliteIdentifier).join(", ");
      const rows = db.prepare(`SELECT ${colList} FROM ${quoteSqliteIdentifier(tableName)}`).all();
      for (const row of rows) {
        if (deletedCol && isDeletedValue(deletedCol, row[deletedCol])) continue;
        const trigger = String(row[triggerCol] ?? "").trim();
        const replacement = String(row[expansionCol] ?? "").trim();
        if (trigger && replacement) rawSnippets.push({ trigger, replacement });
      }
    }
  }

  // 4. Optional Notes / Scratchpad table
  const notesTable = findSqliteTable(schema, ["Notes", "notes", "Scratchpad", "scratchpad"]);
  if (notesTable) {
    const { tableName, columns } = notesTable;
    const idCol = findSqliteColumn(columns, ["id", "noteId", "entityId", "uuid"]);
    const titleCol = findSqliteColumn(columns, ["title", "name", "heading"]);
    const contentCol = findSqliteColumn(columns, ["content", "body", "text", "markdown"]);
    const tsCol = findSqliteColumn(columns, ["createdAt", "created_at", "timestamp", "updatedAt"]);
    const deletedCol = findSqliteColumn(columns, [
      "isDeleted",
      "deleted",
      "deletedAt",
      "deleted_at",
    ]);

    const selectedCols = [idCol, titleCol, contentCol, tsCol, deletedCol].filter(Boolean);
    if (contentCol) {
      const colList = selectedCols.map(quoteSqliteIdentifier).join(", ");
      const rows = db.prepare(`SELECT ${colList} FROM ${quoteSqliteIdentifier(tableName)}`).all();
      const seenNoteIds = new Set();
      for (const row of rows) {
        if (deletedCol && isDeletedValue(deletedCol, row[deletedCol])) continue;
        const content = String(row[contentCol] ?? "").trim();
        if (!content) continue;
        const rawTitle = titleCol ? String(row[titleCol] ?? "").trim() : "";
        const title = rawTitle || content.split(/\r?\n/)[0].slice(0, 60) || "Untitled Note";
        const createdAt = tsCol && row[tsCol] != null ? normalizeDate(row[tsCol]) : null;
        const key =
          (idCol ? sqliteIdToString(row[idCol]) : "") ||
          shortHash(`${title}|${createdAt ?? ""}|${content.slice(0, 120)}`);
        const clientNoteId = deterministicUuid("openwhispr-wispr-flow-note", key);
        if (seenNoteIds.has(clientNoteId)) continue;
        seenNoteIds.add(clientNoteId);

        bundle.notes.push({
          clientNoteId,
          sourceFile: `wispr-flow:${key}`,
          title,
          content,
          noteType: "personal",
          folderName: "Wispr Flow",
          subfolderName: null,
          transcript: null,
          participants: null,
          createdAt,
        });
      }
    }
  }

  const dictResult = sanitizeDictionaryWords(rawWords);
  bundle.dictionary = dictResult.words;
  if (dictResult.tooLong > 0) {
    bundle.warnings.push({ code: "DICTIONARY_TOO_LONG", detail: String(dictResult.tooLong) });
  }
  if (dictResult.unreadable > 0) {
    bundle.warnings.push({ code: "DICTIONARY_UNREADABLE", detail: String(dictResult.unreadable) });
  }

  const snippetResult = sanitizeSnippets(rawSnippets);
  bundle.snippets = snippetResult.snippets;
  if (snippetResult.tooLong > 0) {
    bundle.warnings.push({
      code: "SNIPPET_TRIGGER_TOO_LONG",
      detail: String(snippetResult.tooLong),
    });
  }

  return bundle;
}

/**
 * Parse a Wispr Flow official Dictionary CSV export (1-column word list OR
 * 2-column misspelling,correction pairs).
 */
export function parseWisprFlowDictionaryCsv(text) {
  const bundle = createEmptyImportBundle("wispr-flow", { folderName: "Wispr Flow" });
  const { rows, warnings } = parseCsv(text);
  bundle.warnings.push(...warnings);
  if (rows.length === 0) return bundle;

  const startIndex = isLikelyCsvHeader(rows[0]) ? 1 : 0;
  const rawWords = [];
  const rawSnippets = [];

  for (let i = startIndex; i < rows.length; i += 1) {
    const row = rows[i];
    const col0 = (row[0] ?? "").trim();
    const col1 = (row[1] ?? "").trim();
    if (!col0 && !col1) continue;

    if (col0 && col1) {
      if (isLikelyDictionaryTerm(col1)) rawWords.push(col1);
      if (col0.toLowerCase() !== col1.toLowerCase()) {
        rawSnippets.push({ trigger: col0, replacement: col1 });
      }
    } else {
      rawWords.push(col0 || col1);
    }
  }

  const dictResult = sanitizeDictionaryWords(rawWords);
  bundle.dictionary = dictResult.words;
  const snippetResult = sanitizeSnippets(rawSnippets);
  bundle.snippets = snippetResult.snippets;
  if (dictResult.tooLong > 0) {
    bundle.warnings.push({ code: "DICTIONARY_TOO_LONG", detail: String(dictResult.tooLong) });
  }
  return bundle;
}

/**
 * Parse a Wispr Flow official Snippets JSON export (`[{ name, text }]`).
 */
export function parseWisprFlowSnippetsJson(text) {
  const bundle = createEmptyImportBundle("wispr-flow", { folderName: "Wispr Flow" });
  let parsed;
  try {
    parsed = parseJsonText(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON file"), { code: "INVALID_JSON" });
  }

  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.snippets)
      ? parsed.snippets
      : null;
  if (!list) {
    throw Object.assign(new Error("Unrecognized Wispr Flow snippets JSON"), {
      code: "UNRECOGNIZED_FORMAT",
    });
  }

  const rawSnippets = list
    .filter((item) => item && typeof item === "object")
    .map((item) => ({
      trigger: item.name ?? item.trigger ?? item.shortcut ?? "",
      replacement: item.text ?? item.replacement ?? item.expansion ?? "",
    }));

  const snippetResult = sanitizeSnippets(rawSnippets);
  bundle.snippets = snippetResult.snippets;
  if (snippetResult.tooLong > 0) {
    bundle.warnings.push({
      code: "SNIPPET_TRIGGER_TOO_LONG",
      detail: String(snippetResult.tooLong),
    });
  }
  return bundle;
}

export async function importWisprFlowFiles(filePaths) {
  const bundles = [];
  for (const filePath of filePaths) {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".sqlite" || ext === ".db" || ext === ".sqlite3") {
      const bundle = await withSqliteSnapshot(filePath, (db, schema) =>
        parseWisprFlowSqlite(db, schema)
      );
      bundles.push(bundle);
    } else if (ext === ".csv") {
      if (fs.statSync(filePath).size > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw Object.assign(new Error("File too large"), { code: "FILE_TOO_LARGE" });
      }
      bundles.push(parseWisprFlowDictionaryCsv(fs.readFileSync(filePath, "utf8")));
    } else if (ext === ".json") {
      if (fs.statSync(filePath).size > MAX_ZIP_UNCOMPRESSED_BYTES) {
        throw Object.assign(new Error("File too large"), { code: "FILE_TOO_LARGE" });
      }
      bundles.push(parseWisprFlowSnippetsJson(fs.readFileSync(filePath, "utf8")));
    } else {
      throw Object.assign(new Error(`Unsupported Wispr Flow file: ${ext}`), {
        code: "UNRECOGNIZED_FORMAT",
      });
    }
  }
  return bundles.length === 1
    ? bundles[0]
    : mergeImportBundles("wispr-flow", bundles, "Wispr Flow");
}
