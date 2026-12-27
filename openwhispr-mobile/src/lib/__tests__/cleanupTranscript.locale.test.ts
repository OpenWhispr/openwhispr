/**
 * Spoken dictation language (`preferredLanguage`) must only populate `language`,
 * never `locale`, so openwhispr-api keeps the default English base prompt and
 * appends the spoken-language instruction.
 */
import { ReasoningService } from '@/services/reasoning/ReasoningService';
import { cleanupTranscript } from '@/lib/cleanupTranscript';
import type { ReasoningRequest } from '@/types';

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

let mockConfig: Record<string, unknown> | null = { cleanupEnabled: true, defaultMode: 'cloud' };

jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: mockConfig }) },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));

const mockProcessText = ReasoningService.processText as jest.Mock;
const lastRequest = (): ReasoningRequest => mockProcessText.mock.calls[0][0] as ReasoningRequest;

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { cleanupEnabled: true, defaultMode: 'cloud' };
});

describe('cleanupTranscript language and locale', () => {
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

  it('leaves language undefined and omits locale when config is null', async () => {
    mockConfig = null;

    await cleanupTranscript('hello world');

    expect(mockProcessText).toHaveBeenCalledTimes(1);
    const req = lastRequest();
    expect(req.language).toBeUndefined();
    expect(req).not.toHaveProperty('locale');
  });
});
