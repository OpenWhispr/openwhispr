const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  addTeardown,
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

async function mountSurface(t, initialProps) {
  let root = null;
  addTeardown(t, async () => {
    if (root) {
      await React.act(async () => root.unmount());
      root = null;
    }
  });

  const resizeListeners = new Set();
  let resizeRemoves = 0;
  const frames = new Map();
  let nextFrameId = 1;
  const layoutCalls = [];
  let setLayoutImpl = async () => true;
  let hideCalls = 0;
  let hideImpl = async () => true;

  installBrowserGlobals(t, {
    window: {
      addEventListener(type, listener) {
        if (type === "resize") resizeListeners.add(listener);
      },
      removeEventListener(type, listener) {
        if (type === "resize") {
          resizeRemoves += 1;
          resizeListeners.delete(listener);
        }
      },
      electronAPI: {
        agentWindowSetLayout: (req) => {
          layoutCalls.push(req);
          return setLayoutImpl(req);
        },
        agentWindowHide: () => {
          hideCalls += 1;
          return hideImpl();
        },
      },
    },
  });
  const container = installHookDom(t);
  globalThis.requestAnimationFrame = (cb) => {
    frames.set(nextFrameId, cb);
    return nextFrameId++;
  };
  globalThis.cancelAnimationFrame = (id) => frames.delete(id);

  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-agent-surface-" });
  const { useAgentSurface } = await vite.ssrLoadModule("/components/agent/useAgentSurface.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });

  let surface;
  function Harness(props) {
    surface = useAgentSurface(props);
    return null;
  }

  root = createRoot(container);
  const render = (props) => React.act(async () => root.render(React.createElement(Harness, props)));
  const frame = async (count = 1) => {
    for (let i = 0; i < count; i += 1) {
      const pending = [...frames.values()];
      frames.clear();
      await React.act(async () => pending.forEach((cb) => cb()));
    }
  };
  const fireResize = () =>
    React.act(async () => {
      for (const listener of [...resizeListeners]) listener();
    });

  await render(initialProps);

  return {
    surface: () => surface,
    resizeListeners,
    resizeRemoves: () => resizeRemoves,
    pendingFrames: () => frames.size,
    layoutCalls,
    setLayoutImpl: (fn) => {
      setLayoutImpl = fn;
    },
    hideCalls: () => hideCalls,
    setHideImpl: (fn) => {
      hideImpl = fn;
    },
    render,
    frame,
    fireResize,
    unmount: async () => {
      if (!root) return;
      await React.act(async () => root.unmount());
      root = null;
    },
  };
}

test("in-place pill show registers no resize listener or dangling timer", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "pill", focus: false });
  assert.equal(h.pendingFrames(), 1);
  await h.frame(1);
  assert.equal(h.layoutCalls.length, 1);
  assert.equal(h.resizeListeners.size, 0, "in-place layout never listens for window resize");
  assert.equal(h.resizeRemoves(), 0);
  assert.equal(h.surface().shown, true);
  t.mock.timers.tick(200);
  assert.equal(h.resizeRemoves(), 0);
});

test("layout resize resolves early on resize event and reveals after one post-resize frame", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  assert.equal(h.surface().shown, false);
  await h.frame(2);
  assert.equal(h.layoutCalls.length, 1);
  assert.equal(h.resizeListeners.size, 1);
  assert.equal(h.surface().shown, false);

  await h.fireResize();
  assert.equal(h.resizeListeners.size, 0);
  assert.equal(h.resizeRemoves(), 1);
  assert.equal(h.surface().shown, false, "waits one frame at the new size before revealing");

  await h.frame(1);
  assert.equal(h.surface().shown, true);
  t.mock.timers.tick(200);
  assert.equal(h.resizeRemoves(), 1, "resize timer was cleared when the event arrived");
});

test("layout resize falls back to the 120ms timer when no resize event arrives", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  await h.frame(2);
  assert.equal(h.resizeListeners.size, 1);
  assert.equal(h.surface().shown, false);

  await React.act(async () => t.mock.timers.tick(120));
  assert.equal(h.resizeListeners.size, 0);
  assert.equal(h.resizeRemoves(), 1);
  assert.equal(h.surface().shown, false, "still waits one post-resize frame");

  await h.frame(1);
  assert.equal(h.surface().shown, true);
});

test("unmounting during a layout resize removes the resize listener and cancels its timer", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  await h.frame(2);
  assert.equal(h.layoutCalls.length, 1);
  assert.equal(h.resizeListeners.size, 1);

  await h.unmount();
  assert.equal(h.resizeListeners.size, 0, "cleanup removes the resize listener immediately");
  assert.equal(h.resizeRemoves(), 1);
  assert.equal(h.pendingFrames(), 0);

  // Advancing past RESIZE_WAIT_MS must not invoke done() a second time.
  t.mock.timers.tick(200);
  assert.equal(h.resizeRemoves(), 1);
});

test("unmounting while agentWindowSetLayout is in flight cleans up and never sets shown", async (t) => {
  const pendingLayout = Promise.withResolvers();
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  h.setLayoutImpl(() => pendingLayout.promise);
  await h.frame(2);
  assert.equal(h.layoutCalls.length, 1);
  assert.equal(h.resizeListeners.size, 1);

  await h.unmount();
  assert.equal(h.resizeListeners.size, 0);
  assert.equal(h.resizeRemoves(), 1);

  await React.act(async () => pendingLayout.resolve(true));
  assert.equal(h.pendingFrames(), 0);
  assert.equal(h.surface().shown, false);
  t.mock.timers.tick(200);
  assert.equal(h.resizeRemoves(), 1);
});

test("agentWindowSetLayout rejection or false return cleans up waitForResize, keeps appliedLayout, and recovers shown", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  h.setLayoutImpl(async () => {
    throw new Error("ipc failed");
  });
  await h.frame(2);
  assert.equal(h.resizeListeners.size, 0, "resize listener detached on IPC failure");
  assert.equal(h.resizeRemoves(), 1);
  assert.equal(h.surface().shown, true, "window does not stay wedged invisible");
  t.mock.timers.tick(200);
  assert.equal(h.resizeRemoves(), 1);

  // Returning false also cleans up and leaves appliedLayout at "pill" (next modal still resizes).
  h.setLayoutImpl(async () => false);
  await h.render({ visible: true, layout: "modal", focus: false });
  await h.frame(2);
  assert.equal(h.resizeListeners.size, 0);
  assert.equal(h.resizeRemoves(), 2);
  assert.equal(h.surface().shown, true);

  h.setLayoutImpl(async () => true);
  await h.render({ visible: true, layout: "modal", focus: true });
  await h.frame(1);
  assert.equal(h.layoutCalls.length, 2, "appliedLayout stayed pill, so modal still waits 2 frames");
  await h.frame(1);
  assert.equal(h.layoutCalls.length, 3);
  assert.equal(h.resizeListeners.size, 1);
});

test("forgetBounds during in-flight setLayout keeps appliedLayout reset to pill", async (t) => {
  const pendingLayout = Promise.withResolvers();
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  h.setLayoutImpl(() => pendingLayout.promise);
  await h.frame(2);

  await React.act(async () => h.surface().forgetBounds());
  await h.render({ visible: false, layout: "modal", focus: true });
  await React.act(async () => pendingLayout.resolve(true));

  // Re-opening to modal must still treat pill -> modal as a resize (2 pre-resize frames).
  h.setLayoutImpl(async () => true);
  await h.render({ visible: true, layout: "modal", focus: true });
  await h.frame(1);
  assert.equal(h.layoutCalls.length, 1, "still waiting on the 2nd pre-resize frame");
  await h.frame(1);
  assert.equal(h.layoutCalls.length, 2);
  assert.equal(h.resizeListeners.size, 1);
});

test("concurrent hide calls share one in-flight hide without resolving early", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "pill", focus: false });
  await h.frame(1);

  let firstDone = false;
  let secondDone = false;
  let p1;
  let p2;
  await React.act(async () => {
    p1 = h
      .surface()
      .hide()
      .then(() => {
        firstDone = true;
      });
  });
  await h.frame(1);
  await React.act(async () => {
    p2 = h
      .surface()
      .hide()
      .then(() => {
        secondDone = true;
      });
  });
  assert.equal(firstDone, false, "second hide must not resolve the first hide early");
  assert.equal(h.hideCalls(), 0);

  // Only one remaining frame left (the 2-frame timer was not reset).
  await h.frame(1);
  await Promise.all([p1, p2]);
  assert.equal(firstDone, true);
  assert.equal(secondDone, true);
  assert.equal(h.hideCalls(), 1);
});

test("re-opening cancels an in-flight hide so it cannot hide the newly shown window", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "pill", focus: false });
  await h.frame(1);

  let hiding;
  await React.act(async () => {
    hiding = h.surface().hide();
  });
  await h.render({ visible: false, layout: "pill", focus: false });
  await h.frame(1);
  assert.equal(h.hideCalls(), 0);

  // User re-opens before the 2nd hide frame lands.
  await h.render({ visible: true, layout: "pill", focus: false });
  await hiding;
  await h.frame(2);
  assert.equal(h.hideCalls(), 0, "aborted hide never invokes agentWindowHide");
  assert.equal(h.surface().shown, true);
});

test("hide aborts an in-flight layout resize so it cannot flash opaque before hiding", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  await h.frame(2);
  assert.equal(h.resizeListeners.size, 1);

  let hiding;
  await React.act(async () => {
    hiding = h.surface().hide();
  });
  assert.equal(h.resizeListeners.size, 0, "hide cancels the active layout resize immediately");
  assert.equal(h.resizeRemoves(), 1);

  await h.frame(2);
  await hiding;
  assert.equal(h.hideCalls(), 1);
  assert.equal(h.surface().shown, false);
});

test("prop changes while visible stays true during close do not abort hide or flash opaque", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "standalone", focus: true, wide: true });
  await h.frame(2);
  await h.fireResize();
  await h.frame(1);
  assert.equal(h.surface().shown, true);
  const layoutsBeforeClose = h.layoutCalls.length;

  let hiding;
  await React.act(async () => {
    hiding = h.surface().hide();
  });
  // Simulates AgentWindow close(): newChat() clears pendingCard/messages before dispatch("hide").
  await h.render({ visible: true, layout: "pill", focus: false, wide: false });
  await h.frame(1);
  assert.equal(h.hideCalls(), 0);
  assert.equal(h.layoutCalls.length, layoutsBeforeClose, "does not start a layout update while closing");
  assert.equal(h.surface().shown, false);

  await h.frame(1);
  await hiding;
  assert.equal(h.hideCalls(), 1, "agentWindowHide still fires despite prop updates during close");
  assert.equal(h.layoutCalls.length, layoutsBeforeClose);
  assert.equal(h.surface().shown, false);
});

test("agentWindowHide rejection resolves cleanly, clears hideRef, and preserves appliedLayout", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "modal", focus: true });
  await h.frame(2);
  await h.fireResize();
  await h.frame(1);

  h.setHideImpl(async () => {
    throw new Error("hide failed");
  });
  let hiding;
  await React.act(async () => {
    hiding = h.surface().hide();
  });
  await h.frame(2);
  await hiding;
  assert.equal(h.hideCalls(), 1);

  // Subsequent hide runs fresh (hideRef was cleared) and succeeds.
  h.setHideImpl(async () => true);
  await React.act(async () => {
    hiding = h.surface().hide();
  });
  await h.frame(2);
  await hiding;
  assert.equal(h.hideCalls(), 2);
});

test("unmounting or forgetBounds during hide cancels pending frames and skips agentWindowHide", async (t) => {
  const h = await mountSurface(t, { visible: true, layout: "pill", focus: false });
  await h.frame(1);

  let hiding;
  await React.act(async () => {
    hiding = h.surface().hide();
  });
  assert.equal(h.pendingFrames(), 1);
  await React.act(async () => h.surface().forgetBounds());
  await hiding;
  assert.equal(h.pendingFrames(), 0);
  assert.equal(h.hideCalls(), 0);

  await React.act(async () => {
    hiding = h.surface().hide();
  });
  assert.equal(h.pendingFrames(), 1);
  await h.unmount();
  await hiding;
  assert.equal(h.pendingFrames(), 0);
  assert.equal(h.hideCalls(), 0);
});
