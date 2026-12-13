import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/GradientGlassSurface', () => ({ GradientGlassSurface: () => null }));
jest.mock('@/lib/utils', () => ({
  ...jest.requireActual('@/lib/utils'),
  safeHaptics: jest.fn(),
}));

import { safeHaptics } from '@/lib/utils';
import { CalendarConnectCard } from '../CalendarConnectCard';

beforeEach(() => {
  jest.clearAllMocks();
});

describe('CalendarConnectCard', () => {
  it('renders a non-dismissible single-button action row with today’s tile', () => {
    const onConnect = jest.fn();
    render(<CalendarConnectCard now={new Date(2026, 11, 7)} onConnect={onConnect} />);

    expect(screen.getByText('Connect calendar')).toBeTruthy();
    expect(screen.getByText('See upcoming meetings')).toBeTruthy();
    expect(screen.getByText('Connect', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.getByText('7', { includeHiddenElements: true })).toBeTruthy();
    expect(screen.queryByTestId('calendar-connect-dismiss')).toBeNull();

    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].props.accessibilityLabel).toBe('Connect calendar');
    expect(buttons[0].props.accessibilityHint).toBe('See upcoming meetings');

    fireEvent.press(screen.getByTestId('calendar-connect-card'));
    expect(onConnect).toHaveBeenCalledTimes(1);
    expect(safeHaptics).toHaveBeenCalledWith('selection');
  });
});
