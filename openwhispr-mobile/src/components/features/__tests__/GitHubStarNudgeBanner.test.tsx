import React from 'react';
import { AppState } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import type { UsageInfo } from '@/data/remote/usageApi';
import type { ProcessingMode, Transcript, UserConfig } from '@/types';

const mockUpdateConfig = jest.fn().mockResolvedValue(undefined);
const mockOpenExternal = jest.fn().mockResolvedValue(true);
const mockGetProviderPolicy = jest.fn();

const proUsage: UsageInfo = {
  billingUserId: 'u-1',
  wordsUsed: 100,
  wordsRemaining: 1900,
  limit: 2000,
  plan: 'pro',
  status: 'active',
  isSubscribed: true,
  isTrial: false,
  trialDaysLeft: null,
  currentPeriodEnd: null,
  billingInterval: 'monthly',
  resetAt: '2026-12-31T00:00:00Z',
};

const mockConfigState: { config: UserConfig | null; updateConfig: jest.Mock } = {
  config: { defaultMode: 'cloud' },
  updateConfig: mockUpdateConfig,
};
const mockModeState: { activeMode: ProcessingMode } = { activeMode: 'cloud' };
const mockUsageState: { usage: UsageInfo | null } = { usage: proUsage };
const mockAuthState: { user: { id: string } | null } = { user: { id: 'u-1' } };

jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: typeof mockConfigState) => unknown) =>
    selector(mockConfigState),
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: (selector: (state: typeof mockModeState) => unknown) =>
    selector(mockModeState),
}));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: (selector: (state: typeof mockUsageState) => unknown) => selector(mockUsageState),
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: typeof mockAuthState) => unknown) => selector(mockAuthState),
}));
jest.mock('@/services/providers/ProviderPolicy', () => ({
  getProviderPolicy: () => mockGetProviderPolicy(),
}));
jest.mock('@/lib/openExternal', () => ({
  openExternal: (...args: unknown[]) => mockOpenExternal(...args),
}));
jest.mock('@/lib/utils', () => ({ safeHaptics: jest.fn() }));
jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/components/ui/GitHubMark', () => ({ GitHubMark: () => null }));

import { GitHubStarNudgeBanner } from '../GitHubStarNudgeBanner';

function makeTranscripts(count: number): Transcript[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `t-${index}`,
    text: `Dictation ${index}`,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    provider: 'cloud',
  }));
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('GitHubStarNudgeBanner', () => {
  let appStateListener: ((state: string) => void) | null = null;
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
    mockConfigState.config = { defaultMode: 'cloud' };
    mockModeState.activeMode = 'cloud';
    mockUsageState.usage = proUsage;
    mockAuthState.user = { id: 'u-1' };
    mockGetProviderPolicy.mockResolvedValue({ status: 'unmanaged' });
  });

  afterEach(() => {
    addEventListenerSpy.mockRestore();
  });

  it('does not query policy or render below threshold or when hidden', () => {
    const below = render(<GitHubStarNudgeBanner transcripts={makeTranscripts(9)} />);
    expect(below.queryByTestId('github-star-nudge')).toBeNull();
    expect(mockGetProviderPolicy).not.toHaveBeenCalled();

    const hidden = render(<GitHubStarNudgeBanner transcripts={makeTranscripts(50)} hidden />);
    expect(hidden.queryByTestId('github-star-nudge')).toBeNull();
    expect(mockGetProviderPolicy).not.toHaveBeenCalled();
  });

  it('renders local copy after 10 dictations in private mode and opens GitHub on star', async () => {
    mockModeState.activeMode = 'private';
    const screen = render(<GitHubStarNudgeBanner transcripts={makeTranscripts(10)} />);

    await waitFor(() => expect(screen.getByTestId('github-star-nudge')).toBeTruthy());
    expect(screen.getByText('Your voice stays on this device')).toBeTruthy();

    fireEvent.press(screen.getByTestId('github-star-nudge-cta'));

    expect(mockOpenExternal).toHaveBeenCalledWith('https://github.com/OpenWhispr/openwhispr');
    expect(mockUpdateConfig).toHaveBeenCalledWith({
      githubStarNudgeDismissedAt: expect.any(String),
    });
  });

  it('renders general copy after 50 dictations in cloud mode and persists dismissal', async () => {
    const screen = render(<GitHubStarNudgeBanner transcripts={makeTranscripts(50)} />);

    await waitFor(() => expect(screen.getByTestId('github-star-nudge')).toBeTruthy());
    expect(screen.getByText('OpenWhispr is open source')).toBeTruthy();

    fireEvent.press(screen.getByTestId('github-star-nudge-dismiss'));

    expect(mockOpenExternal).not.toHaveBeenCalled();
    expect(mockUpdateConfig).toHaveBeenCalledWith({
      githubStarNudgeDismissedAt: expect.any(String),
    });
  });

  it('stays hidden for managed, pending, or rejected policy and retries pending on foreground', async () => {
    mockGetProviderPolicy
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValueOnce({ status: 'unmanaged' });
    const transcripts = makeTranscripts(50);
    const screen = render(<GitHubStarNudgeBanner transcripts={transcripts} />);

    await waitFor(() => expect(mockGetProviderPolicy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('github-star-nudge')).toBeNull();

    // Foreground recovery after background retries the pending policy check.
    act(() => {
      appStateListener?.('background');
      appStateListener?.('active');
    });
    await waitFor(() => expect(screen.getByTestId('github-star-nudge')).toBeTruthy());
    expect(mockGetProviderPolicy).toHaveBeenCalledTimes(2);
  });

  it('never flashes when switching from an unmanaged account to a managed org account', async () => {
    const transcripts = makeTranscripts(50);
    const managedPolicy = deferred<{ status: 'managed' }>();
    mockGetProviderPolicy
      .mockResolvedValueOnce({ status: 'unmanaged' })
      .mockReturnValueOnce(managedPolicy.promise);

    const screen = render(<GitHubStarNudgeBanner transcripts={transcripts} />);
    await waitFor(() => expect(screen.getByTestId('github-star-nudge')).toBeTruthy());

    // Hide while switching to a managed account, then unhide: must never flash old unmanaged state.
    mockAuthState.user = { id: 'org-user' };
    screen.rerender(<GitHubStarNudgeBanner transcripts={transcripts} hidden />);
    expect(screen.queryByTestId('github-star-nudge')).toBeNull();

    screen.rerender(<GitHubStarNudgeBanner transcripts={transcripts} hidden={false} />);
    expect(screen.queryByTestId('github-star-nudge')).toBeNull();

    await act(async () => {
      managedPolicy.resolve({ status: 'managed' });
    });
    expect(screen.queryByTestId('github-star-nudge')).toBeNull();
  });

  it('does not flicker or re-fetch workspace policy when toggling Cloud and Local Mode', async () => {
    const transcripts = makeTranscripts(50);
    const screen = render(<GitHubStarNudgeBanner transcripts={transcripts} />);

    await waitFor(() => expect(screen.getByTestId('github-star-nudge')).toBeTruthy());
    expect(mockGetProviderPolicy).toHaveBeenCalledTimes(1);

    mockModeState.activeMode = 'private';
    screen.rerender(<GitHubStarNudgeBanner transcripts={transcripts} />);

    expect(screen.getByText('Your voice stays on this device')).toBeTruthy();
    expect(mockGetProviderPolicy).toHaveBeenCalledTimes(1);
  });

  it('ignores a late unmanaged policy response from a previous user after account switch', async () => {
    const firstUserPolicy = deferred<{ status: 'unmanaged' }>();
    const secondUserPolicy = deferred<{ status: 'managed' }>();
    mockGetProviderPolicy
      .mockReturnValueOnce(firstUserPolicy.promise)
      .mockReturnValueOnce(secondUserPolicy.promise);

    const transcripts = makeTranscripts(50);
    const screen = render(<GitHubStarNudgeBanner transcripts={transcripts} />);

    mockAuthState.user = { id: 'u-2' };
    screen.rerender(<GitHubStarNudgeBanner transcripts={transcripts} />);

    await act(async () => {
      firstUserPolicy.resolve({ status: 'unmanaged' });
    });
    expect(screen.queryByTestId('github-star-nudge')).toBeNull();

    await act(async () => {
      secondUserPolicy.resolve({ status: 'managed' });
    });
    expect(screen.queryByTestId('github-star-nudge')).toBeNull();
  });
});
