import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import { DictationAnalyticsCarousel } from '../DictationAnalyticsCarousel';
import type { Transcript } from '@/types';

const mockSafeHaptics = jest.fn();
jest.mock('@/lib/utils', () => ({
  safeHaptics: (...args: unknown[]) => mockSafeHaptics(...args),
}));
jest.mock('expo-linear-gradient', () => ({
  LinearGradient: ({ children, ...props }: { children?: React.ReactNode }) => {
    const { View } = require('react-native');
    return <View {...props}>{children}</View>;
  },
}));
jest.mock('react-native-svg', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: View,
    Circle: View,
    Defs: View,
    LinearGradient: View,
    Path: View,
    Stop: View,
  };
});
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/config/colors', () => ({
  BRAND: '#007AFF',
  CHAT_COLORS: { successForeground: '#1E7A3D' },
}));

function localDay(daysAgo: number, hour = 10): number {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, 0, 0).getTime();
}

function makeTranscript(overrides: Partial<Transcript> = {}): Transcript {
  const createdAt = localDay(0);
  return {
    id: Math.random().toString(36).slice(2),
    text: 'one two three four',
    createdAt,
    updatedAt: createdAt,
    provider: 'cloud',
    requestContext: 'keyboard',
    status: 'completed',
    ...overrides,
  };
}

describe('DictationAnalyticsCarousel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('shows the first-dictation encouragement card when there are no completed dictations yet', () => {
    render(<DictationAnalyticsCarousel transcripts={[]} />);

    expect(screen.getByTestId('dictation-analytics-empty')).toBeTruthy();
    expect(screen.queryByTestId('dictation-analytics-carousel')).toBeNull();
    expect(screen.getByText('Say your first words')).toBeTruthy();
    expect(
      screen.getByText(
        'Use the OpenWhispr keyboard in any app — your words and streak appear here.',
      ),
    ).toBeTruthy();
  });

  it('adapts empty-card copy when dictating in-app', () => {
    render(<DictationAnalyticsCarousel transcripts={[]} dictatesInApp />);

    expect(
      screen.getByText('Tap the mic above to dictate — your words and streak appear here.'),
    ).toBeTruthy();
  });

  it('hides the empty card when hideEmptyState is true, but still shows stats once unlocked', () => {
    const view = render(<DictationAnalyticsCarousel transcripts={[]} hideEmptyState />);
    expect(screen.queryByTestId('dictation-analytics-empty')).toBeNull();
    expect(screen.queryByTestId('dictation-analytics-carousel')).toBeNull();

    view.rerender(<DictationAnalyticsCarousel transcripts={[makeTranscript()]} hideEmptyState />);
    expect(screen.getByTestId('dictation-analytics-carousel')).toBeTruthy();
  });

  it('renders computed words, streak, and dictation counts while ignoring uploads and failures', () => {
    render(
      <DictationAnalyticsCarousel
        transcripts={[
          makeTranscript({ text: 'alpha beta gamma', createdAt: localDay(0) }),
          makeTranscript({ text: 'delta epsilon', createdAt: localDay(1) }),
          makeTranscript({ text: 'ignored file upload words', requestContext: 'file' }),
          makeTranscript({ text: 'ignored failure', status: 'failed' }),
        ]}
      />,
    );

    expect(screen.queryByTestId('dictation-analytics-empty')).toBeNull();
    expect(screen.getByText('Total Words Dictated')).toBeTruthy();
    expect(screen.getByTestId('analytics-words-value')).toHaveTextContent('5');
    expect(screen.getByText('5 in the last 7 days')).toBeTruthy();
    expect(screen.getByTestId('analytics-streak-value')).toHaveTextContent('2 days');
    expect(screen.getByText('Best: 2 days')).toBeTruthy();
    expect(screen.getByText('Total dictations')).toBeTruthy();
    expect(screen.getByTestId('analytics-dictations-value')).toHaveTextContent('2');
    expect(screen.getByText('On average you speak 3 words per dictation')).toBeTruthy();
    expect(screen.getByTestId('analytics-dictations-today')).toHaveTextContent('1 today');

    expect(screen.getByTestId('analytics-slide-words').props.accessibilityLabel).toBe(
      'Total Words Dictated: 5 total, 5 in the last 7 days. Slide 1 of 3.',
    );
    expect(screen.getByTestId('analytics-slide-streak').props.accessibilityLabel).toBe(
      'Dictation Streak: 2 days current, best 2 days. Slide 2 of 3.',
    );
    expect(screen.getByTestId('analytics-slide-dictations').props.accessibilityLabel).toBe(
      'Total dictations: 2 total, on average you speak 3 words per dictation, 1 today so far. Slide 3 of 3.',
    );
  });

  it('uses singular grammar for 1 day and 1 word per dictation, and preserves Best streak when current streak is 0', () => {
    const view = render(
      <DictationAnalyticsCarousel
        transcripts={[makeTranscript({ text: 'Hello', createdAt: localDay(0) })]}
      />,
    );

    expect(screen.getByTestId('analytics-streak-value')).toHaveTextContent('1 day');
    expect(screen.getByText('Best: 1 day')).toBeTruthy();
    expect(screen.getByText('On average you speak 1 word per dictation')).toBeTruthy();

    view.rerender(
      <DictationAnalyticsCarousel
        transcripts={[
          makeTranscript({ text: 'hello', createdAt: localDay(5) }),
          makeTranscript({ text: 'world', createdAt: localDay(4) }),
        ]}
      />,
    );
    expect(screen.getByTestId('analytics-streak-value')).toHaveTextContent('0 days');
    expect(screen.getByText('Best: 2 days')).toBeTruthy();
  });

  it('updates the selected pagination dot on tap/scroll without mid-flight flicker and ignores active dot taps', () => {
    render(<DictationAnalyticsCarousel transcripts={[makeTranscript()]} />);

    expect(screen.getByTestId('analytics-dot-0').props.accessibilityState).toEqual({
      selected: true,
    });

    fireEvent(screen.getByTestId('dictation-analytics-carousel'), 'layout', {
      nativeEvent: { layout: { width: 390 } },
    });

    // Tapping the already-active dot is a no-op.
    fireEvent.press(screen.getByTestId('analytics-dot-0'));
    expect(mockSafeHaptics).not.toHaveBeenCalled();

    // Tapping dot 2 selects it; mid-flight scroll frames do not flicker dot back to 0.
    fireEvent.press(screen.getByTestId('analytics-dot-2'));
    expect(mockSafeHaptics).toHaveBeenCalledWith('light');
    expect(screen.getByTestId('analytics-dot-2').props.accessibilityState).toEqual({
      selected: true,
    });

    // cardWidth = 390 - 32 = 358, snapInterval = 358 + 16 = 374
    fireEvent.scroll(screen.getByTestId('dictation-analytics-scroll'), {
      nativeEvent: { contentOffset: { x: 20, y: 0 } },
    });
    expect(screen.getByTestId('analytics-dot-2').props.accessibilityState).toEqual({
      selected: true,
    });

    // Reaching target unlocks subsequent manual swipes.
    fireEvent.scroll(screen.getByTestId('dictation-analytics-scroll'), {
      nativeEvent: { contentOffset: { x: 748, y: 0 } },
    });
    fireEvent.scroll(screen.getByTestId('dictation-analytics-scroll'), {
      nativeEvent: { contentOffset: { x: 374, y: 0 } },
    });
    expect(screen.getByTestId('analytics-dot-1').props.accessibilityState).toEqual({
      selected: true,
    });
  });

  it('resets activeIndex to 0 when transcripts are cleared and later repopulated', () => {
    const view = render(<DictationAnalyticsCarousel transcripts={[makeTranscript()]} />);

    fireEvent(screen.getByTestId('dictation-analytics-carousel'), 'layout', {
      nativeEvent: { layout: { width: 390 } },
    });
    fireEvent.press(screen.getByTestId('analytics-dot-2'));
    expect(screen.getByTestId('analytics-dot-2').props.accessibilityState).toEqual({
      selected: true,
    });

    view.rerender(<DictationAnalyticsCarousel transcripts={[]} />);
    expect(screen.getByTestId('dictation-analytics-empty')).toBeTruthy();

    view.rerender(<DictationAnalyticsCarousel transcripts={[makeTranscript()]} />);
    expect(screen.getByTestId('analytics-dot-0').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(screen.getByTestId('analytics-dot-2').props.accessibilityState).toEqual({
      selected: false,
    });
  });
});
