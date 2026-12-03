import { calendarRepository } from '@/data/calendarRepository';
import type { CalendarRepository, GoogleCalendarAccount } from '@/data/calendarTypes';
import {
  deleteGoogleCalendarTokens,
  exchangeGoogleCalendarCode,
  getGoogleCalendarTokens,
  revokeGoogleCalendarToken,
  saveGoogleCalendarTokens,
  type ExchangeGoogleCalendarCodeInput,
} from './googleCalendarAuth';
import {
  syncGoogleCalendarList,
  syncSelectedGoogleCalendarEventWindow,
} from './googleCalendarSync';
import { captureGoogleCalendarException } from './googleCalendarTelemetry';

interface GoogleCalendarServiceDeps {
  repo?: CalendarRepository;
}

const serializeScopes = (scopes: string[]): string => scopes.join(' ');

export async function connectGoogleCalendarAccount(
  input: ExchangeGoogleCalendarCodeInput,
  deps: GoogleCalendarServiceDeps = {},
): Promise<GoogleCalendarAccount> {
  const repo = deps.repo ?? calendarRepository;
  try {
    const { identity, tokens } = await exchangeGoogleCalendarCode(input);
    const account = repo.upsertAccount({
      googleSubject: identity.sub,
      email: identity.email ?? null,
      displayName: identity.name ?? null,
      grantedScopes: serializeScopes(tokens.scopes),
      status: 'connected',
      lastError: null,
    });
    await saveGoogleCalendarTokens(identity.sub, tokens);
    await syncGoogleCalendarList(account.id, { repo });
    await syncSelectedGoogleCalendarEventWindow(account.id, { repo });
    return repo.getAccountById(account.id) ?? account;
  } catch (error) {
    captureGoogleCalendarException(error, 'connect');
    throw error;
  }
}

export async function refreshGoogleCalendarAccount(
  accountId: number,
  deps: GoogleCalendarServiceDeps = {},
): Promise<void> {
  const repo = deps.repo ?? calendarRepository;
  await syncGoogleCalendarList(accountId, { repo });
  await syncSelectedGoogleCalendarEventWindow(accountId, { repo });
}

// Account switch: the connections belong to the previous OpenWhispr user. Their cached rows go
// before the first await, so nothing the next user opens can read them; then their tokens are
// erased from the Keychain. The grants are not revoked at Google: that would also disconnect the
// previous user's calendar on their other devices.
export async function forgetAllGoogleCalendarAccounts(
  deps: GoogleCalendarServiceDeps = {},
): Promise<void> {
  const repo = deps.repo ?? calendarRepository;
  const accounts = repo.getAccounts();
  for (const account of accounts) repo.deleteAccountData(account.id);
  const results = await Promise.allSettled(
    accounts.map((account) => deleteGoogleCalendarTokens(account.googleSubject)),
  );
  const failure = results.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure) throw failure.reason;
}

export async function disconnectGoogleCalendarAccount(
  accountId: number,
  deps: GoogleCalendarServiceDeps = {},
): Promise<void> {
  const repo = deps.repo ?? calendarRepository;
  const account = repo.getAccountById(accountId);
  if (!account) return;
  try {
    const tokens = await getGoogleCalendarTokens(account.googleSubject);
    const tokenToRevoke = tokens?.refreshToken ?? tokens?.accessToken;
    if (tokenToRevoke) await revokeGoogleCalendarToken(tokenToRevoke);
  } catch (error) {
    captureGoogleCalendarException(error, 'disconnect_revoke');
    // Local disconnect must complete even if Google revoke fails.
  } finally {
    try {
      await deleteGoogleCalendarTokens(account.googleSubject);
    } finally {
      repo.deleteAccountData(accountId);
    }
  }
}
