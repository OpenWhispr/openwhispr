const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("startup drops a cached list main refuses to seed", async (t) => {
  const seeded = [];
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      customDictionary: '["Kubernetes"]',
      snippets: JSON.stringify([{ trigger: "addr", replacement: "a stale address" }]),
    },
    window: {
      electronAPI: {
        getOpenAIKey: async () => "",
        getDictionary: async () => [],
        seedDictionary: async (words) => {
          seeded.push(["dictionary", words]);
          return { success: true, seeded: false };
        },
        applyDictionaryChanges: () => new Promise(() => {}),
        getSnippets: async () => [],
        seedSnippets: async (snippets) => {
          seeded.push(["snippets", snippets]);
          return { success: true, seeded: false };
        },
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-settings-account-lists-test-",
  });
  const { initializeSettings, useSettingsStore } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  try {
    await initializeSettings();
  } finally {
    const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
    await i18n.changeLanguage("en");
  }

  assert.deepEqual(seeded, [
    ["dictionary", ["Kubernetes"]],
    ["snippets", [{ trigger: "addr", replacement: "a stale address" }]],
  ]);
  const { customDictionary, snippets } = useSettingsStore.getState();
  assert.equal(customDictionary.includes("Kubernetes"), false, "the cached word is dropped");
  assert.deepEqual(snippets, [], "so is the cached snippet");
  assert.equal(JSON.parse(storage.getItem("customDictionary")).includes("Kubernetes"), false);
  assert.deepEqual(JSON.parse(storage.getItem("snippets")), []);
});

// Two windows start on the same cached list against a database that has never
// held one. One window's seed lands; main refuses the other's, which must take
// what SQLite now holds rather than the empty list it read before seeding.
test("a window whose first seed loses the race takes the list the other window stored", async (t) => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  let stored = [];
  let everSeeded = false;
  const seeds = [];
  const { storage } = installBrowserGlobals(t, {
    initialStorage: { customDictionary: '["Kubernetes", "kubernetes"]' },
    window: {
      electronAPI: {
        getOpenAIKey: async () => "",
        getDictionary: async () => {
          await tick();
          return [...stored];
        },
        seedDictionary: async (words) => {
          await tick();
          if (everSeeded) {
            seeds.push("refused");
            return { success: true, seeded: false };
          }
          everSeeded = true;
          // SQLite dedupes by lower case and keeps the first spelling.
          stored = words.filter(
            (word, index) =>
              words.findIndex((other) => other.toLowerCase() === word.toLowerCase()) === index
          );
          seeds.push("seeded");
          return { success: true, seeded: true };
        },
        applyDictionaryChanges: () => new Promise(() => {}),
        getSnippets: async () => [],
      },
    },
  });
  const loadWindow = async (name) => {
    const vite = await createRendererServer(t, {
      cachePrefix: `openwhispr-settings-seed-race-${name}-`,
    });
    return {
      vite,
      store: await vite.ssrLoadModule("/stores/settingsStore.ts"),
    };
  };
  const controlPanel = await loadWindow("control-panel");
  const dictation = await loadWindow("dictation");
  try {
    await Promise.all([
      controlPanel.store.initializeSettings(),
      dictation.store.initializeSettings(),
    ]);
  } finally {
    for (const window of [controlPanel, dictation]) {
      const { default: i18n } = await window.vite.ssrLoadModule("/i18n.ts");
      await i18n.changeLanguage("en");
    }
  }

  assert.deepEqual(seeds, ["seeded", "refused"]);
  assert.deepEqual(stored, ["Kubernetes"]);
  // Startup then adds the agent name optimistically; its write never settles here.
  const withoutAgentName = (words) => words.filter((word) => word !== "LocalWhispr");
  for (const window of [controlPanel, dictation]) {
    assert.deepEqual(
      withoutAgentName(window.store.useSettingsStore.getState().customDictionary),
      ["Kubernetes"],
      "each window shows what SQLite stored, the refused one included"
    );
  }
  assert.deepEqual(withoutAgentName(JSON.parse(storage.getItem("customDictionary"))), [
    "Kubernetes",
  ]);
});

async function loadSettingsWindow(t, { electronAPI, cachePrefix }) {
  const globals = installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getOpenAIKey: async () => "",
        applyDictionaryChanges: () => new Promise(() => {}),
        ...electronAPI,
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix });
  const store = await vite.ssrLoadModule("/stores/settingsStore.ts");
  try {
    await store.initializeSettings();
  } finally {
    const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
    await i18n.changeLanguage("en");
  }
  await new Promise((resolve) => setImmediate(resolve));
  return { ...globals, store };
}

test("a refused dictionary delta restores the stored list", async (t) => {
  const { store, storage } = await loadSettingsWindow(t, {
    cachePrefix: "openwhispr-settings-delta-refused-",
    electronAPI: {
      getDictionary: async () => ["LocalWhispr", "A's word"],
      getSnippets: async () => [],
      applyDictionaryChanges: async () => ({
        success: false,
        stale: true,
        added: 0,
        removed: 0,
      }),
    },
  });
  globalThis.window.electronAPI.getDictionary = async () => ["B's word"];

  store.useSettingsStore.getState().updateCustomDictionary({ add: ["A's edit"] });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(store.useSettingsStore.getState().customDictionary, ["B's word"]);
  assert.deepEqual(JSON.parse(storage.getItem("customDictionary")), ["B's word"]);
});
