const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const {
  ATTEMPT_TTL_MS,
  EXCHANGE_PATH,
  MAX_PENDING_ATTEMPTS,
  challengeForVerifier,
  createBrowserSignIn,
  readSignInCallback,
} = require("../../src/helpers/browserSignIn");

const AUTH_URL = "https://auth.example.test";
const CODE = "one-time-code-abcdefghijklmnop";
const SESSION_TOKEN = "session-token";

// Stands in for POST /api/desktop-signin/token: it releases the token only for
// the code it issued and the verifier behind the challenge the sign-in carried.
function createAuthService() {
  const service = { requests: [], codeChallenge: null, code: CODE };
  service.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    service.requests.push({ url, method: init.method, headers: init.headers, body });
    const redeemable =
      body.code === service.code &&
      challengeForVerifier(body.code_verifier) === service.codeChallenge;
    if (redeemable) service.code = null;
    return redeemable
      ? { ok: true, json: async () => ({ token: SESSION_TOKEN }) }
      : { ok: false, json: async () => ({ code: "invalid_grant" }) };
  };
  return service;
}

function callbackLink({ code = CODE, state, protocol = "openwhispr" } = {}) {
  const url = new URL(`${protocol}://auth/callback`);
  if (code !== null) url.searchParams.set("code", code);
  if (state !== undefined) url.searchParams.set("state", state);
  return url.toString();
}

test("begin hands out a fresh state and an S256 challenge, never the verifier", () => {
  const signIn = createBrowserSignIn();
  const first = signIn.begin();
  const second = signIn.begin();
  assert.deepEqual(Object.keys(first).sort(), ["codeChallenge", "state"]);
  assert.match(first.state, /^[A-Za-z0-9_-]{43}$/);
  assert.match(first.codeChallenge, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(first.state, second.state);
  assert.notEqual(first.codeChallenge, second.codeChallenge);
});

test("a callback for this sign-in is redeemed over HTTPS with its verifier", async () => {
  const signIn = createBrowserSignIn();
  const service = createAuthService();
  const attempt = signIn.begin();
  service.codeChallenge = attempt.codeChallenge;

  const result = await signIn.handleCallback(callbackLink({ state: attempt.state }), {
    authUrl: AUTH_URL,
    fetch: service.fetch,
  });

  assert.deepEqual(result, { outcome: "signed-in", token: SESSION_TOKEN });
  assert.equal(service.requests.length, 1);
  const [request] = service.requests;
  assert.equal(request.url, `${AUTH_URL}${EXCHANGE_PATH}`);
  assert.equal(request.method, "POST");
  // The code and verifier travel in the body; the URL carries neither.
  assert.equal(request.url.includes(CODE), false);
  assert.equal(request.url.includes(request.body.code_verifier), false);
  assert.equal(challengeForVerifier(request.body.code_verifier), attempt.codeChallenge);
  assert.equal(signIn.pendingCount(), 0);
});

test("a callback whose state this process never issued is refused without a request", async () => {
  const signIn = createBrowserSignIn();
  const service = createAuthService();
  const attempt = signIn.begin();
  service.codeChallenge = attempt.codeChallenge;
  const options = { authUrl: AUTH_URL, fetch: service.fetch };

  const forged = crypto.randomBytes(32).toString("base64url");
  assert.deepEqual(await signIn.handleCallback(callbackLink({ state: forged }), options), {
    outcome: "refused",
    reason: "unknown_state",
  });
  assert.deepEqual(await signIn.handleCallback(callbackLink({}), options), {
    outcome: "refused",
    reason: "unknown_state",
  });
  assert.deepEqual(service.requests, []);

  // The forged links didn't cancel the sign-in the user is finishing.
  assert.equal(
    (await signIn.handleCallback(callbackLink({ state: attempt.state }), options)).outcome,
    "signed-in"
  );
});

test("a session token in a link is never accepted, even with a sign-in pending", async () => {
  const signIn = createBrowserSignIn();
  const service = createAuthService();
  const attempt = signIn.begin();
  const options = { authUrl: AUTH_URL, fetch: service.fetch };

  for (const link of [
    "openwhispr://auth/callback?bearer_token=attacker-session",
    "openwhispr://x?bearer_token=attacker-session",
    "openwhispr://auth/callback?token=signed.attacker-session",
    `openwhispr://auth/callback?bearer_token=attacker-session&state=${attempt.state}`,
  ]) {
    assert.deepEqual(await signIn.handleCallback(link, options), {
      outcome: "refused",
      reason: "token_in_link",
    });
  }
  assert.deepEqual(service.requests, []);
  assert.equal(signIn.pendingCount(), 1);
});

test("links that are not sign-in callbacks are ignored", async () => {
  const signIn = createBrowserSignIn();
  for (const link of ["openwhispr://upgrade-success", "openwhispr://auth/callback", "not a url"]) {
    assert.deepEqual(readSignInCallback(link), { kind: "none" });
    assert.deepEqual(await signIn.handleCallback(link, { authUrl: AUTH_URL, fetch: assert.fail }), {
      outcome: "ignored",
    });
  }
});

test("a sign-in redeems once", async () => {
  const signIn = createBrowserSignIn();
  const service = createAuthService();
  const attempt = signIn.begin();
  service.codeChallenge = attempt.codeChallenge;
  const options = { authUrl: AUTH_URL, fetch: service.fetch };
  const link = callbackLink({ state: attempt.state });

  assert.equal((await signIn.handleCallback(link, options)).outcome, "signed-in");
  assert.deepEqual(await signIn.handleCallback(link, options), {
    outcome: "refused",
    reason: "unknown_state",
  });
  assert.equal(service.requests.length, 1);
});

test("a code the API refuses leaves the sign-in waiting for the genuine one", async () => {
  const signIn = createBrowserSignIn();
  const service = createAuthService();
  const attempt = signIn.begin();
  service.codeChallenge = attempt.codeChallenge;
  const options = { authUrl: AUTH_URL, fetch: service.fetch };

  // Someone who read the genuine link's state sends a code of their own first.
  assert.deepEqual(
    await signIn.handleCallback(
      callbackLink({ state: attempt.state, code: "attackers-own-code-0123456789" }),
      options
    ),
    { outcome: "failed", reason: "not_redeemed" }
  );
  assert.equal(
    (await signIn.handleCallback(callbackLink({ state: attempt.state }), options)).outcome,
    "signed-in"
  );
});

test("a network failure or a reply without a token signs nobody in", async () => {
  const signIn = createBrowserSignIn();
  const attempt = signIn.begin();
  const link = callbackLink({ state: attempt.state });

  const offline = await signIn.handleCallback(link, {
    authUrl: AUTH_URL,
    fetch: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(offline.outcome, "failed");
  assert.equal(offline.token, undefined);

  const empty = await signIn.handleCallback(link, {
    authUrl: AUTH_URL,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  });
  assert.equal(empty.outcome, "failed");
});

test("a sign-in expires after ten minutes", async () => {
  let time = 1_000_000;
  const signIn = createBrowserSignIn({ now: () => time });
  const service = createAuthService();
  const attempt = signIn.begin();
  service.codeChallenge = attempt.codeChallenge;

  time += ATTEMPT_TTL_MS + 1;
  assert.deepEqual(
    await signIn.handleCallback(callbackLink({ state: attempt.state }), {
      authUrl: AUTH_URL,
      fetch: service.fetch,
    }),
    { outcome: "refused", reason: "unknown_state" }
  );
  assert.deepEqual(service.requests, []);
});

test("only the latest few sign-ins stay pending", () => {
  const signIn = createBrowserSignIn();
  for (let i = 0; i < MAX_PENDING_ATTEMPTS + 3; i += 1) signIn.begin();
  assert.equal(signIn.pendingCount(), MAX_PENDING_ATTEMPTS);
});

// --- main.js wiring --------------------------------------------------------

const mainPath = path.resolve(__dirname, "../../main.js");

function extractMainFunctions(names) {
  const source = ts.createSourceFile(
    mainPath,
    fs.readFileSync(mainPath, "utf8"),
    ts.ScriptTarget.Latest,
    true
  );
  return names
    .map((name) => {
      const declaration = source.statements.find(
        (node) => ts.isFunctionDeclaration(node) && node.name?.getText(source) === name
      );
      assert.ok(declaration, `main.js must define ${name}`);
      return declaration.getText(source);
    })
    .join("\n");
}

// Runs main.js's own deep-link handler against a sign-in helper and returns the
// session tokens it would have stored.
function loadDeepLinkHandler(browserSignIn, service) {
  const applied = [];
  const handle = vm.runInNewContext(
    `${extractMainFunctions(["completeBrowserSignIn", "handleOAuthDeepLink"])}\nhandleOAuthDeepLink;`,
    {
      URL,
      debugLogger: null,
      net: { fetch: service.fetch },
      resolveAuthUrl: () => AUTH_URL,
      applySessionTokenAndRefresh: async (token) => applied.push(token),
      exchangeSignedTokenForRawBearer: async (signed) => `raw:${signed}`,
      require: (name) => {
        assert.equal(name, "./src/helpers/browserSignIn");
        return browserSignIn;
      },
    }
  );
  return { handle, applied };
}

test("main.js stores the token a pending sign-in's code redeems for", async () => {
  const signIn = createBrowserSignIn();
  const service = createAuthService();
  const attempt = signIn.begin();
  service.codeChallenge = attempt.codeChallenge;
  const { handle, applied } = loadDeepLinkHandler(signIn, service);

  await handle(callbackLink({ state: attempt.state }));
  assert.deepEqual(applied, [SESSION_TOKEN]);
});

test("main.js stores no token from an unsolicited or mismatched link", async () => {
  const signIn = createBrowserSignIn();
  const service = createAuthService();
  const attempt = signIn.begin();
  service.codeChallenge = attempt.codeChallenge;
  const { handle, applied } = loadDeepLinkHandler(signIn, service);

  await handle("openwhispr://auth/callback?bearer_token=attacker-session");
  await handle("openwhispr://auth/callback?token=signed.attacker-session");
  await handle(callbackLink({ state: crypto.randomBytes(32).toString("base64url") }));
  assert.deepEqual(applied, []);
  assert.deepEqual(service.requests, []);
});
