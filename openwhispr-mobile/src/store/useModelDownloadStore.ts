import { Platform } from 'react-native';
import { create } from 'zustand';
import * as FileSystem from 'expo-file-system/legacy';
import { LocalParakeetService } from '../services/transcription/LocalParakeetService';
import { LocalCohereService } from '../services/transcription/LocalCohereService';
import { LocalCleanupModelService } from '../services/reasoning/LocalCleanupModelService';
import type { ParakeetVersion } from '../../modules/parakeet-asr/src';
import { LOCAL_MODEL_SIZE_BYTES, type LocalModelKey } from '../lib/localModelCatalog';

function getLocalWhisperService(): typeof import('../services/transcription/LocalWhisperService').LocalWhisperService {
  return (
    require('../services/transcription/LocalWhisperService') as typeof import('../services/transcription/LocalWhisperService')
  ).LocalWhisperService;
}
import {
  isLocalCleanupModelKey,
  LOCAL_CLEANUP_MODEL_SPECS,
  type LocalCleanupModelKey,
} from '../lib/localCleanupCatalog';
import { parakeetVersionForLocalModelKey } from '../services/transcription/localEngine';
import { useConfigStore } from './useConfigStore';

export type { LocalModelKey } from '../lib/localModelCatalog';
export type { LocalCleanupModelKey } from '../lib/localCleanupCatalog';
export type DownloadableModelKey = LocalModelKey | LocalCleanupModelKey;

// 'preparing' = post-download native load (CoreML ANE compile for Ribbon 1 / Parakeet, or ONNX
// session warm-up for Cohere). Part of the download flow so a dictation tap never pays that wait.
export type ModelDownloadStatus = 'idle' | 'downloading' | 'preparing' | 'completed' | 'error';

export interface ModelDownloadEntry {
  status: ModelDownloadStatus;
  progress: number;
  error?: string;
}

interface ModelDownloadState {
  downloads: Record<DownloadableModelKey, ModelDownloadEntry>;
  /** Monotonic counter of finished downloads — a change-signal for readiness refreshes. */
  completedCount: number;
  startDownload: (key?: DownloadableModelKey) => Promise<void>;
  cancelDownload: (key: DownloadableModelKey) => Promise<void>;
  cancelActiveDownloads: (except?: DownloadableModelKey) => Promise<void>;
  reset: (key?: DownloadableModelKey) => void;
}

const idleEntry = (): ModelDownloadEntry => ({ status: 'idle', progress: 0, error: undefined });

export const isActiveDownload = (entry: ModelDownloadEntry): boolean =>
  entry.status === 'downloading' || entry.status === 'preparing';

const idleDownloads = (): Record<DownloadableModelKey, ModelDownloadEntry> => ({
  'openwhispr-ribbon-1': idleEntry(),
  'parakeet-v2': idleEntry(),
  'parakeet-v3': idleEntry(),
  'cohere-transcribe-2.0-nano': idleEntry(),
  'whisper-base': idleEntry(),
  'openwhispr-text-edit-0.8b-v1-q8_0': idleEntry(),
  'openwhispr-text-edit-2b-v1-q4_k_m': idleEntry(),
  'openwhispr-text-edit-4b-v1-q4_k_m': idleEntry(),
});

// Downloads leave ~20% of the model size as headroom so finishing one doesn't wedge the device
// at 0 bytes free.
const FREE_SPACE_HEADROOM = 0.2;
// Ribbon 1 stages archive.zip before streaming extraction into its unpacked CoreML folder.
export const RIBBON_1_ZIP_BYTES = 556_001_729;
// Cohere's packed download. A packed file stays in staging until its unpacked copy is verified, so
// the peak is the files restored so far plus one packed file and its unpacked copy. Which file is
// the largest is only known from the manifest, so the whole packed download bounds it.
const COHERE_PACKED_BYTES = 285_000_000;

function requiredFreeBytes(
  key: DownloadableModelKey,
  nominalBytes: number,
  stagedBytes: number,
): number {
  if (key === 'openwhispr-ribbon-1') {
    return Math.max(RIBBON_1_ZIP_BYTES - stagedBytes, 0) + nominalBytes * (1 + FREE_SPACE_HEADROOM);
  }
  if (key === 'cohere-transcribe-2.0-nano') {
    return Math.max(nominalBytes + COHERE_PACKED_BYTES - stagedBytes, 0);
  }
  // Files a previous attempt already staged are reused, so they aren't needed a second time.
  // Demanding the full model size again would lock a phone with, say, 600 MB free out of ever
  // finishing a download that is already most of the way there.
  return Math.max(nominalBytes - stagedBytes, 0) + nominalBytes * FREE_SPACE_HEADROOM;
}

function nativeRebuildCommand(): string {
  return Platform.OS === 'ios' ? 'npx expo run:ios' : 'npx expo run:android';
}

export const useModelDownloadStore = create<ModelDownloadState>((set, get) => {
  const requestIds: Record<DownloadableModelKey, number> = {
    'openwhispr-ribbon-1': 0,
    'parakeet-v2': 0,
    'parakeet-v3': 0,
    'cohere-transcribe-2.0-nano': 0,
    'whisper-base': 0,
    'openwhispr-text-edit-0.8b-v1-q8_0': 0,
    'openwhispr-text-edit-2b-v1-q4_k_m': 0,
    'openwhispr-text-edit-4b-v1-q4_k_m': 0,
  };

  // Native cancels still cleaning up, by model. A row goes idle the moment it is cancelled; a
  // restart of the same model waits here so the cleanup's delete can't take the new download.
  const cancels = new Map<DownloadableModelKey, Promise<void>>();

  const beginRequest = (key: DownloadableModelKey): number => {
    requestIds[key] += 1;
    return requestIds[key];
  };

  const isCurrentRequest = (key: DownloadableModelKey, requestId: number): boolean =>
    requestIds[key] === requestId;

  const patchEntry = (
    key: DownloadableModelKey,
    entry: Partial<ModelDownloadEntry>,
    requestId?: number,
  ): void => {
    if (requestId !== undefined && !isCurrentRequest(key, requestId)) return;
    set((state) => ({
      downloads: { ...state.downloads, [key]: { ...state.downloads[key], ...entry } },
    }));
  };

  const markCompleted = (key: DownloadableModelKey, requestId: number): void => {
    if (!isCurrentRequest(key, requestId)) return;
    set((state) => ({
      completedCount: state.completedCount + 1,
      downloads: {
        ...state.downloads,
        [key]: { status: 'completed', progress: 1, error: undefined },
      },
    }));
    if (
      key === 'openwhispr-ribbon-1' ||
      key === 'parakeet-v2' ||
      key === 'parakeet-v3' ||
      key === 'cohere-transcribe-2.0-nano'
    ) {
      // A completed fast local speech download answers the "faster model available" nudge. The
      // nudge honours the dismissal only while an installed model covers the user's languages.
      useConfigStore
        .getState()
        .updateConfig({ parakeetUpgradeNudgeDismissedAt: new Date().toISOString() })
        .catch(() => undefined);
    }
  };

  const checkFreeSpace = async (
    key: DownloadableModelKey,
    nominalBytes: number,
    stagedBytes: number,
    requestId: number,
  ): Promise<boolean> => {
    const requiredBytes = requiredFreeBytes(key, nominalBytes, stagedBytes);
    const freeBytes = await FileSystem.getFreeDiskStorageAsync().catch(() => null);
    // A cancel that landed during those reads must not be followed by the transfer plus prepare()
    // running behind an idle row.
    if (!isCurrentRequest(key, requestId)) return false;
    if (freeBytes !== null && freeBytes < requiredBytes) {
      const requiredMb = Math.round(requiredBytes / (1024 * 1024));
      patchEntry(
        key,
        {
          status: 'error',
          error: `Not enough free space — this model needs about ${requiredMb} MB free. Free up storage and try again.`,
        },
        requestId,
      );
      return false;
    }
    return true;
  };

  const downloadWhisper = async (key: LocalModelKey, requestId: number): Promise<void> => {
    const LocalWhisperService = getLocalWhisperService();
    if (!LocalWhisperService.isAvailable()) {
      patchEntry(
        key,
        {
          status: 'error',
          error: `Local Whisper is not available. Build the app with \`${nativeRebuildCommand()}\` to enable Local Mode.`,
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

  const downloadParakeet = async (
    key: LocalModelKey,
    version: ParakeetVersion,
    requestId: number,
  ): Promise<void> => {
    if (!LocalParakeetService.isAvailable()) {
      patchEntry(
        key,
        {
          status: 'error',
          error: 'This model needs a native iOS build. Run the app with `npx expo run:ios`.',
        },
        requestId,
      );
      return;
    }
    patchEntry(key, { status: 'downloading', progress: 0, error: undefined }, requestId);
    try {
      const nominalBytes = LOCAL_MODEL_SIZE_BYTES[key];
      const stagedBytes = await LocalParakeetService.stagedDownloadBytes(version).catch(() => 0);
      if (!(await checkFreeSpace(key, nominalBytes, stagedBytes, requestId))) return;

      await LocalParakeetService.downloadModel(version, (progress) =>
        patchEntry(key, { progress }, requestId),
      );
      if (!isCurrentRequest(key, requestId)) return;
      patchEntry(key, { status: 'preparing', progress: 1 }, requestId);
      await LocalParakeetService.prepare(version);
      if (!isCurrentRequest(key, requestId)) return;
      markCompleted(key, requestId);
    } catch (error) {
      patchEntry(key, { status: 'error', error: (error as Error).message }, requestId);
    }
  };

  const downloadCohere = async (requestId: number): Promise<void> => {
    const key: LocalModelKey = 'cohere-transcribe-2.0-nano';
    if (!LocalCohereService.isAvailable()) {
      patchEntry(
        key,
        {
          status: 'error',
          error:
            'Cohere Transcribe 2 Nano needs a native iOS build. Run the app with `npx expo run:ios`.',
        },
        requestId,
      );
      return;
    }
    patchEntry(key, { status: 'downloading', progress: 0, error: undefined }, requestId);
    try {
      const nominalBytes = LOCAL_MODEL_SIZE_BYTES[key];
      const stagedBytes = await LocalCohereService.stagedDownloadBytes().catch(() => 0);
      if (!(await checkFreeSpace(key, nominalBytes, stagedBytes, requestId))) return;

      await LocalCohereService.downloadModel((progress) =>
        patchEntry(key, { progress }, requestId),
      );
      if (!isCurrentRequest(key, requestId)) return;
      patchEntry(key, { status: 'preparing', progress: 1 }, requestId);
      await LocalCohereService.prepare();
      if (!isCurrentRequest(key, requestId)) return;
      markCompleted(key, requestId);
    } catch (error) {
      patchEntry(key, { status: 'error', error: (error as Error).message }, requestId);
    }
  };

  const downloadCleanup = async (key: LocalCleanupModelKey, requestId: number): Promise<void> => {
    if (!LocalCleanupModelService.isAvailable()) {
      patchEntry(
        key,
        {
          status: 'error',
          error: `On-device cleanup models need a native build. Run the app with \`${nativeRebuildCommand()}\`.`,
        },
        requestId,
      );
      return;
    }
    patchEntry(key, { status: 'downloading', progress: 0, error: undefined }, requestId);
    try {
      const nominalBytes = LOCAL_CLEANUP_MODEL_SPECS[key].sizeBytes;
      const stagedBytes = await LocalCleanupModelService.stagedDownloadBytes(key).catch(() => 0);
      if (!(await checkFreeSpace(key, nominalBytes, stagedBytes, requestId))) return;

      await LocalCleanupModelService.downloadModel(key, (progress) =>
        patchEntry(key, { progress }, requestId),
      );
      markCompleted(key, requestId);
    } catch (error) {
      patchEntry(key, { status: 'error', error: (error as Error).message }, requestId);
    }
  };

  return {
    downloads: idleDownloads(),
    completedCount: 0,

    startDownload: async (key = 'whisper-base') => {
      if (Object.values(get().downloads).some(isActiveDownload)) {
        return;
      }
      const requestId = beginRequest(key);
      const cancelling = cancels.get(key);
      if (cancelling) {
        patchEntry(key, { status: 'downloading', progress: 0, error: undefined }, requestId);
        await cancelling;
        if (!isCurrentRequest(key, requestId)) return;
      }
      if (isLocalCleanupModelKey(key)) {
        await downloadCleanup(key, requestId);
        return;
      }
      if (key === 'whisper-base') {
        await downloadWhisper(key, requestId);
        return;
      }
      if (key === 'cohere-transcribe-2.0-nano') {
        await downloadCohere(requestId);
        return;
      }
      const version = parakeetVersionForLocalModelKey(key);
      if (version) {
        await downloadParakeet(key, version, requestId);
      }
    },

    cancelDownload: (key) => {
      const status = get().downloads[key].status;
      // Invalidate first so progress/completion/error callbacks racing cancellation are ignored,
      // and free the row at once: the cleanup below can queue behind a minute of CoreML compile.
      beginRequest(key);
      patchEntry(key, idleEntry());
      const pending = cancels.get(key);
      if (pending) return pending;

      const cleanup = (async () => {
        try {
          if (isLocalCleanupModelKey(key)) {
            await LocalCleanupModelService.cancelModelDownload(key);
          } else if (key === 'whisper-base') {
            await getLocalWhisperService().cancelModelDownload('base');
          } else if (key === 'cohere-transcribe-2.0-nano') {
            await LocalCohereService.cancelModelDownload();
            // The transfer already completed and preparation started: remove the downloaded
            // model as well, since choosing "Don't use Private" should reclaim that storage.
            if (status === 'preparing') {
              await LocalCohereService.deleteModel();
            }
          } else {
            const version = parakeetVersionForLocalModelKey(key);
            if (version) {
              await LocalParakeetService.cancelModelDownload(version);
              if (status === 'preparing') {
                await LocalParakeetService.deleteModel(version);
              }
            }
          }
        } catch {
          // Cancellation is best-effort at the native transport boundary. The user's mode switch
          // must still proceed, and the invalidated request id prevents stale callbacks from
          // restoring a completed/error state in the UI.
        } finally {
          cancels.delete(key);
        }
      })();
      cancels.set(key, cleanup);
      return cleanup;
    },

    cancelActiveDownloads: async (except) => {
      const { downloads, cancelDownload } = get();
      const active = (Object.keys(downloads) as DownloadableModelKey[]).filter(
        (key) => key !== except && isActiveDownload(downloads[key]),
      );
      await Promise.all(active.map(cancelDownload));
    },

    reset: (key) => {
      if (key) {
        beginRequest(key);
      } else {
        (Object.keys(requestIds) as DownloadableModelKey[]).forEach(beginRequest);
      }
      set((state) => ({
        downloads: key ? { ...state.downloads, [key]: idleEntry() } : idleDownloads(),
      }));
    },
  };
});
