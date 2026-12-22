import ReasoningService from "../../services/ReasoningService";
import type { ReasoningConfig } from "../../services/BaseReasoningService";
import { cancelRequest, trackRequest } from "../../services/ai/requestCancellation";
import {
  getSettings,
  selectIsCloudCleanupMode,
  selectResolvedLLMConfig,
} from "../../stores/settingsStore";
import {
  getManagedScopeResolution,
  refreshEnterpriseIdentityForUse,
} from "../../stores/enterpriseIdentityStore";
import { resolveDictationToneStyle } from "../../config/toneStyle";
import { resolveModeProvider, resolveModeReachability } from "../../helpers/dictationRouting.js";
import { hasTextContent } from "../../helpers/translationChain.js";
import { getAgentName } from "../../utils/agentName";
import {
  applyChineseScript,
  applyChineseScriptAfterCleanup,
  getCleanupLanguageContext,
  resolveChineseScriptTarget,
} from "../../utils/chineseScript";
import { applyEnglishSpelling, resolveEnglishVariantTarget } from "../../utils/englishSpelling";
import { getDictionaryHintWords, standaloneSnippetTrigger } from "../../utils/snippets";
import { expandSnippetsWithRuntimeContext } from "../../utils/snippetRuntimeContext";
import logger from "../../utils/logger";

const ANNOTATE_CLEANUP_BUSY_WAIT_MS = 2000;

export interface AnnotateCleanupDeps {
  getSettings?: typeof getSettings;
  getManagedScopeResolution?: typeof getManagedScopeResolution;
  refreshEnterpriseIdentityForUse?: typeof refreshEnterpriseIdentityForUse;
  processText?: (
    text: string,
    model: string,
    agentName: string | null,
    config: ReasoningConfig,
    onScriptHandled?: () => void
  ) => Promise<string>;
  getAgentName?: () => string;
  expandSnippets?: typeof expandSnippetsWithRuntimeContext;
  cancelProvider?: (provider: string, requestId: string) => void;
}

function defaultCancelProvider(provider: string, requestId: string): void {
  if (provider === "local") void window.electronAPI?.cancelLocalReasoning?.(requestId);
  if (provider === "openwhispr") void window.electronAPI?.cancelCloudReason?.(requestId);
  if (provider === "anthropic") window.electronAPI?.cancelAnthropicReasoning?.(requestId);
}

/**
 * Runs the user's Dictation Cleanup pipeline (when enabled and reachable),
 * script/spelling finalization, and post-cleanup snippet expansion on voice
 * dictated inside Screen Annotation. Fails open to the raw transcript on any
 * cleanup error so delivery is never blocked.
 */
export async function finalizeAnnotateTranscript(
  rawText: string,
  { signal, deps = {} }: { signal?: AbortSignal; deps?: AnnotateCleanupDeps } = {}
): Promise<string> {
  const normalized = typeof rawText === "string" ? rawText.trim() : "";
  if (!normalized || signal?.aborted) return "";

  const readSettings = deps.getSettings ?? getSettings;
  const readManaged = deps.getManagedScopeResolution ?? getManagedScopeResolution;
  const refreshEnterprise = deps.refreshEnterpriseIdentityForUse ?? refreshEnterpriseIdentityForUse;
  const processText =
    deps.processText ??
    ((text, model, agentName, config, onScriptHandled) =>
      ReasoningService.processText(text, model, agentName, config, onScriptHandled));
  const readAgentName =
    deps.getAgentName ??
    (() => (typeof window !== "undefined" && window.localStorage ? getAgentName() : "OpenWhispr"));
  const expand = deps.expandSnippets ?? expandSnippetsWithRuntimeContext;
  const cancelProvider = deps.cancelProvider ?? defaultCancelProvider;

  let settings = readSettings();
  let text = normalized;
  let scriptHandled = false;

  if (settings.useCleanupModel) {
    try {
      await refreshEnterprise();
    } catch {
      // Managed refresh failure falls through to the current local/manual state.
    }
    if (signal?.aborted) return "";
    settings = readSettings();

    const managed = readManaged("dictationCleanup", settings.enterpriseSetupMode);
    const cleanup = selectResolvedLLMConfig(settings, "dictationCleanup");
    const isCloud = managed.kind !== "managed" && selectIsCloudCleanupMode(settings);
    const isSelfHosted =
      managed.kind !== "managed" && cleanup.mode === "self-hosted" && !!cleanup.remoteUrl?.trim();
    const model =
      managed.kind === "managed" ? managed.model : isCloud ? "" : cleanup.model?.trim() || "";
    const hasCustomEndpoint =
      cleanup.mode !== "providers" ||
      cleanup.provider !== "custom" ||
      !!cleanup.cloudBaseUrl?.trim();
    const cleanupReachable =
      managed.kind === "managed" ||
      (hasCustomEndpoint &&
        resolveModeReachability({
          mode: cleanup.mode,
          provider: cleanup.provider,
          model,
          isCloud,
          isSelfHosted,
        }));

    if (managed.kind !== "error" && cleanupReachable) {
      const requestId = crypto.randomUUID();
      const cancelProviderId =
        managed.kind === "managed"
          ? managed.provider
          : resolveModeProvider({
              isCloud,
              mode: cleanup.mode,
              provider: cleanup.provider,
            });
      const cleanupTemperature =
        cleanup.mode === "providers" && cleanup.provider === "gemini" ? undefined : 0;
      const cleanupConfig: ReasoningConfig = {
        ...getCleanupLanguageContext(
          settings.preferredLanguage,
          settings.chineseScriptPreference,
          settings.englishVariantPreference
        ),
        inferenceScope: "dictationCleanup",
        disableThinking: settings.cleanupDisableThinking,
        reasoningEffort: settings.cleanupReasoningEffort,
        temperature: cleanupTemperature,
        busyWaitMs: ANNOTATE_CLEANUP_BUSY_WAIT_MS,
        requireCompleteOutput: true,
        toneStyle: resolveDictationToneStyle(
          settings.toneStyles,
          "other",
          null,
          settings.toneStyleEnabled
        ),
        requestId,
      };

      const releaseRequest = trackRequest(requestId);
      const onAbort = (): void => {
        cancelRequest(requestId);
        if (cancelProviderId) cancelProvider(cancelProviderId, requestId);
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        const cleaned = await processText(normalized, model, readAgentName(), cleanupConfig, () => {
          scriptHandled = true;
        });
        if (signal?.aborted) return "";
        if (hasTextContent(cleaned)) {
          text = cleaned.trim();
        }
      } catch (error) {
        if (signal?.aborted) return "";
        logger.warn(
          "Annotate transcript cleanup failed, keeping raw transcript",
          { error: error instanceof Error ? error.message : String(error) },
          "annotate"
        );
      } finally {
        signal?.removeEventListener("abort", onAbort);
        releaseRequest();
      }
    }
  }

  if (signal?.aborted) return "";

  try {
    const chineseTarget = resolveChineseScriptTarget(
      settings.preferredLanguage,
      settings.chineseScriptPreference,
      text
    );
    if (chineseTarget) {
      text = scriptHandled
        ? await applyChineseScriptAfterCleanup(text, chineseTarget)
        : await applyChineseScript(text, chineseTarget);
      if (signal?.aborted) return "";
    }

    const englishTarget = resolveEnglishVariantTarget(
      settings.preferredLanguage,
      settings.englishVariantPreference,
      text
    );
    if (englishTarget) {
      text = applyEnglishSpelling(text, englishTarget, {
        preserveWords: getDictionaryHintWords(settings),
      });
    }
  } catch (error) {
    if (signal?.aborted) return "";
    logger.warn(
      "Annotate script/spelling finalization failed, keeping text",
      { error: error instanceof Error ? error.message : String(error) },
      "annotate"
    );
  }

  const standaloneTrigger = standaloneSnippetTrigger(text, settings.snippets);
  try {
    const expanded = await expand(
      standaloneTrigger ?? text,
      settings.snippets,
      settings.uiLanguage
    );
    return signal?.aborted ? "" : expanded.trim();
  } catch {
    return signal?.aborted ? "" : text.trim();
  }
}
