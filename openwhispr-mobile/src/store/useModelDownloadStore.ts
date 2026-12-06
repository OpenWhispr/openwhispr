import { create } from 'zustand';
import * as FileSystem from 'expo-file-system/legacy';
import { LocalWhisperService } from '../services/transcription/LocalWhisperService';
import { LocalGigaamService } from '../services/transcription/LocalGigaamService';
import { LocalParakeetService } from '../services/transcription/LocalParakeetService';
import { LOCAL_MODEL_SIZE_BYTES, type LocalModelKey } from '../lib/localModelCatalog';
import { useConfigStore } from './useConfigStore';

export type { LocalModelKey } from '../lib/localModelCatalog';

// 'preparing' = Parakeet's post-download load, where CoreML's one-time ANE compile happens.
// It's part of the download flow on purpose so a dictation tap never pays that wait.
export type ModelDownloadStatus = 'idle' | 'downloading' | 'preparing' | 'completed' | 'error';

export interface ModelDownloadEntry {
  status: ModelDownloadStatus;
  progress: number;
  error?: string;
}

interface ModelDownloadState {
  downloads: Record<LocalModelKey, ModelDownloadEntry>;
  /** Monotonic counter of finished downloads — a change-signal for readiness refreshes. */
  completedCount: number;
  startDownload: (key?: LocalModelKey) => Promise<void>;
  cancelDownload: (key: LocalModelKey) => Promise<void>;
  cancelActiveDownloads: (except?: LocalModelKey) => Promise<void>;
  reset: (key?: LocalModelKey) => void;
}

const idleEntry = (): ModelDownloadEntry => ({ status: 'idle', progress: 0, error: undefined });

const isActive = (entry: ModelDownloadEntry): boolean =>
  entry.status === 'downloading' || entry.status === 'preparing';

const idleDownloads = (): Record<LocalModelKey, ModelDownloadEntry> => ({
  'whisper-base': idleEntry(),
  'parakeet-v2': idleEntry(),
  'parakeet-v3': idleEntry(),
  'gigaam-v4-ctc': idleEntry(),
});

// Downloads leave ~20% of the model size as headroom so finishing one doesn't wedge the device
// at 0 bytes free.
const FREE_SPACE_HEADROOM = 0.2;

export const useModelDownloadStore = create<ModelDownloadState>((set, get) => {
  const requestIds: Record<LocalModelKey, number> = {
    'whisper-base': 0,
    'parakeet-v2': 0,
    'parakeet-v3': 0,
    'gigaam-v4-ctc': 0,
  };

  const beginRequest = (key: LocalModelKey): number => {
    requestIds[key] += 1;
    return requestIds[key];
  };

  const isCurrentRequest = (key: LocalModelKey, requestId: number): boolean =>
    requestIds[key] === requestId;

  const patchEntry = (
    key: LocalModelKey,
    entry: Partial<ModelDownloadEntry>,
    requestId?: number,
  ): void => {
    if (requestId !== undefined && !isCurrentRequest(key, requestId)) return;
    set((state) => ({
      downloads: { ...state.downloads, [key]: { ...state.downloads[key], ...entry } },
    }));
  };

  const markCompleted = (key: LocalModelKey, requestId: number): void => {
    if (!isCurrentRequest(key, requestId)) return;
    set((state) => ({
      completedCount: state.completedCount + 1,
      downloads: {
        ...state.downloads,
        [key]: { status: 'completed', progress: 1, error: undefined },
      },
    }));
    if (key === 'parakeet-v2' || key === 'parakeet-v3') {
      // A completed Parakeet download permanently satisfies the "faster model available"
      // nudge — even if the model is later deleted to free space.
      useConfigStore
        .getState()
        .updateConfig({ parakeetUpgradeNudgeDismissedAt: new Date().toISOString() })
        .catch(() => undefined);
    }
  };

  const downloadWhisper = async (key: LocalModelKey, requestId: number): Promise<void> => {
    if (!LocalWhisperService.isAvailable()) {
      patchEntry(
        key,
        {
          status: 'error',
          error:
            'Local Whisper is not available. Build the app with `npx expo run:ios` to enable Local Mode.',
        },
        requestId,
      );
      return;
    }
    patchEntry(key, { status: 'downloading', progress: 0, error: undefined }, requestId);
    try {
      await LocalWhisperService.downloadModel('base', (progress) =>
        patchEntry(key, { progress }, requestId),
      );
      markCompleted(key, requestId);
    } catch (error) {
      patchEntry(key, { status: 'error', error: (error as Error).message }, requestId);
    }
  };

  const hasDiskSpace = async (
    key: LocalModelKey,
    stagedBytes: number,
    requestId: number,
  ): Promise<boolean> => {
    const nominalBytes = LOCAL_MODEL_SIZE_BYTES[key];
    const requiredBytes =
      Math.max(nominalBytes - stagedBytes, 0) + nominalBytes * FREE_SPACE_HEADROOM;
    const freeBytes = await FileSystem.getFreeDiskStorageAsync().catch(() => null);
    // Don't start a transfer when cancellation landed during the disk checks.
    if (!isCurrentRequest(key, requestId)) return false;
    if (freeBytes === null || freeBytes >= requiredBytes) return true;
    const requiredMb = Math.round(requiredBytes / (1024 * 1024));
    patchEntry(
      key,
      {
        status: 'error',
        error: `Not enough free space — this model needs about ${requiredMb} MB. Free up storage and try again.`,
      },
      requestId,
    );
    return false;
  };

  const downloadGigaam = async (key: LocalModelKey, requestId: number): Promise<void> => {
    patchEntry(key, { status: 'downloading', progress: 0, error: undefined }, requestId);
    try {
      const stagedBytes = await LocalGigaamService.stagedDownloadBytes().catch(() => 0);
      if (!(await hasDiskSpace(key, stagedBytes, requestId))) return;
      await LocalGigaamService.downloadModel((progress) =>
        patchEntry(key, { progress }, requestId),
      );
      markCompleted(key, requestId);
    } catch (error) {
      patchEntry(key, { status: 'error', error: (error as Error).message }, requestId);
    }
  };

  const downloadParakeet = async (
    key: LocalModelKey,
    version: 'v2' | 'v3',
    requestId: number,
  ): Promise<void> => {
    if (!LocalParakeetService.isAvailable()) {
      patchEntry(
        key,
        {
          status: 'error',
          error: 'Parakeet needs a native iOS build. Run the app with `npx expo run:ios`.',
        },
        requestId,
      );
      return;
    }
    patchEntry(key, { status: 'downloading', progress: 0, error: undefined }, requestId);
    try {
      // A resumed download only needs disk space for the files that weren't staged yet.
      const stagedBytes = await LocalParakeetService.stagedDownloadBytes(version).catch(() => 0);
      if (!(await hasDiskSpace(key, stagedBytes, requestId))) return;

      await LocalParakeetService.downloadModel(version, (progress) =>
        patchEntry(key, { progress }, requestId),
      );
      if (!isCurrentRequest(key, requestId)) return;
      patchEntry(key, { status: 'preparing', progress: 1 }, requestId);
      await LocalParakeetService.prepare(version);
      markCompleted(key, requestId);
    } catch (error) {
      patchEntry(key, { status: 'error', error: (error as Error).message }, requestId);
    }
  };

  return {
    downloads: idleDownloads(),
    completedCount: 0,

    startDownload: async (key = 'whisper-base') => {
      if (Object.values(get().downloads).some(isActive)) {
        return;
      }
      const requestId = beginRequest(key);
      if (key === 'whisper-base') {
        await downloadWhisper(key, requestId);
      } else if (key === 'gigaam-v4-ctc') {
        await downloadGigaam(key, requestId);
      } else {
        await downloadParakeet(key, key === 'parakeet-v2' ? 'v2' : 'v3', requestId);
      }
    },

    cancelDownload: async (key) => {
      const status = get().downloads[key].status;
      // Invalidate first so progress/completion/error callbacks racing cancellation are ignored.
      const requestId = beginRequest(key);
      try {
        if (key === 'whisper-base') {
          await LocalWhisperService.cancelModelDownload('base');
        } else if (key === 'gigaam-v4-ctc') {
          await LocalGigaamService.cancelModelDownload();
        } else {
          await LocalParakeetService.cancelModelDownload(key === 'parakeet-v2' ? 'v2' : 'v3');
          // If the transfer already completed and CoreML preparation started, remove the newly
          // downloaded model as well; choosing “Don't use Private” should reclaim that storage.
          if (status === 'preparing') {
            await LocalParakeetService.deleteModel(key === 'parakeet-v2' ? 'v2' : 'v3');
          }
        }
      } catch {
        // Cancellation is best-effort at the native transport boundary. The user's mode switch
        // must still proceed, and the invalidated request id prevents stale callbacks from
        // restoring a completed/error state in the UI.
      } finally {
        patchEntry(key, idleEntry(), requestId);
      }
    },

    cancelActiveDownloads: async (except) => {
      const { downloads, cancelDownload } = get();
      const active = (Object.keys(downloads) as LocalModelKey[]).filter(
        (key) => key !== except && isActive(downloads[key]),
      );
      await Promise.all(active.map(cancelDownload));
    },

    reset: (key) => {
      if (key) {
        beginRequest(key);
      } else {
        (Object.keys(requestIds) as LocalModelKey[]).forEach(beginRequest);
      }
      set((state) => ({
        downloads: key ? { ...state.downloads, [key]: idleEntry() } : idleDownloads(),
      }));
    },
  };
});
