import React from 'react';
import { Alert } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));

const mockConfigState = { config: null, updateConfig: jest.fn() };
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) => selector(mockConfigState),
}));
jest.mock('@/hooks/useConfigToggle', () => ({ useConfigToggle: () => jest.fn() }));

const mockAuthState = { user: null, isGuest: true };
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector(mockAuthState),
}));
const mockSyncState = {
  status: 'idle',
  lastSyncAt: null,
  subscriptionRequired: false,
  policyBlocked: false,
};
jest.mock('@/sync/useSyncStore', () => ({
  useSyncStore: () => mockSyncState,
}));
jest.mock('@/sync/syncEngine', () => ({ requestSync: jest.fn() }));

const mockUsageState = { usage: null, load: jest.fn(async () => undefined) };
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: (selector: (state: unknown) => unknown) => selector(mockUsageState),
}));

const mockNotesState = {
  voiceProfiles: [],
  loadVoiceProfiles: jest.fn(async () => undefined),
  deleteAllVoiceProfiles: jest.fn(async () => undefined),
};
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: (selector: (state: unknown) => unknown) => selector(mockNotesState),
}));

const mockTranscriptState = {
  transcripts: [] as { id: string }[],
  isLoaded: true,
  error: null as string | null,
  loadTranscripts: jest.fn(async (): Promise<void> => undefined),
  clearTranscripts: jest.fn(async (): Promise<void> => undefined),
};
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: (selector: (state: unknown) => unknown) => selector(mockTranscriptState),
}));

const mockConfirmDestructive = jest.fn();
jest.mock('@/lib/alerts', () => ({
  confirmDestructive: (...args: unknown[]) => mockConfirmDestructive(...args),
}));

const mockSafeHaptics = jest.fn();
jest.mock('@/lib/utils', () => ({
  formatRelativeTime: () => 'just now',
  safeHaptics: (...args: unknown[]) => mockSafeHaptics(...args),
}));

import PrivacyDataScreen from '../PrivacyDataScreen';

beforeEach(() => {
  jest.clearAllMocks();
  mockTranscriptState.transcripts = [];
  mockTranscriptState.isLoaded = true;
  mockTranscriptState.error = null;
  mockTranscriptState.clearTranscripts.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('PrivacyDataScreen clear transcription history', () => {
  it('skips loadTranscripts on mount when history is already loaded', () => {
    render(<PrivacyDataScreen />);
    expect(mockTranscriptState.loadTranscripts).not.toHaveBeenCalled();
  });

  it('hydrates history on mount when not yet loaded and disables the row while checking', () => {
    mockTranscriptState.isLoaded = false;
    render(<PrivacyDataScreen />);

    expect(mockTranscriptState.loadTranscripts).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Checking stored transcriptions…')).toBeTruthy();
    const row = screen.getByRole('button', { name: /Clear Transcription History/ });
    expect(row.props.accessibilityState).toMatchObject({ disabled: true });

    fireEvent.press(row);
    expect(mockConfirmDestructive).not.toHaveBeenCalled();
  });

  it('disables clearing while history is empty', () => {
    render(<PrivacyDataScreen />);
    expect(screen.getByText('No transcriptions are stored on this device.')).toBeTruthy();

    const row = screen.getByRole('button', { name: /Clear Transcription History/ });
    expect(row.props.accessibilityState).toMatchObject({ disabled: true });

    fireEvent.press(row);
    expect(mockConfirmDestructive).not.toHaveBeenCalled();
  });

  it('still allows clearing when loading stored history failed', () => {
    mockTranscriptState.isLoaded = false;
    mockTranscriptState.error = 'Unexpected end of JSON input';
    render(<PrivacyDataScreen />);

    expect(
      screen.getByText('Unable to load transcription history. You can still clear stored data.'),
    ).toBeTruthy();
    const row = screen.getByRole('button', { name: /Clear Transcription History/ });
    expect(row.props.accessibilityState).toMatchObject({ disabled: false });

    fireEvent.press(row);
    expect(mockConfirmDestructive).toHaveBeenCalledTimes(1);
  });

  it('clears history and triggers warning haptics only after the user confirms', async () => {
    mockTranscriptState.transcripts = [{ id: 'a' }, { id: 'b' }];
    render(<PrivacyDataScreen />);
    expect(screen.getByText('2 transcriptions will be deleted from this device.')).toBeTruthy();

    fireEvent.press(screen.getByRole('button', { name: /Clear Transcription History/ }));
    expect(mockConfirmDestructive).toHaveBeenCalledTimes(1);
    expect(mockTranscriptState.clearTranscripts).not.toHaveBeenCalled();

    const [title, message, onConfirm, options] = mockConfirmDestructive.mock.calls[0] as [
      string,
      string,
      () => Promise<void>,
      { destructiveLabel: string },
    ];
    expect(title).toBe('Clear Transcription History');
    expect(message).toContain('Notes and meetings are not affected.');
    expect(options).toEqual({ destructiveLabel: 'Clear History' });

    await act(async () => {
      await onConfirm();
    });
    expect(mockTranscriptState.clearTranscripts).toHaveBeenCalledWith({ deleteFromCloud: false });
    expect(mockSafeHaptics).toHaveBeenCalledWith('warning');
  });

  it('passes deleteFromCloud true and warns about cloud backup when signed in with Cloud Backup enabled', async () => {
    mockAuthState.user = { id: 'u-1', isAnonymous: false } as unknown as null;
    mockAuthState.isGuest = false;
    mockConfigState.config = { cloudBackupEnabled: true } as unknown as null;
    mockUsageState.usage = { isSubscribed: true } as unknown as null;
    mockTranscriptState.transcripts = [{ id: 'a' }];
    try {
      render(<PrivacyDataScreen />);
      expect(
        screen.getByText('1 transcription will be deleted from this device and your cloud backup.'),
      ).toBeTruthy();

      fireEvent.press(screen.getByRole('button', { name: /Clear Transcription History/ }));
      const [, message, onConfirm] = mockConfirmDestructive.mock.calls[0] as [
        string,
        string,
        () => Promise<void>,
      ];
      expect(message).toContain('and your cloud backup');

      await act(async () => {
        await onConfirm();
      });
      expect(mockTranscriptState.clearTranscripts).toHaveBeenCalledWith({ deleteFromCloud: true });
    } finally {
      mockAuthState.user = null;
      mockAuthState.isGuest = true;
      mockConfigState.config = null;
      mockUsageState.usage = null;
    }
  });

  it.each([
    [
      'unsubscribed',
      {
        user: { id: 'u-1', isAnonymous: false },
        usage: { isSubscribed: false },
        policyBlocked: false,
      },
    ],
    [
      'anonymous',
      {
        user: { id: 'u-anon', isAnonymous: true },
        usage: { isSubscribed: true },
        policyBlocked: false,
      },
    ],
    [
      'policy-blocked',
      {
        user: { id: 'u-1', isAnonymous: false },
        usage: { isSubscribed: true },
        policyBlocked: true,
      },
    ],
  ])('keeps Clear History local-only when user is %s', async (_label, scenario) => {
    mockAuthState.user = scenario.user as unknown as null;
    mockAuthState.isGuest = false;
    mockConfigState.config = { cloudBackupEnabled: true } as unknown as null;
    mockUsageState.usage = scenario.usage as unknown as null;
    mockSyncState.policyBlocked = scenario.policyBlocked;
    mockTranscriptState.transcripts = [{ id: 'a' }];
    try {
      render(<PrivacyDataScreen />);
      expect(screen.getByText('1 transcription will be deleted from this device.')).toBeTruthy();

      fireEvent.press(screen.getByRole('button', { name: /Clear Transcription History/ }));
      const [, message, onConfirm] = mockConfirmDestructive.mock.calls[0] as [
        string,
        string,
        () => Promise<void>,
      ];
      expect(message).not.toContain('and your cloud backup');

      await act(async () => {
        await onConfirm();
      });
      expect(mockTranscriptState.clearTranscripts).toHaveBeenCalledWith({ deleteFromCloud: false });
    } finally {
      mockAuthState.user = null;
      mockAuthState.isGuest = true;
      mockConfigState.config = null;
      mockUsageState.usage = null;
      mockSyncState.policyBlocked = false;
    }
  });

  it('guards against double taps while clearing is in progress', async () => {
    let finishClear!: () => void;
    mockTranscriptState.transcripts = [{ id: 'a' }];
    mockTranscriptState.clearTranscripts.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishClear = resolve;
        }),
    );
    render(<PrivacyDataScreen />);

    const row = screen.getByRole('button', { name: /Clear Transcription History/ });
    fireEvent.press(row);
    const onConfirm = mockConfirmDestructive.mock.calls[0][2] as () => Promise<void>;

    let pendingClear!: Promise<void>;
    await act(async () => {
      pendingClear = onConfirm();
    });

    expect(screen.getByText('Clearing transcription history…')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Clear Transcription History/ }).props.accessibilityState,
    ).toMatchObject({ disabled: true });

    fireEvent.press(screen.getByRole('button', { name: /Clear Transcription History/ }));
    expect(mockConfirmDestructive).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishClear();
      await pendingClear;
    });
  });

  it('alerts without haptics when the clear fails', async () => {
    mockTranscriptState.transcripts = [{ id: 'a' }];
    mockTranscriptState.clearTranscripts.mockRejectedValueOnce(new Error('disk'));
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    render(<PrivacyDataScreen />);
    expect(screen.getByText('1 transcription will be deleted from this device.')).toBeTruthy();

    fireEvent.press(screen.getByRole('button', { name: /Clear Transcription History/ }));
    await act(async () => {
      await (mockConfirmDestructive.mock.calls[0][2] as () => Promise<void>)();
    });
    expect(alert).toHaveBeenCalledWith(
      'Clear Failed',
      'Unable to clear transcription history. Try again.',
    );
    expect(mockSafeHaptics).not.toHaveBeenCalled();
  });
});
