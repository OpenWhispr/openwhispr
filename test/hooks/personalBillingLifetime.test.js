const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { mountSettingsPageOwner } = require("../lib/settingsPageOwnerHarness");
const { deferred } = require("../lib/settingsAuditHarness");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("billing callbacks reject old identities/replies and only publish valid browser returns", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__billing;
  });
  const events = new EventTarget();
  const calls = [],
    pending = [],
    opened = [];
  const state = (globalThis.__billing = {
    generation: 7,
    authListeners: new Set(),
    auth: { isLoaded: true, isSignedIn: true, user: { id: "A" } },
    loads: [],
    toasts: [],
  });
  const dispatch =
    (name) =>
    (...args) => {
      calls.push({ name, args });
      return new Promise((resolve, reject) => pending.push({ resolve, reject }));
    };
  installBrowserGlobals(t, {
    window: {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      electronAPI: {
        cloudCheckout: dispatch("checkout"),
        cloudBillingPortal: dispatch("portal"),
        cloudSwitchPlan: dispatch("switch"),
        cloudPreviewSwitch: dispatch("preview"),
        openExternal: async (url, generation) => {
          opened.push({ url, generation });
          return { success: true };
        },
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "/useAuth": `export const useAuth = () => globalThis.__billing.auth;`,
      "/lib/auth": `export const withSessionRefresh = fn => fn();`,
      "/lib/authRequestContext": `
        export const subscribeAuthRequestContext = listener => {
          const listeners = globalThis.__billing.authListeners;
          listeners.add(listener);
          return () => listeners.delete(listener);
        };
        export const getValidatedAuthGeneration = () => globalThis.__billing.unvalidated ? null : globalThis.__billing.generation;
        export const hasValidatedAuthContext = () => getValidatedAuthGeneration() !== null;
        export const getAuthRequestContextSnapshot = () => ({ observedGeneration: globalThis.__billing.generation });
        export const getBoundSessionGeneration = id => globalThis.__billing.auth.isSignedIn && id === globalThis.__billing.auth.user?.id ? globalThis.__billing.generation : null;
      `,
      "/lib/usageStore": `const state = {get accountId() { return globalThis.__billing.auth.user?.id ?? null; }, status: "success", data: {entitlementSources: {personal: false, workspaceIds: []}}}; export const getUsageState = () => state; export const subscribeUsage = () => () => {}; export const setUsageAccount = () => {}; export const loadUsage = async (_fn, opts) => globalThis.__billing.loads.push(Boolean(opts?.force)); export const retryUsage = async () => {}; export const watchForUpgrade = async () => {}; export const isPastDueUsage = () => false; export const storeBillingOf = () => null;`,
      "react-i18next": `const t = key => key; export const useTranslation = () => ({t}); export const initReactI18next = { type: "3rdParty", init() {} };`,
      "/ui/useToast": `export const useToast = () => ({toast: value => globalThis.__billing.toasts.push(value)});`,
    },
  });
  const { useUsage } = await vite.ssrLoadModule("/hooks/useUsage.ts");
  const { useBillingPortal } = await vite.ssrLoadModule("/hooks/useBillingPortal.ts");
  let usage, portal;
  function Owner() {
    usage = useUsage();
    portal = useBillingPortal(usage);
    return null;
  }
  root = createRoot(container);
  const render = () =>
    React.act(async () => {
      for (const listener of state.authListeners) listener();
      root.render(React.createElement(Owner, { generation: state.generation }));
    });
  const opts = { plan: "annual", tier: "pro" };
  await render();
  const stalePortal = portal.openBillingPortal;
  state.generation++;
  await render();
  await React.act(async () => stalePortal());
  assert.deepEqual(
    state.toasts,
    [],
    "old portal callbacks cannot publish feedback for a new lease"
  );
  assert.deepEqual(calls, []);
  for (const method of ["openCheckout", "openBillingPortal", "switchPlan", "previewSwitchPlan"]) {
    const old = usage[method];
    state.generation++;
    assert.equal((await old(opts)).success, false);
    await render();
    const count = calls.length;
    let request;
    await React.act(async () => {
      request = usage[method](opts);
    });
    assert.equal(calls.length, count + 1);
    const args = calls.at(-1).args;
    assert.equal(args.at(-1), state.generation);
    state.generation++;
    state.auth = { ...state.auth, user: { id: "B" } };
    await render();
    await React.act(async () =>
      pending.at(-1).resolve({ success: true, url: "https://stripe.test/old" })
    );
    assert.equal((await request).success, false);
    assert.equal(usage.checkoutLoading, false);
    assert.deepEqual(opened, []);
    state.loads.length = 0;
    events.dispatchEvent(new Event("focus"));
    assert.deepEqual(state.loads, [], "stale replies cannot arm a return marker");
  }
  let request;
  await React.act(async () => {
    request = usage.openCheckout(opts);
  });
  await React.act(async () =>
    pending.at(-1).resolve({ success: true, url: "https://stripe.test/fresh" })
  );
  assert.equal((await request).success, true);
  assert.deepEqual(opened, [{ url: "https://stripe.test/fresh", generation: state.generation }]);
  events.dispatchEvent(new Event("focus"));
  assert.deepEqual(state.loads, [true]);
  // A newly mounted useUsage owner consumes the pending return-focus refresh the unmounted opener armed.
  let transfer;
  await React.act(async () => {
    transfer = usage.openCheckout(opts);
  });
  await React.act(async () =>
    pending.at(-1).resolve({ success: true, url: "https://stripe.test/transfer" })
  );
  assert.equal((await transfer).success, true);
  await React.act(async () => root.render(null));
  await render();
  state.loads.length = 0;
  events.dispatchEvent(new Event("focus"));
  assert.deepEqual(
    state.loads,
    [true],
    "a remaining owner consumes the checkout return refresh after its opener unmounted"
  );
  for (const focusWhileOffline of [false, true]) {
    await React.act(async () => {
      request = usage.openBillingPortal();
    });
    await React.act(async () =>
      pending.at(-1).resolve({ success: true, url: "https://stripe.test/portal" })
    );
    assert.equal((await request).success, true);
    state.loads.length = 0;
    state.unvalidated = true;
    await render();
    if (focusWhileOffline) events.dispatchEvent(new Event("focus"));
    assert.deepEqual(state.loads, []);
    state.unvalidated = false;
    await render();
    if (!focusWhileOffline) events.dispatchEvent(new Event("focus"));
    assert.deepEqual(state.loads, [true], "refresh when both focus and session validation return");
    events.dispatchEvent(new Event("focus"));
    assert.deepEqual(state.loads, [true], "consume a portal return only once");
  }
  // Both the Settings visit and the last usage subscriber can disappear before
  // focus returns. The credential listener still owns this checkout's refresh.
  await React.act(async () => {
    request = usage.openCheckout(opts);
  });
  await React.act(async () =>
    pending.at(-1).resolve({ success: true, url: "https://stripe.test/unmounted" })
  );
  assert.equal((await request).success, true);
  await React.act(async () => root.render(null));
  state.loads.length = 0;
  state.unvalidated = true;
  events.dispatchEvent(new Event("focus"));
  assert.deepEqual(state.loads, []);
  state.unvalidated = false;
  for (const listener of state.authListeners) listener();
  assert.deepEqual(state.loads, [true]);
  assert.equal(state.authListeners.size, 0, "a completed visit releases its credential listener");
  await render();
  await React.act(async () => {
    request = usage.switchPlan(opts);
  });
  await React.act(async () => pending.at(-1).resolve({ success: true, alreadyOnPlan: false }));
  assert.equal((await request).success, true);
  assert.equal(state.loads.at(-1), true);
  await React.act(async () => {
    request = portal.openBillingPortal();
  });
  state.generation++;
  await React.act(async () => pending.at(-1).reject(new Error("fake refusal")));
  await request;
  assert.deepEqual(
    state.toasts,
    [],
    "obsolete portal errors cannot describe a replacement identity"
  );
  const portalCalls = calls.length;
  state.generation = null;
  await render();
  await React.act(async () => portal.openBillingPortal());
  assert.equal(calls.length, portalCalls, "an unvalidated session sends no portal request");
  assert.deepEqual(
    state.toasts.map((toast) => toast.title),
    ["settingsPage.account.billing.couldNotOpenTitle"],
    "an unvalidated session still gets feedback"
  );
  assert.equal(state.toasts[0].description, "auth.unconfirmedSession");
  const signedInCallback = usage.openCheckout;
  state.generation = null;
  state.auth = { isLoaded: true, isSignedIn: false, user: null };
  await render();
  assert.equal(usage, null);
  assert.equal((await signedInCallback(opts)).success, false);
});

test("both checkout buttons clear on settlement even if validation was temporarily lost", async (t) => {
  const { container, render, SettingsPage, navigation, observed } = await mountSettingsPageOwner(
    t,
    { section: "plansBilling" }
  );
  observed.authGeneration = 7;
  const checkouts = [];
  observed.usage = {
    status: "success",
    plan: "free",
    entitledWorkspaceIds: [],
    wordsUsed: 0,
    limit: 100,
    openCheckout: () => {
      const checkout = deferred();
      checkouts.push(checkout);
      return checkout.promise;
    },
  };
  await render(React.createElement(SettingsPage, { navigation }));
  for (const label of [
    "settingsPage.billing.personal.actions.subscribePro",
    "settingsPage.account.checkout.upgradeToPro",
  ]) {
    const button = [...container.querySelectorAll("button")].find(
      (item) => item.textContent === label
    );
    assert.ok(button);
    await React.act(async () => button.click());
    assert.equal(button.disabled, true);
    observed.authGeneration = null;
    await React.act(async () => observed.auth.setState({ isOfflineAccount: true }));
    await React.act(async () =>
      checkouts.at(-1).resolve({ success: false, code: "AUTH_CONTEXT_CHANGED" })
    );
    await React.act(async () => button.click());
    assert.equal(observed.toasts.at(-1)?.description, "auth.unconfirmedSession");
    observed.authGeneration = 7;
    await React.act(async () => observed.auth.setState({ isOfflineAccount: false }));
    assert.equal(button.disabled, false, "checkout must be retryable after revalidation");
  }
  assert.equal(checkouts.length, 2);
});
