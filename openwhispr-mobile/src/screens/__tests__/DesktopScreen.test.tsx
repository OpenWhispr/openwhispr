import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

type MockUser = { id: string; email: string; isAnonymous?: boolean };
const mockAuthState: { user: MockUser | null } = {
  user: { id: 'user-1', email: 'sam@example.com' },
};
const mockEmailDesktopLink = jest.fn();
const mockSetStringAsync = jest.fn();

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (select: (state: typeof mockAuthState) => unknown) => select(mockAuthState),
}));
jest.mock('@/lib/desktopLinkApi', () => ({
  DESKTOP_DOWNLOAD_URL: 'https://openwhispr.com/download',
  emailDesktopLink: () => mockEmailDesktopLink(),
}));
jest.mock('expo-clipboard', () => ({
  setStringAsync: (...args: unknown[]) => mockSetStringAsync(...args),
}));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

import DesktopScreen from '../DesktopScreen';

describe('DesktopScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthState.user = { id: 'user-1', email: 'sam@example.com' };
    mockSetStringAsync.mockResolvedValue(true);
  });

  it('says where the email goes before it is sent', () => {
    const screen = render(<DesktopScreen />);

    expect(screen.getByText('OpenWhispr works even better on your computer')).toBeTruthy();
    expect(
      screen.getByTestId('desktop-illustration', { includeHiddenElements: true }),
    ).toBeTruthy();
    expect(screen.getByTestId('desktop-email-note').props.children).toBe(
      "We'll send it to sam@example.com",
    );
  });

  it('emails the link and shows it was sent', async () => {
    mockEmailDesktopLink.mockResolvedValue({ status: 'sent', email: 'sam@example.com' });
    const screen = render(<DesktopScreen />);

    fireEvent.press(screen.getByTestId('desktop-email-button'));

    await waitFor(() => expect(screen.getByText('Email sent')).toBeTruthy());
    expect(mockEmailDesktopLink).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('desktop-email-note').props.children).toBe(
      'Sent to sam@example.com. Open it on your computer.',
    );
    // Sent once is enough; the button stays done.
    fireEvent.press(screen.getByTestId('desktop-email-button'));
    expect(mockEmailDesktopLink).toHaveBeenCalledTimes(1);
  });

  it('explains a rate limit and lets the user try again', async () => {
    mockEmailDesktopLink.mockResolvedValue({ status: 'rate_limited' });
    const screen = render(<DesktopScreen />);

    fireEvent.press(screen.getByTestId('desktop-email-button'));

    await waitFor(() =>
      expect(screen.getByTestId('desktop-email-note').props.children).toMatch(
        /try again in an hour/,
      ),
    );
    expect(screen.getByText('Email me the link')).toBeTruthy();
  });

  it('says so when the email fails', async () => {
    mockEmailDesktopLink.mockRejectedValue(new Error('offline'));
    const screen = render(<DesktopScreen />);

    fireEvent.press(screen.getByTestId('desktop-email-button'));

    await waitFor(() =>
      expect(screen.getByTestId('desktop-email-note').props.children).toMatch(
        /Couldn't send the email/,
      ),
    );
  });

  it('copies the download link', async () => {
    jest.useFakeTimers();
    try {
      const screen = render(<DesktopScreen />);

      await act(async () => {
        fireEvent.press(screen.getByTestId('desktop-copy-button'));
      });

      expect(mockSetStringAsync).toHaveBeenCalledWith('https://openwhispr.com/download');
      expect(screen.getByText('Link copied')).toBeTruthy();
      act(() => jest.advanceTimersByTime(2000));
      expect(screen.getByText('Copy download link')).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ['a guest', null],
    ['an anonymous session', { id: 'anon-1', email: '', isAnonymous: true }],
  ])('offers only the copy link to %s', (_label, user) => {
    mockAuthState.user = user;
    const screen = render(<DesktopScreen />);

    expect(screen.queryByTestId('desktop-email-button')).toBeNull();
    expect(screen.getByTestId('desktop-copy-button')).toBeTruthy();
  });
});
