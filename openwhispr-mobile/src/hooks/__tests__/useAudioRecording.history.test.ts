import { act, renderHook } from '@testing-library/react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { useAudioRecording, type UseAudioRecordingOptions } from '../useAudioRecording';
import { transcribeAndCleanup } from '@/lib/transcribeAndCleanup';
import { analyzeSpeechActivity } from '@/lib/speechActivity';
import { deleteManagedTranscriptAudio, retainTranscriptAudio } from '@/lib/transcriptAudio';
import { isLocalModelMissingError } from '@/services/transcription/TranscriptionService';
import { isUsageLimitError } from '@/lib/usageLimitError';

jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: jest.fn(async () => ({ exists: true, size: 1024 })),
  deleteAsync: jest.fn(async () => undefined),
}));

// Meetings' capture lease reaches Sentry and the native module, neither of which loads under
// Jest; dictation never touches it.
jest.mock('@/lib/captureLease', () => ({
  acquireCaptureLease: jest.fn(),
  releaseCaptureLease: jest.fn(),
  isCaptureLeaseHeld: jest.fn(() => false),
  isDictationLeaseHeld: jest.fn(() => false),
}));

// permissions.ts re-exports the alert helper, which reaches nativewind through
// the UI layer — untransformable here and irrelevant to the branch under test.
jest.mock('@/components/ui/PermissionAlert', () => ({ showPermissionAlert: jest.fn() }));

const mockAddTranscript = jest.fn(async () => undefined);
const mockAddFailedTranscript = jest.fn(async () => undefined);
jest.mock('@/store/useTranscriptStore', () => ({
  createTranscriptId: jest.fn(() => 'test-id'),
  useTranscriptStore: (selector: (state: unknown) => unknown) =>
    selector({ addTranscript: mockAddTranscript, addFailedTranscript: mockAddFailedTranscript }),
}));

jest.mock('@/lib/inferenceRouting', () => ({
  snapshotTranscriptionJob: () => ({ provider: 'local' }),
  snapshotTextInference: () => ({}),
}));

jest.mock('@/lib/transcribeAndCleanup', () => ({ transcribeAndCleanup: jest.fn() }));
jest.mock('@/services/transcription/TranscriptionService', () => ({
  isLocalModelMissingError: jest.fn(() => false),
}));
jest.mock('@/lib/speechActivity', () => ({
  analyzeSpeechActivity: jest.fn(async () => null),
  createNoSpeechError: jest.fn(() => new Error('No speech detected')),
}));
jest.mock('@/lib/transcriptAudio', () => ({
  retainTranscriptAudio: jest.fn(async () => 'file:///docs/transcript-audio/test-id.wav'),
  deleteManagedTranscriptAudio: jest.fn(async () => undefined),
}));
jest.mock('@/lib/usageLimitError', () => ({ isUsageLimitError: jest.fn(() => false) }));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguage: jest.fn(() => 'en'),
}));

// jest hoists mock factories above the module body, so anything they close over
// has to be mock-prefixed to survive the hoist.
const mockRecorder = {
  isRecording: false,
  uri: 'file:///tmp/rec.wav',
  prepareToRecordAsync: jest.fn(async () => undefined),
  record: jest.fn(),
  stop: jest.fn(async () => undefined),
};

const mockAudioModule = {
  getRecordingPermissionsAsync: jest.fn(async () => ({ granted: true })),
  requestRecordingPermissionsAsync: jest.fn(async () => ({ granted: true })),
  requestNotificationPermissionsAsync: jest.fn(async () => ({ granted: true })),
  setAudioModeAsync: jest.fn(async () => undefined),
};

jest.mock('expo-audio', () => ({ useAudioRecorder: () => mockRecorder }));
jest.mock('@/utils/expoAudio', () => ({
  getExpoAudioModule: () => ({ AudioModule: mockAudioModule }),
  isExpoAudioAvailable: () => true,
  getDefaultRecorderOptions: () => ({}),
}));

const RETAINED_URI = 'file:///docs/transcript-audio/test-id.wav';
const mockTranscribe = jest.mocked(transcribeAndCleanup);

const transcribed = (text: string): Awaited<ReturnType<typeof transcribeAndCleanup>> =>
  ({
    text,
    originalText: text,
    transcription: { duration: 1, provider: 'cloud' },
  }) as Awaited<ReturnType<typeof transcribeAndCleanup>>;

async function recordAndStop(options: UseAudioRecordingOptions): Promise<{ stopError: unknown }> {
  const { result } = renderHook(() => useAudioRecording(options));
  await act(async () => {
    await result.current.startRecording();
  });
  mockRecorder.isRecording = true;
  let stopError: unknown;
  await act(async () => {
    await result.current.stopRecording().catch((error: unknown) => {
      stopError = error;
    });
  });
  return { stopError };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockTranscribe.mockReset();
  jest.mocked(isLocalModelMissingError).mockReturnValue(false);
  jest.mocked(isUsageLimitError).mockReturnValue(false);
  mockRecorder.isRecording = false;
});

it('does not write transcript history when saveToHistory is false', async () => {
  mockTranscribe.mockResolvedValue(transcribed('What is on my calendar?'));
  const onComplete = jest.fn();
  const onError = jest.fn();

  await recordAndStop({ saveToHistory: false, onComplete, onError });

  expect(mockAddTranscript).not.toHaveBeenCalled();
  expect(onComplete).toHaveBeenCalledWith('What is on my calendar?');
  expect(onError).not.toHaveBeenCalled();
  expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
});

it('does not keep a failed recording when saveToHistory is false', async () => {
  mockTranscribe.mockRejectedValue(new Error('Network down'));
  const onError = jest.fn();

  const { stopError } = await recordAndStop({ saveToHistory: false, onError });

  expect(stopError).toEqual(expect.objectContaining({ message: 'Network down' }));
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Network down' }));
  expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
});

it('leaves no recording behind when no speech was heard and saveToHistory is false', async () => {
  jest
    .mocked(analyzeSpeechActivity)
    .mockResolvedValueOnce({ noSpeechLikely: true } as Awaited<
      ReturnType<typeof analyzeSpeechActivity>
    >);
  const onError = jest.fn();

  await recordAndStop({ saveToHistory: false, onError });

  expect(mockTranscribe).not.toHaveBeenCalled();
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///tmp/rec.wav', { idempotent: true });
  expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'No speech detected' }));
});

it('keeps the recording for a cloud retry without a history row, then removes it', async () => {
  const missing = new Error('Local model missing');
  mockTranscribe.mockRejectedValueOnce(missing).mockResolvedValueOnce(transcribed('Retried.'));
  jest.mocked(isLocalModelMissingError).mockImplementation((error) => error === missing);
  let retryWithCloud: (() => void) | undefined;
  const onComplete = jest.fn();

  await recordAndStop({
    saveToHistory: false,
    onComplete,
    onLocalModelMissing: (retry) => {
      retryWithCloud = retry;
    },
  });

  expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  expect(deleteManagedTranscriptAudio).not.toHaveBeenCalled();

  await act(async () => {
    retryWithCloud?.();
  });

  expect(onComplete).toHaveBeenCalledWith('Retried.');
  expect(mockAddTranscript).not.toHaveBeenCalled();
  expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
});

it('discards audio after a declined usage-limit retry', async () => {
  mockTranscribe.mockRejectedValue(
    Object.assign(new Error('Weekly limit reached'), { name: 'UsageLimitError' }),
  );
  jest.mocked(isUsageLimitError).mockReturnValue(true);
  const onUsageLimitReached = jest.fn(async () => undefined);

  await recordAndStop({ saveToHistory: false, onUsageLimitReached });

  expect(onUsageLimitReached).toHaveBeenCalled();
  expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
});

it('discards audio after a declined local-model fallback', async () => {
  const missing = new Error('Local model missing');
  mockTranscribe.mockRejectedValue(missing);
  jest.mocked(isLocalModelMissingError).mockImplementation((error) => error === missing);
  let discard: (() => Promise<void>) | undefined;

  await recordAndStop({
    saveToHistory: false,
    onLocalModelMissing: (_retry, discardRecording) => {
      discard = discardRecording;
    },
  });
  expect(deleteManagedTranscriptAudio).not.toHaveBeenCalled();

  await act(async () => {
    await discard?.();
  });

  expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
});

it('still writes history by default', async () => {
  mockTranscribe.mockResolvedValue(transcribed('Saved.'));

  await recordAndStop({});

  expect(mockAddTranscript).toHaveBeenCalledWith(expect.objectContaining({ text: 'Saved.' }));
  expect(deleteManagedTranscriptAudio).not.toHaveBeenCalled();
});

describe('shouldCancel', () => {
  it('drops a recording cancelled while it transcribes', async () => {
    let cancelled = false;
    mockTranscribe.mockImplementation(async (_request, lifecycle) => {
      cancelled = true;
      expect(lifecycle?.shouldCancel?.()).toBe(true);
      return transcribed('Dropped.');
    });
    const onComplete = jest.fn();
    const onError = jest.fn();

    const { stopError } = await recordAndStop({
      saveToHistory: false,
      shouldCancel: () => cancelled,
      onComplete,
      onError,
    });

    expect(stopError).toBeUndefined();
    expect(onComplete).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
  });

  it('reports nothing for a cancelled recording whose transcription failed', async () => {
    let cancelled = false;
    mockTranscribe.mockImplementation(async () => {
      cancelled = true;
      throw new Error('Network down');
    });
    const onError = jest.fn();

    const { stopError } = await recordAndStop({
      saveToHistory: false,
      shouldCancel: () => cancelled,
      onError,
    });

    expect(stopError).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
    expect(mockAddFailedTranscript).not.toHaveBeenCalled();
    expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
  });

  it('sends nothing for a recording cancelled before it transcribes', async () => {
    const onComplete = jest.fn();

    await recordAndStop({ saveToHistory: false, shouldCancel: () => true, onComplete });

    expect(mockTranscribe).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
    expect(deleteManagedTranscriptAudio).toHaveBeenCalledWith(RETAINED_URI);
  });
});

describe('cleanup', () => {
  it('cleans by default', async () => {
    mockTranscribe.mockResolvedValue({
      ...transcribed('Cleaned, with snippet.'),
      originalText: 'um cleaned with snippet',
    });
    const onComplete = jest.fn();

    await recordAndStop({ saveToHistory: false, onComplete });

    expect(mockTranscribe.mock.calls[0][0].cleanupUnavailable).toBeUndefined();
    expect(onComplete).toHaveBeenCalledWith('Cleaned, with snippet.');
  });

  it('marks cleanup unavailable and completes with the transcript as heard when off', async () => {
    mockTranscribe.mockResolvedValue({
      ...transcribed('Expanded snippet text'),
      originalText: 'what is sig',
    });
    const onComplete = jest.fn();

    await recordAndStop({ saveToHistory: false, cleanup: false, onComplete });

    const [request] = mockTranscribe.mock.calls[0];
    expect(request.cleanupRoute).toBeUndefined();
    expect(request.cleanupUnavailable).toEqual(expect.any(String));
    expect(onComplete).toHaveBeenCalledWith('what is sig');
  });
});

describe('cancelRecording', () => {
  const startHook = async (): Promise<
    ReturnType<typeof renderHook<ReturnType<typeof useAudioRecording>, unknown>>
  > => {
    const hook = renderHook(() => useAudioRecording({ saveToHistory: false }));
    await act(async () => {
      await hook.result.current.startRecording();
    });
    mockRecorder.isRecording = true;
    return hook;
  };

  it('stops the recorder and deletes the file it was writing', async () => {
    const { result } = await startHook();

    await act(async () => {
      await result.current.cancelRecording();
    });

    expect(mockRecorder.stop).toHaveBeenCalled();
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///tmp/rec.wav', {
      idempotent: true,
    });
    expect(result.current.isRecording).toBe(false);
  });

  it('still cancels when the file cannot be deleted', async () => {
    jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(new Error('EACCES'));
    const { result } = await startHook();

    await act(async () => {
      await expect(result.current.cancelRecording()).resolves.toBeUndefined();
    });

    expect(result.current.isRecording).toBe(false);
  });

  it('stops and deletes a recording a call or Siri paused', async () => {
    const { result } = await startHook();
    // The paused recorder reports not recording while the recording is still open.
    mockRecorder.isRecording = false;
    mockRecorder.stop.mockRejectedValueOnce(new Error('Recorder is paused'));

    await act(async () => {
      await expect(result.current.cancelRecording()).resolves.toBeUndefined();
    });

    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///tmp/rec.wav', {
      idempotent: true,
    });
    expect(result.current.isRecording).toBe(false);
  });

  it('leaves a finished recording alone when nothing is recording', async () => {
    const { result } = renderHook(() => useAudioRecording({ saveToHistory: false }));

    await act(async () => {
      await result.current.cancelRecording();
    });

    expect(mockRecorder.stop).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  });

  it('leaves the file to a stop already under way', async () => {
    mockTranscribe.mockResolvedValue(transcribed('Kept.'));
    let finishNativeStop: () => void = () => undefined;
    mockRecorder.stop.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishNativeStop = () => resolve(undefined);
        }),
    );
    const { result } = await startHook();

    let stopping: Promise<void> = Promise.resolve();
    await act(async () => {
      stopping = result.current.stopRecording();
      await result.current.cancelRecording();
    });
    await act(async () => {
      finishNativeStop();
      mockRecorder.isRecording = false;
      await stopping;
    });

    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  });

  it('keeps a send that lands during a cancel from transcribing the deleted file', async () => {
    let finishNativeStop: () => void = () => undefined;
    mockRecorder.stop.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          finishNativeStop = () => resolve(undefined);
        }),
    );
    const { result } = await startHook();

    let cancelling: Promise<void> = Promise.resolve();
    await act(async () => {
      cancelling = result.current.cancelRecording();
      await result.current.stopRecording();
    });
    await act(async () => {
      finishNativeStop();
      mockRecorder.isRecording = false;
      await cancelling;
    });

    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(mockTranscribe).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///tmp/rec.wav', {
      idempotent: true,
    });
  });

  it('keeps a send that lands while a cancel deletes the file from stopping again', async () => {
    let finishDelete: () => void = () => undefined;
    jest.mocked(FileSystem.deleteAsync).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
    );
    const { result } = await startHook();

    let cancelling: Promise<void> = Promise.resolve();
    await act(async () => {
      cancelling = result.current.cancelRecording();
      // The native stop resolves, so the cancel moves on to deleting the file.
      mockRecorder.isRecording = false;
      await Promise.resolve();
      expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1);
      await result.current.stopRecording();
    });
    await act(async () => {
      finishDelete();
      await cancelling;
    });

    expect(FileSystem.deleteAsync).toHaveBeenCalledTimes(1);
    expect(mockRecorder.stop).toHaveBeenCalledTimes(1);
    expect(mockTranscribe).not.toHaveBeenCalled();
    expect(result.current.isRecording).toBe(false);
  });

  it('leaves a transcription under way processing when cancelled', async () => {
    let finishTranscribing: () => void = () => undefined;
    mockTranscribe.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishTranscribing = () => resolve(transcribed('Kept.'));
        }),
    );
    const onComplete = jest.fn();
    const hook = renderHook(() => useAudioRecording({ saveToHistory: false, onComplete }));
    await act(async () => {
      await hook.result.current.startRecording();
    });
    mockRecorder.isRecording = true;

    let stopping: Promise<void> = Promise.resolve();
    await act(async () => {
      stopping = hook.result.current.stopRecording();
      await Promise.resolve();
      mockRecorder.isRecording = false;
    });
    await act(async () => {
      await hook.result.current.cancelRecording();
    });

    expect(hook.result.current.isProcessing).toBe(true);

    await act(async () => {
      finishTranscribing();
      await stopping;
    });
    expect(onComplete).toHaveBeenCalledWith('Kept.');
    expect(hook.result.current.isProcessing).toBe(false);
  });
});

it('deletes the original ephemeral capture when retention fails', async () => {
  jest.mocked(retainTranscriptAudio).mockRejectedValueOnce(new Error('ENOSPC: copy failed'));
  const onError = jest.fn();
  const { stopError } = await recordAndStop({ saveToHistory: false, onError });

  expect(stopError).toEqual(expect.objectContaining({ message: 'ENOSPC: copy failed' }));
  expect(onError).toHaveBeenCalledWith(stopError);
  expect(mockTranscribe).not.toHaveBeenCalled();
  expect(mockAddTranscript).not.toHaveBeenCalled();
  expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file:///tmp/rec.wav', { idempotent: true });
});

it('preserves a history capture when retention fails', async () => {
  jest.mocked(retainTranscriptAudio).mockRejectedValueOnce(new Error('ENOSPC: copy failed'));

  await recordAndStop({});

  expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
});

it('reports the retention error even when deleting its ephemeral capture fails', async () => {
  jest.mocked(retainTranscriptAudio).mockRejectedValueOnce(new Error('ENOSPC: copy failed'));
  jest.mocked(FileSystem.deleteAsync).mockRejectedValueOnce(new Error('Delete failed'));
  const onError = jest.fn();

  const { stopError } = await recordAndStop({ saveToHistory: false, onError });

  expect(stopError).toEqual(expect.objectContaining({ message: 'ENOSPC: copy failed' }));
  expect(onError).toHaveBeenCalledWith(stopError);
  expect(FileSystem.deleteAsync).toHaveBeenCalled();
});

it('saves spokenDurationMs from speech analysis on completed and failed recordings', async () => {
  jest.mocked(analyzeSpeechActivity).mockResolvedValueOnce({
    noSpeechLikely: false,
    durationMs: 3420.4,
  } as Awaited<ReturnType<typeof analyzeSpeechActivity>>);
  mockTranscribe.mockResolvedValueOnce(transcribed('Hello world'));

  await recordAndStop({});

  expect(mockAddTranscript).toHaveBeenCalledWith(
    expect.objectContaining({ spokenDurationMs: 3420 }),
  );

  jest.mocked(analyzeSpeechActivity).mockResolvedValueOnce({
    noSpeechLikely: false,
    durationMs: 5100,
  } as Awaited<ReturnType<typeof analyzeSpeechActivity>>);
  mockTranscribe.mockRejectedValueOnce(new Error('Network down'));

  await recordAndStop({});

  expect(mockAddFailedTranscript).toHaveBeenCalledWith(
    expect.objectContaining({ spokenDurationMs: 5100 }),
  );
});

it('falls back to elapsed recording time when speech analysis returns null or zero duration', async () => {
  const nowSpy = jest.spyOn(Date, 'now');
  try {
    nowSpy.mockReturnValueOnce(10_000).mockReturnValueOnce(12_750);
    jest.mocked(analyzeSpeechActivity).mockResolvedValueOnce(null);
    mockTranscribe.mockResolvedValueOnce(transcribed('Elapsed null VAD'));

    await recordAndStop({});

    expect(mockAddTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ spokenDurationMs: 2750 }),
    );

    nowSpy.mockReturnValueOnce(20_000).mockReturnValueOnce(24_100);
    jest.mocked(analyzeSpeechActivity).mockResolvedValueOnce({
      noSpeechLikely: false,
      durationMs: 0,
    } as Awaited<ReturnType<typeof analyzeSpeechActivity>>);
    mockTranscribe.mockResolvedValueOnce(transcribed('Elapsed zero VAD'));

    await recordAndStop({});

    expect(mockAddTranscript).toHaveBeenLastCalledWith(
      expect.objectContaining({ spokenDurationMs: 4100 }),
    );
  } finally {
    nowSpy.mockRestore();
  }
});
