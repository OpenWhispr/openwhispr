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
      { id: "local-three", name: "Three", size: "1" },
    ],
  },
];

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createInventoryQueue() {
  const reads = [];
  return {
    reads,
    modelGetAll: () => {
      const read = deferred();
      reads.push(read);
      return read.promise;
    },
  };
}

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
  const { PanelVisibleProvider } = await vite.ssrLoadModule("/components/ui/usePanelVisible.ts");
  state.element = (selectedModel, visible = true) =>
    React.createElement(
      PanelVisibleProvider,
      { value: visible },
      React.createElement(LocalModelPicker, {
        providers: PROVIDERS,
        selectedModel,
        selectedProvider: "local",
        onModelSelect: (id) => state.selected.push(id),
        onProviderSelect() {},
        modelType: "llm",
      })
    );
  state.root = createRoot(container);
  return state;
}

const resolveRead = (read, value) =>
  React.act(async () => {
    read.resolve(value);
    await read.promise;
  });

const rejectRead = (read, error) =>
  React.act(async () => {
    read.reject(error);
    await read.promise.catch(() => {});
  });

test("the downloaded list loads under StrictMode's double-run effects", async (t) => {
  const queue = createInventoryQueue();
  const picker = await mountPicker(t, "local-picker-strict-", {
    modelGetAll: queue.modelGetAll,
  });
  await React.act(async () =>
    picker.root.render(React.createElement(React.StrictMode, null, picker.element("local-one")))
  );
  assert.equal(queue.reads.length, 2);
  await React.act(async () => {
    for (const read of queue.reads) read.resolve([{ id: "local-one", isDownloaded: true }]);
    await Promise.all(queue.reads.map((read) => read.promise));
  });
  assert.equal(picker.cards()[0].isDownloaded, true);
  assert.deepEqual(picker.selected, []);
});

test("sequential external downloads each trigger a fresh verification read and keep selection", async (t) => {
  const queue = createInventoryQueue();
  const picker = await mountPicker(t, "local-picker-external-", {
    modelGetAll: queue.modelGetAll,
  });
  await React.act(async () => picker.root.render(picker.element("")));
  assert.equal(queue.reads.length, 1);
  await resolveRead(queue.reads[0], [{ id: "local-one", isDownloaded: true }]);

  await React.act(async () => picker.root.render(picker.element("local-two")));
  assert.equal(queue.reads.length, 2);
  assert.deepEqual(picker.selected, []);
  await resolveRead(queue.reads[1], [
    { id: "local-one", isDownloaded: true },
    { id: "local-two", isDownloaded: true },
  ]);
  assert.deepEqual(picker.selected, []);
  assert.equal(picker.cards()[1].isDownloaded, true);

  await React.act(async () => picker.root.render(picker.element("local-three")));
  assert.equal(queue.reads.length, 3, "a second external selection re-verifies against disk");
  assert.deepEqual(picker.selected, []);
  await resolveRead(queue.reads[2], [
    { id: "local-one", isDownloaded: true },
    { id: "local-two", isDownloaded: true },
    { id: "local-three", isDownloaded: true },
  ]);
  assert.deepEqual(picker.selected, []);
  assert.equal(picker.cards()[2].isDownloaded, true);
});

test("a selected model that is not on disk is still cleared, once", async (t) => {
  const queue = createInventoryQueue();
  const picker = await mountPicker(t, "local-picker-missing-", {
    modelGetAll: queue.modelGetAll,
  });
  await React.act(async () => picker.root.render(picker.element("local-two")));
  assert.equal(queue.reads.length, 1);
  await resolveRead(queue.reads[0], [{ id: "local-one", isDownloaded: true }]);
  assert.equal(queue.reads.length, 2, "one load, then one read to confirm the model is gone");
  assert.deepEqual(picker.selected, []);
  await resolveRead(queue.reads[1], [{ id: "local-one", isDownloaded: true }]);

  assert.deepEqual(picker.selected, [""]);
  assert.equal(queue.reads.length, 2);
});

test("a stale model cleared once is kept after a later external download re-selects it", async (t) => {
  const queue = createInventoryQueue();
  const picker = await mountPicker(t, "local-picker-reselect-", {
    modelGetAll: queue.modelGetAll,
  });
  await React.act(async () => picker.root.render(picker.element("local-two")));
  await resolveRead(queue.reads[0], [{ id: "local-one", isDownloaded: true }]);
  await resolveRead(queue.reads[1], [{ id: "local-one", isDownloaded: true }]);
  assert.deepEqual(picker.selected, [""]);
  assert.equal(queue.reads.length, 2);

  await React.act(async () => picker.root.render(picker.element("")));
  await React.act(async () => picker.root.render(picker.element("local-two")));
  assert.equal(queue.reads.length, 3, "re-selecting the previously cleared id re-reads disk");
  await resolveRead(queue.reads[2], [
    { id: "local-one", isDownloaded: true },
    { id: "local-two", isDownloaded: true },
  ]);

  assert.deepEqual(picker.selected, [""]);
  assert.equal(picker.cards()[1].isDownloaded, true);
});

test("a failed initial read retries when the picker is hidden and revealed again", async (t) => {
  for (const [label, fail] of [
    ["null reply", (read) => resolveRead(read, null)],
    ["rejected promise", (read) => rejectRead(read, new Error("ipc failed"))],
  ]) {
    await t.test(label, async (st) => {
      const queue = createInventoryQueue();
      const picker = await mountPicker(st, "local-picker-retry-", {
        modelGetAll: queue.modelGetAll,
      });
      await React.act(async () => picker.root.render(picker.element("local-one", true)));
      assert.equal(queue.reads.length, 1);
      await fail(queue.reads[0]);
      assert.equal(Boolean(picker.cards()[0].isDownloaded), false);

      await React.act(async () => picker.root.render(picker.element("local-one", false)));
      assert.equal(queue.reads.length, 1);

      await React.act(async () => picker.root.render(picker.element("local-one", true)));
      assert.equal(queue.reads.length, 2);
      await resolveRead(queue.reads[1], [{ id: "local-one", isDownloaded: true }]);

      assert.equal(picker.cards()[0].isDownloaded, true);
      assert.deepEqual(picker.selected, []);
    });
  }
});
