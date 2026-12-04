import { LocalCalendarRepository } from '@/data/local/calendarRepository';
import { createMemoryRepository } from '@/data/local/__tests__/testDb';
import {
  googleCalendarAccounts,
  googleCalendarEvents,
  googleCalendarSyncState,
  googleCalendars,
} from '@/db/schema';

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

import {
  connectGoogleCalendarAccount,
  forgetAllGoogleCalendarAccounts,
} from '../GoogleCalendarService';
import {
  deleteGoogleCalendarTokens,
  exchangeGoogleCalendarCode,
  revokeGoogleCalendarToken,
  saveGoogleCalendarTokens,
} from '../googleCalendarAuth';
import {
  syncGoogleCalendarList,
  syncSelectedGoogleCalendarEventWindow,
} from '../googleCalendarSync';

const mockDeleteTokens = deleteGoogleCalendarTokens as jest.Mock;
const mockExchangeCode = exchangeGoogleCalendarCode as jest.Mock;
const mockRevokeToken = revokeGoogleCalendarToken as jest.Mock;
const mockSaveTokens = saveGoogleCalendarTokens as jest.Mock;
const mockSyncList = syncGoogleCalendarList as jest.Mock;
const mockSyncEvents = syncSelectedGoogleCalendarEventWindow as jest.Mock;

const createCalendarRepo = () => {
  const { db } = createMemoryRepository();
  const repo = new LocalCalendarRepository(
    db as unknown as ConstructorParameters<typeof LocalCalendarRepository>[0],
  );
  return { repo, db };
};

const connect = (repo: LocalCalendarRepository, googleSubject: string): number => {
  const account = repo.upsertAccount({ googleSubject });
  repo.upsertCalendars(account.id, [{ googleCalendarId: 'primary', selected: true }]);
  const [primary] = repo.getCalendars(account.id);
  repo.setCalendarListSyncToken(account.id, `sync-token-${googleSubject}`);
  repo.replaceEventsForCalendarWindow({
    accountId: account.id,
    calendarLocalId: primary.id,
    googleCalendarId: 'primary',
    windowStart: '2026-01-01T00:00:00.000Z',
    windowEnd: '2026-01-02T00:00:00.000Z',
    events: [
      {
        googleCalendarId: 'primary',
        googleEventId: `evt-${googleSubject}`,
        iCalUID: null,
        summary: 'Standup',
        description: null,
        location: null,
        startAt: '2026-01-01T10:00:00.000Z',
        endAt: '2026-01-01T10:30:00.000Z',
        allDay: false,
        status: 'confirmed',
        organizerEmail: null,
        creatorEmail: null,
        attendees: [],
        updated: null,
        htmlLink: null,
      },
    ],
  });
  return account.id;
};

beforeEach(() => {
  jest.clearAllMocks();
  mockDeleteTokens.mockResolvedValue(undefined);
  mockSaveTokens.mockResolvedValue(undefined);
  mockSyncList.mockResolvedValue(undefined);
  mockSyncEvents.mockResolvedValue(undefined);
});

describe('forgetAllGoogleCalendarAccounts', () => {
  it('deletes all four calendar tables before erasing tokens, without revoking grants', async () => {
    const { repo, db } = createCalendarRepo();
    connect(repo, 'google-sub-1');
    connect(repo, 'google-sub-2');

    const forgotten = forgetAllGoogleCalendarAccounts({ repo });

    expect(db.select().from(googleCalendarAccounts).all()).toEqual([]);
    expect(db.select().from(googleCalendars).all()).toEqual([]);
    expect(db.select().from(googleCalendarSyncState).all()).toEqual([]);
    expect(db.select().from(googleCalendarEvents).all()).toEqual([]);

    await forgotten;

    expect(mockDeleteTokens.mock.calls).toEqual([['google-sub-1'], ['google-sub-2']]);
    expect(mockRevokeToken).not.toHaveBeenCalled();
  });

  it('erases the other tokens when one erase fails, then reports the failure', async () => {
    const { repo } = createCalendarRepo();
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

  it('continues deleting remaining accounts and tokens when one DB delete fails', async () => {
    const { repo } = createCalendarRepo();
    const first = connect(repo, 'google-sub-1');
    connect(repo, 'google-sub-2');
    const dbFailure = new Error('sqlite busy');
    const originalDelete = repo.deleteAccountData.bind(repo);
    jest.spyOn(repo, 'deleteAccountData').mockImplementation((id) => {
      if (id === first) throw dbFailure;
      originalDelete(id);
    });

    await expect(forgetAllGoogleCalendarAccounts({ repo })).rejects.toBe(dbFailure);

    expect(repo.getAccounts().map((a) => a.googleSubject)).toEqual(['google-sub-1']);
    expect(mockDeleteTokens.mock.calls).toEqual([['google-sub-1'], ['google-sub-2']]);
  });

  it('fences an in-flight connect from writing rows or tokens after an account switch', async () => {
    const { repo } = createCalendarRepo();
    let resolveExchange!: (value: unknown) => void;
    mockExchangeCode.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveExchange = resolve;
      }),
    );

    const pendingConnect = connectGoogleCalendarAccount(
      { clientId: 'c', code: 'code', codeVerifier: 'v', redirectUri: 'app:/cb' },
      { repo },
    );

    await forgetAllGoogleCalendarAccounts({ repo });

    resolveExchange({
      identity: { sub: 'prev-sub', email: 'prev@example.com', name: 'Prev' },
      tokens: { accessToken: 'a', refreshToken: 'r', expiresAt: 9999999999, scopes: ['calendar'] },
    });

    await expect(pendingConnect).resolves.toBeNull();
    expect(repo.getAccounts()).toEqual([]);
    expect(mockSaveTokens).not.toHaveBeenCalled();
    expect(mockSyncList).not.toHaveBeenCalled();
  });

  it('does nothing when no calendar is connected', async () => {
    const { repo } = createCalendarRepo();

    await forgetAllGoogleCalendarAccounts({ repo });

    expect(mockDeleteTokens).not.toHaveBeenCalled();
  });
});
