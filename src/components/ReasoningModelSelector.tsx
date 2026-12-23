import { useState, useEffect, useMemo, useRef } from "react";
import { useRegistryVersion } from "../hooks/useRegistryVersion";
import { useTranslation } from "react-i18next";
import type {
  LlamaServerStatus,
  LlamaVulkanStatus,
  VulkanGpuResult,
  LlamaVulkanDownloadProgress,
  InferenceMode,
} from "../types/electron";
import { Button } from "./ui/button";
import { CircleAlert, Cloud, Lock, Zap } from "./icons";
import ModelCardList from "./ui/ModelCardList";
import LocalModelPicker, { type LocalProvider } from "./LocalModelPicker";
import { ProviderTabs, type ProviderTabItem } from "./ui/ProviderTabs";
import OpenAICompatiblePanel from "./OpenAICompatiblePanel";
import { API_ENDPOINTS } from "../config/constants";
import {
  REASONING_PROVIDERS,
  toReasoningModel,
  modelRegistry,
  isProviderValidForMode,
} from "../models/ModelRegistry";
import { useTinfoilModels } from "../hooks/useTinfoilModels";
import { getRemoteProviderIcon } from "../utils/providerIcons";
import { GetApiKeyLink } from "./ui/GetApiKeyLink";
import { ConnectionCheckAnnouncer } from "./ui/ConnectionCheckAnnouncer";
import { ProviderCheckField } from "./ui/ProviderCheckField";
import { usePanelVisible } from "./ui/usePanelVisible";
import { useConnectionAutoCheck } from "../hooks/useConnectionAutoCheck";
import { useCredentialDraft } from "../hooks/useCredentialDraft";
import { useFocusHold } from "../hooks/useFocusHold";
import { useTypingPause } from "../hooks/useTypingPause";
import { getCachedPlatform } from "../utils/platform";
import { isGpuLaunchBlockedByWindows } from "../utils/whisperGpuFailureHint";
import { useSettingsStore } from "../stores/settingsStore";
import {
  filterByokProviderOptionsByPolicy,
  isModeAllowedByPolicy,
  isProviderAllowedByPolicy,
  isLocalModelAllowedByPolicy,
  reconcileProviderSelection,
} from "../stores/policyRules";
import { usePolicySnapshot } from "../hooks/usePolicy";
import type { InferenceScope, ModelCapability } from "../config/inferenceScopes";
import { OPENWHISPR_TUNED_LOCAL_PROVIDER_ID } from "../config/cleanupPromptProfiles";

type CloudModelOption = {
  value: string;
  label: string;
  description?: string;
  descriptionKey?: string;
  icon?: string;
  ownedBy?: string;
  invertInDark?: boolean;
};

const OPENROUTER_TAB = "openrouter";
const OPENROUTER_KEYS_URL = "https://openrouter.ai/keys";

const CLOUD_PROVIDER_IDS = [
  "openai",
  "anthropic",
  "gemini",
  "groq",
  OPENROUTER_TAB,
  "tinfoil",
  "corti",
  "scaleway",
  "custom",
];

interface ReasoningModelSelectorProps {
  reasoningModel: string;
  setReasoningModel: (model: string) => void;
  localReasoningProvider: string;
  setLocalReasoningProvider: (provider: string) => void;
  cloudReasoningBaseUrl: string;
  setCloudReasoningBaseUrl: (value: string) => void;
  customReasoningApiKey?: string;
  setCustomReasoningApiKey?: (key: string) => void;
  setReasoningMode?: (mode: InferenceMode) => void;
  mode?: "cloud" | "local";
  modelNeeds?: readonly ModelCapability[];
  scope?: InferenceScope;
  // The scope whose settings the pick is saved to, when the list isn't laid out for that scope.
  selectionScope?: InferenceScope;
}

function GpuStatusBadge() {
  const { t } = useTranslation();
  const [serverStatus, setServerStatus] = useState<LlamaServerStatus | null>(null);
  const [vulkanStatus, setVulkanStatus] = useState<LlamaVulkanStatus | null>(null);
  const [gpuResult, setGpuResult] = useState<VulkanGpuResult | null>(null);
  const [progress, setProgress] = useState<LlamaVulkanDownloadProgress | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [removeFailurePath, setRemoveFailurePath] = useState<string | null>(null);
  const [activating, setActivating] = useState(false);
  const [activationFailed, setActivationFailed] = useState(false);
  const [dismissed, setDismissed] = useState(
    () => localStorage.getItem("llamaVulkanBannerDismissed") === "true"
  );
  const platform = getCachedPlatform();
  const visible = usePanelVisible();
  const requests = useRef({ status: 0, action: 0 });
  const deletingRef = useRef(false);
  const downloadingRef = useRef(false);
  const retryingRef = useRef(false);

  useEffect(() => {
    if ((!visible && !activating) || downloading || retrying) return;
    let cancelled = false;
    const poll = () => {
      const request = ++requests.current.status;
      const isCurrent = () => !cancelled && request === requests.current.status;
      window.electronAPI
        ?.llamaServerStatus?.()
        .then((status) => {
          if (isCurrent()) setServerStatus(status);
        })
        .catch(() => {});
      if (platform !== "darwin") {
        window.electronAPI
          ?.getLlamaVulkanStatus?.()
          .then((status) => {
            if (isCurrent()) setVulkanStatus(status);
          })
          .catch(() => {});
      }
    };
    poll();
    const id = setInterval(poll, activating ? 1000 : 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [platform, visible, activating, downloading, retrying]);

  useEffect(() => {
    let cancelled = false;
    if (platform !== "darwin") {
      window.electronAPI
        ?.detectVulkanGpu?.()
        .then((result) => {
          if (!cancelled) setGpuResult(result);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [platform]);

  useEffect(() => {
    const owner = requests.current;
    const cleanup = window.electronAPI?.onLlamaVulkanDownloadProgress?.((data) => {
      setProgress(data);
    });
    return () => {
      owner.action++;
      cleanup?.();
    };
  }, []);

  // Safety valve: a Vulkan cold start can take up to 120 s (VULKAN_STARTUP_TIMEOUT_MS);
  // live status settles activating once the restarted server reports GPU active or failed.
  useEffect(() => {
    if (!activating) return;
    if (serverStatus?.gpuFailed) {
      setActivating(false);
      setActivationFailed(true);
      return;
    }
    if (serverStatus?.gpuAccelerated) {
      setActivating(false);
      setActivationFailed(false);
      return;
    }
    const timeout = setTimeout(() => {
      setActivating(false);
    }, 150_000);
    return () => clearTimeout(timeout);
  }, [activating, serverStatus?.gpuAccelerated, serverStatus?.gpuFailed]);

  const handleDownload = async () => {
    if (deletingRef.current || downloadingRef.current || retryingRef.current) return;
    downloadingRef.current = true;
    const action = ++requests.current.action;
    requests.current.status++;
    const isCurrent = () => action === requests.current.action;
    setDownloading(true);
    setError(null);
    setRemoveFailurePath(null);
    try {
      const result = await window.electronAPI?.downloadLlamaVulkanBinary?.();
      if (result?.success) {
        if (isCurrent()) {
          requests.current.status++;
          setVulkanStatus((prev) =>
            prev ? { ...prev, downloaded: true, needsUpdate: false } : prev
          );
          setServerStatus((prev) =>
            prev
              ? {
                  ...prev,
                  running: false,
                  backend: null,
                  gpuAccelerated: false,
                  gpuFailed: false,
                  gpuFailReason: null,
                }
              : prev
          );
        }
        // The pack is installed: finish the native reset even if Settings closed.
        const resetResult = await window.electronAPI?.llamaGpuReset?.();
        if (!isCurrent()) return;
        requests.current.status++;
        if (resetResult?.success === false) {
          setActivating(false);
          setError(resetResult.error || t("gpu.activationFailed"));
          return;
        }
        setActivationFailed(false);
        setActivating(Boolean(resetResult?.willRestart));
      } else if (isCurrent() && result && !result.cancelled) {
        setError(result.error || t("gpu.activationFailed"));
      }
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : t("gpu.activationFailed"));
    } finally {
      downloadingRef.current = false;
      if (isCurrent()) {
        setDownloading(false);
        setProgress(null);
      }
    }
  };

  const handleDelete = async () => {
    if (deletingRef.current || retryingRef.current || downloadingRef.current) return;
    deletingRef.current = true;
    const action = ++requests.current.action;
    requests.current.status++;
    setDeleting(true);
    setError(null);
    setRemoveFailurePath(null);
    setActivating(false);
    try {
      const result = await window.electronAPI?.deleteLlamaVulkanBinary?.();
      if (action !== requests.current.action) return;
      requests.current.status++;
      const lockedPath = result?.error && result?.path ? result.path : null;
      if (lockedPath) {
        setRemoveFailurePath(lockedPath);
      } else if (result?.success === false) {
        setError(result.error || t("gpu.activationFailed"));
        return;
      }
      if (!result || result.success || lockedPath) {
        setActivationFailed(false);
        setVulkanStatus((prev) =>
          prev ? { ...prev, downloaded: false, needsUpdate: false } : prev
        );
        setServerStatus((prev) =>
          prev
            ? {
                ...prev,
                running: false,
                backend: null,
                gpuAccelerated: false,
                gpuFailed: false,
                gpuFailReason: null,
              }
            : prev
        );
      }
    } catch (err) {
      if (action === requests.current.action) {
        setError(err instanceof Error ? err.message : t("gpu.activationFailed"));
      }
    } finally {
      deletingRef.current = false;
      if (action === requests.current.action) setDeleting(false);
    }
  };

  const handleRetry = async () => {
    if (deletingRef.current || retryingRef.current || downloadingRef.current) return;
    retryingRef.current = true;
    const action = ++requests.current.action;
    requests.current.status++;
    setRetrying(true);
    setError(null);
    setActivationFailed(false);
    setRemoveFailurePath(null);
    setActivating(true);
    setServerStatus((prev) =>
      prev
        ? {
            ...prev,
            running: false,
            backend: null,
            gpuAccelerated: false,
            gpuFailed: false,
            gpuFailReason: null,
          }
        : prev
    );
    try {
      const result = await window.electronAPI?.llamaGpuReset?.();
      if (action !== requests.current.action) return;
      requests.current.status++;
      if (result?.success === false) {
        setActivating(false);
        setError(result.error || t("gpu.activationFailed"));
        return;
      }
      setActivating(Boolean(result?.willRestart));
    } catch (err) {
      if (action === requests.current.action) {
        setActivating(false);
        setError(err instanceof Error ? err.message : t("gpu.activationFailed"));
      }
    } finally {
      retryingRef.current = false;
      if (action === requests.current.action) setRetrying(false);
    }
  };

  const removeFailureBody = removeFailurePath && (
    <>
      <p>{t("gpu.removeFailed", { backend: "Vulkan" })}</p>
      <span dir="ltr" className="mt-1 block break-all font-mono text-[11px]">
        {removeFailurePath}
      </span>
    </>
  );

  // State 1: macOS
  if (platform === "darwin") {
    if (!serverStatus?.running) return null;
    return (
      <div className="flex items-center gap-1.5 mt-2 px-1">
        <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0 bg-green-solid" />
        <span className="text-xs text-secondary">{t("gpu.active")}</span>
      </div>
    );
  }

  // State 3: Downloading
  if (downloading && progress) {
    return (
      <div className="flex items-center gap-2 mt-2 px-1">
        <div className="flex-1 h-1 bg-surface-secondary rounded-full overflow-hidden">
          <div
            className="h-full bg-brand-solid transition-all"
            style={{ width: `${progress.percentage}%` }}
          />
        </div>
        <span className="text-xs text-secondary tabular-nums">{progress.percentage}%</span>
        <button
          type="button"
          onClick={() => window.electronAPI?.cancelLlamaVulkanDownload?.()}
          className="text-xs text-secondary hover:text-primary transition-colors"
        >
          {t("gpu.cancel")}
        </button>
      </div>
    );
  }

  // State 3b: Error
  if (error) {
    return (
      <div className="flex items-center gap-1.5 mt-2 px-1">
        <span className="text-xs text-red">{error}</span>
        <button
          type="button"
          onClick={() => setError(null)}
          className="text-xs text-secondary hover:text-primary transition-colors ms-1"
        >
          {t("gpu.dismiss")}
        </button>
      </div>
    );
  }

  // State 5: Activating
  if (activating) {
    return (
      <div className="flex items-center gap-1.5 mt-2 px-1">
        <span className="inline-block w-1.5 h-1.5 rounded-full shrink-0 bg-brand-solid animate-pulse" />
        <span className="text-xs text-secondary">{t("gpu.activating")}</span>
      </div>
    );
  }

  // State 4: Downloaded + GPU active
  if (vulkanStatus?.downloaded) {
    const isGpu = serverStatus?.gpuAccelerated && serverStatus?.backend === "vulkan";
    const gpuFailReason = serverStatus?.gpuFailReason ?? null;

    // State 6: Activation failed or llama-server fell back to CPU
    if (!isGpu && (activationFailed || serverStatus?.gpuFailed)) {
      return (
        <div className="mt-2 flex items-start justify-between gap-3 rounded-md border border-amber-solid/40 bg-amber-solid/5 p-2.5">
          <div className="flex min-w-0 items-start gap-2">
            <CircleAlert size={15} className="mt-0.5 shrink-0 text-amber-solid" />
            <div className="min-w-0">
              <p className="text-xs font-medium text-primary">{t("gpu.activationFailed")}</p>
              <p className="mt-0.5 text-xs leading-snug text-secondary">
                {t("gpu.reasoningActivationFailedDescription")}
              </p>
              {gpuFailReason && (
                <p
                  dir="ltr"
                  className="mt-1 wrap-break-word font-mono text-[11px] leading-snug text-secondary"
                >
                  {gpuFailReason}
                </p>
              )}
              {isGpuLaunchBlockedByWindows(gpuFailReason, platform) && (
                <p className="mt-1 text-xs leading-snug text-secondary">
                  {t("gpu.blockedByWindows")}
                </p>
              )}
              <Button
                type="button"
                onClick={handleRetry}
                disabled={deleting || retrying || downloading}
                size="sm"
                className="mt-2 h-7 px-3 text-xs"
              >
                {t("gpu.retryActivation")}
              </Button>
            </div>
          </div>
          <Button
            type="button"
            onClick={handleDelete}
            disabled={deleting || downloading}
            size="sm"
            variant="ghost"
            className="h-6 shrink-0 px-2 text-xs text-secondary hover:text-red"
          >
            {t("gpu.remove")}
          </Button>
        </div>
      );
    }

    // State 4: GPU active or just downloaded
    return (
      <div className="flex items-center gap-1.5 mt-2 px-1">
        <span
          className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${isGpu ? "bg-green-solid" : "bg-brand-solid"}`}
        />
        <span className="text-xs text-secondary">{isGpu ? t("gpu.active") : t("gpu.ready")}</span>
        <button
          type="button"
          onClick={handleDelete}
          disabled={deleting || downloading}
          className="text-xs text-secondary hover:text-primary transition-colors ms-auto disabled:opacity-50"
        >
          {t("gpu.remove")}
        </button>
      </div>
    );
  }

  // State 6b: Pack on disk is from an older release (e.g. pre-signed pack missing MSVC runtime)
  if (vulkanStatus?.needsUpdate) {
    return (
      <div className="mt-2 flex items-start justify-between gap-3 rounded-md border border-amber-solid/40 bg-amber-solid/5 p-2.5">
        <div className="flex min-w-0 items-start gap-2">
          <CircleAlert size={15} className="mt-0.5 shrink-0 text-amber-solid" />
          <div className="min-w-0">
            <p className="text-xs font-medium text-primary">{t("gpu.redownloadNeeded")}</p>
            <p className="mt-0.5 text-xs leading-snug text-secondary">
              {t("gpu.redownloadNeededDescription")}
            </p>
            <Button
              type="button"
              onClick={handleDownload}
              disabled={deleting || downloading}
              size="sm"
              className="mt-2 h-7 px-3 text-xs"
            >
              {t("gpu.redownloadButton")}
            </Button>
          </div>
        </div>
        <Button
          type="button"
          onClick={handleDelete}
          disabled={deleting || downloading}
          size="sm"
          variant="ghost"
          className="h-6 shrink-0 px-2 text-xs text-secondary hover:text-red"
        >
          {t("gpu.remove")}
        </Button>
      </div>
    );
  }

  // State 7: GPU available, not downloaded — show banner
  if (gpuResult?.available && !dismissed) {
    return (
      <div className="mt-2 rounded-md border border-brand-solid/20 bg-brand-solid/5 p-2.5">
        <div className="flex items-start gap-2.5">
          <Zap size={13} className="text-brand-solid shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="text-xs font-medium text-primary">{t("gpu.reasoningBanner")}</p>
            <div className="flex items-center gap-2 mt-1.5">
              <Button
                onClick={handleDownload}
                disabled={deleting || downloading}
                size="sm"
                variant="default"
                className="h-6 px-2.5 text-xs"
              >
                {t("gpu.enableButton")}
              </Button>
              <button
                type="button"
                onClick={() => {
                  localStorage.setItem("llamaVulkanBannerDismissed", "true");
                  setDismissed(true);
                }}
                className="text-xs text-secondary hover:text-primary transition-colors"
              >
                {t("gpu.dismiss")}
              </button>
            </div>
          </div>
        </div>
        {removeFailureBody && (
          <div className="mt-2 text-xs leading-snug text-red">{removeFailureBody}</div>
        )}
      </div>
    );
  }

  if (removeFailureBody) {
    return (
      <div className="mt-2 rounded-md border border-default bg-surface-secondary p-2.5 text-xs leading-snug text-red">
        {removeFailureBody}
      </div>
    );
  }

  return null;
}

export default function ReasoningModelSelector({
  reasoningModel,
  setReasoningModel,
  localReasoningProvider,
  setLocalReasoningProvider,
  cloudReasoningBaseUrl,
  setCloudReasoningBaseUrl,
  customReasoningApiKey = "",
  setCustomReasoningApiKey,
  setReasoningMode: setReasoningModeProp,
  mode,
  modelNeeds,
  scope,
  selectionScope = scope,
}: ReasoningModelSelectorProps) {
  const registryVersion = useRegistryVersion();
  const { t } = useTranslation();
  const openaiApiKey = useSettingsStore((s) => s.openaiApiKey);
  const setOpenaiApiKey = useSettingsStore((s) => s.setOpenaiApiKey);
  const anthropicApiKey = useSettingsStore((s) => s.anthropicApiKey);
  const setAnthropicApiKey = useSettingsStore((s) => s.setAnthropicApiKey);
  const geminiApiKey = useSettingsStore((s) => s.geminiApiKey);
  const setGeminiApiKey = useSettingsStore((s) => s.setGeminiApiKey);
  const groqApiKey = useSettingsStore((s) => s.groqApiKey);
  const setGroqApiKey = useSettingsStore((s) => s.setGroqApiKey);
  const openrouterApiKey = useSettingsStore((s) => s.openrouterApiKey);
  const setOpenrouterApiKey = useSettingsStore((s) => s.setOpenrouterApiKey);
  const tinfoilApiKey = useSettingsStore((s) => s.tinfoilApiKey);
  const setTinfoilApiKey = useSettingsStore((s) => s.setTinfoilApiKey);
  const cortiApiKey = useSettingsStore((s) => s.cortiApiKey);
  const setCortiApiKey = useSettingsStore((s) => s.setCortiApiKey);
  const scalewayApiKey = useSettingsStore((s) => s.scalewayApiKey);
  const setScalewayApiKey = useSettingsStore((s) => s.setScalewayApiKey);
  const scalewayProjectId = useSettingsStore((s) => s.scalewayProjectId);
  const setScalewayProjectId = useSettingsStore((s) => s.setScalewayProjectId);
  const defaultLocalProvider =
    scope === "dictationCleanup" && modelRegistry.getProvider(OPENWHISPR_TUNED_LOCAL_PROVIDER_ID)
      ? OPENWHISPR_TUNED_LOCAL_PROVIDER_ID
      : "qwen";
  const [selectedMode, setSelectedMode] = useState<"cloud" | "local">(mode || "cloud");
  const [selectedCloudProvider, setSelectedCloudProvider] = useState("openai");
  const [selectedLocalProvider, setSelectedLocalProvider] = useState(defaultLocalProvider);
  const policyState = usePolicySnapshot();
  const providerAllowed = (providerId: string) =>
    isProviderAllowedByPolicy(policyState, "llm", providerId);

  const cloudProviderTabs = useMemo(
    () =>
      filterByokProviderOptionsByPolicy(
        CLOUD_PROVIDER_IDS.map((id): ProviderTabItem => ({
          id,
          name:
            id === "custom"
              ? t("reasoning.custom.providerName")
              : id === OPENROUTER_TAB
                ? "OpenRouter"
                : REASONING_PROVIDERS[id as keyof typeof REASONING_PROVIDERS]?.name || id,
        })),
        "llm",
        policyState
      ),
    [policyState, t]
  );
  const cloudProviders = cloudProviderTabs;
  const cloudProviderFallback = reconcileProviderSelection(selectedCloudProvider, cloudProviders);
  const displayedCloudProvider = cloudProviderFallback ?? selectedCloudProvider;
  const modeTabs = [
    ...(isModeAllowedByPolicy(policyState, "llm", "providers") && cloudProviders.length > 0
      ? [{ id: "cloud", name: t("reasoning.mode.cloud") }]
      : []),
    ...(isModeAllowedByPolicy(policyState, "llm", "local")
      ? [{ id: "local", name: t("reasoning.mode.local") }]
      : []),
  ];
  const effectiveMode =
    mode ??
    (modeTabs.some((tab) => tab.id === selectedMode)
      ? selectedMode
      : (modeTabs[0]?.id as "cloud" | "local" | undefined));

  const visible = usePanelVisible();
  const {
    models: tinfoilModels,
    loading: tinfoilModelsLoading,
    error: tinfoilModelsError,
  } = useTinfoilModels(
    visible && effectiveMode === "cloud" && displayedCloudProvider === "tinfoil"
  );

  // One key per hosted provider, shared with every other panel. OpenRouter and Custom check
  // themselves in OpenAICompatiblePanel.
  const hostedKeys: Partial<
    Record<string, { value: string; set: (key: string) => void; url: string }>
  > = {
    openai: {
      value: openaiApiKey,
      set: setOpenaiApiKey,
      url: "https://platform.openai.com/api-keys",
    },
    anthropic: {
      value: anthropicApiKey,
      set: setAnthropicApiKey,
      url: "https://console.anthropic.com/settings/keys",
    },
    gemini: {
      value: geminiApiKey,
      set: setGeminiApiKey,
      url: "https://aistudio.google.com/app/api-keys",
    },
    groq: { value: groqApiKey, set: setGroqApiKey, url: "https://console.groq.com/keys" },
    tinfoil: {
      value: tinfoilApiKey,
      set: setTinfoilApiKey,
      url: "https://tinfoil.sh/inference?utm_source=referral&utm_campaign=openwhispr",
    },
    corti: {
      value: cortiApiKey,
      set: setCortiApiKey,
      url: "https://www.corti.ai/?utm_source=referral&utm_campaign=openwhispr",
    },
    scaleway: {
      value: scalewayApiKey,
      set: setScalewayApiKey,
      url: "https://console.scaleway.com/iam/api-keys",
    },
  };
  const hostedKey = hostedKeys[displayedCloudProvider];
  const isScaleway = displayedCloudProvider === "scaleway";
  const keyDraft = useCredentialDraft();
  const typedKey = keyDraft.value(displayedCloudProvider, hostedKey?.value ?? "");
  const editing = useFocusHold();
  // A tab that is only being browsed has no model of this panel's: the key alone is checked.
  const checkedModel = localReasoningProvider === displayedCloudProvider ? reasoningModel : "";
  const delayMs = useTypingPause({
    // The optional Scaleway project ID is typed too, so it waits for the same pause.
    typed: isScaleway ? `${typedKey}\n${scalewayProjectId}` : typedKey,
    context: JSON.stringify([displayedCloudProvider, effectiveMode, visible, checkedModel]),
    held: editing.held,
  });
  const check = useConnectionAutoCheck({
    config: {
      scope: "reasoning",
      provider: displayedCloudProvider,
      apiKey: typedKey,
      model: checkedModel,
      ...(isScaleway ? { projectId: scalewayProjectId } : {}),
    },
    // A hidden panel is not ready to ask; a shown one asks again, and the main process answers
    // a check it remembers at once.
    ready:
      effectiveMode === "cloud" &&
      providerAllowed(displayedCloudProvider) &&
      Boolean(typedKey.trim()) &&
      visible,
    delayMs,
  });
  const followKeyDraft = keyDraft.follow;
  const refused = check.failure?.errorCode === "credentialsRejected";
  useEffect(() => {
    followKeyDraft({
      phase: check.phase,
      checked: { [displayedCloudProvider]: typedKey },
      refused,
    });
  }, [check.phase, displayedCloudProvider, typedKey, refused, followKeyDraft]);

  const localProviders = useMemo<LocalProvider[]>(() => {
    const mapped = modelRegistry.getAllProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      models: provider.models.map((model) => ({
        id: model.id,
        name: model.name,
        size: model.size,
        sizeBytes: model.sizeBytes,
        description: model.description,
        descriptionKey: model.descriptionKey,
        specUrl: model.hfRepo ? `https://huggingface.co/${model.hfRepo}` : undefined,
        recommended: model.recommended,
        legacy: model.legacy,
      })),
    }));
    if (scope === "dictationCleanup") {
      const first = mapped.filter((p) => p.id === OPENWHISPR_TUNED_LOCAL_PROVIDER_ID);
      const rest = mapped.filter((p) => p.id !== OPENWHISPR_TUNED_LOCAL_PROVIDER_ID);
      return [...first, ...rest];
    }
    return mapped.filter(
      (p) =>
        p.id !== OPENWHISPR_TUNED_LOCAL_PROVIDER_ID ||
        localReasoningProvider === OPENWHISPR_TUNED_LOCAL_PROVIDER_ID
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the catalog changes in place; its version is the signal
  }, [registryVersion, scope, localReasoningProvider]);

  const openaiModelOptions = useMemo<CloudModelOption[]>(() => {
    const { icon, invertInDark } = getRemoteProviderIcon("openai");
    return REASONING_PROVIDERS.openai.models.map((model) => ({
      ...model,
      description: model.descriptionKey
        ? t(model.descriptionKey, { defaultValue: model.description })
        : model.description,
      icon,
      invertInDark,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the catalog changes in place; its version is the signal
  }, [t, registryVersion]);

  const selectedCloudModels = useMemo<CloudModelOption[]>(() => {
    if (displayedCloudProvider === "openai") return openaiModelOptions;
    if (displayedCloudProvider === "custom" || displayedCloudProvider === OPENROUTER_TAB) return [];

    const { icon: iconUrl, invertInDark } = getRemoteProviderIcon(displayedCloudProvider);

    const models =
      displayedCloudProvider === "tinfoil"
        ? tinfoilModels.map(toReasoningModel)
        : REASONING_PROVIDERS[displayedCloudProvider as keyof typeof REASONING_PROVIDERS]?.models;

    if (!models) return [];

    return models.map((model) => ({
      ...model,
      description: model.descriptionKey
        ? t(model.descriptionKey, { defaultValue: model.description })
        : model.description,
      icon: iconUrl,
      invertInDark,
    }));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the catalog changes in place; its version is the signal
  }, [displayedCloudProvider, openaiModelOptions, tinfoilModels, t, registryVersion]);

  // Keyed by provider IDs, not the list, so a catalog update doesn't reset browsing.
  const localProviderIds = localProviders.map((p) => p.id).join("\n");
  useEffect(() => {
    const ids = localProviderIds.split("\n");
    if (ids.includes(localReasoningProvider)) {
      setSelectedMode("local");
      setSelectedLocalProvider(localReasoningProvider);
    } else if (CLOUD_PROVIDER_IDS.includes(localReasoningProvider)) {
      setSelectedMode("cloud");
      setSelectedCloudProvider(localReasoningProvider);
    } else {
      setSelectedLocalProvider((current) =>
        ids.includes(current) ? current : defaultLocalProvider
      );
    }
  }, [localProviderIds, localReasoningProvider, defaultLocalProvider]);

  useEffect(() => {
    if (!localProviderIds.split("\n").includes(localReasoningProvider)) {
      setSelectedLocalProvider(defaultLocalProvider);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reset browsed local tab when switching scope without a committed local provider
  }, [scope, defaultLocalProvider]);

  // A selection commits only on an explicit click: the model together with
  // the provider tab it was clicked under. Tab switching is pure browsing.
  // Local models resolve their provider from the registry so an async select
  // (e.g. a download finishing while another tab is browsed) can never commit
  // a mismatched (provider, model) pair.
  const handleModelSelect = (modelId: string) => {
    if (
      effectiveMode === "local" &&
      modelId &&
      !isLocalModelAllowedByPolicy(policyState, "llm", modelId)
    )
      return;
    if (!modelId) {
      setReasoningModel("");
      return;
    }
    const provider =
      effectiveMode === "local"
        ? (modelRegistry.getModel(modelId)?.provider.id ?? selectedLocalProvider)
        : displayedCloudProvider;
    setLocalReasoningProvider(provider);
    setReasoningModel(modelId);
  };

  const handleModeChange = (newMode: "cloud" | "local") => {
    const policyMode = newMode === "local" ? "local" : "providers";
    if (!isModeAllowedByPolicy(policyState, "llm", policyMode)) return;
    if (newMode === "cloud" && cloudProviders.length === 0) return;
    setSelectedMode(newMode);
    const inferenceMode: InferenceMode = newMode === "local" ? "local" : "providers";
    setReasoningModeProp?.(inferenceMode);
    if (!isProviderValidForMode(localReasoningProvider, inferenceMode)) {
      setLocalReasoningProvider("");
      setReasoningModel("");
    }
  };

  const handleCloudProviderChange = (provider: string) => {
    if (!providerAllowed(provider)) return;
    setSelectedCloudProvider(provider);
  };

  const handleLocalProviderChange = (providerId: string) => {
    setSelectedLocalProvider(providerId);
  };

  const renderModeIcon = (id: string) => {
    if (id === "cloud") return <Cloud className="w-4 h-4" />;
    return <Lock className="w-4 h-4" />;
  };

  return (
    <div className="space-y-4">
      <ConnectionCheckAnnouncer announcement={check.announcement} />
      {!mode && (
        <div className="space-y-2">
          {modeTabs.length > 0 ? (
            <>
              <ProviderTabs
                providers={modeTabs}
                selectedId={effectiveMode}
                onSelect={(id) => handleModeChange(id as "cloud" | "local")}
                renderIcon={renderModeIcon}
                colorScheme="purple"
              />
              <p className="text-xs text-secondary text-center">
                {effectiveMode === "local"
                  ? t("reasoning.mode.localDescription")
                  : t("reasoning.mode.cloudDescription")}
              </p>
            </>
          ) : (
            <p className="text-xs text-secondary text-center">{t("common.managedByOrg")}</p>
          )}
        </div>
      )}

      {effectiveMode === "cloud" && (
        <div className="space-y-2">
          {cloudProviderTabs.length > 0 && (
            <ProviderTabs
              providers={cloudProviderTabs}
              selectedId={displayedCloudProvider}
              onSelect={handleCloudProviderChange}
              colorScheme="purple"
              wrap
            />
          )}

          {providerAllowed(displayedCloudProvider) && (
            <div>
              {/* A model renders as selected only under its committed provider —
                free-form custom/OpenRouter ids can collide with registry ids. */}
              {displayedCloudProvider === OPENROUTER_TAB ? (
                <OpenAICompatiblePanel
                  key={OPENROUTER_TAB}
                  baseUrl={API_ENDPOINTS.OPENROUTER_BASE}
                  setBaseUrl={() => {}}
                  apiKey={openrouterApiKey}
                  setApiKey={setOpenrouterApiKey}
                  model={localReasoningProvider === OPENROUTER_TAB ? reasoningModel : ""}
                  setModel={(m) => {
                    setLocalReasoningProvider(OPENROUTER_TAB);
                    setReasoningModel(m);
                  }}
                  provider="openrouter"
                  lockedBaseUrl
                  apiKeyRequired
                  getKeyUrl={OPENROUTER_KEYS_URL}
                  modelNeeds={modelNeeds}
                />
              ) : displayedCloudProvider === "custom" ? (
                <OpenAICompatiblePanel
                  key="custom"
                  baseUrl={cloudReasoningBaseUrl}
                  setBaseUrl={setCloudReasoningBaseUrl}
                  apiKey={customReasoningApiKey}
                  setApiKey={setCustomReasoningApiKey || (() => {})}
                  model={localReasoningProvider === "custom" ? reasoningModel : ""}
                  setModel={(m) => {
                    setLocalReasoningProvider("custom");
                    setReasoningModel(m);
                  }}
                  defaultBaseUrl={API_ENDPOINTS.OPENAI_BASE}
                />
              ) : (
                <>
                  {hostedKey && (
                    <div className="space-y-2" onFocus={editing.onFocus} onBlur={editing.onBlur}>
                      {displayedCloudProvider === "corti" && (
                        <p className="text-xs text-secondary">{t("reasoning.corti.euOnly")}</p>
                      )}
                      <div className="flex items-baseline justify-between">
                        <h4 className="font-medium text-primary">{t("common.apiKey")}</h4>
                        <GetApiKeyLink url={hostedKey.url} />
                      </div>
                      <ProviderCheckField
                        aria-label={t("common.apiKey")}
                        check={check}
                        invalidOn="credentialsRejected"
                        type="password"
                        value={typedKey}
                        onChange={(event) =>
                          keyDraft.change(
                            displayedCloudProvider,
                            event.target.value.trim(),
                            hostedKey.set
                          )
                        }
                        onBlur={keyDraft.save}
                        placeholder={t("apiKeyInput.placeholder")}
                        autoComplete="off"
                        spellCheck={false}
                      />
                      {isScaleway && (
                        <>
                          <h4 className="pt-1 font-medium text-primary">
                            {t("transcription.scaleway.projectId")}
                          </h4>
                          <ProviderCheckField
                            aria-label={t("transcription.scaleway.projectId")}
                            value={scalewayProjectId}
                            onChange={(event) => setScalewayProjectId(event.target.value.trim())}
                            placeholder={t("transcription.scaleway.projectIdPlaceholder")}
                            autoComplete="off"
                            spellCheck={false}
                          />
                          <p className="text-xs text-secondary">
                            {t("transcription.scaleway.projectIdHint")}
                          </p>
                        </>
                      )}
                    </div>
                  )}

                  <div className="pt-3 space-y-2">
                    <h4 className="text-sm font-medium text-primary">
                      {t("reasoning.selectModel")}
                    </h4>
                    <ModelCardList
                      models={selectedCloudModels}
                      selectedModel={
                        localReasoningProvider === displayedCloudProvider ? reasoningModel : ""
                      }
                      onModelSelect={handleModelSelect}
                    />
                    {displayedCloudProvider === "tinfoil" && (
                      <>
                        {tinfoilModelsLoading && (
                          <p className="text-xs text-secondary">
                            {t("reasoning.tinfoil.refreshingModels")}
                          </p>
                        )}
                        {!tinfoilModelsLoading && tinfoilModelsError && (
                          <p className="text-xs text-red">
                            {t("reasoning.custom.unableToLoadModels")}
                          </p>
                        )}
                      </>
                    )}
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      )}

      {effectiveMode === "local" && (
        <>
          <LocalModelPicker
            providers={localProviders}
            selectedModel={reasoningModel}
            selectedProvider={
              localProviders.some((p) => p.id === selectedLocalProvider)
                ? selectedLocalProvider
                : defaultLocalProvider
            }
            onModelSelect={handleModelSelect}
            onProviderSelect={handleLocalProviderChange}
            modelType="llm"
            selectionScope={selectionScope}
            colorScheme="purple"
          />
          <GpuStatusBadge />
        </>
      )}
    </div>
  );
}
