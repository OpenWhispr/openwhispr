const test = require("node:test");
const assert = require("node:assert/strict");
const {
  NOW,
  FIXTURES,
  CONNECTED,
  BINDING,
  fakeSlackFetch,
  ok,
  slackError,
  httpStatus,
  offline,
  memoryCredentials,
} = require("./slackFixtures");

const loadAuth = () => import("../../../src/helpers/connectors/slackAuth.js");
const loadApi = () => import("../../../src/helpers/connectors/slackApi.js");

const TOKEN = "xoxp-1-test-user-token";
const SCOPES =
  "chat:write,channels:read,groups:read,im:write,mpim:write,users:read,users:read.email";
// A login made by pasting a user token.
const PASTED = {
  accessToken: TOKEN,
  refreshToken: null,
  expiresAt: null,
  refreshIssuedAt: null,
  userId: "U0CHAD",
  userName: "chad",
  teamId: "T0TEST",
  teamName: "Acme Test",
  teamUrl: "https://acme-test.slack.com/",
  pasted: true,
  needsReconnect: false,
};
// A login from an earlier build's OAuth flow whose access token has expired.
const EXPIRED = { ...CONNECTED, expiresAt: NOW - 1 };

async function setup({ script = {}, credential = PASTED, credentials: override, logger } = {}) {
  const [{ createSlackAuth }, { createSlackApi }] = await Promise.all([loadAuth(), loadApi()]);
  const slack = fakeSlackFetch(script);
  const credentials = override ?? memoryCredentials(credential);
  const auth = createSlackAuth({
    api: createSlackApi({ fetchImpl: slack.fetchImpl, sleep: async () => {} }),
    credentials,
    now: () => NOW,
    logger,
  });
  const slot = () => credentials.read("acct-1", "slack")?.credential;
  return { auth, slack, credentials, slot };
}

test("authorize checks a pasted user token with auth.test, keeps its scopes, and saves nothing", async () => {
  const { auth, slack, credentials } = await setup({
    credential: null,
    script: { "auth.test": [{ ...ok(FIXTURES.authTest), headers: { "x-oauth-scopes": SCOPES } }] },
  });

  const credential = await auth.authorize({ token: `  ${TOKEN}\n` });

  assert.deepEqual(slack.methods(), ["auth.test"]);
  assert.equal(slack.calls[0].authorization, `Bearer ${TOKEN}`);
  assert.deepEqual(credential, { ...PASTED, scopes: SCOPES.split(",") });
  assert.equal(credentials.saves.length, 0);
});

test("authorize keeps no scopes when Slack names none", async () => {
  const { auth } = await setup({
    credential: null,
    script: { "auth.test": [ok(FIXTURES.authTest)] },
  });
  const credential = await auth.authorize({ token: TOKEN });
  assert.equal("scopes" in credential, false);
});

test("authorize refuses a missing token and anything but a plain user token without asking Slack", async () => {
  const { auth, slack } = await setup({ credential: null });

  for (const token of [undefined, "", "   "]) {
    await assert.rejects(auth.authorize({ token }), (error) => error.code === "token_missing");
  }
  for (const token of [
    "xoxb-1-bot-token",
    "xapp-1-app-token",
    "xoxe.xoxp-1-rotating",
    "xoxp-has spaces",
    `xoxp-${"a".repeat(600)}`,
  ]) {
    await assert.rejects(
      auth.authorize({ token }),
      (error) => error.code === "token_not_user",
      token.slice(0, 20)
    );
  }
  assert.deepEqual(slack.calls, []);
});

test("Slack refusing the token, being unreachable or busy each get their own code", async () => {
  for (const [reply, code] of [
    [slackError("invalid_auth"), "invalid_token"],
    [slackError("token_revoked"), "invalid_token"],
    [slackError("account_inactive"), "invalid_token"],
    [slackError("ratelimited"), "rate_limited"],
    [httpStatus(429, { "retry-after": "60" }), "rate_limited"],
    [offline(), "network"],
    [slackError("fatal_error"), "token_exchange_failed"],
    [ok({ ok: true, user: "chad" }), "token_exchange_failed"],
  ]) {
    const { auth } = await setup({ credential: null, script: { "auth.test": [reply] } });
    await assert.rejects(
      auth.authorize({ token: TOKEN }),
      (error) => error.code === code,
      JSON.stringify(reply.body ?? reply.status ?? "offline")
    );
  }
});

test("a Connect cancelled while auth.test runs is reported as cancelled", async () => {
  const controller = new AbortController();
  const { auth } = await setup({
    credential: null,
    script: { "auth.test": [{ ...ok(FIXTURES.authTest), during: () => controller.abort() }] },
  });
  await assert.rejects(
    auth.authorize({ token: TOKEN, signal: controller.signal }),
    (error) => error.code === "oauth_cancelled"
  );
});

test("a pasted token is handed out as it is, never refreshed", async () => {
  const { auth, slack } = await setup();
  assert.deepEqual(await auth.getAccessToken(BINDING), {
    ok: true,
    token: TOKEN,
    credential: PASTED,
  });
  assert.deepEqual(slack.calls, []);
});

test("a token is handed out only for the login the action is bound to", async () => {
  const { auth, credentials, slack } = await setup();

  credentials.replace(
    "acct-1",
    "slack",
    { ...PASTED, userId: "U0BOB", accessToken: "xoxp-bob" },
    1
  );
  assert.deepEqual(await auth.getAccessToken(BINDING), {
    ok: false,
    errorCode: "connection_changed",
  });
  assert.deepEqual(await auth.getAccessToken({ ...BINDING, ownerAccountId: "acct-2" }), {
    ok: false,
    errorCode: "connection_changed",
  });
  assert.deepEqual(slack.calls, []);
});

test("a token Slack stops taking asks for a new one rather than a refresh", async () => {
  const { auth, slack, slot } = await setup();

  assert.deepEqual(await auth.getAccessToken(BINDING, { forceRefresh: true }), {
    ok: false,
    errorCode: "reconnect_needed",
  });
  assert.equal(slot().needsReconnect, true);
  assert.equal(auth.statusOf(slot()).needsReconnect, true);
  assert.deepEqual(slack.calls, []);
});

test("an expired login from the earlier OAuth flow asks for a new token without calling Slack", async () => {
  const { auth, slack, slot } = await setup({ credential: EXPIRED });

  assert.deepEqual(await auth.getAccessToken(BINDING), {
    ok: false,
    errorCode: "reconnect_needed",
  });
  assert.equal(slot().needsReconnect, true);
  assert.deepEqual(slack.calls, []);
});

test("the status names the user and workspace; only an old OAuth login ages out", async () => {
  const { auth } = await setup();
  assert.deepEqual(auth.statusOf(PASTED), {
    connected: true,
    accountLabel: "chad",
    workspaceLabel: "Acme Test",
    needsReconnect: false,
  });
  assert.equal(auth.statusOf(CONNECTED).needsReconnect, false);
  const stale = { ...CONNECTED, refreshIssuedAt: NOW - 31 * 24 * 60 * 60 * 1000 };
  assert.equal(auth.statusOf(stale).needsReconnect, true);
});

test("removing a pasted token leaves it alone in Slack; an old OAuth login is still revoked", async () => {
  const pasted = await setup({ script: {} });
  await pasted.auth.revoke(PASTED);
  assert.deepEqual(pasted.slack.calls, []);

  const online = await setup({ script: { "auth.revoke": [ok({ ok: true, revoked: true })] } });
  await online.auth.revoke(CONNECTED);
  assert.deepEqual(
    online.slack.calls.map((call) => [call.method, call.authorization]),
    [
      ["auth.revoke", "Bearer xoxe-1-test-refresh"],
      ["auth.revoke", "Bearer xoxe.xoxp-1-test-access"],
    ]
  );

  const offlineRevoke = await setup({ script: { "auth.revoke": [offline()] } });
  await assert.doesNotReject(offlineRevoke.auth.revoke(CONNECTED));
});

test("markReconnect flags only the bound login and reports reconnect_needed", async () => {
  const { auth, credentials, slot, slack } = await setup();

  assert.deepEqual(auth.markReconnect(BINDING), { ok: false, errorCode: "reconnect_needed" });

  assert.equal(slot().needsReconnect, true);
  assert.equal(slot().accessToken, TOKEN, "the rest of the login is kept");
  assert.equal(credentials.generation("acct-1", "slack"), 1, "a flag is not a new login");
  assert.deepEqual(await auth.getAccessToken(BINDING), {
    ok: false,
    errorCode: "reconnect_needed",
  });
  assert.deepEqual(slack.calls, []);
});

test("markReconnect after a reconnect reports connection_changed and writes nothing", async () => {
  const { auth, credentials, slot } = await setup();
  credentials.replace(
    "acct-1",
    "slack",
    { ...PASTED, userId: "U0OTHER", accessToken: "xoxp-other" },
    1
  );

  assert.deepEqual(auth.markReconnect(BINDING), { ok: false, errorCode: "connection_changed" });
  assert.equal(slot().needsReconnect, false);
  assert.equal(credentials.saves.length, 0);
});

test("a reconnect flag that can't be saved for a real reason is logged without the token", async () => {
  const warnings = [];
  const logger = { warn: (...args) => warnings.push(args) };
  const credentials = {
    read: () => ({ credential: PASTED, generation: 1 }),
    save: () => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    },
  };
  const { auth } = await setup({ credentials, logger });

  // The answer stands even though the flag couldn't be written.
  assert.deepEqual(auth.markReconnect(BINDING), { ok: false, errorCode: "reconnect_needed" });
  assert.equal(warnings.length, 1);
  const serialized = JSON.stringify(warnings);
  assert.match(serialized, /ENOSPC/);
  assert.doesNotMatch(serialized, /xoxp|no space left/);
});
