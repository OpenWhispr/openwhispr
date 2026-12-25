import type { ReasoningConfig } from "../BaseReasoningService";
import {
  getCloudModel,
  getOpenAiApiConfig,
  type OpenAiApiConfig,
  type ReasoningEffortCapability,
} from "../../models/ModelRegistry";
import {
  getReasoningEffortCapability,
  hasSelectableReasoningEffort,
  isReasoningEffortSupported,
  OPEN_ENDPOINT_PROVIDERS,
} from "../../models/reasoningEffort";
import { matchesHost } from "../../utils/urlUtils";
import { detectEndpointDialect } from "./thinkingSuppressionDialects";
import { getModelFamilyConstraints } from "./modelFamilyConstraints";
import { applyThinkingSuppression, isThinkingSuppressed } from "./thinkingSuppression";

/**
 * Providers whose OpenAI-compat chat endpoints speak the legacy shape: always
 * `max_tokens`, always `temperature`. Groq's registry entries carry no
 * tokenParam and its ids don't match the OpenAI fallback heuristics; Tinfoil's
 * catalog is dynamic (models outside the registry must not fall through to
 * `max_completion_tokens`); local/lan are llama.cpp-style servers.
 */
const LEGACY_CHAT_COMPLETIONS_PROVIDERS = new Set(["local", "lan", "groq", "tinfoil", "corti"]);

/**
 * Known OpenAI models that require `max_completion_tokens` even when served
 * through a self-hosted gateway/proxy (LiteLLM, OpenWebUI, OpenAI relay).
 * Returns null for local/unknown ids so llama.cpp/Ollama keep `max_tokens` + `temperature`.
 */
function getLanOpenAiApiConfig(model: string): OpenAiApiConfig | null {
  const upstream = model.includes("/") ? model.slice(model.lastIndexOf("/") + 1) : model;
  const registryModel = getCloudModel(upstream);
  if (registryModel?.tokenParam === "max_completion_tokens") {
    return {
      tokenParam: "max_completion_tokens",
      supportsTemperature: registryModel.supportsTemperature ?? true,
    };
  }
  const normalized = upstream.toLowerCase();
  if (/^gpt-4\.1(?:[-.]|$)/.test(normalized)) {
    return { tokenParam: "max_completion_tokens", supportsTemperature: true };
  }
  if (/^(?:gpt-[56](?:[-.]|$)|o[134](?:-|$))/.test(normalized)) {
    return { tokenParam: "max_completion_tokens", supportsTemperature: false };
  }
  return null;
}

/**
 * Single place that turns (model, provider, endpoint, config) into the
 * parameter set of an OpenAI-compatible chat-completions body: token-limit
 * param, temperature, reasoning effort, and thinking suppression.
 * Callers own `model`/`messages`/`stream`; this owns every tunable param, so
 * a family or provider fact changed in the data tables reaches all transports
 * at once instead of one call site at a time (#1611). Responses bodies get the
 * same effort from responsesReasoningEffort; keep the two in step.
 */
export function applyChatCompletionsParams(
  requestBody: Record<string, unknown>,
  {
    model,
    provider,
    endpoint,
    config,
    maxTokens,
  }: {
    model: string;
    provider: string;
    endpoint?: string | null;
    config: ReasoningConfig;
    maxTokens: number;
  }
): void {
  const providerKey = provider.toLowerCase();
  // No systemPrompt override means the default cleanup path: a deterministic
  // transform, so zero temperature.
  const defaultTemperature = config.systemPrompt ? 0.3 : 0;

  if (LEGACY_CHAT_COMPLETIONS_PROVIDERS.has(providerKey)) {
    const lanOpenAiConfig = providerKey === "lan" ? getLanOpenAiApiConfig(model) : null;
    if (lanOpenAiConfig) {
      requestBody[lanOpenAiConfig.tokenParam] = maxTokens;
      if (lanOpenAiConfig.supportsTemperature) {
        requestBody.temperature = config.temperature ?? defaultTemperature;
      }
    } else {
      requestBody.max_tokens = maxTokens;
      requestBody.temperature = config.temperature ?? defaultTemperature;
    }
  } else {
    // A known endpoint host knows its own request shape better than the model id does.
    const apiConfig = detectEndpointDialect(endpoint) ?? getOpenAiApiConfig(model, providerKey);
    requestBody[apiConfig.tokenParam] = maxTokens;
    if (apiConfig.supportsTemperature) {
      requestBody.temperature = config.temperature ?? defaultTemperature;
    }
  }

  // The user's chosen effort wins; otherwise deterministic transforms
  // (cleanup, selection edits) pin the family's preferred effort — see
  // modelFamilyConstraints for the gpt-oss rationale. A suppressed request has
  // no chosen effort, so applyThinkingSuppression still decides it.
  const familyEffort = getModelFamilyConstraints(model, endpoint)?.reasoningEffort;
  const effort = chosenReasoningEffort(providerKey, model, config, endpoint);
  if (effort) {
    // OpenRouter takes effort only inside its reasoning object.
    if (providerKey === "openrouter") requestBody.reasoning = { effort };
    else requestBody.reasoning_effort = effort;
  } else if (familyEffort?.cleanupValue && isDeterministicTransform(config)) {
    requestBody.reasoning_effort = familyEffort.cleanupValue;
  }

  const suppressed = applyThinkingSuppression(
    requestBody,
    model,
    provider,
    config,
    endpoint ?? undefined
  );
  // Some dialects suppress through other fields, so a default effort beside
  // them would contradict the suppression.
  if (!suppressed && !effort && familyEffort?.defaultValue) {
    requestBody.reasoning_effort ??= familyEffort.defaultValue;
  }
}

/**
 * The effort for a Responses API body (`reasoning: { effort }`), by the same
 * rules as the chat body above. Suppression sends the family's floor, or
 * "none" like the generic chat dialect; with no choice, a model outside the
 * family table sends no effort, leaving the server's default.
 */
export function responsesReasoningEffort(
  model: string,
  provider: string,
  config: ReasoningConfig,
  endpoint?: string | null
): string | undefined {
  const familyEffort = getModelFamilyConstraints(model, endpoint)?.reasoningEffort;
  if (isThinkingSuppressed(model, config)) {
    // Native OpenAI shows no toggle, so its default-on value is not the user's
    // choice: a model id the registry no longer lists keeps the server's default.
    return (
      familyEffort?.suppressValue ?? (provider.toLowerCase() === "openai" ? undefined : "none")
    );
  }
  const effort = chosenReasoningEffort(provider, model, config, endpoint);
  if (effort) return effort;
  if (familyEffort?.cleanupValue && isDeterministicTransform(config)) {
    return familyEffort.cleanupValue;
  }
  return familyEffort?.defaultValue;
}

/**
 * The levels Settings offers for this provider, model and endpoint, or null
 * when it shows no picker: thinking is suppressed, the toggle Custom and
 * OpenRouter show for every model is on, or the model has fewer than two.
 */
export function selectableReasoningEffort(
  provider: string,
  model: string,
  config: ReasoningConfig,
  endpoint?: string | null
): ReasoningEffortCapability | null {
  const providerKey = provider.toLowerCase();
  if (!model || isThinkingSuppressed(model, config)) return null;
  if (OPEN_ENDPOINT_PROVIDERS.has(providerKey) && config.disableThinking === true) return null;
  const capability = getReasoningEffortCapability(providerKey, model, endpoint);
  return hasSelectableReasoningEffort(capability) ? capability : null;
}

/**
 * The effort the user picked for this scope, when Settings offers it for this
 * provider and model. A stored level it doesn't offer (the model, provider or
 * toggle changed since) is ignored.
 */
export function chosenReasoningEffort(
  provider: string,
  model: string,
  config: ReasoningConfig,
  endpoint?: string | null
): string | undefined {
  const effort = config.reasoningEffort;
  return isReasoningEffortSupported(
    selectableReasoningEffort(provider, model, config, endpoint),
    effort
  )
    ? effort
    : undefined;
}

function isDeterministicTransform(config: ReasoningConfig): boolean {
  return !config.systemPrompt || !!config.requireCompleteOutput;
}

/** Finish reasons that mean the output hit the token cap, across providers. */
export function isTruncatedFinishReason(reason: unknown): boolean {
  return reason === "length" || reason === "max_tokens";
}

/**
 * Dictation cleanup renders these errors as the toast title, so they carry the key
 * the renderer translates. Anthropic and enterprise attach the same key on the
 * main-process side; local llama reports a code that localInferenceError.ts maps.
 */
export const TRUNCATED_OUTPUT_MESSAGE_KEY =
  "hooks.audioRecording.errorDescriptions.cleanupTruncated";
export const EMPTY_OUTPUT_MESSAGE_KEY = "hooks.audioRecording.errorDescriptions.cleanupEmptyReply";

/** Output cut off at the token cap; providers may pass their own wording for the logs. */
export function truncatedOutputError(
  message = "Model output was truncated"
): Error & { messageKey: string } {
  return Object.assign(new Error(message), { messageKey: TRUNCATED_OUTPUT_MESSAGE_KEY });
}

/**
 * Code on the truncated error for a reply cut off before any answer: a reasoning
 * model spent the whole output cap thinking. Note formatting retries those (#2008).
 */
export const OUTPUT_LIMIT_BEFORE_ANSWER_CODE = "OUTPUT_LIMIT_BEFORE_ANSWER";

// A reasoning model's hidden reasoning counts against the output cap; OpenAI
// recommends reserving at least 25k tokens for reasoning plus output. A cap,
// not a spend: an unused allowance costs nothing.
export const REASONING_MODEL_MIN_OUTPUT_TOKENS = 25_000;

/** A reply with no text at all; providers pass their own wording for the logs. */
export function emptyOutputError(
  message = "Model returned an empty response"
): Error & { messageKey: string } {
  return Object.assign(new Error(message), { messageKey: EMPTY_OUTPUT_MESSAGE_KEY });
}

/**
 * Error for a completion that produced no text, or null when the caller may
 * echo its input instead. Only the default cleanup transform (no systemPrompt)
 * may echo: a prompted task would take its raw material as the finished result.
 */
export function emptyResponseError(
  providerName: string,
  config: ReasoningConfig,
  responseIncomplete: boolean
): Error | null {
  if (responseIncomplete) {
    return Object.assign(
      truncatedOutputError("Model ran out of output tokens before producing a response"),
      { code: OUTPUT_LIMIT_BEFORE_ANSWER_CODE }
    );
  }
  if (config.requireCompleteOutput) return emptyOutputError();
  if (config.systemPrompt) return new Error(`${providerName} returned empty response`);
  return null;
}

/**
 * Shaped params a backend may reject by name with a 400/422. Only params this
 * module's shaping layer added are strippable — never messages or model — so a
 * retry degrades the request (model reasons when asked not to, default
 * sampling) instead of failing it outright. The strip is logged loudly: a
 * fallback that keeps firing is a dialect bug to fix, not a rescue.
 */
const STRIPPABLE_SHAPED_PARAMS = [
  "reasoning_effort",
  "chat_template_kwargs",
  "thinking",
  "think",
  "temperature",
] as const;

type TokenLimitParam = "max_tokens" | "max_completion_tokens";

const PARAM_REJECTION_HINT =
  /\b(?:unsupported|not supported|unrecognized|unknown|unexpected|not permitted|not allowed|extra inputs?|deprecated|invalid (?:parameter|argument|field|property))\b/i;

function tokenParamSwapForError(
  requestBody: Record<string, unknown>,
  errorText: string
): [TokenLimitParam, TokenLimitParam] | null {
  const hasMaxTokens = "max_tokens" in requestBody;
  const hasMaxCompletionTokens = "max_completion_tokens" in requestBody;
  if (hasMaxTokens === hasMaxCompletionTokens) return null;
  const from: TokenLimitParam = hasMaxTokens ? "max_tokens" : "max_completion_tokens";
  const to: TokenLimitParam = from === "max_tokens" ? "max_completion_tokens" : "max_tokens";
  if (new RegExp(`\\b${to}\\b`, "i").test(errorText)) return [from, to];
  if (new RegExp(`\\b${from}\\b`, "i").test(errorText) && PARAM_REJECTION_HINT.test(errorText)) {
    return [from, to];
  }
  return null;
}

/**
 * Values a server rejected, as `endpoint, model, param=value` → when the
 * memory expires. Keyed by value, so another effort level is still sent; the
 * expiry retries a value once the model behind the endpoint may have changed.
 */
const rejectedParams = new Map<string, number>();
const REJECTION_MEMORY_MS = 10 * 60 * 1000;

/**
 * Accepted token-limit param per `(endpoint, model)` learned from a 400/422
 * swap, bounded in size and TTL so a model change behind the endpoint recovers.
 */
const rememberedTokenParams = new Map<string, { param: TokenLimitParam; expiresAt: number }>();
const MAX_TOKEN_PARAM_MEMORY_ENTRIES = 256;
const MAX_NAMED_FALLBACK_RETRIES = 3;

function rememberTokenParam(key: string, param: TokenLimitParam, now: number): void {
  rememberedTokenParams.delete(key);
  if (rememberedTokenParams.size >= MAX_TOKEN_PARAM_MEMORY_ENTRIES) {
    for (const [entryKey, entry] of rememberedTokenParams) {
      if (entry.expiresAt <= now) rememberedTokenParams.delete(entryKey);
    }
    while (rememberedTokenParams.size >= MAX_TOKEN_PARAM_MEMORY_ENTRIES) {
      const oldest = rememberedTokenParams.keys().next().value;
      if (oldest === undefined) break;
      rememberedTokenParams.delete(oldest);
    }
  }
  rememberedTokenParams.set(key, { param, expiresAt: now + REJECTION_MEMORY_MS });
}

/** `remembered`: adjusted up front because an earlier retry proved it rejected. */
export type ParamFallbackDetails = {
  status?: number;
  stripped: string[];
  swapped?: [TokenLimitParam, TokenLimitParam];
  remembered?: true;
};

/**
 * Fetch with a bounded param-stripping and token-param-swapping ladder for
 * 400/422 rejections. Rung 1 (blind): old Ollama/strict proxies reject the
 * `reasoning` object without naming it — drop it and retry once. Rung 2
 * (named): strip shaped params the error body names and/or swap `max_tokens`
 * <-> `max_completion_tokens` (at most once) across up to
 * MAX_NAMED_FALLBACK_RETRIES retries; the caller must build the body inside
 * `doFetch` so retries re-serialize. Adjustments whose final retry succeeds
 * are remembered per endpoint and model for REJECTION_MEMORY_MS, so each pays
 * the rejection once rather than on every request. OpenRouter is never
 * remembered: it routes each request to one of several upstreams.
 */
export async function fetchWithParamFallback(
  endpoint: string,
  doFetch: () => Promise<Response>,
  requestBody: Record<string, unknown>,
  logRejection: (details: ParamFallbackDetails) => void
): Promise<Response> {
  const now = Date.now();
  const rejectionKey = (param: string) =>
    `${endpoint}\n${requestBody.model}\n${param}=${JSON.stringify(requestBody[param])}`;
  const tokenParamKey = `${endpoint}\n${requestBody.model}`;
  const canRemember = !matchesHost(endpoint, "openrouter.ai");

  const remembered = ["reasoning", ...STRIPPABLE_SHAPED_PARAMS].filter(
    (param) => param in requestBody && (rejectedParams.get(rejectionKey(param)) ?? 0) > now
  );
  let rememberedSwap: [TokenLimitParam, TokenLimitParam] | null = null;
  const cachedToken = rememberedTokenParams.get(tokenParamKey);
  if (cachedToken) {
    if (cachedToken.expiresAt <= now) {
      rememberedTokenParams.delete(tokenParamKey);
    } else {
      const other: TokenLimitParam =
        cachedToken.param === "max_completion_tokens" ? "max_tokens" : "max_completion_tokens";
      if (other in requestBody && !(cachedToken.param in requestBody)) {
        requestBody[cachedToken.param] = requestBody[other];
        delete requestBody[other];
        rememberedSwap = [other, cachedToken.param];
      }
    }
  }
  if (remembered.length > 0 || rememberedSwap) {
    logRejection({
      stripped: remembered,
      ...(rememberedSwap ? { swapped: rememberedSwap } : {}),
      remembered: true,
    });
    for (const param of remembered) delete requestBody[param];
  }

  const readError = (response: Response) =>
    response
      .clone()
      .text()
      .catch(() => "");

  const pendingRejectedKeys: string[] = [];
  let pendingRememberedToken: TokenLimitParam | null = null;
  const commitMemories = () => {
    if (!canRemember) return;
    const commitNow = Date.now();
    const expiresAt = commitNow + REJECTION_MEMORY_MS;
    for (const key of pendingRejectedKeys) rejectedParams.set(key, expiresAt);
    if (pendingRememberedToken) {
      rememberTokenParam(tokenParamKey, pendingRememberedToken, commitNow);
    }
  };

  let res = await doFetch();
  if (res.ok || (res.status !== 400 && res.status !== 422)) return res;

  if (requestBody.reasoning) {
    // Remembered only when the error names it: a blind 400 may have come from
    // one of several backends behind the same endpoint.
    const reasoningNamed = (await readError(res)).toLowerCase().includes("reasoning");
    if (reasoningNamed) pendingRejectedKeys.push(rejectionKey("reasoning"));
    logRejection({ status: res.status, stripped: ["reasoning"] });
    void res.body?.cancel();
    delete requestBody.reasoning;
    res = await doFetch();
    if (res.ok) {
      commitMemories();
      return res;
    }
    if (res.status !== 400 && res.status !== 422) return res;
  }

  let tokenParamSwapped = false;
  for (let attempt = 0; attempt < MAX_NAMED_FALLBACK_RETRIES; attempt++) {
    const errorText = await readError(res);
    const named = STRIPPABLE_SHAPED_PARAMS.filter(
      (p) => p in requestBody && new RegExp(`\\b${p}\\b`, "i").test(errorText)
    );
    const swap = tokenParamSwapped ? null : tokenParamSwapForError(requestBody, errorText);
    if (named.length === 0 && !swap) break;

    for (const param of named) pendingRejectedKeys.push(rejectionKey(param));
    logRejection({
      status: res.status,
      stripped: named,
      ...(swap ? { swapped: swap } : {}),
    });
    void res.body?.cancel();
    for (const param of named) delete requestBody[param];
    if (swap) {
      const [from, to] = swap;
      requestBody[to] = requestBody[from];
      delete requestBody[from];
      tokenParamSwapped = true;
      pendingRememberedToken = to;
    }
    res = await doFetch();
    if (res.ok) {
      commitMemories();
      return res;
    }
    if (res.status !== 400 && res.status !== 422) return res;
  }
  return res;
}
