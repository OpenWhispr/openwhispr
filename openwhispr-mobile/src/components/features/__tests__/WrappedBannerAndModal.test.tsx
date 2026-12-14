import React from 'react';
import { Share } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { WrappedBanner } from '../wrapped/WrappedBanner';
import { WrappedModal } from '../wrapped/WrappedModal';

const mockSafeHaptics = jest.fn();
const mockSetStringAsync = jest.fn<Promise<void>, [string]>(async () => undefined);

jest.mock('@/lib/utils', () => ({
  safeHaptics: (...args: unknown[]) => mockSafeHaptics(...args),
}));
jest.mock('expo-clipboard', () => ({
  setStringAsync: (value: string) => mockSetStringAsync(value),
}));
jest.mock('expo-status-bar', () => ({
  StatusBar: () => null,
}));
jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children, ...props }: { children?: React.ReactNode }) => {
    const { View } = require('react-native');
    return <View {...props}>{children}</View>;
  },
}));
jest.mock('react-native-safe-area-context', () => ({
  SafeAreaView: require('react-native').View,
}));
jest.mock('react-native-svg', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: View,
    Circle: View,
    Path: View,
  };
});
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

beforeEach(() => {
  jest.clearAllMocks();
});

test('WrappedBanner triggers open and dismiss with haptics', () => {
  const onOpen = jest.fn();
  const onDismiss = jest.fn();

  render(<WrappedBanner onOpen={onOpen} onDismiss={onDismiss} />);

  expect(screen.getByText('2026 UNWRAPPED')).toBeTruthy();
  expect(screen.getByText('Your 2026 OpenWhispr Unwrapped is ready')).toBeTruthy();

  fireEvent.press(screen.getByTestId('wrapped-banner-cta'));
  expect(onOpen).toHaveBeenCalledTimes(1);

  fireEvent.press(screen.getByTestId('wrapped-banner-dismiss'));
  expect(onDismiss).toHaveBeenCalledTimes(1);
});

test('WrappedModal starts with a straight-faced cover, uses Tap to Reveal, and cycles guesses and twins', async () => {
  const shareSpy = jest
    .spyOn(Share, 'share')
    .mockResolvedValue({ action: Share.sharedAction, activityType: undefined });

  render(<WrappedModal visible onClose={jest.fn()} />);

  // Cover has no spoiler and no 0-bytes pill
  expect(screen.getByText('Your 2026\nUnwrapped.')).toBeTruthy();
  expect(screen.queryByText(/0 BYTES ANALYZED/i)).toBeNull();

  // Advance to Question 01 (Top Word)
  fireEvent.press(screen.getByTestId('wrapped-next-button'));
  expect(screen.getByTestId('wrapped-question-topWord')).toBeTruthy();
  expect(screen.queryByTestId('wrapped-answer-topWord')).toBeNull();

  // Tap to Reveal
  fireEvent.press(screen.getByTestId('wrapped-reveal-button'));
  expect(screen.getByTestId('wrapped-answer-topWord')).toBeTruthy();

  // Wild guess updates word
  fireEvent.press(screen.getByTestId('wrapped-guess-button'));
  expect(screen.getByText('"sourdough"')).toBeTruthy();

  // Jump to Slide 6 (OpenWhispr Twin) via progress bar
  fireEvent.press(screen.getByLabelText('Go to slide 6'));
  fireEvent.press(screen.getByTestId('wrapped-reveal-button'));
  expect(screen.getByText('100% MATCH')).toBeTruthy();
  fireEvent.press(screen.getByTestId('wrapped-twin-reroll'));
  expect(screen.getByText('On mute')).toBeTruthy();

  // Jump to final Share Card and tap Share
  fireEvent.press(screen.getByLabelText('Go to slide 8'));
  await act(async () => {
    fireEvent.press(screen.getByTestId('wrapped-share-button'));
  });
  expect(shareSpy).toHaveBeenCalledTimes(1);
  shareSpy.mockRestore();
});
