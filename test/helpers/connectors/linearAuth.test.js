const test = require("node:test");
const assert = require("node:assert/strict");
const {
  NOW,
  FIXTURES,
  CONNECTED,
  BINDING,
  fakeLinearFetch,
  gql,
  gqlError,
  httpStatus,
  offline,
  memoryCredentials,
} = require("./linearFixtures");

const loadAuth = () => import("../../../src/helpers/connectors/linearAuth.js");
const loadApi = () => import("../../../src/helpers/connectors/linearApi.js");

const GRAPHQL = "/graphql";
const REVOKE = "/oauth/revoke";
const KEY = "lin_api_TestKey123";
// A login made by pasting a personal API key.
const PASTED = {
  accessToken: KEY,
  refreshToken: null,
  expiresAt: null,
  userId: "user-1",
  userName: "Dana",
  organizationId: "org-1",
  organizationName: "Acme",
  organizationUrlKey: "acme",
  pasted: true,
  needsReconnect: false,
};
// A login from an earlier build's OAuth flow whose access token has expired.
const EXPIRED = { ...CONNECTED, expiresAt: NOW - 1 };
const OTHER_LOGIN = { ...PASTED, userId: "user-2", userName: "Sam", accessToken: "lin_api_Other" };
const REVOKED_OK = { status: 200, rawBody: "" };
const IDENTIFIED = gql(FIXTURES.identity);
const CONNECTION_CHANGED = { ok: false, errorCode: "connection_changed" };
const RECONNECT_NEEDED = { ok: false, errorCode: "reconnect_needed" };
const SECRETS = /access-1|access-2|refresh-1|refresh-2|lin_api_|Dana|Acme/;

async function setup({ script = {}, credential = PASTED, credentials: override, logger } = {}) {
  const [{ createLinearAuth }, { createLinearApi }] = await Promise.all([loadAuth(), loadApi()]);
  const linear = fakeLinearFetch(script);
  const credentials = override ?? memoryCredentials(credential, { connectorId: "linear" });
  const auth = createLinearAuth({
    api: createLinearApi({ fetchImpl: linear.fetchImpl, sleep: async () => {} }),
    credentials,
    logger,
    now: () => NOW,
  });
  const slot = (account = "acct-1") => credentials.read(account, "linear")?.credential;
  return { auth, linear, credentials, slot };
}

const hits = (linear, path) => linear.calls.filter((call) => call.path === path);
const revoked = (linear) => hits(linear, REVOKE).map((call) => call.form.token);

test("Linear needs no OAuth client: it is always configured", async () => {
  const { auth } = await setup();
  assert.equal(auth.isConfigured(), true);
});

test("authorize checks a pasted API key with Linear, sends it as it is, and saves nothing", async () => {
  const { auth, linear, credentials } = await setup({
    credential: null,
    script: { [GRAPHQL]: { LinearIdentity: [IDENTIFIED] } },
  });

  const credential = await auth.authorize({ token: ` ${KEY}\n` });

  assert.deepEqual(linear.operations(), ["LinearIdentity"]);
  assert.equal(linear.calls[0].authorization, KEY, "a personal key is not a bearer token");
  assert.deepEqual(credential, PASTED);
  assert.equal(credentials.saves.length, 0);
});

test("authorize refuses a missing key, and anything but a personal API key, without asking Linear", async () => {
  const { auth, linear } = await setup({ credential: null });

  for (const token of [undefined, "", "  "]) {
    await assert.rejects(auth.authorize({ token }), (error) => error.code === "token_missing");
  }
  for (const token of [
    "lin_oauth_abc",
    "abc123",
    "lin_api_has space",
    `lin_api_${"a".repeat(600)}`,
  ]) {
    await assert.rejects(
      auth.authorize({ token }),
      (error) => error.code === "invalid_token",
      token.slice(0, 20)
    );
  }
  assert.deepEqual(linear.calls, []);
});

test("Linear refusing the key, being unreachable or busy each get their own code", async () => {
  for (const [reply, code] of [
    [{ status: 401, body: {} }, "invalid_token"],
    [gqlError("AUTHENTICATION_ERROR"), "invalid_token"],
    [gqlError("FORBIDDEN"), "invalid_token"],
    [httpStatus(429, { "retry-after": "60" }), "rate_limited"],
    [offline(), "network"],
    [httpStatus(503), "token_exchange_failed"],
    [gql({ viewer: { id: "user-1" } }), "token_exchange_failed"],
  ]) {
    const { auth } = await setup({
      credential: null,
      script: { [GRAPHQL]: { LinearIdentity: [reply] } },
    });
    await assert.rejects(
      auth.authorize({ token: KEY }),
      (error) => error.code === code,
      JSON.stringify(reply.body ?? reply.status ?? "offline")
    );
  }
});

test("a Connect cancelled while Linear checks the key is reported as cancelled", async () => {
  const controller = new AbortController();
  const { auth } = await setup({
    credential: null,
    script: {
      [GRAPHQL]: { LinearIdentity: [{ ...IDENTIFIED, during: () => controller.abort() }] },
    },
  });
  await assert.rejects(
    auth.authorize({ token: KEY, signal: controller.signal }),
    (error) => error.code === "oauth_cancelled"
  );
});

async function connectThroughManager({ script, credential = null, token = KEY, during }) {
  const [{ createConnectorManager }, { createPendingActions }] = await Promise.all([
    import("../../../src/helpers/connectors/connectorManager.js"),
    import("../../../src/helpers/connectors/pendingActions.js"),
  ]);
  const { auth, linear, credentials } = await setup({
    credential,
    script: {
      [REVOKE]: [REVOKED_OK],
      [GRAPHQL]: { LinearIdentity: [{ ...IDENTIFIED, during: () => during?.(credentials) }] },
      ...script,
    },
  });
  const connector = {
    id: "linear",
    takesToken: true,
    actions: {},
    getStatus: async () => {
      const entry = credentials.read(credentials.activeAccountId(), "linear");
      return entry
        ? auth.statusOf(entry.credential)
        : { connected: false, accountLabel: null, workspaceLabel: null, needsReconnect: false };
    },
    getBinding: async () => null,
    authorize: auth.authorize,
    revoke: auth.revoke,
  };
  const manager = createConnectorManager({
    connectors: [connector],
    pendingActions: createPendingActions(),
    actionLog: {
      insert() {},
      update: () => 0,
      listRecent: () => [],
      reconcileInterrupted: () => ({ unknown: 0, cancelled: 0 }),
    },
    logger: { info() {}, warn() {}, error() {} },
    getAccountId: () => credentials.activeAccountId(),
    credentials,
  });
  const result = await manager.connect("linear", "allowed", { token });
  return { result, linear, credentials };
}

test("Connect saves the Linear login under the account that started it", async () => {
  const { result, credentials, linear } = await connectThroughManager({});

  assert.deepEqual(result, { status: "connected", accountLabel: "Dana", workspaceLabel: "Acme" });
  const saved = credentials.read("acct-1", "linear");
  assert.deepEqual(saved.credential, PASTED);
  assert.equal(saved.generation, 1);
  assert.deepEqual(revoked(linear), []);
});

test("a Connect without a key fails token_missing and saves nothing", async () => {
  const { result, credentials, linear } = await connectThroughManager({ token: "" });
  assert.deepEqual(result, { status: "failed", errorCode: "token_missing" });
  assert.equal(credentials.read("acct-1", "linear"), null);
  assert.deepEqual(linear.calls, []);
});

test("an account switch while Linear checks the key saves the login nowhere", async () => {
  const { result, credentials, linear } = await connectThroughManager({
    during: (store) => store.switchAccount("acct-2"),
  });

  assert.deepEqual(result, { status: "failed", errorCode: "connection_changed" });
  assert.equal(credentials.read("acct-1", "linear"), null);
  assert.equal(credentials.read("acct-2", "linear"), null);
  assert.deepEqual(revoked(linear), [], "a pasted key is the user's own: nothing to revoke");
});

test("a login saved while Linear checked the key wins over the late one", async () => {
  const { result, credentials } = await connectThroughManager({
    during: (store) => store.replace("acct-1", "linear", OTHER_LOGIN, 0),
  });

  assert.deepEqual(result, { status: "failed", errorCode: "connection_changed" });
  assert.deepEqual(credentials.read("acct-1", "linear").credential, OTHER_LOGIN);
});

test("a pasted key is handed out as it is, never refreshed", async () => {
  const { auth, linear } = await setup();
  assert.deepEqual(await auth.getAccessToken(BINDING), {
    ok: true,
    token: KEY,
    credential: PASTED,
  });
  assert.deepEqual(linear.calls, []);
});

test("a key is handed out only for the Linear login and workspace the action is bound to", async () => {
  const { auth, credentials, linear } = await setup();

  assert.deepEqual(
    await auth.getAccessToken({ ...BINDING, workspaceId: "org-2" }),
    CONNECTION_CHANGED,
    "the same user in another workspace"
  );
  credentials.replace("acct-1", "linear", OTHER_LOGIN, 1);
  assert.deepEqual(await auth.getAccessToken(BINDING), CONNECTION_CHANGED);
  assert.deepEqual(
    await auth.getAccessToken({ ...BINDING, generation: 2 }),
    CONNECTION_CHANGED,
    "the current generation, but another Linear user"
  );
  assert.deepEqual(
    await auth.getAccessToken({ ...BINDING, ownerAccountId: "acct-2" }),
    CONNECTION_CHANGED
  );
  assert.deepEqual(linear.calls, []);
});

test("a key Linear stops taking asks for a new one rather than a refresh", async () => {
  const { auth, linear, slot } = await setup();
  assert.deepEqual(await auth.getAccessToken(BINDING, { forceRefresh: true }), RECONNECT_NEEDED);
  assert.equal(slot().needsReconnect, true);
  assert.deepEqual(linear.calls, []);
});

test("an expired login from the earlier OAuth flow asks for a new key without calling Linear", async () => {
  const { auth, linear, slot } = await setup({ credential: EXPIRED });
  assert.deepEqual(await auth.getAccessToken(BINDING), RECONNECT_NEEDED);
  assert.equal(slot().needsReconnect, true);
  assert.deepEqual(linear.calls, []);

  // One that hasn't expired yet keeps working until it does.
  const live = await setup({ credential: { ...CONNECTED, expiresAt: NOW + 60 * 60 * 1000 } });
  assert.equal((await live.auth.getAccessToken(BINDING)).token, "access-1");
});

test("removing a pasted key leaves it alone in Linear; an old OAuth login is still revoked", async () => {
  const pasted = await setup();
  await pasted.auth.revoke(PASTED);
  assert.deepEqual(pasted.linear.calls, []);

  const online = await setup({ script: { [REVOKE]: [REVOKED_OK] } });
  await online.auth.revoke(CONNECTED);
  assert.deepEqual(revoked(online.linear), ["refresh-1", "access-1"]);

  const unreachable = await setup({ script: { [REVOKE]: [offline()] } });
  await assert.doesNotReject(unreachable.auth.revoke(CONNECTED));
  assert.equal(hits(unreachable.linear, REVOKE).length, 2, "the access token is still tried");

  const empty = await setup();
  await empty.auth.revoke({});
  await empty.auth.revoke(null);
  assert.deepEqual(empty.linear.calls, []);
});

test("markReconnect flags only the bound login and reports reconnect_needed", async () => {
  const { auth, credentials, slot, linear } = await setup();

  assert.deepEqual(auth.markReconnect(BINDING), RECONNECT_NEEDED);

  assert.equal(slot().needsReconnect, true);
  assert.equal(slot().accessToken, PASTED.accessToken, "the rest of the login is kept");
  assert.equal(credentials.generation("acct-1", "linear"), 1, "a flag is not a new login");
  assert.deepEqual(await auth.getAccessToken(BINDING), RECONNECT_NEEDED);
  assert.deepEqual(linear.calls, []);
});

test("markReconnect after a reconnect reports connection_changed and writes nothing", async () => {
  const { auth, credentials, slot } = await setup();
  credentials.replace("acct-1", "linear", OTHER_LOGIN, 1);

  assert.deepEqual(auth.markReconnect(BINDING), CONNECTION_CHANGED);
  assert.deepEqual(slot(), OTHER_LOGIN);
  assert.equal(credentials.saves.length, 0);
});

test("a failed revoke is logged by token kind, never the token, and both are still tried", async () => {
  const warnings = [];
  const { auth, linear } = await setup({
    logger: { warn: (...args) => warnings.push(args) },
    script: { [REVOKE]: [offline()] },
  });

  await assert.doesNotReject(auth.revoke(CONNECTED));

  assert.equal(hits(linear, REVOKE).length, 2, "both tokens still tried");
  assert.equal(warnings.length, 2);
  assert.deepEqual(
    warnings.map(([, data]) => data.tokenKind),
    ["refresh", "access"]
  );
  assert.doesNotMatch(JSON.stringify(warnings), SECRETS);
});

test("the status shows the user and the workspace, and the reconnect flag", async () => {
  const { auth } = await setup();
  assert.deepEqual(auth.statusOf(CONNECTED), {
    connected: true,
    accountLabel: "Dana",
    workspaceLabel: "Acme",
    needsReconnect: false,
  });
  assert.equal(auth.statusOf({ ...CONNECTED, needsReconnect: true }).needsReconnect, true);
  assert.deepEqual(auth.statusOf({ ...CONNECTED, userName: null, organizationName: null }), {
    connected: true,
    accountLabel: null,
    workspaceLabel: null,
    needsReconnect: false,
  });
});
