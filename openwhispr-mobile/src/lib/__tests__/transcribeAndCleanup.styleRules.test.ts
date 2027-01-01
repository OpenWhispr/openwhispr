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

let mockUser: { id: string; isAnonymous: boolean } | null = { id: 'u-1', isAnonymous: false };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));

let mockConfig: Record<string, unknown> = {
  defaultMode: 'cloud',
  cleanupEnabled: true,
  preferredLanguage: 'en',
};
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => ({
      config: mockConfig,
    }),
  },
}));

let mockActiveMode = 'cloud';
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ activeMode: mockActiveMode }) },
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
  mockUser = { id: 'u-1', isAnonymous: false };
  mockActiveMode = 'cloud';
  mockConfig = {
    defaultMode: 'cloud',
    cleanupEnabled: true,
    preferredLanguage: 'en',
  };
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

  it('strips regional tags for STT while preserving regional cleanupLanguage and translation source check', async () => {
    const regionalRule: KeyboardStyleRule = {
      id: 'r-zh',
      name: 'Traditional Chinese to Simplified',
      enabled: true,
      style: { mode: 'custom', instruction: 'Use formal phrasing' },
      overrides: { language: 'zh-TW', translationTarget: 'zh-CN' },
    };

    await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      language: 'en',
      requestContext: 'keyboard',
      keyboardStyleRule: regionalRule,
    });

    expect(mockTranscribe).toHaveBeenCalledWith(
      expect.objectContaining({
        language: 'zh',
        languageOverride: 'zh',
        cleanupLanguage: 'zh-TW',
      }),
    );
    expect(mockCleanupTranscript).toHaveBeenCalledWith(
      'raw transcript sig',
      expect.objectContaining({ language: 'zh-TW', customStyle: 'Use formal phrasing' }),
    );
    expect(mockTranslateTranscript).toHaveBeenCalledWith(
      'Cleaned transcript Best, Alex',
      expect.objectContaining({ target: 'zh-CN' }),
    );
  });

  it('never runs translation for localOnly retries or guest users, while preserving Local Mode translation', async () => {
    const translateRule: KeyboardStyleRule = {
      id: 'r-tr',
      name: 'Always Spanish',
      enabled: true,
      style: { mode: 'raw' },
      overrides: { translationTarget: 'es' },
    };

    // Failed direct-keyboard local retries (localOnly: true) must never translate.
    await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'local',
      localOnly: true,
      cleanupRoute: { mode: 'local', scope: 'cleanup' },
      language: 'en',
      requestContext: 'keyboard',
      keyboardStyleRule: translateRule,
    });
    expect(mockTranslateTranscript).not.toHaveBeenCalled();

    // Normal Local Mode handoffs with an applicable cleanup route still translate.
    await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'local',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      language: 'en',
      requestContext: 'keyboard',
      keyboardStyleRule: translateRule,
    });
    expect(mockTranslateTranscript).toHaveBeenCalledWith(
      'raw transcript Best, Alex',
      expect.objectContaining({ target: 'es' }),
    );
    mockTranslateTranscript.mockClear();

    // Guest users must not run rule-requested translation.
    mockUser = { id: 'guest-1', isAnonymous: true };
    await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'cloud',
      cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      language: 'en',
      requestContext: 'keyboard',
      keyboardStyleRule: translateRule,
    });
    expect(mockTranslateTranscript).not.toHaveBeenCalled();
  });

  it('does not forward customStyle or preset tone when cleanup runs on-device', async () => {
    mockConfig = {
      defaultMode: 'cloud',
      cleanupEnabled: true,
      preferredLanguage: 'en',
      inference: { cleanup: { mode: 'local' } },
    };
    const customRule: KeyboardStyleRule = {
      id: 'r-custom-local',
      name: 'Bullets',
      enabled: true,
      style: { mode: 'custom', instruction: 'Use bullets' },
    };

    await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'cloud',
      cleanupRoute: { mode: 'local', scope: 'cleanup' },
      language: 'en',
      requestContext: 'keyboard',
      keyboardStyleRule: customRule,
    });

    expect(mockCleanupTranscript).toHaveBeenCalledWith(
      'raw transcript sig',
      expect.objectContaining({
        tone: undefined,
        customStyle: undefined,
        fromStyleRule: undefined,
      }),
    );
  });

  it.each([
    ['OpenWhispr Cloud', { mode: 'openwhispr' as const, scope: 'cleanup' as const }],
    [
      'BYOK',
      {
        mode: 'providers' as const,
        scope: 'cleanup' as const,
        providerId: 'openai',
        modelId: 'gpt-5-mini',
        endpoint: 'https://api.openai.com/v1',
      },
    ],
  ])('forwards customStyle in Local Mode when cleanup runs on %s', async (_label, cleanupRoute) => {
    mockActiveMode = 'private';
    mockConfig = {
      defaultMode: 'private',
      cleanupEnabled: true,
      preferredLanguage: 'en',
      inference: { cleanup: { mode: cleanupRoute.mode } },
    };
    mockTranscribe.mockResolvedValue({
      text: 'raw transcript sig',
      provider: 'local',
      duration: 2,
    });
    const formalEmailRule: KeyboardStyleRule = {
      id: 'r-email',
      name: 'Formal Email',
      enabled: true,
      style: { mode: 'custom', instruction: 'Write it as a formal email.' },
    };

    await transcribeAndCleanup({
      audioUri: 'file:///a.m4a',
      provider: 'local',
      cleanupRoute,
      language: 'en',
      requestContext: 'keyboard',
      keyboardStyleRule: formalEmailRule,
    });

    expect(mockCleanupTranscript).toHaveBeenCalledWith(
      'raw transcript sig',
      expect.objectContaining({
        customStyle: 'Write it as a formal email.',
        fromStyleRule: true,
        tone: undefined,
        inferenceRoute: cleanupRoute,
      }),
    );
  });
});
