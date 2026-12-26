import type { InferenceProvider } from "./types";
import {
  API_ENDPOINTS,
  TOKEN_LIMITS,
  buildApiUrl,
  isGeminiOpenAIBase,
  normalizeBaseUrl,
} from "../../../config/constants";
import { getCloudModel, getOpenAiApiConfig } from "../../../models/ModelRegistry";
import { getSettings } from "../../../stores/settingsStore";
import { withRetry, createApiRetryStrategy } from "../../../utils/retry";
import logger from "../../../utils/logger";
import { canBorrowCleanupCustomKey, resolveConfiguredOpenAIBase } from "../openaiBase";
import {
  applyChatCompletionsParams,
  emptyOutputError,
  emptyResponseError,
  fetchWithParamFallback,
  isTruncatedFinishReason,
  REASONING_MODEL_MIN_OUTPUT_TOKENS,
  responsesReasoningEffort,
  truncatedOutputError,
} from "../chatRequestBody";
import { detectEndpointDialect } from "../thinkingSuppressionDialects";
import { abortOnCancel, isRequestCancelled, requestCancelledError } from "../requestCancellation";
import {
  getLlmRequestTimeoutSeconds,
  llmRequestTimeoutError,
} from "../../../helpers/llmRequestTimeout.js";
import { extractApiErrorMessage } from "../apiErrorMessage";
import { wrapCleanupTranscript } from "../../../config/prompts";
import { openCodeSessionHeaders } from "../openCodeSession";
import {
  asProviderError,
  PROVIDER_ERROR_CODES,
  providerHttpError,
  redactProviderBody,
} from "../../../helpers/providerHttpErrors.js";

const OPENAI_ENDPOINT_PREF_STORAGE_KEY = "openAiEndpointPreference";
const PROBE_TIMEOUT_MS = 2_000;

const endpointPreferenceCache = new Map<string, "responses" | "chat">();
const probedBases = new Set<string>();

// A gateway may serve OpenAI-compatible routes under a path of its own.
// Prefer the typed path after a successful completion, with /v1 still available
// if the typed path returns 404 for a later request.
const typedBaseByResolvedBase = new Map<string, string>();

function getCustomBaseCandidates(
  provider: string,
  configuredBaseUrl: string | undefined,
  resolvedBase: string
): string[] {
  if (provider !== "custom") return [resolvedBase];
  const typedBase = normalizeBaseUrl(configuredBaseUrl);
  if (typedBase === resolvedBase) return [resolvedBase];
  const typedUrl = URL.parse(typedBase);
  if (!typedUrl || typedUrl.pathname === "/" || typedUrl.origin !== new URL(resolvedBase).origin) {
    return [resolvedBase];
  }
  if (typedBaseByResolvedBase.get(resolvedBase) === typedBase) return [typedBase, resolvedBase];
  return [resolvedBase, typedBase];
}

function readStoredPreference(base: string): "responses" | "chat" | undefined {
  if (endpointPreferenceCache.has(base)) {
    return endpointPreferenceCache.get(base);
  }

  if (typeof window === "undefined" || !window.localStorage) {
    return undefined;
  }

  try {
    const raw = window.localStorage.getItem(OPENAI_ENDPOINT_PREF_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return undefined;
    const value = parsed[base];
    if (value === "responses" || value === "chat") {
      endpointPreferenceCache.set(base, value);
      return value;
    }
  } catch {
    return undefined;
  }

  return undefined;
}

function rememberPreference(base: string, preference: "responses" | "chat"): void {
  endpointPreferenceCache.set(base, preference);

  if (typeof window === "undefined" || !window.localStorage) {
    return;
  }

  try {
    const raw = window.localStorage.getItem(OPENAI_ENDPOINT_PREF_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const data = typeof parsed === "object" && parsed !== null ? parsed : {};
    data[base] = preference;
    window.localStorage.setItem(OPENAI_ENDPOINT_PREF_STORAGE_KEY, JSON.stringify(data));
  } catch {}
}

function getEndpointCandidates(base: string): Array<{ url: string; type: "responses" | "chat" }> {
  const lower = base.toLowerCase();

  if (lower.endsWith("/responses") || lower.endsWith("/chat/completions")) {
    const type: "responses" | "chat" = lower.endsWith("/responses") ? "responses" : "chat";
    return [{ url: base, type }];
  }

  const preference = readStoredPreference(base);
  if (preference === "chat") {
    return [{ url: buildApiUrl(base, "/chat/completions"), type: "chat" }];
  }

  return [
    { url: buildApiUrl(base, "/responses"), type: "responses" },
    { url: buildApiUrl(base, "/chat/completions"), type: "chat" },
  ];
}

/** Probe `/v1/models` to detect llama.cpp and prefer `/chat/completions`. */
async function detectServerType(base: string): Promise<void> {
  if (probedBases.has(base) || readStoredPreference(base) !== undefined) {
    return;
  }

  const lower = base.toLowerCase();
  if (lower.endsWith("/responses") || lower.endsWith("/chat/completions")) {
    return;
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(buildApiUrl(base, "/models"), {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      probedBases.add(base);
      return;
    }

    const body = await res.json();
    const first = body?.data?.[0];

    if (first?.owned_by === "llamacpp") {
      rememberPreference(base, "chat");
      logger.logReasoning("LLAMACPP_DETECTED_VIA_MODELS", {
        base,
        modelId: first?.id,
        ownedBy: first.owned_by,
      });
    }

    probedBases.add(base);
  } catch {
    probedBases.add(base);
  } finally {
    clearTimeout(timeoutId);
  }
}

export const openaiProvider: InferenceProvider = {
  id: "openai",
  supportsImages: true,
  async call({ text, model, agentName, config, ctx }) {
    const resolvedProvider = config.provider || getSettings().cleanupProvider || "";
    const isCustomProvider = resolvedProvider === "custom";
    const isOpenRouter = resolvedProvider === "openrouter";

    logger.logReasoning("OPENAI_START", {
      model,
      agentName,
      isCustomProvider,
    });

    const overrideKey = isCustomProvider ? config.customApiKey?.trim() : "";
    const canFallBackToSharedKey = !isCustomProvider || canBorrowCleanupCustomKey(config.baseUrl);
    const apiKey =
      overrideKey ||
      (canFallBackToSharedKey
        ? await ctx.getApiKey(isCustomProvider ? "custom" : isOpenRouter ? "openrouter" : "openai")
        : "");

    if (isRequestCancelled(config.requestId)) throw requestCancelledError();
    logger.logReasoning("OPENAI_API_KEY", {
      hasApiKey: !!apiKey,
      keyLength: apiKey?.length || 0,
    });

    const systemPrompt = config.systemPrompt || ctx.getSystemPrompt(agentName, config);
    const userContent = config.systemPrompt ? text : wrapCleanupTranscript(text);
    const imageDataUrl = config.screenContext
      ? `data:${config.screenContext.mediaType};base64,${config.screenContext.data}`
      : null;
    // The Responses and Chat Completions APIs name image content parts differently.
    const buildMessages = (type: "responses" | "chat") =>
      imageDataUrl
        ? [
            { role: "system", content: systemPrompt },
            {
              role: "user",
              content: [
                type === "responses"
                  ? { type: "input_text", text: userContent }
                  : { type: "text", text: userContent },
                type === "responses"
                  ? { type: "input_image", image_url: imageDataUrl }
                  : { type: "image_url", image_url: { url: imageDataUrl } },
              ],
            },
          ]
        : [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ];

    const openAiBase = isOpenRouter
      ? API_ENDPOINTS.OPENROUTER_BASE
      : resolveConfiguredOpenAIBase(resolvedProvider, config.baseUrl);
    const dialect = detectEndpointDialect(openAiBase);
    // These endpoints speak Chat Completions only — no /responses probe needed.
    const chatOnly = isOpenRouter || !!dialect || isGeminiOpenAIBase(openAiBase);
    const endpointCandidates: Array<{ url: string; type: "responses" | "chat"; base: string }> = [];
    for (const base of getCustomBaseCandidates(resolvedProvider, config.baseUrl, openAiBase)) {
      if (chatOnly) {
        endpointCandidates.push({
          url: buildApiUrl(base, "/chat/completions"),
          type: "chat",
          base,
        });
      } else {
        // Probe the resolved /v1 base only. A typed path is confirmed by inference.
        if (base === openAiBase) await detectServerType(base);
        for (const candidate of getEndpointCandidates(base)) {
          endpointCandidates.push({ ...candidate, base });
        }
      }
    }
    const isCustomEndpoint = openAiBase !== API_ENDPOINTS.OPENAI_BASE;
    // Only the user's own endpoint is self-hosted; isCustomEndpoint also covers OpenRouter.
    const errorContext = {
      provider: isOpenRouter ? "OpenRouter" : "OpenAI",
      selfHosted: isCustomProvider,
      model,
      surface: "llm",
    };
    // One cleanup call is one conversation: every attempt below (endpoint
    // fallback, parameter fallback, retry) reuses the same session id.
    const openCodeHeaders = openCodeSessionHeaders(openAiBase);

    logger.logReasoning("OPENAI_ENDPOINTS", {
      base: openAiBase,
      isCustomEndpoint,
      candidates: endpointCandidates.map((candidate) => candidate.url),
      preference: readStoredPreference(openAiBase) || null,
    });

    if (isCustomEndpoint) {
      logger.logReasoning("CUSTOM_TEXT_CLEANUP_REQUEST", {
        customBase: openAiBase,
        model,
        textLength: text.length,
        hasApiKey: !!apiKey,
        apiKeyPreview: apiKey ? `${apiKey.substring(0, 8)}...` : "(none)",
      });
    }

    // Only registry-known OpenAI reasoning models on OpenAI's own host: an
    // unknown id (fine-tune, proxy) may reject a cap above its output limit.
    const hasReasoningRoom =
      !isCustomEndpoint && getCloudModel(model)?.supportsTemperature === false;

    const retryStrategy = createApiRetryStrategy();
    const { response, base: responseBase } = await withRetry(async () => {
      let lastError: Error | null = null;
      let lastRetryableError: Error | null = null;
      let firstBaseNotFound: Error | null = null;
      let modelNotFound: Error | null = null;

      for (const [index, { url: endpoint, type, base }] of endpointCandidates.entries()) {
        if (isRequestCancelled(config.requestId)) throw requestCancelledError();
        const nextBase = endpointCandidates[index + 1]?.base;
        const switchesBase = nextBase !== undefined && nextBase !== base;
        const controller = new AbortController();
        const timeoutSeconds = getLlmRequestTimeoutSeconds({ scope: config.inferenceScope });
        const timeoutId = setTimeout(() => controller.abort(), timeoutSeconds * 1000);
        const unlinkCancel = abortOnCancel(config.requestId, controller);
        let readingBody = false;
        try {
          const requestedMaxTokens =
            config.maxTokens ||
            Math.max(
              4096,
              ctx.calculateMaxTokens(
                text.length,
                TOKEN_LIMITS.MIN_TOKENS,
                TOKEN_LIMITS.MAX_TOKENS,
                TOKEN_LIMITS.TOKEN_MULTIPLIER
              )
            );
          // A known endpoint host knows its own request shape better than the model id does.
          const apiConfig = dialect ?? getOpenAiApiConfig(model, resolvedProvider);
          const maxTokens = hasReasoningRoom
            ? Math.max(requestedMaxTokens, REASONING_MODEL_MIN_OUTPUT_TOKENS)
            : requestedMaxTokens;

          const requestBody: Record<string, unknown> = { model };

          if (type === "responses") {
            requestBody.input = buildMessages(type);
            requestBody.store = false;
            requestBody.max_output_tokens = maxTokens;
            if (apiConfig.supportsTemperature) {
              requestBody.temperature = config.temperature ?? (config.systemPrompt ? 0.3 : 0);
            }
            const effort = responsesReasoningEffort(model, resolvedProvider, config, openAiBase);
            if (effort) requestBody.reasoning = { effort };
          } else {
            requestBody.messages = buildMessages(type);
            applyChatCompletionsParams(requestBody, {
              model,
              provider: resolvedProvider,
              endpoint: openAiBase,
              config,
              maxTokens,
            });
          }

          const res = await fetchWithParamFallback(
            endpoint,
            () =>
              fetch(endpoint, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
                  ...openCodeHeaders,
                },
                body: JSON.stringify(requestBody),
                signal: controller.signal,
              }),
            requestBody,
            (details) => logger.logReasoning("OPENAI_PARAM_FALLBACK", { endpoint, ...details })
          );

          if (!res.ok) {
            const errorData = await res.json().catch(() => ({ error: res.statusText }));
            const errorMessage = extractApiErrorMessage(
              errorData,
              `OpenAI API error: ${res.status}`
            );
            const httpError = providerHttpError({
              ...errorContext,
              status: res.status,
              body: errorData,
              headers: res.headers,
            });
            if (res.status === 404 && httpError.code === PROVIDER_ERROR_CODES.MODEL_NOT_FOUND) {
              modelNotFound ??= httpError;
            }

            if (res.status === 404 && switchesBase) {
              firstBaseNotFound = httpError;
              if (base !== openAiBase) typedBaseByResolvedBase.delete(openAiBase);
              lastError = httpError;
              logger.logReasoning("OPENAI_BASE_FALLBACK", {
                attemptedEndpoint: endpoint,
                nextBase,
                error: redactProviderBody(errorMessage),
              });
              continue;
            }

            if (res.status === 404 && firstBaseNotFound && nextBase !== base) {
              throw modelNotFound ?? firstBaseNotFound;
            }

            if (
              type === "responses" &&
              !switchesBase &&
              (res.status === 404 || res.status === 405)
            ) {
              lastError = httpError;
              rememberPreference(base, "chat");
              logger.logReasoning("OPENAI_ENDPOINT_FALLBACK", {
                attemptedEndpoint: endpoint,
                error: redactProviderBody(errorMessage),
              });
              continue;
            }

            throw httpError;
          }

          readingBody = true;
          const response = await res.json();
          rememberPreference(base, type);
          return { response, base };
        } catch (error) {
          if ((error as Error).name === "AbortError") {
            if (isRequestCancelled(config.requestId)) throw requestCancelledError();
            throw llmRequestTimeoutError(timeoutSeconds);
          }
          if ((error as { modelLoadFailed?: boolean })?.modelLoadFailed) throw error;
          if (readingBody) {
            if (base !== openAiBase) typedBaseByResolvedBase.delete(openAiBase);
            throw error;
          }
          // A confirmed missing model takes precedence over an earlier retryable probe failure.
          if (firstBaseNotFound && error === modelNotFound) throw error;
          lastError = error as Error;
          if (retryStrategy.shouldRetry(lastError)) {
            lastRetryableError = lastError;
          }
          if (type === "responses" && !switchesBase) {
            logger.logReasoning("OPENAI_ENDPOINT_FALLBACK", {
              attemptedEndpoint: endpoint,
              error: (error as Error).message,
            });
            continue;
          }
          throw lastRetryableError || error;
        } finally {
          clearTimeout(timeoutId);
          unlinkCancel();
        }
      }

      throw lastRetryableError || lastError || new Error("No OpenAI endpoint responded");
    }, retryStrategy).catch((error) => {
      // Classified only once it has left withRetry, so the deadline is still
      // attempted exactly once.
      throw asProviderError(error, errorContext);
    });

    const isResponsesApi = Array.isArray(response?.output);
    const isChatCompletions = Array.isArray(response?.choices);

    const responseIncomplete =
      response?.status === "incomplete" ||
      !!response?.incomplete_details ||
      response?.choices?.some((choice: any) => isTruncatedFinishReason(choice?.finish_reason));
    const contentFiltered =
      response?.incomplete_details?.reason === "content_filter" ||
      response?.choices?.some((choice: any) => choice?.finish_reason === "content_filter");
    if (config.requireCompleteOutput && responseIncomplete) {
      throw truncatedOutputError();
    }

    logger.logReasoning("OPENAI_RAW_RESPONSE", {
      model,
      format: isResponsesApi ? "responses" : isChatCompletions ? "chat_completions" : "unknown",
      hasOutput: isResponsesApi,
      outputLength: isResponsesApi ? response.output.length : 0,
      outputTypes: isResponsesApi
        ? response.output.map((item: { type: string }) => item.type)
        : undefined,
      hasChoices: isChatCompletions,
      choicesLength: isChatCompletions ? response.choices.length : 0,
      usage: response.usage,
    });

    let responseText = "";
    let refusal = "";

    if (isResponsesApi) {
      for (const item of response.output) {
        if (item.type === "message" && item.content) {
          for (const content of item.content) {
            if (content.type === "output_text" && content.text) {
              responseText = content.text.trim();
              break;
            }
            if (content.type === "refusal" && content.refusal) {
              refusal = content.refusal;
            }
          }
          if (responseText) break;
        }
      }
    }

    if (!responseText && typeof response?.output_text === "string") {
      responseText = response.output_text.trim();
    }

    if (!responseText && isChatCompletions) {
      for (const choice of response.choices) {
        const message = choice?.message ?? choice?.delta;
        const content = message?.content;

        if (typeof content === "string" && content.trim()) {
          responseText = content.trim();
          break;
        }

        if (Array.isArray(content)) {
          for (const part of content) {
            if (typeof part?.text === "string" && part.text.trim()) {
              responseText = part.text.trim();
              break;
            }
          }
        }

        if (responseText) break;

        if (typeof choice?.text === "string" && choice.text.trim()) {
          responseText = choice.text.trim();
          break;
        }
      }
    }

    logger.logReasoning("OPENAI_RESPONSE", {
      model,
      responseLength: responseText.length,
      tokensUsed: response.usage?.total_tokens || 0,
      success: true,
      isEmpty: responseText.length === 0,
    });

    if (!responseText) {
      if (responseBase !== openAiBase) typedBaseByResolvedBase.delete(openAiBase);
      if (refusal) {
        throw new Error(`Model declined the request: ${refusal}`);
      }
      // A content filter also marks a Responses reply "incomplete", but no output
      // budget ran out: an empty reply, never retried and never echoed back.
      if (contentFiltered) throw emptyOutputError("Model output was stopped by a content filter");
      const error = emptyResponseError("OpenAI", config, !!responseIncomplete);
      // No retry code: that request already had a retry's room.
      if (error) {
        throw responseIncomplete && hasReasoningRoom ? truncatedOutputError(error.message) : error;
      }
      logger.logReasoning("OPENAI_EMPTY_RESPONSE_FALLBACK", {
        model,
        originalTextLength: text.length,
        reason: "Empty response from API",
      });
      return text;
    }

    if (responseBase !== openAiBase) typedBaseByResolvedBase.set(openAiBase, responseBase);
    return responseText;
  },
};
