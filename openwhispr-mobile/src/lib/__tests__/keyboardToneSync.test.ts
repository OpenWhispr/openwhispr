import {
  snapshotKeyboardTone,
  readKeyboardToneSnapshot,
  snapshotKeyboardStyleRule,
  readKeyboardStyleRuleSnapshot,
  saveKeyboardStyleRules,
  setActiveKeyboardStyleRule,
  setKeyboardTone,
} from '@/lib/keyboardToneSync';
import { useConfigStore } from '@/store/useConfigStore';
import type { KeyboardStyleRule } from '@/types';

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
});

describe('keyboardToneSync snapshot', () => {
  it('snapshots the live tone bound to the job id', () => {
    store.keyboard_dictation_tone = 'excited';

    const snapped = snapshotKeyboardTone('job-1');

    expect(snapped).toBe('excited');
    expect(store.keyboard_recording_tone).toBe('excited');
    expect(store.keyboard_recording_tone_job_id).toBe('job-1');
    expect(readKeyboardToneSnapshot('job-1')).toBe('excited');
  });

  it('returns default when the job id does not match the snapshot', () => {
    store.keyboard_dictation_tone = 'formal';
    snapshotKeyboardTone('job-1');
    store.keyboard_dictation_tone = 'casual';

    expect(readKeyboardToneSnapshot('job-2')).toBe('default');
    expect(readKeyboardToneSnapshot('job-1')).toBe('formal');
  });

  it('defaults to default when nothing is stored', () => {
    expect(snapshotKeyboardTone('job-x')).toBe('default');
    expect(readKeyboardToneSnapshot('job-x')).toBe('default');
  });

  it('ignores an invalid stored value', () => {
    store.keyboard_dictation_tone = 'nonsense';
    expect(snapshotKeyboardTone('job-1')).toBe('default');
  });
});

describe('keyboardToneSync custom style rules', () => {
  const slackRule: KeyboardStyleRule = {
    id: 'rule-slack',
    name: 'Slack Concise',
    enabled: true,
    style: { mode: 'custom', instruction: 'Keep it brief' },
    overrides: { language: 'en' },
  };

  it('snapshots and reads an active custom style rule bound to the job id', () => {
    useConfigStore.setState({
      config: {
        defaultMode: 'cloud',
        keyboardStyleRules: [slackRule],
        activeKeyboardStyleRuleId: 'rule-slack',
      },
    });
    store.keyboard_active_style_rule_id = 'rule-slack';

    const snapped = snapshotKeyboardStyleRule('job-10');
    expect(snapped).toEqual(slackRule);
    expect(readKeyboardStyleRuleSnapshot('job-10')).toEqual(slackRule);
    expect(readKeyboardStyleRuleSnapshot('job-11')).toBeNull();
  });

  it('falls back to mirrored App Group rules on cold launch before config hydrates', () => {
    useConfigStore.setState({ config: null });
    store.keyboard_style_rules = JSON.stringify([
      {
        id: 'rule-slack',
        name: 'Slack Concise',
        subtitle: 'Custom style',
        mode: 'custom',
        customStyle: 'Keep it brief',
        language: 'en',
      },
    ]);
    store.keyboard_active_style_rule_id = 'rule-slack';

    expect(snapshotKeyboardStyleRule('job-cold')).toEqual(slackRule);
    expect(readKeyboardStyleRuleSnapshot('job-cold')).toEqual(slackRule);
  });

  it('clears the active custom rule when a built-in tone is selected', () => {
    useConfigStore.setState({ config: { defaultMode: 'cloud' } });
    saveKeyboardStyleRules([slackRule], 'rule-slack');
    expect(store.keyboard_active_style_rule_id).toBe('rule-slack');
    expect(JSON.parse(store.keyboard_style_rules)).toHaveLength(1);

    setKeyboardTone('casual');
    expect(store.keyboard_dictation_tone).toBe('casual');
    expect(store.keyboard_active_style_rule_id).toBeUndefined();

    setActiveKeyboardStyleRule('rule-slack');
    expect(store.keyboard_active_style_rule_id).toBe('rule-slack');
  });
});
