const { withPolicyRequestHeaders } = require("./policyRequestHeaders");

const REQUEST_TIMEOUT_MS = 60_000;
// The slowest upload still worth waiting for (32 KB/s); a sync batch can be megabytes.
const MIN_UPLOAD_BYTES_PER_MS = 32;

class AuthContextError extends Error {
  constructor(message, code = "AUTH_CONTEXT_CHANGED") {
    super(message);
    this.name = "AuthContextError";
    this.code = code;
  }
}

// `requestSent` false: the refusal came before anything left this device.
function authFailure(error, requestSent) {
  return {
    success: false,
    error: error.message,
    code: error.code,
    status: 0,
    requestSent,
  };
}

function captureAuthFence(tokenStore, expectedGeneration) {
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0) {
    throw new AuthContextError(
      "Authenticated request has no validated credential generation",
      "AUTH_CONTEXT_UNVALIDATED"
    );
  }

  const captured = tokenStore.getState();
  if (!captured.token) {
    throw new AuthContextError(
      "Authenticated request has no bearer credential",
      "AUTH_CONTEXT_UNVALIDATED"
    );
  }
  if (captured.generation !== expectedGeneration) {
    throw new AuthContextError("Authentication context changed before request");
  }

  const assertCurrent = () => {
    const current = tokenStore.getState();
    if (current.generation !== captured.generation || current.token !== captured.token) {
      throw new AuthContextError("Authentication context changed during request");
    }
  };

  const awaitBound = async (operation) => {
    assertCurrent();
    try {
      const result = await operation();
      assertCurrent();
      return result;
    } catch (error) {
      // If both the network operation and credential context changed, the
      // auth boundary is the actionable failure and must dominate.
      assertCurrent();
      throw error;
    }
  };

  return {
    generation: captured.generation,
    authorization: `Bearer ${captured.token}`,
    assertCurrent,
    awaitBound,
  };
}

async function readOptionalJson(response) {
  try {
    return await response.json();
  } catch (error) {
    // An empty or non-JSON body is a SyntaxError; anything else is a reply cut short.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

function createCloudApiRequestHandler({
  getApiUrl,
  getAppVersion,
  getWorkspaceId,
  proxyFetch,
  tokenStore,
  logger,
  timeoutMs: baseTimeoutMs = REQUEST_TIMEOUT_MS,
}) {
  // `statusOnly`: a success status is the whole answer, so its body is not awaited.
  return async function handleCloudApiRequest(opts, { timeoutMs, statusOnly = false } = {}) {
    let requestSent = false;
    let timeoutSignal;
    try {
      const apiUrl = getApiUrl();
      if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

      if (typeof opts?.path !== "string" || !opts.path.startsWith("/")) {
        return { success: false, error: "Invalid API path" };
      }
      const targetUrl = new URL(opts.path, apiUrl);
      if (targetUrl.origin !== new URL(apiUrl).origin) {
        return { success: false, error: "Invalid API path" };
      }
      // Concatenation (not targetUrl) preserves any base path in apiUrl; the
      // origin check above still rejects protocol-relative "//host" paths.
      const requestUrl = `${apiUrl}${opts.path}`;

      // Public calls deliberately carry no ambient bearer/cookie. They need
      // no account fence and remain usable while auth is unresolved.
      const fence = opts.public ? null : captureAuthFence(tokenStore, opts.expectedAuthGeneration);
      const method = (opts.method || "GET").toUpperCase();
      const isConversationCreate = method === "POST" && opts.path === "/api/conversations/create";
      // Public invitation previews are not policy-aware and intentionally stay
      // on the legacy API contract. Authenticated cloud calls opt into policy
      // v1 using the same exact headers as direct main-process request paths.
      const headers = fence
        ? withPolicyRequestHeaders(
            { Authorization: fence.authorization },
            getAppVersion(),
            getWorkspaceId?.()
          )
        : { "x-openwhispr-version": getAppVersion() };
      headers["x-openwhispr-source"] = "desktop";
      const fetchOptions = {
        method,
        headers,
        useSessionCookies: false,
      };
      if (method === "GET" && opts.cache === "no-store") fetchOptions.cache = "no-store";
      if (opts.body !== undefined) {
        headers["Content-Type"] = "application/json";
        fetchOptions.body = JSON.stringify(opts.body);
      }

      timeoutSignal = AbortSignal.timeout(
        timeoutMs ??
          baseTimeoutMs +
            Math.ceil(Buffer.byteLength(fetchOptions.body ?? "") / MIN_UPLOAD_BYTES_PER_MS)
      );
      fetchOptions.signal = timeoutSignal;
      requestSent = true;
      const response =
        fence && !isConversationCreate
          ? await fence.awaitBound(() => proxyFetch(requestUrl, fetchOptions))
          : await proxyFetch(requestUrl, fetchOptions).catch((error) => {
              fence?.assertCurrent();
              throw error;
            });

      if (isConversationCreate) {
        // A successful create leaves a copy in the sender's cloud, so its result
        // must reach the sender-bound acknowledgement even after the active
        // sign-in changes: an unlinked chat would be created again elsewhere.
        if (response.ok) return { success: true, data: await readOptionalJson(response) };
        fence?.assertCurrent();
      }

      if (statusOnly && response.ok) {
        fence?.assertCurrent();
        return { success: true, data: null };
      }

      if (response.status === 401) {
        fence?.assertCurrent();
        return {
          success: false,
          error: "Session expired",
          code: "AUTH_EXPIRED",
          status: 401,
        };
      }
      if (response.status === 503) {
        fence?.assertCurrent();
        return {
          success: false,
          error: "Service temporarily unavailable",
          code: "SERVER_ERROR",
          status: 503,
        };
      }

      const data = fence
        ? await fence.awaitBound(() => readOptionalJson(response))
        : await readOptionalJson(response);
      // Sync stamps its pull cursors on the server's clock, read from here.
      const serverDate = response.headers.get("date");
      const dated = serverDate ? { serverDate } : {};

      if (!response.ok) {
        fence?.assertCurrent();
        const message = data?.error?.message || data?.error || `API error: ${response.status}`;
        return {
          success: false,
          error: message,
          status: response.status,
          code: data?.code,
          // Shared dictionary 409s put their conflicts beside `code`, not under `data`.
          details:
            data?.data ??
            (data?.conflicts !== undefined ? { conflicts: data.conflicts } : undefined),
          minAppVersion: data?.minAppVersion ?? data?.data?.minAppVersion,
          ...dated,
        };
      }

      fence?.assertCurrent();
      return { success: true, data, ...dated };
    } catch (error) {
      if (error instanceof AuthContextError) return authFailure(error, requestSent);
      const codeStr = typeof error?.code === "string" ? error.code : "";
      logger?.error?.(
        `Cloud API request error (${opts?.path}): ${error?.message || error} ${codeStr}`.trim(),
        error?.stack
      );
      // Electron names a timeout during the body AbortError, so ask the signal.
      if (timeoutSignal?.aborted) {
        return {
          success: false,
          error: "Request timed out",
          code: "SERVER_ERROR",
          messageKey: "providerErrors.timeout",
          messageParams: { provider: "OpenWhispr" },
        };
      }
      return { success: false, error: error?.message || String(error) };
    }
  };
}

module.exports = {
  AuthContextError,
  captureAuthFence,
  createCloudApiRequestHandler,
};
