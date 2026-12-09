const assert = require("node:assert/strict");
const test = require("node:test");
const { mountSettingsPanel } = require("../lib/settingsPanelHarness");

const PICKER = "/components/TranscriptionModelPicker.tsx";
const PARAKEET = "parakeet-unified-en-0.6b";
const NANO = "cohere-transcribe-2.0-nano";
const installed = (model) => ({ model, success: true, downloaded: true });
const missing = (model) => ({ model, success: true, downloaded: false });

// The local picker open on the NVIDIA tab with `selected` committed, and `models` on disk.
async function mount(t, { selected = PARAKEET, context = "dictation", models }) {
  const selections = [];
  const panel = await mountSettingsPanel(t, {
    module: PICKER,
    props: {
      transcriptionContext: context,
      selectedCloudProvider: "openai",
      onCloudProviderSelect() {},
      selectedCloudModel: "",
      onCloudModelSelect() {},
      selectedLocalModel: selected,
      selectedLocalProvider: "nvidia",
      onLocalModelSelect: (model, provider) => selections.push({ model, provider }),
      useLocalWhisper: true,
      onModeChange() {},
      cloudTranscriptionBaseUrl: "",
      setCloudTranscriptionBaseUrl() {},
      mode: "local",
    },
    electronAPI: {
      onWhisperDownloadProgress: () => () => {},
      onParakeetDownloadProgress: () => () => {},
      listWhisperModels: async () => ({ success: true, models: [] }),
      listParakeetModels: async () => ({ success: true, models }),
    },
  });
  await panel.wait(0);
  return selections;
}

test("a deleted sherpa selection moves to another installed sherpa model", async (t) => {
  const selections = await mount(t, { models: [missing(PARAKEET), installed(NANO)] });
  // Cohere Transcribe 2 Nano runs on the Cohere route, not the NVIDIA one.
  assert.deepEqual(selections, [{ model: NANO, provider: "cohere" }]);
});

test("an installed sherpa selection is kept", async (t) => {
  const selections = await mount(t, { models: [installed(PARAKEET), installed(NANO)] });
  assert.deepEqual(selections, []);
});

test("a deleted sherpa selection stays when no other sherpa model is installed", async (t) => {
  const selections = await mount(t, { models: [missing(PARAKEET), missing(NANO)] });
  assert.deepEqual(selections, []);
});

test("a Whisper selection is not replaced by the sherpa list", async (t) => {
  const selections = await mount(t, {
    selected: "base",
    models: [missing(PARAKEET), installed(NANO)],
  });
  assert.deepEqual(selections, []);
});

test("Note Recording keeps its selection for the missing-model prompt", async (t) => {
  const selections = await mount(t, {
    context: "meeting",
    models: [missing(PARAKEET), installed(NANO)],
  });
  assert.deepEqual(selections, []);
});
