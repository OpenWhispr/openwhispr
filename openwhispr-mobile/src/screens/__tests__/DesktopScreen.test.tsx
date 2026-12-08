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
const mockHandleAccountRequiredError = jest.fn();
jest.mock('@/lib/accountAccess', () => ({
  ...jest.requireActual('@/lib/accountAccess'),
  handleAccountRequiredError: (...args: unknown[]) => mockHandleAccountRequiredError(...args),
}));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

import DesktopScreen from '../DesktopScreen';

describe('DesktopScreen', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthState.user = { id: 'user-1', email: 'sam@example.com' };
    mockSetStringAsync.mockResolvedValue(true);
    mockHandleAccountRequiredError.mockReturnValue(false);
  });

  async function noteAfterEmail(): Promise<string> {
    const screen = render(<DesktopScreen />);
    fireEvent.press(screen.getByTestId('desktop-email-button'));
    await waitFor(() => expect(screen.getByText('Email me the link')).toBeTruthy());
    return screen.getByTestId('desktop-email-note').props.children;
  }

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

  it('falls back to the account email when the server does not name one', async () => {
    mockEmailDesktopLink.mockResolvedValue({ status: 'sent', email: null });
    const screen = render(<DesktopScreen />);

    fireEvent.press(screen.getByTestId('desktop-email-button'));

    await waitFor(() => expect(screen.getByText('Email sent')).toBeTruthy());
    expect(screen.getByTestId('desktop-email-note').props.children).toBe(
      'Sent to sam@example.com. Open it on your computer.',
    );
  });

  it('sends once when tapped twice before it re-renders', async () => {
    let resolve: (value: unknown) => void = () => undefined;
    mockEmailDesktopLink.mockReturnValue(new Promise((r) => (resolve = r)));
    const screen = render(<DesktopScreen />);
    const { onPress } = screen.UNSAFE_getByProps({ testID: 'desktop-email-button' }).props;

    // Both taps land before React re-renders the button disabled.
    act(() => {
      onPress();
      onPress();
    });
    expect(mockEmailDesktopLink).toHaveBeenCalledTimes(1);

    await act(async () => resolve({ status: 'sent', email: 'sam@example.com' }));
    expect(screen.getByText('Email sent')).toBeTruthy();
  });

  it.each([
    [{ status: 'rate_limited', retryAfterSeconds: 1200 }, /try again in 20 minutes\.$/],
    [{ status: 'rate_limited', retryAfterSeconds: 30 }, /try again in a minute\.$/],
    [{ status: 'rate_limited', retryAfterSeconds: 3540 }, /try again in about an hour\.$/],
    [{ status: 'rate_limited', retryAfterSeconds: null }, /try again in an hour\.$/],
    [{ status: 'session_expired' }, /^Your session has expired\. Sign in again/],
    [{ status: 'email_not_verified' }, /^Verify your email address first/],
    [{ status: 'no_email' }, /doesn't have an email address/],
    [{ status: 'unreachable' }, /Check your connection/],
  ])('explains %o', async (result, message) => {
    mockEmailDesktopLink.mockResolvedValue(result);
    expect(await noteAfterEmail()).toMatch(message);
  });

  it('asks an anonymous session to create an account', async () => {
    const error = Object.assign(new Error('Create an account'), {
      status: 403,
      code: 'ACCOUNT_REQUIRED',
    });
    mockEmailDesktopLink.mockRejectedValue(error);
    mockHandleAccountRequiredError.mockReturnValue(true);

    const note = await noteAfterEmail();

    expect(mockHandleAccountRequiredError).toHaveBeenCalledWith(error, 'desktop link emails');
    expect(note).toBe("We'll send it to sam@example.com");
  });

  it('explains a rate limit and lets the user try again', async () => {
    mockEmailDesktopLink.mockResolvedValue({ status: 'rate_limited', retryAfterSeconds: null });
    const screen = render(<DesktopScreen />);

    fireEvent.press(screen.getByTestId('desktop-email-button'));

    await waitFor(() =>
      expect(screen.getByTestId('desktop-email-note').props.children).toMatch(
        /try again in an hour/,
      ),
    );
    expect(screen.getByText('Email me the link')).toBeTruthy();
  });

  it('says so when the server fails, without blaming the connection', async () => {
    mockEmailDesktopLink.mockRejectedValue(new Error('HTTP 500'));

    expect(await noteAfterEmail()).toBe("Couldn't send the email. Try again later.");
  });

  it('copies the download link', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] });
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
