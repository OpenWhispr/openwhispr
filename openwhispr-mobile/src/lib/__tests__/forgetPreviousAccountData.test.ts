const mockCaptureException = jest.fn();
jest.mock('@sentry/react-native', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const mockClearTranscripts = jest.fn();
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: { getState: () => ({ clearTranscripts: mockClearTranscripts }) },
}));

const mockForgetCalendars = jest.fn();
jest.mock('@/services/calendar/GoogleCalendarService', () => ({
  forgetAllGoogleCalendarAccounts: () => mockForgetCalendars(),
}));

const mockCalendarSetState = jest.fn();
jest.mock('@/store/useGoogleCalendarStore', () => ({
  useGoogleCalendarStore: { setState: (...args: unknown[]) => mockCalendarSetState(...args) },
}));

const mockInitializeActions = jest.fn();
jest.mock('@/store/useActionsStore', () => ({
  useActionsStore: { getState: () => ({ initialize: mockInitializeActions }) },
}));

const mockResetPrompts = jest.fn();
jest.mock('@/store/useCustomPromptsStore', () => ({
  useCustomPromptsStore: { getState: () => ({ reset: mockResetPrompts }) },
}));

import { forgetPreviousAccountData } from '../forgetPreviousAccountData';

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockClearTranscripts.mockResolvedValue(undefined);
  mockForgetCalendars.mockResolvedValue(undefined);
});

describe('forgetPreviousAccountData', () => {
  it('clears the history, calendar connections, custom actions and custom prompts', async () => {
    forgetPreviousAccountData();
    await flush();

    expect(mockClearTranscripts).toHaveBeenCalledTimes(1);
    expect(mockForgetCalendars).toHaveBeenCalledTimes(1);
    expect(mockCalendarSetState).toHaveBeenCalledWith({ accounts: [], calendarsByAccountId: {} });
    expect(mockInitializeActions).toHaveBeenCalledTimes(1);
    expect(mockResetPrompts).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).not.toHaveBeenCalled();
  });

  it('runs every step when one throws, and reports the failure', async () => {
    const failure = new Error('history unavailable');
    mockClearTranscripts.mockImplementation(() => {
      throw failure;
    });

    expect(() => forgetPreviousAccountData()).not.toThrow();
    await flush();

    expect(mockForgetCalendars).toHaveBeenCalledTimes(1);
    expect(mockInitializeActions).toHaveBeenCalledTimes(1);
    expect(mockResetPrompts).toHaveBeenCalledTimes(1);
    expect(mockCaptureException).toHaveBeenCalledWith(failure, {
      tags: { sync: 'account-switch-wipe', step: 'transcripts' },
    });
  });

  it('reports a step that fails after it returns', async () => {
    const failure = new Error('keychain locked');
    mockForgetCalendars.mockRejectedValue(failure);

    forgetPreviousAccountData();
    await flush();

    // The cached rows are cleared from the screen even though the Keychain erase failed.
    expect(mockCalendarSetState).toHaveBeenCalledWith({ accounts: [], calendarsByAccountId: {} });
    expect(mockCaptureException).toHaveBeenCalledWith(failure, {
      tags: { sync: 'account-switch-wipe', step: 'google-calendar' },
    });
  });
});
