import type { InferenceProvider } from "./types";
import { buildApiUrl, scalewayBaseUrl } from "../../../config/constants";
import { getSettings } from "../../../stores/settingsStore";
import logger from "../../../utils/logger";

export const scalewayProvider: InferenceProvider = {
  id: "scaleway",
  async call({ text, model, agentName, config, ctx }) {
    logger.logReasoning("SCALEWAY_START", { model, agentName });
    const apiKey = await ctx.getApiKey("scaleway");
    const endpoint = buildApiUrl(
      scalewayBaseUrl(getSettings().scalewayProjectId),
      "/chat/completions"
    );
    return ctx.callChatCompletionsApi(endpoint, apiKey, model, text, agentName, config, "Scaleway");
  },
};
