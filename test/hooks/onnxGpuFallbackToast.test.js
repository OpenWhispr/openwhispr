const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

test("useMainProcessNotifications shows GPU fallback toast for ONNX fallback and wires Retry to onnxGpuRetry", async (t) => {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  let onOnnxFallback = null;
  let retryCalls = 0;
  let retryResult = { success: true };

  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        onOnnxGpuFallbackNotification(cb) {
          onOnnxFallback = cb;
          return () => {
            onOnnxFallback = null;
          };
        },
        async onnxGpuRetry() {
          retryCalls += 1;
          return retryResult;
        },
      },
    },
  });

  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-onnx-fallback-toast-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
  });
  const { useMainProcessNotifications } = await vite.ssrLoadModule(
    "/hooks/useMainProcessNotifications.tsx"
  );

  const toasts = [];
  const dismissed = [];
  const toast = (opts) => {
    const id = `toast-${toasts.length + 1}`;
    toasts.push({ id, ...opts });
    return id;
  };
  const dismiss = (id) => dismissed.push(id);
  const translate = (key) => key;

  function Harness() {
    useMainProcessNotifications({ toast, dismiss, t: translate });
    return null;
  }

  root = createRoot(container);
  await React.act(async () => {
    root.render(React.createElement(Harness));
    await Promise.resolve();
  });

  assert.equal(typeof onOnnxFallback, "function");

  // Trigger ONNX GPU fallback event
  await React.act(async () => {
    onOnnxFallback({ backend: "cuda" });
  });

  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].title, "app.toasts.gpuFallback.title");
  assert.equal(toasts[0].description, "app.toasts.gpuFallback.description");
  assert.equal(toasts[0].actions.length, 1);
  assert.equal(toasts[0].actions[0].label, "app.toasts.gpuFallback.retry");

  // Retry fails -> toast stays open
  retryResult = { success: false };
  await React.act(async () => {
    await toasts[0].actions[0].onClick();
  });
  assert.equal(retryCalls, 1);
  assert.deepEqual(dismissed, []);

  // Retry succeeds -> toast is dismissed
  retryResult = { success: true };
  await React.act(async () => {
    await toasts[0].actions[0].onClick();
  });
  assert.equal(retryCalls, 2);
  assert.deepEqual(dismissed, ["toast-1"]);

  // Unmount cleans up subscription
  await React.act(async () => root.unmount());
  root = null;
  assert.equal(onOnnxFallback, null);
});
