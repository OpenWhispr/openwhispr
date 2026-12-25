const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { deferred } = require("./harness/deferred");
const { createSessionOwners } = require("./harness/sessionOwners");
const { isNativeBindingUnavailable } = require("./harness/db");

// Locally better-sqlite3 is often built for Electron's ABI; fall back to
// node:sqlite so MetaActivation still initializes instead of leaving
// fakeThis.metaActivation on the `anything()` proxy (which hung collector tests).
function loadBetterSqliteOrCompat(originalLoader, parent, isMain) {
  try {
    const BetterSqlite = originalLoader("better-sqlite3", parent, isMain);
    const probe = new BetterSqlite(":memory:");
    probe.close();
    return BetterSqlite;
  } catch (error) {
    if (!isNativeBindingUnavailable(error) || process.env.REQUIRE_DB_TESTS) {
      throw error;
    }
    const { DatabaseSync } = require("node:sqlite");
    return class NodeSqliteCompat {
      constructor(filename) {
        this._raw = new DatabaseSync(filename);
        this._txDepth = 0;
        this._spCounter = 0;
      }
      pragma(sql) {
        return this._raw.exec(`PRAGMA ${sql}`);
      }
      exec(sql) {
        return this._raw.exec(sql);
      }
      prepare(sql) {
        return this._raw.prepare(sql);
      }
      transaction(fn) {
        return (...args) => {
          const sp = this._txDepth > 0 ? `sp_${++this._spCounter}` : null;
          this._raw.exec(sp ? `SAVEPOINT ${sp}` : "BEGIN");
          this._txDepth += 1;
          try {
            const result = fn(...args);
            this._txDepth -= 1;
            this._raw.exec(sp ? `RELEASE SAVEPOINT ${sp}` : "COMMIT");
            return result;
          } catch (err) {
            this._txDepth -= 1;
            this._raw.exec(sp ? `ROLLBACK TO SAVEPOINT ${sp}` : "ROLLBACK");
            throw err;
          }
        };
      }
      close() {
        return this._raw.close();
      }
    };
  }
}

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Registers the real handler closures against a fake `this` (the scaffolding
// from windowIpcSenders.test.js) with the bearer state under test control
// and the binding file in a temporary userData directory, so the scope
// handlers run against the real accountScopeBinding.
const handlers = new Map();
const eventHandlers = new Map();
const broadcasts = [];
const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "account-scope-ipc-"));
const annotationDir = path.join(userDataDirectory, "openwhispr-annotate");
let tokenState = { token: null, generation: 0 };
// The auth server's get-session: the account each bearer belongs to.
const sessionOwners = createSessionOwners();
const autoUpdater = { checkForUpdates: async () => null };

const electronStub = {
  app: {
    getPath: () => userDataDirectory,
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => eventHandlers.set(channel, fn),
    removeHandler: () => {},
  },
  net: sessionOwners.net({
    fetch: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ data: { managed: false, policy: null, policyUpdatedAt: null } }),
      text: async () => "{}",
    }),
  }),
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: { fromPartition: () => ({}) },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  powerMonitor: { on: () => {} },
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (request === "electron-updater") return { autoUpdater };
  if (path.basename(parent?.filename ?? "") === "affiliateLinks.js" && request === "./tokenStore") {
    return { getState: () => ({ ...tokenState }) };
  }
  if (parent?.filename === handlersModulePath) {
    if (request === "better-sqlite3") {
      return loadBetterSqliteOrCompat(
        (req, p, m) => originalLoad.call(this, req, p, m),
        parent,
        isMain
      );
    }
    // Keep every cleanup target inside this harness's temporary userData.
    if (request === "./annotateDelivery") return { annotateTempDirs: () => [annotationDir] };
    if (request === "os") return { ...os, homedir: () => userDataDirectory };
    if (request === "./autoStart") return { setAutoStartEnabled() {} };
    if (request === "./modelDirUtils") {
      return { getModelsDirForService: () => path.join(userDataDirectory, "models") };
    }
    if (request === "./modelManagerBridge") {
      return { default: { deleteAllModels: async () => {} } };
    }
    if (request === "./onnxWorkerClient") return { stop: async () => {} };
    if (request === "./tokenStore") {
      return {
        get: () => tokenState.token,
        getState: () => ({ ...tokenState }),
        beginDeviceErase: (generation) => generation === tokenState.generation && !tokenState.token,
        clear: () => {
          tokenState = { token: null, generation: tokenState.generation + 1 };
          handleAuthTokenChange(tokenState);
          return { success: true, ...tokenState };
        },
        subscribe: () => () => {},
      };
    }
    if (request === "./windowBroadcast") {
      return {
        broadcastToWindows: (channel, data) => {
          if (channel !== "effective-policy-changed") broadcasts.push([channel, data]);
        },
      };
    }
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (target, property) => {
      if (property === Symbol.toPrimitive || property === "toString") return () => "";
      if (property === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

// Each call with the binding file as it stood then: a connect must be stopped
// only once the scope it ran under is gone.
const connectorCalls = [];
const connectorManager = {
  accountChanged: () => connectorCalls.push(["accountChanged", readBinding()?.accountId ?? null]),
  notifyStatusChanged: async () => connectorCalls.push(["notifyStatusChanged"]),
};

function readBinding() {
  return require("../../src/helpers/accountScopeBinding").read();
}

const databaseScopes = [];
// The scope in force at each default-folder seeding: it must have moved first.
const seededScopes = [];
const databaseManager = new Proxy(
  {
    activeAccountId: null,
    setActiveAccountId(accountId) {
      this.activeAccountId = accountId;
      databaseScopes.push(accountId);
    },
    ensureAccountDefaultFolders: () => seededScopes.push(databaseScopes.at(-1)),
  },
  { get: (value, property) => (property in value ? value[property] : anything()) }
);

function buildFakeThis() {
  const target = {
    sessionId: "test-session",
    windowManager: new Proxy(
      { controlPanelWindow: null, mainWindow: null },
      { get: (value, property) => (property in value ? value[property] : anything()) }
    ),
    connectorManager,
    databaseManager,
    _meetingMicStreaming: null,
    _meetingSystemStreaming: null,
    _activeEnterpriseAudioMeeting: false,
    // With nothing unsaved, a restart goes ahead.
    saveBeforeRelaunch: (exit) => exit(),
  };
  return new Proxy(target, {
    get: (value, property) => (property in value ? value[property] : anything()),
  });
}

let fakeThis;
let handleAuthTokenChange;
let ipcPrototype;

test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  ipcPrototype = Ctor.prototype;
  fakeThis = buildFakeThis();
  Ctor.prototype.setupHandlers.call(withDevicePolicy(fakeThis));
  handleAuthTokenChange = (state) => {
    tokenState = { ...state };
    return Ctor.prototype._handleAuthTokenChange.call(fakeThis, state);
  };
});

test.after(async () => {
  try {
    await Promise.all([fakeThis.metaActivation?.running, fakeThis.productEvents?.running]);
    assert.equal(
      fakeThis._productRequests.size,
      0,
      "no foreground or background operation is left pending"
    );
  } finally {
    fakeThis.metaActivation?.dispose?.();
    fakeThis.productEvents?.dispose?.();
    Module._load = originalLoad;
    fs.rmSync(userDataDirectory, { recursive: true, force: true });
  }
});

const getScope = () => handlers.get("get-active-account-scope")();
const claimScope = (accountId, generation) =>
  handlers.get("set-active-account-scope")({}, accountId, generation);
// A scope the renderer learned from get-session: the bearer is that account's.
const setScope = (accountId, generation) => {
  if (accountId !== null && tokenState.token) sessionOwners.owners.set(tokenState.token, accountId);
  return claimScope(accountId, generation);
};

test("no scope is readable before a session has been validated", async () => {
  tokenState = { token: "token-a", generation: 1 };
  assert.equal(await getScope(), null);
});

test("a validated scope is readable back and broadcast to every window", async () => {
  tokenState = { token: "token-a", generation: 1 };
  broadcasts.length = 0;
  assert.deepEqual(await setScope("account-a", 1), { success: true });
  assert.deepEqual(await getScope(), { accountId: "account-a", authGeneration: 1 });
  assert.deepEqual(broadcasts, [
    ["active-account-scope-changed", { accountId: "account-a", authGeneration: 1 }],
  ]);
});

test("a rotated bearer hides the scope until the session is validated again", async () => {
  tokenState = { token: "token-b", generation: 2 };
  assert.equal(await getScope(), null);
  await setScope("account-a", 2);
  assert.deepEqual(await getScope(), { accountId: "account-a", authGeneration: 2 });
});

test("a rejected scope request changes nothing and broadcasts nothing", async () => {
  tokenState = { token: "token-b", generation: 3 };
  broadcasts.length = 0;
  const result = await claimScope("account-b", 2);
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.deepEqual(broadcasts, []);
});

test("a scope claim for an account the bearer doesn't belong to changes nothing", async () => {
  tokenState = { token: "token-bob", generation: 10 };
  assert.deepEqual(await setScope("account-bob", 10), { success: true });
  broadcasts.length = 0;
  databaseScopes.length = 0;
  connectorCalls.length = 0;
  // Bob's own bearer, already bound to Bob, and a bearer with no session.
  for (const token of ["token-bob", "token-unknown"]) {
    tokenState = { token, generation: 10 };
    const result = await claimScope("account-alice", 10);
    assert.equal(result.success, false);
    assert.equal(result.code, "ACCOUNT_MISMATCH");
  }
  tokenState = { token: "token-bob", generation: 10 };
  assert.deepEqual(await getScope(), { accountId: "account-bob", authGeneration: 10 });
  assert.equal(readBinding().accountId, "account-bob");
  assert.deepEqual(broadcasts, []);
  assert.deepEqual(databaseScopes, []);
  assert.deepEqual(connectorCalls, []);
});

test("a scope the auth server doesn't answer for is refused as unverified", async (t) => {
  t.after(() => {
    sessionOwners.server = null;
  });
  sessionOwners.server = async () => {
    throw new Error("offline");
  };
  tokenState = { token: "token-offline", generation: 11 };
  broadcasts.length = 0;
  databaseScopes.length = 0;
  const result = await setScope("account-offline", 11);
  assert.equal(result.success, false);
  assert.equal(result.code, "ACCOUNT_UNVERIFIED");
  assert.equal(await getScope(), null);
  assert.deepEqual(broadcasts, []);
  assert.deepEqual(databaseScopes, []);

  // The renderer retries a refused scope; the next answer settles it.
  sessionOwners.server = null;
  assert.deepEqual(await setScope("account-offline", 11), { success: true });
});

test("a bearer's owner is looked up once, however many windows scope it", async () => {
  tokenState = { token: "token-shared", generation: 12 };
  sessionOwners.lookups.length = 0;
  const results = await Promise.all([
    setScope("account-shared", 12),
    setScope("account-shared", 12),
    setScope("account-shared", 12),
  ]);
  assert.deepEqual(results, [{ success: true }, { success: true }, { success: true }]);
  // The binding vouches for the bearer from here on.
  assert.deepEqual(await setScope("account-shared", 12), { success: true });
  assert.deepEqual(sessionOwners.lookups, ["token-shared"]);
});

test("a credential replaced while its owner is looked up is not scoped", async (t) => {
  t.after(() => {
    sessionOwners.server = null;
  });
  const answer = deferred();
  sessionOwners.server = () => answer.promise;
  tokenState = { token: "token-replaced", generation: 13 };
  databaseScopes.length = 0;
  const pending = setScope("account-replaced", 13);
  await new Promise((resolve) => setImmediate(resolve));
  tokenState = { token: "token-next", generation: 14 };
  answer.resolve();
  const result = await pending;
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.equal(await getScope(), null);
  assert.deepEqual(databaseScopes, []);
});

test("a newer guest verdict supersedes a pending lookup for the same credential", async (t) => {
  t.after(() => {
    sessionOwners.server = null;
  });
  tokenState = { token: "session-expiring", generation: 101 };
  const answer = deferred();
  sessionOwners.server = () => answer.promise;
  const pending = setScope("expiring", 101);
  assert.deepEqual(await setScope(null, 101), { success: true });
  answer.resolve();
  assert.equal((await pending).code, "AUTH_CONTEXT_CHANGED");
  assert.equal(await getScope(), null);
  assert.equal(databaseManager.activeAccountId, null);
});

// Sets process.env values for one test; NODE_ENV=development reads VITE_AUTH_URL from
// the environment as the dev server does.
function withEnv(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map((k) => [k, process.env[k]]));
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, values);
}

test("self-hosted sign-in uses the renderer's session route", async (t) => {
  withEnv(t, { NODE_ENV: "development" });
  const previous = process.env.VITE_AUTH_URL;
  t.after(() => {
    if (previous === undefined) delete process.env.VITE_AUTH_URL;
    else process.env.VITE_AUTH_URL = previous;
  });
  const answer = sessionOwners.answer.bind(sessionOwners);
  t.mock.method(sessionOwners, "answer", (url, init) => {
    if (String(url).endsWith("/get-session") && new URL(url).pathname !== "/api/auth/get-session")
      return new Response(null, { status: 404 });
    return answer(url, init);
  });
  for (const suffix of ["", "/", "/api/auth"]) {
    process.env.VITE_AUTH_URL = `https://auth.example.test${suffix}`;
    tokenState = { token: `self-hosted-${suffix}`, generation: tokenState.generation + 1 };
    assert.deepEqual(await setScope("self-hosted", tokenState.generation), { success: true });
  }
});

test("the owner check ignores an AUTH_URL the renderer never reads", async (t) => {
  withEnv(t, { NODE_ENV: "development" });
  const previous = { AUTH_URL: process.env.AUTH_URL, VITE_AUTH_URL: process.env.VITE_AUTH_URL };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const asked = [];
  const answer = sessionOwners.answer.bind(sessionOwners);
  t.mock.method(sessionOwners, "answer", (url, init) => {
    if (String(url).endsWith("/get-session")) asked.push(new URL(url).origin);
    if (new URL(url).origin === "https://other-app.example.test")
      return new Response(null, { status: 401 });
    return answer(url, init);
  });
  process.env.AUTH_URL = "https://other-app.example.test";
  process.env.VITE_AUTH_URL = "https://auth.example.test";
  tokenState = { token: "shell-auth-url", generation: tokenState.generation + 1 };
  assert.deepEqual(await setScope("shell-auth-url", tokenState.generation), { success: true });
  assert.deepEqual(asked, ["https://auth.example.test"]);
});

test("a managed device's control plane is the auth server the renderer signed in with", (t) => {
  withEnv(t, {
    NODE_ENV: "development",
    AUTH_URL: "https://other-app.example.test",
    VITE_AUTH_URL: "https://auth.example.test",
  });
  // Sign-in required but no workspace verdict: only the control plane is reachable.
  const policyManager = fakeThis.effectivePolicyManager;
  const current = policyManager.getCurrent.bind(policyManager);
  t.mock.method(policyManager, "getCurrent", () => ({
    ...current(),
    deviceReady: true,
    deviceManaged: true,
    status: "error",
  }));
  assert.equal(
    fakeThis.isProductNetworkAllowed("https://auth.example.test/api/auth/get-session"),
    true
  );
  assert.equal(
    fakeThis.isProductNetworkAllowed("https://other-app.example.test/api/auth/get-session"),
    false
  );
});

function trackLocalAccountCleanup(t) {
  const deleted = [];
  t.after(() => {
    delete databaseManager.deleteAccountData;
    delete connectorManager.disconnectAll;
  });
  connectorManager.disconnectAll = async () => {};
  databaseManager.deleteAccountData = (id) => {
    deleted.push(id);
    return { deletedNoteIds: [], relocatedNotes: [], deletedTranscriptionIds: [] };
  };
  return deleted;
}

test("a failed binding write keeps the verified account eligible for cleanup", async (t) => {
  const deleted = trackLocalAccountCleanup(t);
  fs.mkdirSync(annotationDir, { recursive: true });
  fs.writeFileSync(path.join(annotationDir, "test.png"), "fixture");
  tokenState = { token: "disk-unavailable", generation: 105 };
  const write = fs.writeFileSync;
  const failedWrite = t.mock.method(fs, "writeFileSync", (file, ...args) => {
    if (path.basename(file) === "account-scope-binding.json") throw new Error("disk unavailable");
    return write(file, ...args);
  });
  assert.deepEqual(await setScope("disk-unavailable", 105), { success: true });
  assert.deepEqual(await getScope(), { accountId: "disk-unavailable", authGeneration: 105 });
  assert.equal(
    (await handlers.get("delete-account-data")({}, "disk-unavailable", 105)).success,
    true
  );
  assert.deepEqual(deleted, ["disk-unavailable"]);
  assert.equal(fs.existsSync(annotationDir), false);
  failedWrite.mock.restore();
  assert.deepEqual(await setScope("disk-unavailable", 105), { success: true });
  const saved = fs.readFileSync(path.join(userDataDirectory, "account-scope-binding.json"), "utf8");
  assert.equal(JSON.parse(saved).accountId, "disk-unavailable");
});

test("a failed binding removal cannot undo a guest verdict and retries when storage recovers", async (t) => {
  tokenState = { token: "binding-locked", generation: 115 };
  const file = path.join(userDataDirectory, "account-scope-binding.json");
  assert.deepEqual(await setScope("binding-locked", 115), { success: true });
  const blocked = ["rmSync", "writeFileSync"].map((name) => {
    const original = fs[name];
    return t.mock.method(fs, name, (target, ...args) => {
      if (target === file) throw new Error("storage unavailable");
      return original(target, ...args);
    });
  });
  assert.deepEqual(await setScope(null, 115), { success: true });
  assert.equal(databaseManager.activeAccountId, null);
  assert.equal(await getScope(), null);

  // The file can now be overwritten, even though removal is still blocked.
  blocked[1].mock.restore();
  assert.deepEqual(await setScope(null, 115), { success: true });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")), null);
  blocked[0].mock.restore();
  assert.deepEqual(await setScope("binding-locked", 115), { success: true });
  assert.deepEqual(await getScope(), { accountId: "binding-locked", authGeneration: 115 });
});

test("remote deletion still permits matching cleanup after a guest verdict", async (t) => {
  const deleted = trackLocalAccountCleanup(t);
  useTestApi(t);
  tokenState = { token: "remote-deletion", generation: 106 };
  assert.deepEqual(await setScope("departing", 106), { success: true });
  t.mock.method(electronStub.net, "fetch", async () => Response.json({ success: true }));
  const request = {
    method: "DELETE",
    path: "/api/auth/delete-account",
    expectedAuthGeneration: 106,
  };
  const remote = await handlers.get("cloud-api-request")({}, request);
  assert.equal(remote.success, true);
  assert.deepEqual(await setScope(null, 106), { success: true });
  const cleanup = handlers.get("delete-account-data");
  assert.equal((await cleanup({}, "other", 106)).code, "ACCOUNT_MISMATCH");
  assert.equal((await cleanup({}, "departing", 106)).success, true);
  assert.equal((await cleanup({}, "departing", 106)).code, "ACCOUNT_MISMATCH");
  assert.deepEqual(deleted, ["departing"]);
  const unverified = await handlers.get("cloud-api-request")({}, request);
  assert.equal(unverified.requestSent, false);
});

test("DELETE /api/auth/delete-account path variants stay gated by the verified binding", async (t) => {
  useTestApi(t);
  tokenState = { token: "unverified-delete-variants", generation: 118 };
  assert.deepEqual(await setScope(null, 118), { success: true });
  let fetchCalls = 0;
  t.mock.method(electronStub.net, "fetch", async () => {
    fetchCalls += 1;
    return Response.json({ success: true });
  });
  for (const variant of [
    "/api/auth/delete-account?",
    "/api/auth/delete-account/",
    "/api/auth/./delete-account",
    "/api/auth//delete-account",
    "/api/auth/%64elete-account",
  ]) {
    const response = await handlers.get("cloud-api-request")(
      {},
      { method: "DELETE", path: variant, expectedAuthGeneration: 118 }
    );
    assert.equal(response.success, false, variant);
    assert.equal(response.code, "AUTH_CONTEXT_UNVALIDATED", variant);
    assert.equal(response.requestSent, false, variant);
  }
  assert.equal(fetchCalls, 0);
});

test("delete-account-data retry succeeds after a transient failure once binding was cleared", async (t) => {
  const deleted = trackLocalAccountCleanup(t);
  useTestApi(t);
  tokenState = { token: "retry-after-transient-failure", generation: 119 };
  assert.deepEqual(await setScope("departing", 119), { success: true });
  t.mock.method(electronStub.net, "fetch", async () => Response.json({ success: true }));
  const remote = await handlers.get("cloud-api-request")(
    {},
    { method: "DELETE", path: "/api/auth/delete-account", expectedAuthGeneration: 119 }
  );
  assert.equal(remote.success, true);
  assert.deepEqual(await setScope(null, 119), { success: true });

  let failOnce = true;
  connectorManager.disconnectAll = async () => {
    if (failOnce) {
      failOnce = false;
      throw new Error("transient revoke failure");
    }
  };

  const cleanup = handlers.get("delete-account-data");
  const failed = await cleanup({}, "departing", 119);
  assert.equal(failed.success, false);
  assert.equal(failed.code, "LOCAL_ACCOUNT_CLEANUP_FAILED");
  assert.deepEqual(deleted, []);

  const retried = await cleanup({}, "departing", 119);
  assert.equal(retried.success, true);
  assert.deepEqual(deleted, ["departing"]);

  const afterSuccess = await cleanup({}, "departing", 119);
  assert.equal(afterSuccess.code, "ACCOUNT_MISMATCH");
});

test("delete-account-data preserves AUTH_CONTEXT_CHANGED when session changes during connector cleanup", async (t) => {
  const deleted = trackLocalAccountCleanup(t);
  tokenState = { token: "connector-fence-token", generation: 120 };
  assert.deepEqual(await setScope("departing", 120), { success: true });
  connectorManager.disconnectAll = async () => {
    tokenState = { token: "replacement-token", generation: 121 };
  };
  const result = await handlers.get("delete-account-data")({}, "departing", 120);
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.deepEqual(deleted, []);
});

for (const change of ["credential replacement", "remote work retirement"]) {
  test(`a dispatched deletion still respects ${change} after guest refresh`, async (t) => {
    useTestApi(t);
    const generation = 107;
    tokenState = { token: "retiring-deletion", generation };
    const deleted = trackLocalAccountCleanup(t);
    await setScope("departing", generation);
    let dispatched = false;
    t.mock.method(electronStub.net, "fetch", async (url, init) => {
      if (url.endsWith("/api/auth/delete-account")) {
        dispatched = true;
        await setScope(null, generation);
        if (change === "credential replacement") {
          tokenState = { token: "next-account", generation: generation + 1 };
        } else {
          fakeThis._remoteProductRetirement.abort();
          fakeThis._remoteProductRetirement = new AbortController();
        }
        init.signal.throwIfAborted();
      }
      return Response.json({ success: true });
    });
    const remote = await handlers.get("cloud-api-request")(
      {},
      { method: "DELETE", path: "/api/auth/delete-account", expectedAuthGeneration: generation }
    );
    assert.equal(dispatched, true);
    assert.equal(remote.success, false);
    const cleanup = await handlers.get("delete-account-data")({}, "departing", generation);
    assert.equal(cleanup.success, false);
    assert.deepEqual(deleted, []);
  });
}

test("account deletion is refused for an account the bearer wasn't verified for", async (t) => {
  t.after(() => {
    delete connectorManager.disconnectAll;
    delete databaseManager.deleteAccountData;
  });
  const deleted = [];
  connectorManager.disconnectAll = async () => deleted.push("connectors");
  databaseManager.deleteAccountData = (accountId) => {
    deleted.push(accountId);
    return { deletedNoteIds: [], relocatedNotes: [], deletedTranscriptionIds: [] };
  };
  tokenState = { token: "delete-token-b", generation: 15 };
  assert.deepEqual(await setScope("account-b", 15), { success: true });
  const result = await handlers.get("delete-account-data")({}, "account-a", 15);
  assert.equal(result.success, false);
  assert.equal(result.code, "ACCOUNT_MISMATCH");
  assert.deepEqual(deleted, []);
});

test("a validated sign-out clears the scope and broadcasts the clearing", async () => {
  tokenState = { token: null, generation: 4 };
  broadcasts.length = 0;
  assert.deepEqual(await setScope(null, 4), { success: true });
  assert.equal(await getScope(), null);
  assert.deepEqual(broadcasts, [["active-account-scope-changed", null]]);
});

test("a scope change stops connects another account started, after the scope moves", async () => {
  tokenState = { token: "token-c", generation: 5 };
  connectorCalls.length = 0;
  await setScope("account-c", 5);
  await setScope(null, 5);
  assert.deepEqual(connectorCalls, [
    ["accountChanged", "account-c"],
    ["notifyStatusChanged"],
    ["accountChanged", null],
    ["notifyStatusChanged"],
  ]);
});

test("a sign-out in main stops connects without waiting for the renderer", async () => {
  tokenState = { token: "token-d", generation: 6 };
  await setScope("account-d", 6);
  connectorCalls.length = 0;

  // A rotated token isn't another account: connects keep running.
  handleAuthTokenChange({ generation: 7, token: "token-e" });
  assert.deepEqual(connectorCalls, [["notifyStatusChanged"]]);

  connectorCalls.length = 0;
  databaseScopes.length = 0;
  seededScopes.length = 0;
  broadcasts.length = 0;
  handleAuthTokenChange({ generation: 8, token: null });
  assert.deepEqual(connectorCalls, [["accountChanged", null], ["notifyStatusChanged"]]);
  assert.equal(readBinding(), null);
  assert.deepEqual(databaseScopes, [null]);
  assert.deepEqual(seededScopes, [null]);
  assert.deepEqual(broadcasts, [
    ["active-account-scope-changed", null],
    ["auth-token-state-changed", { generation: 8, hasToken: false }],
  ]);
});

// Spies on what a scope pass does beyond moving the scope: the claims, the flushes and the
// connector reset. Main's database follows the scope it is given.
function watchScopeWork(t) {
  const work = [];
  const spied = {
    setActiveAccountId: (accountId) => {
      databaseScopes.push(accountId);
      databaseManager.activeAccountId = accountId;
    },
    claimSignedOutLocalRows: () => work.push("claimSignedOutLocalRows"),
    claimLegacyRowsOfOnlyAccount: () => work.push("claimLegacyRowsOfOnlyAccount"),
  };
  const originals = Object.fromEntries(
    ["setActiveAccountId", "claimSignedOutLocalRows", "claimLegacyRowsOfOnlyAccount"].map(
      (name) => [name, Object.getOwnPropertyDescriptor(databaseManager, name)]
    )
  );
  const originalAccount = databaseManager.activeAccountId;
  const originalThis = {
    _claimSignedOutPrivateNotes: fakeThis._claimSignedOutPrivateNotes,
    metaActivation: fakeThis.metaActivation,
    productEvents: fakeThis.productEvents,
  };
  Object.assign(databaseManager, spied);
  fakeThis._claimSignedOutPrivateNotes = () => work.push("claimSignedOutPrivateNotes");
  fakeThis.metaActivation = { flush: async () => work.push("metaActivation.flush") };
  fakeThis.productEvents = { flush: async () => work.push("productEvents.flush") };
  t.after(() => {
    for (const [name, descriptor] of Object.entries(originals)) {
      if (descriptor) Object.defineProperty(databaseManager, name, descriptor);
      else delete databaseManager[name];
    }
    databaseManager.activeAccountId = originalAccount;
    Object.assign(fakeThis, originalThis);
  });
  const reset = () => {
    work.length = 0;
    broadcasts.length = 0;
    connectorCalls.length = 0;
  };
  return { work, reset };
}

const FULL_PASS = [
  "claimSignedOutLocalRows",
  "claimLegacyRowsOfOnlyAccount",
  "claimSignedOutPrivateNotes",
  "metaActivation.flush",
  "productEvents.flush",
];

test("a scope main already applied is taken again without claims, broadcasts or flushes", async (t) => {
  const { work, reset } = watchScopeWork(t);
  // A relaunch: main restored the account before any window asked.
  tokenState = { token: "repeat-token", generation: 50 };
  databaseManager.activeAccountId = "repeat-account";

  reset();
  assert.deepEqual(await setScope("repeat-account", 50), { success: true });
  // The first pass of this process runs everything, legacy claims included.
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(broadcasts, [
    ["active-account-scope-changed", { accountId: "repeat-account", authGeneration: 50 }],
  ]);

  reset();
  for (let i = 0; i < 5; i++) {
    assert.deepEqual(await setScope("repeat-account", 50), { success: true });
  }
  // Windows re-ask when a broadcast lands; a repeat that broadcast would feed itself.
  assert.deepEqual(work, []);
  assert.deepEqual(broadcasts, []);
  assert.deepEqual(connectorCalls, []);
  assert.deepEqual(await getScope(), { accountId: "repeat-account", authGeneration: 50 });

  // A rotated bearer is a new scope for the same account.
  tokenState = { token: "repeat-token-rotated", generation: 51 };
  reset();
  await setScope("repeat-account", 51);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(broadcasts, [
    ["active-account-scope-changed", { accountId: "repeat-account", authGeneration: 51 }],
  ]);
});

test("a repeated sign-out is taken once, and an account after it runs every claim", async (t) => {
  const { work, reset } = watchScopeWork(t);
  tokenState = { token: "signed-in-token", generation: 60 };
  await setScope("leaving-account", 60);

  // Main clears the account itself; the renderer's sign-out pass follows.
  handleAuthTokenChange({ token: null, generation: 61 });
  tokenState = { token: null, generation: 61 };
  reset();
  await setScope(null, 61);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(broadcasts, [["active-account-scope-changed", null]]);

  reset();
  await setScope(null, 61);
  await setScope(null, 61);
  assert.deepEqual(work, []);
  assert.deepEqual(broadcasts, []);

  // The next sign-in claims what was written signed out, even with the generation unchanged
  // since the sign-out pass.
  tokenState = { token: "next-token", generation: 62 };
  reset();
  await setScope("next-account", 62);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(databaseManager.activeAccountId, "next-account");
});

test("a repeat runs in full once anything else moved main's account or binding", async (t) => {
  const { work, reset } = watchScopeWork(t);
  tokenState = { token: "moved-token", generation: 70 };
  await setScope("moved-account", 70);

  // The database's account was moved by another path.
  databaseManager.activeAccountId = null;
  reset();
  await setScope("moved-account", 70);
  assert.deepEqual(work, FULL_PASS);
  assert.equal(databaseManager.activeAccountId, "moved-account");

  // The binding no longer vouches for this bearer.
  require("../../src/helpers/accountScopeBinding").clear();
  reset();
  await setScope("moved-account", 70);
  assert.deepEqual(work, FULL_PASS);
  assert.deepEqual(await getScope(), { accountId: "moved-account", authGeneration: 70 });
});

test("a failed private-note claim can retry before the scope becomes a no-op", async (t) => {
  const { reset } = watchScopeWork(t);
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  fakeThis._claimSignedOutPrivateNotes = () =>
    Ctor.prototype._claimSignedOutPrivateNotes.call(fakeThis);
  const originalClaim = Object.getOwnPropertyDescriptor(
    databaseManager,
    "claimSignedOutPrivateNotes"
  );
  t.after(() => {
    if (originalClaim) {
      Object.defineProperty(databaseManager, "claimSignedOutPrivateNotes", originalClaim);
    } else delete databaseManager.claimSignedOutPrivateNotes;
  });
  let attempts = 0;
  let claimed = false;
  databaseManager.claimSignedOutPrivateNotes = () => {
    attempts += 1;
    if (attempts === 1) throw new Error("temporary claim failure");
    claimed = true;
    return { notes: 1, folders: 0 };
  };
  tokenState = { token: "claim-retry-token", generation: 80 };

  assert.deepEqual(await setScope("claim-retry-account", 80), { success: true });
  assert.equal(claimed, false);
  assert.deepEqual(await getScope(), { accountId: "claim-retry-account", authGeneration: 80 });

  await setScope("claim-retry-account", 80);
  assert.equal(claimed, true, "the next scope request retries the failed claim");
  assert.equal(attempts, 2);

  reset();
  await setScope("claim-retry-account", 80);
  assert.equal(attempts, 2);
  assert.deepEqual(broadcasts, []);
  assert.deepEqual(connectorCalls, []);
});

function watchCalendarScope(t) {
  watchScopeWork(t);
  const original = Object.getOwnPropertyDescriptors(fakeThis);
  const overrides = {
    _claimSignedOutCalendarLogins: ipcPrototype._claimSignedOutCalendarLogins,
    _calendarAccountsChanged: ipcPrototype._calendarAccountsChanged,
    _calendarClaimPending: false,
    _pendingCalendarReloads: [],
    _remoteCalendarsReady: false,
    _remoteCalendarsStarted: false,
    googleCalendarManager: null,
    microsoftCalendarManager: null,
  };
  Object.assign(fakeThis, overrides);
  databaseManager.claimSignedOutCalendarLogins = () => 0;
  t.after(() => {
    delete databaseManager.claimSignedOutCalendarLogins;
    for (const name of Object.keys(overrides)) {
      if (original[name]) Object.defineProperty(fakeThis, name, original[name]);
      else delete fakeThis[name];
    }
  });
}

test("a failed guest calendar claim retries without rebroadcasting the account scope", async (t) => {
  watchCalendarScope(t);
  let attempts = 0;
  let reloads = 0;
  databaseManager.claimSignedOutCalendarLogins = () => {
    if (++attempts === 1) throw new Error("temporary claim failure");
    return 1;
  };
  fakeThis.googleCalendarManager = { accountChanged: () => reloads++ };
  tokenState = { token: "guest-claim-token", generation: 81 };
  await setScope("guest-claim-account", 81);
  assert.equal(reloads, 1);
  broadcasts.length = 0;
  await setScope("guest-claim-account", 81);
  await setScope("guest-claim-account", 81);
  assert.equal(attempts, 2);
  assert.equal(reloads, 2, "a successful claim reloads the newly visible logins once");
  assert.deepEqual(broadcasts, []);
});

function installCalendarManagers(t, read) {
  const Google = require("../../src/helpers/googleCalendarManager");
  const Microsoft = require("../../src/helpers/microsoftCalendarManager");
  const scheduler = { scheduleNextMeeting() {} };
  const db = {
    getGoogleAccounts: () => read("google"),
    getMicrosoftAccounts: () => read("microsoft"),
  };
  const google = new Google(db, {}, scheduler);
  const microsoft = new Microsoft(db, scheduler);
  fakeThis.googleCalendarManager = google;
  fakeThis.microsoftCalendarManager = microsoft;
  google.fetchCalendars = microsoft.fetchCalendars = async () => {};
  google.syncEvents = microsoft.syncEvents = async () => {};
  t.after(() => {
    google.stop();
    microsoft.stop();
  });
  return { google, microsoft };
}

test("a failed calendar switch or sign-out clears addresses and retries only the failed provider", async (t) => {
  watchCalendarScope(t);
  const updates = [];
  t.mock.method(electronStub.BrowserWindow, "getAllWindows", () => [
    {
      isDestroyed: () => false,
      webContents: { send: (channel, data) => updates.push([channel, data.accounts]) },
    },
  ]);
  let failing;
  const read = (provider) => {
    if (failing === provider) throw new Error("temporary read failure");
    const email = `${databaseManager.activeAccountId ?? "guest"}@test`;
    return provider === "google" ? [{ email }] : [{ email, tenantId: "tenant" }];
  };
  const { google, microsoft } = installCalendarManagers(t, read);
  tokenState = { token: "calendar-switch-a", generation: 82 };
  await setScope("a", 82);
  google.start();
  assert.equal(google.isConnected(), true);
  assert.equal(microsoft.isConnected(), true);

  for (const [provider, manager, channel] of [
    ["google", google, "gcal"],
    ["microsoft", microsoft, "mcal"],
  ]) {
    const previousSignal = manager._syncAbort.signal;
    failing = provider;
    updates.length = 0;
    if (provider === "google") {
      tokenState = { token: "calendar-switch-b", generation: 83 };
      await setScope("b", 83);
    } else {
      handleAuthTokenChange({ token: null, generation: 84 });
    }
    assert.equal(previousSignal.aborted, true);
    assert.equal(manager.isConnected(), false);
    assert.equal(manager.syncRunner.timer, null);
    assert.deepEqual(updates.find(([name]) => name === `${channel}-connection-changed`)[1], []);
    assert.ok(updates.some(([name]) => name === `${channel}-events-synced`));

    const retry = () => setScope(databaseManager.activeAccountId, tokenState.generation);
    await retry();
    const shouldRun = Boolean(manager._started);
    failing = null;
    updates.length = 0;
    broadcasts.length = 0;
    await retry();
    await retry();
    assert.deepEqual(updates, [
      [`${channel}-connection-changed`, read(provider)],
      [`${channel}-events-synced`, undefined],
    ]);
    assert.deepEqual(broadcasts, []);
    assert.equal(manager.isConnected(), true);
    assert.equal(Boolean(manager.syncRunner.timer), shouldRun);
  }
});

test("policy starts both calendar providers independently and a retry respects a policy stop", async (t) => {
  useProductLifecycle(t);
  watchCalendarScope(t);
  fakeThis.databaseManager = databaseManager;
  t.mock.method(electronStub.net, "fetch", async () =>
    Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } })
  );
  const move = async (account) => {
    handleAuthTokenChange({ token: `policy-${account}`, generation: tokenState.generation + 1 });
    await setScope(account, tokenState.generation);
    await fakeThis.refreshEffectivePolicy();
  };
  let failRead = false;
  const { google, microsoft } = installCalendarManagers(t, (provider) => {
    const account = databaseManager.activeAccountId;
    if (failRead && provider === "google" && (account === "c" || google._started))
      throw new Error("temporary read failure");
    return [{ email: `${account}@test` }];
  });
  await move("a");
  ipcPrototype.startPolicyCalendars.call(fakeThis);
  assert.ok(google.syncRunner.timer && microsoft.syncRunner.timer);

  // B fails only on policy startup. C also fails on the initial scope reload.
  for (const account of ["b", "c"]) {
    failRead = true;
    await move(account);
    assert.equal(google.syncRunner.timer, null);
    const healthyTimer = microsoft.syncRunner.timer;
    assert.ok(healthyTimer);
    assert.deepEqual(fakeThis._pendingCalendarReloads, [google]);
    failRead = false;
    if (account === "c") fakeThis._stopRemoteProductWork();
    await setScope(account, tokenState.generation);
    assert.deepEqual(fakeThis._pendingCalendarReloads, []);
    if (account === "c") {
      assert.equal(google.syncRunner.timer, null);
      assert.equal(microsoft.syncRunner.timer, null);
      fakeThis._startRemoteProductWork();
    } else {
      assert.equal(microsoft.syncRunner.timer, healthyTimer);
    }
    assert.ok(google.syncRunner.timer && microsoft.syncRunner.timer);
  }
});

test("meeting prompt retirement precedes scope mutation and skips a true no-op", async () => {
  tokenState = { token: "meeting-test-token", generation: 20 };
  const originalManager = fakeThis.windowManager;
  const calls = [];
  fakeThis.windowManager = {
    retireMeetingNotificationScope: () => calls.push(databaseManager.activeAccountId),
  };
  databaseManager.activeAccountId = "old-account";
  await setScope("meeting-account", 20);
  assert.deepEqual(calls, ["old-account"]);
  databaseManager.activeAccountId = "meeting-account";
  await setScope("meeting-account", 20);
  assert.deepEqual(calls, ["old-account"]);
  handleAuthTokenChange({ token: "rotated", generation: 21 });
  assert.deepEqual(calls, ["old-account", "meeting-account"]);
  handleAuthTokenChange({ token: null, generation: 22 });
  assert.deepEqual(calls, ["old-account", "meeting-account", "meeting-account"]);
  fakeThis.windowManager = originalManager;
});

test("a sign-out or account switch stops the meeting as an account change, not a policy refusal", async (t) => {
  const originalStop = fakeThis._stopMeetingForPolicy;
  const reasons = [];
  fakeThis._stopMeetingForPolicy = (reason) => reasons.push(reason);
  t.after(() => {
    fakeThis._stopMeetingForPolicy = originalStop;
  });
  tokenState = { token: "switch-token", generation: 40 };
  databaseManager.activeAccountId = "first-account";
  await setScope("second-account", 40);
  handleAuthTokenChange({ token: "rotated", generation: 41 });
  handleAuthTokenChange({ token: null, generation: 42 });
  assert.deepEqual(reasons, ["accountChanged", "accountChanged"]);
});

test("activation storage failure cannot prevent clearing the local bearer", async () => {
  const manager = fakeThis.metaActivation;
  fakeThis.metaActivation = {
    close: async () => {
      throw new Error("disk full");
    },
  };
  tokenState = { token: "must-clear", generation: 30 };
  try {
    const result = await handlers.get("auth-clear-session")({ sender: {} });
    assert.equal(result.success, true);
    assert.equal(tokenState.token, null);
    assert.equal(tokenState.generation, 31);
  } finally {
    fakeThis.metaActivation = manager;
  }
});

// Restores what an updater test changes on the fake handler `this`.
function restoreUpdaterState(t) {
  const previous = {
    updateManager: fakeThis.updateManager,
    databaseManager: fakeThis.databaseManager,
    windowManager: fakeThis.windowManager,
    metaActivation: fakeThis.metaActivation,
    productEvents: fakeThis.productEvents,
  };
  const previousTokenState = tokenState;
  t.after(() => {
    fakeThis.updateManager.cleanup();
    Object.assign(fakeThis, previous);
    tokenState = previousTokenState;
  });
}

function scopedDatabase(activeAccountId) {
  return new Proxy(
    {
      activeAccountId,
      setActiveAccountId(accountId) {
        this.activeAccountId = accountId;
      },
    },
    { get: (value, property) => (property in value ? value[property] : anything()) }
  );
}

// Skip native updater setup; an AppImage keeps policy checks supported on Linux.
function createUpdater() {
  const previousEnvironment = process.env.NODE_ENV;
  const previousAppImage = process.env.APPIMAGE;
  try {
    process.env.NODE_ENV = "development";
    if (process.platform === "linux") process.env.APPIMAGE = "/tmp/OpenWhispr.AppImage";
    const UpdateManager = require("../../src/updater");
    return new UpdateManager({ getPolicy: (options) => fakeThis.getUpdatePolicy(options) });
  } finally {
    if (previousEnvironment === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnvironment;
    if (previousAppImage === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = previousAppImage;
  }
}

const TEST_API_URL = "https://api.openwhispr.test";

function useTestApi(t) {
  const previousApiUrl = process.env.OPENWHISPR_API_URL;
  process.env.OPENWHISPR_API_URL = TEST_API_URL;
  t.after(() => {
    if (previousApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
    else process.env.OPENWHISPR_API_URL = previousApiUrl;
  });
}

function managedPolicy(mode) {
  return {
    managed: true,
    policy: {
      version: 1,
      transcription: { allowedModes: [], allowedByokProviders: [] },
      llm: { allowedModes: [], allowedByokProviders: [], allowedEnterpriseProviders: [] },
      features: { agentEnabled: false, webSearchEnabled: false },
      sharing: { externalLinkSharing: "disabled" },
      dataRetention: {
        audioRetentionMaxDays: null,
        localHistoryMode: "user_choice",
        cloudBackupAllowed: false,
      },
      minAppVersion: null,
      updates: { mode },
    },
    policyUpdatedAt: "2026-11-03T00:00:00.000Z",
  };
}

// The verdict an earlier run left on disk for this credential.
function cachePolicyForHeaders(authHeaders, data) {
  const crypto = require("node:crypto");
  const { writeWorkspacePolicyCache } = require("../../src/helpers/workspacePolicyCache");
  const credentialHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(Object.entries(authHeaders)))
    .digest("hex");
  const identity = { apiOrigin: TEST_API_URL, credentialHash, accountId: null };
  writeWorkspacePolicyCache(path.join(userDataDirectory, "workspace-policy.json"), identity, data);
  return identity;
}

async function signOutUpdater(t, generation) {
  restoreUpdaterState(t);
  tokenState = { token: `sign-out-token-${generation}`, generation };
  fakeThis.databaseManager = scopedDatabase("departing-account");
  const win = {
    isDestroyed: () => false,
    webContents: { session: { cookies: { get: async () => [] } } },
  };
  fakeThis.windowManager = { controlPanelWindow: win, retireMeetingNotificationScope() {} };
  // Setting the fixture's signed-in scope starts collectors and a policy read.
  // Keep that setup work separate from the sign-out behavior under test.
  fakeThis.metaActivation = { flush: async () => {}, close: async () => {} };
  fakeThis.productEvents = { flush: async () => {} };
  await setScope("departing-account", generation);
  await fakeThis.refreshEffectivePolicy();
  fakeThis.updateManager = createUpdater();
  fakeThis.updateManager.updatePolicy({
    success: true,
    managed: true,
    policy: { updates: { mode: "it_managed" } },
  });
  return { manager: fakeThis.updateManager, win };
}

test("local sign-out restores guest updater readiness without a server or renderer response", async (t) => {
  useTestApi(t);
  const { manager } = await signOutUpdater(t, 100);
  const requests = [];
  t.mock.method(electronStub.net, "fetch", async (url, init) => {
    requests.push({ url, headers: init.headers, tokenState: { ...tokenState } });
    throw new Error("offline");
  });
  const result = await handlers.get("auth-clear-session")({ sender: {} });
  await new Promise(setImmediate);

  assert.equal(result.success, true);
  assert.equal(readBinding(), null);
  assert.equal(fakeThis.databaseManager.activeAccountId, null);
  assert.equal((await manager.getUpdateStatus()).policyReady, true);
  assert.equal((await manager.getUpdateStatus()).updateMode, "user_choice");
  assert.deepEqual(requests, []);
});

test(
  "local sign-out retires both collectors after close settles and prevents later dispatch",
  { timeout: 10_000 },
  async (t) => {
    const collectors = [
      { request: fakeThis.metaActivation.request, path: "/api/activation/device" },
      { request: fakeThis.productEvents.request, path: "/api/product-events/batch" },
    ];
    useTestApi(t);
    const { manager } = await signOutUpdater(t, 110);
    const uploaded = deferred();
    const response = deferred();
    const closing = deferred();
    const close = deferred();
    const requests = [];
    fakeThis.metaActivation.close = async () => {
      closing.resolve();
      await close.promise;
    };
    t.mock.method(electronStub.net, "fetch", async (url, init) => {
      requests.push({
        path: new URL(url).pathname,
        authorization: init.headers.Authorization,
        generation: tokenState.generation,
        signal: init.signal,
      });
      if (requests.length === collectors.length) uploaded.resolve();
      return response.promise;
    });
    const options = { method: "POST", body: {}, expectedAuthGeneration: 110 };
    const pending = collectors.map(({ request, path }) => request({ ...options, path }));
    t.after(async () => {
      close.resolve();
      response.resolve(Response.json({ accepted: [] }));
      await Promise.all(pending);
    });
    await uploaded.promise;
    const signOut = handlers.get("auth-clear-session")({ sender: {} });
    await closing.promise;
    assert.equal(tokenState.token, "sign-out-token-110");
    assert.deepEqual(
      requests.map(({ path, authorization, generation }) => ({ path, authorization, generation })),
      collectors.map(({ path }) => ({
        path,
        authorization: "Bearer sign-out-token-110",
        generation: 110,
      }))
    );

    close.resolve();
    assert.equal((await signOut).success, true);
    assert.deepEqual(tokenState, { token: null, generation: 111 });
    assert.ok(requests.every(({ signal }) => signal.aborted));
    assert.equal((await manager.getUpdateStatus()).policyReady, true);
    response.resolve(Response.json({ accepted: [] }));
    assert.ok((await Promise.all(pending)).every((result) => result.success === false));
    for (const { request, path } of collectors)
      assert.equal((await request({ ...options, path })).success, false);
    assert.equal(requests.length, 2, "no collector dispatches after the bearer is cleared");
  }
);

test("completed cookie sign-out discards a pending cookie-authorized updater policy", async (t) => {
  const { deferred } = require("./harness/deferred");
  const { manager, win } = await signOutUpdater(t, 102);
  tokenState = { token: null, generation: 102 };
  const clearing = deferred();
  const cleared = deferred();
  const requested = deferred();
  const reply = deferred();
  let cookie = "departing-cookie";
  win.webContents.session.cookies.get = async () =>
    cookie ? [{ name: "__Secure-openwhispr.session_token", value: cookie }] : [];
  win.webContents.session.clearStorageData = async (options) => {
    assert.deepEqual(options, { storages: ["cookies"] });
    clearing.resolve();
    await cleared.promise;
    cookie = null;
  };
  t.mock.method(electronStub.BrowserWindow, "fromWebContents", () => win);
  t.mock.method(electronStub.net, "fetch", async (_url, init) => {
    assert.equal(init.headers.Cookie, "__Secure-openwhispr.session_token=departing-cookie");
    requested.resolve();
    return reply.promise;
  });
  useTestApi(t);
  const response = {
    ok: true,
    status: 200,
    json: async () => ({ data: managedPolicy("it_managed") }),
  };
  t.after(() => {
    cleared.resolve();
    reply.resolve(response);
  });
  broadcasts.length = 0;
  const signOut = handlers.get("auth-clear-session")({ sender: {} });
  await clearing.promise;
  const policy = manager.refreshPolicy();
  await requested.promise;
  cleared.resolve();
  assert.equal((await signOut).success, true);
  await new Promise(setImmediate);
  assert.equal((await manager.getUpdateStatus()).policyReady, true);
  assert.equal((await manager.getUpdateStatus()).updateMode, "user_choice");

  reply.resolve(response);
  await policy;
  assert.equal((await manager.getUpdateStatus()).policyReady, true);
  assert.equal((await manager.getUpdateStatus()).updateMode, "user_choice");
});

test("an earlier consumer's bearer 401 permits guest updates while a held IT verdict stands", async (t) => {
  restoreUpdaterState(t);
  useTestApi(t);
  let refusals = 0;
  t.mock.method(electronStub.net, "fetch", async () => {
    refusals++;
    return { ok: false, status: 401, json: async () => ({}) };
  });
  // A 401 leaves the renderer's account scope in place, and another consumer
  // can receive it before the updater's first lookup.
  tokenState = { token: "expired-bearer", generation: 110 };
  fakeThis.databaseManager = scopedDatabase("expired-account");
  fakeThis.windowManager = { retireMeetingNotificationScope() {} };
  require("../../src/helpers/accountScopeBinding").persist("expired-account", "expired-bearer");
  fakeThis.updateManager = createUpdater();
  fakeThis.updateManager.httpExecutor = { resumeRequests() {}, abortRequests() {} };
  // The updater logs its checks to stdout, which the test runner also uses for
  // its own messages from this file's process.
  t.mock.method(console, "log", () => {});
  let checks = 0;
  t.mock.method(autoUpdater, "checkForUpdates", async () => {
    checks++;
    return null;
  });
  // Another consumer meets the 401 before the updater.
  await fakeThis.refreshEffectivePolicy();
  await fakeThis.updateManager.refreshPolicy();
  let status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, true);
  assert.equal(status.updateMode, "user_choice");
  fakeThis.updateManager._autoCheckForUpdates("Periodic");
  await new Promise(setImmediate);
  assert.equal(checks, 1);
  fakeThis.updateManager._autoCheckForUpdates("Periodic");
  await new Promise(setImmediate);
  assert.equal(checks, 2);
  assert.equal((await fakeThis.updateManager.getUpdateStatus()).policyReady, true);
  assert.equal(refusals, 1);

  cachePolicyForHeaders(
    { Authorization: "Bearer expired-managed-bearer" },
    managedPolicy("it_managed")
  );
  tokenState = { token: "expired-managed-bearer", generation: 111 };
  fakeThis.updateManager.invalidatePolicy();
  const refusalsBefore = refusals;
  await fakeThis.updateManager.refreshPolicy();
  await new Promise(setImmediate);
  assert.equal(refusals, refusalsBefore + 1);
  status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, true);
  assert.equal(status.updateMode, "it_managed");
});

// Without evidence that anything manages the account, a failed lookup
// restricts nothing (effectivePolicyManager.js), updates included.
test("earlier non-401 policy failures leave a never-managed account's updates to the user", async (t) => {
  restoreUpdaterState(t);
  useTestApi(t);
  fakeThis.databaseManager = scopedDatabase("unavailable-account");
  fakeThis.windowManager = { retireMeetingNotificationScope() {} };
  let requests = 0;
  let httpStatus;
  t.mock.method(electronStub.net, "fetch", async () => {
    requests++;
    if (httpStatus === undefined) throw new Error("offline");
    return { ok: false, status: httpStatus, json: async () => ({}) };
  });
  for (const [index, status] of [403, 503, undefined].entries()) {
    httpStatus = status;
    tokenState = { token: `unavailable-bearer-${index}`, generation: 112 + index };
    fakeThis.updateManager = createUpdater();
    await fakeThis.refreshEffectivePolicy();
    await fakeThis.updateManager.refreshPolicy();
    const updateStatus = await fakeThis.updateManager.getUpdateStatus();
    assert.equal(updateStatus.policyReady, true);
    assert.equal(updateStatus.updateMode, "user_choice");
    fakeThis.updateManager.cleanup();
  }
  assert.ok(requests >= 3);
});

test("a refused bearer the server called unresolvable stays fail-closed, not a guest", async (t) => {
  restoreUpdaterState(t);
  useTestApi(t);
  t.mock.method(electronStub.net, "fetch", async () => ({
    ok: false,
    status: 401,
    json: async () => ({}),
  }));
  // The fail-closed marker an earlier POLICY_UNRESOLVABLE left on disk.
  cachePolicyForHeaders(
    { Authorization: "Bearer unresolved-bearer" },
    {
      managed: false,
      policy: null,
      policyUpdatedAt: null,
      requiresManagedPolicy: true,
    }
  );
  tokenState = { token: "unresolved-bearer", generation: 115 };
  fakeThis.databaseManager = scopedDatabase(null);
  fakeThis.windowManager = { retireMeetingNotificationScope() {} };
  fakeThis.updateManager = createUpdater();
  await fakeThis.updateManager.refreshPolicy();
  const status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, false);
  assert.equal(status.updateMode, null);
});

test("a sign-in-required device policy deployed while signed out sets the updater's mode", async (t) => {
  const {
    defaultDevicePolicy,
    normalizeDeviceValues,
  } = require("../../src/helpers/managedDevicePolicy");
  restoreUpdaterState(t);
  useTestApi(t);
  const deviceSnapshot = fakeThis.managedDevicePolicy.getSnapshot;
  let device = normalizeDeviceValues({});
  fakeThis.managedDevicePolicy.getSnapshot = () => device;
  t.after(() => {
    fakeThis.managedDevicePolicy.getSnapshot = deviceSnapshot;
  });
  tokenState = { token: null, generation: 118 };
  fakeThis.databaseManager = scopedDatabase(null);
  fakeThis.windowManager = { retireMeetingNotificationScope() {} };
  fakeThis.updateManager = createUpdater();
  await fakeThis.updateManager.refreshPolicy();
  assert.equal((await fakeThis.updateManager.getUpdateStatus()).updateMode, "user_choice");

  const policy = defaultDevicePolicy();
  policy.updates.mode = "it_managed";
  device = normalizeDeviceValues({ Policy: JSON.stringify(policy) });
  await fakeThis.refreshEffectivePolicy();
  const status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, true);
  assert.equal(status.updateMode, "it_managed");
});

test("under a device policy, an outage with nothing held leaves updates unavailable once it fails", async (t) => {
  const {
    defaultDevicePolicy,
    normalizeDeviceValues,
  } = require("../../src/helpers/managedDevicePolicy");
  restoreUpdaterState(t);
  useTestApi(t);
  const deviceSnapshot = fakeThis.managedDevicePolicy.getSnapshot;
  const device = normalizeDeviceValues({ Policy: JSON.stringify(defaultDevicePolicy()) });
  fakeThis.managedDevicePolicy.getSnapshot = () => device;
  t.after(() => {
    fakeThis.managedDevicePolicy.getSnapshot = deviceSnapshot;
  });
  let goOffline;
  t.mock.method(
    electronStub.net,
    "fetch",
    () => new Promise((_resolve, reject) => (goOffline = reject))
  );
  tokenState = { token: "device-managed-bearer", generation: 117 };
  fakeThis.databaseManager = scopedDatabase(null);
  fakeThis.windowManager = { retireMeetingNotificationScope() {} };
  fakeThis.updateManager = createUpdater();
  const lookup = fakeThis.updateManager.refreshPolicy();
  await new Promise(setImmediate);
  // A verdict still on its way is pending, not unavailable.
  let status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, false);
  assert.equal(status.policyUnavailable, false);

  goOffline(new Error("offline"));
  await lookup;
  status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, false);
  assert.equal(status.policyUnavailable, true);
  assert.equal(status.updateMode, null);
});

for (const [index, { name, data, mode }] of [
  {
    name: "unresolved",
    data: {
      managed: false,
      policy: null,
      policyUpdatedAt: null,
      requiresManagedPolicy: true,
    },
    mode: null,
  },
  { name: "IT-managed", data: managedPolicy("it_managed"), mode: "it_managed" },
  { name: "always-on", data: managedPolicy("always_on"), mode: "always_on" },
  { name: "unmanaged", data: null, mode: "user_choice" },
].entries()) {
  test(`cookie expiry preserves ${name} policy in main and updater lookups`, async (t) => {
    restoreUpdaterState(t);
    useTestApi(t);
    const { readWorkspacePolicyCache } = require("../../src/helpers/workspacePolicyCache");
    tokenState = { token: null, generation: 140 + index };
    fakeThis.databaseManager = scopedDatabase(null);
    let cookieValue;
    const cookieName = "__Secure-openwhispr.session_token";
    fakeThis.windowManager = {
      controlPanelWindow: {
        isDestroyed: () => false,
        webContents: {
          session: { cookies: { get: async () => [{ name: cookieName, value: cookieValue }] } },
        },
      },
      retireMeetingNotificationScope() {},
    };
    let requests = 0;
    t.mock.method(electronStub.net, "fetch", async (_url, init) => {
      requests++;
      assert.equal(init.headers.Cookie, `${cookieName}=${cookieValue}`);
      return { ok: false, status: 401, json: async () => ({}) };
    });
    fakeThis.updateManager = createUpdater();
    fakeThis.updateManager.setAutoUpdatesEnabled(false);
    for (const consumer of ["main", "updater"]) {
      cookieValue = `expired-${name}-${consumer}`;
      const identity =
        data && cachePolicyForHeaders({ Cookie: `${cookieName}=${cookieValue}` }, data);
      if (consumer === "main") {
        const snapshot = await fakeThis.refreshEffectivePolicy();
        assert.equal(snapshot.success, mode !== null);
        if (mode === null) assert.equal(snapshot.code, "POLICY_UNRESOLVABLE");
        else assert.equal(snapshot.managed, data !== null);
      } else {
        await fakeThis.updateManager.refreshPolicy();
        const status = await fakeThis.updateManager.getUpdateStatus();
        assert.equal(status.policyReady, mode !== null);
        assert.equal(status.updateMode, mode);
        assert.equal(status.effectiveAutoUpdatesEnabled, mode === "always_on");
        if (mode === null) {
          assert.equal(
            (await fakeThis.updateManager.checkForUpdates()).code,
            "UPDATE_POLICY_UNAVAILABLE"
          );
        }
        await new Promise(setImmediate);
      }
      if (data?.requiresManagedPolicy) {
        assert.equal(
          readWorkspacePolicyCache(path.join(userDataDirectory, "workspace-policy.json"), identity)
            .requiresManagedPolicy,
          true
        );
      }
    }
    assert.equal(requests, 2);
  });
}

test("a stray cookie leaves a signed-out member a guest without reaching the API", async (t) => {
  restoreUpdaterState(t);
  useTestApi(t);
  const requests = [];
  t.mock.method(electronStub.net, "fetch", async (_url, init) => {
    requests.push(init.headers);
    throw new Error("offline");
  });
  tokenState = { token: null, generation: 120 };
  fakeThis.databaseManager = scopedDatabase(null);
  fakeThis.windowManager = {
    controlPanelWindow: {
      isDestroyed: () => false,
      webContents: {
        session: { cookies: { get: async () => [{ name: "_ga", value: "GA1.1.123" }] } },
      },
    },
    retireMeetingNotificationScope() {},
  };
  fakeThis.updateManager = createUpdater();
  await fakeThis.updateManager.refreshPolicy();
  const status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, true);
  assert.equal(status.updateMode, "user_choice");
  assert.deepEqual(requests, []);
});

test("a stray cookie never reaches the API for an account with no session to send", async (t) => {
  restoreUpdaterState(t);
  useTestApi(t);
  const requests = [];
  t.mock.method(electronStub.net, "fetch", async (_url, init) => {
    requests.push(init.headers);
    throw new Error("offline");
  });
  tokenState = { token: null, generation: 125 };
  fakeThis.databaseManager = scopedDatabase("stray-cookie-account");
  fakeThis.windowManager = {
    controlPanelWindow: {
      isDestroyed: () => false,
      webContents: {
        session: { cookies: { get: async () => [{ name: "_ga", value: "GA1.1.123" }] } },
      },
    },
    retireMeetingNotificationScope() {},
  };
  fakeThis.updateManager = createUpdater();
  await fakeThis.updateManager.refreshPolicy();
  assert.deepEqual(requests, []);
});

test("an offline restart adopts the cached verdict without waiting for the network", async (t) => {
  restoreUpdaterState(t);
  useTestApi(t);
  let goOffline;
  t.mock.method(
    electronStub.net,
    "fetch",
    () => new Promise((_resolve, reject) => (goOffline = reject))
  );
  t.after(() => goOffline?.(new Error("offline")));
  cachePolicyForHeaders({ Authorization: "Bearer restarted-bearer" }, managedPolicy("always_on"));
  tokenState = { token: "restarted-bearer", generation: 130 };
  fakeThis.databaseManager = scopedDatabase(null);
  fakeThis.windowManager = { retireMeetingNotificationScope() {} };
  fakeThis.updateManager = createUpdater();
  await Promise.race([fakeThis.updateManager.refreshPolicy(), new Promise(setImmediate)]);
  const status = await fakeThis.updateManager.getUpdateStatus();
  assert.equal(status.policyReady, true);
  assert.equal(status.updateMode, "always_on");
});

test("a relaunch with a staged macOS update restarts into it whatever the update policy", async (t) => {
  restoreUpdaterState(t);
  const calls = [];
  fakeThis.updateManager = {
    hasStagedUpdate: () => true,
    restartIntoStagedUpdate: async () => {
      calls.push("restart");
      return { success: true };
    },
    installUpdate: async () => ({ success: false, code: "UPDATES_MANAGED_BY_ORG" }),
    deferInstallOnQuit: () => calls.push("defer"),
    cleanup() {},
  };
  Object.assign(electronStub.app, {
    quit: () => calls.push("quit"),
    relaunch: () => calls.push("relaunch"),
  });
  t.after(() => {
    delete electronStub.app.quit;
    delete electronStub.app.relaunch;
  });
  await handlers.get("relaunch-app")();
  assert.deepEqual(calls, ["restart"]);
});

test("cookie storage failure still clears the local bearer and reports the failure", async (t) => {
  const { win } = await signOutUpdater(t, 104);
  win.webContents.session.clearStorageData = async () => {
    throw new Error("cookie storage unavailable");
  };
  t.mock.method(electronStub.BrowserWindow, "fromWebContents", () => win);
  const result = await handlers.get("auth-clear-session")({ sender: {} });

  assert.deepEqual(result, { success: false, error: "cookie storage unavailable" });
  assert.deepEqual(tokenState, { token: null, generation: 105 });
  assert.equal(readBinding(), null);
  assert.equal(fakeThis.databaseManager.activeAccountId, null);
});

test("account deletion cannot clear, reset, or restart a replacement sign-in", async (t) => {
  const { win } = await signOutUpdater(t, 204);
  const replacement = { token: "replacement", generation: 205 };
  win.webContents.session.clearStorageData = async () => {
    tokenState = replacement;
  };
  t.mock.method(electronStub.BrowserWindow, "fromWebContents", () => win);
  const event = { sender: {} };
  const clear = handlers.get("auth-clear-session");
  assert.equal((await clear(event, 204)).code, "AUTH_CONTEXT_CHANGED");
  for (const [channel, args] of [
    ["auth-clear-session", [204]],
    ["db-shared-dictionary-clear", [undefined, 204]],
    ["cleanup-app", [204]],
  ]) {
    assert.equal(
      (await handlers.get(channel)(event, ...args)).code,
      "AUTH_CONTEXT_CHANGED",
      channel
    );
  }
  // The unguarded handler would try to call app.relaunch/quit, absent in this stub.
  await handlers.get("relaunch-app")(event, 204);
  assert.deepEqual(tokenState, replacement);
});

test("signed-out transitions restore guest meeting detection without granting a replacement bearer guest permissions", async (t) => {
  const { createAudioFeaturePolicy } = require("../../src/helpers/audioFeaturePolicy");
  const originalManager = fakeThis.windowManager;
  const originalEngine = fakeThis.meetingDetectionEngine;
  const originalPolicy = fakeThis._audioFeaturePolicy;
  const originalAccount = databaseManager.activeAccountId;
  const originalTokenState = tokenState;
  t.after(() => {
    fakeThis.windowManager = originalManager;
    fakeThis.meetingDetectionEngine = originalEngine;
    fakeThis._audioFeaturePolicy = originalPolicy;
    databaseManager.activeAccountId = originalAccount;
    tokenState = originalTokenState;
  });
  const applied = [];
  fakeThis.windowManager = { notificationPrefs: {}, retireMeetingNotificationScope() {} };
  fakeThis.meetingDetectionEngine = { setPreferences: (prefs) => applied.push(prefs) };
  fakeThis._audioFeaturePolicy = createAudioFeaturePolicy({
    getPolicy: async () => ({ success: false }),
    onChange: () => fakeThis._syncMeetingDetectorPolicy(),
  });
  fakeThis._audioFeaturePolicy.update({
    success: true,
    managed: true,
    policy: { features: { meetingRecordingEnabled: false } },
  });
  await handlers.get("sync-notification-preferences")(
    {},
    {
      notificationsEnabled: true,
      notifyMeetingDetection: true,
      meetingProcessDetection: true,
    }
  );
  assert.deepEqual(applied.at(-1), { audioDetection: false, processDetection: false });

  tokenState = { token: null, generation: 40 };
  handleAuthTokenChange(tokenState);
  assert.equal(fakeThis._audioFeaturePolicy.failure("meeting"), null);
  assert.deepEqual(applied.at(-1), { audioDetection: true, processDetection: true });

  tokenState = { token: "replacement-bearer", generation: 41 };
  handleAuthTokenChange(tokenState);
  assert.equal(fakeThis._audioFeaturePolicy.failure("meeting").code, "POLICY_UNRESOLVABLE");
  await setScope(null, 41);
  assert.equal(fakeThis._audioFeaturePolicy.failure("meeting").code, "POLICY_UNRESOLVABLE");

  tokenState = { token: null, generation: 42 };
  databaseManager.activeAccountId = "departing-account";
  await setScope(null, 42);
  assert.equal(fakeThis._audioFeaturePolicy.failure("meeting"), null);
  assert.deepEqual(applied.at(-1), { audioDetection: true, processDetection: true });
});

test("senderless audio policy uses the current bearer or a live app window's cookies, while renderer auth stays scoped", async (t) => {
  const originalManager = fakeThis.windowManager;
  const originalAccount = databaseManager.activeAccountId;
  const originalTokenState = tokenState;
  const originalApiUrl = process.env.OPENWHISPR_API_URL;
  t.after(() => {
    fakeThis.windowManager = originalManager;
    databaseManager.activeAccountId = originalAccount;
    tokenState = originalTokenState;
    if (originalApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
    else process.env.OPENWHISPR_API_URL = originalApiUrl;
  });
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  const requests = [];
  t.mock.method(electronStub.net, "fetch", async (_url, init) => {
    requests.push(init.headers);
    return {
      ok: true,
      status: 200,
      json: async () => ({ data: { managed: false, policy: null, policyUpdatedAt: null } }),
    };
  });
  const windowWithCookie = (value, destroyed = false) => ({
    isDestroyed: () => destroyed,
    webContents: {
      session: {
        cookies: { get: async () => (value ? [{ name: "openwhispr.session_token", value }] : []) },
      },
    },
  });
  const renderer = windowWithCookie("renderer-session");
  t.mock.method(electronStub.BrowserWindow, "fromWebContents", () => renderer);
  for (const [token, controlPanel, main, event, expected] of [
    ["cli-bearer", null, null, {}, { Authorization: "Bearer cli-bearer" }],
    [
      null,
      windowWithCookie("control-session"),
      null,
      {},
      { Cookie: "openwhispr.session_token=control-session" },
    ],
    [
      null,
      windowWithCookie("stale", true),
      windowWithCookie("main-session"),
      {},
      { Cookie: "openwhispr.session_token=main-session" },
    ],
    [
      null,
      windowWithCookie("control-session"),
      null,
      { sender: {} },
      { Cookie: "openwhispr.session_token=renderer-session" },
    ],
    [null, windowWithCookie(""), null, {}, null],
  ]) {
    tokenState = { token, generation: tokenState.generation + 1 };
    databaseManager.activeAccountId = expected ? "cli-account" : null;
    fakeThis.windowManager = { controlPanelWindow: controlPanel, mainWindow: main };
    const before = requests.length;
    assert.deepEqual(
      await fakeThis._audioFeaturePolicy.run(event, "upload", () => ({ success: true })),
      { success: true }
    );
    // With a verdict already held, the lookup runs behind the answer.
    for (let turn = 0; expected && turn < 50 && requests.length === before; turn++) {
      await new Promise(setImmediate);
    }
    assert.equal(requests.length - before, expected ? 1 : 0);
    if (expected) {
      for (const [key, value] of Object.entries(expected)) {
        assert.equal(requests.at(-1)[key], value);
      }
    }
  }
});

test("a token rotation keeps the account's running jobs and meeting; another account ends them", async (t) => {
  const { createAudioFeaturePolicy } = require("../../src/helpers/audioFeaturePolicy");
  const { deferred } = require("./harness/deferred");
  const originalPolicy = fakeThis._audioFeaturePolicy;
  const originalRefresh = fakeThis.refreshEffectivePolicy;
  const originalStop = fakeThis._stopMeetingForPolicy;
  const originalAccount = databaseManager.activeAccountId;
  const originalTokenState = tokenState;
  t.after(() => {
    fakeThis._audioFeaturePolicy = originalPolicy;
    fakeThis.refreshEffectivePolicy = originalRefresh;
    fakeThis._stopMeetingForPolicy = originalStop;
    databaseManager.activeAccountId = originalAccount;
    tokenState = originalTokenState;
  });
  const allowed = { success: true, managed: true, policy: { features: {} } };
  const stops = [];
  fakeThis._stopMeetingForPolicy = (reason) => stops.push(reason);

  for (const [nextAccount, accountChanged] of [
    ["rotation-account", false],
    ["other-account", true],
  ]) {
    stops.length = 0;
    let lookup = deferred();
    fakeThis.refreshEffectivePolicy = () => lookup.promise;
    fakeThis._audioFeaturePolicy = createAudioFeaturePolicy({ getPolicy: () => lookup.promise });
    tokenState = { token: "rotation-token-a", generation: 60 };
    databaseManager.activeAccountId = "rotation-account";
    await setScope("rotation-account", 60);
    fakeThis._audioFeaturePolicy.update(allowed);

    const entered = deferred();
    const finish = deferred();
    const upload = fakeThis._audioFeaturePolicy.run({}, "upload", async () => {
      entered.resolve();
      await finish.promise;
      return { success: true };
    });
    await entered.promise;
    lookup.resolve(allowed);
    lookup = deferred();

    tokenState = { token: "rotation-token-b", generation: 61 };
    handleAuthTokenChange(tokenState);
    await setScope(nextAccount, 61);
    // The same account's live meeting keeps transcribing until the new verdict
    // arrives; nothing keeps the previous account's verdict.
    assert.equal(
      fakeThis._audioFeaturePolicy.activeFailure("meeting")?.code ?? null,
      accountChanged ? "POLICY_UNRESOLVABLE" : null
    );
    assert.equal(fakeThis._audioFeaturePolicy.failure("meeting").code, "POLICY_UNRESOLVABLE");
    finish.resolve();

    assert.deepEqual(stops, accountChanged ? ["accountChanged"] : []);
    assert.equal((await upload).success, !accountChanged);
    lookup.resolve(allowed);
    await new Promise(setImmediate);
    assert.equal(fakeThis._audioFeaturePolicy.failure("meeting"), null);
  }
});

for (const outcome of [
  "allowed",
  "revoked",
  "revoked then restored",
  "signed out",
  "account switched",
]) {
  test(`dictation finishing during token rotation: ${outcome}`, async (t) => {
    const { deferred } = require("./harness/deferred");
    const IPCHandlers = require(handlersModulePath);
    const previous = {
      whisperManager: fakeThis.whisperManager,
      refreshEffectivePolicy: fakeThis.refreshEffectivePolicy,
      _stopRemoteProductWork: fakeThis._stopRemoteProductWork,
      _retireDisallowedProductWork: fakeThis._retireDisallowedProductWork,
      _stopMeetingForPolicy: fakeThis._stopMeetingForPolicy,
      _meetingMicStreaming: fakeThis._meetingMicStreaming,
    };
    const previousTokenState = tokenState;
    const previousAccount = databaseManager.activeAccountId;
    const previousApiUrl = process.env.OPENWHISPR_API_URL;
    const entered = deferred();
    const finish = deferred();
    const refreshed = deferred();
    let pending;
    t.after(async () => {
      finish.resolve({ success: true, text: "completed dictation" });
      refreshed.resolve();
      await pending;
      Object.assign(fakeThis, previous);
      tokenState = previousTokenState;
      databaseManager.activeAccountId = previousAccount;
      if (previousApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
      else process.env.OPENWHISPR_API_URL = previousApiUrl;
      await fakeThis.refreshEffectivePolicy();
    });

    process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
    const generation = tokenState.generation + 1;
    tokenState = { token: `completion-token-${generation}`, generation };
    await setScope("completion-account", generation);
    await fakeThis.refreshEffectivePolicy();
    fakeThis.refreshEffectivePolicy = () => refreshed.promise;
    fakeThis._stopRemoteProductWork = IPCHandlers.prototype._stopRemoteProductWork.bind(fakeThis);
    fakeThis._retireDisallowedProductWork =
      IPCHandlers.prototype._retireDisallowedProductWork.bind(fakeThis);
    const stops = [];
    fakeThis._stopMeetingForPolicy = (reason) => {
      stops.push(reason);
      fakeThis._meetingMicStreaming = null;
    };
    const meeting = { disconnect: async () => {} };
    fakeThis._meetingMicStreaming = meeting;
    fakeThis.whisperManager = {
      transcribeLocalWhisper: async () => {
        entered.resolve();
        return finish.promise;
      },
    };
    pending = handlers.get("transcribe-local-whisper")({ sender: {} }, new Uint8Array([1]));
    await entered.promise;
    handleAuthTokenChange({
      token: `completion-token-${generation + 1}`,
      generation: generation + 1,
    });
    await setScope("completion-account", generation + 1);
    finish.resolve({ success: true, text: "completed dictation" });
    await new Promise(setImmediate);
    assert.deepEqual(stops, []);
    assert.equal(fakeThis._meetingMicStreaming, meeting);

    if (outcome === "signed out") {
      handleAuthTokenChange({ token: null, generation: generation + 2 });
    } else {
      if (outcome === "account switched") {
        await setScope("replacement-account", generation + 1);
        fakeThis._meetingMicStreaming = meeting;
      }
      const snapshot = {
        success: true,
        managed: false,
        accountId: databaseManager.activeAccountId,
        authGeneration: generation + 1,
      };
      if (outcome.startsWith("revoked")) {
        const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
        policy.transcription.allowedModes = ["providers"];
        fakeThis.effectivePolicyManager.updateWorkspace({ ...snapshot, managed: true, policy });
      }
      if (outcome !== "revoked") fakeThis.effectivePolicyManager.updateWorkspace(snapshot);
    }
    refreshed.resolve();
    const result = await pending;
    if (outcome === "allowed") assert.equal(result.text, "completed dictation");
    else
      assert.equal(
        result.code,
        ["signed out", "account switched"].includes(outcome)
          ? "AUTH_CONTEXT_CHANGED"
          : "DEVICE_POLICY_BLOCKED"
      );
    assert.deepEqual(
      stops,
      ["signed out", "account switched"].includes(outcome) ? ["accountChanged"] : []
    );
    if (outcome === "allowed" || outcome === "account switched")
      assert.equal(fakeThis._meetingMicStreaming, meeting);
  });
}

for (const provider of ["whisper", "parakeet"]) {
  for (const outcome of [
    "permitted",
    "denied",
    "pending permitted",
    "pending denied",
    "second account",
    "sign-out",
  ]) {
    test(`guest local dictation follows its first account: ${provider}, ${outcome}`, async (t) => {
      const { deferred } = require("./harness/deferred");
      const IPCHandlers = require(handlersModulePath);
      const entered = deferred(),
        finish = deferred(),
        policyReady = deferred();
      const previous = {
        whisperManager: Object.getOwnPropertyDescriptor(fakeThis, "whisperManager"),
        parakeetManager: Object.getOwnPropertyDescriptor(fakeThis, "parakeetManager"),
        retire: fakeThis._retireDisallowedProductWork,
        tokenState,
        account: databaseManager.activeAccountId,
      };
      const apiUrl = process.env.OPENWHISPR_API_URL;
      process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
      let pending;
      t.after(async () => {
        finish.resolve({ success: true, text: "guest dictation" });
        policyReady.resolve();
        await pending;
        for (const property of ["whisperManager", "parakeetManager"])
          if (previous[property]) Object.defineProperty(fakeThis, property, previous[property]);
          else delete fakeThis[property];
        fakeThis._retireDisallowedProductWork = previous.retire;
        tokenState = previous.tokenState;
        databaseManager.activeAccountId = previous.account;
        if (apiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
        else process.env.OPENWHISPR_API_URL = apiUrl;
        await fakeThis.refreshEffectivePolicy();
      });
      const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
      if (outcome.includes("denied")) policy.transcription.allowedModes = ["providers"];
      t.mock.method(electronStub.net, "fetch", async (url) => {
        assert.ok(url.endsWith("/api/workspace-policy"));
        if (outcome.startsWith("pending")) await policyReady.promise;
        return Response.json({
          data: { managed: true, policy, policyUpdatedAt: "2026-11-12T00:00:00.000Z" },
        });
      });
      const generation = tokenState.generation + 1;
      handleAuthTokenChange({ token: null, generation });
      await fakeThis.refreshEffectivePolicy();
      fakeThis._retireDisallowedProductWork =
        IPCHandlers.prototype._retireDisallowedProductWork.bind(fakeThis);
      let decoderSignal;
      fakeThis[`${provider}Manager`] = {
        [`transcribeLocal${provider === "whisper" ? "Whisper" : "Parakeet"}`]: async (
          _audio,
          { signal }
        ) => {
          decoderSignal = signal;
          entered.resolve();
          return finish.promise;
        },
      };
      pending = handlers.get(`transcribe-local-${provider}`)({ sender: {} }, new Uint8Array([1]));
      await entered.promise;
      const accountId = `first-${provider}-${outcome}`;
      handleAuthTokenChange({ token: `token-${accountId}`, generation: generation + 1 });
      await setScope(accountId, generation + 1);
      if (!outcome.startsWith("pending")) await fakeThis.refreshEffectivePolicy();
      if (outcome === "second account") {
        handleAuthTokenChange({ token: `second-${accountId}`, generation: generation + 2 });
        await setScope(`second-${accountId}`, generation + 2);
        await fakeThis.refreshEffectivePolicy();
      } else if (outcome === "sign-out") {
        handleAuthTokenChange({ token: null, generation: generation + 2 });
        await fakeThis.refreshEffectivePolicy();
      }
      finish.resolve({ success: true, text: "guest dictation" });
      if (outcome.startsWith("pending")) {
        let result;
        void pending.then((value) => (result = value));
        await new Promise(setImmediate);
        assert.equal(result, undefined, "the new account's verdict must decide completion");
        policyReady.resolve();
      }
      const result = await pending;
      if (outcome.includes("denied")) {
        assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
        assert.equal(decoderSignal.aborted, true);
      } else if (["second account", "sign-out"].includes(outcome)) {
        assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
        assert.equal(result.text, undefined);
      } else {
        assert.deepEqual(result, { success: true, text: "guest dictation" });
        assert.equal(decoderSignal.aborted, false);
      }
    });
  }
}

// Runs an enterprise meeting under `workspace-a`, owned by main, and reports every stop.
async function enterpriseMeeting(t, generation) {
  const originalStop = fakeThis._stopMeetingForPolicy;
  const originalManager = fakeThis.enterpriseIdentityManager;
  const originalAccount = databaseManager.activeAccountId;
  const originalTokenState = tokenState;
  t.after(() => {
    fakeThis._stopMeetingForPolicy = originalStop;
    fakeThis.enterpriseIdentityManager = originalManager;
    fakeThis._activeEnterpriseAudioMeeting = false;
    databaseManager.activeAccountId = originalAccount;
    tokenState = originalTokenState;
  });
  const stops = [];
  fakeThis._stopMeetingForPolicy = (reason) => {
    stops.push(reason);
    fakeThis._activeEnterpriseAudioMeeting = false;
  };
  fakeThis.enterpriseIdentityManager = {
    getConfig: async ({ accountId, workspaceId, expectedAuthGeneration }) => ({
      success: true,
      accountId,
      workspaceId,
      authGeneration: expectedAuthGeneration,
      config: { generation: 1, providers: [] },
    }),
    clear: () => {},
  };
  const loadConfig = (accountId, workspaceId, authGeneration) =>
    handlers.get("get-managed-enterprise-config")({}, accountId, workspaceId, authGeneration);
  const clear = (options) => handlers.get("clear-managed-enterprise-identity")({}, options);
  const next = (accountId, workspaceId) => ({ next: { accountId, workspaceId } });
  const rotate = (generation) => {
    tokenState = { token: `enterprise-token-${generation}`, generation };
    handleAuthTokenChange(tokenState);
  };

  rotate(generation);
  await setScope("enterprise-account", generation);
  databaseManager.activeAccountId = "enterprise-account";
  await loadConfig("enterprise-account", "workspace-a", generation);
  fakeThis._activeEnterpriseAudioMeeting = true;
  stops.length = 0;
  return { stops, loadConfig, clear, next, rotate };
}

test("an enterprise meeting outlives a token rotation and any clear that names no scope", async (t) => {
  const { stops, loadConfig, clear, next, rotate } = await enterpriseMeeting(t, 70);
  rotate(71);
  // A window booting mid-rotation reads no scope yet and clears without one.
  await clear();
  await clear(next("enterprise-account", "workspace-a"));
  await setScope("enterprise-account", 71);
  await loadConfig("enterprise-account", "workspace-a", 71);
  assert.deepEqual(stops, [], "a same-account token rotation keeps the meeting");
});

test("an enterprise meeting stops as soon as the renderer moves to another workspace, even before the scope resolves", async (t) => {
  const { stops, loadConfig, clear, next, rotate } = await enterpriseMeeting(t, 72);
  rotate(73);
  await clear(next("enterprise-account", "workspace-b"));
  assert.deepEqual(stops, ["workspaceChanged"]);
  // The config request that would otherwise have noticed is refused meanwhile.
  await assert.rejects(loadConfig("enterprise-account", "workspace-b", 73), {
    code: "AUTH_CONTEXT_CHANGED",
  });
});

test("an enterprise meeting stops when the workspace is cleared with no config to follow", async (t) => {
  const { stops, clear, next } = await enterpriseMeeting(t, 74);
  await clear({ next: { accountId: "enterprise-account", workspaceId: 7 } });
  assert.deepEqual(stops, [], "a malformed scope is ignored");
  await clear(next("enterprise-account", null));
  assert.deepEqual(stops, ["workspaceChanged"]);
});

test("an enterprise meeting stops for another account once main learns it, not on the renderer's clear", async (t) => {
  const { stops, clear, rotate } = await enterpriseMeeting(t, 76);
  rotate(77);
  await clear();
  assert.deepEqual(stops, []);
  await setScope("other-account", 77);
  // The account scope change stops any meeting as well; every stop names the account.
  assert.ok(stops.length > 0 && stops.every((reason) => reason === "accountChanged"), stops);
});

test("account deletion updates deleted and relocated note mirrors when the enterprise vault won't clear", async (t) => {
  const originalTokenState = tokenState;
  const originals = {
    enterpriseAudioCredentials: fakeThis.enterpriseAudioCredentials,
    metaActivation: fakeThis.metaActivation,
    _asyncMirrorDelete: fakeThis._asyncMirrorDelete,
    _asyncMirrorWrite: fakeThis._asyncMirrorWrite,
  };
  t.after(() => {
    Object.assign(fakeThis, originals);
    delete connectorManager.disconnectAll;
    delete databaseManager.deleteAccountData;
    tokenState = originalTokenState;
  });
  const mirrored = [];
  const rewritten = [];
  const relocatedNote = { id: 13, folder_id: null, account_id: "another-account" };
  tokenState = { token: "delete-token", generation: 90 };
  await setScope("deleted-account", 90);
  connectorManager.disconnectAll = async () => {};
  databaseManager.deleteAccountData = () => ({
    deletedNoteIds: [11, 12],
    deletedFolderIds: [10],
    relocatedNotes: [
      relocatedNote,
      { id: 14, folder_id: null, deleted_at: "2026-10-01T00:00:00Z" },
    ],
  });
  fakeThis.metaActivation = { purge: () => {} };
  fakeThis._asyncMirrorDelete = (noteId) => mirrored.push(noteId);
  fakeThis._asyncMirrorWrite = (note) => rewritten.push(note);
  fakeThis.enterpriseAudioCredentials = {
    removeAccount: async () => {
      throw new Error("vault locked");
    },
  };

  const result = await handlers.get("delete-account-data")({}, "deleted-account", 90);
  assert.equal(result.success, true);
  assert.deepEqual(mirrored, [11, 12]);
  assert.deepEqual(rewritten, [relocatedNote]);
  // Other accounts' rows are for the mirror only, never the renderer.
  assert.equal("relocatedNotes" in result, false);
  assert.deepEqual(result.deletedNoteIds, [11, 12]);
});

test("folder handlers mirror other accounts' released notes without returning them", async (t) => {
  const originals = {
    _mirrorRemovedFolder: fakeThis._mirrorRemovedFolder,
    _asyncMirrorWrite: fakeThis._asyncMirrorWrite,
  };
  t.after(() => {
    Object.assign(fakeThis, originals);
    delete databaseManager.deleteFolder;
    delete databaseManager.hardDeleteFolder;
    delete databaseManager.relocateRevokedFolder;
  });
  const released = [
    { id: 21, title: "Salary review", account_id: "other-account", deleted_at: null },
  ];
  const mirroredResults = [];
  const rewritten = [];
  fakeThis._mirrorRemovedFolder = (result) => mirroredResults.push(result);
  fakeThis._asyncMirrorWrite = (note) => rewritten.push(note.id);
  databaseManager.deleteFolder = (id) => ({
    success: true,
    id,
    folderIds: [id],
    noteIds: [3],
    relocatedNotes: released,
  });
  const unfiled = { id: 4, title: "Mine", account_id: "active-account" };
  databaseManager.hardDeleteFolder = (id) => ({
    success: true,
    id,
    noteIds: [3],
    relocatedNotes: [...released, unfiled],
    preservedNotes: [],
    unfiledNotes: [unfiled],
  });
  const fork = { id: 30, title: "Draft (fork)" };
  databaseManager.relocateRevokedFolder = () => ({
    success: true,
    folder: null,
    relocatedNotes: [fork],
    unfiledNotes: [],
    deletedNoteIds: [],
    releasedNotes: released,
  });

  const deleted = await handlers.get("db-delete-folder")({}, 7);
  assert.deepEqual(deleted, { success: true, id: 7, folderIds: [7], noteIds: [3] });
  const hardDeleted = await handlers.get("db-hard-delete-folder")({}, 7);
  assert.deepEqual(hardDeleted, {
    success: true,
    id: 7,
    noteIds: [3],
    preservedNotes: [],
    unfiledNotes: [unfiled],
  });
  // Main still rewrote the released notes' mirror files.
  assert.deepEqual(
    mirroredResults.map((result) => result.relocatedNotes.map((note) => note.id)),
    [[21], [21, 4]]
  );

  const relocated = await handlers.get("db-relocate-revoked-folder")({}, 7, 1, false);
  assert.deepEqual(relocated, {
    success: true,
    folder: null,
    relocatedNotes: [fork],
    unfiledNotes: [],
    deletedNoteIds: [],
  });
  assert.deepEqual(rewritten.sort(), [21, 30]);
  // Let the handlers' deferred broadcasts land here, not in a later test.
  await new Promise((resolve) => setImmediate(resolve));
  broadcasts.length = 0;
});

test("device erasure revokes the deleted account's Google logins, by refresh token, before removing its rows", async (t) => {
  const originalTokenState = tokenState;
  const originalManager = fakeThis.googleCalendarManager;
  const calls = [];
  const GoogleCalendarManager = require("../../src/helpers/googleCalendarManager");
  const google = new GoogleCalendarManager({
    getAllGoogleTokens: () => [
      { account_id: "deleted-account", access_token: "expired", refresh_token: "deleted" },
      { account_id: "deleted-account", access_token: "no-refresh" },
      { account_id: "another-account", access_token: "other", refresh_token: "other" },
    ],
  });
  google.oauth.revokeToken = async (token) => calls.push(`revoke ${token}`);
  google.accountChanged = () => {};
  t.after(() => {
    fakeThis.googleCalendarManager = originalManager;
    delete connectorManager.disconnectAll;
    delete databaseManager.deleteAccountData;
    tokenState = originalTokenState;
  });
  tokenState = { token: "delete-calendar-token", generation: 92 };
  await setScope("deleted-account", 92);
  fakeThis.googleCalendarManager = google;
  connectorManager.disconnectAll = async ({ erasingDevice }) =>
    calls.push(erasingDevice ? "revoke shared grants" : "keep shared grants");
  databaseManager.deleteAccountData = () => {
    calls.push("delete");
    return { deletedNoteIds: [], relocatedNotes: [] };
  };
  const remove = (erasingDevice) =>
    handlers.get("delete-account-data")({}, "deleted-account", 92, { erasingDevice });
  assert.equal((await remove(false)).success, true);
  assert.equal((await remove(true)).success, true);
  assert.deepEqual(calls, [
    "keep shared grants",
    "delete",
    "revoke deleted",
    "revoke no-refresh",
    "revoke shared grants",
    "delete",
  ]);

  calls.length = 0;
  google.oauth.revokeToken = async () => {
    tokenState = { token: "replacement", generation: 93 };
  };
  assert.equal((await remove(true)).code, "AUTH_CONTEXT_CHANGED");
  assert.deepEqual(calls, [], "a changed sign-in stops connector and local cleanup");
});

test("folder ownership evidence is fenced at the queued IPC boundary", async () => {
  tokenState = { token: "folder-claim-token", generation: 101 };
  await setScope("folder-claim-account", 101);
  const expectedScope = { accountId: "folder-claim-account", authGeneration: 101 };
  const calls = [];
  const previousAccountId = databaseManager.activeAccountId;
  const previousMark = databaseManager.markFolderSyncedIfUnchanged;
  const previousEnsure = databaseManager.ensureAccountDefaultFolders;
  databaseManager.activeAccountId = expectedScope.accountId;
  databaseManager.markFolderSyncedIfUnchanged = (...args) => calls.push(["mark", ...args]);
  databaseManager.ensureAccountDefaultFolders = (...args) => calls.push(["ensure", ...args]);
  const mark = (scope) =>
    handlers.get("db-mark-folder-synced-if-unchanged")(
      {},
      1,
      {},
      "cloud-folder",
      scope?.authGeneration ?? null
    );
  const ensure = (scope) =>
    handlers.get("db-ensure-account-default-folders")({}, ["foreign"], scope);
  try {
    mark(expectedScope);
    ensure(expectedScope);
    assert.equal(calls.length, 2);
    for (const staleScope of [
      null,
      { ...expectedScope, authGeneration: 100 },
      { ...expectedScope, accountId: "other" },
    ]) {
      if (staleScope?.accountId !== "other") assert.equal(mark(staleScope).stale, true);
      assert.throws(() => ensure(staleScope), /Authentication context changed/);
    }
    assert.throws(() => ensure(undefined), /Authentication context changed/);
    tokenState = { token: "rotated-folder-token", generation: 102 };
    assert.equal(mark(expectedScope).stale, true);
    assert.throws(() => ensure(expectedScope), /Authentication context changed/);
    await setScope(expectedScope.accountId, 102);
    databaseManager.activeAccountId = "replacement-account";
    const rotatedScope = { ...expectedScope, authGeneration: 102 };
    assert.equal(mark(rotatedScope).stale, true);
    assert.throws(() => ensure(rotatedScope), /Authentication context changed/);
    // setScope seeds defaults, so only the two explicit valid calls plus that
    // seed may reach the database; stale cloud evidence never does.
    assert.equal(calls.filter(([operation]) => operation === "mark").length, 1);
    assert.equal(calls.filter(([operation, ids]) => operation === "ensure" && ids).length, 1);
  } finally {
    databaseManager.activeAccountId = previousAccountId;
    databaseManager.markFolderSyncedIfUnchanged = previousMark;
    databaseManager.ensureAccountDefaultFolders = previousEnsure;
  }
});

test("repaired note mirrors wait for initialization and flush after account seeding", async (t) => {
  const mirror = require("../../src/helpers/markdownMirror");
  const basePath = fs.mkdtempSync(path.join(userDataDirectory, "repair-mirror-"));
  const note = {
    id: 401,
    title: "Repaired meeting",
    content: "Private content",
    space_id: 1,
    folder_id: 1,
    transcript: JSON.stringify([{ speaker: "speaker_0", timestamp: 0, text: "Hello." }]),
  };
  const pending = [note];
  const ledger = new Map();
  const containers = {
    spaces: [{ id: 1, kind: "private", name: "Private", workspace_id: null }],
    folders: [{ id: 1, name: "Personal", space_id: 1 }],
    workspaceNames: {},
  };
  let reads = 0;
  const databaseOverrides = {
    db: { prepare: () => ({ all: () => [{ speaker_id: "speaker_0", display_name: "Dana" }] }) },
    mergedNotes: [],
    getMirrorContainers: () => containers,
    getMirrorFiles: (_base, ownerId) =>
      [...ledger.values()].filter((entry) => ownerId === undefined || entry.ownerId === ownerId),
    recordMirrorFile: (_base, entry) => ledger.set(entry.relPath, entry),
    forgetMirrorFile: (_base, relPath) => ledger.delete(relPath),
    getLegacyMirrorFolderNames: () => ["Meetings"],
    getMirrorNoteSummaries: () => [],
    getExistingNoteIds: () => [401, 402],
    getNotesForMirror: () => [],
    getNotes: () => [],
    takeAccountRepairNotes: () => {
      reads += 1;
      return pending.splice(0);
    },
  };
  const previousDatabase = Object.fromEntries(
    Object.keys(databaseOverrides).map((key) => [key, databaseManager[key]])
  );
  const previousEnsure = databaseManager.ensureAccountDefaultFolders;
  const previousNoteFiles = fakeThis.noteFiles;
  const previousSync = fakeThis._noteFilesSync;
  const previousFlush = fakeThis._flushAccountRepairMirrors;
  Object.assign(databaseManager, databaseOverrides);
  fakeThis._noteFilesSync = null;
  fakeThis.noteFiles = Object.getOwnPropertyDescriptor(ipcPrototype, "noteFiles").get.call(
    fakeThis
  );
  fakeThis._flushAccountRepairMirrors = () =>
    ipcPrototype._flushAccountRepairMirrors.call(fakeThis);
  t.after(async () => {
    fakeThis.noteFiles.disable();
    await fakeThis.noteFiles.flush();
    Object.assign(databaseManager, previousDatabase);
    databaseManager.ensureAccountDefaultFolders = previousEnsure;
    fakeThis.noteFiles = previousNoteFiles;
    fakeThis._noteFilesSync = previousSync;
    fakeThis._flushAccountRepairMirrors = previousFlush;
  });

  const enable = handlers.get("note-files-set-enabled");
  await enable({}, false);
  assert.equal(reads, 0, "disabled mirrors retain startup repairs");
  assert.equal((await enable({}, true, basePath, { skipRebuild: true })).success, true);
  await fakeThis.noteFiles.flush();
  assert.equal(reads, 1);
  const notePath = mirror.getNotePath(note.id);
  assert.equal(path.basename(path.dirname(notePath)), "Personal");
  assert.match(
    fs.readFileSync(notePath.replace(/\.md$/, "-transcript.md"), "utf8"),
    /Dana/,
    "inactive-account repairs preserve speaker names without the scoped getter"
  );

  const runtimeNote = { ...note, id: 402, transcript: null };
  databaseManager.ensureAccountDefaultFolders = () => pending.push(runtimeNote);
  tokenState = { token: "repair-account-token", generation: 150 };
  await setScope("repair-account", 150);
  await fakeThis.noteFiles.flush();
  assert.equal(reads, 2);
  assert.equal(path.basename(path.dirname(mirror.getNotePath(runtimeNote.id))), "Personal");
});

test("ordinary cloud acknowledgements reject a replaced account before touching SQLite", async () => {
  tokenState = { token: "ack-token", generation: 201 };
  await setScope("ack-account", 201);
  const expectedAuthGeneration = 201;
  const priorAccount = databaseManager.activeAccountId;
  databaseManager.activeAccountId = "replacement-account";
  try {
    const calls = [
      () =>
        handlers.get("db-acknowledge-note-create")({}, 1, {}, "cloud", null, "ack-account", {
          expectedAuthGeneration,
        }),
      () =>
        handlers.get("db-mark-note-synced-if-unchanged")(
          {},
          1,
          {},
          "cloud",
          null,
          "ack-account",
          null,
          null,
          expectedAuthGeneration
        ),
      () =>
        handlers.get("db-acknowledge-folder-create")(
          {},
          1,
          {},
          null,
          "client",
          "cloud",
          null,
          expectedAuthGeneration
        ),
      () => handlers.get("db-upsert-folder-from-cloud")({}, {}, 1, expectedAuthGeneration),
    ];
    for (const invoke of calls) assert.equal(invoke().stale, true);
  } finally {
    databaseManager.activeAccountId = priorAccount;
  }
});

test("a folder the foreign proof moved out of scope is announced as deleted", async () => {
  tokenState = { token: "foreign-proof-token", generation: 301 };
  await setScope("foreign-proof-account", 301);
  const lists = [
    [{ id: 1 }, { id: 2 }],
    [{ id: 2 }, { id: 3 }],
  ];
  const previousAccountId = databaseManager.activeAccountId;
  databaseManager.activeAccountId = "foreign-proof-account";
  databaseManager.getFolders = () => lists.shift();
  broadcasts.length = 0;
  try {
    await handlers.get("db-ensure-account-default-folders")({}, ["cloud-a"], {
      accountId: "foreign-proof-account",
      authGeneration: 301,
    });
    await new Promise(setImmediate);
    assert.deepEqual(broadcasts, [["folder-deleted", { id: 1 }]]);
  } finally {
    databaseManager.activeAccountId = previousAccountId;
    delete databaseManager.getFolders;
  }
});

test("a repeated validated account scope keeps its settled policy while refreshing", async (t) => {
  t.mock.method(fakeThis.metaActivation, "flush", async () => {});
  t.mock.method(fakeThis.productEvents, "flush", async () => {});
  // A private-note claim that fails leaves the scope unapplied, so each repeat
  // runs in full and refreshes; a repeat of an applied scope changes nothing.
  const claim = fakeThis._claimSignedOutPrivateNotes;
  fakeThis._claimSignedOutPrivateNotes = () => false;
  t.after(() => (fakeThis._claimSignedOutPrivateNotes = claim));
  tokenState = { token: "stable-policy-token", generation: 80 };
  await setScope("stable-policy-account", 80);
  await new Promise((resolve) => setImmediate(resolve));
  const policy = require("../../src/helpers/managedDevicePolicy").defaultDevicePolicy();
  policy.dataRetention.audioRetentionMaxDays = 7;
  const manager = fakeThis.effectivePolicyManager;
  manager.updateWorkspace({
    success: true,
    managed: true,
    accountId: "stable-policy-account",
    authGeneration: 80,
    policy,
    policyUpdatedAt: "2026-11-03T10:00:00.000Z",
  });
  const settled = manager.getCurrent();
  assert.equal(settled.status, "managed");
  const refresh = fakeThis.refreshEffectivePolicy;
  let release;
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const refreshes = [];
  fakeThis.refreshEffectivePolicy = () => {
    const work = pending.then(() => refresh());
    refreshes.push(work);
    return work;
  };
  t.after(async () => {
    fakeThis.refreshEffectivePolicy = refresh;
    release();
    await Promise.all(refreshes);
  });

  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.deepEqual(await setScope("stable-policy-account", 80), { success: true });
    assert.equal(manager.getCurrent().status, "managed");
    assert.equal(manager.getCurrent().revision, settled.revision);
    assert.equal(manager.getCurrent().policy.dataRetention.audioRetentionMaxDays, 7);
  }
  assert.equal(refreshes.length, 3);

  tokenState = { token: "rotated-policy-token", generation: 81 };
  await setScope("stable-policy-account", 81);
  assert.equal(manager.getCurrent().status, "loading");
  assert.equal(manager.getCurrent().authGeneration, 81);
});

test("while a verdict loads, local work runs, new remote work waits for it, and windows aren't held", async (t) => {
  const { deferred } = require("./harness/deferred");
  const answer = deferred();
  const previousApiUrl = process.env.OPENWHISPR_API_URL;
  const previous = { whisperManager: fakeThis.whisperManager, tokenState };
  t.after(async () => {
    answer.resolve();
    if (previousApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
    else process.env.OPENWHISPR_API_URL = previousApiUrl;
    fakeThis.whisperManager = previous.whisperManager;
    tokenState = previous.tokenState;
  });
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  const realFetch = electronStub.net.fetch;
  t.mock.method(electronStub.net, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/workspace-policy")) await answer.promise;
    return realFetch(url, init);
  });
  handleAuthTokenChange({ token: "loading-token", generation: tokenState.generation + 1 });

  const snapshot = await Promise.race([
    handlers.get("get-effective-policy")({ sender: {} }),
    new Promise((resolve) => setTimeout(() => resolve("held"), 200)),
  ]);
  assert.equal(snapshot.status, "loading");
  fakeThis.whisperManager = {
    transcribeLocalWhisper: async () => ({ success: true, text: "local dictation" }),
  };
  const local = await handlers.get("transcribe-local-whisper")({ sender: {} }, new Uint8Array([1]));
  assert.equal(local.text, "local dictation");
  const remote = handlers.get("cloud-health-check")({ sender: {} });
  answer.resolve();
  assert.deepEqual(await remote, { ok: true, status: 200 });
});

test("new remote work doesn't start on a verdict that never settles", async (t) => {
  const { POLICY_TIMEOUT_MS } = require("../../src/helpers/connectors/connectorIpc");
  const previousApiUrl = process.env.OPENWHISPR_API_URL;
  const previousTokenState = tokenState;
  const lookups = [];
  t.after(() => {
    for (const lookup of lookups) lookup.resolve();
    if (previousApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
    else process.env.OPENWHISPR_API_URL = previousApiUrl;
    tokenState = previousTokenState;
  });
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  const realFetch = electronStub.net.fetch;
  t.mock.method(electronStub.net, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/workspace-policy")) {
      const lookup = require("./harness/deferred").deferred();
      lookups.push(lookup);
      await lookup.promise;
    }
    return realFetch(url, init);
  });
  handleAuthTokenChange({ token: "unsettled-token", generation: tokenState.generation + 1 });
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let result;
  const remote = handlers
    .get("cloud-health-check")({ sender: {} })
    .then((value) => {
      result = value;
    });
  for (let turn = 0; turn < 20 && !result; turn++) {
    await new Promise(setImmediate);
    t.mock.timers.tick(POLICY_TIMEOUT_MS);
  }
  await remote;
  assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
});

test("an account change during a streaming start closes the socket the start opened", async (t) => {
  const previous = {
    geminiStreaming: fakeThis.geminiStreaming,
    account: databaseManager.activeAccountId,
    tokenState,
  };
  t.after(() => {
    fakeThis.geminiStreaming = previous.geminiStreaming;
    databaseManager.activeAccountId = previous.account;
    tokenState = previous.tokenState;
  });
  tokenState = { token: "stream-token", generation: tokenState.generation + 1 };
  databaseManager.activeAccountId = "stream-account";
  await fakeThis.refreshEffectivePolicy();
  const disconnects = [];
  fakeThis.geminiStreaming = {
    // The account changes while the start is opening its socket.
    get isConnected() {
      databaseManager.activeAccountId = "other-account";
      return true;
    },
    cleanupWarmConnection() {},
    disconnect: async (options) => disconnects.push(options),
  };

  const result = await handlers.get("gemini-streaming-warmup")({ sender: {} }, {});

  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.deepEqual(disconnects, [{ commit: false }]);
  assert.equal(fakeThis.geminiStreaming, null);
});

for (const boundary of ["sign-out", "account switch"]) {
  test(`a connected stream survives token rotation and ends on ${boundary}`, async (t) => {
    const previous = {
      stream: fakeThis.geminiStreaming,
      account: databaseManager.activeAccountId,
      tokenState,
    };
    t.after(() => {
      fakeThis.geminiStreaming = previous.stream;
      databaseManager.activeAccountId = previous.account;
      tokenState = previous.tokenState;
    });
    tokenState = { token: "stream-owner-token", generation: tokenState.generation + 1 };
    await setScope("stream-owner", tokenState.generation);
    await fakeThis.refreshEffectivePolicy();
    const disconnects = [];
    const streaming = {
      isConnected: true,
      cleanupWarmConnection() {},
      disconnect: async (options) => disconnects.push(options),
    };
    fakeThis.geminiStreaming = streaming;
    assert.equal((await handlers.get("gemini-streaming-warmup")({ sender: {} }, {})).success, true);
    handleAuthTokenChange({ token: "rotated-owner-token", generation: tokenState.generation + 1 });
    await setScope("stream-owner", tokenState.generation);
    assert.equal(fakeThis.geminiStreaming, streaming);
    assert.equal(disconnects.length, 0);
    if (boundary === "sign-out") {
      handleAuthTokenChange({ token: null, generation: tokenState.generation + 1 });
    } else {
      handleAuthTokenChange({
        token: "other-account-token",
        generation: tokenState.generation + 1,
      });
      await setScope("other-account", tokenState.generation);
    }
    assert.equal(fakeThis.geminiStreaming, null);
    assert.deepEqual(disconnects, [{ commit: false }]);
  });
}

for (const boundary of ["token rotation", "account switch", "sign-out", "away and back"]) {
  test(`a disconnected Sarvam capture retains its original account through batch fallback after ${boundary}`, async (t) => {
    const { EventEmitter } = require("node:events");
    const originalAccount = databaseManager.activeAccountId;
    const originalToken = tokenState;
    const overrides = [
      "_dictationStreaming",
      "_dictationConnectPromise",
      "_dictationIdleTimer",
      "environmentManager",
    ];
    const previous = Object.getOwnPropertyDescriptors(fakeThis);
    let keyReads = 0;
    Object.assign(fakeThis, {
      _dictationStreaming: null,
      _dictationConnectPromise: null,
      _dictationIdleTimer: null,
      environmentManager: {
        getSarvamKey() {
          keyReads++;
          if (keyReads === 1) throw new Error("Network disconnected");
          return "";
        },
      },
    });
    const messages = [];
    const sender = Object.assign(new EventEmitter(), {
      id: 17,
      send: (channel, data) => messages.push({ channel, data }),
    });
    t.after(() => {
      sender.emit("destroyed");
      databaseManager.activeAccountId = originalAccount;
      tokenState = originalToken;
      for (const key of overrides) {
        if (previous[key]) Object.defineProperty(fakeThis, key, previous[key]);
        else delete fakeThis[key];
      }
    });
    const signIn = async (accountId) => {
      handleAuthTokenChange({ token: "test-bearer", generation: tokenState.generation + 1 });
      await setScope(accountId, tokenState.generation);
      await fakeThis.refreshEffectivePolicy();
    };
    await signIn("sarvam-owner");
    eventHandlers.get("dictation-realtime-reserve")({ sender }, "take");
    const first = await handlers.get("dictation-realtime-start")(
      { sender },
      {
        provider: "sarvam",
        mode: "byok",
        model: "saaras:v4",
        sarvamCaptureId: "take",
      }
    );
    assert.equal(first.error, "Network disconnected");
    assert.equal(fakeThis._dictationStreaming, null);
    if (boundary === "sign-out") {
      handleAuthTokenChange({ token: null, generation: tokenState.generation + 1 });
    } else {
      await signIn(boundary === "token rotation" ? "sarvam-owner" : "other");
      if (boundary === "away and back") await signIn("sarvam-owner");
    }
    const result = await handlers.get("proxy-sarvam-transcription")(
      { sender },
      {
        sarvamCaptureId: "take",
        model: "saaras:v4",
        audioBuffer: new Uint8Array(20).buffer,
      }
    );
    const sameOwner = boundary === "token rotation";
    assert.equal(result.code, sameOwner ? "API_KEY_MISSING" : "AUTH_CONTEXT_CHANGED");
    assert.equal(keyReads, sameOwner ? 2 : 1);
    assert.equal(
      messages.some(
        ({ data }) => data?.code === "AUTH_CONTEXT_CHANGED" && data.sarvamCaptureId === "take"
      ),
      !sameOwner
    );
  });
}

test("a Sarvam capture begun signed out falls back to batch for the account that signs in", async (t) => {
  const { EventEmitter } = require("node:events");
  const originalAccount = databaseManager.activeAccountId;
  const originalToken = tokenState;
  const overrides = [
    "_dictationStreaming",
    "_dictationConnectPromise",
    "_dictationIdleTimer",
    "environmentManager",
  ];
  const previous = Object.getOwnPropertyDescriptors(fakeThis);
  let keyReads = 0;
  Object.assign(fakeThis, {
    _dictationStreaming: null,
    _dictationConnectPromise: null,
    _dictationIdleTimer: null,
    environmentManager: {
      getSarvamKey() {
        keyReads++;
        if (keyReads === 1) throw new Error("Network disconnected");
        return "";
      },
    },
  });
  const messages = [];
  const sender = Object.assign(new EventEmitter(), {
    id: 18,
    send: (channel, data) => messages.push({ channel, data }),
  });
  t.after(() => {
    sender.emit("destroyed");
    databaseManager.activeAccountId = originalAccount;
    tokenState = originalToken;
    for (const key of overrides) {
      if (previous[key]) Object.defineProperty(fakeThis, key, previous[key]);
      else delete fakeThis[key];
    }
  });
  handleAuthTokenChange({ token: null, generation: tokenState.generation + 1 });
  await fakeThis.refreshEffectivePolicy();
  eventHandlers.get("dictation-realtime-reserve")({ sender }, "guest-take");
  const first = await handlers.get("dictation-realtime-start")(
    { sender },
    { provider: "sarvam", mode: "byok", model: "saaras:v4", sarvamCaptureId: "guest-take" }
  );
  assert.equal(first.error, "Network disconnected");
  handleAuthTokenChange({ token: "test-bearer", generation: tokenState.generation + 1 });
  await setScope("new-member", tokenState.generation);
  await fakeThis.refreshEffectivePolicy();
  const result = await handlers.get("proxy-sarvam-transcription")(
    { sender },
    { sarvamCaptureId: "guest-take", model: "saaras:v4", audioBuffer: new Uint8Array(20).buffer }
  );
  // The fallback reached the key, so the recording was not dropped as another account's.
  assert.equal(result.code, "API_KEY_MISSING");
  assert.equal(keyReads, 2);
  assert.equal(
    messages.some(({ data }) => data?.code === "AUTH_CONTEXT_CHANGED"),
    false
  );
});

test("sign-out during a connecting stream preserves its late-socket cleanup", async (t) => {
  const { deferred } = require("./harness/deferred");
  const previous = {
    stream: fakeThis.geminiStreaming,
    account: databaseManager.activeAccountId,
    tokenState,
    environment: Object.getOwnPropertyDescriptor(fakeThis, "environmentManager"),
  };
  const entered = deferred(),
    finish = deferred();
  t.after(() => {
    finish.resolve();
    fakeThis.geminiStreaming = previous.stream;
    databaseManager.activeAccountId = previous.account;
    tokenState = previous.tokenState;
    if (previous.environment)
      Object.defineProperty(fakeThis, "environmentManager", previous.environment);
    else delete fakeThis.environmentManager;
  });
  tokenState = { token: "connecting-token", generation: tokenState.generation + 1 };
  await setScope("connecting-owner", tokenState.generation);
  await fakeThis.refreshEffectivePolicy();
  fakeThis.environmentManager = { getGeminiKey: () => "saved-key" };
  let connected = false;
  const streaming = {
    isConnected: false,
    beginConnecting() {},
    cleanupWarmConnection() {},
    connect: async () => {
      entered.resolve();
      await finish.promise;
      connected = true;
    },
    disconnect: async () => {
      connected = false;
    },
  };
  fakeThis.geminiStreaming = streaming;
  const pending = handlers.get("gemini-streaming-warmup")({ sender: {} }, { mode: "byok" });
  await entered.promise;
  handleAuthTokenChange({ token: null, generation: tokenState.generation + 1 });
  finish.resolve();
  assert.equal((await pending).code, "AUTH_CONTEXT_CHANGED");
  assert.equal(connected, false);
  assert.equal(fakeThis.geminiStreaming, null);
});

for (const overlap of ["before account switch", "after account switch"]) {
  test(
    `a rejected overlapping start ${overlap} cannot retain the old account's real socket`,
    { timeout: 5000 },
    async (t) => {
      const { WebSocketServer } = require("ws");
      const AssemblyAiStreaming = require("../../src/helpers/assemblyAiStreaming");
      const { deferred } = require("./harness/deferred");
      const previous = {
        stream: fakeThis.assemblyAiStreaming,
        account: databaseManager.activeAccountId,
        tokenState,
        api: process.env.OPENWHISPR_API_URL,
      };
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await new Promise((resolve) => server.once("listening", resolve));
      const connected = deferred();
      const closed = deferred();
      const frames = [];
      let peer;
      server.once("connection", (socket) => {
        peer = socket;
        socket.on("message", (data, binary) =>
          frames.push(binary ? "audio" : JSON.parse(data.toString()))
        );
        socket.once("close", closed.resolve);
        connected.resolve();
      });
      const streaming = new AssemblyAiStreaming();
      streaming.cacheToken("loopback-test-token");
      streaming.buildWebSocketUrl = () => `ws://127.0.0.1:${server.address().port}`;
      const disconnect = t.mock.method(streaming, "disconnect");
      let first;
      t.after(async () => {
        streaming.cleanupAll();
        for (const client of server.clients) client.terminate();
        await new Promise((resolve) => server.close(resolve));
        await first;
        fakeThis.assemblyAiStreaming = previous.stream;
        databaseManager.activeAccountId = previous.account;
        tokenState = previous.tokenState;
        fakeThis._remoteStreamPolicies.delete("assemblyAiStreaming");
        if (previous.api === undefined) delete process.env.OPENWHISPR_API_URL;
        else process.env.OPENWHISPR_API_URL = previous.api;
      });
      process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
      tokenState = { token: "socket-owner-token", generation: tokenState.generation + 1 };
      await setScope("socket-owner", tokenState.generation);
      await fakeThis.refreshEffectivePolicy();
      fakeThis.assemblyAiStreaming = streaming;
      first = handlers.get("assemblyai-streaming-start")({ sender: {} }, {});
      streaming.sendAudio(Buffer.alloc(3200, 1));
      assert.equal(streaming.pendingAudioBytes, 3200);
      await connected.promise;
      if (streaming.ws.readyState !== streaming.ws.OPEN)
        await new Promise((resolve) => streaming.ws.once("open", resolve));
      assert.equal(streaming.pendingAudioBytes, 3200);
      const duplicate = () => handlers.get("assemblyai-streaming-start")({ sender: {} }, {});
      if (overlap === "before account switch")
        assert.deepEqual(await duplicate(), { success: false, error: "Operation in progress" });
      handleAuthTokenChange({ token: "next-owner-token", generation: tokenState.generation + 1 });
      await setScope("next-owner", tokenState.generation);
      await fakeThis.refreshEffectivePolicy();
      assert.equal(
        streaming.pendingAudioBytes,
        0,
        "account retirement drops held audio immediately"
      );
      if (overlap === "after account switch") {
        // Account retirement cancels the in-flight connect right away, so a start
        // after the switch is no longer wedged on "Operation in progress" and
        // starts fresh (never retaining the old account's socket).
        const nextResult = await duplicate();
        assert.equal(nextResult.success, false);
        assert.notEqual(nextResult.error, "Operation in progress");
      }
      if (peer.readyState === peer.OPEN)
        peer.send(JSON.stringify({ type: "Begin", id: "old-owner-session" }));
      assert.equal((await first).code, "AUTH_CONTEXT_CHANGED");
      assert.equal(streaming.isConnected, false);
      await closed.promise;
      assert.ok(disconnect.mock.callCount() > 0);
      assert.ok(disconnect.mock.calls.every((call) => call.arguments[0].commit === false));
      assert.equal(frames.includes("audio"), false, "held audio cannot leave after its account");
      assert.equal(
        frames.some((frame) => frame.type === "Terminate"),
        false
      );
      assert.equal(streaming.onPartialTranscript, null);
      assert.equal(streaming.onFinalTranscript, null);
      assert.equal(streaming.onError, null);
      assert.equal(streaming.onSessionEnd, null);
      if (overlap === "before account switch") assert.equal(fakeThis.assemblyAiStreaming, null);
      else assert.notEqual(fakeThis.assemblyAiStreaming, streaming);
    }
  );
}

for (const replaced of [false, true]) {
  test(`overlapping warmup and start retain account ownership${replaced ? " without retiring a replacement" : ""}`, async (t) => {
    const { deferred } = require("./harness/deferred");
    const previous = {
      stream: fakeThis.geminiStreaming,
      account: databaseManager.activeAccountId,
      tokenState,
      environment: Object.getOwnPropertyDescriptor(fakeThis, "environmentManager"),
    };
    const entered = deferred();
    const finish = deferred();
    const disconnects = [];
    const pending = [];
    const streaming = {
      isConnected: false,
      beginConnecting() {},
      cleanupWarmConnection() {},
      connect: async () => {
        entered.resolve();
        await finish.promise;
        streaming.isConnected = true;
      },
      disconnect: async (options) => {
        disconnects.push(options);
        streaming.isConnected = false;
      },
      sendAudio() {},
    };
    const replacement = { isConnected: true };
    t.after(async () => {
      finish.resolve();
      await Promise.allSettled(pending);
      fakeThis.geminiStreaming = previous.stream;
      databaseManager.activeAccountId = previous.account;
      tokenState = previous.tokenState;
      fakeThis._remoteStreamPolicies.delete("geminiStreaming");
      if (previous.environment)
        Object.defineProperty(fakeThis, "environmentManager", previous.environment);
      else delete fakeThis.environmentManager;
    });
    tokenState = { token: "warmup-owner-token", generation: tokenState.generation + 1 };
    await setScope("warmup-owner", tokenState.generation);
    await fakeThis.refreshEffectivePolicy();
    fakeThis.environmentManager = { getGeminiKey: () => "saved-key" };
    fakeThis.geminiStreaming = streaming;
    const warmup = handlers.get("gemini-streaming-warmup")({ sender: {} }, { mode: "byok" });
    pending.push(warmup);
    await entered.promise;
    const start = handlers.get("gemini-streaming-start")({ sender: {} }, { mode: "byok" });
    pending.push(start);
    await new Promise(setImmediate);
    assert.equal(streaming.isConnected, false, "same-account promotion waits for its warmup");
    handleAuthTokenChange({ token: "next-warmup-token", generation: tokenState.generation + 1 });
    await setScope("next-warmup-owner", tokenState.generation);
    await fakeThis.refreshEffectivePolicy();
    const overlap = handlers.get("gemini-streaming-warmup")({ sender: {} }, { mode: "byok" });
    pending.push(overlap);
    assert.deepEqual(await Promise.race([overlap, new Promise(setImmediate)]), {
      success: false,
      error: "Operation in progress",
    });
    if (replaced) {
      fakeThis.geminiStreaming = replacement;
      fakeThis._remoteStreamPolicies.set("geminiStreaming", {
        channel: "gemini-streaming-start",
        args: [{ mode: "byok" }],
        accountId: "next-warmup-owner",
      });
    }
    finish.resolve();
    assert.equal((await warmup).code, "AUTH_CONTEXT_CHANGED");
    assert.equal((await start).code, "AUTH_CONTEXT_CHANGED");
    assert.equal(streaming.isConnected, false);
    assert.ok(disconnects.length > 0);
    assert.ok(disconnects.every((options) => options.commit === false));
    assert.equal(fakeThis.geminiStreaming, replaced ? replacement : null);
  });
}

function useProductLifecycle(t) {
  const prototype = require(handlersModulePath).prototype;
  const methods = new Map();
  for (const method of [
    "_stopRemoteProductWork",
    "_retireDisallowedProductWork",
    "_startRemoteProductWork",
  ]) {
    methods.set(method, Object.getOwnPropertyDescriptor(fakeThis, method));
    fakeThis[method] = prototype[method];
  }
  const previous = { databaseManager: fakeThis.databaseManager, tokenState };
  fakeThis.databaseManager = scopedDatabase(null);
  t.after(() => {
    for (const [method, descriptor] of methods) {
      if (descriptor) Object.defineProperty(fakeThis, method, descriptor);
      else delete fakeThis[method];
    }
    fakeThis.databaseManager = previous.databaseManager;
    tokenState = previous.tokenState;
  });
  useTestApi(t);
  return prototype;
}

for (const stage of ["admission", "streaming"]) {
  for (const boundary of [
    "another account",
    "away and back",
    "same-account rotation",
    "user cancellation",
  ]) {
    test(`cloud agent ${stage} retains ownership across ${boundary}`, async (t) => {
      useProductLifecycle(t);
      const { deferred } = require("./harness/deferred");
      const verdict = deferred(),
        entered = deferred();
      const pending = [],
        sent = [],
        outputs = [],
        messages = [];
      const originalToken = `agent-${stage}-${boundary}-first`;
      const owner = `agent-${stage}-${boundary}-owner`;
      const sender = new (require("node:events").EventEmitter)();
      sender.id = 101;
      sender.isDestroyed = () => false;
      sender.send = (channel, payload) => messages.push([channel, payload]);
      t.mock.method(electronStub.net, "fetch", async (url, init) => {
        if (String(url).endsWith("/api/agent/stream")) {
          sent.push({
            authorization: init.headers.Authorization,
            signal: init.signal,
          });
          const output = { cancelled: false, closed: false };
          const response =
            stage === "admission"
              ? new Response("")
              : new Response(
                  new ReadableStream({
                    start(controller) {
                      output.controller = controller;
                      outputs.push(output);
                    },
                    cancel() {
                      output.cancelled = true;
                    },
                  })
                );
          if (sent.length === 2) entered.resolve();
          return response;
        }
        if (stage === "admission" && init.headers.Authorization === `Bearer ${originalToken}`)
          await verdict.promise;
        return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
      });
      t.after(async () => {
        verdict.resolve();
        for (const output of outputs)
          if (!output.cancelled && !output.closed) output.controller.close();
        await Promise.allSettled(pending);
      });
      handleAuthTokenChange({ token: originalToken, generation: tokenState.generation + 1 });
      await setScope(owner, tokenState.generation);
      if (stage === "streaming") await fakeThis.refreshEffectivePolicy();
      for (const requestId of ["first-agent", "second-agent"])
        pending.push(
          eventHandlers.get("cloud-agent-stream-start")({ sender }, requestId, [
            { role: "user", content: requestId },
          ])
        );
      if (stage === "streaming") await entered.promise;
      await new Promise(setImmediate);
      if (stage === "admission") assert.deepEqual(sent, []);
      if (boundary === "user cancellation") {
        for (const requestId of ["first-agent", "second-agent"])
          eventHandlers.get("cloud-agent-stream-cancel")({ sender }, requestId);
      } else {
        handleAuthTokenChange({
          token: `agent-${stage}-${boundary}-next`,
          generation: tokenState.generation + 1,
        });
        await setScope(
          boundary === "same-account rotation" ? owner : "agent-replacement",
          tokenState.generation
        );
        if (boundary === "away and back") {
          handleAuthTokenChange({
            token: `agent-${stage}-${boundary}-return`,
            generation: tokenState.generation + 1,
          });
          await setScope(owner, tokenState.generation);
        }
        await fakeThis.refreshEffectivePolicy();
      }
      const permitted = boundary === "same-account rotation";
      if (stage === "streaming")
        for (const request of sent) assert.equal(request.signal.aborted, !permitted);
      verdict.resolve();
      for (const output of outputs) {
        output.controller.enqueue(
          new TextEncoder().encode('{"type":"text","text":"late owner output"}\n')
        );
        if (permitted) {
          output.controller.close();
          output.closed = true;
        }
      }
      await Promise.all(pending);
      assert.equal(sent.length, stage === "streaming" || permitted ? 2 : 0);
      if (stage === "admission" && permitted)
        assert.ok(sent.every((request) => request.authorization === `Bearer ${tokenState.token}`));
      assert.equal(
        messages.filter(([channel]) => channel === "cloud-agent-stream-chunk").length,
        stage === "streaming" && permitted ? 2 : 0
      );
      if (stage === "streaming")
        assert.ok(outputs.every((output) => output.cancelled === !permitted));
      assert.equal(sender.listenerCount("destroyed"), 0);
      assert.equal(
        [...fakeThis._productRequests.values()].some(
          (operation) => operation.channel === "cloud-agent-stream-start"
        ),
        false
      );
      assert.equal(fakeThis._agentStreamRequests.requestsBySender.size, 0);
    });
  }
}

test("cloud agent admission preserves typed API failures and releases ownership", async (t) => {
  useProductLifecycle(t);
  const messages = [];
  t.mock.method(electronStub.net, "fetch", async (url) =>
    String(url).endsWith("/api/agent/stream")
      ? Response.json({}, { status: 401 })
      : Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } })
  );
  handleAuthTokenChange({ token: "agent-error-token", generation: tokenState.generation + 1 });
  await setScope("agent-error-owner", tokenState.generation);
  await fakeThis.refreshEffectivePolicy();
  const sender = new (require("node:events").EventEmitter)();
  sender.id = 102;
  sender.isDestroyed = () => false;
  sender.send = (channel, payload) => messages.push([channel, payload]);
  await eventHandlers.get("cloud-agent-stream-start")({ sender }, "failed-agent", []);
  assert.equal(messages[0][0], "cloud-agent-stream-error");
  assert.equal(messages[0][1].code, "AUTH_EXPIRED");
  assert.equal(sender.listenerCount("destroyed"), 0);
  assert.equal(
    [...fakeThis._productRequests.values()].some(
      (operation) => operation.channel === "cloud-agent-stream-start"
    ),
    false
  );
  assert.equal(fakeThis._agentStreamRequests.requestsBySender.size, 0);
});

for (const boundary of ["another account", "away and back", "same-account rotation"]) {
  test(`pending product admissions retain their original owner across ${boundary}`, async (t) => {
    useProductLifecycle(t);
    const { deferred } = require("./harness/deferred");
    const answer = deferred();
    const pending = [];
    const sent = [];
    const firstToken = `admission-${boundary}-first`;
    const firstAccount = `admission-owner-${boundary}`;
    const policyResponse = () =>
      Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
    t.mock.method(electronStub.net, "fetch", async (url, init) => {
      if (String(url).endsWith("/api/reason")) {
        sent.push({ authorization: init.headers.Authorization, text: JSON.parse(init.body).text });
        return Response.json({ text: "permitted answer" });
      }
      if (init.headers.Authorization === `Bearer ${firstToken}`) await answer.promise;
      return policyResponse();
    });
    t.after(async () => {
      answer.resolve();
      await Promise.allSettled(pending);
    });
    handleAuthTokenChange({ token: firstToken, generation: tokenState.generation + 1 });
    await setScope(firstAccount, tokenState.generation);
    for (const text of ["first owner's private input", "another pending private input"]) {
      const sender = new (require("node:events").EventEmitter)();
      sender.id = pending.length + 1;
      pending.push(handlers.get("cloud-reason")({ sender }, text));
    }
    await new Promise(setImmediate);
    assert.equal(fakeThis.effectivePolicyManager.getCurrent().status, "loading");
    assert.deepEqual(sent, []);
    const sameAccount = boundary === "same-account rotation";
    handleAuthTokenChange({
      token: `admission-${boundary}-next`,
      generation: tokenState.generation + 1,
    });
    await setScope(sameAccount ? firstAccount : "replacement-owner", tokenState.generation);
    if (boundary === "away and back") {
      handleAuthTokenChange({
        token: `admission-${boundary}-return`,
        generation: tokenState.generation + 1,
      });
      await setScope(firstAccount, tokenState.generation);
    }
    await fakeThis.refreshEffectivePolicy();
    answer.resolve();
    const results = await Promise.all(pending);
    assert.equal(
      sent.length,
      sameAccount ? 2 : 0,
      "a waiting request cannot acquire another owner"
    );
    assert.ok(results.every((result) => result.success === sameAccount));
    if (sameAccount)
      assert.ok(sent.every((request) => request.authorization === `Bearer ${tokenState.token}`));
  });
}

for (const stage of ["startup", "streaming"]) {
  for (const boundary of ["another account", "away and back", "same-account rotation"]) {
    test(`enterprise product ownership during ${stage}: ${boundary}`, async (t) => {
      useProductLifecycle(t);
      const { deferred } = require("./harness/deferred");
      const entered = deferred();
      const finishSetup = deferred();
      const messages = [];
      let output;
      let providerSignal;
      let providerCalls = 0;
      let cancelled = false;
      const load = Module._load;
      t.mock.method(Module, "_load", function (request, parent, isMain) {
        if (parent?.filename === handlersModulePath && request === "./enterpriseAiProviders")
          return {
            getEnterpriseAIModel: async () => {
              if (stage === "startup") {
                entered.resolve();
                await finishSetup.promise;
              }
              return {
                doStream: async ({ abortSignal }) => {
                  providerCalls++;
                  providerSignal = abortSignal;
                  const stream = new ReadableStream({
                    start(controller) {
                      output = controller;
                    },
                    cancel() {
                      cancelled = true;
                    },
                  });
                  entered.resolve();
                  return { stream };
                },
              };
            },
          };
        return load.call(this, request, parent, isMain);
      });
      handleAuthTokenChange({
        token: `enterprise-${stage}-${boundary}-first`,
        generation: tokenState.generation + 1,
      });
      await setScope("enterprise-owner", tokenState.generation);
      await fakeThis.refreshEffectivePolicy();
      const sender = new (require("node:events").EventEmitter)();
      sender.id = 91;
      sender.isDestroyed = () => false;
      sender.send = (_channel, payload) => messages.push(payload);
      const pending = handlers.get("enterprise-stream-start")(
        { sender },
        {
          streamId: `enterprise-${stage}-${boundary}`,
          provider: "azure",
          modelId: "private-model",
          config: { apiKey: "saved-key", azureEndpoint: "https://company.openai.azure.com" },
          options: { prompt: [] },
        }
      );
      t.after(async () => {
        finishSetup.resolve();
        if (output && !cancelled) output.close();
        await pending;
      });
      await entered.promise;
      const sameAccount = boundary === "same-account rotation";
      handleAuthTokenChange({
        token: `enterprise-${stage}-${boundary}-next`,
        generation: tokenState.generation + 1,
      });
      await setScope(sameAccount ? "enterprise-owner" : "enterprise-next", tokenState.generation);
      if (boundary === "away and back") {
        handleAuthTokenChange({
          token: `enterprise-${stage}-${boundary}-return`,
          generation: tokenState.generation + 1,
        });
        await setScope("enterprise-owner", tokenState.generation);
      }
      await fakeThis.refreshEffectivePolicy();
      finishSetup.resolve();
      await new Promise(setImmediate);
      if (output && !cancelled) {
        output.enqueue({ type: "text-delta", id: "text-1", delta: "buffered owner content" });
        await new Promise(setImmediate);
        if (!cancelled) output.close();
      }
      const result = await pending;
      output = null;
      assert.equal(providerCalls, stage === "startup" && !sameAccount ? 0 : 1);
      assert.equal(
        messages.some((message) => message.part),
        sameAccount
      );
      assert.equal(result.success, sameAccount);
      if (stage === "streaming") {
        assert.equal(providerSignal.aborted, !sameAccount);
        assert.equal(
          cancelled,
          !sameAccount,
          "a retired reader is cancelled despite buffered output"
        );
      }
    });
  }
}

for (const provider of ["google", "microsoft"]) {
  for (const boundary of ["policy revocation", "account departure"]) {
    test(`${provider} calendar authorization cannot revive sync after ${boundary}`, async (t) => {
      useProductLifecycle(t);
      const { deferred } = require("./harness/deferred");
      const {
        defaultDevicePolicy,
        normalizeDeviceValues,
      } = require("../../src/helpers/managedDevicePolicy");
      const Manager = require(`../../src/helpers/${provider}CalendarManager`);
      const property = `${provider}CalendarManager`;
      const previous = fakeThis[property];
      const previousRequests = Object.getOwnPropertyDescriptor(
        fakeThis,
        "_calendarAuthorizationRequests"
      );
      fakeThis._calendarAuthorizationRequests =
        new (require("../../src/helpers/agentStreamRequestRegistry"))();
      const entered = deferred(),
        finish = deferred();
      // The connect saved its login for the account still signed in.
      const savedLogin = {
        getGoogleTokensByEmail: () => ({}),
        getMicrosoftTokensByEmail: () => ({}),
      };
      const manager =
        provider === "google" ? new Manager(savedLogin, {}, {}) : new Manager(savedLogin, {});
      let pending,
        signal,
        syncs = 0;
      fakeThis[property] = manager;
      t.after(async () => {
        finish.resolve();
        await pending;
        manager.stop();
        fakeThis[property] = previous;
        if (previousRequests)
          Object.defineProperty(fakeThis, "_calendarAuthorizationRequests", previousRequests);
        else delete fakeThis._calendarAuthorizationRequests;
      });
      t.mock.method(electronStub.net, "fetch", async () =>
        Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } })
      );
      handleAuthTokenChange({
        token: `${provider}-${boundary}-token`,
        generation: tokenState.generation + 1,
      });
      await setScope(`${provider}-${boundary}-owner`, tokenState.generation);
      await fakeThis.refreshEffectivePolicy();
      manager.oauth.startOAuthFlow = async (options) => {
        signal = options.signal;
        return { success: true, email: "saved-calendar@test" };
      };
      manager.fetchCalendars = async () => {
        entered.resolve();
        await finish.promise;
      };
      manager.syncEvents = async () => syncs++;
      manager.reminderScheduler.scheduleNextMeeting = () => {};
      manager._broadcastAccountsChanged = () => {};
      const sender = new (require("node:events").EventEmitter)();
      sender.id = 103;
      const channel = provider === "google" ? "gcal-start-oauth" : "mcal-start-oauth";
      pending = handlers.get(channel)({ sender }, "late-calendar");
      await entered.promise;
      if (boundary === "policy revocation") {
        const policy = defaultDevicePolicy();
        policy.minAppVersion = "99.0.0";
        t.mock.method(fakeThis.managedDevicePolicy, "getSnapshot", () =>
          normalizeDeviceValues({ Policy: JSON.stringify(policy) })
        );
        fakeThis.effectivePolicyManager.getCurrent();
      } else {
        handleAuthTokenChange({
          token: `${provider}-replacement-token`,
          generation: tokenState.generation + 1,
        });
        await setScope(`${provider}-replacement`, tokenState.generation);
        await fakeThis.refreshEffectivePolicy();
      }
      assert.equal(signal.aborted, true);
      finish.resolve();
      const result = await pending;
      assert.equal(
        result.code,
        boundary === "policy revocation" ? "DEVICE_POLICY_BLOCKED" : "AUTH_CONTEXT_CHANGED"
      );
      assert.equal(manager.syncRunner.timer, null);
      assert.equal(syncs, 0);
      assert.equal(sender.listenerCount("destroyed"), 0);
    });
  }
}

test("calendar product retirement blocks focus and wake until policy resumes automatic synchronization", async (t) => {
  const prototype = useProductLifecycle(t);
  const {
    defaultDevicePolicy,
    normalizeDeviceValues,
  } = require("../../src/helpers/managedDevicePolicy");
  const GoogleCalendarManager = require("../../src/helpers/googleCalendarManager");
  const MicrosoftCalendarManager = require("../../src/helpers/microsoftCalendarManager");
  const calendars = [{ id: "saved-calendar", account_email: "saved@example.test" }];
  const accounts = [{ email: "saved@example.test" }];
  const calendarDatabase = new Proxy(
    {
      getSelectedCalendars: () => calendars,
      getSelectedMicrosoftCalendars: () => calendars,
      getGoogleAccounts: () => accounts,
      getMicrosoftAccounts: () => accounts,
      getMicrosoftOwnAddresses: () => [],
      getGoogleTokensByEmail: () => ({}),
      getMicrosoftTokensByEmail: () => ({}),
    },
    { get: (value, key) => (key in value ? value[key] : () => {}) }
  );
  const scheduler = { scheduleNextMeeting() {} };
  const google = new GoogleCalendarManager(calendarDatabase, {}, scheduler);
  const microsoft = new MicrosoftCalendarManager(calendarDatabase, scheduler);
  const previous = {
    googleCalendarManager: fakeThis.googleCalendarManager,
    microsoftCalendarManager: fakeThis.microsoftCalendarManager,
    _remoteCalendarsReady: fakeThis._remoteCalendarsReady,
    _remoteCalendarsStarted: fakeThis._remoteCalendarsStarted,
  };
  Object.assign(fakeThis, { googleCalendarManager: google, microsoftCalendarManager: microsoft });
  fakeThis._remoteCalendarsReady = false;
  fakeThis._remoteCalendarsStarted = false;
  let device = normalizeDeviceValues({});
  t.mock.method(fakeThis.managedDevicePolicy, "getSnapshot", () => device);
  const requests = [];
  t.mock.method(electronStub.net, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/workspace-policy"))
      return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
    if (["www.googleapis.com", "graph.microsoft.com"].includes(new URL(url).hostname))
      requests.push({ url, authorization: init.headers.Authorization });
    return Response.json({ items: [], value: [] });
  });
  for (const manager of [google, microsoft]) {
    manager.oauth.getValidAccessToken = async () => "saved-calendar-credential";
    manager.oauth.startOAuthFlow = async () => ({ email: accounts[0].email });
  }
  t.after(() => {
    google.stop();
    microsoft.stop();
    Object.assign(fakeThis, previous);
  });
  handleAuthTokenChange({ token: "calendar-policy-owner", generation: tokenState.generation + 1 });
  await setScope("calendar-policy-owner", tokenState.generation);
  await fakeThis.refreshEffectivePolicy();
  await google.syncEvents();
  await microsoft.syncEvents();
  assert.equal(requests.length, 2, "explicit synchronization does not require a running timer");
  prototype.startPolicyCalendars.call(fakeThis);
  await new Promise(setImmediate);
  assert.ok(requests.length > 2, "saved accounts synchronize on startup");
  const policy = defaultDevicePolicy();
  policy.minAppVersion = "99.0.0";
  device = normalizeDeviceValues({ Policy: JSON.stringify(policy) });
  fakeThis.effectivePolicyManager.getCurrent();
  assert.equal(google.syncRunner.timer, null);
  assert.equal(microsoft.syncRunner.timer, null);
  const before = requests.length;
  google.syncOnFocus();
  microsoft.syncOnFocus();
  google.onWakeFromSleep();
  microsoft.onWakeFromSleep();
  await new Promise(setImmediate);
  assert.equal(requests.length, before, "retired calendars cannot send on focus or wake");
  device = normalizeDeviceValues({});
  fakeThis.effectivePolicyManager.getCurrent();
  await new Promise(setImmediate);
  assert.ok(requests.length > before, "policy relaxation resumes automatic synchronization");
  for (const manager of [google, microsoft]) {
    manager.stop();
    const beforeOAuth = requests.length;
    await manager.startOAuth();
    assert.ok(
      requests.length > beforeOAuth,
      "permitted OAuth performs its initial synchronization"
    );
    assert.notEqual(manager.syncRunner.timer, null);
  }
});

async function calendarPolicyScenario(t, provider, stage) {
  const prototype = useProductLifecycle(t);
  const { deferred } = require("./harness/deferred");
  const {
    normalizeDeviceValues,
    defaultDevicePolicy,
  } = require("../../src/helpers/managedDevicePolicy");
  const Manager = require(`../../src/helpers/${provider}CalendarManager`);
  const calendars = [
    {
      id: "saved-calendar",
      account_email: "saved@example.test",
      sync_token:
        provider === "google" ? "saved-cursor" : "https://graph.microsoft.com/v1.0/saved-cursor",
      sync_token_expires_at: Date.now() + 60_000,
    },
  ];
  const writes = [],
    requests = [];
  const accounts = [{ email: "saved@example.test" }];
  const db = new Proxy(
    {
      getSelectedCalendars: () => calendars,
      getSelectedMicrosoftCalendars: () => calendars,
      getGoogleAccounts: () => accounts,
      getMicrosoftAccounts: () => accounts,
      getMicrosoftOwnAddresses: () => [],
    },
    { get: (value, key) => (key in value ? value[key] : (...args) => writes.push([key, ...args])) }
  );
  const reminders = [];
  const scheduler = {
    scheduleNextMeeting: () => reminders.push("scheduled"),
    reset: () => reminders.push("reset"),
  };
  const manager =
    provider === "google" ? new Manager(db, {}, scheduler) : new Manager(db, scheduler);
  const previous = {
    googleCalendarManager: fakeThis.googleCalendarManager,
    microsoftCalendarManager: fakeThis.microsoftCalendarManager,
    _remoteCalendarsReady: fakeThis._remoteCalendarsReady,
    _remoteCalendarsStarted: fakeThis._remoteCalendarsStarted,
  };
  fakeThis[`${provider}CalendarManager`] = manager;
  fakeThis._remoteCalendarsReady = false;
  fakeThis._remoteCalendarsStarted = false;
  let device = normalizeDeviceValues({}),
    held = false,
    requestSignal;
  const entered = deferred(),
    finish = deferred();
  t.mock.method(fakeThis.managedDevicePolicy, "getSnapshot", () => device);
  manager.oauth.getValidAccessToken = async () => {
    if (stage === "token" && !held) {
      held = true;
      entered.resolve();
      await finish.promise;
    }
    return "saved-calendar-credential";
  };
  t.mock.method(electronStub.net, "fetch", async (url, init) => {
    if (String(url).endsWith("/api/workspace-policy"))
      return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
    requests.push(String(url));
    const list = String(url).includes("calendarList") || String(url).includes("/me/calendars?");
    const address = String(url).includes("/me?");
    const master = String(url).includes("/events/master");
    const event = !list && !address && !master;
    if (stage === "offline") return Response.json({}, { status: 503 });
    const shouldHold =
      !held &&
      ((stage === "calendar" && list) ||
        (stage === "calendar page" && list) ||
        (stage === "address" && address) ||
        (stage === "backfill" && master) ||
        (["event page", "retry", "event body"].includes(stage) && event));
    if (shouldHold) {
      held = true;
      requestSignal = init.signal;
      if (stage === "event body")
        return new Response(
          new ReadableStream({
            start(controller) {
              entered.resolve();
              void finish.promise.then(() => {
                controller.enqueue(
                  new TextEncoder().encode(JSON.stringify({ items: [], value: [] }))
                );
                controller.close();
              });
            },
          })
        );
      entered.resolve();
      await finish.promise;
      if (stage === "retry") return Response.json({}, { status: 410 });
      if (stage === "calendar page")
        return Response.json({
          value: [],
          "@odata.nextLink": "https://graph.microsoft.com/v1.0/me/calendars?page=2",
        });
      if (stage === "event page")
        return Response.json({
          items: [],
          value: [],
          nextPageToken: "next-page",
          "@odata.nextLink": "https://graph.microsoft.com/v1.0/events?page=2",
        });
    }
    if (stage === "backfill" && event && !held)
      return Response.json({
        value: ["master-one", "master-two"].map((seriesMasterId, index) => ({
          id: `occurrence-${index}`,
          seriesMasterId,
        })),
      });
    return Response.json({ items: [], value: [], mail: accounts[0].email });
  });
  t.after(() => {
    finish.resolve();
    manager.stop();
    Object.assign(fakeThis, previous);
  });
  handleAuthTokenChange({
    token: `calendar-${provider}-${stage}-token`,
    generation: tokenState.generation + 1,
  });
  await setScope("calendar-lifecycle-owner", tokenState.generation);
  await fakeThis.refreshEffectivePolicy();
  return {
    manager,
    calendars,
    writes,
    requests,
    reminders,
    entered,
    finish,
    signal: () => requestSignal,
    start: () => prototype.startPolicyCalendars.call(fakeThis),
    async boundary(kind) {
      if (kind === "policy revocation") {
        const policy = defaultDevicePolicy();
        policy.minAppVersion = "99.0.0";
        device = normalizeDeviceValues({ Policy: JSON.stringify(policy) });
        fakeThis.effectivePolicyManager.getCurrent();
      } else if (kind === "stop") manager.stop();
      else {
        handleAuthTokenChange({
          token: kind === "sign-out" ? null : `calendar-${kind}-replacement`,
          generation: tokenState.generation + 1,
        });
        if (kind !== "sign-out")
          await setScope(
            kind === "same-account rotation" ? "calendar-lifecycle-owner" : "calendar-next-owner",
            tokenState.generation
          );
        await fakeThis.refreshEffectivePolicy();
      }
    },
    resume(kind) {
      if (kind === "policy revocation") {
        device = normalizeDeviceValues({});
        fakeThis.effectivePolicyManager.getCurrent();
      } else if (kind === "stop") manager.start();
    },
  };
}

for (const provider of ["google", "microsoft"]) {
  const stages = [
    "token",
    "calendar",
    "event page",
    "retry",
    "event body",
    ...(provider === "microsoft" ? ["calendar page", "address", "backfill"] : []),
  ];
  for (const stage of stages) {
    test(`retired ${provider} ${stage} cannot continue or disturb a resumed calendar runner`, async (t) => {
      const context = await calendarPolicyScenario(t, provider, stage);
      context.start();
      await context.entered.promise;
      await context.boundary("stop");
      if (context.signal()) assert.equal(context.signal().aborted, true);
      context.resume("stop");
      await new Promise(setImmediate);
      const timer = context.manager.syncRunner.timer;
      context.manager.syncRunner._consecutiveFailures = 2;
      const before = [context.requests.length, context.writes.length, context.reminders.length];
      context.finish.resolve();
      await new Promise(setImmediate);
      assert.deepEqual(
        [context.requests.length, context.writes.length, context.reminders.length],
        before
      );
      assert.equal(context.manager.syncRunner.timer, timer);
      assert.equal(context.manager.syncRunner._consecutiveFailures, 2);
      context.manager.stop();
      const requests = context.requests.length;
      await context.manager.syncEvents();
      assert.ok(
        context.requests.length > requests,
        "fresh manual synchronization remains permitted"
      );
      assert.equal(context.manager.syncRunner.timer, null);
    });
  }
  for (const boundary of [
    "policy revocation",
    "account departure",
    "sign-out",
    "same-account rotation",
  ]) {
    test(`${provider} pending startup follows ${boundary} without reviving retired work`, async (t) => {
      const context = await calendarPolicyScenario(t, provider, "calendar");
      context.start();
      const originalTimer = context.manager.syncRunner.timer;
      await context.entered.promise;
      await context.boundary(boundary);
      const retired = boundary !== "same-account rotation";
      assert.equal(context.signal().aborted, retired);
      if (boundary === "policy revocation") assert.equal(context.manager.syncRunner.timer, null);
      context.resume(boundary);
      await new Promise(setImmediate);
      const before = [context.requests.length, context.writes.length, context.reminders.length];
      const timer = context.manager.syncRunner.timer;
      context.finish.resolve();
      await new Promise(setImmediate);
      if (retired)
        assert.deepEqual(
          [context.requests.length, context.writes.length, context.reminders.length],
          before
        );
      else {
        assert.ok(context.requests.length > before[0]);
        assert.ok(context.reminders.length > before[2]);
        assert.equal(timer, originalTimer);
      }
      assert.equal(context.manager.syncRunner.timer, timer);
      assert.notEqual(timer, null);
    });
  }
  for (const selected of [false, true]) {
    test(`permitted offline ${provider} startup schedules cached reminders, selected=${selected}`, async (t) => {
      const context = await calendarPolicyScenario(t, provider, "offline");
      if (!selected) context.calendars.length = 0;
      context.start();
      await new Promise(setImmediate);
      assert.ok(context.requests.length > 0);
      assert.equal(context.reminders.length, 1);
      assert.notEqual(context.manager.syncRunner.timer, null);
    });
  }
}

for (const provider of ["google", "microsoft"]) {
  for (const operation of ["wake", "primary selection"]) {
    test(`retired ${provider} ${operation} cannot finalize into a resumed calendar runner`, async (t) => {
      const context = await calendarPolicyScenario(t, provider, "event body");
      context.manager.addAccount("saved@example.test");
      context.manager.syncRunner.start();
      const pending =
        operation === "wake"
          ? context.manager.onWakeFromSleep()
          : context.manager.setPrimaryOnly(false);
      const settled = Promise.allSettled([pending]);
      await context.entered.promise;
      context.manager.stop();
      assert.equal(context.signal().aborted, true);
      context.manager.start();
      await new Promise(setImmediate);
      context.manager.syncRunner._consecutiveFailures = 2;
      const timer = context.manager.syncRunner.timer;
      const before = [context.requests.length, context.writes.length, context.reminders.length];
      context.finish.resolve();
      await settled;
      await new Promise(setImmediate);
      assert.deepEqual(
        [context.requests.length, context.writes.length, context.reminders.length],
        before
      );
      assert.equal(context.manager.syncRunner.timer, timer);
      assert.equal(context.manager.syncRunner._consecutiveFailures, 2);
    });
  }
}

test("account deletion still clears audio and note mirrors when product-event erasure fails", async (t) => {
  const originalTokenState = tokenState;
  const originals = {
    productEvents: fakeThis.productEvents,
    audioStorageManager: fakeThis.audioStorageManager,
    metaActivation: fakeThis.metaActivation,
    enterpriseAudioCredentials: fakeThis.enterpriseAudioCredentials,
    _asyncMirrorDelete: fakeThis._asyncMirrorDelete,
  };
  t.after(() => {
    Object.assign(fakeThis, originals);
    delete connectorManager.disconnectAll;
    delete databaseManager.deleteAccountData;
    tokenState = originalTokenState;
  });
  const purged = [];
  const audio = [];
  const mirrored = [];
  const credentials = [];
  tokenState = { token: "delete-token", generation: 91 };
  await setScope("deleted-account", 91);
  connectorManager.disconnectAll = async () => {};
  databaseManager.deleteAccountData = () => ({
    deletedNoteIds: [11, 12],
    relocatedNotes: [],
    deletedTranscriptionIds: [21, 22],
  });
  fakeThis.productEvents = {
    purge: (accountId) => {
      purged.push(accountId);
      throw new Error("product-event storage unavailable");
    },
  };
  fakeThis.audioStorageManager = {
    deleteAudioForTranscriptions: (ids) => audio.push(...ids),
  };
  fakeThis.metaActivation = { purge: () => {} };
  fakeThis._asyncMirrorDelete = (noteId) => mirrored.push(noteId);
  fakeThis.enterpriseAudioCredentials = {
    removeAccount: async (accountId) => credentials.push(accountId),
  };

  const result = await handlers.get("delete-account-data")({}, "deleted-account", 91);

  assert.deepEqual(result, {
    success: false,
    code: "LOCAL_ACCOUNT_CLEANUP_FAILED",
    error: "product-event storage unavailable",
  });
  assert.deepEqual(purged, ["deleted-account"]);
  assert.deepEqual(audio, [21, 22]);
  assert.deepEqual(mirrored, [11, 12]);
  assert.deepEqual(credentials, ["deleted-account"]);
});

test("device backup restrictions stop the real background collectors without blocking usage or erasure", async (t) => {
  useProductLifecycle(t);
  const {
    defaultDevicePolicy,
    normalizeDeviceValues,
  } = require("../../src/helpers/managedDevicePolicy");
  const policy = defaultDevicePolicy();
  policy.dataRetention.cloudBackupAllowed = false;
  t.mock.method(fakeThis.managedDevicePolicy, "getSnapshot", () =>
    normalizeDeviceValues({ RequireSignIn: true, Policy: JSON.stringify(policy) })
  );
  const requests = [];
  t.mock.method(electronStub.net, "fetch", async (url, init) => {
    if (url.endsWith("/api/workspace-policy"))
      return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
    requests.push({ path: new URL(url).pathname, method: init.method || "GET" });
    return Response.json({
      binding_id: "aa60c433-6827-40ea-887e-3015b53b7f82",
      authenticated_at: new Date().toISOString(),
      accepted: [],
      deferred: [],
      status: "awaiting_permission",
    });
  });
  handleAuthTokenChange({ token: "backup-disabled", generation: tokenState.generation + 1 });
  await setScope("backup-disabled", tokenState.generation);
  await fakeThis.refreshEffectivePolicy();
  assert.equal(
    fakeThis.effectivePolicyManager.getCurrent().policy.dataRetention.cloudBackupAllowed,
    false
  );
  await handlers.get("product-events-record-app-session")({}, await getScope());
  await handlers.get("product-events-record-onboarding-completed")({}, { setupMode: "managed" });
  await fakeThis.productEvents.flush();
  await fakeThis.metaActivation.flush();
  assert.deepEqual(requests, [], "neither collector may upload under the device restriction");

  for (const request of [
    { path: "/api/product-events/batch", method: "GET" },
    { path: "/api/transcriptions/delete", method: "DELETE" },
    { path: "/api/analytics/participation", method: "PATCH", body: { enabled: false } },
  ]) {
    const result = await handlers.get("cloud-api-request")(
      {},
      {
        ...request,
        expectedAuthGeneration: tokenState.generation,
      }
    );
    assert.equal(result.success, true);
  }
  assert.equal((await handlers.get("cloud-usage")({ sender: {} })).success, true);
  assert.equal(requests.length, 4);
});

for (const [collector, path] of [
  ["productEvents", "/api/product-events/app-session"],
  ["productEvents", "/api/product-events/batch"],
  ["metaActivation", "/api/activation/device"],
  ["metaActivation", "/api/activation/batch"],
]) {
  test(`${path} retires an in-flight background upload when device backup is revoked`, async (t) => {
    useProductLifecycle(t);
    const {
      defaultDevicePolicy,
      normalizeDeviceValues,
    } = require("../../src/helpers/managedDevicePolicy");
    const policy = defaultDevicePolicy();
    let device = normalizeDeviceValues({ RequireSignIn: true, Policy: JSON.stringify(policy) });
    t.mock.method(fakeThis.managedDevicePolicy, "getSnapshot", () => device);
    t.mock.method(electronStub.net, "fetch", async () =>
      Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } })
    );
    const accountId = `telemetry-${path}`;
    handleAuthTokenChange({ token: accountId, generation: tokenState.generation + 1 });
    await setScope(accountId, tokenState.generation);
    await fakeThis.refreshEffectivePolicy();
    await fakeThis.productEvents.flush();
    await fakeThis.metaActivation.flush();
    const entered = deferred();
    const response = deferred();
    let signal;
    let sent = 0;
    t.mock.method(electronStub.net, "fetch", async (url, init) => {
      if (url.endsWith("/api/workspace-policy"))
        return Response.json({ data: { managed: false, policy: null, policyUpdatedAt: null } });
      assert.equal(new URL(url).pathname, path);
      signal = init.signal;
      sent += 1;
      entered.resolve();
      return response.promise;
    });
    const request = {
      path,
      method: "POST",
      body: {},
      expectedAuthGeneration: tokenState.generation,
    };
    const pending = fakeThis[collector].request(request);
    t.after(() => response.resolve(Response.json({ accepted: [] })));
    await entered.promise;
    policy.dataRetention.cloudBackupAllowed = false;
    device = normalizeDeviceValues({ RequireSignIn: true, Policy: JSON.stringify(policy) });
    fakeThis.effectivePolicyManager.getCurrent();
    assert.equal(signal.aborted, true, "the in-flight transport must be cancelled");
    response.resolve(Response.json({ accepted: [] }));
    assert.equal((await pending).success, false, "a late success cannot acknowledge retired work");
    assert.equal((await fakeThis[collector].request(request)).success, false);
    assert.equal(sent, 1, "revoked policy prevents the next upload too");

    policy.dataRetention.cloudBackupAllowed = true;
    device = normalizeDeviceValues({ RequireSignIn: true, Policy: JSON.stringify(policy) });
    fakeThis.effectivePolicyManager.getCurrent();
    assert.equal((await fakeThis[collector].request(request)).success, true);
    assert.equal(sent, 2, "relaxing the policy permits telemetry again");
  });
}

test("a late product event binding cannot recreate the queue for an erased account", async (t) => {
  const originalApiUrl = process.env.OPENWHISPR_API_URL;
  const originalTokenState = tokenState;
  t.after(() => {
    delete connectorManager.disconnectAll;
    delete databaseManager.deleteAccountData;
    tokenState = originalTokenState;
    if (originalApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
    else process.env.OPENWHISPR_API_URL = originalApiUrl;
  });
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  connectorManager.disconnectAll = async () => {};
  databaseManager.deleteAccountData = () => ({ deletedNoteIds: [], relocatedNotes: [] });
  const started = deferred();
  const response = deferred();
  t.mock.method(electronStub.net, "fetch", async (url) => {
    if (url.endsWith("/api/product-events/app-session")) {
      started.resolve();
      return response.promise;
    }
    return { ok: false, status: 401 };
  });
  tokenState = { token: "erase-bearer", generation: 93 };
  await setScope("erased-account", 93);
  const binding = handlers.get("product-events-record-app-session")(
    {},
    {
      accountId: "erased-account",
      authGeneration: 93,
    }
  );
  await started.promise;

  const erased = await handlers.get("delete-account-data")({}, "erased-account", 93);
  response.resolve({
    ok: true,
    status: 200,
    json: async () => ({
      binding_id: "8413c2f3-a18d-4a12-9fe4-8f912f301d78",
      authenticated_at: new Date().toISOString(),
    }),
  });
  await binding;

  assert.equal(erased.success, true);
  const state = JSON.parse(
    fs.readFileSync(path.join(userDataDirectory, "product-events.json"), "utf8")
  );
  assert.ok(!state.events.some((event) => event.account_id === "erased-account"));
});

test("Reset App Data erases the product event store and interrupted writes", async (t) => {
  const originalApiUrl = process.env.OPENWHISPR_API_URL;
  const originalTokenState = tokenState;
  const collector = fakeThis.productEvents;
  t.after(() => {
    collector.dispose();
    delete connectorManager.revokeAllStored;
    tokenState = originalTokenState;
    if (originalApiUrl === undefined) delete process.env.OPENWHISPR_API_URL;
    else process.env.OPENWHISPR_API_URL = originalApiUrl;
  });
  process.env.OPENWHISPR_API_URL = "https://api.openwhispr.test";
  connectorManager.revokeAllStored = async () => {};
  t.mock.method(electronStub.net, "fetch", async () => ({ ok: false, status: 503 }));
  tokenState = { token: "reset-bearer", generation: 94 };
  await setScope("reset-account", 94);
  await handlers.get("product-events-record-onboarding-completed")(
    {},
    {
      setupMode: "local",
      flowVersion: "desktop-onboarding-1",
    }
  );
  await collector.flush();
  const file = path.join(userDataDirectory, "product-events.json");
  assert.ok(fs.existsSync(file));
  fs.copyFileSync(file, `${file}.111.tmp`);
  const onboarding = {
    get: () => handlers.get("onboarding-get-completion-state")(),
    mark: () => handlers.get("onboarding-mark-completed")({}, { authSkipped: true }),
  };
  fakeThis.isAppResetting = false;
  onboarding.mark();
  assert.deepEqual(onboarding.get(), { completed: true, authSkipped: true });

  tokenState = { token: null, generation: 95 };
  const result = await handlers.get("cleanup-app")({ sender: {} }, 95);

  assert.equal(result.success, true);
  assert.equal(result.authGeneration, 96);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(`${file}.111.tmp`), false);

  // The signed-out app reroutes while the reset runs, and must not write it back.
  onboarding.mark();
  assert.deepEqual(onboarding.get(), { completed: false, authSkipped: false });
});

test("a confirmed signed-out scope preserves a newly entered creator link through reauthentication", async (t) => {
  const previousEnabled = process.env.OPENWHISPR_AFFILIATE_ENABLED;
  const previousDomain = process.env.OPENWHISPR_AFFILIATE_DOMAIN;
  process.env.OPENWHISPR_AFFILIATE_ENABLED = "true";
  process.env.OPENWHISPR_AFFILIATE_DOMAIN = "try.openwhispr.com";
  t.after(() => {
    if (previousEnabled === undefined) delete process.env.OPENWHISPR_AFFILIATE_ENABLED;
    else process.env.OPENWHISPR_AFFILIATE_ENABLED = previousEnabled;
    if (previousDomain === undefined) delete process.env.OPENWHISPR_AFFILIATE_DOMAIN;
    else process.env.OPENWHISPR_AFFILIATE_DOMAIN = previousDomain;
  });
  tokenState = { token: "expired-creator-account", generation: 9001 };
  assert.equal((await setScope("creator-account", 9001)).success, true);
  assert.equal((await setScope(null, 9001)).success, true);
  const link = "https://try.openwhispr.com/creator";
  handlers.get("affiliate-save-candidate")({}, { link, generation: 9001 });
  tokenState = { token: "renewed-creator-account", generation: 9002 };
  assert.equal((await setScope("creator-account", 9002)).success, true);
  assert.equal(handlers.get("affiliate-get-candidate")().candidate.link, link);
});

test("Reset App Data removes guest creator links and interrupted candidate writes", async (t) => {
  const previousEnabled = process.env.OPENWHISPR_AFFILIATE_ENABLED;
  const previousDomain = process.env.OPENWHISPR_AFFILIATE_DOMAIN;
  const previousRevoke = connectorManager.revokeAllStored;
  const previousTokenState = tokenState;
  process.env.OPENWHISPR_AFFILIATE_ENABLED = "true";
  process.env.OPENWHISPR_AFFILIATE_DOMAIN = "try.openwhispr.com";
  connectorManager.revokeAllStored = async () => {};
  t.after(() => {
    if (previousEnabled === undefined) delete process.env.OPENWHISPR_AFFILIATE_ENABLED;
    else process.env.OPENWHISPR_AFFILIATE_ENABLED = previousEnabled;
    if (previousDomain === undefined) delete process.env.OPENWHISPR_AFFILIATE_DOMAIN;
    else process.env.OPENWHISPR_AFFILIATE_DOMAIN = previousDomain;
    if (previousRevoke === undefined) delete connectorManager.revokeAllStored;
    else connectorManager.revokeAllStored = previousRevoke;
    tokenState = previousTokenState;
  });
  tokenState = { token: null, generation: 9010 };
  await setScope(null, 9010);
  const link = "https://try.openwhispr.com/creator";
  handlers.get("affiliate-save-candidate")({}, { link, generation: 9010 });
  const file = path.join(userDataDirectory, "affiliate-candidate.json");
  fs.copyFileSync(file, `${file}.tmp`);
  assert.equal(handlers.get("affiliate-get-candidate")().candidate.link, link);

  const result = await handlers.get("cleanup-app")({ sender: {} });

  assert.equal(result.success, true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
  assert.equal(handlers.get("affiliate-get-candidate")().candidate, null);
  tokenState = { token: "next-account-token", generation: 9012 };
  assert.equal((await setScope("next-account", 9012)).success, true);
  assert.equal(handlers.get("affiliate-get-candidate")().candidate, null);
});
