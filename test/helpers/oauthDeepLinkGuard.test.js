const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {
  PENDING_SIGN_IN_TTL_MS,
  validateCallbackDeepLink,
  isTrustedAuthBridgeOrigin,
  validateAuthBridgeRequest,
  createOAuthSignInGate,
  resolveSessionReplacement,
} = require("../../src/helpers/oauthDeepLinkGuard");

test("validateCallbackDeepLink accepts auth/callback with tokens and rejects arbitrary paths", () => {
  assert.deepEqual(
    validateCallbackDeepLink(
      "openwhispr://auth/callback?bearer_token=raw-tok&token=signed-tok&desktop_state=st-1",
      "openwhispr"
    ),
    {
      kind: "callback",
      state: "st-1",
    }
  );

  assert.deepEqual(
    validateCallbackDeepLink("openwhispr://signin?bearer_token=attacker-tok", "openwhispr"),
    { kind: "rejected", reason: "invalid_path" }
  );

  assert.deepEqual(
    validateCallbackDeepLink("openwhispr://auth/other?token=attacker-tok", "openwhispr"),
    { kind: "rejected", reason: "invalid_path" }
  );

  assert.deepEqual(validateCallbackDeepLink("openwhispr://verified", "openwhispr"), {
    kind: "noop",
  });

  assert.deepEqual(
    validateCallbackDeepLink("openwhispr://auth/callback?gcal_connected=true", "openwhispr"),
    { kind: "noop" }
  );

  assert.deepEqual(
    validateCallbackDeepLink("openwhispr-dev://auth/callback?bearer_token=raw-tok", "openwhispr"),
    { kind: "ignored", reason: "wrong_protocol" }
  );
});

test("OAuth sign-in gate blocks unsolicited, expired, mismatched, and replayed callbacks", () => {
  let now = 10_000;
  let seq = 0;
  const gate = createOAuthSignInGate({
    ttlMs: PENDING_SIGN_IN_TTL_MS,
    now: () => now,
    randomState: () => `nonce-${++seq}`,
  });

  assert.deepEqual(gate.validateCallback({ state: "nonce-1" }), {
    ok: false,
    reason: "no_pending_signin",
  });

  const { state } = gate.beginSignIn();
  assert.equal(state, "nonce-1");
  assert.equal(gate.hasPendingSignIn(), true);

  // Wrong state is rejected without consuming the legitimate in-flight login.
  assert.deepEqual(gate.validateCallback({ state: "wrong-nonce" }), {
    ok: false,
    reason: "state_mismatch",
  });
  assert.equal(gate.hasPendingSignIn(), true);

  // Matching state succeeds and can only be consumed once.
  const ok = gate.validateCallback({ state: "nonce-1" });
  assert.deepEqual(ok, { ok: true, id: "nonce-1" });
  assert.equal(gate.consume(ok.id), true);
  assert.equal(gate.consume(ok.id), false);
  assert.deepEqual(gate.validateCallback({ state: "nonce-1" }), {
    ok: false,
    reason: "no_pending_signin",
  });

  // Legacy website callbacks without desktop_state work only while a sign-in is pending.
  gate.beginSignIn();
  const legacyOk = gate.validateCallback({ state: null });
  assert.deepEqual(legacyOk, { ok: true, id: "nonce-2" });
  assert.equal(gate.consume(legacyOk.id), true);

  // Expired pending sign-ins are rejected.
  gate.beginSignIn();
  now += PENDING_SIGN_IN_TTL_MS;
  assert.deepEqual(gate.validateCallback({ state: "nonce-3" }), {
    ok: false,
    reason: "expired",
  });
  assert.equal(gate.hasPendingSignIn(), false);

  // Explicit clear invalidates an abandoned OAuth attempt.
  gate.beginSignIn();
  gate.clearPendingSignIn();
  assert.equal(gate.hasPendingSignIn(), false);
});

test("resolveSessionReplacement protects existing live sessions from silent account takeover", async () => {
  const usersByToken = new Map([
    ["tok-a", { status: "valid", user: { id: "user-a", email: "alice@example.com" } }],
    ["tok-a-sso", { status: "valid", user: { id: "user-a", email: "alice@example.com" } }],
    ["tok-b", { status: "valid", user: { id: "user-b", email: "mallory@evil.example" } }],
    ["tok-expired", { status: "invalid" }],
    ["tok-offline", { status: "error" }],
  ]);
  const fetchSessionUser = async (token) => usersByToken.get(token) || { status: "invalid" };

  assert.deepEqual(
    await resolveSessionReplacement({
      currentToken: null,
      incomingToken: "tok-a",
      fetchSessionUser,
    }),
    { action: "apply" }
  );

  assert.deepEqual(
    await resolveSessionReplacement({
      currentToken: "tok-a",
      incomingToken: "tok-a-sso",
      fetchSessionUser,
    }),
    { action: "apply" }
  );

  assert.deepEqual(
    await resolveSessionReplacement({
      currentToken: "tok-expired",
      incomingToken: "tok-b",
      fetchSessionUser,
    }),
    { action: "apply" }
  );

  assert.deepEqual(
    await resolveSessionReplacement({
      currentToken: "tok-a",
      incomingToken: "tok-expired",
      fetchSessionUser,
    }),
    { action: "reject", reason: "invalid_incoming_token" }
  );

  assert.deepEqual(
    await resolveSessionReplacement({
      currentToken: "tok-a",
      incomingToken: "tok-b",
      fetchSessionUser,
    }),
    {
      action: "confirm",
      currentEmail: "alice@example.com",
      incomingEmail: "mallory@evil.example",
    }
  );

  assert.deepEqual(
    await resolveSessionReplacement({
      currentToken: "tok-offline",
      incomingToken: "tok-b",
      fetchSessionUser,
    }),
    {
      action: "confirm",
      currentEmail: null,
      incomingEmail: "mallory@evil.example",
    }
  );
});

test("auth bridge validation rejects untrusted origins and cross-site requests", () => {
  const authUrl = "https://auth.openwhispr.com";

  assert.equal(isTrustedAuthBridgeOrigin("https://openwhispr.com", authUrl), true);
  assert.equal(isTrustedAuthBridgeOrigin("https://auth.openwhispr.com", authUrl), true);
  assert.equal(isTrustedAuthBridgeOrigin("http://localhost:3000", authUrl), true);
  assert.equal(isTrustedAuthBridgeOrigin("http://127.0.0.1:5173", authUrl), true);
  assert.equal(isTrustedAuthBridgeOrigin("https://evil.example", authUrl), false);
  assert.equal(isTrustedAuthBridgeOrigin("https://openwhispr.com.evil.example", authUrl), false);
  assert.equal(isTrustedAuthBridgeOrigin("null", authUrl), false);

  assert.deepEqual(validateAuthBridgeRequest({ origin: "https://evil.example", authUrl }), {
    allowed: false,
    reason: "untrusted_origin",
    allowOrigin: null,
  });

  assert.deepEqual(validateAuthBridgeRequest({ secFetchSite: "cross-site", authUrl }), {
    allowed: false,
    reason: "cross_site",
    allowOrigin: null,
  });

  assert.deepEqual(
    validateAuthBridgeRequest({
      origin: "https://openwhispr.com",
      secFetchSite: "same-site",
      authUrl,
    }),
    { allowed: true, reason: null, allowOrigin: "https://openwhispr.com" }
  );
});

function loadMainOAuthFunctions({ authUrl, netFetch, tokenStore, windowManager, gate }) {
  const source = fs.readFileSync(path.join(__dirname, "../../main.js"), "utf8");
  const start = source.indexOf("async function applySessionTokenAndRefresh(token) {");
  const end = source.indexOf("\nasync function handleOAuthDeepLink(", start);
  assert.ok(start >= 0 && end > start, "main.js OAuth functions must be present");

  const authSessionUrl = require("../../src/helpers/authSessionUrl");
  const context = {
    resolveAuthUrl: () => authUrl,
    net: { fetch: netFetch },
    AbortSignal,
    isLiveWindow: (win) => Boolean(win && !win.isDestroyed?.()),
    windowManager,
    DevServerManager: {
      getAppUrl: () => "http://localhost:5173?panel=true",
      getAppFilePath: () => null,
    },
    APP_CHANNEL: "production",
    OAUTH_PROTOCOL: "openwhispr",
    debugLogger: null,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    require: (request) => {
      if (request === "./src/helpers/authSessionUrl") return authSessionUrl;
      if (request === "./src/helpers/tokenStore") return tokenStore;
      if (request === "./src/helpers/oauthDeepLinkGuard") {
        return { ...gate, resolveSessionReplacement };
      }
      return require(request);
    },
  };
  return vm.runInNewContext(
    `${source.slice(start, end)}\n({ applySessionTokenAndRefresh, fetchSessionUser, completeDesktopOAuthSignIn })`,
    context
  );
}

test("main.js fetchSessionUser uses getSessionUrl for path-prefixed auth servers", async () => {
  const requestedUrls = [];
  const { fetchSessionUser } = loadMainOAuthFunctions({
    authUrl: "https://auth.example.com/tenant/api/auth/",
    netFetch: async (url, init) => {
      requestedUrls.push({ url, auth: init.headers.Authorization });
      return Response.json({ user: { id: "user-1", email: "user@example.com" } });
    },
    tokenStore: { get: () => null, set: () => ({ success: true }) },
    windowManager: null,
    gate: createOAuthSignInGate(),
  });

  const result = await fetchSessionUser("tok-1");
  assert.deepEqual(structuredClone(result), {
    status: "valid",
    user: { id: "user-1", email: "user@example.com" },
  });
  assert.deepEqual(requestedUrls, [
    { url: "https://auth.example.com/tenant/api/auth/get-session", auth: "Bearer tok-1" },
  ]);
});

test("main.js completeDesktopOAuthSignIn refuses when tokenStore.set or window refresh fails", async () => {
  const gate = createOAuthSignInGate({ randomState: () => "state-1" });
  let setResult = { success: false };
  let loadedUrls = [];
  let shown = 0;
  const controlPanelWindow = {
    isDestroyed: () => false,
    loadURL: (url) => loadedUrls.push(url),
  };
  const windowManager = {
    controlPanelWindow,
    showControlPanel: () => {
      shown += 1;
    },
  };
  const { completeDesktopOAuthSignIn } = loadMainOAuthFunctions({
    authUrl: "https://auth.example.com",
    netFetch: async () => Response.json({ user: { id: "user-1", email: "user@example.com" } }),
    tokenStore: { get: () => null, set: () => setResult },
    windowManager,
    gate,
  });

  const { state: firstState } = gate.beginSignIn();
  assert.deepEqual(
    structuredClone(
      await completeDesktopOAuthSignIn({
        bearerToken: "tok-1",
        signedToken: null,
        state: firstState,
        source: "deep-link",
      })
    ),
    { accepted: false, reason: "token_store_failed" }
  );
  assert.deepEqual(loadedUrls, []);
  assert.equal(shown, 0);

  setResult = { success: true };
  windowManager.controlPanelWindow = null;
  const { state: secondState } = gate.beginSignIn();
  assert.deepEqual(
    structuredClone(
      await completeDesktopOAuthSignIn({
        bearerToken: "tok-2",
        signedToken: null,
        state: secondState,
        source: "deep-link",
      })
    ),
    { accepted: false, reason: "token_store_failed" }
  );

  windowManager.controlPanelWindow = controlPanelWindow;
  const { state: thirdState } = gate.beginSignIn();
  assert.deepEqual(
    structuredClone(
      await completeDesktopOAuthSignIn({
        bearerToken: "tok-3",
        signedToken: null,
        state: thirdState,
        source: "deep-link",
      })
    ),
    { accepted: true }
  );
  assert.deepEqual(loadedUrls, ["http://localhost:5173?panel=true"]);
  assert.equal(shown, 1);
});
