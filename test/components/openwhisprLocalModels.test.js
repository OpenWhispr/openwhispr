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

test("OpenWhispr local provider uses the full-color desktop app icon", async (t) => {
  const vite = await renderer(t);
  const { getProviderIcon, isMonochromeProvider } =
    await vite.ssrLoadModule("/utils/providerIcons.ts");

  const speechIcon = getProviderIcon("openwhispr");
  const cleanupIcon = getProviderIcon("openwhispr-local");
  assert.ok(cleanupIcon, "cleanup icon registered");
  assert.equal(speechIcon, cleanupIcon, "both local surfaces share the desktop app icon");
  assert.equal(isMonochromeProvider("openwhispr"), false);
  assert.equal(isMonochromeProvider("openwhispr-local"), false);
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
