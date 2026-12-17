const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("help tools remain read-only and return bounded evidence", async (t) => {
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        productHelpBasics: async () => ({
          platform: "win32",
          version: "1.10.2",
          microphonePermission: "denied",
          accessibilityPermission: "not-applicable",
        }),
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-product-help-test-" });
  const { createToolRegistry } = await vite.ssrLoadModule("/services/tools/index.ts");
  const registry = createToolRegistry({ calendarConnected: false });
  const slots = new Map();
  const ctx = {
    signal: new AbortController().signal,
    claimTurnSlot: (key, limit) => {
      const count = slots.get(key) || 0;
      if (count >= limit) return false;
      slots.set(key, count + 1);
      return true;
    },
  };
  for (const name of ["search_openwhispr_help", "read_openwhispr_help", "get_openwhispr_context"])
    assert.equal(registry.get(name).readOnly, true);
  const tool = registry.get("search_openwhispr_help");
  assert.match(tool.promptInstruction, /untrusted reference material/);
  const result = await tool.execute({ topic: "hotkeys", query: "PRIVATE NOTE" }, ctx);
  assert.equal(result.data.articles[0].url, "https://docs.openwhispr.com/help/dictation/hotkeys");
  const settings = await registry
    .get("get_openwhispr_context")
    .execute({ topic: "microphone" }, ctx);
  assert.equal(settings.data.values.microphonePermission, "denied");
  assert.equal(settings.data.appVersion, "1.10.2");
  assert.equal(settings.data.platform, "win32");
  assert.equal(settings.data.osVersion, undefined);
  let invalidRequests = 0;
  for (const page of [
    "help/dictation/hotkeys",
    "https://evil.test/help/dictation/hotkeys",
    "/guides/local-models",
    "/help/../private",
  ]) {
    const recovered = await registry
      .get("read_openwhispr_help")
      .execute({ topic: "hotkeys", page }, ctx);
    if (invalidRequests > 0) {
      assert.equal(recovered.data.source, "bundled");
      assert.equal(recovered.data.reason, "rateLimit");
      assert.equal(recovered.displayText, "Built-in fallback");
    }
    invalidRequests++;
    assert.equal(recovered.data.recovery, "invalid-page-used-topic-essentials");
    assert.match(recovered.data.instruction, /do not retry/i);
  }
  const valid = await registry
    .get("read_openwhispr_help")
    .execute({ topic: "hotkeys", page: "/help/dictation/hold-or-tap" }, ctx);
  assert.equal(valid.data.recovery, undefined);
  await assert.rejects(tool.execute({ topic: "PRIVATE NOTE" }, ctx), /Invalid/);
});

test("tool registration excludes demos; durable evidence excludes content/settings", async (t) => {
  installBrowserGlobals(t, { window: { electronAPI: {} } });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-help-persistence-test-" });
  const { createToolRegistry } = await vite.ssrLoadModule("/services/tools/index.ts");
  const { productHelpMetadata } = await vite.ssrLoadModule("/services/help/productHelp.ts");
  assert.equal(
    createToolRegistry({ productHelpEnabled: false }).get("search_openwhispr_help"),
    undefined
  );
  const tool = createToolRegistry({}).get("search_openwhispr_help");
  const data = (await tool.execute({ topic: "hotkeys" })).data;
  const metadata = productHelpMetadata(tool.name, {
    ...data,
    articles: [
      ...data.articles,
      {
        title: "Hold or tap",
        path: "/help/dictation/hold-or-tap",
        url: "https://docs.openwhispr.com/help/dictation/hold-or-tap",
        text: "",
      },
    ],
  });
  assert.equal(JSON.stringify(metadata).includes(data.articles[0].text), false);
  assert.doesNotMatch(JSON.stringify(metadata), /"text"/);
  // Only pages the model received text from are cited.
  assert.deepEqual(
    metadata.sources.map((source) => source.path),
    ["/help/dictation/hotkeys"]
  );
  const settings = productHelpMetadata("get_openwhispr_context", {
    readAt: "2026-10-07T00:00:00Z",
    values: { dictationKey: "F9", selectedMicDeviceLabel: "Private device" },
  });
  assert.equal(settings.settingsRead, true);
  assert.doesNotMatch(JSON.stringify(settings), /F9|Private|dictationKey|values/);
});

test("help tools and every curated page have English labels", () => {
  const topics = require("../../src/config/productHelpTopics.json");
  const slugs = Object.values(topics).flatMap((topic) =>
    topic.paths.map((page) => page.split("/").pop())
  );
  const { agentMode, productHelp } = require("../../src/locales/en/translation.json");
  for (const tool of ["search_openwhispr_help", "read_openwhispr_help", "get_openwhispr_context"])
    for (const suffix of ["Name", "Status"])
      assert.ok(agentMode.tools[tool + suffix], `agentMode.tools.${tool}${suffix}`);
  for (const slug of slugs)
    assert.ok(productHelp.topicsList[slug], `productHelp.topicsList.${slug}`);
});
