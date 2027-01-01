import {
  startKeyboardToneSync,
  reconcileKeyboardToneFromAppGroup,
  setKeyboardTone,
  setActiveKeyboardStyleRule,
  saveKeyboardStyleRules,
  readConfiguredStyleRules,
} from '@/lib/keyboardToneSync';
import { StorageService } from '@/services/storage/StorageService';
import { useAuthStore } from '@/store/useAuthStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';

const store: Record<string, string> = {};

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => {
      store[key] = value;
      return true;
    },
    removeItem: (key: string) => {
      delete store[key];
      return true;
    },
  },
  APP_GROUP_KEYS: {
    KEYBOARD_DICTATION_TONE: 'keyboard_dictation_tone',
    KEYBOARD_RECORDING_TONE: 'keyboard_recording_tone',
    KEYBOARD_RECORDING_TONE_JOB_ID: 'keyboard_recording_tone_job_id',
    KEYBOARD_TONE_APPLICABLE: 'keyboard_tone_applicable',
    KEYBOARD_STYLE_RULES: 'keyboard_style_rules',
    KEYBOARD_ACTIVE_STYLE_RULE_ID: 'keyboard_active_style_rule_id',
    KEYBOARD_RECORDING_STYLE_RULE: 'keyboard_recording_style_rule',
    KEYBOARD_RECORDING_STYLE_RULE_JOB_ID: 'keyboard_recording_style_rule_job_id',
  },
}));

jest.mock('react-native', () => ({
  Platform: require('./reactNativePlatformMock').mockIosPlatform,
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));

jest.mock('@/services/storage/StorageService', () => ({
  StorageService: { saveConfig: jest.fn(async () => {}) },
}));

jest.mock('@/store/useAuthStore', () => {
  const { create } = jest.requireActual('zustand');
  return { useAuthStore: create(() => ({ user: null })) };
});

beforeEach(() => {
  for (const key of Object.keys(store)) delete store[key];
  useAuthStore.setState({ user: null });
});

describe('startKeyboardToneSync applicability', () => {
  const signedInUser = {
    id: 'user-1',
    email: 'a@example.com',
    isAnonymous: false,
  } as NonNullable<ReturnType<typeof useAuthStore.getState>['user']>;

  it('writes applicable=0 in private mode without an account and 1 when signed in or in cloud', () => {
    useProcessingModeStore.setState({ activeMode: 'private' });
    useConfigStore.setState({ config: { defaultMode: 'private', cleanupEnabled: true } as any });

    const stop = startKeyboardToneSync();
    expect(store.keyboard_tone_applicable).toBe('0');

    // Local Mode defaults cleanup to OpenWhispr Cloud for a signed-in account.
    useAuthStore.setState({ user: signedInUser });
    expect(store.keyboard_tone_applicable).toBe('1');

    // Switching cleanup to On-Device turns applicability off even while signed in.
    useConfigStore.setState({
      config: {
        defaultMode: 'private',
        cleanupEnabled: true,
        inference: { cleanup: { mode: 'local' } },
      } as any,
    });
    expect(store.keyboard_tone_applicable).toBe('0');

    // BYOK cleanup in Local Mode makes tones applicable even without an OpenWhispr account.
    useAuthStore.setState({ user: null });
    useConfigStore.setState({
      config: {
        defaultMode: 'private',
        cleanupEnabled: true,
        inference: {
          cleanup: { mode: 'providers', providerId: 'openai', modelId: 'gpt-5-mini' },
        },
      } as any,
    });
    expect(store.keyboard_tone_applicable).toBe('1');

    // Explicit Cloud cleanup in Local Mode still requires a signed-in account.
    useConfigStore.setState({
      config: {
        defaultMode: 'private',
        cleanupEnabled: true,
        inference: { cleanup: { mode: 'openwhispr' } },
      } as any,
    });
    expect(store.keyboard_tone_applicable).toBe('0');

    // Turning cleanup off disables applicability.
    useAuthStore.setState({ user: signedInUser });
    expect(store.keyboard_tone_applicable).toBe('1');
    useConfigStore.setState({
      config: {
        defaultMode: 'private',
        cleanupEnabled: false,
        inference: { cleanup: { mode: 'openwhispr' } },
      } as any,
    });
    expect(store.keyboard_tone_applicable).toBe('0');

    useConfigStore.setState({ config: { defaultMode: 'cloud', cleanupEnabled: true } as any });
    useProcessingModeStore.getState().setActiveMode('cloud', true);
    expect(store.keyboard_tone_applicable).toBe('1');
    stop();
  });
});

describe('reconcileKeyboardToneFromAppGroup', () => {
  it('does not overwrite a non-default config tone when the App Group key is missing', async () => {
    useProcessingModeStore.setState({ activeMode: 'cloud' });
    useConfigStore.setState({
      config: { defaultMode: 'cloud', keyboardTone: 'formal' } as any,
      isLoading: false,
    });
    delete store.keyboard_dictation_tone;

    await reconcileKeyboardToneFromAppGroup();

    expect(useConfigStore.getState().config?.keyboardTone).toBe('formal');
    expect(store.keyboard_dictation_tone).toBe('formal');
  });

  it('lets an explicit App Group value win after a keyboard change', async () => {
    useConfigStore.setState({
      config: { defaultMode: 'cloud', keyboardTone: 'default' } as any,
      isLoading: false,
    });
    store.keyboard_dictation_tone = 'excited';

    await reconcileKeyboardToneFromAppGroup();

    expect(useConfigStore.getState().config?.keyboardTone).toBe('excited');
  });

  it('reconciles a keyboard-selected custom rule id and clears stale ids', async () => {
    useConfigStore.setState({
      config: {
        defaultMode: 'cloud',
        keyboardTone: 'default',
        keyboardStyleRules: [
          {
            id: 'rule-1',
            name: 'Brief',
            enabled: true,
            style: { mode: 'custom', instruction: 'Be brief' },
          },
        ],
        activeKeyboardStyleRuleId: null,
      } as any,
      isLoading: false,
    });
    store.keyboard_dictation_tone = 'default';
    store.keyboard_active_style_rule_id = 'rule-1';

    await reconcileKeyboardToneFromAppGroup();
    expect(useConfigStore.getState().config?.activeKeyboardStyleRuleId).toBe('rule-1');

    store.keyboard_active_style_rule_id = 'deleted-rule';
    await reconcileKeyboardToneFromAppGroup();
    expect(useConfigStore.getState().config?.activeKeyboardStyleRuleId).toBeNull();
    expect(store.keyboard_active_style_rule_id).toBeUndefined();
  });

  it('preserves a keyboard-selected rule across cold launch startKeyboardToneSync and reconciles it', async () => {
    const rule = {
      id: 'rule-cold',
      name: 'Cold Rule',
      enabled: true,
      style: { mode: 'custom', instruction: 'Short bullets' },
    };
    useProcessingModeStore.setState({ activeMode: 'cloud' });
    useConfigStore.setState({
      config: {
        defaultMode: 'cloud',
        cleanupEnabled: true,
        keyboardTone: 'default',
        keyboardStyleRules: [rule],
        activeKeyboardStyleRuleId: null,
      } as any,
      isLoading: false,
    });
    // User picked rule-cold in the keyboard before launching the app.
    store.keyboard_active_style_rule_id = 'rule-cold';

    const stop = startKeyboardToneSync();
    try {
      // Starting sync must NOT overwrite the keyboard-chosen active rule id.
      expect(store.keyboard_active_style_rule_id).toBe('rule-cold');

      // Transient loading emissions must also not wipe App Group rule keys.
      useConfigStore.setState({ config: null, isLoading: true });
      expect(store.keyboard_active_style_rule_id).toBe('rule-cold');

      useConfigStore.setState({
        config: {
          defaultMode: 'cloud',
          cleanupEnabled: true,
          keyboardTone: 'default',
          keyboardStyleRules: [rule],
          activeKeyboardStyleRuleId: null,
        } as any,
        isLoading: false,
      });

      await reconcileKeyboardToneFromAppGroup();
      expect(useConfigStore.getState().config?.activeKeyboardStyleRuleId).toBe('rule-cold');
    } finally {
      stop();
    }
  });

  it('clears activeKeyboardStyleRuleId when keyboard switches back to a built-in tone', async () => {
    useConfigStore.setState({
      config: {
        defaultMode: 'cloud',
        keyboardTone: 'default',
        keyboardStyleRules: [
          {
            id: 'rule-1',
            name: 'Brief',
            enabled: true,
            style: { mode: 'custom', instruction: 'Be brief' },
          },
        ],
        activeKeyboardStyleRuleId: 'rule-1',
      } as any,
      isLoading: false,
    });
    // Keyboard cleared the custom rule and switched to formal tone.
    delete store.keyboard_active_style_rule_id;
    store.keyboard_dictation_tone = 'formal';

    await reconcileKeyboardToneFromAppGroup();

    expect(useConfigStore.getState().config?.activeKeyboardStyleRuleId).toBeNull();
    expect(useConfigStore.getState().config?.keyboardTone).toBe('formal');
  });

  it('writes keyboard_tone_applicable=0 when cleanup runs on-device even in cloud mode', () => {
    useProcessingModeStore.setState({ activeMode: 'cloud' });
    useConfigStore.setState({
      config: {
        defaultMode: 'cloud',
        cleanupEnabled: true,
        inference: { cleanup: { mode: 'local' } },
      } as any,
      isLoading: false,
    });

    const stop = startKeyboardToneSync();
    try {
      expect(store.keyboard_tone_applicable).toBe('0');
    } finally {
      stop();
    }
  });

  it('restores App Group keys to persisted config when updateConfig persistence fails', async () => {
    const rule = {
      id: 'rule-1',
      name: 'Brief',
      enabled: true,
      style: { mode: 'custom' as const, instruction: 'Be brief' },
    };
    useProcessingModeStore.setState({ activeMode: 'cloud' });
    useConfigStore.setState({
      config: {
        defaultMode: 'cloud',
        cleanupEnabled: true,
        keyboardTone: 'formal',
        keyboardStyleRules: [rule],
        activeKeyboardStyleRuleId: 'rule-1',
      } as any,
      isLoading: false,
    });
    store.keyboard_dictation_tone = 'formal';
    store.keyboard_active_style_rule_id = 'rule-1';

    (StorageService.saveConfig as jest.Mock).mockRejectedValueOnce(new Error('disk full'));
    setKeyboardTone('casual');
    // Optimistically mirrored immediately
    expect(store.keyboard_dictation_tone).toBe('casual');
    expect(store.keyboard_active_style_rule_id).toBeUndefined();

    // Flush promises so the rejected updateConfig settles and finishPendingWrite heals App Group
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    expect(store.keyboard_dictation_tone).toBe('formal');
    expect(store.keyboard_active_style_rule_id).toBe('rule-1');

    // Also verify rejected setActiveKeyboardStyleRule and saveKeyboardStyleRules heal cleanly
    (StorageService.saveConfig as jest.Mock).mockRejectedValueOnce(new Error('disk full'));
    setActiveKeyboardStyleRule(null);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.keyboard_active_style_rule_id).toBe('rule-1');

    (StorageService.saveConfig as jest.Mock).mockRejectedValueOnce(new Error('disk full'));
    saveKeyboardStyleRules([]);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.keyboard_active_style_rule_id).toBe('rule-1');
    expect(JSON.parse(store.keyboard_style_rules)).toHaveLength(1);
  });

  it('does not fall back to stale App Group rules when config is hydrated without keyboardStyleRules', () => {
    store.keyboard_style_rules = JSON.stringify([
      {
        id: 'stale-rule',
        name: 'Stale',
        subtitle: 'Raw · No cleanup',
        mode: 'raw',
      },
    ]);
    useConfigStore.setState({
      config: { defaultMode: 'cloud', cleanupEnabled: true } as any,
      isLoading: false,
    });

    expect(readConfiguredStyleRules()).toEqual([]);

    // Cold launch before config hydration still falls back to App Group
    useConfigStore.setState({ config: null, isLoading: true });
    expect(readConfiguredStyleRules()).toHaveLength(1);
    expect(readConfiguredStyleRules()[0]?.id).toBe('stale-rule');
  });

  it('does not overwrite keyboard_dictation_tone with default when config becomes null', () => {
    useProcessingModeStore.setState({ activeMode: 'cloud' });
    useConfigStore.setState({
      config: { defaultMode: 'cloud', cleanupEnabled: true, keyboardTone: 'formal' } as any,
      isLoading: false,
    });
    store.keyboard_dictation_tone = 'formal';

    const stop = startKeyboardToneSync();
    try {
      useConfigStore.setState({ config: null, isLoading: true });
      expect(store.keyboard_dictation_tone).toBe('formal');
    } finally {
      stop();
    }
  });
});
