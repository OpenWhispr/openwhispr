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

const noop = () => {};

function findElement(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElement(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  if (predicate(node)) return node;
  return findElement(node.props?.children, predicate);
}

const isFailedCard = (node) => String(node.props?.className ?? "").includes("border-amber-solid/40");
const hasText = (text) => (node) => node.props?.children === text;
const rowButtons = (node) =>
  node.props?.onRemove
    ? {
        [node.props.actionLabel]: node.props.onAction,
        [node.props.removeLabel ?? "Remove"]: node.props.onRemove,
      }
    : {};
const isButton = (label) => (node) =>
  (!!node.props?.onClick && hasText(label)(node)) || !!rowButtons(node)[label];
const onClickOf = (node, label) => node.props.onClick ?? rowButtons(node)[label];

function settle() {
  return React.act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

const makeOnnxStatus = (overrides = {}) => ({
  platform: "linux",
  arch: "x64",
  gpuInfo: { hasNvidiaGpu: true, cudaSupported: true, onnxCudaSupported: true },
  cuda: {
    supported: true,
    downloaded: false,
    needsUpdate: false,
    downloading: false,
    path: null,
    bundledGpu: false,
    totalDownloadBytes: 1_100_000_000,
    gpuFailed: false,
    gpuFailReason: null,
    inUse: false,
  },
  directml: {
    supported: false,
    enabled: false,
    available: false,
    gpuFailed: false,
    gpuFailReason: null,
    inUse: false,
  },
  activeProvider: "cpu",
  gpuAccelerated: false,
  running: false,
  starting: false,
  ...overrides,
});

async function mountCoherePicker(t, initialStatus, { platform = "linux", serverStatus = null } = {}) {
  installBrowserGlobals(t, {
    window: { location: { search: "" }, electronAPI: { getPlatform: () => platform } },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-onnx-gpu-card-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
  });
  const container = installHookDom(t);
  const state = {
    onnx: initialStatus,
    server: serverStatus || {
      available: true,
      running: false,
      backend: "onnx-runtime",
      gpuAccelerated: false,
      gpuBackend: null,
    },
  };
  const calls = [];
  const listeners = { changed: [], fallback: [] };
  const listen = (list) => (cb) => {
    list.push(cb);
    return () => list.includes(cb) && list.splice(list.indexOf(cb), 1);
  };

  Object.assign(globalThis.window.electronAPI, {
    checkParakeetInstallation: async () => ({ supported: true }),
    listParakeetModels: async () => ({ success: true, models: [] }),
    listWhisperModels: async () => ({ success: true, models: [] }),
    onWhisperDownloadProgress: () => noop,
    onParakeetDownloadProgress: () => noop,
    getOnnxGpuStatus: async () => state.onnx,
    parakeetServerStatus: async () => state.server,
    onOnnxGpuStatusChanged: listen(listeners.changed),
    onOnnxGpuFallbackNotification: listen(listeners.fallback),
    onOnnxCudaDownloadProgress: () => noop,
    downloadOnnxCudaPack: async () => {
      calls.push("download-onnx-cuda");
      return { success: true, willRestart: false };
    },
    deleteOnnxCudaPack: async () => {
      calls.push("delete-onnx-cuda");
      return { success: true };
    },
    setOnnxDmlEnabled: async (enabled) => {
      calls.push(`set-onnx-dml:${enabled}`);
      return { success: true, willRestart: false };
    },
    onnxGpuRetry: async () => {
      calls.push("onnx-gpu-retry");
      return { success: true, willRestart: false };
    },
  });

  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { ToastContext } = await vite.ssrLoadModule("/components/ui/useToast.ts");
  let tree;
  function Harness() {
    tree = Picker({
      selectedLocalProvider: "cohere",
      selectedLocalModel: "cohere-transcribe-2.0-nano",
      useLocalWhisper: true,
      onLocalModelSelect: noop,
      onModeChange: noop,
    });
    return null;
  }
  const root = createRoot(container);
  await React.act(async () => {
    root.render(
      React.createElement(
        ToastContext.Provider,
        { value: { toast: noop } },
        React.createElement(Harness)
      )
    );
  });
  await settle();

  return {
    state,
    listeners,
    find: (predicate) => findElement(tree, predicate),
    shows: (predicate) => !!findElement(tree, predicate),
    fire: async (event, nextOnnx) => {
      if (nextOnnx) state.onnx = nextOnnx;
      await React.act(async () => {
        for (const cb of [...listeners[event]]) cb();
      });
      await settle();
    },
    click: async (label) => {
      const btn = findElement(tree, isButton(label));
      assert.ok(btn, `expected "${label}" button`);
      calls.length = 0;
      await React.act(async () => onClickOf(btn, label)());
      await settle();
      return [...calls];
    },
    unmount: () => React.act(async () => root.unmount()),
  };
}

test("Cohere tab offers Enable CUDA on Linux RTX+ and downloads/removes ONNX CUDA pack", async (t) => {
  const picker = await mountCoherePicker(t, makeOnnxStatus());
  try {
    assert.ok(picker.shows(hasText("Enable CUDA")));
    assert.deepEqual(await picker.click("Enable CUDA"), ["download-onnx-cuda"]);
    assert.ok(picker.shows(hasText("CUDA acceleration ready")));
    assert.deepEqual(await picker.click("Remove"), ["delete-onnx-cuda"]);
    assert.ok(picker.shows(hasText("Enable CUDA")));
  } finally {
    await picker.unmount();
  }
});

test("Cohere tab shows live ONNX GPU fallback reason and Retry invokes onnxGpuRetry", async (t) => {
  const installed = makeOnnxStatus({
    cuda: { ...makeOnnxStatus().cuda, downloaded: true, inUse: true },
  });
  const picker = await mountCoherePicker(t, installed, {
    serverStatus: {
      available: true,
      running: true,
      backend: "onnx-runtime",
      gpuAccelerated: true,
      gpuBackend: "cuda",
    },
  });
  try {
    assert.ok(picker.shows(hasText("CUDA acceleration active")));
    const failed = makeOnnxStatus({
      cuda: {
        ...makeOnnxStatus().cuda,
        downloaded: true,
        inUse: true,
        gpuFailed: true,
        gpuFailReason: "CUDA error: out of memory",
      },
    });
    await picker.fire("fallback", failed);
    assert.ok(picker.shows(isFailedCard));
    assert.ok(picker.shows(hasText("CUDA error: out of memory")));
    assert.deepEqual(await picker.click("Retry GPU acceleration"), ["onnx-gpu-retry"]);
  } finally {
    await picker.unmount();
  }
});

test("Cohere tab on Windows offers DirectML and uses Disable (not Remove) when enabled", async (t) => {
  const winStatus = makeOnnxStatus({
    platform: "win32",
    cuda: { ...makeOnnxStatus().cuda, supported: false },
    directml: {
      supported: true,
      available: true,
      enabled: false,
      deviceName: "AMD Radeon RX 7800 XT",
      gpuFailed: false,
      gpuFailReason: null,
      inUse: false,
    },
  });
  const picker = await mountCoherePicker(t, winStatus, { platform: "win32" });
  try {
    assert.ok(picker.shows(hasText("Enable DirectML")));
    assert.deepEqual(await picker.click("Enable DirectML"), ["set-onnx-dml:true"]);
    assert.ok(picker.shows(hasText("DirectML acceleration ready")));
    assert.equal(picker.shows(isButton("Remove")), false);
    assert.deepEqual(await picker.click("Disable"), ["set-onnx-dml:false"]);
    assert.ok(picker.shows(hasText("Enable DirectML")));
  } finally {
    await picker.unmount();
  }
});

test("Cohere ONNX card cleans up listeners on unmount", async (t) => {
  const picker = await mountCoherePicker(t, makeOnnxStatus());
  assert.equal(picker.listeners.changed.length, 1);
  assert.equal(picker.listeners.fallback.length, 1);
  await picker.unmount();
  assert.equal(picker.listeners.changed.length, 0);
  assert.equal(picker.listeners.fallback.length, 0);
});
