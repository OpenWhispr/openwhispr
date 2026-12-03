const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const SAVED_ACCOUNTS = [{ email: "a@corp.com" }];

async function startSettings(
  t,
  { mcalGetConnectionStatus, storageListeners = [], electronAPI = {} }
) {
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      mcalAccounts: JSON.stringify(SAVED_ACCOUNTS),
      // Already holds the agent name, so startup writes no dictionary and
      // starts no cloud sync that would outlive the test's module server.
      customDictionary: '["OpenWhispr"]',
    },
    window: {
      addEventListener(type, listener) {
        if (type === "storage") storageListeners.push(listener);
      },
      electronAPI: {
        getOpenAIKey: async () => "",
        setDictionary: async () => {},
        mcalGetConnectionStatus,
        ...electronAPI,
      },
    },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-settings-mcal-accounts-test-",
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
  return { storage, useSettingsStore };
}

test("startup replaces the saved Microsoft accounts with main's, tenant ids included", async (t) => {
  const accounts = [
    { email: "a@corp.com", tenantId: "72f988bf-86f1-41af-91ab-2d7cd011db47" },
    { email: "me@outlook.com", tenantId: null },
  ];
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: true, accounts }),
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, accounts);
  assert.equal(useSettingsStore.getState().mcalConnected, true);
  assert.deepEqual(JSON.parse(storage.getItem("mcalAccounts")), accounts);
});

// Logins belong to the signed-in OpenWhispr account, so the saved list may be
// another account's.
test("an empty answer clears the saved Microsoft accounts", async (t) => {
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: false, accounts: [] }),
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, []);
  assert.equal(useSettingsStore.getState().mcalConnected, false);
  assert.deepEqual(JSON.parse(storage.getItem("mcalAccounts")), []);
});

test("an answer main couldn't read leaves the saved Microsoft accounts alone", async (t) => {
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: false, accounts: [], failed: true }),
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, SAVED_ACCOUNTS);
  assert.deepEqual(JSON.parse(storage.getItem("mcalAccounts")), SAVED_ACCOUNTS);
});

test("an account change main broadcasts replaces the saved calendar accounts", async (t) => {
  const listeners = {};
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: true, accounts: SAVED_ACCOUNTS }),
    electronAPI: {
      gcalGetConnectionStatus: async () => ({
        connected: true,
        accounts: [{ email: "a@gmail.com" }],
        email: "a@gmail.com",
      }),
      onGcalConnectionChanged: (callback) => {
        listeners.gcal = callback;
        return () => {};
      },
      onMcalConnectionChanged: (callback) => {
        listeners.mcal = callback;
        return () => {};
      },
    },
  });
  assert.deepEqual(useSettingsStore.getState().gcalAccounts, [{ email: "a@gmail.com" }]);

  listeners.gcal({ accounts: [] });
  listeners.mcal({ accounts: [] });
  assert.deepEqual(useSettingsStore.getState().gcalAccounts, []);
  assert.equal(useSettingsStore.getState().gcalConnected, false);
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, []);
  assert.deepEqual(JSON.parse(storage.getItem("gcalAccounts")), []);
  assert.deepEqual(JSON.parse(storage.getItem("mcalAccounts")), []);
});

test("a failed read leaves the saved Microsoft accounts alone", async (t) => {
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => {
      throw new Error("ipc down");
    },
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, SAVED_ACCOUNTS);
  assert.deepEqual(JSON.parse(storage.getItem("mcalAccounts")), SAVED_ACCOUNTS);
});

test("a draft target synced from another window is normalised", async (t) => {
  const storageListeners = [];
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: false, accounts: [] }),
    storageListeners,
  });
  const sync = (newValue) =>
    storageListeners.forEach((listener) =>
      listener({ key: "emailDraftTarget", newValue, storageArea: storage })
    );

  sync("gmail");
  assert.equal(useSettingsStore.getState().emailDraftTarget, "gmail");
  sync("yahoo");
  assert.equal(useSettingsStore.getState().emailDraftTarget, "auto");
});
