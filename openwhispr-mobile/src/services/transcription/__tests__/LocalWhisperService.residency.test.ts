const mockRelease = jest.fn(async () => undefined);
const mockTranscribe = jest.fn();
const mockInitWhisper = jest.fn(async (_options?: unknown) => ({
  transcribe: mockTranscribe,
  release: mockRelease,
}));

jest.mock('whisper.rn', () => ({
  initWhisper: (options: unknown) => mockInitWhisper(options),
}));

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: '/doc/',
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 142_000_000 })),
  makeDirectoryAsync: jest.fn(async () => undefined),
  readDirectoryAsync: jest.fn(async () => ['base.bin']),
}));

const mockDeviceInfo = jest.fn();
jest.mock('../../../../modules/parakeet-asr/src', () => ({
  ParakeetASR: {
    isAvailable: jest.fn(() => true),
    deviceInfo: () => mockDeviceInfo(),
  },
}));

import { AppState } from 'react-native';
import { LocalWhisperService } from '../LocalWhisperService';
import { resetAsrDeviceMemoryCacheForTests } from '../localAsrResidency';

const FOUR_GB_BYTES = 3.7 * 1024 * 1024 * 1024;
const EIGHT_GB_BYTES = 7.6 * 1024 * 1024 * 1024;

describe('LocalWhisperService memory residency', () => {
  let memoryWarningHandler: (() => void) | null = null;

  beforeEach(() => {
    jest.clearAllMocks();
    resetAsrDeviceMemoryCacheForTests();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (LocalWhisperService as any).residency.resetForTests();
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

  it('defers release when memoryWarning arrives mid-transcription', async () => {
    let finishTranscribe!: (value: { result: string; segments: unknown[] }) => void;
    mockTranscribe.mockReturnValueOnce({
      promise: new Promise((resolve) => {
        finishTranscribe = resolve;
      }),
    });

    const inFlight = LocalWhisperService.transcribe('file://a.wav', { modelName: 'base' });
    await new Promise((resolve) => setImmediate(resolve));

    memoryWarningHandler?.();
    expect(mockRelease).not.toHaveBeenCalled();

    finishTranscribe({ result: 'finished safely', segments: [] });
    const response = await inFlight;
    expect(response.text).toBe('finished safely');
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('releases immediately after a background transcribe on 4 GB devices', async () => {
    mockDeviceInfo.mockResolvedValue({ totalMemoryBytes: FOUR_GB_BYTES });
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });

    const response = await LocalWhisperService.transcribe('file://a.wav', { modelName: 'base' });
    expect(response.text).toBe('hello whisper');
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });
});
