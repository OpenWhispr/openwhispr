jest.mock('@/services/transcription/LocalWhisperService', () => ({
  LocalWhisperService: {
    isAvailable: jest.fn(() => true),
    downloadModel: jest.fn(async () => undefined),
    cancelModelDownload: jest.fn(async () => undefined),
  },
}));
jest.mock('@/services/transcription/LocalParakeetService', () => ({
  LocalParakeetService: {
    isAvailable: jest.fn(() => true),
    downloadModel: jest.fn(async () => undefined),
    cancelModelDownload: jest.fn(async () => undefined),
    deleteModel: jest.fn(async () => undefined),
    prepare: jest.fn(async () => undefined),
    stagedDownloadBytes: jest.fn(async () => 0),
  },
}));
jest.mock('@/services/transcription/LocalCohereService', () => ({
  LocalCohereService: {
    isAvailable: jest.fn(() => true),
    downloadModel: jest.fn(async () => undefined),
    cancelModelDownload: jest.fn(async () => undefined),
    deleteModel: jest.fn(async () => undefined),
    prepare: jest.fn(async () => undefined),
    stagedDownloadBytes: jest.fn(async () => 0),
  },
}));
jest.mock('@/services/reasoning/LocalCleanupModelService', () => ({
  LocalCleanupModelService: {
    isAvailable: jest.fn(() => true),
    downloadModel: jest.fn(async () => undefined),
    cancelModelDownload: jest.fn(async () => undefined),
    stagedDownloadBytes: jest.fn(async () => 0),
  },
}));
jest.mock('expo-file-system/legacy', () => ({
  getFreeDiskStorageAsync: jest.fn(async () => 64 * 1024 * 1024 * 1024),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ updateConfig: jest.fn(async () => undefined) }) },
}));

import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { LocalWhisperService } from '@/services/transcription/LocalWhisperService';
import { LocalParakeetService } from '@/services/transcription/LocalParakeetService';
import { LocalCohereService } from '@/services/transcription/LocalCohereService';
import { LocalCleanupModelService } from '@/services/reasoning/LocalCleanupModelService';
import { useModelDownloadStore } from '../useModelDownloadStore';

const mockWhisper = LocalWhisperService as jest.Mocked<typeof LocalWhisperService>;
const mockParakeet = LocalParakeetService as jest.Mocked<typeof LocalParakeetService>;
const mockCohere = LocalCohereService as jest.Mocked<typeof LocalCohereService>;
const mockCleanup = LocalCleanupModelService as jest.Mocked<typeof LocalCleanupModelService>;
const mockGetFreeDiskStorage = FileSystem.getFreeDiskStorageAsync as jest.MockedFunction<
  typeof FileSystem.getFreeDiskStorageAsync
>;

/** The store awaits its staged-size and free-space checks before it reaches downloadModel. */
async function untilCalled(mock: { mock: { calls: unknown[] } }, times = 1): Promise<void> {
  for (let i = 0; i < 20 && mock.mock.calls.length < times; i += 1) {
    await Promise.resolve();
  }
  expect(mock).toHaveBeenCalledTimes(times);
}

describe('useModelDownloadStore', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useModelDownloadStore.getState().reset();
    useModelDownloadStore.setState({ completedCount: 0 });
    mockWhisper.isAvailable.mockReturnValue(true);
    mockWhisper.downloadModel.mockResolvedValue(undefined);
    mockWhisper.cancelModelDownload.mockResolvedValue(undefined);
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.downloadModel.mockResolvedValue(undefined);
    mockParakeet.cancelModelDownload.mockResolvedValue(undefined);
    mockParakeet.prepare.mockResolvedValue(undefined);
    mockCohere.isAvailable.mockReturnValue(true);
    mockCohere.downloadModel.mockResolvedValue(undefined);
    mockCohere.cancelModelDownload.mockResolvedValue(undefined);
    mockCohere.prepare.mockResolvedValue(undefined);
    mockCleanup.isAvailable.mockReturnValue(true);
    mockCleanup.downloadModel.mockResolvedValue(undefined);
    mockCleanup.cancelModelDownload.mockResolvedValue(undefined);
    mockGetFreeDiskStorage.mockResolvedValue(64 * 1024 * 1024 * 1024);
    mockParakeet.stagedDownloadBytes.mockResolvedValue(0);
    mockCohere.stagedDownloadBytes.mockResolvedValue(0);
    mockCleanup.stagedDownloadBytes.mockResolvedValue(0);
  });

  it('tracks whisper downloads under their own key', async () => {
    mockWhisper.downloadModel.mockImplementation(async (_name, onProgress) => {
      onProgress?.(0.4);
    });
    await useModelDownloadStore.getState().startDownload();

    const { downloads, completedCount } = useModelDownloadStore.getState();
    expect(mockWhisper.downloadModel).toHaveBeenCalledWith('base', expect.any(Function));
    expect(downloads['whisper-base'].status).toBe('completed');
    expect(downloads['parakeet-v2'].status).toBe('idle');
    expect(completedCount).toBe(1);
  });

  it('runs parakeet downloads through downloading → preparing → completed', async () => {
    const seenStatuses: string[] = [];
    mockParakeet.downloadModel.mockImplementation(async (_version, onProgress) => {
      onProgress?.(0.5);
      seenStatuses.push(useModelDownloadStore.getState().downloads['parakeet-v3'].status);
    });
    mockParakeet.prepare.mockImplementation(async () => {
      seenStatuses.push(useModelDownloadStore.getState().downloads['parakeet-v3'].status);
    });

    await useModelDownloadStore.getState().startDownload('parakeet-v3');

    expect(seenStatuses).toEqual(['downloading', 'preparing']);
    expect(useModelDownloadStore.getState().downloads['parakeet-v3'].status).toBe('completed');
    expect(mockParakeet.prepare).toHaveBeenCalledWith('v3');
  });

  it('rejects parakeet downloads without enough free space', async () => {
    mockGetFreeDiskStorage.mockResolvedValue(100 * 1024 * 1024);
    await useModelDownloadStore.getState().startDownload('parakeet-v2');

    const entry = useModelDownloadStore.getState().downloads['parakeet-v2'];
    expect(entry.status).toBe('error');
    expect(entry.error).toMatch(/free space/i);
    expect(mockParakeet.downloadModel).not.toHaveBeenCalled();
  });

  it('only requires space for the bytes a previous attempt has not already staged', async () => {
    // 445 MB of the 461 MB v3 model survived an interrupted attempt. Demanding the full 1.2×
    // model size again would lock a phone with 600 MB free out of ever finishing.
    mockParakeet.stagedDownloadBytes.mockResolvedValue(445 * 1024 * 1024);
    mockGetFreeDiskStorage.mockResolvedValue(600 * 1024 * 1024);
    await useModelDownloadStore.getState().startDownload('parakeet-v3');

    expect(mockParakeet.stagedDownloadBytes).toHaveBeenCalledWith('v3');
    expect(mockParakeet.downloadModel).toHaveBeenCalledWith('v3', expect.any(Function));
    expect(useModelDownloadStore.getState().downloads['parakeet-v3'].status).toBe('completed');
  });

  it('keeps the headroom of the full model size even when everything is staged', async () => {
    mockParakeet.stagedDownloadBytes.mockResolvedValue(461 * 1024 * 1024);
    mockGetFreeDiskStorage.mockResolvedValue(50 * 1024 * 1024);
    await useModelDownloadStore.getState().startDownload('parakeet-v3');

    const entry = useModelDownloadStore.getState().downloads['parakeet-v3'];
    expect(entry.status).toBe('error');
    expect(entry.error).toMatch(/free space/i);
    expect(mockParakeet.downloadModel).not.toHaveBeenCalled();
  });

  it('falls back to the full requirement when the staged size cannot be read', async () => {
    mockParakeet.stagedDownloadBytes.mockRejectedValue(new Error('modelSpec failed'));
    mockGetFreeDiskStorage.mockResolvedValue(500 * 1024 * 1024);
    await useModelDownloadStore.getState().startDownload('parakeet-v3');

    expect(useModelDownloadStore.getState().downloads['parakeet-v3'].error).toMatch(/free space/i);
    expect(mockParakeet.downloadModel).not.toHaveBeenCalled();
  });

  it('drops a download whose request was cancelled during the pre-flight checks', async () => {
    // The staged-size and free-space reads are awaited before the transfer starts. A cancel that
    // lands in that window (the user taps "Don't use Private") must not be followed by a 445 MB
    // transfer plus prepare() running invisibly behind an idle row.
    let releaseStaged: ((bytes: number) => void) | undefined;
    mockParakeet.stagedDownloadBytes.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          releaseStaged = resolve;
        }),
    );

    const start = useModelDownloadStore.getState().startDownload('parakeet-v3');
    await untilCalled(mockParakeet.stagedDownloadBytes);
    await useModelDownloadStore.getState().cancelDownload('parakeet-v3');
    releaseStaged?.(0);
    await start;

    expect(mockParakeet.downloadModel).not.toHaveBeenCalled();
    expect(useModelDownloadStore.getState().downloads['parakeet-v3'].status).toBe('idle');
  });

  it('allows only one download at a time', async () => {
    let resolveDownload: (() => void) | undefined;
    mockParakeet.downloadModel.mockImplementation(
      () => new Promise<void>((resolve) => (resolveDownload = resolve)),
    );

    const first = useModelDownloadStore.getState().startDownload('parakeet-v2');
    await untilCalled(mockParakeet.downloadModel);
    await useModelDownloadStore.getState().startDownload('whisper-base');
    expect(mockWhisper.downloadModel).not.toHaveBeenCalled();

    resolveDownload?.();
    await first;
  });

  it('cancels every active download except the one being kept', async () => {
    const set = (key: 'parakeet-v2' | 'parakeet-v3' | 'whisper-base', status: string): void =>
      useModelDownloadStore.setState((state) => ({
        downloads: { ...state.downloads, [key]: { status, progress: 0.3 } as never },
      }));
    set('parakeet-v2', 'downloading');
    set('parakeet-v3', 'downloading');
    set('whisper-base', 'completed');

    await useModelDownloadStore.getState().cancelActiveDownloads('parakeet-v3');

    const { downloads } = useModelDownloadStore.getState();
    expect(mockParakeet.cancelModelDownload).toHaveBeenCalledWith('v2');
    expect(mockParakeet.cancelModelDownload).not.toHaveBeenCalledWith('v3');
    expect(downloads['parakeet-v2'].status).toBe('idle');
    expect(downloads['parakeet-v3'].status).toBe('downloading');
    expect(downloads['whisper-base'].status).toBe('completed');
  });

  it('treats a model still preparing as active', async () => {
    useModelDownloadStore.setState((state) => ({
      downloads: { ...state.downloads, 'whisper-base': { status: 'preparing', progress: 1 } },
    }));

    await useModelDownloadStore.getState().cancelActiveDownloads('parakeet-v3');

    expect(mockWhisper.cancelModelDownload).toHaveBeenCalledWith('base');
    expect(useModelDownloadStore.getState().downloads['whisper-base'].status).toBe('idle');
  });

  it('surfaces download failures as per-key errors', async () => {
    mockParakeet.downloadModel.mockRejectedValue(new Error('network down'));
    await useModelDownloadStore.getState().startDownload('parakeet-v3');

    const entry = useModelDownloadStore.getState().downloads['parakeet-v3'];
    expect(entry.status).toBe('error');
    expect(entry.error).toBe('network down');
    expect(useModelDownloadStore.getState().completedCount).toBe(0);
  });

  it('cancels Parakeet and ignores completion that arrives after cancellation', async () => {
    let resolveDownload: (() => void) | undefined;
    mockParakeet.downloadModel.mockImplementation(
      () => new Promise<void>((resolve) => (resolveDownload = resolve)),
    );

    const start = useModelDownloadStore.getState().startDownload('parakeet-v3');
    await untilCalled(mockParakeet.downloadModel);
    await useModelDownloadStore.getState().cancelDownload('parakeet-v3');

    expect(mockParakeet.cancelModelDownload).toHaveBeenCalledWith('v3');
    expect(useModelDownloadStore.getState().downloads['parakeet-v3']).toMatchObject({
      status: 'idle',
      progress: 0,
    });

    resolveDownload?.();
    await start;
    expect(useModelDownloadStore.getState().downloads['parakeet-v3'].status).toBe('idle');
    expect(useModelDownloadStore.getState().completedCount).toBe(0);
  });

  it('cancels the Whisper resumable instead of only resetting UI state', async () => {
    let resolveDownload: (() => void) | undefined;
    mockWhisper.downloadModel.mockImplementation(
      () => new Promise<void>((resolve) => (resolveDownload = resolve)),
    );

    const start = useModelDownloadStore.getState().startDownload('whisper-base');
    await Promise.resolve();
    await useModelDownloadStore.getState().cancelDownload('whisper-base');

    expect(mockWhisper.cancelModelDownload).toHaveBeenCalledWith('base');
    resolveDownload?.();
    await start;
    expect(useModelDownloadStore.getState().downloads['whisper-base'].status).toBe('idle');
  });

  it('keeps the cancelled state even when native cancellation reports an error', async () => {
    let resolveDownload: (() => void) | undefined;
    mockParakeet.downloadModel.mockImplementation(
      () => new Promise<void>((resolve) => (resolveDownload = resolve)),
    );
    mockParakeet.cancelModelDownload.mockRejectedValue(new Error('already cancelled'));

    const start = useModelDownloadStore.getState().startDownload('parakeet-v2');
    await untilCalled(mockParakeet.downloadModel);
    await useModelDownloadStore.getState().cancelDownload('parakeet-v2');

    expect(useModelDownloadStore.getState().downloads['parakeet-v2'].status).toBe('idle');
    resolveDownload?.();
    await start;
    expect(useModelDownloadStore.getState().downloads['parakeet-v2'].status).toBe('idle');
    expect(mockParakeet.prepare).not.toHaveBeenCalled();
  });

  it('does not run prepare when Cohere is cancelled right as download finishes', async () => {
    let resolveDownload: (() => void) | undefined;
    mockCohere.downloadModel.mockImplementation(
      () => new Promise<void>((resolve) => (resolveDownload = resolve)),
    );

    const start = useModelDownloadStore.getState().startDownload('cohere-transcribe-2.0-nano');
    await untilCalled(mockCohere.downloadModel);
    await useModelDownloadStore.getState().cancelDownload('cohere-transcribe-2.0-nano');

    resolveDownload?.();
    await start;
    expect(mockCohere.prepare).not.toHaveBeenCalled();
    expect(useModelDownloadStore.getState().downloads['cohere-transcribe-2.0-nano'].status).toBe(
      'idle',
    );
  });

  it('requires peak zip + unpacked space for Ribbon 1, and extraction space even when zip is staged', async () => {
    // 1 GB free is not enough from scratch (~1.32 GB peak needed for zip + extracted CoreML bundle).
    mockParakeet.stagedDownloadBytes.mockResolvedValue(0);
    mockGetFreeDiskStorage.mockResolvedValue(1_000_000_000);
    await useModelDownloadStore.getState().startDownload('openwhispr-ribbon-1');
    expect(useModelDownloadStore.getState().downloads['openwhispr-ribbon-1'].status).toBe('error');
    expect(mockParakeet.downloadModel).not.toHaveBeenCalled();

    // Even with the full 556 MB archive.zip staged, 500 MB free is not enough for ~762 MB unpack.
    useModelDownloadStore.getState().reset('openwhispr-ribbon-1');
    mockParakeet.stagedDownloadBytes.mockResolvedValue(556_001_729);
    mockGetFreeDiskStorage.mockResolvedValue(500_000_000);
    await useModelDownloadStore.getState().startDownload('openwhispr-ribbon-1');
    expect(useModelDownloadStore.getState().downloads['openwhispr-ribbon-1'].status).toBe('error');
    expect(mockParakeet.downloadModel).not.toHaveBeenCalled();

    // With 900 MB free and zip staged, extraction succeeds.
    useModelDownloadStore.getState().reset('openwhispr-ribbon-1');
    mockGetFreeDiskStorage.mockResolvedValue(900_000_000);
    await useModelDownloadStore.getState().startDownload('openwhispr-ribbon-1');
    expect(mockParakeet.downloadModel).toHaveBeenCalledWith('ribbon-1', expect.any(Function));
  });

  it('requires room for a packed Cohere file beside the unpacked model', async () => {
    const cohere = 'cohere-transcribe-2.0-nano';
    // The encoder unpacks with every other file already restored: about 703 MB in staging.
    mockCohere.stagedDownloadBytes.mockResolvedValue(0);
    mockGetFreeDiskStorage.mockResolvedValue(700_000_000);
    await useModelDownloadStore.getState().startDownload(cohere);
    expect(useModelDownloadStore.getState().downloads[cohere].status).toBe('error');
    expect(mockCohere.downloadModel).not.toHaveBeenCalled();

    // A resume holding 334 MB still unpacks the encoder next to its packed file (~369 MB more).
    useModelDownloadStore.getState().reset(cohere);
    mockCohere.stagedDownloadBytes.mockResolvedValue(334_000_000);
    mockGetFreeDiskStorage.mockResolvedValue(350_000_000);
    await useModelDownloadStore.getState().startDownload(cohere);
    expect(useModelDownloadStore.getState().downloads[cohere].status).toBe('error');
    expect(mockCohere.downloadModel).not.toHaveBeenCalled();

    useModelDownloadStore.getState().reset(cohere);
    mockGetFreeDiskStorage.mockResolvedValue(450_000_000);
    await useModelDownloadStore.getState().startDownload(cohere);
    expect(mockCohere.downloadModel).toHaveBeenCalledTimes(1);

    useModelDownloadStore.getState().reset(cohere);
    mockCohere.stagedDownloadBytes.mockResolvedValue(0);
    mockGetFreeDiskStorage.mockResolvedValue(800_000_000);
    await useModelDownloadStore.getState().startDownload(cohere);
    expect(mockCohere.downloadModel).toHaveBeenCalledTimes(2);
  });

  it('frees the row at once when cancelled while preparing, and queues one cleanup', async () => {
    let finishPrepare: (() => void) | undefined;
    mockParakeet.prepare.mockImplementation(
      () => new Promise<void>((resolve) => (finishPrepare = resolve)),
    );
    // deleteModel waits behind the native prepare, as it does on the service's serial chain.
    let finishDelete: (() => void) | undefined;
    mockParakeet.deleteModel.mockImplementation(
      () => new Promise<void>((resolve) => (finishDelete = resolve)),
    );
    const row = (): string => useModelDownloadStore.getState().downloads['parakeet-v3'].status;

    const start = useModelDownloadStore.getState().startDownload('parakeet-v3');
    await untilCalled(mockParakeet.prepare);
    expect(row()).toBe('preparing');

    const cancel = useModelDownloadStore.getState().cancelDownload('parakeet-v3');
    expect(row()).toBe('idle');
    const again = useModelDownloadStore.getState().cancelDownload('parakeet-v3');
    await untilCalled(mockParakeet.deleteModel);

    // A restart waits for the cleanup, so the queued delete can't remove the new download.
    const restart = useModelDownloadStore.getState().startDownload('parakeet-v3');
    expect(row()).toBe('downloading');
    await Promise.resolve();
    expect(mockParakeet.downloadModel).toHaveBeenCalledTimes(1);

    finishPrepare?.();
    finishDelete?.();
    await Promise.all([start, cancel, again]);
    expect(mockParakeet.cancelModelDownload).toHaveBeenCalledTimes(1);
    expect(mockParakeet.deleteModel).toHaveBeenCalledTimes(1);

    await untilCalled(mockParakeet.prepare, 2);
    expect(mockParakeet.downloadModel).toHaveBeenCalledTimes(2);
    finishPrepare?.();
    await restart;
    expect(row()).toBe('completed');
  });

  it('uses platform-specific rebuild instructions when cleanup native module is missing', async () => {
    const originalOS = Platform.OS;
    Platform.OS = 'android';
    mockCleanup.isAvailable.mockReturnValue(false);
    try {
      await useModelDownloadStore.getState().startDownload('openwhispr-text-edit-2b-v1-q4_k_m');
      expect(
        useModelDownloadStore.getState().downloads['openwhispr-text-edit-2b-v1-q4_k_m'].error,
      ).toContain('npx expo run:android');
    } finally {
      Platform.OS = originalOS;
    }
  });
});
