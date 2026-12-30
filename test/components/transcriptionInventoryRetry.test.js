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

const ENGINES = [
  {
    provider: "whisper",
    list: "listWhisperModels",
    download: "downloadWhisperModel",
    models: ["base", "tiny", "small"],
  },
  {
    provider: "nvidia",
    list: "listParakeetModels",
    download: "downloadParakeetModel",
    models: ["parakeet-tdt-0.6b-v3", "parakeet-unified-en-0.6b", "parakeet-tdt-110m-en"],
  },
];

test("the speech picker reads its inventory again on reveal when the last read was not applied", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const events = new EventTarget();
  const api = {
    getPlatform: () => "darwin",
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
    cachePrefix: "openwhispr-transcription-inventory-retry-",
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

  for (const { provider, list, download, models } of ENGINES) {
    const [first, second, third] = models;
    const inventory = (...downloaded) => ({
      success: true,
      models: models.map((model) => ({
        model,
        success: true,
        downloaded: downloaded.includes(model),
      })),
    });

    const mountPicker = async (reply) => {
      if (root) await React.act(async () => root.unmount());
      root = createRoot(container);
      useSettingsStore.setState({
        transcriptionMode: "local",
        useLocalWhisper: true,
        localTranscriptionProvider: provider,
        whisperModel: first,
        parakeetModel: first,
        enterpriseTranscriptionSetupMode: "manual",
      });
      const picker = { reads: 0, reply, selected: first, visible: true };
      api[list] = () => {
        picker.reads++;
        return picker.reply();
      };
      const render = () =>
        root.render(
          React.createElement(
            PanelVisibleProvider,
            { value: picker.visible },
            React.createElement(Picker, {
              transcriptionContext: "dictation",
              selectedLocalModel: picker.selected,
              selectedLocalProvider: provider,
              selectedCloudProvider: "openai",
              selectedCloudModel: "whisper-1",
              useLocalWhisper: true,
              mode: "local",
              onCloudProviderSelect() {},
              onCloudModelSelect() {},
              onModeChange() {},
              onLocalProviderSelect() {},
              onLocalModelSelect: (model) => {
                picker.selected = model;
                render();
              },
            })
          )
        );
      picker.update = (changes) =>
        React.act(async () => {
          Object.assign(picker, changes);
          render();
        });
      picker.reveal = async () => {
        await picker.update({ visible: false });
        await picker.update({ visible: true });
      };
      picker.downloadButtons = () =>
        [...container.querySelectorAll("button")].filter((button) =>
          button.textContent.includes("common.download")
        );
      await picker.update({});
      return picker;
    };

    for (const [label, reply] of [
      ["an unsuccessful reply", async () => ({ success: false })],
      ["a malformed reply", async () => ({ success: true, models: null })],
      ["a rejected read", async () => Promise.reject(new Error("inventory failed"))],
      [
        "unreadable models",
        async () => ({
          success: true,
          models: models.map((model) => ({
            model,
            success: false,
            downloaded: false,
            code: "EACCES",
          })),
        }),
      ],
    ]) {
      await t.test(
        `${provider}: ${label} is retried once per reveal until it succeeds`,
        async () => {
          const picker = await mountPicker(reply);
          await picker.update({});
          assert.equal(picker.reads, 1, "a failure does not retry while the picker stays visible");
          assert.equal(picker.downloadButtons().length, 0);
          await picker.reveal();
          assert.equal(picker.reads, 2);

          picker.reply = async () => inventory(first, second);
          await picker.reveal();
          assert.equal(picker.reads, 3);
          assert.equal(picker.downloadButtons().length, 1, "the recovered list is shown");
          await picker.reveal();
          assert.equal(picker.reads, 3, "a healthy list is not read again");
          assert.equal(picker.selected, first, "a failed read never changes the selection");
        }
      );
    }

    for (const [label, settle] of [
      ["succeeds", ({ resolve }) => resolve(inventory(first, second))],
      ["fails", ({ reject }) => reject(new Error("inventory failed"))],
    ]) {
      await t.test(
        `${provider}: a read that ${label} after the model changed is retried`,
        async () => {
          const pending = Promise.withResolvers();
          const picker = await mountPicker(() => pending.promise);
          await picker.update({ selected: second });
          await React.act(async () => settle(pending));
          picker.reply = async () => inventory(first, second);
          await picker.reveal();
          assert.equal(picker.reads, 2);
          assert.equal(picker.downloadButtons().length, 1);
        }
      );
    }

    await t.test(
      `${provider}: a download finishing while hidden keeps a pending reload`,
      async () => {
        const finished = Promise.withResolvers();
        api[download] = () => finished.promise;
        const picker = await mountPicker(async () => inventory(first, second));
        const [button] = picker.downloadButtons();
        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
        await React.act(async () => {
          button[propsKey].onClick({ stopPropagation() {} });
        });

        // Another picker deletes the second model while this one is hidden.
        await picker.update({ visible: false });
        picker.reply = async () => inventory(first, third);
        await React.act(async () => events.dispatchEvent(new Event("openwhispr-models-cleared")));
        await React.act(async () => finished.resolve({ success: true }));
        assert.equal(picker.selected, third);

        await picker.update({ visible: true });
        assert.equal(
          picker.downloadButtons().length,
          1,
          "the deleted model can be downloaded again"
        );
      }
    );
  }
});
