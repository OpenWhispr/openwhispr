import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import type { ProcessingMode, Transcript, UserConfig } from '@/types';

const mockUpdateConfig = jest.fn().mockResolvedValue(undefined);
const mockOpenExternal = jest.fn().mockResolvedValue(true);
const mockGetProviderPolicy = jest.fn();

const mockConfigState: { config: UserConfig | null; updateConfig: jest.Mock } = {
  config: { defaultMode: 'cloud' },
  updateConfig: mockUpdateConfig,
};
const mockModeState: { activeMode: ProcessingMode } = { activeMode: 'cloud' };
const mockUsageState: { usage: null } = { usage: null };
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

describe('GitHubStarNudgeBanner', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockConfigState.config = { defaultMode: 'cloud' };
    mockModeState.activeMode = 'cloud';
    mockGetProviderPolicy.mockResolvedValue({ status: 'unmanaged' });
  });

  it('does not query policy or render below the dictation threshold', () => {
    const screen = render(<GitHubStarNudgeBanner transcripts={makeTranscripts(9)} />);

    expect(screen.queryByTestId('github-star-nudge')).toBeNull();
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

  it('stays hidden for managed org accounts', async () => {
    mockGetProviderPolicy.mockResolvedValueOnce({ status: 'managed' });
    const screen = render(<GitHubStarNudgeBanner transcripts={makeTranscripts(50)} />);

    await waitFor(() => expect(mockGetProviderPolicy).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('github-star-nudge')).toBeNull();
  });
});
