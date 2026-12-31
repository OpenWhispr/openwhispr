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

/** OpenAI families sent `max_completion_tokens`, which the reasoning ones require. */
const COMPLETION_TOKENS_FAMILIES = /^(?:gpt-4\.1|gpt-[56]|o[134])(?:[-.]|$)/;

/**
 * The OpenAI request shape for an id named like an OpenAI model, as a
 * self-hosted gateway (LiteLLM, OpenWebUI) serves it. Null for any other id, so
 * llama.cpp and Ollama models keep the legacy shape.
 */
function getLanOpenAiApiConfig(model: string): OpenAiApiConfig | null {
  const upstream = model.slice(model.lastIndexOf("/") + 1).toLowerCase();
  const needsCompletionTokens =
    getCloudModel(upstream)?.tokenParam === "max_completion_tokens" ||
    COMPLETION_TOKENS_FAMILIES.test(upstream);
  return needsCompletionTokens ? getOpenAiApiConfig(upstream) : null;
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
    requestBody[lanOpenAiConfig?.tokenParam ?? "max_tokens"] = maxTokens;
    if (lanOpenAiConfig?.supportsTemperature !== false) {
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

type TokenLimitParam = OpenAiApiConfig["tokenParam"];

const OTHER_TOKEN_LIMIT_PARAM: Record<TokenLimitParam, TokenLimitParam> = {
  max_tokens: "max_completion_tokens",
  max_completion_tokens: "max_tokens",
};

// No word boundaries here or in the name checks: error bodies are raw JSON, where
// an escaped newline puts an "n" right before the word ("\nExtra inputs").
const PARAM_REJECTION_HINT =
  /unsupported|not support|unrecognized|unknown|unexpected|not permitted|not allowed|extra input|deprecated|invalid (?:parameter|argument|field|property)/i;
const TOKEN_LIMIT_RANGE_HINT =
  /too (?:large|high|big)|at most|exceed|maximum|less than|limit|range/i;

function tokenLimitParam(requestBody: Record<string, unknown>): TokenLimitParam | null {
  if ("max_tokens" in requestBody === "max_completion_tokens" in requestBody) return null;
  return "max_tokens" in requestBody ? "max_tokens" : "max_completion_tokens";
}

/** Whether the error asks for the other token-limit param, not for a smaller value. */
function rejectsTokenLimitParam(sent: TokenLimitParam, errorText: string): boolean {
  const namesOther = errorText.includes(OTHER_TOKEN_LIMIT_PARAM[sent]);
  if (!namesOther && !errorText.includes(sent)) return false;
  if (PARAM_REJECTION_HINT.test(errorText)) return true;
  return namesOther && !TOKEN_LIMIT_RANGE_HINT.test(errorText);
}

function swapTokenLimitParam(requestBody: Record<string, unknown>, from: TokenLimitParam): void {
  requestBody[OTHER_TOKEN_LIMIT_PARAM[from]] = requestBody[from];
  delete requestBody[from];
}

/**
 * What a server rejected → when the memory expires. Shaped params are keyed as
 * `endpoint, model, param=value`, so another effort level is still sent; a
 * token-limit param is keyed without its value, since its name was the problem.
 * The expiry retries once the model behind the endpoint may have changed.
 */
const rejectedParams = new Map<string, number>();
const REJECTION_MEMORY_MS = 10 * 60 * 1000;
const MAX_NAMED_RETRIES = 3;

/**
 * `swapped`: the token-limit param renamed to its counterpart. `remembered`:
 * adjusted up front because an earlier retry proved it rejected.
 */
export type ParamFallbackDetails = {
  status?: number;
  stripped: string[];
  swapped?: TokenLimitParam;
  remembered?: true;
};

/**
 * Fetch with a bounded ladder for 400/422 rejections. Rung 1 (blind): old
 * Ollama/strict proxies reject the `reasoning` object without naming it — drop
 * it and retry once. Rung 2 (named): strip exactly the shaped params the error
 * body names or, when it names none, swap `max_tokens` with
 * `max_completion_tokens` (once) if it rejects the one sent. Servers that
 * report one param at a time get up to MAX_NAMED_RETRIES of these. The caller
 * must build the body inside `doFetch` so retries re-serialize.
 * What the error named and whose change let a retry through is applied up front
 * to later requests to the same endpoint and model for REJECTION_MEMORY_MS, so
 * each pays the rejection once rather than on every request. OpenRouter is
 * never remembered: it routes each request to one of several upstreams.
 */
export async function fetchWithParamFallback(
  endpoint: string,
  doFetch: () => Promise<Response>,
  requestBody: Record<string, unknown>,
  logRejection: (details: ParamFallbackDetails) => void
): Promise<Response> {
  const target = `${endpoint}\n${requestBody.model}`;
  const rejectionKey = (param: string) =>
    param in OTHER_TOKEN_LIMIT_PARAM
      ? `${target}\n${param}`
      : `${target}\n${param}=${JSON.stringify(requestBody[param])}`;
  const isRemembered = (param: string) =>
    (rejectedParams.get(rejectionKey(param)) ?? 0) > Date.now();
  const canRemember = !matchesHost(endpoint, "openrouter.ai");
  const remember = (keys: string[]) => {
    if (!canRemember) return;
    const expiresAt = Date.now() + REJECTION_MEMORY_MS;
    for (const key of keys) rejectedParams.set(key, expiresAt);
  };
  const adjust = (stripped: readonly string[], swapped: TokenLimitParam | null) => {
    for (const param of stripped) delete requestBody[param];
    if (swapped) swapTokenLimitParam(requestBody, swapped);
  };
  const isRejection = (response: Response) => response.status === 400 || response.status === 422;
  const readError = (response: Response) =>
    response
      .clone()
      .text()
      .catch(() => "");

  const knownRejected = ["reasoning", ...STRIPPABLE_SHAPED_PARAMS].filter(
    (param) => param in requestBody && isRemembered(param)
  );
  const sentTokenParam = tokenLimitParam(requestBody);
  const knownSwap = sentTokenParam && isRemembered(sentTokenParam) ? sentTokenParam : null;
  if (knownRejected.length > 0 || knownSwap) {
    logRejection({
      stripped: knownRejected,
      ...(knownSwap && { swapped: knownSwap }),
      remembered: true,
    });
    adjust(knownRejected, knownSwap);
  }

  let res = await doFetch();
  if (!isRejection(res)) return res;

  if (requestBody.reasoning) {
    // Remembered only when the error names it and dropping it was enough: a
    // blind 400 may have come from one of several backends behind the same
    // endpoint, and `reasoning_effort` contains the name too.
    const reasoningNamed = (await readError(res)).toLowerCase().includes("reasoning");
    const key = rejectionKey("reasoning");
    logRejection({ status: res.status, stripped: ["reasoning"] });
    void res.body?.cancel();
    adjust(["reasoning"], null);
    res = await doFetch();
    if (res.ok && reasoningNamed) remember([key]);
    if (!isRejection(res)) return res;
  }

  const rejectedKeys: string[] = [];
  let swappedFrom: TokenLimitParam | null = null;
  for (let retry = 0; retry < MAX_NAMED_RETRIES; retry++) {
    const errorText = await readError(res);
    const named = STRIPPABLE_SHAPED_PARAMS.filter((p) => p in requestBody && errorText.includes(p));
    // A strict server rejecting another param may list the ones it accepts, the
    // token limit among them, so the swap waits for an error that names no other.
    const sent = swappedFrom || named.length > 0 ? null : tokenLimitParam(requestBody);
    const swap = sent && rejectsTokenLimitParam(sent, errorText) ? sent : null;
    if (named.length === 0 && !swap) return res;

    rejectedKeys.push(...named.map(rejectionKey));
    logRejection({ status: res.status, stripped: named, ...(swap && { swapped: swap }) });
    void res.body?.cancel();
    adjust(named, swap);
    swappedFrom ??= swap;
    res = await doFetch();
    if (res.ok) {
      if (swappedFrom) {
        rejectedKeys.push(rejectionKey(swappedFrom));
        // The server takes this one now, whatever it said before.
        rejectedParams.delete(rejectionKey(OTHER_TOKEN_LIMIT_PARAM[swappedFrom]));
      }
      remember(rejectedKeys);
    }
    if (!isRejection(res)) return res;
  }
  return res;
}
