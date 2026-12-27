import React from 'react';
import { PanResponder, Platform, Share, StyleSheet } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { WrappedBanner } from '../wrapped/WrappedBanner';
import { WrappedModal } from '../wrapped/WrappedModal';
import {
  formatWrappedShareMessage,
  isWrapped2026Active,
  WRAPPED_SHARE_MESSAGE,
} from '../wrapped/wrappedSlides';

const mockSafeHaptics = jest.fn();
const mockSetStringAsync = jest.fn<Promise<void>, [string]>(async () => undefined);
const mockFetchReferralStats = jest.fn();
let mockAuthState: {
  user: { id: string; isAnonymous?: boolean } | null;
  sessionCookie: string | null;
} = {
  user: { id: 'user-1', isAnonymous: false },
  sessionCookie: 'session=abc',
};

jest.mock('@/lib/utils', () => ({
  safeHaptics: (...args: unknown[]) => mockSafeHaptics(...args),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: typeof mockAuthState) => unknown) => selector(mockAuthState),
}));
jest.mock('@/lib/accountAccess', () => ({
  requiresRealAccount: (user: { isAnonymous?: boolean } | null) =>
    !user || Boolean(user.isAnonymous),
}));
jest.mock('@/lib/referralApi', () => ({
  fetchReferralStats: (...args: unknown[]) => mockFetchReferralStats(...args),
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
  mockAuthState = {
    user: { id: 'user-1', isAnonymous: false },
    sessionCookie: 'session=abc',
  };
  mockFetchReferralStats.mockResolvedValue({
    referralCode: 'CHAD2026',
    referralLink: 'https://openwhispr.com/?ref=CHAD2026',
  });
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

test('formatWrappedShareMessage fixes copy and appends referral link when available', () => {
  expect(WRAPPED_SHARE_MESSAGE).not.toContain('[no idea]');
  expect(WRAPPED_SHARE_MESSAGE).toContain('top word: no idea');
  expect(formatWrappedShareMessage()).toBe(WRAPPED_SHARE_MESSAGE);
  expect(formatWrappedShareMessage('   ')).toBe(WRAPPED_SHARE_MESSAGE);
  expect(formatWrappedShareMessage('https://openwhispr.com/?ref=CHAD2026')).toBe(
    `${WRAPPED_SHARE_MESSAGE}\n\nTry OpenWhispr: https://openwhispr.com/?ref=CHAD2026`,
  );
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

  // Tapping the banner CTA testID also opens Wrapped and exposes full accessible copy
  const bannerCta = screen.getByTestId('wrapped-banner-cta');
  expect(bannerCta.props.accessibilityLabel).toContain('Your 2026 OpenWhispr Wrapped is ready');
  fireEvent.press(bannerCta);
  expect(onOpen).toHaveBeenCalledTimes(2);

  // Dismiss button has explicit top-right positioning and does not trigger onOpen
  const dismissBtn = screen.getByTestId('wrapped-banner-dismiss');
  expect(typeof dismissBtn.props.style).not.toBe('function');
  expect(StyleSheet.flatten(dismissBtn.props.style)).toMatchObject({
    position: 'absolute',
    top: 10,
    right: 10,
  });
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

  // Stage tap wrapper must not trap screen readers from nested controls
  const coverStageTap = screen.getByTestId('wrapped-stage-tap');
  expect(coverStageTap.props.accessible).toBe(false);
  expect(coverStageTap.props.focusable).toBe(false);

  // Next / Unwrap button has plain accent style and advances from Cover
  const unwrapBtn = screen.getByTestId('wrapped-next-button');
  expect(typeof unwrapBtn.props.style).not.toBe('function');
  expect(StyleSheet.flatten(unwrapBtn.props.style)).toMatchObject({
    backgroundColor: '#D8FF4E',
    flexDirection: 'row',
  });
  fireEvent.press(unwrapBtn);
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

  // Jump to Slide 5 (Meeting Topic) and test Decrypt counter + pill styling
  fireEvent.press(screen.getByLabelText('Go to slide 5'));
  fireEvent.press(screen.getByTestId('wrapped-reveal-button'));
  const decryptBtn = screen.getByTestId('wrapped-decrypt-button');
  expect(typeof decryptBtn.props.style).not.toBe('function');
  expect(StyleSheet.flatten(decryptBtn.props.style)).toMatchObject({
    backgroundColor: '#FFF4B8',
    flexDirection: 'row',
  });
  fireEvent.press(decryptBtn);
  expect(screen.getByText('ACCESS DENIED · YOUR EYES ONLY (1x)')).toBeTruthy();
  expect(mockSafeHaptics).toHaveBeenCalledWith('error');
  fireEvent.press(decryptBtn);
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

  // Jump to final Share Card and verify Share/Copy styles + disabled stage tap
  fireEvent.press(screen.getByLabelText('Go to slide 8'));
  const summaryStageTap = screen.getByTestId('wrapped-stage-tap');
  expect(summaryStageTap.props.accessibilityState?.disabled).toBe(true);
  expect(summaryStageTap.props.accessible).toBe(false);
  mockSafeHaptics.mockClear();
  fireEvent.press(summaryStageTap);
  expect(mockSafeHaptics).not.toHaveBeenCalled();
  expect(screen.getByText('Nothing to see\nhere. Literally.')).toBeTruthy();

  const shareBtn = screen.getByTestId('wrapped-share-button');
  const copyBtn = screen.getByTestId('wrapped-copy-button');
  expect(typeof shareBtn.props.style).not.toBe('function');
  expect(typeof copyBtn.props.style).not.toBe('function');
  expect(StyleSheet.flatten(shareBtn.props.style)).toMatchObject({
    backgroundColor: '#D8FF4E',
    flexDirection: 'row',
  });
  expect(StyleSheet.flatten(copyBtn.props.style)).toMatchObject({
    flexDirection: 'row',
  });

  const expectedShareMessage = formatWrappedShareMessage('https://openwhispr.com/?ref=CHAD2026');
  await act(async () => {
    fireEvent.press(copyBtn);
  });
  expect(mockFetchReferralStats).toHaveBeenCalledWith('session=abc');
  expect(mockSetStringAsync).toHaveBeenCalledWith(expectedShareMessage);
  expect(screen.getByText('Copied to clipboard')).toBeTruthy();

  await act(async () => {
    fireEvent.press(shareBtn);
  });
  expect(shareSpy).toHaveBeenCalledWith({ message: expectedShareMessage });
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

test('WrappedModal supports swipe navigation, adaptive scroll overflow, and reopen reset', async () => {
  let capturedConfig: Parameters<typeof PanResponder.create>[0] | null = null;
  const origCreate = PanResponder.create.bind(PanResponder);
  const panSpy = jest.spyOn(PanResponder, 'create').mockImplementation((config) => {
    capturedConfig = config;
    return origCreate(config);
  });

  const onClose = jest.fn();
  const { rerender } = render(<WrappedModal visible onClose={onClose} />);
  await act(async () => {
    await Promise.resolve();
  });
  expect(capturedConfig).not.toBeNull();

  // Swipe up advances Cover -> Question 01
  act(() => {
    capturedConfig?.onPanResponderRelease?.(
      {} as never,
      { dx: 0, dy: -45, vx: 0, vy: -0.5 } as never,
    );
  });
  expect(screen.getByTestId('wrapped-question-topWord')).toBeTruthy();

  // Swipe up again reveals Question 01
  act(() => {
    capturedConfig?.onPanResponderRelease?.(
      {} as never,
      { dx: 0, dy: -20, vx: 0, vy: -0.6 } as never,
    );
  });
  expect(screen.getByTestId('wrapped-answer-topWord')).toBeTruthy();

  // ScrollView starts disabled when content fits, enables when overflowing
  const scrollView = screen.getByTestId('wrapped-stage-scroll');
  expect(scrollView.props.scrollEnabled).toBe(false);
  fireEvent(scrollView.parent!, 'layout', { nativeEvent: { layout: { height: 400 } } });
  fireEvent(scrollView, 'contentSizeChange', 360, 520);
  expect(screen.getByTestId('wrapped-stage-scroll').props.scrollEnabled).toBe(true);

  // Horizontal swipe right still goes back even when overflowing
  act(() => {
    capturedConfig?.onPanResponderRelease?.(
      {} as never,
      { dx: 45, dy: 0, vx: 0.5, vy: 0 } as never,
    );
  });
  expect(screen.getByText('Your 2026\nWrapped.')).toBeTruthy();
  expect(screen.getByTestId('wrapped-stage-scroll').props.scrollEnabled).toBe(false);

  // Closing and reopening resets slide and overflow state
  fireEvent.press(screen.getByTestId('wrapped-stage-tap'));
  expect(screen.getByTestId('wrapped-question-topWord')).toBeTruthy();
  rerender(<WrappedModal visible={false} onClose={onClose} />);
  rerender(<WrappedModal visible onClose={onClose} />);
  expect(screen.getByText('Your 2026\nWrapped.')).toBeTruthy();
  expect(screen.getByTestId('wrapped-stage-scroll').props.scrollEnabled).toBe(false);

  panSpy.mockRestore();
});

test('WrappedModal omits referral link for guest users and never fetches referral stats', async () => {
  mockAuthState = { user: null, sessionCookie: null };
  render(<WrappedModal visible onClose={jest.fn()} />);

  fireEvent.press(screen.getByLabelText('Go to slide 8'));
  await act(async () => {
    fireEvent.press(screen.getByTestId('wrapped-copy-button'));
  });
  expect(mockFetchReferralStats).not.toHaveBeenCalled();
  expect(mockSetStringAsync).toHaveBeenCalledWith(WRAPPED_SHARE_MESSAGE);
});
