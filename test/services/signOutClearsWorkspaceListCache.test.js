// Sign-out can happen offline, before the auth reconcile that resets the workspace store, so
// the sign-out cleanup itself must drop the cached workspace list (Stripe ids, owner names).

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  installBrowserGlobals,
  resetBrowserGlobals,
  stopSyncTimers,
  localStorage: browserLocalStorage,
} = require("../helpers/harness/browserGlobals.js");

installBrowserGlobals();

test("sign-out cleanup removes the cached workspace list and the active workspace", async (t) => {
  resetBrowserGlobals();
  const { SyncService } = await import("../../src/services/SyncService.ts");
  const { WORKSPACE_LIST_CACHE_KEY } = await import("../../src/stores/workspaceStore.ts");
  browserLocalStorage.setItem(
    WORKSPACE_LIST_CACHE_KEY,
    JSON.stringify({ accountId: "acct-1", fetchedAt: Date.now(), workspaces: [{ id: "ws-1" }] })
  );
  browserLocalStorage.setItem("activeWorkspaceId", "ws-1");
  browserLocalStorage.setItem("activeWorkspaceSource", "provisional");
  const service = new SyncService();
  t.after(() => stopSyncTimers(service));

  await service.purgeTeamSpacesForSignOut();

  assert.equal(browserLocalStorage.getItem(WORKSPACE_LIST_CACHE_KEY), null);
  assert.equal(browserLocalStorage.getItem("activeWorkspaceId"), null);
  assert.equal(browserLocalStorage.getItem("activeWorkspaceSource"), null);
});

test("deletion waiting for sync leaves the replacement account's workspace and dictionary alone", async (t) => {
  resetBrowserGlobals();
  const { SyncService } = await import("../../src/services/SyncService.ts");
  const service = new SyncService();
  t.after(() => stopSyncTimers(service));
  let state = { generation: 5, token: "departing" };
  let dictionaryCleared = false;
  global.window.electronAPI = {
    authGetTokenState: async () => state,
    clearSharedDictionary: async () => {
      dictionaryCleared = true;
    },
  };
  let purge;
  await navigator.locks.request("openwhispr-sync-all", () => {
    purge = service.purgeTeamSpacesForSignOut(5);
    state = { generation: 6, token: "replacement" };
    browserLocalStorage.setItem("activeWorkspaceId", "replacement-workspace");
  });
  await assert.rejects(purge, { code: "AUTH_CONTEXT_CHANGED" });
  assert.equal(browserLocalStorage.getItem("activeWorkspaceId"), "replacement-workspace");
  assert.equal(dictionaryCleared, false);
});
