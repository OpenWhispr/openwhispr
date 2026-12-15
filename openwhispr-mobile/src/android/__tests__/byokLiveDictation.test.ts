import { AndroidDictation } from '../../../modules/android-dictation/src';
import { dlog } from '@/android/lib/debugLog';
import { resolveMobileProviderRoute } from '@/lib/inferenceRouting';
import { providerApiKey } from '@/services/providers/ProviderExecution.android';
import {
  cancelByokLiveDictation,
  startByokLiveDictation,
  takeByokLiveTranscript,
} from '../dictation/byokLiveDictation';
import type { AndroidJob } from '../pipeline';
import { openElevenLabsLiveDictation } from '../providers/elevenLabsLive';
import { openGeminiLiveDictation } from '../providers/geminiLive';
import type { ByokLiveSession, LiveDictationResult } from '../providers/liveAudio';

let mockPcmListener: ((event: { run: string; audio: string; voiced: boolean }) => void) | undefined;
let mockCredentialListener: ((reference: string | null) => void) | undefined;

jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: { streamDictationPcm: jest.fn(() => true) },
  dictationEvents: {
    addListener: jest.fn((event: string, listener: (payload: any) => void) => {
      if (event === 'dictation-pcm') mockPcmListener = listener;
      return { remove: jest.fn() };
    }),
  },
}));

jest.mock('@/services/providers/ProviderCredentials', () => ({
  subscribeProviderCredentialChanges: jest.fn((listener: (reference: string | null) => void) => {
    mockCredentialListener = listener;
    return () => undefined;
  }),
}));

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

let mockResolvedRoute: typeof geminiLiveRoute | typeof elevenLabsLiveRoute = geminiLiveRoute;

jest.mock('@/lib/inferenceRouting', () => ({
  resolveMobileProviderRoute: jest.fn(async () => mockResolvedRoute),
}));

jest.mock('@/services/providers/ProviderExecution.android', () => ({
  providerApiKey: jest.fn(async () => 'secret-api-key'),
}));

jest.mock('@/android/shared/lib/dictationHints', () => ({
  buildDictationHintTiers: () => [['OpenWhispr', 'a'.repeat(30)], ['Gizmo'], []],
}));

const createMockSession = (text = 'Live transcript.'): jest.Mocked<ByokLiveSession> => ({
  send: jest.fn(),
  finish: jest.fn(
    async (): Promise<LiveDictationResult> => ({ ok: true, text, partialKept: false }),
  ),
  cancel: jest.fn(),
  stats: jest.fn(() => ({
    audioMs: 1400,
    turns: 1,
    ready: true,
    interims: 3,
    unheardMs: 0,
    turnEnded: true,
    messages: 5,
    messagesAfterEnd: 1,
  })),
});

let mockGeminiSession = createMockSession();
let mockElevenSession = createMockSession();

jest.mock('../providers/geminiLive', () => {
  const actual =
    jest.requireActual<typeof import('../providers/geminiLive')>('../providers/geminiLive');
  return {
    ...actual,
    openGeminiLiveDictation: jest.fn(() => mockGeminiSession),
  };
});

jest.mock('../providers/elevenLabsLive', () => {
  const actual = jest.requireActual<typeof import('../providers/elevenLabsLive')>(
    '../providers/elevenLabsLive',
  );
  return {
    ...actual,
    openElevenLabsLiveDictation: jest.fn(() => mockElevenSession),
  };
});

jest.mock('@/android/lib/debugLog', () => ({
  dlog: { info: jest.fn(), warn: jest.fn() },
  startTimer: () => () => 12,
  wordCount: (text: string) => text.split(/\s+/).filter(Boolean).length,
  errorCode: () => undefined,
  safeError: (err: unknown) => (err as Error)?.message ?? 'error',
}));

const makeJob = (overrides: Partial<AndroidJob> = {}): AndroidJob =>
  ({
    eventId: 'job-1',
    run: 'd-1',
    mode: 'dictate',
    language: 'en',
    route: { provider: 'byok', inferenceRoute: mockResolvedRoute },
    ...overrides,
  }) as unknown as AndroidJob;

const flush = () => new Promise((resolve) => setImmediate(resolve));
const streamPcmMock = AndroidDictation!.streamDictationPcm as jest.Mock;

beforeEach(() => {
  cancelByokLiveDictation();
  jest.clearAllMocks();
  mockResolvedRoute = geminiLiveRoute;
  mockGeminiSession = createMockSession('Gemini live text.');
  mockElevenSession = createMockSession('ElevenLabs live text.');
});

it('streams Gemini Transcribe Live 1 audio, logs shape-only metrics, and consumes at most once', async () => {
  startByokLiveDictation(makeJob());
  await flush();

  expect(resolveMobileProviderRoute).toHaveBeenCalledWith('dictation', geminiLiveRoute);
  expect(providerApiKey).toHaveBeenCalledWith(geminiLiveRoute);
  expect(openGeminiLiveDictation).toHaveBeenCalledWith({
    apiKey: 'secret-api-key',
    language: 'en',
    terms: ['Gizmo', 'OpenWhispr', 'a'.repeat(30)],
  });
  expect(streamPcmMock).toHaveBeenCalledWith('d-1');

  mockPcmListener!({ run: 'd-1', audio: 'AAA=', voiced: true });
  mockPcmListener!({ run: 'd-other', audio: 'BBB=', voiced: false });
  expect(mockGeminiSession.send).toHaveBeenCalledTimes(1);
  expect(mockGeminiSession.send).toHaveBeenCalledWith('AAA=', true);

  await expect(takeByokLiveTranscript('job-1')).resolves.toBe('Gemini live text.');
  expect(dlog.info).toHaveBeenLastCalledWith('dict', 'live.result', {
    run: 'd-1',
    provider: 'gemini',
    model: 'gemini-transcribe-live-1',
    wait_ms: 12,
    audio_ms: 1400,
    turns: 1,
    interims: 3,
    unheard_ms: 0,
    ended: true,
    messages: 5,
    after_end: 1,
    mode: 'live',
    partial_kept: undefined,
    chars: 17,
    words: 3,
  });
  // Never logs transcript text.
  expect(JSON.stringify(jest.mocked(dlog.info).mock.calls)).not.toContain('Gemini live text.');

  // One-shot consumption: any retry gets null so batch runs on the saved WAV.
  await expect(takeByokLiveTranscript('job-1')).resolves.toBeNull();
});

it('streams ElevenLabs Scribe v3 Live with strict 50x20 keyterms', async () => {
  mockResolvedRoute = elevenLabsLiveRoute;
  startByokLiveDictation(
    makeJob({ route: { provider: 'byok', inferenceRoute: elevenLabsLiveRoute } }),
  );
  await flush();

  expect(openElevenLabsLiveDictation).toHaveBeenCalledWith({
    apiKey: 'secret-api-key',
    language: 'en',
    // 30-char word was filtered before filling the realtime keyterm budget.
    terms: ['Gizmo', 'OpenWhispr'],
  });
  await expect(takeByokLiveTranscript('job-1')).resolves.toBe('ElevenLabs live text.');
});

it.each([
  ['gemini batch default', { providerId: 'gemini', modelId: 'gemini-transcribe-1' }],
  ['gemini legacy batch', { providerId: 'gemini', modelId: 'gemini-3.5-transcribe' }],
  ['elevenlabs batch v3', { providerId: 'elevenlabs', modelId: 'scribe_v3' }],
  ['elevenlabs batch v2', { providerId: 'elevenlabs', modelId: 'scribe_v2' }],
  ['openai', { providerId: 'openai', modelId: 'gpt-transcribe' }],
])('never opens a live session for %s', async (_label, routeOverride) => {
  startByokLiveDictation(
    makeJob({
      route: {
        provider: 'byok',
        inferenceRoute: { ...geminiLiveRoute, ...routeOverride },
      },
    }),
  );
  await flush();
  expect(resolveMobileProviderRoute).not.toHaveBeenCalled();
  expect(openGeminiLiveDictation).not.toHaveBeenCalled();
  expect(openElevenLabsLiveDictation).not.toHaveBeenCalled();
  await expect(takeByokLiveTranscript('job-1')).resolves.toBeNull();
});

it.each(['refused', 'quota', 'rate_limited', 'not_ready', 'lost', 'stalled', 'empty'] as const)(
  'falls back to batch (returns null) and logs err_code/close_code when live finishes with %s',
  async (why) => {
    mockGeminiSession.finish.mockResolvedValueOnce({ ok: false, why });
    mockGeminiSession.stats.mockReturnValueOnce({
      audioMs: 400,
      turns: 0,
      ready: false,
      interims: 0,
      unheardMs: 400,
      turnEnded: false,
      messages: 2,
      messagesAfterEnd: 0,
      errorCode: 'input_error',
      closeCode: 1008,
    });
    startByokLiveDictation(makeJob());
    await flush();
    await expect(takeByokLiveTranscript('job-1')).resolves.toBeNull();
    expect(dlog.warn).toHaveBeenLastCalledWith(
      'dict',
      'live.result',
      expect.objectContaining({
        provider: 'gemini',
        mode: 'batch',
        why,
        err_code: 'input_error',
        close_code: 1008,
      }),
    );
  },
);

it('cancels the session when native streamDictationPcm reports the take is no longer held', async () => {
  streamPcmMock.mockReturnValueOnce(false);
  startByokLiveDictation(makeJob());
  await flush();
  expect(mockGeminiSession.cancel).toHaveBeenCalledTimes(1);
  await expect(takeByokLiveTranscript('job-1')).resolves.toBeNull();
});

it('cancels cleanly on cancelByokLiveDictation(jobId) and AbortSignal abort', async () => {
  let resolveFinish!: (res: LiveDictationResult) => void;
  mockGeminiSession.finish.mockImplementationOnce(
    () => new Promise((resolve) => (resolveFinish = resolve)),
  );
  startByokLiveDictation(makeJob());
  await flush();

  cancelByokLiveDictation('other-job');
  expect(mockGeminiSession.cancel).not.toHaveBeenCalled();

  const controller = new AbortController();
  const pending = takeByokLiveTranscript('job-1', controller.signal);
  await flush();
  controller.abort();
  expect(mockGeminiSession.cancel).toHaveBeenCalledTimes(1);
  resolveFinish({ ok: false, why: 'lost' });
  await expect(pending).resolves.toBeNull();
});

it('cancels the active live session immediately when its credential changes or all credentials clear', async () => {
  startByokLiveDictation(makeJob());
  await flush();

  // Unrelated provider key rotation leaves the active Gemini live take running.
  mockCredentialListener?.('provider.openai');
  expect(mockGeminiSession.cancel).not.toHaveBeenCalled();

  // Rotating/removing the active Gemini credential cancels the live socket immediately.
  mockCredentialListener?.('provider.gemini');
  expect(mockGeminiSession.cancel).toHaveBeenCalledTimes(1);
  await expect(takeByokLiveTranscript('job-1')).resolves.toBeNull();

  // Full credential reset (`null`) also cancels any active live take.
  mockGeminiSession = createMockSession('Second take.');
  startByokLiveDictation(makeJob({ eventId: 'job-2', run: 'd-2' }));
  await flush();
  mockCredentialListener?.(null);
  expect(mockGeminiSession.cancel).toHaveBeenCalledTimes(1);
  await expect(takeByokLiveTranscript('job-2')).resolves.toBeNull();
});
