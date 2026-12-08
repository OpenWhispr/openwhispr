const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const path = require("node:path");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const noop = () => {};

async function renderer(t, windowProps = {}) {
  installBrowserGlobals(t, {
    window: {
      location: { search: "" },
      electronAPI: { getPlatform: () => "darwin" },
      ...windowProps,
    },
  });
  return createRendererServer(t, {
    cachePrefix: "openwhispr-local-models-test-",
    resolveAlias: { "@": path.resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": `export function useTranslation() { return { t(key) { return key; } }; }`,
    },
  });
}

async function render(vite, element) {
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  return renderToStaticMarkup(React.createElement(ToastProvider, null, element));
}

test("OpenWhispr leads local speech organizations and uses the full-color desktop app icon", async (t) => {
  const vite = await renderer(t);
  const {
    LOCAL_ASR_ORGANIZATIONS,
    getASRModelOrganization,
    getSelectedASROrganization,
    usesParakeetManager,
  } = await vite.ssrLoadModule("/helpers/localASROrganization.ts");
  const { getProviderIcon, isMonochromeProvider } =
    await vite.ssrLoadModule("/utils/providerIcons.ts");

  assert.deepEqual(
    LOCAL_ASR_ORGANIZATIONS.map((org) => org.id),
    ["openwhispr", "oruk", "whisper", "nvidia", "cohere"]
  );
  assert.equal(LOCAL_ASR_ORGANIZATIONS[0].name, "OpenWhispr");
  assert.equal(usesParakeetManager("openwhispr"), true);
  assert.equal(getASRModelOrganization("openwhispr-ribbon-1"), "openwhispr");
  assert.equal(getSelectedASROrganization("nvidia", "openwhispr-ribbon-1"), "openwhispr");
  assert.equal(getSelectedASROrganization("nvidia", ""), "nvidia");

  const speechIcon = getProviderIcon("openwhispr");
  const cleanupIcon = getProviderIcon("openwhispr-local");
  assert.ok(speechIcon, "speech icon registered");
  assert.equal(speechIcon, cleanupIcon, "both local surfaces share the desktop app icon");
  assert.equal(isMonochromeProvider("openwhispr"), false);
  assert.equal(isMonochromeProvider("openwhispr-local"), false);
});

test("all three transcription pickers open the OpenWhispr tab for Ribbon 1", async (t) => {
  const vite = await renderer(t);
  const { default: Picker } = await vite.ssrLoadModule("/components/TranscriptionModelPicker.tsx");
  for (const transcriptionContext of ["dictation", "upload", "meeting"]) {
    const markup = await render(
      vite,
      React.createElement(Picker, {
        transcriptionContext,
        selectedLocalProvider: "nvidia",
        selectedLocalModel: "openwhispr-ribbon-1",
        useLocalWhisper: true,
        onLocalModelSelect: noop,
        onModeChange: noop,
      })
    );
    assert.match(markup, />OpenWhispr</, transcriptionContext);
    assert.match(markup, />Ribbon 1</, transcriptionContext);
    assert.doesNotMatch(markup, />Orukeet</, transcriptionContext);
  }

  const cohereMarkup = await render(
    vite,
    React.createElement(Picker, {
      transcriptionContext: "dictation",
      selectedLocalProvider: "cohere",
      selectedLocalModel: "cohere-transcribe-2.0-nano",
      useLocalWhisper: true,
      onLocalModelSelect: noop,
      onModeChange: noop,
    })
  );
  assert.match(cohereMarkup, />Cohere Transcribe 2 Nano</);
  assert.match(cohereMarkup, />Cohere Transcribe 2</);
  assert.doesNotMatch(cohereMarkup, />Cohere Transcribe 2B</);
  // The picker renders through the app's real i18n, so the badge reads in English.
  assert.match(cohereMarkup, />Recommended</);

  const legacyCohereMarkup = await render(
    vite,
    React.createElement(Picker, {
      transcriptionContext: "dictation",
      selectedLocalProvider: "cohere",
      selectedLocalModel: "cohere-transcribe-03-2026",
      useLocalWhisper: true,
      onLocalModelSelect: noop,
      onModeChange: noop,
    })
  );
  assert.match(legacyCohereMarkup, />Cohere Transcribe 2B</);
  assert.match(legacyCohereMarkup, />Legacy</);
});

test("Dictation Cleanup puts OpenWhispr first and hides cleanup-only models from general LLM scopes", async (t) => {
  const vite = await renderer(t);
  const { default: ReasoningModelSelector } = await vite.ssrLoadModule(
    "/components/ReasoningModelSelector.tsx"
  );

  const cleanupMarkup = await render(
    vite,
    React.createElement(ReasoningModelSelector, {
      reasoningModel: "",
      setReasoningModel: noop,
      localReasoningProvider: "",
      setLocalReasoningProvider: noop,
      cloudReasoningBaseUrl: "",
      setCloudReasoningBaseUrl: noop,
      mode: "local",
      scope: "dictationCleanup",
    })
  );
  assert.match(cleanupMarkup, />OpenWhispr</);
  assert.match(cleanupMarkup, />OpenWhispr Text Edit 0\.8B</);
  assert.match(cleanupMarkup, />OpenWhispr Text Edit 2B</);
  assert.match(cleanupMarkup, />OpenWhispr Text Edit 4B</);
  assert.ok(
    cleanupMarkup.indexOf(">OpenWhispr<") < cleanupMarkup.indexOf(">Qwen<"),
    "OpenWhispr tab precedes Qwen in dictation cleanup"
  );

  for (const scope of [
    "dictationAgent",
    "chatIntelligence",
    "noteFormatting",
    "dictationTranslation",
  ]) {
    const otherMarkup = await render(
      vite,
      React.createElement(ReasoningModelSelector, {
        reasoningModel: "",
        setReasoningModel: noop,
        localReasoningProvider: "",
        setLocalReasoningProvider: noop,
        cloudReasoningBaseUrl: "",
        setCloudReasoningBaseUrl: noop,
        mode: "local",
        scope,
      })
    );
    assert.doesNotMatch(otherMarkup, />OpenWhispr Text Edit/, `${scope} omits cleanup-only models`);
    assert.match(otherMarkup, />Qwen</, `${scope} shows general local providers`);
  }
});
