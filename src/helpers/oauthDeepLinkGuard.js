const crypto = require("crypto");
const { getDesktopSignInTokenUrl } = require("./authSessionUrl");

const PENDING_SIGN_IN_TTL_MS = 15 * 60 * 1000;
const MAX_PENDING_ATTEMPTS = 5;
const MAX_EXCHANGE_FAILURES = 6;
const MAX_CONCURRENT_EXCHANGES_PER_ATTEMPT = 4;
const EXCHANGE_TIMEOUT_MS = 15000;
const STATE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const TOKEN_PARAMS = ["bearer_token", "token"];
const TRUSTED_WEB_ORIGINS = new Set(["https://openwhispr.com", "https://www.openwhispr.com"]);

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function challengeForVerifier(codeVerifier) {
  return crypto.createHash("sha256").update(codeVerifier).digest("base64url");
}

function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function validateCallbackDeepLink(deepLinkUrl, protocol = "openwhispr") {
  try {
    const parsed = new URL(deepLinkUrl);
    if (parsed.protocol !== `${protocol}:`) {
      return { kind: "ignored", reason: "wrong_protocol" };
    }

    const isCallbackPath =
      parsed.hostname === "auth" &&
      (parsed.pathname === "/callback" || parsed.pathname === "/callback/");
    const hasToken = TOKEN_PARAMS.some((name) => parsed.searchParams.has(name));
    const hasCode = parsed.searchParams.has("code");

    if (!isCallbackPath) {
      if (hasToken || hasCode) {
        return { kind: "rejected", reason: "invalid_path" };
      }
      return { kind: "noop" };
    }

    if (hasToken) {
      return { kind: "rejected", reason: "token_in_link" };
    }
    if (!hasCode) {
      return { kind: "noop" };
    }

    const code = parsed.searchParams.get("code");
    const state = parsed.searchParams.get("state");
    if (!CODE_PATTERN.test(code)) {
      return { kind: "rejected", reason: "malformed_code" };
    }

    return { kind: "callback", code, state };
  } catch {
    return { kind: "rejected", reason: "invalid_url" };
  }
}

function isTrustedAuthBridgeOrigin(origin, authUrl) {
  if (typeof origin !== "string" || !origin) return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }

  if (parsed.origin !== origin) return false;
  if (TRUSTED_WEB_ORIGINS.has(parsed.origin)) return true;

  if (authUrl) {
    try {
      if (new URL(authUrl).origin === parsed.origin) return true;
    } catch {}
  }

  return (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
  );
}

function validateAuthBridgeRequest({ origin, secFetchSite, authUrl } = {}) {
  if (origin && !isTrustedAuthBridgeOrigin(origin, authUrl)) {
    return { allowed: false, reason: "untrusted_origin", allowOrigin: null };
  }
  const fetchSite = typeof secFetchSite === "string" ? secFetchSite.toLowerCase() : "";
  if (fetchSite && !["same-origin", "same-site", "none"].includes(fetchSite)) {
    return { allowed: false, reason: "cross_site", allowOrigin: null };
  }
  return { allowed: true, reason: null, allowOrigin: origin || null };
}

function createOAuthSignInGate({
  ttlMs = PENDING_SIGN_IN_TTL_MS,
  maxPending = MAX_PENDING_ATTEMPTS,
  maxFailures = MAX_EXCHANGE_FAILURES,
  now = () => Date.now(),
  randomBytes = crypto.randomBytes,
} = {}) {
  // state -> { codeVerifier, expiresAt, failures, consumed, inFlightCodes }, oldest first.
  const pending = new Map();

  function prune() {
    const time = now();
    for (const [state, attempt] of pending) {
      if (attempt.expiresAt <= time) {
        attempt.consumed = true;
        pending.delete(state);
      }
    }
  }

  function beginSignIn() {
    prune();
    const state = base64url(randomBytes(32));
    const codeVerifier = base64url(randomBytes(32));
    const expiresAt = now() + ttlMs;
    pending.set(state, {
      codeVerifier,
      expiresAt,
      failures: 0,
      consumed: false,
      inFlightCodes: new Set(),
    });
    while (pending.size > maxPending) {
      const oldestKey = pending.keys().next().value;
      const oldest = pending.get(oldestKey);
      if (oldest) oldest.consumed = true;
      pending.delete(oldestKey);
    }
    return {
      state,
      codeChallenge: challengeForVerifier(codeVerifier),
      expiresAt,
    };
  }

  function clearPendingSignIn() {
    for (const attempt of pending.values()) {
      attempt.consumed = true;
    }
    pending.clear();
  }

  function hasPendingSignIn() {
    prune();
    return pending.size > 0;
  }

  function pendingCount() {
    prune();
    return pending.size;
  }

  function findAttempt(state) {
    prune();
    if (typeof state !== "string" || !STATE_PATTERN.test(state)) return null;
    let match = null;
    for (const [key, attempt] of pending) {
      if (timingSafeEqualString(state, key)) {
        match = { key, attempt };
      }
    }
    return match;
  }

  async function redeemCallback({ code, state, authUrl, fetch, onExchangeStart } = {}) {
    if (typeof code !== "string" || !CODE_PATTERN.test(code)) {
      return { ok: false, reason: "malformed_code" };
    }

    const found = findAttempt(state);
    if (!found || found.attempt.consumed) {
      return { ok: false, reason: "unknown_state" };
    }

    const { key, attempt } = found;
    if (attempt.inFlightCodes.has(code)) {
      return { ok: false, reason: "already_in_progress" };
    }
    if (attempt.inFlightCodes.size >= MAX_CONCURRENT_EXCHANGES_PER_ATTEMPT) {
      return { ok: false, reason: "too_many_attempts" };
    }

    attempt.inFlightCodes.add(code);
    if (typeof onExchangeStart === "function") {
      try {
        onExchangeStart();
      } catch {}
    }
    let res = null;
    let err = null;
    let token = null;
    try {
      const tokenUrl = getDesktopSignInTokenUrl(authUrl);
      res = await fetch(tokenUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code, code_verifier: attempt.codeVerifier }),
        signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
      });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (typeof data?.token === "string" && data.token) {
          token = data.token;
        }
      }
    } catch (caught) {
      err = caught;
    } finally {
      attempt.inFlightCodes.delete(code);
    }

    if (!token) {
      if (!attempt.consumed) {
        attempt.failures += 1;
        if (attempt.failures >= maxFailures) {
          attempt.consumed = true;
          pending.delete(key);
        }
      }
      return {
        ok: false,
        reason: "not_redeemed",
        status: res?.status ?? null,
        error: err?.message ?? null,
      };
    }

    if (attempt.consumed || attempt.expiresAt <= now()) {
      attempt.consumed = true;
      pending.delete(key);
      return { ok: false, reason: "already_consumed" };
    }

    attempt.consumed = true;
    pending.delete(key);
    return { ok: true, token };
  }

  return {
    beginSignIn,
    clearPendingSignIn,
    hasPendingSignIn,
    pendingCount,
    redeemCallback,
  };
}

async function resolveSessionReplacement({ currentToken, incomingToken, fetchSessionUser }) {
  if (!currentToken || currentToken === incomingToken) {
    return { action: "apply" };
  }

  const [currentSession, incomingSession] = await Promise.all([
    fetchSessionUser(currentToken),
    fetchSessionUser(incomingToken),
  ]);

  if (currentSession?.status === "invalid") {
    return { action: "apply" };
  }
  if (incomingSession?.status === "invalid") {
    return { action: "reject", reason: "invalid_incoming_token" };
  }
  if (
    currentSession?.status === "valid" &&
    incomingSession?.status === "valid" &&
    currentSession.user?.id &&
    currentSession.user.id === incomingSession.user?.id
  ) {
    return { action: "apply" };
  }

  return {
    action: "confirm",
    currentEmail: currentSession?.user?.email || null,
    incomingEmail: incomingSession?.user?.email || null,
  };
}

const defaultGate = createOAuthSignInGate();

module.exports = {
  PENDING_SIGN_IN_TTL_MS,
  MAX_PENDING_ATTEMPTS,
  MAX_EXCHANGE_FAILURES,
  EXCHANGE_TIMEOUT_MS,
  challengeForVerifier,
  validateCallbackDeepLink,
  isTrustedAuthBridgeOrigin,
  validateAuthBridgeRequest,
  createOAuthSignInGate,
  resolveSessionReplacement,
  ...defaultGate,
};
