import type { InferenceProvider } from "./types";
import { getCloudModel } from "../../../models/ModelRegistry";
import { wrapCleanupTranscript } from "../../../config/prompts";
import logger from "../../../utils/logger";
import { errorFromIpcResult } from "../../../helpers/ipcErrorFields";
import * as settingsStore from "../../../stores/settingsStore";
import { isRequestCancelled, requestCancelledError } from "../requestCancellation";

export const anthropicProvider: InferenceProvider = {
  id: "anthropic",
  supportsImages: true,
  async call({ text, model, agentName, config, ctx }) {
    if (typeof window === "undefined" || !window.electronAPI) {
      throw new Error("Anthropic reasoning is not available in this environment");
    }

    const wait = settingsStore.waitForSecretPublication as
      ((storeKey: string) => Promise<void>) | undefined;
    await wait?.("anthropicApiKey");

    logger.logReasoning("ANTHROPIC_START", { model, agentName, environment: "browser" });
    const startTime = Date.now();

    logger.logReasoning("ANTHROPIC_IPC_CALL", { model, textLength: text.length });

    const systemPrompt = config.systemPrompt || ctx.getSystemPrompt(agentName, config);
    const userContent = config.systemPrompt ? text : wrapCleanupTranscript(text);
    // Claude models from Opus 4.7 onward reject `temperature` with a 400, so
    // unknown models default to omitting it, which every model accepts.
    const supportsTemperature = getCloudModel(model)?.supportsTemperature ?? false;
    // The account can change while the new key is being published.
    if (isRequestCancelled(config.requestId)) throw requestCancelledError();
    const result = await window.electronAPI.processAnthropicReasoning(
      userContent,
      model,
      agentName,
      {
        ...config,
        systemPrompt,
        supportsTemperature,
      }
    );

    const processingTimeMs = Date.now() - startTime;

    if (!result.success) {
      logger.logReasoning("ANTHROPIC_ERROR", { model, processingTimeMs, error: result.error });
      // Main resolves with the serialized error (code, i18n key, status…) so the
      // toast can translate it.
      throw errorFromIpcResult(result);
    }

    logger.logReasoning("ANTHROPIC_SUCCESS", {
      model,
      processingTimeMs,
      resultLength: result.text.length,
    });
    return result.text;
  },
};
