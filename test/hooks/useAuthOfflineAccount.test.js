const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createCloudApiRequestHandler } = require("../../src/helpers/cloudApiRequest");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

const SESSION_URL = "https://auth.openwhispr.test/api/auth/get-session";
const PROFILE_KEY = "openwhispr:accountProfile";
const USER_A = { id: "user-a", name: "Ada", email: "ada@example.com", image: null };
const USER_B = { id: "user-b", name: "Bo", email: "bo@example.com", image: null };

// Local state as a previous, validated launch of user-a left it.
const reconciledFor = (userId, profileUser = USER_A) => ({
  "openwhispr:accountScopeUserId": userId,
  "openwhispr:accountScopeValidated": "true",
  isSignedIn: "true",
  [PROFILE_KEY]: JSON.stringify({ ...profileUser, emailVerified: true, validatedAt: Date.now() }),
});

async function mountUseAuth(t, { initialStorage, extraConsumers = 0, loadWorkspaces = false }) {
  // Registered first: the root must unmount while the browser globals exist.
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const calls = {
    chatPrepared: [],
    policyRefreshes: 0,
    setActiveAccountScope: [],
    purge: 0,
    workspaceRefresh: 0,
    cachedWorkspaces: [],
    managedIdentity: [],
    cloudRequests: [],
    setIsSignedIn: [],
  };
  const token = { token: "token-a", generation: 5 };
  const binding = { accountId: "user-a", token: "token-a" };
  const cloudHandler = createCloudApiRequestHandler({
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.12.0",
    tokenStore: { getState: () => ({ ...token }) },
    proxyFetch: async () =>
      new Response(
        JSON.stringify({
          data: [{ id: "workspace-a", name: "Ada", is_default: true, plan: "free", role: "owner" }],
        })
      ),
  });
  const sessionListeners = new Set();
  globalThis.__authTest = {
    session: { data: null, isPending: true, error: null, refetch: async () => null },
    subscribe(listener) {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    calls,
    accountId: "user-a",
  };

  const { storage } = installBrowserGlobals(t, {
    initialStorage,
    window: {
      location: { origin: "https://desktop.openwhispr.test", search: "?panel=true" },
      electronAPI: {
        authGetTokenState: async () => ({ ...token }),
        cloudApiRequest: async (options) => {
          const response = await cloudHandler(options);
          calls.cloudRequests.push({ options, response });
          return response;
        },
        cloudUsage: async () => ({ success: true, plan: "pro", isSubscribed: true }),
        getActiveAccountScope: async () =>
          token.token === binding.token
            ? { accountId: binding.accountId, authGeneration: token.generation }
            : null,
        setActiveAccountScope: async (accountId, generation) => {
          if (globalThis.__authTest.accountScopeFails) return { success: false };
          assert.equal(
            calls.chatPrepared.at(-1),
            accountId,
            "chat ownership is fenced before main scope changes"
          );
          calls.setActiveAccountScope.push([accountId, generation]);
          globalThis.__authTest.accountId = accountId;
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  t.after(() => {
    delete globalThis.__authTest;
  });

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-use-auth-offline-",
    mockModules: {
      "/lib/auth": `
        import { useSyncExternalStore } from "react";
        const state = globalThis.__authTest;
        export const authClient = {
          useSession: () => useSyncExternalStore(state.subscribe, () => state.session),
        };
        export const isWithinGracePeriod = () => false;
        export const getGracePeriodRemainingMs = () => 0;
        export const withSessionRefresh = (operation) => operation();
      `,
      "/utils/logger": "export default { debug() {}, error() {}, warn() {}, info() {} };",
      "/stores/settingsStore": `
        const calls = globalThis.__authTest.calls;
        export const useSettingsStore = { getState: () => ({
          setIsSignedIn: (value) => calls.setIsSignedIn.push(value),
          setInsightsSyncEnabled() {},
        }) };
      `,
      "/policyStore": `
        const calls = globalThis.__authTest.calls;
        export const usePolicyStore = { getState: () => ({ accountId: globalThis.__authTest.accountId, authGeneration: 5 }) };
        export const refreshEffectivePolicy = async () => {
          calls.policyRefreshes += 1;
        };
      `,
      "/enterpriseIdentityStore": `
        export const useEnterpriseIdentityStore = { getState: () => ({ clear() {}, refresh: async () => {} }) };
        export const bindInferenceRouteSetupMode = () => {};
      `,
      "/stores/leaderboardParticipationStore":
        "export const useLeaderboardParticipationStore = { getState: () => ({ reset() {} }) };",
      "/services/SyncService.js": `
        const calls = globalThis.__authTest.calls;
        export const syncService = {
          purgeTeamSpacesForSignOut: async () => { calls.purge += 1; },
          verifyTeamSpacesForAccount: async () => 0,
        };
      `,
      "/lib/spaceRosterCache": "export const invalidateSpaceRoster = () => {};",
      "/stores/chatTurnStore": `
        export function prepareChatAccountScope(accountId) { globalThis.__authTest.calls.chatPrepared.push(accountId); }
        export function resetForAccountChange() {}
      `,
      "/stores/noteStore": "export const resetForAccountChange = () => {};",
      ...(!loadWorkspaces && {
        "/stores/workspaceStore": `
        const calls = globalThis.__authTest.calls;
        export const useWorkspaceStore = { getState: () => ({
          refresh: async () => { calls.workspaceRefresh += 1; },
          resetForAccountChange() {},
        }) };
        export const hydrateCachedWorkspaces = (accountId) => calls.cachedWorkspaces.push(accountId);
        export const refreshManagedEnterpriseIdentity = (...args) => calls.managedIdentity.push(args);
      `,
      }),
    },
  });
  const { useAuth } = await vite.ssrLoadModule("/hooks/useAuth.ts");
  const { useUsage } = await vite.ssrLoadModule("/hooks/useUsage.ts");
  const authContext = await vite.ssrLoadModule("/lib/authRequestContext.ts");
  authContext.resetAuthRequestContextForTests();
  const workspaceModule = loadWorkspaces
    ? await vite.ssrLoadModule("/stores/workspaceStore.ts")
    : null;
  const useWorkspace = loadWorkspaces
    ? (await vite.ssrLoadModule("/hooks/useWorkspace.ts")).useWorkspace
    : () => {};

  let result = null;
  const history = [];
  function Harness() {
    result = useAuth();
    useWorkspace();
    const usage = useUsage();
    history.push({
      isSignedIn: result.isSignedIn,
      isLoaded: result.isLoaded,
      hasPaidAccess: usage?.hasPaidAccess,
    });
    return null;
  }
  // Other components of the window that read the account (a window has dozens).
  function Consumer() {
    useAuth();
    return null;
  }
  const consumers = Array.from({ length: extraConsumers }, (_, index) =>
    React.createElement(Consumer, { key: index })
  );
  root = createRoot(container);
  await React.act(async () =>
    root.render(React.createElement(React.Fragment, null, React.createElement(Harness), consumers))
  );

  const settle = async () => {
    for (let i = 0; i < 10; i += 1) {
      await React.act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  };
  const setSession = async (session) => {
    await React.act(async () => {
      globalThis.__authTest.session = { refetch: async () => null, ...session };
      sessionListeners.forEach((listener) => listener());
    });
    await settle();
  };
  const sessionRequest = () => ({
    url: SESSION_URL,
    headers: new Headers({ Authorization: `Bearer ${token.token}` }),
    openWhisprAuthGeneration: token.generation,
  });
  // The launch's get-session cannot reach the server.
  const goOffline = async () => {
    await React.act(() =>
      authContext.handleAuthRequestError({
        request: sessionRequest(),
        response: new Response("", { status: 503 }),
      })
    );
    await setSession({ data: null, isPending: false, error: new Error("unreachable") });
  };
  const answer = async (user, { validates = true } = {}) => {
    await React.act(() =>
      authContext.handleAuthRequestSuccess({
        data: user ? { user, session: { id: "s" } } : null,
        response: new Response("{}", { status: 200 }),
        request: sessionRequest(),
      })
    );
    await setSession({
      data: user ? { user, session: { id: "s" } } : null,
      isPending: false,
      error: null,
    });
    if (user && validates) {
      // Reconciliation loads modules asynchronously; timer ticks alone do not
      // establish the validated session the next test action depends on.
      const deadline = performance.now() + 5000;
      while (
        authContext.getValidatedAuthGeneration() !== token.generation ||
        result?.user?.id !== user.id ||
        result?.isOfflineAccount !== false
      ) {
        assert.ok(performance.now() < deadline, "session reconciliation did not finish");
        await settle();
      }
      // Committing validation notifies both useAuth consumers and reruns their effects.
      await settle();
    }
  };
  const reject = async () => {
    await React.act(() =>
      authContext.handleAuthRequestError({
        request: sessionRequest(),
        response: new Response("", { status: 401 }),
      })
    );
    await setSession({ data: null, isPending: false, error: { status: 401 } });
    const deadline = performance.now() + 5000;
    while (calls.setActiveAccountScope.at(-1)?.[0] !== null) {
      assert.ok(performance.now() < deadline, "rejected credential did not release ownership");
      await settle();
    }
  };

  // A refetch of the validated session throws: the network went away.
  const loseNetwork = async () => {
    const data = globalThis.__authTest.session.data;
    const request = await authContext.prepareAuthRequest({
      url: SESSION_URL,
      headers: new Headers(),
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => {
      throw new TypeError("network down");
    };
    try {
      await React.act(() => authContext.authContextFetch(request.url, request).catch(() => {}));
    } finally {
      globalThis.fetch = previousFetch;
    }
    await setSession({ data, isPending: false, error: new TypeError("network down") });
  };

  // A TLS-inspecting proxy answers a refetch with its own 200 HTML page.
  const proxyBlocks = async () => {
    const data = globalThis.__authTest.session.data;
    const request = await authContext.prepareAuthRequest({
      url: SESSION_URL,
      headers: new Headers(),
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      new Response("<html>Blocked</html>", { headers: { "Content-Type": "text/html" } });
    let error = null;
    try {
      await React.act(() =>
        authContext.authContextFetch(request.url, request).catch((caught) => {
          error = caught;
        })
      );
    } finally {
      globalThis.fetch = previousFetch;
    }
    await setSession({ data, isPending: false, error });
    return error;
  };

  return {
    calls,
    workspace: workspaceModule?.useWorkspaceStore,
    history,
    loseNetwork,
    proxyBlocks,
    storage,
    authContext,
    goOffline,
    setSession,
    answer,
    reject,
    result: () => result,
  };
}

test("an offline launch presents the last validated account read-only", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.goOffline();

  const result = auth.result();
  assert.equal(result.isSignedIn, true);
  assert.equal(result.isLoaded, true);
  assert.equal(result.isOfflineAccount, true);
  assert.equal(result.session, null);
  assert.equal(result.user.id, "user-a");
  assert.equal(result.user.email, "ada@example.com");
  // Offline hydration reads cached policy and identity without requesting memberships.
  assert.equal(auth.calls.policyRefreshes, 1);
  assert.equal(auth.calls.workspaceRefresh, 0);
  assert.deepEqual(auth.calls.cachedWorkspaces, ["user-a"]);
  assert.deepEqual(auth.calls.managedIdentity, [["user-a", 5]]);
  // …while reconciliation and sync stay fenced until a real get-session.
  assert.deepEqual(auth.calls.setActiveAccountScope, []);
  assert.deepEqual(auth.calls.setIsSignedIn, []);
  assert.equal(auth.authContext.getValidatedAuthGeneration(), null);
});

test("a session refetch while offline keeps presenting the account", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.goOffline();

  // Better Auth marks every refetch pending while it holds no session.
  await auth.setSession({ data: null, isPending: true, error: null });
  assert.equal(auth.result().isSignedIn, true);
  assert.equal(auth.result().isLoaded, true);
  assert.equal(auth.result().user.id, "user-a");

  await auth.goOffline();
  assert.equal(auth.result().isOfflineAccount, true);
});

test("an offline launch never presents a scope reconciled for another account", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-b", USER_B) });
  await auth.goOffline();

  assert.equal(auth.result().isSignedIn, false);
  assert.equal(auth.result().user, null);
  assert.equal(auth.calls.policyRefreshes, 0);
  assert.equal(auth.calls.workspaceRefresh, 0);
});

test("an offline launch with a pending purge stays a guest", async (t) => {
  const auth = await mountUseAuth(t, {
    initialStorage: { ...reconciledFor("user-a"), "openwhispr:accountScopePurgeRequired": "true" },
  });
  await auth.goOffline();

  assert.equal(auth.result().isSignedIn, false);
  assert.equal(auth.calls.policyRefreshes, 0);
});

test("back online, the same account is confirmed without a purge", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.goOffline();
  await auth.answer({ ...USER_A, name: "Ada L." });

  const result = auth.result();
  assert.equal(result.isSignedIn, true);
  assert.equal(result.isOfflineAccount, false);
  assert.equal(auth.calls.purge, 0);
  assert.ok(auth.calls.setActiveAccountScope.length > 0);
  for (const call of auth.calls.setActiveAccountScope) assert.deepEqual(call, ["user-a", 5]);
  assert.equal(auth.authContext.getValidatedAuthGeneration(), 5);
  assert.equal(JSON.parse(auth.storage.getItem(PROFILE_KEY)).name, "Ada L.");
});

test("a window's useAuth consumers share each scope request to main", async (t) => {
  const consumers = 20;
  const auth = await mountUseAuth(t, {
    initialStorage: reconciledFor("user-a"),
    extraConsumers: consumers,
  });
  await auth.goOffline();
  await auth.answer(USER_A);

  assert.equal(auth.result().isSignedIn, true);
  assert.equal(auth.calls.purge, 0);
  // Each pass ran in every consumer at once. One request per consumer per pass made a sign-in
  // or sign-out cost hundreds of calls across the windows.
  const requests = auth.calls.setActiveAccountScope.length;
  assert.ok(requests > 0);
  assert.ok(requests < consumers, `${requests} scope requests from ${consumers + 2} consumers`);
  for (const call of auth.calls.setActiveAccountScope) assert.deepEqual(call, ["user-a", 5]);
});

test("back online, a different account purges the offline account's caches", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.goOffline();
  await auth.answer(USER_B);

  assert.equal(auth.calls.purge, 1);
  assert.equal(auth.storage.getItem("openwhispr:accountScopeUserId"), "user-b");
  assert.equal(auth.result().user.id, "user-b");
  assert.equal(JSON.parse(auth.storage.getItem(PROFILE_KEY)).id, "user-b");
});

test("back online, a revoked session (no user) purges as a sign-out", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.goOffline();
  await auth.answer(null);

  assert.equal(auth.calls.purge, 1);
  assert.equal(auth.result().isSignedIn, false);
  assert.equal(auth.storage.getItem(PROFILE_KEY), null);
});

test("back online, a 401 releases ownership without purging the returning account", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.goOffline();
  await auth.reject();

  assert.equal(auth.result().isSignedIn, false);
  assert.equal(auth.result().isOfflineAccount, false);
  assert.equal(auth.authContext.getOfflineAccount(), null);
  assert.ok(auth.calls.setActiveAccountScope.length > 0);
  for (const call of auth.calls.setActiveAccountScope) assert.deepEqual(call, [null, 5]);
  assert.equal(auth.storage.getItem(PROFILE_KEY), null);
  assert.equal(auth.storage.getItem("openwhispr:accountScopeUserId"), "user-a");
  await auth.goOffline();
  assert.equal(auth.result().isSignedIn, false);
  await auth.answer(USER_A);
  assert.equal(auth.calls.purge, 0);
});

test("a scope reply delayed past a 401 cannot reconcile or purge team caches", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  const bridge = globalThis.window.electronAPI;
  const original = bridge.setActiveAccountScope;
  const pending = Promise.withResolvers();
  const requested = Promise.withResolvers();
  bridge.setActiveAccountScope = async (accountId, generation) => {
    const result = await original(accountId, generation);
    if (accountId !== null) {
      requested.resolve();
      await pending.promise;
    }
    return result;
  };
  await auth.answer(USER_B, { validates: false });
  await requested.promise;
  await auth.reject();
  await React.act(async () => pending.resolve());
  assert.deepEqual(auth.calls.setActiveAccountScope.at(-1), [null, 5]);
  assert.equal(auth.result().isSignedIn, false);
  assert.equal(auth.calls.purge, 0);
  assert.equal(auth.storage.getItem("openwhispr:accountScopeUserId"), "user-a");
});

test("an obsolete owner check cannot invalidate a recovered session", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  const bridge = globalThis.window.electronAPI;
  const original = bridge.setActiveAccountScope;
  const pending = Promise.withResolvers();
  const requested = Promise.withResolvers();
  bridge.setActiveAccountScope = () => {
    requested.resolve();
    return pending.promise;
  };
  await auth.answer(USER_A, { validates: false });
  await requested.promise;
  bridge.setActiveAccountScope = original;
  await auth.reject();
  await auth.answer(USER_A);
  await React.act(async () => pending.resolve({ success: false, code: "AUTH_CONTEXT_CHANGED" }));
  assert.equal(auth.authContext.getValidatedAuthGeneration(), 5);
  assert.equal(auth.result().isOfflineAccount, false);
  assert.equal(auth.calls.purge, 0);
});

test("back online, the account never passes through a signed-out state", async (t) => {
  for (const sessionFirst of [false, true]) {
    await t.test(sessionFirst ? "session atom first" : "auth hooks first", async (t) => {
      const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
      await auth.goOffline();
      auth.history.length = 0;

      if (sessionFirst) {
        await auth.setSession({ data: { user: USER_A, session: { id: "s" } }, isPending: false });
      }
      await auth.answer(USER_A);

      assert.ok(auth.history.length > 0);
      assert.deepEqual(
        auth.history.filter((state) => !state.isSignedIn || !state.isLoaded),
        []
      );
      assert.equal(auth.result().isOfflineAccount, false);
      assert.equal(auth.authContext.getValidatedAuthGeneration(), 5);
    });
  }
});

test("losing the network mid-session shows the account read-only until the server answers", async (t) => {
  const stale = Date.now() - 29 * 24 * 60 * 60 * 1000;
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.answer(USER_A);
  const scopeCalls = auth.calls.setActiveAccountScope.length;
  auth.storage.setItem(PROFILE_KEY, JSON.stringify({ ...USER_A, validatedAt: stale }));
  assert.equal(auth.storage.getItem("isSubscribed"), "true");
  auth.history.length = 0;

  await auth.loseNetwork();
  assert.equal(auth.result().isSignedIn, true);
  assert.equal(auth.result().isOfflineAccount, true);
  assert.equal(auth.authContext.getValidatedAuthGeneration(), null);

  // Better Auth clears the error when the next refetch starts. That is no answer:
  // nothing re-validates the session or refreshes the profile's age.
  const data = globalThis.__authTest.session.data;
  await auth.setSession({ data, isPending: false, error: null });
  assert.equal(auth.authContext.getValidatedAuthGeneration(), null);
  assert.equal(auth.calls.setActiveAccountScope.length, scopeCalls);
  assert.equal(JSON.parse(auth.storage.getItem(PROFILE_KEY)).validatedAt, stale);
  assert.equal(auth.result().isSignedIn, true);

  await auth.answer(USER_A);
  assert.equal(auth.authContext.getValidatedAuthGeneration(), 5);
  assert.equal(auth.result().isOfflineAccount, false);
  assert.ok(JSON.parse(auth.storage.getItem(PROFILE_KEY)).validatedAt > stale);
  assert.deepEqual(
    auth.history.filter((state) => !state.isSignedIn || !state.isLoaded || !state.hasPaidAccess),
    []
  );
  assert.equal(auth.storage.getItem("isSubscribed"), "true");
});

test("a proxy's 200 HTML page keeps the account signed in and purges nothing", async (t) => {
  const auth = await mountUseAuth(t, { initialStorage: reconciledFor("user-a") });
  await auth.answer(USER_A);
  auth.history.length = 0;

  assert.ok(await auth.proxyBlocks());

  assert.equal(auth.result().isSignedIn, true);
  assert.equal(auth.result().user.id, "user-a");
  assert.equal(auth.authContext.getValidatedAuthGeneration(), null);
  assert.equal(auth.calls.purge, 0);
  assert.equal(auth.storage.getItem("openwhispr:accountScopeUserId"), "user-a");
  assert.equal(JSON.parse(auth.storage.getItem(PROFILE_KEY)).id, "user-a");
  assert.ok(!auth.calls.setIsSignedIn.includes(false));
  assert.deepEqual(
    auth.history.filter((state) => !state.isSignedIn),
    []
  );

  await auth.answer(USER_A);
  assert.equal(auth.authContext.getValidatedAuthGeneration(), 5);
  assert.equal(auth.result().isOfflineAccount, false);
});

test("workspace loading waits for validation on a returning account's online launch", async (t) => {
  const auth = await mountUseAuth(t, {
    initialStorage: reconciledFor("user-a"),
    loadWorkspaces: true,
  });
  await auth.answer(USER_A);

  assert.ok(auth.calls.cloudRequests.length > 0);
  for (const { options, response } of auth.calls.cloudRequests) {
    assert.equal(options.expectedAuthGeneration, 5);
    assert.equal(response.success, true);
  }
  assert.equal(auth.workspace.getState().error, false);
  assert.equal(auth.workspace.getState().workspaces[0].id, "workspace-a");
});

test("an offline workspace list comes from this account's cache until sign-in validates", async (t) => {
  const cachedWorkspace = {
    id: "cached-workspace",
    name: "Cached",
    is_default: true,
    plan: "free",
  };
  const auth = await mountUseAuth(t, {
    initialStorage: {
      ...reconciledFor("user-a"),
      activeWorkspaceId: cachedWorkspace.id,
      workspaceListCache: JSON.stringify({
        accountId: "user-a",
        fetchedAt: Date.now(),
        workspaces: [cachedWorkspace],
      }),
    },
    loadWorkspaces: true,
  });
  await auth.goOffline();

  assert.equal(auth.result().isSignedIn, true);
  assert.deepEqual(auth.calls.cloudRequests, []);
  assert.deepEqual(auth.workspace.getState().workspaces, [cachedWorkspace]);
  assert.equal(auth.workspace.getState().listAccountId, "user-a");
  assert.equal(auth.workspace.getState().loaded, true);
  assert.equal(auth.workspace.getState().error, true);

  await auth.answer(USER_A);
  assert.ok(auth.calls.cloudRequests.length > 0);
  assert.ok(auth.calls.cloudRequests.every(({ response }) => response.success));
  assert.equal(auth.workspace.getState().workspaces[0].id, "workspace-a");
  assert.equal(auth.workspace.getState().error, false);
});

test("a reconciliation that keeps failing restores this account's cached workspaces", async (t) => {
  const cachedWorkspace = {
    id: "cached-workspace",
    name: "Cached",
    is_default: true,
    plan: "free",
  };
  const auth = await mountUseAuth(t, {
    initialStorage: {
      ...reconciledFor("user-a"),
      workspaceListCache: JSON.stringify({
        accountId: "user-a",
        fetchedAt: Date.now(),
        workspaces: [cachedWorkspace],
      }),
    },
    loadWorkspaces: true,
  });
  globalThis.__authTest.accountScopeFails = true;
  await auth.answer(USER_A, { validates: false });

  assert.equal(auth.result().isOfflineAccount, true);
  assert.deepEqual(auth.calls.cloudRequests, []);
  assert.deepEqual(auth.workspace.getState().workspaces, [cachedWorkspace]);
  assert.equal(auth.workspace.getState().loaded, true);
  assert.equal(auth.workspace.getState().error, true);
});

for (const { name, accountId, fetchedAt } of [
  { name: "another account's", accountId: "user-b", fetchedAt: Date.now() },
  { name: "an expired", accountId: "user-a", fetchedAt: 0 },
]) {
  test(`an offline account never hydrates ${name} workspace cache`, async (t) => {
    const auth = await mountUseAuth(t, {
      initialStorage: {
        ...reconciledFor("user-a"),
        workspaceListCache: JSON.stringify({
          accountId,
          fetchedAt,
          workspaces: [{ id: "unavailable-workspace", is_default: true }],
        }),
      },
      loadWorkspaces: true,
    });
    await auth.goOffline();

    assert.equal(auth.result().isSignedIn, true);
    assert.deepEqual(auth.calls.cloudRequests, []);
    assert.deepEqual(auth.workspace.getState().workspaces, []);
    assert.equal(auth.workspace.getState().listAccountId, null);
    assert.equal(auth.workspace.getState().loaded, true);
    assert.equal(auth.workspace.getState().error, true);
  });
}

test("a failed session refetch preserves loaded workspaces without an unvalidated request", async (t) => {
  const auth = await mountUseAuth(t, {
    initialStorage: reconciledFor("user-a"),
    loadWorkspaces: true,
  });
  await auth.answer(USER_A);
  const workspaces = auth.workspace.getState().workspaces;
  auth.calls.cloudRequests.length = 0;

  await auth.loseNetwork();
  assert.equal(auth.result().isSignedIn, true);
  assert.equal(auth.result().isOfflineAccount, true);
  assert.deepEqual(auth.calls.cloudRequests, []);
  assert.equal(auth.workspace.getState().workspaces, workspaces);
  assert.equal(auth.workspace.getState().error, false);

  await auth.answer(USER_A);
  assert.ok(auth.calls.cloudRequests.length > 0);
  assert.ok(auth.calls.cloudRequests.every(({ response }) => response.success));
});
