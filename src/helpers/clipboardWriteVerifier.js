/**
 * Verified clipboard write + restore guard.
 *
 * Deliberately dependency-free: this module requires NOTHING — not `electron`,
 * not `child_process`, not `./debugLogger`. Every I/O primitive is injected by
 * the caller, which keeps the module loadable under plain `node --test` and
 * keeps its logic testable without an Electron runtime.
 */

const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BACKOFF_MS = [15, 30];

/**
 * Normalize clipboard text for comparison.
 *
 * Only two transformations are applied, and both are round-trip artifacts of
 * the Windows clipboard rather than real content differences:
 *   - CRLF / lone CR are folded to LF (CF_UNICODETEXT uses CRLF line endings).
 *   - Trailing NUL padding is stripped (CF_UNICODETEXT is NUL-terminated).
 *
 * There is deliberately NO trimming, case folding or whitespace collapsing:
 * `applySmartSpacing` append mode intentionally emits a trailing space, so a
 * trimming verifier would be blind to a clipboard that truncates our text.
 *
 * @param {unknown} value
 * @returns {string}
 */
function normalizeForCompare(value) {
  if (typeof value !== "string") {
    return "";
  }
  return value.replace(/\r\n?/g, "\n").replace(/\u0000+$/, "");
}

/**
 * Classify how a clipboard read-back differs from what we wrote.
 *
 * First match wins. This never returns "io_error": that kind is assigned only
 * by `writeTextVerified` when an injected primitive throws or is missing.
 *
 * @param {unknown} expected
 * @param {unknown} actual
 * @returns {"none"|"eol_only"|"empty"|"content"}
 */
function classifyMismatch(expected, actual) {
  if (expected === actual) {
    return "none";
  }
  const normalizedExpected = normalizeForCompare(expected);
  const normalizedActual = normalizeForCompare(actual);
  if (normalizedExpected === normalizedActual) {
    return "eol_only";
  }
  if (normalizedActual === "") {
    return "empty";
  }
  return "content";
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function backoffFor(backoffMs, attemptIndex) {
  if (!Array.isArray(backoffMs) || backoffMs.length === 0) {
    return 0;
  }
  const value = backoffMs[attemptIndex];
  return value === undefined ? backoffMs[backoffMs.length - 1] : value;
}

/**
 * Write text to the clipboard and verify it landed, retrying a bounded number
 * of times on a contended or locked clipboard.
 *
 * Always resolves, never rejects: callers are on the dictation hot path and a
 * clipboard failure must degrade, not throw. Error messages are deliberately
 * kept out of the result so the shape stays fixed, loggable and PII-free.
 *
 * @param {object} options
 * @param {string} options.text Text to write.
 * @param {(text: string) => unknown} options.write Clipboard write primitive.
 * @param {() => unknown} options.read Clipboard read primitive.
 * @param {(ms: number) => Promise<void>} [options.sleep] Backoff primitive.
 * @param {number} [options.maxAttempts]
 * @param {number[]} [options.backoffMs]
 * @returns {Promise<{verified: boolean, attempts: number, mismatchKind: string, elapsedMs: number}>}
 */
async function writeTextVerified({
  text,
  write,
  read,
  sleep,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  backoffMs = DEFAULT_BACKOFF_MS,
} = {}) {
  const startedAt = Date.now();
  const attemptLimit = Number.isFinite(maxAttempts) && maxAttempts > 0 ? maxAttempts : 1;
  const doSleep = typeof sleep === "function" ? sleep : defaultSleep;

  let attempts = 0;
  let mismatchKind = "io_error";

  for (let index = 0; index < attemptLimit; index += 1) {
    if (index > 0) {
      try {
        await doSleep(backoffFor(backoffMs, index - 1));
      } catch (_error) {
        // A failing backoff must not abort the retry loop.
      }
    }

    attempts += 1;

    if (typeof write !== "function" || typeof read !== "function") {
      mismatchKind = "io_error";
      continue;
    }

    try {
      await write(text);
      const actual = await read();
      mismatchKind = classifyMismatch(text, actual);
    } catch (_error) {
      mismatchKind = "io_error";
    }

    // An end-of-line-only difference is a faithful round-trip, not a failure:
    // retrying it would only waste the backoff budget.
    if (mismatchKind === "none" || mismatchKind === "eol_only") {
      return {
        verified: true,
        attempts,
        mismatchKind,
        elapsedMs: Date.now() - startedAt,
      };
    }
  }

  return {
    verified: false,
    attempts,
    mismatchKind,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Decide whether the pre-paste clipboard snapshot may be restored.
 *
 * The guard removes a restore ONLY on positive evidence that a third party
 * owns the clipboard now. Every other outcome — including an unreadable
 * clipboard — fails open and restores, so non-Windows callers that pass no
 * `expectedText` keep today's unconditional behaviour.
 *
 * @param {object} options
 * @param {string} [options.expectedText] What we wrote before pasting.
 * @param {unknown} [options.currentText] What the clipboard holds now.
 * @returns {{restore: boolean, reason: "unguarded"|"ours"|"cleared"|"foreign"|"unknown"}}
 */
function shouldRestoreClipboard({ expectedText, currentText } = {}) {
  if (typeof expectedText !== "string") {
    return { restore: true, reason: "unguarded" };
  }
  if (typeof currentText !== "string") {
    return { restore: true, reason: "unknown" };
  }
  const normalizedCurrent = normalizeForCompare(currentText);
  if (normalizedCurrent === normalizeForCompare(expectedText)) {
    return { restore: true, reason: "ours" };
  }
  if (normalizedCurrent === "") {
    return { restore: true, reason: "cleared" };
  }
  return { restore: false, reason: "foreign" };
}

module.exports = {
  normalizeForCompare,
  classifyMismatch,
  writeTextVerified,
  shouldRestoreClipboard,
};
