/**
 * Shared CSV, date, and transcript-segment parsing utilities. Pure module: no fs,
 * no Electron. Re-exported by granolaImport.js so every importer uses the same
 * battle-tested RFC-4180 tokenizer, SQLite UTC date formatter, and speaker-line
 * transcript parser.
 */

export function stripBom(text) {
  const src = String(text ?? "");
  return src.charCodeAt(0) === 0xfeff ? src.slice(1) : src;
}

export function parseJsonText(text) {
  return JSON.parse(stripBom(text));
}

export function durationToMs(raw, unit = "auto") {
  if (raw == null || raw === "") return null;
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  if (unit === "ms") return Math.round(num);
  if (unit === "s") return Math.round(num * 1000);
  // Seconds vs already-milliseconds (> 6 hours in seconds -> treat as ms).
  return num > 21_600 ? Math.round(num) : Math.round(num * 1000);
}

/**
 * RFC-4180 CSV tokenizer. Handles quoted fields with embedded commas/newlines,
 * doubled-quote escapes, CRLF and LF endings, and a leading UTF-8 BOM.
 * An unclosed quote at EOF is recovered (rest of input becomes the field).
 *
 * @param {string} text
 * @returns {{ rows: string[][], warnings: Array<{ code: string }> }}
 */
export function parseCsv(text) {
  const warnings = [];
  const src = stripBom(text);

  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field === "") {
      inQuotes = true;
    } else if (ch === ",") {
      pushField();
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      pushRow();
    } else {
      field += ch;
    }
  }

  if (inQuotes) warnings.push({ code: "MALFORMED_QUOTE_RECOVERED" });
  if (field !== "" || row.length > 0) pushRow();

  return { rows, warnings };
}

const pad2 = (value) => String(value).padStart(2, "0");

export const formatSqliteUtc = (date) =>
  `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())} ` +
  `${pad2(date.getUTCHours())}:${pad2(date.getUTCMinutes())}:${pad2(date.getUTCSeconds())}`;

const ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?$/;
const US_DATE_RE =
  /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?)?$/i;

function epochNumberToSqliteUtc(num) {
  if (!Number.isFinite(num) || num <= 0) return null;
  // Seconds (< 1e11), milliseconds (< 1e14), microseconds (< 1e17), nanoseconds (>= 1e17).
  const ms =
    num >= 1e17
      ? Math.floor(num / 1e6)
      : num >= 1e14
        ? Math.floor(num / 1000)
        : num >= 1e11
          ? num
          : num * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : formatSqliteUtc(date);
}

/**
 * Normalize a date cell or positive epoch timestamp to SQLite's
 * `"YYYY-MM-DD HH:MM:SS"` UTC format, or null when unparseable / non-positive.
 *
 * @param {unknown} value
 * @returns {string | null}
 */
export function normalizeDate(value) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : formatSqliteUtc(value);
  }
  if (typeof value === "number") {
    return epochNumberToSqliteUtc(value);
  }

  const raw = String(value ?? "").trim();
  if (!raw) return null;

  if (/^\d{10,19}$/.test(raw)) {
    return epochNumberToSqliteUtc(Number(raw));
  }

  let match = raw.match(ISO_DATE_RE);
  if (match) {
    const [, year, month, day, hour = "00", minute = "00", second = "00", tz] = match;
    if (tz && tz !== "Z") {
      const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}${tz}`);
      return Number.isNaN(date.getTime()) ? null : formatSqliteUtc(date);
    }
    return formatSqliteUtc(new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second)));
  }

  match = raw.match(US_DATE_RE);
  if (match) {
    const [, monthRaw, dayRaw, year, hourRaw = "0", minuteRaw = "0", secondRaw = "0", ampm] = match;
    let month = +monthRaw;
    let day = +dayRaw;
    if (month > 12 && day <= 12) [month, day] = [day, month];
    if (month > 12 || day > 31) return null;
    let hour = +hourRaw;
    if (ampm?.toUpperCase() === "PM" && hour < 12) hour += 12;
    if (ampm?.toUpperCase() === "AM" && hour === 12) hour = 0;
    return formatSqliteUtc(new Date(Date.UTC(+year, month - 1, day, hour, +minuteRaw, +secondRaw)));
  }

  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : formatSqliteUtc(parsed);
}

const SPEAKER_LINE_RE = /^([^:\n]{1,60}):\s+(\S.*)$/;
const BRACKET_TIMESTAMP_SPEAKER_RE =
  /^(?:[\[(]\d{1,2}:\d{2}(?::\d{2})?[\])]\s+)([^:\n]{1,60}):\s+(\S.*)$/;
const TRAILING_BRACKET_SPEAKER_RE =
  /^([^:\n]{1,60})\s+[\[(]\d{1,2}:\d{2}(?::\d{2})?[\])]:\s+(\S.*)$/;
const SPEAKER_LINE_RATIO = 0.6;
const SPEAKER_NAME_MAX_WORDS = 4;

const NON_SPEAKER_LABEL_RE =
  /^(?:https?|ftp|mailto|note|notes|tip|warning|caution|important|summary|todo|action\s+items?|step\s+\d+|duration|date|time|subject|topic|agenda|status|update|link|url|file|source|example|output|input)$/i;

export function isPlausibleSpeakerLabel(label) {
  const speakerName = String(label ?? "").trim();
  if (!speakerName || speakerName.split(/\s+/).length > SPEAKER_NAME_MAX_WORDS) return false;
  if (/^\d{1,2}(:\d{2})?$/.test(speakerName)) return false;
  if (NON_SPEAKER_LABEL_RE.test(speakerName)) return false;
  return true;
}

const matchSpeakerLine = (line) => {
  const match =
    line.match(BRACKET_TIMESTAMP_SPEAKER_RE) ||
    line.match(TRAILING_BRACKET_SPEAKER_RE) ||
    line.match(SPEAKER_LINE_RE);
  if (!match) return null;
  const speakerName = match[1].trim();
  if (!isPlausibleSpeakerLabel(speakerName)) return null;
  return { speakerName, text: match[2].trim() };
};

/**
 * Convert a transcript block into `notes.transcript` segments. When most lines
 * look like "Speaker: text" (and at least two distinct speakers appear), each
 * line becomes its own segment with the name locked as a user-provided mapping.
 *
 * @param {unknown} text
 * @param {number} anchorMs
 * @returns {Array<object>}
 */
export function parseTranscriptToSegments(text, anchorMs = 0) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return [];

  const lines = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const parsedLines = lines.map(matchSpeakerLine);
  const speakerLines = parsedLines.filter(Boolean);
  const distinctSpeakers = new Set(speakerLines.map((line) => line.speakerName));

  const useSpeakerMode =
    speakerLines.length / lines.length >= SPEAKER_LINE_RATIO && distinctSpeakers.size >= 2;
  if (!useSpeakerMode) {
    return lines.map((line, i) => ({ text: line, source: "system", timestamp: anchorMs + i }));
  }

  const segments = [];
  lines.forEach((line, i) => {
    const parsed = parsedLines[i];
    if (parsed) {
      segments.push({
        text: parsed.text,
        source: "system",
        timestamp: anchorMs + segments.length,
        speakerName: parsed.speakerName,
        speakerLocked: true,
        speakerLockSource: "user",
      });
    } else if (segments.length > 0) {
      segments[segments.length - 1].text += `\n${line}`;
    } else {
      segments.push({ text: line, source: "system", timestamp: anchorMs });
    }
  });
  return segments;
}

const NAME_EMAIL_RE = /^(.*?)\s*<([^<>\s]+@[^<>\s]+)>$/;
const BARE_EMAIL_RE = /^\S+@\S+\.\S+$/;

/**
 * Parse attendee lists into OpenWhispr's `{ displayName, email }` shape.
 * Consumers require a valid email, so name-only entries are omitted.
 *
 * @param {unknown} cell
 * @returns {Array<{ displayName: string, email: string }>}
 */
export function parseAttendees(cell) {
  return String(cell ?? "")
    .split(/[,;\n]/)
    .map((token) => token.trim())
    .filter(Boolean)
    .flatMap((token) => {
      const named = token.match(NAME_EMAIL_RE);
      if (named) return [{ displayName: named[1] || named[2], email: named[2] }];
      if (BARE_EMAIL_RE.test(token)) return [{ displayName: token, email: token }];
      return [];
    });
}
