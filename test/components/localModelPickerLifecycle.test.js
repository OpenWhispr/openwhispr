const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

test("retained local picker loads once, avoids reload on click, refreshes stale hidden tabs on reveal, and guards non-array replies", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__localPickerCards;
    delete globalThis.__localPickerActions;
  });
  let inventory = 0;
  let hydration = 0;
  let registrations = 0;
  let cleanups = 0;
  let diskModels = [
    { id: "local-one", isDownloaded: true },
    { id: "local-two", isDownloaded: true },
  ];
  const listeners = new Set();
  const events = new EventTarget();
  installBrowserGlobals(t, {
    window: {
      addEventListener: events.addEventListener.bind(events),
      removeEventListener: events.removeEventListener.bind(events),
      dispatchEvent: events.dispatchEvent.bind(events),
      electronAPI: {
        modelGetAll: async () => {
          inventory++;
          return diskModels;
        },
        modelGetActiveDownloads: async () => {
          hydration++;
          return [
            {
              modelType: "llm",
              modelId: "local-one",
              sequence: 1,
              phase: "downloading",
              progress: 42,
            },
          ];
        },
        onModelDownloadProgress: (listener) => {
          registrations++;
          listeners.add(listener);
          return () => {
            cleanups++;
            listeners.delete(listener);
          };
        },
      },
    },
  });
  const container = installHostDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-local-picker-lifecycle-test-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key) => key;
        export function useTranslation() { return { t }; }
      `,
      "/ui/ProviderTabs": `export const ProviderTabs = () => null;`,
      "/ui/DownloadProgressBar": `export const DownloadProgressBar = () => null;`,
      "/ui/dialog": `export const ConfirmDialog = () => null;`,
      "/ui/ModelCardList": `
        export default function ModelCardList(props) {
          globalThis.__localPickerCards = props.models;
          globalThis.__localPickerActions = props;
          return null;
        }
      `,
      "/hooks/useDialogs": `
        const showAlertDialog = () => {};
        const showConfirmDialog = () => {};
        const hideConfirmDialog = () => {};
        export function useDialogs() {
          return { confirmDialog: { open: false }, showAlertDialog, showConfirmDialog, hideConfirmDialog };
        }
      `,
      "/components/ui/useToast": `
        const context = { toast() {} };
        export function useToast() { return context; }
      `,
      "/stores/settingsStore": `
        export function clearMissingLocalModelSelections() {}
        export function meetingUsesLocalModel() { return false; }
        export function recordMeetingLocalModelDeletion() {}
        export const useSettingsStore = {};
        export const selectResolvedLLMConfig = () => ({});
      `,
      "/utils/providerIcons": `
        export function getProviderIcon() { return ""; }
        export function isMonochromeProvider() { return false; }
      `,
    },
  });
  const { default: LocalModelPicker } = await vite.ssrLoadModule(
    "/components/LocalModelPicker.tsx"
  );
  const { PanelVisibleProvider } = await vite.ssrLoadModule("/components/ui/usePanelVisible.ts");
  const { LOCAL_MODELS_CHANGED_EVENT } = await vite.ssrLoadModule("/hooks/useModelDownload.ts");
  const providers = [
    {
      id: "local",
      name: "Local",
      models: [
        { id: "local-one", name: "One", size: "1 MB" },
        { id: "local-two", name: "Two", size: "1 MB" },
      ],
    },
  ];
  const renderPicker = async (onModelSelect, selectedModel = "", overrides = {}, visible = true) =>
    React.act(async () =>
      root.render(
        React.createElement(
          PanelVisibleProvider,
          { value: visible },
          React.createElement(LocalModelPicker, {
            providers,
            selectedModel,
            selectedProvider: "local",
            onModelSelect,
            onProviderSelect() {},
            modelType: "llm",
            ...overrides,
          })
        )
      )
    );

  root = createRoot(container);
  await renderPicker(() => {}, "local-one");
  assert.deepEqual(
    [inventory, hydration, registrations, cleanups, listeners.size],
    [1, 1, 1, 0, 1]
  );
  assert.equal(globalThis.__localPickerCards[0].isDownloaded, true);
  assert.equal(globalThis.__localPickerCards[0].isDownloading, true);

  // H3: clicking between downloaded models does not re-query modelGetAll().
  await renderPicker(() => {}, "local-two");
  await renderPicker(() => {}, "local-one");
  assert.equal(inventory, 1, "changing selectedModel does not reload inventory");

  for (let i = 0; i < 3; i++) await renderPicker(() => {}, "local-one");
  assert.deepEqual(
    [inventory, hydration, registrations, cleanups, listeners.size],
    [1, 1, 1, 0, 1],
    "callback-only tab/section renders do not re-query inventory or multiply listeners"
  );

  // H3: hidden tab defers LOCAL_MODELS_CHANGED_EVENT reload until visible again.
  await renderPicker(() => {}, "local-one", {}, false);
  diskModels = [{ id: "local-one", isDownloaded: true }];
  await React.act(async () =>
    events.dispatchEvent(
      new CustomEvent(LOCAL_MODELS_CHANGED_EVENT, {
        detail: { modelType: "llm", action: "delete" },
      })
    )
  );
  assert.equal(inventory, 1, "hidden sibling tab does not query disk while hidden");
  assert.equal(globalThis.__localPickerCards[1].isDownloaded, true);

  await renderPicker(() => {}, "local-one", {}, true);
  assert.equal(inventory, 2, "revealing a dirty tab reloads once");
  assert.equal(Boolean(globalThis.__localPickerCards[1].isDownloaded), false);

  await React.act(async () => root.unmount());
  root = null;
  assert.deepEqual([registrations, cleanups, listeners.size], [1, 1, 0]);

  root = createRoot(container);
  await renderPicker(() => {});
  assert.deepEqual(
    [inventory, hydration, registrations, cleanups, listeners.size],
    [3, 2, 2, 1, 1],
    "a late-mounted picker hydrates disk and active-download state once"
  );
  await React.act(async () => root.unmount());
  root = null;
  assert.deepEqual([registrations, cleanups, listeners.size], [2, 2, 0]);

  // M9 & unknown-inventory safety: non-array or throwing modelGetAll() never clears selection.
  const api = globalThis.window.electronAPI;
  const selected = [];
  const select = (id) => selected.push(id);
  const remount = async () => {
    if (root) await React.act(async () => root.unmount());
    root = createRoot(container);
    selected.length = 0;
  };
  await remount();
  api.modelGetAll = async () => undefined;
  await renderPicker(select, "local-one");
  assert.deepEqual(selected, [], "non-array modelGetAll reply never clears selection");

  await remount();
  api.modelGetAll = async () => {
    throw new Error("inventory unavailable");
  };
  await renderPicker(select, "local-one");
  assert.deepEqual(selected, []);
  api.modelDownload = async () => ({ success: true });
  await React.act(async () => globalThis.__localPickerActions.onDownload("local-two"));
  assert.deepEqual(selected, [], "unknown inventory cannot justify replacing the selection");
  api.modelGetAll = async () => [{ id: "local-one", isDownloaded: true }];
  await React.act(async () => events.dispatchEvent(new Event("openwhispr-models-cleared")));
  assert.equal(globalThis.__localPickerCards[0].isDownloaded, true);
  assert.deepEqual(selected, []);
});
