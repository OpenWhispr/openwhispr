import { useRegistryVersion } from "../../hooks/useRegistryVersion";
import type { RefObject } from "react";
import { useShallow } from "zustand/react/shallow";
import { useTranslation } from "react-i18next";
import { Cloud, Key, Cpu, Network, Building2, ShieldCheck, AlertTriangle } from "../icons";
import {
  LLM_ENTERPRISE_POLICY_PROVIDER_IDS,
  LLM_POLICY_PROVIDER_IDS,
  useSettingsStore,
  selectPolicyEffectiveSettings,
  selectResolvedLLMConfig,
  setResolvedLLMConfig,
  type ResolvedLLMConfig,
} from "../../stores/settingsStore";
import { usePolicyModeOptions, usePolicySnapshot } from "../../hooks/usePolicy";
import { InferenceModeSelector } from "../ui/SettingsSection";
import type { InferenceModeOption } from "../ui/SettingsSection";
import ReasoningModelSelector from "../ReasoningModelSelector";
import EnterpriseSection from "../EnterpriseSection";
import OpenAICompatiblePanel from "../OpenAICompatiblePanel";
import { Toggle } from "../ui/toggle";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import type { InferenceMode } from "../../types/electron";
import {
  INFERENCE_SCOPES,
  type InferenceScope,
  type InferenceScopeDefinition,
} from "../../config/inferenceScopes";
import { enterpriseProviderName } from "../../models/ModelRegistry";
import { AUTO_REASONING_EFFORT, isReasoningEffortSupported } from "../../models/reasoningEffort";
import { selectableReasoningEffort } from "../../services/ai/chatRequestBody";
import { offersThinkingToggle } from "../../services/ai/thinkingSuppression";
import {
  setManagedAnthropicModel,
  useEnterpriseIdentityStore,
  useManagedScopeResolution,
} from "../../stores/enterpriseIdentityStore";
import { requiresManagedAnthropic } from "../../stores/policyRules";
import { modeSwitchPatch } from "../../utils/llmModeSwitch";
import { requestSignIn } from "../../utils/requestSignIn";
import TestConnectionButton from "../TestConnectionButton";
import { getEnterpriseCallSettings } from "../../services/ai/enterpriseSettings";
import { Button } from "../ui/button";

// Radix Select can't hold an empty value, so Auto ("") gets a sentinel.
const AUTO_REASONING_EFFORT_VALUE = "__auto__";

interface InferenceConfigEditorProps {
  scope: InferenceScope;
  selectedLabel?: string;
  localPickerRef?: RefObject<HTMLDivElement | null>;
  onModeChange?: (mode: InferenceMode) => void;
  /** Restrict the selectable modes (e.g. vision override offers cloud/BYOK only). */
  allowedModes?: InferenceMode[];
}

export default function InferenceConfigEditor({
  scope,
  onModeChange,
  allowedModes,
  selectedLabel,
  localPickerRef,
}: InferenceConfigEditorProps) {
  useRegistryVersion();
  const { t } = useTranslation();
  const policyState = usePolicySnapshot();
  const definition: InferenceScopeDefinition = INFERENCE_SCOPES[scope];
  const config = useSettingsStore(
    useShallow((settings): ResolvedLLMConfig => {
      const effective = selectPolicyEffectiveSettings(settings, policyState);
      const resolved = selectResolvedLLMConfig(effective, scope);
      // Inherited runtime defaults are not an explicit selection in an optional picker.
      return definition.optional
        ? { ...resolved, model: effective[definition.storeKeys.model] as string }
        : resolved;
    })
  );
  const isSignedIn = useSettingsStore((s) => s.isSignedIn);
  const keepLocalModelLoaded = useSettingsStore((s) => s.keepLocalModelLoaded);
  const setKeepLocalModelLoaded = useSettingsStore((s) => s.setKeepLocalModelLoaded);
  const enterpriseSetupMode = useSettingsStore((s) => s.enterpriseSetupMode);
  const setEnterpriseSetupMode = useSettingsStore((s) => s.setEnterpriseSetupMode);
  const managed = useManagedScopeResolution(scope, enterpriseSetupMode);
  const managedAvailable = useManagedScopeResolution(scope, "managed");
  const managedIdentity = useEnterpriseIdentityStore(
    useShallow((s) => ({
      accountId: s.accountId,
      workspaceId: s.workspaceId,
      authGeneration: s.authGeneration,
      generation: s.config?.generation,
    }))
  );
  // Under an Anthropic-only policy personal setup has nothing to run on.
  const personalSetupBlocked =
    policyState.status === "managed" && requiresManagedAnthropic(policyState.policy?.llm);

  const { modes, effectiveMode, isModeAllowed } = usePolicyModeOptions<InferenceModeOption>(
    (
      [
        {
          id: "openwhispr",
          label: t("settingsPage.aiModels.modes.openwhispr"),
          description: t("settingsPage.aiModels.modes.openwhisprDesc"),
          icon: <Cloud className="w-4 h-4" />,
          disabled: !isSignedIn,
          signInRequired: !isSignedIn,
        },
        {
          id: "providers",
          label: t("settingsPage.aiModels.modes.providers"),
          description: t("settingsPage.aiModels.modes.providersDesc"),
          icon: <Key className="w-4 h-4" />,
        },
        {
          id: "local",
          label: t("settingsPage.aiModels.modes.local"),
          description: t("settingsPage.aiModels.modes.localDesc"),
          icon: <Cpu className="w-4 h-4" />,
        },
        {
          id: "self-hosted",
          label: t("settingsPage.aiModels.modes.selfHosted"),
          description: t("settingsPage.aiModels.modes.selfHostedDesc"),
          icon: <Network className="w-4 h-4" />,
        },
        {
          id: "enterprise",
          label: t("settingsPage.aiModels.modes.enterprise"),
          description: t("settingsPage.aiModels.modes.enterpriseDesc"),
          icon: <Building2 className="w-4 h-4" />,
        },
      ] as InferenceModeOption[]
    ).filter((mode) => !allowedModes || allowedModes.includes(mode.id)),
    "llm",
    config.mode,
    {
      byokProviders: LLM_POLICY_PROVIDER_IDS,
      enterpriseProviders: LLM_ENTERPRISE_POLICY_PROVIDER_IDS,
    }
  );

  const setField =
    <K extends keyof Omit<typeof config, "scope">>(field: K) =>
    (value: NonNullable<(typeof config)[K]>) => {
      setResolvedLLMConfig(scope, { [field]: value });
    };

  const handleModeSelect = (mode: InferenceMode) => {
    if (!isModeAllowed(mode)) return;
    if (mode === "openwhispr" && !isSignedIn) {
      requestSignIn();
      return;
    }
    if (mode === effectiveMode) return;

    setResolvedLLMConfig(
      scope,
      modeSwitchPatch({ provider: config.provider, model: config.model }, mode)
    );
    onModeChange?.(mode);
  };

  const setMode = setField("mode");
  const setProvider = setField("provider");
  const setModel = setField("model");

  const renderModelSelector = (mode?: "cloud" | "local") => (
    <ReasoningModelSelector
      reasoningModel={config.model}
      setReasoningModel={setModel}
      localReasoningProvider={config.provider}
      setLocalReasoningProvider={setProvider}
      cloudReasoningBaseUrl={config.cloudBaseUrl ?? ""}
      setCloudReasoningBaseUrl={setField("cloudBaseUrl")}
      customReasoningApiKey={config.customApiKey ?? ""}
      setCustomReasoningApiKey={setField("customApiKey")}
      setReasoningMode={setMode}
      mode={mode}
      modelNeeds={definition.modelNeeds}
      scope={scope}
    />
  );

  // Chat streams Anthropic through the AI SDK, which sends no `thinking`.
  const chatSendsNoThinking =
    scope === "chatIntelligence" &&
    effectiveMode === "providers" &&
    config.provider === "anthropic";
  const showThinkingToggle =
    !chatSendsNoThinking && offersThinkingToggle(effectiveMode, config.provider, config.model);

  const effortCapability =
    effectiveMode === "providers"
      ? selectableReasoningEffort(config.provider, config.model, config, config.cloudBaseUrl)
      : null;

  if (managed.kind === "error") {
    return (
      <div className="rounded-lg border border-red-solid/30 bg-red-solid/5 p-3" role="alert">
        <div className="flex items-start gap-2">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-solid" />
          <div>
            <p className="text-sm font-medium">
              {t("settingsPage.aiModels.managedEnterprise.errorTitle")}
            </p>
            <p className="mt-0.5 text-xs text-secondary">
              {managed.messageKey ? t(managed.messageKey) : managed.message}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (managed.kind === "managed") {
    return (
      <div className="space-y-3 rounded-lg border border-brand-solid/20 bg-brand-solid/[0.03] p-3">
        <div className="flex items-start gap-2.5">
          <div className="rounded-md bg-brand-solid/10 p-1.5 text-brand-solid">
            <ShieldCheck className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium">
              {t("settingsPage.aiModels.managedEnterprise.title")}
            </p>
            <p className="mt-0.5 text-xs text-secondary">
              {enterpriseProviderName(managed.provider)} ·{" "}
              <span className="font-mono">{managed.model}</span>
            </p>
            <p className="mt-1 text-xs text-secondary">
              {t("settingsPage.aiModels.managedEnterprise.description")}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-default/70 pt-3">
          {managed.provider === "anthropic" ? (
            <Select
              value={managed.model}
              onValueChange={(model) => {
                try {
                  setManagedAnthropicModel(scope, model);
                } catch {
                  // A background refresh removed this model while the picker was open.
                }
              }}
            >
              <SelectTrigger aria-label={t("common.model")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {managed.record.config.allowedModels?.map((model) => (
                  <SelectItem key={model} value={model}>
                    {model}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : (
            <TestConnectionButton
              provider={managed.provider}
              configurationKey={JSON.stringify([
                scope,
                enterpriseSetupMode,
                managedIdentity,
                managed.model,
                managed.record,
              ])}
              getConfig={() => ({
                ...getEnterpriseCallSettings(managed.provider, scope),
                model: managed.model,
              })}
            />
          )}
          {managed.mode !== "managed_required" &&
            managed.allowManualSetup &&
            !personalSetupBlocked && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => setEnterpriseSetupMode("manual")}
              >
                {t("settingsPage.aiModels.managedEnterprise.usePersonalSetup")}
              </Button>
            )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {enterpriseSetupMode === "manual" && managedAvailable.kind === "managed" && (
        <div className="flex items-center justify-between gap-3 rounded-lg border bg-surface-secondary/30 p-3">
          <div className="min-w-0">
            <p className="text-sm font-medium">
              {t("settingsPage.aiModels.managedEnterprise.availableTitle")}
            </p>
            <p className="text-xs text-secondary">
              {t("settingsPage.aiModels.managedEnterprise.availableDescription", {
                provider: enterpriseProviderName(managedAvailable.provider),
              })}
            </p>
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={() => setEnterpriseSetupMode("managed")}
          >
            {t("settingsPage.aiModels.managedEnterprise.useManaged")}
          </Button>
        </div>
      )}
      {modes.length > 1 && (
        <InferenceModeSelector
          modes={modes}
          selectedLabel={selectedLabel}
          activeMode={effectiveMode}
          onSelect={handleModeSelect}
        />
      )}

      {effectiveMode === "providers" && renderModelSelector("cloud")}
      {effectiveMode === "local" &&
        (localPickerRef ? (
          <div
            ref={localPickerRef}
            tabIndex={-1}
            role="group"
            aria-label={t("models.policy.chooseModel")}
          >
            {renderModelSelector("local")}
          </div>
        ) : (
          renderModelSelector("local")
        ))}

      {effectiveMode === "self-hosted" && (
        <OpenAICompatiblePanel
          baseUrl={config.remoteUrl ?? ""}
          setBaseUrl={setField("remoteUrl")}
          apiKey={config.customApiKey ?? ""}
          setApiKey={setField("customApiKey")}
          model={config.model}
          setModel={setModel}
          baseUrlPlaceholder="http://192.168.1.126:11434/v1"
          helpExamples={
            <p className="text-xs text-secondary">{t("reasoning.selfHosted.endpointHelp")}</p>
          }
        />
      )}

      {showThinkingToggle && (
        <div className="flex items-start justify-between gap-3 pt-1">
          <div className="flex-1 min-w-0">
            <h4 className="text-sm font-medium text-primary">
              {t("reasoning.disableThinking.label")}
            </h4>
            <p className="text-xs text-secondary">{t("reasoning.disableThinking.help")}</p>
          </div>
          <Toggle
            ariaLabel={t("reasoning.disableThinking.label")}
            checked={config.disableThinking}
            onChange={setField("disableThinking")}
          />
        </div>
      )}

      {effortCapability && (
        <div className="flex items-start justify-between gap-3 pt-1">
          <div className="flex-1 min-w-0">
            <h4 className="text-sm font-medium text-primary">{t("reasoning.effort.title")}</h4>
            <p className="text-xs text-secondary">
              {effortCapability.defaultValue
                ? t("reasoning.effort.descriptionWithDefault", {
                    value: t(`reasoning.effort.options.${effortCapability.defaultValue}`),
                  })
                : t("reasoning.effort.description")}
            </p>
          </div>
          <Select
            value={
              isReasoningEffortSupported(effortCapability, config.reasoningEffort)
                ? config.reasoningEffort
                : AUTO_REASONING_EFFORT_VALUE
            }
            onValueChange={(value) =>
              setField("reasoningEffort")(
                value === AUTO_REASONING_EFFORT_VALUE ? AUTO_REASONING_EFFORT : value
              )
            }
          >
            <SelectTrigger className="h-7 w-44 shrink-0 text-xs rounded-lg px-2.5 [&>svg]:h-3 [&>svg]:w-3">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem
                value={AUTO_REASONING_EFFORT_VALUE}
                className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
              >
                {t("reasoning.effort.auto")}
              </SelectItem>
              {effortCapability.options.map((effort) => (
                <SelectItem
                  key={effort}
                  value={effort}
                  className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                >
                  {t(`reasoning.effort.options.${effort}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {effectiveMode === "local" && (
        <div className="flex items-start justify-between gap-3 pt-1">
          <div className="flex-1 min-w-0">
            <h4 className="text-sm font-medium text-primary">
              {t("reasoning.keepModelLoaded.label")}
            </h4>
            <p className="text-xs text-secondary">{t("reasoning.keepModelLoaded.help")}</p>
          </div>
          <Toggle checked={keepLocalModelLoaded} onChange={setKeepLocalModelLoaded} />
        </div>
      )}

      {effectiveMode === "enterprise" && (
        <EnterpriseSection
          currentProvider={config.provider}
          reasoningModel={config.model}
          setReasoningModel={setModel}
          setLocalReasoningProvider={setProvider}
        />
      )}
    </div>
  );
}
