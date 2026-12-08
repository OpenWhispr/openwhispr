const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

const PROVIDERS = [
  {
    id: "local",
    name: "Local",
    models: [
      { id: "local-one", name: "One", size: "1" },
      { id: "local-two", name: "Two", size: "1" },
    ],
  },
];

async function mountPicker(t, cachePrefix, electronAPI) {
  const state = { root: null, selected: [], cards: () => globalThis.__inventoryPickerCards };
  t.after(async () => {
    if (state.root) await React.act(async () => state.root.unmount());
    delete globalThis.__inventoryPickerCards;
  });
  const events = new EventTarget();
  installBrowserGlobals(t, {
    window: {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      electronAPI: {
        modelGetActiveDownloads: async () => [],
        onModelDownloadProgress: () => () => {},
        ...electronAPI,
      },
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix,
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `const t = (key) => key; export function useTranslation() { return { t }; }`,
      "/ui/ProviderTabs": `export const ProviderTabs = () => null;`,
      "/ui/DownloadProgressBar": `export const DownloadProgressBar = () => null;`,
      "/ui/dialog": `export const ConfirmDialog = () => null;`,
      "/ui/ModelCardList": `export default function ModelCardList(props) {
        globalThis.__inventoryPickerCards = props.models;
        return null;
      }`,
      "/hooks/useDialogs": `export function useDialogs() {
        return { confirmDialog: { open: false }, showAlertDialog() {}, showConfirmDialog() {}, hideConfirmDialog() {} };
      }`,
      "/components/ui/useToast": `const context = { toast() {} }; export function useToast() { return context; }`,
      "/stores/settingsStore": `
        export function clearMissingLocalModelSelections() {}
        export function meetingUsesLocalModel() { return false; }
        export function recordMeetingLocalModelDeletion() {}
        export const useSettingsStore = {};
        export const selectResolvedLLMConfig = () => ({});`,
      "/utils/providerIcons": `export function getProviderIcon() { return ""; } export function isMonochromeProvider() { return false; }`,
    },
  });
  const { default: LocalModelPicker } = await vite.ssrLoadModule(
    "/components/LocalModelPicker.tsx"
  );
  state.element = (selectedModel) =>
    React.createElement(LocalModelPicker, {
      providers: PROVIDERS,
      selectedModel,
      selectedProvider: "local",
      onModelSelect: (id) => state.selected.push(id),
      onProviderSelect() {},
      modelType: "llm",
    });
  state.root = createRoot(container);
  return state;
}

const settle = (ms) => React.act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

test("the downloaded list loads under StrictMode's double-run effects", async (t) => {
  const picker = await mountPicker(t, "local-picker-strict-", {
    modelGetAll: async () => [{ id: "local-one", isDownloaded: true }],
  });
  await React.act(async () =>
    picker.root.render(React.createElement(React.StrictMode, null, picker.element("local-one")))
  );
  await settle(0);
  assert.equal(picker.cards()[0].isDownloaded, true);
  assert.deepEqual(picker.selected, []);
});

test("a selection written for a model that just finished downloading elsewhere is kept", async (t) => {
  let disk = [{ id: "local-one", isDownloaded: true }];
  const picker = await mountPicker(t, "local-picker-external-", {
    modelGetAll: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return disk;
    },
  });
  await React.act(async () => picker.root.render(picker.element("")));
  await settle(20);

  disk = [...disk, { id: "local-two", isDownloaded: true }];
  await React.act(async () => picker.root.render(picker.element("local-two")));
  await settle(30);

  assert.deepEqual(picker.selected, []);
  assert.equal(picker.cards()[1].isDownloaded, true);
});

test("a selected model that is not on disk is still cleared, once", async (t) => {
  let reads = 0;
  const picker = await mountPicker(t, "local-picker-missing-", {
    modelGetAll: async () => {
      reads++;
      return [{ id: "local-one", isDownloaded: true }];
    },
  });
  await React.act(async () => picker.root.render(picker.element("local-two")));
  await settle(30);

  assert.deepEqual(picker.selected, [""]);
  assert.equal(reads, 2, "one load, then one read to confirm the model is gone");
});
