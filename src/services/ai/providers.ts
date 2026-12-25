import { createOpenAI } from "@ai-sdk/openai";
import { createGroq } from "@ai-sdk/groq";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import type { LanguageModel } from "ai";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { InferenceMode } from "../../types/electron";
import { getTinfoilLanguageModel } from "./tinfoilClient";
import { API_ENDPOINTS } from "../../config/constants";
import logger from "../../utils/logger";
import { fetchWithParamFallback } from "./chatRequestBody";
import { openCodeSessionHeaders } from "./openCodeSession";
import {
  assertAgentAllowedByPolicy,
  assertReasoningAllowedByPolicy,
  onPolicyRestriction,
  runningPolicyCheck,
} from "../reasoningPolicy";
import { guardLanguageModel } from "./policyModel";

// Renderer-side AI SDK factory. Cloud + local only — enterprise providers
// (bedrock/azure/vertex) run in the main process via the
// `process-enterprise-reasoning` IPC because their SDKs depend on Node-only
// APIs (fs, process, AWS credential chain) that don't work in the browser.
// See `src/helpers/enterpriseAiProviders.js` for the main-process counterpart.

/**
 * `fetch` for a server whose request shape the SDK can only guess: a turn step
 * rejected over a param is retried as dictation cleanup is, by the same rules.
 * Only a 400/422 answer is ever retried, so never one whose stream has begun.
 * OpenRouter's reasoning control is a top-level field the SDK can't emit, so it
 * is added here.
 */
const paramFallbackFetch =
  (reasoning?: Record<string, unknown> | null): typeof fetch =>
  (input, init) => {
    if (typeof init?.body !== "string") return fetch(input, init);
    const body = JSON.parse(init.body);
    if (reasoning) body.reasoning = reasoning;
    return fetchWithParamFallback(
      input instanceof Request ? input.url : String(input),
      () => fetch(input, { ...init, body: JSON.stringify(body) }),
      body,
      (details) => logger.logReasoning("AGENT_AI_SDK_PARAM_FALLBACK", details)
    );
  };

async function createAIModel(
  provider: string,
  model: string,
  apiKey: string,
  baseURL?: string,
  opts?: {
    disableThinking?: boolean;
    reasoningEffort?: string;
    fetch?: typeof fetch;
    mode?: InferenceMode;
    requiresAgent?: boolean;
    signal?: AbortSignal;
  }
): Promise<LanguageModel> {
  switch (provider) {
    case "openai":
      return createOpenAI({ apiKey })(model);
    case "groq":
      return createGroq({ apiKey })(model);
    case "anthropic":
      // The agent window keeps Chromium's default webSecurity. Anthropic
      // only answers browser-origin requests that opt in with this header;
      // the dictation path avoids the issue by going through IPC.
      return createAnthropic({
        apiKey,
        headers: { "anthropic-dangerous-direct-browser-access": "true" },
      })(model);
    case "gemini":
      return createGoogleGenerativeAI({ apiKey })(model);
    case "tinfoil":
      return getTinfoilLanguageModel(apiKey, model);
    case "corti":
      // Corti's gateway is Chat Completions-compatible, not the OpenAI Responses API.
      return createOpenAI({ apiKey, baseURL: API_ENDPOINTS.CORTI_MODELS_BASE }).chat(model);
    case "custom":
      // Custom OpenAI-compatible servers implement Chat Completions, not the Responses API.
      // One model instance answers one turn, so its session header is that turn's.
      return createOpenAI({
        apiKey,
        baseURL,
        headers: openCodeSessionHeaders(baseURL),
        fetch: paramFallbackFetch(),
      }).chat(model);
    case "openrouter": {
      const reasoning = opts?.disableThinking
        ? { enabled: false }
        : opts?.reasoningEffort
          ? { effort: opts.reasoningEffort }
          : null;
      // OpenRouter implements Chat Completions, not the OpenAI Responses API.
      return createOpenAI({
        apiKey,
        baseURL,
        fetch: paramFallbackFetch(reasoning),
      }).chat(model);
    }
    case "local":
      // The app's own server brings its fetch; without one this is the user's
      // self-hosted server.
      return createOpenAI({
        apiKey: apiKey || "no-key",
        baseURL,
        fetch: opts?.fetch ?? paramFallbackFetch(),
      }).chat(model);
    default:
      throw new Error(`Unsupported AI SDK provider for renderer: ${provider}`);
  }
}

export async function getAIModel(
  ...args: Parameters<typeof createAIModel>
): Promise<LanguageModel> {
  const [provider, model, apiKey, baseURL, opts] = args;
  const mode = opts?.mode ?? (provider === "local" ? "local" : "providers");
  const assertAllowed = () => {
    assertReasoningAllowedByPolicy(provider, mode, model);
    if (opts?.requiresAgent) assertAgentAllowedByPolicy();
  };
  assertAllowed();
  const assertStillAllowed = runningPolicyCheck(assertAllowed);
  const controller = new AbortController();
  const unsubscribe = onPolicyRestriction(assertStillAllowed, (error) => controller.abort(error));
  const signal = opts?.signal
    ? AbortSignal.any([opts.signal, controller.signal])
    : controller.signal;
  try {
    const resolved = await createAIModel(provider, model, apiKey, baseURL, { ...opts, signal });
    signal.throwIfAborted();
    assertStillAllowed();
    return guardLanguageModel(resolved as LanguageModelV3, assertStillAllowed);
  } finally {
    unsubscribe();
  }
}
