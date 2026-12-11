const test = require("node:test");
const assert = require("node:assert/strict");

async function setup(
  t,
  response = {
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Clean text." }] } }],
  }
) {
  const { geminiProvider } = await import("../../src/services/ai/inferenceProviders/gemini.ts");
  const { default: logger } = require("../../src/utils/logger.ts");
  const requests = [];
  const logs = [];
  t.mock.method(logger, "logReasoning", (event, data) => logs.push({ event, data }));
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(response);
  });
  return {
    requests,
    logs,
    call: (overrides = {}) =>
      geminiProvider.call({
        text: "private transcript",
        model: "gemini-3-flash-preview",
        agentName: null,
        config: { disableThinking: true },
        ctx: {
          getApiKey: async () => "test-key",
          getSystemPrompt: () => "Clean without omitting content.",
        },
        ...overrides,
      }),
  };
}

test("Gemini cleanup uses native instructions and metadata-only logs", async (t) => {
  const usageMetadata = {
    promptTokenCount: 100,
    candidatesTokenCount: 20,
    thoughtsTokenCount: 10,
    totalTokenCount: 130,
  };
  const { call, requests, logs } = await setup(t, {
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Clean text." }] } }],
    usageMetadata,
  });
  assert.equal(await call(), "Clean text.");
  assert.deepEqual(requests[0].generationConfig, {
    temperature: 1,
    thinkingConfig: { thinkingLevel: "minimal", includeThoughts: false },
  });
  assert.deepEqual(requests[0].systemInstruction, {
    parts: [{ text: "Clean without omitting content." }],
  });
  assert.equal(
    requests[0].contents[0].parts[0].text,
    "<transcript>\nprivate transcript\n</transcript>\n\nOutput only the cleaned transcript."
  );
  assert.equal(JSON.stringify(logs).includes("private transcript"), false);
  assert.deepEqual(
    logs.find(({ event }) => event === "GEMINI_RAW_RESPONSE").data.usageMetadata,
    usageMetadata
  );
  assert.equal(logs.find(({ event }) => event === "GEMINI_RAW_RESPONSE").data.finishReason, "STOP");
  assert.deepEqual(
    logs.find(({ event }) => event === "GEMINI_REQUEST").data.generationConfig,
    requests[0].generationConfig
  );
});

test("thinking suppression uses controls supported by each registered Gemini model", async (t) => {
  const { call, requests } = await setup(t);
  for (const [model, control] of [
    ["gemini-3.6-flash", { thinkingLevel: "minimal" }],
    ["gemini-3.8-flash", { thinkingLevel: "low" }],
    ["gemini-4-carbon", { thinkingLevel: "low" }],
    ["gemini-4-neon", { thinkingLevel: "low" }],
    ["gemini-4-hydrogen", { thinkingLevel: "low" }],
    ["gemini-4-argon", { thinkingLevel: "low" }],
    ["gemini-3.5-flash", { thinkingLevel: "minimal" }],
    ["gemini-3.5-flash-lite", { thinkingLevel: "minimal" }],
    ["gemini-3.1-flash-lite", { thinkingLevel: "minimal" }],
    ["gemini-3.1-pro-preview", { thinkingLevel: "low" }],
    ["gemini-2.5-flash", { thinkingBudget: 0 }],
    ["gemini-2.5-flash-lite", { thinkingBudget: 0 }],
    ["gemini-2.5-pro", { thinkingBudget: 128 }],
  ]) {
    await call({ model });
    assert.equal(
      requests.at(-1).generationConfig.temperature,
      model.startsWith("gemini-3") ? 1 : 0
    );
    assert.deepEqual(
      requests.at(-1).generationConfig.thinkingConfig,
      { ...control, includeThoughts: false },
      model
    );
  }
  await call({ config: { disableThinking: false } });
  assert.equal(requests.at(-1).generationConfig.thinkingConfig, undefined);
});

test("long inputs remain uncapped while explicit temperature and prompts are preserved", async (t) => {
  const { call, requests } = await setup(t);
  await call({ text: "x".repeat(10000) });
  assert.equal(requests.at(-1).generationConfig.maxOutputTokens, undefined);
  await call({ text: "x".repeat(100000) });
  assert.equal(requests.at(-1).generationConfig.maxOutputTokens, undefined);
  await call({ config: { temperature: 0, maxTokens: 1234, systemPrompt: "Custom prompt" } });
  assert.equal(requests.at(-1).generationConfig.temperature, 0);
  assert.equal(requests.at(-1).generationConfig.maxOutputTokens, undefined);
  assert.equal(requests.at(-1).systemInstruction.parts[0].text, "Custom prompt");
  assert.equal(requests.at(-1).contents[0].parts[0].text, "private transcript");
});

test("Gemma retains inline instructions and receives no unsupported thinking controls", async (t) => {
  const { call, requests } = await setup(t);
  await call({ model: "gemma-4-31b-it" });
  assert.equal(requests[0].systemInstruction, undefined);
  assert.ok(
    requests[0].contents[0].parts[0].text.startsWith("Clean without omitting content.\n\n")
  );
  assert.equal(requests[0].generationConfig.thinkingConfig, undefined);
  assert.equal(requests[0].generationConfig.temperature, 0);
});

test("cleanup rejects incomplete responses without retrying", async (t) => {
  for (const [name, candidate] of [
    ["partial cutoff", { finishReason: "MAX_TOKENS", content: { parts: [{ text: "Partial" }] } }],
    ["empty cutoff", { finishReason: "MAX_TOKENS" }],
    ["blocked partial", { finishReason: "SAFETY", content: { parts: [{ text: "Partial" }] } }],
    ["missing finish reason", { content: { parts: [{ text: "Partial" }] } }],
    ["missing candidate", undefined],
  ]) {
    await t.test(name, async (t) => {
      const { call, requests } = await setup(t, { candidates: candidate ? [candidate] : [] });
      await assert.rejects(call(), (error) => {
        if (candidate?.finishReason === "MAX_TOKENS") {
          assert.equal(error.messageKey, "hooks.audioRecording.errorDescriptions.cleanupTruncated");
        } else {
          assert.match(error.message, /Gemini returned incomplete output/);
        }
        return true;
      });
      assert.equal(requests.length, 1);
    });
  }
});

test("screenshots remain attached but are never included in request logs", async (t) => {
  const { call, requests, logs } = await setup(t);
  await call({ config: { screenContext: { mediaType: "image/jpeg", data: "private-base64" } } });
  assert.deepEqual(requests[0].contents[0].parts[1], {
    inlineData: { mimeType: "image/jpeg", data: "private-base64" },
  });
  assert.equal(JSON.stringify(logs).includes("private-base64"), false);
});

test("a Gemini model added through the catalog brings its own thinking floor", async (t) => {
  const store = require("../../src/models/registryData.js");
  const old = store.getRegistrySnapshot();
  const data = structuredClone(old.data);
  const gemini = data.cloudProviders.find((p) => p.id === "gemini");
  gemini.models.push({
    id: "gemini-9-flash",
    name: "Gemini 9 Flash",
    description: "Fixture",
    supportsThinking: true,
    thinkingFloor: { level: "low" },
  });
  store.replaceRegistryData({ data, manifestVersion: old.manifestVersion + 1 });
  t.after(() =>
    store.replaceRegistryData({ data: old.data, manifestVersion: old.manifestVersion + 2 })
  );
  const { requests, call } = await setup(t);
  await call({ model: "gemini-9-flash" });
  assert.deepEqual(requests.at(-1).generationConfig.thinkingConfig, {
    thinkingLevel: "low",
    includeThoughts: false,
  });
});

test("a catalog thinking floor also reaches the streaming and compatible paths", async () => {
  const { registryData } = await import("../../src/models/registryData.js");
  const store = await import("../../src/models/registryData.js");
  const data = structuredClone(registryData);
  const gemini = data.cloudProviders.find((provider) => provider.id === "gemini");
  const base = { ...gemini.models[0], supportsThinking: true };
  gemini.models.push(
    { ...base, id: "gemini-remote-level", thinkingFloor: { level: "low" } },
    { ...base, id: "gemini-remote-budget", thinkingFloor: { budget: 128 } }
  );
  store.replaceRegistryData({ data, manifestVersion: store.getRegistryVersion() + 1 });
  const { geminiCatalogThinkingFloor, suppressThinking } =
    await import("../../src/services/ai/thinkingSuppressionDialects.ts");

  assert.deepEqual(geminiCatalogThinkingFloor("gemini-remote-level"), {
    thinkingLevel: "low",
    includeThoughts: false,
  });
  assert.deepEqual(geminiCatalogThinkingFloor("gemini-remote-budget"), {
    thinkingBudget: 128,
    includeThoughts: false,
  });
  assert.equal(geminiCatalogThinkingFloor("gemini-no-floor"), undefined);
  const effort = (model) => {
    const body = {};
    suppressThinking(body, "gemini", model);
    return body.reasoning_effort;
  };
  assert.equal(effort("gemini-remote-level"), "low");
  assert.equal(effort("gemini-remote-budget"), "low");
  assert.equal(effort("gemini-no-floor"), "minimal");
});
