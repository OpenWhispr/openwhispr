import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

const mockRouterPush = jest.fn();

jest.mock('expo-router', () => ({
  router: { push: (...args: unknown[]) => mockRouterPush(...args) },
  useFocusEffect: () => {},
}));
jest.mock('@/lib/keyboardTranslationSync', () => ({
  keyboardCanTranslate: () => true,
  reconcileKeyboardTranslationFromAppGroup: async () => {},
}));
// nativewind's cssInterop breaks jest's transform; same stub the banner suite uses.
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) => selector({ config: null }),
}));
jest.mock('@/hooks/useConfigToggle', () => ({ useConfigToggle: () => jest.fn() }));
jest.mock('@react-native-menu/menu', () =>
  require('../../components/notes/__tests__/menuViewMock'),
);
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    setItem: jest.fn(),
    removeItem: jest.fn(),
    getDeviceModelIdentifier: () => null,
  },
}));
jest.mock('../../../modules/live-activity/src', () => ({
  LiveActivity: { isDictationModeEnabled: () => false, setDictationMode: jest.fn() },
}));

import KeyboardSettingsScreen from '../KeyboardSettingsScreen';

beforeEach(() => {
  jest.clearAllMocks();
});

// The banner is inferential and dismissible, so it cannot be the only door to
// recovery: a mid-version revoke, or one dismissal, leaves the keyboard panel
// telling users to open an app that then shows them nothing.
describe('KeyboardSettingsScreen — Full Access entry point', () => {
  it('offers a permanent Full Access row in the Keyboard section', () => {
    render(<KeyboardSettingsScreen />);
    expect(screen.getByText('Full Access')).toBeTruthy();
  });

  it('opens the recovery screen rather than jumping straight to iOS Settings', () => {
    // Linking.openSettings() only reaches Settings > OpenWhispr; Full Access is
    // two levels deeper, so the row must go through the screen that teaches the
    // taps and plays the PiP tutorial over Settings.
    render(<KeyboardSettingsScreen />);
    fireEvent.press(screen.getByText('Full Access'));
    expect(mockRouterPush).toHaveBeenCalledWith('/keyboard-full-access');
  });
});
