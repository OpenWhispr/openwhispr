import { useState, useEffect, useCallback, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import { Zap, Check, CircleAlert } from "./icons";
import { DownloadProgressBar } from "./ui/DownloadProgressBar";
import { usePanelVisible } from "./ui/usePanelVisible";
import type { DownloadProgress } from "../hooks/useModelDownload";
import { getCachedPlatform } from "../utils/platform";
import { isGpuLaunchBlockedByWindows } from "../utils/whisperGpuFailureHint";
import { pickWhisperGpuBackend } from "../utils/whisperGpuPack";
import { pickOnnxGpuBackend } from "../utils/onnxGpuPack";
import logger from "../utils/logger";

export type TranscriptionGpuEngine = "whisper" | "onnx";
export type TranscriptionGpuBackend = "cuda" | "vulkan" | "dml";

interface GpuWarningRowProps {
  title: string;
  description: string;
  actionLabel: string;
  onAction: () => void;
  onRemove: () => void;
  removeLabel?: string;
  disabled?: boolean;
  children?: ReactNode;
}

export function GpuWarningRow({
  title,
  description,
  actionLabel,
  onAction,
  onRemove,
  removeLabel,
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
        {removeLabel ?? t("gpu.remove")}
      </Button>
    </div>
  );
}

function backendDisplayName(backend: TranscriptionGpuBackend | null): string {
  if (backend === "cuda") return "CUDA";
  if (backend === "dml") return "DirectML";
  return "Vulkan";
}

function backendDescriptionKey(backend: TranscriptionGpuBackend): string {
  if (backend === "cuda") return "gpu.cudaDescription";
  if (backend === "dml") return "gpu.directmlDescription";
  return "gpu.vulkanDescription";
}

export interface TranscriptionGpuCardState {
  engine: TranscriptionGpuEngine;
  gpuBackend: TranscriptionGpuBackend | null;
  gpuBackendName: string;
  isBundledToggle: boolean;
  gpuDownloaded: boolean;
  gpuDownloading: boolean;
  gpuProgress: DownloadProgress;
  gpuDismissed: boolean;
  gpuFailed: boolean;
  gpuFailReason: string | null;
  gpuNeedsUpdate: boolean;
  gpuDownloadError: string | null;
  gpuRemoveFailure: { backend: string; path: string } | null;
  gpuDeleting: boolean;
  gpuActivating: boolean;
  gpuActive: boolean;
  handleGpuEnable: () => Promise<void>;
  handleGpuRetry: () => Promise<void>;
  handleGpuRemove: () => Promise<void>;
  handleGpuCancel: () => Promise<void>;
  handleGpuDismiss: () => void;
}

export function useTranscriptionGpuCard(
  engine: TranscriptionGpuEngine,
  active: boolean
): TranscriptionGpuCardState {
  const [gpuBackend, setGpuBackend] = useState<TranscriptionGpuBackend | null>(null);
  const [gpuDownloaded, setGpuDownloaded] = useState(false);
  const [gpuDownloading, setGpuDownloading] = useState(false);
  const [gpuProgress, setGpuProgress] = useState<DownloadProgress>({
    downloadedBytes: 0,
    totalBytes: 0,
    percentage: 0,
  });
  const [gpuDismissed, setGpuDismissed] = useState(false);
  // The pack or backend fell back to CPU on this machine (persisted by main until retried)
  const [gpuFailed, setGpuFailed] = useState(false);
  // The server error line main saved with that failure (#1736)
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
  // A server reload with the new backend is in flight (Vulkan/CUDA cold starts can be slow)
  const [gpuActivating, setGpuActivating] = useState(false);
  // Live truth from the running server; "active" is never inferred from a download
  const [gpuActive, setGpuActive] = useState(false);
  const visible = usePanelVisible();
  const gpuRequests = useRef({ status: 0, pack: 0, action: 0, fallback: 0 });

  const gpuBackendName = backendDisplayName(gpuBackend);
  const isBundledToggle = engine === "onnx" && gpuBackend === "dml";

  const readGpuStatus = useCallback(async () => {
    const request = ++gpuRequests.current.pack;
    try {
      if (engine === "whisper") {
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
          backendDisplayName(backend) === prev.backend &&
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
        return;
      }

      const onnx = await window.electronAPI?.getOnnxGpuStatus?.();
      if (request !== gpuRequests.current.pack) return;
      const backend = pickOnnxGpuBackend(onnx);
      if (backend === "cuda") {
        const status = onnx?.cuda;
        setGpuBackend("cuda");
        setGpuDownloaded(!!status?.downloaded);
        setGpuFailed(!!status?.gpuFailed);
        setGpuFailReason(status?.gpuFailReason ?? null);
        setGpuNeedsUpdate(!!status?.needsUpdate);
        setGpuDownloadError(null);
        setGpuRemoveFailure((prev) =>
          prev && prev.backend === "CUDA" && (status?.downloaded || status?.downloading)
            ? null
            : prev
        );
        if (status?.downloading) {
          setGpuDownloading(true);
          setGpuResumedDownload(true);
        }
      } else if (backend === "dml") {
        const status = onnx?.directml;
        setGpuBackend("dml");
        setGpuDownloaded(!!status?.enabled);
        setGpuFailed(!!status?.gpuFailed);
        setGpuFailReason(status?.gpuFailReason ?? null);
        setGpuNeedsUpdate(false);
        setGpuDownloadError(null);
      } else {
        setGpuBackend(null);
        setGpuDownloaded(false);
        setGpuFailed(false);
        setGpuFailReason(null);
        setGpuNeedsUpdate(false);
        setGpuDownloadError(null);
      }
      if (onnx?.gpuAccelerated) {
        setGpuActive(true);
        setGpuActivating(false);
      } else if (backend === null) {
        setGpuActive(false);
      }
    } catch {}
  }, [engine]);

  useEffect(() => {
    if (!active) return;
    if (getCachedPlatform() === "darwin") return;
    const owner = gpuRequests.current;
    readGpuStatus();
    // Retry on the fallback pop-up, or Remove on another card, changes the
    // packs or the saved failure while this card stays mounted (#1736)
    const dispose =
      engine === "whisper"
        ? window.electronAPI?.onWhisperGpuStatusChanged?.(readGpuStatus)
        : window.electronAPI?.onOnnxGpuStatusChanged?.(readGpuStatus);
    return () => {
      owner.pack++;
      dispose?.();
    };
  }, [active, engine, readGpuStatus]);

  useEffect(() => {
    if (!gpuDownloading || !gpuBackend) return;
    const subscribe =
      engine === "whisper"
        ? gpuBackend === "cuda"
          ? window.electronAPI?.onCudaDownloadProgress
          : window.electronAPI?.onVulkanWhisperDownloadProgress
        : window.electronAPI?.onOnnxCudaDownloadProgress;
    return subscribe?.((data) => setGpuProgress(data));
  }, [engine, gpuDownloading, gpuBackend]);

  useEffect(() => {
    if (!gpuResumedDownload || !gpuBackend) return;
    let cancelled = false;
    const id = setInterval(async () => {
      const request = ++gpuRequests.current.pack;
      try {
        if (engine === "whisper") {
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
              prev && prev.backend === backendDisplayName(gpuBackend) ? null : prev
            );
          }
          return;
        }
        const onnx = await window.electronAPI?.getOnnxGpuStatus?.();
        const status = onnx?.cuda;
        if (cancelled || request !== gpuRequests.current.pack || !status || status.downloading)
          return;
        setGpuResumedDownload(false);
        setGpuDownloading(false);
        setGpuDownloaded(status.downloaded);
        setGpuFailed(!!status.gpuFailed);
        setGpuFailReason(status.gpuFailReason ?? null);
        setGpuNeedsUpdate(!!status.needsUpdate);
        if (status.downloaded) {
          setGpuRemoveFailure((prev) => (prev && prev.backend === "CUDA" ? null : prev));
        }
      } catch {}
    }, 1000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [engine, gpuResumedDownload, gpuBackend]);

  // Live server state: "GPU acceleration active" reflects what the server is
  // actually running on, not just that a pack is on disk (a crashed GPU server
  // silently falls back to CPU). Faster poll while an activation is in flight.
  // Polls again at once when a re-read switches the card to another pack.
  useEffect(() => {
    if (!active || !gpuDownloaded || (!visible && !gpuActivating) || gpuDownloading) return;
    let cancelled = false;
    const poll = () => {
      const request = ++gpuRequests.current.status;
      if (engine === "whisper") {
        window.electronAPI
          ?.whisperServerStatus?.()
          .then((status) => {
            if (cancelled || request !== gpuRequests.current.status) return;
            setGpuActive(!!status?.gpuAccelerated);
            if (status?.gpuAccelerated) setGpuActivating(false);
          })
          .catch(() => {});
        return;
      }
      window.electronAPI
        ?.parakeetServerStatus?.()
        .then((status) => {
          if (cancelled || request !== gpuRequests.current.status) return;
          const isOnnxGpu = !!status?.gpuAccelerated && status?.backend === "onnx-runtime";
          setGpuActive(isOnnxGpu);
          if (isOnnxGpu) setGpuActivating(false);
        })
        .catch(() => {});
    };
    poll();
    const id = setInterval(poll, gpuActivating ? 1000 : 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [active, engine, gpuDownloaded, gpuActivating, visible, gpuDownloading, gpuBackend]);

  // Safety valve: a Vulkan/CUDA cold start can take up to ~2 minutes (see #698);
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
    if (engine === "whisper") {
      const disposeCuda = window.electronAPI?.onCudaFallbackNotification?.(onFallback);
      const disposeVulkan = window.electronAPI?.onGpuFallbackNotification?.(onFallback);
      return () => {
        owner.action++;
        owner.pack++;
        disposeCuda?.();
        disposeVulkan?.();
      };
    }
    const disposeOnnx = window.electronAPI?.onOnnxGpuFallbackNotification?.(onFallback);
    return () => {
      owner.action++;
      owner.pack++;
      disposeOnnx?.();
    };
  }, [engine, readGpuStatus]);

  const handleGpuEnable = async () => {
    if (gpuDeletingRef.current) return;
    const action = ++gpuRequests.current.action;
    const fallback = gpuRequests.current.fallback;
    gpuRequests.current.status++;
    gpuRequests.current.pack++;
    setGpuDownloadError(null);
    setGpuRemoveFailure(null);

    if (engine === "onnx" && gpuBackend === "dml") {
      try {
        const result = await window.electronAPI?.setOnnxDmlEnabled?.(true);
        if (action !== gpuRequests.current.action) return;
        gpuRequests.current.status++;
        gpuRequests.current.pack++;
        if (result?.success) {
          setGpuDownloaded(true);
          setGpuNeedsUpdate(false);
          if (fallback === gpuRequests.current.fallback) {
            setGpuFailed(false);
            setGpuActivating(!!result.willRestart);
          }
        } else if (result) {
          setGpuDownloadError(result.error ?? "");
        }
      } catch (error) {
        logger.error("Failed to enable DirectML acceleration", error);
      }
      return;
    }

    setGpuDownloading(true);
    setGpuResumedDownload(false);
    gpuDownloadCancelledRef.current = false;
    try {
      const result =
        engine === "whisper"
          ? gpuBackend === "cuda"
            ? await window.electronAPI?.downloadCudaWhisperBinary?.()
            : await window.electronAPI?.downloadVulkanWhisperBinary?.()
          : await window.electronAPI?.downloadOnnxCudaPack?.();
      if (action !== gpuRequests.current.action) return;
      gpuRequests.current.status++;
      gpuRequests.current.pack++;
      if (result?.success) {
        setGpuDownloaded(true);
        setGpuNeedsUpdate(false);
        if (fallback === gpuRequests.current.fallback) {
          setGpuFailed(false);
          // Main reloads the server with the new backend only when one is loaded;
          // otherwise the pack simply engages on the next dictation.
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
    const result =
      engine === "whisper"
        ? await window.electronAPI?.whisperGpuRetry?.()
        : await window.electronAPI?.onnxGpuRetry?.();
    if (action !== gpuRequests.current.action || fallback !== gpuRequests.current.fallback) return;
    gpuRequests.current.status++;
    setGpuActivating(!!result?.willRestart);
  };

  const handleGpuRemove = async () => {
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
      if (engine === "onnx" && gpuBackend === "dml") {
        const result = await window.electronAPI?.setOnnxDmlEnabled?.(false);
        if (action !== gpuRequests.current.action) return;
        if (result?.success && gpuRequests.current.pack === packRequest) {
          setGpuDownloaded(false);
          setGpuFailed(false);
          setGpuFailReason(null);
          setGpuNeedsUpdate(false);
          setGpuDownloadError(null);
          setGpuActivating(false);
          setGpuActive(false);
        }
        return;
      }

      const result =
        engine === "whisper"
          ? gpuBackend === "cuda"
            ? await window.electronAPI?.deleteCudaWhisperBinary?.()
            : await window.electronAPI?.deleteVulkanWhisperBinary?.()
          : await window.electronAPI?.deleteOnnxCudaPack?.();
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
    if (engine === "whisper") {
      if (gpuBackend === "cuda") await window.electronAPI?.cancelCudaWhisperDownload?.();
      else await window.electronAPI?.cancelVulkanWhisperDownload?.();
    } else {
      await window.electronAPI?.cancelOnnxCudaDownload?.();
    }
    if (action === gpuRequests.current.action) setGpuDownloading(false);
  };

  const handleGpuDismiss = () => setGpuDismissed(true);

  return {
    engine,
    gpuBackend,
    gpuBackendName,
    isBundledToggle,
    gpuDownloaded,
    gpuDownloading,
    gpuProgress,
    gpuDismissed,
    gpuFailed,
    gpuFailReason,
    gpuNeedsUpdate,
    gpuDownloadError,
    gpuRemoveFailure,
    gpuDeleting,
    gpuActivating,
    gpuActive,
    handleGpuEnable,
    handleGpuRetry,
    handleGpuRemove,
    handleGpuCancel,
    handleGpuDismiss,
  };
}

export function renderTranscriptionGpuCard(
  state: TranscriptionGpuCardState,
  t: (key: string, opts?: Record<string, unknown>) => string
): ReactNode {
  const {
    gpuBackend,
    gpuBackendName,
    isBundledToggle,
    gpuDownloaded,
    gpuDownloading,
    gpuProgress,
    gpuDismissed,
    gpuFailed,
    gpuFailReason,
    gpuNeedsUpdate,
    gpuDownloadError,
    gpuRemoveFailure,
    gpuDeleting,
    gpuActivating,
    gpuActive,
    handleGpuEnable,
    handleGpuRetry,
    handleGpuRemove,
    handleGpuCancel,
    handleGpuDismiss,
  } = state;

  const removeLabel = isBundledToggle ? t("gpu.disable") : t("gpu.remove");
  const gpuRemoveFailureBody = gpuRemoveFailure && (
    <>
      <p>{t("gpu.removeFailed", { backend: gpuRemoveFailure.backend })}</p>
      <p dir="ltr" className="mt-1 break-all font-mono text-[11px] text-secondary select-text">
        {gpuRemoveFailure.path}
      </p>
    </>
  );

  return (
    <>
      {gpuDownloading && (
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

      {!gpuDismissed && !gpuDownloading && gpuBackend && (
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
                onRemove={handleGpuRemove}
                removeLabel={removeLabel}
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
                  onClick={handleGpuRemove}
                  disabled={gpuDeleting}
                  size="sm"
                  variant="ghost"
                  className="h-6 px-2 text-xs text-secondary hover:text-red"
                >
                  {removeLabel}
                </Button>
              </div>
            )
          ) : gpuNeedsUpdate ? (
            <GpuWarningRow
              title={t("gpu.redownloadNeeded")}
              description={t("gpu.redownloadNeededDescription")}
              actionLabel={t("gpu.redownloadButton")}
              onAction={handleGpuEnable}
              onRemove={handleGpuRemove}
              removeLabel={removeLabel}
              disabled={gpuDeleting}
            />
          ) : (
            <div className="flex items-start gap-2.5">
              <Zap size={13} className="text-brand-solid shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="text-xs font-medium text-primary">{t("gpu.transcriptionBanner")}</p>
                <p className="mt-0.5 text-xs leading-snug text-secondary">
                  {t(backendDescriptionKey(gpuBackend))}
                </p>
                <div className="flex items-center gap-2 mt-1.5">
                  <Button
                    onClick={handleGpuEnable}
                    disabled={gpuDeleting}
                    size="sm"
                    variant="default"
                    className="h-6 px-2.5 text-xs"
                  >
                    {t("gpu.enableBackend", { backend: gpuBackendName })}
                  </Button>
                  <button
                    onClick={handleGpuDismiss}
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

      {!gpuDownloading && (gpuDismissed || !gpuBackend) && gpuRemoveFailureBody && (
        <div className="rounded-md border border-default bg-surface-secondary p-2.5 text-xs leading-snug text-red">
          {gpuRemoveFailureBody}
        </div>
      )}
    </>
  );
}

export function TranscriptionGpuCard({
  engine,
  active = true,
}: {
  engine: TranscriptionGpuEngine;
  active?: boolean;
}) {
  const { t } = useTranslation();
  const state = useTranscriptionGpuCard(engine, active);
  return <>{renderTranscriptionGpuCard(state, t)}</>;
}
