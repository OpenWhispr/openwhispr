// Only callers that ask for the shared error surface get it. A destructive
// variant alone is a red toast: promoting every destructive notice (mic
// disconnect, cleanup failure, hotkey/GPU fallback) hid the pill, resized the
// window and tore down the live transcript for unrelated notices.
/**
 * @param {{ presentation?: string, variant?: string, isDictationPanel?: boolean }} options
 *   variant/isDictationPanel are accepted for callers that still pass them
 *   (e.g. Toast.tsx) but are no longer read here.
 */
export function resolveToastPresentation({ presentation }) {
  return presentation === "dictation-error" ? "dictation-error" : "standard";
}

export function getDictationErrorActionCount(toasts) {
  const currentError = [...toasts]
    .reverse()
    .find((toast) => toast.presentation === "dictation-error");
  return currentError ? Math.max(1, currentError.actions?.length ?? 0) : 0;
}

const SHORT_MESSAGE_MAX_LENGTH = 90;
const MEDIUM_MESSAGE_MAX_LENGTH = 180;

export const DEFAULT_DICTATION_ERROR_DURATION = "auto";
const DICTATION_ERROR_DURATIONS = { "5s": 5000, "10s": 10000, "15s": 15000, "until-closed": 0 };

/**
 * @param {unknown} value
 * @returns {"auto" | keyof typeof DICTATION_ERROR_DURATIONS}
 */
export function normalizeDictationErrorDuration(value) {
  if (typeof value === "string" && Object.hasOwn(DICTATION_ERROR_DURATIONS, value)) {
    return /** @type {keyof typeof DICTATION_ERROR_DURATIONS} */ (value);
  }
  return DEFAULT_DICTATION_ERROR_DURATION;
}

/** Keep short errors brief while giving detailed failures enough reading time. */
export function getDictationErrorDuration(title = "", description = "") {
  const messageLength = [title, description].filter(Boolean).join(" ").trim().length;

  if (messageLength <= SHORT_MESSAGE_MAX_LENGTH) return 3000;
  if (messageLength <= MEDIUM_MESSAGE_MAX_LENGTH) return 4000;
  return 5000;
}

/**
 * @param {{
 *   presentation?: string,
 *   variant?: string,
 *   title?: string,
 *   description?: string,
 *   duration?: number,
 *   preference?: unknown,
 * }} toast
 */
export function resolveToastDuration({
  presentation,
  variant,
  title,
  description,
  duration,
  preference,
}) {
  if (duration != null) return duration;
  if (presentation !== "dictation-error") return variant === "destructive" ? 6000 : 3500;

  const normalized = normalizeDictationErrorDuration(preference);
  return normalized === DEFAULT_DICTATION_ERROR_DURATION
    ? getDictationErrorDuration(title, description)
    : DICTATION_ERROR_DURATIONS[normalized];
}
