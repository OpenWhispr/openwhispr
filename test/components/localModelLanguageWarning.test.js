const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom } = require("../lib/settingsAuditHarness");

const en = require("../../src/locales/en/translation.json");
const ja = require("../../src/locales/ja/translation.json");
const ar = require("../../src/locales/ar/translation.json");

function translate(dict, key, params = {}) {
  return String(key.split(".").reduce((s, k) => s?.[k], dict) ?? key).replace(
    /\{\{(\w+)\}\}/g,
    (_, name) => params[name] ?? ""
  );
}

async function mountPicker(
  t,
  { dict = en, language = "en", electronAPI, policyAllowed = () => true, settings, pickerProps }
) {
  const { dom, container, render } = await mountAuditDom(t);
  globalThis.__langWarnI18n = {
    t: (key, params) => translate(dict, key, params),
    i18n: { language },
  };
  globalThis.__langWarnPolicyAllowed = policyAllowed;
  t.after(() => {
    delete globalThis.__langWarnI18n;
    delete globalThis.__langWarnPolicyAllowed;
  });

  dom.electronAPI = {
    getPlatform: () => "darwin",
    checkParakeetInstallation: async () => ({ supported: true, cohereOnnxSupported: true }),
    listWhisperModels: async () => ({ success: true, models: [] }),
    listParakeetModels: async () => ({ success: true, models: [] }),
    ...electronAPI,
  };

  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => globalThis.__langWarnI18n;`,
      "/i18n": `export const normalizeUiLanguage = value => value || "en"; export default { language: "en", changeLanguage: async () => {} };`,
      "/stores/settingsStore": `export * from "/stores/settingsStore.ts";`,
      "/hooks/usePolicy": `export const usePolicySnapshot = () => ({ status: "unmanaged" }); export const useAssemblyAiDictationCleanup = () => false; export const useByokTranscriptionModelAllowed = () => () => true;`,
      "/stores/policyRules": `export * from "/stores/policyRules.ts"; export const isLocalModelAllowedByPolicy = (_policy, _scope, modelId) => globalThis.__langWarnPolicyAllowed(modelId);`,
      "/hooks/useModelDownload": `export const LOCAL_MODELS_CHANGED_EVENT = "openwhispr-local-models-changed"; export const useModelDownload = () => ({ downloads: {}, downloadModel() {}, confirmDeleteModel() {}, deleteModel() {}, cancelDownload() {}, isDownloadingModel: () => false, isCancellingModel: () => false });`,
      "/hooks/useDialogs": `export const useDialogs = () => ({ confirmDialog: {}, showConfirmDialog() {}, hideConfirmDialog() {} });`,
      "/ui/dialog": `export const ConfirmDialog = () => null;`,
    },
  });

  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  useSettingsStore.setState({
    preferredLanguage: "auto",
    spokenLanguages: [],
    ...settings,
  });

  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  const draw = () =>
    render(
      React.createElement(Picker, {
        mode: "local",
        useLocalWhisper: true,
        selectedLocalModel: "tiny",
        selectedLocalProvider: "whisper",
        selectedCloudProvider: "openai",
        selectedCloudModel: "",
        onCloudProviderSelect() {},
        onCloudModelSelect() {},
        onModeChange() {},
        onLocalModelSelect() {},
        ...pickerProps,
      })
    );
  await draw();

  return { container, dom, draw, useSettingsStore };
}

function findCard(container, modelName) {
  const button = container.querySelector(`button[aria-label="${modelName}"]`);
  assert.ok(button, `expected card button for ${modelName}`);
  return { button, card: button.parentElement };
}

test("Whisper cards warn on Sarvam-only languages, link aria-describedby, and suppress on unavailable/policyBlocked cards", async (t) => {
  const { container, dom } = await mountPicker(t, {
    settings: { preferredLanguage: "or", spokenLanguages: [] },
    policyAllowed: (modelId) => modelId !== "small",
    electronAPI: {
      listWhisperModels: async () => ({
        success: true,
        models: [
          { model: "tiny", downloaded: true },
          { model: "base", downloaded: true, success: false },
          { model: "small", downloaded: true },
        ],
      }),
    },
  });

  const tiny = findCard(container, "Tiny");
  const warningId = tiny.button.getAttribute("aria-describedby");
  assert.ok(warningId, "available card button links warning via aria-describedby");
  const warning = dom.document.getElementById(warningId);
  assert.equal(warning?.textContent, "Doesn't support Odia");
  assert.equal(tiny.card.contains(warning), true);
  assert.equal(tiny.card.querySelector("[title*='Odia']"), null);

  const unavailableCard = findCard(container, "Base");
  assert.equal(unavailableCard.button.getAttribute("aria-describedby"), null);
  assert.equal(unavailableCard.card.textContent.includes("Doesn't support"), false);

  const blockedCard = findCard(container, "Small");
  assert.equal(blockedCard.button.getAttribute("aria-describedby"), null);
  assert.equal(blockedCard.card.textContent.includes("Doesn't support"), false);
});

test("Cohere v1 warns on non-English spoken languages under auto while Cohere v2 auto-detects without warning", async (t) => {
  const { container, dom } = await mountPicker(t, {
    settings: { preferredLanguage: "auto", spokenLanguages: ["en-US", "fr"] },
    pickerProps: {
      selectedLocalProvider: "cohere",
      selectedLocalModel: "cohere-transcribe-03-2026",
    },
    electronAPI: {
      listParakeetModels: async () => ({
        success: true,
        models: [
          { model: "cohere-transcribe-2.0-nano", downloaded: true },
          { model: "cohere-transcribe-2.0", downloaded: true },
          { model: "cohere-transcribe-03-2026", downloaded: true },
        ],
      }),
    },
  });

  const cohereV1 = findCard(container, "Cohere Transcribe 2B");
  const warningId = cohereV1.button.getAttribute("aria-describedby");
  assert.ok(warningId);
  assert.equal(dom.document.getElementById(warningId)?.textContent, "Doesn't support French");

  for (const name of ["Cohere Transcribe 2 Nano", "Cohere Transcribe 2"]) {
    const v2 = findCard(container, name);
    assert.equal(v2.button.getAttribute("aria-describedby"), null);
    assert.equal(v2.card.textContent.includes("Doesn't support"), false);
  }
});

test("renders localized language names in Japanese and Arabic without English names", async (t) => {
  const { container, draw } = await mountPicker(t, {
    dict: ja,
    language: "ja",
    settings: { preferredLanguage: "zh-CN", spokenLanguages: [] },
    pickerProps: {
      selectedLocalProvider: "nvidia",
      selectedLocalModel: "parakeet-unified-en-0.6b",
    },
    electronAPI: {
      listParakeetModels: async () => ({
        success: true,
        models: [{ model: "parakeet-unified-en-0.6b", downloaded: true }],
      }),
    },
  });
  const card = findCard(container, "Parakeet Unified EN 0.6B");
  assert.equal(card.card.querySelector("p")?.textContent, "中国語 (中国)には対応していません");

  globalThis.__langWarnI18n = {
    t: (key, params) => translate(ar, key, params),
    i18n: { language: "ar" },
  };
  await draw();
  assert.equal(card.card.querySelector("p")?.textContent, "لا يدعم الصينية (الصين)");
});
