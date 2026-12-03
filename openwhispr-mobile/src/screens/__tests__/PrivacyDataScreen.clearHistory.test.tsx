import React from 'react';
import { Alert } from 'react-native';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

jest.mock('@/components/ui/Text', () => ({ Text: require('react-native').Text }));
jest.mock('@/components/ui/SystemIcon', () => ({ SystemIcon: () => null }));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: (selector: (state: unknown) => unknown) =>
    selector({ config: null, updateConfig: jest.fn() }),
}));
jest.mock('@/hooks/useConfigToggle', () => ({ useConfigToggle: () => jest.fn() }));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: (selector: (state: unknown) => unknown) => selector({ user: null, isGuest: true }),
}));
jest.mock('@/sync/useSyncStore', () => ({
  useSyncStore: () => ({
    status: 'idle',
    lastSyncAt: null,
    subscriptionRequired: false,
    policyBlocked: false,
  }),
}));
jest.mock('@/sync/syncEngine', () => ({ requestSync: jest.fn() }));
jest.mock('@/store/useUsageStore', () => ({
  useUsageStore: (selector: (state: unknown) => unknown) =>
    selector({ usage: null, load: jest.fn(async () => undefined) }),
}));
jest.mock('@/store/useNotesStore', () => ({
  useNotesStore: (selector: (state: unknown) => unknown) =>
    selector({
      voiceProfiles: [],
      loadVoiceProfiles: jest.fn(async () => undefined),
      deleteAllVoiceProfiles: jest.fn(async () => undefined),
    }),
}));
const mockTranscriptState = {
  transcripts: [] as { id: string }[],
  loadTranscripts: jest.fn(async () => undefined),
  clearTranscripts: jest.fn(async () => undefined),
};
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: (selector: (state: unknown) => unknown) => selector(mockTranscriptState),
}));
const mockConfirmDestructive = jest.fn();
jest.mock('@/lib/alerts', () => ({
  confirmDestructive: (...args: unknown[]) => mockConfirmDestructive(...args),
}));
jest.mock('@/lib/utils', () => ({
  formatRelativeTime: () => 'just now',
  safeHaptics: jest.fn(),
}));

import PrivacyDataScreen from '../PrivacyDataScreen';

beforeEach(() => {
  jest.clearAllMocks();
  mockTranscriptState.transcripts = [];
  mockTranscriptState.clearTranscripts.mockResolvedValue(undefined);
});

it('has nothing to clear while history is empty', () => {
  render(<PrivacyDataScreen />);
  expect(screen.getByText('No transcriptions are stored on this device.')).toBeTruthy();
  fireEvent.press(screen.getByText('Clear Transcription History'));
  expect(mockConfirmDestructive).not.toHaveBeenCalled();
});

it('clears history only after the user confirms', async () => {
  mockTranscriptState.transcripts = [{ id: 'a' }, { id: 'b' }];
  render(<PrivacyDataScreen />);
  expect(screen.getByText('2 transcriptions will be deleted from this device.')).toBeTruthy();

  fireEvent.press(screen.getByText('Clear Transcription History'));
  expect(mockConfirmDestructive).toHaveBeenCalledTimes(1);
  expect(mockTranscriptState.clearTranscripts).not.toHaveBeenCalled();
  const [title, , onConfirm, options] = mockConfirmDestructive.mock.calls[0];
  expect(title).toBe('Clear Transcription History');
  expect(options).toEqual({ destructiveLabel: 'Clear History' });

  await act(async () => {
    await onConfirm();
  });
  expect(mockTranscriptState.clearTranscripts).toHaveBeenCalledTimes(1);
});

it('says so when the clear fails', async () => {
  mockTranscriptState.transcripts = [{ id: 'a' }];
  mockTranscriptState.clearTranscripts.mockRejectedValue(new Error('disk'));
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  render(<PrivacyDataScreen />);
  expect(screen.getByText('1 transcription will be deleted from this device.')).toBeTruthy();

  fireEvent.press(screen.getByText('Clear Transcription History'));
  await act(async () => {
    await mockConfirmDestructive.mock.calls[0][2]();
  });
  expect(alert).toHaveBeenCalledWith(
    'Clear Failed',
    'Unable to clear transcription history. Try again.',
  );
});
