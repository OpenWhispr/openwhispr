const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("saved agent name synchronizes independent renderer owners, dictionary deltas, defaults, and disposers", async (t) => {
  let stopOne, stopTwo;
  // Register teardown before installBrowserGlobals (node:test runs t.after FIFO).
  t.after(() => {
    stopOne?.();
    stopTwo?.();
  });
  const listeners = new Set();
  const deltas = [];
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      agentName: "Whisper",
      customDictionary: JSON.stringify(["Whisper", "Unrelated"]),
    },
    window: {
      addEventListener(type, fn) {
        if (type === "storage") listeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === "storage") listeners.delete(fn);
      },
      electronAPI: {
        applyDictionaryChanges: async (delta) => {
          deltas.push(delta);
        },
      },
    },
  });

  const mocks = {
    "/i18n": `export const normalizeUiLanguage = (v) => v || "en"; export default { language: "en", changeLanguage: async () => {} };`,
    "/utils/logger": `export default { debug() {}, error() {}, warn() {}, info() {} };`,
    "/services/SyncService.js": `export const syncService = { canSync: () => false, syncDictionaryNow() {} };`,
  };
  const oneVite = await createRendererServer(t, { mockModules: mocks });
  const twoVite = await createRendererServer(t, { mockModules: mocks });
  const names = await oneVite.ssrLoadModule("/utils/agentName.ts");
  const { useSettingsStore: store } = await oneVite.ssrLoadModule("/stores/settingsStore.ts");
  const second = await twoVite.ssrLoadModule("/utils/agentName.ts");

  stopOne = names.subscribeAgentNameChanges();
  stopTwo = second.subscribeAgentNameChanges();

  const fireStorage = (key) => {
    for (const listener of [...listeners]) {
      listener({ key, storageArea: storage });
    }
  };

  names.setAgentName("  Nova  ");
  fireStorage("agentName");
  assert.equal(names.getAgentName(), "Nova");
  assert.equal(second.getAgentName(), "Nova");
  assert.deepEqual(store.getState().customDictionary, ["Unrelated", "Nova"]);
  assert.equal(deltas.length, 1, "only the renaming owner writes the dictionary");
  assert.ok(deltas.every((d) => !d.remove.includes("Unrelated")));

  storage.setItem("agentName", "  External  ");
  fireStorage("agentName");
  assert.equal(names.getAgentName(), "External");
  assert.equal(second.getAgentName(), "External");
  assert.equal(deltas.length, 1);

  storage.removeItem("agentName");
  fireStorage("agentName");
  assert.equal(names.getAgentName(), "LocalWhispr");

  names.setAgentName(" ");
  assert.equal(names.getAgentName(), "LocalWhispr");

  names.setAgentName("BeforeClear");
  fireStorage("agentName");
  const countBeforeClear = deltas.length;
  storage.clear();
  fireStorage(null);
  assert.equal(second.getAgentName(), "BeforeClear", "clearing storage is not a rename");
  assert.equal(deltas.length, countBeforeClear, "clearing storage writes no dictionary delta");

  t.mock.method(storage, "setItem", () => {
    throw new Error("fake denied storage");
  });
  assert.throws(() => names.setAgentName("Unsaved"), /denied storage/);
  assert.equal(names.getAgentName(), "BeforeClear");
  assert.equal(second.getAgentName(), "BeforeClear");
  assert.equal(deltas.length, countBeforeClear);
  t.mock.restoreAll();

  stopOne();
  stopTwo();
  storage.setItem("agentName", "Detached");
  fireStorage("agentName");
  assert.equal(names.getAgentName(), "BeforeClear", "storage listener disposed cleanly");

  // Storage read failures during subscription do not crash provider mount.
  t.mock.method(storage, "getItem", () => {
    throw new Error("SecurityError");
  });
  const safeStop = names.subscribeAgentNameChanges();
  assert.equal(names.getAgentName(), "BeforeClear");
  safeStop();
  t.mock.restoreAll();
});
