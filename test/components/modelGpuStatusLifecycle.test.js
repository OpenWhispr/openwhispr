const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

async function setup(t) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__gpuActions;
    delete globalThis.__gpuProvider;
  });
  const counts = {
    llama: 0,
    vulkan: 0,
    whisper: 0,
    inventory: 0,
    hydration: 0,
    progress: 0,
    disposed: 0,
  };
  const listeners = new Map();
  const api = {
    getPlatform: () => "linux",
    llamaServerStatus: async () => {
      counts.llama++;
      return { running: true, gpuAccelerated: false };
    },
    getLlamaVulkanStatus: async () => {
      counts.vulkan++;
      return { downloaded: true };
    },
    detectVulkanGpu: async () => ({ available: true }),
    whisperServerStatus: async () => {
      counts.whisper++;
      return { gpuAccelerated: false };
    },
    getCudaWhisperStatus: async () => ({
      downloaded: true,
      gpuInfo: { hasNvidiaGpu: true, cudaSupported: true },
    }),
    getVulkanWhisperStatus: async () => ({ downloaded: false, vulkan: { available: true } }),
    listWhisperModels: async () => {
      counts.inventory++;
      return { success: true, models: [{ model: "base", downloaded: true }] };
    },
    listParakeetModels: async () => ({ success: true, models: [] }),
    modelGetActiveDownloads: async () => {
      counts.hydration++;
      return [];
    },
    checkParakeetInstallation: async () => ({ supported: true }),
    whisperGpuRetry: async () => ({ success: true, willRestart: true }),
    llamaGpuReset: async () => ({ success: true }),
    deleteLlamaVulkanBinary: async () => ({ success: true }),
  };
  for (const name of [
    "onLlamaVulkanDownloadProgress",
    "onWhisperDownloadProgress",
    "onParakeetDownloadProgress",
    "onCudaFallbackNotification",
    "onGpuFallbackNotification",
    "onCudaDownloadProgress",
    "onVulkanWhisperDownloadProgress",
  ]) {
    listeners.set(name, new Set());
    api[name] = (callback) => {
      counts.progress++;
      listeners.get(name).add(callback);
      return () => {
        counts.disposed++;
        listeners.get(name).delete(callback);
      };
    };
  }
  const events = new EventTarget();
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    },
  });
  const container = installHostDom(t);
  globalThis.__gpuActions = {};
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-gpu-status-",
    noExternal: ["react-i18next"],
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": `const t = (key, options) => ["gpu.readyBackend", "gpu.activeBackend"].includes(key) ? key + " " + options.backend : key; export const useTranslation = () => ({t});`,
      "/ui/button": `import React from "react"; export function Button({children, onClick}) { globalThis.__gpuActions[children] = onClick; return React.createElement("button", {onClick}, children); }`,
      "/ui/ProviderTabs": `export function ProviderTabs({providers, onSelect}) { if (providers.some(p => p.id === "whisper")) globalThis.__gpuProvider = onSelect; return null; }`,
      "/ui/ModelCardList": `export default function ModelCardList() { return null; }`,
      "/LocalModelPicker": `export default function LocalModelPicker() { return null; }`,
      "/ui/dialog": `export const ConfirmDialog = () => null;`,
      "/hooks/useDialogs": `const noop = () => {}; const dialogs = {confirmDialog: {open: false}, showConfirmDialog: noop, hideConfirmDialog: noop}; export const useDialogs = () => dialogs;`,
      "/ui/useToast": `const value = {toast() {}}; export const useToast = () => value;`,
      "/hooks/usePolicy": `const policy = {status: "unmanaged", policy: null}; export const usePolicySnapshot = () => policy; export const useAssemblyAiDictationCleanup = () => false; export const useGeminiSmartModeAllowed = () => true; export const useByokTranscriptionModelAllowed = () => () => true;`,
      "/i18n": `export const normalizeUiLanguage = value => value || "en"; export default {language: "en", changeLanguage: async () => {}};`,
      "/stores/settingsStore": `export * from "/stores/settingsStore.ts";`,
    },
  });
  const intervals = new Map();
  let nextTimer = 0;
  t.mock.method(globalThis, "setInterval", (callback, delay) => {
    const id = ++nextTimer;
    intervals.set(id, { callback, delay });
    return id;
  });
  t.mock.method(globalThis, "clearInterval", (id) => {
    intervals.delete(id);
  });
  const { PanelVisibleProvider } = await vite.ssrLoadModule("/components/ui/usePanelVisible.ts");
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { default: Selector } = await vite.ssrLoadModule("/components/ReasoningModelSelector.tsx");
  const render = async (element) => {
    root ??= createRoot(container);
    await React.act(async () => root.render(element));
  };
  const close = async () => {
    if (!root) return;
    await React.act(async () => root.unmount());
    root = null;
  };
  const tick = (delay) =>
    React.act(async () => {
      for (const timer of [...intervals.values()]) {
        if (timer.delay === delay) await timer.callback();
      }
    });
  const emit = (name, data) =>
    React.act(async () => {
      for (const listener of listeners.get(name)) {
        if (name === "onWhisperDownloadProgress" || name === "onParakeetDownloadProgress")
          listener({}, data);
        else listener(data);
      }
    });
  const props = {
    mode: "local",
    selectedLocalProvider: "whisper",
    selectedLocalModel: "base",
    selectedCloudProvider: "openai",
    selectedCloudModel: "whisper-1",
    useLocalWhisper: true,
    onLocalModelSelect() {},
    onCloudProviderSelect() {},
    onCloudModelSelect() {},
    onModeChange() {},
  };
  const llmProps = {
    mode: "local",
    reasoningModel: "",
    setReasoningModel() {},
    localReasoningProvider: "qwen",
    setLocalReasoningProvider() {},
    cloudReasoningBaseUrl: "",
    setCloudReasoningBaseUrl() {},
  };
  const renderLlm = (visible) =>
    render(
      React.createElement(
        PanelVisibleProvider,
        { value: visible },
        React.createElement(Selector, { ...llmProps, scope: "dictationCleanup" })
      )
    );
  const renderSpeech = (visible, child = React.createElement(Picker, props)) =>
    render(React.createElement(PanelVisibleProvider, { value: visible }, child));
  return {
    counts,
    renderLlm,
    renderSpeech,
    api,
    listeners,
    container,
    PanelVisibleProvider,
    Picker,
    Selector,
    props,
    llmProps,
    tick,
    render,
    close,
    emit,
    intervals,
  };
}

test("usePanelVisible pauses routine 5s GPU and Whisper polling when hidden and resumes on reveal", async (t) => {
  for (const flavor of ["llm", "speech"]) {
    const h = await setup(t);
    const isLlm = flavor === "llm";
    const polls = () => (isLlm ? h.counts.llama : h.counts.whisper);
    const renderTabs = (activeIndex) =>
      h.render(
        React.createElement(
          React.Fragment,
          null,
          [0, 1, 2].map((index) =>
            React.createElement(
              h.PanelVisibleProvider,
              { key: index, value: activeIndex === index },
              isLlm
                ? React.createElement(h.Selector, {
                    ...h.llmProps,
                    scope: ["dictationCleanup", "dictationAgent", "noteFormatting"][index],
                  })
                : React.createElement(h.Picker, {
                    ...h.props,
                    transcriptionContext: ["dictation", "meeting", "upload"][index],
                  })
            )
          )
        )
      );

    await renderTabs(0);
    assert.equal(polls(), 1, `${flavor}: only the visible tab polls initially`);
    const registrations = h.counts.progress;
    await renderTabs(1);
    await renderTabs(2);
    const before = polls();
    await h.tick(5000);
    assert.equal(polls() - before, 1, `${flavor}: only the visible retained tab polls`);
    if (isLlm) assert.equal(h.counts.vulkan, h.counts.llama);

    await renderTabs(-1);
    await h.tick(5000);
    assert.equal(polls(), before + 1, `${flavor}: hidden panels stop 5s polling`);

    await renderTabs(2);
    assert.equal(polls(), before + 2, `${flavor}: reveal refreshes immediately`);
    assert.equal(
      h.counts.progress,
      registrations,
      `${flavor}: visibility does not replace progress/fallback listeners`
    );

    await h.close();
    const closed = polls();
    await h.tick(5000);
    assert.equal(polls(), closed);
    assert.equal(h.counts.progress, h.counts.disposed);
  }
});

test("routine replies are ignored after hide, supersession, rejection, provider/mode change and close", async (t) => {
  const h = await setup(t);
  const pending = [];
  h.api.llamaServerStatus = () => {
    h.counts.llama++;
    const reply = deferred();
    pending.push(reply);
    return reply.promise;
  };
  await h.renderLlm(true);
  await h.tick(5000);
  await React.act(async () =>
    pending[1].resolve({ running: true, gpuAccelerated: true, backend: "vulkan" })
  );
  assert.match(h.container.textContent, /gpu.active/);
  await React.act(async () => pending[0].resolve({ running: true, gpuAccelerated: false }));
  assert.match(
    h.container.textContent,
    /gpu.active/,
    "older poll cannot replace current GPU status"
  );
  await h.tick(5000);
  await React.act(async () => pending[2].reject(new Error("status unavailable")));
  assert.match(h.container.textContent, /gpu.active/, "failed reads retain valid status");
  await h.tick(5000);
  await h.renderLlm(false);
  await React.act(async () => pending[3].resolve({ gpuAccelerated: false }));
  assert.match(h.container.textContent, /gpu.active/, "hidden owner ignores its obsolete reply");
  await h.renderLlm(true);
  assert.equal(pending.length, 5, "revisit fetches immediately");

  // Whisper picker: provider/mode changes fence obsolete replies and keep progress listeners.
  const replies = [];
  h.api.whisperServerStatus = () => {
    h.counts.whisper++;
    const reply = deferred();
    replies.push(reply);
    return reply.promise;
  };
  await h.render(React.createElement(h.Picker, h.props));
  const registrations = h.counts.progress;
  await React.act(async () => globalThis.__gpuProvider("nvidia"));
  await h.tick(5000);
  assert.equal(replies.length, 1, "another provider does not poll Whisper");
  await React.act(async () => globalThis.__gpuProvider("whisper"));
  assert.equal(replies.length, 2, "returning to Whisper starts a fresh unresolved read");
  await React.act(async () => replies[0].resolve({ gpuAccelerated: true }));
  assert.doesNotMatch(
    h.container.textContent,
    /gpu.active/,
    "obsolete reply cannot activate the current GPU badge"
  );
  await React.act(async () => replies[1].resolve({ gpuAccelerated: true }));
  assert.match(h.container.textContent, /gpu.active/, "current reply activates the same badge");
  assert.equal(
    h.counts.progress,
    registrations,
    "provider/mode changes keep the progress listeners"
  );
  await h.render(React.createElement(h.Picker, { ...h.props, mode: "cloud" }));
  await h.tick(5000);
  assert.equal(h.counts.whisper, 2);

  await h.close();
  await React.act(async () => pending[4].resolve({ gpuAccelerated: false }));
  assert.equal(h.intervals.size, 0);
});

test("removing the active Whisper GPU pack reveals the other installed pack", async (t) => {
  const h = await setup(t);
  for (const deleteRepliesFirst of [true, false]) {
    const cudaGpu = { hasNvidiaGpu: true, cudaSupported: true };
    const installedCuda = { downloaded: true, inUse: true, gpuInfo: cudaGpu };
    const staleRead = deferred();
    const refreshed = deferred();
    const deletion = deferred();
    let deleted = false;
    let notifyPackChange;
    h.api.onWhisperGpuStatusChanged = (callback) => {
      notifyPackChange = callback;
      return () => {};
    };
    h.api.getCudaWhisperStatus = async () => installedCuda;
    h.api.getVulkanWhisperStatus = async () => ({
      downloaded: true,
      inUse: deleted,
      vulkan: { available: true },
    });
    h.api.deleteCudaWhisperBinary = () => {
      deleted = true;
      h.api.getCudaWhisperStatus = () => refreshed.promise;
      notifyPackChange();
      return deletion.promise;
    };
    h.api.whisperServerStatus = async () => ({ gpuAccelerated: deleted && !deleteRepliesFirst });
    const picker = React.createElement(h.Picker, {
      ...h.props,
      key: String(deleteRepliesFirst),
    });
    await h.renderSpeech(true, picker);
    assert.match(h.container.textContent, /gpu.readyBackend CUDA/);

    h.api.getCudaWhisperStatus = () => staleRead.promise;
    void notifyPackChange();
    let removal;
    await React.act(async () => {
      removal = globalThis.__gpuActions["gpu.remove"]();
    });
    if (deleteRepliesFirst) await React.act(async () => deletion.resolve({ success: true }));
    await React.act(async () =>
      refreshed.resolve({ downloaded: false, inUse: false, gpuInfo: cudaGpu })
    );
    const expected = deleteRepliesFirst ? /gpu.readyBackend Vulkan/ : /gpu.activeBackend Vulkan/;
    assert.match(h.container.textContent, expected);
    await React.act(async () => {
      staleRead.resolve(installedCuda);
      if (!deleteRepliesFirst) deletion.resolve({ success: true });
      await removal;
    });
    assert.match(h.container.textContent, expected);
  }
  await h.close();
});

test("Whisper hidden activation, progress, completion and fallback remain live", async (t) => {
  const h = await setup(t);
  const polls = [];
  h.api.whisperServerStatus = () => {
    h.counts.whisper++;
    const reply = deferred();
    polls.push(reply);
    return reply.promise;
  };
  const retry = deferred();
  h.api.whisperGpuRetry = () => retry.promise;
  let picker = React.createElement(h.Picker, h.props);
  const render = (visible) => h.renderSpeech(visible, picker);
  await render(true);
  h.api.getCudaWhisperStatus = async () => ({
    downloaded: true,
    gpuFailed: true,
    gpuFailReason: "synthetic GPU failure",
    gpuInfo: { hasNvidiaGpu: true, cudaSupported: true },
  });
  await h.emit("onCudaFallbackNotification", {});
  await React.act(async () => polls[0].resolve({ gpuAccelerated: true }));
  assert.match(h.container.textContent, /gpu.activationFailed/, "fallback beats pre-event poll");
  assert.match(h.container.textContent, /synthetic GPU failure/);
  let action;
  await React.act(async () => {
    action = globalThis.__gpuActions["gpu.retryActivation"]();
  });
  await render(false);
  await React.act(async () => retry.resolve({ success: true, willRestart: true }));
  await action;
  assert.match(h.container.textContent, /gpu.activating/);
  const before = h.counts.whisper;
  await h.tick(1000);
  assert.equal(h.counts.whisper, before + 1, "activation still polls the hidden picker");
  await h.emit("onGpuFallbackNotification", {});
  await React.act(async () => polls.at(-1).resolve({ gpuAccelerated: true }));
  assert.match(h.container.textContent, /gpu.activationFailed/);
  const afterFallback = h.counts.whisper;
  await h.tick(1000);
  await h.tick(5000);
  assert.equal(h.counts.whisper, afterFallback, "settled hidden owner has no routine timer");

  // Resumed GPU pack download with no pending renderer action.
  h.api.getCudaWhisperStatus = async () => ({
    downloaded: false,
    downloading: true,
    needsUpdate: true,
    gpuInfo: { hasNvidiaGpu: false, cudaSupported: false },
  });
  picker = React.createElement(h.Picker, { ...h.props, key: "resumed" });
  await render(true);
  await render(false);
  await h.emit("onCudaDownloadProgress", { percentage: 73, downloadedBytes: 73, totalBytes: 100 });
  assert.match(h.container.textContent, /73/);
  const resumed = [];
  h.api.getCudaWhisperStatus = () => {
    const reply = deferred();
    resumed.push(reply);
    return reply.promise;
  };
  const resumePoll = [...h.intervals.values()].find((timer) => timer.delay === 1000).callback;
  let firstPoll, latestPoll;
  await React.act(async () => {
    firstPoll = resumePoll();
    latestPoll = resumePoll();
  });
  await React.act(async () => resumed[1].resolve(undefined));
  await latestPoll;
  assert.match(h.container.textContent, /73/, "unavailable status cannot finish the download");
  await React.act(async () => resumed[0].resolve({ downloaded: true, downloading: false }));
  await firstPoll;
  assert.match(h.container.textContent, /73/, "obsolete pack reply cannot finish the download");
  h.api.getCudaWhisperStatus = async () => ({
    downloaded: true,
    downloading: false,
    needsUpdate: false,
    gpuFailed: true,
  });
  await h.tick(1000);
  assert.match(
    h.container.textContent,
    /gpu.activationFailed/,
    "current hidden completion settles"
  );
  assert.doesNotMatch(h.container.textContent, /gpu.redownloadNeeded/);
  assert.equal(h.intervals.size, 0, "resumed completion stops polling once hidden and settled");

  // LLM pack completion while hidden, plus stale-reply fence.
  const packs = [];
  h.api.getLlamaVulkanStatus = () => {
    h.counts.vulkan++;
    const reply = deferred();
    packs.push(reply);
    return reply.promise;
  };
  const packDownload = deferred();
  h.api.downloadLlamaVulkanBinary = () => packDownload.promise;
  await h.renderLlm(true);
  await React.act(async () => packs[0].resolve({ downloaded: false }));
  await h.tick(5000);
  let packAction;
  await React.act(async () => {
    packAction = globalThis.__gpuActions["gpu.enableButton"]();
  });
  await h.renderLlm(false);
  await h.emit("onLlamaVulkanDownloadProgress", { percentage: 61 });
  assert.match(h.container.textContent, /61/);
  await React.act(async () => packDownload.resolve({ success: true }));
  await packAction;
  assert.match(
    h.container.textContent,
    /gpu.ready/,
    "pack completion retains existing ready semantics"
  );
  await React.act(async () => packs[1].resolve({ downloaded: false }));
  assert.match(h.container.textContent, /gpu.ready/, "old pack metadata cannot undo completion");
});

test("completed LLM pack download still resets native state after Settings close", async (t) => {
  const h = await setup(t);
  h.api.getLlamaVulkanStatus = async () => ({ downloaded: false });
  const download = deferred();
  h.api.downloadLlamaVulkanBinary = () => download.promise;
  let resets = 0;
  h.api.llamaGpuReset = async () => {
    resets++;
    return { success: true };
  };
  await h.render(React.createElement(h.Selector, h.llmProps));
  let action;
  await React.act(async () => {
    action = globalThis.__gpuActions["gpu.enableButton"]();
  });
  await h.close();
  await React.act(async () => download.resolve({ success: true }));
  await action;
  assert.equal(resets, 1);
  assert.equal(h.intervals.size, 0);
});

test("non-Settings callers poll independently and StrictMode cleans obsolete reads", async (t) => {
  const h = await setup(t);
  const pending = [];
  h.api.llamaServerStatus = () => {
    h.counts.llama++;
    const reply = deferred();
    pending.push(reply);
    return reply.promise;
  };
  await h.render(
    React.createElement(
      React.StrictMode,
      null,
      React.createElement(h.Selector, h.llmProps),
      React.createElement(h.Picker, h.props)
    )
  );
  assert.equal(pending.length, 2);
  assert.equal(h.intervals.size, 2, "one timer per current non-Settings status reader");
  await React.act(async () => pending[1].resolve({ gpuAccelerated: true, backend: "vulkan" }));
  await React.act(async () => pending[0].resolve({ gpuAccelerated: false }));
  assert.match(h.container.textContent, /gpu.active/);
  const before = [h.counts.llama, h.counts.whisper];
  await h.tick(5000);
  assert.deepEqual(
    [h.counts.llama, h.counts.whisper],
    before.map((count) => count + 1)
  );
  await h.close();
  await React.act(async () => pending.at(-1).resolve({ gpuAccelerated: false }));
  assert.equal(h.intervals.size, 0);
});

test("#3822: LLM GPU badge shows Windows block warning when Vulkan falls back to CPU with 0xC0E90002", async (t) => {
  const h = await setup(t);
  h.api.getPlatform = () => "win32";
  h.api.getLlamaVulkanStatus = async () => ({ downloaded: true });
  h.api.llamaServerStatus = async () => ({
    running: true,
    backend: "cpu",
    gpuAccelerated: false,
    gpuFailed: true,
    gpuFailReason: "exit code 0xC0E90002",
  });

  await h.render(React.createElement(h.Selector, h.llmProps));
  assert.match(h.container.textContent, /gpu\.activationFailed/);
  assert.match(h.container.textContent, /gpu\.reasoningActivationFailedDescription/);
  assert.match(h.container.textContent, /exit code 0xC0E90002/);
  assert.match(h.container.textContent, /gpu\.blockedByWindows/);
  assert.doesNotMatch(h.container.textContent, /gpu\.ready/);
});

test("#3822: LLM GPU badge shows failure reason without Windows block hint on non-Windows", async (t) => {
  const h = await setup(t);
  h.api.getPlatform = () => "linux";
  h.api.getLlamaVulkanStatus = async () => ({ downloaded: true });
  h.api.llamaServerStatus = async () => ({
    running: true,
    backend: "cpu",
    gpuAccelerated: false,
    gpuFailed: true,
    gpuFailReason: "exit code 0xC0E90002",
  });

  await h.render(React.createElement(h.Selector, h.llmProps));
  assert.match(h.container.textContent, /gpu\.activationFailed/);
  assert.match(h.container.textContent, /exit code 0xC0E90002/);
  assert.doesNotMatch(h.container.textContent, /gpu\.blockedByWindows/);
  assert.doesNotMatch(h.container.textContent, /gpu\.ready/);
});

test("#3822: Retry shows activating during stopServer, stays activating while restarting, settles on failure, and surfaces reset errors", async (t) => {
  const h = await setup(t);
  h.api.getPlatform = () => "win32";
  h.api.getLlamaVulkanStatus = async () => ({ downloaded: true });
  let statusReply = {
    running: true,
    backend: "cpu",
    gpuAccelerated: false,
    gpuFailed: true,
    gpuFailReason: "exit code 0xC0E90002",
  };
  h.api.llamaServerStatus = async () => statusReply;
  const reset = deferred();
  h.api.llamaGpuReset = () => reset.promise;

  await h.render(React.createElement(h.Selector, h.llmProps));
  assert.match(h.container.textContent, /gpu\.activationFailed/);

  let retryPromise;
  await React.act(async () => {
    retryPromise = globalThis.__gpuActions["gpu.retryActivation"]();
  });
  // While llamaGpuReset() is still awaiting stopServer(), UI shows activating (never flashing ready)
  assert.match(h.container.textContent, /gpu\.activating/);
  assert.doesNotMatch(h.container.textContent, /gpu\.ready/);

  statusReply = {
    running: false,
    backend: null,
    gpuAccelerated: false,
    gpuFailed: false,
    gpuFailReason: null,
  };
  await React.act(async () => {
    reset.resolve({ success: true, willRestart: true });
    await retryPromise;
  });
  assert.match(
    h.container.textContent,
    /gpu\.activating/,
    "Retry stays activating even though vulkanStatus.downloaded is already true"
  );
  assert.doesNotMatch(h.container.textContent, /gpu\.ready/);

  // Restart hits Code Integrity again: 1s activation poll settles back to the warning
  statusReply = {
    running: true,
    backend: "cpu",
    gpuAccelerated: false,
    gpuFailed: true,
    gpuFailReason: "exit code 0xC0E90002",
  };
  await h.tick(1000);
  assert.match(h.container.textContent, /gpu\.activationFailed/);
  assert.match(h.container.textContent, /gpu\.blockedByWindows/);
  assert.doesNotMatch(h.container.textContent, /gpu\.activating/);

  // A failed llamaGpuReset surfaces the error instead of landing silently in ready
  h.api.llamaGpuReset = async () => ({ success: false, error: "reset failed" });
  await React.act(async () => {
    await globalThis.__gpuActions["gpu.retryActivation"]();
  });
  assert.match(h.container.textContent, /reset failed/);
  assert.doesNotMatch(h.container.textContent, /gpu\.ready/);
});

test("#3822: locked Remove keeps folder path across polls and needsUpdate prompts re-download even when banner dismissed", async (t) => {
  const h = await setup(t);
  h.api.getPlatform = () => "win32";
  globalThis.localStorage.setItem("llamaVulkanBannerDismissed", "true");
  let vulkanReply = { downloaded: true, needsUpdate: false };
  h.api.getLlamaVulkanStatus = async () => vulkanReply;
  h.api.llamaServerStatus = async () => ({
    running: true,
    backend: "cpu",
    gpuAccelerated: false,
    gpuFailed: true,
    gpuFailReason: "exit code 0xC0E90002",
  });
  const lockedDir = "C:\\Users\\test\\AppData\\Roaming\\open-whispr\\bin\\llama-vulkan";
  h.api.deleteLlamaVulkanBinary = async () => {
    vulkanReply = { downloaded: false, needsUpdate: false };
    return {
      success: false,
      deletedCount: 0,
      error: "EBUSY",
      path: lockedDir,
    };
  };

  await h.render(React.createElement(h.Selector, h.llmProps));
  await React.act(async () => {
    await globalThis.__gpuActions["gpu.remove"]();
  });
  assert.match(h.container.textContent, /gpu\.removeFailed/);
  assert.ok(h.container.textContent.includes(lockedDir));

  // Subsequent 5s poll seeing LLAMA_VULKAN_ENABLED=false keeps the manual-delete folder visible
  await h.tick(5000);
  assert.match(h.container.textContent, /gpu\.removeFailed/);
  assert.ok(h.container.textContent.includes(lockedDir));

  // Pre-signed pack missing MSVC runtime shows Re-download card even when dismissed
  vulkanReply = { downloaded: false, needsUpdate: true };
  await h.tick(5000);
  assert.match(h.container.textContent, /gpu\.redownloadNeeded/);
  assert.match(h.container.textContent, /gpu\.redownloadButton/);
});
