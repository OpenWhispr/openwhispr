import React from 'react';
import { Platform, Share } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { WrappedBanner } from '../wrapped/WrappedBanner';
import { WrappedModal } from '../wrapped/WrappedModal';
import { isWrapped2026Active, WRAPPED_SHARE_MESSAGE } from '../wrapped/wrappedSlides';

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
jest.mock('react-native-safe-area-context', () => {
  const { View } = require('react-native');
  return {
    SafeAreaProvider: View,
    SafeAreaView: View,
  };
});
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
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

test('isWrapped2026Active gates banner to Dec 2026 through Jan 2027', () => {
  expect(isWrapped2026Active(new Date(2026, 10, 30))).toBe(false);
  expect(isWrapped2026Active(new Date(2026, 11, 1))).toBe(true);
  expect(isWrapped2026Active(new Date(2027, 0, 31))).toBe(true);
  expect(isWrapped2026Active(new Date(2027, 1, 1))).toBe(false);
});

test('WrappedBanner triggers open when tapping anywhere on the banner and dismiss separately', () => {
  const onOpen = jest.fn();
  const onDismiss = jest.fn();

  render(<WrappedBanner onOpen={onOpen} onDismiss={onDismiss} />);

  expect(screen.getByText('2026 WRAPPED')).toBeTruthy();
  expect(screen.getByText('Your 2026 OpenWhispr Wrapped is ready')).toBeTruthy();

  // Tapping anywhere on the banner (e.g., the title area) opens Wrapped
  fireEvent.press(screen.getByText('Your 2026 OpenWhispr Wrapped is ready'));
  expect(onOpen).toHaveBeenCalledTimes(1);
  expect(mockSafeHaptics).toHaveBeenCalledWith('selection');

  // Tapping the banner CTA testID also opens Wrapped
  fireEvent.press(screen.getByTestId('wrapped-banner-cta'));
  expect(onOpen).toHaveBeenCalledTimes(2);

  // Dismiss button has explicit top-right positioning and does not trigger onOpen
  const dismissBtn = screen.getByTestId('wrapped-banner-dismiss');
  expect(typeof dismissBtn.props.style).not.toBe('function');
  fireEvent.press(dismissBtn);
  expect(onDismiss).toHaveBeenCalledTimes(1);
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(mockSafeHaptics).toHaveBeenCalledWith('light');
});

test('WrappedModal covers Tap to Reveal, guesses, decrypt, twins, plotTwist, share, copy, back, and replay', async () => {
  const shareSpy = jest
    .spyOn(Share, 'share')
    .mockResolvedValue({ action: Share.sharedAction, activityType: undefined });
  const onClose = jest.fn();

  render(<WrappedModal visible onClose={onClose} />);

  // Cover has no spoiler and uses Wrapped naming
  expect(screen.getByText('Your 2026\nWrapped.')).toBeTruthy();
  expect(screen.getByText('OpenWhispr Wrapped')).toBeTruthy();
  expect(screen.queryByText(/0 BYTES ANALYZED/i)).toBeNull();

  // Advance from Cover by tapping anywhere on the stage
  fireEvent.press(screen.getByTestId('wrapped-stage-tap'));
  expect(screen.getByTestId('wrapped-question-topWord')).toBeTruthy();
  expect(screen.queryByTestId('wrapped-answer-topWord')).toBeNull();

  // Tapping active progress segment does not silently reveal
  fireEvent.press(screen.getByLabelText('Go to slide 2'));
  expect(screen.queryByTestId('wrapped-answer-topWord')).toBeNull();

  // Tap to Reveal + roulette ticks/slam + wild guess
  fireEvent.press(screen.getByTestId('wrapped-reveal-button'));
  expect(screen.getByTestId('wrapped-answer-topWord')).toBeTruthy();
  expect(mockSafeHaptics).toHaveBeenCalledWith('medium');
  act(() => {
    jest.advanceTimersByTime(1150);
  });
  expect(screen.getByText('?????')).toBeTruthy();
  expect(mockSafeHaptics).toHaveBeenCalledWith('heavy');
  fireEvent.press(screen.getByTestId('wrapped-guess-button'));
  expect(screen.getByText('"sourdough"')).toBeTruthy();

  // Tapping anywhere on a revealed slide advances to the next slide
  fireEvent.press(screen.getByTestId('wrapped-stage-tap'));
  expect(screen.getByTestId('wrapped-question-peakHour')).toBeTruthy();

  // Jump to Slide 5 (Meeting Topic) and test Decrypt counter
  fireEvent.press(screen.getByLabelText('Go to slide 5'));
  fireEvent.press(screen.getByTestId('wrapped-reveal-button'));
  fireEvent.press(screen.getByTestId('wrapped-decrypt-button'));
  expect(screen.getByText('ACCESS DENIED · YOUR EYES ONLY (1x)')).toBeTruthy();
  expect(mockSafeHaptics).toHaveBeenCalledWith('error');
  fireEvent.press(screen.getByTestId('wrapped-decrypt-button'));
  expect(screen.getByText('ACCESS DENIED · YOUR EYES ONLY (2x)')).toBeTruthy();

  // Jump to Slide 6 (OpenWhispr Twin) and cycle twins
  fireEvent.press(screen.getByLabelText('Go to slide 6'));
  fireEvent.press(screen.getByTestId('wrapped-reveal-button'));
  expect(screen.getByText('100% MATCH')).toBeTruthy();
  mockSafeHaptics.mockClear();
  act(() => {
    jest.advanceTimersByTime(300);
  });
  expect(mockSafeHaptics).toHaveBeenCalledWith('success');
  fireEvent.press(screen.getByTestId('wrapped-twin-reroll'));
  expect(screen.getByText('On mute')).toBeTruthy();

  // Jump to Slide 7 (Plot Twist): no Zero-retention architecture pill
  fireEvent.press(screen.getByLabelText('Go to slide 7'));
  fireEvent.press(screen.getByTestId('wrapped-reveal-button'));
  act(() => {
    jest.advanceTimersByTime(600);
  });
  expect(screen.getByText('0 KB')).toBeTruthy();
  expect(screen.queryByText(/Zero-retention architecture/i)).toBeNull();

  // Jump to final Share Card and test Copy + Share
  fireEvent.press(screen.getByLabelText('Go to slide 8'));
  await act(async () => {
    fireEvent.press(screen.getByTestId('wrapped-copy-button'));
  });
  expect(mockSetStringAsync).toHaveBeenCalledWith(WRAPPED_SHARE_MESSAGE);
  expect(screen.getByText('Copied to clipboard')).toBeTruthy();

  await act(async () => {
    fireEvent.press(screen.getByTestId('wrapped-share-button'));
  });
  expect(shareSpy).toHaveBeenCalledWith({ message: WRAPPED_SHARE_MESSAGE });
  if (Platform.OS === 'ios') {
    expect(screen.getByText('Shared!')).toBeTruthy();
  }

  // Copy error path shows feedback with error haptic
  mockSafeHaptics.mockClear();
  mockSetStringAsync.mockRejectedValueOnce(new Error('Clipboard unavailable'));
  await act(async () => {
    fireEvent.press(screen.getByTestId('wrapped-copy-button'));
  });
  expect(screen.getByText('Could not share')).toBeTruthy();
  expect(mockSafeHaptics).toHaveBeenCalledWith('error');

  // Back goes to slide 7, Replay returns to Cover, Close calls onClose
  fireEvent.press(screen.getByTestId('wrapped-back-button'));
  expect(screen.getByTestId('wrapped-question-plotTwist')).toBeTruthy();
  fireEvent.press(screen.getByLabelText('Go to slide 8'));
  fireEvent.press(screen.getByTestId('wrapped-replay-button'));
  expect(screen.getByText('Your 2026\nWrapped.')).toBeTruthy();

  fireEvent.press(screen.getByTestId('wrapped-modal-close'));
  expect(onClose).toHaveBeenCalledTimes(1);

  shareSpy.mockRestore();
});
