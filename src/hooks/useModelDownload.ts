import { useState, useReducer, useCallback, useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { useToast } from "../components/ui/useToast";
import type {
  LocalLLMDownloadProgressEvent,
  LocalModelDownloadStatus,
  WhisperDownloadProgressData,
} from "../types/electron";
import { usePolicyStore } from "../stores/policyStore";
import {
  allowedLocalModelIds,
  isLocalModelAllowedByPolicy,
  isModeAllowedByPolicy,
  isPolicyActionAllowed,
  LOCAL_MODEL_REFUSAL_MESSAGE_KEYS,
  localModelRefusal,
  type PolicyDecisionSnapshot,
} from "../stores/policyRules";
import type { PolicyScope } from "../types/policy";
import {
  clearMissingLocalModelSelections,
  meetingUsesLocalModel,
  recordMeetingLocalModelDeletion,
} from "../stores/settingsStore";
import { getRunnableSpeechModel } from "../models/registryData.js";
import type { ConfirmDialogState } from "./useDialogs";
import { forgetPendingLocalModelById } from "../components/onboarding/pendingLocalModels";
import "../types/electron";

const PROGRESS_THROTTLE_MS = 100;

/**
 * Fired on this window whenever a local model lands on or leaves the disk
 * (download complete, model deleted), so surfaces that mirror disk truth
 * without owning the download — e.g. useRequiredLocalModels — can re-check.
 */
export const LOCAL_MODELS_CHANGED_EVENT = "openwhispr-local-models-changed";

export interface LocalModelsChange {
  modelType: ModelType;
  action: "download" | "delete";
}

function notifyLocalModelsChanged(modelType: ModelType, action: LocalModelsChange["action"]): void {
  window.dispatchEvent(
    new CustomEvent<LocalModelsChange>(LOCAL_MODELS_CHANGED_EVENT, {
      detail: { modelType, action },
    })
  );
}

export interface DownloadProgress {
  percentage: number;
  downloadedBytes: number;
  totalBytes: number;
  speed?: number;
  eta?: number;
}

export type ModelType = "whisper" | "llm" | "parakeet";

function getModelDeleteConfirmation(
  t: TFunction,
  modelType: ModelType,
  modelId: string
): Omit<ConfirmDialogState, "open" | "onConfirm"> {
  let description = t("transcription.deleteModel.description");
  if (modelType !== "llm" && meetingUsesLocalModel(modelType, modelId)) {
    const model =
      modelType === "whisper"
        ? getRunnableSpeechModel("whisperModels", modelId)
        : getRunnableSpeechModel("parakeetModels", modelId);
    description = t("transcription.deleteModel.usedByNoteRecording", {
      model: model?.name ?? modelId,
    });
  }
  return {
    title: t("transcription.deleteModel.title"),
    description,
    confirmText: t("common.delete"),
    cancelText: t("common.cancel"),
    variant: "destructive",
  };
}

interface UseModelDownloadOptions {
  modelType: ModelType;
  onDownloadComplete?: () => void;
  onModelsCleared?: () => void;
  /**
   * false: a failure is only recorded in downloadErrors, and a refused request
   * raises no "download in progress" toast, for screens that show both inline.
   */
  showErrorDialog?: boolean;
}

interface ModelDownloadTerminalEvent {
  type: "complete" | "error";
  error?: string;
  code?: string;
  sequence?: number;
}

type LLMDownloadProgressData = LocalLLMDownloadProgressEvent & { sequence?: number };

type DownloadState = {
  downloads: Record<string, LocalModelDownloadStatus>;
  terminals: Record<string, number>;
};
type DownloadAction =
  | { type: "progress" | "start"; status: LocalModelDownloadStatus }
  | { type: "terminal" | "remove"; modelId: string; sequence?: number };

export function modelDownloadTransition(
  state: DownloadState,
  action: DownloadAction
): DownloadState {
  if ("status" in action) {
    const status = action.status;
    const terminal = state.terminals[status.modelId];
    if (action.type !== "start" && terminal !== undefined && status.sequence <= terminal)
      return state;
    const existing = state.downloads[status.modelId];
    if (action.type !== "start" && existing && existing.sequence > status.sequence) return state;
    return { ...state, downloads: { ...state.downloads, [status.modelId]: status } };
  }
  const { modelId, sequence } = action;
  if (action.type === "terminal") {
    return {
      ...state,
      terminals: {
        ...state.terminals,
        [modelId]: Math.max(
          state.terminals[modelId] ?? 0,
          sequence ?? state.downloads[modelId]?.sequence ?? 0
        ),
      },
    };
  }
  const existing = state.downloads[modelId];
  if (!existing) return state;
  // A second terminal can arrive while the first reconciliation is still pending.
  const terminal = Math.max(state.terminals[modelId] ?? 0, sequence ?? existing.sequence);
  if (existing.sequence > terminal) return state;
  const { [modelId]: _removed, ...downloads } = state.downloads;
  return { ...state, downloads, terminals: { ...state.terminals, [modelId]: terminal } };
}

export function formatETA(seconds: number): string {
  // Round once, then split, so 119.6s is "2m 0s" and not "1m 60s".
  const total = Math.round(seconds);
  if (total < 60) return `${total}s`;
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

// Retrying can't change these answers; POLICY_UNRESOLVABLE can clear by itself, so
// it isn't one. A device that can't run the model answers the same way every time.
const TERMINAL_POLICY_ERROR_CODES: ReadonlySet<string> = new Set([
  "POLICY_MODEL_BLOCKED",
  "POLICY_LOCAL_MODE_BLOCKED",
  "POLICY_APP_VERSION_BLOCKED",
  "PARAKEET_UNSUPPORTED_OS",
]);

function isPolicyErrorCode(code: string | undefined): boolean {
  return code?.startsWith("POLICY_") ?? false;
}

// Periodic refreshes replace the policy object, so what it decides is compared instead.
function localModelVerdictKey(
  state: PolicyDecisionSnapshot & { accountId: string | null },
  scope: PolicyScope
): string {
  return JSON.stringify([
    state.status,
    state.accountId,
    isPolicyActionAllowed(state),
    isModeAllowedByPolicy(state, scope, "local"),
    allowedLocalModelIds(state, scope),
  ]);
}

export function getDownloadErrorMessage(t: TFunction, error: string, code?: string): string {
  const policyMessage = (LOCAL_MODEL_REFUSAL_MESSAGE_KEYS as Record<string, string>)[code ?? ""];
  if (policyMessage) return t(policyMessage);
  if (code === "PARAKEET_UNSUPPORTED_OS") return t("transcription.parakeet.unavailable");
  if (code === "EXTRACTION_FAILED" || error.includes("installation failed")) {
    return t("hooks.modelDownload.errors.extractionFailed");
  }
  if (code === "TLS_ERROR" || error.includes("certificate") || error.includes("issuer")) {
    return t("hooks.modelDownload.errors.tlsError");
  }
  if (code === "ETIMEDOUT" || error.includes("timeout") || error.includes("stalled")) {
    return t("hooks.modelDownload.errors.timeout");
  }
  if (code === "ENOTFOUND" || error.includes("ENOTFOUND")) {
    return t("hooks.modelDownload.errors.notFound");
  }
  if (error.includes("disk space")) return error;
  if (error.includes("corrupted") || error.includes("incomplete") || error.includes("too small")) {
    return t("hooks.modelDownload.errors.corrupted");
  }
  if (error.includes("HTTP 429") || error.includes("rate limit")) {
    return t("hooks.modelDownload.errors.rateLimited");
  }
  if (error.includes("HTTP 4") || error.includes("HTTP 5")) {
    return t("hooks.modelDownload.errors.server", { error });
  }
  return t("hooks.modelDownload.errors.generic", { error });
}

export function isCancellation(error?: string, code?: string) {
  return (
    code === "DOWNLOAD_CANCELLED" ||
    error?.includes("interrupted by user") ||
    error?.includes("cancelled by user") ||
    error?.includes("Download cancelled")
  );
}

export function useModelDownload({
  modelType,
  onDownloadComplete,
  onModelsCleared,
  showErrorDialog = true,
}: UseModelDownloadOptions) {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [{ downloads }, dispatchDownload] = useReducer(modelDownloadTransition, {
    downloads: {},
    terminals: {},
  });
  const [cancellingModels, setCancellingModels] = useState<Set<string>>(new Set());
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string>>({});
  const [downloadErrorCodes, setDownloadErrorCodes] = useState<Record<string, string | undefined>>(
    {}
  );
  const policyScope = modelType === "llm" ? "llm" : "transcription";
  const localModelVerdict = usePolicyStore((state) => localModelVerdictKey(state, policyScope));
  const ownedRequestsRef = useRef(new Map<string, ModelDownloadTerminalEvent | null>());
  const settlingDownloadsRef = useRef(new Set<string>());
  const lastProgressUpdateRef = useRef<Record<string, number>>({});
  const onDownloadCompleteRef = useRef(onDownloadComplete);
  const onModelsClearedRef = useRef(onModelsCleared);

  // A refusal answered the policy it was made under, so a new verdict lets the
  // model be tried again: revoking and re-approving it mustn't leave it stuck.
  const lastVerdictRef = useRef(localModelVerdict);
  useEffect(() => {
    if (lastVerdictRef.current === localModelVerdict) return;
    lastVerdictRef.current = localModelVerdict;
    const refused = Object.keys(downloadErrorCodes).filter((modelId) =>
      isPolicyErrorCode(downloadErrorCodes[modelId])
    );
    if (refused.length === 0) return;
    const withoutRefused = <T>(record: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(record).filter(([id]) => !refused.includes(id)));
    setDownloadErrors(withoutRefused);
    setDownloadErrorCodes(withoutRefused);
  }, [downloadErrorCodes, localModelVerdict]);

  useEffect(() => {
    onDownloadCompleteRef.current = onDownloadComplete;
  }, [onDownloadComplete]);

  useEffect(() => {
    onModelsClearedRef.current = onModelsCleared;
  }, [onModelsCleared]);

  useEffect(() => {
    const handleModelsCleared = () => onModelsClearedRef.current?.();
    window.addEventListener("openwhispr-models-cleared", handleModelsCleared);
    return () => window.removeEventListener("openwhispr-models-cleared", handleModelsCleared);
  }, []);

  const updateDownload = useCallback(
    (status: LocalModelDownloadStatus) => {
      if (status.modelType !== modelType) return;
      dispatchDownload({ type: "progress", status });
    },
    [modelType]
  );

  const removeDownload = useCallback((modelId: string, sequence?: number) => {
    dispatchDownload({ type: "remove", modelId, sequence });
  }, []);

  const clearCancelling = useCallback((modelId: string) => {
    setCancellingModels((current) => {
      if (!current.has(modelId)) return current;
      const next = new Set(current);
      next.delete(modelId);
      return next;
    });
  }, []);

  const settleDownload = useCallback(
    async (modelId: string, sequence?: number) => {
      if (settlingDownloadsRef.current.has(modelId)) return;
      settlingDownloadsRef.current.add(modelId);
      try {
        await onDownloadCompleteRef.current?.();
      } catch {
        // The model is already on disk even if the UI refresh fails.
      } finally {
        removeDownload(modelId, sequence);
        clearCancelling(modelId);
        settlingDownloadsRef.current.delete(modelId);
      }
    },
    [clearCancelling, removeDownload]
  );

  // Screens that show progress inline (showErrorDialog false) say nothing extra here.
  const reportInProgress = useCallback(() => {
    if (!showErrorDialog) return;
    toast({
      title: t("hooks.modelDownload.downloadInProgress.title"),
      description: t("hooks.modelDownload.downloadInProgress.description"),
    });
  }, [showErrorDialog, t, toast]);

  const reportError = useCallback(
    (modelId: string, message: string, code?: string) => {
      setDownloadErrors((current) => ({ ...current, [modelId]: message }));
      setDownloadErrorCodes((current) => ({ ...current, [modelId]: code }));
      if (!showErrorDialog) return;
      toast({
        title:
          code === "EXTRACTION_FAILED"
            ? t("hooks.modelDownload.installationFailed.title")
            : t("hooks.modelDownload.downloadFailed.title"),
        description: message,
        variant: "destructive",
      });
    },
    [showErrorDialog, t, toast]
  );

  const handleTerminalDownload = useCallback(
    async (
      modelId: string,
      type: "complete" | "error",
      error?: string,
      code?: string,
      sequence?: number
    ): Promise<void> => {
      dispatchDownload({ type: "terminal", modelId, sequence });
      if (ownedRequestsRef.current.has(modelId)) {
        ownedRequestsRef.current.set(modelId, { type, error, code, sequence });
        return;
      }
      if (type === "complete") notifyLocalModelsChanged(modelType, "download");
      if (type === "error" && !isCancellation(error, code)) {
        const message = getDownloadErrorMessage(
          t,
          error || t("hooks.modelDownload.errors.unknown"),
          code
        );
        reportError(modelId, message, code);
      }
      await settleDownload(modelId, sequence);
    },
    [modelType, reportError, settleDownload, t]
  );

  const handleNativeProgress = useCallback(
    (data: WhisperDownloadProgressData) => {
      if (data.type === "complete" || data.type === "error") {
        void handleTerminalDownload(data.model, data.type, data.error, data.code, data.sequence);
        return;
      }
      if (data.type !== "progress" && data.type !== "verifying" && data.type !== "installing")
        return;

      const isInstalling = data.type === "installing";
      if (!isInstalling) {
        const now = Date.now();
        const lastUpdate = lastProgressUpdateRef.current[data.model] || 0;
        if (now - lastUpdate < PROGRESS_THROTTLE_MS) return;
        lastProgressUpdateRef.current[data.model] = now;
      }
      updateDownload({
        modelType,
        modelId: data.model,
        phase: data.type === "progress" ? "downloading" : data.type,
        progress: isInstalling ? data.percentage || 100 : data.percentage || 0,
        downloadedBytes: isInstalling ? 0 : data.downloaded_bytes || 0,
        totalBytes: isInstalling ? 0 : data.total_bytes || 0,
        sequence: data.sequence || 0,
      });
    },
    [handleTerminalDownload, modelType, updateDownload]
  );

  const handleLLMProgress = useCallback(
    (_event: unknown, data: LLMDownloadProgressData) => {
      if (data.type === "complete") {
        void handleTerminalDownload(data.modelId, data.type, undefined, undefined, data.sequence);
        return;
      }
      if (data.type === "error") {
        void handleTerminalDownload(data.modelId, data.type, data.error, data.code, data.sequence);
        return;
      }
      const now = Date.now();
      const lastUpdate = lastProgressUpdateRef.current[data.modelId] || 0;
      if ((data.progress || 0) < 100 && now - lastUpdate < PROGRESS_THROTTLE_MS) return;
      lastProgressUpdateRef.current[data.modelId] = now;
      updateDownload({
        modelType: "llm",
        modelId: data.modelId,
        phase: "downloading",
        progress: data.progress || 0,
        downloadedBytes: data.downloadedSize || 0,
        totalBytes: data.totalSize || 0,
        sequence: data.sequence || 0,
      });
    },
    [handleTerminalDownload, updateDownload]
  );

  useEffect(() => {
    const dispose =
      modelType === "whisper"
        ? window.electronAPI?.onWhisperDownloadProgress((_event, data) =>
            handleNativeProgress(data)
          )
        : modelType === "parakeet"
          ? window.electronAPI?.onParakeetDownloadProgress((_event, data) =>
              handleNativeProgress(data)
            )
          : window.electronAPI?.onModelDownloadProgress(handleLLMProgress);
    return () => dispose?.();
  }, [handleLLMProgress, handleNativeProgress, modelType]);

  useEffect(() => {
    let disposed = false;
    window.electronAPI
      ?.modelGetActiveDownloads?.()
      .then((activeDownloads) => {
        if (!disposed) activeDownloads.forEach(updateDownload);
      })
      .catch(() => {});
    return () => {
      disposed = true;
    };
  }, [updateDownload]);

  // Resolves true only when this request put the model on disk.
  const downloadModel = useCallback(
    async (modelId: string, onSelectAfterDownload?: (id: string) => void): Promise<boolean> => {
      const policy = usePolicyStore.getState();
      if (!isLocalModelAllowedByPolicy(policy, policyScope, modelId)) {
        const { code, messageKey } = localModelRefusal(policy, policyScope);
        reportError(modelId, t(messageKey), code);
        return false;
      }
      if (
        ownedRequestsRef.current.has(modelId) ||
        downloads[modelId] ||
        (modelType !== "llm" && Object.keys(downloads).length > 0)
      ) {
        reportInProgress();
        return false;
      }

      setDownloadErrorCodes((current) => ({ ...current, [modelId]: undefined }));
      ownedRequestsRef.current.set(modelId, null);
      setDownloadErrors((current) => {
        if (!(modelId in current)) return current;
        const { [modelId]: _removed, ...remaining } = current;
        return remaining;
      });
      dispatchDownload({
        type: "start",
        status: {
          modelType,
          modelId,
          phase: "downloading",
          progress: 0,
          downloadedBytes: 0,
          totalBytes: 0,
          sequence: 0,
        },
      });
      lastProgressUpdateRef.current[modelId] = 0;

      let keepActiveDownloadState = false;
      let isDuplicateRequest = false;
      let succeeded = false;

      try {
        const result =
          modelType === "whisper"
            ? await window.electronAPI?.downloadWhisperModel(modelId)
            : modelType === "parakeet"
              ? await window.electronAPI?.downloadParakeetModel(modelId)
              : await window.electronAPI?.modelDownload?.(modelId);

        if (result?.success) {
          succeeded = true;
          notifyLocalModelsChanged(modelType, "download");
          const currentPolicy = usePolicyStore.getState();
          // Only the account matters: a rotated token is the same member.
          if (
            policy.accountId === currentPolicy.accountId &&
            isLocalModelAllowedByPolicy(currentPolicy, policyScope, modelId)
          ) {
            onSelectAfterDownload?.(modelId);
          }
        } else if (result?.code === "DOWNLOAD_IN_PROGRESS") {
          isDuplicateRequest = true;
          const activeDownloads = await window.electronAPI?.modelGetActiveDownloads?.();
          if (ownedRequestsRef.current.get(modelId)) return false;
          const activeDownload = activeDownloads?.find(
            (status) =>
              status.modelType === modelType && (modelType !== "llm" || status.modelId === modelId)
          );
          if (activeDownload) {
            updateDownload(activeDownload);
            keepActiveDownloadState = activeDownload.modelId === modelId;
          }
          reportInProgress();
        } else if (!isCancellation(result?.error, result?.code)) {
          const message = getDownloadErrorMessage(
            t,
            result?.error || t("hooks.modelDownload.errors.unknown"),
            result?.code
          );
          reportError(modelId, message, result?.code);
        }
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        if (!isCancellation(errorMessage)) {
          const code =
            error && typeof error === "object" && "code" in error ? String(error.code) : undefined;
          reportError(modelId, getDownloadErrorMessage(t, errorMessage, code), code);
        }
      } finally {
        const terminalEvent = ownedRequestsRef.current.get(modelId);
        ownedRequestsRef.current.delete(modelId);
        if (isDuplicateRequest && terminalEvent) {
          // A duplicate response cannot carry the original transfer's terminal result.
          await handleTerminalDownload(
            modelId,
            terminalEvent.type,
            terminalEvent.error,
            terminalEvent.code,
            terminalEvent.sequence
          );
        } else if (!keepActiveDownloadState) {
          await settleDownload(modelId, terminalEvent?.sequence);
        }
      }
      return succeeded;
    },
    [
      downloads,
      handleTerminalDownload,
      policyScope,
      modelType,
      reportError,
      reportInProgress,
      settleDownload,
      t,
      updateDownload,
    ]
  );

  const deleteModel = useCallback(
    async (modelId: string, onComplete?: () => void) => {
      try {
        if (modelType !== "llm") {
          const result =
            modelType === "whisper"
              ? await window.electronAPI?.deleteWhisperModel(modelId)
              : await window.electronAPI?.deleteParakeetModel(modelId);
          if (!result?.success) throw new Error(result?.error ?? "");
          recordMeetingLocalModelDeletion(modelType, modelId);
          toast({
            title: t("hooks.modelDownload.modelDeleted.title"),
            description: result.deleted
              ? t("hooks.modelDownload.modelDeleted.descriptionWithSpace", {
                  sizeMb: result.freed_mb,
                })
              : t("hooks.modelDownload.modelDeleted.description"),
          });
        } else {
          // model-delete reports failure by resolving, not throwing — leaving the
          // model on disk, so the scopes pointing at it must stay untouched.
          const result = await window.electronAPI?.modelDelete?.(modelId);
          if (!result?.success) throw new Error(result?.error ?? "");
          clearMissingLocalModelSelections((id) => id !== modelId);
          toast({
            title: t("hooks.modelDownload.modelDeleted.title"),
            description: t("hooks.modelDownload.modelDeleted.description"),
          });
        }
        notifyLocalModelsChanged(modelType, "delete");
        onComplete?.();
      } catch (error: unknown) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        toast({
          title: t("hooks.modelDownload.deleteFailed.title"),
          description: t("hooks.modelDownload.deleteFailed.description", { error: errorMessage }),
          variant: "destructive",
        });
      }
    },
    [modelType, t, toast]
  );

  const confirmDeleteModel = useCallback(
    async (
      modelId: string,
      showConfirm: (dialog: Omit<ConfirmDialogState, "open">) => void,
      onComplete?: () => void
    ): Promise<void> => {
      if (
        modelType !== "llm" &&
        (await window.electronAPI
          ?.isMeetingSpeechModelInUse?.(modelType, modelId)
          .catch(() => false))
      ) {
        toast({
          title: t("transcription.deleteModel.title"),
          description: t("transcription.deleteModel.recordingInProgress"),
        });
        return;
      }
      showConfirm({
        ...getModelDeleteConfirmation(t, modelType, modelId),
        onConfirm: () => deleteModel(modelId, onComplete),
      });
    },
    [deleteModel, modelType, t, toast]
  );

  const cancelDownload = useCallback(
    async (modelId?: string) => {
      const targetModel = modelId || Object.keys(downloads)[0];
      if (!targetModel || cancellingModels.has(targetModel)) return;
      if (downloads[targetModel]?.phase === "installing") return;

      setCancellingModels((current) => new Set(current).add(targetModel));
      try {
        const result =
          modelType === "whisper"
            ? await window.electronAPI?.cancelWhisperDownload()
            : modelType === "parakeet"
              ? await window.electronAPI?.cancelParakeetDownload()
              : await window.electronAPI?.modelCancelDownload?.(targetModel);
        if (result?.success) {
          forgetPendingLocalModelById(targetModel);
          toast({
            title: t("hooks.modelDownload.downloadCancelled.title"),
            description: t("hooks.modelDownload.downloadCancelled.description"),
          });
          return;
        }
      } catch (error) {
        console.error("Failed to cancel download:", error);
      }
      clearCancelling(targetModel);
    },
    [cancellingModels, clearCancelling, downloads, modelType, t, toast]
  );

  const downloadingModel = Object.keys(downloads)[0] || null;
  const activeDownload = downloadingModel ? downloads[downloadingModel] : null;
  const errorMessages = Object.values(downloadErrors);

  return {
    downloads,
    downloadErrors,
    downloadErrorCodes,
    isPolicyBlockedModel: (modelId: string): boolean =>
      TERMINAL_POLICY_ERROR_CODES.has(downloadErrorCodes[modelId] ?? ""),
    downloadingModel,
    downloadProgress: {
      percentage: activeDownload?.progress || 0,
      downloadedBytes: activeDownload?.downloadedBytes || 0,
      totalBytes: activeDownload?.totalBytes || 0,
    },
    downloadError: errorMessages[errorMessages.length - 1] || null,
    isDownloading: downloadingModel !== null,
    isInstalling: activeDownload?.phase === "installing",
    isVerifying: activeDownload?.phase === "verifying",
    isCancelling: downloadingModel ? cancellingModels.has(downloadingModel) : false,
    isDownloadingModel: (modelId: string) => !!downloads[modelId],
    isCancellingModel: (modelId: string) => cancellingModels.has(modelId),
    downloadModel,
    deleteModel,
    confirmDeleteModel,
    cancelDownload,
    formatETA,
  };
}
