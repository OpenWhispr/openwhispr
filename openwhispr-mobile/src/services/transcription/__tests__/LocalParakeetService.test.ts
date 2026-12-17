jest.mock('../../../../modules/parakeet-asr/src', () => ({
  ParakeetASR: {
    isAvailable: jest.fn(() => true),
    isModelDownloaded: jest.fn(async () => true),
    deleteModel: jest.fn(async () => undefined),
    modelSizeBytes: jest.fn(async () => 0),
    deviceInfo: jest.fn(async () => ({
      model: 'iPhone17,1',
      totalMemoryBytes: 8 * 1024 * 1024 * 1024,
      osVersion: '26.0',
    })),
    prepare: jest.fn(async () => ({ loadMs: 5, modelSizeBytes: 1 })),
    transcribe: jest.fn(),
    release: jest.fn(async () => undefined),
  },
}));

jest.mock('../parakeetModelDownloader', () => ({
  downloadParakeetModel: jest.fn(async () => undefined),
  cancelParakeetDownload: jest.fn(async () => undefined),
  stagedParakeetBytes: jest.fn(async () => 0),
}));

jest.mock('@/lib/keyboardLocalEngine', () => ({
  refreshKeyboardLocalEngine: jest.fn(async () => undefined),
}));

import { AppState } from 'react-native';
import { ParakeetASR } from '../../../../modules/parakeet-asr/src';
import { refreshKeyboardLocalEngine } from '@/lib/keyboardLocalEngine';
import { LocalParakeetService } from '../LocalParakeetService';
import {
  LOW_MEMORY_BACKGROUND_IDLE_MS,
  LOW_MEMORY_FOREGROUND_IDLE_MS,
  resetAllLocalAsrResidencyForTests,
} from '../localAsrResidency';
import { GIB } from '@/lib/deviceMemory';
import {
  cancelParakeetDownload,
  downloadParakeetModel,
  stagedParakeetBytes,
} from '../parakeetModelDownloader';

const mockNative = ParakeetASR as jest.Mocked<typeof ParakeetASR>;
const mockDownloadParakeetModel = downloadParakeetModel as jest.MockedFunction<
  typeof downloadParakeetModel
>;
const mockCancelParakeetDownload = cancelParakeetDownload as jest.MockedFunction<
  typeof cancelParakeetDownload
>;
const mockStagedParakeetBytes = stagedParakeetBytes as jest.MockedFunction<
  typeof stagedParakeetBytes
>;

// Mirror of isLocalModelMissingError (TranscriptionService.ts) — asserted inline because pulling
// TranscriptionService into jest drags the native upload/audio bridges with it.
const LOCAL_MODEL_MISSING_PATTERN = /not available|model path not found|please download/i;

describe('LocalParakeetService.transcribe', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockNative.isAvailable.mockReturnValue(true);
    mockNative.isModelDownloaded.mockResolvedValue(true);
    mockNative.prepare.mockResolvedValue({ loadMs: 5, modelSizeBytes: 1 });
    mockNative.transcribe.mockResolvedValue({
      text: '  hello world  ',
      confidence: 0.95,
      rtfx: 100,
      inferMs: 150,
      audioSeconds: 12.5,
    });
  });

  afterEach(async () => {
    await LocalParakeetService.cleanup();
  });

  it('maps the native result to a TranscriptionResponse', async () => {
    const response = await LocalParakeetService.transcribe('file://a.wav', { version: 'v2' });
    expect(response.text).toBe('hello world');
    expect(response.provider).toBe('local');
    expect(response.duration).toBe(12.5);
    expect(typeof response.processingMs).toBe('number');
    expect(response.segments).toBeUndefined();
    expect(response.segmentGranularity).toBeUndefined();
  });

  it('prepares the requested version before transcribing, once per version', async () => {
    await LocalParakeetService.transcribe('file://a.wav', { version: 'v2' });
    await LocalParakeetService.transcribe('file://b.wav', { version: 'v2' });
    expect(mockNative.prepare).toHaveBeenCalledTimes(1);
    expect(mockNative.prepare).toHaveBeenCalledWith('v2');

    await LocalParakeetService.transcribe('file://c.wav', { version: 'v3' });
    expect(mockNative.prepare).toHaveBeenCalledTimes(2);
    expect(mockNative.prepare).toHaveBeenLastCalledWith('v3');
  });

  it('passes the language hint through and requests token timings for word timestamps', async () => {
    mockNative.transcribe.mockResolvedValue({
      text: 'hallo',
      confidence: 0.9,
      rtfx: 90,
      inferMs: 100,
      audioSeconds: 3,
      tokenTimings: [{ token: '▁hallo', startTime: 0.5, endTime: 0.9, confidence: 0.8 }],
    });
    const response = await LocalParakeetService.transcribe('file://a.wav', {
      version: 'v3',
      language: 'de',
      wordTimestamps: true,
    });
    expect(mockNative.transcribe).toHaveBeenCalledWith('file://a.wav', 'v3', {
      language: 'de',
      tokenTimings: true,
    });
    expect(response.segments).toEqual([{ text: 'hallo', t0: 50, t1: 90 }]);
    expect(response.segmentGranularity).toBe('word');
  });

  it('requests token timings and returns word-granularity segments when segmentTimestamps:true', async () => {
    mockNative.transcribe.mockResolvedValue({
      text: 'hello world',
      confidence: 0.94,
      rtfx: 95,
      inferMs: 120,
      audioSeconds: 4,
      tokenTimings: [
        { token: '▁hello', startTime: 0.1, endTime: 0.4, confidence: 0.9 },
        { token: '▁world', startTime: 0.5, endTime: 0.9, confidence: 0.9 },
      ],
    });
    const response = await LocalParakeetService.transcribe('file://a.wav', {
      version: 'v3',
      wordTimestamps: false,
      segmentTimestamps: true,
    });
    expect(mockNative.transcribe).toHaveBeenCalledWith('file://a.wav', 'v3', {
      language: undefined,
      tokenTimings: true,
    });
    expect(response.segments).toEqual([
      { text: 'hello', t0: 10, t1: 40 },
      { text: 'world', t0: 50, t1: 90 },
    ]);
    expect(response.segmentGranularity).toBe('word');
  });

  it('throws a missing-model error that isLocalModelMissingError recognizes', async () => {
    mockNative.isModelDownloaded.mockResolvedValue(false);
    const attempt = LocalParakeetService.transcribe('file://a.wav', { version: 'v2' });
    await expect(attempt).rejects.toThrow(/Parakeet v2/);
    await attempt.catch((error: Error) => {
      expect(error.message).toMatch(LOCAL_MODEL_MISSING_PATTERN);
    });
  });

  it('re-prepares after cancelTranscription released the engine', async () => {
    await LocalParakeetService.transcribe('file://a.wav', { version: 'v2' });
    await LocalParakeetService.cancelTranscription();
    expect(mockNative.release).toHaveBeenCalledTimes(1);

    await LocalParakeetService.transcribe('file://b.wav', { version: 'v2' });
    expect(mockNative.prepare).toHaveBeenCalledTimes(2);
  });

  it('re-prepares the previous version after a failed switch to another one', async () => {
    await LocalParakeetService.transcribe('file://a.wav', { version: 'v3' });
    mockNative.prepare.mockRejectedValueOnce(new Error('load failed'));
    await expect(
      LocalParakeetService.transcribe('file://b.wav', { version: 'ribbon-1' }),
    ).rejects.toThrow('load failed');

    await LocalParakeetService.transcribe('file://c.wav', { version: 'v3' });
    expect(mockNative.prepare.mock.calls).toEqual([['v3'], ['ribbon-1'], ['v3']]);
  });

  it('releases before deleting the currently-loaded version', async () => {
    await LocalParakeetService.transcribe('file://a.wav', { version: 'v2' });
    await LocalParakeetService.deleteModel('v2');
    expect(mockNative.release).toHaveBeenCalledTimes(1);
    expect(mockNative.deleteModel).toHaveBeenCalledWith('v2');
  });

  it("refreshes the keyboard's engine after a download and after a delete", async () => {
    await LocalParakeetService.downloadModel('v3');
    expect(refreshKeyboardLocalEngine).toHaveBeenCalledTimes(1);
    await LocalParakeetService.deleteModel('v3');
    expect(refreshKeyboardLocalEngine).toHaveBeenCalledTimes(2);
  });

  it("downloads through the background downloader with the caller's callback", async () => {
    const onProgress = jest.fn();
    await LocalParakeetService.downloadModel('v3', onProgress);

    expect(mockDownloadParakeetModel).toHaveBeenCalledWith('v3', { onProgress });
  });

  it('forwards model-download cancellation to the downloader', async () => {
    await LocalParakeetService.cancelModelDownload('v3');
    expect(mockCancelParakeetDownload).toHaveBeenCalledWith('v3');
  });

  it('reports the staged partial-download size through the downloader', async () => {
    mockStagedParakeetBytes.mockResolvedValue(445);
    await expect(LocalParakeetService.stagedDownloadBytes('v2')).resolves.toBe(445);
    expect(mockStagedParakeetBytes).toHaveBeenCalledWith('v2');
  });
});

describe('LocalParakeetService memory residency', () => {
  const FOUR_GB_BYTES = 3.7 * GIB;
  const EIGHT_GB_BYTES = 7.6 * GIB;
  let memoryWarningHandler: (() => void) | null = null;
  let removeChange: jest.Mock;
  let removeMemoryWarning: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    resetAllLocalAsrResidencyForTests();
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    memoryWarningHandler = null;
    removeChange = jest.fn();
    removeMemoryWarning = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
      if (event === 'change') {
        return { remove: removeChange };
      }
      if (event === 'memoryWarning') {
        memoryWarningHandler = handler as () => void;
        return { remove: removeMemoryWarning };
      }
      return { remove: jest.fn() };
    });
    mockNative.isAvailable.mockReturnValue(true);
    mockNative.isModelDownloaded.mockResolvedValue(true);
    mockNative.deviceInfo.mockResolvedValue({
      model: 'iPhone17,1',
      totalMemoryBytes: EIGHT_GB_BYTES,
      osVersion: '26.0',
    });
    mockNative.prepare.mockResolvedValue({ loadMs: 5, modelSizeBytes: 1 });
    mockNative.transcribe.mockResolvedValue({
      text: 'hello world',
      confidence: 0.95,
      rtfx: 100,
      inferMs: 150,
      audioSeconds: 5,
    });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await LocalParakeetService.cleanup();
    jest.restoreAllMocks();
  });

  it('releases the warm engine on memoryWarning and re-prepares on the next transcribe', async () => {
    await LocalParakeetService.transcribe('file://a.wav', { version: 'ribbon-1' });
    expect(mockNative.prepare).toHaveBeenCalledTimes(1);
    expect(mockNative.release).not.toHaveBeenCalled();

    memoryWarningHandler?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockNative.release).toHaveBeenCalledTimes(1);

    await LocalParakeetService.transcribe('file://b.wav', { version: 'ribbon-1' });
    expect(mockNative.prepare).toHaveBeenCalledTimes(2);
  });

  it('defers memoryWarning release until an in-flight transcription completes and ignores release errors', async () => {
    let finishNative!: (value: {
      text: string;
      confidence: number;
      rtfx: number;
      inferMs: number;
      audioSeconds: number;
    }) => void;
    mockNative.transcribe.mockReturnValueOnce(
      new Promise((resolve) => {
        finishNative = resolve;
      }),
    );
    mockNative.release.mockRejectedValueOnce(new Error('transient release error'));

    const pending = LocalParakeetService.transcribe('file://a.wav', { version: 'ribbon-1' });
    await new Promise((resolve) => setImmediate(resolve));

    memoryWarningHandler?.();
    expect(mockNative.release).not.toHaveBeenCalled();

    finishNative({
      text: 'safe completion',
      confidence: 0.95,
      rtfx: 100,
      inferMs: 120,
      audioSeconds: 4,
    });
    const res = await pending;
    expect(res.text).toBe('safe completion');
    expect(mockNative.release).toHaveBeenCalledTimes(1);
  });

  it('releases the previously loaded slot before native prepare when switching versions', async () => {
    await LocalParakeetService.prepare('v2');
    mockNative.prepare.mockRejectedValueOnce(new Error('missing v3'));

    await expect(LocalParakeetService.prepare('v3')).rejects.toThrow('missing v3');
    expect(mockNative.release).toHaveBeenCalledTimes(1);
    expect(removeChange).toHaveBeenCalledTimes(1);
    expect(removeMemoryWarning).toHaveBeenCalledTimes(1);
  });

  it('keeps 4 GB background dictations warm for 15s for rapid follow-ups, then releases', async () => {
    jest.useFakeTimers();
    mockNative.deviceInfo.mockResolvedValue({
      model: 'iPhone12,1',
      totalMemoryBytes: FOUR_GB_BYTES,
      osVersion: '18.5',
    });
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });

    const res = await LocalParakeetService.transcribe('file://a.wav', { version: 'ribbon-1' });
    expect(res.text).toBe('hello world');
    expect(mockNative.release).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(LOW_MEMORY_BACKGROUND_IDLE_MS - 1);
    expect(mockNative.release).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(mockNative.release).toHaveBeenCalledTimes(1);
  });

  it('unloads after the low-memory foreground idle timeout on 4 GB devices', async () => {
    jest.useFakeTimers();
    mockNative.deviceInfo.mockResolvedValue({
      model: 'iPhone12,1',
      totalMemoryBytes: FOUR_GB_BYTES,
      osVersion: '18.5',
    });

    await LocalParakeetService.transcribe('file://a.wav', { version: 'ribbon-1' });
    expect(mockNative.release).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(LOW_MEMORY_FOREGROUND_IDLE_MS - 1);
    expect(mockNative.release).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1);
    expect(mockNative.release).toHaveBeenCalledTimes(1);
  });

  it('clears listeners and timers when deleting the loaded model', async () => {
    jest.useFakeTimers();
    await LocalParakeetService.transcribe('file://a.wav', { version: 'v2' });

    await LocalParakeetService.deleteModel('v2');
    expect(mockNative.release).toHaveBeenCalledTimes(1);
    expect(removeChange).toHaveBeenCalledTimes(1);
    expect(removeMemoryWarning).toHaveBeenCalledTimes(1);
  });
});
