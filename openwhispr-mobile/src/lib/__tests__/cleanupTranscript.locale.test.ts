/**
 * Spoken dictation language (`preferredLanguage`) must only populate `language`,
 * never `locale`, so openwhispr-api keeps the default English v2_compact base
 * prompt and appends the spoken-language instruction (matching /api/transcribe).
 */
import { ReasoningService } from '@/services/reasoning/ReasoningService';
import { cleanupTranscript } from '@/lib/cleanupTranscript';

// accountAccess pulls in the router for its sign-in alert; stub it here.
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/services/reasoning/ReasoningService', () => ({
  ReasoningService: {
    processText: jest.fn(async (req: { text: string }) => ({
      text: `cleaned:${req.text}`,
      model: 'm',
    })),
  },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u', isAnonymous: false } }) },
}));
jest.mock('@/store/useSnippetsStore', () => ({
  useSnippetsStore: { getState: () => ({ isLoaded: true, entries: [] }) },
}));
jest.mock('@/store/useDictionaryStore', () => ({
  useDictionaryStore: { getState: () => ({ isLoaded: true, entries: [] }) },
}));
jest.mock('@/store/useCustomPromptsStore', () => ({
  getActiveCustomCleanupPrompt: () => undefined,
}));

let mockConfig: Record<string, unknown> = { cleanupEnabled: true, defaultMode: 'cloud' };

jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: mockConfig }) },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));

const mockProcessText = ReasoningService.processText as jest.Mock;
const lastRequest = (): Record<string, unknown> =>
  mockProcessText.mock.calls[0][0] as Record<string, unknown>;

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { cleanupEnabled: true, defaultMode: 'cloud' };
});

describe('cleanupTranscript language and locale', () => {
  it.each(['es', 'fr', 'de', 'it', 'pt'] as const)(
    'passes preferredLanguage %s as language without setting locale',
    async (preferredLanguage) => {
      mockConfig = { cleanupEnabled: true, defaultMode: 'cloud', preferredLanguage };

      await cleanupTranscript('hola mundo', { context: 'keyboard', tone: 'casual' });

      expect(mockProcessText).toHaveBeenCalledTimes(1);
      const req = lastRequest();
      expect(req.language).toBe(preferredLanguage);
      expect(req.locale).toBeUndefined();
    },
  );

  it.each(['auto', undefined] as const)(
    'omits both language and locale when preferredLanguage is %s',
    async (preferredLanguage) => {
      mockConfig = { cleanupEnabled: true, defaultMode: 'cloud', preferredLanguage };

      await cleanupTranscript('hello world', { context: 'keyboard' });

      expect(mockProcessText).toHaveBeenCalledTimes(1);
      const req = lastRequest();
      expect(req.language).toBeUndefined();
      expect(req.locale).toBeUndefined();
    },
  );
});
