import { Platform } from 'react-native';
import { gatherKeyboardDirectInputs } from '@/lib/keyboardDirectInputs';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useCustomPromptsStore, getActiveCustomCleanupPrompt } from '@/store/useCustomPromptsStore';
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
  },
  APP_GROUP_KEYS: {},
}));

import { AppGroupStorage } from '../../../modules/app-group-storage/src';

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
  return { useAuthStore: create(() => ({ user: null, sessionCookie: null })) };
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

const mockCalendarContext = jest.fn();
jest.mock('@/services/agent/composerContext', () => ({
  ...jest.requireActual('@/services/agent/composerContext'),
  buildKeyboardCalendarContext: (now: Date) => mockCalendarContext(now),
}));

jest.mock('@/lib/keyboardLocalEngine', () => ({
  readKeyboardLocalEngine: jest.fn(() => null),
  refreshKeyboardLocalEngine: jest.fn(),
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
    mockCalendarContext.mockReset().mockReturnValue(null);
    useAuthStore.setState({ user: baseUser, sessionCookie: 'session=abc' });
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

  it('enables Cloud assistant for a signed-in Cloud account and excludes snippet triggers from its dictionary', () => {
    const gathered = gatherKeyboardDirectInputs();
    expect(gathered.assistant).toEqual({
      onCloud: true,
      dictionary: { personal: ['Kubernetes'], shared: ['Gizmo'] },
      language: 'en',
      context: null,
    });
    expect(gathered.dictionary.personal).toContain('my email');
  });

  describe('calendar context', () => {
    const CALENDAR = {
      heading: 'USER CONTEXT:',
      cue: 'my calendar',
      skipCue: 'ask',
      events: [{ line: '- Standup · Thu, Dec 24 · 2:00 PM–2:30 PM', endMs: 2 }],
      until: 'Thu, Dec 31',
    };

    afterEach(() => jest.useRealTimers());

    it('carries the calendar where the assistant may read it', () => {
      jest.useFakeTimers().setSystemTime(1_000_000);
      mockCalendarContext.mockReturnValue(CALENDAR);

      expect(gatherKeyboardDirectInputs().assistant.context).toEqual({
        ...CALENDAR,
        atMs: 1_000_000,
      });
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
    ])('reads no calendar when %s', (_label, arrange) => {
      mockCalendarContext.mockReturnValue(CALENDAR);
      arrange();

      expect(gatherKeyboardDirectInputs().assistant.context).toBeNull();
      expect(mockCalendarContext).not.toHaveBeenCalled();
    });

    // The snapshot is written whenever its JSON changes, so an unchanged calendar keeps its time.
    it('keeps the time of an unchanged calendar for an hour, and takes a new one when it changes', () => {
      jest.useFakeTimers().setSystemTime(5_000_000);
      mockCalendarContext.mockReturnValue(CALENDAR);
      const first = gatherKeyboardDirectInputs().assistant.context;

      jest.setSystemTime(5_000_000 + 59 * 60 * 1000);
      expect(gatherKeyboardDirectInputs().assistant.context).toEqual(first);

      mockCalendarContext.mockReturnValue({ ...CALENDAR, events: [] });
      expect(gatherKeyboardDirectInputs().assistant.context?.atMs).toBe(5_000_000 + 59 * 60 * 1000);

      jest.setSystemTime(5_000_000 + 3 * 60 * 60 * 1000);
      expect(gatherKeyboardDirectInputs().assistant.context?.atMs).toBe(
        5_000_000 + 3 * 60 * 60 * 1000,
      );
    });
  });

  it('disables Cloud assistant for guests, switched-off agent, Providers mode, and provider-key agent routes', () => {
    useAuthStore.setState({ user: { ...baseUser, isAnonymous: true } });
    expect(gatherKeyboardDirectInputs().assistant).toEqual({
      onCloud: false,
      dictionary: { personal: [], shared: [] },
      language: 'en',
      context: null,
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
});
