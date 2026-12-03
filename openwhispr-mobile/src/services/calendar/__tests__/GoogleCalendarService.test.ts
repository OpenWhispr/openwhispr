import { LocalCalendarRepository } from '@/data/local/calendarRepository';
import { createMemoryRepository } from '@/data/local/__tests__/testDb';

jest.mock('@/data/calendarRepository', () => ({ calendarRepository: {} }));
jest.mock('../googleCalendarTelemetry', () => ({ captureGoogleCalendarException: jest.fn() }));
jest.mock('../googleCalendarAuth', () => ({
  deleteGoogleCalendarTokens: jest.fn(),
  exchangeGoogleCalendarCode: jest.fn(),
  getGoogleCalendarTokens: jest.fn(),
  revokeGoogleCalendarToken: jest.fn(),
  saveGoogleCalendarTokens: jest.fn(),
}));
jest.mock('../googleCalendarSync', () => ({
  syncGoogleCalendarList: jest.fn(),
  syncSelectedGoogleCalendarEventWindow: jest.fn(),
}));

import { forgetAllGoogleCalendarAccounts } from '../GoogleCalendarService';
import { deleteGoogleCalendarTokens, revokeGoogleCalendarToken } from '../googleCalendarAuth';

const mockDeleteTokens = deleteGoogleCalendarTokens as jest.Mock;
const mockRevokeToken = revokeGoogleCalendarToken as jest.Mock;

const createCalendarRepo = (): LocalCalendarRepository => {
  const { db } = createMemoryRepository();
  return new LocalCalendarRepository(
    db as unknown as ConstructorParameters<typeof LocalCalendarRepository>[0],
  );
};

const connect = (repo: LocalCalendarRepository, googleSubject: string): number => {
  const account = repo.upsertAccount({ googleSubject });
  repo.upsertCalendars(account.id, [{ googleCalendarId: 'primary', selected: true }]);
  return account.id;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockDeleteTokens.mockResolvedValue(undefined);
});

describe('forgetAllGoogleCalendarAccounts', () => {
  it('deletes every cached row before erasing the tokens, without revoking the grants', async () => {
    const repo = createCalendarRepo();
    const first = connect(repo, 'google-sub-1');
    const second = connect(repo, 'google-sub-2');

    const forgotten = forgetAllGoogleCalendarAccounts({ repo });

    expect(repo.getAccounts()).toEqual([]);
    expect(repo.getCalendars(first)).toEqual([]);
    expect(repo.getCalendars(second)).toEqual([]);

    await forgotten;

    expect(mockDeleteTokens.mock.calls).toEqual([['google-sub-1'], ['google-sub-2']]);
    expect(mockRevokeToken).not.toHaveBeenCalled();
  });

  it('erases the other tokens when one erase fails, then reports the failure', async () => {
    const repo = createCalendarRepo();
    connect(repo, 'google-sub-1');
    connect(repo, 'google-sub-2');
    const failure = new Error('keychain locked');
    mockDeleteTokens.mockImplementation(async (subject: string) => {
      if (subject === 'google-sub-1') throw failure;
    });

    await expect(forgetAllGoogleCalendarAccounts({ repo })).rejects.toBe(failure);

    expect(mockDeleteTokens).toHaveBeenCalledWith('google-sub-2');
    expect(repo.getAccounts()).toEqual([]);
  });

  it('does nothing when no calendar is connected', async () => {
    const repo = createCalendarRepo();

    await forgetAllGoogleCalendarAccounts({ repo });

    expect(mockDeleteTokens).not.toHaveBeenCalled();
  });
});
