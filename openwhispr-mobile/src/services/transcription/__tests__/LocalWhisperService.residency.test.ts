const mockRelease = jest.fn(async () => undefined);
const mockTranscribe = jest.fn();
const mockInitWhisper = jest.fn(async (_options?: unknown) => ({
  transcribe: mockTranscribe,
  release: mockRelease,
}));

jest.mock('whisper.rn', () => ({
  initWhisper: (options: unknown) => mockInitWhisper(options),
}));

const mockDeleteAsync = jest.fn(async (_path?: unknown, _options?: unknown) => undefined);
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: '/doc/',
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 142_000_000 })),
  makeDirectoryAsync: jest.fn(async () => undefined),
  readDirectoryAsync: jest.fn(async () => ['base.bin']),
  deleteAsync: (path: unknown, options: unknown) => mockDeleteAsync(path, options),
}));

const mockDeviceInfo = jest.fn();
jest.mock('../../../../modules/parakeet-asr/src', () => ({
  ParakeetASR: {
    isAvailable: jest.fn(() => true),
    deviceInfo: () => mockDeviceInfo(),
  },
}));

import { AppState } from 'react-native';
import { GIB } from '@/lib/deviceMemory';
import { LocalWhisperService } from '../LocalWhisperService';
import {
  LOW_MEMORY_BACKGROUND_IDLE_MS,
  LOW_MEMORY_FOREGROUND_IDLE_MS,
  resetAllLocalAsrResidencyForTests,
} from '../localAsrResidency';

const FOUR_GB_BYTES = 3.7 * GIB;
const EIGHT_GB_BYTES = 7.6 * GIB;

describe('LocalWhisperService memory residency', () => {
  let memoryWarningHandler: (() => void) | null = null;

  beforeEach(() => {
    jest.clearAllMocks();
    resetAllLocalAsrResidencyForTests();
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    memoryWarningHandler = null;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
      if (event === 'memoryWarning') {
        memoryWarningHandler = handler as () => void;
      }
      return { remove: jest.fn() };
    });
    mockDeviceInfo.mockResolvedValue({ totalMemoryBytes: EIGHT_GB_BYTES });
    mockTranscribe.mockReturnValue({
      promise: Promise.resolve({ result: 'hello whisper', segments: [] }),
    });
  });

  afterEach(async () => {
    jest.useRealTimers();
    await LocalWhisperService.cleanup();
    jest.restoreAllMocks();
  });

  it('releases the Whisper context on memoryWarning and re-initializes on next transcribe', async () => {
    await LocalWhisperService.transcribe('file://a.wav', { modelName: 'base' });
    expect(mockInitWhisper).toHaveBeenCalledTimes(1);
    expect(mockRelease).not.toHaveBeenCalled();

    memoryWarningHandler?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockRelease).toHaveBeenCalledTimes(1);

    await LocalWhisperService.transcribe('file://b.wav', { modelName: 'base' });
    expect(mockInitWhisper).toHaveBeenCalledTimes(2);
  });

  it('defers release on memoryWarning mid-transcription and survives release errors', async () => {
    let finishTranscribe!: (value: { result: string; segments: unknown[] }) => void;
    mockTranscribe.mockReturnValueOnce({
      promise: new Promise((resolve) => {
        finishTranscribe = resolve;
      }),
    });
    mockRelease.mockRejectedValueOnce(new Error('native release failure'));

    const inFlight = LocalWhisperService.transcribe('file://a.wav', { modelName: 'base' });
    await new Promise((resolve) => setImmediate(resolve));

    memoryWarningHandler?.();
    expect(mockRelease).not.toHaveBeenCalled();

    finishTranscribe({ result: 'finished safely', segments: [] });
    const response = await inFlight;
    expect(response.text).toBe('finished safely');
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('preserves a memoryWarning arriving while initializeModel runs before initWhisper finishes', async () => {
    let finishInit!: (ctx: {
      transcribe: typeof mockTranscribe;
      release: typeof mockRelease;
    }) => void;
    mockInitWhisper.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishInit = resolve;
        }),
    );

    const pending = LocalWhisperService.transcribe('file://a.wav', { modelName: 'base' });
    await new Promise((resolve) => setImmediate(resolve));

    // Warning arrives during cold initWhisper after initializeModel's initial releaseContext() call.
    memoryWarningHandler?.();
    finishInit({ transcribe: mockTranscribe, release: mockRelease });

    const response = await pending;
    expect(response.text).toBe('hello whisper');
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('unloads after 15s background idle and 30s foreground idle on 4 GB devices', async () => {
    jest.useFakeTimers();
    mockDeviceInfo.mockResolvedValue({ totalMemoryBytes: FOUR_GB_BYTES });
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });

    const response = await LocalWhisperService.transcribe('file://a.wav', { modelName: 'base' });
    expect(response.text).toBe('hello whisper');
    expect(mockRelease).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(LOW_MEMORY_BACKGROUND_IDLE_MS);
    expect(mockRelease).toHaveBeenCalledTimes(1);

    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    await LocalWhisperService.prepareForLanguage('auto');
    await jest.advanceTimersByTimeAsync(LOW_MEMORY_FOREGROUND_IDLE_MS);
    expect(mockRelease).toHaveBeenCalledTimes(2);
  });

  it('releases the loaded context before deleting its model file', async () => {
    await LocalWhisperService.prepareForLanguage('auto');
    await LocalWhisperService.deleteModel('base');

    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockDeleteAsync).toHaveBeenCalledWith('/doc/whisper-models/base.bin', {
      idempotent: true,
    });
  });
});
