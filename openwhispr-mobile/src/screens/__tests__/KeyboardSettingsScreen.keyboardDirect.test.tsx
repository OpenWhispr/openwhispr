import React from 'react';
import { Alert, Platform } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';

const mockToggles: Record<string, jest.Mock> = {};
let mockConfig: Record<string, unknown> | null = null;

jest.mock('expo-router', () => ({ router: { push: jest.fn() }, useFocusEffect: () => {} }));
jest.mock('@/lib/keyboardTranslationSync', () => ({
  keyboardCanTranslate: () => true,
  reconcileKeyboardTranslationFromAppGroup: async () => {},
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) => selector({ config: mockConfig }),
}));
jest.mock('@/hooks/useConfigToggle', () => ({
  useConfigToggle: (key: string) => (mockToggles[key] ??= jest.fn()),
}));
jest.mock('@react-native-menu/menu', () =>
  require('../../components/notes/__tests__/menuViewMock'),
);
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    setItem: jest.fn(),
    removeItem: jest.fn(),
    supportsKeyboardDirectDictation: true,
    supportsKeyboardDirectPauseAudio: true,
    supportsKeyboardDirectOpenAI: false,
  },
}));
jest.mock('../../../modules/live-activity/src', () => ({
  LiveActivity: { isDictationModeEnabled: () => false, setDictationMode: jest.fn() },
}));

import { AppGroupStorage } from '../../../modules/app-group-storage/src';
import KeyboardSettingsScreen from '../KeyboardSettingsScreen';

describe('KeyboardSettingsScreen — dictate without opening the app', () => {
  const originalOS = Platform.OS;
  const originalVersion = Object.getOwnPropertyDescriptor(Platform, 'Version');
  function setIOSVersion(version: string): void {
    Object.defineProperty(Platform, 'Version', { configurable: true, value: version });
  }
  beforeEach(() => {
    Platform.OS = 'ios';
    setIOSVersion('26.1');
  });
  afterEach(() => {
    Platform.OS = originalOS;
    AppGroupStorage.supportsKeyboardDirectDictation = true;
    AppGroupStorage.supportsKeyboardDirectPauseAudio = true;
    AppGroupStorage.supportsKeyboardDirectOpenAI = false;
    mockConfig = null;
    Object.values(mockToggles).forEach((toggle) => toggle.mockClear());
    jest.restoreAllMocks();
    if (originalVersion) Object.defineProperty(Platform, 'Version', originalVersion);
  });

  it('shows the switch on iOS, on by default, and saves it when turned off', () => {
    render(<KeyboardSettingsScreen />);
    expect(screen.getByText('Dictate in place')).toBeTruthy();
    expect(
      screen.getByText('Beta. Records in the keyboard instead of switching to the app.'),
    ).toBeTruthy();
    const toggle = screen.getByLabelText('Dictate in place');
    expect(toggle.props.value).toBe(true);
    fireEvent(toggle, 'valueChange', false);
    expect(mockToggles.keyboardDirectDictation).toHaveBeenCalledWith(false);
  });

  it('stays off for someone who turned it off', () => {
    mockConfig = { defaultMode: 'cloud', keyboardDirectDictation: false };
    render(<KeyboardSettingsScreen />);
    expect(screen.getByLabelText('Dictate in place').props.value).toBe(false);
  });

  it('offers pausing audio, on by default, and saves it when turned off', () => {
    render(<KeyboardSettingsScreen />);
    const toggle = screen.getByLabelText('Pause audio to dictate');
    expect(toggle.props.value).toBe(true);
    fireEvent(toggle, 'valueChange', false);
    expect(mockToggles.keyboardDirectPauseAudio).toHaveBeenCalledWith(false);
  });

  it('shows a saved pause-audio choice, and hides it while dictating in place is off', () => {
    mockConfig = { defaultMode: 'cloud', keyboardDirectPauseAudio: false };
    const view = render(<KeyboardSettingsScreen />);
    expect(screen.getByLabelText('Pause audio to dictate').props.value).toBe(false);
    view.unmount();
    mockConfig = {
      defaultMode: 'cloud',
      keyboardDirectDictation: false,
      keyboardDirectPauseAudio: true,
    };
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByLabelText('Pause audio to dictate')).toBeNull();
  });

  it('explains when the app still opens behind the help button', () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    render(<KeyboardSettingsScreen />);
    fireEvent.press(screen.getByLabelText('When OpenWhispr still opens'));
    expect(alert).toHaveBeenCalledWith(
      'When OpenWhispr still opens',
      expect.stringContaining('Bring Your Own Key, Whisper, a custom cleanup prompt'),
    );
    expect(alert.mock.calls[0][1]).toContain(
      'dictation and the voice assistant both use OpenWhispr Cloud',
    );
    expect(alert.mock.calls[0][1]).toContain('unless Pause audio to dictate is on');
    expect(alert.mock.calls[0][1]).toContain('records a meeting');
  });

  it('says an OpenAI key works in the keyboard on a build that runs it', () => {
    AppGroupStorage.supportsKeyboardDirectOpenAI = true;
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    render(<KeyboardSettingsScreen />);
    fireEvent.press(screen.getByLabelText('When OpenWhispr still opens'));
    expect(alert.mock.calls[0][1]).toContain(
      'when cleanup also uses that key, uses Apple Intelligence or is off',
    );
    expect(alert.mock.calls[0][1]).toContain(
      'The assistant, translation, custom styles and style language overrides use the app.',
    );
    expect(alert.mock.calls[0][1]).toContain(
      'still opens for other providers, Local Mode Whisper, a custom cleanup prompt with OpenWhispr Cloud cleanup',
    );
    expect(alert.mock.calls[0][1]).not.toContain('Bring Your Own Key');
  });

  it('hides pause audio and omits it from the help alert on an older native build', () => {
    AppGroupStorage.supportsKeyboardDirectPauseAudio = false;
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    render(<KeyboardSettingsScreen />);
    expect(screen.getByText('Dictate in place')).toBeTruthy();
    expect(screen.queryByLabelText('Pause audio to dictate')).toBeNull();
    fireEvent.press(screen.getByLabelText('When OpenWhispr still opens'));
    expect(alert.mock.calls[0][1]).not.toContain('Pause audio to dictate');
    expect(alert.mock.calls[0][1]).toContain(
      'dictation and the voice assistant both use OpenWhispr Cloud',
    );
    expect(alert.mock.calls[0][1]).toContain('records a meeting');
  });

  it('keeps the switch hidden after an OTA update to an older native build on iOS 26', () => {
    AppGroupStorage.supportsKeyboardDirectDictation = false;
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByText('Dictate in place')).toBeNull();
    expect(screen.queryByLabelText('Pause audio to dictate')).toBeNull();
  });

  it('keeps the containing-app handoff on iOS 18', () => {
    setIOSVersion('18.7');
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByText('Dictate in place')).toBeNull();
    expect(screen.queryByLabelText('Pause audio to dictate')).toBeNull();
  });

  it('is not offered off iOS', () => {
    Platform.OS = 'android';
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByText('Dictate in place')).toBeNull();
    expect(screen.queryByLabelText('Pause audio to dictate')).toBeNull();
  });
});

describe('KeyboardSettingsScreen — keyboard sections', () => {
  it('groups setup, dictation and typing under their own headings', () => {
    Platform.OS = 'ios';
    render(<KeyboardSettingsScreen />);
    expect(screen.getByText('Setup')).toBeTruthy();
    expect(screen.getByText('Dictation')).toBeTruthy();
    expect(screen.getByText('Typing')).toBeTruthy();
  });
});
