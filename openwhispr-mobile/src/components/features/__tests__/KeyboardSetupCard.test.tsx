import React from 'react';
import { AppState, Linking, Platform } from 'react-native';
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react-native';

let mockInstalled = false;

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/GradientGlassSurface', () => ({ GradientGlassSurface: () => null }));
jest.mock('@/lib/utils', () => ({
  ...jest.requireActual('@/lib/utils'),
  safeHaptics: jest.fn(),
}));
jest.mock('@/lib/keyboardInstallation', () => ({ isKeyboardInstalled: () => mockInstalled }));

import {
  KeyboardSetupCard,
  hasOpenWhisprKeyboard,
  useKeyboardInstalled,
} from '../KeyboardSetupCard';

let appStateListeners: ((state: string) => void)[] = [];
const originalOS = Platform.OS;

function setOS(os: typeof Platform.OS) {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockInstalled = false;
  appStateListeners = [];
  jest.spyOn(AppState, 'addEventListener').mockImplementation(((
    _event: string,
    handler: (state: string) => void,
  ) => {
    appStateListeners.push(handler);
    return { remove: jest.fn() };
  }) as never);
});

afterEach(() => setOS(originalOS));

describe('KeyboardSetupCard', () => {
  it('lists the steps on OpenWhispr’s Settings page, which the button opens', () => {
    const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue();
    render(<KeyboardSetupCard />);

    expect(screen.getByText('Tap Keyboards')).toBeTruthy();
    expect(screen.getByText('Enable OpenWhispr')).toBeTruthy();
    expect(screen.getByText('Allow Full Access')).toBeTruthy();
    expect(screen.queryByText(/Add New Keyboard/)).toBeNull();

    fireEvent.press(screen.getByTestId('keyboard-setup-button'));
    expect(openSettings).toHaveBeenCalledTimes(1);
  });

  it('says dictation happens in the keyboard', () => {
    render(<KeyboardSetupCard />);
    expect(screen.getByText(/^Dictation happens in the OpenWhispr keyboard\./)).toBeTruthy();
  });
});

describe('useKeyboardInstalled', () => {
  it('reads the keyboard again when the app comes back to the front on iOS', () => {
    setOS('ios');
    const { result } = renderHook(() => useKeyboardInstalled());
    expect(hasOpenWhisprKeyboard()).toBe(true);
    expect(result.current).toBe(false);

    mockInstalled = true;
    act(() => appStateListeners.forEach((listener) => listener('active')));
    expect(result.current).toBe(true);
  });

  it('has nothing to set up where there is no OpenWhispr keyboard', () => {
    setOS('android');
    const { result } = renderHook(() => useKeyboardInstalled());
    expect(hasOpenWhisprKeyboard()).toBe(false);
    expect(result.current).toBe(true);
  });
});
