const mockTranscribe = jest.fn();
const mockTranscribeWithCloudCleanup = jest.fn();
const mockCleanupTranscript = jest.fn();
const mockTranslateTranscript = jest.fn();

jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));

jest.mock('@/services/transcription/TranscriptionService', () => ({
  TranscriptionService: {
    transcribe: (...args: unknown[]) => mockTranscribe(...args),
    transcribeWithCloudCleanup: (...args: unknown[]) => mockTranscribeWithCloudCleanup(...args),
    canAttemptFusedCloudCleanup: () => true,
    isFusedCleanupUnavailableError: () => false,
    requestNeedsChunking: async () => false,
  },
  isLocalModelMissingError: () => false,
}));

jest.mock('@/lib/cleanupTranscript', () => ({
  cleanupTranscript: (...args: unknown[]) => mockCleanupTranscript(...args),
}));

jest.mock('@/lib/translateTranscript', () => ({
  translateTranscript: (...args: unknown[]) => mockTranslateTranscript(...args),
}));

jest.mock('@/lib/permissions', () => ({
  isNoSpeechError: () => false,
}));

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: { id: 'u-1', isAnonymous: false } }) },
}));

jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => ({
      config: {
        defaultMode: 'cloud',
        cleanupEnabled: true,
        preferredLanguage: 'en',
      },
    }),
  },
}));

jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: 'cloud' }) },
}));

jest.mock('@/store/useSnippetsStore', () => ({
  useSnippetsStore: {
    getState: () => ({
      isLoaded: true,
      entries: [{ id: 's1', trigger: 'sig', replacement: 'Best, Alex' }],
    }),
  },
}));

jest.mock('@/store/useDictionaryStore', () => ({
  useDictionaryStore: { getState: () => ({ isLoaded: true, entries: [] }) },
}));

jest.mock('@/store/useCustomPromptsStore', () => ({
  getActiveCustomCleanupPrompt: () => undefined,
}));

import { transcribeAndCleanup } from '@/lib/transcribeAndCleanup';
import type { KeyboardStyleRule } from '@/types';

beforeEach(() => {
  jest.clearAllMocks();
  mockTranscribe.mockResolvedValue({
    text: 'raw transcript sig',
    provider: 'cloud',
    duration: 2,
  });
  mockCleanupTranscript.mockResolvedValue('Cleaned transcript sig');
  mockTranslateTranscript.mockResolvedValue({ translated: true, text: 'Texto traducido' });
});

describe('transcribeAndCleanup with custom style rules', () => {
  it('skips fused and serial cleanup for a raw rule while still expanding snippets and translating', async () => {
    const rawRule: KeyboardStyleRule = {
      id: 'r-raw',
      name: 'Raw ES',
      enabled: true,
      style: { mode: 'raw' },
      overrides: { language: 'en', translationTarget: 'es' },
    };

    const result = await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      language: 'fr',
      requestContext: 'keyboard',
      keyboardStyleRule: rawRule,
    });

    expect(mockTranscribeWithCloudCleanup).not.toHaveBeenCalled();
    expect(mockTranscribe).toHaveBeenCalledWith(expect.objectContaining({ language: 'en' }));
    expect(mockCleanupTranscript).not.toHaveBeenCalled();
    expect(mockTranslateTranscript).toHaveBeenCalledWith(
      'raw transcript Best, Alex',
      expect.objectContaining({ target: 'es' }),
    );
    expect(result.text).toBe('Texto traducido');
    expect(result.cleanupApplied).toBe(false);
    expect(result.translatedTo).toBe('es');
  });

  it('uses serial /api/reason cleanup with customStyle and fromStyleRule for a custom rule', async () => {
    const customRule: KeyboardStyleRule = {
      id: 'r-custom',
      name: 'Slack Concise',
      enabled: true,
      style: { mode: 'custom', instruction: 'Be brief and punchy' },
      overrides: { language: 'de', translationTarget: 'off' },
    };

    const result = await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      language: 'en',
      translationTarget: 'es',
      requestContext: 'keyboard',
      keyboardStyleRule: customRule,
    });

    expect(mockTranscribeWithCloudCleanup).not.toHaveBeenCalled();
    expect(mockTranscribe).toHaveBeenCalledWith(expect.objectContaining({ language: 'de' }));
    expect(mockCleanupTranscript).toHaveBeenCalledWith(
      'raw transcript sig',
      expect.objectContaining({
        customStyle: 'Be brief and punchy',
        fromStyleRule: true,
        language: 'de',
        tone: undefined,
      }),
    );
    expect(mockTranslateTranscript).not.toHaveBeenCalled();
    expect(result.text).toBe('Cleaned transcript Best, Alex');
  });

  it('passes fromStyleRule and preset tone for a preset rule', async () => {
    const presetRule: KeyboardStyleRule = {
      id: 'r-preset',
      name: 'Formal Auto',
      enabled: true,
      style: { mode: 'preset', tone: 'formal' },
      overrides: { language: 'auto' },
    };

    await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      language: 'en',
      requestContext: 'keyboard',
      keyboardStyleRule: presetRule,
    });

    expect(mockTranscribe).toHaveBeenCalledWith(expect.objectContaining({ language: undefined }));
    expect(mockCleanupTranscript).toHaveBeenCalledWith(
      'raw transcript sig',
      expect.objectContaining({
        tone: 'formal',
        fromStyleRule: true,
        language: null,
      }),
    );
  });
});
