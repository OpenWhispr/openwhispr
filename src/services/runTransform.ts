import ReasoningService from "./ReasoningService";
import type { ReasoningConfig } from "./BaseReasoningService";
import { cancelRequest, trackRequest } from "./ai/requestCancellation";
import {
  getSettings,
  selectIsCloudCleanupMode,
  selectResolvedLLMConfig,
} from "../stores/settingsStore";
import {
  getManagedScopeResolution,
  refreshEnterpriseIdentityForUse,
} from "../stores/enterpriseIdentityStore";
import { resolveModeProvider } from "../helpers/dictationRouting";
import { CLOUD_REASON_TASK_TIMEOUT_SECONDS } from "../helpers/llmRequestTimeout.js";
import { createSelectionCompletionMarker } from "../helpers/selectionEditing";
import { stripLeadingThinking } from "../helpers/stripThinking";
import {
  TRANSFORM_LOCAL_RESPONSE_FORMAT,
  buildHostedTransformSystemPrompt,
  buildLocalTransformSystemPrompt,
  buildTransformUserPrompt,
  extractTransformReplacement,
  findTransformById,
} from "../helpers/transforms";
import { getLlmDictionaryWords } from "../utils/snippets";
import { getAgentName } from "../utils/agentName";
import {
  findAppRuleById,
  resolveDictationToneStyle,
  type DictationTargetResolution,
} from "../config/toneStyle";
import { transformToneSentence } from "../config/prompts/toneStyle";
import { getTransformModelIssue } from "../components/toneStyle/dictationCleanup";
import { assertReasoningAllowedByPolicy } from "./reasoningPolicy";

// The user is watching their selection, so a transform won't wait out another model's answer.
const MODEL_BUSY_WAIT_MS = 2000;

export interface RunTransformOptions {
  transformId: string;
  selectedText: string;
  /** The app the selection is in, for a transform that follows Tone & Style. */
  target?: DictationTargetResolution | null;
  signal: AbortSignal;
}

export async function runTransformOnText({
  transformId,
  selectedText,
  target,
  signal,
}: RunTransformOptions): Promise<string> {
  // getSettings() already applies the active policy overlay.
  let settings = getSettings();
  const transform = findTransformById(transformId, settings.customTransforms);
  if (!transform) {
    throw Object.assign(new Error(`Unknown transform: ${transformId}`), {
      code: "TRANSFORM_NOT_FOUND",
    });
  }

  await refreshEnterpriseIdentityForUse();
  signal.throwIfAborted();
  settings = getSettings();

  const managed = getManagedScopeResolution("dictationCleanup", settings.enterpriseSetupMode);
  if (managed.kind === "error") {
    throw Object.assign(new Error(managed.message), {
      code: managed.code,
      messageKey: managed.messageKey,
    });
  }

  const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
  const isCloud = managed.kind !== "managed" && selectIsCloudCleanupMode(settings);
  const effectiveMode = managed.kind === "managed" ? "enterprise" : cleanup.mode;
  const model =
    managed.kind === "managed"
      ? managed.model
      : cleanup.mode === "openwhispr"
        ? ""
        : cleanup.model?.trim() || "";
  const provider =
    managed.kind === "managed"
      ? managed.provider
      : resolveModeProvider({
          isCloud,
          mode: cleanup.mode,
          provider: cleanup.provider,
        });

  assertReasoningAllowedByPolicy(provider || cleanup.provider, effectiveMode, model || undefined);

  const modelIssue = getTransformModelIssue();
  if (modelIssue) {
    throw Object.assign(new Error("The Dictation Cleanup model can't run transforms"), {
      code: "TRANSFORM_NO_MODEL",
      messageKey: modelIssue,
    });
  }

  const local = provider === "local";
  const marker = local ? "" : createSelectionCompletionMarker();
  const dictionary = getLlmDictionaryWords(settings, { includeTriggers: false });
  const toneSentence = transform.respectToneStyle
    ? transformToneSentence(
        resolveDictationToneStyle(
          settings.toneStyles,
          target?.appCategory ?? null,
          findAppRuleById(settings.appDictationRules, target?.matchedRuleId),
          settings.toneStyleEnabled
        )
      )
    : "";

  const systemPrompt = local
    ? buildLocalTransformSystemPrompt({
        instruction: transform.instruction,
        dictionary,
        toneSentence,
      })
    : buildHostedTransformSystemPrompt({
        dictionary,
        toneSentence,
        completionMarker: marker,
      });

  const requestId = crypto.randomUUID();
  const config: ReasoningConfig = {
    inferenceScope: "dictationCleanup",
    provider,
    // Omit lanUrl for self-hosted cleanup so lanProvider reads cleanupRemoteUrl
    // and fetches the latest cleanup custom API key via ctx.getApiKey("custom").
    baseUrl:
      cleanup.mode === "providers" && provider === "custom" ? cleanup.cloudBaseUrl : undefined,
    customApiKey: cleanup.mode === "self-hosted" ? undefined : cleanup.customApiKey,
    disableThinking: local || settings.cleanupDisableThinking,
    reasoningEffort: settings.cleanupReasoningEffort,
    systemPrompt,
    maxTokens: 8192,
    contextSize: 16384,
    busyWaitMs: MODEL_BUSY_WAIT_MS,
    // Runs as cleanup, but a long selection takes longer and has no raw text to fall back on.
    timeoutSeconds: CLOUD_REASON_TASK_TIMEOUT_SECONDS,
    temperature: 0.2,
    requireCompleteOutput: true,
    keepQuotedThinking: true,
    ...(local
      ? {
          responseFormat: {
            ...TRANSFORM_LOCAL_RESPONSE_FORMAT,
            type: "json_object" as const,
          },
        }
      : {}),
    requestId,
  };

  const releaseRequest = trackRequest(requestId);
  const cancel = (): void => {
    cancelRequest(requestId);
    if (local) void window.electronAPI?.cancelLocalReasoning?.(requestId);
    if (provider === "anthropic") window.electronAPI?.cancelAnthropicReasoning?.(requestId);
  };

  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    const result = await ReasoningService.processText(
      buildTransformUserPrompt(transform.instruction, selectedText, { local }),
      model,
      getAgentName(),
      config
    );
    signal.throwIfAborted();
    const cleaned = local ? result : stripLeadingThinking(result);
    return extractTransformReplacement(cleaned, {
      local,
      completionMarker: marker,
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    releaseRequest();
  }
}
