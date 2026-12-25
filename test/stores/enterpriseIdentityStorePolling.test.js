const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const RECHECK = 15 * 60 * 1000;
const identity = { accountId: "account-a", workspaceId: "workspace-a", authGeneration: 1 };
const refused = (code) => ({
  ...identity,
  success: false,
  status: "error",
  code,
  error: "refused",
  enforcementRequired: false,
  enforcedScopes: [],
  enforcedAudioOperations: [],
});
// An Enterprise workspace whose administrator has set up no provider yet.
const enterprise = {
  ...identity,
  success: true,
  status: "network",
  config: { workspaceId: "workspace-a", version: 1, generation: 1, providers: [] },
};

// The store after its first answer for an account no policy manages, with its
// five-minute timer, focus listener and main's broadcasts in the test's hands.
async function boot(t, firstAnswer = refused("ENTERPRISE_REQUIRED")) {
  const h = { answer: firstAnswer, requests: 0, now: Date.parse("2026-11-19T12:00:00.000Z") };
  installBrowserGlobals(t, {
    window: {
      addEventListener: (type, listener) => type === "focus" && (h.focus = listener),
      setInterval: (callback) => ((h.tick = callback), 1),
      setTimeout: (callback, delay) => ((h.expiry = { callback, delay }), 2),
      clearTimeout: () => {
        h.expiry = undefined;
      },
      electronAPI: {
        onManagedEnterpriseConfigChanged: (callback) => ((h.notify = callback), () => {}),
        onEnterpriseAudioTestRequested: (callback) => ((h.link = callback), () => {}),
        getManagedEnterpriseConfig: async () => {
          h.requests += 1;
          return h.answer;
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-identity-polling-" });
  h.policy = (await vite.ssrLoadModule("/stores/policyStore.ts")).usePolicyStore;
  const { useEnterpriseIdentityStore, refreshEnterpriseIdentityForUse, getManagedScopeResolution } =
    await vite.ssrLoadModule("/stores/enterpriseIdentityStore.ts");
  h.beforeUse = refreshEnterpriseIdentityForUse;
  h.resolve = getManagedScopeResolution;
  h.store = useEnterpriseIdentityStore;
  t.mock.method(Date, "now", () => h.now);
  h.policy.setState({ status: "unmanaged" });
  await useEnterpriseIdentityStore.getState().refresh("account-a", "workspace-a", 1);
  // Lets the answer to a request the timer or a listener started land.
  h.settle = () => new Promise((resolve) => setImmediate(resolve));
  return h;
}

test("an idle non-Enterprise workspace rechecks at the refusal expiry between periodic ticks", async (t) => {
  const h = await boot(t);
  h.tick();
  h.focus();
  h.now += RECHECK - 1;
  h.tick();
  assert.equal(h.requests, 1);

  assert.equal(h.expiry.delay, 1);
  h.now += 1;
  h.expiry.callback();
  assert.equal(h.requests, 2);
  await h.settle();
  h.tick();
  h.focus();
  assert.equal(h.requests, 2);
});

test("an account a policy starts managing asks at once and keeps the five-minute refresh", async (t) => {
  const h = await boot(t);
  h.tick();
  assert.equal(h.requests, 1);

  h.policy.setState({ status: "managed" });
  assert.equal(h.requests, 2);
  await h.settle();
  h.tick();
  assert.equal(h.requests, 3);
});

test("an administrator's device-test link asks at once", async (t) => {
  const h = await boot(t);
  h.tick();
  assert.equal(h.requests, 1);

  h.link();
  assert.equal(h.requests, 2);
});

test("an outage or an Enterprise workspace keeps the refresh; another window's answer ends it", async (t) => {
  const h = await boot(t, refused("MANAGED_CONFIG_FAILED"));
  h.tick();
  await h.settle();
  h.answer = enterprise;
  h.focus();
  await h.settle();
  h.tick();
  await h.settle();
  assert.equal(h.requests, 4);

  h.notify({ ...refused("ENTERPRISE_REQUIRED"), config: null });
  h.tick();
  h.focus();
  assert.equal(h.requests, 4);
});

test("active use and focus share a five-minute background recheck without blocking", async (t) => {
  const h = await boot(t);
  h.now += 5 * 60_000 - 1;
  h.focus();
  assert.equal(h.beforeUse(), undefined);
  assert.equal(h.requests, 1);

  h.now += 1;
  h.tick();
  assert.equal(h.requests, 1);
  const reply = Promise.withResolvers();
  h.answer = reply.promise;
  h.focus();
  // Confirmed non-Enterprise workspace rechecks in the background so a stalled
  // enterprise-providers call never blocks dictation or actions.
  assert.equal(h.beforeUse(), undefined);
  assert.equal(h.requests, 2);
  reply.resolve({
    ...enterprise,
    config: {
      ...enterprise.config,
      providers: [
        {
          provider: "bedrock",
          mode: "managed_required",
          allowManualSetup: false,
          version: 1,
          config: { scopeDefaults: { dictationCleanup: "managed-model" } },
        },
      ],
    },
  });
  await h.settle();
  assert.equal(h.resolve("dictationCleanup", "manual").kind, "managed");
});

test("confirmed non-Enterprise workspace triggers background recheck after 5 min idle without blocking", async (t) => {
  const h = await boot(t);
  h.now += 5 * 60_000;
  const stalled = Promise.withResolvers();
  h.answer = stalled.promise;
  // Returns immediately even while the enterprise-providers fetch is stalled.
  assert.equal(h.beforeUse(), undefined);
  assert.equal(h.requests, 2);
  // A second call while the background recheck is still in flight does not
  // block or issue a duplicate request.
  assert.equal(h.beforeUse(), undefined);
  assert.equal(h.requests, 2);
  stalled.resolve(refused("ENTERPRISE_REQUIRED"));
  await h.settle();
});

test("managed policy or managed scopes still block refreshEnterpriseIdentityForUse while pending", async (t) => {
  const h = await boot(t);
  const reply = Promise.withResolvers();
  h.answer = reply.promise;
  // Policy becoming managed starts an immediate refresh that active use must await.
  h.policy.setState({
    status: "managed",
    appVersion: "1.12.0",
    policy: {
      llm: { allowedModes: ["enterprise"], allowedEnterpriseProviders: ["bedrock"] },
    },
  });
  const routing = h.beforeUse();
  assert.ok(routing);
  assert.equal(h.requests, 2);
  reply.resolve({
    ...enterprise,
    config: {
      ...enterprise.config,
      providers: [
        {
          provider: "bedrock",
          mode: "managed_required",
          allowManualSetup: false,
          version: 1,
          config: { scopeDefaults: { dictationCleanup: "managed-model" } },
        },
      ],
    },
  });
  await routing;
  assert.equal(h.resolve("dictationCleanup", "manual").kind, "managed");
});

test("a transient failure after a device-test link restores ordinary focus retries", async (t) => {
  const h = await boot(t);
  h.answer = refused("MANAGED_CONFIG_FAILED");
  h.link();
  await h.settle();
  h.answer = enterprise;
  h.focus();
  assert.equal(h.requests, 3);
});

test("a policy that recovers from an error into managed fetches providers immediately", async (t) => {
  const h = await boot(t);
  h.policy.setState({ status: "error" });
  h.policy.setState({ status: "managed" });
  assert.equal(h.requests, 2);
});

test("changing workspace while an active route checks its provider cancels that operation", async (t) => {
  const h = await boot(t);
  const reply = Promise.withResolvers();
  h.answer = reply.promise;
  void h.store.getState().refresh("account-a", "workspace-b", 1);
  const routing = h.beforeUse();
  assert.ok(routing);
  h.store.getState().clear();
  reply.resolve({ ...enterprise, workspaceId: "workspace-b" });
  await assert.rejects(routing, { name: "AbortError" });
});

test("an unseen workspace waits for its first provider envelope before choosing a text route", async (t) => {
  const h = await boot(t);
  const response = Promise.withResolvers();
  h.answer = response.promise;
  const refresh = h.store.getState().refresh("account-a", "workspace-b", 1);
  const routing = h.beforeUse();
  assert.ok(routing);
  response.resolve({
    ...enterprise,
    workspaceId: "workspace-b",
    config: {
      ...enterprise.config,
      workspaceId: "workspace-b",
      providers: [
        {
          provider: "anthropic",
          mode: "managed_required",
          allowManualSetup: false,
          version: 1,
          config: { allowedModels: ["company"], scopeDefaults: { dictationCleanup: "company" } },
        },
      ],
    },
  });
  await Promise.all([routing, refresh]);
  assert.equal(h.resolve("dictationCleanup", "manual").provider, "anthropic");
});

test("a routine refresh of an answered workspace never holds a request back", async (t) => {
  const h = await boot(t, enterprise);
  const response = Promise.withResolvers();
  h.answer = response.promise;
  // A poll or focus refresh keeps the answer it already holds.
  const polling = h.store.getState().refresh("account-a", "workspace-a", 1, true);
  assert.equal(h.beforeUse(), undefined);
  response.resolve(enterprise);
  await polling;
});

test("a token rotation while a first answer loads does not cancel the request", async (t) => {
  const h = await boot(t, enterprise);
  const first = Promise.withResolvers();
  h.answer = first.promise;
  const refresh = h.store.getState().refresh("account-a", "workspace-b", 1);
  const routing = h.beforeUse();
  assert.ok(routing);
  const rotated = h.store.getState().refresh("account-a", "workspace-b", 2);
  first.resolve({
    ...enterprise,
    workspaceId: "workspace-b",
    config: { ...enterprise.config, workspaceId: "workspace-b" },
  });
  await Promise.all([refresh, rotated]);
  await routing;
});
