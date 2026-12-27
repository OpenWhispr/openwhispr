import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

const mockConnect = jest.fn();
jest.mock('@/hooks/useGoogleCalendarConnect', () => ({
  useGoogleCalendarConnect: () => ({ connect: mockConnect, isConnecting: false }),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/GoogleMark', () => ({ GoogleMark: () => null }));
jest.mock('@/components/ui/GlassIconButton', () => ({
  GlassIconButton: ({
    onPress,
    accessibilityLabel,
  }: {
    onPress: () => void;
    accessibilityLabel: string;
  }) => {
    const { Pressable } = require('react-native');
    return <Pressable onPress={onPress} accessibilityLabel={accessibilityLabel} />;
  },
}));
jest.mock('@/components/ui/horizontalSafeArea', () => ({ useReadableInset: () => 0 }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

import { GoogleCalendarConnectSheet } from '../GoogleCalendarConnectSheet';

beforeEach(() => mockConnect.mockReset());

it('runs the shared Google sign-in and closes once connected', async () => {
  mockConnect.mockResolvedValue(true);
  const onClose = jest.fn();
  render(<GoogleCalendarConnectSheet visible onClose={onClose} />);
  await act(async () => {
    fireEvent.press(screen.getByTestId('google-calendar-continue'));
  });
  expect(mockConnect).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('stays open when sign-in does not finish', async () => {
  mockConnect.mockResolvedValue(false);
  const onClose = jest.fn();
  render(<GoogleCalendarConnectSheet visible onClose={onClose} />);
  await act(async () => {
    fireEvent.press(screen.getByTestId('google-calendar-continue'));
  });
  expect(onClose).not.toHaveBeenCalled();
});

it('says the calendar is only read', () => {
  render(<GoogleCalendarConnectSheet visible onClose={jest.fn()} />);
  expect(screen.getByText('Read-only. We never change your calendar.')).toBeTruthy();
});
