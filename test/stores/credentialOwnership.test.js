const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { createFakeSecretApi } = require("../lib/fakeSecretApi");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
const timeoutMockTrackers = new WeakSet();

async function load(t, api, initialStorage = {}) {
  installBrowserGlobals(t, {
    initialStorage: { _dictationAgentSeeded: "1", ...initialStorage },
    window: { electronAPI: api, dispatchEvent() {} },
  });
  const vite = await createRendererServer(t, {
    mockModules: {
      "/i18n": `export const normalizeUiLanguage = value => value || "en"; export default {language: "en", changeLanguage: async () => {}};`,
      "/utils/agentName": `export const ensureAgentNameInDictionary = () => {};`,
      "/utils/logger": `export default {warn() {}, debug() {}, error() {}, info() {}};`,
      "/services/ReasoningService": `export default {clearApiKeyCache() {}};`,
    },
  });
  const mod = await vite.ssrLoadModule("/stores/settingsStore.ts");
  if (!timeoutMockTrackers.has(t.mock)) {
    timeoutMockTrackers.add(t.mock);
    const timeout = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (fn, delay, ...args) =>
      timeout(delay === 1000 ? () => {} : fn, delay === 1000 ? 0 : delay, ...args)
    );
  }
  return mod;
}

test("startup hydration and awaited migration never overwrite newer edits/clears or independent fields", async (t) => {
  const read = deferred(),
    migration = deferred();
  const writes = [];
  let notifications = 0,
    reads = 0;
  const { api } = createFakeSecretApi({
    onSave: (field, key) => {
      writes.push({ field, key });
      return { success: true };
    },
  });
  Object.assign(api, {
    syncNotificationPreferences: async () => notifications++,
    getOpenAIKey: () => {
      reads++;
      return read.promise;
    },
    getAnthropicKey: async () => "fake-independent",
    getGeminiKey: async () => "fake-old-gemini",
    getAzureApiKey: async () => "fake-old-azure",
    saveAzureApiKey: async (key) => {
      writes.push({ field: "azureApiKey", key });
      return { success: true };
    },
    saveNoteFormattingCustomKey: (key) => {
      writes.push({ field: "noteFormattingCustomApiKey", key });
      return key === "fake-legacy" ? migration.promise : Promise.resolve({ success: true });
    },
  });
  const { useSettingsStore: store, initializeSettings } = await load(t, api, {
    noteFormattingCustomApiKey: "fake-legacy",
  });
  const init = initializeSettings();
  await Promise.resolve();
  assert.equal(notifications, 1, "startup preferences precede key reads");
  store.getState().setOpenaiApiKey("fake-new-openai");
  store.getState().setGeminiApiKey("");
  store.getState().setAzureApiKey("fake-new-azure");
  read.resolve("fake-old-openai");
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(
    writes.some((w) => w.key === "fake-legacy"),
    "migration is actually pending"
  );
  store.getState().setNoteFormattingCustomApiKey("fake-new-scope");
  migration.resolve({ success: true });
  await init;
  assert.equal(store.getState().openaiApiKey, "fake-new-openai");
  assert.equal(store.getState().geminiApiKey, "");
  assert.equal(store.getState().azureApiKey, "fake-new-azure");
  assert.equal(store.getState().noteFormattingCustomApiKey, "fake-new-scope");
  assert.equal(store.getState().anthropicApiKey, "fake-independent");
  assert.ok(writes.some((w) => w.field === "geminiApiKey" && w.key === ""));
  assert.ok(
    writes.some((w) => w.field === "noteFormattingCustomApiKey" && w.key === "fake-new-scope")
  );
  await initializeSettings();
  assert.equal(reads, 1, "startup replay does not repeat reads or migration writes");

  // A rejected getter cannot clobber an edit made during hydration; rides its own store instance.
  const failedRead = deferred();
  const { useSettingsStore: failedStore, initializeSettings: failedInitializeSettings } =
    await load(t, {
      getOpenAIKey: () => failedRead.promise,
      saveOpenAIKey: async () => ({ success: true }),
    });
  const failedInit = failedInitializeSettings();
  await Promise.resolve();
  failedStore.getState().setOpenaiApiKey("fake-new");
  failedRead.reject(new Error("fake getter failure"));
  await failedInit;
  assert.equal(failedStore.getState().openaiApiKey, "fake-new");
});

test("failed or rejecting secure migration keeps the legacy copy recoverable without aborting hydration", async (t) => {
  const api = {
    getOpenAIKey: async () => "fake-openai",
    getNoteFormattingCustomKey: async () => "",
    saveNoteFormattingCustomKey: async () => ({ success: false }),
    getTranslationCustomKey: async () => "",
    saveTranslationCustomKey: async () => {
      throw new Error("fake IPC rejection");
    },
    getChatAgentCustomKey: async () => "",
    saveChatAgentCustomKey: async () => ({ success: true }),
  };
  const { useSettingsStore: store, initializeSettings } = await load(t, api, {
    noteFormattingCustomApiKey: "fake-recoverable",
    translationCustomApiKey: "fake-rejected-recoverable",
    chatAgentCustomApiKey: "fake-migrated-after-rejection",
    openaiApiKey: "fake-stale-plaintext",
  });
  await initializeSettings();
  assert.equal(localStorage.getItem("noteFormattingCustomApiKey"), "fake-recoverable");
  assert.equal(localStorage.getItem("translationCustomApiKey"), "fake-rejected-recoverable");
  assert.equal(localStorage.getItem("chatAgentCustomApiKey"), null);
  assert.equal(store.getState().chatAgentCustomApiKey, "fake-migrated-after-rejection");
  assert.equal(store.getState().openaiApiKey, "fake-openai", "other secrets still hydrate");
  assert.equal(localStorage.getItem("openaiApiKey"), null, "migrated stale copies are swept");
});

test("self-broadcast during scope-key migration preserves migrated value and seeds dictationAgentCustomApiKey", async (t) => {
  const values = new Map();
  const saved = [];
  const { api, listeners, versions } = createFakeSecretApi({
    values,
    onSave: async (field, key) => {
      saved.push({ field, key });
      values.set(field, key);
      const version = (versions.get(field) ?? 0) + 1;
      versions.set(field, version);
      // Mirror environment.js: broadcast synchronously before the IPC invoke resolves.
      for (const callback of listeners) callback({ key: field, version });
      return { success: true };
    },
  });
  const { useSettingsStore: store, initializeSettings } = await load(t, api, {
    _dictationAgentSeeded: "key-pending",
    chatAgentCustomApiKey: "fake-legacy-chat-key",
  });
  await initializeSettings();
  assert.equal(store.getState().chatAgentCustomApiKey, "fake-legacy-chat-key");
  assert.equal(
    store.getState().dictationAgentCustomApiKey,
    "fake-legacy-chat-key",
    "dictation agent inherits the just-migrated chat agent custom key"
  );
  assert.ok(
    saved.some(
      (entry) =>
        entry.field === "dictationAgentCustomApiKey" && entry.key === "fake-legacy-chat-key"
    )
  );
  assert.equal(localStorage.getItem("_dictationAgentSeeded"), "1");
  assert.equal(localStorage.getItem("chatAgentCustomApiKey"), null);
});

test("scope-key migration preserves ownership when main version is already > 0 and does not latch key-pending on failure", async (t) => {
  const values = new Map();
  const { api, listeners, versions } = createFakeSecretApi({
    values,
    onSave: async (field, key) => {
      values.set(field, key);
      const version = (versions.get(field) ?? 4) + 1;
      versions.set(field, version);
      for (const callback of listeners) callback({ key: field, version });
      return { success: true, version };
    },
  });
  const { useSettingsStore: store, initializeSettings } = await load(t, api, {
    _dictationAgentSeeded: "key-pending",
    chatAgentCustomApiKey: "fake-high-version-legacy",
  });
  await initializeSettings();
  assert.equal(store.getState().chatAgentCustomApiKey, "fake-high-version-legacy");
  assert.equal(store.getState().dictationAgentCustomApiKey, "fake-high-version-legacy");
  assert.equal(localStorage.getItem("_dictationAgentSeeded"), "1");

  // If seeding dictationAgentCustomApiKey fails IPC publication, keep key-pending unlatched.
  const failingApi = {
    getChatAgentCustomKey: async () => "fake-chat-key",
    getDictationAgentCustomKey: async () => "",
    saveDictationAgentCustomKey: async () => {
      throw new Error("fake seed IPC failure");
    },
  };
  const { initializeSettings: initFailingSeed } = await load(t, failingApi, {
    _dictationAgentSeeded: "key-pending",
  });
  await initFailingSeed();
  assert.equal(localStorage.getItem("_dictationAgentSeeded"), "key-pending");

  // Disk persistence failure while seeding also keeps key-pending unlatched.
  const diskFailApi = {
    getChatAgentCustomKey: async () => "fake-chat-key",
    getDictationAgentCustomKey: async () => "",
    saveDictationAgentCustomKey: async () => ({ success: false, code: "SECRET_PERSIST_FAILED" }),
  };
  const { initializeSettings: initDiskFailSeed } = await load(t, diskFailApi, {
    _dictationAgentSeeded: "key-pending",
  });
  await initDiskFailSeed();
  assert.equal(localStorage.getItem("_dictationAgentSeeded"), "key-pending");

  // An already-configured Voice Assistant key must never be overwritten on retry.
  let overwriteWrites = 0;
  const existingDictationApi = {
    getChatAgentCustomKey: async () => "fake-chat-key",
    getDictationAgentCustomKey: async () => "fake-existing-dictation-key",
    saveDictationAgentCustomKey: async () => {
      overwriteWrites++;
      return { success: true };
    },
  };
  const { useSettingsStore: existingStore, initializeSettings: initExisting } = await load(
    t,
    existingDictationApi,
    { _dictationAgentSeeded: "key-pending" }
  );
  await initExisting();
  assert.equal(existingStore.getState().dictationAgentCustomApiKey, "fake-existing-dictation-key");
  assert.equal(overwriteWrites, 0);
  assert.equal(localStorage.getItem("_dictationAgentSeeded"), "1");
});

test("header publications preserve local empty rows and apply peer edits per speech surface", async (t) => {
  let notify;
  let published = "";
  const api = {
    onSecretKeyChanged: (callback) => {
      notify = callback;
      return () => {};
    },
    getSelfHostedSttHeaders: async () => published,
    saveSelfHostedSttHeaders: async (value) => {
      published = value;
      return { success: true };
    },
  };
  const { useSettingsStore: store, initializeSettings } = await load(t, api);
  await initializeSettings();
  const refresh = async (version) => {
    notify({ key: "selfHostedSttHeaders", version });
    await new Promise((resolve) => setImmediate(resolve));
  };
  const blank = { name: "", value: "" };
  const header = { name: "X-Dictation", value: "initial" };
  const upload = [{ name: "X-Upload", value: "new" }];
  store.getState().setSelfHostedSttHeaders("dictation", [header, blank]);
  await refresh(1);
  assert.deepEqual(JSON.parse(published), { dictation: [header], upload: [], meeting: [] });
  assert.deepEqual(store.getState().selfHostedSttHeaders.dictation, [header, blank]);
  published = JSON.stringify({ dictation: [header], upload });
  await refresh(2);
  assert.deepEqual(store.getState().selfHostedSttHeaders, {
    dictation: [header, blank],
    upload,
    meeting: [],
  });
  published = "";
  await refresh(3);
  assert.deepEqual(store.getState().selfHostedSttHeaders, {
    dictation: [],
    upload: [],
    meeting: [],
  });
});

test("metadata refresh accepts only current field/version/read ownership and never persists secrets in localStorage", async (t) => {
  let listener;
  const api = {
    onSecretKeyChanged: (callback) => {
      listener = callback;
      return () => {};
    },
    getOpenAIKey: async () => "fake-initial",
    saveOpenAIKey: async () => ({ success: true }),
  };
  const { useSettingsStore: store, initializeSettings } = await load(t, api);
  await initializeSettings();
  const reads = [];
  api.getOpenAIKey = () => new Promise((resolve) => reads.push(resolve));
  listener({ key: "openaiApiKey", version: 1 });
  await Promise.resolve();
  await Promise.resolve();
  listener({ key: "openaiApiKey", version: 2 });
  await Promise.resolve();
  await Promise.resolve();
  reads[1]("fake-newer");
  await Promise.resolve();
  await Promise.resolve();
  reads[0]("fake-obsolete");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(store.getState().openaiApiKey, "fake-newer");
  listener({ key: "openaiApiKey", version: 3 });
  await Promise.resolve();
  await Promise.resolve();
  store.getState().setOpenaiApiKey("");
  reads[2]("fake-before-clear");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(store.getState().openaiApiKey, "");
  listener({ key: "unknown", version: 4 });
  listener({ key: "openaiApiKey", version: 1 });
  assert.equal(reads.length, 3);
  assert.equal(localStorage.getItem("openaiApiKey"), null);
});
