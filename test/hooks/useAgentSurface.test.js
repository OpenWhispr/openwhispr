const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

async function mountSurface(t, initialProps) {
  let root = null;
  t.after(async () => {
    if (root) {
      await React.act(async () => root.unmount());
      root = null;
    }
  });

  const resizeListeners = new Set();
  const layoutCalls = [];
  let hideCalls = 0;

  installBrowserGlobals(t, {
    window: {
      addEventListener(type, listener) {
        if (type === "resize") resizeListeners.add(listener);
      },
      removeEventListener(type, listener) {
        if (type === "resize") resizeListeners.delete(listener);
      },
      electronAPI: {
        agentWindowSetLayout: async (req) => {
          layoutCalls.push(req);
          return true;
        },
        agentWindowHide: async () => {
          hideCalls += 1;
          return true;
        },
      },
    },
  });
  const container = installHookDom(t);
  globalThis.requestAnimationFrame = (cb) => setTimeout(() => cb(Date.now()), 0);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-agent-surface-" });
  const { useAgentSurface } = await vite.ssrLoadModule("/components/agent/useAgentSurface.ts");

  let surface;
  function Harness(props) {
    surface = useAgentSurface(props);
    return null;
  }

  root = createRoot(container);
  const render = (props) => React.act(async () => root.render(React.createElement(Harness, props)));
  await render(initialProps);

  return {
    surface: () => surface,
    resizeListeners,
    layoutCalls,
    hideCalls: () => hideCalls,
    render,
    unmount: async () => {
      await React.act(async () => root.unmount());
      root = null;
    },
  };
}

const tick = (ms) => React.act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

test("in-place pill show registers no resize listener or dangling timer", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "pill", focus: false });
  await tick(20);
  assert.equal(h.layoutCalls.length, 1);
  assert.equal(h.resizeListeners.size, 0, "in-place layout never listens for window resize");
  assert.equal(h.surface().shown, true);
});

test("unmounting during a layout resize removes the resize listener and cancels its timer", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  // Wait for the two pre-resize frames and agentWindowSetLayout so waitForResize is active.
  await tick(30);
  assert.equal(h.layoutCalls.length, 1);
  assert.equal(h.resizeListeners.size, 1);

  await h.unmount();
  assert.equal(h.resizeListeners.size, 0, "cleanup removes the resize listener immediately");
  // Wait past RESIZE_WAIT_MS (120ms) with window removed to verify no timer fires after teardown.
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  delete globalThis.window;
  try {
    await new Promise((resolve) => setTimeout(resolve, 160));
  } finally {
    if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow);
  }
});

test("unmounting during hide cancels pending frames and does not call agentWindowHide", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "pill", focus: false });
  await tick(20);
  let hiding;
  await React.act(async () => {
    hiding = h.surface().hide();
  });
  await h.unmount();
  await hiding;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(h.hideCalls(), 0);
});
