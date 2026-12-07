/**
 * Windows paste telemetry: record builders for the structured `debugLogger`
 * records the Windows paste path emits (spec #938, TM-1..TM-5).
 *
 * Deliberately dependency-free: this module requires NOTHING, which keeps it
 * loadable under plain `node --test` (NR-4).
 *
 * Privacy contract (TM-4/TM-5): a record is built ONLY from a fixed key
 * allow-list. Every value is type-checked, every enum is checked against its
 * domain, and anything else — the transcript, error messages, stderr, the
 * foreground exe name — is dropped or normalized to `null`, never emitted.
 */

const ENUMS = {
  method: ["sendinput", "nircmd", "powershell", "skipped"],
  fallbackFrom: ["sendinput", "nircmd", "powershell"],
  fallbackReason: ["exit_nonzero", "spawn_error", "timeout"],
  writeMismatchKind: ["none", "eol_only", "empty", "content", "io_error"],
  stdoutToken: ["PASTE_OK", "empty", "unknown"],
  keystroke: ["ctrl+v", "ctrl+shift+v"],
  outcome: ["pasted", "skipped", "failed"],
  snapshotPlan: ["fresh", "carry_forward", "foreign"],
  restoreState: ["armed", "superseded", "released", "rearmed_carried", "none"],
  restoreSkipReason: ["foreign", "no_original"],
  restoreType: ["text", "html", "image"],
};

const MAX_WINDOW_CLASS_LENGTH = 256;

const enumOf = (key) => (value) => (ENUMS[key].includes(value) ? value : null);

const bool = (value) => (typeof value === "boolean" ? value : null);

/** Non-negative integer count (`textLength`, `writeAttempts`). */
const count = (value) => (Number.isInteger(value) && value >= 0 ? value : null);

/** Non-negative duration in ms, rounded to an integer. */
const duration = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;

/** Process exit code: any integer (Windows codes can be negative). */
const exitCode = (value) => (Number.isInteger(value) ? value : null);

/** A correlation id: a UUID-like token, never free text. */
const pasteId = (value) =>
  typeof value === "string" && /^[A-Za-z0-9-]{1,64}$/.test(value) ? value : null;

/** A Win32 window class name (app-defined, not user content), length-capped. */
const windowClass = (value) =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_WINDOW_CLASS_LENGTH
    ? value
    : null;

const PASTE_FIELDS = {
  // TM-1 (a) MAIN record keys, in spec order.
  pasteId,
  method: enumOf("method"),
  fallbackFrom: enumOf("fallbackFrom"),
  fallbackReason: enumOf("fallbackReason"),
  textLength: count,
  writeVerified: bool,
  writeAttempts: count,
  writeMismatchKind: enumOf("writeMismatchKind"),
  spawnMs: duration,
  exitCode,
  stdoutToken: enumOf("stdoutToken"),
  windowClass,
  keystroke: enumOf("keystroke"),
  restoreDelayMs: duration,
  totalMs: duration,
  // Additive keys (2026-12-07 reconciliation).
  outcome: enumOf("outcome"),
  writeElapsedMs: duration,
  snapshotPlan: enumOf("snapshotPlan"),
  restoreState: enumOf("restoreState"),
  queueWaitMs: duration,
};

const RESTORE_FIELDS = {
  pasteId,
  restoreSkipped: bool,
  restoreSkipReason: enumOf("restoreSkipReason"),
  restoreType: enumOf("restoreType"),
};

const PASTE_RECORD_KEYS = Object.freeze(Object.keys(PASTE_FIELDS));
const RESTORE_RECORD_KEYS = Object.freeze(Object.keys(RESTORE_FIELDS));

function buildRecord(fields, input) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const record = {};
  for (const [key, normalize] of Object.entries(fields)) {
    const value = Object.prototype.hasOwnProperty.call(source, key) ? source[key] : undefined;
    record[key] = value === undefined || value === null ? null : normalize(value);
  }
  return record;
}

/**
 * Build the MAIN `"Windows paste"` record. Always returns exactly
 * `PASTE_RECORD_KEYS` (missing → null); `text` and any other key is dropped.
 *
 * @param {unknown} input
 * @returns {Record<string, unknown>}
 */
function buildPasteRecord(input) {
  return buildRecord(PASTE_FIELDS, input);
}

/**
 * Build the `"Windows paste restore"` follow-up record. Always returns exactly
 * `RESTORE_RECORD_KEYS` (missing → null).
 *
 * @param {unknown} input
 * @returns {Record<string, unknown>}
 */
function buildRestoreRecord(input) {
  return buildRecord(RESTORE_FIELDS, input);
}

const UNKNOWN = Object.freeze({ token: "unknown", windowClass: null, keystroke: null });
const PASTE_OK_LINE = /^PASTE_OK (.+) (\S+)$/;

/**
 * Parse `windows-fast-paste.exe` stdout. NEVER throws (TM-3).
 *
 * Only the `PASTE_OK <class> <keystroke>` line is read; any other line
 * (including a diagnostic `EXE_NAME …` line) is ignored, so the foreground exe
 * name can never reach a record (TM-5). The keystroke is the LAST field and
 * the class is everything between `PASTE_OK` and it, so a class name that
 * contains spaces is kept whole.
 *
 * @param {unknown} stdout
 * @returns {{token: "PASTE_OK"|"empty"|"unknown", windowClass: string|null, keystroke: string|null}}
 */
function parseFastPasteStdout(stdout) {
  try {
    if (typeof stdout !== "string") return { ...UNKNOWN };
    if (stdout.trim() === "") return { token: "empty", windowClass: null, keystroke: null };
    const lines = stdout.split(/\r?\n/).map((line) => line.trim());
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const match = PASTE_OK_LINE.exec(lines[index]);
      if (!match) continue;
      const parsedClass = windowClass(match[1].trim());
      const keystroke = enumOf("keystroke")(match[2]);
      if (parsedClass === null || keystroke === null) return { ...UNKNOWN };
      return { token: "PASTE_OK", windowClass: parsedClass, keystroke };
    }
    return { ...UNKNOWN };
  } catch (_error) {
    return { ...UNKNOWN };
  }
}

module.exports = {
  parseFastPasteStdout,
  buildPasteRecord,
  buildRestoreRecord,
  PASTE_RECORD_KEYS,
  RESTORE_RECORD_KEYS,
};
