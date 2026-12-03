import { AndroidDictation } from '../../../modules/android-dictation/src';
import { resolveMobileProviderRoute } from '@/lib/inferenceRouting';
import { openGeminiLiveDictation, type LiveDictationResult } from '../providers/geminiLive';
import {
  cancelLiveDictation,
  startLiveDictation,
  takeLiveTranscript,
} from '../dictation/liveDictation';
import { dlog } from '@/android/lib/debugLog';
import type { AndroidJob } from '../pipeline';

let mockPcm: ((event: { run: string; audio: string; voiced: boolean }) => void) | undefined;
jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: { streamDictationPcm: jest.fn(() => true) },
  dictationEvents: {
    addListener: jest.fn((event: string, listener: (event: any) => void) => {
      if (event === 'dictation-pcm') mockPcm = listener;
      return { remove: jest.fn() };
    }),
  },
}));
const mockRoute = {
  mode: 'providers',
  scope: 'dictation',
  providerId: 'gemini',
  modelId: 'gemini-3.5-transcribe',
  endpoint: 'https://generativelanguage.googleapis.com/v1beta',
  credentialRef: 'provider.gemini',
};
jest.mock('@/lib/inferenceRouting', () => ({
  resolveMobileProviderRoute: jest.fn(async () => mockRoute),
}));
jest.mock('@/services/providers/ProviderExecution.android', () => ({
  providerApiKey: jest.fn(async () => 'gemini-key'),
}));
jest.mock('@/android/shared/lib/dictationHints', () => ({
  buildDictationHintTiers: () => [['OpenWhispr'], [], []],
}));
const mockSession = {
  send: jest.fn(),
  finish: jest.fn(
    async (): Promise<LiveDictationResult> => ({ ok: true, text: 'Live.', partialKept: false }),
  ),
  cancel: jest.fn(),
  stats: () => ({
    audioMs: 1200,
    turns: 1,
    ready: true,
    interims: 2,
    unheardMs: 0,
    turnEnded: true,
  }),
};
jest.mock('../providers/geminiLive', () => ({
  openGeminiLiveDictation: jest.fn(() => mockSession),
}));
jest.mock('@/android/lib/debugLog', () => ({
  dlog: { info: jest.fn(), warn: jest.fn() },
  startTimer: () => () => 5,
  wordCount: (text: string) => text.split(/\s+/).filter(Boolean).length,
}));
jest.mock('@/android/dictation/dictationLog', () => ({ failureFields: () => ({}) }));

const job = (overrides: Partial<AndroidJob> = {}) =>
  ({
    eventId: 'job-1',
    run: 'd-1',
    language: 'en',
    route: { provider: 'byok', inferenceRoute: mockRoute },
    ...overrides,
  }) as unknown as AndroidJob;
const flush = () => new Promise((resolve) => setImmediate(resolve));
const stream = AndroidDictation!.streamDictationPcm as jest.Mock;

beforeEach(() => {
  jest.clearAllMocks();
  cancelLiveDictation();
  jest.clearAllMocks();
});

it("streams a Gemini take's audio to its session and returns the live transcript", async () => {
  startLiveDictation(job());
  await flush();
  expect(resolveMobileProviderRoute).toHaveBeenCalledWith('dictation', mockRoute);
  expect(openGeminiLiveDictation).toHaveBeenCalledWith({
    apiKey: 'gemini-key',
    language: 'en',
    terms: ['OpenWhispr'],
  });
  expect(stream).toHaveBeenCalledWith('d-1');
  mockPcm!({ run: 'd-1', audio: 'AAA', voiced: true });
  mockPcm!({ run: 'd-other', audio: 'BBB', voiced: true });
  expect(mockSession.send).toHaveBeenCalledTimes(1);
  expect(mockSession.send).toHaveBeenCalledWith('AAA', true);
  await expect(takeLiveTranscript('job-1')).resolves.toBe('Live.');
  // Shape only, never the words.
  expect(dlog.info).toHaveBeenLastCalledWith('dict', 'live.result', {
    run: 'd-1',
    wait_ms: 5,
    audio_ms: 1200,
    turns: 1,
    interims: 2,
    unheard_ms: 0,
    ended: true,
    mode: 'live',
    partial_kept: undefined,
    chars: 5,
    words: 1,
  });
  // Answered once: a retry goes to the batch model.
  await expect(takeLiveTranscript('job-1')).resolves.toBeNull();
});

it.each(['refused', 'not_ready', 'lost', 'stalled', 'empty'] as const)(
  'a %s session falls back to the batch model',
  async (why) => {
    mockSession.finish.mockResolvedValueOnce({ ok: false, why });
    startLiveDictation(job());
    await flush();
    await expect(takeLiveTranscript('job-1')).resolves.toBeNull();
    expect(dlog.warn).toHaveBeenLastCalledWith(
      'dict',
      'live.result',
      expect.objectContaining({ mode: 'batch', why }),
    );
  },
);

it('a take whose start is no longer held never opens a stream', async () => {
  stream.mockReturnValueOnce(false);
  startLiveDictation(job());
  await flush();
  expect(mockSession.cancel).toHaveBeenCalled();
  await expect(takeLiveTranscript('job-1')).resolves.toBeNull();
});

it('a route the workspace refuses goes to the batch model, which says why', async () => {
  jest.mocked(resolveMobileProviderRoute).mockRejectedValueOnce(new Error('POLICY_BLOCKED'));
  startLiveDictation(job());
  await flush();
  expect(openGeminiLiveDictation).not.toHaveBeenCalled();
  await expect(takeLiveTranscript('job-1')).resolves.toBeNull();
});

it.each([
  [
    'another key provider',
    { route: { provider: 'byok', inferenceRoute: { providerId: 'openai' } } },
  ],
  ['Cloud', { route: { provider: 'cloud' } }],
  ['On device', { route: { provider: 'local' } }],
])('%s dictation never goes live', async (_name, overrides) => {
  startLiveDictation(job(overrides as Partial<AndroidJob>));
  await flush();
  expect(resolveMobileProviderRoute).not.toHaveBeenCalled();
  await expect(takeLiveTranscript('job-1')).resolves.toBeNull();
});

it('cancelling a take closes its session', async () => {
  startLiveDictation(job());
  await flush();
  cancelLiveDictation('job-other');
  expect(mockSession.cancel).not.toHaveBeenCalled();
  cancelLiveDictation('job-1');
  expect(mockSession.cancel).toHaveBeenCalled();
  await expect(takeLiveTranscript('job-1')).resolves.toBeNull();
});

it('a dictation cancelled while waiting closes the session', async () => {
  let settle!: (result: LiveDictationResult) => void;
  mockSession.finish.mockImplementationOnce(() => new Promise((resolve) => (settle = resolve)));
  startLiveDictation(job());
  await flush();
  const controller = new AbortController();
  const pending = takeLiveTranscript('job-1', controller.signal);
  await flush();
  controller.abort();
  expect(mockSession.cancel).toHaveBeenCalled();
  settle({ ok: false, why: 'lost' });
  await expect(pending).resolves.toBeNull();
});

it('a new take ends the one before it', async () => {
  startLiveDictation(job());
  await flush();
  startLiveDictation(job({ eventId: 'job-2', run: 'd-2' }));
  expect(mockSession.cancel).toHaveBeenCalled();
  await expect(takeLiveTranscript('job-1')).resolves.toBeNull();
});
