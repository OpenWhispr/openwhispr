import { create } from "zustand";
import i18n from "../i18n";
import { transcribeFileWithSpeakers } from "../services/fileTranscription";
import type { FileTranscriptionConfig, DiarizationSettings } from "../services/fileTranscription";
import {
  DOWNLOAD_ERROR_KEYS,
  isUploadPolicyRefusal,
  transcriptionErrorKey,
  uploadRestrictionKey,
} from "../components/notes/shared";
import { subscribeAccountLeft } from "../lib/authRequestContext";
import type { NoteWriteGuard } from "../types/electron";
import { saveUploadNote, uploadTitleFallback } from "../services/uploadNotes";
import { getSettings } from "./settingsStore";
import {
  isAudioFeatureAllowed,
  isAudioFeatureDenied,
  isTranscriptionContextAllowed,
  transcriptionChoiceRefusal,
} from "./policyRules";
import { usePolicyStore } from "./policyStore";
import { isManagedTranscriptionActive } from "../services/managedTranscription";
import { captureInferenceOwner } from "./enterpriseIdentityStore";
import { describeProviderError } from "../utils/describeProviderError";

export type QueueItemStatus = "queued" | "downloading" | "transcribing" | "done" | "error";

export interface QueueItem {
  id: string;
  source: "file" | "url";
  name: string;
  path: string;
  url?: string;
  sizeBytes: number;
  status: QueueItemStatus;
  progress: number;
  error?: string;
  // Transcription completed but parts of the audio failed (e.g. failed chunks).
  warning?: boolean;
  // Transcription completed, but requested speaker labels could not be applied.
  diarizationWarning?: boolean;
  noteId?: number;
  tempPath?: string;
  // The current run stopped here. An explicit retry starts with fresh policy and credentials.
  retryOnNextRun?: boolean;
}

export interface TranscribeOptions {
  transcription: FileTranscriptionConfig;
  folderId: number | null;
  // Returns an i18n key under notes.upload.* when the file exceeds the
  // mode-aware size limit, null when acceptable.
  validateSize?: (sizeBytes: number) => string | null;
  generateTitle?: (text: string) => Promise<string | null>;
  sameTitleOwner?: () => boolean;
}

interface BatchQueueStoreState {
  queue: QueueItem[];
  isProcessing: boolean;
}

export const useBatchQueueStore = create<BatchQueueStoreState>()(() => ({
  queue: [],
  isProcessing: false,
}));

// Bumping the run id soft-cancels the drain loop; active uploads
// additionally get a true backend abort via cancel-upload-transcription. The
// orphaned run's late results are discarded on arrival while the UI unlocks
// immediately.
let runId = 0;
let activeUploadRequestId: string | null = null;
let activeUploadProgressCleanup: (() => void) | undefined;

function updateQueue(updater: (prev: QueueItem[]) => QueueItem[]) {
  useBatchQueueStore.setState((s) => ({ queue: updater(s.queue) }));
}

export function addFiles(files: Array<{ name: string; path: string; sizeBytes: number }>) {
  const items: QueueItem[] = files.map((f) => ({
    id: crypto.randomUUID(),
    source: "file" as const,
    name: f.name,
    path: f.path,
    sizeBytes: f.sizeBytes,
    status: "queued" as const,
    progress: 0,
  }));
  updateQueue((prev) => [...prev, ...items]);
  return items;
}

export function addUrls(urls: string[]) {
  const items: QueueItem[] = urls.map((url) => ({
    id: crypto.randomUUID(),
    source: "url" as const,
    name: url,
    path: "",
    url,
    sizeBytes: 0,
    status: "queued" as const,
    progress: 0,
  }));
  updateQueue((prev) => [...prev, ...items]);
  return items;
}

export function removeQueueItem(id: string) {
  updateQueue((prev) => prev.filter((item) => item.id !== id));
}

function abortRun() {
  runId++;
  activeUploadProgressCleanup?.();
  activeUploadProgressCleanup = undefined;
  if (activeUploadRequestId) {
    window.electronAPI.cancelUploadTranscription?.(activeUploadRequestId);
    activeUploadRequestId = null;
  }
  window.electronAPI.cancelUrlDownload();
}

export function cancelBatch() {
  abortRun();
  useBatchQueueStore.setState((s) => ({
    isProcessing: false,
    queue: s.queue.map((item) =>
      item.status === "done" || item.status === "error"
        ? item
        : { ...item, status: "error" as const, error: "batchCancelled" }
    ),
  }));
}

export function clearBatchQueue() {
  runId++;
  activeUploadProgressCleanup?.();
  activeUploadProgressCleanup = undefined;
  useBatchQueueStore.setState({ queue: [], isProcessing: false });
}

/**
 * Drain the queue in the background. Runs detached from React — survives
 * component unmounts and navigation so the user can browse notes mid-batch.
 */
export function processBatchQueue(
  transcribeOpts: TranscribeOptions,
  diarization: DiarizationSettings
): void {
  if (useBatchQueueStore.getState().isProcessing) return;
  const policy = usePolicyStore.getState();
  if (!isAudioFeatureAllowed(policy, "upload")) return;
  const personalSettings = isManagedTranscriptionActive() ? null : getSettings();
  if (personalSettings && !isTranscriptionContextAllowed(policy, personalSettings, "upload"))
    return;
  const run = ++runId;
  // Fence AI title generation for the whole batch to the workspace/route active
  // when the user started the batch, so queued files never adopt another workspace.
  const sameTitleOwner = transcribeOpts.sameTitleOwner ?? captureInferenceOwner("noteFormatting");
  useBatchQueueStore.setState((s) => ({
    isProcessing: true,
    queue: s.queue.map((item) =>
      item.retryOnNextRun
        ? { ...item, status: "queued", progress: 0, error: undefined, retryOnNextRun: undefined }
        : item
    ),
  }));

  const config = transcribeOpts.transcription;
  const usesSarvamKey =
    config.cloudTranscriptionProvider === "sarvam" &&
    !config.useLocalWhisper &&
    !config.isOpenWhisprCloud &&
    config.transcriptionMode !== "self-hosted";
  const snapshotApiKey = usesSarvamKey ? "" : config.getApiKey();
  const transcription: FileTranscriptionConfig = {
    ...config,
    sarvamKeyGeneration: usesSarvamKey ? null : undefined,
    sarvamMode: config.sarvamMode ?? personalSettings?.uploadSarvamMode,
    getApiKey: () => snapshotApiKey,
  };

  // Run-scoped writer: a cancelled run's late IPC results must not touch items.
  const updateItem = (id: string, updates: Partial<QueueItem>) => {
    if (run !== runId) return;
    updateQueue((prev) => prev.map((item) => (item.id === id ? { ...item, ...updates } : item)));
  };

  // Queue-wide failures leave later files pending until the user starts a fresh run.
  let retryRequired = false;
  const failItem = (id: string, error: string, failure: unknown, runWide = false) => {
    const retryOnNextRun =
      runWide ||
      isUploadPolicyRefusal(failure) ||
      (failure as { code?: string } | null)?.code === "PROVIDER_CREDENTIAL_CHANGED";
    if (retryOnNextRun) retryRequired = true;
    updateItem(id, { status: "error", error, ...(retryOnNextRun ? { retryOnNextRun } : {}) });
  };

  const processItem = async (item: QueueItem, writeGuard?: NoteWriteGuard) => {
    let filePath = item.path;
    let tempPath: string | undefined;
    let noteName = item.name;
    let sizeBytes = item.sizeBytes;
    let durationSeconds: number | null = null;

    try {
      if (item.source === "url" && item.url) {
        updateItem(item.id, { status: "downloading", progress: 0 });

        const cleanupProgress = window.electronAPI.onUrlDownloadProgress?.((data) => {
          if (data.downloadId && data.downloadId !== item.id) return;
          updateItem(item.id, {
            progress: data.percent,
            name: data.title || item.name,
          });
        });

        try {
          const res = await window.electronAPI.downloadUrlAudio(item.url, item.id);
          if (!res.success) {
            const fail = res as { success: false; error: string; code?: string };
            const key =
              fail.code === "DOWNLOAD_CANCELLED"
                ? "batchCancelled"
                : DOWNLOAD_ERROR_KEYS[fail.code || ""];
            failItem(item.id, key || fail.error, fail);
            return;
          }
          filePath = res.tempPath;
          tempPath = res.tempPath;
          noteName = res.title || item.name;
          sizeBytes = res.sizeBytes;
          durationSeconds = res.durationSeconds;
          updateItem(item.id, {
            path: res.tempPath,
            tempPath: res.tempPath,
            name: noteName,
            sizeBytes: res.sizeBytes,
          });
        } finally {
          cleanupProgress?.();
        }
      }

      if (run !== runId) return;

      const sizeError = transcribeOpts.validateSize?.(sizeBytes) ?? null;
      if (sizeError) {
        updateItem(item.id, { status: "error", error: sizeError });
        return;
      }

      updateItem(item.id, { status: "transcribing", progress: 0 });

      const requestId = crypto.randomUUID();
      activeUploadRequestId = requestId;
      let cleanupTranscriptionProgress: (() => void) | undefined;
      // Managed, local Sherpa, and Sarvam uploads report each piece as it finishes.
      if (isManagedTranscriptionActive() || usesSarvamKey || transcription.useLocalWhisper) {
        cleanupTranscriptionProgress = window.electronAPI.onUploadTranscriptionProgress?.(
          ({ chunksCompleted, chunksTotal }) => {
            if (chunksTotal > 0)
              updateItem(item.id, { progress: (chunksCompleted / chunksTotal) * 90 });
          }
        );
        activeUploadProgressCleanup = cleanupTranscriptionProgress;
      }
      const transcriptionResult = await transcribeFileWithSpeakers(
        filePath,
        transcription,
        diarization,
        durationSeconds,
        { requestId, timestamps: true, isCancelled: () => run !== runId }
      ).finally(() => {
        cleanupTranscriptionProgress?.();
        if (activeUploadProgressCleanup === cleanupTranscriptionProgress)
          activeUploadProgressCleanup = undefined;
        if (activeUploadRequestId === requestId) activeUploadRequestId = null;
      });

      if (run !== runId) return;

      if (!transcriptionResult.success || !transcriptionResult.text) {
        failItem(
          item.id,
          transcriptionErrorKey(transcriptionResult) ||
            (transcriptionResult.messageKey
              ? describeProviderError(
                  { ...transcriptionResult, message: transcriptionResult.error },
                  i18n.t
                ).description
              : undefined) ||
            transcriptionResult.error ||
            "batchTranscriptionFailed",
          transcriptionResult
        );
        return;
      }

      const finalText = transcriptionResult.text;

      // URL notes keep the video title; file notes get the same generated
      // titles as the single-file flow unless the managed note-formatting route changed.
      let noteTitle = noteName;
      if (item.source === "file") {
        const aiTitle = sameTitleOwner() ? await transcribeOpts.generateTitle?.(finalText) : null;
        if (run !== runId) return;
        noteTitle = aiTitle || uploadTitleFallback(finalText, noteName);
      }

      const noteRes = await saveUploadNote({
        title: noteTitle,
        text: finalText,
        sourceName: noteName,
        folderId: transcribeOpts.folderId,
        diarization,
        durationSeconds: transcriptionResult.durationSeconds,
        segments: transcriptionResult.segments,
        writeGuard,
      });

      if (run !== runId) return;
      if (noteRes.success && noteRes.note) {
        updateItem(item.id, {
          status: "done",
          progress: 100,
          warning: !!transcriptionResult.warning,
          diarizationWarning: !!transcriptionResult.diarizationWarning,
          noteId: noteRes.note.id,
        });
      } else if (noteRes.code === "AUTH_CONTEXT_CHANGED" || noteRes.error === "Account changed") {
        abortRun();
        clearBatchQueue();
      } else {
        updateItem(item.id, { status: "error", error: "batchSaveFailed" });
      }
    } catch (err) {
      failItem(
        item.id,
        transcriptionErrorKey(err) ||
          (err instanceof Error
            ? describeProviderError(err, i18n.t).description
            : "batchUnknownError"),
        err
      );
    } finally {
      // Nothing else owns the temp file, so delete it even for a stale run.
      if (tempPath) {
        window.electronAPI.deleteTempFile(tempPath);
      }
    }
  };

  (async () => {
    try {
      if (usesSarvamKey && personalSettings) {
        // Pin the entire run before downloading the first file. Main owns the secret.
        try {
          transcription.sarvamKeyGeneration = await window.electronAPI.getSarvamKeyGeneration();
        } catch (error) {
          const first = useBatchQueueStore
            .getState()
            .queue.find((item) => item.status === "queued");
          if (first)
            failItem(first.id, describeProviderError(error, i18n.t).description, error, true);
        }
      }
      let writeGuard: NoteWriteGuard | undefined;
      try {
        writeGuard = await window.electronAPI.getNoteWriteGuard?.();
      } catch {
        // Proceed without writeGuard if IPC lookup fails transiently.
      }
      const processed = new Set<string>();
      let next: QueueItem | undefined;
      while (
        run === runId &&
        !retryRequired &&
        (next = useBatchQueueStore
          .getState()
          .queue.find((i) => i.status === "queued" && !processed.has(i.id)))
      ) {
        processed.add(next.id);
        await processItem(next, writeGuard);
      }
    } finally {
      if (run === runId) {
        useBatchQueueStore.setState({ isProcessing: false });
      }
    }
  })();
}

// A settled verdict refusing uploads stops the run: the item in flight shows the same
// reason as the page banner, and Transcribe retries it with the rest once allowed.
usePolicyStore.subscribe((policy) => {
  if (!useBatchQueueStore.getState().isProcessing) return;
  // Only a settled verdict stops a local run; managed enterprise transcription isn't one.
  const localRefused =
    policy.status === "managed" &&
    !isManagedTranscriptionActive() &&
    !isTranscriptionContextAllowed(policy, getSettings(), "upload");
  if (!isAudioFeatureDenied(policy, "upload") && !localRefused) return;
  abortRun();
  const error = i18n.t(
    (localRefused && transcriptionChoiceRefusal(policy, getSettings(), "upload")?.messageKey) ||
      uploadRestrictionKey(policy)
  );
  useBatchQueueStore.setState((s) => ({
    isProcessing: false,
    queue: s.queue.map((item) =>
      item.status === "downloading" || item.status === "transcribing"
        ? { ...item, status: "error" as const, error, retryOnNextRun: true }
        : item
    ),
  }));
});

// The next account must not see these files, nor send the rest as its own.
subscribeAccountLeft(() => {
  if (useBatchQueueStore.getState().queue.length === 0) return;
  abortRun();
  clearBatchQueue();
});

// Same composed shape the queue UI consumed when this lived in a hook.
export function useBatchQueue() {
  const { queue, isProcessing } = useBatchQueueStore();

  return {
    queue,
    isProcessing,
    hasQueue: queue.length > 0,
    completedCount: queue.filter((i) => i.status === "done").length,
    failedCount: queue.filter((i) => i.status === "error").length,
    totalCount: queue.length,
    // Include the item that stopped the previous run.
    hasPending: queue.some((i) => i.status === "queued" || i.retryOnNextRun),
    addFiles,
    addUrls,
    removeItem: removeQueueItem,
    cancelAll: cancelBatch,
    clearQueue: clearBatchQueue,
    processQueue: processBatchQueue,
  };
}
