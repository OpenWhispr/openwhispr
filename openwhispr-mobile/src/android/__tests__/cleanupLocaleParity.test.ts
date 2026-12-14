import { ReasoningService } from '@/android/reasoning/ReasoningService';
import { cleanupTranscript } from '@/android/dictation/cleanupTranscript';
import type { ReasoningRequest } from '@/android/types';

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/android/reasoning/ReasoningService', () => ({
  ReasoningService: {
    processText: jest.fn(async (req: { text: string }) => ({
      text: `cleaned:${req.text}`,
      model: 'gemma-4-31b',
    })),
  },
}));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u-1', isAnonymous: false } }) },
}));
jest.mock('@/android/store/useSnippetsStore', () => ({
  useSnippetsStore: { getState: () => ({ isLoaded: true, entries: [] }) },
}));
jest.mock('@/android/shared/lib/dictationHints', () => ({
  buildDictationHintTiers: () => [[], []],
}));
jest.mock('@/android/shared/store/useCustomPromptsStore', () => ({
  getActiveCustomCleanupPrompt: () => undefined,
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));

let mockConfig: Record<string, unknown> | null = { cleanupEnabled: true, defaultMode: 'cloud' };
jest.mock('@/android/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: mockConfig }) },
}));

const mockProcessText = ReasoningService.processText as jest.Mock;
const lastRequest = (): ReasoningRequest => mockProcessText.mock.calls[0][0] as ReasoningRequest;

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { cleanupEnabled: true, defaultMode: 'cloud' };
});

describe('Android cleanupTranscript spoken language vs UI locale parity (#3729)', () => {
  it.each(['es', 'fr', 'de', 'it', 'pt', 'en-US', 'en-GB', 'zh-CN'] as const)(
    'passes preferredLanguage %s as language without setting locale',
    async (preferredLanguage) => {
      mockConfig = { cleanupEnabled: true, defaultMode: 'cloud', preferredLanguage };

      await cleanupTranscript('hola mundo', { context: 'keyboard' });

      expect(mockProcessText).toHaveBeenCalledTimes(1);
      const req = lastRequest();
      expect(req.language).toBe(preferredLanguage);
      expect(req).not.toHaveProperty('locale');
    },
  );

  it.each(['auto', '', undefined] as const)(
    'leaves language undefined and omits locale when preferredLanguage is %s',
    async (preferredLanguage) => {
      mockConfig = { cleanupEnabled: true, defaultMode: 'cloud', preferredLanguage };

      await cleanupTranscript('hello world', { context: 'recording' });

      expect(mockProcessText).toHaveBeenCalledTimes(1);
      const req = lastRequest();
      expect(req.language).toBeUndefined();
      expect(req).not.toHaveProperty('locale');
    },
  );
});
