import { LocalCalendarRepository } from '@/data/local/calendarRepository';
import { createMemoryRepository } from '@/data/local/__tests__/testDb';
import {
  clearOwnedGoogleCalendars,
  connectGoogleCalendarAccount,
  disconnectGoogleCalendarAccount,
  refreshGoogleCalendarAccount,
} from '../GoogleCalendarService';
import {
  syncGoogleCalendarList,
  syncSelectedGoogleCalendarEventWindow,
} from '../googleCalendarSync';
import {
  calendarCredentialRef,
  exchangeGoogleCalendarCode,
  getGoogleCalendarTokens,
  revokeGoogleCalendarToken,
  saveGoogleCalendarTokens,
} from '../googleCalendarAuth';

jest.mock('../googleCalendarTelemetry', () => ({ captureGoogleCalendarException: jest.fn() }));
jest.mock('../googleCalendarSync', () => ({
  syncGoogleCalendarList: jest.fn(),
  syncSelectedGoogleCalendarEventWindow: jest.fn(),
}));
jest.mock('../googleCalendarAuth', () => ({
  ...jest.requireActual('../googleCalendarAuth'),
  exchangeGoogleCalendarCode: jest.fn(),
  revokeGoogleCalendarToken: jest.fn(),
}));
jest.mock('expo-secure-store', () => {
  const values = new Map();
  return {
    setItemAsync: async (key: string, value: string) => {
      values.set(key, value);
    },
    getItemAsync: async (key: string) => values.get(key) ?? null,
    deleteItemAsync: async (key: string) => {
      values.delete(key);
    },
  };
});

const input = { clientId: 'client', code: 'code', codeVerifier: 'verifier' };
const tokens = (label: string) => ({
  accessToken: label,
  refreshToken: label,
  idToken: null,
  scopes: [],
  expiresAt: 0,
});

it('isolates credentials for a shared Google subject and retires only the previous owner key on reconnect', async () => {
  const db = createMemoryRepository().db as unknown as ConstructorParameters<
    typeof LocalCalendarRepository
  >[0];
  const first = new LocalCalendarRepository(db, 'A');
  const second = new LocalCalendarRepository(db, 'B');
  const legacy = first.upsertAccount({ googleSubject: 'subject' });
  await saveGoogleCalendarTokens(calendarCredentialRef(legacy), tokens('old'));
  const connect = (repo: LocalCalendarRepository, label: string) => {
    (exchangeGoogleCalendarCode as jest.Mock).mockResolvedValueOnce({
      identity: { sub: 'subject' },
      tokens: tokens(label),
    });
    return connectGoogleCalendarAccount(input, { repo });
  };
  const b = await connect(second, 'B');
  expect(await getGoogleCalendarTokens(calendarCredentialRef(legacy))).toEqual(tokens('old'));
  const a = await connect(first, 'A');
  expect(a.id).toBe(legacy.id);
  expect(await getGoogleCalendarTokens('subject')).toBeNull();
  expect(calendarCredentialRef(a)).not.toBe(calendarCredentialRef(b));
  await disconnectGoogleCalendarAccount(a.id, { repo: first });
  expect(revokeGoogleCalendarToken).not.toHaveBeenCalled();
  expect(await getGoogleCalendarTokens(calendarCredentialRef(a))).toBeNull();
  expect(await getGoogleCalendarTokens(calendarCredentialRef(b))).toEqual(tokens('B'));
  await clearOwnedGoogleCalendars('B', second);
  expect(second.getAccounts()).toEqual([]);
  expect(await getGoogleCalendarTokens(calendarCredentialRef(b))).toBeNull();
});

it('stops refresh without starting event sync when calendar list sync detects a stale connection', async () => {
  const db = createMemoryRepository().db as unknown as ConstructorParameters<
    typeof LocalCalendarRepository
  >[0];
  const repo = new LocalCalendarRepository(db, 'A');
  const account = repo.upsertAccount({ googleSubject: 'subject', credentialRef: 'ref-1' });
  (syncGoogleCalendarList as jest.Mock).mockResolvedValueOnce(false);
  (syncSelectedGoogleCalendarEventWindow as jest.Mock).mockClear();

  await refreshGoogleCalendarAccount(account.id, { repo });

  expect(syncSelectedGoogleCalendarEventWindow).not.toHaveBeenCalled();
});
