const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

const ID = "0b6f1f9e-2c1a-4a8e-9d5b-3f2e1c0a9b8d";

async function setup(t, initialSection) {
  const cleanup = [];
  const context = { after: (callback) => cleanup.push(callback) };
  t.after(async () => {
    for (const callback of cleanup.reverse()) await callback();
  });
  const happyWindow = await installHappyDom(context);
  const state = { boundaryListeners: new Set() };
  globalThis.__billingRequestTest = state;
  t.after(() => delete globalThis.__billingRequestTest);
  const vite = await createRendererServer(context, {
    cachePrefix: "openwhispr-plans-billing-request-",
    mockModules: {
      "/lib/authRequestContext": `export const subscribeAuthBoundary = (onChange) => {
        const listeners = globalThis.__billingRequestTest.boundaryListeners;
        listeners.add(onChange);
        return () => listeners.delete(onChange);
      };`,
      // The hook must never follow the active workspace; a store that names one proves it doesn't.
      "/stores/workspaceStore": `export const useWorkspaceStore = (select) => select({
        activeWorkspaceId: "active-ws"
      });`,
    },
  });
  const { usePlansBillingRequest } = await vite.ssrLoadModule(
    "/components/settings/billing/usePlansBillingRequest.ts"
  );
  const { createSettingsNavigationStore } = await vite.ssrLoadModule(
    "/stores/settingsNavigationStore.ts"
  );
  const navigation = createSettingsNavigationStore(initialSection);
  const { createRoot } = require("react-dom/client");
  const container = happyWindow.document.createElement("div");
  const root = createRoot(container);
  context.after(() => React.act(() => root.unmount()));

  let latest;
  function Probe() {
    latest = usePlansBillingRequest(navigation);
    return null;
  }
  const render = () => React.act(async () => root.render(React.createElement(Probe)));
  await render();
  return {
    state,
    render,
    section: () => navigation.getState().section,
    open: (target) => React.act(async () => navigation.getState().openSettings(target)),
    current: () => latest[0],
    setRequest: (request) => React.act(async () => latest[1](request)),
    fireBoundary: () =>
      React.act(async () => {
        for (const listener of state.boundaryListeners) listener();
      }),
  };
}

test("opens on Personal whatever the active workspace is", async (t) => {
  const { current } = await setup(t, "plansBilling");
  assert.deepEqual(current(), { kind: "personal" });
});

test("opens on Personal with no requested section", async (t) => {
  const { current } = await setup(t);
  assert.deepEqual(current(), { kind: "personal" });
});

test("a workspace target opens that workspace", async (t) => {
  const { section, current } = await setup(t, `plansBilling:workspace:${ID}`);
  assert.equal(section(), "plansBilling");
  assert.deepEqual(current(), { kind: "workspace", workspaceId: ID });
});

test("coming back to Plans & Billing from another section resets to Personal", async (t) => {
  const { open, current, setRequest } = await setup(t, "plansBilling");
  await setRequest({ kind: "workspace", workspaceId: ID });
  assert.deepEqual(current(), { kind: "workspace", workspaceId: ID });
  await open("workspacePeople");
  await open("plansBilling");
  assert.deepEqual(current(), { kind: "personal" });
});

test("staying on Plans & Billing keeps the picked view", async (t) => {
  const { render, open, current, setRequest } = await setup(t, "plansBilling");
  await setRequest({ kind: "workspace", workspaceId: ID });
  await open();
  await render();
  assert.deepEqual(current(), { kind: "workspace", workspaceId: ID });
});

test("an account change resets to Personal", async (t) => {
  const { current, setRequest, fireBoundary, state } = await setup(t, "plansBilling");
  await setRequest({ kind: "workspace", workspaceId: ID });
  await fireBoundary();
  assert.deepEqual(current(), { kind: "personal" });
  assert.equal(state.boundaryListeners.size, 1);
});

test("a workspace link updates an open picker, including a repeat after selecting Personal", async (t) => {
  const { open, section, current, setRequest } = await setup(t, "llms");
  const target = `plansBilling:workspace:${ID}`;
  await open(target);
  assert.equal(section(), "plansBilling");
  assert.deepEqual(current(), { kind: "workspace", workspaceId: ID });
  await setRequest({ kind: "personal" });
  await open(target);
  assert.deepEqual(current(), { kind: "workspace", workspaceId: ID });
  await open("plansBilling");
  assert.deepEqual(current(), { kind: "personal" });
});
