import {
  normalizeDate,
  parseAttendees,
  parseCsv,
  parseTranscriptToSegments,
} from "./importers/shared/csv.js";
import {
  deterministicUuid as namespacedUuid,
  shortHash,
} from "./importers/shared/deterministicId.js";

export { normalizeDate, parseCsv, parseTranscriptToSegments };

/**
 * Granola CSV import parsing. Pure module: no fs, no Electron.
 *
 * Granola's official CSV export (Settings → Profile → Generate CSV) is the only
 * data source available since Granola encrypted its local cache (v6+). The column
 * set is undocumented and has varied between exports, so parsing is header-driven
 * and tolerant: unknown columns are ignored, the transcript column is optional,
 * and per-row problems produce warnings instead of aborting the import.
 */

// Reconciled against a real 2026-08-24 export: document_id, user_email,
// document_title, workspace_name, document_created, summary, notes, transcript.
// "summary" is the AI notes; "notes" is what the user typed themselves.
const HEADER_SYNONYMS = {
  id: ["id", "noteid", "docid", "documentid"],
  title: ["title", "documenttitle", "notetitle", "name", "meetingtitle"],
  summary: ["summary", "ainotes", "aisummary", "enhancednotes", "content"],
  userNotes: ["notes", "mynotes", "usernotes"],
  transcript: ["transcript", "transcription", "fulltranscript"],
  createdAt: [
    "createdat",
    "documentcreated",
    "date",
    "created",
    "meetingdate",
    "starttime",
    "datetime",
  ],
  attendees: ["attendees", "participants", "people", "guests"],
};

const normalizeHeader = (header) =>
  String(header ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/**
 * Map a CSV header row onto the note fields the importer understands.
 * Matching is case/space/punctuation-insensitive; unknown columns are
 * reported but never fatal.
 *
 * @param {string[]} headerRow
 * @returns {{
 *   mapping: Partial<Record<"id"|"title"|"summary"|"userNotes"|"transcript"|"createdAt"|"attendees", number>>,
 *   unknown: string[],
 *   warnings: Array<{ code: string, detail?: string }>,
 * }}
 */
export function mapHeaders(headerRow) {
  const warnings = [];
  const normalized = headerRow.map(normalizeHeader);
  const claimed = new Set();
  const mapping = {};

  for (const [field, synonyms] of Object.entries(HEADER_SYNONYMS)) {
    for (const synonym of synonyms) {
      const index = normalized.findIndex((header, i) => header === synonym && !claimed.has(i));
      if (index !== -1) {
        mapping[field] = index;
        claimed.add(index);
        break;
      }
    }
  }

  const unknown = headerRow.filter((_, i) => !claimed.has(i));
  if (unknown.length > 0) {
    warnings.push({ code: "UNKNOWN_COLUMNS_IGNORED", detail: unknown.join(", ") });
  }

  return { mapping, unknown, warnings };
}

/**
 * Deterministic RFC-4122-shaped UUID from a stable key, so re-running the same
 * import maps to the same `client_note_id` and the UNIQUE index makes the
 * operation idempotent.
 *
 * @param {string} key
 * @returns {string}
 */
export function deterministicUuid(key) {
  return namespacedUuid("openwhispr-granola", key);
}

/**
 * Allocate stable note keys across every CSV file in one Granola import.
 * The first missing-id row retains the released fallback identity; only later
 * collisions receive a versioned key.
 *
 * @returns {(fields: {
 *   id: string,
 *   title: string,
 *   rawDate: string,
 * }) => string}
 */
export function createGranolaNoteKeyAllocator() {
  const claimedLegacyFallbackKeys = new Set();
  const fallbackOccurrences = new Map();

  return ({ id, title, rawDate }) => {
    if (id) return id;

    const legacyFallbackKey = shortHash(`${title}|${rawDate}`);
    const fallbackTuple = JSON.stringify([title, rawDate]);
    const occurrence = fallbackOccurrences.get(fallbackTuple) ?? 0;
    fallbackOccurrences.set(fallbackTuple, occurrence + 1);

    if (!claimedLegacyFallbackKeys.has(legacyFallbackKey)) {
      claimedLegacyFallbackKeys.add(legacyFallbackKey);
      return legacyFallbackKey;
    }

    return shortHash(JSON.stringify(["v2", title, rawDate, occurrence]));
  };
}

/**
 * Parse a Granola CSV export into insert-ready note rows.
 *
 * @param {string} text
 * @param {{ allocateNoteKey?: ReturnType<typeof createGranolaNoteKeyAllocator> }} [options]
 * @returns {{
 *   ok: boolean,
 *   error?: { code: "EMPTY_FILE"|"HEADERS_UNRECOGNIZED"|"NO_DATA_ROWS" },
 *   headerInfo: { mapped: Record<string, string>, unknown: string[] },
 *   notes: Array<{
 *     clientNoteId: string, sourceFile: string, title: string, content: string,
 *     transcript: string | null, participants: string | null, createdAt: string | null,
 *   }>,
 *   warnings: Array<{ code: string, row?: number, detail?: string }>,
 * }}
 */
export function parseGranolaCsv(text, { allocateNoteKey = createGranolaNoteKeyAllocator() } = {}) {
  const src = String(text ?? "");
  const emptyHeaderInfo = { mapped: {}, unknown: [] };
  if (!src.trim()) {
    return {
      ok: false,
      error: { code: "EMPTY_FILE" },
      headerInfo: emptyHeaderInfo,
      notes: [],
      warnings: [],
    };
  }

  const { rows, warnings: csvWarnings } = parseCsv(src);
  const [headerRow, ...dataRows] = rows;
  const { mapping, unknown, warnings: headerWarnings } = mapHeaders(headerRow);
  const warnings = [...csvWarnings, ...headerWarnings];
  const headerInfo = {
    mapped: Object.fromEntries(
      Object.entries(mapping).map(([field, index]) => [field, headerRow[index]])
    ),
    unknown,
  };

  if (
    mapping.title === undefined &&
    mapping.summary === undefined &&
    mapping.userNotes === undefined
  ) {
    return { ok: false, error: { code: "HEADERS_UNRECOGNIZED" }, headerInfo, notes: [], warnings };
  }
  if (dataRows.length === 0) {
    return { ok: false, error: { code: "NO_DATA_ROWS" }, headerInfo, notes: [], warnings };
  }
  if (mapping.transcript === undefined) {
    warnings.push({ code: "TRANSCRIPT_COLUMN_MISSING" });
  }

  const notes = [];
  dataRows.forEach((rawRow, i) => {
    const rowNumber = i + 2; // 1-based line number in the CSV, counting the header
    if (rawRow.every((value) => !value.trim())) {
      warnings.push({ code: "ROW_EMPTY_SKIPPED", row: rowNumber });
      return;
    }

    let row = rawRow;
    if (row.length !== headerRow.length) {
      warnings.push({ code: "ROW_COLUMN_COUNT_MISMATCH", row: rowNumber });
      row = row.slice(0, headerRow.length);
      while (row.length < headerRow.length) row.push("");
    }
    const cell = (field) =>
      mapping[field] === undefined ? "" : (row[mapping[field]] ?? "").trim();

    // AI summary first, the user's own typed notes beneath it; either alone works.
    const content = [cell("summary"), cell("userNotes")].filter(Boolean).join("\n\n---\n\n");
    if (!content) {
      warnings.push({ code: "ROW_NO_SUMMARY_SKIPPED", row: rowNumber });
      return;
    }

    let title = cell("title");
    if (!title) {
      title = "Untitled";
      warnings.push({ code: "TITLE_MISSING_DEFAULTED", row: rowNumber });
    }

    const rawDate = cell("createdAt");
    const createdAt = rawDate ? normalizeDate(rawDate) : null;
    if (rawDate && createdAt === null) {
      warnings.push({ code: "DATE_UNPARSEABLE", row: rowNumber, detail: rawDate });
    }

    const id = cell("id");
    const rawTranscript = cell("transcript");
    const rawAttendees = cell("attendees");
    const key = allocateNoteKey({
      id,
      title,
      rawDate,
    });

    const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
    const segments = parseTranscriptToSegments(rawTranscript, anchorMs);
    const attendees = parseAttendees(rawAttendees);

    notes.push({
      clientNoteId: deterministicUuid(key),
      sourceFile: `granola:${key}`,
      title,
      content,
      transcript: segments.length > 0 ? JSON.stringify(segments) : null,
      participants: attendees.length > 0 ? JSON.stringify(attendees) : null,
      createdAt,
    });
  });

  return { ok: true, headerInfo, notes, warnings };
}
