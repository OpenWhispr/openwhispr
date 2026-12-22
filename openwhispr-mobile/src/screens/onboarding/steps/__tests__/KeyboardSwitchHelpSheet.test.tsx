import type React from 'react';
import { Linking } from 'react-native';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { KeyboardSwitchHelpSheet } from '../KeyboardSwitchHelpSheet';

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
jest.mock('@/lib/sentry', () => ({ Sentry: { captureException: jest.fn() } }));
jest.mock('react-native-gesture-handler', () => {
  const { View } = require('react-native');
  return {
    GestureHandlerRootView: View,
    GestureDetector: ({ children }: { children: React.ReactNode }) => children,
  };
});
const mockDrag = jest.fn((_visible: boolean, _onClose: () => void) => ({
  dragGesture: {},
  sheetStyle: {},
}));
jest.mock('@/hooks/useSheetDragToDismiss', () => ({
  useSheetDragToDismiss: (visible: boolean, onClose: () => void) => mockDrag(visible, onClose),
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

const renderSheet = (onClose = jest.fn(), onSkip?: () => void) =>
  render(
    <KeyboardSwitchHelpSheet visible onClose={onClose} onDismissed={jest.fn()} onSkip={onSkip} />,
  );

beforeEach(() => jest.restoreAllMocks());

it('lists the fixes for the common ways switching gets stuck', () => {
  renderSheet();
  expect(screen.getByText('Can’t switch to OpenWhispr?')).toBeTruthy();
  expect(screen.getByText(/Turn on OpenWhispr in Settings → Keyboards/)).toBeTruthy();
  expect(screen.getByText(/It’s below the letters, bottom left/)).toBeTruthy();
  expect(screen.getByText(/Turn on Allow Full Access in Settings → Keyboards\./)).toBeTruthy();
  expect(screen.getByText(/Using a hardware keyboard/)).toBeTruthy();
});

it('opens OpenWhispr’s page in iOS Settings', () => {
  const openSettings = jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
  renderSheet();
  fireEvent.press(screen.getByText('Open Settings'));
  expect(openSettings).toHaveBeenCalledTimes(1);
});

it('offers a skip escape hatch when onSkip is provided', () => {
  const onClose = jest.fn();
  const onSkip = jest.fn();
  renderSheet(onClose, onSkip);
  fireEvent.press(screen.getByText('Skip for now'));
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(onSkip).toHaveBeenCalledTimes(1);
});

it('closes', () => {
  const onClose = jest.fn();
  renderSheet(onClose);
  fireEvent.press(screen.getByText('Close'));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('closes when pulled down', () => {
  const onClose = jest.fn();
  renderSheet(onClose);
  mockDrag.mock.calls.at(-1)![1]();
  expect(onClose).toHaveBeenCalledTimes(1);
});
