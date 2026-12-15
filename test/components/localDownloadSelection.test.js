const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

test("download selection leases reject reconfiguration, track H2/H6 scope toggles, and retain hidden/closed scoped completion", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__downloadSelection;
  });
  const events = new EventTarget();
  const pending = [];
  installBrowserGlobals(t, {
    window: {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      electronAPI: {
        modelGetAll: async () => [],
        modelGetActiveDownloads: async () => [],
        onModelDownloadProgress: () => () => {},
        modelDownload: (id) => new Promise((resolve) => pending.push({ id, resolve })),
      },
    },
  });
  const container = installHostDom(t);
  const state = (globalThis.__downloadSelection = { actions: null, selections: [] });
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = key => key; export const useTranslation = () => ({t});`,
      "/i18n": `export const normalizeUiLanguage = value => value || "en"; export default {language: "en", changeLanguage: async () => {}};`,
      "/ui/ModelCardList": `export default function Cards(props) {globalThis.__downloadSelection.actions = props; return null;}`,
      "/ui/ProviderTabs": `export const ProviderTabs = () => null;`,
      "/utils/providerIcons": `export const getProviderIcon = () => ""; export const isMonochromeProvider = () => false;`,
      "/ui/DownloadProgressBar": `export const DownloadProgressBar = () => null;`,
      "/ui/dialog": `export const ConfirmDialog = () => null;`,
      "/hooks/useDialogs": `const showAlertDialog = () => {}; export const useDialogs = () => ({confirmDialog: {}, showAlertDialog, showConfirmDialog() {}, hideConfirmDialog() {}});`,
      "/ui/useToast": `const toast = () => {}; export const useToast = () => ({toast});`,
      "/utils/logger": `export default {warn() {}, debug() {}, error() {}, info() {}};`,
    },
  });
  const { default: Picker } = await vite.ssrLoadModule("/components/LocalModelPicker.tsx");
  const { useSettingsStore: store, setResolvedLLMConfig } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  const { usePolicyStore: policy } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { useEnterpriseIdentityStore: identity } = await vite.ssrLoadModule(
    "/stores/enterpriseIdentityStore.ts"
  );
  const providers = [
    {
      id: "qwen",
      name: "Qwen",
      models: [{ id: "qwen3.5-9b-q4_k_m", name: "Fake model", size: "1MB" }],
    },
  ];
  root = createRoot(container);
  const render = (props = {}) =>
    React.act(async () =>
      root.render(
        React.createElement(
          "div",
          { hidden: props.hidden },
          React.createElement(Picker, {
            providers,
            selectedModel: "",
            selectedProvider: "qwen",
            onProviderSelect() {},
            onModelSelect: (id) => state.selections.push(id),
            modelType: "llm",
            selectionScope: "dictationCleanup",
            ...props,
          })
        )
      )
    );
  const reset = async () => {
    if (root) await React.act(async () => root.unmount());
    root = createRoot(container);
    state.selections.length = 0;
    store.setState({
      cleanupMode: "local",
      cleanupProvider: "qwen",
      cleanupModel: "",
      useCleanupModel: true,
      useDictationTranslation: true,
      translationMode: "local",
      translationProvider: "qwen",
      translationModel: "",
      enterpriseSetupMode: "manual",
    });
    policy.setState({ status: "unmanaged", policy: null });
    identity.setState({
      status: "idle",
      config: null,
      enforcedScopes: [],
      managedScopes: [],
      accountId: null,
      workspaceId: null,
    });
    await render();
  };
  const begin = async () => {
    await React.act(async () => state.actions.onDownload("qwen3.5-9b-q4_k_m"));
    return pending.at(-1);
  };
  const finish = (request) => React.act(async () => request.resolve({ success: true }));

  for (const change of [
    () => store.setState({ cleanupMode: "providers", cleanupProvider: "openai" }),
    () => store.setState({ cleanupMode: "openwhispr" }),
    () => store.setState({ cleanupModel: "newer-model" }),
    () => store.setState({ useCleanupModel: false }),
    () => policy.setState({ status: "error" }),
    () => identity.setState({ status: "error", enforcedScopes: ["dictationCleanup"] }),
  ]) {
    await reset();
    const request = await begin();
    await React.act(async () => change());
    await finish(request);
    assert.deepEqual(state.selections, [], "obsolete completion only changes disk inventory");
  }

  await reset();
  let request = await begin();
  await React.act(async () => {
    store.setState({ cleanupMode: "providers" });
    store.setState({ cleanupMode: "local" });
  });
  await finish(request);
  assert.deepEqual(state.selections, [], "A→B→A does not renew consent");

  // H2: starting with useCleanupModel: false (e.g. NotesOnboarding) still selects on completion.
  await reset();
  store.setState({ useCleanupModel: false });
  await render();
  request = await begin();
  await finish(request);
  assert.deepEqual(
    state.selections,
    ["qwen3.5-9b-q4_k_m"],
    "H2: download started while cleanup toggle is off still auto-selects on completion"
  );

  // H6: disabling useDictationTranslation mid-download invalidates the lease.
  await reset();
  await render({ selectionScope: "dictationTranslation" });
  request = await begin();
  await React.act(async () => store.setState({ useDictationTranslation: false }));
  await finish(request);
  assert.deepEqual(
    state.selections,
    [],
    "H6: disabling translation mid-download invalidates the selection lease"
  );

  await reset();
  request = await begin();
  await render({ hidden: true, onModelSelect: (id) => state.selections.push("latest:" + id) });
  await finish(request);
  assert.deepEqual(state.selections, ["latest:qwen3.5-9b-q4_k_m"]);

  await reset();
  request = await begin();
  await React.act(async () => root.unmount());
  root = null;
  await finish(request);
  assert.deepEqual(
    state.selections,
    ["qwen3.5-9b-q4_k_m"],
    "close alone leaves unchanged scoped intent valid"
  );

  await reset();
  request = await begin();
  await React.act(async () => root.unmount());
  root = null;
  store.setState({ cleanupMode: "providers" });
  await finish(request);
  assert.deepEqual(state.selections, [], "closed owner cannot overwrite newer configuration");

  await reset();
  store.setState({
    dictationAgentMode: "local",
    dictationAgentProvider: "qwen",
    dictationAgentModel: "",
    useDictationAgent: true,
  });
  await render({
    selectionScope: "dictationAgent",
    onModelSelect: (id) => setResolvedLLMConfig("dictationAgent", { model: id }),
  });
  request = await begin();
  await React.act(async () => root.unmount());
  root = null;
  await finish(request);
  assert.equal(
    store.getState().dictationAgentModel,
    "qwen3.5-9b-q4_k_m",
    "closing alone retains enabled agent intent"
  );

  await reset();
  await render({ selectionScope: undefined });
  request = await begin();
  await React.act(async () => root.unmount());
  root = null;
  await finish(request);
  assert.deepEqual(state.selections, [], "unscoped optional selection needs a live owner");
});

test("Notes onboarding retains the first local selection even when useCleanupModel is false and config is collapsed", async (t) => {
  const { mountAuditDom, deferred } = require("../lib/settingsAuditHarness");
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const pendingTimers = new Set();
  t.after(() => {
    for (const id of pendingTimers) realClearTimeout(id);
    pendingTimers.clear();
  });
  t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) => {
    const id = realSetTimeout(
      (...cbArgs) => {
        pendingTimers.delete(id);
        fn(...cbArgs);
      },
      delay,
      ...args
    );
    if (delay >= 500) pendingTimers.add(id);
    return id;
  });
  const { dom, render, container } = await mountAuditDom(t);
  let downloaded;
  dom.electronAPI = {
    getPlatform: () => "linux",
    getActions: async () => [],
    modelGetAll: async () => [],
    modelGetActiveDownloads: async () => [],
    onModelDownloadProgress: () => () => {},
  };
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = key => key; export const useTranslation = () => ({t});`,
      "/i18n": `export const normalizeUiLanguage = value => value || "en"; export default {language: "en", changeLanguage: async () => {}};`,
      "/hooks/useUsage": `export const useUsage = () => null;`,
      "/ui/useToast": `const toast = () => {}; export const useToast = () => ({toast});`,
    },
  });
  const { default: NotesOnboarding } = await vite.ssrLoadModule(
    "/components/notes/NotesOnboarding.tsx"
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  for (const useCleanupModel of [false, true]) {
    const attempt = deferred();
    downloaded = undefined;
    dom.electronAPI.modelDownload = (model) => {
      downloaded = model;
      return attempt.promise;
    };
    useSettingsStore.setState({
      cleanupMode: "providers",
      cleanupModel: "",
      useCleanupModel,
    });
    await render(
      React.createElement(NotesOnboarding, { key: String(useCleanupModel), onComplete() {} })
    );
    const configuration = container.querySelector("button[aria-expanded]");
    const localTab = container.querySelector('button[data-tab-id="local"]');
    await React.act(async () => localTab.click());
    const download = [...container.querySelectorAll("button")].find((button) =>
      button.textContent.includes("common.download")
    );
    await React.act(async () => download.click());
    assert.ok(downloaded);
    await React.act(async () => configuration.click());
    assert.equal(configuration.getAttribute("aria-expanded"), "false");
    await React.act(async () => attempt.resolve({ success: true }));
    assert.equal(useSettingsStore.getState().cleanupModel, downloaded);
    if (useCleanupModel) {
      assert.match(configuration.textContent, /notes.onboarding.llm.configured/);
    }
    await render(null);
  }
});
