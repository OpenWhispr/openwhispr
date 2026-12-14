import { Buffer } from 'buffer';
import type { WebSocketLike } from '../dictation/cloudGatewayLive';
import {
  cancelLiveDictation,
  setLiveDictationSocketFactoryForTests,
  startLiveDictation,
  takeLiveCloudDictation,
} from '../dictation/liveDictation';
import type { AndroidJob } from '../pipeline';
import { UsageLimitError } from '@/android/shared/lib/usageLimitError';

type PcmListener = (event: { run: string; audio: string; voiced: boolean }) => void;
let pcmListener: PcmListener | null = null;
let mockStreamPcmOk = true;

jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: {
    streamDictationPcm: jest.fn(() => mockStreamPcmOk),
  },
  dictationEvents: {
    addListener: jest.fn((event: string, cb: PcmListener) => {
      if (event === 'dictation-pcm') pcmListener = cb;
      return { remove: jest.fn() };
    }),
  },
}));

const mockApiPost = jest.fn();
jest.mock('@/android/lib/apiClient', () => ({
  api: { post: (...args: unknown[]) => mockApiPost(...args) },
}));

let mockGuest = false;
jest.mock('@/android/lib/accountAccess', () => ({
  requiresRealAccount: () => mockGuest,
}));

let mockSessionCookie: string | null = 'ow_session=abc';
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => ({
      user: mockGuest ? { id: 'anon', isAnonymous: true } : { id: 'user-1', isAnonymous: false },
      sessionCookie: mockSessionCookie,
    }),
  },
}));

let mockConfig: Record<string, unknown> = { cleanupEnabled: true, defaultMode: 'cloud' };
jest.mock('@/android/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: mockConfig }) },
}));

const mockUsageLoad = jest.fn(async () => {});
jest.mock('@/android/store/useUsageStore', () => ({
  useUsageStore: { getState: () => ({ load: mockUsageLoad }) },
}));

jest.mock('@/android/shared/lib/dictationHints', () => ({
  buildDictationHintTiers: () => [['OpenWhispr'], ['Gemma']],
}));

jest.mock('@/android/shared/store/useCustomPromptsStore', () => ({
  getActiveCustomCleanupPrompt: () => undefined,
}));

jest.mock('@/android/shared/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));

class FakeSocket implements WebSocketLike {
  static last: FakeSocket | null = null;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  sent: Record<string, unknown>[] = [];

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeSocket.last = this;
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(): void {}
}

const VALID_URL = 'wss://openwhispr-gemini-stt-us-1038843736224.us-east4.run.app/v1/gemini/live';
const VALID_TOKEN =
  'z1.eyJ2IjoxLCJqdGkiOiJhYmNkZWZnaDEyMzQ1Njc4In0.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const pcm100ms = () => Buffer.alloc(3200, 2).toString('base64');

function makeJob(overrides: Partial<AndroidJob> = {}): AndroidJob {
  return {
    historyScope: 'scope-1' as never,
    eventId: 'job-123',
    startedAt: '2026-12-14T13:55:00.000Z',
    localDate: '2026-12-14',
    accountScope: 'user-1',
    route: {
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      agentRoute: { mode: 'openwhispr', scope: 'agent' },
    },
    mode: 'dictate',
    target: 'Spanish',
    selection: '',
    language: 'en',
    tone: 'casual',
    appCategory: 'personal',
    run: 'd-live1',
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  cancelLiveDictation();
  FakeSocket.last = null;
  mockGuest = false;
  mockSessionCookie = 'ow_session=abc';
  mockStreamPcmOk = true;
  mockConfig = { cleanupEnabled: true, defaultMode: 'cloud' };
  setLiveDictationSocketFactoryForTests((url, protocols) => new FakeSocket(url, protocols));
});

afterAll(() => {
  setLiveDictationSocketFactoryForTests(undefined);
});

describe('liveDictation on OpenWhispr Cloud', () => {
  it('streams a Cloud dictate take, omits UI locale in cleanupOptions, and reports /api/streaming-usage', async () => {
    mockApiPost.mockImplementation(async (path: string) => {
      if (path === '/api/gemini-live-token') {
        return {
          token: VALID_TOKEN,
          websocketUrl: VALID_URL,
          model: 'gemini-3.5-transcribe-live',
          routedBackend: 'vertex-gemini-live',
          supportsLivePartials: true,
          cleanup: false,
        };
      }
      if (path === '/api/streaming-usage') {
        return { recorded: true, wordsUsed: 12, wordsRemaining: 1988, limitReached: false };
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const job = makeJob();
    startLiveDictation(job);
    await new Promise((r) => setImmediate(r));

    expect(mockApiPost).toHaveBeenCalledWith(
      '/api/gemini-live-token',
      expect.objectContaining({
        purpose: 'dictation',
        gatewayVersion: 1,
        language: 'en',
        cleanup: true,
        cleanupOptions: expect.objectContaining({
          language: 'en',
          tone: 'casual',
          appCategory: 'personal',
        }),
      }),
      expect.any(Object),
    );
    const mintBody = mockApiPost.mock.calls[0][1] as { cleanupOptions: Record<string, unknown> };
    expect(mintBody.cleanupOptions).not.toHaveProperty('locale');

    const sock = FakeSocket.last!;
    sock.onopen?.({});
    sock.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });

    pcmListener?.({ run: 'd-live1', audio: pcm100ms(), voiced: true });

    const pendingResult = takeLiveCloudDictation('job-123');
    await new Promise((r) => setImmediate(r));

    sock.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          inputTranscription: { text: 'Hey Sarah see you at four' },
          generationComplete: true,
        },
      }),
    });

    const out = await pendingResult;
    expect(out).toEqual({
      rawText: 'Hey Sarah see you at four',
      cleanedText: undefined,
      cleanupModel: undefined,
      cleanupMs: undefined,
      durationSec: 0.1,
      processingMs: expect.any(Number),
      model: 'gemini-3.5-transcribe-live',
      backend: 'vertex-gemini-live',
    });

    await new Promise((r) => setImmediate(r));
    expect(mockApiPost).toHaveBeenCalledWith(
      '/api/streaming-usage',
      expect.objectContaining({
        text: 'Hey Sarah see you at four',
        clientType: 'mobile',
        clientTranscriptionId: 'job-123',
        localDate: '2026-12-14',
        sttProvider: 'gemini',
        sttModel: 'gemini-3.5-transcribe-live',
      }),
    );
    expect(mockUsageLoad).toHaveBeenCalledTimes(1);
  });

  it('streams Assistant spoken instructions without requesting dictation cleanup', async () => {
    mockApiPost.mockResolvedValue({
      token: VALID_TOKEN,
      websocketUrl: VALID_URL,
      model: 'gemini-3.5-transcribe-live',
      cleanup: false,
    });

    const job = makeJob({ mode: 'write', run: 'a-live1', eventId: 'job-asst' });
    startLiveDictation(job);
    await new Promise((r) => setImmediate(r));

    const mintBody = mockApiPost.mock.calls[0][1] as Record<string, unknown>;
    expect(mintBody).not.toHaveProperty('cleanup');
    expect(mintBody).not.toHaveProperty('cleanupOptions');

    const sock = FakeSocket.last!;
    sock.onopen?.({});
    sock.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) });
    pcmListener?.({ run: 'a-live1', audio: pcm100ms(), voiced: true });

    const pending = takeLiveCloudDictation('job-asst');
    await new Promise((r) => setImmediate(r));
    sock.onmessage?.({
      data: JSON.stringify({
        serverContent: {
          inputTranscription: { text: 'Write Sarah a thank you note' },
          generationComplete: true,
        },
      }),
    });

    const out = await pending;
    expect(out?.rawText).toBe('Write Sarah a thank you note');
    expect(out?.cleanedText).toBeUndefined();
  });

  it('throws UsageLimitError immediately on 429 limitReached without falling back to WAV upload', async () => {
    mockApiPost.mockRejectedValueOnce(
      Object.assign(new Error('Weekly word limit reached'), {
        status: 429,
        data: { limitReached: true, wordsUsed: 2000, wordsRemaining: 0 },
      }),
    );

    startLiveDictation(makeJob({ eventId: 'job-limit' }));
    await expect(takeLiveCloudDictation('job-limit')).rejects.toBeInstanceOf(UsageLimitError);
    expect(mockUsageLoad).toHaveBeenCalledTimes(1);
  });

  it('returns null (falling back to WAV upload) on 429 RATE_LIMITED or anonymous guest sessions', async () => {
    mockApiPost.mockRejectedValueOnce(
      Object.assign(new Error('Too many streaming sessions'), {
        status: 429,
        code: 'RATE_LIMITED',
        data: { code: 'RATE_LIMITED' },
      }),
    );

    startLiveDictation(makeJob({ eventId: 'job-ratelimit' }));
    await expect(takeLiveCloudDictation('job-ratelimit')).resolves.toBeNull();

    // Anonymous guest session skips /api/gemini-live-token altogether.
    mockApiPost.mockClear();
    mockGuest = true;
    startLiveDictation(makeJob({ eventId: 'job-guest' }));
    await expect(takeLiveCloudDictation('job-guest')).resolves.toBeNull();
    expect(mockApiPost).not.toHaveBeenCalled();
  });
});
