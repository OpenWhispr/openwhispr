const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const MODEL = "qwen3.5-4b-q4_k_m";

const ALL_PROVIDERS = {
  _llmScopeKeysMigrated: "1",
  _dictationAgentSeeded: "1",
  cleanupMode: "providers",
  cleanupProvider: "openai",
  cleanupModel: "gpt-5-mini",
  dictationAgentMode: "providers",
  noteFormattingMode: "providers",
  chatAgentMode: "providers",
  translationMode: "providers",
};

const ON_PROVIDER = { mode: "providers", provider: "openai", model: "gpt-5-mini" };

async function loadStore(t, initialStorage, cachePrefix) {
  installBrowserGlobals(t, { initialStorage });
  const vite = await createRendererServer(t, {
    cachePrefix,
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
  });
  await vite.ssrLoadModule("/models/ModelRegistry.ts");
  const store = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const policy = await vite.ssrLoadModule("/helpers/localServerPolicy.js");
  return { ...store, ...policy };
}

test("typed chat on a local model keeps the server once cleanup moves to a provider", async (t) => {
  const s = await loadStore(
    t,
    {
      ...ALL_PROVIDERS,
      cleanupMode: "local",
      cleanupProvider: "qwen",
      cleanupModel: MODEL,
      chatAgentMode: "local",
      chatAgentProvider: "qwen",
      chatAgentModel: MODEL,
    },
    "openwhispr-local-server-prefs-chat-test-"
  );

  s.setResolvedLLMConfig("dictationCleanup", ON_PROVIDER);
  const needs = s.resolveLocalServerNeeds(s.selectLocalServerPrefs(s.useSettingsStore.getState()));

  assert.deepEqual(needs.models, [MODEL]);
  assert.equal(s.shouldStopLocalServer(needs, MODEL), false);
});

test("note formatting counts the local model it inherits from cleanup", async (t) => {
  const s = await loadStore(
    t,
    {
      ...ALL_PROVIDERS,
      cleanupMode: "local",
      cleanupProvider: "qwen",
      cleanupModel: MODEL,
      noteFormattingMode: "local",
    },
    "openwhispr-local-server-prefs-notes-test-"
  );

  const prefs = s.selectLocalServerPrefs(s.useSettingsStore.getState());

  assert.equal(prefs.noteFormattingMode, "local");
  assert.equal(prefs.noteFormattingModel, MODEL);
});

test("the server stops once the last local scope leaves", async (t) => {
  const s = await loadStore(
    t,
    { ...ALL_PROVIDERS, dictationAgentMode: "local", dictationAgentModel: MODEL },
    "openwhispr-local-server-prefs-last-test-"
  );

  s.setResolvedLLMConfig("dictationAgent", ON_PROVIDER);
  const needs = s.resolveLocalServerNeeds(s.selectLocalServerPrefs(s.useSettingsStore.getState()));

  assert.deepEqual(needs.models, []);
  assert.equal(s.shouldStopLocalServer(needs, MODEL), true);
});
