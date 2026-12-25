const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

const en = require("../../src/locales/en/translation.json");

const noop = () => {};

async function setupPicker(t) {
  const { dom, container, render } = await mountAuditDom(t);
  dom.electronAPI = new Proxy(
    {
      getPlatform: () => "darwin",
      getModelDownloadState: async () => null,
      listWhisperModels: async () => ({
        success: true,
        models: [{ model: "turbo", downloaded: true }],
      }),
      listParakeetModels: async () => ({ success: true, models: [] }),
      whisperGpuStatus: async () => ({ cuda: {}, vulkan: {} }),
    },
    {
      get: (target, name) =>
        name in target
          ? target[name]
          : String(name).startsWith("on")
            ? () => () => {}
            : async () => undefined,
    }
  );
  const vite = await createRendererServer(t, {
    cachePrefix: "whisper-idle-unload-toggle-test-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
  });
  const [
    { default: Picker },
    { ToastProvider },
    { usePolicyStore },
    { useSettingsStore, initializeSettings },
  ] = await Promise.all([
    vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx"),
    vite.ssrLoadModule("/components/ui/Toast.tsx"),
    vite.ssrLoadModule("/stores/policyStore.ts"),
    vite.ssrLoadModule("/stores/settingsStore.ts"),
  ]);
  const renderPicker = (props) =>
    render(React.createElement(ToastProvider, null, React.createElement(Picker, props)));
  return { dom, container, renderPicker, usePolicyStore, useSettingsStore, initializeSettings };
}

test("Unload model when idle toggle renders only for local Whisper with an accessible label, toggles settings, and hides under policy denial", async (t) => {
  const { dom, container, renderPicker, usePolicyStore, useSettingsStore } = await setupPicker(t);
  const label = en.transcription.unloadWhenIdle.label;
  const help = en.transcription.unloadWhenIdle.help;

  await renderPicker({
    transcriptionContext: "dictation",
    selectedLocalProvider: "whisper",
    selectedLocalModel: "turbo",
    useLocalWhisper: true,
    onLocalModelSelect: noop,
    onModeChange: noop,
    afterLocalModels: React.createElement(
      "div",
      { "data-testid": "live-preview-slot" },
      "Live Transcription Preview"
    ),
  });

  const previewSlot = container.querySelector('[data-testid="live-preview-slot"]');
  const toggle = container.querySelector(`button[role="switch"][aria-label="${label}"]`);
  assert.ok(previewSlot, "renders afterLocalModels slot");
  assert.ok(toggle, "switch renders with accessible aria-label");
  assert.ok(
    Boolean(previewSlot.compareDocumentPosition(toggle) & dom.Node.DOCUMENT_POSITION_FOLLOWING),
    "idle-unload switch appears below Live Transcription Preview"
  );
  assert.match(previewSlot.parentElement.className, /\bpt-2\b/, "preserves 16px top spacing");
  assert.equal(toggle.getAttribute("aria-checked"), "false");
  assert.ok(container.textContent.includes(help), "renders help description");

  await React.act(async () => {
    toggle.click();
  });
  assert.strictEqual(useSettingsStore.getState().unloadTranscriptionModelWhenIdle, true);
  assert.equal(toggle.getAttribute("aria-checked"), "true");

  // Non-Whisper local providers must not show the Whisper idle-unload switch.
  for (const provider of ["nvidia", "cohere"]) {
    await renderPicker({
      transcriptionContext: "dictation",
      selectedLocalProvider: provider,
      selectedLocalModel: provider === "cohere" ? "cohere-transcribe-2.0" : "parakeet-tdt-0.6b-v3",
      useLocalWhisper: true,
      onLocalModelSelect: noop,
      onModeChange: noop,
    });
    assert.equal(
      container.querySelector(`button[role="switch"][aria-label="${label}"]`),
      null,
      provider
    );
  }

  // Managed workspace policy allowing only Parakeet (blocking all Whisper models) hides the toggle.
  await React.act(async () => {
    usePolicyStore.setState({
      status: "managed",
      policy: {
        transcription: {
          allowedModes: ["local"],
          allowedByokProviders: [],
          allowedLocalModels: ["parakeet-tdt-0.6b-v3"],
        },
        llm: {
          allowedModes: ["local"],
          allowedByokProviders: [],
        },
        features: {
          screenContextEnabled: true,
        },
      },
    });
  });
  await renderPicker({
    transcriptionContext: "dictation",
    selectedLocalProvider: "whisper",
    selectedLocalModel: "turbo",
    useLocalWhisper: true,
    onLocalModelSelect: noop,
    onModeChange: noop,
  });
  const activeWhisperTab = container.querySelector(
    'button[data-tab-id="whisper"][aria-pressed="true"]'
  );
  assert.ok(activeWhisperTab, "Whisper tab stays active because an installed model is present");
  assert.equal(
    container.querySelector(`button[role="switch"][aria-label="${label}"]`),
    null,
    "hidden when all Whisper models are blocked by policy"
  );
});

test("unloadTranscriptionModelWhenIdle parses as a boolean across cross-window storage events", async (t) => {
  const { dom, useSettingsStore, initializeSettings } = await setupPicker(t);
  await initializeSettings();

  assert.strictEqual(useSettingsStore.getState().unloadTranscriptionModelWhenIdle, false);
  dom.dispatchEvent(
    new dom.StorageEvent("storage", {
      key: "unloadTranscriptionModelWhenIdle",
      newValue: "true",
      storageArea: dom.localStorage,
    })
  );
  assert.strictEqual(useSettingsStore.getState().unloadTranscriptionModelWhenIdle, true);

  dom.dispatchEvent(
    new dom.StorageEvent("storage", {
      key: "unloadTranscriptionModelWhenIdle",
      newValue: "false",
      storageArea: dom.localStorage,
    })
  );
  assert.strictEqual(useSettingsStore.getState().unloadTranscriptionModelWhenIdle, false);
});
