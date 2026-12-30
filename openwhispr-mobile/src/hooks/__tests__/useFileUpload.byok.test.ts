import { act, renderHook } from '@testing-library/react-native';

const mockGetDocumentAsync = jest.fn();
const mockGetInfoAsync = jest.fn();
const mockSnapshotTranscriptionJob = jest.fn();
const mockTranscribeAndCleanup = jest.fn();
const mockRetainTranscriptAudio = jest.fn();
const mockAddTranscript = jest.fn();
const mockAddFailedTranscript = jest.fn();

const mockAudioToolsAvailable = jest.fn(() => false);
const mockTranscodeToWav = jest.fn();
const mockAudioToolsCleanup = jest.fn(async (..._args: unknown[]) => undefined);
const mockIsOggOpus = jest.fn((..._args: unknown[]) => false);
const mockIsLocalModelMissingError = jest.fn((err: unknown) =>
  err instanceof Error ? /not available|please download/i.test(err.message) : false,
);
const mockLocalServiceAvailable = jest.fn(() => true);
const mockLocalServiceReady = jest.fn(async (..._args: unknown[]) => true);
const mockDeleteManagedTranscriptAudio = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: (...args: unknown[]): unknown => mockGetDocumentAsync(...args),
}));
jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: (...args: unknown[]): unknown => mockGetInfoAsync(...args),
}));
jest.mock('../../../modules/audio-tools/src', () => ({
  AudioTools: {
    isAvailable: () => mockAudioToolsAvailable(),
    transcodeToWav: (...args: unknown[]): unknown => mockTranscodeToWav(...args),
    cleanup: (...args: unknown[]): unknown => mockAudioToolsCleanup(...args),
  },
}));
jest.mock('../../services/transcription/TranscriptionService', () => ({
  isOggOpus: (...args: unknown[]): unknown => mockIsOggOpus(...args),
  isLocalModelMissingError: (err: unknown): boolean => mockIsLocalModelMissingError(err),
}));
jest.mock('../../services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    isAvailable: () => mockLocalServiceAvailable(),
    isReadyForLanguage: (...args: unknown[]): unknown => mockLocalServiceReady(...args),
  },
}));
jest.mock('../../store/useTranscriptStore', () => ({
  createTranscriptId: () => 'upload-1',
  useTranscriptStore: (selector: (state: unknown) => unknown): unknown =>
    selector({ addTranscript: mockAddTranscript, addFailedTranscript: mockAddFailedTranscript }),
}));
jest.mock('../../lib/inferenceRouting', () => ({
  snapshotTranscriptionJob: (scope: string): unknown => mockSnapshotTranscriptionJob(scope),
  snapshotTextInference: () => ({}),
  getPickedLocalModel: () => undefined,
}));
jest.mock('../../lib/transcribeAndCleanup', () => ({
  transcribeAndCleanup: (...args: unknown[]): unknown => mockTranscribeAndCleanup(...args),
}));
jest.mock('../../lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguage: () => 'en',
}));
jest.mock('../../lib/permissions', () => ({ isNoSpeechError: () => false }));
jest.mock('../../lib/transcriptAudio', () => ({
  retainTranscriptAudio: (...args: unknown[]): unknown => mockRetainTranscriptAudio(...args),
  deleteManagedTranscriptAudio: (...args: unknown[]): unknown =>
    mockDeleteManagedTranscriptAudio(...args),
}));

import { useFileUpload } from '../useFileUpload';

const byokRoute = {
  provider: 'byok',
  inferenceRoute: {
    mode: 'providers',
    scope: 'upload',
    providerId: 'openai',
    modelId: 'whisper-1',
    endpoint: 'https://api.openai.com/v1',
    credentialRef: 'provider.openai',
  },
};
const MB = 1024 * 1024;

function pick(asset: { name: string; mimeType?: string; size?: number }): void {
  mockGetDocumentAsync.mockResolvedValue({
    canceled: false,
    assets: [{ uri: `file://picked/${asset.name}`, ...asset }],
  });
}

async function upload(): Promise<{ error?: Error; onError: jest.Mock }> {
  const onError = jest.fn();
  const { result } = renderHook(() => useFileUpload({ onError }));
  let error: Error | undefined;
  await act(async () => {
    await result.current.pickAndTranscribeFile().catch((thrown: Error) => {
      error = thrown;
    });
  });
  return { error, onError };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAudioToolsAvailable.mockReturnValue(false);
  mockIsOggOpus.mockReturnValue(false);
  mockLocalServiceAvailable.mockReturnValue(true);
  mockLocalServiceReady.mockResolvedValue(true);
  mockTranscodeToWav.mockResolvedValue({ uri: 'file://tmp/transcoded.wav', durationMs: 2_500 });
  mockSnapshotTranscriptionJob.mockReturnValue(byokRoute);
  mockGetInfoAsync.mockResolvedValue({ exists: true, size: 1 * MB });
  mockRetainTranscriptAudio.mockResolvedValue('file://docs/transcript-audio/upload-1.m4a');
  mockTranscribeAndCleanup.mockResolvedValue({
    text: 'hello',
    originalText: 'hello',
    transcription: { text: 'hello', provider: 'byok' },
  });
});

describe('provider uploads that the provider would reject', () => {
  it.each(['voice.aac', 'voice.opus', 'voice.oga'])(
    'refuses %s before creating a job',
    async (name) => {
      pick({ name, size: 1 * MB });
      const { error } = await upload();
      expect(error?.message).toBe(
        'Your provider accepts FLAC, MP3, MP4, M4A, OGG, WAV, or WEBM audio. Choose a file in one of those formats.',
      );
      expect(mockRetainTranscriptAudio).not.toHaveBeenCalled();
      expect(mockAddFailedTranscript).not.toHaveBeenCalled();
      expect(mockTranscribeAndCleanup).not.toHaveBeenCalled();
    },
  );

  it('refuses a file over 25 MB whose size the picker did not report', async () => {
    pick({ name: 'long.m4a' });
    mockGetInfoAsync.mockResolvedValue({ exists: true, size: 26 * MB });
    const { error } = await upload();
    expect(error?.message).toBe(
      'Your provider accepts audio files up to 25 MB. Choose a smaller file.',
    );
    expect(mockRetainTranscriptAudio).not.toHaveBeenCalled();
    expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  });

  it('sends a supported file within the limit to the provider', async () => {
    pick({ name: 'voice.m4a' });
    const { error } = await upload();
    expect(error).toBeUndefined();
    expect(mockTranscribeAndCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'byok', inferenceRoute: byokRoute.inferenceRoute }),
      expect.anything(),
    );
  });

  it('still lets OpenWhispr Cloud take AAC uploads', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'cloud' });
    pick({ name: 'voice.aac', size: 1 * MB });
    const { error } = await upload();
    expect(error).toBeUndefined();
    expect(mockTranscribeAndCleanup).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'cloud', requestContext: 'file', purpose: 'upload' }),
      expect.anything(),
    );
  });
});

describe('local Ogg-Opus uploads across iOS and Android/non-iOS', () => {
  it('transcodes WhatsApp .opus to WAV and passes .wav metadata on iOS (AudioTools available)', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'local' });
    mockAudioToolsAvailable.mockReturnValue(true);
    mockIsOggOpus.mockReturnValue(true);
    mockRetainTranscriptAudio.mockResolvedValue('file://docs/transcript-audio/upload-1.opus');
    pick({ name: 'AUDIO-2026-12-14-14-30-00.opus', mimeType: 'audio/opus', size: 1 * MB });

    const { error } = await upload();
    expect(error).toBeUndefined();
    expect(mockTranscodeToWav).toHaveBeenCalledWith('file://docs/transcript-audio/upload-1.opus');
    expect(mockTranscribeAndCleanup).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'local',
        audioUri: 'file://tmp/transcoded.wav',
        fileName: 'AUDIO-2026-12-14-14-30-00.wav',
        mimeType: 'audio/wav',
      }),
      expect.anything(),
    );
    expect(mockAudioToolsCleanup).toHaveBeenCalledWith(['file://tmp/transcoded.wav']);
  });

  it('refuses local Opus with device-neutral copy when AudioTools is unavailable (Android)', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'local' });
    mockAudioToolsAvailable.mockReturnValue(false);
    mockIsOggOpus.mockReturnValue(true);
    pick({ name: 'voice.oga', mimeType: 'audio/ogg; codecs=opus', size: 1 * MB });

    const { error } = await upload();
    expect(error?.message).toMatch(/on this device yet/i);
    expect(error?.message).not.toMatch(/iPhone/i);
    expect(mockRetainTranscriptAudio).not.toHaveBeenCalled();
    expect(mockTranscodeToWav).not.toHaveBeenCalled();
  });

  it('cleans up retained audio without saving a retryable row when non-Opus .ogg fails with AUDIO_UNSUPPORTED_OGG_CODEC', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'local' });
    mockAudioToolsAvailable.mockReturnValue(true);
    mockIsOggOpus.mockReturnValue(true);
    mockRetainTranscriptAudio.mockResolvedValue('file://docs/transcript-audio/upload-1.ogg');
    mockTranscodeToWav.mockRejectedValue(
      Object.assign(new Error('Only Opus audio inside Ogg containers is supported'), {
        code: 'AUDIO_UNSUPPORTED_OGG_CODEC',
      }),
    );
    pick({ name: 'vorbis.ogg', mimeType: 'audio/ogg', size: 1 * MB });

    const { error } = await upload();
    expect(error?.message).toMatch(/isn't Opus-encoded.*OpenWhispr Cloud/i);
    expect(mockAddFailedTranscript).not.toHaveBeenCalled();
    expect(mockDeleteManagedTranscriptAudio).toHaveBeenCalledWith(
      'file://docs/transcript-audio/upload-1.ogg',
    );
  });

  it('surfaces unreadable-audio error (not non-Opus Ogg) for corrupt .opus files', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'local' });
    mockAudioToolsAvailable.mockReturnValue(true);
    mockIsOggOpus.mockReturnValue(true);
    mockRetainTranscriptAudio.mockResolvedValue('file://docs/transcript-audio/upload-1.ogg');
    mockTranscodeToWav.mockRejectedValue(
      Object.assign(new Error('Invalid Ogg-Opus stream: Ogg page CRC mismatch'), {
        code: 'AUDIO_TRANSCODE_ERROR',
      }),
    );
    pick({ name: 'AUDIO-2026-12-14-14-30-00.opus', mimeType: 'audio/opus', size: 1 * MB });

    const { error } = await upload();
    expect(error?.message).toMatch(/Couldn't read this audio file/i);
    expect(error?.message).not.toMatch(/isn't Opus-encoded/i);
    expect(mockAddFailedTranscript).not.toHaveBeenCalled();
    expect(mockDeleteManagedTranscriptAudio).toHaveBeenCalledWith(
      'file://docs/transcript-audio/upload-1.ogg',
    );
  });

  it('cleans up temp and retained files without saving a failed row on zero-duration audio', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'local' });
    mockAudioToolsAvailable.mockReturnValue(true);
    mockRetainTranscriptAudio.mockResolvedValue('file://docs/transcript-audio/upload-1.ogg');
    mockTranscodeToWav.mockResolvedValue({ uri: 'file://tmp/empty.wav', durationMs: 0 });
    pick({ name: 'empty.opus', mimeType: 'audio/opus', size: 128 });

    const { error } = await upload();
    expect(error?.message).toMatch(/playable audio/i);
    expect(mockAudioToolsCleanup).toHaveBeenCalledWith(['file://tmp/empty.wav']);
    expect(mockDeleteManagedTranscriptAudio).toHaveBeenCalledWith(
      'file://docs/transcript-audio/upload-1.ogg',
    );
    expect(mockAddFailedTranscript).not.toHaveBeenCalled();
  });

  it('preserves retryable failed row with friendly copy on AUDIO_DISK_FULL_ERROR', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'local' });
    mockAudioToolsAvailable.mockReturnValue(true);
    mockRetainTranscriptAudio.mockResolvedValue('file://docs/transcript-audio/upload-1.ogg');
    mockTranscodeToWav.mockRejectedValue(
      Object.assign(new Error('No space left on device'), { code: 'AUDIO_DISK_FULL_ERROR' }),
    );
    pick({ name: 'long.opus', mimeType: 'audio/opus', size: 1 * MB });

    const { error } = await upload();
    expect(error?.message).toMatch(/storage space/i);
    expect(mockAddFailedTranscript).toHaveBeenCalledTimes(1);
    expect(mockDeleteManagedTranscriptAudio).not.toHaveBeenCalled();
  });

  it('triggers onLocalModelMissing before transcoding and supports retryWithCloud', async () => {
    mockSnapshotTranscriptionJob.mockReturnValue({ provider: 'local' });
    mockAudioToolsAvailable.mockReturnValue(true);
    mockLocalServiceReady.mockResolvedValue(false);
    mockIsOggOpus.mockReturnValue(true);
    mockRetainTranscriptAudio.mockResolvedValue('file://docs/transcript-audio/upload-1.ogg');
    pick({ name: 'voice.opus', mimeType: 'audio/opus', size: 1 * MB });

    let retryWithCloud: (() => void) | undefined;
    const onLocalModelMissing = jest.fn((retry: () => void) => {
      retryWithCloud = retry;
    });
    const { result } = renderHook(() => useFileUpload({ onLocalModelMissing }));
    await act(async () => {
      await result.current.pickAndTranscribeFile();
    });

    expect(onLocalModelMissing).toHaveBeenCalledTimes(1);
    expect(mockTranscodeToWav).not.toHaveBeenCalled();
    expect(mockAddFailedTranscript).toHaveBeenCalledTimes(1);

    await act(async () => {
      await retryWithCloud?.();
    });
    expect(mockTranscribeAndCleanup).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'cloud',
        audioUri: 'file://docs/transcript-audio/upload-1.ogg',
      }),
      expect.anything(),
    );
    expect(mockAddTranscript).toHaveBeenCalledWith(expect.objectContaining({ id: 'upload-1' }));
  });
});
