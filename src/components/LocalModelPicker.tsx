import { useState, useEffect, useCallback, useMemo, useRef, useId } from "react";
import { useTranslation } from "react-i18next";
import { LocalModelPolicyNotice } from "./ui/LocalModelPolicyNotice";
import { ProviderTabs } from "./ui/ProviderTabs";
import { DownloadProgressBar } from "./ui/DownloadProgressBar";
import { ConfirmDialog } from "./ui/dialog";
import ModelCardList, { type ModelCardOption } from "./ui/ModelCardList";
import { usePanelVisible } from "./ui/usePanelVisible";
import { useDialogs } from "../hooks/useDialogs";
import { useComputerProfileResult } from "../hooks/useComputerProfile";
import { getCachedPlatform } from "../utils/platform";
import { WindowsControlWarning } from "./WindowsControlWarning";
import { ControlCalibration, type ControlSample } from "./ControlCalibration";
import { isDesktopControlReleaseEnabled } from "../config/desktopControlRelease";
import { classifyMachine } from "../config/localSetup";
import localSetup from "../models/localSetupTable.json" with { type: "json" };
import { localToolSupport } from "../models/localToolSupport";
import { computerControlModels } from "../models/computerControlModels";
import {
  LOCAL_MODELS_CHANGED_EVENT,
  useModelDownload,
  type LocalModelsChange,
  type ModelType,
} from "../hooks/useModelDownload";
import { MODEL_PICKER_COLORS, type ColorScheme } from "../utils/modelPickerStyles";
import { getProviderIcon, isMonochromeProvider } from "../utils/providerIcons";
import type { InferenceScope } from "../config/inferenceScopes";
import { useSettingsStore, selectResolvedLLMConfig } from "../stores/settingsStore";
import { usePolicySnapshot } from "../hooks/usePolicy";
import { usePolicyStore } from "../stores/policyStore";
import {
  getManagedScopeResolution,
  useEnterpriseIdentityStore,
} from "../stores/enterpriseIdentityStore";
import {
  isAgentAllowed,
  isDesktopControlAllowed,
  isLocalModelAllowedByPolicy,
  isModeAllowedByPolicy,
  localModelRowRefusal,
} from "../stores/policyRules";
import { isListedModel } from "../models/legacyModels";

type SettingsSnapshot = ReturnType<typeof useSettingsStore.getState>;

function isScopeEnabled(state: SettingsSnapshot, scope: InferenceScope): boolean {
  if (scope === "dictationCleanup") return state.useCleanupModel;
  if (scope === "dictationAgent") return state.useDictationAgent;
  if (scope === "dictationAgentVision") return state.useDictationAgentVisionModel;
  if (scope === "dictationTranslation") return state.useDictationTranslation;
  return true;
}

function captureSelectionLease(scope: InferenceScope) {
  const snapshot = () => {
    const state = useSettingsStore.getState();
    const config = selectResolvedLLMConfig(state, scope);
    return JSON.stringify([config.mode, config.provider, config.model, state.enterpriseSetupMode]);
  };
  const allowed = () =>
    getManagedScopeResolution(scope, useSettingsStore.getState().enterpriseSetupMode).kind ===
      "manual" &&
    isModeAllowedByPolicy(usePolicyStore.getState(), "llm", "local") &&
    (!["dictationAgent", "dictationAgentVision", "chatIntelligence"].includes(scope) ||
      isAgentAllowed(usePolicyStore.getState()));
  const initial = snapshot();
  const initialState = useSettingsStore.getState();
  const startedEnabled = isScopeEnabled(initialState, scope);
  const stillEnabled = (state: SettingsSnapshot) => !startedEnabled || isScopeEnabled(state, scope);
  let current = selectResolvedLLMConfig(initialState, scope).mode === "local" && allowed();
  const unsubscribeSettings = useSettingsStore.subscribe((state) => {
    if (snapshot() !== initial || !stillEnabled(state)) current = false;
  });
  const unsubscribePolicy = usePolicyStore.subscribe(() => {
    if (!allowed()) current = false;
  });
  const unsubscribeIdentity = useEnterpriseIdentityStore.subscribe(() => {
    if (!allowed()) current = false;
  });
  return {
    isCurrent: () =>
      current && snapshot() === initial && stillEnabled(useSettingsStore.getState()) && allowed(),
    release: () => {
      unsubscribeSettings();
      unsubscribePolicy();
      unsubscribeIdentity();
    },
  };
}

export interface LocalModel {
  id: string;
  name: string;
  size: string;
  sizeBytes?: number;
  draftSizeBytes?: number;
  supportsTools?: boolean;
  description: string;
  descriptionKey?: string;
  specUrl?: string;
  isDownloaded?: boolean;
  downloaded?: boolean;
  recommended?: boolean;
  legacy?: boolean;
}

export interface LocalProvider {
  id: string;
  name: string;
  models: LocalModel[];
}

function ComputerControlChoices({
  models,
  sample,
  onBrowse,
}: {
  models: LocalModel[];
  sample: ControlSample | null;
  onBrowse: (modelId: string) => void;
}) {
  const { t } = useTranslation();
  const hintId = useId();
  const profile = useComputerProfileResult();
  if (profile === undefined) {
    return (
      <p role="status" className="mb-3 text-xs text-secondary">
        {t("common.loading")}
      </p>
    );
  }
  const choices = computerControlModels(models, profile);
  if (!choices) return null;
  const windows = getCachedPlatform() === "win32";
  const showHint = windows && choices.some(({ model }) => model.id !== sample?.model);
  const machine = profile && localSetup.machines[classifyMachine(profile)];
  const slow = machine && "reason" in machine.assistant && machine.assistant.reason === "tooSlow";

  return (
    <div className="mb-3 space-y-1.5 rounded-lg border border-default p-3 text-xs text-secondary">
      <h5 className="font-medium text-primary">{t("models.computerControl.title")}</h5>
      {windows && <WindowsControlWarning suggestGpu />}
      <p>{t("models.computerControl.hint")}</p>
      {!profile?.memoryGb ? (
        <p>{t("models.computerControl.unknown")}</p>
      ) : !choices.length ? (
        <p>{t("models.computerControl.memory")}</p>
      ) : slow && !windows ? (
        <p>{t("models.computerControl.slow")}</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {choices.map(({ model, gb, tier }) => (
          <button
            type="button"
            key={model.id}
            data-control-suggestion={model.id}
            aria-describedby={showHint && model.id !== sample?.model ? hintId : undefined}
            onClick={() => onBrowse(model.id)}
            className="min-w-0 flex-1 basis-48 rounded-md border border-default px-2 py-1 text-start break-words hover:bg-surface-tertiary focus-visible:ring-2 focus-visible:ring-focus"
          >
            <span className="block font-medium text-brand" dir="ltr">
              {model.name}
            </span>
            {t("models.computerControl.budget", { gb })}
            {windows && (
              <span className="block">
                {sample?.model === model.id
                  ? t("models.computerControl.speedMeasured", {
                      rating: t(`models.controlCalibration.rating.${sample.rating}`),
                    })
                  : t("models.computerControl.speedUnknown")}
              </span>
            )}
            {tier === "experimental" && (
              <span className="block">{t("models.computerControl.experimental")}</span>
            )}
          </button>
        ))}
      </div>
      {showHint && <p id={hintId}>{t("models.computerControl.speedHint")}</p>}
    </div>
  );
}

interface LocalModelPickerProps {
  providers: LocalProvider[];
  selectedModel: string;
  selectedProvider: string;
  onModelSelect: (modelId: string) => void;
  onProviderSelect: (providerId: string) => void;
  modelType: ModelType;
  colorScheme?: Exclude<ColorScheme, "blue">;
  className?: string;
  onDownloadComplete?: () => void;
  selectionScope?: InferenceScope;
}

export default function LocalModelPicker({
  providers,
  selectedModel,
  selectedProvider,
  onModelSelect,
  onProviderSelect,
  modelType,
  colorScheme = "purple",
  className = "",
  onDownloadComplete,
  selectionScope,
}: LocalModelPickerProps) {
  const { t } = useTranslation();
  const policy = usePolicySnapshot();
  const visible = usePanelVisible();
  const scope = modelType === "llm" ? "llm" : "transcription";
  const modelAllowed = (modelId: string): boolean =>
    isLocalModelAllowedByPolicy(policy, scope, modelId);
  const [downloadedInventory, setDownloadedInventory] = useState<{
    modelType: ModelType;
    ids: Set<string>;
  } | null>(null);
  const downloadedModels =
    downloadedInventory?.modelType === modelType ? downloadedInventory.ids : null;
  const loadDownloadedModelsRequestRef = useRef(0);
  const loadedModelTypeRef = useRef<ModelType | null>(null);
  const dirtyRef = useRef(false);
  const verifiedInventoryRef = useRef<{ ids: Set<string>; modelId: string } | null>(null);
  const visibleRef = useRef(visible);
  const onModelSelectRef = useRef(onModelSelect);
  const liveOwner = useRef(false);
  useEffect(() => {
    liveOwner.current = true;
    return () => {
      liveOwner.current = false;
    };
  }, []);

  useEffect(() => {
    visibleRef.current = visible;
  }, [visible]);

  useEffect(() => {
    onModelSelectRef.current = onModelSelect;
  }, [onModelSelect]);

  const knownModelIds = useMemo(
    () => new Set(providers.flatMap((provider) => provider.models.map((model) => model.id))),
    [providers]
  );

  const { confirmDialog, showConfirmDialog, hideConfirmDialog } = useDialogs();
  const styles = MODEL_PICKER_COLORS[colorScheme];

  const loadDownloadedModels = useCallback(
    async (verifyForModel?: string) => {
      const requestId = ++loadDownloadedModelsRequestRef.current;
      // A failed read leaves the list unknown, so the next reveal or model event reads it again.
      const failed = () => {
        if (requestId === loadDownloadedModelsRequestRef.current) dirtyRef.current = true;
        return null;
      };

      try {
        let downloaded: Set<string>;
        if (modelType === "whisper") {
          const result = await window.electronAPI?.listWhisperModels();
          if (!result?.success || !Array.isArray(result.models)) return failed();
          downloaded = new Set(
            result.models
              .filter((m: { downloaded?: boolean }) => m.downloaded)
              .map((m: { model: string }) => m.model)
          );
        } else if (modelType === "parakeet") {
          const result = await window.electronAPI?.listParakeetModels();
          if (!result?.success || !Array.isArray(result.models)) return failed();
          downloaded = new Set(
            result.models
              .filter((m: { downloaded?: boolean }) => m.downloaded)
              .map((m: { model: string }) => m.model)
          );
        } else {
          const result = await window.electronAPI?.modelGetAll?.();
          if (!Array.isArray(result)) return failed();
          downloaded = new Set(
            result
              .filter((m: { isDownloaded?: boolean }) => m.isDownloaded)
              .map((m: { id: string }) => m.id)
          );
        }
        if (requestId === loadDownloadedModelsRequestRef.current) {
          verifiedInventoryRef.current = verifyForModel
            ? { ids: downloaded, modelId: verifyForModel }
            : null;
          setDownloadedInventory({ modelType, ids: downloaded });
          return downloaded;
        }
        return null;
      } catch (error) {
        console.error("Failed to load downloaded models:", error);
        return failed();
      }
    },
    [modelType]
  );

  const refreshDownloadedModels = useCallback(async () => {
    if (visibleRef.current) {
      dirtyRef.current = false;
      await loadDownloadedModels();
    } else {
      dirtyRef.current = true;
    }
  }, [loadDownloadedModels]);

  useEffect(() => {
    if (!visible) return;
    if (loadedModelTypeRef.current === modelType && !dirtyRef.current) return;
    loadedModelTypeRef.current = modelType;
    dirtyRef.current = false;
    void loadDownloadedModels();
  }, [visible, modelType, loadDownloadedModels]);

  useEffect(() => {
    const requests = loadDownloadedModelsRequestRef;
    return () => {
      // A late reply cannot validate an old selection or an unmounted picker.
      requests.current++;
      loadedModelTypeRef.current = null;
      verifiedInventoryRef.current = null;
    };
  }, [modelType]);

  useEffect(() => {
    const handleExternalChange = (event: Event) => {
      const change = (event as CustomEvent<LocalModelsChange>).detail;
      if (change && change.modelType !== modelType) return;
      void refreshDownloadedModels();
    };
    window.addEventListener(LOCAL_MODELS_CHANGED_EVENT, handleExternalChange);
    window.addEventListener("openwhispr-models-cleared", handleExternalChange);
    return () => {
      window.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, handleExternalChange);
      window.removeEventListener("openwhispr-models-cleared", handleExternalChange);
    };
  }, [modelType, refreshDownloadedModels]);

  useEffect(() => {
    if (verifiedInventoryRef.current && verifiedInventoryRef.current.modelId !== selectedModel) {
      verifiedInventoryRef.current = null;
    }
    // Only clear ids this picker owns — a foreign id (e.g. a cloud model)
    // must survive untouched.
    if (
      !downloadedModels ||
      dirtyRef.current ||
      !selectedModel ||
      !isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, selectedModel) ||
      !knownModelIds.has(selectedModel) ||
      downloadedModels.has(selectedModel)
    ) {
      return;
    }
    // The cached list may predate a download another surface just finished,
    // so only a list read after the selection was found missing clears it.
    if (
      verifiedInventoryRef.current?.ids === downloadedModels &&
      verifiedInventoryRef.current.modelId === selectedModel
    ) {
      verifiedInventoryRef.current = null;
      onModelSelectRef.current("");
      return;
    }
    void loadDownloadedModels(selectedModel);
  }, [downloadedModels, selectedModel, knownModelIds, scope, loadDownloadedModels]);

  const handleDownloadComplete = useCallback(async () => {
    await refreshDownloadedModels();
    await onDownloadComplete?.();
  }, [refreshDownloadedModels, onDownloadComplete]);

  const {
    downloads,
    downloadModel,
    deleteModel,
    isDownloadingModel,
    cancelDownload,
    isCancellingModel,
  } = useModelDownload({
    modelType,
    onDownloadComplete: handleDownloadComplete,
  });

  const allModels = useMemo(() => providers.flatMap((provider) => provider.models), [providers]);
  const selectionStateRef = useRef({
    selectedModel,
    downloadedModels,
    knownModelIds,
    selectionScope,
  });

  useEffect(() => {
    selectionStateRef.current = { selectedModel, downloadedModels, knownModelIds, selectionScope };
  }, [selectedModel, downloadedModels, knownModelIds, selectionScope]);

  const handleDownload = (modelId: string) => {
    const selectedWhenStarted = selectionStateRef.current.selectedModel;
    const lease = selectionScope ? captureSelectionLease(selectionScope) : null;

    void downloadModel(modelId, (downloadedId) => {
      if (lease ? !lease.isCurrent() : !liveOwner.current) return;
      if (selectionStateRef.current.selectionScope !== selectionScope) return;
      const {
        selectedModel: current,
        downloadedModels: downloaded,
        knownModelIds: known,
      } = selectionStateRef.current;
      if (
        current !== selectedWhenStarted ||
        !isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, downloadedId) ||
        (current && !isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, current))
      )
        return;

      const selectionGone = downloaded && known.has(current) && !downloaded.has(current);
      if (!current || selectionGone) {
        setDownloadedInventory((prev) => {
          const next = new Set(prev?.modelType === modelType ? prev.ids : []);
          next.add(downloadedId);
          return { modelType, ids: next };
        });
        onModelSelectRef.current(downloadedId);
      }
    }).finally(() => lease?.release());
  };

  const handleDelete = (modelId: string) => {
    showConfirmDialog({
      title: t("transcription.deleteModel.title"),
      description: t("transcription.deleteModel.description"),
      onConfirm: () =>
        deleteModel(modelId, () => {
          void loadDownloadedModels();
        }),
      variant: "destructive",
    });
  };

  const activeModels = allModels.filter((model) => downloads[model.id]);
  const isModelDownloaded = (model: LocalModel) =>
    downloadedModels?.has(model.id) || model.isDownloaded || model.downloaded;
  const listedProviders = providers.filter((provider) =>
    provider.models.some(
      (model) =>
        (modelAllowed(model.id) || isModelDownloaded(model)) &&
        isListedModel(model, model.id === selectedModel, isModelDownloaded(model))
    )
  );
  // A provider left with nothing to list (its selected legacy model was deleted)
  // opens on the first one that has models instead of an empty tab. A selection
  // commits its own provider, so browsing another tab never mismatches the pair.
  const displayedProviderId = listedProviders.some((p) => p.id === selectedProvider)
    ? selectedProvider
    : (listedProviders[0]?.id ?? selectedProvider);
  const currentProvider = providers.find((p) => p.id === displayedProviderId);
  const models = currentProvider?.models || [];
  const showControl =
    isDesktopControlReleaseEnabled() &&
    modelType === "llm" &&
    (selectionScope === "dictationAgent" || selectionScope === "chatIntelligence") &&
    isDesktopControlAllowed(policy);
  const candidates =
    showControl && visible ? allModels.filter((model) => modelAllowed(model.id)) : [];
  const [sample, setSample] = useState<ControlSample | null>(null);
  const canCalibrate =
    downloadedModels?.has(selectedModel) &&
    candidates.some(
      (model) =>
        model.id === selectedModel &&
        !model.legacy &&
        localToolSupport(model.id, model.supportsTools).supportsTools
    );
  const modelList = useRef<HTMLDivElement>(null);
  const browseModel = (id: string) => {
    const provider = listedProviders.find((p) => p.models.some((m) => m.id === id));
    if (!provider) return;
    onProviderSelect(provider.id);
    // Wait for the provider tab to render. Browsing never changes the selected model.
    requestAnimationFrame(() => {
      const row = modelList.current?.querySelector(`[data-model-id="${window.CSS.escape(id)}"]`);
      row?.scrollIntoView({ block: "nearest" });
      row
        ?.querySelector<HTMLButtonElement>('button:not([disabled]):not([aria-disabled="true"])')
        ?.focus({ preventScroll: true });
    });
  };

  return (
    <div className={className}>
      {candidates.length > 0 && (
        <ComputerControlChoices
          models={candidates}
          sample={canCalibrate && sample?.model === selectedModel ? sample : null}
          onBrowse={browseModel}
        />
      )}
      {showControl && canCalibrate && getCachedPlatform() === "win32" && (
        <ControlCalibration
          key={`${selectionScope}:${selectedModel}`}
          scope={selectionScope}
          model={selectedModel}
          onRatingChange={setSample}
        />
      )}
      <ProviderTabs
        providers={listedProviders}
        selectedId={displayedProviderId}
        onSelect={onProviderSelect}
        colorScheme={colorScheme}
        wrap
      />

      {activeModels.length > 0 && (
        <div className="space-y-2">
          {activeModels.map((model) => {
            const status = downloads[model.id];
            return (
              <DownloadProgressBar
                key={model.id}
                modelName={model.name}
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
      )}

      <LocalModelPolicyNotice
        scope={scope}
        hasSupportedModel={allModels.some((model) => modelAllowed(model.id))}
      />
      <div ref={modelList} className="mt-2">
        <h5 className={`${styles.header} mb-2`}>{t("common.availableModels")}</h5>

        <ModelCardList
          models={models
            .filter((model) => modelAllowed(model.id) || isModelDownloaded(model))
            .map((model): ModelCardOption => ({
              value: model.id,
              label: model.name,
              description: model.size,
              specUrl: model.specUrl,
              icon: getProviderIcon(displayedProviderId),
              invertInDark: isMonochromeProvider(displayedProviderId),
              recommended: !showControl && model.recommended,
              detail:
                showControl && modelAllowed(model.id) && !model.legacy
                  ? t(
                      `models.computerControl.${localToolSupport(model.id, model.supportsTools).tier}`
                    )
                  : undefined,
              legacy: model.legacy,
              policyBlocked: !modelAllowed(model.id),
              policyRefusal: localModelRowRefusal(usePolicyStore.getState(), scope),
              isDownloaded: isModelDownloaded(model),
              isDownloading: isDownloadingModel(model.id),
              isCancelling: isCancellingModel(model.id),
            }))}
          selectedModel={selectedModel}
          onModelSelect={(modelId) => {
            if (isLocalModelAllowedByPolicy(usePolicyStore.getState(), scope, modelId))
              onModelSelect(modelId);
          }}
          onDownload={handleDownload}
          onDelete={handleDelete}
          onCancelDownload={cancelDownload}
          colorScheme={colorScheme}
        />
      </div>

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
