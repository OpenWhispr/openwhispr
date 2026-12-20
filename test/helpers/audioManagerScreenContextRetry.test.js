const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { llmRequestTimeoutError } = require("../../src/helpers/llmRequestTimeout.js");
const { asProviderError, providerHttpError } = require("../../src/helpers/providerHttpErrors.js");

const MARKER_RE = /__LOCALWHISPR_SELECTION_COMPLETE_[0-9a-f-]+/;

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
      `,
      "/services/ReasoningService": `
        export default { processText: (...args) => globalThis.${reasoningKey}(...args) };
      `,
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

  // A fresh capture set after the start (as beginScreenContextCapture does)
  // is consumed normally.
  manager.screenContextPromise = Promise.resolve({ mediaType: "image/jpeg", data: "fresh" });
  assert.deepEqual(await manager.consumeScreenContext(), {
    mediaType: "image/jpeg",
    data: "fresh",
  });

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
