import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

const mockRouterPush = jest.fn();
let mockModel: string | null = null;

jest.mock('expo-router', () => ({
  router: { push: (...args: unknown[]) => mockRouterPush(...args) },
  useFocusEffect: () => {},
}));
jest.mock('@/lib/keyboardTranslationSync', () => ({
  keyboardCanTranslate: () => true,
  reconcileKeyboardTranslationFromAppGroup: async () => {},
}));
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
    getDeviceModelIdentifier: () => mockModel,
  },
}));
jest.mock('../../../modules/live-activity/src', () => ({
  LiveActivity: { isDictationModeEnabled: () => false, setDictationMode: jest.fn() },
}));

import KeyboardSettingsScreen from '../KeyboardSettingsScreen';

beforeEach(() => {
  jest.clearAllMocks();
  mockModel = null;
});

describe('KeyboardSettingsScreen — Action Button', () => {
  it('offers the Action Button setup on an iPhone that has one', () => {
    mockModel = 'iPhone16,1';
    render(<KeyboardSettingsScreen />);
    fireEvent.press(screen.getByText('Action Button'));
    expect(mockRouterPush).toHaveBeenCalledWith('/(account)/action-button');
  });

  it('hides it on an iPhone without one', () => {
    mockModel = 'iPhone15,4';
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByText('Action Button')).toBeNull();
  });

  it('hides it when the model cannot be read', () => {
    render(<KeyboardSettingsScreen />);
    expect(screen.queryByText('Action Button')).toBeNull();
  });
});
