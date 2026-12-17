const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { createFakeSecretApi } = require("../lib/fakeSecretApi");

const POLISH = {
  id: "polish",
  name: "Polish",
  instructions: "Polish it.",
  respectToneStyle: true,
  presetId: "polish",
};
const FORMAL = {
  id: "custom_formal",
  name: "Make formal",
  instructions: "Make it formal.",
  respectToneStyle: false,
};

async function loadStore(t, { transforms = [POLISH, FORMAL], hotkeys = {}, api = {} } = {}) {
  const updates = [];
  const electronAPI = {
    ...createFakeSecretApi({ onSave: () => ({ success: true }) }).api,
    getTransformHotkeys: async () => hotkeys,
    updateTransformHotkey: async (...args) => {
      updates.push(args);
      return { success: true };
    },
    ...api,
  };
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      _dictationAgentSeeded: "1",
      customTransforms: JSON.stringify(transforms),
      transformHotkeys: JSON.stringify(hotkeys),
    },
    window: { electronAPI, dispatchEvent() {} },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-custom-transforms-store-test-",
    mockModules: {
      "/i18n": `export const normalizeUiLanguage = (v) => v || "en"; export default { language: "en", changeLanguage: async () => {} };`,
      "/utils/agentName": `export const ensureAgentNameInDictionary = () => {};`,
      "/utils/logger": `export default { warn() {}, debug() {}, error() {}, info() {} };`,
      "/services/ReasoningService": `export default { clearApiKeyCache() {} };`,
    },
  });
  const { useSettingsStore, initializeSettings } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  const saved = (key) => JSON.parse(storage.getItem(key));
  return { store: useSettingsStore, initializeSettings, updates, saved };
}

test("changing only a built-in transform's tone keeps it translated", async (t) => {
  const { store, saved } = await loadStore(t);

  store.getState().updateCustomTransform("polish", {
    name: "Polish",
    instructions: "Polish it.",
    respectToneStyle: false,
    presetId: "polish",
  });

  assert.deepEqual(saved("customTransforms")[0], { ...POLISH, respectToneStyle: false });
});

test("an edited built-in transform becomes the user's own", async (t) => {
  const { store } = await loadStore(t);

  store.getState().updateCustomTransform("polish", {
    name: "My polish",
    instructions: "Polish it my way.",
    respectToneStyle: true,
    presetId: undefined,
  });

  const [polish] = store.getState().customTransforms;
  assert.equal(polish.name, "My polish");
  assert.equal(polish.presetId, undefined);
});

test("renaming a transform tells main the name its shortcut goes by", async (t) => {
  const { store, updates } = await loadStore(t, { hotkeys: { custom_formal: "F7" } });

  store.getState().updateCustomTransform("custom_formal", { name: "Formal" });
  store.getState().updateCustomTransform("custom_formal", { instructions: "Be formal." });

  assert.deepEqual(updates, [["custom_formal", "F7", "Formal"]]);
});

test("a transform whose shortcut can't be released isn't deleted", async (t) => {
  const { store, saved } = await loadStore(t, {
    hotkeys: { custom_formal: "F7" },
    api: { updateTransformHotkey: async () => ({ success: false, message: "busy" }) },
  });

  const result = await store.getState().deleteCustomTransform("custom_formal");

  assert.deepEqual(result, { success: false, message: "busy" });
  assert.equal(store.getState().customTransforms.length, 2);
  assert.deepEqual(saved("transformHotkeys"), { custom_formal: "F7" });
});

test("deleting a transform frees its shortcut", async (t) => {
  const { store, updates, saved } = await loadStore(t, { hotkeys: { custom_formal: "F7" } });

  assert.deepEqual(await store.getState().deleteCustomTransform("custom_formal"), {
    success: true,
  });

  assert.deepEqual(updates, [["custom_formal", "", undefined]]);
  assert.deepEqual(saved("customTransforms"), [POLISH]);
  assert.deepEqual(saved("transformHotkeys"), {});
});

test("launch names the user's transforms for main and drops shortcuts with no transform", async (t) => {
  const fromTemplate = { ...POLISH, id: "custom_polish", name: "Polish copy" };
  const { store, initializeSettings, updates, saved } = await loadStore(t, {
    transforms: [POLISH, FORMAL, fromTemplate],
    hotkeys: { polish: "F6", custom_formal: "F7", custom_polish: "F8", custom_gone: "F9" },
  });

  await initializeSettings();

  assert.deepEqual(updates, [
    ["custom_formal", "F7", "Make formal"],
    ["custom_polish", "F8", "Polish copy"],
    ["custom_gone", ""],
  ]);
  const kept = { polish: "F6", custom_formal: "F7", custom_polish: "F8" };
  assert.deepEqual(store.getState().transformHotkeys, kept);
  assert.deepEqual(saved("transformHotkeys"), kept);
});
