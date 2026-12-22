const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

test("cleanup failure details ride the raw result instead of notifying before paste", async (t) => {
  globalThis.__cleanupFallbackImmediateNotifications = [];
  t.after(() => delete globalThis.__cleanupFallbackImmediateNotifications);

  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-cleanup-fallback-",
    settingsKey: "__audioCleanupFallbackSettings",
    settings: {
      useCleanupModel: true,
      cleanupProvider: "bedrock",
      cleanupMode: "enterprise",
      cleanupDisableThinking: true,
      useDictationAgent: false,
      useDictationTranslation: false,
      preferredLanguage: "en",
      enterpriseSetupMode: "manual",
    },
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__audioCleanupFallbackSettings;
        export const getEffectiveCleanupModel = () => "anthropic.claude-haiku";
        export const selectResolvedLLMConfig = () => ({
          mode: "enterprise",
          provider: "bedrock",
          model: "anthropic.claude-haiku"
        });
        export const isCloudCleanupMode = () => false;
        export const isCloudDictationAgentMode = () => false;
        export const isCloudTranslationMode = () => false;
        export const useSettingsStore = { subscribe: () => () => {} };
      `,
      "/dictationAgentInference": `
        export const resolveDictationAgentInference = () => ({
          reachable: false, model: "", displayProvider: "none", config: {}
        });
        export const resolveDictationAgentVisionInference = () => ({
          active: false, model: "", config: {}
        });
      `,
      "/dictationTranslationInference": `
        export const resolveDictationTranslationInference = () => ({
          reachable: false, model: "", displayProvider: "none", config: {}
        });
      `,
      "/stores/cleanupFailureStore": `
        export const recordCleanupFailure = (failure) => {
          globalThis.__cleanupFallbackImmediateNotifications.push(failure);
        };
      `,
    },
  });

  const technicalDetails = {
    status: 503,
    exceptionType: "ServiceUnavailableException",
    requestId: "request-503",
    underlyingError: "AWS overloaded",
  };
  const failure = Object.assign(
    new Error(
      "AWS Bedrock is temporarily unavailable due to high demand. This is an AWS service issue, not an OpenWhispr outage. Please try again in a few minutes."
    ),
    {
      messageKey: "reasoning.enterprise.errors.bedrock.serviceUnavailable",
      action: "Run the command below in your terminal to re-authenticate:",
      actionKey: "reasoning.enterprise.errors.bedrock.actions.reauthenticate",
      copyCommand: "aws sso login --profile company-sso",
      technicalDetails,
    }
  );
  const stages = [];
  const manager = createManager({
    onCleanupStart: () => stages.push("cleanup"),
    voiceAgentRequested: false,
    translationRequested: false,
    pendingCleanupFailure: null,
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    isReasoningAvailable: async () => true,
    processWithReasoningModel: async () => {
      assert.deepEqual(stages, ["cleanup"]);
      throw failure;
    },
  });

  const route = { kind: "cleanup", cleanupReachable: true };
  manager._noteCleanupRoute({}, route, { skipCleanup: true });
  manager._noteCleanupRoute({}, route, { cleanupStarted: true });
  assert.deepEqual(stages, []);
  const text = await manager.processTranscriptionCore("original dictation", "local");

  assert.equal(text, "original dictation");
  assert.deepEqual(stages, ["cleanup"]);
  assert.deepEqual(globalThis.__cleanupFallbackImmediateNotifications, []);
  assert.deepEqual(manager._takePendingResultExtras().cleanupFailure, {
    message: failure.message,
    messageKey: failure.messageKey,
    action: failure.action,
    actionKey: failure.actionKey,
    copyCommand: failure.copyCommand,
    technicalDetails,
  });
  assert.equal(manager._takePendingResultExtras().cleanupFailure, undefined);
});

// The chain translates the raw transcript when cleanup fails, so the dropped cleanup
// has to reach the same toast the plain cleanup route raises (#2091).
test("a truncated cleanup inside the translation chain still reports the failure", async (t) => {
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-translation-cleanup-",
    settingsKey: "__audioTranslationCleanupSettings",
    settings: {
      useCleanupModel: true,
      cleanupProvider: "gemini",
      cleanupMode: "providers",
      cleanupDisableThinking: true,
      useDictationAgent: false,
      useDictationTranslation: true,
      translationSourceLanguage: "en",
      translationTargetLanguage: "es",
      preferredLanguage: "en",
    },
    mockModules: {
      "/stores/settingsStore": `
        export const getSettings = () => globalThis.__audioTranslationCleanupSettings;
        export const getEffectiveCleanupModel = () => "gemini-3-flash-preview";
        export const selectResolvedLLMConfig = () => ({
          mode: "providers",
          provider: "gemini",
          model: "gemini-3-flash-preview"
        });
        export const isCloudCleanupMode = () => false;
        export const isCloudDictationAgentMode = () => false;
        export const isCloudTranslationMode = () => false;
        export const useSettingsStore = { subscribe: () => () => {} };
      `,
      "/dictationAgentInference": `
        export const resolveDictationAgentInference = () => ({
          reachable: false, model: "", displayProvider: "none", config: {}
        });
        export const resolveDictationAgentVisionInference = () => ({
          active: false, model: "", config: {}
        });
      `,
      "/dictationTranslationInference": `
        export const resolveDictationTranslationInference = () => ({
          reachable: true,
          model: "gemini-3-flash-preview",
          displayProvider: "gemini",
          config: { provider: "gemini" }
        });
      `,
      "/config/prompts": `
        export const resolvePrompt = () => "translate prompt";
        export const appendScreenContextSuffix = (prompt) => prompt;
        export const wrapCleanupTranscript = (text) => text;
        export const getCleanupSystemPrompt = () => "cleanup prompt";
        export const hasEffectiveCustomCleanupPrompt = () => false;
      `,
    },
  });

  const truncated = Object.assign(new Error("Model output was truncated"), {
    messageKey: "hooks.audioRecording.errorDescriptions.cleanupTruncated",
  });
  const manager = createManager({
    voiceAgentRequested: false,
    translationRequested: true,
    pendingCleanupFailure: null,
    pendingAssistantConversation: null,
    pendingSelectionEdit: null,
    isReasoningAvailable: async () => true,
    notifyTranslationFallback: () => {},
    // The cleanup step is the only call in the chain that requires complete output.
    processWithReasoningModel: async (_text, _model, _agentName, config) => {
      if (config?.requireCompleteOutput) throw truncated;
      return "dictado traducido";
    },
  });

  const text = await manager.processTranscriptionCore("original dictation", "local");

  assert.equal(text, "dictado traducido");
  assert.deepEqual(manager._takePendingResultExtras().cleanupFailure, {
    message: truncated.message,
    messageKey: truncated.messageKey,
  });
});

test("safePaste reports not pasted when the preload reports that no text was pasted", async (t) => {
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-cleanup-paste-outcome-",
    settingsKey: "__audioCleanupPasteOutcomeSettings",
  });
  const manager = createManager({
    onError: () => assert.fail("a resolved no-op is not a paste error"),
  });
  window.electronAPI.pasteText = async () => ({ success: true, pasted: false });

  assert.deepEqual(await manager.safePaste("onboarding transcript"), {
    pasted: false,
  });
});

test("safePaste reports pasted only when the preload reports a completed paste", async (t) => {
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-cleanup-paste-success-",
    settingsKey: "__audioCleanupPasteSuccessSettings",
  });
  const manager = createManager({
    onError: () => assert.fail("a completed paste must not report an error"),
  });
  window.electronAPI.pasteText = async () => ({ success: true, pasted: true });

  assert.deepEqual(await manager.safePaste("completed transcript"), {
    pasted: true,
  });
});

// The hook tells a paste held back for still-held modifiers apart from an
// ordinary clipboard-only fallback by this reason, so it must survive safePaste.
test("safePaste passes through why a paste was held back", async (t) => {
  const { createManager, window } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-cleanup-paste-held-",
    settingsKey: "__audioCleanupPasteHeldSettings",
  });
  const manager = createManager({
    onError: () => assert.fail("a held-back paste is not a paste error"),
  });
  window.electronAPI.pasteText = async () => ({
    success: true,
    pasted: false,
    reason: "modifiers-held",
  });

  assert.deepEqual(await manager.safePaste("held transcript"), {
    pasted: false,
    reason: "modifiers-held",
  });
});

test("translation cleanup failures survive successful and skipped translation for post-paste warnings", async (t) => {
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-translation-cleanup-warning-",
    settingsKey: "__translationCleanupWarningSettings",
  });
  const rawText = "Full first sentence. Full final sentence.";
  const failure = new Error("Gemini returned incomplete output (MAX_TOKENS)");

  for (const targetLanguage of ["en", "es"]) {
    const manager = createManager({
      pendingCleanupFailure: null,
      processWithReasoningModel: async (text, model) => {
        assert.equal(text, rawText);
        if (model === "cleanup-model") throw failure;
        assert.equal(model, "translation-model");
        assert.equal(targetLanguage, "es");
        return "Primera frase completa. Última frase completa.";
      },
      notifyTranslationFallback: () => assert.fail("translation did not fail"),
    });

    const result = await manager.runTranslationChain({
      text: rawText,
      settings: { translationSourceLanguage: "en", translationTargetLanguage: targetLanguage },
      agentName: null,
      route: {
        model: "translation-model",
        cleanupReachable: true,
        cleanupConfig: {},
        config: {},
      },
      cleanup: { mode: "model", model: "cleanup-model" },
    });

    assert.equal(
      result.text,
      targetLanguage === "en" ? rawText : "Primera frase completa. Última frase completa."
    );
    assert.equal(result.translated, targetLanguage === "es");
    assert.deepEqual(manager._takePendingResultExtras().cleanupFailure, {
      message: failure.message,
    });
    assert.equal(manager._takePendingResultExtras().cleanupFailure, undefined);
  }
});

test("a classified provider cleanup failure keeps the fields its toast needs", async (t) => {
  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-classified-cleanup-failure-",
    settingsKey: "__classifiedCleanupFailureSettings",
  });
  const failure = Object.assign(new Error("OpenAI rejected your API key."), {
    code: "PROVIDER_AUTH_FAILED",
    messageKey: "providerErrors.authFailed",
    messageParams: { provider: "OpenAI" },
    settingsTarget: "llms",
    surface: "llm",
    technicalDetails: { provider: "OpenAI", status: 401 },
  });
  const manager = createManager({
    pendingCleanupFailure: null,
    processWithReasoningModel: async () => {
      throw failure;
    },
  });

  await manager.runTranslationChain({
    text: "raw dictation",
    settings: { translationSourceLanguage: "en", translationTargetLanguage: "en" },
    agentName: null,
    route: { model: "translation-model", cleanupReachable: true, cleanupConfig: {}, config: {} },
    cleanup: { mode: "model", model: "cleanup-model" },
  });

  assert.deepEqual(manager._takePendingResultExtras().cleanupFailure, {
    message: failure.message,
    messageKey: failure.messageKey,
    messageParams: failure.messageParams,
    surface: failure.surface,
    settingsTarget: failure.settingsTarget,
    technicalDetails: failure.technicalDetails,
  });
});

// A cleanup held up by another model's answer goes in raw on the same path, with
// the wait bounded here, so dictation never sits on a long answer.
test("dictation asks the local model for a bounded wait", async (t) => {
  globalThis.__cleanupFallbackImmediateNotifications = [];
  t.after(() => delete globalThis.__cleanupFallbackImmediateNotifications);
  const received = [];
  globalThis.__cleanupFallbackReceived = received;
  t.after(() => delete globalThis.__cleanupFallbackReceived);

  const { createManager } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-audio-cleanup-busy-wait-",
    settingsKey: "__audioCleanupBusyWaitSettings",
    settings: { useCleanupModel: true, useDictationAgent: false, preferredLanguage: "en" },
    mockModules: {
      "/services/ReasoningService": `
        export default {
          processText: async (_text, _model, _agent, config) => {
            globalThis.__cleanupFallbackReceived.push(config.busyWaitMs);
            return "cleaned";
          },
        };
      `,
    },
  });
  const manager = createManager({});

  assert.equal(await manager.processWithReasoningModel("text", "model", "Agent", {}), "cleaned");
  assert.equal(received.length, 1);
  assert.ok(received[0] > 0 && received[0] <= 3000, `waits ${received[0]} ms`);
});
