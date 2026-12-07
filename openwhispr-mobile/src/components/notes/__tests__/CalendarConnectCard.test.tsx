import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/GradientGlassSurface', () => ({ GradientGlassSurface: () => null }));
jest.mock('@/lib/utils', () => ({
  ...jest.requireActual('@/lib/utils'),
  safeHaptics: jest.fn(),
}));

import { CalendarConnectCard } from '../CalendarConnectCard';

describe('CalendarConnectCard', () => {
  it('renders a non-dismissible action row and connects from either the button or row', () => {
    const onConnect = jest.fn();
    render(<CalendarConnectCard onConnect={onConnect} />);

    expect(screen.getByText('Connect calendar')).toBeTruthy();
    expect(screen.getByText('See upcoming meetings')).toBeTruthy();
    expect(screen.getByText('Connect')).toBeTruthy();
    expect(screen.queryByTestId('calendar-connect-dismiss')).toBeNull();

    fireEvent.press(screen.getByTestId('calendar-connect-button'));
    expect(onConnect).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByTestId('calendar-connect-card'));
    expect(onConnect).toHaveBeenCalledTimes(2);
  });
});
