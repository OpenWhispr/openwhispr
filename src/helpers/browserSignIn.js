const crypto = require("crypto");

// Browser sign-in (Google, Microsoft, Apple, SSO) ends with a
// <protocol>://auth/callback link, and a link is not private on its way here:
// on Linux and Windows it arrives as a command-line argument, which on Linux
// every account can read from /proc, and any web page can open one. So the link
// carries only a one-time code and the state of the sign-in it answers. This
// process keeps a PKCE verifier per sign-in it started (as oauthLoopbackFlow.js
// does for connectors); the sign-in URL carries the verifier's SHA-256, and the
// API releases the session token over HTTPS only for the verifier behind it.
//
// A link carrying a session token (bearer_token, or the older signed token) is
// never accepted: it would sign the app in to whatever account wrote the link.

const ATTEMPT_TTL_MS = 10 * 60 * 1000;
// Clicking a sign-in button again starts another attempt; the browser tab of an
// earlier one may still be the one the user finishes.
const MAX_PENDING_ATTEMPTS = 4;
const EXCHANGE_PATH = "/api/desktop-signin/token";
const EXCHANGE_TIMEOUT_MS = 15000;

const STATE_PATTERN = /^[A-Za-z0-9_-]{22,128}$/;
const CODE_PATTERN = /^[A-Za-z0-9_-]{16,256}$/;
const TOKEN_PARAMS = ["bearer_token", "token"];

function base64url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

function challengeForVerifier(codeVerifier) {
  return crypto.createHash("sha256").update(codeVerifier).digest("base64url");
}

// What a link asks for: a sign-in callback (code and state), a token handed
// over directly, or nothing this module handles.
function readSignInCallback(link) {
  let params;
  try {
    params = new URL(link).searchParams;
  } catch {
    return { kind: "none" };
  }
  if (params.has("code")) {
    return { kind: "code", code: params.get("code"), state: params.get("state") };
  }
  if (TOKEN_PARAMS.some((name) => params.has(name))) return { kind: "token" };
  return { kind: "none" };
}

function createBrowserSignIn({ now = Date.now, randomBytes = crypto.randomBytes } = {}) {
  // state -> { codeVerifier, expiresAt }, oldest first.
  const pending = new Map();

  function prune() {
    const time = now();
    for (const [state, attempt] of pending) {
      if (attempt.expiresAt <= time) pending.delete(state);
    }
  }

  // Starts a sign-in and returns what its URL carries. The verifier stays here.
  function begin() {
    prune();
    const state = base64url(randomBytes(32));
    const codeVerifier = base64url(randomBytes(32));
    pending.set(state, { codeVerifier, expiresAt: now() + ATTEMPT_TTL_MS });
    while (pending.size > MAX_PENDING_ATTEMPTS) {
      pending.delete(pending.keys().next().value);
    }
    return { state, codeChallenge: challengeForVerifier(codeVerifier) };
  }

  function take(state) {
    prune();
    if (typeof state !== "string" || !STATE_PATTERN.test(state)) return null;
    const attempt = pending.get(state);
    if (!attempt) return null;
    pending.delete(state);
    return attempt;
  }

  function restore(state, attempt) {
    if (attempt.expiresAt > now()) pending.set(state, attempt);
  }

  async function exchange({ code, codeVerifier, authUrl, fetch }) {
    const res = await fetch(`${authUrl}${EXCHANGE_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, code_verifier: codeVerifier }),
      signal: AbortSignal.timeout(EXCHANGE_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    return typeof data?.token === "string" && data.token ? data.token : null;
  }

  /**
   * Handles a callback link. Resolves `{ outcome: "signed-in", token }` only for
   * a code that answers a sign-in this process started and that the API
   * redeemed; otherwise `{ outcome, reason }` with no token:
   *  - "ignored": not a sign-in callback
   *  - "refused": a token in the link, or a state this process never issued
   *  - "failed": the API did not redeem the code (the sign-in stays pending)
   */
  async function handleCallback(link, { authUrl, fetch }) {
    const callback = readSignInCallback(link);
    if (callback.kind === "none") return { outcome: "ignored" };
    if (callback.kind === "token") return { outcome: "refused", reason: "token_in_link" };
    if (typeof callback.code !== "string" || !CODE_PATTERN.test(callback.code)) {
      return { outcome: "refused", reason: "malformed_code" };
    }

    // A state that matches nothing leaves every pending sign-in alone, so a
    // forged link can't cancel the one the user is finishing.
    const attempt = take(callback.state);
    if (!attempt) return { outcome: "refused", reason: "unknown_state" };

    let token = null;
    try {
      token = await exchange({
        code: callback.code,
        codeVerifier: attempt.codeVerifier,
        authUrl,
        fetch,
      });
    } catch {
      token = null;
    }
    if (!token) {
      // Someone who read the genuine link could send its state with a code of
      // their own first; keep the sign-in for the real one.
      restore(callback.state, attempt);
      return { outcome: "failed", reason: "not_redeemed" };
    }
    return { outcome: "signed-in", token };
  }

  return {
    begin,
    handleCallback,
    pendingCount: () => {
      prune();
      return pending.size;
    },
  };
}

const browserSignIn = createBrowserSignIn();

module.exports = {
  ATTEMPT_TTL_MS,
  EXCHANGE_PATH,
  MAX_PENDING_ATTEMPTS,
  challengeForVerifier,
  createBrowserSignIn,
  readSignInCallback,
  begin: () => browserSignIn.begin(),
  handleCallback: (link, options) => browserSignIn.handleCallback(link, options),
};
