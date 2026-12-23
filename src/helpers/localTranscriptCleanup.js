const crypto = require("node:crypto");
const { registryData } = require("../models/registryData.js");
const enPrompts = require("../locales/en/prompts.json");

async function loadSharedCleanupModules() {
  const [profiles, output, languageSupport] = await Promise.all([
    import("../config/cleanupPromptProfiles.ts"),
    import("../utils/cleanupOutput.ts"),
    import("../utils/languageSupport.ts"),
  ]);
  return { ...profiles, ...output, ...languageSupport };
}

async function listLocalCleanupModels({ modelManager, env = process.env }) {
  const configuredModel = env.CLEANUP_PROVIDER === "local" ? env.LOCAL_CLEANUP_MODEL || "" : "";
  const models = [];
  for (const provider of registryData.localProviders || []) {
    for (const entry of provider.models || []) {
      const row = {
        provider: provider.id,
        model: entry.id,
        default: entry.id === configuredModel,
      };
      try {
        const downloaded = await modelManager.isModelDownloaded(entry.id);
        models.push({ ...row, downloaded });
      } catch (error) {
        models.push({
          ...row,
          success: false,
          downloaded: false,
          error: error.message,
          code: error.code,
        });
      }
    }
  }
  return models;
}

function waitUntilIdle(reasoningService, signal, maxWaitMs = 30000) {
  if (!reasoningService.isProcessing || !reasoningService._processingDone || maxWaitMs <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onAbort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(), maxWaitMs);
    timer.unref?.();
    if (signal?.aborted) {
      finish(signal.reason);
      return;
    }
    signal?.addEventListener("abort", onAbort, { once: true });
    reasoningService._processingDone.finally(() => finish());
  });
}

async function buildMainCleanupSystemPrompt(
  modelId,
  { language, dictionaryWords = [], env = process.env } = {}
) {
  const { getCleanupPromptProfile, BRITISH_DICTATION_INSTRUCTION, getLanguageInstruction } =
    await loadSharedCleanupModules();
  const profile = getCleanupPromptProfile(modelId, { inferenceScope: "dictationCleanup" });
  if (profile && !profile.appendsCleanupSuffixes) {
    return profile.systemPrompt;
  }

  const base = profile
    ? profile.systemPrompt
    : enPrompts.cleanupPrompt.replace(/\{\{agentName\}\}/g, "Assistant");
  const effectiveLanguage = language || env.DICTATION_LANGUAGE || "auto";
  const langInstruction = getLanguageInstruction(effectiveLanguage);
  let prompt = langInstruction ? `${base}\n\n${langInstruction}` : base;

  const words = dictionaryWords.map((w) => String(w).trim()).filter(Boolean);
  if (words.length > 0) {
    prompt += enPrompts.dictionarySuffix + words.join(", ");
  }
  if (effectiveLanguage === "en-GB") {
    prompt += `\n\n${BRITISH_DICTATION_INSTRUCTION}`;
  }
  return prompt;
}

async function cleanupLocalTranscript(
  rawText,
  {
    model,
    language,
    dictionaryWords = [],
    syncedModelId = null,
    syncedPrompt = undefined,
    reasoningService,
    signal,
    env = process.env,
  }
) {
  if (!rawText?.trim()) {
    return { text: "" };
  }

  const {
    getCleanupPromptProfile,
    runProfiledCleanup,
    wrapCleanupTranscript,
    assertValidCleanupOutput,
  } = await loadSharedCleanupModules();

  const canUseSyncedPrompt = !language && Boolean(syncedPrompt) && model === syncedModelId;
  const candidateProfile = getCleanupPromptProfile(model, { inferenceScope: "dictationCleanup" });
  const hasCustomCleanupPrompt =
    canUseSyncedPrompt &&
    Boolean(candidateProfile) &&
    !syncedPrompt.startsWith(candidateProfile.systemPrompt);
  const profile = hasCustomCleanupPrompt ? null : candidateProfile;
  const systemPrompt = canUseSyncedPrompt
    ? syncedPrompt
    : await buildMainCleanupSystemPrompt(model, { language, dictionaryWords, env });

  const cleanWords = dictionaryWords.map((w) => String(w).trim()).filter(Boolean);
  const dictionaryLists = cleanWords.length >= 2 ? [cleanWords] : [];

  const runInferencePart = async (userContent, temperature) => {
    while (reasoningService.isProcessing && reasoningService._processingDone) {
      await waitUntilIdle(reasoningService, signal);
      signal?.throwIfAborted();
      if (reasoningService.isProcessing) break;
    }
    const requestId = crypto.randomUUID();
    const cancel = () => reasoningService.cancel(requestId);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      signal?.throwIfAborted();
      const output = await reasoningService.processText(userContent, model, {
        requestId,
        systemPrompt,
        temperature,
        disableThinking: true,
        signal,
      });
      signal?.throwIfAborted();
      return output;
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  };

  try {
    const cleaned = profile
      ? await runProfiledCleanup(profile, rawText, (userContent) =>
          runInferencePart(userContent, profile.temperature)
        )
      : (await runInferencePart(wrapCleanupTranscript(rawText), 0.3)).trim();

    if (!hasCustomCleanupPrompt) {
      assertValidCleanupOutput(rawText, cleaned, { dictionaryLists });
    }
    return { text: cleaned };
  } catch (error) {
    if (error?.code === "CLEANUP_OUTPUT_INVALID") {
      return { text: rawText, warning: error.message };
    }
    throw error;
  }
}

module.exports = {
  listLocalCleanupModels,
  buildMainCleanupSystemPrompt,
  cleanupLocalTranscript,
};
