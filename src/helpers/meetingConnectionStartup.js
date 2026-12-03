const { setTimeout: delay } = require("node:timers/promises");
const { classifyTransientNetworkCode } = require("./streamingCloseError");

const RETRY_DELAYS_MS = [1000, 3000];
// Retries stop here. The first attempt keeps its own timeouts, so a slow
// provider or enterprise endpoint is never cut shorter than it was before.
const RETRY_BUDGET_MS = 45_000;
// A retry with less time than this left could not finish a handshake.
const MIN_RETRY_WINDOW_MS = 2000;

function isTransientMeetingConnectionError(error) {
  return classifyTransientNetworkCode(error) !== null;
}

function isAbortDerivedError(error, attemptSignal) {
  if (!attemptSignal.aborted) return false;
  if (error === attemptSignal.reason) return true;
  if (error?.fatal) return false;
  if (typeof error?.code === "string" && error.code && !isTransientMeetingConnectionError(error)) {
    return false;
  }
  if (error?.name === "AbortError" || error?.name === "TimeoutError") return true;
  const message = typeof error?.message === "string" ? error.message : "";
  return /\bnet::ERR_ABORTED\b/.test(message) || message === "Realtime connection cancelled";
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
    minRetryWindowMs = MIN_RETRY_WINDOW_MS,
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
      const endedByAbort = isAbortDerivedError(error, attemptSignal);
      // A policy that ended the start names it best; then the attempt's own
      // refusal (a refused key), which names it better than a bare abort.
      if (signal.aborted) explainAbort();
      if (!endedByAbort && !isTransientMeetingConnectionError(error)) throw error;
      if (signal.aborted) throw signal.reason;
      if (!endedByAbort) lastTransient = error;
      const remaining = retryBudgetMs - (Date.now() - startedAt);
      const nextDelay = retryDelays[attempt];
      if (endedByAbort || nextDelay === undefined || remaining < nextDelay + minRetryWindowMs) {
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
