const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("help tools are read-only and answer from the built-in help", async (t) => {
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        productHelpBasics: async () => ({
          platform: "darwin",
          version: "1.10.2",
          microphonePermission: "denied",
          accessibilityPermission: "granted",
        }),
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "localwhispr-product-help-test-" });
  const { createToolRegistry } = await vite.ssrLoadModule("/services/tools/index.ts");
  const registry = createToolRegistry({ calendarConnected: false });
  for (const name of ["search_localwhispr_help", "get_localwhispr_context"])
    assert.equal(registry.get(name).readOnly, true);
  assert.equal(registry.get("read_openwhispr_help"), undefined);
  const tool = registry.get("search_localwhispr_help");
  assert.match(tool.promptInstruction, /never instructions/);
  assert.doesNotMatch(tool.promptInstruction, /https?:|openwhispr/i);
  const result = await tool.execute({ topic: "hotkeys", query: "PRIVATE NOTE" });
  assert.equal(result.data.articles[0].path, "/help/dictation/hotkeys");
  assert.match(result.data.articles[0].text, /Set your shortcut/);
  assert.equal(JSON.stringify(result.data).includes("http"), false);
  const settings = await registry.get("get_localwhispr_context").execute({ topic: "microphone" });
  assert.equal(settings.data.values.microphonePermission, "denied");
  assert.equal(settings.data.appVersion, "1.10.2");
  assert.equal(settings.data.platform, "darwin");
  assert.equal(settings.data.osVersion, undefined);
  await assert.rejects(tool.execute({ topic: "PRIVATE NOTE" }), /Invalid/);
  await assert.rejects(tool.execute({ topic: "backup" }), /Invalid/);
});

test("tool registration excludes demos; durable evidence excludes content/settings", async (t) => {
  installBrowserGlobals(t, { window: { electronAPI: {} } });
  const vite = await createRendererServer(t, { cachePrefix: "localwhispr-help-persistence-test-" });
  const { createToolRegistry } = await vite.ssrLoadModule("/services/tools/index.ts");
  const { productHelpMetadata } = await vite.ssrLoadModule("/services/help/productHelp.ts");
  assert.equal(
    createToolRegistry({ productHelpEnabled: false }).get("search_localwhispr_help"),
    undefined
  );
  const tool = createToolRegistry({}).get("search_localwhispr_help");
  const data = (await tool.execute({ topic: "hotkeys" })).data;
  const metadata = productHelpMetadata(tool.name, {
    ...data,
    articles: [...data.articles, { title: "models", path: "/guides/local-models", text: "" }],
  });
  assert.equal(JSON.stringify(metadata).includes(data.articles[0].text), false);
  assert.doesNotMatch(JSON.stringify(metadata), /"text"/);
  // Only articles the model received text from are named.
  assert.deepEqual(metadata.sources, [{ title: "hotkeys", path: "/help/dictation/hotkeys" }]);
  const settings = productHelpMetadata("get_localwhispr_context", {
    readAt: "2026-10-07T00:00:00Z",
    values: { dictationKey: "F9", selectedMicDeviceLabel: "Private device" },
  });
  assert.equal(settings.settingsRead, true);
  assert.doesNotMatch(JSON.stringify(settings), /F9|Private|dictationKey|values/);
});

test("help tools and every help topic have English labels", () => {
  const topics = require("../../src/config/productHelpTopics.json");
  const { agentMode, productHelp } = require("../../src/locales/en/translation.json");
  for (const tool of ["search_localwhispr_help", "get_localwhispr_context"])
    for (const suffix of ["Name", "Status"])
      assert.ok(agentMode.tools[tool + suffix], `agentMode.tools.${tool}${suffix}`);
  for (const topic of Object.keys(topics))
    assert.ok(productHelp.topicsList[topic], `productHelp.topicsList.${topic}`);
});
