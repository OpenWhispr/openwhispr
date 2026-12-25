import React from 'react';
import { Alert, Platform } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { UserConfig } from '@/types';

const mockAppGroup: Record<string, string> = {};
const mockUpdateConfig = jest.fn(async (_updates: Partial<UserConfig>) => {});
let mockConfig: UserConfig | null = null;
let mockSupportsLeftHanded = true;
let mockSupportsChinesePinyin = true;

let mockFocusCallback: (() => void) | null = null;
jest.mock('expo-router', () => ({
  router: { push: jest.fn() },
  useFocusEffect: (callback: () => void) => {
    mockFocusCallback = callback;
  },
}));
jest.mock('@/lib/keyboardTranslationSync', () => ({
  keyboardCanTranslate: () => true,
  reconcileKeyboardTranslationFromAppGroup: async () => {},
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@react-native-menu/menu', () =>
  require('../../components/notes/__tests__/menuViewMock'),
);
jest.mock('@/store/useConfigStore', () => {
  const state = (): unknown => ({ config: mockConfig, updateConfig: mockUpdateConfig });
  return {
    useConfigStore: Object.assign((selector: (value: unknown) => unknown) => selector(state()), {
      getState: state,
    }),
  };
});
jest.mock('@/hooks/useConfigToggle', () => ({ useConfigToggle: () => jest.fn() }));
jest.mock('../../../modules/live-activity/src', () => ({
  LiveActivity: { isDictationModeEnabled: () => false, setDictationMode: jest.fn() },
}));
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    get supportsKeyboardLeftHandedMode() {
      return mockSupportsLeftHanded;
    },
    get supportsKeyboardChinesePinyin() {
      return mockSupportsChinesePinyin;
    },
    getItem: (key: string) => mockAppGroup[key] ?? null,
    setItem: (key: string, value: string) => {
      mockAppGroup[key] = value;
      return true;
    },
    removeItem: (key: string) => {
      delete mockAppGroup[key];
      return true;
    },
  },
}));

import KeyboardSettingsScreen from '../KeyboardSettingsScreen';

describe('KeyboardSettingsScreen — keyboard typing', () => {
  const originalOS = Platform.OS;

  beforeEach(() => {
    Platform.OS = 'ios';
    mockConfig = null;
    mockSupportsLeftHanded = true;
    mockSupportsChinesePinyin = true;
    mockFocusCallback = null;
    mockUpdateConfig.mockClear();
    for (const key of Object.keys(mockAppGroup)) delete mockAppGroup[key];
  });
  afterEach(() => {
    Platform.OS = originalOS;
    jest.restoreAllMocks();
  });

  it('defaults to Automatic for language and layout, with haptics on and left-handed mode off', () => {
    render(<KeyboardSettingsScreen />);
    expect(screen.getByLabelText('Typing language: Automatic')).toBeTruthy();
    expect(screen.getByLabelText('Layout: Automatic')).toBeTruthy();
    expect(screen.getByLabelText('Haptic feedback').props.value).toBe(true);
    expect(screen.getByText('A light tap on every key')).toBeTruthy();
    expect(screen.getByLabelText('Left-handed mode').props.value).toBe(false);
    expect(
      screen.getByText(
        'Move the dictation button to the left, with assistant and settings on the right',
      ),
    ).toBeTruthy();
  });

  it('shows the saved choices', () => {
    mockConfig = {
      defaultMode: 'cloud',
      keyboardTypingLanguage: 'de',
      keyboardTypingLayout: 'qwerty',
      keyboardHapticsEnabled: false,
      keyboardLeftHandedMode: true,
    };
    render(<KeyboardSettingsScreen />);
    expect(screen.getByLabelText('Typing language: Deutsch')).toBeTruthy();
    expect(screen.getByLabelText('Layout: QWERTY')).toBeTruthy();
    expect(screen.getByLabelText('Haptic feedback').props.value).toBe(false);
    expect(screen.getByLabelText('Left-handed mode').props.value).toBe(true);
  });

  it.each([
    ['menu-en', 'en'],
    ['menu-de', 'de'],
    ['menu-es', 'es'],
    ['menu-fr', 'fr'],
    ['menu-zh', 'zh'],
  ] as const)('writes the typing language picked with %s', (testID, language) => {
    render(<KeyboardSettingsScreen />);
    fireEvent.press(screen.getByTestId(testID));
    expect(mockAppGroup.keyboard_typing_language).toBe(language);
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardTypingLanguage: language });
  });

  it.each([
    ['menu-qwerty', 'qwerty'],
    ['menu-qwertz', 'qwertz'],
    ['menu-qwertz_no_umlauts', 'qwertz_no_umlauts'],
    ['menu-azerty', 'azerty'],
  ] as const)('writes the layout picked with %s', (testID, layout) => {
    render(<KeyboardSettingsScreen />);
    fireEvent.press(screen.getByTestId(testID));
    expect(mockAppGroup.keyboard_typing_layout).toBe(layout);
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardTypingLayout: layout });
  });

  it.each([
    [null, null, true],
    ['de', null, true],
    ['en', null, false],
    ['es', 'qwerty', false],
    ['fr', null, false],
    ['fr_CH', 'qwertz', false],
    ['en', 'qwertz_no_umlauts', true],
  ] as const)(
    'for language %s and layout %s, offers the layout without umlaut keys: %s',
    (keyboardTypingLanguage, keyboardTypingLayout, offered) => {
      mockConfig = { defaultMode: 'cloud', keyboardTypingLanguage, keyboardTypingLayout };
      render(<KeyboardSettingsScreen />);
      expect(screen.queryByTestId('menu-qwertz_no_umlauts') !== null).toBe(offered);
    },
  );

  it('removes the keys when Automatic is picked', () => {
    mockConfig = {
      defaultMode: 'cloud',
      keyboardTypingLanguage: 'de',
      keyboardTypingLayout: 'qwertz',
    };
    mockAppGroup.keyboard_typing_language = 'de';
    mockAppGroup.keyboard_typing_layout = 'qwertz';
    render(<KeyboardSettingsScreen />);
    const [languageAutomatic, layoutAutomatic] = screen.getAllByTestId('menu-automatic');

    fireEvent.press(languageAutomatic);
    expect('keyboard_typing_language' in mockAppGroup).toBe(false);
    expect(mockAppGroup.keyboard_typing_layout).toBe('qwertz');
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardTypingLanguage: null });

    fireEvent.press(layoutAutomatic);
    expect('keyboard_typing_layout' in mockAppGroup).toBe(false);
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardTypingLayout: null });
  });

  it('writes haptics as "0" and "1"', () => {
    render(<KeyboardSettingsScreen />);
    const toggle = screen.getByLabelText('Haptic feedback');
    fireEvent(toggle, 'valueChange', false);
    expect(mockAppGroup.keyboard_haptics_enabled).toBe('0');
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardHapticsEnabled: false });
    fireEvent(toggle, 'valueChange', true);
    expect(mockAppGroup.keyboard_haptics_enabled).toBe('1');
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardHapticsEnabled: true });
  });

  it('writes word suggestions as "0" and "1"', () => {
    render(<KeyboardSettingsScreen />);
    const toggle = screen.getByLabelText('Word suggestions');
    fireEvent(toggle, 'valueChange', false);
    expect(mockAppGroup.keyboard_suggestions_enabled).toBe('0');
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardSuggestionsEnabled: false });
    fireEvent(toggle, 'valueChange', true);
    expect(mockAppGroup.keyboard_suggestions_enabled).toBe('1');
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardSuggestionsEnabled: true });
  });

  it('writes left-handed mode as "1" and "0"', () => {
    render(<KeyboardSettingsScreen />);
    const toggle = screen.getByLabelText('Left-handed mode');
    fireEvent(toggle, 'valueChange', true);
    expect(mockAppGroup.keyboard_left_handed_mode).toBe('1');
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardLeftHandedMode: true });
    fireEvent(toggle, 'valueChange', false);
    expect(mockAppGroup.keyboard_left_handed_mode).toBe('0');
    expect(mockUpdateConfig).toHaveBeenCalledWith({ keyboardLeftHandedMode: false });
  });

  it('clears learned words only after confirming', () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    jest.spyOn(Date, 'now').mockReturnValue(1790000000000);
    render(<KeyboardSettingsScreen />);
    fireEvent.press(screen.getByText('Clear learned words'));

    expect(alert).toHaveBeenCalledTimes(1);
    const [title, message, buttons] = alert.mock.calls[0];
    expect(title).toBe('Clear learned words?');
    expect(message).toBe('The keyboard forgets the words it has learned from your typing.');
    expect('keyboard_learned_words_cleared_at_ms' in mockAppGroup).toBe(false);

    buttons?.find((button) => button.text === 'Cancel')?.onPress?.();
    expect('keyboard_learned_words_cleared_at_ms' in mockAppGroup).toBe(false);

    buttons?.find((button) => button.text === 'Clear')?.onPress?.();
    expect(mockAppGroup.keyboard_learned_words_cleared_at_ms).toBe('1790000000000');
  });

  it('reconciles language and layout changed in the keyboard on screen focus', async () => {
    mockConfig = {
      defaultMode: 'cloud',
      keyboardTypingLanguage: 'en',
      keyboardTypingLayout: 'qwerty',
    };
    mockAppGroup.keyboard_typing_language = 'fr';
    mockAppGroup.keyboard_typing_layout = 'azerty';
    render(<KeyboardSettingsScreen />);
    mockFocusCallback?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockUpdateConfig).toHaveBeenCalledWith({
      keyboardTypingLanguage: 'fr',
      keyboardTypingLayout: 'azerty',
    });
  });

  it('hides left-handed mode on native builds without support', () => {
    mockSupportsLeftHanded = false;
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByText('Left-handed mode')).toBeNull();
    expect(screen.getByText('Word suggestions')).toBeTruthy();
  });

  it('hides Simplified Chinese on native builds without support', () => {
    mockSupportsChinesePinyin = false;
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByTestId('menu-zh')).toBeNull();
    expect(screen.getByTestId('menu-en')).toBeTruthy();
  });

  it('hides the layout picker when Simplified Chinese is selected', () => {
    mockConfig = { defaultMode: 'cloud', keyboardTypingLanguage: 'zh' };
    render(<KeyboardSettingsScreen />);
    expect(screen.getByLabelText('Typing language: 简体拼音')).toBeTruthy();
    expect(screen.queryByText('Layout')).toBeNull();
  });

  it('is not offered off iOS', () => {
    Platform.OS = 'android';
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByText('Typing language')).toBeNull();
    expect(screen.queryByText('Word suggestions')).toBeNull();
    expect(screen.queryByText('Left-handed mode')).toBeNull();
    expect(screen.queryByText('Clear learned words')).toBeNull();
  });
});
