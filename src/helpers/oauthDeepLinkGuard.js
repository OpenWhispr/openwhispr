const crypto = require("crypto");

const PENDING_SIGN_IN_TTL_MS = 10 * 60 * 1000;
const TRUSTED_WEB_ORIGINS = new Set(["https://openwhispr.com", "https://www.openwhispr.com"]);

function defaultRandomState() {
  return crypto.randomBytes(16).toString("base64url");
}

function timingSafeEqualString(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseOAuthCallbackDeepLink(deepLinkUrl, protocol = "openwhispr") {
  try {
    const parsed = new URL(deepLinkUrl);
    if (parsed.protocol !== `${protocol}:`) {
      return { kind: "ignored", reason: "wrong_protocol" };
    }

    const bearerToken = parsed.searchParams.get("bearer_token") || null;
    const signedToken = parsed.searchParams.get("token") || null;
    const state =
      parsed.searchParams.get("desktop_state") || parsed.searchParams.get("state") || null;

    if (!bearerToken && !signedToken) {
      return { kind: "noop" };
    }

    const isCallbackPath =
      parsed.hostname === "auth" &&
      (parsed.pathname === "/callback" || parsed.pathname === "/callback/");
    if (!isCallbackPath) {
      return { kind: "rejected", reason: "invalid_path" };
    }

    return { kind: "callback", bearerToken, signedToken, state };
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
  now = () => Date.now(),
  randomState = defaultRandomState,
} = {}) {
  let pending = null;

  function beginSignIn() {
    const startedAt = now();
    pending = {
      state: randomState(),
      startedAt,
      expiresAt: startedAt + ttlMs,
    };
    return { state: pending.state, expiresAt: pending.expiresAt };
  }

  function clearPendingSignIn() {
    pending = null;
  }

  function hasPendingSignIn() {
    if (!pending) return false;
    if (now() >= pending.expiresAt) {
      pending = null;
      return false;
    }
    return true;
  }

  function validateCallback({ state } = {}) {
    if (!pending) {
      return { ok: false, reason: "no_pending_signin" };
    }
    if (now() >= pending.expiresAt) {
      pending = null;
      return { ok: false, reason: "expired" };
    }
    if (state) {
      if (!timingSafeEqualString(state, pending.state)) {
        return { ok: false, reason: "state_mismatch" };
      }
    }
    return { ok: true, id: pending.state };
  }

  function consume(id) {
    if (!pending) return false;
    if (now() >= pending.expiresAt) {
      pending = null;
      return false;
    }
    if (id && !timingSafeEqualString(id, pending.state)) {
      return false;
    }
    pending = null;
    return true;
  }

  return {
    beginSignIn,
    clearPendingSignIn,
    hasPendingSignIn,
    validateCallback,
    consume,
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
  parseOAuthCallbackDeepLink,
  isTrustedAuthBridgeOrigin,
  validateAuthBridgeRequest,
  createOAuthSignInGate,
  resolveSessionReplacement,
  ...defaultGate,
};
