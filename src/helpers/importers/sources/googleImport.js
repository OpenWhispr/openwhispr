import path from "node:path";
import { createEmptyImportBundle } from "../types.js";
import { normalizeDate, parseJsonText, stripBom } from "../shared/csv.js";
import { deterministicUuid, shortHash } from "../shared/deterministicId.js";
import {
  extractDocxToMarkdown,
  htmlToMarkdown,
  parseMarkdownDocument,
  splitMeetingSummaryAndTranscript,
} from "../shared/markdown.js";
import {
  flattenFolderPath,
  sanitizeDictionaryWords,
  sanitizeSnippets,
} from "../shared/sanitize.js";
import { loadSelectedEntries } from "../shared/zip.js";

/**
 * Parse Google Keep Takeout JSON (and HTML fallback) files into an `ImportBundle`.
 * Skips trashed notes by default and preserves checklists as Markdown task lists.
 */
export function parseGoogleKeepEntries(entries) {
  const bundle = createEmptyImportBundle("google-keep", { folderName: "Google Keep" });
  const seenIds = new Set();
  const jsonBasenames = new Set();

  // Pass 1: Structured Keep JSON files (richest metadata: checklists, labels, timestamps)
  for (const [rel, buf] of entries.entries()) {
    if (!rel.toLowerCase().endsWith(".json")) continue;
    let data;
    try {
      data = parseJsonText(buf.toString("utf8"));
    } catch {
      bundle.warnings.push({ code: "KEEP_JSON_INVALID", detail: rel });
      continue;
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    if (
      !("textContent" in data) &&
      !("listContent" in data) &&
      !("title" in data) &&
      !("userEditedTimestampUsec" in data)
    ) {
      continue;
    }

    const baseKey = rel.replace(/\.json$/i, "").toLowerCase();
    jsonBasenames.add(baseKey);
    if (data.isTrashed === true) continue;

    const parts = [];
    const textBody = String(data.textContent ?? "").trim();
    if (textBody) parts.push(textBody);

    if (Array.isArray(data.listContent) && data.listContent.length > 0) {
      const checklist = data.listContent
        .map((item) => {
          const itemText = String(item?.text ?? "").trim();
          if (!itemText) return null;
          return `- [${item?.isChecked ? "x" : " "}] ${itemText}`;
        })
        .filter(Boolean)
        .join("\n");
      if (checklist) parts.push(checklist);
    }

    const content = parts.join("\n\n").trim();
    if (!content) continue;

    const fileBase = path.posix.basename(rel, path.posix.extname(rel));
    const title = String(data.title ?? "").trim() || fileBase || "Untitled Note";
    // Older Keep exports emit createdTimestampUsec: 0 while populating userEditedTimestampUsec.
    const rawTs =
      Number(data.createdTimestampUsec) > 0
        ? data.createdTimestampUsec
        : Number(data.userEditedTimestampUsec) > 0
          ? data.userEditedTimestampUsec
          : null;
    const createdAt = normalizeDate(rawTs);

    const firstLabel = Array.isArray(data.labels)
      ? data.labels
          .map((l) => (typeof l === "string" ? l : l?.name))
          .find((name) => typeof name === "string" && name.trim())
      : null;
    const { folderName, subfolderName } = flattenFolderPath(
      firstLabel ? [firstLabel] : data.isArchived ? ["Archived"] : [],
      "Google Keep"
    );

    const key = shortHash(`${rel}|${rawTs ?? ""}|${title}`);
    const clientNoteId = deterministicUuid("openwhispr-google-keep", key);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `google-keep:${key}`,
      title,
      content,
      noteType: "personal",
      folderName,
      subfolderName,
      transcript: null,
      participants: null,
      createdAt,
    });
  }

  // Pass 2: Standalone HTML files when no sibling JSON was present
  for (const [rel, buf] of entries.entries()) {
    if (!/\.(html|htm)$/i.test(rel)) continue;
    const baseKey = rel.replace(/\.(html|htm)$/i, "").toLowerCase();
    if (jsonBasenames.has(baseKey)) continue;
    if (path.posix.basename(rel).toLowerCase() === "archive_browser.html") continue;

    const { title: htmlTitle, markdown } = htmlToMarkdown(buf.toString("utf8"));
    if (!markdown) continue;
    const fileBase = path.posix.basename(rel, path.posix.extname(rel));
    const title = htmlTitle || fileBase || "Untitled Note";
    const key = shortHash(`${rel}|${title}`);
    const clientNoteId = deterministicUuid("openwhispr-google-keep", key);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `google-keep:${key}`,
      title,
      content: markdown,
      noteType: "personal",
      folderName: "Google Keep",
      subfolderName: null,
      transcript: null,
      participants: null,
      createdAt: null,
    });
  }

  return bundle;
}

/**
 * Parse Google Docs / Google Meet ("Notes by Gemini" & transcripts) from `.docx`,
 * `.md`, or `.html` files (individual downloads or Google Takeout Drive ZIP).
 */
export async function parseGoogleDocsEntries(entries) {
  const bundle = createEmptyImportBundle("google-docs", { folderName: "Google Docs" });
  const seenIds = new Set();

  for (const [rel, buf] of entries.entries()) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (![".docx", ".md", ".markdown", ".html", ".htm"].includes(ext)) continue;
    if (path.posix.basename(rel).toLowerCase() === "archive_browser.html") continue;

    let rawMarkdown = "";
    let titleFromDoc = null;
    let createdAt = null;

    try {
      if (ext === ".docx") {
        rawMarkdown = await extractDocxToMarkdown(buf);
      } else if (ext === ".html" || ext === ".htm") {
        const converted = htmlToMarkdown(buf.toString("utf8"));
        titleFromDoc = converted.title;
        rawMarkdown = converted.markdown;
      } else {
        const parsed = parseMarkdownDocument(buf.toString("utf8"));
        titleFromDoc =
          (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) ||
          parsed.titleFromHeading;
        createdAt = normalizeDate(
          parsed.frontmatter.date ?? parsed.frontmatter.created ?? parsed.frontmatter.created_at
        );
        rawMarkdown = parsed.body;
      }
    } catch {
      bundle.warnings.push({ code: "DOC_PARSE_FAILED", detail: rel });
      continue;
    }

    if (!rawMarkdown.trim()) continue;

    const fileBase = path.posix.basename(rel, ext).trim();
    const title = titleFromDoc || fileBase || "Untitled Document";
    const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
    const { isMeeting, content, transcriptSegments } = splitMeetingSummaryAndTranscript(
      rawMarkdown,
      anchorMs
    );

    const looksLikeMeetFile =
      isMeeting || /\b(notes by gemini|meeting transcript|meet recordings)\b/i.test(rel);
    const rootFolder = looksLikeMeetFile ? "Google Meet" : "Google Docs";

    const dirSegments = rel
      .split("/")
      .slice(0, -1)
      .filter((seg) => !["takeout", "drive", "my drive"].includes(seg.toLowerCase()));
    const { folderName, subfolderName } = flattenFolderPath(dirSegments, rootFolder);

    const key = shortHash(`${rel}|${title}|${content.slice(0, 120)}`);
    const clientNoteId = deterministicUuid("openwhispr-google-docs", key);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `google-docs:${key}`,
      title,
      content,
      noteType: looksLikeMeetFile ? "meeting" : "personal",
      folderName,
      subfolderName,
      transcript: transcriptSegments.length > 0 ? JSON.stringify(transcriptSegments) : null,
      participants: null,
      createdAt,
    });
  }

  return bundle;
}

// Case-sensitive BCP-47 region/script tags (e.g. `en-US`, `zh-Hans`, `pt-BR`) so
// lowercase hyphenated shortcuts like `co-op` or `ad-hoc` are never mistaken for locales.
const GBOARD_LOCALE_RE = /^[a-z]{2,3}(?:-[A-Z][a-z]{3})?(?:-(?:[A-Z]{2}|\d{3}))$/;

/**
 * Parse Gboard Personal Dictionary export (`PersonalDictionary.zip` -> `dictionary.txt`).
 * Real Gboard v1 exports use `shortcut\tword\tlocale`; legacy/third-party TSVs may
 * use `locale\tword\tshortcut`. Detects column order automatically from BCP-47 locale tags.
 */
export function parseGboardDictionaryText(text) {
  const bundle = createEmptyImportBundle("gboard", { folderName: "Imported" });
  const rawWords = [];
  const rawSnippets = [];
  const src = stripBom(text);
  const hasGboardHeader = /^#\s*Gboard Dictionary\b/im.test(src);

  for (const rawLine of src.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = rawLine.split("\t");
    const col0 = (parts[0] ?? "").trim();
    const col1 = (parts[1] ?? "").trim();
    const col2 = (parts[2] ?? "").trim();

    let word = "";
    let shortcut = "";
    if (parts.length >= 3) {
      const col0IsLocale = GBOARD_LOCALE_RE.test(col0);
      const col2IsLocale = GBOARD_LOCALE_RE.test(col2);
      if (col2IsLocale && !col0IsLocale) {
        shortcut = col0;
        word = col1;
      } else if (col0IsLocale && !col2IsLocale) {
        word = col1;
        shortcut = col2;
      } else if (hasGboardHeader) {
        shortcut = col0;
        word = col1;
      } else {
        word = col1 || col0;
        shortcut = col1 ? col2 : "";
      }
    } else if (parts.length === 2) {
      if (GBOARD_LOCALE_RE.test(col0)) {
        word = col1;
      } else if (GBOARD_LOCALE_RE.test(col1)) {
        word = col0;
      } else {
        shortcut = col0;
        word = col1;
      }
    } else {
      word = col0;
    }

    if (!word) continue;
    rawWords.push(word);
    if (shortcut && shortcut.toLowerCase() !== word.toLowerCase()) {
      rawSnippets.push({ trigger: shortcut, replacement: word });
    }
  }

  bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
  bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
  return bundle;
}

export async function importGoogleKeepPaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(json|html|htm)$/i.test(rel),
  });
  const bundle = parseGoogleKeepEntries(entries);
  bundle.warnings.push(...warnings);
  return bundle;
}

export async function importGoogleDocsPaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(docx|md|markdown|html|htm)$/i.test(rel),
  });
  const bundle = await parseGoogleDocsEntries(entries);
  bundle.warnings.push(...warnings);
  return bundle;
}

export async function importGboardPaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(txt|tsv)$/i.test(rel),
  });
  const combined = [...entries.values()].map((b) => b.toString("utf8")).join("\n");
  const bundle = parseGboardDictionaryText(combined);
  bundle.warnings.push(...warnings);
  return bundle;
}
