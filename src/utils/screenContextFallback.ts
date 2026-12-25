import { LLM_REQUEST_TIMEOUT_CODE } from "../helpers/llmRequestTimeout.js";
import { PROVIDER_ERROR_CODES } from "../helpers/providerHttpErrors.js";

const NON_RETRIABLE_CODES = new Set<string>([
  LLM_REQUEST_TIMEOUT_CODE,
  PROVIDER_ERROR_CODES.TIMEOUT,
  PROVIDER_ERROR_CODES.AUTH_FAILED,
  PROVIDER_ERROR_CODES.ACCESS_DENIED,
  PROVIDER_ERROR_CODES.QUOTA_EXHAUSTED,
  PROVIDER_ERROR_CODES.RATE_LIMITED,
  PROVIDER_ERROR_CODES.UNREACHABLE,
  PROVIDER_ERROR_CODES.NO_RESPONSE,
  PROVIDER_ERROR_CODES.INVALID_HEADERS,
  PROVIDER_ERROR_CODES.REDIRECTED,
  PROVIDER_ERROR_CODES.KEY_MISSING,
  "AUTH_EXPIRED",
  "REASON_CANCELLED",
  "SERVER_ERROR",
  "CLEANUP_TRUNCATED",
  "CLEANUP_EMPTY_OUTPUT",
  "OUTPUT_TRUNCATED",
  "EMPTY_RESPONSE",
  "OUTPUT_LIMIT_BEFORE_ANSWER",
  "SELECTION_EDIT_INVALID_RESPONSE",
]);

const SCREEN_CONTEXT_REJECTION_PATTERN =
  /\b(?:images?|image_url|input_image|vision|multimodal|mmproj|screen[ _]?context|media[ _]?type|mime[ _]?type)\b|content[^\n]{0,60}\b(?:string|array)\b/i;

type ErrorLike = {
  name?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  message?: unknown;
  responseBody?: unknown;
  technicalDetails?: {
    status?: unknown;
    underlyingError?: unknown;
  };
};

/**
 * Decides whether a failed inference call that carried an optional `screenContext`
 * screenshot should be rerun once text-only. Timeouts, cancellations, auth/quota
 * failures, rate limits, transport/server outages, and post-inference truncation
 * must surface directly so a billed or partially executed command is never re-sent.
 */
export function shouldRetryWithoutScreenContext(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as ErrorLike;

  if (err.name === "AbortError" || err.name === "TimeoutError") return false;

  const code = typeof err.code === "string" ? err.code : "";
  if (NON_RETRIABLE_CODES.has(code) || code.startsWith("POLICY_")) return false;
  if (/SCREEN_CONTEXT/i.test(code)) return true;

  const rawStatus = err.status ?? err.statusCode ?? err.technicalDetails?.status;
  const status = typeof rawStatus === "number" && Number.isFinite(rawStatus) ? rawStatus : null;

  if (status === 413 || code === PROVIDER_ERROR_CODES.PAYLOAD_TOO_LARGE) return true;
  if (status === 415) return true;

  const detail = [
    code,
    typeof err.technicalDetails?.underlyingError === "string"
      ? err.technicalDetails.underlyingError
      : "",
    typeof err.responseBody === "string" ? err.responseBody : "",
    typeof err.message === "string" ? err.message : "",
  ].join("\n");

  // Local/self-hosted llama-server answers 500 with an explicit mmproj hint when
  // a text-only GGUF receives an image; all other 5xx/429/auth statuses fail fast.
  if (status === 500 && /\bmmproj\b|image input is not supported/i.test(detail)) {
    return true;
  }
  if (status !== null && ![400, 404, 422].includes(status)) {
    return false;
  }

  return SCREEN_CONTEXT_REJECTION_PATTERN.test(detail);
}
