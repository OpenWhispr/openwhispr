const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createEnterpriseIdentityManager,
} = require("../../src/helpers/enterpriseIdentityManager.js");

const workspaceId = "11111111-1111-4111-8111-111111111111";
const accountId = "account-a";

function managedConfig() {
  const defaults = {
    dictationCleanup: "deployment-a",
    dictationAgent: "deployment-a",
    noteFormatting: "deployment-a",
    chatIntelligence: "deployment-a",
    dictationTranslation: "deployment-a",
  };
  return {
    workspaceId,
    version: 1,
    generation: 1,
    identity: {
      issuer: "https://api.example.com/enterprise-identity",
      jwksUri: "https://api.example.com/enterprise-identity/jwks.json",
      subject: `workspace:${workspaceId}`,
      audiences: { bedrock: "sts.amazonaws.com", azure: "api://AzureADTokenExchange" },
    },
    providers: [
      {
        provider: "azure",
        mode: "managed_default",
        allowManualSetup: true,
        config: {
          tenantId: "22222222-2222-4222-8222-222222222222",
          clientId: "33333333-3333-4333-8333-333333333333",
          endpoint: "https://example.openai.azure.com",
          apiVersion: "v1",
          allowedDeployments: ["deployment-a"],
          scopeDefaults: defaults,
        },
        version: 1,
        updatedAt: "2026-08-10T00:00:00.000Z",
      },
    ],
  };
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function request(overrides = {}) {
  return {
    accountId,
    workspaceId,
    expectedAuthGeneration: 4,
    authHeaders: { Authorization: "Bearer openwhispr-session" },
    inferenceScope: "dictationCleanup",
    setupMode: "auto",
    ...overrides,
  };
}

test("deduplicates config and Azure token refreshes while keeping cloud tokens out of config", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const calls = { config: 0, assertion: 0, azure: 0 };
  let configHeaders;
  const proxyFetch = async (url, init) => {
    if (url.includes("/enterprise-providers/azure/assertion")) {
      calls.assertion += 1;
      return jsonResponse({ data: { assertion: "signed-openwhispr-assertion" } });
    }
    if (url.startsWith("https://login.microsoftonline.com/")) {
      calls.azure += 1;
      return jsonResponse({ access_token: "azure-bearer-token", expires_in: 3600 });
    }
    calls.config += 1;
    configHeaders = init.headers;
    return jsonResponse({ data: managedConfig() });
  };
  const tokenState = { token: "openwhispr-session", generation: 4 };
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch,
    tokenStore: { getState: () => tokenState },
  });

  const [left, right] = await Promise.all([
    manager.getConfig(request()),
    manager.getConfig(request()),
  ]);
  assert.equal(left.success, true);
  assert.equal(right.success, true);
  assert.equal(calls.config, 1);
  // Without the audio capability the server narrows the envelope to the 1.10 contract.
  assert.match(configHeaders["x-openwhispr-capabilities"], /(^|,)enterprise-audio-v1(,|$)/);
  assert.equal(JSON.stringify(left).includes("azure-bearer-token"), false);
  assert.equal(JSON.stringify(left).includes("signed-openwhispr-assertion"), false);

  const runtime = await manager.resolveProvider(request());
  assert.equal(runtime.managed, true);
  assert.equal(runtime.provider, "azure");
  assert.equal(runtime.mode, "managed_default");
  assert.equal(runtime.allowManualSetup, true);
  assert.equal(runtime.model, "deployment-a");
  assert.equal(await runtime.tokenProvider(), "azure-bearer-token");
  assert.equal(await runtime.tokenProvider(), "azure-bearer-token");
  assert.deepEqual(calls, { config: 1, assertion: 1, azure: 1 });
});

test("authorization failures evict cached config while server failures use it transiently", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const cachePath = path.join(tempDir, "config.json");
  const enforcedConfig = managedConfig();
  enforcedConfig.providers[0].mode = "managed_required";
  enforcedConfig.providers[0].allowManualSetup = false;
  let response = jsonResponse({ data: enforcedConfig });
  const manager = createEnterpriseIdentityManager({
    cachePath,
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => response,
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
  });

  assert.equal((await manager.getConfig(request())).status, "network");
  response = jsonResponse({ error: "Temporarily unavailable" }, 503);
  assert.equal((await manager.getConfig({ ...request(), forceRefresh: true })).status, "cached");

  response = jsonResponse({ error: "Sign in with company SSO", code: "SSO_REQUIRED" }, 403);
  const denied = await manager.getConfig({ ...request(), forceRefresh: true });
  assert.equal(denied.success, false);
  assert.equal(denied.code, "SSO_REQUIRED");
  assert.equal(denied.enforcementRequired, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, "utf8")).entries, []);
});

test("a rotated credential's cache drops the old credential's entries", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const cachePath = path.join(tempDir, "config.json");
  const otherWorkspaceId = "44444444-4444-4444-8444-444444444444";
  const manager = createEnterpriseIdentityManager({
    cachePath,
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async (url) => {
      const config = managedConfig();
      if (url.includes(otherWorkspaceId)) {
        config.workspaceId = otherWorkspaceId;
        config.identity.subject = `workspace:${otherWorkspaceId}`;
      }
      return jsonResponse({ data: config });
    },
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
  });
  const rotated = { Authorization: "Bearer rotated-session" };
  const cachedWorkspaces = () =>
    JSON.parse(fs.readFileSync(cachePath, "utf8")).entries.map((entry) => entry.workspaceId);

  for (const overrides of [
    {},
    { authHeaders: rotated },
    { authHeaders: rotated, workspaceId: otherWorkspaceId },
  ]) {
    assert.equal((await manager.getConfig(request(overrides))).status, "network");
  }

  // Only the rotated credential's entries remain, one per workspace.
  assert.deepEqual(cachedWorkspaces(), [workspaceId, otherWorkspaceId]);
});

test("another API origin's cache entries survive a rotated credential", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const cachePath = path.join(tempDir, "config.json");
  let apiUrl = "https://api.example.com";
  const manager = createEnterpriseIdentityManager({
    cachePath,
    getApiUrl: () => apiUrl,
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => jsonResponse({ data: managedConfig() }),
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
  });
  const cachedOrigins = () =>
    JSON.parse(fs.readFileSync(cachePath, "utf8")).entries.map((entry) => entry.key.split("\n")[0]);

  await manager.getConfig(request());
  apiUrl = "https://staging.example.com";
  await manager.getConfig(request({ authHeaders: { Authorization: "Bearer rotated-session" } }));

  assert.deepEqual(cachedOrigins(), ["https://api.example.com", "https://staging.example.com"]);
});

test("an Enterprise-plan downgrade clears prior managed enforcement", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const enforcedConfig = managedConfig();
  enforcedConfig.providers[0].mode = "managed_required";
  enforcedConfig.providers[0].allowManualSetup = false;
  let response = jsonResponse({ data: enforcedConfig });
  const snapshots = [];
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => response,
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
    broadcast: (snapshot) => snapshots.push(snapshot),
  });

  assert.equal((await manager.getConfig(request())).success, true);
  response = jsonResponse(
    { error: "An active Enterprise workspace is required", code: "ENTERPRISE_REQUIRED" },
    403
  );
  const downgraded = await manager.getConfig({ ...request(), forceRefresh: true });
  assert.equal(downgraded.success, false);
  assert.equal(downgraded.code, "ENTERPRISE_REQUIRED");
  assert.equal(downgraded.enforcementRequired, false);
  assert.equal(snapshots.at(-1).enforcementRequired, false);
});

test("a malformed successful config response fails closed instead of using disk cache", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const enforcedConfig = managedConfig();
  enforcedConfig.providers[0].mode = "managed_required";
  enforcedConfig.providers[0].allowManualSetup = false;
  let response = jsonResponse({ data: enforcedConfig });
  const cachePath = path.join(tempDir, "config.json");
  const manager = createEnterpriseIdentityManager({
    cachePath,
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => response,
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
  });

  assert.equal((await manager.getConfig(request())).success, true);
  response = new Response("{", { status: 200, headers: { "Content-Type": "application/json" } });
  const malformed = await manager.getConfig({ ...request(), forceRefresh: true });
  assert.equal(malformed.success, false);
  assert.equal(malformed.code, "MANAGED_CONFIG_INVALID");
  assert.equal(malformed.enforcementRequired, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, "utf8")).entries, []);
});

test("a first transient failure does not claim that enforcement is disabled", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => {
      throw new Error("offline");
    },
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
  });

  const unavailable = await manager.getConfig(request());
  assert.equal(unavailable.success, false);
  assert.equal(unavailable.enforcementRequired, undefined);
});

test("a generation change discards old cloud credentials and broadcasts the new envelope", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  let generation = 1;
  let tokenCalls = 0;
  const snapshots = [];
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async (url) => {
      if (url.includes("/assertion")) {
        return jsonResponse({ data: { assertion: `assertion-${generation}` } });
      }
      if (url.startsWith("https://login.microsoftonline.com/")) {
        tokenCalls += 1;
        return jsonResponse({ access_token: `token-${generation}`, expires_in: 3600 });
      }
      const config = managedConfig();
      config.generation = generation;
      return jsonResponse({ data: config });
    },
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
    broadcast: (snapshot) => snapshots.push(snapshot),
  });

  const first = await manager.resolveProvider(request());
  assert.equal(await first.tokenProvider(), "token-1");
  generation = 2;
  await manager.getConfig({ ...request(), forceRefresh: true });
  const second = await manager.resolveProvider(request());
  assert.equal(await second.tokenProvider(), "token-2");
  assert.equal(tokenCalls, 2);
  assert.deepEqual(
    snapshots.map((snapshot) => snapshot.config?.generation),
    [1, 2]
  );
});

test("rejects stale auth generations before making a request", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  let called = false;
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => {
      called = true;
      return jsonResponse({ data: managedConfig() });
    },
    tokenStore: { getState: () => ({ token: "session", generation: 5 }) },
  });

  const result = await manager.getConfig(request());
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.equal(called, false);
});

test("Bedrock exchanges the workspace assertion for short-lived web identity credentials", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const config = managedConfig();
  config.providers = [
    {
      provider: "bedrock",
      mode: "managed_required",
      allowManualSetup: false,
      config: {
        roleArn: "arn:aws:iam::123456789012:role/OpenWhispr",
        region: "us-west-2",
        allowedModels: ["model-a"],
        scopeDefaults: Object.fromEntries(
          Object.keys(config.providers[0].config.scopeDefaults).map((scope) => [scope, "model-a"])
        ),
      },
      version: 2,
      updatedAt: "2026-08-10T00:00:00.000Z",
    },
  ];
  let providerInit;
  let providerCalls = 0;
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.8.1",
    proxyFetch: async (url) =>
      url.includes("/assertion")
        ? jsonResponse({ data: { assertion: "workspace-assertion" } })
        : jsonResponse({ data: config }),
    tokenStore: {
      getState: () => ({ token: "openwhispr-session", generation: 4 }),
    },
    createAwsWebIdentityProvider: (init) => {
      providerInit = init;
      return async () => {
        providerCalls += 1;
        return {
          accessKeyId: "temporary-access-key",
          secretAccessKey: "temporary-secret",
          sessionToken: "temporary-session",
          expiration: new Date(Date.now() + 15 * 60 * 1000),
        };
      };
    },
  });

  const runtime = await manager.resolveProvider(request({ setupMode: "manual" }));
  const first = await runtime.credentialProvider();
  const second = await runtime.credentialProvider();
  assert.equal(first.accessKeyId, "temporary-access-key");
  assert.equal(second.accessKeyId, "temporary-access-key");
  assert.equal(providerCalls, 1);
  assert.deepEqual(providerInit, {
    roleArn: "arn:aws:iam::123456789012:role/OpenWhispr",
    roleSessionName: `openwhispr-${workspaceId.slice(0, 8)}`,
    webIdentityToken: "workspace-assertion",
    durationSeconds: 900,
    clientConfig: { region: "us-west-2" },
  });
});

test("assertion requests carry the inference scope being exercised", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-scope-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const bodies = [];
  const config = managedConfig();
  config.providers[0].config.transcription = {
    allowedDeployments: ["gpt-4o-transcribe"],
    defaultDeployment: "gpt-4o-transcribe",
  };
  const proxyFetch = async (url, init) => {
    if (url.includes("/enterprise-providers/azure/assertion")) {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ data: { assertion: "signed" } });
    }
    if (url.startsWith("https://login.microsoftonline.com/")) {
      return jsonResponse({ access_token: "entra", expires_in: 3600 });
    }
    return jsonResponse({ data: config });
  };
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "cache.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.10.0",
    proxyFetch,
    tokenStore: { getState: () => ({ generation: 4, token: "openwhispr-session" }) },
  });
  const resolved = await manager.resolveProvider(request({ inferenceScope: "transcription" }));
  assert.equal(resolved.managed, true);
  await resolved.tokenProvider();
  assert.deepEqual(bodies, [{ inferenceScope: "transcription" }]);
});

function stalledBodyResponse(status = 200) {
  return new Response(new ReadableStream({ start() {} }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function settles(promise) {
  const state = { settled: false };
  promise.then(
    () => (state.settled = true),
    () => (state.settled = true)
  );
  return state;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("a config body that stalls after headers times out and frees the shared request", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-stall-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let configCalls = 0;
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "cache.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.10.0",
    proxyFetch: async () => {
      configCalls += 1;
      return configCalls === 1 ? stalledBodyResponse() : jsonResponse({ data: managedConfig() });
    },
    tokenStore: { getState: () => ({ generation: 4, token: "openwhispr-session" }) },
  });

  const stalled = manager.getConfig(request());
  const joined = manager.getConfig(request());
  const state = settles(Promise.all([stalled, joined]));
  await flush();
  t.mock.timers.tick(9_999);
  await flush();
  assert.equal(state.settled, false);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(state.settled, true);
  const [left, right] = await Promise.all([stalled, joined]);
  assert.equal(left.success, false);
  // A timeout is transient: it must not read as a malformed config or evict the identity.
  assert.notEqual(left.code, "MANAGED_CONFIG_INVALID");
  assert.equal(left.enforcementRequired, undefined);
  assert.equal(right.success, false);

  const retried = await manager.getConfig(request());
  assert.equal(retried.success, true);
  assert.equal(configCalls, 2);
});

for (const status of [401, 403]) {
  test(`a cached config is evicted when a ${status} response body stalls`, async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-stall-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const cachePath = path.join(tempDir, "cache.json");
    const enforcedConfig = managedConfig();
    enforcedConfig.providers[0].mode = "managed_required";
    enforcedConfig.providers[0].allowManualSetup = false;
    const snapshots = [];
    let response = jsonResponse({ data: enforcedConfig });
    let configCalls = 0;
    const manager = createEnterpriseIdentityManager({
      cachePath,
      getApiUrl: () => "https://api.example.com",
      getAppVersion: () => "1.10.0",
      proxyFetch: async () => {
        configCalls += 1;
        return response;
      },
      tokenStore: { getState: () => ({ generation: 4, token: "openwhispr-session" }) },
      broadcast: (snapshot) => snapshots.push(snapshot),
    });
    assert.equal((await manager.getConfig(request())).status, "network");

    response = stalledBodyResponse(status);
    const stalled = manager.getConfig(request({ forceRefresh: true }));
    const joined = manager.getConfig(request({ forceRefresh: true }));
    const state = settles(Promise.all([stalled, joined]));
    await flush();
    t.mock.timers.tick(9_999);
    await flush();
    assert.equal(state.settled, false);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(state.settled, true);
    const [left, right] = await Promise.all([stalled, joined]);
    const code = status === 401 ? "AUTH_EXPIRED" : "MANAGED_CONFIG_FAILED";
    assert.equal(left.success, false);
    assert.equal(left.code, code);
    assert.equal(left.enforcementRequired, true);
    assert.deepEqual(right, left);
    assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, "utf8")).entries, []);
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[1].config, null);
    assert.equal(snapshots[1].code, code);
    assert.equal(snapshots[1].enforcementRequired, true);
    assert.equal(configCalls, 2);

    response = jsonResponse({ data: enforcedConfig });
    const retried = await manager.getConfig(request());
    assert.equal(retried.success, true);
    assert.equal(retried.status, "network");
    assert.equal(configCalls, 3);
  });
}

test("a stalled 401 assertion body preserves authorization errors and evicts the cached config", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-stall-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const cachePath = path.join(tempDir, "cache.json");
  const enforcedConfig = managedConfig();
  enforcedConfig.providers[0].mode = "managed_required";
  enforcedConfig.providers[0].allowManualSetup = false;
  const snapshots = [];
  let configCalls = 0;
  let assertionCalls = 0;
  const manager = createEnterpriseIdentityManager({
    cachePath,
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.10.0",
    proxyFetch: async (url) => {
      if (url.includes("/enterprise-providers/azure/assertion")) {
        assertionCalls += 1;
        return assertionCalls === 1
          ? stalledBodyResponse(401)
          : jsonResponse({ data: { assertion: "signed" } });
      }
      if (url.startsWith("https://login.microsoftonline.com/")) {
        return jsonResponse({ access_token: "entra", expires_in: 3600 });
      }
      configCalls += 1;
      return jsonResponse({ data: enforcedConfig });
    },
    tokenStore: { getState: () => ({ generation: 4, token: "openwhispr-session" }) },
    broadcast: (snapshot) => snapshots.push(snapshot),
  });
  const resolved = await manager.resolveProvider(request());

  const stalled = resolved.tokenProvider();
  const joined = resolved.tokenProvider();
  const state = settles(Promise.allSettled([stalled, joined]));
  await flush();
  t.mock.timers.tick(9_999);
  await flush();
  assert.equal(state.settled, false);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(state.settled, true);
  for (const pending of [stalled, joined]) {
    await assert.rejects(pending, {
      code: "AUTH_EXPIRED",
      status: 401,
      enforcementRequired: true,
      enforcedScopes: Object.keys(enforcedConfig.providers[0].config.scopeDefaults),
    });
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(cachePath, "utf8")).entries, []);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[1].config, null);
  assert.equal(snapshots[1].code, "AUTH_EXPIRED");
  assert.equal(snapshots[1].enforcementRequired, true);
  assert.deepEqual(
    snapshots[1].enforcedScopes,
    Object.keys(enforcedConfig.providers[0].config.scopeDefaults)
  );
  assert.equal(assertionCalls, 1);

  const retried = await manager.resolveProvider(request());
  assert.equal(await retried.tokenProvider(), "entra");
  assert.equal(configCalls, 2);
  assert.equal(assertionCalls, 2);
});

test("an Azure token body that stalls after headers times out and frees the shared credential", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-stall-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let azureCalls = 0;
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "cache.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.10.0",
    proxyFetch: async (url) => {
      if (url.includes("/enterprise-providers/azure/assertion")) {
        return jsonResponse({ data: { assertion: "signed" } });
      }
      if (url.startsWith("https://login.microsoftonline.com/")) {
        azureCalls += 1;
        return azureCalls === 1
          ? stalledBodyResponse()
          : jsonResponse({ access_token: "entra", expires_in: 3600 });
      }
      return jsonResponse({ data: managedConfig() });
    },
    tokenStore: { getState: () => ({ generation: 4, token: "openwhispr-session" }) },
  });
  const resolved = await manager.resolveProvider(request());

  const stalled = resolved.tokenProvider();
  const joined = resolved.tokenProvider();
  const state = settles(Promise.allSettled([stalled, joined]));
  await flush();
  t.mock.timers.tick(10_000);
  await flush();
  assert.equal(state.settled, true);
  await assert.rejects(stalled, { name: "AbortError" });
  await assert.rejects(joined, { name: "AbortError" });

  assert.equal(await resolved.tokenProvider(), "entra");
  assert.equal(azureCalls, 2);
});

test("only transcription token exchanges use the audio network profile and requesting identity", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-network-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const config = managedConfig();
  const network = { proxy: { mode: "fixed", url: "http://proxy.example.com:8080/" } };
  config.providers[0].config.network = network;
  config.providers[0].config.transcription = {
    allowedDeployments: ["gpt-4o-transcribe"],
    defaultDeployment: "gpt-4o-transcribe",
  };
  const routes = [];
  const respond = (url) => {
    if (url.includes("/assertion")) return jsonResponse({ data: { assertion: "signed" } });
    if (url.startsWith("https://login.microsoftonline.com/"))
      return jsonResponse({ access_token: "entra", expires_in: 3600 });
    return jsonResponse({ data: config });
  };
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "cache.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.10.0",
    proxyFetch: async (url) => {
      if (url.startsWith("https://login.microsoftonline.com/")) routes.push(["electron"]);
      return respond(url);
    },
    enterpriseFetch: async (url, _init, usedNetwork, _bundles, identity) => {
      routes.push(["audio", usedNetwork, identity]);
      return respond(url);
    },
    tokenStore: { getState: () => ({ generation: 4, token: "openwhispr-session" }) },
  });
  await (await manager.resolveProvider(request())).tokenProvider();
  assert.deepEqual(routes, [["electron"]]);
  await (
    await manager.resolveProvider(request({ inferenceScope: "transcription" }))
  ).tokenProvider();
  assert.deepEqual(routes[1], ["audio", network, { accountId, workspaceId }]);
  assert.equal(routes.length, 2);
});

function requiredAudioConfig(audio) {
  const config = managedConfig();
  const [record] = config.providers;
  record.mode = "managed_required";
  record.allowManualSetup = false;
  delete record.config.allowedDeployments;
  delete record.config.scopeDefaults;
  Object.assign(record.config, audio);
  return config;
}

const BATCH_ONLY = {
  transcription: { allowedDeployments: ["stt"], defaultDeployment: "stt" },
};
const REALTIME = {
  realtime: {
    allowedDeployments: ["rt"],
    defaultDeployment: "rt",
    protocol: "openai-transcription-ga",
    sampleRate: 24000,
    apiVersion: "v1",
  },
};

test("managed resolution errors carry their translation key across the main process", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.11.0",
    proxyFetch: async () => jsonResponse({ data: requiredAudioConfig(REALTIME) }),
    tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
  });
  await assert.rejects(
    manager.resolveProvider(request({ inferenceScope: "transcription", operation: "batch" })),
    {
      code: "MANAGED_OPERATION_UNAVAILABLE",
      messageKey: "enterprise.audio.operationUnavailable",
    }
  );
});

test("eviction reports which audio operations a required record enforced", async (t) => {
  for (const [audio, operations] of [
    [BATCH_ONLY, ["batch"]],
    [{ ...BATCH_ONLY, ...REALTIME }, ["batch", "realtime"]],
  ]) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-enterprise-"));
    t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
    const snapshots = [];
    let response = jsonResponse({ data: requiredAudioConfig(audio) });
    const manager = createEnterpriseIdentityManager({
      cachePath: path.join(tempDir, "config.json"),
      getApiUrl: () => "https://api.example.com",
      getAppVersion: () => "1.11.0",
      proxyFetch: async () => response,
      tokenStore: { getState: () => ({ token: "session", generation: 4 }) },
      broadcast: (snapshot) => snapshots.push(snapshot),
    });
    assert.equal((await manager.getConfig(request())).success, true);
    response = jsonResponse({ error: "Sign in with company SSO", code: "SSO_REQUIRED" }, 403);
    const denied = await manager.getConfig({ ...request(), forceRefresh: true });
    assert.deepEqual(denied.enforcedScopes, ["transcription"]);
    assert.deepEqual(denied.enforcedAudioOperations, operations);
    assert.deepEqual(snapshots.at(-1).enforcedAudioOperations, operations);
  }
});

function anthropicConfig(version = 3, generation = 1) {
  const config = managedConfig();
  const { scopeDefaults } = config.providers[0].config;
  config.generation = generation;
  config.providers = [
    {
      provider: "anthropic",
      mode: "managed_required",
      allowManualSetup: false,
      version,
      config: { allowedModels: ["deployment-a", "deployment-b"], scopeDefaults },
    },
  ];
  return config;
}

const relayBody = {
  model: "deployment-b",
  messages: [{ role: "user", content: "synthetic" }],
  max_tokens: 16,
};

const chatRequest = (overrides) => request({ inferenceScope: "chatIntelligence", ...overrides });

function createAnthropicHarness(t, respond) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-anthropic-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const harness = {
    cachePath: path.join(tempDir, "config.json"),
    config: anthropicConfig(),
    configCalls: 0,
    sent: [],
    snapshots: [],
  };
  harness.manager = createEnterpriseIdentityManager({
    cachePath: harness.cachePath,
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.12.3",
    tokenStore: { getState: () => ({ token: "openwhispr-session", generation: 4 }) },
    proxyFetch: async (_url, init) => {
      if (init.method === "GET") {
        harness.configCalls += 1;
        return harness.configStatus
          ? jsonResponse({ error: "refused" }, harness.configStatus)
          : jsonResponse({ data: harness.config });
      }
      harness.sent.push(init);
      return respond();
    },
    broadcast: (snapshot) => harness.snapshots.push(snapshot),
  });
  return harness;
}

test("Anthropic dispatch binds the session, scope, model and record version to the workspace relay", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-anthropic-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  let config = anthropicConfig();
  const sent = [];
  const snapshots = [];
  let configCalls = 0;
  let status = 200;
  let refusalCode;
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.12.3",
    tokenStore: { getState: () => ({ token: "openwhispr-session", generation: 4 }) },
    proxyFetch: async (url, init) => {
      if (init.method === "GET") {
        configCalls += 1;
        return jsonResponse({ data: config });
      }
      sent.push({ url, ...init });
      return jsonResponse(
        status === 200 ? {} : { error: "secret upstream details", code: refusalCode },
        status
      );
    },
    broadcast: (snapshot) => snapshots.push(snapshot),
  });
  const getRuntime = () => manager.resolveProvider(chatRequest());
  const { anthropicRelay, tokenProvider, credentialProvider } = await getRuntime();
  assert.equal(tokenProvider, undefined);
  assert.equal(credentialProvider, undefined);
  const body = relayBody;
  await assert.rejects(anthropicRelay.send({ ...body, model: "personal" }), /not allowed/);
  assert.equal(sent.length, 0);
  // The IPC caller already supplies a scope-specific deadline or a streaming idle signal.
  const timeout = t.mock.method(AbortSignal, "timeout");
  await anthropicRelay.send(body, new AbortController().signal);
  assert.equal(timeout.mock.callCount(), 0, "the relay must not shorten the caller's deadline");
  timeout.mock.restore();
  assert.equal(
    sent[0].url,
    `https://api.example.com/api/workspaces/${workspaceId}/enterprise-providers/anthropic/messages`
  );
  assert.deepEqual(JSON.parse(sent[0].body), {
    ...body,
    configVersion: 3,
    inferenceScope: "chatIntelligence",
  });
  assert.equal(sent[0].redirect, "error");
  assert.deepEqual(sent[0].headers.Authorization, "Bearer openwhispr-session");
  assert.ok(sent[0].headers["x-openwhispr-capabilities"].split(",").includes("managed-anthropic"));
  assert.equal(sent[0].headers["x-api-key"], undefined);
  assert.ok(!JSON.stringify(await manager.getConfig(request())).includes("openwhispr-session"));

  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(anthropicRelay.send(body, cancelled.signal), { name: "AbortError" });
  assert.equal(sent.length, 1);
  status = 403;
  refusalCode = "FEATURE_BLOCKED";
  await assert.rejects(anthropicRelay.send(body), { status });
  assert.equal(sent[0].signal.aborted, false);
  refusalCode = "MANAGED_CONFIG_CHANGED";
  status = 409;
  config = anthropicConfig(4, 2);
  await assert.rejects(anthropicRelay.send(body), { status, code: refusalCode });
  assert.equal(sent[0].signal.aborted, false, "a version bump leaves accepted streams running");
  await manager.getConfig(chatRequest());
  await assert.rejects(anthropicRelay.send(body), { code: "MANAGED_CONFIG_CHANGED" });
  assert.equal(sent.length, 3, "a stale tool follow-up never dispatches again");

  status = 200;
  const next = await getRuntime();
  assert.equal(configCalls, 2, "the refusal refetches the envelope once");
  assert.deepEqual(
    snapshots.map((snapshot) => snapshot.config?.providers[0].version),
    [3, 4],
    "the refreshed envelope is broadcast, never an empty one"
  );
  await next.anthropicRelay.send(body);
  assert.equal(JSON.parse(sent[3].body).configVersion, 4);
  manager.clear();
  assert.ok(sent[3].signal.aborted);
  await assert.rejects(next.anthropicRelay.send(body), { name: "AbortError" });
  assert.equal(sent.length, 4);
});

test("relay refusals other than a removed or changed record fail only that call", async (t) => {
  let refusal = null;
  const harness = createAnthropicHarness(t, () =>
    refusal ? jsonResponse(refusal.body, refusal.status) : jsonResponse({})
  );
  const { anthropicRelay } = await harness.manager.resolveProvider(chatRequest());
  await anthropicRelay.send(relayBody);
  const cached = fs.readFileSync(harness.cachePath, "utf8");
  for (const [status, code] of [
    [403, "SSO_REQUIRED"],
    [403, "POLICY_UNRESOLVABLE"],
    [403, "PROVIDER_PILOT_DISABLED"],
    [401],
    [403],
    [409],
    [426],
    [429],
    [500],
  ]) {
    refusal = { status, body: { error: "secret upstream details", code } };
    await assert.rejects(anthropicRelay.send(relayBody), { status, code });
  }
  assert.equal(harness.sent[0].signal.aborted, false, "the open stream keeps running");
  // Only a broadcast can retire enterprise audio or stop a managed meeting.
  assert.equal(harness.snapshots.length, 1);
  assert.equal(fs.readFileSync(harness.cachePath, "utf8"), cached);
  assert.equal((await harness.manager.getConfig(chatRequest())).status, "current");
  assert.equal(harness.configCalls, 1);
  refusal = null;
  await anthropicRelay.send(relayBody);
  assert.equal(harness.sent.length, 11);
});

for (const [status, code] of [
  [404, "PROVIDER_NOT_CONFIGURED"],
  [403, "PROVIDER_NOT_ALLOWED"],
]) {
  test(`a ${code} relay refusal refetches the workspace envelope instead of emptying it`, async (t) => {
    let refused = false;
    const harness = createAnthropicHarness(t, () =>
      refused ? jsonResponse({ error: "secret upstream details", code }, status) : jsonResponse({})
    );
    const { anthropicRelay } = await harness.manager.resolveProvider(chatRequest());
    await anthropicRelay.send(relayBody);
    refused = true;
    // The workspace removed Anthropic; its other providers stay as they were.
    harness.config = { ...anthropicConfig(3, 2), providers: [] };
    // The first refusal also stops the other request sent under the same record.
    const settled = await Promise.allSettled([
      anthropicRelay.send(relayBody),
      anthropicRelay.send(relayBody),
    ]);
    assert.deepEqual(
      settled.map((result) => result.status),
      ["rejected", "rejected"]
    );
    assert.ok(settled.some((result) => result.reason?.code === code));
    assert.ok(harness.sent[0].signal.aborted, "streams sent under the refused record stop");
    await harness.manager.getConfig(chatRequest());
    assert.equal(harness.configCalls, 2, "concurrent refusals share one refetch");
    assert.equal(harness.snapshots.length, 2);
    assert.ok(
      harness.snapshots.every((snapshot) => snapshot.config !== null),
      "no refusal broadcasts an empty envelope that would claim nothing is enforced"
    );
    assert.deepEqual(harness.snapshots[1].config.providers, []);
    assert.equal(JSON.parse(fs.readFileSync(harness.cachePath, "utf8")).entries.length, 1);
  });
}

test("a relay refusal whose refetch is refused evicts with the enforcement it last held", async (t) => {
  let refused = false;
  const harness = createAnthropicHarness(t, () =>
    refused
      ? jsonResponse({ error: "secret upstream details", code: "PROVIDER_NOT_ALLOWED" }, 403)
      : jsonResponse({})
  );
  const { anthropicRelay } = await harness.manager.resolveProvider(chatRequest());
  await anthropicRelay.send(relayBody);
  refused = true;
  const fetchConfig = harness.manager.getConfig;
  // Membership was revoked: the config request is refused as well.
  harness.configStatus = 403;
  const settled = await Promise.allSettled([
    anthropicRelay.send(relayBody),
    anthropicRelay.send(relayBody),
  ]);
  assert.ok(settled.every((result) => result.status === "rejected"));
  await fetchConfig(chatRequest()).catch(() => {});
  const evictions = harness.snapshots.filter((snapshot) => snapshot.config === null);
  assert.ok(evictions.length >= 1);
  for (const eviction of evictions) {
    assert.equal(eviction.enforcementRequired, true);
    assert.ok(eviction.enforcedScopes.includes("chatIntelligence"));
  }
});

test("only removing Anthropic cancels open relay streams; version bumps block stale dispatches", async (t) => {
  const harness = createAnthropicHarness(t, () => jsonResponse({}));
  const { anthropicRelay } = await harness.manager.resolveProvider(chatRequest());
  await anthropicRelay.send(relayBody);
  // An Azure, Bedrock or certificate edit moves only the workspace generation.
  harness.config = anthropicConfig(3, 2);
  await harness.manager.getConfig(chatRequest({ forceRefresh: true }));
  assert.equal(harness.sent[0].signal.aborted, false);
  await anthropicRelay.send(relayBody);
  // Adding a model bumps Anthropic's record version: accepted streams keep running,
  // while stale dispatches on the old relay are rejected without hitting the network.
  harness.config = anthropicConfig(4, 3);
  await harness.manager.getConfig(chatRequest({ forceRefresh: true }));
  assert.equal(harness.sent[1].signal.aborted, false);
  await assert.rejects(anthropicRelay.send(relayBody), { code: "MANAGED_CONFIG_CHANGED" });
  // Removing Anthropic cancels open relay streams immediately.
  const next = await harness.manager.resolveProvider(chatRequest());
  await next.anthropicRelay.send(relayBody);
  harness.config = { ...anthropicConfig(4, 4), providers: [] };
  await harness.manager.getConfig(chatRequest({ forceRefresh: true }));
  assert.ok(harness.sent[2].signal.aborted);
  await assert.rejects(next.anthropicRelay.send(relayBody), { name: "AbortError" });
});

test("clearing one identity leaves another identity's relay requests running", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-anthropic-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const cachePath = path.join(tempDir, "config.json");
  const otherWorkspaceId = "44444444-4444-4444-8444-444444444444";
  const manager = createEnterpriseIdentityManager({
    cachePath,
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.12.3",
    tokenStore: { getState: () => ({ token: "openwhispr-session", generation: 4 }) },
    proxyFetch: async (url, { method, signal }) => {
      if (method === "GET") {
        const config = anthropicConfig();
        if (url.includes(otherWorkspaceId)) {
          config.workspaceId = otherWorkspaceId;
          config.identity.subject = `workspace:${otherWorkspaceId}`;
        }
        return jsonResponse({ data: config });
      }
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
    },
  });
  const relayFor = async (overrides) =>
    (await manager.resolveProvider(chatRequest(overrides))).anthropicRelay;
  const leaving = (await relayFor()).send(relayBody);
  const kept = (await relayFor({ workspaceId: otherWorkspaceId })).send(relayBody);
  const keptState = settles(kept);

  manager.clear({ keep: { accountId, workspaceId: otherWorkspaceId } });
  await assert.rejects(leaving, { name: "AbortError" });
  await flush();
  assert.equal(keptState.settled, false, "the kept identity's request keeps running");
  assert.deepEqual(
    JSON.parse(fs.readFileSync(cachePath, "utf8")).entries.map((entry) => entry.workspaceId),
    [otherWorkspaceId]
  );

  manager.clear();
  await assert.rejects(kept, { name: "AbortError" });
});

test("token-rotation clear preserves active Anthropic relay streams while evicting cache", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-anthropic-rot-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const cachePath = path.join(tempDir, "config.json");
  let generation = 4;
  let token = "token-1";
  let resolveRelay;
  const manager = createEnterpriseIdentityManager({
    cachePath,
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.12.3",
    tokenStore: { getState: () => ({ token, generation }) },
    proxyFetch: async (_url, { method, signal }) => {
      if (method === "GET") return jsonResponse({ data: anthropicConfig() });
      return new Promise((resolve, reject) => {
        resolveRelay = () => resolve(jsonResponse({ ok: true }));
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });
  const { anthropicRelay } = await manager.resolveProvider(chatRequest());
  const active = anthropicRelay.send(relayBody);
  const state = settles(active);

  generation = 5;
  token = "token-2";
  manager.clear({ preserveActiveStreams: true });
  await flush();
  assert.equal(state.settled, false, "routine token rotation keeps active relay streams alive");
  resolveRelay();
  const response = await active;
  assert.equal(response.ok, true);

  // Sign-out clear without preserveActiveStreams still aborts active streams.
  const { anthropicRelay: nextRelay } = await manager.resolveProvider(
    chatRequest({ expectedAuthGeneration: 5 })
  );
  const nextActive = nextRelay.send(relayBody);
  manager.clear();
  await assert.rejects(nextActive, { name: "AbortError" });
});

test("refreshing an Anthropic record with mode disabled aborts active relay streams", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-anthropic-disabled-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  let config = anthropicConfig();
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.12.3",
    tokenStore: { getState: () => ({ token: "openwhispr-session", generation: 4 }) },
    proxyFetch: async (_url, { method, signal }) => {
      if (method === "GET") return jsonResponse({ data: config });
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
    },
  });
  const { anthropicRelay } = await manager.resolveProvider(chatRequest());
  const active = anthropicRelay.send(relayBody);

  config = {
    ...anthropicConfig(),
    generation: 2,
    providers: [{ ...anthropicConfig().providers[0], mode: "disabled" }],
  };
  await manager.getConfig({ ...request(), forceRefresh: true });
  await assert.rejects(active, { name: "AbortError" });
});

test("stream preserved across routine token rotation still aborts when Anthropic is later disabled", async (t) => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-anthropic-rot-disable-"));
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  let generation = 4;
  let token = "token-1";
  let config = anthropicConfig();
  const manager = createEnterpriseIdentityManager({
    cachePath: path.join(tempDir, "config.json"),
    getApiUrl: () => "https://api.example.com",
    getAppVersion: () => "1.12.3",
    tokenStore: { getState: () => ({ token, generation }) },
    proxyFetch: async (_url, { method, signal }) => {
      if (method === "GET") return jsonResponse({ data: config });
      return new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
    },
  });
  const { anthropicRelay } = await manager.resolveProvider(chatRequest());
  const active = anthropicRelay.send(relayBody);

  // Routine token rotation preserves active stream.
  generation = 5;
  token = "token-2";
  manager.clear({ preserveActiveStreams: true });
  await flush();

  // Admin subsequently disables Anthropic; next config refresh under token-2 aborts the preserved stream.
  config = {
    ...anthropicConfig(),
    generation: 2,
    providers: [{ ...anthropicConfig().providers[0], mode: "disabled" }],
  };
  await manager.getConfig({ ...request({ expectedAuthGeneration: 5 }), forceRefresh: true });
  await assert.rejects(active, { name: "AbortError" });
});

test("mapEnterpriseError maps non-HTTP Anthropic errors and wrapped fetch timeouts accurately", () => {
  const { mapEnterpriseError } = require("../../src/helpers/enterpriseProviderErrors");
  const internal = mapEnterpriseError("anthropic", new Error("Managed Anthropic stream failed"));
  assert.equal(internal.messageKey, "common.managedConfigUnavailable");
  assert.notEqual(internal.code, "NETWORK_ERROR");

  const wrappedTimeout = mapEnterpriseError(
    "anthropic",
    Object.assign(new Error("fetch failed"), {
      name: "AI_APICallError",
      cause: Object.assign(new Error("headers timeout"), { code: "UND_ERR_HEADERS_TIMEOUT" }),
    })
  );
  assert.equal(wrappedTimeout.messageKey, "providerErrors.timeout");
  assert.equal(wrappedTimeout.retryable, true);

  const aborted = mapEnterpriseError("anthropic", new DOMException("Aborted", "AbortError"));
  assert.equal(aborted.code, "TRANSCRIPTION_CANCELLED");
  assert.notEqual(aborted.messageKey, "providerErrors.unreachable");
});

test("mapEnterpriseError maps Anthropic relay refusals without leaking upstream details", () => {
  const { mapEnterpriseError } = require("../../src/helpers/enterpriseProviderErrors");
  const cases = [
    [{ status: 409, code: "MANAGED_CONFIG_CHANGED" }, "common.managedConfigLoading", true],
    [{ status: 403, code: "SSO_REQUIRED" }, "enterprise.audio.errors.ssoRequired", undefined],
    [{ status: 401, code: "AUTH_EXPIRED" }, "enterprise.audio.errors.signInRequired", undefined],
    [{ status: 426, code: "UPDATE_REQUIRED" }, "models.policy.versionBlocked", undefined],
    [{ status: 429, code: "rate_limit_error" }, "providerErrors.rateLimited", true],
    [{ status: 529, code: "overloaded_error" }, "providerErrors.unavailable", true],
    [{ status: 413, code: "PROMPT_TOO_LONG" }, "providerErrors.requestTooLarge", undefined],
    [{ status: 400, code: "invalid_request_error" }, "providerErrors.badRequest", undefined],
    [{ status: 403, code: "MODEL_NOT_ALLOWED" }, "common.policyAiProcessingRestricted", undefined],
    [
      { status: 404, code: "PROVIDER_NOT_CONFIGURED" },
      "common.managedConfigUnavailable",
      undefined,
    ],
  ];
  for (const [errProps, expectedKey, expectedRetryable] of cases) {
    const err = Object.assign(new Error("SECRET_UPSTREAM_BODY_DO_NOT_LEAK"), errProps);
    const mapped = mapEnterpriseError("anthropic", err);
    assert.equal(mapped.messageKey, expectedKey);
    assert.equal(mapped.retryable, expectedRetryable);
    assert.ok(!mapped.message.includes("SECRET_UPSTREAM_BODY"));
  }
});
