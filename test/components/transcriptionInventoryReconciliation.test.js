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

test("retained transcription pickers reconcile confirmed inventories, skip reload on click, and lease download selection", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const events = new EventTarget();
  const parakeet = "parakeet-tdt-0.6b-v3";
  const survivor = "parakeet-unified-en-0.6b";
  const cohere = "cohere-transcribe-03-2026";
  let sherpaInventory = [parakeet, survivor, cohere].map((model) => ({ model, downloaded: true }));
  let whisperInventory = [
    { model: "base", downloaded: true },
    { model: "small", downloaded: true },
  ];
  let whisperCalls = 0;
  let pendingDownload = null;
  const api = {
    getPlatform: () => "darwin",
    listWhisperModels: async () => {
      whisperCalls++;
      return { success: true, models: whisperInventory };
    },
    listParakeetModels: async () => ({ success: true, models: sherpaInventory }),
    downloadWhisperModel: () =>
      new Promise((resolve) => {
        pendingDownload = resolve;
      }),
    modelGetActiveDownloads: async () => [],
    onWhisperDownloadProgress: () => () => {},
    onParakeetDownloadProgress: () => () => {},
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: api,
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-transcription-inventory-",
    noExternal: ["react-i18next"],
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": `const t = key => key; export const useTranslation = () => ({t});`,
      "/ui/ProviderTabs": `export const ProviderTabs = () => null;`,
      "/ui/dialog": `export const ConfirmDialog = () => null;`,
      "/hooks/useDialogs": `
        const noop = () => {};
        const dialogs = {confirmDialog: {open: false}, showConfirmDialog: noop, hideConfirmDialog: noop, showAlertDialog: noop};
        export const useDialogs = () => dialogs;`,
      "/components/ui/useToast": `const context = {toast() {}}; export const useToast = () => context;`,
      "/hooks/usePolicy": `const policy = {status: "unmanaged", policy: null}; export const usePolicySnapshot = () => policy; export const useAssemblyAiDictationCleanup = () => false; export const useGeminiSmartModeAllowed = () => true; export const useByokTranscriptionModelAllowed = () => () => true;`,
      "/i18n": `export const normalizeUiLanguage = value => value || "en"; export default {language: "en", changeLanguage: async () => {}};`,
      "/stores/settingsStore": `export * from "/stores/settingsStore.ts";`,
    },
  });
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const { PanelVisibleProvider } = await vite.ssrLoadModule("/components/ui/usePanelVisible.ts");
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  let choices = {
    dictation: { model: parakeet, provider: "nvidia" },
    meeting: { model: survivor, provider: "nvidia" },
    upload: { model: cohere, provider: "cohere" },
  };
  const changes = [];
  const render = (visible = true) =>
    root.render(
      React.createElement(
        PanelVisibleProvider,
        { value: visible },
        React.createElement(
          "div",
          null,
          Object.entries(choices).map(([context, choice]) =>
            React.createElement(
              "div",
              {
                key: context,
                hidden: context !== "dictation",
              },
              React.createElement(Picker, {
                transcriptionContext: context,
                selectedLocalModel: choice.model,
                selectedLocalProvider: choice.provider,
                selectedCloudProvider: "openai",
                selectedCloudModel: "whisper-1",
                useLocalWhisper: true,
                mode: "local",
                onCloudProviderSelect() {},
                onCloudModelSelect() {},
                onModeChange() {},
                onLocalModelSelect: (model, provider) => changes.push({ context, model, provider }),
                onLocalProviderSelect: () =>
                  assert.fail("reconciliation must not switch providers"),
              })
            )
          )
        )
      )
    );
  root = createRoot(container);
  await React.act(async () => render());
  assert.deepEqual(changes, []);

  // Mixed deletion: removed Parakeet and Cohere, but one NVIDIA model survived.
  sherpaInventory = sherpaInventory.map((entry) => ({
    ...entry,
    downloaded: entry.model === survivor,
  }));
  const refresh = () =>
    React.act(async () => events.dispatchEvent(new Event("openwhispr-models-cleared")));
  await refresh();
  assert.deepEqual(changes, [
    { context: "dictation", model: survivor, provider: "nvidia" },
    { context: "upload", model: "", provider: "cohere" },
  ]);
  changes.length = 0;
  choices = {
    dictation: { model: survivor, provider: "nvidia" },
    meeting: { model: "foreign-model", provider: "nvidia" },
    upload: { model: "base", provider: "whisper" },
  };
  await React.act(async () => render());
  assert.deepEqual(changes, [], "surviving and foreign selections stay untouched");

  // H3: clicking/changing selectedLocalModel under the same provider does NOT reload inventory.
  const callsBeforeClick = whisperCalls;
  choices = { ...choices, upload: { model: "small", provider: "whisper" } };
  await React.act(async () => render());
  choices = { ...choices, upload: { model: "base", provider: "whisper" } };
  await React.act(async () => render());
  assert.equal(
    whisperCalls,
    callsBeforeClick,
    "H3: changing selectedLocalModel within the same provider does not reload Whisper inventory"
  );

  // H3: hidden picker defers reload until visible again.
  await React.act(async () => render(false));
  whisperInventory = [
    { model: "base", downloaded: false },
    { model: "tiny", downloaded: true },
  ];
  await refresh();
  assert.equal(whisperCalls, callsBeforeClick, "H3: hidden picker skips reload until revealed");
  await React.act(async () => render(true));
  assert.equal(whisperCalls, callsBeforeClick + 1, "H3: revealing a dirty picker reloads once");
  assert.deepEqual(changes, [{ context: "upload", model: "tiny", provider: "whisper" }]);

  choices = { dictation: { model: parakeet, provider: "nvidia" } };
  api.listParakeetModels = async () => ({ success: false });
  changes.length = 0;
  await React.act(async () => render());
  await refresh();
  assert.deepEqual(changes, [], "failed reads cannot prove deletion");
  let retries = 0;
  api.listParakeetModels = async () => {
    retries++;
    throw new Error("inventory failed");
  };
  await React.act(async () => render(false));
  await React.act(async () => render(true));
  assert.equal(retries, 1, "revealing the picker retries an unsuccessful inventory read");
  assert.deepEqual(changes, []);

  const pending = [];
  api.listParakeetModels = () => new Promise((resolve) => pending.push(resolve));
  await React.act(async () => render(false));
  await React.act(async () => render(true));
  assert.equal(pending.length, 1, "revealing the picker retries a rejected inventory read");
  // A newer refresh supersedes a pre-deletion snapshot, even though reads serialize.
  await refresh();
  await React.act(async () => pending[0]({ success: true, models: sherpaInventory }));
  assert.deepEqual(changes, []);
  assert.equal(pending.length, 2);
  choices = { dictation: { model: cohere, provider: "cohere" } };
  await React.act(async () => render());
  await React.act(async () => pending[1]({ success: true, models: sherpaInventory }));
  assert.deepEqual(changes, [], "an old backend reply cannot edit the new backend's setting");
  assert.equal(pending.length, 3);
  await React.act(async () =>
    pending[2]({ success: true, models: [{ model: cohere, downloaded: true }] })
  );
  assert.deepEqual(changes, []);

  await refresh();
  const late = pending.at(-1);
  await React.act(async () => root.unmount());
  root = null;
  await React.act(async () =>
    late({ success: true, models: [{ model: cohere, downloaded: false }] })
  );
  assert.deepEqual(changes, [], "unmounted owners cannot reconcile preferences");

  // H6: download-selection lease prevents overwriting mode/provider/model changes mid-download.
  whisperInventory = [{ model: "tiny", downloaded: false }];
  useSettingsStore.setState({
    transcriptionMode: "local",
    useLocalWhisper: true,
    localTranscriptionProvider: "whisper",
    whisperModel: "",
    enterpriseTranscriptionSetupMode: "manual",
  });
  const downloadSelections = [];
  const renderDownloadPicker = () =>
    React.act(async () => {
      root ??= createRoot(container);
      root.render(
        React.createElement(Picker, {
          transcriptionContext: "dictation",
          selectedLocalModel: "",
          selectedLocalProvider: "whisper",
          selectedCloudProvider: "openai",
          selectedCloudModel: "whisper-1",
          useLocalWhisper: true,
          mode: "local",
          onCloudProviderSelect() {},
          onCloudModelSelect() {},
          onModeChange() {},
          onLocalModelSelect: (model, provider) => downloadSelections.push({ model, provider }),
        })
      );
    });
  await renderDownloadPicker();
  const clickDownload = () =>
    React.act(async () => {
      const btn = [...container.querySelectorAll("button")].find((b) =>
        b.textContent.includes("common.download")
      );
      assert.ok(btn, "expected download button");
      const propsKey = Object.keys(btn).find((k) => k.startsWith("__reactProps$"));
      btn[propsKey].onClick({ stopPropagation() {} });
    });

  // Switching to cloud mode mid-download invalidates the lease.
  await clickDownload();
  await React.act(async () =>
    useSettingsStore.setState({ transcriptionMode: "providers", useLocalWhisper: false })
  );
  await React.act(async () => pendingDownload({ success: true }));
  assert.deepEqual(
    downloadSelections,
    [],
    "H6: switching away from local mode mid-download prevents auto-selecting the download"
  );

  // Unmounting with unchanged local settings still completes selection.
  useSettingsStore.setState({
    transcriptionMode: "local",
    useLocalWhisper: true,
    localTranscriptionProvider: "whisper",
    whisperModel: "",
    enterpriseTranscriptionSetupMode: "manual",
  });
  await clickDownload();
  await React.act(async () => root.unmount());
  root = null;
  await React.act(async () => pendingDownload({ success: true }));
  assert.deepEqual(
    downloadSelections,
    [{ model: "tiny", provider: "whisper" }],
    "H6: closing settings with unchanged local intent still selects the downloaded model"
  );
});
