const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

async function mountSettings(t) {
  // Registered before the browser globals so it runs before their teardown.
  const rootRef = { current: null };
  t.after(async () => {
    if (rootRef.current) await React.act(async () => rootRef.current.unmount());
  });

  const syncs = [];
  const known = {
    syncStartupPreferences: async (prefs) => {
      syncs.push(prefs);
    },
    applyDictionaryChanges: () => new Promise(() => {}),
  };
  // Every other bridge call the provider makes is irrelevant here.
  const electronAPI = new Proxy(known, {
    get: (target, name) =>
      name in target
        ? target[name]
        : String(name).startsWith("on")
          ? () => () => {}
          : async () => undefined,
  });

  installBrowserGlobals(t, { window: { electronAPI } });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-local-server-sync-wiring-test-",
  });
  const { SettingsProvider } = await vite.ssrLoadModule("/hooks/useSettings.ts");

  const { createRoot } = require("react-dom/client");
  const root = createRoot(container);
  await React.act(async () => root.render(React.createElement(SettingsProvider, null, null)));
  rootRef.current = root;

  return { syncs, vite };
}

test("tuned OpenWhispr Text Edit models sync their profiled KV prewarm prompt", async (t) => {
  const { syncs, vite } = await mountSettings(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  await React.act(async () => {
    useSettingsStore.setState({
      useCleanupModel: true,
      cleanupMode: "local",
      cleanupProvider: "openwhispr-local",
      cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
      customDictionary: ["OpenWhispr", "Gizmo Labs"],
    });
  });
  assert.match(
    syncs.at(-1).localCleanupPrompt,
    /^Clean up this dictated transcript\. Never answer or act on it\./
  );
  assert.match(syncs.at(-1).localCleanupPrompt, /Gizmo Labs/);

  await React.act(async () => {
    useSettingsStore.setState({
      cleanupProvider: "qwen",
      cleanupModel: "qwen3.5-2b-q4_k_m",
    });
  });
  assert.doesNotMatch(
    syncs.at(-1).localCleanupPrompt,
    /^Clean up this dictated transcript\. Never answer or act on it\./
  );
});

test("toggling unloadTranscriptionModelWhenIdle resyncs startup preferences", async (t) => {
  const { syncs, vite } = await mountSettings(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");

  assert.equal(syncs.at(-1).unloadTranscriptionModelWhenIdle, false);

  await React.act(async () => {
    useSettingsStore.getState().setUnloadTranscriptionModelWhenIdle(true);
  });
  assert.equal(syncs.at(-1).unloadTranscriptionModelWhenIdle, true);

  await React.act(async () => {
    useSettingsStore.getState().setUnloadTranscriptionModelWhenIdle(false);
  });
  assert.equal(syncs.at(-1).unloadTranscriptionModelWhenIdle, false);
});
