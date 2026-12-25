import { requestSignal, requestCancelledError } from "../requestCancellation";
import type { InferenceProvider } from "./types";
import {
  getOpenAiApiConfig,
  getCloudModel,
  isEnterpriseProvider,
  type EnterpriseTextProvider,
} from "../../../models/ModelRegistry";
import { getSettings } from "../../../stores/settingsStore";
import {
  getEnterpriseCallSettings,
  waitForEnterpriseSecretPublication,
} from "../enterpriseSettings";
import { wrapCleanupTranscript } from "../../../config/prompts";
import { getLlmRequestTimeoutSeconds } from "../../../helpers/llmRequestTimeout.js";
import logger from "../../../utils/logger";

export const enterpriseProvider: InferenceProvider = {
  id: "enterprise",
  async call({ text, model, agentName, config, ctx }) {
    if (typeof window === "undefined" || !window.electronAPI) {
      throw new Error("Enterprise reasoning is not available in this environment");
    }

    const provider = config.provider || getSettings().cleanupProvider;
    if (provider !== "anthropic" && !isEnterpriseProvider(provider)) {
      throw new Error(`Unsupported enterprise provider: ${provider}`);
    }
    const enterpriseId = provider as EnterpriseTextProvider;

    logger.logReasoning("ENTERPRISE_START", { provider: enterpriseId, model, agentName });

    const systemPrompt = config.systemPrompt || ctx.getSystemPrompt(agentName, config);
    const userContent = config.systemPrompt ? text : wrapCleanupTranscript(text);
    const supportsTemperature =
      provider === "anthropic"
        ? getCloudModel(model, "anthropic")?.supportsTemperature === true
        : getOpenAiApiConfig(model).supportsTemperature;

    const callSettings = getEnterpriseCallSettings(
      enterpriseId,
      config.inferenceScope || "dictationCleanup"
    );
    await waitForEnterpriseSecretPublication(enterpriseId, callSettings);

    const startTime = Date.now();
    const signal = requestSignal(config.requestId);
    if (signal?.aborted) throw requestCancelledError();
    const cancel = (): void => window.electronAPI.cancelEnterpriseReasoning?.(config.requestId);
    signal?.addEventListener("abort", cancel, { once: true });
    let result;
    try {
      result = await window.electronAPI.processEnterpriseReasoning(userContent, model, agentName, {
        ...config,
        systemPrompt,
        provider: enterpriseId,
        supportsTemperature,
        timeoutMs: getLlmRequestTimeoutSeconds({ scope: config.inferenceScope }) * 1000,
        ...callSettings,
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
    const processingTimeMs = Date.now() - startTime;

    if (!result.success) {
      logger.logReasoning("ENTERPRISE_ERROR", {
        provider: enterpriseId,
        model,
        processingTimeMs,
        error: result.error,
      });
      const enhanced = new Error(result.error || `${enterpriseId} reasoning failed`) as Error & {
        code?: string;
        messageKey?: string;
        messageParams?: Record<string, string | number>;
        action?: string;
        actionKey?: string;
        copyCommand?: string;
        retryable?: boolean;
        technicalDetails?: {
          status?: number;
          exceptionType?: string;
          requestId?: string;
          underlyingError?: string;
        };
      };
      if (result.code) enhanced.code = result.code;
      enhanced.messageKey = result.messageKey;
      enhanced.messageParams = result.messageParams;
      enhanced.action = result.action;
      enhanced.actionKey = result.actionKey;
      enhanced.copyCommand = result.copyCommand;
      enhanced.retryable = result.retryable ?? false;
      enhanced.technicalDetails = result.technicalDetails;
      throw enhanced;
    }

    logger.logReasoning("ENTERPRISE_SUCCESS", {
      provider: enterpriseId,
      model,
      processingTimeMs,
      resultLength: result.text?.length || 0,
    });
    return result.text || "";
  },
};
