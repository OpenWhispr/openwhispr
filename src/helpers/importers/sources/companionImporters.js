import fs from "node:fs";
import path from "node:path";
import { load as loadYaml } from "js-yaml";
import { createEmptyImportBundle } from "../types.js";
import {
  normalizeDate,
  parseAttendees,
  parseCsv,
  parseJsonText,
  parseTranscriptToSegments,
  stripBom,
} from "../shared/csv.js";
import { deterministicUuid, shortHash } from "../shared/deterministicId.js";
import {
  buildTranscriptNoteRow,
  decodeHtmlEntities,
  parseMarkdownDocument,
  splitMeetingSummaryAndTranscript,
} from "../shared/markdown.js";
import {
  flattenFolderPath,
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
import { loadSelectedEntries, MAX_ZIP_UNCOMPRESSED_BYTES } from "../shared/zip.js";

// CoreData stores timestamps as seconds since 2001-01-01T00:00:00Z.
const APPLE_EPOCH_OFFSET_MS = Date.UTC(2001, 0, 1, 0, 0, 0);

function coreDataTimestampToSqlite(raw) {
  if (raw == null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num)) return normalizeDate(raw);
  if (num <= 0) return null;
  if (num < 1_400_000_000) {
    return normalizeDate(new Date(APPLE_EPOCH_OFFSET_MS + num * 1000));
  }
  return normalizeDate(num);
}

// ─── 1. macOS System Text Replacements ──────────────────────────────────────

export function parseMacosTextReplacementsSqlite(db, schema) {
  const bundle = createEmptyImportBundle("macos-text-replacements");
  const table = findSqliteTable(schema, ["ZTEXTREPLACEMENTENTRY", "TEXTREPLACEMENTENTRY"]);
  if (!table) return bundle;

  const shortcutCol = findSqliteColumn(table.columns, ["ZSHORTCUT", "shortcut"]);
  const phraseCol = findSqliteColumn(table.columns, ["ZPHRASE", "phrase"]);
  const deletedCol = findSqliteColumn(table.columns, ["ZWASDELETED", "isDeleted"]);
  if (!shortcutCol || !phraseCol) return bundle;

  const cols = [shortcutCol, phraseCol, deletedCol].filter(Boolean).map(quoteSqliteIdentifier);
  const rows = db
    .prepare(`SELECT ${cols.join(", ")} FROM ${quoteSqliteIdentifier(table.tableName)}`)
    .all();

  const rawSnippets = [];
  for (const row of rows) {
    if (deletedCol && Number(row[deletedCol]) === 1) continue;
    const trigger = String(row[shortcutCol] ?? "").trim();
    const replacement = String(row[phraseCol] ?? "").trim();
    if (trigger && replacement) rawSnippets.push({ trigger, replacement });
  }

  const res = sanitizeSnippets(rawSnippets);
  bundle.snippets = res.snippets;
  if (res.tooLong > 0) {
    bundle.warnings.push({ code: "SNIPPET_TRIGGER_TOO_LONG", detail: String(res.tooLong) });
  }
  return bundle;
}

/**
 * Parse an XML `.plist` exported by dragging rows out of macOS
 * System Settings -> Keyboard -> Text Replacements.
 */
export function parseMacosTextReplacementsPlist(xmlText) {
  const bundle = createEmptyImportBundle("macos-text-replacements");
  const src = stripBom(xmlText);
  // Match leaf <dict> elements only (no nested <dict>) so outer keys never leak in.
  const dictMatches = src.match(/<dict\b[^>]*>(?:(?!<dict\b)[\s\S])*?<\/dict>/gi) ?? [];
  const rawSnippets = [];

  for (const dict of dictMatches) {
    const kv = new Map();
    const pairRe =
      /<key>([\s\S]*?)<\/key>\s*(?:<(true|false)\s*\/>|<(string|integer)\b[^>]*>([\s\S]*?)<\/\3>)/gi;
    let m;
    while ((m = pairRe.exec(dict)) !== null) {
      const key = decodeHtmlEntities(m[1]).trim().toLowerCase();
      const val = m[2]
        ? m[2].toLowerCase() === "true"
          ? "1"
          : "0"
        : decodeHtmlEntities(m[4] ?? "").trim();
      kv.set(key, val);
    }
    if (kv.get("on") === "0") continue;
    const trigger = kv.get("shortcut") ?? "";
    const replacement = kv.get("phrase") ?? "";
    if (trigger && replacement) rawSnippets.push({ trigger, replacement });
  }

  bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
  return bundle;
}

export async function importMacosTextReplacementsPaths(selectedPaths) {
  const target = selectedPaths[0];
  if (!target) return createEmptyImportBundle("macos-text-replacements");
  const ext = path.extname(target).toLowerCase();
  if (ext === ".plist") {
    if (fs.statSync(target).size > 25 * 1024 * 1024) {
      throw Object.assign(new Error("Plist file too large"), { code: "FILE_TOO_LARGE" });
    }
    const rawBuf = fs.readFileSync(target);
    if (rawBuf.subarray(0, 8).toString("ascii") === "bplist00") {
      throw Object.assign(
        new Error("Binary plist is unsupported; export as XML plist or use Quick import"),
        {
          code: "UNRECOGNIZED_FORMAT",
        }
      );
    }
    return parseMacosTextReplacementsPlist(rawBuf.toString("utf8"));
  }
  return withSqliteSnapshot(target, (db, schema) => parseMacosTextReplacementsSqlite(db, schema));
}

// ─── 2. VoiceInk (CoreData SQLite + CSV/JSON) ───────────────────────────────

export function parseVoiceInkSqlite(db, schema) {
  const bundle = createEmptyImportBundle("voiceink", { folderName: "VoiceInk" });
  const rawWords = [];
  const rawSnippets = [];

  const txTable = findSqliteTable(schema, ["ZTRANSCRIPTION", "TRANSCRIPTION", "Transcriptions"]);
  if (txTable) {
    const idCol = findSqliteColumn(txTable.columns, ["ZID", "Z_PK", "id"]);
    const textCol = findSqliteColumn(txTable.columns, ["ZENHANCEDTEXT", "ZTEXT", "text"]);
    const rawCol = findSqliteColumn(txTable.columns, ["ZTEXT", "ZRAWTEXT", "rawText"]);
    const tsCol = findSqliteColumn(txTable.columns, ["ZTIMESTAMP", "ZCREATEDAT", "timestamp"]);
    const durCol = findSqliteColumn(txTable.columns, ["ZDURATION", "duration"]);

    const cols = [...new Set([idCol, textCol, rawCol, tsCol, durCol].filter(Boolean))];
    if (textCol || rawCol) {
      const rows = db
        .prepare(
          `SELECT ${cols.map(quoteSqliteIdentifier).join(", ")} FROM ${quoteSqliteIdentifier(txTable.tableName)}`
        )
        .all();
      const seenTx = new Set();
      for (const row of rows) {
        const enhanced = textCol ? String(row[textCol] ?? "").trim() : "";
        const raw = rawCol ? String(row[rawCol] ?? "").trim() : "";
        const text = enhanced || raw;
        if (!text) continue;
        const timestamp = tsCol ? coreDataTimestampToSqlite(row[tsCol]) : null;
        const dur =
          durCol && Number.isFinite(Number(row[durCol])) && Number(row[durCol]) > 0
            ? Math.round(Number(row[durCol]) * 1000)
            : null;
        const key =
          (idCol ? sqliteIdToString(row[idCol]) : "") || shortHash(`${timestamp ?? ""}|${text}`);
        const clientTranscriptionId = deterministicUuid("openwhispr-voiceink-tx", key);
        if (seenTx.has(clientTranscriptionId)) continue;
        seenTx.add(clientTranscriptionId);

        bundle.transcriptions.push({
          clientTranscriptionId,
          text,
          rawText: raw && raw !== text ? raw : null,
          audioDurationMs: dur,
          provider: "import:voiceink",
          model: null,
          timestamp,
        });
      }
    }
  }

  const dictTable = findSqliteTable(schema, [
    "ZDICTIONARYITEM",
    "ZVOCABULARYWORD",
    "ZCUSTOMWORD",
    "Dictionary",
  ]);
  if (dictTable) {
    const wordCol = findSqliteColumn(dictTable.columns, ["ZWORD", "ZTEXT", "word"]);
    if (wordCol) {
      const rows = db
        .prepare(
          `SELECT ${quoteSqliteIdentifier(wordCol)} FROM ${quoteSqliteIdentifier(dictTable.tableName)}`
        )
        .all();
      for (const row of rows) rawWords.push(row[wordCol]);
    }
  }

  const repTable = findSqliteTable(schema, [
    "ZWORDREPLACEMENT",
    "ZREPLACEMENT",
    "WordReplacements",
  ]);
  if (repTable) {
    const fromCol = findSqliteColumn(repTable.columns, ["ZORIGINALTEXT", "ZFROM", "original"]);
    const toCol = findSqliteColumn(repTable.columns, ["ZREPLACEMENTTEXT", "ZTO", "replacement"]);
    if (fromCol && toCol) {
      const rows = db
        .prepare(
          `SELECT ${quoteSqliteIdentifier(fromCol)}, ${quoteSqliteIdentifier(toCol)} FROM ${quoteSqliteIdentifier(repTable.tableName)}`
        )
        .all();
      for (const row of rows) {
        const trigger = String(row[fromCol] ?? "").trim();
        const replacement = String(row[toCol] ?? "").trim();
        if (trigger && replacement) rawSnippets.push({ trigger, replacement });
      }
    }
  }

  bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
  bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
  return bundle;
}

export async function importVoiceInkPaths(selectedPaths) {
  const bundles = [];

  const warnings = [];
  for (const target of selectedPaths) {
    const stat = fs.statSync(target);
    const storeFiles = stat.isDirectory()
      ? fs
          .readdirSync(target)
          .filter((name) => /\.(store|sqlite|sqlite3|db)$/i.test(name))
          .sort()
          .map((name) => path.join(target, name))
      : [target];

    for (const filePath of storeFiles) {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === ".store" || ext === ".sqlite" || ext === ".sqlite3" || ext === ".db") {
        try {
          bundles.push(
            await withSqliteSnapshot(filePath, (db, schema) => parseVoiceInkSqlite(db, schema))
          );
        } catch (err) {
          if (storeFiles.length === 1) throw err;
          warnings.push({ code: "SQLITE_SKIPPED", detail: path.basename(filePath) });
        }
      } else if (ext === ".json" || ext === ".csv") {
        if (fs.statSync(filePath).size > MAX_ZIP_UNCOMPRESSED_BYTES) {
          throw Object.assign(new Error("File too large"), { code: "FILE_TOO_LARGE" });
        }
        bundles.push(
          parseGenericFile(path.basename(filePath), fs.readFileSync(filePath, "utf8"), "voiceink")
        );
      }
    }
  }

  const merged = mergeImportBundles("voiceink", bundles, "VoiceInk");
  merged.warnings.push(...warnings);
  return merged;
}

// ─── 3. MacWhisper (Global Find & Replace JSON + Transcript JSON/SRT/VTT/MD) ──

export function parseMacWhisperFile(fileName, text, sourceKey = fileName) {
  const bundle = createEmptyImportBundle("macwhisper", { folderName: "MacWhisper" });
  const ext = path.extname(fileName).toLowerCase();

  if (ext === ".json") {
    let parsed;
    try {
      parsed = parseJsonText(text);
    } catch {
      throw Object.assign(new Error("Invalid JSON"), { code: "INVALID_JSON" });
    }

    // MacWhisper transcript JSON (`{ segments: [...], text }`)
    if (
      parsed &&
      !Array.isArray(parsed) &&
      (Array.isArray(parsed.segments) || typeof parsed.text === "string")
    ) {
      const anchorMs = Date.now();
      const segments = Array.isArray(parsed.segments)
        ? parsed.segments
            .filter((s) => s && typeof s.text === "string" && s.text.trim())
            .map((s, idx) => {
              const hasStart =
                s.start != null && s.start !== "" && Number.isFinite(Number(s.start));
              const hasEnd = s.end != null && s.end !== "" && Number.isFinite(Number(s.end));
              const startSec = hasStart ? Number(s.start) : null;
              const endSec = hasEnd ? Number(s.end) : null;
              return {
                text: s.text.trim(),
                source: "system",
                timestamp: anchorMs + (startSec != null ? Math.round(startSec * 1000) : idx),
                ...(endSec != null && startSec != null && endSec > startSec
                  ? { endTimestamp: anchorMs + Math.round(endSec * 1000) }
                  : {}),
                ...(s.speaker
                  ? {
                      speakerName: String(s.speaker).trim(),
                      speakerLocked: true,
                      speakerLockSource: "user",
                    }
                  : {}),
              };
            })
        : [];
      const content =
        String(parsed.text ?? "").trim() ||
        segments
          .map((s) => (s.speakerName ? `**${s.speakerName}:** ${s.text}` : s.text))
          .join("\n\n");
      if (content) {
        const title = path.basename(fileName, ext).trim() || "MacWhisper Transcript";
        const key = shortHash(`${sourceKey}|${content.slice(0, 120)}`);
        bundle.notes.push({
          clientNoteId: deterministicUuid("openwhispr-macwhisper", key),
          sourceFile: `macwhisper:${key}`,
          title,
          content,
          noteType: "meeting",
          folderName: "MacWhisper",
          subfolderName: null,
          transcript: segments.length > 0 ? JSON.stringify(segments) : null,
          participants: null,
          createdAt: null,
        });
        return bundle;
      }
    }

    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.replacements)
        ? parsed.replacements
        : Array.isArray(parsed?.items)
          ? parsed.items
          : [];
    const rawSnippets = [];
    const rawWords = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const from = String(item.find ?? item.original ?? item.from ?? item.search ?? "").trim();
      const to = String(item.replace ?? item.replacement ?? item.to ?? item.with ?? "").trim();
      if (from && to) {
        rawSnippets.push({ trigger: from, replacement: to });
        if (isLikelyDictionaryTerm(to)) rawWords.push(to);
      }
    }
    bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
    return bundle;
  }

  if (ext === ".srt" || ext === ".vtt") {
    const note = buildTranscriptNoteRow({
      sourceId: "macwhisper",
      folderName: "MacWhisper",
      fileName,
      sourceKey,
      rawText: text,
    });
    if (note) bundle.notes.push(note);
    return bundle;
  }

  return parseGenericFile(fileName, text, "macwhisper", "MacWhisper");
}

export async function importMacWhisperFiles(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(json|srt|vtt|md|markdown|csv|txt)$/i.test(rel),
  });
  const bundles = [];
  for (const [rel, buf] of entries.entries()) {
    bundles.push(parseMacWhisperFile(path.posix.basename(rel), buf.toString("utf8"), rel));
  }
  const merged = mergeImportBundles("macwhisper", bundles, "MacWhisper");
  merged.warnings.push(...warnings);
  return merged;
}

// ─── 4. Obsidian / Apple Notes / Local Markdown Folder ──────────────────────

function cleanObsidianSyntax(body) {
  // Preserve fenced code blocks and inline code spans untouched.
  const parts = String(body ?? "").split(/(```[\s\S]*?```|`[^`\n]*`)/g);
  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) return part;
      return part
        .replace(/!\[\[([^\]\r\n]+)\]\]/g, "")
        .replace(/\[\[([^\]|\r\n]+)\|([^\]\r\n]+)\]\]/g, "$2")
        .replace(/\[\[([^\]\r\n]+)\]\]/g, "$1");
    })
    .join("")
    .trim();
}

function isIgnoredVaultPath(rel) {
  const norm = rel.replace(/\\/g, "/").toLowerCase();
  return (
    norm.startsWith(".obsidian/") ||
    norm.includes("/.obsidian/") ||
    norm.startsWith(".trash/") ||
    norm.includes("/.trash/")
  );
}

export function parseMarkdownFolderEntries(entries, rootFolderName = "Markdown") {
  const bundle = createEmptyImportBundle("markdown-folder", { folderName: rootFolderName });
  const seenIds = new Set();

  for (const [rel, buf] of entries.entries()) {
    if (!/\.(md|markdown|txt)$/i.test(rel)) continue;
    if (isIgnoredVaultPath(rel)) continue;

    const { frontmatter, titleFromHeading, body } = parseMarkdownDocument(buf.toString("utf8"));
    const cleaned = cleanObsidianSyntax(body);
    if (!cleaned) continue;

    const ext = path.posix.extname(rel);
    const fileBase = path.posix.basename(rel, ext).trim();
    const title =
      (typeof frontmatter.title === "string" && frontmatter.title.trim()) ||
      fileBase ||
      titleFromHeading ||
      "Untitled";
    const createdAt = normalizeDate(
      frontmatter.created ?? frontmatter.created_at ?? frontmatter.date ?? null
    );
    const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
    const { isMeeting, content, transcriptSegments } = splitMeetingSummaryAndTranscript(
      cleaned,
      anchorMs
    );

    const dirSegments = rel.split("/").slice(0, -1).filter(Boolean);
    const { folderName, subfolderName } = flattenFolderPath(dirSegments, rootFolderName);

    const key = shortHash(`${rel}|${title}`);
    const clientNoteId = deterministicUuid("openwhispr-markdown", key);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `markdown:${key}`,
      title,
      content,
      noteType: isMeeting ? "meeting" : "personal",
      folderName,
      subfolderName,
      transcript: transcriptSegments.length > 0 ? JSON.stringify(transcriptSegments) : null,
      participants: null,
      createdAt,
    });
  }

  return bundle;
}

export async function importMarkdownFolderPaths(selectedPaths) {
  let rootFolderName = "Markdown";
  if (selectedPaths.length === 1 && fs.statSync(selectedPaths[0]).isDirectory()) {
    rootFolderName = path.basename(selectedPaths[0]) || "Markdown";
  }
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(md|markdown|txt)$/i.test(rel) && !isIgnoredVaultPath(rel),
  });
  const bundle = parseMarkdownFolderEntries(entries, rootFolderName);
  bundle.warnings.push(...warnings);
  return bundle;
}

// ─── 5. Generic CSV / JSON / YAML / TXT / SRT / MD Universal Escape Hatch ───

export function parseGenericFile(
  fileName,
  text,
  sourceId = "generic",
  defaultFolderName = "Imported"
) {
  const bundle = createEmptyImportBundle(sourceId, { folderName: defaultFolderName });
  const ext = path.extname(fileName).toLowerCase();

  // Espanso YAML (`matches: [{ trigger, replace }]`)
  if (ext === ".yml" || ext === ".yaml") {
    let parsed;
    try {
      parsed = loadYaml(stripBom(text));
    } catch {
      throw Object.assign(new Error("Invalid YAML"), { code: "INVALID_YAML" });
    }
    const matches = Array.isArray(parsed?.matches)
      ? parsed.matches
      : Array.isArray(parsed)
        ? parsed
        : [];
    const rawSnippets = [];
    for (const m of matches) {
      if (!m || typeof m !== "object") continue;
      const replacement = m.replace ?? m.replacement ?? "";
      if (Array.isArray(m.triggers) && m.triggers.length > 0) {
        for (const trigger of m.triggers) {
          rawSnippets.push({ trigger: trigger ?? "", replacement });
        }
      } else {
        rawSnippets.push({ trigger: m.trigger ?? "", replacement });
      }
    }
    bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    return bundle;
  }

  if (ext === ".json") {
    let parsed;
    try {
      parsed = parseJsonText(text);
    } catch {
      throw Object.assign(new Error("Invalid JSON"), { code: "INVALID_JSON" });
    }

    const isSingleMeeting =
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed.summary !== undefined ||
        parsed.transcript !== undefined ||
        Array.isArray(parsed.sentences));

    const items = Array.isArray(parsed)
      ? parsed
      : isSingleMeeting
        ? [parsed]
        : Array.isArray(parsed?.snippets)
          ? parsed.snippets
          : Array.isArray(parsed?.replacements)
            ? parsed.replacements
            : Array.isArray(parsed?.words)
              ? parsed.words
              : Array.isArray(parsed?.dictionary)
                ? parsed.dictionary
                : Array.isArray(parsed?.meetings)
                  ? parsed.meetings
                  : null;

    if (items) {
      const rawWords = [];
      const rawSnippets = [];
      for (const item of items) {
        if (typeof item === "string") {
          rawWords.push(item);
          continue;
        }
        if (!item || typeof item !== "object") continue;

        if (item.summary || item.transcript || item.sentences) {
          const title = String(item.title ?? item.name ?? "Meeting").trim();
          const summary =
            typeof item.summary === "string"
              ? item.summary
              : String(item.summary?.overview ?? item.summary?.short_summary ?? "").trim();
          const rawTranscript =
            typeof item.transcript === "string"
              ? item.transcript
              : Array.isArray(item.sentences)
                ? item.sentences
                    .map((s) => (s.speaker_name ? `${s.speaker_name}: ${s.text}` : s.text))
                    .join("\n")
                : "";
          const content = summary || rawTranscript;
          if (!content) continue;
          const createdAt = normalizeDate(item.date ?? item.created_at ?? item.dateString ?? null);
          const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
          const segments = parseTranscriptToSegments(rawTranscript, anchorMs);
          const itemId = String(item.id ?? "").trim();
          const key = itemId || shortHash(`${title}|${createdAt ?? ""}|${content.slice(0, 80)}`);
          bundle.notes.push({
            clientNoteId: deterministicUuid(`openwhispr-${sourceId}`, key),
            sourceFile: `${sourceId}:${key}`,
            title,
            content,
            noteType: "meeting",
            folderName: defaultFolderName,
            subfolderName: null,
            transcript: segments.length > 0 ? JSON.stringify(segments) : null,
            participants: null,
            createdAt,
          });
          continue;
        }

        const trigger =
          item.keyword ??
          item.trigger ??
          item.from ??
          item.original ??
          item.find ??
          item.shortcut ??
          item.name ??
          "";
        const replacement =
          item.text ??
          item.replacement ??
          item.to ??
          item.with ??
          item.replace ??
          item.expansion ??
          item.phrase ??
          "";
        if (trigger && replacement && trigger !== replacement) {
          rawSnippets.push({ trigger, replacement });
        } else if (item.word || item.term) {
          rawWords.push(item.word ?? item.term);
        }
      }
      bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
      bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
      return bundle;
    }

    if (parsed && typeof parsed === "object") {
      const rawSnippets = Object.entries(parsed)
        .filter(([, v]) => typeof v === "string")
        .map(([trigger, replacement]) => ({ trigger, replacement }));
      bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    }
    return bundle;
  }

  if (ext === ".srt" || ext === ".vtt") {
    const note = buildTranscriptNoteRow({
      sourceId,
      folderName: defaultFolderName,
      fileName,
      rawText: text,
    });
    if (note) bundle.notes.push(note);
    return bundle;
  }

  if (ext === ".md" || ext === ".markdown") {
    const entries = new Map([[fileName, Buffer.from(text, "utf8")]]);
    const mdBundle = parseMarkdownFolderEntries(entries, defaultFolderName);
    mdBundle.source = sourceId;
    return mdBundle;
  }

  if (ext === ".csv") {
    const { rows, warnings } = parseCsv(text);
    bundle.warnings.push(...warnings);
    if (rows.length === 0) return bundle;
    const headers = rows[0].map((h) =>
      h
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]/g, "")
    );

    const isSnippetHeader =
      headers.length >= 2 &&
      ["trigger", "shortcut", "abbreviation", "keyword", "from", "find", "name"].includes(
        headers[0]
      ) &&
      ["replacement", "expansion", "phrase", "text", "to", "replace", "content"].includes(
        headers[1]
      );

    // Prefer 2-column snippet tables (e.g. `name,content`) before classifying as notes.
    const hasNoteHeaders =
      !(headers.length === 2 && isSnippetHeader) &&
      headers.some((h) => ["summary", "content", "notes", "transcript", "body"].includes(h)) &&
      headers.some((h) => ["title", "name", "meeting", "meetingtitle", "date"].includes(h));

    if (hasNoteHeaders) {
      const titleIdx = headers.findIndex((h) =>
        ["title", "name", "meeting", "meetingtitle"].includes(h)
      );
      const summaryIdx = headers.findIndex((h) =>
        ["summary", "content", "notes", "body"].includes(h)
      );
      const txIdx = headers.findIndex((h) => ["transcript", "transcription"].includes(h));
      const dateIdx = headers.findIndex((h) =>
        ["date", "createdat", "created", "starttime"].includes(h)
      );
      const attIdx = headers.findIndex((h) => ["attendees", "participants"].includes(h));

      for (let i = 1; i < rows.length; i += 1) {
        const row = rows[i];
        const summary = summaryIdx >= 0 ? (row[summaryIdx] ?? "").trim() : "";
        const rawTx = txIdx >= 0 ? (row[txIdx] ?? "").trim() : "";
        const content = summary || rawTx;
        if (!content) continue;
        const title = (titleIdx >= 0 ? (row[titleIdx] ?? "").trim() : "") || "Untitled";
        const createdAt = dateIdx >= 0 ? normalizeDate(row[dateIdx]) : null;
        const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
        const segments = parseTranscriptToSegments(rawTx, anchorMs);
        const attendees = attIdx >= 0 ? parseAttendees(row[attIdx]) : [];
        const key = shortHash(`${fileName}|${title}|${createdAt ?? ""}|${content.slice(0, 80)}`);
        bundle.notes.push({
          clientNoteId: deterministicUuid(`openwhispr-${sourceId}`, key),
          sourceFile: `${sourceId}:${key}`,
          title,
          content,
          noteType: segments.length > 0 ? "meeting" : "personal",
          folderName: defaultFolderName,
          subfolderName: null,
          transcript: segments.length > 0 ? JSON.stringify(segments) : null,
          participants: attendees.length > 0 ? JSON.stringify(attendees) : null,
          createdAt,
        });
      }
      return bundle;
    }

    const isDictionaryHeader =
      !isSnippetHeader && ["word", "words", "term", "vocabulary"].includes(headers[0]);
    const startRow = isSnippetHeader || isDictionaryHeader ? 1 : 0;

    const rawWords = [];
    const rawSnippets = [];
    for (let i = startRow; i < rows.length; i += 1) {
      const col0 = (rows[i][0] ?? "").trim();
      const col1 = (rows[i][1] ?? "").trim();
      if (isDictionaryHeader) {
        if (col0) rawWords.push(col0);
      } else if (col0 && col1) {
        rawSnippets.push({ trigger: col0, replacement: col1 });
      } else if (col0) {
        rawWords.push(col0);
      }
    }
    bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
    bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    return bundle;
  }

  // Plain TXT: one word per line (or `trigger\treplacement`)
  const rawWords = [];
  const rawSnippets = [];
  for (const rawLine of stripBom(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.includes("\t")) {
      const [trigger, replacement] = line.split("\t").map((s) => s.trim());
      if (trigger && replacement) rawSnippets.push({ trigger, replacement });
    } else {
      rawWords.push(line);
    }
  }
  bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
  bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
  return bundle;
}

export async function importGenericFiles(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(csv|json|yml|yaml|txt|md|markdown|srt|vtt)$/i.test(rel),
  });
  const bundles = [];
  for (const [rel, buf] of entries.entries()) {
    bundles.push(parseGenericFile(path.posix.basename(rel), buf.toString("utf8")));
  }
  const merged = mergeImportBundles("generic", bundles, "Imported");
  merged.warnings.push(...warnings);
  return merged;
}
