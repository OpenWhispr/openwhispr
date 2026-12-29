import type { TFunction } from "i18next";
import type { TranscriptionItem } from "../types/electron";
import {
  applyAppRuleOverrides,
  findAppRuleById,
  hasEnabledAppRules,
  resolveDictationToneStyle,
} from "../config/toneStyle";
import { providerCleanupStandsIn } from "./dictationRouting";
import { refreshFourierOffer, savedAudioFourierAccount } from "./fourierPilotSelection";
import {
  executeTranslationChain,
  hasTextContent,
  shouldRunTranslateStep,
} from "./translationChain";
import {
  captureInferenceOwner,
  DICTATION_INFERENCE_SCOPES,
  getManagedScopeResolution,
} from "../stores/enterpriseIdentityStore";
import { usePolicyStore } from "../stores/policyStore";
import { isTranscriptionContextAllowed, transcriptionChoiceRefusal } from "../stores/policyRules";
import { getEffectiveCleanupModel, getSettings, isCloudCleanupMode } from "../stores/settingsStore";
import {
  allowsPersonalDictationCleanup,
  canUseAssemblyAiRewrite,
  canUseGeminiSmartCleanup,
  getManagedTranscriptionResolution,
} from "../services/managedTranscription";
import { getAgentName } from "../utils/agentName";
import {
  applyChineseScript,
  applyChineseScriptAfterCleanup,
  getCleanupLanguageContext,
  resolveChineseScriptTarget,
} from "../utils/chineseScript";
import { assertValidCleanupOutput } from "../utils/cleanupOutput";
import { providerErrorActions, providerErrorToastProps } from "../utils/describeProviderError";
import {
  applyEnglishSpelling,
  resolveDetectedEnglishOutputLanguage,
  resolveEnglishVariantTarget,
} from "../utils/englishSpelling";
import { resolveEffectiveGeminiMode } from "../utils/gemini";
import logger from "../utils/logger";
import { sarvamTranscriptLanguage } from "../utils/sarvam";
import {
  getDictionaryHintWords,
  getEffectiveDictionaryWords,
  getKeytermDictionaryWords,
  limitBatchKeyterms,
} from "../utils/snippets";

export interface RetrySavedTranscriptionWarning {
  titleKey: string;
  props: ReturnType<typeof providerErrorToastProps>;
}

export interface RetrySavedTranscriptionFailure {
  error?: string;
  message?: string;
  code?: string;
  messageKey?: string;
  messageParams?: Record<string, string | number>;
  settingsTarget?: string;
  technicalDetails?: unknown;
  surface?: string;
}

export type RetrySavedTranscriptionOutcome =
  | {
      status: "success";
      transcription: TranscriptionItem;
      rawText: string;
      warning?: string;
      deliveryOverrides?: { autoPaste?: boolean; keepInClipboard?: boolean };
    }
  | { status: "aborted" }
  | {
      status: "managed-error";
      managed: { message: string; messageKey?: string };
    }
  | {
      status: "policy-refusal";
      refusal: ReturnType<typeof transcriptionChoiceRefusal>;
      actions?: ReturnType<typeof providerErrorActions>;
    }
  | {
      status: "error";
      failure: RetrySavedTranscriptionFailure;
    };

export interface ExecuteRetrySavedTranscriptionParams {
  id: number;
  userId?: string | null;
  useCleanupModel: boolean;
  t: TFunction;
  shouldCommit?: () => boolean;
  onNotice?: (warning: RetrySavedTranscriptionWarning) => void;
}

/**
 * Re-transcribes a saved failed/discarded dictation row through main's
 * `retry-transcription` IPC, applies matching app-rule, translation, cleanup,
 * and script/spelling normalization, and updates the persisted row.
 */
export async function executeRetrySavedTranscription({
  id,
  userId,
  useCleanupModel,
  t,
  shouldCommit,
  onNotice,
}: ExecuteRetrySavedTranscriptionParams): Promise<RetrySavedTranscriptionOutcome> {
  try {
    const savedSettings = getSettings();
    // The app rule the dictation ran with applies again: its language, style
    // and translation.
    const saved = hasEnabledAppRules(savedSettings.appDictationRules)
      ? await window.electronAPI.getTranscriptionById?.(id)
      : null;
    if (shouldCommit && !shouldCommit()) return { status: "aborted" };

    const rule = findAppRuleById(savedSettings.appDictationRules, saved?.app_rule_id);
    const ruleStopsTranslation = rule?.overrides?.translationTarget === "off";
    const withRule = (settings: typeof savedSettings) =>
      applyAppRuleOverrides(
        settings,
        rule,
        saved?.route_kind === "translation" && !rule?.overrides?.translationTarget
      ).settings;
    const ruleToneStyle = rule
      ? resolveDictationToneStyle(savedSettings.toneStyles, null, rule, false)
      : null;
    const cleansUp = useCleanupModel && rule?.style.mode !== "raw";
    const s = withRule(savedSettings);
    const managed = getManagedTranscriptionResolution();
    if (managed?.kind === "error") {
      return { status: "managed-error", managed };
    }
    if (
      !managed &&
      !isTranscriptionContextAllowed(
        usePolicyStore.getState(),
        s,
        "dictation",
        allowsPersonalDictationCleanup
      )
    ) {
      const refusal = transcriptionChoiceRefusal(usePolicyStore.getState(), s, "dictation");
      return {
        status: "policy-refusal",
        refusal,
        ...(refusal ? { actions: providerErrorActions(refusal, t) } : {}),
      };
    }

    const ownerCheck = captureInferenceOwner(DICTATION_INFERENCE_SCOPES);
    const sameOwner = () => ownerCheck() && (!shouldCommit || shouldCommit());

    await refreshFourierOffer(s, userId ?? undefined);
    if (shouldCommit && !shouldCommit()) return { status: "aborted" };

    const result = await window.electronAPI.retryTranscription(id, {
      managed,
      fourierAccount: savedAudioFourierAccount(s, userId ?? undefined),
      useLocalWhisper: s.useLocalWhisper,
      localTranscriptionProvider: s.localTranscriptionProvider,
      cloudTranscriptionMode: s.cloudTranscriptionMode,
      cloudTranscriptionProvider: s.cloudTranscriptionProvider,
      cloudTranscriptionModel: s.cloudTranscriptionModel,
      cloudTranscriptionBaseUrl: s.cloudTranscriptionBaseUrl,
      sarvamMode: s.sarvamMode,
      geminiTranscriptionMode: resolveEffectiveGeminiMode(s, {
        providerLlmAllowed: canUseGeminiSmartCleanup(),
        cleanupReachable: Boolean(getEffectiveCleanupModel() || isCloudCleanupMode()),
        hasAppRuleStyle: Boolean(ruleToneStyle),
      }),
      cortiEnvironment: s.cortiEnvironment,
      cortiTenant: s.cortiTenant,
      parakeetModel: s.parakeetModel,
      cohereModel: s.cohereModel,
      whisperModel: s.whisperModel,
      preferredLanguage: s.preferredLanguage,
      translationSourceLanguage: ruleStopsTranslation
        ? s.preferredLanguage
        : s.translationSourceLanguage,
      keyterms:
        s.cloudTranscriptionProvider === "sarvam"
          ? getEffectiveDictionaryWords(s)
          : limitBatchKeyterms(getKeytermDictionaryWords(s)),
      transcriptionMode: s.transcriptionMode,
      remoteTranscriptionType: s.remoteTranscriptionType,
      remoteTranscriptionUrl: s.remoteTranscriptionUrl,
      remoteTranscriptionModel: s.remoteTranscriptionModel,
      remoteTranscriptionConvertToWav: s.remoteTranscriptionConvertToWav,
      customTranscriptionConvertToWav: s.customTranscriptionConvertToWav,
    });

    if (shouldCommit && !shouldCommit()) return { status: "aborted" };

    if (!result.success || !result.transcription) {
      return {
        status: "error",
        failure: {
          ...result,
          message: result.error,
        },
      };
    }

    const rawText = result.transcription.text;
    const translationRequested =
      result.transcription.route_kind === "translation" && !ruleStopsTranslation;
    if (!sameOwner() && (translationRequested || cleansUp)) {
      return { status: "aborted" };
    }

    const requestedLanguage =
      (translationRequested ? s.translationSourceLanguage : s.preferredLanguage) || "auto";
    const transcriptLanguage =
      sarvamTranscriptLanguage(result.transcription.provider, s.sarvamMode, requestedLanguage) ??
      requestedLanguage;
    let finalTranscription = result.transcription;

    // A translation dictation must re-run cleanup-then-translate on retry, not plain cleanup.
    let handledTranslation = false;
    let outputLanguage = transcriptLanguage;
    let scriptHandledText: string | undefined;
    let cleanupHandledScript = false;
    const markScriptHandled = (): void => {
      cleanupHandledScript = true;
    };

    if (translationRequested && sameOwner()) {
      handledTranslation = true;
      try {
        const [
          { default: ReasoningService },
          { resolveReasoningRoute },
          { getEffectiveCleanupModel: getEffectiveCleanup, getSettings: getEffectiveSettings },
        ] = await Promise.all([
          import("../services/ReasoningService"),
          import("./audioManager"),
          import("../stores/settingsStore"),
        ]);
        if (!sameOwner()) return { status: "aborted" };
        const settings = withRule(getEffectiveSettings());
        const agentName = getAgentName();
        const route = resolveReasoningRoute(rawText, settings, agentName, false, true);
        if (route.kind === "translation") {
          if (settings.useCleanupModel && !route.cleanupReachable) {
            const managedCleanup = getManagedScopeResolution(
              "dictationCleanup",
              settings.enterpriseSetupMode
            );
            if (managedCleanup.kind === "error") {
              onNotice?.({
                titleKey: "app.toasts.cleanupFailed.title",
                props: providerErrorToastProps(managedCleanup, t),
              });
            }
          }
          const { text, translated, cleanupRetained } = await executeTranslationChain({
            text: rawText,
            cleanupReachable: route.cleanupReachable,
            runCleanup: (currentText: string) => {
              if (!sameOwner()) throw new DOMException("Transcription cancelled", "AbortError");
              return ReasoningService.processText(
                currentText,
                getEffectiveCleanup(),
                agentName,
                {
                  ...route.cleanupConfig,
                  ...getCleanupLanguageContext(
                    transcriptLanguage,
                    settings.chineseScriptPreference,
                    settings.englishVariantPreference
                  ),
                  toneStyle: ruleToneStyle,
                },
                markScriptHandled
              );
            },
            runTranslate: (currentText: string) => {
              if (!sameOwner()) throw new DOMException("Transcription cancelled", "AbortError");
              return ReasoningService.processText(
                currentText,
                route.model,
                agentName,
                route.config
              );
            },
            shouldTranslate: shouldRunTranslateStep(
              transcriptLanguage,
              settings.translationTargetLanguage
            ),
            onCleanupError: (cleanupError: unknown) => {
              if (!sameOwner()) return;
              logger.warn(
                "Cleanup step failed in translation chain, translating raw transcript",
                { error: (cleanupError as Error).message },
                "transcription"
              );
              onNotice?.({
                titleKey: "app.toasts.cleanupFailed.title",
                props: providerErrorToastProps(cleanupError, t),
              });
            },
            onEmptyTranslate: () =>
              logger.warn(
                "Translation step returned empty text, keeping previous text",
                {},
                "transcription"
              ),
            onUnchangedTranslate: () =>
              logger.warn(
                "Translation step returned unchanged text, keeping source text",
                {},
                "transcription"
              ),
          });
          if (!sameOwner()) return { status: "aborted" };
          if (cleanupRetained && cleanupHandledScript) scriptHandledText = text;
          if (text !== rawText) {
            const updated = await window.electronAPI.updateTranscriptionText(id, text, rawText);
            if (updated.success && updated.transcription) {
              finalTranscription = updated.transcription;
            }
          }
          if (translated && finalTranscription.text === text) {
            outputLanguage = settings.translationTargetLanguage || "auto";
          }
        } else {
          handledTranslation = false;
        }
      } catch (translationError) {
        if (!sameOwner()) return { status: "aborted" };
        if ((translationError as { messageKey?: string })?.messageKey) {
          onNotice?.({
            titleKey: "hooks.audioRecording.translationFallback.failedTitle",
            props: providerErrorToastProps(translationError, t),
          });
        }
      }
    }

    if (!handledTranslation && cleansUp && sameOwner()) {
      try {
        const [
          { default: ReasoningService },
          {
            getEffectiveCleanupModel: getEffectiveCleanup,
            isCloudCleanupMode: isCloudCleanup,
            getSettings: getEffectiveSettings,
          },
        ] = await Promise.all([
          import("../services/ReasoningService"),
          import("../stores/settingsStore"),
        ]);
        if (!sameOwner()) return { status: "aborted" };
        const currentSettings = getEffectiveSettings();
        const managedCleanup = getManagedScopeResolution(
          "dictationCleanup",
          currentSettings.enterpriseSetupMode
        );
        if (managedCleanup.kind === "error") {
          onNotice?.({
            titleKey: "app.toasts.cleanupFailed.title",
            props: providerErrorToastProps(managedCleanup, t),
          });
        } else {
          const model = getEffectiveCleanup();
          const isCloud = isCloudCleanup();
          const providerCleanedText =
            result.cleanedText?.trim() &&
            providerCleanupStandsIn(currentSettings, {
              cleanupReachable: !!model || isCloud,
              providerLlmAllowed: canUseAssemblyAiRewrite(),
              hasAppRuleStyle: Boolean(ruleToneStyle),
            })
              ? result.cleanedText.trim()
              : "";
          const geminiSmartStandsIn =
            Boolean(result.geminiSmart) &&
            providerCleanupStandsIn(currentSettings, {
              cleanupReachable: !!model || isCloud,
              providerLlmAllowed: canUseGeminiSmartCleanup(),
              hasAppRuleStyle: Boolean(ruleToneStyle),
            });
          if (providerCleanedText) assertValidCleanupOutput(rawText, providerCleanedText);
          if (!geminiSmartStandsIn && (providerCleanedText || model || isCloud)) {
            const reasonedText =
              providerCleanedText ||
              (await ReasoningService.processText(
                rawText,
                model,
                getAgentName(),
                {
                  ...getCleanupLanguageContext(
                    transcriptLanguage,
                    currentSettings.chineseScriptPreference,
                    currentSettings.englishVariantPreference
                  ),
                  disableThinking: currentSettings.cleanupDisableThinking,
                  reasoningEffort: currentSettings.cleanupReasoningEffort,
                  requireCompleteOutput: true,
                  toneStyle: ruleToneStyle,
                },
                markScriptHandled
              ));
            if (!sameOwner()) return { status: "aborted" };
            if (cleanupHandledScript) scriptHandledText = reasonedText;
            if (hasTextContent(reasonedText) && reasonedText !== rawText) {
              const updated = await window.electronAPI.updateTranscriptionText(
                id,
                reasonedText,
                rawText
              );
              if (updated.success && updated.transcription) {
                finalTranscription = updated.transcription;
              }
            }
          }
        }
      } catch (cleanupError) {
        if (!sameOwner()) return { status: "aborted" };
        onNotice?.({
          titleKey: "app.toasts.cleanupFailed.title",
          props: providerErrorToastProps(cleanupError, t),
        });
      }
    }

    if (shouldCommit && !shouldCommit()) return { status: "aborted" };

    try {
      const latestSettings = getSettings();
      const target = resolveChineseScriptTarget(
        outputLanguage,
        latestSettings.chineseScriptPreference,
        finalTranscription.text
      );
      const scripted =
        finalTranscription.text === scriptHandledText
          ? await applyChineseScriptAfterCleanup(finalTranscription.text, target)
          : await applyChineseScript(finalTranscription.text, target);
      const englishOutputLanguage = resolveDetectedEnglishOutputLanguage(
        outputLanguage,
        result.sttLanguage
      );
      const englishTarget = resolveEnglishVariantTarget(
        englishOutputLanguage,
        latestSettings.englishVariantPreference,
        scripted
      );
      const normalized = englishTarget
        ? applyEnglishSpelling(scripted, englishTarget, {
            preserveWords: getDictionaryHintWords(latestSettings),
          })
        : scripted;
      if (normalized !== finalTranscription.text) {
        const updated = await window.electronAPI.updateTranscriptionText(id, normalized, rawText);
        if (updated.success && updated.transcription) {
          finalTranscription = updated.transcription;
        }
      }
    } catch {
      // Conversion failed — keep the text as transcribed
    }

    const deliveryOverrides =
      typeof rule?.overrides?.autoPaste === "boolean" ||
      typeof rule?.overrides?.keepInClipboard === "boolean"
        ? {
            ...(typeof rule.overrides.autoPaste === "boolean"
              ? { autoPaste: rule.overrides.autoPaste }
              : {}),
            ...(typeof rule.overrides.keepInClipboard === "boolean"
              ? { keepInClipboard: rule.overrides.keepInClipboard }
              : {}),
          }
        : undefined;

    return {
      status: "success",
      transcription: finalTranscription,
      rawText,
      ...(result.warning ? { warning: result.warning } : {}),
      ...(deliveryOverrides ? { deliveryOverrides } : {}),
    };
  } catch (error) {
    return {
      status: "error",
      failure: {
        error: error instanceof Error ? error.message : String(error),
        message: error instanceof Error ? error.message : String(error),
      },
    };
  }
}
