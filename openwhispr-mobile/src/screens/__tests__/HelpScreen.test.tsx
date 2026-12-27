import React from 'react';
import { AppState } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import { ApiError } from '@/lib/apiClient';

type MockUser = {
  id: string;
  email: string;
  emailVerified: boolean;
  isAnonymous: boolean;
};

const mockRefreshSession = jest.fn().mockResolvedValue(undefined);
const mockAuthState: {
  user: MockUser | null;
  refreshSession: jest.Mock;
} = {
  user: {
    id: 'user-1',
    email: 'sam@example.com',
    emailVerified: true,
    isAnonymous: false,
  },
  refreshSession: mockRefreshSession,
};

const mockLoadUsage = jest.fn().mockResolvedValue({ status: 'skipped' });
const mockUsageState: {
  usage: { plan: string; isTrial: boolean } | null;
  load: jest.Mock;
} = {
  usage: { plan: 'pro', isTrial: false },
  load: mockLoadUsage,
};

const mockProcessingModeState = { activeMode: 'cloud' as const };
const mockOpenExternal = jest.fn().mockResolvedValue(true);
const mockOpenMail = jest.fn().mockResolvedValue(true);
const mockRouterPush = jest.fn();
const mockSetStringAsync = jest.fn().mockResolvedValue(true);
const mockPickScreenshotAssets = jest.fn();
const mockEncodeScreenshot = jest.fn();
const mockSendFeedback = jest.fn();

let appStateListener: ((state: string) => void) | null = null;

jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: Object.assign(
    (selector: (state: typeof mockAuthState) => unknown) => selector(mockAuthState),
    { getState: () => mockAuthState },
  ),
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: (selector: (state: typeof mockUsageState) => unknown) => selector(mockUsageState),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: { config: null }) => unknown) => selector({ config: null }),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: Object.assign(
    (selector: (state: typeof mockProcessingModeState) => unknown) =>
      selector(mockProcessingModeState),
    { getState: () => mockProcessingModeState },
  ),
}));
jest.mock('@/lib/openExternal', () => ({
  openExternal: (...args: unknown[]) => mockOpenExternal(...args),
  openMail: (...args: unknown[]) => mockOpenMail(...args),
}));
jest.mock('expo-router', () => ({
  router: { push: (...args: unknown[]) => mockRouterPush(...args) },
  useFocusEffect: (callback: () => void) => {
    const ReactLib = require('react');
    ReactLib.useEffect(() => callback(), [callback]);
  },
}));
jest.mock('expo-clipboard', () => ({
  setStringAsync: (...args: unknown[]) => mockSetStringAsync(...args),
}));
jest.mock('@/lib/utils', () => ({
  cn: (...parts: unknown[]) => parts.filter(Boolean).join(' '),
  safeHaptics: jest.fn(),
}));
jest.mock('@/lib/feedbackApi', () => {
  const actual = jest.requireActual('@/lib/feedbackApi');
  return {
    ...actual,
    buildFeedbackDiagnostics: () => ({
      appVersion: '1.5.0',
      os: 'iOS 18.4',
      locale: 'en-US',
      transcription: 'openwhispr',
      cleanup: 'openwhispr',
      plan: 'pro',
    }),
    pickScreenshotAssets: (...args: unknown[]) => mockPickScreenshotAssets(...args),
    encodeScreenshot: (...args: unknown[]) => mockEncodeScreenshot(...args),
    sendFeedback: (...args: unknown[]) => mockSendFeedback(...args),
  };
});
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/GitHubMark', () => ({ GitHubMark: () => null }));
jest.mock('@/components/ui/DiscordMark', () => ({ DiscordMark: () => null }));
jest.mock('expo-image', () => ({ Image: () => null }));

import { ScreenshotError } from '@/lib/feedbackApi';
import HelpScreen from '../HelpScreen';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('HelpScreen', () => {
  let addEventListenerSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    appStateListener = null;
    addEventListenerSpy = jest
      .spyOn(AppState, 'addEventListener')
      .mockImplementation((_type, handler) => {
        appStateListener = handler as (state: string) => void;
        return { remove: jest.fn() };
      });
    mockAuthState.user = {
      id: 'user-1',
      email: 'sam@example.com',
      emailVerified: true,
      isAnonymous: false,
    };
    mockOpenMail.mockResolvedValue(true);
    mockPickScreenshotAssets.mockResolvedValue([]);
    mockEncodeScreenshot.mockResolvedValue('c2NyZWVuc2hvdA==');
    mockSendFeedback.mockResolvedValue({ status: 'sent' });
  });

  afterEach(() => {
    addEventListenerSpy.mockRestore();
  });

  it('opens Help Center, prefilled GitHub issue, and Discord links', () => {
    const screen = render(<HelpScreen />);

    expect(mockLoadUsage).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByText('Help Center'));
    expect(mockOpenExternal).toHaveBeenCalledWith('https://docs.openwhispr.com');

    fireEvent.press(screen.getByText('Open an issue on GitHub'));
    expect(mockOpenExternal).toHaveBeenCalledWith(
      'https://github.com/OpenWhispr/openwhispr/issues/new?template=bug_report.yml&version=1.5.0&os=iOS+18.4',
    );

    fireEvent.press(screen.getByText('Discord community'));
    expect(mockOpenExternal).toHaveBeenCalledWith('https://discord.gg/yZWC9WTtX7');
  });

  it('submits a problem report with diagnostics and screenshots, then resets on Send another', async () => {
    mockPickScreenshotAssets.mockResolvedValueOnce([
      { uri: 'file:///s1.png', width: 1000, height: 2000 },
    ]);
    const screen = render(<HelpScreen />);

    expect(screen.getByText("We'll reply to sam@example.com")).toBeTruthy();

    fireEvent.press(screen.getByTestId('feedback-toggle-details'));
    expect(screen.getByTestId('feedback-diagnostics-details')).toBeTruthy();
    expect(screen.getByText('1.5.0')).toBeTruthy();
    expect(screen.getByText('iOS 18.4')).toBeTruthy();

    fireEvent.press(screen.getByTestId('feedback-add-screenshot'));
    await waitFor(() => expect(screen.getByTestId('feedback-screenshot-0')).toBeTruthy());

    fireEvent.changeText(screen.getByTestId('feedback-message-input'), '  Mic stops on pause  ');
    fireEvent.press(screen.getByTestId('feedback-submit-button'));

    await waitFor(() => expect(screen.getByTestId('feedback-sent-state')).toBeTruthy());
    expect(mockSendFeedback).toHaveBeenCalledWith({
      kind: 'problem',
      message: 'Mic stops on pause',
      diagnostics: {
        appVersion: '1.5.0',
        os: 'iOS 18.4',
        locale: 'en-US',
        transcription: 'openwhispr',
        cleanup: 'openwhispr',
        plan: 'pro',
      },
      screenshots: ['c2NyZWVuc2hvdA=='],
    });
    expect(screen.getByText('Thanks, your report is with us.')).toBeTruthy();

    fireEvent.press(screen.getByText('Send another'));
    expect(screen.getByTestId('feedback-message-input').props.value).toBe('');
    expect(screen.queryByTestId('feedback-screenshot-0')).toBeNull();
  });

  it('omits diagnostics when switched off on Problem or when submitting an Idea', async () => {
    const screen = render(<HelpScreen />);

    fireEvent(screen.getByTestId('feedback-diagnostics-switch'), 'valueChange', false);
    expect(screen.queryByTestId('feedback-toggle-details')).toBeNull();

    fireEvent.changeText(screen.getByTestId('feedback-message-input'), 'Problem without summary');
    fireEvent.press(screen.getByTestId('feedback-submit-button'));

    await waitFor(() => expect(screen.getByTestId('feedback-sent-state')).toBeTruthy());
    expect(mockSendFeedback).toHaveBeenLastCalledWith({
      kind: 'problem',
      message: 'Problem without summary',
      diagnostics: undefined,
      screenshots: [],
    });

    fireEvent.press(screen.getByText('Send another'));
    fireEvent.press(screen.getByTestId('feedback-tab-idea'));
    expect(screen.queryByTestId('feedback-diagnostics-switch')).toBeNull();

    fireEvent.changeText(screen.getByTestId('feedback-message-input'), 'Add dark mode schedules');
    fireEvent.press(screen.getByTestId('feedback-submit-button'));

    await waitFor(() => expect(screen.getByText('Thanks, your idea is with us.')).toBeTruthy());
    expect(mockSendFeedback).toHaveBeenLastCalledWith({
      kind: 'idea',
      message: 'Add dark mode schedules',
      diagnostics: undefined,
      screenshots: [],
    });
  });

  it('enforces the 3-screenshot cap, supports removal, guards double-tap picking, and shows errors', async () => {
    mockPickScreenshotAssets
      .mockResolvedValueOnce([
        { uri: 'file:///1.png' },
        { uri: 'file:///2.png' },
        { uri: 'file:///3.png' },
      ])
      .mockRejectedValueOnce(new Error('iCloud unavailable'))
      .mockResolvedValueOnce([{ uri: 'file:///4.png' }]);
    mockEncodeScreenshot
      .mockResolvedValueOnce('img1')
      .mockResolvedValueOnce('img2')
      .mockResolvedValueOnce('img3')
      .mockRejectedValueOnce(new ScreenshotError('tooLarge'));

    const screen = render(<HelpScreen />);

    fireEvent.press(screen.getByTestId('feedback-add-screenshot'));
    await waitFor(() => expect(screen.getByTestId('feedback-screenshot-2')).toBeTruthy());
    expect(mockPickScreenshotAssets).toHaveBeenNthCalledWith(1, 3);
    expect(screen.queryByTestId('feedback-add-screenshot')).toBeNull();

    // Removing one slot brings back Add screenshot and requests remaining=1.
    fireEvent.press(screen.getByTestId('feedback-remove-screenshot-1'));
    expect(screen.getByTestId('feedback-add-screenshot')).toBeTruthy();

    // Picker error shows clear copy.
    fireEvent.press(screen.getByTestId('feedback-add-screenshot'));
    await waitFor(() =>
      expect(screen.getByTestId('feedback-error').props.children).toContain(
        "Couldn't open that photo",
      ),
    );

    // Too-large encode error shows size copy.
    fireEvent.press(screen.getByTestId('feedback-add-screenshot'));
    await waitFor(() =>
      expect(screen.getByTestId('feedback-error').props.children).toBe(
        'That screenshot is too large to send. Try a smaller one.',
      ),
    );
    expect(mockPickScreenshotAssets).toHaveBeenNthCalledWith(3, 1);

    // Remaining 2 screenshots are sent in order.
    fireEvent.changeText(screen.getByTestId('feedback-message-input'), 'Two screenshots');
    fireEvent.press(screen.getByTestId('feedback-submit-button'));
    await waitFor(() => expect(screen.getByTestId('feedback-sent-state')).toBeTruthy());
    expect(mockSendFeedback).toHaveBeenCalledWith(
      expect.objectContaining({ screenshots: ['img1', 'img3'] }),
    );
  });

  it('guards double-tap submit and handles rate_limited, payload_too_large, email_not_verified, session_expired, and ACCOUNT_REQUIRED', async () => {
    const firstSubmit = deferred<{ status: 'rate_limited' }>();
    mockSendFeedback
      .mockReturnValueOnce(firstSubmit.promise)
      .mockResolvedValueOnce({ status: 'payload_too_large' })
      .mockResolvedValueOnce({ status: 'email_not_verified' })
      .mockResolvedValueOnce({ status: 'session_expired' })
      .mockRejectedValueOnce(new ApiError('Account required', 403, 'ACCOUNT_REQUIRED'));

    const screen = render(<HelpScreen />);
    fireEvent.changeText(screen.getByTestId('feedback-message-input'), 'Report text');

    const submitProps = screen.UNSAFE_getByProps({ testID: 'feedback-submit-button' }).props;
    act(() => {
      submitProps.onPress();
      submitProps.onPress();
    });
    expect(mockSendFeedback).toHaveBeenCalledTimes(1);

    await act(async () => {
      firstSubmit.resolve({ status: 'rate_limited' });
    });
    expect(screen.getByTestId('feedback-error').props.children).toContain(
      "You've sent a lot of feedback today",
    );

    fireEvent.press(screen.getByTestId('feedback-submit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('feedback-error').props.children).toContain('too large to send'),
    );

    fireEvent.press(screen.getByTestId('feedback-submit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('feedback-error').props.children).toContain(
        'Verify your email address',
      ),
    );
    expect(mockRefreshSession).toHaveBeenCalledTimes(1);

    fireEvent.press(screen.getByTestId('feedback-submit-button'));
    await waitFor(() => expect(screen.getByTestId('feedback-auth-recovery')).toBeTruthy());
    fireEvent.press(screen.getByTestId('feedback-reauth-button'));
    expect(mockRouterPush).toHaveBeenCalledWith('/auth?returnTo=help');

    fireEvent.press(screen.getByTestId('feedback-submit-button'));
    await waitFor(() =>
      expect(screen.getByTestId('feedback-error').props.children).toContain(
        'Sign in to send feedback from here',
      ),
    );
  });

  it('shows email fallback with Gmail compose fallback, copy address, and sign-in actions for signed-out users', async () => {
    mockAuthState.user = null;
    mockOpenMail.mockResolvedValueOnce(false);
    const screen = render(<HelpScreen />);

    expect(mockLoadUsage).not.toHaveBeenCalled();
    expect(screen.getByTestId('help-email-fallback')).toBeTruthy();
    expect(screen.queryByTestId('feedback-message-input')).toBeNull();

    fireEvent.press(screen.getByTestId('help-email-support-button'));
    await waitFor(() =>
      expect(mockOpenExternal).toHaveBeenCalledWith(
        expect.stringContaining(
          'https://mail.google.com/mail/?view=cm&to=support%40openwhispr.com',
        ),
        'No email app is available. Email us at support@openwhispr.com.',
      ),
    );
    expect(mockOpenMail).toHaveBeenCalledWith(
      'support@openwhispr.com',
      'OpenWhispr feedback',
      '\n\n---\nApp version: 1.5.0\nOS: iOS 18.4',
      { silentOnFailure: true },
    );

    fireEvent.press(screen.getByTestId('help-copy-address-button'));
    await waitFor(() => expect(screen.getByText('Copied')).toBeTruthy());
    expect(mockSetStringAsync).toHaveBeenCalledWith('support@openwhispr.com');

    fireEvent.press(screen.getByTestId('help-sign-in-button'));
    expect(mockRouterPush).toHaveBeenCalledWith('/auth?returnTo=help');
  });

  it('shows Create account fallback for anonymous onboarding sessions and routes to auth', () => {
    mockAuthState.user = {
      id: 'anon-1',
      email: 'anon@anon.openwhispr.invalid',
      emailVerified: false,
      isAnonymous: true,
    };
    const screen = render(<HelpScreen />);

    expect(screen.getByText('Create account')).toBeTruthy();
    expect(mockRefreshSession).not.toHaveBeenCalled();

    fireEvent.press(screen.getByTestId('help-sign-in-button'));
    expect(mockRouterPush).toHaveBeenCalledWith('/auth?returnTo=help');
  });

  it('refreshes session on focus and background-to-active (not inactive-to-active) for unverified accounts', () => {
    mockAuthState.user = {
      id: 'user-1',
      email: 'sam@example.com',
      emailVerified: false,
      isAnonymous: false,
    };
    const screen = render(<HelpScreen />);

    expect(screen.getByText(/Verify your email address to send it from here/)).toBeTruthy();
    expect(screen.queryByTestId('help-sign-in-button')).toBeNull();
    expect(mockRefreshSession).toHaveBeenCalledTimes(1);

    // Transient inactive -> active (Notification Center / alerts) should not trigger refresh.
    act(() => {
      appStateListener?.('inactive');
      appStateListener?.('active');
    });
    expect(mockRefreshSession).toHaveBeenCalledTimes(1);

    // Returning from background (e.g. Mail/Safari after tapping verification link) refreshes.
    act(() => {
      appStateListener?.('background');
      appStateListener?.('active');
    });
    expect(mockRefreshSession).toHaveBeenCalledTimes(2);
  });
});
