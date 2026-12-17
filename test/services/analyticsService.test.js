const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("analytics refresh installs no focus, visibility or interval triggers", async (t) => {
  const windowListeners = new Map();
  const documentListeners = new Map();
  let intervalCount = 0;
  let localChangeListener;
  let localListenerDisposed = false;
  installBrowserGlobals(t, {
    window: {
      document: {
        visibilityState: "visible",
        addEventListener: (name, listener) => documentListeners.set(name, listener),
        removeEventListener() {},
      },
      addEventListener: (name, listener) => windowListeners.set(name, listener),
      removeEventListener() {},
      setInterval: () => {
        intervalCount += 1;
        return 1;
      },
      electronAPI: {
        onAnalyticsChanged: (listener) => {
          localChangeListener = listener;
          return () => {
            localListenerDisposed = true;
          };
        },
      },
    },
  });
  const vite = await createRendererServer(t);
  const { subscribeToAnalyticsRefresh } = await vite.ssrLoadModule("/services/AnalyticsService.ts");
  let refreshes = 0;
  const dispose = subscribeToAnalyticsRefresh(() => {
    refreshes += 1;
  });

  assert.equal(windowListeners.size, 0);
  assert.equal(documentListeners.size, 0);
  assert.equal(intervalCount, 0);
  assert.equal(refreshes, 1, "device-local summaries load immediately");
  await Promise.resolve();
  localChangeListener();
  assert.equal(refreshes, 2, "device-local summaries remain live");
  dispose();
  assert.equal(localListenerDisposed, true);
});

test("analytics refresh serializes triggers and runs one trailing refresh", async (t) => {
  let localChangeListener;
  let releaseFirstRefresh;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onAnalyticsChanged: (listener) => {
          localChangeListener = listener;
          return () => {};
        },
      },
    },
  });
  const vite = await createRendererServer(t);
  const { subscribeToAnalyticsRefresh } = await vite.ssrLoadModule("/services/AnalyticsService.ts");
  let activeRefreshes = 0;
  let refreshes = 0;
  let maximumConcurrentRefreshes = 0;
  const dispose = subscribeToAnalyticsRefresh(async () => {
    refreshes += 1;
    activeRefreshes += 1;
    maximumConcurrentRefreshes = Math.max(maximumConcurrentRefreshes, activeRefreshes);
    if (refreshes === 1) {
      await new Promise((resolve) => {
        releaseFirstRefresh = resolve;
      });
    }
    activeRefreshes -= 1;
  });

  assert.equal(refreshes, 1);
  localChangeListener();
  localChangeListener();
  assert.equal(refreshes, 1, "new triggers wait for the active refresh");

  releaseFirstRefresh();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(refreshes, 2, "multiple waiting triggers collapse into one trailing refresh");
  assert.equal(maximumConcurrentRefreshes, 1);
  dispose();
});
