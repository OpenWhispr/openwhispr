const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  createWorkspacePolicyManager,
  isScreenContextBlocked,
} = require("../../src/helpers/workspacePolicyManager");

const validPolicy = (updatedAt = "2026-08-05T00:00:00.000Z") => ({
  data: {
    managed: true,
    policy: {
      version: 1,
      transcription: { allowedModes: ["local"], allowedByokProviders: [] },
      llm: { allowedModes: ["local"], allowedByokProviders: [], allowedEnterpriseProviders: [] },
      features: { agentEnabled: false, webSearchEnabled: false },
      sharing: { externalLinkSharing: "disabled" },
      dataRetention: {
        audioRetentionMaxDays: 30,
        localHistoryMode: "always_off",
        cloudBackupAllowed: false,
      },
      minAppVersion: "1.8.1",
    },
    policyUpdatedAt: updatedAt,
  },
});

function response(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setup(proxyFetch, overrides = {}) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-policy-manager-"));
  const cachePath = path.join(tempDir, "workspace-policy.json");
  const tokenState = { token: "token-a", generation: 1 };
  const broadcasts = [];
  const manager = createWorkspacePolicyManager({
    cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch,
    tokenStore: { getState: () => ({ ...tokenState }) },
    broadcast: (snapshot) => broadcasts.push(snapshot),
    logger: { error() {}, warn() {} },
    requestTimeoutMs: 20,
    successfulRefreshMs: 0,
    minimumAttemptIntervalMs: 0,
    ...overrides,
  });
  return {
    manager,
    cachePath,
    tokenState,
    broadcasts,
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
}

test("caches authoritative unmanaged verdicts for offline startup", async (t) => {
  let online = true;
  const context = setup(async (_url, init) => {
    assert.equal(init.headers["x-openwhispr-policy-version"], "1");
    assert.equal(init.headers["x-openwhispr-version"], "1.8.1");
    if (!online) throw new Error("offline");
    return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
  });
  t.after(context.cleanup);

  const first = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  online = false;
  const second = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });

  assert.equal(first.managed, false);
  assert.equal(second.success, true);
  assert.equal(second.status, "cached");
  assert.equal(second.managed, false);
});

test("renderer account labels do not override credential-bound cache identity", async (t) => {
  let online = true;
  const context = setup(async () => {
    if (!online) throw new Error("offline");
    return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
  });
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "renderer-label-a", expectedAuthGeneration: 1 });
  online = false;
  const cached = await context.manager.getPolicy({
    accountId: "renderer-label-b",
    expectedAuthGeneration: 1,
  });

  assert.equal(cached.success, true);
  assert.equal(cached.status, "cached");
  assert.equal(cached.accountId, "renderer-label-b");
});

test("legacy cookie-authenticated callers cache unmanaged policy by the credential used", async (t) => {
  let online = true;
  const context = setup(async (_url, init) => {
    assert.equal(init.headers.Cookie, "session=legacy-account");
    assert.equal(init.headers.Authorization, undefined);
    if (!online) throw new Error("offline");
    return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
  });
  t.after(context.cleanup);
  context.tokenState.token = null;

  const request = {
    accountId: "legacy-account",
    expectedAuthGeneration: 1,
    authHeaders: { Cookie: "session=legacy-account" },
  };
  const first = await context.manager.getPolicy(request);
  online = false;
  const cached = await context.manager.getPolicy(request);

  assert.equal(first.managed, false);
  assert.equal(cached.success, true);
  assert.equal(cached.status, "cached");
});

test("accepts and caches the API's legacy-compatible unmanaged default-policy envelope", async (t) => {
  const defaultPolicy = {
    version: 1,
    transcription: {
      allowedModes: ["openwhispr", "providers", "local", "self-hosted"],
      allowedByokProviders: ["openai", "groq", "xai", "mistral", "corti", "tinfoil"],
    },
    llm: {
      allowedModes: ["openwhispr", "providers", "local", "self-hosted", "enterprise"],
      allowedByokProviders: ["openai", "anthropic", "gemini", "groq", "tinfoil", "corti"],
      allowedEnterpriseProviders: ["bedrock", "azure", "vertex"],
    },
    features: { agentEnabled: true, webSearchEnabled: true },
    sharing: { externalLinkSharing: "allowed" },
    dataRetention: {
      audioRetentionMaxDays: null,
      localHistoryMode: "user_choice",
      cloudBackupAllowed: true,
    },
    minAppVersion: null,
  };
  let online = true;
  const context = setup(async () => {
    if (!online) throw new Error("offline");
    return response(200, {
      data: { managed: false, policy: defaultPolicy, policyUpdatedAt: null },
    });
  });
  t.after(context.cleanup);

  const first = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  online = false;
  const cached = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });

  assert.equal(first.success, true);
  assert.equal(first.managed, false);
  assert.deepEqual(first.policy, defaultPolicy);
  assert.equal(cached.status, "cached");
  assert.equal(cached.managed, false);
  assert.deepEqual(cached.policy, defaultPolicy);
});

test("treats 404 and 501 policy endpoints as authoritative legacy unmanaged servers", async (t) => {
  for (const status of [404, 501]) {
    const context = setup(async () => response(status, { error: "unsupported" }));
    t.after(context.cleanup);
    const result = await context.manager.getPolicy({
      accountId: `account-${status}`,
      expectedAuthGeneration: 1,
    });
    assert.equal(result.success, true, String(status));
    assert.equal(result.managed, false, String(status));
    assert.equal(result.endpointSupported, false, String(status));
  }
});

test("a 404 cannot replace an in-memory managed last-good policy", async (t) => {
  const responses = [response(200, validPolicy()), response(404, { error: "not found" })];
  const context = setup(async () => responses.shift());
  t.after(context.cleanup);

  const managed = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  const fallback = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });

  assert.equal(fallback.status, "cached");
  assert.equal(fallback.managed, true);
  assert.deepEqual(fallback.policy, managed.policy);
  assert.equal(fallback.policyUpdatedAt, managed.policyUpdatedAt);
  assert.equal(context.broadcasts.length, 1);
});

test("a 501 after restart cannot replace a disk-cached managed last-good policy", async (t) => {
  const context = setup(async () => response(200, validPolicy()));
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };
  await context.manager.getPolicy(request);

  const restarted = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => response(501, { error: "not implemented" }),
    tokenStore: { getState: () => ({ ...context.tokenState }) },
    logger: { error() {}, warn() {} },
  });
  const fallback = await restarted.getPolicy(request);

  const offlineRestart = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => {
      throw new Error("offline");
    },
    tokenStore: { getState: () => ({ ...context.tokenState }) },
    logger: { error() {}, warn() {} },
  });
  const cached = await offlineRestart.getPolicy(request);

  assert.equal(fallback.status, "cached");
  assert.equal(fallback.managed, true);
  assert.equal(cached.managed, true);
  assert.deepEqual(cached.policy, fallback.policy);
  assert.equal(cached.policyUpdatedAt, fallback.policyUpdatedAt);
});

test("reuses a successful managed policy for five minutes, then accepts an update", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const initial = validPolicy("2026-08-05T00:00:00.000Z");
  const updated = validPolicy("2026-08-05T00:05:00.000Z");
  updated.data.policy.features.agentEnabled = true;
  const responses = [response(200, initial), response(200, updated)];
  const context = setup(
    async () => {
      requestCount += 1;
      return responses.shift();
    },
    { now: () => currentTime, successfulRefreshMs: 300_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  const first = await context.manager.getPolicy(request);
  currentTime = 299_999;
  const fresh = await context.manager.getPolicy(request);
  currentTime = 300_000;
  const refreshed = await context.manager.getPolicy(request);

  assert.equal(first.policy.features.agentEnabled, false);
  assert.equal(fresh.policy.features.agentEnabled, false);
  assert.equal(refreshed.policy.features.agentEnabled, true);
  assert.equal(requestCount, 2);
  assert.equal(context.broadcasts.length, 2);
});

test("a refresh after a server refusal skips the freshness window, not the throttle", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const updated = validPolicy("2026-08-05T00:05:00.000Z");
  updated.data.policy.features.meetingRecordingEnabled = false;
  const responses = [response(200, validPolicy()), response(200, updated)];
  const context = setup(
    async (_url, init) => {
      // Chromium's HTTP cache would otherwise answer within max-age=300.
      assert.equal(init.cache, "no-store");
      requestCount += 1;
      return responses.shift();
    },
    { now: () => currentTime, successfulRefreshMs: 300_000, minimumAttemptIntervalMs: 5_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  currentTime = 1_000;
  const throttled = await context.manager.getPolicy({ ...request, refresh: true });
  currentTime = 5_000;
  const refreshed = await context.manager.getPolicy({ ...request, refresh: true });

  assert.equal(throttled.policy.features.meetingRecordingEnabled, undefined);
  assert.equal(refreshed.policy.features.meetingRecordingEnabled, false);
  assert.equal(requestCount, 2);
  assert.equal(context.broadcasts.at(-1).policy.features.meetingRecordingEnabled, false);
});

test("refreshes a managed identity to authoritative unmanaged after five minutes", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const responses = [
    response(200, validPolicy()),
    response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } }),
  ];
  const context = setup(
    async () => {
      requestCount += 1;
      return responses.shift();
    },
    { now: () => currentTime, successfulRefreshMs: 300_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  assert.equal((await context.manager.getPolicy(request)).managed, true);
  currentTime = 299_999;
  assert.equal((await context.manager.getPolicy(request)).managed, true);
  currentTime = 300_000;
  assert.equal((await context.manager.getPolicy(request)).managed, false);
  assert.equal(requestCount, 2);
  assert.equal(context.broadcasts.length, 2);
});

test("reuses an unmanaged verdict for fifteen minutes; a managed one goes back to five", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const responses = [
    response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } }),
    response(200, validPolicy("2026-08-05T00:15:00.000Z")),
    response(200, validPolicy("2026-08-05T00:20:00.000Z")),
  ];
  const context = setup(
    async () => {
      requestCount += 1;
      return responses.shift();
    },
    { now: () => currentTime, successfulRefreshMs: 300_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  assert.equal((await context.manager.getPolicy(request)).managed, false);
  currentTime = 899_999;
  assert.equal((await context.manager.getPolicy(request)).managed, false);
  assert.equal(requestCount, 1);
  currentTime = 900_000;
  assert.equal((await context.manager.getPolicy(request)).managed, true);
  currentTime = 1_199_999;
  await context.manager.getPolicy(request);
  assert.equal(requestCount, 2);
  currentTime = 1_200_000;
  await context.manager.getPolicy(request);
  assert.equal(requestCount, 3);
});

test("a server refusal or a new sign-in reads past a fresh unmanaged verdict", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const context = setup(
    async () => {
      requestCount += 1;
      return requestCount === 2
        ? response(200, validPolicy())
        : response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
    },
    { now: () => currentTime, successfulRefreshMs: 300_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  currentTime = 600_000;
  await context.manager.getPolicy(request);
  assert.equal(requestCount, 1);
  assert.equal((await context.manager.getPolicy({ ...request, refresh: true })).managed, true);
  assert.equal(requestCount, 2);

  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  const signedIn = await context.manager.getPolicy({
    accountId: "account-b",
    expectedAuthGeneration: 2,
  });
  assert.equal(signedIn.managed, false);
  assert.equal(requestCount, 3);
});

test("a failed forced read preserves the offline verdict and retries before its unmanaged TTL", async (t) => {
  let now = 0;
  const replies = [
    response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } }),
    response(503, {}),
    response(200, validPolicy()),
  ];
  const context = setup(async () => replies.shift(), {
    now: () => now,
    successfulRefreshMs: 300_000,
  });
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };
  assert.equal((await context.manager.getPolicy(request)).managed, false);
  now = 60_000;
  assert.equal((await context.manager.getPolicy({ ...request, refresh: true })).status, "cached");
  now = 300_000;
  assert.equal((await context.manager.getPolicy(request)).managed, true);
});

test("cached errors do not extend successful policy freshness", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const updated = validPolicy("2026-08-05T00:05:00.000Z");
  updated.data.policy.features.agentEnabled = true;
  const context = setup(
    async () => {
      requestCount += 1;
      if (requestCount === 1) return response(200, validPolicy());
      if (requestCount === 2) throw new Error("offline");
      return response(200, updated);
    },
    { now: () => currentTime, successfulRefreshMs: 300_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  currentTime = 300_000;
  assert.equal((await context.manager.getPolicy(request)).status, "cached");
  currentTime = 300_001;
  const recovered = await context.manager.getPolicy(request);

  assert.equal(recovered.policy.features.agentEnabled, true);
  assert.equal(requestCount, 3);
});

test("known-managed unsupported fallbacks do not extend successful freshness", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const updated = validPolicy("2026-08-05T00:05:00.000Z");
  updated.data.policy.features.agentEnabled = true;
  const context = setup(
    async () => {
      requestCount += 1;
      if (requestCount === 1) return response(200, validPolicy());
      if (requestCount === 2) return response(404, { error: "not found" });
      return response(200, updated);
    },
    { now: () => currentTime, successfulRefreshMs: 300_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  currentTime = 300_000;
  const fallback = await context.manager.getPolicy(request);
  currentTime = 300_001;
  const recovered = await context.manager.getPolicy(request);

  assert.equal(fallback.status, "cached");
  assert.equal(fallback.managed, true);
  assert.equal(recovered.policy.features.agentEnabled, true);
  assert.equal(requestCount, 3);
});

test("throttles sequential focus refreshes after a fallback", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const updated = validPolicy("2026-08-05T00:05:00.000Z");
  updated.data.policy.features.agentEnabled = true;
  const context = setup(
    async () => {
      requestCount += 1;
      if (requestCount === 1) return response(200, validPolicy());
      if (requestCount <= 2) throw new Error("offline");
      return response(200, updated);
    },
    {
      now: () => currentTime,
      successfulRefreshMs: 300_000,
      minimumAttemptIntervalMs: 5_000,
    }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  currentTime = 300_000;
  assert.equal((await context.manager.getPolicy(request)).status, "cached");
  currentTime = 300_001;
  assert.equal((await context.manager.getPolicy(request)).status, "cached");
  assert.equal(requestCount, 2);

  currentTime = 305_002;
  const recovered = await context.manager.getPolicy(request);
  assert.equal(recovered.policy.features.agentEnabled, true);
  assert.equal(requestCount, 3);
});

test("a stale managed HTTP response cannot replace a newer disk policy after restart", async (t) => {
  const context = setup(async () => response(200, validPolicy("2026-08-05T00:10:00.000Z")));
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };
  const newer = await context.manager.getPolicy(request);

  const restartedBroadcasts = [];
  const restarted = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => response(200, validPolicy("2026-08-05T00:05:00.000Z")),
    tokenStore: { getState: () => ({ ...context.tokenState }) },
    broadcast: (snapshot) => restartedBroadcasts.push(snapshot),
    logger: { error() {}, warn() {} },
  });
  const result = await restarted.getPolicy(request);

  assert.equal(result.managed, true);
  assert.equal(result.policyUpdatedAt, newer.policyUpdatedAt);
  assert.equal(result.status, "current");
  assert.equal(restartedBroadcasts.length, 0);
});

test("times out a policy request and returns a matching cache when available", async (t) => {
  let hang = false;
  const context = setup(async (_url, init) => {
    if (!hang)
      return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
    });
  });
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  hang = true;

  const result = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  assert.equal(result.success, true);
  assert.equal(result.status, "cached");
});

test("a delayed account A response cannot mutate state after credentials switch to B", async (t) => {
  let resolveRequest;
  const context = setup(() => new Promise((resolve) => (resolveRequest = resolve)), {
    requestTimeoutMs: 1000,
  });
  t.after(context.cleanup);

  const pending = context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  resolveRequest(response(200, validPolicy()));
  const result = await pending;

  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.equal(context.broadcasts.length, 0);
});

test("deduplicates concurrent window requests and broadcasts one authoritative snapshot", async (t) => {
  let calls = 0;
  let resolveRequest;
  const context = setup(() => {
    calls += 1;
    return new Promise((resolve) => (resolveRequest = resolve));
  });
  t.after(context.cleanup);

  const first = context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  const second = context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  resolveRequest(response(200, validPolicy()));
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(calls, 1);
  assert.equal(firstResult.revision, secondResult.revision);
  assert.equal(context.broadcasts.length, 1);
});

test("rejects an older policy response instead of downgrading main or cache state", async (t) => {
  const responses = [
    response(200, validPolicy("2026-08-05T02:00:00.000Z")),
    response(200, validPolicy("2026-08-05T01:00:00.000Z")),
  ];
  const context = setup(async () => responses.shift());
  t.after(context.cleanup);

  const newest = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  const stale = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });

  assert.equal(stale.policyUpdatedAt, newest.policyUpdatedAt);
  assert.equal(stale.revision, newest.revision);
  assert.equal(context.broadcasts.length, 1);
});

test("invalid managed policy fails closed and broadcasts only the error state", async (t) => {
  const malformed = validPolicy();
  malformed.data.policy.version = 2;
  const context = setup(async () => response(200, malformed));
  t.after(context.cleanup);

  const result = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  assert.equal(result.success, false);
  assert.equal(result.code, "POLICY_UNRESOLVABLE");
  assert.equal(context.broadcasts.length, 1);
  assert.equal(context.broadcasts[0].success, false);
  assert.equal(context.broadcasts[0].code, "POLICY_UNRESOLVABLE");
});

test("a first policy-enabled offline launch remains unavailable without a policy verdict", async (t) => {
  const context = setup(async () => {
    throw new Error("offline");
  });
  t.after(context.cleanup);

  const result = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });

  assert.equal(result.success, false);
  assert.equal(result.status, "error");
  assert.equal(result.code, "POLICY_UNAVAILABLE");
  assert.equal(context.broadcasts.length, 0);
});

test("HTTP policy denials and malformed success payloads remain unavailable", async (t) => {
  for (const proxyFetch of [
    async () => response(403, { error: "managed policy denied", code: "POLICY_DENIED" }),
    async () => response(200, { data: { managed: true, policy: null } }),
  ]) {
    const context = setup(proxyFetch);
    t.after(context.cleanup);
    const result = await context.manager.getPolicy({
      accountId: "account-a",
      expectedAuthGeneration: 1,
    });
    assert.equal(result.success, false);
    assert.equal(result.status, "error");
  }
});

test("a positive managed-unresolvable signal cannot reuse an unmanaged cache", async (t) => {
  for (const failedResponse of [
    response(503, {
      error: "Organization policy could not be resolved.",
      code: "POLICY_UNRESOLVABLE",
    }),
    response(200, { data: { managed: true, policy: null, policyUpdatedAt: null } }),
  ]) {
    const responses = [
      response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } }),
      failedResponse,
    ];
    const context = setup(async () => responses.shift());
    t.after(context.cleanup);
    const request = { accountId: "account-a", expectedAuthGeneration: 1 };

    const unmanaged = await context.manager.getPolicy(request);
    const transitioned = await context.manager.getPolicy(request);

    assert.equal(unmanaged.success, true);
    assert.equal(unmanaged.managed, false);
    assert.equal(transitioned.success, false);
    assert.equal(transitioned.status, "error");
    assert.equal(transitioned.code, "POLICY_UNRESOLVABLE");
  }
});

test("an unresolvable session can't fall back to its unmanaged verdict on a later failure", async (t) => {
  for (const laterFailure of [
    () => {
      throw new Error("offline");
    },
    () => response(503, { error: "Service unavailable" }),
  ]) {
    const responses = [
      () => response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } }),
      () =>
        response(503, {
          error: "Organization policy could not be resolved.",
          code: "POLICY_UNRESOLVABLE",
        }),
      laterFailure,
    ];
    const context = setup(async () => responses.shift()());
    t.after(context.cleanup);
    const request = { accountId: "account-a", expectedAuthGeneration: 1, refresh: true };

    assert.equal((await context.manager.getPolicy(request)).success, true);
    assert.equal((await context.manager.getPolicy(request)).code, "POLICY_UNRESOLVABLE");
    const later = await context.manager.getPolicy(request);
    assert.equal(later.success, false);
    assert.equal(later.code, "POLICY_UNRESOLVABLE");
  }
});

test("a managed cache remains fail-closed during an unresolvable refresh", async (t) => {
  const responses = [
    response(200, validPolicy()),
    response(503, {
      error: "Organization policy could not be resolved.",
      code: "POLICY_UNRESOLVABLE",
    }),
  ];
  const context = setup(async () => responses.shift());
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  const managed = await context.manager.getPolicy(request);
  const fallback = await context.manager.getPolicy(request);

  assert.equal(fallback.success, true);
  assert.equal(fallback.status, "cached");
  assert.equal(fallback.managed, true);
  assert.deepEqual(fallback.policy, managed.policy);
});

test("a first-ever unresolvable verdict still fails closed after restart", async (t) => {
  const context = setup(async () =>
    response(503, {
      error: "Organization policy could not be resolved.",
      code: "POLICY_UNRESOLVABLE",
    })
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  const unresolvable = await context.manager.getPolicy(request);
  assert.equal(unresolvable.success, false);
  assert.equal(unresolvable.code, "POLICY_UNRESOLVABLE");

  // Nothing was ever cached for this identity, so the marker is the only thing
  // on disk standing between a restart and a fail-open on an unsupported route.
  const restarted = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => response(404, { error: "Not found" }),
    tokenStore: { getState: () => ({ ...context.tokenState }) },
    logger: { error() {}, warn() {} },
  });
  const afterRestart = await restarted.getPolicy(request);

  assert.equal(afterRestart.success, false);
  assert.equal(afterRestart.code, "POLICY_UNRESOLVABLE");
});

test("a managed-unresolvable signal survives throttling, other windows, and restart", async (t) => {
  let currentTime = 0;
  let requestCount = 0;
  const context = setup(
    async () => {
      requestCount += 1;
      if (requestCount === 1) {
        return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
      }
      return response(503, {
        error: "Organization policy could not be resolved.",
        code: "POLICY_UNRESOLVABLE",
      });
    },
    {
      now: () => currentTime,
      successfulRefreshMs: 0,
      minimumAttemptIntervalMs: 5_000,
    }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  assert.equal((await context.manager.getPolicy(request)).managed, false);
  currentTime = 5_000;
  const unresolvable = await context.manager.getPolicy(request);
  const throttledOtherWindow = await context.manager.getPolicy(request);

  assert.equal(unresolvable.success, false);
  assert.equal(unresolvable.code, "POLICY_UNRESOLVABLE");
  assert.equal(throttledOtherWindow.success, false);
  assert.equal(throttledOtherWindow.code, "POLICY_UNRESOLVABLE");
  assert.equal(requestCount, 2);
  assert.equal(context.broadcasts.at(-1).success, false);
  assert.equal(context.broadcasts.at(-1).code, "POLICY_UNRESOLVABLE");

  const restarted = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => {
      throw new Error("offline");
    },
    tokenStore: { getState: () => ({ ...context.tokenState }) },
    logger: { error() {}, warn() {} },
  });
  const offlineRestart = await restarted.getPolicy(request);

  assert.equal(offlineRestart.success, false);
  assert.equal(offlineRestart.code, "POLICY_UNRESOLVABLE");
});

test("a corrupt policy cache cannot authorize an offline identity", async (t) => {
  const context = setup(async () => {
    throw new Error("offline");
  });
  t.after(context.cleanup);
  fs.writeFileSync(context.cachePath, "{not valid json", "utf8");

  const result = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });

  assert.equal(result.success, false);
  assert.equal(result.code, "POLICY_UNAVAILABLE");
  assert.equal(context.broadcasts.length, 0);
});

test("an unmanaged verdict cannot be rebound to a new credential or API origin", async (t) => {
  let online = true;
  const context = setup(async () => {
    if (!online) throw new Error("offline");
    return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
  });
  t.after(context.cleanup);
  const originalRequest = { accountId: "account-a", expectedAuthGeneration: 1 };

  const original = await context.manager.getPolicy(originalRequest);
  assert.equal(original.managed, false);
  online = false;
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  const newCredential = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });

  assert.equal(newCredential.success, false);
  assert.equal(newCredential.code, "POLICY_UNAVAILABLE");

  context.tokenState.token = "token-a";
  context.tokenState.generation = 1;
  const differentOrigin = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://self-host.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => {
      throw new Error("offline");
    },
    tokenStore: { getState: () => ({ ...context.tokenState }) },
    logger: { error() {}, warn() {} },
    requestTimeoutMs: 20,
    successfulRefreshMs: 0,
    minimumAttemptIntervalMs: 0,
  });
  const reboundOrigin = await differentOrigin.getPolicy(originalRequest);

  assert.equal(reboundOrigin.success, false);
  assert.equal(reboundOrigin.code, "POLICY_UNAVAILABLE");
});

test("serves the in-memory verdict when the disk cache is unreadable during an outage", async (t) => {
  let online = true;
  const context = setup(async () => {
    if (!online) throw new Error("offline");
    return response(200, { data: validPolicy().data });
  });
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  const first = await context.manager.getPolicy(request);
  assert.equal(first.status, "network");

  fs.writeFileSync(context.cachePath, "not json");
  online = false;
  const fallback = await context.manager.getPolicy(request);
  assert.equal(fallback.success, true);
  assert.equal(fallback.status, "cached");
  assert.equal(fallback.managed, true);
});

test("a stale-but-successful refresh still counts toward the refresh TTL", async (t) => {
  let currentTime = 0;
  let fetches = 0;
  const context = setup(
    async () => {
      fetches += 1;
      return response(200, {
        data: validPolicy(fetches === 1 ? "2026-08-05T00:00:00.000Z" : "2026-08-01T00:00:00.000Z")
          .data,
      });
    },
    { successfulRefreshMs: 5 * 60 * 1000, now: () => currentTime }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  currentTime += 6 * 60 * 1000;
  const stale = await context.manager.getPolicy(request);
  assert.equal(stale.status, "current");
  assert.equal(fetches, 2);

  currentTime += 60 * 1000;
  const held = await context.manager.getPolicy(request);
  assert.equal(held.status, "current");
  assert.equal(fetches, 2, "a lagging server must not defeat the refresh TTL");
});

test("peekPolicy returns the verdict held in memory without a refresh", async (t) => {
  let fetches = 0;
  const context = setup(async () => {
    fetches += 1;
    return response(200, validPolicy());
  });
  t.after(context.cleanup);

  assert.equal(context.manager.peekPolicy({ expectedAuthGeneration: 1 }), null);
  await context.manager.getPolicy({ expectedAuthGeneration: 1 });
  const held = context.manager.peekPolicy({ expectedAuthGeneration: 1 });

  assert.equal(fetches, 1);
  assert.equal(held.success, true);
  assert.equal(held.status, "cached");
  assert.equal(held.managed, true);

  context.tokenState.generation = 2;
  assert.equal(context.manager.peekPolicy({ expectedAuthGeneration: 1 }), null);
});

test("peekPolicy never offers one account's verdict to another", async (t) => {
  const context = setup(async (_url, init) =>
    init.headers.Authorization === "Bearer token-a"
      ? response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } })
      : response(200, validPolicy())
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ expectedAuthGeneration: 1 });
  assert.equal(context.manager.peekPolicy({ expectedAuthGeneration: 1 }).managed, false);

  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  assert.equal(context.manager.peekPolicy({ expectedAuthGeneration: 2 }), null);

  await context.manager.getPolicy({ expectedAuthGeneration: 2 });
  assert.equal(context.manager.peekPolicy({ expectedAuthGeneration: 2 }).managed, true);
});

test("peekPolicy never offers an unmanaged verdict once the org policy is unresolvable", async (t) => {
  const responses = [
    response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } }),
    response(503, {
      error: "Organization policy could not be resolved.",
      code: "POLICY_UNRESOLVABLE",
    }),
  ];
  const context = setup(async () => responses.shift());
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  assert.equal(context.manager.peekPolicy(request)?.managed, false);
  await context.manager.getPolicy(request);

  assert.equal(context.manager.peekPolicy(request), null);
});

test("a policy request without a validated auth generation fails closed", async (t) => {
  const context = setup(async () => response(200, { data: validPolicy().data }));
  t.after(context.cleanup);

  const result = await context.manager.getPolicy({ accountId: "account-a" });
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_UNVALIDATED");
  assert.equal(result.accountId, "account-a");
  assert.equal(result.authGeneration, 1);
});

test("throttled errors carry the snapshot identity fields", async (t) => {
  const context = setup(
    async () => {
      throw new Error("offline");
    },
    { minimumAttemptIntervalMs: 60_000, now: () => 1_000_000 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  await context.manager.getPolicy(request);
  const throttled = await context.manager.getPolicy(request);
  assert.equal(throttled.code, "POLICY_RETRY_THROTTLED");
  assert.equal(throttled.accountId, "account-a");
  assert.equal(throttled.authGeneration, 1);
});

test("throttled failures retain only the latest attempt's HTTP status", async (t) => {
  let currentTime = 0;
  let httpStatus = 401;
  let requests = 0;
  const context = setup(
    async () => {
      requests++;
      if (httpStatus === undefined) throw new Error("offline");
      return response(httpStatus, {});
    },
    { minimumAttemptIntervalMs: 5_000, now: () => currentTime }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  for (const [index, status] of [401, 403, 503, undefined].entries()) {
    currentTime = index * 5_000;
    httpStatus = status;
    const failed = await context.manager.getPolicy(request);
    assert.equal(failed.success, false);
    assert.equal(failed.httpStatus, status);
    const throttled = await context.manager.getPolicy(request);
    assert.equal(throttled.code, "POLICY_RETRY_THROTTLED");
    assert.equal(throttled.httpStatus, status);
    assert.equal(requests, index + 1);
  }
});

test("throttled HTTP status stays with its credential and current auth generation", async (t) => {
  let requests = 0;
  const context = setup(
    async (_url, init) => {
      requests++;
      return response(init.headers.Authorization === "Bearer token-a" ? 401 : 503, {});
    },
    { minimumAttemptIntervalMs: 5_000, now: () => 0 }
  );
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };
  await context.manager.getPolicy(request);
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  const otherRequest = { accountId: "account-b", expectedAuthGeneration: 2 };
  assert.equal((await context.manager.getPolicy(otherRequest)).httpStatus, 503);
  assert.equal((await context.manager.getPolicy(otherRequest)).httpStatus, 503);

  context.tokenState.token = "token-a";
  context.tokenState.generation = 3;
  const throttled = await context.manager.getPolicy({ ...request, expectedAuthGeneration: 3 });
  assert.equal(throttled.code, "POLICY_RETRY_THROTTLED");
  assert.equal(throttled.httpStatus, 401);
  assert.equal(throttled.accountId, "account-a");
  assert.equal(throttled.authGeneration, 3);
  assert.equal(requests, 2);
});

test("screen-context capture blocks on managed denial or an unresolved managed policy", async (t) => {
  const denyingPolicy = () => {
    const body = validPolicy();
    body.data.policy.features.screenContextEnabled = false;
    return body;
  };
  let body = denyingPolicy();
  const context = setup(async () => response(200, body));
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  assert.equal(isScreenContextBlocked(await context.manager.getPolicy(request)), true);

  // Explicitly enabled, and absent (a server that predates the field): allowed.
  body = validPolicy();
  body.data.policy.features.screenContextEnabled = true;
  assert.equal(isScreenContextBlocked(await context.manager.getPolicy(request)), false);
  body = validPolicy();
  assert.equal(isScreenContextBlocked(await context.manager.getPolicy(request)), false);
});

test("screen-context capture stays available to unmanaged users and plain outages", async (t) => {
  let online = true;
  const context = setup(async () => {
    if (!online) throw new Error("offline");
    return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
  });
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  assert.equal(isScreenContextBlocked(await context.manager.getPolicy(request)), false);

  // A transient failure with an unmanaged cache is not a managed denial.
  online = false;
  assert.equal(isScreenContextBlocked(await context.manager.getPolicy(request)), false);
});

test("screen-context capture fails closed while a managed policy is unresolvable", async (t) => {
  const context = setup(async () => response(503, { code: "POLICY_UNRESOLVABLE" }));
  t.after(context.cleanup);
  const request = { accountId: "account-a", expectedAuthGeneration: 1 };

  const snapshot = await context.manager.getPolicy(request);
  assert.equal(snapshot.code, "POLICY_UNRESOLVABLE");
  assert.equal(isScreenContextBlocked(snapshot), true);
});

function rotationSetup(overrides = {}) {
  const network = { online: true, policy: validPolicy() };
  const validated = { accountId: "account-a" };
  const context = setup(
    async () => {
      if (!network.online) throw new Error("offline");
      return response(200, network.policy);
    },
    { getValidatedAccountId: () => validated.accountId, ...overrides }
  );
  const rotate = (token, generation) => {
    context.tokenState.token = token;
    context.tokenState.generation = generation;
  };
  return { ...context, network, validated, rotate };
}

test("a rotated credential inherits its validated account's verdict offline", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  context.network.online = false;
  context.rotate("token-b", 2);
  const inherited = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });

  assert.equal(inherited.success, true);
  assert.equal(inherited.status, "cached");
  assert.equal(inherited.managed, true);
  assert.equal(inherited.policy.minAppVersion, "1.8.1");
  assert.equal(inherited.authGeneration, 2);
});

test("a failed lookup for an account last seen managed says so, whatever the credential", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  // A rotated bearer its binding doesn't vouch for yet, then no credential.
  context.network.online = false;
  context.rotate("token-b", 2);
  context.validated.accountId = null;
  const unbound = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });
  context.rotate(null, 3);
  const uncredentialed = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 3,
  });
  for (const failed of [unbound, uncredentialed]) {
    assert.equal(failed.success, false);
    assert.equal(failed.managed, true);
  }
  assert.equal(uncredentialed.code, "AUTH_CONTEXT_UNVALIDATED");
});

test("unbound rotations retain account policy markers and permitted recovery stays clear offline", async (t) => {
  const { resolveEffectivePolicy } = require("../../src/helpers/effectivePolicyManager");
  let phase = "unresolvable";
  const context = rotationSetup({
    successfulRefreshMs: 5 * 60 * 1000,
    proxyFetch: async () => {
      if (phase === "offline") throw new Error("offline");
      if (phase === "unsupported") return response(404, {});
      return phase === "unresolvable"
        ? response(403, { code: "POLICY_UNRESOLVABLE" })
        : response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
    },
  });
  t.after(context.cleanup);
  const read = (accountId) =>
    context.manager.getPolicy({ accountId, expectedAuthGeneration: context.tokenState.generation });
  const effective = (snapshot) =>
    resolveEffectivePolicy({ status: "absent", managed: false, policy: null }, snapshot, {
      accountId: snapshot.accountId,
      authGeneration: snapshot.authGeneration,
      authenticated: true,
    });
  assert.equal((await read("account-a")).code, "POLICY_UNRESOLVABLE");
  context.validated.accountId = null;
  phase = "offline";
  for (const generation of [2, 3]) {
    context.rotate(`unbound-${generation}`, generation);
    const restricted = await read("account-a");
    assert.equal(restricted.managed, true);
    assert.equal(effective(restricted).success, false);
  }
  context.rotate("unsupported-before-binding", 4);
  phase = "unsupported";
  assert.equal(effective(await read("account-a")).success, false);
  context.validated.accountId = "account-a";
  await read("account-a");
  assert.equal(
    context.manager.accountWasManaged("account-a"),
    true,
    "an unsupported endpoint is not an authoritative recovery"
  );
  context.validated.accountId = null;
  phase = "offline";
  context.rotate("other-account", 5);
  assert.equal(effective(await read("account-b")).status, "unmanaged");
  phase = "permitted";
  assert.equal((await read("account-b")).managed, false);
  context.validated.accountId = "account-b";
  await read("account-b");
  assert.equal(
    context.manager.accountWasManaged("account-a"),
    true,
    "another account's recovery cannot clear the marker"
  );
  context.validated.accountId = null;
  context.rotate("permitted-recovery", 6);
  assert.equal(effective(await read("account-a")).success, false);
  assert.equal(
    context.manager.accountWasManaged("account-a"),
    true,
    "an unbound reply cannot clear account evidence"
  );
  // The policy answer can precede session validation of this new bearer.
  context.validated.accountId = "account-a";
  assert.equal((await read("account-a")).status, "current");
  phase = "offline";
  context.validated.accountId = null;
  context.rotate("after-recovery", 7);
  assert.equal(effective(await read("account-a")).status, "unmanaged");
});

test("a malformed API URL still answers a lookup that names an account", async (t) => {
  const context = setup(async () => response(200, validPolicy()), {
    getApiUrl: () => "not a url",
  });
  t.after(context.cleanup);
  const failed = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  assert.equal(failed.success, false);
  assert.equal(failed.managed, false);
});

test("a rotated credential keeps inheriting across another rotation and a restart", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  context.network.online = false;
  context.rotate("token-b", 2);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 2 });

  const restarted = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => {
      throw new Error("offline");
    },
    tokenStore: { getState: () => ({ token: "token-c", generation: 3 }) },
    getValidatedAccountId: () => "account-a",
    logger: { error() {}, warn() {} },
    minimumAttemptIntervalMs: 0,
  });
  const inherited = await restarted.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 3,
  });
  assert.equal(inherited.success, true);
  assert.equal(inherited.managed, true);
});

test("a refresh by a caller that names no account doesn't lose what the binding vouched for", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  await context.manager.getPolicy({ expectedAuthGeneration: 1 });

  context.network.online = false;
  context.rotate("token-b", 2);
  const inherited = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });
  assert.equal(inherited.success, true);
  assert.equal(inherited.managed, true);
});

test("another account never inherits a verdict, even with its own validated binding", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  context.network.online = false;
  context.rotate("token-b", 2);
  context.validated.accountId = "account-b";
  const other = await context.manager.getPolicy({
    accountId: "account-b",
    expectedAuthGeneration: 2,
  });
  assert.equal(other.success, false);
  assert.equal(other.code, "POLICY_UNAVAILABLE");
});

test("a new credential naming an account its binding doesn't vouch for inherits nothing", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  // Mid-switch: account B's bearer, with the old account still in scope, and a
  // binding that hasn't matched this bearer yet.
  context.network.online = false;
  context.rotate("token-of-account-b", 2);
  context.validated.accountId = null;
  const unbound = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });
  assert.equal(unbound.success, false);
});

test("a verdict fetched before the binding vouched for the account passes to no other credential", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  context.validated.accountId = null;
  // Fetched under account B's bearer while the scope still names account A.
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  context.network.online = false;
  context.rotate("token-b", 2);
  context.validated.accountId = "account-a";
  const inherited = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });
  assert.equal(inherited.success, false);
});

test("a cookie identity never inherits through the bearer's binding", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  context.network.online = false;
  const cookie = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    authHeaders: { Cookie: "session=someone" },
  });
  assert.equal(cookie.success, false);
});

test("an account with no fetch ever stays unresolved", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  context.network.online = false;
  const none = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  assert.equal(none.success, false);
});

test("a fresh answer for the rotated credential replaces what it inherited", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  context.rotate("token-b", 2);
  context.network.policy = { data: { managed: false, policy: null, policyUpdatedAt: null } };
  const fresh = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });
  assert.equal(fresh.status, "network");
  assert.equal(fresh.managed, false);
});

test("a rotated credential keeps the account's fail-closed marker", async (t) => {
  let status = 200;
  const context = rotationSetup({
    proxyFetch: async () =>
      status === 200
        ? response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } })
        : response(status, { code: "POLICY_UNRESOLVABLE", error: "unresolvable" }),
  });
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  status = 503;
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  context.rotate("token-b", 2);
  status = 404;
  const rotated = await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
  });
  assert.equal(rotated.success, false);
  assert.equal(rotated.code, "POLICY_UNRESOLVABLE");
});

test("the held verdict comes from disk without touching the network", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  const restarted = createWorkspacePolicyManager({
    cachePath: context.cachePath,
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.8.1",
    proxyFetch: async () => {
      throw new Error("a held verdict needs no request");
    },
    tokenStore: { getState: () => ({ token: "token-a", generation: 1 }) },
    getValidatedAccountId: () => "account-a",
    logger: { error() {}, warn() {} },
  });

  const held = restarted.heldPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  assert.equal(held.success, true);
  assert.equal(held.managed, true);
  assert.equal(held.authGeneration, 1);
});

test("a rotated credential holds its account's verdict, and another account holds nothing", async (t) => {
  const context = rotationSetup();
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  context.rotate("token-b", 2);

  assert.equal(
    context.manager.heldPolicy({ accountId: "account-a", expectedAuthGeneration: 2 }).managed,
    true
  );

  context.rotate("token-c", 3);
  context.validated.accountId = "account-b";
  assert.equal(
    context.manager.heldPolicy({ accountId: "account-b", expectedAuthGeneration: 3 }),
    null
  );
});

test("nothing is held for an identity that never fetched a policy", () => {
  const { manager } = setup(async () => response(500, {}));

  assert.equal(manager.heldPolicy({ accountId: "account-a", expectedAuthGeneration: 1 }), null);
});

test("known pending screen-context denial blocks capture before the workspace settles", () => {
  const { isScreenContextBlocked } = require("../../src/helpers/workspacePolicyManager");
  const snapshot = {
    success: false,
    status: "loading",
    managed: true,
    policy: { features: { screenContextEnabled: false } },
  };
  assert.equal(isScreenContextBlocked(snapshot), true);
  assert.equal(
    isScreenContextBlocked({ ...snapshot, policy: { features: { screenContextEnabled: true } } }),
    false
  );
});

for (const status of [404, 501]) {
  for (const source of ["live", "cached", "joined"]) {
    for (const bound of [false, true]) {
      test(`required account rejects ${source} HTTP ${status} ${bound ? "after" : "before"} binding through effective admission until validated recovery`, async (t) => {
        const { resolveEffectivePolicy } = require("../../src/helpers/effectivePolicyManager");
        const { productOperationAllowed } = require("../../src/helpers/productPolicy");
        const { deferred } = require("./harness/deferred");
        const entered = deferred(),
          finish = deferred();
        let phase = "required";
        const context = rotationSetup({
          successfulRefreshMs: 5 * 60 * 1000,
          proxyFetch: async () => {
            if (phase === "required") return response(403, { code: "POLICY_UNRESOLVABLE" });
            if (phase === "offline") throw new Error("offline");
            if (phase === "permitted")
              return response(200, {
                data: { managed: false, policy: null, policyUpdatedAt: null },
              });
            if (source === "joined") {
              entered.resolve();
              await finish.promise;
            }
            return response(status, {});
          },
        });
        t.after(() => {
          finish.resolve();
          context.cleanup();
        });
        const request = (accountId = "account-a") => ({
          accountId,
          expectedAuthGeneration: context.tokenState.generation,
        });
        const admitted = (snapshot) => {
          const effective = resolveEffectivePolicy(
            { status: "absent", managed: false, policy: null },
            snapshot,
            {
              accountId: snapshot.accountId,
              authGeneration: snapshot.authGeneration,
              authenticated: true,
            }
          );
          return (
            effective.success &&
            productOperationAllowed(effective, "1.11.2", "transcribe-local-whisper")
          );
        };
        assert.equal(admitted(await context.manager.getPolicy(request())), false);
        context.validated.accountId = bound ? "account-a" : null;
        context.rotate("unsupported-rotated-token", 2);
        phase = "unsupported";
        if (source !== "live") {
          const other = context.manager.getPolicy(request("other-account"));
          if (source === "joined") {
            await entered.promise;
            const joined = context.manager.getPolicy(request());
            finish.resolve();
            assert.equal(admitted(await joined), false, "joined results retain account evidence");
          }
          assert.equal(
            admitted(await other),
            true,
            "unmanaged unsupported callers remain permitted"
          );
        }
        for (const validated of [false, true]) {
          context.validated.accountId = validated ? "account-a" : null;
          assert.equal(admitted(await context.manager.getPolicy(request())), false);
          assert.equal(context.manager.peekPolicy(request()), null);
          assert.equal(context.manager.heldPolicy(request()), null);
        }
        phase = "offline";
        assert.equal(
          admitted(await context.manager.getPolicy({ ...request(), refresh: true })),
          false
        );
        assert.equal(context.manager.accountWasManaged("account-a"), true);

        phase = "permitted";
        context.validated.accountId = "other-account";
        context.rotate("other-permitted-token", 3);
        assert.equal(admitted(await context.manager.getPolicy(request("other-account"))), true);
        assert.equal(
          context.manager.accountWasManaged("account-a"),
          true,
          "recovery is account-scoped"
        );
        context.validated.accountId = null;
        context.rotate("supported-recovery-token", 4);
        assert.equal(
          admitted(await context.manager.getPolicy(request())),
          false,
          "a supported answer still awaits its account binding"
        );
        context.validated.accountId = "account-a";
        assert.equal(admitted(await context.manager.getPolicy(request())), true);
        assert.equal(context.manager.accountWasManaged("account-a"), false);
        phase = "offline";
        context.validated.accountId = null;
        context.rotate("recovered-offline-token", 5);
        assert.equal(admitted(await context.manager.getPolicy(request())), true);
      });
    }
  }
}

test("workspace removal via 401 wipes only when the removing workspace managed this device", async (t) => {
  const removals = [];
  let mode = "managed";
  let seenCapabilities = "";
  const context = setup(
    async (_url, init) => {
      seenCapabilities = init.headers["x-openwhispr-capabilities"];
      if (mode === "managed") {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      if (mode === "other-workspace-401") {
        return response(401, {
          code: "WORKSPACE_MEMBER_REMOVED",
          workspaceId: "ws-other",
          removedAt: "2026-11-20T00:00:00.000Z",
        });
      }
      return response(401, {
        code: "WORKSPACE_MEMBER_REMOVED",
        workspaceRemovals: [
          { workspaceId: "ws-other", removedAt: "2026-11-20T00:00:00.000Z" },
          { workspaceId: "ws-managed", removedAt: "2026-11-20T00:01:00.000Z" },
        ],
      });
    },
    {
      getValidatedAccountId: () => "account-a",
      onWorkspaceRemoval: (r) => {
        removals.push(r);
        return true;
      },
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  assert.ok(seenCapabilities.includes("workspace-removal-v1"));

  mode = "other-workspace-401";
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  assert.deepEqual(removals, []);

  mode = "managed-401";
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  assert.deepEqual(removals, [
    {
      accountId: "account-a",
      workspaceId: "ws-managed",
      removedAt: "2026-11-20T00:01:00.000Z",
    },
  ]);
});

test("delayed 401 removal after an account switch does not trigger a wipe", async (t) => {
  const removals = [];
  let mode = "managed";
  let resolve401Body;
  const context = setup(
    async () => {
      if (mode === "managed") {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      return {
        ok: false,
        status: 401,
        json: () =>
          new Promise((resolve) => {
            resolve401Body = resolve;
          }),
      };
    },
    {
      getValidatedAccountId: () => "account-a",
      onWorkspaceRemoval: (r) => {
        removals.push(r);
        return true;
      },
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  mode = "slow-401";
  const pending = context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Switch account before the 401 JSON body resolves.
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  resolve401Body({
    code: "WORKSPACE_MEMBER_REMOVED",
    workspaceId: "ws-managed",
    removedAt: "2026-11-20T00:00:00.000Z",
  });
  await pending;
  assert.deepEqual(removals, []);
});

test("200 workspaceRemovals wipes before overwriting cache and ignores unmanaged accounts", async (t) => {
  const removals = [];
  let mode = "managed";
  let recordOk = false;
  const context = setup(
    async () => {
      if (mode === "managed") {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      return response(200, {
        data: {
          managed: false,
          policy: null,
          policyUpdatedAt: null,
          workspaceRemovals: [{ workspaceId: "ws-managed", removedAt: "2026-11-20T00:05:00.000Z" }],
        },
      });
    },
    {
      getValidatedAccountId: () => "account-a",
      onWorkspaceRemoval: (r) => {
        if (!recordOk) return false;
        removals.push(r);
        return true;
      },
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  mode = "removed";

  // Failed recording must keep cached verdict so the next lookup still triggers.
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  assert.deepEqual(removals, []);

  recordOk = true;
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  assert.equal(removals.length, 1);
  assert.equal(removals[0].workspaceId, "ws-managed");
});

test("anti-downgrade keeps newly-joined managedBy workspace IDs so later removal still wipes", async (t) => {
  const removals = [];
  let step = 0;
  const context = setup(
    async () => {
      step += 1;
      if (step === 1) {
        const body = validPolicy("2026-11-10T00:00:00.000Z");
        body.data.managedBy = ["ws-newer"];
        return response(200, body);
      }
      if (step === 2) {
        const body = validPolicy("2026-11-01T00:00:00.000Z");
        body.data.managedBy = ["ws-older"];
        return response(200, body);
      }
      return response(200, {
        data: {
          managed: false,
          policy: null,
          policyUpdatedAt: null,
          workspaceRemovals: [{ workspaceId: "ws-older", removedAt: "2026-11-20T00:00:00.000Z" }],
        },
      });
    },
    {
      getValidatedAccountId: () => "account-a",
      onWorkspaceRemoval: (r) => {
        removals.push(r);
        return true;
      },
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  assert.equal(removals.length, 1);
  assert.equal(removals[0].workspaceId, "ws-older");
});

test("in-flight and throttled refresh requests schedule one follow-up that delivers removal", async (t) => {
  const removals = [];
  let calls = 0;
  let releaseFirst;
  const context = setup(
    async () => {
      calls += 1;
      if (calls === 1) {
        await new Promise((resolve) => {
          releaseFirst = resolve;
        });
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      return response(401, {
        code: "WORKSPACE_MEMBER_REMOVED",
        workspaceId: "ws-managed",
        removedAt: "2026-11-20T00:00:00.000Z",
      });
    },
    {
      getValidatedAccountId: () => "account-a",
      minimumAttemptIntervalMs: 20,
      successfulRefreshMs: 60_000,
      onWorkspaceRemoval: (r) => {
        removals.push(r);
        return true;
      },
    }
  );
  t.after(context.cleanup);

  const first = context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  await new Promise((resolve) => setTimeout(resolve, 0));
  // Multiple refresh calls arrive while the initial lookup is in flight.
  const join1 = context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  const join2 = context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  releaseFirst();
  await Promise.all([first, join1, join2]);

  // Wait for the scheduled follow-up, then past minimumAttemptIntervalMs for any second one.
  for (let i = 0; i < 100 && removals.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(calls, 2);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].workspaceId, "ws-managed");
});

test("rotated bearer remaining managed by another workspace acts on pending removal once bound", async (t) => {
  const removals = [];
  let validatedAccountId = "account-a";
  let step = 0;
  const context = setup(
    async () => {
      step += 1;
      if (step === 1) {
        const body = validPolicy();
        body.data.managedBy = ["ws-1", "ws-2"];
        return response(200, body);
      }
      const body = validPolicy("2026-11-15T00:00:00.000Z");
      body.data.managedBy = ["ws-2"];
      body.data.workspaceRemovals = [
        { workspaceId: "ws-1", removedAt: "2026-11-20T00:00:00.000Z" },
      ];
      return response(200, body);
    },
    {
      getValidatedAccountId: () => validatedAccountId,
      successfulRefreshMs: 60_000,
      onWorkspaceRemoval: (r) => {
        removals.push(r);
        return true;
      },
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  // Rotate token before binding completes; policy lookup sees removal from ws-1 while still managed by ws-2.
  validatedAccountId = null;
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 2 });
  assert.deepEqual(removals, []);

  // Once bound, the next TTL-served getPolicy must report the pending ws-1 removal immediately.
  validatedAccountId = "account-a";
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 2 });
  assert.equal(removals.length, 1);
  assert.equal(removals[0].workspaceId, "ws-1");
});

test("rejoin guard ignores a removal for a workspace still listed in managedBy", async (t) => {
  const removals = [];
  let step = 0;
  const context = setup(
    async () => {
      step += 1;
      const body = validPolicy();
      body.data.managedBy = ["ws-managed"];
      if (step === 2) {
        body.data.workspaceRemovals = [
          { workspaceId: "ws-managed", removedAt: "2026-11-20T00:00:00.000Z" },
        ];
      }
      return response(200, body);
    },
    {
      getValidatedAccountId: () => "account-a",
      onWorkspaceRemoval: (r) => {
        removals.push(r);
        return true;
      },
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  assert.deepEqual(removals, []);
});

test("a removal is found after a restart, whether or not the account is bound yet", async (t) => {
  for (const validatedAccountId of ["account-a", null]) {
    const managedBody = validPolicy();
    managedBody.data.managedBy = ["ws-managed"];
    const before = setup(async () => response(200, managedBody), {
      getValidatedAccountId: () => "account-a",
    });
    t.after(before.cleanup);
    await before.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

    const removals = [];
    const after = setup(
      async () =>
        response(401, {
          code: "WORKSPACE_MEMBER_REMOVED",
          workspaceId: "ws-managed",
          removedAt: "2026-11-20T00:00:00.000Z",
        }),
      {
        cachePath: before.cachePath,
        getValidatedAccountId: () => validatedAccountId,
        onWorkspaceRemoval: (r) => removals.push(r.workspaceId) > 0,
      }
    );
    t.after(after.cleanup);
    await after.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
    assert.deepEqual(removals, ["ws-managed"], `bound to ${validatedAccountId}`);
  }
});

test("an unmanaged verdict fetched before the account is bound still reports its removal", async (t) => {
  const removals = [];
  let validatedAccountId = "account-a";
  let calls = 0;
  const context = setup(
    async () => {
      calls += 1;
      if (calls === 1) {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      return response(200, {
        data: {
          managed: false,
          policy: null,
          policyUpdatedAt: null,
          workspaceRemovals: [{ workspaceId: "ws-managed", removedAt: "2026-11-20T00:00:00.000Z" }],
        },
      });
    },
    {
      getValidatedAccountId: () => validatedAccountId,
      successfulRefreshMs: 60_000,
      onWorkspaceRemoval: (r) => removals.push(r.workspaceId) > 0,
    }
  );
  t.after(context.cleanup);
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  validatedAccountId = null;
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 2 });
  assert.deepEqual(removals, []);

  validatedAccountId = "account-a";
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 2 });
  assert.deepEqual(removals, ["ws-managed"]);
});

test("a 200 removal read after an account switch does not trigger a wipe", async (t) => {
  const removals = [];
  let calls = 0;
  let finishBody;
  const context = setup(
    async () => {
      calls += 1;
      if (calls === 1) {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      const body = new Promise((resolve) => {
        finishBody = resolve;
      });
      return { ok: true, status: 200, json: () => body };
    },
    {
      getValidatedAccountId: () => "account-a",
      onWorkspaceRemoval: (r) => removals.push(r.workspaceId) > 0,
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  const refresh = context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
    refresh: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  finishBody({
    data: {
      managed: false,
      policy: null,
      policyUpdatedAt: null,
      workspaceRemovals: [{ workspaceId: "ws-managed", removedAt: "2026-11-20T00:00:00.000Z" }],
    },
  });
  await refresh;
  assert.equal(calls, 2);
  assert.deepEqual(removals, []);
});

test("scheduled refresh upgrades null accountId to the bound account before firing", async (t) => {
  const removals = [];
  let validatedAccountId = "account-a";
  let calls = 0;
  let releaseSecond;
  const context = setup(
    async () => {
      calls += 1;
      if (calls === 1) {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      if (calls === 2) {
        await new Promise((resolve) => {
          releaseSecond = resolve;
        });
        return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
      }
      return response(401, {
        code: "WORKSPACE_MEMBER_REMOVED",
        workspaceId: "ws-managed",
        removedAt: "2026-11-20T00:00:00.000Z",
      });
    },
    {
      getValidatedAccountId: () => validatedAccountId,
      minimumAttemptIntervalMs: 20,
      successfulRefreshMs: 60_000,
      onWorkspaceRemoval: (r) => removals.push(r) > 0,
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  // Rotate token before binding completes; an initial lookup is in flight.
  validatedAccountId = null;
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  const inflight = context.manager.getPolicy({ expectedAuthGeneration: 2 });
  await new Promise((resolve) => setTimeout(resolve, 0));

  // A refresh arrives while still unbound (accountId: null).
  const refreshUnbound = context.manager.getPolicy({ expectedAuthGeneration: 2, refresh: true });
  releaseSecond();
  await Promise.all([inflight, refreshUnbound]);

  // Account finishes binding before the scheduled refresh fires.
  validatedAccountId = "account-a";
  for (let i = 0; i < 100 && removals.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls, 3);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].accountId, "account-a");
  assert.equal(removals[0].workspaceId, "ws-managed");
});

test("rotated bearer promotes a managed verdict without removals once bound, without rewriting on heldPolicy", async (t) => {
  let validatedAccountId = null;
  const context = setup(
    async () => {
      const body = validPolicy();
      body.data.managedBy = ["ws-new"];
      return response(200, body);
    },
    {
      getValidatedAccountId: () => validatedAccountId,
      successfulRefreshMs: 60_000,
    }
  );
  t.after(context.cleanup);

  // Fetch managed verdict while still unbound: account cache isn't written yet.
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  assert.equal(context.manager.accountWasManaged("account-a"), false);

  // Once bound, the TTL-served read promotes the managed verdict to the account cache.
  validatedAccountId = "account-a";
  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });
  assert.equal(context.manager.accountWasManaged("account-a"), true);

  // After restart, heldPolicy reads the disk cache without rewriting it on every call.
  const restarted = setup(
    async () => {
      throw new Error("offline");
    },
    {
      cachePath: context.cachePath,
      getValidatedAccountId: () => "account-a",
    }
  );
  t.after(restarted.cleanup);

  const firstHeld = restarted.manager.heldPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  assert.equal(firstHeld?.managed, true);
  const mtimeAfterFirst = fs.statSync(context.cachePath).mtimeMs;
  await new Promise((resolve) => setTimeout(resolve, 15));
  const secondHeld = restarted.manager.heldPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 1,
  });
  assert.equal(secondHeld?.managed, true);
  assert.equal(fs.statSync(context.cachePath).mtimeMs, mtimeAfterFirst);
});

test("throttled scheduled refresh firing early does not overwrite account cache before 401 removal", async (t) => {
  const removals = [];
  let validatedAccountId = "account-a";
  let validatedReadsAfterBind = 0;
  let calls = 0;
  let clock = 1_000;
  let releaseSecond;
  const context = setup(
    async () => {
      calls += 1;
      if (calls === 1) {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      if (calls === 2) {
        await new Promise((resolve) => {
          releaseSecond = resolve;
        });
        return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
      }
      return response(401, {
        code: "WORKSPACE_MEMBER_REMOVED",
        workspaceId: "ws-managed",
        removedAt: "2026-11-20T00:00:00.000Z",
      });
    },
    {
      getValidatedAccountId: () => {
        if (clock === 1_019) validatedReadsAfterBind += 1;
        return validatedAccountId;
      },
      minimumAttemptIntervalMs: 20,
      successfulRefreshMs: 60_000,
      now: () => clock,
      onWorkspaceRemoval: (r) => removals.push(r) > 0,
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  validatedAccountId = null;
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  const inflight = context.manager.getPolicy({ expectedAuthGeneration: 2 });
  await new Promise((resolve) => setTimeout(resolve, 0));

  const refreshUnbound = context.manager.getPolicy({ expectedAuthGeneration: 2, refresh: true });
  releaseSecond();
  await Promise.all([inflight, refreshUnbound]);

  // Bind account, then simulate timer firing 1 ms before minimumAttemptIntervalMs elapses.
  validatedAccountId = "account-a";
  clock = 1_019;
  for (let i = 0; i < 100 && validatedReadsAfterBind === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(validatedReadsAfterBind > 0);
  assert.equal(calls, 2);
  assert.equal(context.manager.accountWasManaged("account-a"), true);

  // Advance past minimumAttemptIntervalMs so the rescheduled refresh executes.
  clock = 1_025;
  for (let i = 0; i < 100 && removals.length === 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(calls, 3);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].accountId, "account-a");
  assert.equal(removals[0].workspaceId, "ws-managed");
});

test("failed refresh fallback and pending-refresh join do not erase account cache before removal", async (t) => {
  const removals = [];
  let validatedAccountId = "account-a";
  let calls = 0;
  let clock = 1_000;
  let releaseSecond;
  const context = setup(
    async () => {
      calls += 1;
      if (calls === 1) {
        const body = validPolicy();
        body.data.managedBy = ["ws-managed"];
        return response(200, body);
      }
      if (calls === 2) {
        await new Promise((resolve) => {
          releaseSecond = resolve;
        });
        return response(200, { data: { managed: false, policy: null, policyUpdatedAt: null } });
      }
      if (calls === 3) {
        return response(503, { error: "temporarily unavailable" });
      }
      return response(401, {
        code: "WORKSPACE_MEMBER_REMOVED",
        workspaceId: "ws-managed",
        removedAt: "2026-11-20T00:00:00.000Z",
      });
    },
    {
      getValidatedAccountId: () => validatedAccountId,
      minimumAttemptIntervalMs: 20,
      successfulRefreshMs: 60_000,
      now: () => clock,
      onWorkspaceRemoval: (r) => removals.push(r) > 0,
    }
  );
  t.after(context.cleanup);

  await context.manager.getPolicy({ accountId: "account-a", expectedAuthGeneration: 1 });

  // Unbound lookup is in flight; account binds and a refresh joins before it settles.
  validatedAccountId = null;
  context.tokenState.token = "token-b";
  context.tokenState.generation = 2;
  const inflight = context.manager.getPolicy({ expectedAuthGeneration: 2 });
  await new Promise((resolve) => setTimeout(resolve, 0));

  validatedAccountId = "account-a";
  const refreshBound = context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
    refresh: true,
  });
  releaseSecond();
  await Promise.all([inflight, refreshBound]);

  // Joining with refresh: true scheduled a follow-up; account cache must remain intact.
  assert.equal(context.manager.accountWasManaged("account-a"), true);

  // Advance past minimumAttemptIntervalMs and let the scheduled refresh (call 3) fail with 503.
  clock = 1_025;
  for (let i = 0; i < 100 && calls < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 3);
  assert.equal(context.manager.accountWasManaged("account-a"), true);

  // A subsequent refresh receiving 401 removal still sees managedBy from account cache.
  clock = 1_100;
  await context.manager.getPolicy({
    accountId: "account-a",
    expectedAuthGeneration: 2,
    refresh: true,
  });
  assert.equal(calls, 4);
  assert.equal(removals.length, 1);
  assert.equal(removals[0].accountId, "account-a");
  assert.equal(removals[0].workspaceId, "ws-managed");
});
