const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const {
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
} = require("../../src/helpers/oauthDeepLinkGuard");

const AUTH_URL = "https://auth.example.com";
const VALID_CODE = "one-time-code-0123456789abcdef";
const SESSION_TOKEN = "raw-session-token-xyz";

function createAuthService({ code = VALID_CODE, token = SESSION_TOKEN } = {}) {
  const service = { requests: [], codeChallenge: null, code };
  service.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    service.requests.push({
      url,
      method: init.method,
      headers: init.headers,
      credentials: init.credentials,
      redirect: init.redirect,
      body,
    });
    const redeemable =
      body.code === service.code &&
      challengeForVerifier(body.code_verifier) === service.codeChallenge;
    if (redeemable) service.code = null;
    return redeemable
      ? { ok: true, status: 200, json: async () => ({ token }) }
      : { ok: false, status: 400, json: async () => ({ code: "invalid_grant" }) };
  };
  return service;
}

test("validateCallbackDeepLink enforces protocol, path, code shape, and rejects tokens in links", () => {
  const state = crypto.randomBytes(32).toString("base64url");

  assert.deepEqual(
    validateCallbackDeepLink(
      `openwhispr://auth/callback?code=${VALID_CODE}&state=${state}`,
      "openwhispr"
    ),
    { kind: "callback", code: VALID_CODE, state }
  );
  assert.deepEqual(
    validateCallbackDeepLink(
      `openwhispr://auth/callback/?code=${VALID_CODE}&state=${state}`,
      "openwhispr"
    ),
    { kind: "callback", code: VALID_CODE, state }
  );

  // Never accept bearer_token or token, even alongside a valid code.
  for (const link of [
    "openwhispr://auth/callback?bearer_token=raw-tok",
    "openwhispr://auth/callback?token=signed-tok",
    `openwhispr://auth/callback?code=${VALID_CODE}&state=${state}&bearer_token=raw-tok`,
    `openwhispr://auth/callback?code=${VALID_CODE}&state=${state}&token=signed-tok`,
    "openwhispr://auth/callback?bearer_token=",
  ]) {
    assert.deepEqual(validateCallbackDeepLink(link, "openwhispr"), {
      kind: "rejected",
      reason: "token_in_link",
    });
  }

  // Malformed codes on callback path are rejected.
  for (const badCode of ["", "short", "bad code with spaces!", "a".repeat(257)]) {
    assert.deepEqual(
      validateCallbackDeepLink(
        `openwhispr://auth/callback?code=${encodeURIComponent(badCode)}&state=${state}`,
        "openwhispr"
      ),
      { kind: "rejected", reason: "malformed_code" }
    );
  }

  // Arbitrary paths with credentials or codes are rejected.
  for (const link of [
    "openwhispr://signin?bearer_token=attacker-tok",
    "openwhispr://auth/other?token=attacker-tok",
    `openwhispr://auth/other?code=${VALID_CODE}&state=${state}`,
  ]) {
    assert.deepEqual(validateCallbackDeepLink(link, "openwhispr"), {
      kind: "rejected",
      reason: "invalid_path",
    });
  }

  // Non-auth links and calendar returns remain noops so the app still focuses.
  assert.deepEqual(validateCallbackDeepLink("openwhispr://verified", "openwhispr"), {
    kind: "noop",
  });
  assert.deepEqual(
    validateCallbackDeepLink("openwhispr://auth/callback?gcal_connected=true", "openwhispr"),
    { kind: "noop" }
  );

  // Wrong protocol is ignored; unparseable URL is rejected.
  assert.deepEqual(
    validateCallbackDeepLink(
      `openwhispr-dev://auth/callback?code=${VALID_CODE}&state=${state}`,
      "openwhispr"
    ),
    { kind: "ignored", reason: "wrong_protocol" }
  );
  assert.deepEqual(validateCallbackDeepLink("not a valid url", "openwhispr"), {
    kind: "rejected",
    reason: "invalid_url",
  });
});

test("PKCE sign-in gate issues S256 challenge, redeems once, normalizes authUrl, and enforces TTL and capacity", async () => {
  assert.equal(PENDING_SIGN_IN_TTL_MS, 15 * 60 * 1000);
  assert.equal(MAX_PENDING_ATTEMPTS, 5);
  assert.equal(MAX_EXCHANGE_FAILURES, 6);
  assert.equal(EXCHANGE_TIMEOUT_MS, 15000);

  let now = 1_000_000;
  const gate = createOAuthSignInGate({ now: () => now });
  const service = createAuthService();

  const attempt = gate.beginSignIn();
  assert.deepEqual(Object.keys(attempt).sort(), ["codeChallenge", "expiresAt", "state"]);
  assert.match(attempt.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(attempt.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(attempt.expiresAt, now + PENDING_SIGN_IN_TTL_MS);
  assert.equal(gate.hasPendingSignIn(), true);
  assert.equal(gate.pendingCount(), 1);
  service.codeChallenge = attempt.codeChallenge;

  let exchangeStarts = 0;
  // Unknown state and malformed code do not trigger fetch or onExchangeStart.
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: crypto.randomBytes(32).toString("base64url"),
      authUrl: AUTH_URL,
      fetch: service.fetch,
      onExchangeStart: () => {
        exchangeStarts += 1;
      },
    }),
    { ok: false, reason: "unknown_state" }
  );
  assert.deepEqual(
    await gate.redeemCallback({
      code: "too-short",
      state: attempt.state,
      authUrl: AUTH_URL,
      fetch: service.fetch,
      onExchangeStart: () => {
        exchangeStarts += 1;
      },
    }),
    { ok: false, reason: "malformed_code" }
  );
  assert.equal(exchangeStarts, 0);
  assert.equal(service.requests.length, 0);

  // Genuine callback redeems with prefixed authUrl normalized and query/hash stripped.
  const redeemed = await gate.redeemCallback({
    code: VALID_CODE,
    state: attempt.state,
    authUrl: "https://auth.example.com/tenant/api/auth/?ignored=1#frag",
    fetch: service.fetch,
    onExchangeStart: () => {
      exchangeStarts += 1;
    },
  });
  assert.deepEqual(redeemed, { ok: true, token: SESSION_TOKEN });
  assert.equal(exchangeStarts, 1);
  assert.equal(service.requests.length, 1);
  assert.equal(service.requests[0].url, "https://auth.example.com/tenant/api/desktop-signin/token");
  assert.equal(service.requests[0].method, "POST");
  assert.equal(challengeForVerifier(service.requests[0].body.code_verifier), attempt.codeChallenge);
  assert.equal(gate.pendingCount(), 0);

  // Replay fails without contacting the server.
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: attempt.state,
      authUrl: AUTH_URL,
      fetch: service.fetch,
    }),
    { ok: false, reason: "unknown_state" }
  );
  assert.equal(service.requests.length, 1);

  // TTL expiration (15 min).
  const expiring = gate.beginSignIn();
  now += PENDING_SIGN_IN_TTL_MS;
  assert.equal(gate.hasPendingSignIn(), false);
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: expiring.state,
      authUrl: AUTH_URL,
      fetch: service.fetch,
    }),
    { ok: false, reason: "unknown_state" }
  );

  // Capacity cap: keeps only the 5 newest attempts and evicts oldest first.
  const attempts = [];
  for (let i = 0; i < MAX_PENDING_ATTEMPTS + 2; i += 1) {
    attempts.push(gate.beginSignIn());
  }
  assert.equal(gate.pendingCount(), MAX_PENDING_ATTEMPTS);
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: attempts[0].state,
      authUrl: AUTH_URL,
      fetch: service.fetch,
    }),
    { ok: false, reason: "unknown_state" }
  );
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: attempts[1].state,
      authUrl: AUTH_URL,
      fetch: service.fetch,
    }),
    { ok: false, reason: "unknown_state" }
  );
  // Oldest surviving attempt (index 2) is still redeemable.
  const surviving = createAuthService();
  surviving.codeChallenge = attempts[2].codeChallenge;
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: attempts[2].state,
      authUrl: AUTH_URL,
      fetch: surviving.fetch,
    }),
    { ok: true, token: SESSION_TOKEN }
  );
});

test("PKCE gate prevents concurrent bad-code DoS, deduplicates in-flight codes, and caps failures", async () => {
  const gate = createOAuthSignInGate();
  const attempt = gate.beginSignIn();

  let releaseBadFetch;
  const badFetchPending = new Promise((resolve) => {
    releaseBadFetch = resolve;
  });

  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.code === "bad-code-in-flight-0123456789") {
      await badFetchPending;
      return { ok: false, status: 400, json: async () => ({ code: "invalid_grant" }) };
    }
    if (
      body.code === VALID_CODE &&
      challengeForVerifier(body.code_verifier) === attempt.codeChallenge
    ) {
      return { ok: true, status: 200, json: async () => ({ token: SESSION_TOKEN }) };
    }
    return { ok: false, status: 400, json: async () => ({ code: "invalid_grant" }) };
  };

  // Start a slow attacker probe with the genuine state and a bad code.
  const badPromise = gate.redeemCallback({
    code: "bad-code-in-flight-0123456789",
    state: attempt.state,
    authUrl: AUTH_URL,
    fetch: fetchImpl,
  });

  // Duplicate delivery of the exact same in-flight code is deduplicated without starting another fetch.
  let duplicateStarted = false;
  assert.deepEqual(
    await gate.redeemCallback({
      code: "bad-code-in-flight-0123456789",
      state: attempt.state,
      authUrl: AUTH_URL,
      fetch: fetchImpl,
      onExchangeStart: () => {
        duplicateStarted = true;
      },
    }),
    { ok: false, reason: "already_in_progress" }
  );
  assert.equal(duplicateStarted, false);

  // While the bad probe is still in flight, the genuine code arrives and succeeds (no DoS window).
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: attempt.state,
      authUrl: AUTH_URL,
      fetch: fetchImpl,
    }),
    { ok: true, token: SESSION_TOKEN }
  );

  // When the slow bad probe finishes later, it reports not_redeemed and leaves state clean.
  releaseBadFetch();
  assert.deepEqual(await badPromise, {
    ok: false,
    reason: "not_redeemed",
    status: 400,
    error: null,
  });
  assert.equal(gate.pendingCount(), 0);

  // Concurrent cap: at most 4 in-flight codes per attempt.
  const cappedAttempt = gate.beginSignIn();
  const resolvers = [];
  const holdFetch = () =>
    new Promise((resolve) => {
      resolvers.push(() => resolve({ ok: false, status: 400, json: async () => ({}) }));
    });
  const inFlight = [1, 2, 3, 4].map((i) =>
    gate.redeemCallback({
      code: `concurrent-code-00000000000000${i}`,
      state: cappedAttempt.state,
      authUrl: AUTH_URL,
      fetch: holdFetch,
    })
  );
  assert.deepEqual(
    await gate.redeemCallback({
      code: "concurrent-code-000000000000005",
      state: cappedAttempt.state,
      authUrl: AUTH_URL,
      fetch: holdFetch,
    }),
    { ok: false, reason: "too_many_attempts" }
  );
  for (const resolve of resolvers) resolve();
  await Promise.all(inFlight);

  // Failure cap: after MAX_EXCHANGE_FAILURES (6) failures, attempt is evicted.
  const bruteAttempt = gate.beginSignIn();
  let calls = 0;
  for (let i = 0; i < MAX_EXCHANGE_FAILURES; i += 1) {
    const res = await gate.redeemCallback({
      code: `wrong-code-attempt-${String(i).padStart(10, "0")}`,
      state: bruteAttempt.state,
      authUrl: AUTH_URL,
      fetch: async () => {
        calls += 1;
        return { ok: false, status: 400, json: async () => ({}) };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.reason, "not_redeemed");
  }
  assert.equal(calls, MAX_EXCHANGE_FAILURES);
  assert.deepEqual(
    await gate.redeemCallback({
      code: VALID_CODE,
      state: bruteAttempt.state,
      authUrl: AUTH_URL,
      fetch: async () => {
        calls += 1;
        return { ok: true, status: 200, json: async () => ({ token: SESSION_TOKEN }) };
      },
    }),
    { ok: false, reason: "unknown_state" }
  );
  assert.equal(calls, MAX_EXCHANGE_FAILURES);
});

test("clearPendingSignIn invalidates in-flight exchange attempts", async () => {
  const gate = createOAuthSignInGate();
  const attempt = gate.beginSignIn();
  let resolveFetch;
  const fetchPromise = new Promise((resolve) => {
    resolveFetch = resolve;
  });

  const redeemPromise = gate.redeemCallback({
    code: VALID_CODE,
    state: attempt.state,
    authUrl: AUTH_URL,
    fetch: () => fetchPromise,
  });

  gate.clearPendingSignIn();
  assert.equal(gate.pendingCount(), 0);

  resolveFetch({ ok: true, status: 200, json: async () => ({ token: SESSION_TOKEN }) });
  assert.deepEqual(await redeemPromise, { ok: false, reason: "already_consumed" });
});

test("PKCE gate isolates throwing onExchangeStart and rejects attempts that expire in flight", async () => {
  let now = 5_000_000;
  const gate = createOAuthSignInGate({ now: () => now });
  const service = createAuthService();

  // Throwing onExchangeStart must not abort a valid exchange or count as a failure.
  const attempt1 = gate.beginSignIn();
  service.codeChallenge = attempt1.codeChallenge;
  const ok = await gate.redeemCallback({
    code: VALID_CODE,
    state: attempt1.state,
    authUrl: AUTH_URL,
    fetch: service.fetch,
    onExchangeStart: () => {
      throw new Error("renderer window gone");
    },
  });
  assert.deepEqual(ok, { ok: true, token: SESSION_TOKEN });

  // An attempt that expires while fetch is in flight is rejected deterministically.
  const attempt2 = gate.beginSignIn();
  let resolveFetch;
  const slowFetch = new Promise((resolve) => {
    resolveFetch = resolve;
  });
  const redeemPromise = gate.redeemCallback({
    code: VALID_CODE,
    state: attempt2.state,
    authUrl: AUTH_URL,
    fetch: () => slowFetch,
  });
  now += PENDING_SIGN_IN_TTL_MS + 1;
  resolveFetch({ ok: true, status: 200, json: async () => ({ token: SESSION_TOKEN }) });
  assert.deepEqual(await redeemPromise, { ok: false, reason: "already_consumed" });
  assert.equal(gate.pendingCount(), 0);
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

function loadMainOAuthHarness({
  authUrl = AUTH_URL,
  netFetch,
  tokenStore,
  windowManager,
  gate,
  policy = null,
  dialogResponse = 1,
  appChannel = "development",
} = {}) {
  const source = fs.readFileSync(path.join(__dirname, "../../main.js"), "utf8");
  const start = source.indexOf("async function applySessionTokenAndRefresh(token) {");
  const end = source.indexOf("\n// Startup restores the saved activation mode", start);
  assert.ok(start >= 0 && end > start, "main.js OAuth functions must be present");

  let bridgeRequestHandler = null;
  const authSessionUrl = require("../../src/helpers/authSessionUrl");
  const context = {
    Buffer,
    URL,
    AbortSignal,
    resolveAuthUrl: () => authUrl,
    net: { fetch: netFetch },
    isLiveWindow: (win) => Boolean(win && !win.isDestroyed?.()),
    windowManager,
    ipcHandlers: {
      effectivePolicyManager: {
        getCurrent: () => policy,
      },
    },
    DevServerManager: {
      getAppUrl: () => "http://localhost:5173?panel=true",
      getAppFilePath: () => null,
    },
    APP_CHANNEL: appChannel,
    OAUTH_PROTOCOL: "openwhispr",
    AUTH_BRIDGE_HOST: "127.0.0.1",
    AUTH_BRIDGE_PORT: 45891,
    AUTH_BRIDGE_PATH: "/auth/callback",
    authBridgeServer: null,
    http: {
      createServer: (handler) => {
        bridgeRequestHandler = handler;
        return {
          on() {},
          listen(_port, _host, cb) {
            cb?.();
          },
        };
      },
    },
    debugLogger: null,
    dialog: { showMessageBox: async () => ({ response: dialogResponse }) },
    require: (request) => {
      if (request === "./src/helpers/authSessionUrl") return authSessionUrl;
      if (request === "./src/helpers/tokenStore") return tokenStore;
      if (request === "./src/helpers/oauthDeepLinkGuard") {
        return {
          ...gate,
          validateCallbackDeepLink,
          validateAuthBridgeRequest,
          resolveSessionReplacement,
        };
      }
      return require(request);
    },
  };
  const exported = vm.runInNewContext(
    `${source.slice(start, end)}\n({ applySessionTokenAndRefresh, fetchSessionUser, completeDesktopOAuthSignIn, handleOAuthDeepLink, parseJsonBody, startAuthBridgeServer })`,
    context
  );
  return {
    ...exported,
    getBridgeHandler: () => {
      exported.startAuthBridgeServer();
      assert.ok(bridgeRequestHandler, "startAuthBridgeServer must register a request handler");
      return bridgeRequestHandler;
    },
  };
}

async function invokeBridge(
  handler,
  { method = "GET", url = "/auth/callback", headers = {}, body } = {}
) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.destroy = () => {};

  const responseHeaders = {};
  let statusCode = null;
  let responseBody = "";
  const res = {
    setHeader(name, value) {
      responseHeaders[name.toLowerCase()] = value;
    },
    writeHead(status, extraHeaders = {}) {
      statusCode = status;
      for (const [k, v] of Object.entries(extraHeaders)) {
        responseHeaders[k.toLowerCase()] = v;
      }
    },
    end(chunk = "") {
      responseBody += chunk;
    },
  };

  const promise = handler(req, res);
  if (body !== undefined) {
    req.emit("data", typeof body === "string" ? body : JSON.stringify(body));
  }
  req.emit("end");
  await promise;
  return { statusCode, headers: responseHeaders, body: responseBody };
}

test("main.js fetchSessionUser uses getSessionUrl with credentials omit", async () => {
  const requested = [];
  const { fetchSessionUser } = loadMainOAuthHarness({
    authUrl: "https://auth.example.com/tenant/api/auth/",
    netFetch: async (url, init) => {
      requested.push({ url, auth: init.headers.Authorization, credentials: init.credentials });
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
  assert.deepEqual(requested, [
    {
      url: "https://auth.example.com/tenant/api/auth/get-session",
      auth: "Bearer tok-1",
      credentials: "omit",
    },
  ]);
});

test("main.js deep-link and completeDesktopOAuthSignIn enforce PKCE, policy, status events, and tokenStore errors", async () => {
  const gate = createOAuthSignInGate();
  const service = createAuthService();
  const statuses = [];
  let loadedUrls = [];
  let shown = 0;
  let setResult = { success: false };
  let currentToken = null;

  const controlPanelWindow = {
    isDestroyed: () => false,
    loadURL: (url) => loadedUrls.push(url),
    webContents: {
      send: (channel, payload) => {
        if (channel === "auth-browser-sign-in-status") statuses.push(structuredClone(payload));
      },
    },
  };
  const windowManager = {
    controlPanelWindow,
    showControlPanel: () => {
      shown += 1;
    },
  };

  const harness = loadMainOAuthHarness({
    authUrl: AUTH_URL,
    netFetch: async (url, init) => {
      if (url.endsWith("/api/desktop-signin/token")) {
        return service.fetch(url, init);
      }
      if (init.headers?.Authorization === "Bearer existing-tok") {
        return Response.json({ user: { id: "user-a", email: "alice@example.com" } });
      }
      return Response.json({ user: { id: "user-b", email: "bob@example.com" } });
    },
    tokenStore: {
      get: () => currentToken,
      set: () => setResult,
    },
    windowManager,
    gate,
    dialogResponse: 0,
  });

  // Noop calendar callback focuses window without touching auth.
  await harness.handleOAuthDeepLink("openwhispr://auth/callback?gcal_connected=true");
  assert.equal(shown, 1);
  assert.deepEqual(statuses, []);

  // Token in link is rejected and emits failed status.
  await harness.handleOAuthDeepLink("openwhispr://auth/callback?bearer_token=attacker-session");
  assert.deepEqual(statuses.pop(), { status: "failed", reason: "token_in_link" });

  // Malformed code is rejected and emits failed status.
  await harness.handleOAuthDeepLink("openwhispr://auth/callback?code=short");
  assert.deepEqual(statuses.pop(), { status: "failed", reason: "malformed_code" });

  // Unsolicited callback with unknown state emits failed without ever emitting exchanging.
  await harness.handleOAuthDeepLink(
    `openwhispr://auth/callback?code=${VALID_CODE}&state=${crypto.randomBytes(32).toString("base64url")}`
  );
  assert.deepEqual(statuses, [{ status: "failed", reason: "unknown_state" }]);
  statuses.length = 0;

  // tokenStore.set failure returns token_store_failed and emits failed.
  const attempt1 = gate.beginSignIn();
  service.codeChallenge = attempt1.codeChallenge;
  service.code = VALID_CODE;
  assert.deepEqual(
    structuredClone(
      await harness.completeDesktopOAuthSignIn({
        code: VALID_CODE,
        state: attempt1.state,
        source: "deep-link",
      })
    ),
    { accepted: false, reason: "token_store_failed" }
  );
  assert.deepEqual(statuses, [
    { status: "exchanging" },
    { status: "failed", reason: "token_store_failed" },
  ]);
  assert.equal(service.requests[0].credentials, "omit");
  assert.equal(service.requests[0].redirect, "error");
  assert.deepEqual(loadedUrls, []);
  statuses.length = 0;

  // Declining account switch emits cancelled and does not store token.
  setResult = { success: true };
  currentToken = "existing-tok";
  const attempt2 = gate.beginSignIn();
  service.codeChallenge = attempt2.codeChallenge;
  service.code = VALID_CODE;
  assert.deepEqual(
    structuredClone(
      await harness.completeDesktopOAuthSignIn({
        code: VALID_CODE,
        state: attempt2.state,
        source: "deep-link",
      })
    ),
    { accepted: false, reason: "user_cancelled" }
  );
  assert.deepEqual(statuses, [{ status: "exchanging" }, { status: "cancelled" }]);
  statuses.length = 0;

  // Valid exchange with no existing token succeeds and reloads control panel.
  currentToken = null;
  const attempt3 = gate.beginSignIn();
  service.codeChallenge = attempt3.codeChallenge;
  service.code = VALID_CODE;
  await harness.handleOAuthDeepLink(
    `openwhispr://auth/callback?code=${VALID_CODE}&state=${attempt3.state}`
  );
  assert.deepEqual(statuses, [{ status: "exchanging" }]);
  assert.deepEqual(loadedUrls, ["http://localhost:5173?panel=true"]);
  assert.equal(shown, 2);

  // Device policy localOnly blocks callback before contacting server.
  const blockedStatuses = [];
  const blockedHarness = loadMainOAuthHarness({
    authUrl: AUTH_URL,
    netFetch: async () => {
      throw new Error("should not fetch");
    },
    tokenStore: { get: () => null, set: () => ({ success: true }) },
    windowManager: {
      controlPanelWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (_ch, payload) => blockedStatuses.push(structuredClone(payload)),
        },
      },
      showControlPanel() {},
    },
    gate: createOAuthSignInGate(),
    policy: { localOnly: true },
  });
  assert.deepEqual(
    structuredClone(
      await blockedHarness.completeDesktopOAuthSignIn({
        code: VALID_CODE,
        state: crypto.randomBytes(32).toString("base64url"),
        source: "deep-link",
      })
    ),
    { accepted: false, reason: "policy_blocked" }
  );
  assert.deepEqual(blockedStatuses, [{ status: "failed", reason: "policy_blocked" }]);

  // Unexpected throw after onExchangeStart emits failed so the renderer never wedges.
  const throwGate = createOAuthSignInGate();
  const throwService = createAuthService();
  const throwAttempt = throwGate.beginSignIn();
  throwService.codeChallenge = throwAttempt.codeChallenge;
  const throwStatuses = [];
  const throwHarness = loadMainOAuthHarness({
    authUrl: AUTH_URL,
    netFetch: throwService.fetch,
    tokenStore: {
      get: () => {
        throw new Error("keychain unavailable");
      },
      set: () => ({ success: true }),
    },
    windowManager: {
      controlPanelWindow: {
        isDestroyed: () => false,
        webContents: {
          send: (_ch, payload) => throwStatuses.push(structuredClone(payload)),
        },
      },
      showControlPanel() {},
    },
    gate: throwGate,
  });
  assert.deepEqual(
    structuredClone(
      await throwHarness.completeDesktopOAuthSignIn({
        code: VALID_CODE,
        state: throwAttempt.state,
        source: "deep-link",
      })
    ),
    { accepted: false, reason: "unexpected_error" }
  );
  assert.deepEqual(throwStatuses, [
    { status: "exchanging" },
    { status: "failed", reason: "unexpected_error" },
  ]);
});

test("main.js startAuthBridgeServer enforces method, path, token rejection, body merge, and error handling", async () => {
  const gate = createOAuthSignInGate();
  const service = createAuthService();
  let throwOnFetch = false;

  const harness = loadMainOAuthHarness({
    authUrl: AUTH_URL,
    netFetch: async (url, init) => {
      if (throwOnFetch) throw new Error("boom");
      return service.fetch(url, init);
    },
    tokenStore: { get: () => null, set: () => ({ success: true }) },
    windowManager: {
      controlPanelWindow: {
        isDestroyed: () => false,
        loadURL() {},
        webContents: { send() {} },
      },
      showControlPanel() {},
    },
    gate,
  });

  const handler = harness.getBridgeHandler();
  const trustedHeaders = { origin: "https://openwhispr.com", "sec-fetch-site": "same-site" };

  // Wrong path -> 404.
  assert.equal(
    (await invokeBridge(handler, { url: "/other", headers: trustedHeaders })).statusCode,
    404
  );

  // Malformed request URL -> 400.
  assert.equal(
    (await invokeBridge(handler, { url: "http://[::1", headers: trustedHeaders })).statusCode,
    400
  );

  // Unsupported method -> 405.
  assert.equal(
    (await invokeBridge(handler, { method: "PUT", headers: trustedHeaders })).statusCode,
    405
  );

  // Token in query or POST body (even alongside code) -> 400.
  const attemptForToken = gate.beginSignIn();
  assert.equal(
    (
      await invokeBridge(handler, {
        method: "GET",
        url: `/auth/callback?code=${VALID_CODE}&state=${attemptForToken.state}&bearer_token=evil`,
        headers: trustedHeaders,
      })
    ).statusCode,
    400
  );
  assert.equal(
    (
      await invokeBridge(handler, {
        method: "POST",
        url: "/auth/callback",
        headers: trustedHeaders,
        body: { code: VALID_CODE, state: attemptForToken.state, token: "evil" },
      })
    ).statusCode,
    400
  );

  // Unknown state -> 403.
  assert.equal(
    (
      await invokeBridge(handler, {
        method: "POST",
        url: "/auth/callback",
        headers: trustedHeaders,
        body: { code: VALID_CODE, state: crypto.randomBytes(32).toString("base64url") },
      })
    ).statusCode,
    403
  );

  // POST with empty string fields does not clobber valid query params and returns 200 HTML.
  const postAttempt = gate.beginSignIn();
  service.codeChallenge = postAttempt.codeChallenge;
  service.code = VALID_CODE;
  const postOk = await invokeBridge(handler, {
    method: "POST",
    url: `/auth/callback?code=${VALID_CODE}&state=${postAttempt.state}`,
    headers: trustedHeaders,
    body: { code: "", state: "" },
  });
  assert.equal(postOk.statusCode, 200);
  assert.match(postOk.body, /OpenWhispr sign-in complete/);

  // GET with valid code and state returns 200 HTML.
  const getAttempt = gate.beginSignIn();
  service.codeChallenge = getAttempt.codeChallenge;
  service.code = VALID_CODE;
  const getOk = await invokeBridge(handler, {
    method: "GET",
    url: `/auth/callback?code=${VALID_CODE}&state=${getAttempt.state}`,
    headers: trustedHeaders,
  });
  assert.equal(getOk.statusCode, 200);

  // Unexpected throw inside fetch is handled cleanly and returns 403.
  const failAttempt = gate.beginSignIn();
  throwOnFetch = true;
  const failed = await invokeBridge(handler, {
    method: "POST",
    url: "/auth/callback",
    headers: trustedHeaders,
    body: { code: VALID_CODE, state: failAttempt.state },
  });
  assert.equal(failed.statusCode, 403);
});

test("main.js parseJsonBody decodes split UTF-8, counts UTF-8 bytes, and prevents double-settling", async () => {
  const { parseJsonBody } = loadMainOAuthHarness({
    authUrl: AUTH_URL,
    netFetch: async () => Response.json({}),
    tokenStore: { get: () => null, set: () => ({ success: true }) },
    windowManager: null,
    gate: createOAuthSignInGate(),
  });

  const sendChunks = (chunks, { trailingError, closePrematurely = false } = {}) => {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroyCount = 0;
    req.complete = !closePrematurely;
    req.destroy = () => {
      req.destroyed = true;
      req.destroyCount += 1;
    };
    const promise = parseJsonBody(req);
    queueMicrotask(() => {
      for (const chunk of chunks) req.emit("data", chunk);
      if (trailingError) req.emit("error", trailingError);
      if (closePrematurely) {
        req.emit("close");
      } else {
        req.emit("end");
      }
    });
    return { req, promise };
  };

  // Empty body -> {}
  assert.deepEqual(structuredClone(await sendChunks([]).promise), {});

  // Split 3-byte Japanese and 4-byte emoji across chunks
  const expected = { note: "日本語のテスト 🎙️" };
  const payload = Buffer.from(JSON.stringify(expected), "utf8");
  const japaneseStart = payload.indexOf(Buffer.from("日", "utf8"));
  const emojiStart = payload.indexOf(Buffer.from("🎙", "utf8"));
  assert.deepEqual(
    structuredClone(
      await sendChunks([
        payload.subarray(0, japaneseStart + 1),
        payload.subarray(japaneseStart + 1, emojiStart + 2),
        payload.subarray(emojiStart + 2),
      ]).promise
    ),
    expected
  );

  // Exceeds 32 KB in UTF-8 bytes even though UTF-16 length is under 32 KB, and ignores subsequent chunks/errors
  const oversized = JSON.stringify({ text: "😀".repeat(10_000) });
  assert.ok(oversized.length < 32 * 1024);
  assert.ok(Buffer.byteLength(oversized, "utf8") > 32 * 1024);
  const { req: oversizedReq, promise: oversizedPromise } = sendChunks([oversized, "extra"], {
    trailingError: new Error("late socket error"),
  });
  await assert.rejects(() => oversizedPromise, /^Error: Request body too large$/);
  assert.equal(oversizedReq.destroyed, true);
  assert.equal(oversizedReq.destroyCount, 1);

  // Exact 32 KB UTF-8 byte boundary succeeds
  const wrapperBytes = Buffer.byteLength('{"text":""}');
  const exact = JSON.stringify({ text: "a".repeat(32 * 1024 - wrapperBytes) });
  assert.equal(Buffer.byteLength(exact, "utf8"), 32 * 1024);
  assert.deepEqual(structuredClone(await sendChunks([exact]).promise), JSON.parse(exact));

  // Invalid JSON rejects
  await assert.rejects(() => sendChunks([Buffer.from("{bad")]).promise, /Invalid JSON payload/);

  // Stream error and premature close without end/error both reject cleanly
  await assert.rejects(
    () => sendChunks([], { trailingError: new Error("socket reset") }).promise,
    /socket reset/
  );
  await assert.rejects(
    () => sendChunks([Buffer.from('{"partial":')], { closePrematurely: true }).promise,
    /Request aborted/
  );
});
