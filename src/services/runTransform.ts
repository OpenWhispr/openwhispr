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
import { createSelectionCompletionMarker } from "../helpers/selectionEditing";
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
import { resolveDictationToneStyle, type ToneAppCategory } from "../config/toneStyle";
import { transformToneSentence } from "../config/prompts/toneStyle";
import { assertReasoningAllowedByPolicy } from "./reasoningPolicy";

export interface RunTransformOptions {
  transformId: string;
  selectedText: string;
  appCategory?: ToneAppCategory | null;
  signal: AbortSignal;
}

export { hasCleanupModelForTransforms } from "../components/toneStyle/dictationCleanup";

export async function runTransformOnText({
  transformId,
  selectedText,
  appCategory,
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

  const hasRoute =
    managed.kind === "managed"
      ? Boolean(model)
      : cleanup.mode === "openwhispr"
        ? isCloud
        : cleanup.mode === "self-hosted"
          ? Boolean(cleanup.remoteUrl?.trim())
          : Boolean(model);
  if (!hasRoute) {
    throw Object.assign(new Error("No dictation cleanup model configured"), {
      code: "TRANSFORM_NO_MODEL",
      settingsTarget: "dictationCleanup",
    });
  }

  const local = provider === "local";
  const usesJsonResponse = local;
  const marker = usesJsonResponse ? "" : createSelectionCompletionMarker();
  const dictionary = getLlmDictionaryWords(settings, { includeTriggers: true });
  const toneSentence =
    transform.respectToneStyle && settings.toneStyleEnabled
      ? transformToneSentence(resolveDictationToneStyle(settings.toneStyles, appCategory ?? null))
      : "";

  const systemPrompt = usesJsonResponse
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
    temperature: 0.2,
    requireCompleteOutput: true,
    ...(local
      ? {
          responseFormat: {
            ...TRANSFORM_LOCAL_RESPONSE_FORMAT,
            type: "json_object" as const,
          },
        }
      : {}),
    requestId: crypto.randomUUID(),
  };

  const requestId = config.requestId!;
  const releaseRequest = trackRequest(requestId);
  const cancel = (): void => {
    cancelRequest(requestId);
    if (local) void window.electronAPI?.cancelLocalReasoning?.(requestId);
    if (provider === "openwhispr") void window.electronAPI?.cancelCloudReason?.();
  };

  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    const result = await ReasoningService.processText(
      buildTransformUserPrompt(transform.instruction, selectedText, { local: usesJsonResponse }),
      model,
      getAgentName(),
      config
    );
    signal.throwIfAborted();
    return extractTransformReplacement(result, {
      local: usesJsonResponse,
      completionMarker: marker,
    });
  } finally {
    signal.removeEventListener("abort", cancel);
    releaseRequest();
  }
}
