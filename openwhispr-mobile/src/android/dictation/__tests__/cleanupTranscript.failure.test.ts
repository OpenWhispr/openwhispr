import { ReasoningService } from '@/android/reasoning/ReasoningService';
import { cleanupTranscript } from '@/android/dictation/cleanupTranscript';
import { Platform } from 'react-native';
import * as localReasoning from '@/lib/localReasoning';

// accountAccess pulls in the router for its sign-in alert; stub it here.
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/android/reasoning/ReasoningService', () => ({
  ReasoningService: { processText: jest.fn() },
}));
jest.mock('@/lib/retry', () => ({
  withRetry: (operation: () => Promise<unknown>): Promise<unknown> => operation(),
  createApiRetryStrategy: (): Record<string, never> => ({}),
}));
jest.mock('@/android/shared/lib/retry', () => jest.requireMock('@/lib/retry'));
jest.mock('@/store/useSnippetsStore', () => ({
  useSnippetsStore: { getState: () => ({ isLoaded: true, entries: [] }) },
}));
jest.mock('@/android/store/useSnippetsStore', () => jest.requireMock('@/store/useSnippetsStore'));
jest.mock('@/store/useDictionaryStore', () => ({
  useDictionaryStore: { getState: () => ({ isLoaded: true, entries: [] }) },
}));
jest.mock('@/android/store/useDictionaryStore', () =>
  jest.requireMock('@/store/useDictionaryStore'),
);
jest.mock('@/store/useCustomPromptsStore', () => ({
  getActiveCustomCleanupPrompt: () => undefined,
}));
jest.mock('@/android/shared/store/useCustomPromptsStore', () =>
  jest.requireMock('@/store/useCustomPromptsStore'),
);
let mockConfig: Record<string, unknown> = { cleanupEnabled: true, defaultMode: 'cloud' };
let mockActiveMode = 'cloud';
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: mockConfig }) },
}));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: mockActiveMode }) },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u', isAnonymous: false } }) },
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));

const mockProcessText = ReasoningService.processText as jest.Mock;
const providerCleanupRoute = {
  mode: 'providers',
  scope: 'cleanup',
  providerId: 'openai',
  modelId: 'gpt-4.1-mini',
  endpoint: 'https://api.openai.com/v1',
  credentialRef: 'provider.openai',
} as const;

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { cleanupEnabled: true, defaultMode: 'cloud' };
  mockActiveMode = 'cloud';
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('cleanupTranscript keeps the raw transcript', () => {
  it('when the cleanup request fails', async () => {
    mockProcessText.mockRejectedValue(new Error('provider down'));
    const onSkipped = jest.fn();
    await expect(
      cleanupTranscript('um hello there', { inferenceRoute: providerCleanupRoute, onSkipped }),
    ).resolves.toBe('um hello there');
    expect(onSkipped).toHaveBeenCalledWith(
      'Cleanup failed. Your raw transcript is saved.',
      'failed',
    );
  });

  it.each(['', '   \n'])('when the model returns no text (%j)', async (cleaned) => {
    mockProcessText.mockResolvedValue({ text: cleaned, model: 'm' });
    const onSkipped = jest.fn();
    await expect(
      cleanupTranscript('um hello there', { inferenceRoute: providerCleanupRoute, onSkipped }),
    ).resolves.toBe('um hello there');
    expect(onSkipped).toHaveBeenCalledWith(
      'Cleanup returned no text. Your raw transcript is saved.',
      'failed',
    );
  });

  it('when a saved provider route no longer resolves, without falling back to Cloud', async () => {
    mockConfig = {
      cleanupEnabled: true,
      defaultMode: 'providers',
      inference: { cleanup: { mode: 'providers', providerId: 'openai' } },
    };
    const onSkipped = jest.fn();
    await expect(cleanupTranscript('um hello there', { onSkipped })).resolves.toBe(
      'um hello there',
    );
    expect(mockProcessText).not.toHaveBeenCalled();
    expect(onSkipped).toHaveBeenCalledWith(
      'The cleanup route is unavailable. Your raw transcript is saved.',
      'failed',
    );
  });

  // A route the job snapshot refused: setup only when nothing was saved for cleanup (I-65-5).
  it.each([
    ['nothing saved', undefined, 'setup'],
    [
      'a saved provider that can no longer run',
      { mode: 'providers', providerId: 'openai' },
      'failed',
    ],
  ])('reports a refused snapshot route with %s as %s', async (_label, cleanup, kind) => {
    mockConfig = {
      cleanupEnabled: true,
      defaultMode: 'providers',
      inference: cleanup ? { cleanup } : {},
    };
    const onSkipped = jest.fn();
    await expect(
      cleanupTranscript('um hello there', { onSkipped, cleanupUnavailable: 'Unavailable.' }),
    ).resolves.toBe('um hello there');
    expect(mockProcessText).not.toHaveBeenCalled();
    expect(onSkipped).toHaveBeenCalledWith('Unavailable.', kind);
  });

  it('when Bring Your Own Key mode has no cleanup choice, without using Cloud', async () => {
    mockActiveMode = 'providers';
    mockConfig = { cleanupEnabled: true, defaultMode: 'providers', inference: {} };
    const onSkipped = jest.fn();
    await expect(cleanupTranscript('um hello there', { onSkipped })).resolves.toBe(
      'um hello there',
    );
    expect(mockProcessText).not.toHaveBeenCalled();
    expect(onSkipped).toHaveBeenCalledWith(
      'Choose a cleanup provider in AI Models. Your raw transcript is saved.',
      'setup',
    );
  });
});

it('still uses OpenWhispr Cloud by default for a user who never chose a provider', async () => {
  mockProcessText.mockResolvedValue({ text: 'Hello there.', model: 'm' });
  await expect(cleanupTranscript('um hello there')).resolves.toBe('Hello there.');
  expect(mockProcessText).toHaveBeenCalledWith(
    expect.objectContaining({ inferenceRoute: { mode: 'openwhispr', scope: 'cleanup' } }),
  );
});

describe('Android local cleanup timing', () => {
  const originalPlatform = Platform.OS;
  const localRoute = { mode: 'local', scope: 'cleanup' } as const;

  beforeEach(() => {
    Platform.OS = 'android';
    jest.useFakeTimers();
    jest.spyOn(localReasoning, 'getLocalReasoningReadiness').mockResolvedValue({
      status: 'ready',
      tokenCounting: false,
    });
  });

  afterEach(() => {
    Platform.OS = originalPlatform;
    jest.useRealTimers();
  });

  it('allows Qwen startup beyond the iOS short-transcript timeout', async () => {
    mockProcessText.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve({ text: 'Hello there.', model: 'qwen' }), 20_000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(new Error('cancelled'));
          });
        }),
    );
    const onSkipped = jest.fn();
    const result = cleanupTranscript('um hello there', { inferenceRoute: localRoute, onSkipped });

    await jest.advanceTimersByTimeAsync(20_000);

    await expect(result).resolves.toBe('Hello there.');
    expect(onSkipped).not.toHaveBeenCalled();
    expect(mockProcessText).toHaveBeenCalledTimes(1);
  });

  it('still aborts a stalled Android run and retains the raw transcript', async () => {
    mockProcessText.mockImplementation(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => reject(new Error('cancelled')));
        }),
    );
    const onSkipped = jest.fn();
    const result = cleanupTranscript('um hello there', { inferenceRoute: localRoute, onSkipped });

    await jest.advanceTimersByTimeAsync(119_999);
    expect(onSkipped).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);

    await expect(result).resolves.toBe('um hello there');
    expect(onSkipped).toHaveBeenCalledWith(
      'Cleanup failed. Your raw transcript is saved.',
      'failed',
    );
    expect(mockProcessText).toHaveBeenCalledTimes(1);
  });
});
