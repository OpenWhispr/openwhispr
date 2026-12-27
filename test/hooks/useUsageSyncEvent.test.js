const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("multiple mounted useUsage consumers share one sync-event subscription and refetch once on usage-changed", async (t) => {
  const cleanup = [];
  const context = { after: (callback) => cleanup.push(callback) };
  t.after(async () => {
    for (const callback of cleanup.reverse()) await callback();
  });

  const syncListeners = new Set();
  const loadCalls = [];
  globalThis.__usageSyncTest = { loadCalls };
  t.after(() => delete globalThis.__usageSyncTest);

  installBrowserGlobals(context, {
    window: {
      electronAPI: {
        onSyncEvent: (handler) => {
          syncListeners.add(handler);
          return () => syncListeners.delete(handler);
        },
      },
    },
  });
  const container = installHookDom(context);
  const vite = await createRendererServer(context, {
    mockModules: {
      "/useAuth": `export const useAuth=()=>({isLoaded:true,isSignedIn:true,user:{id:'user-1'}});`,
      "/lib/auth": `export const withSessionRefresh=async(fn)=>fn();`,
      "/lib/authRequestContext": `export const getValidatedAuthGeneration=()=>1; export const hasValidatedAuthContext=()=>true;`,
      "/lib/usageStore": `const state={status:'success',accountId:'user-1',data:{plan:'free',wordsUsed:0,limit:2000,isSubscribed:false,isTrial:false,entitlementSources:{personal:false,workspaceIds:[]}}}; export const subscribeUsage=()=>()=>{}; export const getUsageState=()=>state; export const setUsageAccount=()=>{}; export const loadUsage=async(_fn,opts)=>{globalThis.__usageSyncTest.loadCalls.push(Boolean(opts?.force));}; export const retryUsage=async()=>{}; export const watchForUpgrade=async()=>{}; export const isPastDueUsage=()=>false; export const storeBillingOf=()=>null;`,
      "../stores/affiliateStore": `export const prepareAffiliateCheckout=async()=>true;`,
    },
  });
  const { useUsage } = await vite.ssrLoadModule("/hooks/useUsage.ts");

  function Consumer() {
    useUsage();
    return null;
  }

  const root = createRoot(container);
  context.after(() => React.act(async () => root.unmount()));

  await React.act(async () =>
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(Consumer),
        React.createElement(Consumer),
        React.createElement(Consumer)
      )
    )
  );

  assert.equal(syncListeners.size, 1);
  loadCalls.length = 0;

  for (const listener of syncListeners) listener({ name: "notes-changed" });
  assert.deepEqual(loadCalls, []);

  for (const listener of syncListeners) listener({ name: "usage-changed" });
  assert.deepEqual(loadCalls, [true]);

  await React.act(async () => root.unmount());
  assert.equal(syncListeners.size, 0);
});
