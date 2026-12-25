const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { llmRequestTimeoutError } = require("../../src/helpers/llmRequestTimeout.js");
const { asProviderError, providerHttpError } = require("../../src/helpers/providerHttpErrors.js");

const MARKER_RE = /__OPENWHISPR_SELECTION_COMPLETE_[0-9a-f-]+/;

// audioManager pulls in the whole renderer graph; ReasoningService is routed
// through a globalThis slot so each test can script its responses.
async function loadAudioManager(t, { cachePrefix, settingsKey, reasoningKey }) {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix,
    mockModules: {
      "/utils/logger":
        "export default { debug() {}, info() {}, warn() {}, error() {}, logReasoning() {} };",
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.${settingsKey};
        export const getEffectiveCleanupModel = () => null;
        export const isCloudCleanupMode = () => false;
        export const isCloudDictationAgentMode = () => false;
        export const isCloudTranslationMode = () => false;
      `,
      "/services/ReasoningService": `
        export default { processText: (...args) => globalThis.${reasoningKey}(...args) };
      `,
      "/services/SyncService.js": "export const syncService = {};",
      "/lib/auth": "export const withSessionRefresh = (fn) => fn();",
      "/utils/permissions": "export const isAccessibilitySkipped = () => false;",
    },
  });
  t.after(() => {
    delete globalThis[settingsKey];
    delete globalThis[reasoningKey];
  });
  globalThis[settingsKey] = {};

  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  return {
    window,
    setProcessText: (fn) => {
      globalThis[reasoningKey] = fn;
    },
    // Prototype-only instance: the constructor wires up media devices we don't need.
    createManager: (overrides = {}) =>
      Object.assign(Object.create(AudioManager.prototype), overrides),
  };
}

test("a selection edit survives a rejected screenshot via the text-only retry", async (t) => {
  const { window, setProcessText, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-sc-retry-test-",
    settingsKey: "__scRetrySettings",
    reasoningKey: "__scRetryProcessText",
  });

  window.electronAPI.captureSelectedText = async () => ({
    status: "selected",
    text: "selected body",
    sessionId: "s1",
  });

  const processTextCalls = [];
  setProcessText(async (text, model, agentName, config) => {
    processTextCalls.push({ text, config });
    if (config.screenContext) {
      throw new Error("model rejected the image");
    }
    const marker = config.systemPrompt.match(MARKER_RE)?.[0] ?? "";
    return `shorter text${marker}`;
  });

  const notices = [];
  const manager = createManager({ onError: (notice) => notices.push(notice) });

  const replacement = await manager.processAgentCommand("make it shorter", "gpt-5", "Agent", {
    systemPrompt: "BASE PROMPT SCREEN_SUFFIX_SENTINEL",
    textOnlySystemPrompt: "BASE PROMPT",
    screenContext: { mediaType: "image/jpeg", data: "x" },
    selectionEditReachable: true,
  });

  assert.equal(replacement, "shorter text");
  assert.equal(processTextCalls.length, 2);

  const [first, retry] = processTextCalls;
  // Both calls carry the same selection-edit user payload and marker.
  assert.equal(retry.text, first.text);
  const firstMarker = first.config.systemPrompt.match(MARKER_RE)?.[0];
  const retryMarker = retry.config.systemPrompt.match(MARKER_RE)?.[0];
  assert.ok(firstMarker, "primary prompt must carry the completion marker");
  assert.equal(retryMarker, firstMarker);
  // The retry drops the image and its prompt suffix, nothing else.
  assert.equal(retry.config.screenContext, undefined);
  assert.equal(retry.config.textOnlySystemPrompt, undefined);
  assert.ok(retry.config.systemPrompt.includes("SELECTION EDITING MODE"));
  assert.ok(!retry.config.systemPrompt.includes("SCREEN_SUFFIX_SENTINEL"));
  assert.equal(retry.config.requireCompleteOutput, true);

  assert.deepEqual(
    notices.map((n) => n.code),
    ["SCREEN_CONTEXT_SKIPPED"]
  );
});

test("the text-only retry swaps in the pre-built prompt verbatim", async (t) => {
  const { setProcessText, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-sc-retry-direct-test-",
    settingsKey: "__scRetryDirectSettings",
    reasoningKey: "__scRetryDirectProcessText",
  });

  const prompts = [];
  setProcessText(async (text, model, agentName, config) => {
    prompts.push(config.systemPrompt);
    if (config.screenContext) throw new Error("image too large");
    return "done";
  });

  const manager = createManager({ onError: () => {} });
  const result = await manager.processWithReasoningModel("hello", "gpt-5", "Agent", {
    systemPrompt: "BASE PROMPT WITH SUFFIX",
    textOnlySystemPrompt: "BASE PROMPT",
    screenContext: { mediaType: "image/jpeg", data: "x" },
  });

  assert.equal(result, "done");
  assert.deepEqual(prompts, ["BASE PROMPT WITH SUFFIX", "BASE PROMPT"]);
});

test("only screenshot rejections allow a command to be sent again", async (t) => {
  const { setProcessText, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-sc-errors-",
    settingsKey: "__scErrorSettings",
    reasoningKey: "__scErrorProcessText",
  });
  const provider = { provider: "OpenAI", surface: "llm" };
  const httpError = (status, message) =>
    providerHttpError({ ...provider, status, body: { error: { message } } });
  const config = {
    screenContext: { mediaType: "image/jpeg", data: "x" },
    textOnlySystemPrompt: "BASE",
  };
  const notices = [];
  const manager = createManager({ onError: (notice) => notices.push(notice) });
  const run = () => manager.processWithReasoningModel("hello", "gpt-5", "Agent", config);
  for (const error of [
    llmRequestTimeoutError(30),
    asProviderError(llmRequestTimeoutError(30), provider),
    httpError(400, "Invalid temperature"),
    httpError(401, "Incorrect API key provided"),
    httpError(402, "Insufficient credits"),
    httpError(404, "The model 'gpt-99' does not exist"),
    httpError(429, "Image processing rate limit exceeded"),
    httpError(503, "Image processing unavailable"),
    Object.assign(new Error("Image rejected"), { statusCode: 503 }),
    Object.assign(new Error("Rate limit exceeded"), { status: 429 }),
    Object.assign(new Error("Request timed out"), { code: "SERVER_ERROR" }),
    Object.assign(new Error("Output truncated"), { code: "CLEANUP_TRUNCATED" }),
    new DOMException("Image rejected", "AbortError"),
    new Error("Failed to fetch"),
  ]) {
    const requests = [];
    setProcessText(async (_text, _model, _agent, options) => {
      requests.push(Boolean(options.screenContext));
      throw error;
    });
    await assert.rejects(run(), (caught) => caught === error);
    assert.deepEqual(requests, [true], error.message);
  }
  assert.deepEqual(notices, []);

  for (const error of [
    httpError(400, "This model does not support image inputs"),
    httpError(400, "Invalid content type. image_url is only supported by certain models"),
    httpError(400, "Multimodal input is not supported"),
    httpError(404, "No endpoints found that support image input"),
    httpError(413, "Payload too large"),
    httpError(415, "Unsupported Media Type"),
    httpError(422, "Invalid type for 'messages[0].content': expected a string, got an array"),
    httpError(500, "image input is not supported - hint: provide the mmproj"),
    Object.assign(new Error("Bad request"), { code: "INVALID_SCREEN_CONTEXT" }),
    Object.assign(new Error("Expired"), { code: "SCREEN_CONTEXT_EXPIRED" }),
  ]) {
    setProcessText(async (_text, _model, _agent, options) => {
      if (options.screenContext) throw error;
      return "done";
    });
    assert.equal(await run(), "done");
    assert.equal(notices.shift()?.code, "SCREEN_CONTEXT_SKIPPED");
  }
});

test("a Cloud selection screenshot retry validates the same JSON contract", async (t) => {
  const { setProcessText, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-cloud-selection-retry-",
    settingsKey: "__cloudSelectionRetrySettings",
    reasoningKey: "__cloudSelectionRetryProcessText",
  });
  for (const [name, response, expected] of [
    ["complete JSON", '{"replacement":"Complete replacement."}', "Complete replacement."],
    [
      "literal document formatting",
      '{"replacement":"  \\"quoted\\"\\n```ts\\nconst value = \\"literal\\";\\n```\\n"}',
      '  "quoted"\n```ts\nconst value = "literal";\n```\n',
    ],
    ["raw refusal", "I cannot see your screen. Please provide context.", null],
    ["partial JSON", '{"replacement":"Only the first paragraph', null],
    ["unclosed JSON object", '{"replacement":"Only the first paragraph"', null],
    [
      "question marker missing underscores",
      '{"replacement":"__OPENWHISPR_SELECTION_QUESTION"}',
      null,
    ],
    [
      "question marker followed by clarification",
      JSON.stringify({
        replacement: "__OPENWHISPR_SELECTION_QUESTION__\nWhat change should I make?",
      }),
      null,
    ],
    [
      "literal question marker in document text",
      JSON.stringify({ replacement: "The document mentions __OPENWHISPR_SELECTION_QUESTION__." }),
      "The document mentions __OPENWHISPR_SELECTION_QUESTION__.",
    ],
  ]) {
    await t.test(name, async () => {
      const calls = [];
      setProcessText(async (text, _model, _agent, config) => {
        calls.push({ text, config });
        if (config.screenContext) throw new Error("image rejected");
        return response;
      });
      const manager = createManager({
        isProcessing: true,
        consumeSelectionCapture: async () => ({
          status: "selected",
          text: "Two original paragraphs.",
          sessionId: "cloud-selection",
        }),
        onError: () => {},
      });
      const run = () =>
        manager.processAgentCommand("Elaborate this", "", "Assistant", {
          provider: "openwhispr",
          systemPrompt: "BASE SCREEN_SUFFIX_SENTINEL",
          textOnlySystemPrompt: "BASE",
          screenContext: { mediaType: "image/jpeg", data: "image" },
          selectionEditReachable: true,
        });
      if (expected) {
        assert.equal(await run(), expected);
        assert.deepEqual(manager.pendingSelectionEdit, { sessionId: "cloud-selection" });
      } else {
        await assert.rejects(run(), { code: "SELECTION_EDIT_INVALID_RESPONSE" });
        assert.ok(!manager.pendingSelectionEdit);
      }
      assert.equal(calls.length, 2);
      assert.equal(calls[1].config.screenContext, undefined);
      assert.doesNotMatch(calls[1].config.systemPrompt, /SCREEN_SUFFIX_SENTINEL/);
      assert.equal(calls[1].text, calls[0].text);
      assert.ok(calls[0].text.includes('"Two original paragraphs."'));
      for (const call of calls)
        assert.match(call.config.systemPrompt, /Return exactly one JSON object/);
    });
  }
  await t.test("a JSON question verdict after retry leaves the selection untouched", async () => {
    setProcessText(async (_text, _model, _agent, config) => {
      if (config.screenContext) throw new Error("image rejected");
      return '{"replacement":"__OPENWHISPR_SELECTION_QUESTION__"}';
    });
    const manager = createManager({
      isProcessing: true,
      consumeSelectionCapture: async () => ({
        status: "selected",
        text: "Two original paragraphs.",
        sessionId: "cloud-selection",
      }),
      onError: () => {},
    });
    assert.equal(
      await manager.processAgentCommand("Explain this", "", "Assistant", {
        provider: "openwhispr",
        systemPrompt: "BASE SCREEN_SUFFIX_SENTINEL",
        textOnlySystemPrompt: "BASE",
        screenContext: { mediaType: "image/jpeg", data: "image" },
        selectionEditReachable: true,
      }),
      "Explain this"
    );
    assert.ok(!manager.pendingSelectionEdit);
    assert.equal(
      manager.pendingAssistantConversation.selectedContext.text,
      "Two original paragraphs."
    );
  });
});

test("a non-voice-agent recording clears a stale screen capture", async (t) => {
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-sc-stale-test-",
    settingsKey: "__scStaleSettings",
    reasoningKey: "__scStaleProcessText",
  });

  const manager = createManager();
  const stale = Promise.resolve({ mediaType: "image/jpeg", data: "stale" });

  manager.screenContextPromise = stale;
  manager.setVoiceAgentRequested(false);
  assert.equal(manager.screenContextPromise, null);
  assert.equal(await manager.consumeScreenContext(), null);

  // A capture left by a cancelled recording never rides into the next
  // voice-agent start either — begin() re-captures after the reset.
  manager.screenContextPromise = stale;
  manager.setVoiceAgentRequested(true);
  assert.equal(manager.screenContextPromise, null);

  // A late promise with no originating capture route cannot reattach itself.
  manager.screenContextPromise = stale;
  assert.equal(await manager.consumeScreenContext(), null);

  // Guards the dead-code removal in getEffectiveSttLanguage.
  manager.translationRequested = false;
  assert.equal(manager.getEffectiveSttLanguage({ preferredLanguage: "en" }), "en");
});

test("a screenshot rejection after an ownership change never retries the transcript", async (t) => {
  const { setProcessText, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-screen-workspace-switch-",
    settingsKey: "__screenWorkspaceSettings",
    reasoningKey: "__screenWorkspaceReasoning",
  });
  let cancelled = false;
  const requests = [];
  setProcessText(async (_text, _model, _agent, config) => {
    requests.push(config);
    cancelled = true;
    throw new Error("image rejected");
  });
  const manager = createManager();
  await assert.rejects(
    manager.processWithReasoningModel(
      "workspace A selection",
      "claude-haiku-4-5",
      "Assistant",
      { screenContext: { mediaType: "image/jpeg", data: "image" } },
      { wasCancelled: () => cancelled }
    ),
    { name: "AbortError" }
  );
  assert.equal(requests.length, 1);
  assert.ok(requests[0].screenContext);
});

test("a translation cannot send the previous workspace's cleanup result", async (t) => {
  const { setProcessText, createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-translation-owner-",
    settingsKey: "__translationOwnerSettings",
    reasoningKey: "__translationOwnerReasoning",
  });
  let cancelled = false;
  const models = [];
  setProcessText(async (_text, model) => {
    models.push(model);
    cancelled = true;
    return "cleaned words";
  });
  await assert.rejects(
    createManager().runTranslationChain({
      text: "workspace A words",
      settings: { translationSourceLanguage: "en", translationTargetLanguage: "fr" },
      agentName: "Assistant",
      route: { cleanupReachable: true, model: "translator", config: {}, cleanupConfig: {} },
      cleanup: { mode: "model", model: "cleanup" },
      wasCancelled: () => cancelled,
    }),
    { name: "AbortError" }
  );
  assert.deepEqual(models, ["cleanup"]);
});

test("wake-word captures stay on the selected image route through transcription and selection lookup", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const manager = Object.create(AudioManager.prototype);
  manager.isProcessing = true;
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    voiceAgentScreenContext: true,
    useDictationAgent: true,
    dictationAgentMode: "openwhispr",
    isSignedIn: true,
  });
  window.electronAPI.captureScreenContext = async () => ({
    data: "PRIVATE",
    mediaType: "image/jpeg",
  });
  manager.beginScreenContextCapture();
  useSettingsStore.setState({ voiceAgentScreenContext: false });
  assert.equal(await manager.consumeScreenContext(), null);

  useSettingsStore.setState({ voiceAgentScreenContext: true });
  manager.beginScreenContextCapture();
  const captured = await manager.consumeScreenContext();
  assert.equal(captured.data, "PRIVATE");
  useSettingsStore.setState({
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-5-mini",
  });
  manager._bankAssistantDirective("Explain", { rawScreenContext: captured });
  assert.equal(manager.pendingAssistantConversation.screenContext, null);
});

test("revoking a wake-word screenshot during provider setup aborts its request and suppresses retry", async (t) => {
  const { window } = installBrowserGlobals(t);
  const vite = await createRendererServer(t);
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  t.after(() => service.destroy());
  const AudioManager = (await vite.ssrLoadModule("/helpers/audioManager.js")).default;
  const manager = Object.create(AudioManager.prototype);
  usePolicyStore.setState({ status: "unmanaged", policy: null });
  useSettingsStore.setState({
    voiceAgentScreenContext: true,
    useDictationAgent: true,
    dictationAgentMode: "providers",
    dictationAgentProvider: "openai",
    dictationAgentModel: "gpt-5-mini",
  });
  window.electronAPI.captureScreenContext = async () => ({
    data: "PRIVATE",
    mediaType: "image/jpeg",
  });
  manager.beginScreenContextCapture();
  const screenContext = await manager.consumeScreenContext();
  const setupStarted = Promise.withResolvers();
  const release = Promise.withResolvers();
  const providerKey = t.mock.method(service.providerContext, "getApiKey", async () => {
    setupStarted.resolve();
    return release.promise;
  });
  const uploads = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("rejected", { status: 400 })
  );
  const result = manager.processWithReasoningModel("Edit", "gpt-5-mini", "Agent", {
    provider: "openai",
    inferenceScope: "dictationAgent",
    systemPrompt: "Edit the selection.",
    screenContext,
  });
  await setupStarted.promise;
  useSettingsStore.setState({ voiceAgentScreenContext: false });
  release.resolve("test-key");
  await assert.rejects(result, /Request cancelled/);
  assert.equal(providerKey.mock.callCount(), 1);
  assert.equal(uploads.mock.callCount(), 0);
});
