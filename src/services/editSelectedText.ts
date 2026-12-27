import ReasoningService from "./ReasoningService";
import type { ReasoningConfig } from "./BaseReasoningService";
import { cancelRequest, isRequestCancelled, trackRequest } from "./ai/requestCancellation";
import { providerSupportsImages } from "./ai/inferenceProviders";
import { getSettings } from "../stores/settingsStore";
import { resolveChatStreamingInference } from "../helpers/dictationAgentInference";
import { resolveModeProvider } from "../helpers/dictationRouting";
import {
  buildLocalSelectionEditSystemPrompt,
  buildLocalSelectionEditUserPrompt,
  buildSelectionEditSystemPrompt,
  buildSelectionEditUserPrompt,
  createSelectionCompletionMarker,
  extractLocalSelectionEditReplacement,
  extractSelectionEditReplacement,
  isSelectionQuestionResponse,
  SELECTION_EDIT_RESPONSE_FORMAT,
} from "../helpers/selectionEditing";
import { appendScreenContextSuffix, resolvePrompt } from "../config/prompts";
import { formatActiveWindowSuffix } from "../utils/activeWindowContext";
import { getLlmDictionaryWords } from "../utils/snippets";
import { getAgentName } from "../utils/agentName";
import { currentAgentAttachment, subscribeScreenRouteChange } from "../helpers/agentScreenContext";
import {
  findAppRuleById,
  resolveDictationToneStyle,
  type ToneAppCategory,
} from "../config/toneStyle";
import { selectionEditToneSentence } from "../config/prompts/toneStyle";
import type { ChatImageAttachment } from "../components/chat/types";
import { shouldRetryWithoutScreenContext } from "../utils/screenContextFallback";

/** Null means the instruction asks about the selection; answer it in chat. */
export async function editSelectedText(
  instruction: string,
  selectedText: string,
  {
    attachment,
    appCategory,
    matchedRuleId,
    signal,
  }: {
    attachment?: ChatImageAttachment | null;
    appCategory?: ToneAppCategory | null;
    matchedRuleId?: string | null;
    signal: AbortSignal;
  }
): Promise<string | null> {
  attachment = currentAgentAttachment(attachment);
  const settings = getSettings();
  const agentName = getAgentName();
  const { config: target, attachScreenContext } = resolveChatStreamingInference(settings, {
    inferenceScope: "dictationAgent",
    hasScreenContext: Boolean(attachment),
    isProviderImageWired: providerSupportsImages,
  });
  const provider = resolveModeProvider({
    isCloud: settings.isSignedIn && target.mode === "openwhispr",
    mode: target.mode,
    provider: target.provider,
  });
  const local = provider === "local";
  const screenContext =
    attachment && attachScreenContext
      ? {
          data: attachment.image,
          mediaType: attachment.mediaType,
          ...(attachment.manual ? { manual: true } : {}),
        }
      : undefined;
  // Cloud's vision chain can omit a nonce, and /reason does not expose its
  // finish reason. JSON rejects interrupted strings without server finish metadata.
  const usesJsonResponse = local || (provider === "openwhispr" && Boolean(screenContext));
  const marker = usesJsonResponse ? "" : createSelectionCompletionMarker();
  const dictionary = getLlmDictionaryWords(settings, { includeTriggers: false });
  const matchedRule = findAppRuleById(settings.appDictationRules, matchedRuleId);
  const resolvedToneStyle = resolveDictationToneStyle(
    settings.toneStyles,
    appCategory ?? null,
    matchedRule,
    settings.toneStyleEnabled
  );
  const toneSentence = selectionEditToneSentence(resolvedToneStyle);
  const cloudBasePrompt = [
    resolvePrompt("dictationAgent", {
      agentName,
      language: settings.preferredLanguage,
      customDictionary: dictionary,
      uiLanguage: settings.uiLanguage,
    }),
    toneSentence,
  ]
    .filter(Boolean)
    .join("\n\n");
  const systemPrompt = usesJsonResponse
    ? buildLocalSelectionEditSystemPrompt({
        customPrompt: local
          ? settings.customPrompts.dictationAgent.replaceAll("{{agentName}}", agentName)
          : cloudBasePrompt,
        dictionary: local ? dictionary : [],
        toneSentence: local ? toneSentence : "",
      })
    : buildSelectionEditSystemPrompt(cloudBasePrompt, marker);
  const config: ReasoningConfig = {
    inferenceScope: "dictationAgent",
    requiresAgent: true,
    provider,
    lanUrl: target.mode === "self-hosted" ? target.remoteUrl : undefined,
    baseUrl: target.mode === "providers" && provider === "custom" ? target.cloudBaseUrl : undefined,
    customApiKey: target.customApiKey,
    disableThinking: local || target.disableThinking,
    reasoningEffort: target.reasoningEffort,
    systemPrompt,
    maxTokens: 8192,
    contextSize: 16384,
    temperature: 0.2,
    requireCompleteOutput: true,
    ...(local
      ? { responseFormat: { ...SELECTION_EDIT_RESPONSE_FORMAT, type: "json_object" as const } }
      : {}),
    requestId: crypto.randomUUID(),
  };
  if (screenContext) {
    config.screenContext = screenContext;
    const windowSuffix = formatActiveWindowSuffix(attachment?.activeWindow);
    const screenPrompt =
      appendScreenContextSuffix(cloudBasePrompt, settings.uiLanguage) + windowSuffix;
    config.systemPrompt = local
      ? appendScreenContextSuffix(systemPrompt, settings.uiLanguage) + windowSuffix
      : usesJsonResponse
        ? buildLocalSelectionEditSystemPrompt({ customPrompt: screenPrompt })
        : buildSelectionEditSystemPrompt(screenPrompt, marker);
  }
  const requestId = config.requestId!;
  const releaseRequest = trackRequest(requestId);
  const cancel = (): void => {
    cancelRequest(requestId);
    if (local) void window.electronAPI?.cancelLocalReasoning?.(requestId);
  };
  const offScreenChange = screenContext
    ? subscribeScreenRouteChange(cancel, { manual: attachment?.manual })
    : undefined;
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", cancel, { once: true });
    const run = (runConfig: ReasoningConfig): Promise<string> =>
      ReasoningService.processText(
        usesJsonResponse
          ? buildLocalSelectionEditUserPrompt(instruction, selectedText)
          : buildSelectionEditUserPrompt(instruction, selectedText),
        target.model,
        agentName,
        runConfig
      );
    let result: string;
    try {
      result = await run(config);
    } catch (error) {
      // Only rerun text-only when the model or endpoint rejected the screenshot;
      // timeouts, rate limits, auth failures, and outages must surface directly.
      if (
        !config.screenContext ||
        isRequestCancelled(requestId) ||
        !shouldRetryWithoutScreenContext(error)
      ) {
        throw error;
      }
      result = await run({ ...config, screenContext: undefined, systemPrompt });
    }
    signal.throwIfAborted();
    if (isSelectionQuestionResponse(result, marker)) return null;
    return usesJsonResponse
      ? extractLocalSelectionEditReplacement(result)
      : extractSelectionEditReplacement(result, marker);
  } finally {
    signal.removeEventListener("abort", cancel);
    offScreenChange?.();
    releaseRequest();
  }
}
