import { useRegistryVersion } from "../../hooks/useRegistryVersion";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Button } from "./button";
import { Textarea } from "./textarea";
import { Eye, Edit3, Play, Save, RotateCcw, Copy, TestTube, AlertTriangle, Check } from "../icons";
import { AlertDialog } from "./dialog";
import { useDialogs } from "../../hooks/useDialogs";
import { useAgentName } from "../../utils/agentName";
import ReasoningService from "../../services/ReasoningService";
import { getModelProvider } from "../../models/ModelRegistry";
import logger from "../../utils/logger";
import { getDefaultPromptText, resolvePrompt, type PromptKind } from "../../config/prompts";
import {
  useSettingsStore,
  selectPolicyEffectiveSettings,
  selectIsCloudCleanupMode,
  selectIsCloudDictationAgentMode,
  selectIsCloudTranslationMode,
} from "../../stores/settingsStore";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { getCleanupLanguageContext } from "../../utils/chineseScript";
import { getLanguageLabel } from "../../utils/languageSupport";
import { getLlmDictionaryWords } from "../../utils/snippets";
import { resolveDictationAgentInference } from "../../helpers/dictationAgentInference";
import { resolveDictationTranslationInference } from "../../helpers/dictationTranslationInference";

interface PromptStudioProps {
  className?: string;
  kind?: PromptKind;
}

type ProviderConfig = {
  label: string;
  apiKeyStorageKey?: string;
  baseStorageKey?: string;
};

const PROVIDER_CONFIG: Record<string, ProviderConfig> = {
  openai: { label: "OpenAI", apiKeyStorageKey: "openaiApiKey" },
  anthropic: { label: "Anthropic", apiKeyStorageKey: "anthropicApiKey" },
  gemini: { label: "Gemini", apiKeyStorageKey: "geminiApiKey" },
  groq: { label: "Groq", apiKeyStorageKey: "groqApiKey" },
  openrouter: { label: "OpenRouter", apiKeyStorageKey: "openrouterApiKey" },
  tinfoil: { label: "Tinfoil", apiKeyStorageKey: "tinfoilApiKey" },
  scaleway: { label: "Scaleway", apiKeyStorageKey: "scalewayApiKey" },
  openwhispr: { label: "OpenWhispr Cloud" },
  custom: {
    label: "Custom endpoint",
    apiKeyStorageKey: "openaiApiKey",
    baseStorageKey: "cleanupCloudBaseUrl",
  },
  local: { label: "Local" },
};

export default function PromptStudio({ className = "", kind = "cleanup" }: PromptStudioProps) {
  useRegistryVersion();
  const { t } = useTranslation();
  const [activeTab, setActiveTab] = useState<"current" | "edit" | "test">("current");
  const [testText, setTestText] = useState(() =>
    t(
      kind === "translate"
        ? "promptStudio.defaultTestInputTranslate"
        : "promptStudio.defaultTestInput"
    )
  );
  const [testResult, setTestResult] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const testRequest = useRef(0);
  const bindStudio = useCallback((node: HTMLDivElement | null) => {
    if (!node) return;
    return () => {
      ++testRequest.current;
    };
  }, []);

  const { alertDialog, showAlertDialog, hideAlertDialog } = useDialogs();
  const { agentName } = useAgentName();
  const policyState = usePolicySnapshot();
  const enterpriseSetupMode = useSettingsStore((s) => s.enterpriseSetupMode);
  const managedCleanup = useManagedScopeResolution("dictationCleanup", enterpriseSetupMode);
  const managedAgent = useManagedScopeResolution("dictationAgent", enterpriseSetupMode);
  const managedTranslation = useManagedScopeResolution("dictationTranslation", enterpriseSetupMode);
  const isTranslate = kind === "translate";
  const isAgent = kind === "dictationAgent";
  const {
    uiLanguage,
    testIsCloud,
    testModel,
    configuredMode,
    configuredProvider,
    useCleanupModel,
    useDictationAgent,
    translationTargetLanguage,
  } = useSettingsStore(
    useShallow((settings) => {
      const effective = selectPolicyEffectiveSettings(settings, policyState);
      return {
        uiLanguage: effective.uiLanguage,
        testIsCloud: isTranslate
          ? selectIsCloudTranslationMode(effective)
          : isAgent
            ? selectIsCloudDictationAgentMode(effective)
            : selectIsCloudCleanupMode(effective),
        testModel: isTranslate
          ? managedTranslation.kind === "managed"
            ? managedTranslation.model
            : effective.translationModel
          : isAgent
            ? managedAgent.kind === "managed"
              ? managedAgent.model
              : effective.dictationAgentModel
            : managedCleanup.kind === "managed"
              ? managedCleanup.model
              : effective.cleanupModel,
        configuredMode: isTranslate
          ? effective.translationMode
          : isAgent
            ? effective.dictationAgentMode
            : "",
        configuredProvider: isTranslate
          ? effective.translationProvider
          : isAgent
            ? effective.dictationAgentProvider
            : "",
        useCleanupModel: !isTranslate && !isAgent && effective.useCleanupModel,
        useDictationAgent: isAgent && effective.useDictationAgent,
        translationTargetLanguage: isTranslate ? effective.translationTargetLanguage : "",
      };
    })
  );

  const customPrompt = useSettingsStore((s) => s.customPrompts[kind]);
  const setCustomPrompt = useSettingsStore((s) => s.setCustomPrompt);
  const defaultPrompt = getDefaultPromptText(kind, uiLanguage);
  const currentPrompt = customPrompt || defaultPrompt;
  // Untouched text is derived, not an old snapshot of a default or saved prompt.
  // Only actual edits survive external changes and hidden retained mounting.
  const [draft, setDraft] = useState<{ kind: PromptKind; text: string } | null>(null);
  const editedPrompt = draft?.kind === kind ? draft.text : currentPrompt;

  const savePrompt = () => {
    // Saving the unedited default is not a customization; keep resolving the
    // shipped default so future prompt updates still reach this install.
    setCustomPrompt(kind, editedPrompt === defaultPrompt ? "" : editedPrompt);
    setDraft(null);
    showAlertDialog({
      title: t("promptStudio.dialogs.saved.title"),
      description: t("promptStudio.dialogs.saved.description"),
    });
  };

  const resetToDefault = () => {
    setCustomPrompt(kind, "");
    setDraft(null);
    showAlertDialog({
      title: t("promptStudio.dialogs.reset.title"),
      description: t("promptStudio.dialogs.reset.description"),
    });
  };

  const copyText = (text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedPrompt(true);
    setTimeout(() => setCopiedPrompt(false), 2000);
  };

  const testPrompt = async () => {
    if (!testText.trim() || isLoading) return;
    const request = ++testRequest.current;
    const publishResult = (result: string) => {
      if (request === testRequest.current) setTestResult(result);
    };

    setIsLoading(true);
    setTestResult("");

    try {
      // Test-only credentials, endpoints, dictionary and sampling settings are
      // read on the action, not subscribed to by every retained prompt editor.
      const effectiveSettings = selectPolicyEffectiveSettings(
        useSettingsStore.getState(),
        policyState
      );
      const {
        uiLanguage: effectiveUiLanguage,
        useCleanupModel: cleanupEnabled,
        useDictationAgent: agentEnabled,
        useDictationTranslation,
        translationMode,
        translationRemoteUrl,
        translationTargetLanguage: effectiveTargetLanguage,
      } = effectiveSettings;
      const cleanupModel =
        managedCleanup.kind === "managed" ? managedCleanup.model : effectiveSettings.cleanupModel;
      const isCloudMode = selectIsCloudCleanupMode(effectiveSettings);
      const isCloudDictationAgent = selectIsCloudDictationAgentMode(effectiveSettings);
      const isCloudTranslation = selectIsCloudTranslationMode(effectiveSettings);
      const promptOverride = editedPrompt === defaultPrompt ? "" : editedPrompt;

      if (isTranslate) {
        if (!useDictationTranslation) {
          publishResult(t("promptStudio.test.translationDisabled"));
          return;
        }
        if (!effectiveTargetLanguage.trim()) {
          publishResult(t("promptStudio.test.noTargetLanguage"));
          return;
        }

        const translation = resolveDictationTranslationInference(effectiveSettings, {
          isCloudTranslation,
        });
        if (!translation.reachable) {
          if (translationMode === "self-hosted" && !translationRemoteUrl.trim()) {
            publishResult(t("notes.actions.errors.noEndpoint"));
            return;
          }
          publishResult(t("promptStudio.test.noModelSelected"));
          return;
        }

        const result = await ReasoningService.processText(testText, translation.model, agentName, {
          ...translation.config,
          systemPrompt: resolvePrompt("translate", {
            agentName,
            targetLanguageLabel: getLanguageLabel(effectiveTargetLanguage),
            customDictionary: getLlmDictionaryWords(effectiveSettings, {
              includeTriggers: false,
            }),
            uiLanguage: effectiveUiLanguage,
            promptTemplate: promptOverride,
          }),
        });
        publishResult(result);
        return;
      }

      // The agent runs on its own inference scope; falling through to the cleanup
      // branch would test the cleanup provider with the cleanup prompt.
      if (isAgent) {
        if (!agentEnabled) {
          publishResult(t("promptStudio.test.agentDisabled"));
          return;
        }

        const settings = effectiveSettings;
        const agent = resolveDictationAgentInference(settings, {
          isCloudAgent: isCloudDictationAgent,
        });

        if (!agent.reachable) {
          publishResult(t("promptStudio.test.noModelSelected"));
          return;
        }

        const result = await ReasoningService.processText(testText, agent.model, agentName, {
          ...agent.config,
          inferenceScope: "dictationAgent",
          requiresAgent: true,
          systemPrompt: resolvePrompt("dictationAgent", {
            agentName,
            language: settings.preferredLanguage,
            customDictionary: getLlmDictionaryWords(settings, { includeTriggers: false }),
            uiLanguage: effectiveUiLanguage,
            promptTemplate: promptOverride,
          }),
        });
        publishResult(result);
        return;
      }

      const cleanupProvider = isCloudMode
        ? "openwhispr"
        : (cleanupModel && getModelProvider(cleanupModel)) || "openai";

      logger.debug(
        "PromptStudio test starting",
        {
          useCleanupModel: cleanupEnabled,
          isCloudMode,
          cleanupModel,
          cleanupProvider,
          testTextLength: testText.length,
          agentName,
        },
        "prompt-studio"
      );

      if (!cleanupEnabled) {
        publishResult(t("promptStudio.test.disabledReasoning"));
        return;
      }

      if (!isCloudMode && managedCleanup.kind === "manual" && !cleanupModel) {
        publishResult(t("promptStudio.test.noModelSelected"));
        return;
      }

      if (!isCloudMode && managedCleanup.kind === "manual") {
        const providerConfig = PROVIDER_CONFIG[cleanupProvider] || {
          label: cleanupProvider.charAt(0).toUpperCase() + cleanupProvider.slice(1),
        };

        if (providerConfig.baseStorageKey) {
          const baseUrl = (effectiveSettings.cleanupCloudBaseUrl || "").trim();
          if (!baseUrl) {
            publishResult(
              t("promptStudio.test.baseUrlMissing", {
                provider:
                  cleanupProvider === "custom"
                    ? t("promptStudio.test.customEndpoint")
                    : providerConfig.label,
              })
            );
            return;
          }
        }
      }

      const modelToUse = isCloudMode ? cleanupModel || "auto" : cleanupModel;

      const result = await ReasoningService.processText(testText, modelToUse, agentName, {
        inferenceScope: "dictationCleanup",
        ...getCleanupLanguageContext(
          effectiveSettings.preferredLanguage,
          effectiveSettings.chineseScriptPreference,
          effectiveSettings.englishVariantPreference
        ),
        requireCompleteOutput: true,
        disableThinking: effectiveSettings.cleanupDisableThinking,
        reasoningEffort: effectiveSettings.cleanupReasoningEffort,
        cleanupPrompt: promptOverride,
      });
      publishResult(result);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("PromptStudio test failed", { error: errorMessage }, "prompt-studio");
      const typed = error as { code?: string; provider?: string };
      publishResult(
        typed?.code === "API_KEY_MISSING"
          ? t("promptStudio.test.apiKeyMissing", { provider: typed.provider })
          : t("promptStudio.test.failed", { error: errorMessage })
      );
    } finally {
      if (request === testRequest.current) setIsLoading(false);
    }
  };

  const isCustomPrompt = customPrompt.length > 0;

  const tabs = [
    { id: "current" as const, label: t("promptStudio.tabs.view"), icon: Eye },
    { id: "edit" as const, label: t("promptStudio.tabs.customize"), icon: Edit3 },
    { id: "test" as const, label: t("promptStudio.tabs.test"), icon: TestTube },
  ];

  return (
    <div ref={bindStudio} className={className}>
      <AlertDialog
        open={alertDialog.open}
        onOpenChange={(open) => !open && hideAlertDialog()}
        title={alertDialog.title}
        description={alertDialog.description}
        onOk={() => {}}
      />

      {/* Tab Navigation + Content in a single panel */}
      <div className="rounded-xl border border-default/70 dark:border-default bg-surface-primary overflow-hidden">
        <div className="flex border-b border-default/70 dark:border-default">
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex-1 flex items-center justify-center gap-2 px-4 py-3 text-xs font-medium transition-colors duration-150 border-b-2 ${
                  isActive
                    ? "border-brand-solid text-primary bg-brand-solid/5 dark:bg-brand-solid/3"
                    : "border-transparent text-secondary hover:text-primary hover:bg-state-hover"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* ── View Tab ── */}
        {activeTab === "current" && (
          <div className="divide-y divide-default/60 dark:divide-default">
            <div className="px-5 py-4">
              <div className="flex items-center justify-between mb-3">
                <div className="flex items-center gap-2">
                  <p className="text-xs font-medium text-secondary/70 uppercase tracking-wider">
                    {isCustomPrompt
                      ? t("promptStudio.view.customPrompt")
                      : t("promptStudio.view.defaultPrompt")}
                  </p>
                  {isCustomPrompt && (
                    <span className="text-xs font-semibold uppercase tracking-wider px-1.5 py-px rounded-full bg-brand-solid/10 text-brand-solid">
                      {t("promptStudio.view.modified")}
                    </span>
                  )}
                </div>
                <Button
                  onClick={() => copyText(currentPrompt)}
                  variant="ghost"
                  size="sm"
                  className="h-7 px-2 text-xs"
                >
                  {copiedPrompt ? (
                    <>
                      <Check className="w-3 h-3 me-1 text-green-solid" />{" "}
                      {t("promptStudio.common.copied")}
                    </>
                  ) : (
                    <>
                      <Copy className="w-3 h-3 me-1" /> {t("promptStudio.common.copy")}
                    </>
                  )}
                </Button>
              </div>
              <div className="bg-surface-secondary/30 dark:bg-surface-tertiary/30 border border-default/70 rounded-lg p-4 max-h-80 overflow-y-auto">
                <pre
                  dir="auto"
                  className="text-xs font-mono text-secondary whitespace-pre-wrap leading-relaxed"
                >
                  {currentPrompt.replace(/\{\{agentName\}\}/g, agentName)}
                </pre>
              </div>
            </div>
          </div>
        )}

        {/* ── Edit Tab ── */}
        {activeTab === "edit" && (
          <div className="divide-y divide-default/60 dark:divide-default">
            <div className="px-5 py-4">
              <p className="text-xs text-secondary leading-relaxed">
                <span className="font-medium text-amber">
                  {t("promptStudio.edit.cautionLabel")}
                </span>{" "}
                {t("promptStudio.edit.cautionTextPrefix")}
              </p>
            </div>

            <div className="px-5 py-4">
              <Textarea
                aria-label={t(
                  isCustomPrompt
                    ? "promptStudio.view.customPrompt"
                    : "promptStudio.view.defaultPrompt"
                )}
                dir="auto"
                value={editedPrompt}
                onChange={(e) =>
                  setDraft(e.target.value === currentPrompt ? null : { kind, text: e.target.value })
                }
                rows={16}
                className="font-mono text-xs leading-relaxed"
                placeholder={t("promptStudio.edit.placeholder")}
              />
            </div>

            <div className="px-5 py-4">
              <div className="flex gap-2">
                <Button onClick={savePrompt} size="sm" className="flex-1">
                  <Save className="w-3.5 h-3.5 me-2" />
                  {t("promptStudio.common.save")}
                </Button>
                <Button onClick={resetToDefault} variant="outline" size="sm">
                  <RotateCcw className="w-3.5 h-3.5 me-2" />
                  {t("promptStudio.common.reset")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* ── Test Tab ── */}
        {activeTab === "test" &&
          (() => {
            // Each kind reports the scope that actually runs it.
            const agentDisplayProvider = isAgent
              ? resolveDictationAgentInference(
                  {
                    useDictationAgent,
                    dictationAgentMode: configuredMode,
                    dictationAgentProvider: configuredProvider,
                    dictationAgentModel: testModel,
                    enterpriseSetupMode,
                  },
                  { isCloudAgent: testIsCloud }
                ).displayProvider
              : "";
            const translationDisplayProvider = isTranslate
              ? resolveDictationTranslationInference(
                  {
                    translationMode: configuredMode,
                    translationProvider: configuredProvider,
                    enterpriseSetupMode,
                  },
                  { isCloudTranslation: testIsCloud }
                ).displayProvider
              : "";
            const cleanupDisplayProvider =
              managedCleanup.kind === "managed"
                ? managedCleanup.provider
                : managedCleanup.kind === "error"
                  ? "enterprise"
                  : "";
            const scopeProvider = isTranslate
              ? translationDisplayProvider
              : isAgent
                ? agentDisplayProvider
                : cleanupDisplayProvider;
            const testProvider =
              isAgent || isTranslate
                ? scopeProvider
                : testIsCloud
                  ? "openwhispr"
                  : scopeProvider || (testModel && getModelProvider(testModel)) || "openai";
            const providerConfig = PROVIDER_CONFIG[testProvider] || {
              label: testProvider.charAt(0).toUpperCase() + testProvider.slice(1),
            };

            const displayModel = testIsCloud
              ? t("promptStudio.test.openwhisprCloud")
              : testModel || t("promptStudio.test.none");
            const displayProvider =
              testProvider === "custom"
                ? t("promptStudio.test.customEndpoint")
                : providerConfig.label;

            return (
              <div className="divide-y divide-default/60 dark:divide-default">
                {!isTranslate && !isAgent && !useCleanupModel && (
                  <div className="px-5 py-4">
                    <div className="rounded-lg border border-amber-solid/20 bg-amber-solid/5 dark:bg-amber-solid/10 px-4 py-3">
                      <div className="flex items-start gap-2.5">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-solid mt-0.5 shrink-0" />
                        <p className="text-xs text-secondary leading-relaxed">
                          {t("promptStudio.test.disabledInSettingsPrefix")}{" "}
                          <span className="font-medium text-primary">
                            {t("promptStudio.test.aiModels")}
                          </span>{" "}
                          {t("promptStudio.test.disabledInSettingsSuffix")}
                        </p>
                      </div>
                    </div>
                  </div>
                )}

                <div className="px-5 py-4">
                  <div className="flex items-center gap-4">
                    <div className="flex items-center gap-2">
                      <p className="text-xs text-secondary/70 uppercase tracking-wider">
                        {t("promptStudio.test.modelLabel")}
                      </p>
                      <p dir="ltr" className="text-xs font-medium text-primary font-mono">
                        {displayModel}
                      </p>
                    </div>
                    <div className="h-3 w-px bg-border-default/40" />
                    <div className="flex items-center gap-2">
                      <p className="text-xs text-secondary/70 uppercase tracking-wider">
                        {t("promptStudio.test.providerLabel")}
                      </p>
                      <p dir="ltr" className="text-xs font-medium text-primary">
                        {displayProvider}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="px-5 py-4">
                  <div className="flex items-center justify-between mb-2">
                    <p className="text-xs font-medium text-primary">
                      {t("promptStudio.test.inputLabel")}
                    </p>
                    {testText && (
                      <span
                        className={`text-xs font-medium uppercase tracking-wider px-1.5 py-px rounded ${
                          isTranslate || isAgent
                            ? "bg-brand-solid/10 text-brand-solid dark:bg-brand-solid/15"
                            : "bg-surface-secondary text-secondary"
                        }`}
                      >
                        {isTranslate
                          ? t("promptStudio.test.translation")
                          : isAgent
                            ? t("promptStudio.test.instruction")
                            : t("promptStudio.test.cleanup")}
                      </span>
                    )}
                  </div>
                  <Textarea
                    aria-label={t("promptStudio.test.inputLabel")}
                    dir="auto"
                    value={testText}
                    onChange={(e) => setTestText(e.target.value)}
                    rows={3}
                    className="text-xs"
                    placeholder={t("promptStudio.test.inputPlaceholder")}
                  />
                  {isTranslate && (
                    <p className="text-xs text-secondary/70 mt-1.5">
                      {t("promptStudio.test.translateHint", {
                        language: getLanguageLabel(translationTargetLanguage),
                      })}
                    </p>
                  )}
                </div>

                <div className="px-5 py-4">
                  <Button
                    onClick={testPrompt}
                    disabled={
                      !testText.trim() ||
                      isLoading ||
                      (!isTranslate && !isAgent && !useCleanupModel)
                    }
                    size="sm"
                    className="w-full"
                  >
                    <Play className="w-3.5 h-3.5 me-2" />
                    {isLoading ? t("promptStudio.test.processing") : t("promptStudio.test.run")}
                  </Button>
                </div>

                {testResult && (
                  <div className="px-5 py-4">
                    <div className="flex items-center justify-between mb-2">
                      <p className="text-xs font-medium text-primary">
                        {t("promptStudio.test.outputLabel")}
                      </p>
                      <Button
                        onClick={() => copyText(testResult)}
                        variant="ghost"
                        size="icon"
                        className="h-6 w-7"
                      >
                        <Copy className="w-3 h-3 text-secondary" />
                      </Button>
                    </div>
                    <div className="bg-surface-secondary/30 dark:bg-surface-tertiary/30 border border-default/70 rounded-lg p-4 max-h-48 overflow-y-auto">
                      <pre
                        dir="auto"
                        className="text-xs text-primary whitespace-pre-wrap leading-relaxed"
                      >
                        {testResult}
                      </pre>
                    </div>
                  </div>
                )}
              </div>
            );
          })()}
      </div>
    </div>
  );
}
