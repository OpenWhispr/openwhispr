const assert = require("node:assert/strict");
const test = require("node:test");
const { act } = require("react");
const { mountSettingsPanel } = require("../lib/settingsPanelHarness");
const { managedPolicy } = require("../helpers/harness/policyFixtures");

const PICKER = "/components/TranscriptionModelPicker.tsx";
const DOWNLOADS = {
  onWhisperDownloadProgress: () => () => {},
  onParakeetDownloadProgress: () => () => {},
};

const baseProps = (overrides = {}) => ({
  transcriptionContext: "dictation",
  selectedCloudProvider: "gemini",
  onCloudProviderSelect() {},
  selectedCloudModel: "gemini-transcribe-live-1",
  onCloudModelSelect() {},
  selectedLocalModel: "",
  onLocalModelSelect() {},
  useLocalWhisper: false,
  onModeChange() {},
  cloudTranscriptionBaseUrl: "",
  setCloudTranscriptionBaseUrl() {},
  mode: "cloud",
  ...overrides,
});

const mount = (t, { overrides, ...options } = {}) =>
  mountSettingsPanel(t, {
    module: PICKER,
    props: baseProps(overrides),
    electronAPI: DOWNLOADS,
    ...options,
  });

const hasText = (panel, text) =>
  panel.find(
    (node) =>
      node.props?.children === text ||
      (Array.isArray(node.props?.children) && node.props.children.includes(text))
  ).length > 0;

test("Gemini output mode selector shows in dictation context and persists selection", async (t) => {
  const panel = await mount(t, {
    secrets: { geminiApiKey: "gem-key" },
  });
  await panel.wait(0);

  assert.equal(hasText(panel, "transcription.gemini.mode"), true);
  assert.equal(hasText(panel, "transcription.gemini.smartDescription"), false);

  const select = panel.find(
    (node) => typeof node.props?.onValueChange === "function" && node.props?.value === "verbatim"
  );
  assert.equal(select.length, 1);

  await act(async () => {
    select[0].props.onValueChange("smart");
  });

  assert.equal(panel.state().geminiTranscriptionMode, "smart");
  assert.equal(hasText(panel, "transcription.gemini.smartDescription"), true);

  await act(async () => {
    select[0].props.onValueChange("verbatim");
  });
  assert.equal(panel.state().geminiTranscriptionMode, "verbatim");
  assert.equal(hasText(panel, "transcription.gemini.smartDescription"), false);
});

for (const transcriptionContext of ["meeting", "upload"]) {
  test(`Gemini output mode selector is hidden in ${transcriptionContext} context`, async (t) => {
    const panel = await mount(t, {
      secrets: { geminiApiKey: "gem-key" },
      overrides: { transcriptionContext },
    });
    await panel.wait(0);
    assert.equal(hasText(panel, "transcription.gemini.mode"), false);
  });
}

test("Gemini output mode selector is hidden when workspace policy disallows Gemini LLM", async (t) => {
  const panel = await mount(t, {
    secrets: { geminiApiKey: "gem-key" },
    policy: {
      status: "managed",
      policy: managedPolicy({
        transcription: { allowedModes: ["providers"], allowedByokProviders: ["gemini"] },
        llm: { allowedModes: ["local"] },
      }),
    },
  });
  await panel.wait(0);
  assert.equal(hasText(panel, "transcription.gemini.mode"), false);
});
