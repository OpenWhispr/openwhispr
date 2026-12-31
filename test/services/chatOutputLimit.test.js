const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

// Hidden reasoning counts against a request's output cap, so an assistant chat
// turn capped at 4,096 tokens could stop half-way through its answer, or before
// it (#3757). These read the cap from the request that leaves the app.

const DEFAULT_CAP = 4096;
const REASONING_CAP = 25_000;

async function loadChat(t) {
  const caps = [];
  let onPart;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getOpenAIKey: async () => "test-key",
        getAnthropicKey: async () => "test-key",
        getGeminiKey: async () => "test-key",
        getGroqKey: async () => "test-key",
        getOpenrouterKey: async () => "test-key",
        getTinfoilKey: async () => "test-key",
        getCortiKey: async () => "test-key",
        onEnterpriseStreamPart: (listener) => ((onPart = listener), () => {}),
        enterpriseStreamCancel: () => {},
        enterpriseStreamStart: async ({ streamId, options }) => {
          caps.push(options.maxOutputTokens);
          queueMicrotask(() => onPart({ streamId, error: "stop here" }));
          return { success: true };
        },
      },
    },
  });
  globalThis.__chatOutputLimitCaps = caps;
  t.after(() => delete globalThis.__chatOutputLimitCaps);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-chat-output-limit-",
    noExternal: ["tinfoil"],
    mockModules: {
      tinfoil: `
        import { MockLanguageModelV3 } from "ai/test";
        export const createTinfoilAI = async () => (modelId) => new MockLanguageModelV3({
          modelId,
          doStream: async (options) => {
            globalThis.__chatOutputLimitCaps.push(options.maxOutputTokens);
            throw new Error("stop here");
          },
        });
      `,
    },
  });
  const reasoningService = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => reasoningService.destroy());
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  usePolicyStore.setState({ status: "unmanaged", appVersion: "1.10.2", policy: null });
  const { getRegistrySnapshot } = await vite.ssrLoadModule("/models/registryData.js");

  const originalFetch = globalThis.fetch;
  t.after(() => (globalThis.fetch = originalFetch));
  // The cap is all this checks; refusing the request ends the stream at once.
  globalThis.fetch = async (_url, init) => {
    if (init?.body) {
      const body = JSON.parse(init.body);
      caps.push(
        body.max_output_tokens ??
          body.max_completion_tokens ??
          body.max_tokens ??
          body.generationConfig?.maxOutputTokens
      );
    }
    return new Response(JSON.stringify({ error: { message: "stop here" } }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });
  };

  const sentCap = async (provider, model, config = {}, tools) => {
    caps.length = 0;
    const stream = reasoningService.processTextStreamingAI(
      [{ role: "user", content: "hello" }],
      model,
      provider,
      { systemPrompt: "Answer the user.", ...config },
      tools
    );
    await assert.rejects(async () => {
      for await (const _chunk of stream);
    });
    assert.equal(caps.length, 1, `${provider}/${model} sent one request`);
    return caps[0];
  };
  return { sentCap, registry: getRegistrySnapshot().data };
}

const CUSTOM = { baseUrl: "https://api.example.com/v1", customApiKey: "test-key" };
const SELF_HOSTED = { lanUrl: "http://127.0.0.1:11434/v1" };

test("the assistant chat's output cap leaves room for a reasoning model's thinking", async (t) => {
  const { sentCap, registry } = await loadChat(t);

  for (const [provider, model] of [
    ["openai", "gpt-5.5"],
    ["anthropic", "claude-opus-5-6"],
    ["gemini", "gemini-3.5-flash"],
    ["gemini", "gemini-3.1-flash-lite"],
    ["tinfoil", "glm-5-3"],
    ["vertex", "gemini-3.8-flash"],
  ]) {
    await t.test(`${provider}/${model} gets the reasoning room`, async () => {
      assert.equal(await sentCap(provider, model), REASONING_CAP);
    });
  }

  await t.test("every reasoning model in the OpenAI, Anthropic and Gemini lists", async () => {
    const short = [];
    for (const provider of registry.cloudProviders) {
      if (!["openai", "anthropic", "gemini"].includes(provider.id)) continue;
      for (const model of provider.models) {
        // A retired id is sent as its replacement, so that one's flags count.
        const sent = provider.models.find(({ id }) => id === model.replacement) ?? model;
        const reasons =
          sent.supportsTemperature === false || sent.supportsThinking || sent.reasoningEffort;
        const cap = await sentCap(provider.id, model.id);
        if (cap !== (reasons ? REASONING_CAP : DEFAULT_CAP)) short.push([model.id, cap]);
      }
    }
    assert.deepEqual(short, []);
  });

  await t.test("turning thinking off keeps the room: some models think regardless", async () => {
    const config = { disableThinking: true };
    assert.equal(await sentCap("tinfoil", "gpt-oss-120b", config), REASONING_CAP);
  });
});

test("the assistant chat's output cap stays as it was everywhere else", async (t) => {
  const { sentCap } = await loadChat(t);

  for (const [name, provider, model, config, tools] of [
    ["an ordinary OpenAI model", "openai", "gpt-4.1"],
    ["an ordinary Claude model", "anthropic", "claude-haiku-4-5"],
    ["an ordinary Gemini model", "gemini", "gemini-2.5-flash-lite"],
    ["an ordinary Tinfoil model", "tinfoil", "llama3-3-70b"],
    ["an OpenAI id the registry does not know", "openai", "ft:gpt-5.5:acme::1"],
    ["a Groq reasoning model", "groq", "openai/gpt-oss-120b"],
    ["an OpenRouter model", "openrouter", "openai/gpt-5.5"],
    ["a Corti model", "corti", "corti-s1"],
    ["a registry id on a Custom endpoint", "custom", "gpt-5.5", CUSTOM],
    ["an unknown id on a Custom endpoint", "custom", "my-model", CUSTOM],
    ["a self-hosted server with tools", "custom", "gpt-oss-120b", SELF_HOSTED, {}],
    ["a self-hosted server without tools", "custom", "gpt-oss-120b", SELF_HOSTED],
    ["a Bedrock model", "bedrock", "us.anthropic.claude-fable-5-2"],
    ["an Azure deployment named like a model", "azure", "gpt-5.5"],
  ]) {
    await t.test(name, async () => {
      assert.equal(await sentCap(provider, model, config, tools), DEFAULT_CAP);
    });
  }

  await t.test("an explicit maxTokens wins, above or below the room", async () => {
    for (const maxTokens of [512, 40_000]) {
      assert.equal(await sentCap("openai", "gpt-5.5", { maxTokens }), maxTokens);
      assert.equal(await sentCap("openai", "gpt-4.1", { maxTokens }), maxTokens);
    }
  });
});
