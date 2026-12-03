const { setTimeout: delay } = require("node:timers/promises");

const RETRY_DELAYS_MS = [1000, 3000];
// Retries stop here. The first attempt keeps its own timeouts, so a slow
// provider or enterprise endpoint is never cut shorter than it was before.
const RETRY_BUDGET_MS = 45_000;
// A retry with less time than this left could not finish a handshake.
const MIN_RETRY_WINDOW_MS = 2000;

// Transport failures a fresh connection can get past. Clients tag their own
// timeouts and abnormal closes with `networkCode` (streamingCloseError.js),
// which nothing but this interprets, so dictation's error copy is unchanged.
const TRANSIENT_CODES = new Set([
  "ETIMEDOUT",
  "TIMEOUT",
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  // A refused upgrade with 502-504, tagged before an enterprise session hides its message.
  "UPSTREAM_UNAVAILABLE",
  // Classified provider errors (ElevenLabs, Sarvam's HTTP refusals).
  "PROVIDER_TIMEOUT",
  "PROVIDER_UNAVAILABLE",
  "PROVIDER_UNREACHABLE",
]);
// A certificate problem fails every attempt the same way.
const PERMANENT_CAUSES = new Set([
  "CERT_HAS_EXPIRED",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
]);
const TRANSIENT_STATUSES = new Set([502, 503, 504]);
// ws words a refused upgrade this way and gives it no code.
const UPGRADE_REFUSAL = /^Unexpected server response: (\d{3})$/;
// ws's own handshake failures, from clients that pass them on untagged (Sarvam).
const WS_HANDSHAKE_FAILURE =
  /^(Opening handshake has timed out|WebSocket was closed before the connection was established)$/;
// Electron's net.fetch (token requests) reports the Chromium error only in its message.
const TRANSIENT_NET_ERROR =
  /net::ERR_(CONNECTION_(RESET|CLOSED|REFUSED|ABORTED|FAILED|TIMED_OUT)|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|ADDRESS_UNREACHABLE|NAME_NOT_RESOLVED|NAME_RESOLUTION_FAILED|EMPTY_RESPONSE)\b/;

function isTransientMeetingConnectionError(error) {
  if (!error || typeof error !== "object" || error.fatal) return false;
  if (PERMANENT_CAUSES.has(error.cause?.code)) return false;
  const code = error.networkCode ?? error.code;
  if (TRANSIENT_CODES.has(code)) return true;
  if (typeof code === "string" && code) {
    return TRANSIENT_STATUSES.has(error.status) && !/^(POLICY_|DEVICE_POLICY|AUTH_)/.test(code);
  }
  if (TRANSIENT_CODES.has(error.cause?.code)) return true;
  if (TRANSIENT_STATUSES.has(error.status)) return true;
  const message = typeof error.message === "string" ? error.message : "";
  const upgrade = UPGRADE_REFUSAL.exec(message);
  if (upgrade) return TRANSIENT_STATUSES.has(Number(upgrade[1]));
  return WS_HANDSHAKE_FAILURE.test(message) || TRANSIENT_NET_ERROR.test(message);
}

// Keeps what the renderer needs to word the last failure.
function retriesExhausted(error) {
  return Object.assign(new Error(error?.message || "Connection failed", { cause: error }), {
    code: "MEETING_CONNECTION_RETRIES_EXHAUSTED",
    ...(error?.messageKey && { messageKey: error.messageKey, messageParams: error.messageParams }),
    ...(error?.networkCode && { networkCode: error.networkCode }),
    ...(Number.isInteger(error?.status) && { status: error.status }),
  });
}

// `connect(attemptSignal)` makes one attempt. `explainAbort` may throw the
// specific reason (a policy refusal) when `signal` ends the start.
async function connectMeetingWithRetry(
  connect,
  {
    signal,
    onRetry = () => {},
    explainAbort = () => {},
    retryDelays = RETRY_DELAYS_MS,
    retryBudgetMs = RETRY_BUDGET_MS,
  }
) {
  const startedAt = Date.now();
  const cancelled = () => {
    explainAbort();
    throw signal.reason;
  };
  let budget = null;
  let lastTransient = null;
  for (let attempt = 0; ; attempt++) {
    if (signal.aborted) cancelled();
    const attemptSignal = budget ? AbortSignal.any([signal, budget]) : signal;
    try {
      return await connect(attemptSignal);
    } catch (error) {
      const endedByAbort = attemptSignal.aborted && error === attemptSignal.reason;
      // A policy that ended the start names it best; then the attempt's own
      // refusal (a refused key), which names it better than a bare abort.
      if (signal.aborted) explainAbort();
      if (!endedByAbort && !isTransientMeetingConnectionError(error)) throw error;
      if (signal.aborted) throw signal.reason;
      if (!endedByAbort) lastTransient = error;
      const remaining = retryBudgetMs - (Date.now() - startedAt);
      const nextDelay = retryDelays[attempt];
      if (endedByAbort || nextDelay === undefined || remaining < nextDelay + MIN_RETRY_WINDOW_MS) {
        throw retriesExhausted(lastTransient ?? error);
      }
      onRetry(attempt + 1, error.networkCode ?? error.code ?? error.cause?.code);
      budget ??= AbortSignal.timeout(remaining);
      try {
        await delay(nextDelay, undefined, { signal: AbortSignal.any([signal, budget]) });
      } catch {
        if (signal.aborted) cancelled();
        throw retriesExhausted(lastTransient);
      }
    }
  }
}

module.exports = {
  RETRY_BUDGET_MS,
  RETRY_DELAYS_MS,
  connectMeetingWithRetry,
  isTransientMeetingConnectionError,
};
