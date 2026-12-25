import { setKeyboardLeftHandedMode, startKeyboardTypingSync } from '@/lib/keyboardTypingSync';
import { StorageService } from '@/services/storage/StorageService';
import { useConfigStore } from '@/store/useConfigStore';
import type { UserConfig } from '@/types';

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
}));

const mockAppStateListeners: ((state: string) => void)[] = [];

jest.mock('react-native', () => ({
  Platform: require('./reactNativePlatformMock').mockIosPlatform,
  AppState: {
    addEventListener: (_event: string, listener: (state: string) => void) => {
      mockAppStateListeners.push(listener);
      return {
        remove: () => mockAppStateListeners.splice(mockAppStateListeners.indexOf(listener), 1),
      };
    },
  },
}));

jest.mock('@/services/storage/StorageService', () => ({
  StorageService: { saveConfig: jest.fn(async () => {}) },
}));

function setConfig(config: Partial<UserConfig>): void {
  useConfigStore.setState({ config: { defaultMode: 'cloud', ...config } });
}

// Lets a reconcile's config save land.
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  mockAppStateListeners.length = 0;
  for (const key of Object.keys(store)) delete store[key];
  setConfig({});
});

describe('startKeyboardTypingSync', () => {
  it('leaves language and layout to the keyboard by default, with haptics on and left-handed off', async () => {
    const stop = startKeyboardTypingSync();
    await settle();
    expect(store).toEqual({
      keyboard_haptics_enabled: '1',
      keyboard_suggestions_enabled: '1',
      keyboard_left_handed_mode: '0',
    });
    stop();
  });

  it('mirrors the saved preferences at start', async () => {
    setConfig({
      keyboardTypingLanguage: 'de',
      keyboardTypingLayout: 'qwerty',
      keyboardHapticsEnabled: false,
      keyboardSuggestionsEnabled: false,
      keyboardLeftHandedMode: true,
    });
    const stop = startKeyboardTypingSync();
    await settle();
    expect(store).toEqual({
      keyboard_typing_language: 'de',
      keyboard_typing_layout: 'qwerty',
      keyboard_haptics_enabled: '0',
      keyboard_suggestions_enabled: '0',
      keyboard_left_handed_mode: '1',
    });
    stop();
  });

  it('follows config changes until stopped', async () => {
    const stop = startKeyboardTypingSync();
    await settle();
    setConfig({
      keyboardTypingLanguage: 'en',
      keyboardTypingLayout: 'qwertz',
      keyboardLeftHandedMode: true,
    });
    expect(store.keyboard_typing_language).toBe('en');
    expect(store.keyboard_typing_layout).toBe('qwertz');
    expect(store.keyboard_left_handed_mode).toBe('1');
    setConfig({
      keyboardTypingLanguage: 'de',
      keyboardTypingLayout: 'qwertz_no_umlauts',
      keyboardLeftHandedMode: false,
    });
    expect(store.keyboard_typing_layout).toBe('qwertz_no_umlauts');
    expect(store.keyboard_left_handed_mode).toBe('0');

    setConfig({ keyboardTypingLanguage: null, keyboardTypingLayout: null });
    expect('keyboard_typing_language' in store).toBe(false);
    expect('keyboard_typing_layout' in store).toBe(false);

    stop();
    setConfig({ keyboardTypingLanguage: 'de', keyboardLeftHandedMode: true });
    expect('keyboard_typing_language' in store).toBe(false);
    expect(store.keyboard_left_handed_mode).toBe('0');
  });

  it('does not transiently clobber left-handed mode while config persistence is in flight', async () => {
    let resolveSave!: () => void;
    const saveMock = StorageService.saveConfig as jest.Mock;
    saveMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );

    const stop = startKeyboardTypingSync();
    await settle();
    expect(store.keyboard_left_handed_mode).toBe('0');

    setKeyboardLeftHandedMode(true);
    // Written synchronously and kept intact across updateConfig's intermediate isLoading: true tick.
    expect(store.keyboard_left_handed_mode).toBe('1');
    await settle();
    expect(store.keyboard_left_handed_mode).toBe('1');

    resolveSave();
    await settle();
    expect(useConfigStore.getState().config?.keyboardLeftHandedMode).toBe(true);
    expect(store.keyboard_left_handed_mode).toBe('1');
    stop();
  });

  it('keeps config as source of truth for left-handed mode on foreground', async () => {
    setConfig({ keyboardLeftHandedMode: false });
    const stop = startKeyboardTypingSync();
    await settle();
    store.keyboard_left_handed_mode = '1';
    mockAppStateListeners.forEach((listener) => listener('active'));
    await settle();
    expect(useConfigStore.getState().config?.keyboardLeftHandedMode).toBe(false);
    expect(store.keyboard_left_handed_mode).toBe('0');
    stop();
  });

  it('mirrors and adopts "other", a language without typing help', async () => {
    setConfig({ keyboardTypingLanguage: 'other' });
    const stop = startKeyboardTypingSync();
    await settle();
    expect(store.keyboard_typing_language).toBe('other');
    stop();

    setConfig({ keyboardTypingLanguage: 'en' });
    store.keyboard_typing_language = 'other';
    const stopAgain = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLanguage).toBe('other');
    stopAgain();
  });

  it('mirrors and adopts Spanish, French, and AZERTY', async () => {
    setConfig({ keyboardTypingLanguage: 'es', keyboardTypingLayout: 'qwerty' });
    const stopSpanish = startKeyboardTypingSync();
    await settle();
    expect(store.keyboard_typing_language).toBe('es');
    expect(store.keyboard_typing_layout).toBe('qwerty');
    stopSpanish();

    setConfig({ keyboardTypingLanguage: 'en', keyboardTypingLayout: 'qwerty' });
    store.keyboard_typing_language = 'fr';
    store.keyboard_typing_layout = 'azerty';
    const stopFrench = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLanguage).toBe('fr');
    expect(useConfigStore.getState().config?.keyboardTypingLayout).toBe('azerty');
    expect(store.keyboard_typing_language).toBe('fr');
    expect(store.keyboard_typing_layout).toBe('azerty');
    stopFrench();
  });

  it('mirrors and adopts the Swiss French keys', async () => {
    setConfig({ keyboardTypingLanguage: 'fr_CH' });
    const stop = startKeyboardTypingSync();
    await settle();
    expect(store.keyboard_typing_language).toBe('fr_CH');
    stop();

    setConfig({ keyboardTypingLanguage: 'en' });
    store.keyboard_typing_language = 'fr_CH';
    const stopAgain = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLanguage).toBe('fr_CH');
    stopAgain();
  });

  it('mirrors and adopts Simplified Chinese (pinyin)', async () => {
    setConfig({ keyboardTypingLanguage: 'zh' });
    const stop = startKeyboardTypingSync();
    await settle();
    expect(store.keyboard_typing_language).toBe('zh');
    stop();

    setConfig({ keyboardTypingLanguage: 'en' });
    store.keyboard_typing_language = 'zh';
    const stopAgain = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLanguage).toBe('zh');
    stopAgain();
  });

  it('adopts a language the keyboard wrote while config had none', async () => {
    store.keyboard_typing_language = 'de';
    const stop = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLanguage).toBe('de');
    expect(store.keyboard_typing_language).toBe('de');
    stop();
  });

  it('adopts a layout the keyboard wrote over the saved one', async () => {
    setConfig({ keyboardTypingLayout: 'qwerty' });
    store.keyboard_typing_layout = 'qwertz';
    const stop = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLayout).toBe('qwertz');
    expect(store.keyboard_typing_layout).toBe('qwertz');
    stop();
  });

  it('adopts the layout without umlaut keys', async () => {
    setConfig({ keyboardTypingLanguage: 'de', keyboardTypingLayout: 'qwertz' });
    store.keyboard_typing_layout = 'qwertz_no_umlauts';
    const stop = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLayout).toBe('qwertz_no_umlauts');
    expect(store.keyboard_typing_layout).toBe('qwertz_no_umlauts');
    stop();
  });

  it('adopts a keyboard change when the app comes to the foreground', async () => {
    setConfig({ keyboardTypingLanguage: 'en' });
    const stop = startKeyboardTypingSync();
    await settle();
    store.keyboard_typing_language = 'de';
    mockAppStateListeners.forEach((listener) => listener('active'));
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLanguage).toBe('de');
    expect(store.keyboard_typing_language).toBe('de');
    stop();
    expect(mockAppStateListeners).toHaveLength(0);
  });

  it('replaces an invalid stored value from config', async () => {
    setConfig({ keyboardTypingLanguage: 'en' });
    store.keyboard_typing_language = 'it';
    store.keyboard_typing_layout = 'dvorak';
    const stop = startKeyboardTypingSync();
    await settle();
    expect(useConfigStore.getState().config?.keyboardTypingLanguage).toBe('en');
    expect(useConfigStore.getState().config?.keyboardTypingLayout).toBeUndefined();
    expect(store.keyboard_typing_language).toBe('en');
    expect('keyboard_typing_layout' in store).toBe(false);
    stop();
  });

  it('treats an unknown saved value as unset', async () => {
    setConfig({ keyboardTypingLanguage: 'it' as never, keyboardTypingLayout: 'dvorak' as never });
    const stop = startKeyboardTypingSync();
    await settle();
    expect('keyboard_typing_language' in store).toBe(false);
    expect('keyboard_typing_layout' in store).toBe(false);
    stop();
  });

  it('never touches the learned-words timestamp', async () => {
    store.keyboard_learned_words_cleared_at_ms = '123';
    const stop = startKeyboardTypingSync();
    await settle();
    expect(store.keyboard_learned_words_cleared_at_ms).toBe('123');
    stop();
  });
});
