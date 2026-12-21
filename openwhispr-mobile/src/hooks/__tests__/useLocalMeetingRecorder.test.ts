import { renderHook } from '@testing-library/react-native';
import { useLocalMeetingRecorder } from '../useLocalMeetingRecorder';

const mockStart = jest.fn();
const mockStop = jest.fn();
let mockCaptureListener: ((event: { state: string; reason: string }) => void) | null = null;
let mockFailedListener: (() => void) | null = null;
const mockRemove = jest.fn();
jest.mock('../../../modules/live-pcm-streaming/src', () => ({
  LivePCMStreaming: {
    isAvailable: () => true,
    start: (...args: unknown[]) => mockStart(...args),
    stop: (...args: unknown[]) => mockStop(...args),
  },
  addCaptureStateListener: (callback: (event: { state: string; reason: string }) => void) => {
    mockCaptureListener = callback;
    return { remove: mockRemove };
  },
  addRecordingFailedListener: (callback: () => void) => {
    mockFailedListener = callback;
    return { remove: mockRemove };
  },
}));

const mockAcquire = jest.fn();
const mockRelease = jest.fn();
jest.mock('@/lib/captureLease', () => ({
  acquireCaptureLease: (...args: unknown[]) => mockAcquire(...args),
  releaseCaptureLease: (...args: unknown[]) => mockRelease(...args),
}));

const mockDelete = jest.fn();
jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: (...args: unknown[]) => mockDelete(...args),
}));

const URI = 'file:///docs/meeting-7.wav';
const onRecordingFailed = jest.fn();
const renderRecorder = (): ReturnType<typeof useLocalMeetingRecorder> =>
  renderHook(() => useLocalMeetingRecorder({ onRecordingFailed })).result.current;

beforeEach(() => {
  jest.clearAllMocks();
  mockCaptureListener = null;
  mockFailedListener = null;
  mockStart.mockResolvedValue(undefined);
  mockStop.mockResolvedValue(undefined);
  mockAcquire.mockResolvedValue(undefined);
  mockDelete.mockResolvedValue(undefined);
});

describe('useLocalMeetingRecorder', () => {
  it('records to the file only, under the meeting lease', async () => {
    const recorder = renderRecorder();
    expect(recorder.healthRecorder.isRecording).toBe(false);
    await recorder.start(URI);
    expect(mockAcquire).toHaveBeenCalledWith('meeting-local');
    expect(mockStart).toHaveBeenCalledWith(16000, { recordingUri: URI, streamFrames: false });
    expect(recorder.healthRecorder.isRecording).toBe(true);
  });

  it('follows the capture module through an interruption', async () => {
    const recorder = renderRecorder();
    await recorder.start(URI);
    mockCaptureListener?.({ state: 'interrupted', reason: 'interruption' });
    expect(recorder.healthRecorder.isRecording).toBe(false);
    expect(recorder.healthRecorder.getStatus().isRecording).toBe(false);
    mockCaptureListener?.({ state: 'capturing', reason: 'interruptionEnded' });
    expect(recorder.healthRecorder.isRecording).toBe(true);
  });

  it('a refused start releases the lease, removes the file and rethrows', async () => {
    const refusal = Object.assign(new Error('denied'), { code: 'MIC_PERMISSION_DENIED' });
    mockStart.mockRejectedValue(refusal);
    const recorder = renderRecorder();
    await expect(recorder.start(URI)).rejects.toBe(refusal);
    expect(mockRelease).toHaveBeenCalledWith('meeting-local');
    expect(mockDelete).toHaveBeenCalledWith(URI, { idempotent: true });
    expect(mockRemove).toHaveBeenCalledTimes(2);
    expect(recorder.healthRecorder.isRecording).toBe(false);
    // Nothing is held, so the next start goes through.
    mockStart.mockResolvedValue(undefined);
    await expect(recorder.start(URI)).resolves.toBeUndefined();
  });

  it('keeps an interruption that arrives while the start is settling', async () => {
    mockStart.mockImplementation(async () => {
      mockCaptureListener?.({ state: 'interrupted', reason: 'interruption' });
    });
    const recorder = renderRecorder();
    await recorder.start(URI);
    expect(recorder.healthRecorder.isRecording).toBe(false);
  });

  it('refuses the start when the file fails before it settles', async () => {
    mockStart.mockImplementation(async () => {
      mockFailedListener?.();
    });
    const recorder = renderRecorder();
    await expect(recorder.start(URI)).rejects.toThrow('recording file stopped');
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledWith('meeting-local');
    expect(mockDelete).toHaveBeenCalledWith(URI, { idempotent: true });
    expect(onRecordingFailed).not.toHaveBeenCalled();
  });

  it('stop keeps the file and releases the lease, once', async () => {
    const recorder = renderRecorder();
    await recorder.start(URI);
    await recorder.stop();
    await recorder.stop();
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(mockRelease).toHaveBeenCalledTimes(1);
    expect(mockDelete).not.toHaveBeenCalled();
    expect(recorder.healthRecorder.isRecording).toBe(false);
  });

  it('stop releases the lease even when the module fails to stop', async () => {
    mockStop.mockRejectedValue(new Error('stop failed'));
    const recorder = renderRecorder();
    await recorder.start(URI);
    await expect(recorder.stop()).rejects.toThrow('stop failed');
    expect(mockRelease).toHaveBeenCalledWith('meeting-local');
  });

  it('cancel deletes the recording', async () => {
    const recorder = renderRecorder();
    await recorder.start(URI);
    await recorder.cancel();
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(mockDelete).toHaveBeenCalledWith(URI, { idempotent: true });
  });

  it('reports a file that stopped taking audio only while recording', async () => {
    const recorder = renderRecorder();
    await recorder.start(URI);
    mockFailedListener?.();
    expect(onRecordingFailed).toHaveBeenCalledTimes(1);
    expect(recorder.healthRecorder.isRecording).toBe(false);
    await recorder.stop();
    mockFailedListener?.();
    expect(onRecordingFailed).toHaveBeenCalledTimes(1);
  });

  it('refuses a second start while recording', async () => {
    const recorder = renderRecorder();
    await recorder.start(URI);
    await expect(recorder.start(URI)).rejects.toThrow('already recording');
    expect(mockStart).toHaveBeenCalledTimes(1);
  });
});
