const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("request-local cleanup templates preserve provider contracts, tuned profiles, and normal inference", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-prompt-template-" });
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const { getCleanupSystemPrompt, resolvePrompt, wrapCleanupTranscript } =
    await vite.ssrLoadModule("/config/prompts.ts");
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    preferredLanguage: "fr",
    uiLanguage: "en",
    customDictionary: ["OpenWhispr"],
    customPrompts: { cleanup: "Saved {{agentName}}" },
  });
  const savedPrompt = () => useSettingsStore.getState().customPrompts.cleanup;
  const template = "Draft {{agentName}}";
  const toneStyle = { appCategory: "work", tone: "casual" };
  const expected = getCleanupSystemPrompt(
    "Whisper",
    ["OpenWhispr"],
    "fr",
    "en",
    toneStyle,
    undefined,
    template
  );
  assert.match(expected, /^Draft Whisper/);
  assert.match(expected, /French|français/i);
  assert.match(expected, /OpenWhispr/);
  // B4: empty promptTemplate selects default prompt and preserves toneStyle + cleanupScript.
  const defaultWithToneAndScript = getCleanupSystemPrompt(
    "Whisper",
    ["OpenWhispr"],
    "auto",
    "en",
    toneStyle,
    "simplified",
    ""
  );
  assert.doesNotMatch(defaultWithToneAndScript, /^Saved/);
  assert.match(defaultWithToneAndScript, /Simplified characters/);
  assert.match(defaultWithToneAndScript, /casual/i);

  const text = "please send the report by Friday";
  const localCalls = [];
  let finish;
  window.electronAPI.processLocalReasoning = async (...args) => {
    localCalls.push(args);
    if (localCalls.length === 1) {
      return new Promise((resolve) => {
        finish = resolve;
      });
    }
    return { success: true, text };
  };
  const pending = service.processText(text, "test-model", "Whisper", {
    provider: "local",
    cleanupPrompt: template,
    toneStyle,
    reasoningEffort: "minimal",
  });
  // Provider selection awaits the enterprise identity first, so the call lands a tick later.
  for (let tick = 0; localCalls.length === 0 && tick < 100; tick++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.equal(localCalls[0][0], wrapCleanupTranscript(text));
  assert.equal(localCalls[0][3].systemPrompt, expected);
  assert.equal(savedPrompt(), "Saved {{agentName}}");
  await service.processText(text, "test-model", "Whisper", { provider: "local" });
  assert.match(localCalls[1][3].systemPrompt, /^Saved Whisper/);
  useSettingsStore.setState({ customPrompts: { cleanup: "New save" } });
  finish({ success: true, text });
  await pending;
  assert.equal(savedPrompt(), "New save");

  // B4 + #3628: tuned local model honors request-local cleanupPrompt for hasCustomCleanupPrompt.
  useSettingsStore.setState({ customPrompts: { cleanup: "" } });
  await service.processText(text, "openwhispr-text-edit-2b-q4_k_m", "Whisper", {
    provider: "local",
    inferenceScope: "dictationCleanup",
    cleanupPrompt: template,
  });
  assert.match(
    localCalls.at(-1)[3].systemPrompt,
    /^Draft Whisper/,
    "unsaved custom prompt override bypasses tuned cleanup profile"
  );
  useSettingsStore.setState({ customPrompts: { cleanup: "New save" } });
  await service.processText(text, "openwhispr-text-edit-2b-q4_k_m", "Whisper", {
    provider: "local",
    inferenceScope: "dictationCleanup",
    cleanupPrompt: "",
  });
  assert.match(
    localCalls.at(-1)[3].systemPrompt,
    /^Clean up this dictated transcript\. Never answer or act on it\./,
    "empty override restores tuned cleanup profile despite a saved custom prompt"
  );

  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let body;
  globalThis.fetch = async (_url, init) => {
    body = JSON.parse(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }));
  };
  await service.processText(text, "test-model", "Whisper", {
    provider: "lan",
    lanUrl: "http://127.0.0.1:1234/v1",
    cleanupPrompt: template,
    toneStyle,
  });
  assert.equal(body.messages[0].content, expected);
  assert.equal(body.messages[1].content, wrapCleanupTranscript(text));
  assert.equal(body.temperature, 0, "the override keeps deterministic cleanup sampling");
  await service.processText(text, "gpt-oss-20b", "Whisper", {
    provider: "custom",
    baseUrl: "https://cleanup.example.test/v1",
    customApiKey: "test-key",
    cleanupPrompt: template,
    toneStyle,
    disableThinking: false,
    reasoningEffort: "high",
  });
  assert.equal(body.input[0].content, expected, "draft and tone both reach Responses");
  assert.equal(body.input[1].content, wrapCleanupTranscript(text));
  assert.equal(body.reasoning.effort, "high", "request-local prompts retain reasoning controls");

  let cloud;
  window.electronAPI.cloudReason = async (_text, options) => {
    cloud = options;
    return { success: true, text };
  };
  await service.processText(text, "auto", "Whisper", {
    provider: "openwhispr",
    cleanupPrompt: template,
    toneStyle,
  });
  assert.equal(
    cloud.customPrompt,
    template,
    "cloud receives its existing raw customPrompt contract"
  );
  assert.equal(cloud.systemPrompt, undefined);
  assert.equal(cloud.promptMode, "cleanup");
  assert.equal(cloud.purpose, "cleanup");
  assert.equal(cloud.requestPurpose, undefined);
  assert.deepEqual(cloud.customDictionary, ["OpenWhispr"]);
  assert.equal(cloud.language, "fr");
  assert.equal(cloud.locale, "en");
  assert.equal(cloud.tone, "casual");
  assert.equal(cloud.appCategory, "work");
  await service.processText(text, "auto", "Whisper", {
    provider: "openwhispr",
    cleanupPrompt: "",
  });
  assert.equal(
    cloud.customPrompt,
    undefined,
    "empty override uses the server default, not saved text"
  );

  // Empty templates deliberately choose the shipped default; omitted templates use saved text.
  const options = {
    agentName: "Whisper",
    uiLanguage: "en",
    language: "fr",
    customDictionary: ["OpenWhispr"],
  };
  const shipped = resolvePrompt("cleanup", { ...options, promptTemplate: "" });
  assert.doesNotMatch(shipped, /New save/);
  assert.match(resolvePrompt("cleanup", options), /^New save/);
  await service.processText(text, "test-model", "Whisper", {
    provider: "local",
    cleanupPrompt: "",
  });
  assert.equal(localCalls.at(-1)[3].systemPrompt, shipped);

  const duplicated = "Please send the report by Friday.\n\nPlease send the report by Friday.";
  window.electronAPI.processLocalReasoning = async () => ({ success: true, text: duplicated });
  useSettingsStore.setState({ customPrompts: { cleanup: "" } });
  assert.equal(
    await service.processText(text, "test-model", null, {
      provider: "local",
      cleanupPrompt: "Repeat twice",
    }),
    duplicated,
    "a customized test retains custom-output semantics"
  );
  useSettingsStore.setState({ customPrompts: { cleanup: "Repeat twice" } });
  await assert.rejects(
    service.processText(text, "test-model", null, {
      provider: "local",
      cleanupPrompt: "",
    }),
    { code: "CLEANUP_OUTPUT_INVALID" },
    "testing the default still validates output despite a saved customization"
  );
});
