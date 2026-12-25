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
    checkParakeetInstallation: async () => ({
      supported: true,
      cohereOnnxSupported: true,
      runtimes: { offline: true, online: true },
    }),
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
      "/hooks/usePolicy": `export const usePolicySnapshot = () => ({ status: "unmanaged" }); export const useAssemblyAiDictationCleanup = () => false; export const useGeminiSmartModeAllowed = () => true; export const useByokTranscriptionModelAllowed = () => () => true;`,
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

function findLanguageBanners(container) {
  return [...container.querySelectorAll('[role="status"]:not(.sr-only)')];
}

test("Whisper shows one tab banner with no provider buttons when no local model supports Odia, and hides Recommended", async (t) => {
  const { container } = await mountPicker(t, {
    settings: { preferredLanguage: "or", spokenLanguages: [] },
    electronAPI: {
      listWhisperModels: async () => ({
        success: true,
        models: [
          { model: "tiny", downloaded: true },
          { model: "base", downloaded: true },
          { model: "small", downloaded: false },
        ],
      }),
    },
  });

  const banners = findLanguageBanners(container);
  assert.equal(banners.length, 1);
  assert.equal(banners[0].textContent, "No local models support Odia.");
  assert.equal(banners[0].querySelectorAll("button").length, 0);

  const base = findCard(container, "Base");
  assert.equal(base.button.getAttribute("aria-describedby"), null);
  assert.equal(base.card.textContent.includes("Recommended"), false);
  assert.equal(base.card.textContent.includes("Doesn't support"), false);
});

test("banner ranks compatible providers as OpenWhispr -> Oruk -> NVIDIA -> OpenAI -> Cohere and caps at 2 buttons", async (t) => {
  const { container } = await mountPicker(t, {
    settings: { preferredLanguage: "ru", spokenLanguages: [] },
    pickerProps: {
      selectedLocalProvider: "cohere",
      selectedLocalModel: "cohere-transcribe-2.0-nano",
    },
    electronAPI: {
      listParakeetModels: async () => ({
        success: true,
        models: [{ model: "cohere-transcribe-2.0-nano", downloaded: true }],
      }),
    },
  });

  const banner = findLanguageBanners(container)[0];
  assert.ok(banner);
  assert.deepEqual(
    [...banner.querySelectorAll("button")].map((b) => b.textContent),
    ["Try OpenWhispr", "Try Oruk"]
  );
});

test("NVIDIA banner offers OpenAI and Cohere for Simplified Chinese, respects Cohere ONNX and offline runtime capabilities, and switches tabs on click", async (t) => {
  const { container } = await mountPicker(t, {
    settings: { preferredLanguage: "zh-CN", spokenLanguages: [] },
    pickerProps: {
      selectedLocalProvider: "nvidia",
      selectedLocalModel: "parakeet-tdt-0.6b-v3",
    },
    electronAPI: {
      checkParakeetInstallation: async () => ({
        supported: true,
        cohereOnnxSupported: true,
        runtimes: { offline: false, online: true },
      }),
      listWhisperModels: async () => ({
        success: true,
        models: [{ model: "base", downloaded: true }],
      }),
      listParakeetModels: async () => ({
        success: true,
        models: [
          { model: "parakeet-tdt-0.6b-v3", downloaded: true },
          { model: "parakeet-unified-en-0.6b", downloaded: true },
        ],
      }),
    },
  });

  const banner = findLanguageBanners(container)[0];
  assert.ok(banner);
  assert.ok(banner.textContent.includes("NVIDIA models don't support Simplified Chinese."));
  assert.deepEqual(
    [...banner.querySelectorAll("button")].map((b) => b.textContent),
    ["Try OpenAI", "Try Cohere"]
  );

  await React.act(async () => banner.querySelector("button").click());
  assert.equal(findLanguageBanners(container).length, 0);
  assert.ok(container.querySelector('button[aria-label="Base"]'));
});

test("banner omits offline-only providers (including models omitting runtime) when runtimes.offline is false", async (t) => {
  const { container } = await mountPicker(t, {
    settings: { preferredLanguage: "sv", spokenLanguages: [] },
    pickerProps: {
      selectedLocalProvider: "cohere",
      selectedLocalModel: "cohere-transcribe-2.0-nano",
    },
    electronAPI: {
      checkParakeetInstallation: async () => ({
        supported: true,
        cohereOnnxSupported: true,
        runtimes: { offline: false, online: true },
      }),
      listParakeetModels: async () => ({
        success: true,
        models: [{ model: "cohere-transcribe-2.0-nano", downloaded: true }],
      }),
    },
  });

  const banner = findLanguageBanners(container)[0];
  assert.ok(banner);
  assert.deepEqual(
    [...banner.querySelectorAll("button")].map((b) => b.textContent),
    ["Try OpenAI"]
  );
});

test("banner omits Cohere for Simplified Chinese when cohereOnnxSupported is false", async (t) => {
  const { container } = await mountPicker(t, {
    settings: { preferredLanguage: "zh-CN", spokenLanguages: [] },
    pickerProps: {
      selectedLocalProvider: "nvidia",
      selectedLocalModel: "parakeet-tdt-0.6b-v3",
    },
    electronAPI: {
      checkParakeetInstallation: async () => ({
        supported: true,
        cohereOnnxSupported: false,
        runtimes: { offline: true, online: true },
      }),
      listParakeetModels: async () => ({
        success: true,
        models: [{ model: "parakeet-tdt-0.6b-v3", downloaded: true }],
      }),
    },
  });

  const banner = findLanguageBanners(container)[0];
  assert.ok(banner);
  assert.deepEqual(
    [...banner.querySelectorAll("button")].map((b) => b.textContent),
    ["Try OpenAI"]
  );
});

test("all-incompatible tab with differing unsupported subsets falls back to accurate per-card warnings instead of a misleading banner", async (t) => {
  const { container, dom } = await mountPicker(t, {
    settings: { preferredLanguage: "auto", spokenLanguages: ["fr", "zh-CN"] },
    pickerProps: {
      selectedLocalProvider: "nvidia",
      selectedLocalModel: "parakeet-tdt-0.6b-v3",
    },
    electronAPI: {
      listParakeetModels: async () => ({
        success: true,
        models: [
          { model: "parakeet-tdt-0.6b-v3", downloaded: true },
          { model: "parakeet-unified-en-0.6b", downloaded: true },
        ],
      }),
    },
  });

  assert.equal(findLanguageBanners(container).length, 0);

  const tdt = findCard(container, "Parakeet TDT 0.6B");
  const tdtWarnId = tdt.button.getAttribute("aria-describedby");
  assert.equal(
    dom.document.getElementById(tdtWarnId)?.textContent,
    "Doesn't support Simplified Chinese"
  );

  const enOnly = findCard(container, "Parakeet Unified EN 0.6B");
  const enWarnId = enOnly.button.getAttribute("aria-describedby");
  assert.equal(
    dom.document.getElementById(enWarnId)?.textContent,
    "Doesn't support French and Simplified Chinese"
  );
});

test("mixed tabs omit the banner, keep compatible cards clean, link aria-describedby on incompatible cards, and suppress on unavailable/policyBlocked cards", async (t) => {
  const { container, dom } = await mountPicker(t, {
    settings: { preferredLanguage: "fr", spokenLanguages: [] },
    policyAllowed: (modelId) => modelId !== "nemotron-speech-streaming-en-0.6b",
    pickerProps: {
      selectedLocalProvider: "nvidia",
      selectedLocalModel: "parakeet-tdt-0.6b-v3",
    },
    electronAPI: {
      listParakeetModels: async () => ({
        success: true,
        models: [
          { model: "parakeet-tdt-0.6b-v3", downloaded: true },
          { model: "parakeet-unified-en-0.6b", downloaded: true },
          { model: "parakeet-tdt-110m-en", downloaded: true, success: false },
          { model: "nemotron-speech-streaming-en-0.6b", downloaded: true },
        ],
      }),
    },
  });

  assert.equal(findLanguageBanners(container).length, 0);

  const compatible = findCard(container, "Parakeet TDT 0.6B");
  assert.equal(compatible.button.getAttribute("aria-describedby"), null);
  assert.equal(compatible.card.textContent.includes("Doesn't support"), false);

  const incompatible = findCard(container, "Parakeet Unified EN 0.6B");
  const warningId = incompatible.button.getAttribute("aria-describedby");
  assert.ok(warningId);
  assert.equal(dom.document.getElementById(warningId)?.textContent, "Doesn't support French");

  const unavailable = findCard(container, "Parakeet TDT 110M EN");
  assert.equal(unavailable.button.getAttribute("aria-describedby"), null);

  const blocked = findCard(container, "Nemotron Speech Streaming EN 0.6B");
  assert.equal(blocked.button.getAttribute("aria-describedby"), null);
});

test("Cohere v1 warns per card on non-English spoken languages under auto while Cohere v2 stays clean with Recommended", async (t) => {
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

  assert.equal(findLanguageBanners(container).length, 0);

  const cohereV1 = findCard(container, "Cohere Transcribe 2B");
  const warningId = cohereV1.button.getAttribute("aria-describedby");
  assert.ok(warningId);
  assert.equal(dom.document.getElementById(warningId)?.textContent, "Doesn't support French");

  const nano = findCard(container, "Cohere Transcribe 2 Nano");
  assert.equal(nano.button.getAttribute("aria-describedby"), null);
  assert.equal(nano.card.textContent.includes("Recommended"), true);
});

test("renders localized script names in Japanese and Arabic banners", async (t) => {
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

  assert.ok(
    findLanguageBanners(container)[0]?.textContent.includes(
      "NVIDIA のモデルは簡体中国語に対応していません。"
    )
  );

  globalThis.__langWarnI18n = {
    t: (key, params) => translate(ar, key, params),
    i18n: { language: "ar" },
  };
  await draw();
  assert.ok(
    findLanguageBanners(container)[0]?.textContent.includes("نماذج NVIDIA لا تدعم الصينية المبسطة.")
  );
});
