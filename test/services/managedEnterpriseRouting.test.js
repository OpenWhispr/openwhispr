const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const SCOPE_SETTINGS = [
  ["dictationCleanup", "cleanup"],
  ["dictationAgent", "dictationAgent"],
  ["noteFormatting", "noteFormatting"],
  ["chatIntelligence", "chatAgent"],
  ["dictationTranslation", "translation"],
];

test("personal Azure runs every text scope over both transports without erasing preferences", async (t) => {
  const requests = [];
  let streamListener;
  const personalSettings = Object.fromEntries(
    SCOPE_SETTINGS.flatMap(([, prefix]) => [
      [`${prefix}Mode`, "enterprise"],
      [`${prefix}Provider`, "azure"],
      [`${prefix}Model`, "personal-deployment"],
    ])
  );
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      _providerSettingsMigrated: "1",
      uploadTranscriptionMigrated: "true",
      ...personalSettings,
    },
    window: {
      electronAPI: {
        processEnterpriseReasoning: async (_text, model, _agentName, config) => {
          requests.push({ model, config });
          return { success: true, text: "Processed text" };
        },
        onEnterpriseStreamPart: (listener) => {
          streamListener = listener;
          return () => {};
        },
        enterpriseStreamStart: async ({ streamId, modelId, provider, config }) => {
          requests.push({ model: modelId, config: { ...config, provider } });
          streamListener({ streamId, done: true });
          return { success: true };
        },
      },
    },
  });
  const vite = await createRendererServer(t);
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { createEnterpriseChatModel } = await vite.ssrLoadModule(
    "/services/ai/enterpriseChatModel.ts"
  );
  const { useSettingsStore, getSettings, selectResolvedLLMConfig } = await vite.ssrLoadModule(
    "/stores/settingsStore.ts"
  );
  useSettingsStore.setState({
    azureApiKey: "personal-test-key",
    azureEndpoint: "https://personal.example.invalid",
  });
  const run = async (scope, transport) => {
    const { provider, model } = selectResolvedLLMConfig(getSettings(), scope);
    if (transport === "standard") {
      return service.processText("Text", model, null, {
        provider,
        inferenceScope: scope,
        systemPrompt: "Process text",
      });
    }
    const { stream } = await createEnterpriseChatModel(provider, model, scope).doStream({
      prompt: [],
    });
    assert.equal((await stream.getReader().read()).done, true);
  };

  for (const [scope, prefix] of SCOPE_SETTINGS) {
    assert.equal(useSettingsStore.getState()[`${prefix}Provider`], "azure");
    assert.equal(storage.getItem(`${prefix}Provider`), "azure");
    assert.equal(storage.getItem(`${prefix}Model`), "personal-deployment");
    for (const transport of ["standard", "streaming"]) {
      await run(scope, transport);
      const request = requests.at(-1);
      assert.equal(request.model, "personal-deployment");
      assert.equal(request.config.provider, "azure");
      assert.equal(request.config.apiKey, "personal-test-key");
      assert.equal(request.config.azureEndpoint, "https://personal.example.invalid");
    }
  }
});

test("enterprise chat cancellation never starts an aborted request and releases the active stream", async (t) => {
  let subscribed = 0;
  const started = t.mock.fn(() => new Promise(() => {}));
  const cancel = t.mock.fn(async () => {});
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        enterpriseStreamStart: started,
        enterpriseStreamCancel: cancel,
        onEnterpriseStreamPart: () => {
          subscribed++;
          return () => {
            subscribed--;
          };
        },
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "managed-stream-cancel-" });
  const { createEnterpriseChatModel } = await vite.ssrLoadModule(
    "/services/ai/enterpriseChatModel.ts"
  );
  const model = createEnterpriseChatModel("bedrock", "fixture");
  await assert.rejects(model.doStream({ prompt: [], abortSignal: AbortSignal.abort() }), {
    name: "AbortError",
  });
  assert.equal(subscribed, 0);
  assert.equal(started.mock.callCount(), 0);
  const controller = new AbortController();
  const { stream } = await model.doStream({ prompt: [], abortSignal: controller.signal });
  const pending = stream.getReader().read();
  controller.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(subscribed, 0);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal(cancel.mock.calls[0].arguments[0], started.mock.calls[0].arguments[0].streamId);
});
