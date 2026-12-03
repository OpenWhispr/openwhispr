import React from 'react';
import { AppState, Linking } from 'react-native';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

const mockGetStatus = jest.fn();
const mockRequest = jest.fn();
const mockSetDictationMode = jest.fn();

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/lib/notifications', () => ({
  getNotificationStatus: () => mockGetStatus(),
  requestNotifications: () => mockRequest(),
}));
jest.mock('../../../modules/live-activity/src', () => ({
  LiveActivity: {
    isDictationModeEnabled: () => false,
    setDictationMode: (enabled: boolean) => mockSetDictationMode(enabled),
  },
}));

import { ActionButtonScreen } from '../ActionButtonScreen';

beforeEach(() => {
  jest.clearAllMocks();
  mockGetStatus.mockResolvedValue('granted');
  jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove: jest.fn() } as never);
  jest.spyOn(Linking, 'openSettings').mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('ActionButtonScreen', () => {
  it('turns dictation mode on from step 1', async () => {
    render(<ActionButtonScreen />);
    fireEvent(screen.getByTestId('action-button-dictation-mode'), 'valueChange', true);
    expect(mockSetDictationMode).toHaveBeenCalledWith(true);
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalled());
  });

  it('names the Quick Dictation action to pick in Settings', async () => {
    render(<ActionButtonScreen />);
    expect(screen.getByText(/Settings → Action Button, swipe to Shortcut/)).toBeTruthy();
    expect(screen.getByText(/choose Quick Dictation under OpenWhispr/)).toBeTruthy();
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalled());
  });

  it('never mentions ⌘V, which an iPhone does not have', async () => {
    render(<ActionButtonScreen />);
    expect(screen.queryByText(/⌘V/)).toBeNull();
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalled());
  });

  it('hides the notifications step once notifications are allowed', async () => {
    render(<ActionButtonScreen />);
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalled());
    expect(screen.queryByText('Allow notifications')).toBeNull();
  });

  it('asks for notification permission when undetermined', async () => {
    mockGetStatus.mockResolvedValue('undetermined');
    mockRequest.mockResolvedValue('granted');
    render(<ActionButtonScreen />);
    const allow = await screen.findByText('Allow notifications');
    await act(async () => {
      fireEvent.press(allow);
    });
    expect(mockRequest).toHaveBeenCalled();
    expect(screen.queryByText('Allow notifications')).toBeNull();
  });

  it('sends a denied user to Settings instead of re-prompting', async () => {
    mockGetStatus.mockResolvedValue('denied');
    render(<ActionButtonScreen />);
    const openSettings = await screen.findByText('Open Settings');
    await act(async () => {
      fireEvent.press(openSettings);
    });
    expect(Linking.openSettings).toHaveBeenCalled();
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('checks off the try-it step once text is pasted', async () => {
    render(<ActionButtonScreen />);
    expect(screen.queryByTestId('action-button-try-it-done')).toBeNull();
    fireEvent.changeText(screen.getByTestId('action-button-try-it'), 'Hello from the button');
    expect(screen.getByTestId('action-button-try-it-done')).toBeTruthy();
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalled());
  });
});
