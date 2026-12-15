import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { BackgroundUploader } from '../../../../modules/background-uploader/src';
import { resolveMobileProviderRoute } from '@/lib/inferenceRouting';
import { transcribeWithProvider } from '@/services/providers/ProviderExecution';
import {
  cancelByokLiveDictation,
  startByokLiveDictation,
} from '@/android/dictation/byokLiveDictation';
import { openElevenLabsLiveDictation } from '@/android/providers/elevenLabsLive';
import { openGeminiLiveDictation } from '@/android/providers/geminiLive';
import type { ByokLiveSession, LiveDictationResult } from '@/android/providers/liveAudio';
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

jest.mock('../../../../modules/android-dictation/src', () => ({
  AndroidDictation: { streamDictationPcm: jest.fn(() => true) },
  dictationEvents: { addListener: jest.fn(() => ({ remove: jest.fn() })) },
}));

jest.mock('@/services/providers/ProviderExecution.android', () => ({
  providerApiKey: jest.fn(async () => 'byok-live-key'),
}));

jest.mock('@/services/providers/ProviderCredentials', () => ({
  subscribeProviderCredentialChanges: jest.fn(() => () => undefined),
}));

const makeLiveSession = (result: LiveDictationResult): jest.Mocked<ByokLiveSession> => ({
  send: jest.fn(),
  finish: jest.fn(async () => result),
  cancel: jest.fn(),
  stats: jest.fn(() => ({
    audioMs: 1000,
    turns: 1,
    ready: true,
    interims: 1,
    unheardMs: 0,
    turnEnded: true,
    messages: 3,
    messagesAfterEnd: 1,
  })),
});

let mockLiveSession = makeLiveSession({ ok: true, text: 'Live text.', partialKept: false });

jest.mock('@/android/providers/geminiLive', () => {
  const actual = jest.requireActual<typeof import('@/android/providers/geminiLive')>(
    '@/android/providers/geminiLive',
  );
  return { ...actual, openGeminiLiveDictation: jest.fn(() => mockLiveSession) };
});

jest.mock('@/android/providers/elevenLabsLive', () => {
  const actual = jest.requireActual<typeof import('@/android/providers/elevenLabsLive')>(
    '@/android/providers/elevenLabsLive',
  );
  return { ...actual, openElevenLabsLiveDictation: jest.fn(() => mockLiveSession) };
});

const mockTranscribeWithProvider = transcribeWithProvider as jest.MockedFunction<
  typeof transcribeWithProvider
>;

beforeEach(() => {
  cancelByokLiveDictation();
  jest.clearAllMocks();
  mockHints.mockReturnValue([]);
  mockResolvedProviderRoute = mockProviderRoute;
  mockLiveSession = makeLiveSession({ ok: true, text: 'Live text.', partialKept: false });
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

describe('BYOK live dictation end-to-end integration', () => {
  const geminiLiveRoute = {
    mode: 'providers' as const,
    scope: 'dictation' as const,
    providerId: 'gemini',
    modelId: 'gemini-transcribe-live-1',
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    credentialRef: 'provider.gemini',
  };

  const elevenLabsLiveRoute = {
    mode: 'providers' as const,
    scope: 'dictation' as const,
    providerId: 'elevenlabs',
    modelId: 'scribe_v3_live',
    endpoint: 'https://api.elevenlabs.io/v1',
    credentialRef: 'provider.elevenlabs',
  };

  const flush = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      size: 64_000,
      uri: 'file:///take.wav',
    } as never);
    mockTranscribeWithProvider.mockResolvedValue({
      text: 'Direct provider transcript',
      duration: 2,
    });
  });

  test.each([
    ['gemini', geminiLiveRoute, openGeminiLiveDictation],
    ['elevenlabs', elevenLabsLiveRoute, openElevenLabsLiveDictation],
  ] as const)(
    'consumes %s live transcript on dictation once, then falls through to batch on retry',
    async (providerId, route, openFn) => {
      mockResolvedProviderRoute = route;
      mockLiveSession = makeLiveSession({
        ok: true,
        text: `Live from ${providerId}.`,
        partialKept: false,
      });

      startByokLiveDictation({
        eventId: `job-${providerId}`,
        run: `run-${providerId}`,
        mode: 'dictate',
        language: 'en',
        route: { provider: 'byok', inferenceRoute: route },
      } as never);
      await flush();
      expect(openFn).toHaveBeenCalledTimes(1);

      const first = await TranscriptionService.transcribe({
        audioUri: 'file:///take.wav',
        provider: 'byok',
        requestContext: 'keyboard',
        jobId: `job-${providerId}`,
        inferenceRoute: route,
      });
      expect(first).toEqual({
        text: `Live from ${providerId}.`,
        duration: 0,
        provider: 'byok',
        inferenceRoute: route,
        endpoint: providerId,
      });
      expect(mockTranscribeWithProvider).not.toHaveBeenCalled();

      // Retry with the same jobId consumes batch `transcribeWithProvider` since live is one-shot.
      const retry = await TranscriptionService.transcribe({
        audioUri: 'file:///take.wav',
        provider: 'byok',
        requestContext: 'keyboard',
        jobId: `job-${providerId}`,
        inferenceRoute: route,
      });
      expect(retry).toMatchObject({
        text: 'Direct provider transcript',
        provider: 'byok',
        inferenceRoute: route,
      });
      expect(mockTranscribeWithProvider).toHaveBeenCalledTimes(1);
    },
  );

  test('falls straight through to batch transcribeWithProvider when the live session fails', async () => {
    mockResolvedProviderRoute = elevenLabsLiveRoute;
    mockLiveSession = makeLiveSession({ ok: false, why: 'stalled' });

    startByokLiveDictation({
      eventId: 'job-fallback',
      run: 'run-fallback',
      mode: 'dictate',
      language: 'en',
      route: { provider: 'byok', inferenceRoute: elevenLabsLiveRoute },
    } as never);
    await flush();

    const response = await TranscriptionService.transcribe({
      audioUri: 'file:///take.wav',
      provider: 'byok',
      requestContext: 'keyboard',
      jobId: 'job-fallback',
      inferenceRoute: elevenLabsLiveRoute,
    });
    expect(response).toMatchObject({
      text: 'Direct provider transcript',
      provider: 'byok',
      inferenceRoute: elevenLabsLiveRoute,
      endpoint: 'elevenlabs',
    });
    expect(mockTranscribeWithProvider).toHaveBeenCalledWith(
      expect.objectContaining({ audioUri: 'file:///take.wav', route: elevenLabsLiveRoute }),
    );
  });

  test('upload scope never consumes a live session', async () => {
    mockResolvedProviderRoute = { ...geminiLiveRoute, scope: 'upload' };
    mockLiveSession = makeLiveSession({
      ok: true,
      text: 'Should not be used.',
      partialKept: false,
    });

    startByokLiveDictation({
      eventId: 'job-upload',
      run: 'run-upload',
      mode: 'dictate',
      language: 'en',
      route: { provider: 'byok', inferenceRoute: geminiLiveRoute },
    } as never);
    await flush();

    const response = await TranscriptionService.transcribe({
      audioUri: 'file:///upload.m4a',
      provider: 'byok',
      requestContext: 'file',
      jobId: 'job-upload',
      inferenceRoute: mockResolvedProviderRoute,
    });
    expect(mockLiveSession.finish).not.toHaveBeenCalled();
    expect(response).toMatchObject({ text: 'Direct provider transcript' });
    expect(mockTranscribeWithProvider).toHaveBeenCalledTimes(1);
  });
});
