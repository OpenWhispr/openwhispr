import { useState, useEffect, useId, useCallback, useMemo, useRef, type ReactNode } from "react";
import { migrateLegacyCohereModelId } from "../helpers/cohereModelId.js";
import { SARVAM_MODES } from "../utils/sarvam.js";
import { GEMINI_TRANSCRIPTION_MODES } from "../utils/gemini.js";
import { useRegistryVersion } from "../hooks/useRegistryVersion";
import { isAwaitingCatalog } from "../models/modelLifecycle.js";
import { getRegistryData } from "../models/registryData.js";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Button } from "./ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./ui/select";
import { Download, Trash2, Cloud, Lock, X, Zap, Check, CircleAlert } from "./icons";
import { ProviderIcon } from "./ui/ProviderIcon";
import { Toggle } from "./ui/toggle";
import { ConvertToWavRow } from "./ui/ConvertToWavRow";
import { UploadChunkingRow } from "./ui/UploadChunkingRow";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "./ui/SettingsSection";
import { LocalModelPolicyNotice } from "./ui/LocalModelPolicyNotice";
import { ProviderTabs } from "./ui/ProviderTabs";
import ModelCardList from "./ui/ModelCardList";
import { ZoomScribeLanguageSelect } from "./ui/ZoomScribeLanguageSelect";
import { DownloadProgressBar } from "./ui/DownloadProgressBar";
import { ConfirmDialog } from "./ui/dialog";
import { useDialogs } from "../hooks/useDialogs";
import {
  LOCAL_MODELS_CHANGED_EVENT,
  useModelDownload,
  type DownloadProgress,
  type LocalModelsChange,
} from "../hooks/useModelDownload";
import {
  getDictationTranscriptionProviders,
  getTranscriptionProviders,
  getUploadTranscriptionProviders,
  getMeetingStreamingTranscriptionProviders,
  TranscriptionProviderData,
  WHISPER_MODEL_INFO,
  PARAKEET_MODEL_INFO,
  isSherpaLocalProvider,
} from "../models/ModelRegistry";
import {
  MODEL_PICKER_COLORS,
  type ColorScheme,
  type ModelPickerStyles,
} from "../utils/modelPickerStyles";
import {
  SARVAM_MODE_KEYS,
  selectPolicyEffectiveSettings,
  selectResolvedMeetingTranscription,
  selectResolvedUploadTranscription,
  useSettingsStore,
} from "../stores/settingsStore";
import {
  filterByokProviderOptionsByPolicy,
  isModeAllowedByPolicy,
  isProviderAllowedByPolicy,
  isLocalModelAllowedByPolicy,
  localModelRowRefusal,
  reconcileCloudProviderSelection,
  shouldPersistProviderFallback,
  type TranscriptionPolicyContext,
} from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import {
  getManagedScopeResolution,
  useEnterpriseIdentityStore,
} from "../stores/enterpriseIdentityStore";
import { isByokTranscriptionModelAllowed } from "../services/managedTranscription";
import {
  useAssemblyAiDictationCleanup,
  useByokTranscriptionModelAllowed,
  useGeminiSmartModeAllowed,
  usePolicySnapshot,
} from "../hooks/usePolicy";
import {
  LOCAL_ASR_ORGANIZATIONS,
  getASRModelOrganization,
  getSelectedASROrganization,
  usesParakeetManager,
} from "../helpers/localASROrganization";
import { getSherpaSupportedLanguages } from "../helpers/sherpaModelLanguage.js";
import {
  formatLanguageList,
  getUnsupportedSpeechLanguages,
  WHISPER_LANGUAGES,
} from "../utils/languageSupport";
import { getRemoteProviderIcon } from "../utils/providerIcons";
import { createExternalLinkHandler } from "../utils/externalLinks";
import { API_ENDPOINTS, normalizeBaseUrl } from "../config/constants";
import { isAzureOpenAIEndpoint, withHttpsScheme } from "../utils/urlUtils";
import { GetApiKeyLink } from "./ui/GetApiKeyLink";
import { ConnectionCheckAnnouncer } from "./ui/ConnectionCheckAnnouncer";
import { ProviderCheckField } from "./ui/ProviderCheckField";
import { usePanelVisible } from "./ui/usePanelVisible";
import { useCredentialDraft } from "../hooks/useCredentialDraft";
import { useFocusHold } from "../hooks/useFocusHold";
import { useTypingPause } from "../hooks/useTypingPause";
import {
  useConnectionAutoCheck,
  type ProviderConnectionConfig,
} from "../hooks/useConnectionAutoCheck";
import { getCachedPlatform } from "../utils/platform";
import { isGpuLaunchBlockedByWindows } from "../utils/whisperGpuFailureHint";
import { pickWhisperGpuBackend } from "../utils/whisperGpuPack";
import logger from "../utils/logger";
import { isZoomScribeSingleLanguageModel } from "../helpers/zoomScribeProtocol.js";
import { isOpenAiLiveTranscribeModel } from "../models/appTranscriptionProviders.js";
import { isListedModel } from "../models/legacyModels";
import type { LocalTranscriptionProvider, ParakeetCheckResult } from "../types/electron";

interface LocalModel {
  model: string;
  success?: boolean;
  size_mb?: number;
  downloaded?: boolean;
  filesPresent?: boolean;
}

function hasModelFiles(model: LocalModel): boolean {
  return Boolean(model.downloaded || model.filesPresent);
}

function captureTranscriptionSelectionLease(context: TranscriptionPolicyContext) {
  const readSelection = () => {
    const state = useSettingsStore.getState();
    if (context === "meeting") {
      return {
        mode: state.meetingTranscriptionMode,
        useLocal: state.meetingUseLocalWhisper,
        provider: state.meetingLocalTranscriptionProvider,
        whisperModel: state.meetingWhisperModel,
        parakeetModel: state.meetingParakeetModel,
        cohereModel: state.meetingCohereModel,
        enterpriseSetupMode: state.enterpriseTranscriptionSetupMode,
      };
    }
    if (context === "upload") {
      return {
        mode: state.uploadTranscriptionMode,
        useLocal: state.uploadUseLocalWhisper,
        provider: state.uploadLocalTranscriptionProvider,
        whisperModel: state.uploadWhisperModel,
        parakeetModel: state.uploadParakeetModel,
        cohereModel: state.uploadCohereModel,
        enterpriseSetupMode: state.enterpriseTranscriptionSetupMode,
      };
    }
    return {
      mode: state.transcriptionMode,
      useLocal: state.useLocalWhisper,
      provider: state.localTranscriptionProvider,
      whisperModel: state.whisperModel,
      parakeetModel: state.parakeetModel,
      cohereModel: state.cohereModel,
      enterpriseSetupMode: state.enterpriseTranscriptionSetupMode,
    };
  };
  const snapshot = () => JSON.stringify(readSelection());
  const operation = context === "meeting" ? "realtime" : "batch";
  const allowed = () =>
    getManagedScopeResolution(
      "transcription",
      useSettingsStore.getState().enterpriseTranscriptionSetupMode,
      operation
    ).kind === "manual" &&
    isModeAllowedByPolicy(usePolicyStore.getState(), "transcription", "local");
  const initial = snapshot();
  const initialSelection = readSelection();
  let current = initialSelection.mode === "local" && allowed();
  const unsubscribeSettings = useSettingsStore.subscribe(() => {
    if (snapshot() !== initial) current = false;
  });
  const unsubscribePolicy = usePolicyStore.subscribe(() => {
    if (!allowed()) current = false;
  });
  const unsubscribeIdentity = useEnterpriseIdentityStore.subscribe(() => {
    if (!allowed()) current = false;
  });
  return {
    isCurrent: () => current && snapshot() === initial && allowed(),
    release: () => {
      unsubscribeSettings();
      unsubscribePolicy();
      unsubscribeIdentity();
    },
  };
}

interface LocalModelCardProps {
  modelId: string;
  name: string;
  description: string;
  size: string;
  actualSizeMb?: number;
  isSelected: boolean;
  isDownloaded: boolean;
  filesPresent: boolean;
  isDownloading: boolean;
  isCancelling: boolean;
  isInstalling: boolean;
  policyBlocked?: boolean;
  policyRefusal?: { labelKey: string; hintKey: string };
  unavailable?: boolean;
  recommended?: boolean;
  legacy?: boolean;
  provider: string;
  languageLabel?: string;
  languageIncompatible?: boolean;
  modelCardUrl?: string;
  onSelect: () => void;
  onDelete: () => void;
  onDownload: () => void;
  onCancel: () => void;
  styles: ModelPickerStyles;
}

function LocalModelCard({
  modelId,
  name,
  description,
  size,
  actualSizeMb,
  isSelected,
  isDownloaded,
  filesPresent,
  isDownloading,
  isCancelling,
  isInstalling,
  policyBlocked = false,
  policyRefusal,
  unavailable = false,
  recommended,
  legacy,
  provider,
  languageLabel,
  languageIncompatible = false,
  modelCardUrl,
  onSelect,
  onDelete,
  onDownload,
  onCancel,
  styles: cardStyles,
}: LocalModelCardProps) {
  const { t } = useTranslation();
  const languageLabelId = useId();
  const visibleLanguageLabel = !policyBlocked && !unavailable ? languageLabel : undefined;
  const isLanguageIncompatible =
    !policyBlocked && !unavailable && (languageIncompatible || Boolean(visibleLanguageLabel));
  const handleClick = () => {
    if (!policyBlocked && !unavailable && isDownloaded && !isSelected) {
      onSelect();
    }
  };

  return (
    <div
      title={
        policyBlocked
          ? t(policyRefusal?.hintKey ?? "models.policy.modelBlocked")
          : unavailable
            ? t("transcription.parakeet.unavailable")
            : undefined
      }
      className={`relative w-full text-start overflow-hidden rounded-md border transition-colors duration-200 group ${
        isSelected ? cardStyles.modelCard.selected : cardStyles.modelCard.default
      }`}
    >
      <button
        type="button"
        aria-label={name}
        aria-describedby={visibleLanguageLabel ? languageLabelId : undefined}
        aria-pressed={isSelected && !unavailable && !policyBlocked}
        aria-disabled={policyBlocked || unavailable || undefined}
        disabled={!isDownloaded}
        onClick={handleClick}
        className={`absolute inset-0 w-full rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-solid ${
          isDownloaded && !isSelected && !policyBlocked && !unavailable ? "" : "cursor-default!"
        }`}
      />
      <div className="flex items-center gap-1.5 p-2 pointer-events-none">
        <div className="shrink-0">
          {isDownloaded ? (
            <div
              // Static glow like the cloud dot — an infinite pulse here burned
              // idle GPU (#2521).
              className={`w-1.5 h-1.5 rounded-full ${
                isSelected
                  ? "bg-brand-solid shadow-[0_0_6px_oklch(0.62_0.22_260/0.6)]"
                  : "bg-green-solid shadow-[0_0_4px_rgba(34,197,94,0.5)]"
              }`}
            />
          ) : isDownloading ? (
            <div className="w-1.5 h-1.5 rounded-full bg-amber-solid shadow-[0_0_4px_rgba(245,158,11,0.5)] animate-[spinner-rotate_1s_linear_infinite]" />
          ) : (
            <div className="w-1.5 h-1.5 rounded-full bg-text-secondary/20" />
          )}
        </div>

        <div
          className={`flex-1 min-w-0 flex items-center gap-1.5 ${
            visibleLanguageLabel && !isSelected ? "opacity-75" : ""
          }`}
        >
          <ProviderIcon provider={provider} className="w-3.5 h-3.5 shrink-0" />
          <span
            className={`font-semibold text-sm ${legacy ? "text-secondary" : "text-primary"} truncate tracking-tight`}
          >
            {name}
          </span>
          <span className="text-xs text-secondary/70 tabular-nums shrink-0">
            {actualSizeMb ? `${actualSizeMb}MB` : size}
          </span>
          {recommended && !policyBlocked && !isLanguageIncompatible && (
            <span className={cardStyles.badges.recommended}>{t("common.recommended")}</span>
          )}
          {policyBlocked && (
            <span className="text-xs text-secondary">
              {t(policyRefusal?.labelKey ?? "models.policy.notApproved")}
            </span>
          )}
          {legacy && (
            <span className="text-xs font-medium text-secondary px-1.5 py-0.5 bg-surface-tertiary rounded-sm shrink-0">
              {t("models.legacy")}
            </span>
          )}
        </div>

        <div className="relative z-10 pointer-events-none flex items-center gap-1.5 shrink-0">
          {filesPresent && !isDownloading ? (
            <>
              {isSelected && !policyBlocked && !unavailable && (
                <span className="text-xs font-medium text-brand px-2 py-0.5 bg-brand-solid/10 rounded-sm">
                  {t("common.active")}
                </span>
              )}
              <Button
                onClick={onDelete}
                aria-label={t("common.delete")}
                size="icon"
                variant="ghost"
                className={`pointer-events-auto size-6 text-secondary/70 hover:text-red-solid ${policyBlocked || unavailable ? "" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100"} transition-[color,opacity,transform] active:scale-95`}
              >
                <Trash2 size={12} />
              </Button>
            </>
          ) : isDownloading ? (
            <Button
              onClick={onCancel}
              disabled={isCancelling || isInstalling}
              size="sm"
              variant="outline"
              className="pointer-events-auto h-6 px-2.5 text-xs text-red border-red-solid/25 hover:bg-red-solid/8 dark:hover:bg-red-solid/10"
            >
              <X size={11} className="me-0.5" />
              {isCancelling ? "..." : t("common.cancel")}
            </Button>
          ) : policyBlocked || unavailable ? null : (
            <Button
              onClick={onDownload}
              size="sm"
              variant="default"
              className="pointer-events-auto h-6 px-2.5 text-xs"
            >
              <Download size={11} className="me-1" />
              {t("common.download")}
            </Button>
          )}
        </div>
      </div>
      {visibleLanguageLabel && (
        <p
          id={languageLabelId}
          className={`ms-7 me-2 ${modelCardUrl ? "mb-1" : "mb-2"} -mt-1 flex items-start gap-1.5 text-xs font-medium text-amber pointer-events-none`}
        >
          <CircleAlert size={12} className="mt-0.5 shrink-0 text-amber-solid" />
          <span>{visibleLanguageLabel}</span>
        </p>
      )}
      {modelCardUrl && (
        <a
          href={modelCardUrl}
          target="_blank"
          rel="noopener noreferrer"
          onClick={createExternalLinkHandler(modelCardUrl)}
          className="relative z-10 inline-block ms-7 mb-2 text-xs text-secondary underline underline-offset-2 hover:text-primary focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          {t("transcription.modelCard")}
        </a>
      )}
    </div>
  );
}

interface TranscriptionModelPickerProps {
  /** Settings scope whose provider/model keys this picker edits. */
  transcriptionContext?: TranscriptionPolicyContext;
  selectedCloudProvider: string;
  /**
   * Policy reconciliation only — a user-driven pick goes through
   * switchCloudTranscriptionProvider so the outgoing model survives the swap.
   */
  onCloudProviderSelect: (providerId: string) => void;
  selectedCloudModel: string;
  onCloudModelSelect: (modelId: string) => void;
  selectedLocalModel: string;
  onLocalModelSelect: (modelId: string, providerId: LocalTranscriptionProvider) => void;
  selectedLocalProvider?: string;
  onLocalProviderSelect?: (providerId: string) => void;
  useLocalWhisper: boolean;
  onModeChange: (useLocal: boolean) => void;
  cloudTranscriptionBaseUrl?: string;
  setCloudTranscriptionBaseUrl?: (url: string) => void;
  className?: string;
  variant?: "onboarding" | "settings";
  mode?: "cloud" | "local";
  streamingOnly?: boolean;
  afterLocalModels?: ReactNode;
}

const CLOUD_PROVIDER_TABS = [
  { id: "openai", name: "OpenAI" },
  { id: "groq", name: "Groq" },
  { id: "xai", name: "xAI" },
  { id: "mistral", name: "Mistral" },
  { id: "sarvam", name: "Sarvam AI" },
  { id: "gemini", name: "Gemini" },
  { id: "corti", name: "Corti" },
  { id: "tinfoil", name: "Tinfoil" },
  { id: "deepgram", name: "Deepgram" },
  { id: "assemblyai", name: "AssemblyAI" },
  { id: "elevenlabs", name: "ElevenLabs" },
  { id: "cohere", name: "Cohere" },
  { id: "openrouter", name: "OpenRouter" },
  { id: "zoom", name: "Zoom Scribe" },
  { id: "custom", name: "Custom" },
];

const providerName = (id: string): string | undefined =>
  CLOUD_PROVIDER_TABS.find((tab) => tab.id === id)?.name;

// Only a model pick saves a browsed tab (on Custom, the first character of its
// model name), so until then the line under it says which provider still runs.
function browsedTabHint(t: TFunction, browsedId: string, inUseId: string): string | undefined {
  if (browsedId === "custom") {
    const current = providerName(inUseId);
    return current ? t("transcription.browsedCustomHint", { current }) : undefined;
  }
  const provider = providerName(browsedId);
  if (!provider) return undefined;
  if (inUseId === "custom") return t("transcription.customInUseHint", { provider });
  const current = providerName(inUseId);
  return current ? t("transcription.browsedProviderHint", { current, provider }) : undefined;
}

interface ProviderCredentialField {
  key:
    | "openaiApiKey"
    | "groqApiKey"
    | "xaiApiKey"
    | "mistralApiKey"
    | "sarvamApiKey"
    | "geminiApiKey"
    | "cortiClientId"
    | "cortiClientSecret"
    | "cortiEnvironment"
    | "cortiTenant"
    | "tinfoilApiKey"
    | "deepgramApiKey"
    | "assemblyaiApiKey"
    | "elevenlabsApiKey"
    | "cohereApiKey"
    | "openrouterApiKey"
    | "zoomScribeApiKey";
  input: "secret" | "text" | "select";
  labelKey?: string;
  placeholder?: string;
  options?: Array<{ value: string; label: string }>;
}

const PROVIDER_CREDENTIALS: Record<
  string,
  { consoleUrl: string; fields: ProviderCredentialField[] }
> = {
  openai: {
    consoleUrl: "https://platform.openai.com/api-keys",
    fields: [{ key: "openaiApiKey", input: "secret" }],
  },
  groq: {
    consoleUrl: "https://console.groq.com/keys",
    fields: [{ key: "groqApiKey", input: "secret" }],
  },
  xai: {
    consoleUrl: "https://console.x.ai",
    fields: [{ key: "xaiApiKey", input: "secret" }],
  },
  sarvam: {
    consoleUrl: "https://indus.sarvam.ai/key-management",
    fields: [{ key: "sarvamApiKey", input: "secret" }],
  },
  mistral: {
    consoleUrl: "https://console.mistral.ai/api-keys",
    fields: [{ key: "mistralApiKey", input: "secret" }],
  },
  gemini: {
    consoleUrl: "https://aistudio.google.com/apikey",
    fields: [{ key: "geminiApiKey", input: "secret" }],
  },
  corti: {
    consoleUrl: "https://www.corti.ai/?utm_source=referral&utm_content=&utm_campaign=openwhispr",
    fields: [
      { key: "cortiClientId", input: "text", labelKey: "transcription.corti.clientId" },
      { key: "cortiClientSecret", input: "secret", labelKey: "transcription.corti.clientSecret" },
      {
        key: "cortiEnvironment",
        input: "select",
        labelKey: "transcription.corti.environment",
        options: [
          { value: "us", label: "US" },
          { value: "eu", label: "EU" },
        ],
      },
      {
        key: "cortiTenant",
        input: "text",
        labelKey: "transcription.corti.tenant",
        placeholder: "base",
      },
    ],
  },
  tinfoil: {
    consoleUrl: "https://tinfoil.sh/inference?utm_source=referral&utm_campaign=openwhispr",
    fields: [{ key: "tinfoilApiKey", input: "secret" }],
  },
  deepgram: {
    consoleUrl: "https://console.deepgram.com/",
    fields: [{ key: "deepgramApiKey", input: "secret" }],
  },
  assemblyai: {
    consoleUrl: "https://www.assemblyai.com/dashboard/api-keys",
    fields: [{ key: "assemblyaiApiKey", input: "secret" }],
  },
  elevenlabs: {
    consoleUrl: "https://elevenlabs.io/app/settings/api-keys",
    fields: [{ key: "elevenlabsApiKey", input: "secret" }],
  },
  cohere: {
    consoleUrl: "https://dashboard.cohere.com/api-keys",
    fields: [{ key: "cohereApiKey", input: "secret" }],
  },
  openrouter: {
    consoleUrl: "https://openrouter.ai/keys",
    fields: [{ key: "openrouterApiKey", input: "secret" }],
  },
  zoom: {
    consoleUrl: "https://zoom.ai/",
    fields: [{ key: "zoomScribeApiKey", input: "secret" }],
  },
};

const TINFOIL_AUDIO_DOCS_URL = "https://docs.tinfoil.sh/models/audio";

const LOCAL_PROVIDER_TABS: Array<{ id: string; name: string; disabled?: boolean }> =
  LOCAL_ASR_ORGANIZATIONS;

const COMPATIBLE_PROVIDER_PRIORITY: readonly string[] = [
  "openwhispr",
  "oruk",
  "nvidia",
  "whisper",
  "cohere",
];
const MAX_COMPATIBLE_PROVIDER_SUGGESTIONS = 2;

interface ModeToggleProps {
  useLocalWhisper: boolean;
  onModeChange: (useLocal: boolean) => void;
}

function ModeToggle({ useLocalWhisper, onModeChange }: ModeToggleProps) {
  const { t } = useTranslation();
  return (
    <div className="relative flex p-0.5 rounded-lg bg-surface-secondary/80 backdrop-blur-xl dark:bg-surface-secondary border border-default/70 shadow-(--shadow-metallic-light) dark:shadow-(--shadow-metallic-dark)">
      <div
        className={`absolute top-0.5 bottom-0.5 w-[calc(50%-2px)] rounded-md bg-surface-primary dark:bg-surface-tertiary border border-default/70 dark:border-default shadow-(--shadow-metallic-light) dark:shadow-(--shadow-metallic-dark) transition-transform duration-200 ease-out ${
          useLocalWhisper
            ? "translate-x-[calc(100%)] rtl:-translate-x-[calc(100%)]"
            : "translate-x-0"
        }`}
      />
      <button
        onClick={() => onModeChange(false)}
        className={`relative z-10 flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md transition-colors duration-150 ${
          !useLocalWhisper ? "text-primary" : "text-secondary hover:text-primary"
        }`}
      >
        <Cloud className="w-3.5 h-3.5" />
        <span className="text-xs font-medium">{t("common.cloud")}</span>
      </button>
      <button
        onClick={() => onModeChange(true)}
        className={`relative z-10 flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-md transition-colors duration-150 ${
          useLocalWhisper ? "text-primary" : "text-secondary hover:text-primary"
        }`}
      >
        <Lock className="w-3.5 h-3.5" />
        <span className="text-xs font-medium">{t("common.local")}</span>
      </button>
    </div>
  );
}

interface GpuWarningRowProps {
  title: string;
  description: string;
  actionLabel: string;
  onAction: () => void;
  onRemove: () => void;
  disabled?: boolean;
  children?: ReactNode;
}

function GpuWarningRow({
  title,
  description,
  actionLabel,
  onAction,
  onRemove,
  disabled = false,
  children,
}: GpuWarningRowProps) {
  const { t } = useTranslation();
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-start gap-2">
        <CircleAlert size={15} className="mt-0.5 shrink-0 text-amber-solid" />
        <div className="min-w-0">
          <p className="text-xs font-medium text-primary">{title}</p>
          <p className="mt-0.5 text-xs leading-snug text-secondary">{description}</p>
          {children}
          <Button
            onClick={onAction}
            disabled={disabled}
            size="sm"
            className="mt-2 h-7 px-3 text-xs"
          >
            {actionLabel}
          </Button>
        </div>
      </div>
      <Button
        onClick={onRemove}
        disabled={disabled}
        size="sm"
        variant="ghost"
        className="h-6 shrink-0 px-2 text-xs text-secondary hover:text-red"
      >
        {t("gpu.remove")}
      </Button>
    </div>
  );
}

export default function TranscriptionModelPicker({
  transcriptionContext = "dictation",
  selectedCloudProvider,
  onCloudProviderSelect,
  selectedCloudModel,
  onCloudModelSelect,
  selectedLocalModel,
  onLocalModelSelect,
  selectedLocalProvider = "whisper",
  onLocalProviderSelect,
  useLocalWhisper,
  onModeChange,
  cloudTranscriptionBaseUrl = "",
  setCloudTranscriptionBaseUrl,
  className = "",
  variant = "settings",
  mode,
  streamingOnly = false,
  afterLocalModels,
}: TranscriptionModelPickerProps) {
  const registryVersion = useRegistryVersion();
  const { t, i18n } = useTranslation();
  const switchCloudTranscriptionProvider = useSettingsStore(
    (s) => s.switchCloudTranscriptionProvider
  );
  const unloadTranscriptionModelWhenIdle = useSettingsStore(
    (s) => s.unloadTranscriptionModelWhenIdle
  );
  const setUnloadTranscriptionModelWhenIdle = useSettingsStore(
    (s) => s.setUnloadTranscriptionModelWhenIdle
  );
  const openaiApiKey = useSettingsStore((s) => s.openaiApiKey);
  const setOpenaiApiKey = useSettingsStore((s) => s.setOpenaiApiKey);
  const groqApiKey = useSettingsStore((s) => s.groqApiKey);
  const setGroqApiKey = useSettingsStore((s) => s.setGroqApiKey);
  const xaiApiKey = useSettingsStore((s) => s.xaiApiKey);
  const setXaiApiKey = useSettingsStore((s) => s.setXaiApiKey);
  const mistralApiKey = useSettingsStore((s) => s.mistralApiKey);
  const sarvamApiKey = useSettingsStore((s) => s.sarvamApiKey);
  const setMistralApiKey = useSettingsStore((s) => s.setMistralApiKey);
  const sarvamModeId = useId();
  const sarvamMode = useSettingsStore((s) => s[SARVAM_MODE_KEYS[transcriptionContext]]);
  const setSarvamMode = useSettingsStore((s) => s.setSarvamMode);
  const setSarvamApiKey = useSettingsStore((s) => s.setSarvamApiKey);
  const geminiApiKey = useSettingsStore((s) => s.geminiApiKey);
  const setGeminiApiKey = useSettingsStore((s) => s.setGeminiApiKey);
  const geminiModeId = useId();
  const geminiTranscriptionMode = useSettingsStore((s) => s.geminiTranscriptionMode);
  const setGeminiTranscriptionMode = useSettingsStore((s) => s.setGeminiTranscriptionMode);
  const cortiClientId = useSettingsStore((s) => s.cortiClientId);
  const setCortiClientId = useSettingsStore((s) => s.setCortiClientId);
  const cortiClientSecret = useSettingsStore((s) => s.cortiClientSecret);
  const setCortiClientSecret = useSettingsStore((s) => s.setCortiClientSecret);
  const cortiEnvironment = useSettingsStore((s) => s.cortiEnvironment);
  const setCortiEnvironment = useSettingsStore((s) => s.setCortiEnvironment);
  const cortiTenant = useSettingsStore((s) => s.cortiTenant);
  const setCortiTenant = useSettingsStore((s) => s.setCortiTenant);
  const tinfoilApiKey = useSettingsStore((s) => s.tinfoilApiKey);
  const setTinfoilApiKey = useSettingsStore((s) => s.setTinfoilApiKey);
  const deepgramApiKey = useSettingsStore((s) => s.deepgramApiKey);
  const setDeepgramApiKey = useSettingsStore((s) => s.setDeepgramApiKey);
  const assemblyaiApiKey = useSettingsStore((s) => s.assemblyaiApiKey);
  const zoomScribeApiKey = useSettingsStore((s) => s.zoomScribeApiKey);
  const setAssemblyaiApiKey = useSettingsStore((s) => s.setAssemblyaiApiKey);
  const elevenlabsApiKey = useSettingsStore((s) => s.elevenlabsApiKey);
  const setElevenlabsApiKey = useSettingsStore((s) => s.setElevenlabsApiKey);
  const cohereApiKey = useSettingsStore((s) => s.cohereApiKey);
  const setCohereApiKey = useSettingsStore((s) => s.setCohereApiKey);
  const openrouterApiKey = useSettingsStore((s) => s.openrouterApiKey);
  const setOpenrouterApiKey = useSettingsStore((s) => s.setOpenrouterApiKey);
  const setZoomScribeApiKey = useSettingsStore((s) => s.setZoomScribeApiKey);
  const customTranscriptionApiKey = useSettingsStore((s) => s.customTranscriptionApiKey);
  const setCustomTranscriptionApiKey = useSettingsStore((s) => s.setCustomTranscriptionApiKey);
  const customTranscriptionConvertToWav = useSettingsStore((s) =>
    transcriptionContext === "upload"
      ? s.uploadCustomTranscriptionConvertToWav
      : s.customTranscriptionConvertToWav
  );
  const setCustomTranscriptionConvertToWav = useSettingsStore((s) =>
    transcriptionContext === "upload"
      ? s.setUploadCustomTranscriptionConvertToWav
      : s.setCustomTranscriptionConvertToWav
  );
  const uploadCustomTranscriptionChunkingEnabled = useSettingsStore(
    (s) => s.uploadCustomTranscriptionChunkingEnabled
  );
  const setUploadCustomTranscriptionChunkingEnabled = useSettingsStore(
    (s) => s.setUploadCustomTranscriptionChunkingEnabled
  );
  const uploadCustomTranscriptionChunkSeconds = useSettingsStore(
    (s) => s.uploadCustomTranscriptionChunkSeconds
  );
  const setUploadCustomTranscriptionChunkSeconds = useSettingsStore(
    (s) => s.setUploadCustomTranscriptionChunkSeconds
  );
  const isSignedIn = useSettingsStore((s) => s.isSignedIn);
  const preferredLanguage = useSettingsStore((s) => s.preferredLanguage);
  const spokenLanguages = useSettingsStore((s) => s.spokenLanguages);
  const uiLanguage = i18n?.language || "en";
  const effectiveLocal = mode === "local" ? true : mode === "cloud" ? false : useLocalWhisper;
  const [localModels, setLocalModels] = useState<LocalModel[]>([]);
  const [parakeetModels, setParakeetModels] = useState<LocalModel[]>([]);
  const [parakeetCapability, setParakeetCapability] = useState<ParakeetCheckResult | null>(null);
  const [browsedCloudProvider, setBrowsedCloudProvider] = useState<string | null>(null);
  const [internalLocalProvider, setInternalLocalProvider] = useState(
    getSelectedASROrganization(selectedLocalProvider, selectedLocalModel)
  );
  const hasLoadedRef = useRef(false);
  const hasLoadedParakeetRef = useRef(false);
  const [gpuBackend, setGpuBackend] = useState<"cuda" | "vulkan" | null>(null);
  const [gpuDownloaded, setGpuDownloaded] = useState(false);
  const [gpuDownloading, setGpuDownloading] = useState(false);
  const [gpuProgress, setGpuProgress] = useState<DownloadProgress>({
    downloadedBytes: 0,
    totalBytes: 0,
    percentage: 0,
  });
  const [gpuDismissed, setGpuDismissed] = useState(false);
  // The pack fell back to CPU on this machine (persisted by main until retried)
  const [gpuFailed, setGpuFailed] = useState(false);
  // The whisper-server error line main saved with that failure (#1736)
  const [gpuFailReason, setGpuFailReason] = useState<string | null>(null);
  // An older release installed the pack and this version can't use it (#2424)
  const [gpuNeedsUpdate, setGpuNeedsUpdate] = useState(false);
  // Why the last pack download failed (cleared by the next attempt)
  const [gpuDownloadError, setGpuDownloadError] = useState<string | null>(null);
  // A Remove that left the pack's files on disk: main switched the pack off,
  // and the user can delete the folder by hand (#3511). Kept across re-reads
  // until the next pack action or the same backend is re-enabled elsewhere.
  const [gpuRemoveFailure, setGpuRemoveFailure] = useState<{
    backend: string;
    path: string;
  } | null>(null);
  // The running download was started before Settings was last opened, so no
  // pending call here will report its end: its status is polled instead
  const [gpuResumedDownload, setGpuResumedDownload] = useState(false);
  const gpuDownloadCancelledRef = useRef(false);
  // Remove awaits server stop and ~1.5 s of delete retries on locked Windows files
  const [gpuDeleting, setGpuDeleting] = useState(false);
  const gpuDeletingRef = useRef(false);
  // A server reload with the new backend is in flight (Vulkan cold starts are slow)
  const [gpuActivating, setGpuActivating] = useState(false);
  // Live truth from the running server; "active" is never inferred from a download
  const [gpuActive, setGpuActive] = useState(false);
  const visible = usePanelVisible();
  const gpuRequests = useRef({ status: 0, pack: 0, action: 0, fallback: 0 });
  const gpuBackendName = gpuBackend === "cuda" ? "CUDA" : "Vulkan";
  const gpuRemoveFailureBody = gpuRemoveFailure && (
    <>
      <p>{t("gpu.removeFailed", { backend: gpuRemoveFailure.backend })}</p>
      <p dir="ltr" className="mt-1 break-all font-mono text-[11px] text-secondary select-text">
        {gpuRemoveFailure.path}
      </p>
    </>
  );

  useEffect(() => {
    const organization = getSelectedASROrganization(selectedLocalProvider, selectedLocalModel);
    if (organization !== internalLocalProvider) {
      setInternalLocalProvider(organization);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sync prop→state: only re-run when the prop changes
  }, [selectedLocalProvider, selectedLocalModel]);

  useEffect(() => {
    let cancelled = false;

    window.electronAPI
      ?.checkParakeetInstallation?.()
      .then((capability) => {
        if (!cancelled) setParakeetCapability(capability);
      })
      .catch((error) => {
        logger.error("Failed to check Parakeet compatibility", { error }, "models");
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (parakeetCapability?.supported !== false) return;

    // Tabs are pure browse state, so the browsed tab and the committed
    // provider must each leave the sherpa tabs on their own: moving the tab off
    // the disabled entry keeps the UI usable, while committing "whisper"
    // is what actually reroutes transcription on unsupported Macs.
    if (
      usesParakeetManager(internalLocalProvider) &&
      !parakeetModels.some(
        (model) =>
          hasModelFiles(model) && getASRModelOrganization(model.model) === internalLocalProvider
      )
    )
      setInternalLocalProvider("whisper");
    // A blocked model stays saved, as policy never rewrites a preference. A blank
    // one is no choice to preserve (Meeting and Upload default to it).
    if (
      isSherpaLocalProvider(selectedLocalProvider) &&
      (!selectedLocalModel ||
        isLocalModelAllowedByPolicy(usePolicyStore.getState(), "transcription", selectedLocalModel))
    )
      onLocalProviderSelect?.("whisper");
  }, [
    internalLocalProvider,
    onLocalProviderSelect,
    parakeetCapability,
    selectedLocalProvider,
    selectedLocalModel,
    parakeetModels,
  ]);

  const localModelsLoadQueueRef = useRef<Promise<void>>(Promise.resolve());
  const parakeetModelsLoadQueueRef = useRef<Promise<void>>(Promise.resolve());
  const loadLocalModelsRef = useRef<(() => Promise<void>) | null>(null);
  const loadParakeetModelsRef = useRef<(() => Promise<void>) | null>(null);
  const localModelsRequestRef = useRef(0);
  const parakeetModelsRequestRef = useRef(0);
  const selectionOwnerRef = useRef<{
    model: string;
    provider: string;
    context: TranscriptionPolicyContext;
  } | null>(null);
  const onLocalModelSelectRef = useRef(onLocalModelSelect);

  const { confirmDialog, showConfirmDialog, hideConfirmDialog } = useDialogs();
  const colorScheme: ColorScheme = variant === "settings" ? "purple" : "blue";
  const styles = MODEL_PICKER_COLORS[colorScheme];
  const policyState = usePolicySnapshot();
  const assemblyAiCleanup = useAssemblyAiDictationCleanup();
  const geminiSmartAllowed = useGeminiSmartModeAllowed();
  const cleanupEnabled = useSettingsStore((state) => state.useCleanupModel);
  const modelAllowed = useByokTranscriptionModelAllowed(policyState);
  const providerAllowed = useCallback(
    (providerId: string) => isProviderAllowedByPolicy(policyState, "transcription", providerId),
    [policyState]
  );
  // streamingOnly is Note Recording's picker, so it offers the streaming
  // providers note recording can actually run — not every streaming provider.
  // Upload is the only screen that offers upload-only models.
  const availableCloudProviders = useMemo(() => {
    if (streamingOnly) return getMeetingStreamingTranscriptionProviders();
    if (transcriptionContext !== "upload") return getDictationTranscriptionProviders();
    return getUploadTranscriptionProviders();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the catalog changes in place; its version is the signal
  }, [streamingOnly, transcriptionContext, registryVersion]);
  const cloudProviders = useMemo(
    () => filterByokProviderOptionsByPolicy(availableCloudProviders, "transcription", policyState),
    [availableCloudProviders, policyState]
  );
  const cloudProviderTabs = useMemo(() => {
    const availableIds = new Set(availableCloudProviders.map((p) => p.id));
    if (!streamingOnly) availableIds.add("custom");
    const tabs = CLOUD_PROVIDER_TABS.filter((provider) => availableIds.has(provider.id)).map(
      (provider) =>
        provider.id === "custom"
          ? { ...provider, name: t("transcription.customProvider") }
          : provider
    );
    return filterByokProviderOptionsByPolicy(tabs, "transcription", policyState);
  }, [availableCloudProviders, policyState, streamingOnly, t]);
  const policyRestricted = policyState.status === "managed";
  const localProviderTabs = useMemo(() => {
    const installedInFamily = (providerId: string): boolean =>
      usesParakeetManager(providerId)
        ? parakeetModels.some(
            (model) => hasModelFiles(model) && getASRModelOrganization(model.model) === providerId
          )
        : localModels.some(hasModelFiles);
    const approvedInFamily = (providerId: string): boolean =>
      (usesParakeetManager(providerId)
        ? Object.keys(PARAKEET_MODEL_INFO).filter(
            (id) => getASRModelOrganization(id) === providerId
          )
        : Object.keys(WHISPER_MODEL_INFO)
      ).some((id) => isLocalModelAllowedByPolicy(policyState, "transcription", id));
    return LOCAL_PROVIDER_TABS.filter(
      (provider) =>
        !policyRestricted || installedInFamily(provider.id) || approvedInFamily(provider.id)
    ).map((provider) =>
      usesParakeetManager(provider.id) &&
      parakeetCapability?.supported === false &&
      !installedInFamily(provider.id)
        ? {
            ...provider,
            disabled: true,
            disabledLabel: parakeetCapability.minimumMacOSVersion
              ? t("transcription.parakeet.requiresMacOS", {
                  version: parakeetCapability.minimumMacOSVersion,
                })
              : t("transcription.parakeet.unavailable"),
          }
        : provider
    );
  }, [localModels, parakeetCapability, parakeetModels, policyRestricted, policyState, t]);

  useEffect(() => {
    selectionOwnerRef.current = {
      model: selectedLocalModel,
      provider: selectedLocalProvider,
      context: transcriptionContext,
    };
    return () => {
      selectionOwnerRef.current = null;
    };
  }, [selectedLocalModel, selectedLocalProvider, transcriptionContext]);
  useEffect(() => {
    onLocalModelSelectRef.current = onLocalModelSelect;
  }, [onLocalModelSelect]);

  const validateAndSelectModel = useCallback((loadedModels: LocalModel[], sherpa = false) => {
    const current = selectionOwnerRef.current;
    if (
      !current?.model ||
      current.context === "meeting" ||
      !isLocalModelAllowedByPolicy(usePolicyStore.getState(), "transcription", current.model)
    )
      return;
    if (sherpa ? !isSherpaLocalProvider(current.provider) : current.provider !== "whisper") return;

    // Both lists include undownloaded catalog entries. Only an explicit missing
    // entry proves deletion; browsing another backend must not change selection.
    const currentEntry = loadedModels.find((m) => m.model === current.model);
    if (!currentEntry || currentEntry.success === false || currentEntry.downloaded !== false)
      return;

    const replacement = loadedModels.find((m) => {
      if (
        m.success === false ||
        !m.downloaded ||
        !isLocalModelAllowedByPolicy(usePolicyStore.getState(), "transcription", m.model)
      ) {
        return false;
      }
      if (!sherpa) return true;
      const modelType = getRegistryData().parakeetModels[m.model]?.modelType;
      const provider =
        modelType === "cohere-transcribe" || modelType === "cohere-transcribe-v2"
          ? "cohere"
          : "nvidia";
      return provider === current.provider;
    });
    onLocalModelSelectRef.current(
      replacement?.model ?? "",
      current.provider as LocalTranscriptionProvider
    );
  }, []);

  const loadLocalModels = useCallback(() => {
    const owner = selectionOwnerRef.current;
    const request = ++localModelsRequestRef.current;
    hasLoadedRef.current = true;
    const isCurrent = () =>
      owner !== null &&
      owner === selectionOwnerRef.current &&
      request === localModelsRequestRef.current;
    // A list that was never applied, or has unreadable models, is read again on the next reveal.
    const markForRetry = () => {
      if (request === localModelsRequestRef.current) hasLoadedRef.current = false;
    };
    const load = async () => {
      if (!isCurrent()) return markForRetry();
      try {
        const result = await window.electronAPI?.listWhisperModels();
        if (!isCurrent()) return markForRetry();
        if (result?.success && Array.isArray(result.models)) {
          setLocalModels(result.models);
          if (result.models.some((model) => model.success === false)) markForRetry();
          validateAndSelectModel(result.models);
        } else {
          markForRetry();
        }
      } catch (error) {
        markForRetry();
        logger.error("Failed to load models", { error }, "models");
      }
    };

    const queuedLoad = localModelsLoadQueueRef.current.then(load);
    localModelsLoadQueueRef.current = queuedLoad;
    return queuedLoad;
  }, [validateAndSelectModel]);

  const loadParakeetModels = useCallback(() => {
    const owner = selectionOwnerRef.current;
    const request = ++parakeetModelsRequestRef.current;
    hasLoadedParakeetRef.current = true;
    const isCurrent = () =>
      owner !== null &&
      owner === selectionOwnerRef.current &&
      request === parakeetModelsRequestRef.current;
    const markForRetry = () => {
      if (request === parakeetModelsRequestRef.current) hasLoadedParakeetRef.current = false;
    };
    const load = async () => {
      if (!isCurrent()) return markForRetry();
      try {
        const result = await window.electronAPI?.listParakeetModels();
        if (!isCurrent()) return markForRetry();
        if (result?.success && Array.isArray(result.models)) {
          setParakeetModels(result.models);
          if (result.models.some((model) => model.success === false)) markForRetry();
          validateAndSelectModel(result.models, true);
        } else {
          markForRetry();
        }
      } catch (error) {
        markForRetry();
        logger.error("Failed to load Parakeet models", { error }, "models");
      }
    };

    const queuedLoad = parakeetModelsLoadQueueRef.current.then(load);
    parakeetModelsLoadQueueRef.current = queuedLoad;
    return queuedLoad;
  }, [validateAndSelectModel]);

  // What runs for this tab: a blank Note Recording or Upload provider runs on the dictation
  // one, and a managed policy runs an allowed provider in place of one it refuses.
  const cloudSelectionInUse = useSettingsStore(
    useShallow((settings) => {
      const effective = selectPolicyEffectiveSettings(settings, policyState);
      const resolved =
        transcriptionContext === "meeting"
          ? selectResolvedMeetingTranscription(effective)
          : transcriptionContext === "upload"
            ? selectResolvedUploadTranscription(effective)
            : effective;
      return {
        provider: resolved.cloudTranscriptionProvider,
        model: resolved.cloudTranscriptionModel,
      };
    })
  );
  const providerInUse = cloudSelectionInUse.provider;
  // A blank Note Recording or Upload provider is no choice of its own: the tab shows what runs.
  const inheritsCloudSelection = !selectedCloudProvider && transcriptionContext !== "dictation";
  const committedCloudProvider = inheritsCloudSelection ? providerInUse : selectedCloudProvider;
  const committedCloudModel = inheritsCloudSelection
    ? cloudSelectionInUse.model
    : selectedCloudModel;

  const effectiveCloudSelection = useMemo(() => {
    // Every provider's URL counts as known, including policy-blocked ones and
    // the ones this scope does not offer: otherwise such a provider's stored URL
    // reads as a custom endpoint and reconciliation would keep pointing "custom"
    // at what policy — or this scope — just denied.
    const knownProviderUrls = new Set(
      getTranscriptionProviders().map((provider) => normalizeBaseUrl(provider.baseUrl))
    );
    const normalizedBaseUrl = normalizeBaseUrl(withHttpsScheme(cloudTranscriptionBaseUrl || ""));
    const hasCustomUrl = Boolean(
      normalizedBaseUrl &&
      normalizedBaseUrl !== normalizeBaseUrl(API_ENDPOINTS.TRANSCRIPTION_BASE) &&
      !knownProviderUrls.has(normalizedBaseUrl)
    );
    const normalizedCommittedModel =
      committedCloudProvider === "cohere"
        ? migrateLegacyCohereModelId(committedCloudModel)
        : committedCloudModel;
    // Reconcile null means the input needs no correction — echo the browsed
    // input, not the committed pair, or browsing to the Custom tab (always
    // reconciled as valid) would never display it.
    // A model a pending catalog may still supply stays chosen (see isAwaitingCatalog); a
    // known model this scope filters out is still reconciled.
    if (
      !browsedCloudProvider &&
      cloudProviders.some((provider) => provider.id === committedCloudProvider) &&
      isAwaitingCatalog("transcriptionProviders", normalizedCommittedModel)
    ) {
      return { provider: committedCloudProvider, model: normalizedCommittedModel };
    }
    return (
      reconcileCloudProviderSelection({
        selectedProvider: browsedCloudProvider ?? committedCloudProvider,
        selectedModel: normalizedCommittedModel,
        allowedProviders: cloudProviders,
        customAllowed: !streamingOnly && providerAllowed("custom"),
        hasCustomUrl,
      }) ?? {
        provider: browsedCloudProvider ?? committedCloudProvider,
        model: normalizedCommittedModel,
      }
    );
  }, [
    cloudProviders,
    cloudTranscriptionBaseUrl,
    browsedCloudProvider,
    committedCloudProvider,
    committedCloudModel,
    providerAllowed,
    streamingOnly,
  ]);
  const displayedCloudProvider = effectiveCloudSelection.provider;
  const displayedCloudModel = effectiveCloudSelection.model;
  // A tab that is only being browsed, or stands in for a provider this tab can't use, has
  // no model of this panel's: the key alone is checked.
  const panelModel = committedCloudProvider === displayedCloudProvider ? displayedCloudModel : "";

  // Only dictation saves its corrected pair. Settings mounts the Note Recording and Upload
  // pickers beside it, so a correction there rewrote a tab nobody opened (#3100): a blank
  // provider there runs on dictation's, and one the tab can't use is named, not replaced.
  const savesCorrectedSelection = transcriptionContext === "dictation";
  const unavailableProvider =
    !savesCorrectedSelection &&
    !browsedCloudProvider &&
    committedCloudProvider &&
    committedCloudProvider !== displayedCloudProvider
      ? committedCloudProvider === "custom"
        ? t("transcription.customProvider")
        : committedCloudProvider === "openwhispr"
          ? t("settingsPage.transcription.modes.openwhispr")
          : (providerName(committedCloudProvider) ?? committedCloudProvider)
      : undefined;

  useEffect(() => {
    if (
      !savesCorrectedSelection ||
      effectiveLocal ||
      browsedCloudProvider ||
      !shouldPersistProviderFallback(policyState, isSignedIn) ||
      (effectiveCloudSelection.provider === selectedCloudProvider &&
        effectiveCloudSelection.model === selectedCloudModel)
    ) {
      return;
    }
    if (effectiveCloudSelection.provider !== selectedCloudProvider) {
      onCloudProviderSelect(effectiveCloudSelection.provider);
    }
    if (effectiveCloudSelection.model !== selectedCloudModel) {
      onCloudModelSelect(effectiveCloudSelection.model);
    }
  }, [
    effectiveCloudSelection,
    effectiveLocal,
    browsedCloudProvider,
    isSignedIn,
    onCloudModelSelect,
    onCloudProviderSelect,
    policyState,
    savesCorrectedSelection,
    selectedCloudModel,
    selectedCloudProvider,
  ]);

  useEffect(() => {
    loadLocalModelsRef.current = loadLocalModels;
  }, [loadLocalModels]);
  useEffect(() => {
    loadParakeetModelsRef.current = loadParakeetModels;
  }, [loadParakeetModels]);
  // Which tabs a restricted member gets depends on what is installed in every
  // family, not only the one on screen.
  const [familyInventoryLoaded, setFamilyInventoryLoaded] = useState(false);
  useEffect(() => {
    if (!effectiveLocal || !policyRestricted || !visible) return;
    let cancelled = false;
    hasLoadedRef.current = true;
    hasLoadedParakeetRef.current = true;
    void Promise.all([loadLocalModelsRef.current?.(), loadParakeetModelsRef.current?.()]).then(
      () => {
        if (!cancelled) setFamilyInventoryLoaded(true);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [effectiveLocal, policyRestricted, visible]);

  // Tabs are browse state, so moving off a filtered one saves nothing.
  const fallbackLocalTab =
    policyRestricted &&
    familyInventoryLoaded &&
    !localProviderTabs.some((provider) => provider.id === internalLocalProvider)
      ? localProviderTabs.find((provider) => !("disabled" in provider && provider.disabled))?.id
      : undefined;
  useEffect(() => {
    if (fallbackLocalTab) setInternalLocalProvider(fallbackLocalTab);
  }, [fallbackLocalTab]);

  useEffect(() => {
    hasLoadedRef.current = false;
    hasLoadedParakeetRef.current = false;
  }, [registryVersion, selectedLocalProvider, transcriptionContext]);

  useEffect(() => {
    if (!effectiveLocal || !visible) return;

    if (internalLocalProvider === "whisper" && !hasLoadedRef.current) {
      hasLoadedRef.current = true;
      loadLocalModelsRef.current?.();
    } else if (usesParakeetManager(internalLocalProvider) && !hasLoadedParakeetRef.current) {
      hasLoadedParakeetRef.current = true;
      loadParakeetModelsRef.current?.();
    }
  }, [
    effectiveLocal,
    visible,
    internalLocalProvider,
    registryVersion,
    selectedLocalProvider,
    transcriptionContext,
  ]);

  useEffect(() => {
    if (effectiveLocal) return;

    hasLoadedRef.current = false;
    hasLoadedParakeetRef.current = false;
  }, [effectiveLocal]);

  const visibleRef = useRef(visible);
  const effectiveLocalRef = useRef(effectiveLocal);
  const internalLocalProviderRef = useRef(internalLocalProvider);
  useEffect(() => {
    visibleRef.current = visible;
    effectiveLocalRef.current = effectiveLocal;
    internalLocalProviderRef.current = internalLocalProvider;
  }, [visible, effectiveLocal, internalLocalProvider]);

  useEffect(() => {
    const refresh = (event: Event) => {
      const change = (event as CustomEvent<LocalModelsChange>).detail;
      // Each download hook already refreshes its family when the transfer settles.
      if (change?.action === "download") return;
      const shouldLoadWhisper = !change || change.modelType === "whisper";
      const shouldLoadParakeet = !change || change.modelType === "parakeet";
      if (visibleRef.current && effectiveLocalRef.current) {
        if (shouldLoadWhisper) {
          if (internalLocalProviderRef.current === "whisper") {
            void loadLocalModels();
          } else {
            hasLoadedRef.current = false;
          }
        }
        if (shouldLoadParakeet) {
          if (usesParakeetManager(internalLocalProviderRef.current)) {
            void loadParakeetModels();
          } else {
            hasLoadedParakeetRef.current = false;
          }
        }
      } else {
        if (shouldLoadWhisper) hasLoadedRef.current = false;
        if (shouldLoadParakeet) hasLoadedParakeetRef.current = false;
      }
    };
    window.addEventListener("openwhispr-models-cleared", refresh);
    window.addEventListener(LOCAL_MODELS_CHANGED_EVENT, refresh);
    return () => {
      window.removeEventListener("openwhispr-models-cleared", refresh);
      window.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, refresh);
    };
  }, [loadLocalModels, loadParakeetModels]);

  const readGpuStatus = useCallback(async () => {
    const request = ++gpuRequests.current.pack;
    try {
      const [cuda, vulkan] = await Promise.all([
        window.electronAPI?.getCudaWhisperStatus?.(),
        window.electronAPI?.getVulkanWhisperStatus?.(),
      ]);
      if (request !== gpuRequests.current.pack) return;
      // No pack to show or offer hides the card. A re-read can land here after
      // another card removed the pack this one shows, so reset, never keep it.
      const backend = pickWhisperGpuBackend(cuda, vulkan);
      const status = backend === "cuda" ? cuda : backend === "vulkan" ? vulkan : null;
      setGpuBackend(backend);
      setGpuDownloaded(!!status?.downloaded);
      setGpuFailed(!!status?.gpuFailed);
      setGpuFailReason(status?.gpuFailReason ?? null);
      setGpuNeedsUpdate(!!status?.needsUpdate);
      // A failed attempt's error must not outlive the state it was about
      setGpuDownloadError(null);
      // Clear a stale remove-failure notice if another tab re-enabled this pack
      setGpuRemoveFailure((prev) =>
        prev &&
        backend &&
        (backend === "cuda" ? "CUDA" : "Vulkan") === prev.backend &&
        (status?.downloaded || status?.downloading)
          ? null
          : prev
      );
      // A download is still running that no pending call here may report the
      // end of: one started before Settings was opened, or on another card
      if (status?.downloading) {
        setGpuDownloading(true);
        setGpuResumedDownload(true);
      }
    } catch {}
  }, []);

  useEffect(() => {
    if (!effectiveLocal || internalLocalProvider !== "whisper") return;
    if (getCachedPlatform() === "darwin") return;
    const owner = gpuRequests.current;
    readGpuStatus();
    // Retry on the fallback pop-up, or Remove on another card, changes the
    // packs or the saved failure while this card stays mounted (#1736)
    const dispose = window.electronAPI?.onWhisperGpuStatusChanged?.(readGpuStatus);
    return () => {
      owner.pack++;
      dispose?.();
    };
  }, [effectiveLocal, internalLocalProvider, readGpuStatus]);

  useEffect(() => {
    if (!gpuDownloading || !gpuBackend) return;
    const subscribe =
      gpuBackend === "cuda"
        ? window.electronAPI?.onCudaDownloadProgress
        : window.electronAPI?.onVulkanWhisperDownloadProgress;
    return subscribe?.((data) => setGpuProgress(data));
  }, [gpuDownloading, gpuBackend]);

  useEffect(() => {
    if (!gpuResumedDownload || !gpuBackend) return;
    let cancelled = false;
    const id = setInterval(async () => {
      const request = ++gpuRequests.current.pack;
      try {
        const status =
          gpuBackend === "cuda"
            ? await window.electronAPI?.getCudaWhisperStatus?.()
            : await window.electronAPI?.getVulkanWhisperStatus?.();
        if (cancelled || request !== gpuRequests.current.pack || !status || status.downloading)
          return;
        setGpuResumedDownload(false);
        setGpuDownloading(false);
        setGpuDownloaded(status.downloaded);
        setGpuFailed(!!status.gpuFailed);
        setGpuFailReason(status.gpuFailReason ?? null);
        setGpuNeedsUpdate(!!status.needsUpdate);
        if (status.downloaded) {
          setGpuRemoveFailure((prev) =>
            prev && prev.backend === (gpuBackend === "cuda" ? "CUDA" : "Vulkan") ? null : prev
          );
        }
      } catch {}
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [gpuResumedDownload, gpuBackend]);

  // Live server state: "GPU acceleration active" reflects what the server is
  // actually running on, not just that a pack is on disk (a crashed GPU server
  // silently falls back to CPU). Faster poll while an activation is in flight.
  // Polls again at once when a re-read switches the card to another pack.
  useEffect(() => {
    if (
      !effectiveLocal ||
      internalLocalProvider !== "whisper" ||
      !gpuDownloaded ||
      (!visible && !gpuActivating) ||
      gpuDownloading
    )
      return;
    let cancelled = false;
    const poll = () => {
      const request = ++gpuRequests.current.status;
      window.electronAPI
        ?.whisperServerStatus?.()
        .then((status) => {
          if (cancelled || request !== gpuRequests.current.status) return;
          setGpuActive(!!status?.gpuAccelerated);
          if (status?.gpuAccelerated) setGpuActivating(false);
        })
        .catch(() => {});
    };
    poll();
    const id = setInterval(poll, gpuActivating ? 1000 : 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [
    effectiveLocal,
    internalLocalProvider,
    gpuDownloaded,
    gpuActivating,
    visible,
    gpuDownloading,
    gpuBackend,
  ]);

  // Safety valve: a Vulkan cold start can take up to ~2 minutes (see #698);
  // past that the live status or a fallback notification settles the state.
  useEffect(() => {
    if (!gpuActivating) return;
    const timeout = setTimeout(() => setGpuActivating(false), 150_000);
    return () => clearTimeout(timeout);
  }, [gpuActivating]);

  // Main falls back to CPU (and remembers it) when a GPU server crashes. It
  // saves the failure before it notifies, so the re-read shows the pack main
  // now reports in use, exactly as reopening Settings would (#1736).
  useEffect(() => {
    const owner = gpuRequests.current;
    const onFallback = () => {
      gpuRequests.current.status++;
      gpuRequests.current.pack++;
      gpuRequests.current.fallback++;
      setGpuFailed(true);
      // Never show the previous failure's reason while the new one loads
      setGpuFailReason(null);
      setGpuActivating(false);
      setGpuActive(false);
      readGpuStatus();
    };
    const disposeCuda = window.electronAPI?.onCudaFallbackNotification?.(onFallback);
    const disposeVulkan = window.electronAPI?.onGpuFallbackNotification?.(onFallback);
    return () => {
      owner.action++;
      owner.pack++;
      disposeCuda?.();
      disposeVulkan?.();
    };
  }, [readGpuStatus]);

  const handleGpuDownload = async () => {
    if (gpuDeletingRef.current) return;
    const action = ++gpuRequests.current.action;
    const fallback = gpuRequests.current.fallback;
    gpuRequests.current.status++;
    gpuRequests.current.pack++;
    setGpuDownloading(true);
    setGpuResumedDownload(false);
    setGpuDownloadError(null);
    setGpuRemoveFailure(null);
    gpuDownloadCancelledRef.current = false;
    try {
      const result =
        gpuBackend === "cuda"
          ? await window.electronAPI?.downloadCudaWhisperBinary?.()
          : await window.electronAPI?.downloadVulkanWhisperBinary?.();
      if (action !== gpuRequests.current.action) return;
      gpuRequests.current.status++;
      gpuRequests.current.pack++;
      if (result?.success) {
        setGpuDownloaded(true);
        setGpuNeedsUpdate(false);
        if (fallback === gpuRequests.current.fallback) {
          setGpuFailed(false);
          // Main reloads only when a server is loaded; otherwise the pack is ready.
          setGpuActivating(!!result.willRestart);
        }
      } else if (result && !gpuDownloadCancelledRef.current) {
        setGpuDownloadError(result.error ?? "");
      }
    } finally {
      if (action === gpuRequests.current.action) setGpuDownloading(false);
    }
  };

  const handleGpuRetry = async () => {
    if (gpuDeletingRef.current) return;
    const action = ++gpuRequests.current.action;
    const fallback = gpuRequests.current.fallback;
    gpuRequests.current.status++;
    gpuRequests.current.pack++;
    setGpuFailed(false);
    setGpuRemoveFailure(null);
    const result = await window.electronAPI?.whisperGpuRetry?.();
    if (action !== gpuRequests.current.action || fallback !== gpuRequests.current.fallback) return;
    gpuRequests.current.status++;
    setGpuActivating(!!result?.willRestart);
  };

  const handleGpuDelete = async () => {
    if (gpuDeletingRef.current) return;
    gpuDeletingRef.current = true;
    const action = ++gpuRequests.current.action;
    gpuRequests.current.status++;
    const packRequest = ++gpuRequests.current.pack;
    setGpuDeleting(true);
    setGpuRemoveFailure(null);
    // Main stops the old server before removing its pack.
    setGpuActivating(false);
    setGpuActive(false);
    const removedBackendName = gpuBackendName;
    try {
      const result =
        gpuBackend === "cuda"
          ? await window.electronAPI?.deleteCudaWhisperBinary?.()
          : await window.electronAPI?.deleteVulkanWhisperBinary?.();
      if (action !== gpuRequests.current.action) return;
      const lockedPath = result?.error && result?.path ? result.path : null;
      if (lockedPath) {
        setGpuRemoveFailure({ backend: removedBackendName, path: lockedPath });
      }
      if (result?.success || lockedPath) {
        // Main broadcasts the pack change before replying; if that re-read
        // already ran (and may have selected another installed pack), keep it.
        if (gpuRequests.current.pack === packRequest) {
          setGpuDownloaded(false);
          setGpuFailed(false);
          setGpuFailReason(null);
          setGpuNeedsUpdate(false);
          setGpuDownloadError(null);
          setGpuActivating(false);
          setGpuActive(false);
        }
      }
    } catch (error) {
      logger.error("Failed to remove GPU pack", error);
    } finally {
      gpuDeletingRef.current = false;
      if (action === gpuRequests.current.action) setGpuDeleting(false);
    }
  };

  const handleGpuCancel = async () => {
    const action = gpuRequests.current.action;
    gpuRequests.current.pack++;
    gpuDownloadCancelledRef.current = true;
    setGpuResumedDownload(false);
    if (gpuBackend === "cuda") await window.electronAPI?.cancelCudaWhisperDownload?.();
    else await window.electronAPI?.cancelVulkanWhisperDownload?.();
    if (action === gpuRequests.current.action) setGpuDownloading(false);
  };

  const {
    downloads: whisperDownloads,
    downloadModel,
    confirmDeleteModel,
    isDownloadingModel,
    cancelDownload,
    isCancellingModel,
  } = useModelDownload({
    modelType: "whisper",
    onDownloadComplete: loadLocalModels,
  });

  const {
    downloads: parakeetDownloads,
    downloadModel: downloadParakeetModel,
    confirmDeleteModel: confirmDeleteParakeetModel,
    isDownloadingModel: isDownloadingParakeetModel,
    cancelDownload: cancelParakeetDownload,
    isCancellingModel: isCancellingParakeetModel,
  } = useModelDownload({
    modelType: "parakeet",
    onDownloadComplete: loadParakeetModels,
  });

  const handleModeChange = useCallback(
    (isLocal: boolean) => {
      onModeChange(isLocal);
    },
    [onModeChange]
  );

  const handleCloudProviderChange = useCallback(
    (providerId: string) => {
      if (!providerAllowed(providerId)) return;
      setBrowsedCloudProvider(providerId);
    },
    [providerAllowed]
  );

  const handleLocalProviderChange = useCallback(
    (providerId: string) => {
      const tab = localProviderTabs.find((candidate) => candidate.id === providerId);
      if (tab?.disabled) return;
      setInternalLocalProvider(providerId);
    },
    [localProviderTabs]
  );

  const handleCloudModelSelect = useCallback(
    (modelId: string) => {
      if (
        displayedCloudProvider !== "custom" &&
        !isByokTranscriptionModelAllowed(displayedCloudProvider, modelId)
      )
        return;
      if (displayedCloudProvider !== selectedCloudProvider) {
        switchCloudTranscriptionProvider(transcriptionContext, displayedCloudProvider);
      }
      onCloudModelSelect(modelId);
      setBrowsedCloudProvider(null);
    },
    [
      displayedCloudProvider,
      onCloudModelSelect,
      selectedCloudProvider,
      switchCloudTranscriptionProvider,
      transcriptionContext,
    ]
  );

  const handleWhisperModelSelect = useCallback(
    (modelId: string) => {
      if (!isLocalModelAllowedByPolicy(usePolicyStore.getState(), "transcription", modelId)) return;
      setInternalLocalProvider("whisper");
      onLocalProviderSelect?.("whisper");
      onLocalModelSelect(modelId, "whisper");
    },
    [onLocalModelSelect, onLocalProviderSelect]
  );

  const handleParakeetModelSelect = useCallback(
    (modelId: string) => {
      if (
        parakeetCapability?.supported === false ||
        !isLocalModelAllowedByPolicy(usePolicyStore.getState(), "transcription", modelId)
      )
        return;
      const organization = getASRModelOrganization(modelId);
      // The engine, not the publisher, decides the route: a streaming model published by
      // Cohere still runs on the NVIDIA/sherpa streaming path.
      const modelType = getRegistryData().parakeetModels[modelId]?.modelType;
      const provider =
        modelType === "cohere-transcribe" || modelType === "cohere-transcribe-v2"
          ? "cohere"
          : "nvidia";
      setInternalLocalProvider(organization);
      onLocalProviderSelect?.(provider);
      onLocalModelSelect(modelId, provider);
    },
    [onLocalModelSelect, onLocalProviderSelect, parakeetCapability]
  );

  const handleBaseUrlBlur = useCallback(() => {
    if (!setCloudTranscriptionBaseUrl || displayedCloudProvider !== "custom") return;

    const trimmed = (cloudTranscriptionBaseUrl || "").trim();
    if (!trimmed) return;

    const normalized = normalizeBaseUrl(withHttpsScheme(trimmed));

    if (normalized && normalized !== cloudTranscriptionBaseUrl) {
      setCloudTranscriptionBaseUrl(normalized);
    }
    if (normalized) {
      for (const provider of cloudProviders) {
        // Custom endpoints on OpenRouter predate its tab and keep their own key
        // slot, model id and WAV re-encode, so they are never moved onto it.
        if (provider.id === "openrouter") continue;
        const providerNormalized = normalizeBaseUrl(provider.baseUrl);
        if (normalized === providerNormalized) {
          switchCloudTranscriptionProvider(transcriptionContext, provider.id);
          setBrowsedCloudProvider(null);
          break;
        }
      }
    }
  }, [
    cloudTranscriptionBaseUrl,
    displayedCloudProvider,
    setCloudTranscriptionBaseUrl,
    switchCloudTranscriptionProvider,
    transcriptionContext,
    cloudProviders,
  ]);

  const handleDelete = useCallback(
    (modelType: "whisper" | "parakeet", modelId: string) =>
      modelType === "whisper"
        ? confirmDeleteModel(modelId, showConfirmDialog)
        : confirmDeleteParakeetModel(modelId, showConfirmDialog),
    [showConfirmDialog, confirmDeleteModel, confirmDeleteParakeetModel]
  );

  const currentCloudProvider = useMemo<TranscriptionProviderData | undefined>(
    () => cloudProviders.find((p) => p.id === displayedCloudProvider),
    [cloudProviders, displayedCloudProvider]
  );

  const providerCredentials =
    PROVIDER_CREDENTIALS[displayedCloudProvider] ?? PROVIDER_CREDENTIALS.openai;
  const keyDraft = useCredentialDraft();
  const credentialValues: Record<ProviderCredentialField["key"], string> = {
    openaiApiKey: keyDraft.value("openaiApiKey", openaiApiKey),
    groqApiKey: keyDraft.value("groqApiKey", groqApiKey),
    xaiApiKey: keyDraft.value("xaiApiKey", xaiApiKey),
    mistralApiKey: keyDraft.value("mistralApiKey", mistralApiKey),
    sarvamApiKey: keyDraft.value("sarvamApiKey", sarvamApiKey),
    geminiApiKey: keyDraft.value("geminiApiKey", geminiApiKey),
    cortiClientId: keyDraft.value("cortiClientId", cortiClientId),
    cortiClientSecret: keyDraft.value("cortiClientSecret", cortiClientSecret),
    cortiEnvironment,
    cortiTenant: keyDraft.value("cortiTenant", cortiTenant),
    tinfoilApiKey: keyDraft.value("tinfoilApiKey", tinfoilApiKey),
    deepgramApiKey: keyDraft.value("deepgramApiKey", deepgramApiKey),
    assemblyaiApiKey: keyDraft.value("assemblyaiApiKey", assemblyaiApiKey),
    elevenlabsApiKey: keyDraft.value("elevenlabsApiKey", elevenlabsApiKey),
    cohereApiKey: keyDraft.value("cohereApiKey", cohereApiKey),
    openrouterApiKey: keyDraft.value("openrouterApiKey", openrouterApiKey),
    zoomScribeApiKey: keyDraft.value("zoomScribeApiKey", zoomScribeApiKey),
  };
  const customKey = keyDraft.value("customTranscriptionApiKey", customTranscriptionApiKey);
  const credentialSetters: Record<ProviderCredentialField["key"], (value: string) => void> = {
    openaiApiKey: setOpenaiApiKey,
    groqApiKey: setGroqApiKey,
    xaiApiKey: setXaiApiKey,
    mistralApiKey: setMistralApiKey,
    sarvamApiKey: setSarvamApiKey,
    geminiApiKey: setGeminiApiKey,
    cortiClientId: setCortiClientId,
    cortiClientSecret: setCortiClientSecret,
    cortiEnvironment: setCortiEnvironment,
    cortiTenant: setCortiTenant,
    tinfoilApiKey: setTinfoilApiKey,
    deepgramApiKey: setDeepgramApiKey,
    assemblyaiApiKey: setAssemblyaiApiKey,
    elevenlabsApiKey: setElevenlabsApiKey,
    cohereApiKey: setCohereApiKey,
    openrouterApiKey: setOpenrouterApiKey,
    zoomScribeApiKey: setZoomScribeApiKey,
  };

  const endpointHold = useFocusHold();
  const editing = useFocusHold();
  const browsedHint =
    browsedCloudProvider && displayedCloudProvider !== providerInUse
      ? browsedTabHint(t, displayedCloudProvider, providerInUse)
      : undefined;
  const isCustom = displayedCloudProvider === "custom";
  const isCorti = displayedCloudProvider === "corti";
  const providerKey = credentialValues[providerCredentials.fields[0].key];
  // `typed` is what is typed into this provider's fields (a speech server's address and
  // model name included); `context` is what is chosen instead.
  const connection: {
    config: ProviderConnectionConfig;
    ready: boolean;
    typed: string;
    context: unknown[];
  } = isCustom
    ? {
        config: {
          scope: "transcription",
          provider: "custom",
          baseUrl: cloudTranscriptionBaseUrl,
          apiKey: customKey,
          model: panelModel,
        },
        // The check speaks only OpenAI's API; Azure gets its own URL and `api-key` header.
        ready:
          Boolean(cloudTranscriptionBaseUrl.trim() && panelModel.trim()) &&
          !isAzureOpenAIEndpoint(cloudTranscriptionBaseUrl),
        typed: `${cloudTranscriptionBaseUrl}\n${customKey}\n${panelModel}`,
        context: [],
      }
    : isCorti
      ? {
          config: {
            scope: "transcription",
            provider: "corti",
            clientId: credentialValues.cortiClientId,
            clientSecret: credentialValues.cortiClientSecret,
            environment: cortiEnvironment,
            tenant: credentialValues.cortiTenant,
          },
          ready: Boolean(
            credentialValues.cortiClientId.trim() && credentialValues.cortiClientSecret.trim()
          ),
          typed: `${credentialValues.cortiClientId}\n${credentialValues.cortiClientSecret}`,
          context: [cortiEnvironment, credentialValues.cortiTenant],
        }
      : {
          config: {
            scope: "transcription",
            provider: displayedCloudProvider,
            apiKey: providerKey,
            model: panelModel,
          },
          ready: Boolean(providerKey.trim()),
          typed: providerKey,
          context: [panelModel],
        };
  const delayMs = useTypingPause({
    typed: connection.typed,
    context: JSON.stringify([
      displayedCloudProvider,
      visible,
      effectiveLocal,
      ...connection.context,
    ]),
    held: editing.held,
  });
  const check = useConnectionAutoCheck({
    config: connection.config,
    // A hidden panel is not ready to ask; a shown one asks again, and the main process answers
    // a check it remembers at once.
    ready:
      !effectiveLocal && providerAllowed(displayedCloudProvider) && connection.ready && visible,
    // A half-typed address may belong to someone else: nothing is sent while it is edited.
    hold: isCustom && endpointHold.held,
    delayMs,
  });
  // The field that completes the connection carries the status.
  const checkedCredential = isCorti ? "cortiClientSecret" : providerCredentials.fields[0].key;
  const refused = check.failure?.errorCode === "credentialsRejected";
  // The typed values the check carries, as one string so the effect sees each new set.
  const checkedFields = JSON.stringify(
    isCustom
      ? { customTranscriptionApiKey: customKey }
      : Object.fromEntries(
          providerCredentials.fields.map((field) => [field.key, credentialValues[field.key]])
        )
  );
  const followKeyDraft = keyDraft.follow;
  useEffect(() => {
    followKeyDraft({
      phase: check.phase,
      checked: JSON.parse(checkedFields),
      // Someone's own server may refuse a key for other reasons, so its refusal holds nothing back.
      refused: refused && !isCustom,
    });
  }, [check.phase, checkedFields, isCustom, refused, followKeyDraft]);
  const customFailureReason =
    !customKey.trim() && refused ? t("reasoning.custom.endpointUnauthorized") : undefined;

  const cloudModelOptions = useMemo(() => {
    if (!currentCloudProvider) return [];
    const providerIcon = getRemoteProviderIcon(displayedCloudProvider);
    const allowedModels = currentCloudProvider.models.filter((model) =>
      modelAllowed(displayedCloudProvider, model.id)
    );
    // Promote GPT-Live in the picker independently of Note Recording's fallback order.
    if (displayedCloudProvider === "openai") {
      allowedModels.sort(
        (a, b) =>
          Number(isOpenAiLiveTranscribeModel(b.id)) - Number(isOpenAiLiveTranscribeModel(a.id))
      );
    }
    const standardZoomModel =
      allowedModels.find(
        (model) => model.id === displayedCloudModel && isZoomScribeSingleLanguageModel(model.id)
      )?.id ??
      allowedModels.find((model) => model.id === "zoom-scribe-en")?.id ??
      allowedModels.find((model) => isZoomScribeSingleLanguageModel(model.id))?.id;
    return allowedModels
      .filter(
        (model) =>
          displayedCloudProvider !== "zoom" ||
          !isZoomScribeSingleLanguageModel(model.id) ||
          model.id === standardZoomModel
      )
      .map((m) => {
        // OpenRouter brokers other vendors' models, so the id's prefix
        // ("openai/…", "google/…") names the model better than OpenRouter's own
        // mark. Vendors we have no icon for keep it, rather than showing none.
        const slash = displayedCloudProvider === "openrouter" ? m.id.indexOf("/") : -1;
        const vendorIcon = slash > 0 ? getRemoteProviderIcon(m.id.slice(0, slash)) : null;
        const { icon, invertInDark } = vendorIcon?.icon ? vendorIcon : providerIcon;
        return {
          value: m.id,
          label: m.name,
          description: m.descriptionKey
            ? t(m.descriptionKey, { defaultValue: m.description })
            : m.description,
          icon,
          invertInDark,
          legacy: m.legacy,
        };
      });
  }, [currentCloudProvider, displayedCloudProvider, displayedCloudModel, modelAllowed, t]);

  const progressDisplay = useMemo(() => {
    if (!effectiveLocal) return null;

    const activeDownloads = [
      ...Object.values(whisperDownloads),
      ...Object.values(parakeetDownloads),
    ];
    if (activeDownloads.length === 0) return null;

    return (
      <div className="space-y-2">
        {activeDownloads.map((status) => {
          const modelInfo =
            status.modelType === "whisper"
              ? WHISPER_MODEL_INFO[status.modelId]
              : PARAKEET_MODEL_INFO[status.modelId];
          return (
            <DownloadProgressBar
              key={`${status.modelType}:${status.modelId}`}
              modelName={modelInfo?.name || status.modelId}
              progress={{
                percentage: status.progress,
                downloadedBytes: status.downloadedBytes,
                totalBytes: status.totalBytes,
              }}
              isInstalling={status.phase === "installing"}
              isVerifying={status.phase === "verifying"}
            />
          );
        })}
      </div>
    );
  }, [effectiveLocal, whisperDownloads, parakeetDownloads]);

  const getCompatibleLocalProviders = () => {
    const hasWhisperSupport =
      getUnsupportedSpeechLanguages(WHISPER_LANGUAGES, preferredLanguage, spokenLanguages)
        .length === 0 &&
      Object.entries(WHISPER_MODEL_INFO).some(
        ([id, info]) =>
          !info.legacy && isLocalModelAllowedByPolicy(policyState, "transcription", id)
      );

    return localProviderTabs
      .filter((tab) => {
        if (tab.id === internalLocalProvider || tab.disabled) return false;
        if (tab.id === "whisper") return hasWhisperSupport;
        if (parakeetCapability?.supported === false) return false;
        return Object.entries(PARAKEET_MODEL_INFO).some(([id, info]) => {
          if (getASRModelOrganization(id) !== tab.id || info.legacy) return false;
          if (!isLocalModelAllowedByPolicy(policyState, "transcription", id)) return false;
          if (info.modelType === "cohere-transcribe-v2") {
            if (parakeetCapability?.cohereOnnxSupported === false) return false;
          } else if (parakeetCapability?.runtimes?.[info.runtime ?? "offline"] === false) {
            return false;
          }
          const supported = getSherpaSupportedLanguages(info, preferredLanguage);
          return Boolean(
            supported &&
            getUnsupportedSpeechLanguages(new Set(supported), preferredLanguage, spokenLanguages)
              .length === 0
          );
        });
      })
      .sort((a, b) => {
        const aRank = COMPATIBLE_PROVIDER_PRIORITY.indexOf(a.id);
        const bRank = COMPATIBLE_PROVIDER_PRIORITY.indexOf(b.id);
        return (aRank === -1 ? Infinity : aRank) - (bRank === -1 ? Infinity : bRank);
      })
      .slice(0, MAX_COMPATIBLE_PROVIDER_SUGGESTIONS);
  };

  const renderLanguageUnsupportedBanner = (unsupportedCodes: string[]) => {
    const compatibleProviders = getCompatibleLocalProviders();
    const activeTabName =
      localProviderTabs.find((tab) => tab.id === internalLocalProvider)?.name ??
      internalLocalProvider;
    const languages = formatLanguageList(unsupportedCodes, uiLanguage);

    return (
      <div
        role="status"
        className="mb-1.5 flex flex-wrap items-center justify-between gap-2 rounded-md border border-amber-solid/40 bg-amber-solid/5 px-2.5 py-2"
      >
        <div className="flex items-start gap-2 min-w-0 text-xs font-medium text-amber">
          <CircleAlert size={14} className="mt-0.5 shrink-0 text-amber-solid" />
          <span>
            {compatibleProviders.length > 0
              ? t("transcription.providerLanguageUnsupported", {
                  provider: activeTabName,
                  languages,
                })
              : t("transcription.noLocalLanguageSupport", { languages })}
          </span>
        </div>
        {compatibleProviders.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            {compatibleProviders.map((provider) => (
              <button
                key={provider.id}
                type="button"
                onClick={() => handleLocalProviderChange(provider.id)}
                className="rounded border border-amber-solid/35 bg-surface-primary/80 px-2 py-0.5 text-xs font-medium text-primary hover:border-amber-solid/60 hover:bg-surface-primary transition-colors"
              >
                {t("transcription.tryProvider", { provider: provider.name })}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  };

  const renderLocalModels = () => {
    const modelsToRender: LocalModel[] =
      localModels.length === 0
        ? Object.entries(WHISPER_MODEL_INFO).map(([modelId, info]) => ({
            model: modelId,
            downloaded: false,
            success: false,
            size_mb: info.sizeMb,
          }))
        : localModels;

    const visibleModels = modelsToRender.filter((model) => {
      const info = WHISPER_MODEL_INFO[model.model];
      const present = hasModelFiles(model);
      return (
        (present || isLocalModelAllowedByPolicy(policyState, "transcription", model.model)) &&
        isListedModel(
          info ?? {},
          model.model === selectedLocalModel,
          present || isDownloadingModel(model.model)
        )
      );
    });

    const whisperUnsupported = getUnsupportedSpeechLanguages(
      WHISPER_LANGUAGES,
      preferredLanguage,
      spokenLanguages
    );
    const hasAvailableModel = visibleModels.some(
      (model) =>
        model.success !== false &&
        isLocalModelAllowedByPolicy(policyState, "transcription", model.model)
    );
    const allIncompatible = hasAvailableModel && whisperUnsupported.length > 0;

    return (
      <div className="space-y-0.5">
        {allIncompatible && renderLanguageUnsupportedBanner(whisperUnsupported)}
        {visibleModels.map((model) => {
          const modelId = model.model;
          const info = WHISPER_MODEL_INFO[modelId] ?? {
            name: modelId,
            description: t("transcription.fallback.whisperModelDescription"),
            size: t("common.unknown"),
            recommended: false,
            legacy: false,
          };

          return (
            <LocalModelCard
              key={modelId}
              modelId={modelId}
              name={info.name}
              description={info.description}
              size={info.size}
              actualSizeMb={model.size_mb}
              isSelected={
                modelId === selectedLocalModel &&
                isLocalModelAllowedByPolicy(policyState, "transcription", modelId)
              }
              policyBlocked={!isLocalModelAllowedByPolicy(policyState, "transcription", modelId)}
              policyRefusal={localModelRowRefusal(policyState, "transcription")}
              isDownloaded={model.downloaded ?? false}
              filesPresent={hasModelFiles(model)}
              unavailable={model.success === false}
              isDownloading={isDownloadingModel(modelId)}
              isCancelling={isCancellingModel(modelId)}
              isInstalling={whisperDownloads[modelId]?.phase === "installing"}
              recommended={info.recommended}
              legacy={info.legacy}
              provider="whisper"
              languageIncompatible={whisperUnsupported.length > 0}
              onSelect={() => handleWhisperModelSelect(modelId)}
              onDelete={() => handleDelete("whisper", modelId)}
              onDownload={() => {
                const lease = captureTranscriptionSelectionLease(transcriptionContext);
                void downloadModel(modelId, (downloadedId) => {
                  setLocalModels((prev) =>
                    prev.map((m) => (m.model === downloadedId ? { ...m, downloaded: true } : m))
                  );
                  if (lease.isCurrent()) {
                    handleWhisperModelSelect(downloadedId);
                  }
                }).finally(() => lease.release());
              }}
              onCancel={() => cancelDownload(modelId)}
              styles={styles}
            />
          );
        })}
      </div>
    );
  };

  // Organization tabs share the sherpa-onnx inventory and installation backend.
  const renderParakeetModels = () => {
    const modelsToRender: LocalModel[] = (
      parakeetModels.length === 0
        ? Object.entries(PARAKEET_MODEL_INFO).map(([modelId, info]) => ({
            model: modelId,
            downloaded: false,
            success: false,
            size_mb: info.sizeMb,
          }))
        : parakeetModels
    ).filter((model) => getASRModelOrganization(model.model) === internalLocalProvider);

    const rows = modelsToRender
      .filter((model) => {
        const info = PARAKEET_MODEL_INFO[model.model];
        const present = hasModelFiles(model);
        return (
          (present || isLocalModelAllowedByPolicy(policyState, "transcription", model.model)) &&
          isListedModel(
            info ?? {},
            model.model === selectedLocalModel,
            present || isDownloadingParakeetModel(model.model)
          )
        );
      })
      .map((model) => {
        const modelId = model.model;
        const info = PARAKEET_MODEL_INFO[modelId] ?? {
          name: modelId,
          description: t("transcription.fallback.parakeetModelDescription"),
          modelCardUrl: undefined,
          size: t("common.unknown"),
          language: "en",
          recommended: false,
          legacy: false,
        };
        const policyBlocked = !isLocalModelAllowedByPolicy(policyState, "transcription", modelId);
        const unavailable =
          model.success === false ||
          parakeetCapability?.supported === false ||
          (PARAKEET_MODEL_INFO[modelId]?.modelType === "cohere-transcribe-v2" &&
            parakeetCapability?.cohereOnnxSupported === false);
        const supportedLanguages = getSherpaSupportedLanguages(
          PARAKEET_MODEL_INFO[modelId],
          preferredLanguage
        );
        const unsupported = supportedLanguages
          ? getUnsupportedSpeechLanguages(
              new Set(supportedLanguages),
              preferredLanguage,
              spokenLanguages
            )
          : [];
        return { model, modelId, info, policyBlocked, unavailable, unsupported };
      });

    const availableRows = rows.filter((row) => !row.policyBlocked && !row.unavailable);
    const unsupportedKey = (codes: readonly string[]) =>
      [...new Set(codes.map((code) => code.toLowerCase()))].sort().join(",");
    const firstUnsupported = availableRows[0]?.unsupported ?? [];
    const firstUnsupportedKey = unsupportedKey(firstUnsupported);
    const useTabBanner =
      availableRows.length > 0 &&
      firstUnsupported.length > 0 &&
      availableRows.every((row) => unsupportedKey(row.unsupported) === firstUnsupportedKey);

    return (
      <div className="space-y-0.5">
        {useTabBanner && renderLanguageUnsupportedBanner(firstUnsupported)}
        {rows.map(({ model, modelId, info, policyBlocked, unavailable, unsupported }) => (
          <LocalModelCard
            key={modelId}
            modelId={modelId}
            name={info.name}
            description={info.description}
            size={info.size}
            actualSizeMb={model.size_mb}
            isSelected={modelId === selectedLocalModel && !policyBlocked}
            policyBlocked={policyBlocked}
            policyRefusal={localModelRowRefusal(policyState, "transcription")}
            unavailable={unavailable}
            isDownloaded={model.downloaded ?? false}
            filesPresent={hasModelFiles(model)}
            isDownloading={isDownloadingParakeetModel(modelId)}
            isCancelling={isCancellingParakeetModel(modelId)}
            isInstalling={parakeetDownloads[modelId]?.phase === "installing"}
            recommended={info.recommended}
            legacy={info.legacy}
            provider={getASRModelOrganization(modelId)}
            languageIncompatible={unsupported.length > 0}
            languageLabel={
              !useTabBanner && unsupported.length > 0
                ? t("transcription.languageUnsupported", {
                    languages: formatLanguageList(unsupported, uiLanguage),
                  })
                : undefined
            }
            modelCardUrl={info.modelCardUrl}
            onSelect={() => handleParakeetModelSelect(modelId)}
            onDelete={() => handleDelete("parakeet", modelId)}
            onDownload={() => {
              const lease = captureTranscriptionSelectionLease(transcriptionContext);
              void downloadParakeetModel(modelId, (downloadedId) => {
                setParakeetModels((prev) =>
                  prev.map((m) => (m.model === downloadedId ? { ...m, downloaded: true } : m))
                );
                if (lease.isCurrent()) {
                  handleParakeetModelSelect(downloadedId);
                }
              }).finally(() => lease.release());
            }}
            onCancel={() => cancelParakeetDownload(modelId)}
            styles={styles}
          />
        ))}
      </div>
    );
  };

  return (
    <div className={`space-y-2 ${className}`}>
      <ConnectionCheckAnnouncer announcement={check.announcement} />
      {!mode && <ModeToggle useLocalWhisper={effectiveLocal} onModeChange={handleModeChange} />}

      {!effectiveLocal ? (
        <>
          {cloudProviderTabs.length > 0 && (
            <ProviderTabs
              providers={cloudProviderTabs}
              selectedId={displayedCloudProvider}
              onSelect={handleCloudProviderChange}
              colorScheme="purple"
              wrap
            />
          )}

          {unavailableProvider && (
            <p role="status" className="text-xs text-secondary">
              {t("transcription.providerUnavailable", { provider: unavailableProvider })}
            </p>
          )}

          {providerAllowed(displayedCloudProvider) && (
            <div className="space-y-2">
              {displayedCloudProvider === "custom" ? (
                <div className="space-y-2" onFocus={editing.onFocus} onBlur={editing.onBlur}>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-primary">
                      {t("transcription.endpointUrl")}
                    </label>
                    <ProviderCheckField
                      aria-label={t("transcription.endpointUrl")}
                      value={cloudTranscriptionBaseUrl}
                      onChange={(e) => setCloudTranscriptionBaseUrl?.(e.target.value)}
                      onFocus={endpointHold.onFocus}
                      onBlur={(event) => {
                        endpointHold.onBlur(event);
                        handleBaseUrlBlur();
                      }}
                      placeholder="https://your-api.example.com/v1"
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-primary">
                      {t("transcription.apiKeyOptional")}
                    </label>
                    <ProviderCheckField
                      aria-label={t("transcription.apiKeyOptional")}
                      type="password"
                      value={customKey}
                      onChange={(e) =>
                        keyDraft.change(
                          "customTranscriptionApiKey",
                          e.target.value.trim(),
                          setCustomTranscriptionApiKey
                        )
                      }
                      onBlur={keyDraft.save}
                      placeholder={t("apiKeyInput.placeholder")}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <label className="block text-xs font-medium text-primary">
                      {t("common.model")}
                    </label>
                    <ProviderCheckField
                      aria-label={t("common.model")}
                      check={check}
                      invalidOn="modelNotFound"
                      failureReason={customFailureReason}
                      value={panelModel}
                      onChange={(e) => handleCloudModelSelect(e.target.value)}
                      placeholder="whisper-1"
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </div>

                  {/azure\.com/i.test(cloudTranscriptionBaseUrl || "") && (
                    <p className="text-xs text-secondary">{t("transcription.azureHint")}</p>
                  )}

                  <ConvertToWavRow
                    checked={customTranscriptionConvertToWav}
                    onChange={setCustomTranscriptionConvertToWav}
                  />

                  {transcriptionContext === "upload" && (
                    <UploadChunkingRow
                      enabled={uploadCustomTranscriptionChunkingEnabled}
                      onEnabledChange={setUploadCustomTranscriptionChunkingEnabled}
                      seconds={uploadCustomTranscriptionChunkSeconds}
                      onSecondsChange={setUploadCustomTranscriptionChunkSeconds}
                    />
                  )}
                </div>
              ) : (
                <div className="space-y-2">
                  {providerCredentials.fields.map((field, index) => {
                    const label = field.labelKey ? t(field.labelKey) : t("common.apiKey");
                    return (
                      <div key={field.key} className="space-y-1.5">
                        <div className="flex items-center justify-between">
                          <label className="text-xs font-medium text-primary">{label}</label>
                          {index === 0 && (
                            <GetApiKeyLink
                              url={providerCredentials.consoleUrl}
                              labelKey="transcription.getKey"
                              className="text-xs text-brand/80 hover:text-brand transition-colors cursor-pointer"
                            />
                          )}
                        </div>
                        {field.input === "select" ? (
                          <Select
                            value={credentialValues[field.key]}
                            onValueChange={credentialSetters[field.key]}
                          >
                            <SelectTrigger className="h-8 text-sm">
                              <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                              {field.options?.map((option) => (
                                <SelectItem key={option.value} value={option.value}>
                                  {option.label}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        ) : (
                          <ProviderCheckField
                            aria-label={label}
                            check={field.key === checkedCredential ? check : undefined}
                            invalidOn="credentialsRejected"
                            type={field.input === "secret" ? "password" : "text"}
                            value={credentialValues[field.key]}
                            onChange={(e) =>
                              keyDraft.change(
                                field.key,
                                e.target.value.trim(),
                                credentialSetters[field.key]
                              )
                            }
                            onFocus={editing.onFocus}
                            onBlur={(event) => {
                              editing.onBlur(event);
                              keyDraft.save();
                            }}
                            placeholder={
                              field.input === "secret"
                                ? t("apiKeyInput.placeholder")
                                : field.placeholder
                            }
                            autoComplete="off"
                            spellCheck={false}
                          />
                        )}
                      </div>
                    );
                  })}

                  {displayedCloudProvider === "sarvam" && (
                    <div className="space-y-1.5">
                      <label className="text-xs font-medium text-primary" htmlFor={sarvamModeId}>
                        {t("transcription.sarvam.outputMode")}
                      </label>
                      <Select
                        value={sarvamMode}
                        onValueChange={(mode) => setSarvamMode(mode, transcriptionContext)}
                      >
                        <SelectTrigger className="h-8 text-sm" id={sarvamModeId}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {SARVAM_MODES.map((mode) => (
                            <SelectItem key={mode} value={mode}>
                              {t(`transcription.sarvam.${mode}`)}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    </div>
                  )}

                  {displayedCloudProvider === "gemini" &&
                    transcriptionContext === "dictation" &&
                    geminiSmartAllowed && (
                      <div className="space-y-1.5">
                        <label className="text-xs font-medium text-primary" htmlFor={geminiModeId}>
                          {t("transcription.gemini.mode")}
                        </label>
                        <Select
                          value={geminiTranscriptionMode}
                          onValueChange={setGeminiTranscriptionMode}
                        >
                          <SelectTrigger className="h-8 text-sm" id={geminiModeId}>
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {GEMINI_TRANSCRIPTION_MODES.map((mode) => (
                              <SelectItem key={mode} value={mode}>
                                {t(`transcription.gemini.${mode}`)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {geminiTranscriptionMode === "smart" && (
                          <p className="text-xs text-secondary/70">
                            {t("transcription.gemini.smartDescription")}
                          </p>
                        )}
                      </div>
                    )}

                  <div className="space-y-1.5">
                    <label className="text-xs font-medium text-primary">{t("common.model")}</label>
                    <ModelCardList
                      models={cloudModelOptions}
                      selectedModel={panelModel}
                      onModelSelect={handleCloudModelSelect}
                      colorScheme="purple"
                      truncateDescription={displayedCloudProvider === "zoom"}
                      renderModelAccessory={(model) =>
                        displayedCloudProvider === "zoom" &&
                        isZoomScribeSingleLanguageModel(model.value) ? (
                          <ZoomScribeLanguageSelect
                            value={model.value}
                            onValueChange={handleCloudModelSelect}
                            isModelAllowed={(id) => modelAllowed("zoom", id)}
                            disabled={model.policyBlocked || model.legacy}
                          />
                        ) : null
                      }
                    />
                    {displayedCloudProvider === "zoom" &&
                      displayedCloudModel === "zoom-scribe-en-pro" && (
                        <p className="text-xs text-secondary/70">
                          {t("transcription.zoom.premiumNote")}
                        </p>
                      )}
                    {displayedCloudProvider === "tinfoil" && (
                      <p className="text-xs text-secondary/70">
                        {t("transcription.tinfoil.transportNote")}{" "}
                        <a
                          href={TINFOIL_AUDIO_DOCS_URL}
                          onClick={createExternalLinkHandler(TINFOIL_AUDIO_DOCS_URL)}
                          className="text-brand/80 hover:text-brand transition-colors"
                        >
                          {t("transcription.tinfoil.docsLink")}
                        </a>
                      </p>
                    )}
                    {displayedCloudProvider === "elevenlabs" &&
                      transcriptionContext !== "upload" && (
                        <p className="text-xs text-secondary/70">
                          {t("transcription.elevenlabs.keytermsNote")}
                        </p>
                      )}
                  </div>
                </div>
              )}
              {transcriptionContext === "dictation" &&
                assemblyAiCleanup &&
                displayedCloudProvider === "assemblyai" && (
                  <p className="text-xs text-secondary">
                    {t(
                      cleanupEnabled
                        ? "settingsPage.aiModels.assemblyAiCleanup.pickerOn"
                        : "settingsPage.aiModels.assemblyAiCleanup.pickerOff"
                    )}
                  </p>
                )}
              {browsedHint && <p className="text-xs text-secondary">{browsedHint}</p>}
            </div>
          )}
        </>
      ) : (
        <>
          <ProviderTabs
            providers={localProviderTabs}
            selectedId={internalLocalProvider}
            onSelect={handleLocalProviderChange}
            colorScheme="purple"
          />

          <LocalModelPolicyNotice
            scope="transcription"
            hasSupportedModel={[
              ...Object.keys(WHISPER_MODEL_INFO),
              ...(parakeetCapability?.supported === false ? [] : Object.keys(PARAKEET_MODEL_INFO)),
            ].some((id) => isLocalModelAllowedByPolicy(policyState, "transcription", id))}
          />
          {progressDisplay}

          {gpuDownloading && internalLocalProvider === "whisper" && (
            <div>
              <DownloadProgressBar modelName="GPU acceleration" progress={gpuProgress} />
              <div className="px-2.5 pb-1 flex justify-end">
                <button
                  onClick={handleGpuCancel}
                  className="text-xs text-secondary hover:text-primary transition-colors"
                >
                  {t("gpu.cancel")}
                </button>
              </div>
            </div>
          )}

          {internalLocalProvider === "whisper" &&
            !gpuDismissed &&
            !gpuDownloading &&
            gpuBackend && (
              <div
                className={`rounded-md border p-2.5 ${
                  (gpuDownloaded ? gpuFailed : gpuNeedsUpdate)
                    ? "border-amber-solid/40 bg-amber-solid/5"
                    : "border-default bg-surface-secondary"
                }`}
              >
                {gpuDownloaded ? (
                  gpuFailed ? (
                    <GpuWarningRow
                      title={t("gpu.activationFailed")}
                      description={t("gpu.activationFailedDescription")}
                      actionLabel={t("gpu.retryActivation")}
                      onAction={handleGpuRetry}
                      onRemove={handleGpuDelete}
                      disabled={gpuDeleting}
                    >
                      {gpuFailReason && (
                        <p
                          dir="ltr"
                          className="mt-1 wrap-break-word font-mono text-[11px] leading-snug text-secondary"
                        >
                          {gpuFailReason}
                        </p>
                      )}
                      {isGpuLaunchBlockedByWindows(gpuFailReason, getCachedPlatform()) && (
                        <p className="mt-1 text-xs leading-snug text-secondary">
                          {t("gpu.blockedByWindows")}
                        </p>
                      )}
                    </GpuWarningRow>
                  ) : (
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-1.5">
                        {gpuActivating ? (
                          <>
                            <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0 bg-brand-solid animate-pulse" />
                            <span className="text-xs font-medium text-primary">
                              {t("gpu.activatingBackend", { backend: gpuBackendName })}
                            </span>
                          </>
                        ) : gpuActive ? (
                          <>
                            <Check size={13} className="text-green-solid" />
                            <span className="text-xs font-medium text-primary">
                              {t("gpu.activeBackend", { backend: gpuBackendName })}
                            </span>
                          </>
                        ) : (
                          <>
                            <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0 bg-brand-solid" />
                            <span className="text-xs font-medium text-primary">
                              {t("gpu.readyBackend", { backend: gpuBackendName })}
                            </span>
                          </>
                        )}
                      </div>
                      <Button
                        onClick={handleGpuDelete}
                        disabled={gpuDeleting}
                        size="sm"
                        variant="ghost"
                        className="h-6 px-2 text-xs text-secondary hover:text-red"
                      >
                        {t("gpu.remove")}
                      </Button>
                    </div>
                  )
                ) : gpuNeedsUpdate ? (
                  <GpuWarningRow
                    title={t("gpu.redownloadNeeded")}
                    description={t("gpu.redownloadNeededDescription")}
                    actionLabel={t("gpu.redownloadButton")}
                    onAction={handleGpuDownload}
                    onRemove={handleGpuDelete}
                    disabled={gpuDeleting}
                  />
                ) : (
                  <div className="flex items-start gap-2.5">
                    <Zap size={13} className="text-brand-solid shrink-0 mt-0.5" />
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium text-primary">
                        {t("gpu.transcriptionBanner")}
                      </p>
                      <p className="mt-0.5 text-xs leading-snug text-secondary">
                        {t(gpuBackend === "cuda" ? "gpu.cudaDescription" : "gpu.vulkanDescription")}
                      </p>
                      <div className="flex items-center gap-2 mt-1.5">
                        <Button
                          onClick={handleGpuDownload}
                          disabled={gpuDeleting}
                          size="sm"
                          variant="default"
                          className="h-6 px-2.5 text-xs"
                        >
                          {t("gpu.enableBackend", { backend: gpuBackendName })}
                        </Button>
                        <button
                          onClick={() => setGpuDismissed(true)}
                          className="text-xs text-secondary hover:text-primary transition-colors"
                        >
                          {t("gpu.dismiss")}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {!gpuDownloaded && gpuDownloadError !== null && (
                  <p className="mt-2 text-xs leading-snug text-red">
                    {t("gpu.downloadFailed")}
                    {gpuDownloadError && ` ${gpuDownloadError}`}
                  </p>
                )}
                {gpuRemoveFailureBody && (
                  <div className="mt-2 text-xs leading-snug text-red">{gpuRemoveFailureBody}</div>
                )}
              </div>
            )}

          {internalLocalProvider === "whisper" &&
            !gpuDownloading &&
            (gpuDismissed || !gpuBackend) &&
            gpuRemoveFailureBody && (
              <div className="rounded-md border border-default bg-surface-secondary p-2.5 text-xs leading-snug text-red">
                {gpuRemoveFailureBody}
              </div>
            )}

          <div>
            {internalLocalProvider === "whisper" && renderLocalModels()}
            {usesParakeetManager(internalLocalProvider) && renderParakeetModels()}
          </div>

          {afterLocalModels && <div className="pt-2">{afterLocalModels}</div>}

          {internalLocalProvider === "whisper" &&
            Object.keys(WHISPER_MODEL_INFO).some((id) =>
              isLocalModelAllowedByPolicy(policyState, "transcription", id)
            ) && (
              <div className="pt-2">
                <SettingsPanel>
                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("transcription.unloadWhenIdle.label")}
                      description={t("transcription.unloadWhenIdle.help")}
                    >
                      <Toggle
                        checked={unloadTranscriptionModelWhenIdle}
                        onChange={setUnloadTranscriptionModelWhenIdle}
                        ariaLabel={t("transcription.unloadWhenIdle.label")}
                      />
                    </SettingsRow>
                  </SettingsPanelRow>
                </SettingsPanel>
              </div>
            )}
        </>
      )}

      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={(open) => !open && hideConfirmDialog()}
        title={confirmDialog.title}
        description={confirmDialog.description}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
      />
    </div>
  );
}
