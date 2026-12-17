const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function createDownloadRenderer(t, electronAPI, extraMocks = {}) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t, {
    window: { electronAPI, dispatchEvent() {} },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-model-download-errors-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t }; }
      `,
      "/components/ui/useToast": `
        const context = { toast: (toast) => globalThis.__modelDownloadToasts?.push(toast) };
        export function useToast() { return context; }
      `,
      "/stores/settingsStore": `
        export function clearMissingLocalModelSelections() {}
        export function getSettings() { return {}; }
      `,
      "/ProviderSetupStep": `export const SETUP_CARD_CLASS = "";`,
      "/ui/ProviderIcon": `export function ProviderIcon() { return null; }`,
      ...extraMocks,
    },
  });
  return {
    vite,
    async render(Component) {
      root ??= createRoot(container);
      await React.act(async () => root.render(React.createElement(Component)));
    },
    async unmount() {
      await React.act(async () => root.unmount());
      root = null;
    },
  };
}

test("remount restores concurrent LLM downloads and cancellation settles only its model", async (t) => {
  let activeDownloads = [
    {
      modelType: "llm",
      modelId: "qwen3.5-4b-q4_k_m",
      phase: "downloading",
      progress: 20,
      downloadedBytes: 200,
      totalBytes: 1000,
      sequence: 1,
    },
    {
      modelType: "llm",
      modelId: "qwen3.5-2b-q4_k_m",
      phase: "downloading",
      progress: 30,
      downloadedBytes: 300,
      totalBytes: 1000,
      sequence: 2,
    },
  ];
  const listeners = new Set();
  const cancellations = [];
  let refreshes = 0;
  const renderer = await createDownloadRenderer(t, {
    modelGetActiveDownloads: async () => activeDownloads,
    onModelDownloadProgress(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async modelCancelDownload(modelId) {
      cancellations.push(modelId);
      return { success: true };
    },
  });
  const { useModelDownload } = await renderer.vite.ssrLoadModule("/hooks/useModelDownload.ts");
  let download;
  function Harness() {
    download = useModelDownload({
      modelType: "llm",
      onDownloadComplete() {
        refreshes += 1;
      },
    });
    return null;
  }

  await renderer.render(Harness);
  assert.deepEqual(Object.keys(download.downloads), ["qwen3.5-4b-q4_k_m", "qwen3.5-2b-q4_k_m"]);
  await renderer.unmount();
  assert.equal(listeners.size, 0);

  activeDownloads = [
    { ...activeDownloads[0], progress: 40, downloadedBytes: 400, sequence: 3 },
    { ...activeDownloads[1], progress: 50, downloadedBytes: 500, sequence: 4 },
  ];
  await renderer.render(Harness);
  assert.equal(download.downloads["qwen3.5-4b-q4_k_m"].progress, 40);
  assert.equal(download.downloads["qwen3.5-2b-q4_k_m"].progress, 50);

  await React.act(async () => download.cancelDownload("qwen3.5-4b-q4_k_m"));
  assert.deepEqual(cancellations, ["qwen3.5-4b-q4_k_m"]);
  assert.equal(download.isCancellingModel("qwen3.5-4b-q4_k_m"), true);
  assert.equal(download.isCancellingModel("qwen3.5-2b-q4_k_m"), false);

  await React.act(async () => {
    for (const listener of listeners) {
      listener(null, {
        type: "error",
        modelId: "qwen3.5-4b-q4_k_m",
        error: "Download cancelled by user",
        code: "DOWNLOAD_CANCELLED",
        sequence: 5,
      });
    }
  });
  assert.deepEqual(Object.keys(download.downloads), ["qwen3.5-2b-q4_k_m"]);
  assert.equal(download.isCancellingModel("qwen3.5-4b-q4_k_m"), false);
  assert.deepEqual(download.downloadErrors, {});

  await React.act(async () => {
    for (const listener of listeners) {
      listener(null, {
        type: "complete",
        modelId: "qwen3.5-2b-q4_k_m",
        progress: 100,
        sequence: 6,
      });
    }
  });
  assert.equal(download.isDownloading, false);
  assert.equal(refreshes, 2);
});

for (const outcome of ["error", "complete", "cancel"]) {
  test(`LLM duplicate recovery preserves ${outcome} before an empty snapshot`, async (t) => {
    const duplicateResponse = deferred();
    const recoverySnapshot = deferred();
    let snapshotCalls = 0;
    let progressListener;
    let refreshes = 0;
    let selections = 0;
    const renderer = await createDownloadRenderer(t, {
      onModelDownloadProgress(listener) {
        progressListener = listener;
        return () => {};
      },
      modelGetActiveDownloads() {
        return ++snapshotCalls === 1 ? Promise.resolve([]) : recoverySnapshot.promise;
      },
      modelDownload: () => duplicateResponse.promise,
    });
    const { useModelDownload } = await renderer.vite.ssrLoadModule("/hooks/useModelDownload.ts");
    let download;
    function Harness() {
      download = useModelDownload({
        modelType: "llm",
        onDownloadComplete() {
          refreshes += 1;
        },
      });
      return null;
    }
    await renderer.render(Harness);
    let request;
    await React.act(async () => {
      request = download.downloadModel("qwen3.5-4b-q4_k_m", () => {
        selections += 1;
      });
    });
    await React.act(async () =>
      duplicateResponse.resolve({ success: false, code: "DOWNLOAD_IN_PROGRESS" })
    );
    assert.equal(snapshotCalls, 2);
    await React.act(async () => {
      progressListener(
        null,
        outcome === "complete"
          ? { modelId: "qwen3.5-4b-q4_k_m", type: "complete", progress: 100, sequence: 2 }
          : {
              modelId: "qwen3.5-4b-q4_k_m",
              type: "error",
              error: outcome === "cancel" ? "Download cancelled by user" : "ENOTFOUND",
              code: outcome === "cancel" ? "DOWNLOAD_CANCELLED" : "ENOTFOUND",
              sequence: 2,
            }
      );
    });
    await React.act(async () => {
      recoverySnapshot.resolve([]);
      await request;
    });
    assert.equal(download.isDownloading, false);
    assert.equal(
      download.downloadError,
      outcome === "error" ? "hooks.modelDownload.errors.notFound" : null
    );
    assert.equal(refreshes, 1);
    assert.equal(selections, 0, "a refused request must not take over model selection");
  });
}

for (const modelType of ["whisper", "parakeet", "llm"]) {
  test(`${modelType} duplicate recovery ${modelType === "llm" ? "keeps exact model ownership" : "restores the active family model"}`, async (t) => {
    let snapshotCalls = 0;
    const subscribe = () => () => {};
    const refuseDownload = async () => ({ success: false, code: "DOWNLOAD_IN_PROGRESS" });
    const active = {
      modelType,
      modelId: "active-model",
      phase: "downloading",
      progress: 42,
      downloadedBytes: 420,
      totalBytes: 1000,
      sequence: 2,
    };
    const renderer = await createDownloadRenderer(t, {
      onWhisperDownloadProgress: subscribe,
      onParakeetDownloadProgress: subscribe,
      onModelDownloadProgress: subscribe,
      modelGetActiveDownloads: async () => (++snapshotCalls === 1 ? [] : [active]),
      downloadWhisperModel: refuseDownload,
      downloadParakeetModel: refuseDownload,
      modelDownload: refuseDownload,
    });
    const { useModelDownload } = await renderer.vite.ssrLoadModule("/hooks/useModelDownload.ts");
    let download;
    function Harness() {
      download = useModelDownload({ modelType });
      return null;
    }
    await renderer.render(Harness);
    const requestedId =
      modelType === "llm"
        ? "qwen3.5-4b-q4_k_m"
        : modelType === "parakeet"
          ? "parakeet-tdt-0.6b-v3"
          : "base";
    await React.act(async () => download.downloadModel(requestedId));
    assert.equal(download.isDownloadingModel(requestedId), false);
    assert.equal(download.downloadingModel, modelType === "llm" ? null : "active-model");
    if (modelType !== "llm") assert.equal(download.downloadProgress.percentage, 42);
  });
}

// Records every toast the hook raises, so a test can prove none was shown.
const RECORDING_DIALOGS = {
  "/components/ui/useToast": `
    const context = { toast: (options) => globalThis.__modelDownloadToasts.push(options) };
    export function useToast() { return context; }
  `,
};

for (const modelType of ["whisper", "parakeet"]) {
  test(`a resolved ${modelType} delete failure keeps the inventory intact`, async (t) => {
    const toasts = [];
    globalThis.__modelDownloadToasts = toasts;
    t.after(() => delete globalThis.__modelDownloadToasts);
    const failure = async () => ({ success: false, error: "locked" });
    const renderer = await createDownloadRenderer(t, {
      onWhisperDownloadProgress: () => () => {},
      onParakeetDownloadProgress: () => () => {},
      deleteWhisperModel: failure,
      deleteParakeetModel: failure,
    });
    const events = [];
    globalThis.window.dispatchEvent = (event) => events.push(event.type);
    const { useModelDownload } = await renderer.vite.ssrLoadModule("/hooks/useModelDownload.ts");
    let hook;
    function Harness() {
      hook = useModelDownload({ modelType });
      return null;
    }
    await renderer.render(Harness);
    let completed = false;
    await React.act(async () =>
      hook.deleteModel("model", () => {
        completed = true;
      })
    );
    assert.equal(completed, false);
    assert.deepEqual(events, []);
    assert.deepEqual(
      toasts.map((toast) => toast.title),
      ["hooks.modelDownload.deleteFailed.title"]
    );
  });
}

async function renderParakeetDownload(t, electronAPI, options = {}) {
  const toasts = [];
  globalThis.__modelDownloadToasts = toasts;
  t.after(() => {
    delete globalThis.__modelDownloadToasts;
  });
  const renderer = await createDownloadRenderer(
    t,
    {
      onParakeetDownloadProgress: () => () => {},
      modelGetActiveDownloads: async () => [],
      ...electronAPI,
    },
    RECORDING_DIALOGS
  );
  const { useModelDownload } = await renderer.vite.ssrLoadModule("/hooks/useModelDownload.ts");
  const hook = {};
  function Harness() {
    hook.current = useModelDownload({ modelType: "parakeet", ...options });
    return null;
  }
  await renderer.render(Harness);
  const download = async (modelId) => {
    let result;
    await React.act(async () => {
      result = await hook.current.downloadModel(modelId);
    });
    return result;
  };
  return { toasts, hook, download };
}

test("showErrorDialog false records the error without a dialog and resolves false", async (t) => {
  const responses = [{ success: false, code: "ENOTFOUND", error: "ENOTFOUND" }, { success: true }];
  let progressListener;
  const { toasts, hook, download } = await renderParakeetDownload(
    t,
    {
      downloadParakeetModel: async () => responses.shift(),
      onParakeetDownloadProgress(listener) {
        progressListener = listener;
        return () => {};
      },
    },
    { showErrorDialog: false }
  );

  assert.equal(await download("model-a"), false);
  assert.deepEqual(hook.current.downloadErrors, {
    "model-a": "hooks.modelDownload.errors.notFound",
  });
  assert.equal(toasts.length, 0);

  assert.equal(await download("model-a"), true, "a success resolves true");
  assert.deepEqual(hook.current.downloadErrors, {});

  // A failure reported for a transfer this hook did not start stays silent too.
  await React.act(async () => {
    progressListener(null, {
      model: "model-b",
      type: "error",
      error: "ENOTFOUND",
      code: "ENOTFOUND",
      sequence: 3,
    });
  });
  assert.equal(hook.current.downloadErrors["model-b"], "hooks.modelDownload.errors.notFound");
  assert.equal(toasts.length, 0);
});

test("downloadModel resolves false when the request throws or is cancelled", async (t) => {
  const responses = [
    () => Promise.reject(new Error("socket hang up")),
    async () => ({ success: false, code: "DOWNLOAD_CANCELLED", error: "Download cancelled" }),
  ];
  const { toasts, hook, download } = await renderParakeetDownload(
    t,
    { downloadParakeetModel: () => responses.shift()() },
    { showErrorDialog: false }
  );
  assert.equal(await download("model-a"), false);
  assert.match(hook.current.downloadErrors["model-a"], /hooks\.modelDownload\.errors\./);
  assert.equal(await download("model-a"), false);
  assert.equal(toasts.length, 0);
});

test("the error toast still shows by default", async (t) => {
  const { toasts, download } = await renderParakeetDownload(t, {
    downloadParakeetModel: async () => ({ success: false, code: "ENOTFOUND", error: "ENOTFOUND" }),
  });
  assert.equal(await download("model-a"), false);
  assert.deepEqual(toasts, [
    {
      title: "hooks.modelDownload.downloadFailed.title",
      description: "hooks.modelDownload.errors.notFound",
      variant: "destructive",
    },
  ]);
});

const ACTIVE_OTHER = {
  modelType: "parakeet",
  modelId: "model-b",
  phase: "downloading",
  progress: 30,
  downloadedBytes: 0,
  totalBytes: 0,
  sequence: 1,
};

test("showErrorDialog false: refused for another transfer, no toast", async (t) => {
  const { toasts, download } = await renderParakeetDownload(
    t,
    { modelGetActiveDownloads: async () => [ACTIVE_OTHER] },
    { showErrorDialog: false }
  );
  // Another parakeet transfer is running, so this hook refuses before asking main.
  assert.equal(await download("model-a"), false);
  assert.equal(toasts.length, 0);
});

test("showErrorDialog false: main reports a transfer in progress, no toast", async (t) => {
  const { toasts, download } = await renderParakeetDownload(
    t,
    { downloadParakeetModel: async () => ({ success: false, code: "DOWNLOAD_IN_PROGRESS" }) },
    { showErrorDialog: false }
  );
  assert.equal(await download("model-a"), false);
  assert.equal(toasts.length, 0);
});

test("the in-progress toast still shows by default", async (t) => {
  const { toasts, download } = await renderParakeetDownload(t, {
    modelGetActiveDownloads: async () => [ACTIVE_OTHER],
  });
  assert.equal(await download("model-a"), false);
  assert.deepEqual(
    toasts.map((toast) => toast.title),
    ["hooks.modelDownload.downloadInProgress.title"]
  );
});

for (const [label, api, run, expected] of [
  [
    "a refusal main returns",
    { downloadWhisperModel: async () => ({ success: false, code: "PARAKEET_UNSUPPORTED_OS" }) },
    (download) => download.downloadModel("base"),
    "hooks.modelDownload.downloadFailed.title",
  ],
  [
    "a failed delete",
    {
      deleteWhisperModel: async () => {
        throw new Error("locked");
      },
    },
    (download) => download.deleteModel("base", () => {}),
    "hooks.modelDownload.deleteFailed.title",
  ],
]) {
  test(`${label} tells the member`, async (t) => {
    globalThis.__modelDownloadToasts = [];
    t.after(() => delete globalThis.__modelDownloadToasts);
    const subscribe = () => () => {};
    const renderer = await createDownloadRenderer(t, {
      onWhisperDownloadProgress: subscribe,
      onParakeetDownloadProgress: subscribe,
      onModelDownloadProgress: subscribe,
      modelGetActiveDownloads: async () => [],
      ...api,
    });
    const { useModelDownload } = await renderer.vite.ssrLoadModule("/hooks/useModelDownload.ts");
    let download;
    function Harness() {
      download = useModelDownload({ modelType: "whisper" });
      return null;
    }
    await renderer.render(Harness);

    await React.act(async () => run(download));

    assert.ok(
      globalThis.__modelDownloadToasts.some((toast) => toast.title === expected),
      JSON.stringify(globalThis.__modelDownloadToasts)
    );
  });
}
