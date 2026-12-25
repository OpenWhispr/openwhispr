import type { InferenceProvider } from "./types";
import { INFERENCE_SCOPES } from "../../../config/inferenceScopes";
import { resolveCloudCleanupTonePayload } from "../../../config/prompts";
import { errorFromIpcResult } from "../../../helpers/ipcErrorFields";
import { withSessionRefresh } from "../../../lib/auth";
import { getSettings } from "../../../stores/settingsStore";
import logger from "../../../utils/logger";
import { toCloudDictionaryFields } from "../../../utils/snippets";
import { requestCancelledError, requestSignal } from "../requestCancellation";

export const openwhisprProvider: InferenceProvider = {
  id: "openwhispr",
  supportsImages: true,
  async call({ text, model, agentName, config, ctx, onManagedCleanupApplied }) {
    logger.logReasoning("OPENWHISPR_START", {
      model,
      agentName,
      hasScreenContext: !!config.screenContext,
    });

    const baseCustomPrompt = config.systemPrompt
      ? undefined
      : (config.cleanupPrompt ?? getSettings().customPrompts.cleanup) || undefined;
    const cloudTonePayload =
      config.systemPrompt || config.cleanupPrompt
        ? {
            customPrompt: baseCustomPrompt,
            toneFields: config.toneStyle?.tone
              ? { appCategory: config.toneStyle.appCategory, tone: config.toneStyle.tone }
              : {},
          }
        : resolveCloudCleanupTonePayload(config.toneStyle, baseCustomPrompt, ctx.getUiLanguage(), {
            language: config.language || ctx.getPreferredLanguage(),
            cleanupEnglishVariant: config.cleanupEnglishVariant,
          });

    // "agent" only rides with a screenshot (which already requires the new
    // API) — older servers reject unknown promptMode values, so plain agent
    // requests omit it. Explicit "cleanup" stops the server flipping to the
    // action prompt on an agent-name mention. Distinct from requestPurpose
    // (org-policy enforcement) and purpose (the server's model chain).
    const promptMode = config.systemPrompt
      ? config.screenContext
        ? "agent"
        : undefined
      : "cleanup";

    const signal = requestSignal(config.requestId);
    if (signal?.aborted) throw requestCancelledError();
    const cancel = (): void => {
      void window.electronAPI?.cancelCloudReason?.(config.requestId);
    };
    signal?.addEventListener("abort", cancel, { once: true });

    let result;
    try {
      result = await withSessionRefresh(async () => {
        if (signal?.aborted) throw requestCancelledError();
        const res = await window.electronAPI?.cloudReason?.(text, {
          requestId: config.requestId,
          timeoutSeconds: config.timeoutSeconds,
          agentName,
          ...toCloudDictionaryFields(
            ctx.getCustomDictionary(config.extraDictionaryWords),
            getSettings()
          ),
          customPrompt: cloudTonePayload.customPrompt,
          systemPrompt: config.systemPrompt,
          requestPurpose: config.requiresAgent ? "agent" : undefined,
          promptMode,
          purpose: config.inferenceScope
            ? INFERENCE_SCOPES[config.inferenceScope].cloudPurpose
            : undefined,
          screenContext: config.screenContext,
          ...cloudTonePayload.toneFields,
          language: config.language || ctx.getPreferredLanguage(),
          cleanupScript: config.cleanupScript,
          cleanupEnglishVariant: config.cleanupEnglishVariant,
          locale: ctx.getUiLanguage(),
        });

        if (signal?.aborted) throw requestCancelledError();

        if (!res?.success) {
          throw errorFromIpcResult({
            ...res,
            error: res?.error || "OpenWhispr cloud reasoning failed",
          });
        }

        return res;
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }

    logger.logReasoning("OPENWHISPR_SUCCESS", {
      model: result.model,
      provider: result.provider,
      resultLength: result.text.length,
      promptMode: result.promptMode,
      matchType: result.matchType,
      screenContextApplied: result.screenContextApplied,
    });

    if (result.cleanupApplied === true) onManagedCleanupApplied?.();
    return result.text;
  },
};
