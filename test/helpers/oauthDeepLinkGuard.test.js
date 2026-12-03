const test = require("node:test");
const assert = require("node:assert/strict");
const {
  PENDING_SIGN_IN_TTL_MS,
  parseOAuthCallbackDeepLink,
  isTrustedAuthBridgeOrigin,
  validateAuthBridgeRequest,
  createOAuthSignInGate,
  resolveSessionReplacement,
} = require("../../src/helpers/oauthDeepLinkGuard");

test("parseOAuthCallbackDeepLink accepts auth/callback with tokens and rejects arbitrary paths", () => {
  assert.deepEqual(
    parseOAuthCallbackDeepLink(
      "openwhispr://auth/callback?bearer_token=raw-tok&token=signed-tok&desktop_state=st-1",
      "openwhispr"
    ),
    {
      kind: "callback",
      bearerToken: "raw-tok",
      signedToken: "signed-tok",
      state: "st-1",
    }
  );

  assert.deepEqual(
    parseOAuthCallbackDeepLink("openwhispr://signin?bearer_token=attacker-tok", "openwhispr"),
    { kind: "rejected", reason: "invalid_path" }
  );

  assert.deepEqual(
    parseOAuthCallbackDeepLink("openwhispr://auth/other?token=attacker-tok", "openwhispr"),
    { kind: "rejected", reason: "invalid_path" }
  );

  assert.deepEqual(parseOAuthCallbackDeepLink("openwhispr://verified", "openwhispr"), {
    kind: "noop",
  });

  assert.deepEqual(
    parseOAuthCallbackDeepLink("openwhispr://auth/callback?gcal_connected=true", "openwhispr"),
    { kind: "noop" }
  );

  assert.deepEqual(
    parseOAuthCallbackDeepLink("openwhispr-dev://auth/callback?bearer_token=raw-tok", "openwhispr"),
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
