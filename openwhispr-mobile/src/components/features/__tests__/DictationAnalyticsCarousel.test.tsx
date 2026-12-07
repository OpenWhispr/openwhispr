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
jest.mock('@/config/colors', () => ({ BRAND: '#007AFF' }));

function makeTranscript(overrides: Partial<Transcript> = {}): Transcript {
  const now = Date.now();
  return {
    id: Math.random().toString(36).slice(2),
    text: 'one two three four',
    createdAt: now,
    updatedAt: now,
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
    const now = Date.now();
    const yesterday = now - 24 * 60 * 60 * 1000;
    render(
      <DictationAnalyticsCarousel
        transcripts={[
          makeTranscript({ text: 'alpha beta gamma', createdAt: now }),
          makeTranscript({ text: 'delta epsilon', createdAt: yesterday }),
          makeTranscript({ text: 'ignored file upload words', requestContext: 'file' }),
          makeTranscript({ text: 'ignored failure', status: 'failed' }),
        ]}
      />,
    );

    expect(screen.queryByTestId('dictation-analytics-empty')).toBeNull();
    expect(screen.getByTestId('analytics-words-value')).toHaveTextContent('5');
    expect(screen.getByText('+3 today · last 7 days')).toBeTruthy();
    expect(screen.getByTestId('analytics-streak-value')).toHaveTextContent('2 days');
    expect(screen.getByText('Best: 2 days')).toBeTruthy();
    expect(screen.getByTestId('analytics-dictations-value')).toHaveTextContent('2');
    expect(screen.getByText('3 words avg')).toBeTruthy();
    expect(screen.getByTestId('analytics-dictations-today')).toHaveTextContent('1 today');
  });

  it('updates the selected pagination dot when tapped or scrolled', () => {
    render(<DictationAnalyticsCarousel transcripts={[makeTranscript()]} />);

    expect(screen.getByTestId('analytics-dot-0').props.accessibilityState).toEqual({
      selected: true,
    });
    expect(screen.getByTestId('analytics-dot-1').props.accessibilityState).toEqual({
      selected: false,
    });

    fireEvent(screen.getByTestId('dictation-analytics-carousel'), 'layout', {
      nativeEvent: { layout: { width: 390 } },
    });

    fireEvent.press(screen.getByTestId('analytics-dot-2'));
    expect(mockSafeHaptics).toHaveBeenCalledWith('light');
    expect(screen.getByTestId('analytics-dot-2').props.accessibilityState).toEqual({
      selected: true,
    });

    // Swipe back to slide 1 (cardWidth = 390 - 32 = 358, snapInterval = 370)
    fireEvent.scroll(screen.getByTestId('dictation-analytics-scroll'), {
      nativeEvent: { contentOffset: { x: 370, y: 0 } },
    });
    expect(screen.getByTestId('analytics-dot-1').props.accessibilityState).toEqual({
      selected: true,
    });
  });
});
