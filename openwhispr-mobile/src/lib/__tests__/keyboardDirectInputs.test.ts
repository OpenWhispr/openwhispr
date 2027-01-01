import { Platform } from 'react-native';
import {
  gatherKeyboardDirectInputs,
  subscribeKeyboardDirectInputs,
} from '@/lib/keyboardDirectInputs';
import { snapshotTranscriptionJob } from '@/lib/inferenceRouting';
import type { InferencePolicy } from '@/lib/mobileProviders';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { getActiveCustomCleanupPrompt } from '@/store/useCustomPromptsStore';
import { useDictionaryStore } from '@/store/useDictionaryStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useSharedDictionaryStore } from '@/store/useSharedDictionaryStore';
import { useSnippetsStore } from '@/store/useSnippetsStore';

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    getItem: jest.fn(() => null),
    setItem: jest.fn(() => true),
    supportsKeyboardDirectDictation: true,
    supportsKeyboardDirectPauseAudio: true,
    supportsKeyboardAppleCleanup: true,
    supportsKeyboardDirectOpenAI: true,
  },
  APP_GROUP_KEYS: {},
}));

import { AppGroupStorage } from '../../../modules/app-group-storage/src';
import { hasResolvedKeyboardLocalEngine } from '@/lib/keyboardLocalEngine';

let mockPolicy: InferencePolicy = { status: 'unmanaged' };
const mockFetchPolicy = jest.fn(async () => mockPolicy);
jest.mock('@/services/providers/ProviderPolicy', () => ({
  getCachedProviderPolicy: () => mockPolicy,
  getProviderPolicy: () => mockFetchPolicy(),
  subscribeProviderPolicyChanges: jest.fn(() => jest.fn()),
}));

jest.mock('@/lib/accountAccess', () => ({
  requiresRealAccount: (user: { id?: string; isAnonymous?: boolean } | null | undefined) =>
    !user?.id || Boolean(user.isAnonymous),
}));

jest.mock('@/lib/apiClient', () => ({
  getClientVersionHeader: jest.fn(() => ({ 'x-openwhispr-version': '1.2.6' })),
}));

jest.mock('@/services/storage/StorageService', () => ({
  StorageService: { saveConfig: jest.fn(async () => {}) },
}));

jest.mock('@/store/useAuthStore', () => {
  const { create } = jest.requireActual('zustand');
  return {
    useAuthStore: create(() => ({ user: null, sessionCookie: null, isInitialized: true })),
  };
});

jest.mock('@/store/useDictionaryStore', () => {
  const { create } = jest.requireActual('zustand');
  return { useDictionaryStore: create(() => ({ entries: [], isLoaded: true })) };
});

jest.mock('@/store/useSharedDictionaryStore', () => {
  const { create } = jest.requireActual('zustand');
  return {
    useSharedDictionaryStore: create(() => ({
      hints: { space: [], workspace: [] },
      hiddenOnlyKeys: new Set<string>(),
    })),
  };
});

jest.mock('@/store/useSnippetsStore', () => {
  const { create } = jest.requireActual('zustand');
  return { useSnippetsStore: create(() => ({ entries: [], isLoaded: true })) };
});

jest.mock('@/store/useCustomPromptsStore', () => {
  const { create } = jest.requireActual('zustand');
  return {
    useCustomPromptsStore: create(() => ({ prompts: [] })),
    getActiveCustomCleanupPrompt: jest.fn(() => undefined),
  };
});

jest.mock('@/store/useUsageStore', () => {
  const { create } = jest.requireActual('zustand');
  return {
    useUsageStore: create(() => ({ usage: null, ownerKey: null })),
    getUsageOwnerKey: jest.fn(() => null),
  };
});

jest.mock('@/lib/inferenceRouting', () => ({
  snapshotTranscriptionJob: jest.fn(() => ({
    provider: 'cloud',
    cleanupRoute: { mode: 'openwhispr' },
    cleanupUnavailable: false,
  })),
}));

jest.mock('@/store/useGoogleCalendarStore', () => {
  const { create } = jest.requireActual('zustand');
  return { useGoogleCalendarStore: create(() => ({ accounts: [] })) };
});

let mockLocalReadiness: { status: string; tokenCounting: boolean } = {
  status: 'ready',
  tokenCounting: false,
};
const mockGetLocalReadiness = jest.fn(async () => mockLocalReadiness);
jest.mock('@/lib/localReasoning', () => ({
  ...jest.requireActual('@/lib/localReasoning'),
  getLocalReasoningReadiness: () => mockGetLocalReadiness(),
}));

jest.mock('@/lib/keyboardLocalEngine', () => ({
  hasResolvedKeyboardLocalEngine: jest.fn(() => true),
  readKeyboardLocalEngine: jest.fn(() => null),
  refreshKeyboardLocalEngine: jest.fn(async () => {}),
  subscribeKeyboardLocalEngine: jest.fn(() => jest.fn()),
}));

describe('gatherKeyboardDirectInputs — assistant gating', () => {
  const baseUser = {
    id: 'user-1',
    email: 'a@example.com',
    isAnonymous: false,
  } as NonNullable<ReturnType<typeof useAuthStore.getState>['user']>;

  const baseConfig: NonNullable<ReturnType<typeof useConfigStore.getState>['config']> = {
    defaultMode: 'cloud',
    languages: ['en'],
    cleanupEnabled: true,
  };

  beforeEach(() => {
    useAuthStore.setState({ user: baseUser, sessionCookie: 'session=abc', isInitialized: true });
    jest.mocked(hasResolvedKeyboardLocalEngine).mockReturnValue(true);
    useProcessingModeStore.setState({ activeMode: 'cloud' });
    useConfigStore.setState({ config: baseConfig });
    useDictionaryStore.setState({
      entries: [{ word: 'Kubernetes' }] as ReturnType<
        typeof useDictionaryStore.getState
      >['entries'],
      isLoaded: true,
    });
    useSharedDictionaryStore.setState({
      hints: { space: [], workspace: ['Gizmo'] },
      hiddenOnlyKeys: new Set<string>(),
    });
    useSnippetsStore.setState({
      entries: [{ trigger: 'my email', replacement: 'a@b.co' }],
      isLoaded: true,
    });
  });

  it('forwards authInitialized and localEnginePending from auth and local engine state', () => {
    useAuthStore.setState({ isInitialized: false });
    jest.mocked(hasResolvedKeyboardLocalEngine).mockReturnValue(false);
    expect(gatherKeyboardDirectInputs()).toMatchObject({
      authInitialized: false,
      localEnginePending: true,
    });

    useAuthStore.setState({ isInitialized: true });
    jest.mocked(hasResolvedKeyboardLocalEngine).mockReturnValue(true);
    expect(gatherKeyboardDirectInputs()).toMatchObject({
      authInitialized: true,
      localEnginePending: false,
    });
  });

  it('enables Cloud assistant for a signed-in Cloud account and excludes snippet triggers from its dictionary', () => {
    const gathered = gatherKeyboardDirectInputs();
    expect(gathered.assistant).toEqual({
      onCloud: true,
      dictionary: { personal: ['Kubernetes'], shared: ['Gizmo'] },
      language: 'en',
      usesCalendar: true,
    });
    expect(gathered.dictionary.personal).toContain('my email');
  });

  it.each([
    [
      'the switch is off',
      () => useConfigStore.setState({ config: { ...baseConfig, dictationAgentUseNotes: false } }),
    ],
    [
      'Chat is off',
      () => useConfigStore.setState({ config: { ...baseConfig, noteChatEnabled: false } }),
    ],
    [
      'the assistant is not on Cloud',
      () => useAuthStore.setState({ user: { ...baseUser, isAnonymous: true } }),
    ],
  ])('keeps the calendar from the keyboard when %s', (_label, arrange) => {
    arrange();

    expect(gatherKeyboardDirectInputs().assistant.usesCalendar).toBe(false);
  });

  it('disables Cloud assistant for guests, switched-off agent, Providers mode, and provider-key agent routes', () => {
    useAuthStore.setState({ user: { ...baseUser, isAnonymous: true } });
    expect(gatherKeyboardDirectInputs().assistant).toEqual({
      onCloud: false,
      dictionary: { personal: [], shared: [] },
      language: 'en',
      usesCalendar: false,
    });

    useAuthStore.setState({ user: baseUser });
    useConfigStore.setState({
      config: { ...baseConfig, dictationAgentEnabled: false },
    });
    expect(gatherKeyboardDirectInputs().assistant.onCloud).toBe(false);

    useConfigStore.setState({ config: baseConfig });
    useProcessingModeStore.setState({ activeMode: 'providers' });
    expect(gatherKeyboardDirectInputs().assistant.onCloud).toBe(false);

    useProcessingModeStore.setState({ activeMode: 'cloud' });
    useConfigStore.setState({
      config: {
        ...baseConfig,
        inference: {
          agent: { mode: 'providers', providerId: 'openai', modelId: 'gpt-4o-mini' },
        },
      },
    });
    expect(gatherKeyboardDirectInputs().assistant.onCloud).toBe(false);
  });

  describe('with the user’s own OpenAI key', () => {
    const originalOS = Platform.OS;
    const originalVersion = Object.getOwnPropertyDescriptor(Platform, 'Version');
    const openAI = {
      mode: 'providers',
      providerId: 'openai',
      endpoint: 'https://api.openai.com/v1',
      credentialRef: 'provider.openai',
    };

    beforeEach(() => {
      Platform.OS = 'ios';
      Object.defineProperty(Platform, 'Version', { configurable: true, value: '26.1' });
      mockFetchPolicy.mockClear();
      mockGetLocalReadiness.mockClear();
      mockLocalReadiness = { status: 'ready', tokenCounting: false };
      useAuthStore.setState({ user: baseUser, isInitialized: true });
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'byok',
        inferenceRoute: { ...openAI, scope: 'dictation', modelId: 'gpt-4o-transcribe' },
        cleanupRoute: { ...openAI, scope: 'cleanup', modelId: 'gpt-5-mini' },
      } as ReturnType<typeof snapshotTranscriptionJob>);
    });

    afterEach(() => {
      Platform.OS = originalOS;
      if (originalVersion) Object.defineProperty(Platform, 'Version', originalVersion);
      mockPolicy = { status: 'unmanaged' };
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'cloud',
        cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      });
    });

    it('carries the route, its owner and whether the organization allows it', () => {
      expect(gatherKeyboardDirectInputs()).toMatchObject({
        openAIOwner: 'user-1',
        route: {
          openAI: {
            model: 'gpt-4o-transcribe',
            cleanupModel: 'gpt-5-mini',
            policyAllows: true,
          },
        },
      });
      mockPolicy = { status: 'pending' };
      expect(gatherKeyboardDirectInputs().route?.openAI?.policyAllows).toBe(false);
    });

    it('asks for the policy at start and on an account change, and only for this route', () => {
      const stop = subscribeKeyboardDirectInputs(jest.fn());
      try {
        expect(mockFetchPolicy).toHaveBeenCalledTimes(1);
        useAuthStore.setState({ sessionCookie: 'session=new' });
        expect(mockFetchPolicy).toHaveBeenCalledTimes(2);
        useConfigStore.setState({ config: { ...baseConfig } });
        expect(mockFetchPolicy).toHaveBeenCalledTimes(2);
        mockPolicy = { status: 'pending' };
        useConfigStore.setState({ config: { ...baseConfig } });
        expect(mockFetchPolicy).toHaveBeenCalledTimes(3);
        useProcessingModeStore.setState({ activeMode: 'providers' });
        expect(mockFetchPolicy).toHaveBeenCalledTimes(4);

        jest.mocked(snapshotTranscriptionJob).mockReturnValue({ provider: 'cloud' });
        useAuthStore.setState({ sessionCookie: 'session=newer' });
        expect(mockFetchPolicy).toHaveBeenCalledTimes(4);
      } finally {
        stop();
      }
    });

    it('refreshes a cached policy when switching from Cloud into OpenAI BYOK mid-session', () => {
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({ provider: 'cloud' });
      const stop = subscribeKeyboardDirectInputs(jest.fn());
      try {
        expect(mockFetchPolicy).toHaveBeenCalledTimes(0);

        jest.mocked(snapshotTranscriptionJob).mockReturnValue({
          provider: 'byok',
          inferenceRoute: { ...openAI, scope: 'dictation', modelId: 'gpt-4o-transcribe' },
          cleanupRoute: { ...openAI, scope: 'cleanup', modelId: 'gpt-5-mini' },
        } as ReturnType<typeof snapshotTranscriptionJob>);
        useProcessingModeStore.setState({ activeMode: 'providers' });
        expect(mockFetchPolicy).toHaveBeenCalledTimes(1);
      } finally {
        stop();
      }
    });

    it('skips policy fetches on iOS < 26, when Dictate in place is off, or when cleanup makes OpenAI ineligible', () => {
      useConfigStore.setState({ config: { ...baseConfig, keyboardDirectDictation: false } });
      const stopOff = subscribeKeyboardDirectInputs(jest.fn());
      try {
        expect(mockFetchPolicy).not.toHaveBeenCalled();
      } finally {
        stopOff();
      }

      useConfigStore.setState({ config: baseConfig });
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'byok',
        inferenceRoute: { ...openAI, scope: 'dictation', modelId: 'gpt-4o-transcribe' },
        cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      } as ReturnType<typeof snapshotTranscriptionJob>);
      const stopIneligible = subscribeKeyboardDirectInputs(jest.fn());
      try {
        expect(mockFetchPolicy).not.toHaveBeenCalled();
      } finally {
        stopIneligible();
      }

      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'byok',
        inferenceRoute: { ...openAI, scope: 'dictation', modelId: 'gpt-4o-transcribe' },
        cleanupRoute: { ...openAI, scope: 'cleanup', modelId: 'gpt-5-mini' },
      } as ReturnType<typeof snapshotTranscriptionJob>);
      Object.defineProperty(Platform, 'Version', { configurable: true, value: '18.7' });
      const stopOld = subscribeKeyboardDirectInputs(jest.fn());
      try {
        expect(mockFetchPolicy).not.toHaveBeenCalled();
      } finally {
        stopOld();
      }
    });

    it('uses OpenAI model prompt budget for dictionary.prompt', () => {
      const longPersonal = Array.from({ length: 80 }, (_, index) => `CustomTerm${index}LongName`);
      useDictionaryStore.setState({
        entries: longPersonal.map((word) => ({ word })) as ReturnType<
          typeof useDictionaryStore.getState
        >['entries'],
        isLoaded: true,
      });
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'byok',
        inferenceRoute: { ...openAI, scope: 'dictation', modelId: 'whisper-1' },
      } as ReturnType<typeof snapshotTranscriptionJob>);
      const whisperPrompt = gatherKeyboardDirectInputs().dictionary.prompt;
      expect(whisperPrompt.length).toBeLessThanOrEqual(900);

      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'byok',
        inferenceRoute: { ...openAI, scope: 'dictation', modelId: 'gpt-4o-transcribe' },
      } as ReturnType<typeof snapshotTranscriptionJob>);
      const transcribePrompt = gatherKeyboardDirectInputs().dictionary.prompt;
      expect(transcribePrompt.length).toBeGreaterThan(whisperPrompt.length);
    });

    it('fails closed for OpenAI + local cleanup until Apple Intelligence is ready and never leaks into Cloud', async () => {
      let resolveReadiness!: (value: { status: string; tokenCounting: boolean }) => void;
      mockGetLocalReadiness.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveReadiness = resolve;
          }),
      );
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'byok',
        inferenceRoute: { ...openAI, scope: 'dictation', modelId: 'gpt-4o-transcribe' },
        cleanupRoute: { mode: 'local', scope: 'cleanup', modelId: 'apple-fm' },
      } as ReturnType<typeof snapshotTranscriptionJob>);

      const listener = jest.fn();
      const stop = subscribeKeyboardDirectInputs(listener);
      try {
        // Fails closed before readiness resolves so the OpenAI key is not transiently shared.
        expect(gatherKeyboardDirectInputs()).toMatchObject({
          appleIntelligenceEnabled: false,
          openAIAppleReadinessPending: true,
        });
        resolveReadiness({ status: 'ready', tokenCounting: false });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(listener).toHaveBeenCalledTimes(1);
        expect(gatherKeyboardDirectInputs()).toMatchObject({
          appleIntelligenceEnabled: true,
          openAIAppleReadinessPending: false,
        });

        // A rejected probe withdraws readiness on OpenAI without affecting Cloud + local cleanup.
        mockGetLocalReadiness.mockRejectedValueOnce(new Error('probe failed'));
        useConfigStore.setState({ config: { ...baseConfig } });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(gatherKeyboardDirectInputs().appleIntelligenceEnabled).toBe(false);

        // Switching to Cloud + local cleanup immediately restores Apple Intelligence eligibility.
        jest.mocked(snapshotTranscriptionJob).mockReturnValue({
          provider: 'cloud',
          cleanupRoute: { mode: 'local', scope: 'cleanup', modelId: 'apple-fm' },
        });
        useConfigStore.setState({ config: { ...baseConfig } });
        expect(gatherKeyboardDirectInputs().appleIntelligenceEnabled).toBe(true);
      } finally {
        stop();
      }
    });
  });

  it('passes language only when exactly one language is configured', () => {
    useConfigStore.setState({ config: { ...baseConfig, languages: ['en', 'es'] } });
    expect(gatherKeyboardDirectInputs().assistant.language).toBeNull();

    useConfigStore.setState({ config: { ...baseConfig, languages: [] } });
    expect(gatherKeyboardDirectInputs().assistant.language).toBeNull();
  });

  describe('pauseOtherAudio gating', () => {
    const originalOS = Platform.OS;
    const originalVersion = Object.getOwnPropertyDescriptor(Platform, 'Version');

    beforeEach(() => {
      Platform.OS = 'ios';
      Object.defineProperty(Platform, 'Version', { configurable: true, value: '26.1' });
      AppGroupStorage.supportsKeyboardDirectDictation = true;
      AppGroupStorage.supportsKeyboardDirectPauseAudio = true;
    });

    afterEach(() => {
      Platform.OS = originalOS;
      AppGroupStorage.supportsKeyboardDirectDictation = true;
      AppGroupStorage.supportsKeyboardDirectPauseAudio = true;
      if (originalVersion) Object.defineProperty(Platform, 'Version', originalVersion);
    });

    it('passes pauseOtherAudio from UserConfig when supported, on by default', () => {
      expect(gatherKeyboardDirectInputs().pauseOtherAudio).toBe(true);

      useConfigStore.setState({
        config: { ...baseConfig, keyboardDirectPauseAudio: false },
      });
      expect(gatherKeyboardDirectInputs().pauseOtherAudio).toBe(false);
    });

    it('forces pauseOtherAudio to false when direct dictation is off or native build is older', () => {
      useConfigStore.setState({
        config: {
          ...baseConfig,
          keyboardDirectDictation: false,
          keyboardDirectPauseAudio: true,
        },
      });
      expect(gatherKeyboardDirectInputs().pauseOtherAudio).toBe(false);

      useConfigStore.setState({
        config: { ...baseConfig, keyboardDirectPauseAudio: true },
      });
      AppGroupStorage.supportsKeyboardDirectPauseAudio = false;
      expect(gatherKeyboardDirectInputs().pauseOtherAudio).toBe(false);
    });
  });

  describe('Apple Intelligence cleanup gating', () => {
    const originalOS = Platform.OS;

    beforeEach(() => {
      Platform.OS = 'ios';
      AppGroupStorage.supportsKeyboardAppleCleanup = true;
      (getActiveCustomCleanupPrompt as jest.Mock).mockReturnValue(undefined);
    });

    afterEach(() => {
      Platform.OS = originalOS;
      AppGroupStorage.supportsKeyboardAppleCleanup = true;
      (getActiveCustomCleanupPrompt as jest.Mock).mockReturnValue(undefined);
    });

    it('populates iOS Apple cleanup inputs from AppGroupStorage and UserConfig', () => {
      (getActiveCustomCleanupPrompt as jest.Mock).mockReturnValue('Keep it brief.');
      useConfigStore.setState({
        config: {
          ...baseConfig,
          preferredLanguage: 'en-GB',
          appleLocalIntelligenceEnabled: true,
          dictationAgentName: 'Nova',
        },
      });

      const gathered = gatherKeyboardDirectInputs();
      expect(gathered.supportsAppleCleanup).toBe(true);
      expect(gathered.appleIntelligenceEnabled).toBe(true);
      expect(gathered.customCleanupPrompt).toBe(true);
      expect(gathered.customCleanupPromptText).toBe('Keep it brief.');
      expect(gathered.cleanupLanguage).toBe('en-GB');
      expect(gathered.cleanupAgentName).toBe('Nova');
    });

    it('disables Apple cleanup when Apple Intelligence is off or native build lacks support', () => {
      useConfigStore.setState({
        config: { ...baseConfig, appleLocalIntelligenceEnabled: false },
      });
      expect(gatherKeyboardDirectInputs().appleIntelligenceEnabled).toBe(false);

      useConfigStore.setState({ config: baseConfig });
      AppGroupStorage.supportsKeyboardAppleCleanup = false;
      expect(gatherKeyboardDirectInputs().supportsAppleCleanup).toBe(false);
    });

    it('leaves Apple cleanup inputs off on Android', () => {
      Platform.OS = 'android';
      (getActiveCustomCleanupPrompt as jest.Mock).mockReturnValue('Keep it brief.');
      const gathered = gatherKeyboardDirectInputs();
      expect(gathered.supportsAppleCleanup).toBe(false);
      expect(gathered.appleIntelligenceEnabled).toBe(false);
      expect(gathered.customCleanupPromptText).toBeUndefined();
      expect(gathered.cleanupLanguage).toBeUndefined();
      expect(gathered.cleanupAgentName).toBeUndefined();
    });
  });

  describe('toneApplies gating', () => {
    afterEach(() => {
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'cloud',
        cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      });
    });

    it('enables toneApplies in Local Mode when cleanup runs on Cloud or BYOK', () => {
      useProcessingModeStore.setState({ activeMode: 'private' });

      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'local',
        cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      });
      expect(gatherKeyboardDirectInputs().toneApplies).toBe(true);

      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'local',
        cleanupRoute: {
          mode: 'providers',
          scope: 'cleanup',
          providerId: 'openai',
          modelId: 'gpt-5-mini',
          endpoint: 'https://api.openai.com/v1',
        },
      });
      expect(gatherKeyboardDirectInputs().toneApplies).toBe(true);
    });

    it('disables toneApplies for On-Device cleanup, unavailable cleanup, or cleanup off', () => {
      useProcessingModeStore.setState({ activeMode: 'cloud' });
      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'cloud',
        cleanupRoute: { mode: 'local', scope: 'cleanup' },
      });
      expect(gatherKeyboardDirectInputs().toneApplies).toBe(false);

      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'local',
        cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
        cleanupUnavailable: 'Cleanup unavailable',
      });
      expect(gatherKeyboardDirectInputs().toneApplies).toBe(false);

      jest.mocked(snapshotTranscriptionJob).mockReturnValue({
        provider: 'local',
        cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
      });
      useConfigStore.setState({ config: { ...baseConfig, cleanupEnabled: false } });
      expect(gatherKeyboardDirectInputs().toneApplies).toBe(false);
    });
  });
});
