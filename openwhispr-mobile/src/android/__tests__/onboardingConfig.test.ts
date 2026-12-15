import { useConfigStore } from '@/store/useConfigStore';
import { applyCloudConfig, applyPrivateConfig } from '../onboarding/setup';
import { initialLanguages } from '../onboarding/languages';

let mockLocale = 'pt_BR';
jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: { getLocale: () => mockLocale },
}));
let mockDefaultCleanup = 'openwhispr-text-edit-0.8b-v1-q8_0';
jest.mock('../models', () => ({
  DEFAULT_TEXT_MODEL: 'qwen-small',
  modelSupported: () => true,
  defaultCleanupModel: () => mockDefaultCleanup,
}));
const mockHold = jest.fn();
jest.mock('../settings/bubbleAppearance', () => ({
  setBubbleAssistant: (on: boolean) => mockHold(on),
}));
jest.mock('@/store/useConfigStore', () => {
  const state: { config: unknown; updateConfig: unknown } = {
    config: undefined,
    updateConfig: null,
  };
  return {
    useConfigStore: {
      getState: () => state,
      setState: (next: object) => Object.assign(state, next),
    },
  };
});
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));

const updateConfig = jest.fn(async () => {});
beforeEach(() => {
  mockDefaultCleanup = 'openwhispr-text-edit-0.8b-v1-q8_0';
  updateConfig.mockClear();
  useConfigStore.setState({ config: undefined, updateConfig } as never);
});

describe('Cloud or On device', () => {
  it('On device leaves off what setup skipped: cleanup and the hold menu', async () => {
    await applyPrivateConfig({ cleanup: false, assistant: false });
    expect(updateConfig).toHaveBeenCalledWith(expect.objectContaining({ cleanupEnabled: false }));
    expect(mockHold).toHaveBeenLastCalledWith(false);
    await applyPrivateConfig({ cleanup: true, assistant: true });
    expect(updateConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ cleanupEnabled: true }),
    );
    expect(mockHold).toHaveBeenLastCalledWith(true);
  });

  it('Cloud turns the hold menu back on', async () => {
    await applyCloudConfig();
    expect(mockHold).toHaveBeenLastCalledWith(true);
  });

  it('Private keeps dictation, cleanup, notes and the assistant on the phone', async () => {
    await applyPrivateConfig();
    expect(updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultMode: 'private',
        cloudBackupEnabled: false,
        androidSpeechModel: 'openwhispr-ribbon-1',
        androidCleanupModel: 'openwhispr-text-edit-0.8b-v1-q8_0',
        androidTextModel: 'qwen-small',
        inference: {
          dictation: { mode: 'local' },
          cleanup: { mode: 'local' },
          notes: { mode: 'local' },
          agent: { mode: 'local' },
        },
      }),
    );
  });

  it('Private always defaults cleanup to OpenWhispr Text Edit 0.8B while keeping Qwen 0.5B for assistant/notes', async () => {
    await applyPrivateConfig();
    expect(updateConfig).toHaveBeenCalledWith(
      expect.objectContaining({
        androidSpeechModel: 'openwhispr-ribbon-1',
        androidCleanupModel: 'openwhispr-text-edit-0.8b-v1-q8_0',
        androidTextModel: 'qwen-small',
      }),
    );
  });

  it('Cloud drops the on-device picks but keeps a provider chosen in Settings', async () => {
    useConfigStore.setState({
      config: {
        defaultMode: 'private',
        inference: {
          dictation: { mode: 'local' },
          cleanup: { mode: 'providers', providerId: 'groq' },
        },
      },
    } as never);
    await applyCloudConfig();
    expect(updateConfig).toHaveBeenCalledWith({
      defaultMode: 'cloud',
      inference: { cleanup: { mode: 'providers', providerId: 'groq' } },
    });
  });
});

describe('starting languages', () => {
  it('uses the phone language when nothing is saved', () => {
    mockLocale = 'pt_BR';
    expect(initialLanguages(undefined)).toEqual(['pt']);
  });

  it('falls back to English for a language transcription does not list', () => {
    mockLocale = 'xx_YY';
    expect(initialLanguages(undefined)).toEqual(['en-US']);
  });

  it('keeps saved languages, as base codes, without duplicates', () => {
    expect(initialLanguages(['en-GB', 'en_GB', 'de'])).toEqual(['en-GB', 'de']);
    expect(initialLanguages(undefined, 'fr')).toEqual(['fr']);
    expect(initialLanguages(['en'])).toEqual(['en-US']);
    mockLocale = 'zh_TW';
    expect(initialLanguages(undefined)).toEqual(['zh-TW']);
  });
});

describe('Settings › Language shows what dictation uses', () => {
  const { languageChoice } = jest.requireActual('../onboarding/languages');

  it('shows the one onboarding language, sent as the hint', () => {
    expect(languageChoice(['en-US'], undefined)).toBe('en-US');
  });

  it('shows Auto-detect for two or more languages, or none (Skip)', () => {
    expect(languageChoice(['en-US', 'af'], undefined)).toBe('auto');
    expect(languageChoice(undefined, undefined)).toBe('auto');
    expect(languageChoice([], undefined)).toBe('auto');
  });

  it('lets a pick made in Settings win', () => {
    expect(languageChoice(['en-US', 'af'], 'fr')).toBe('fr');
    expect(languageChoice(['en-US'], 'auto')).toBe('auto');
  });
});
