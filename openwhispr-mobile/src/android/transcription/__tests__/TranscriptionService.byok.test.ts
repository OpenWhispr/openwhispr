import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { BackgroundUploader } from '../../../../modules/background-uploader/src';
import { resolveMobileProviderRoute } from '@/lib/inferenceRouting';
import { transcribeWithProvider } from '@/services/providers/ProviderExecution';
import { isPromptEcho, TranscriptionService } from '@/android/transcription/TranscriptionService';
import type { TranscriptionRequest } from '@/android/types';

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '1.2.1' } },
}));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ sessionCookie: 'test-session-cookie' }) },
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));
jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: jest.fn(),
  uploadAsync: jest.fn(),
  FileSystemUploadType: { MULTIPART: 1 },
  FileSystemSessionType: { FOREGROUND: 0 },
}));
jest.mock('@/services/transcription/LocalWhisperService', () => ({ LocalWhisperService: {} }));
jest.mock('@/android/shared/services/transcription/LocalWhisperService', () =>
  jest.requireMock('@/services/transcription/LocalWhisperService'),
);
jest.mock('@/android/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {},
}));
const mockHints = jest.fn((): string[] => []);
jest.mock('@/lib/dictationHints', () => ({
  buildDictationHintTiers: () => [mockHints(), [], []],
  buildLlmDictionary: () => ({ personal: mockHints(), shared: [] }),
  isDictationContext: () => true,
}));
jest.mock('@/android/shared/lib/dictationHints', () => jest.requireMock('@/lib/dictationHints'));
jest.mock('@/android/dictation/cleanupTranscript', () => ({ CLEANUP_TIMEOUT_MS: 30000 }));
jest.mock('../../../../modules/background-uploader/src', () => ({
  BackgroundUploader: { isAvailable: () => true, upload: jest.fn() },
}));
jest.mock('@/android/transcription/cloudAudio', () => ({
  CloudAudioTools: { isAvailable: () => true, splitToChunks: jest.fn(), cleanup: jest.fn() },
}));
jest.mock('../../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { setItem: jest.fn() },
  APP_GROUP_KEYS: {},
}));
jest.mock('@/android/shared/modules/app-group-storage/index', () =>
  jest.requireMock('../../../../modules/app-group-storage/src'),
);

const mockProviderRoute = {
  mode: 'providers',
  scope: 'dictation',
  providerId: 'groq',
  modelId: 'whisper-large-v3-turbo',
  endpoint: 'https://api.groq.com/openai/v1',
  credentialRef: 'provider.groq',
} as const;
let mockResolvedProviderRoute: NonNullable<TranscriptionRequest['inferenceRoute']> =
  mockProviderRoute;

const mockCleanupRoute = {
  mode: 'providers',
  scope: 'cleanup',
  providerId: 'openai',
  modelId: 'gpt-4o-mini',
  endpoint: 'https://api.openai.com/v1',
  credentialRef: 'provider.openai',
} as const;

jest.mock('@/lib/inferenceRouting', () => ({
  resolveMobileProviderRoute: jest.fn(async () => mockResolvedProviderRoute),
  getInferenceSelection: () => undefined,
}));
jest.mock(
  '@/services/providers/ProviderExecution',
  () => ({
    transcribeWithProvider: jest.fn(async () => ({
      text: 'Direct provider transcript',
      duration: 2,
    })),
  }),
  { virtual: true },
);

const mockClearRecovery = jest.fn();
jest.mock('@/lib/keyboardInferenceRoute', () => ({
  clearKeyboardProviderRecovery: (jobId: string) => mockClearRecovery(jobId),
}));
jest.mock('@/android/lib/keyboardInferenceRoute', () =>
  jest.requireMock('@/lib/keyboardInferenceRoute'),
);

// Metro loads ProviderExecution.android.ts on the phone, which takes `speakerTurns`.
const mockTranscribeWithProvider = transcribeWithProvider as unknown as jest.MockedFunction<
  typeof import('@/services/providers/ProviderExecution.android').transcribeWithProvider
>;

beforeEach(() => {
  jest.clearAllMocks();
  mockHints.mockReturnValue([]);
  mockResolvedProviderRoute = mockProviderRoute;
});

const originalPlatform = Platform.OS;
afterEach(() => {
  Platform.OS = originalPlatform;
});

test('cancels Android BYOK transcription through its existing provider execution scope', async () => {
  Platform.OS = 'android';
  const controller = new AbortController();
  let started!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: () => void;
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  mockTranscribeWithProvider.mockImplementationOnce(async (input) => {
    started();
    await held;
    if (input.signal?.aborted) throw Object.assign(new Error('cancelled'), { name: 'AbortError' });
    return { text: 'late provider text', duration: 1 };
  });
  const request = {
    audioUri: 'file:///cancel.wav',
    provider: 'byok' as const,
    inferenceRoute: mockProviderRoute,
    signal: controller.signal,
  };
  const pending = TranscriptionService.transcribe(request).then(
    (value) => ({ value }),
    (error: Error) => ({ error }),
  );
  await ready;
  controller.abort();
  finish();
  expect(await pending).toMatchObject({ error: { name: 'AbortError' } });
});

test('BYOK returns provider metadata without an OpenWhispr session or upload', async (): Promise<void> => {
  const response = await TranscriptionService.transcribe({
    audioUri: 'file:///recording.wav',
    provider: 'byok',
    requestContext: 'recording',
    inferenceRoute: mockProviderRoute,
  });

  expect(response).toMatchObject({
    text: 'Direct provider transcript',
    provider: 'byok',
    inferenceRoute: mockProviderRoute,
  });
  expect(BackgroundUploader.upload).not.toHaveBeenCalled();
  expect(FileSystem.uploadAsync).not.toHaveBeenCalled();
});

// Local Mode keeps dictation on this iPhone, but an upload goes to the provider saved for uploads.
test.each([
  ['file', 'upload', true],
  ['recording', 'dictation', false],
] as const)(
  'lets a %s go to its saved provider only when it is an upload',
  async (requestContext, scope, allowRemoteContent): Promise<void> => {
    await TranscriptionService.transcribe({
      audioUri: 'file:///clip.wav',
      provider: 'byok',
      requestContext,
      inferenceRoute: mockProviderRoute,
    });
    expect(resolveMobileProviderRoute).toHaveBeenCalledWith(
      scope,
      mockProviderRoute,
      false,
      allowRemoteContent,
    );
  },
);

test('BYOK recovery snapshot preserves the pinned text stages and client job ID', async (): Promise<void> => {
  await TranscriptionService.transcribe({
    audioUri: 'file:///recording.wav',
    provider: 'byok',
    requestContext: 'keyboard',
    clientTranscriptionId: 'client-job-42',
    inferenceRoute: mockProviderRoute,
    cleanupRoute: mockCleanupRoute,
    cleanupUnavailable: 'cleanup unavailable',
  });

  const providerInput = mockTranscribeWithProvider.mock.calls[0]?.[0];
  expect(JSON.parse(providerInput?.routeSnapshot ?? '')).toEqual({
    version: 1,
    jobId: 'client-job-42',
    requestContext: 'keyboard',
    route: {
      provider: 'byok',
      inferenceRoute: mockProviderRoute,
      cleanupRoute: mockCleanupRoute,
      cleanupUnavailable: 'cleanup unavailable',
    },
  });
});

test('BYOK sends the custom dictionary as the transcription prompt', async (): Promise<void> => {
  mockHints.mockReturnValue(['OpenWhispr', 'Gizmo']);
  await TranscriptionService.transcribe({
    audioUri: 'file:///recording.wav',
    provider: 'byok',
    requestContext: 'recording',
    inferenceRoute: mockProviderRoute,
  });
  expect(mockTranscribeWithProvider).toHaveBeenCalledWith(
    expect.objectContaining({ prompt: 'OpenWhispr, Gizmo' }),
  );
});

test('BYOK omits the prompt when the dictionary is empty', async (): Promise<void> => {
  await TranscriptionService.transcribe({
    audioUri: 'file:///recording.wav',
    provider: 'byok',
    requestContext: 'recording',
    inferenceRoute: mockProviderRoute,
  });
  expect(mockTranscribeWithProvider.mock.calls[0]?.[0]?.prompt).toBeUndefined();
});

test('BYOK trims an oversized dictionary to the Groq prompt budget at an entry boundary', async (): Promise<void> => {
  const entries = Array.from({ length: 120 }, (_, index) => `Vocabulary${index}`);
  mockHints.mockReturnValue(entries);
  expect(entries.join(', ').length).toBeGreaterThan(890);

  await TranscriptionService.transcribe({
    audioUri: 'file:///recording.wav',
    provider: 'byok',
    requestContext: 'recording',
    inferenceRoute: mockProviderRoute,
  });

  const prompt = mockTranscribeWithProvider.mock.calls[0]?.[0]?.prompt ?? '';
  expect(prompt.length).toBeGreaterThan(0);
  expect(prompt.length).toBeLessThanOrEqual(890);
  const sent = prompt.split(', ');
  expect(sent).toEqual(entries.slice(0, sent.length));
});

test('BYOK keeps a 2000-char dictionary intact for gpt-4o-transcribe', async (): Promise<void> => {
  mockResolvedProviderRoute = {
    mode: 'providers',
    scope: 'dictation',
    providerId: 'openai',
    modelId: 'gpt-4o-transcribe',
    endpoint: 'https://api.openai.com/v1',
    credentialRef: 'provider.openai',
  };
  const entries = Array.from(
    { length: 200 },
    (_, index) => `Term${String(index).padStart(4, '0')}`,
  );
  const full = entries.join(', ');
  const padded = `${full}, ${'x'.repeat(2000 - full.length - 2)}`;
  expect(padded.length).toBe(2000);
  mockHints.mockReturnValue(padded.split(', '));

  await TranscriptionService.transcribe({
    audioUri: 'file:///recording.wav',
    provider: 'byok',
    requestContext: 'recording',
    inferenceRoute: mockResolvedProviderRoute,
  });

  expect(mockTranscribeWithProvider.mock.calls[0]?.[0]?.prompt).toBe(padded);
});

test('BYOK silence clears the recovery entry, since callers discard the audio', async (): Promise<void> => {
  mockTranscribeWithProvider.mockRejectedValueOnce(
    Object.assign(new Error('No speech detected'), { code: 'NO_SPEECH' }),
  );
  await expect(
    TranscriptionService.transcribe({
      audioUri: 'file:///recording.wav',
      provider: 'byok',
      requestContext: 'recording',
      jobId: 'recording-7',
      inferenceRoute: mockProviderRoute,
    }),
  ).rejects.toThrow('No speech detected');
  expect(mockClearRecovery).toHaveBeenCalledWith('recording-7');
});

describe('a recording over the provider’s upload limit', () => {
  const { CloudAudioTools } = jest.requireMock('@/android/transcription/cloudAudio') as {
    CloudAudioTools: { splitToChunks: jest.Mock; cleanup: jest.Mock };
  };
  const meeting = (providerId: string) => ({
    ...mockProviderRoute,
    scope: 'upload' as const,
    providerId,
  });

  beforeEach(() => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      size: 40 * 1024 * 1024,
      uri: 'file:///meeting.wav',
    } as never);
    CloudAudioTools.splitToChunks.mockResolvedValue({
      chunks: ['file:///part-0.wav', 'file:///part-1.wav', 'file:///part-2.wav'],
      durationMs: 360_000,
    });
  });

  test('goes in 2-minute parts to a 25 MB provider, joined in order, and cleans up', async () => {
    mockResolvedProviderRoute = meeting('openai');
    mockTranscribeWithProvider
      .mockResolvedValueOnce({ text: 'First part.', duration: 120 })
      .mockRejectedValueOnce(Object.assign(new Error('No speech'), { code: 'NO_SPEECH' }))
      .mockResolvedValueOnce({ text: 'Last part.', duration: 120 });
    const response = await TranscriptionService.transcribe({
      audioUri: 'file:///meeting.wav',
      provider: 'byok',
      requestContext: 'file',
      purpose: 'meeting',
    });
    expect(CloudAudioTools.splitToChunks).toHaveBeenCalledWith(
      'file:///meeting.wav',
      120,
      undefined,
    );
    expect(mockTranscribeWithProvider.mock.calls.map(([input]) => input.audioUri)).toEqual([
      'file:///part-0.wav',
      'file:///part-1.wav',
      'file:///part-2.wav',
    ]);
    // A silent part adds nothing.
    expect(response).toMatchObject({ text: 'First part. Last part.', provider: 'byok' });
    expect(CloudAudioTools.cleanup).toHaveBeenCalledWith([
      'file:///part-0.wav',
      'file:///part-1.wav',
      'file:///part-2.wav',
    ]);
  });

  test('asks every part of a meeting for speakers and puts their turns on the meeting’s clock', async () => {
    mockResolvedProviderRoute = meeting('openai');
    const turn = (text: string, startMs: number, speaker: string) => ({
      text,
      startMs,
      endMs: startMs + 1000,
      speaker,
    });
    mockTranscribeWithProvider
      .mockResolvedValueOnce({ text: 'Hi.', duration: 120, turns: [turn('Hi.', 500, 'A')] })
      .mockRejectedValueOnce(Object.assign(new Error('No speech'), { code: 'NO_SPEECH' }))
      .mockResolvedValueOnce({ text: 'Bye.', duration: 120, turns: [turn('Bye.', 2000, 'A')] });
    const response = await TranscriptionService.transcribe({
      audioUri: 'file:///meeting.wav',
      provider: 'byok',
      requestContext: 'file',
      purpose: 'meeting',
    });
    expect(mockTranscribeWithProvider.mock.calls.every(([input]) => input.speakerTurns)).toBe(true);
    expect(response.turnsInParts).toBe(true);
    expect(response.turns).toEqual([
      turn('Hi.', 500, '0:A'),
      { text: 'Bye.', startMs: 242_000, endMs: 243_000, speaker: '2:A' },
    ]);
  });

  test('returns no turns when a part with speech came back without them', async () => {
    mockResolvedProviderRoute = meeting('openai');
    mockTranscribeWithProvider
      .mockResolvedValueOnce({
        text: 'Hi.',
        duration: 120,
        turns: [{ text: 'Hi.', startMs: 0, endMs: 900, speaker: 'A' }],
      })
      .mockResolvedValueOnce({ text: 'Middle.', duration: 120 })
      .mockResolvedValueOnce({ text: 'Bye.', duration: 120 });
    const response = await TranscriptionService.transcribe({
      audioUri: 'file:///meeting.wav',
      provider: 'byok',
      requestContext: 'file',
      purpose: 'meeting',
    });
    expect(response.turns).toBeUndefined();
  });

  test('sends a part that came back as the dictionary once more without it', async () => {
    mockResolvedProviderRoute = meeting('openai');
    mockHints.mockReturnValue(['Orukeet', 'SOC2']);
    CloudAudioTools.splitToChunks.mockResolvedValueOnce({
      chunks: ['file:///part-0.wav', 'file:///part-1.wav'],
      durationMs: 240_000,
    });
    mockTranscribeWithProvider
      .mockResolvedValueOnce({ text: 'Orukeet, SOC2', duration: 120 })
      .mockResolvedValueOnce({ text: 'Second part.', duration: 120 })
      .mockResolvedValueOnce({ text: 'First part.', duration: 120 });
    const response = await TranscriptionService.transcribe({
      audioUri: 'file:///meeting.wav',
      provider: 'byok',
      requestContext: 'file',
    });
    expect(response.text).toBe('First part. Second part.');
    const calls = mockTranscribeWithProvider.mock.calls.map(([input]) => [
      input.audioUri,
      input.prompt,
    ]);
    expect(calls).toContainEqual(['file:///part-0.wav', 'Orukeet, SOC2']);
    expect(calls).toContainEqual(['file:///part-0.wav', undefined]);
    expect(calls.filter(([uri]) => uri === 'file:///part-1.wav')).toEqual([
      ['file:///part-1.wav', 'Orukeet, SOC2'],
    ]);
  });

  test.each(['deepgram', 'assemblyai'])(
    'goes whole to %s, which takes far larger files',
    async (providerId) => {
      mockResolvedProviderRoute = meeting(providerId);
      await TranscriptionService.transcribe({
        audioUri: 'file:///meeting.wav',
        provider: 'byok',
        requestContext: 'file',
      });
      expect(CloudAudioTools.splitToChunks).not.toHaveBeenCalled();
      expect(mockTranscribeWithProvider).toHaveBeenCalledTimes(1);
      expect(mockTranscribeWithProvider.mock.calls[0][0].audioUri).toBe('file:///meeting.wav');
    },
  );

  test('fails as a whole when a part fails, and still cleans up', async () => {
    mockResolvedProviderRoute = meeting('groq');
    mockTranscribeWithProvider.mockRejectedValue(new Error('Groq is rate limited.'));
    await expect(
      TranscriptionService.transcribe({
        audioUri: 'file:///meeting.wav',
        provider: 'byok',
        requestContext: 'file',
      }),
    ).rejects.toThrow('Groq is rate limited.');
    expect(CloudAudioTools.cleanup).toHaveBeenCalled();
    mockTranscribeWithProvider.mockReset();
  });
});

test.each([
  ['Orukeet, Saket, GCP, SOTA, SOC2', true],
  ['Orukeet, Saket context: ### Orukeet, SOC2 ###', true],
  ['We agreed on the SOC2 audit with Saket.', false],
  ['', false],
])('isPromptEcho(%j) is %s', (text, echo) => {
  expect(isPromptEcho(text, 'Orukeet, Saket, GCP, SOTA, SOC2')).toBe(echo);
});

test('never calls an answer an echo when no prompt was sent', () => {
  expect(isPromptEcho('Hello there', '')).toBe(false);
});
