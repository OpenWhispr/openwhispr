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
      gcalAccounts: JSON.stringify(SAVED_ACCOUNTS),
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
    assert.deepEqual(useSettingsStore.getState().gcalAccounts, []);
    assert.deepEqual(useSettingsStore.getState().mcalAccounts, []);
    await initializeSettings();
  } finally {
    const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
    await i18n.changeLanguage("en");
  }
  return { storage, useSettingsStore };
}

test("startup reads Microsoft accounts from main, tenant ids included", async (t) => {
  const accounts = [
    { email: "a@corp.com", tenantId: "72f988bf-86f1-41af-91ab-2d7cd011db47" },
    { email: "me@outlook.com", tenantId: null },
  ];
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: true, accounts }),
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, accounts);
  assert.equal(useSettingsStore.getState().mcalConnected, true);
  assert.equal(storage.getItem("mcalAccounts"), null);
});

// Logins belong to the signed-in OpenWhispr account, so the saved list may be
// another account's.
test("an empty answer clears the saved Microsoft accounts", async (t) => {
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: false, accounts: [] }),
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, []);
  assert.equal(useSettingsStore.getState().mcalConnected, false);
  assert.equal(storage.getItem("mcalAccounts"), null);
});

test("an unsuccessful read does not reveal the shared cache", async (t) => {
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => ({ connected: false, accounts: [], failed: true }),
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, []);
  assert.equal(storage.getItem("mcalAccounts"), null);
});

test("an account change main broadcasts replaces both calendar lists", async (t) => {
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
  assert.equal(storage.getItem("gcalAccounts"), null);
  assert.equal(storage.getItem("mcalAccounts"), null);
});

test("account changes during and after the startup reads win over stale replies", async (t) => {
  const listeners = {};
  const storageListeners = [];
  const current = [{ email: "current@example.com" }];
  const { storage, useSettingsStore } = await startSettings(t, {
    storageListeners,
    mcalGetConnectionStatus: async () => {
      listeners.mcal({ accounts: current });
      return { accounts: SAVED_ACCOUNTS };
    },
    electronAPI: {
      onGcalConnectionChanged: (callback) => (listeners.gcal = callback),
      onMcalConnectionChanged: (callback) => (listeners.mcal = callback),
      gcalGetConnectionStatus: async () => {
        listeners.gcal({ accounts: current });
        return { accounts: SAVED_ACCOUNTS };
      },
      gcalSetPrimaryOnly: async () => listeners.mcal({ accounts: [] }),
    },
  });
  for (const listener of storageListeners) {
    for (const key of ["gcalAccounts", "mcalAccounts"]) {
      listener({ key, newValue: JSON.stringify(SAVED_ACCOUNTS), storageArea: storage });
    }
  }
  assert.deepEqual(useSettingsStore.getState().gcalAccounts, current);
  assert.equal(useSettingsStore.getState().gcalEmail, current[0].email);
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, []);
  assert.equal(useSettingsStore.getState().mcalConnected, false);
});

test("an IPC error does not reveal the shared cache", async (t) => {
  const { storage, useSettingsStore } = await startSettings(t, {
    mcalGetConnectionStatus: async () => {
      throw new Error("ipc down");
    },
  });
  assert.deepEqual(useSettingsStore.getState().mcalAccounts, []);
  assert.equal(storage.getItem("mcalAccounts"), null);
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
