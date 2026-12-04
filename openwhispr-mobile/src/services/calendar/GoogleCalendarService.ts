import { LocalCalendarRepository } from '@/data/local/calendarRepository';
import { getCalendarRepository } from '@/data/calendarRepository';
import { randomUUID } from '@/lib/uuid';
import type { CalendarRepository, GoogleCalendarAccount } from '@/data/calendarTypes';
import {
  calendarCredentialRef,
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
  const repo = deps.repo ?? getCalendarRepository();
  try {
    const { identity, tokens } = await exchangeGoogleCalendarCode(input);
    const credentialRef = randomUUID();
    await saveGoogleCalendarTokens(credentialRef, tokens);
    let account: GoogleCalendarAccount;
    let previous: GoogleCalendarAccount | null;
    try {
      if (!deps.repo && getCalendarRepository() !== repo) {
        throw new Error('Account changed. Connect Google Calendar again.');
      }
      previous = repo.getAccountByGoogleSubject(identity.sub);
      account = repo.upsertAccount({
        googleSubject: identity.sub,
        credentialRef,
        email: identity.email ?? null,
        displayName: identity.name ?? null,
        grantedScopes: serializeScopes(tokens.scopes),
        status: 'connected',
        lastError: null,
      });
    } catch (error) {
      await deleteGoogleCalendarTokens(credentialRef);
      throw error;
    }
    // A subject-only key may still belong to a different, previously scoped connection.
    const retired = previous
      ? calendarCredentialRef(previous)
      : repo.hasAnotherGoogleConnection(account.id)
        ? null
        : identity.sub;
    if (retired) await deleteGoogleCalendarTokens(retired);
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
  const repo = deps.repo ?? getCalendarRepository();
  await syncGoogleCalendarList(accountId, { repo });
  await syncSelectedGoogleCalendarEventWindow(accountId, { repo });
}

export async function disconnectGoogleCalendarAccount(
  accountId: number,
  deps: GoogleCalendarServiceDeps = {},
): Promise<void> {
  const repo = deps.repo ?? getCalendarRepository();
  const account = repo.getAccountById(accountId);
  if (!account) return;
  const ref = calendarCredentialRef(account);
  try {
    const tokens = await getGoogleCalendarTokens(ref);
    const tokenToRevoke = tokens?.refreshToken ?? tokens?.accessToken;
    if (
      tokenToRevoke &&
      repo.getAccountById(accountId)?.credentialRef === account.credentialRef &&
      !repo.hasAnotherGoogleConnection(accountId)
    ) {
      await revokeGoogleCalendarToken(tokenToRevoke);
    }
  } catch (error) {
    captureGoogleCalendarException(error, 'disconnect_revoke');
  } finally {
    // A reconnect while revocation was pending owns a new credential.
    if (repo.getAccountById(accountId)?.credentialRef === account.credentialRef) {
      repo.deleteAccountData(accountId);
    }
    await deleteGoogleCalendarTokens(ref);
  }
}

// Account deletion must not revoke Google grants used by other installations.
export async function clearOwnedGoogleCalendars(
  ownerId: string,
  repo: CalendarRepository = new LocalCalendarRepository(undefined, ownerId),
): Promise<void> {
  await Promise.all(
    repo.getAccounts().map(async (account) => {
      repo.deleteAccountData(account.id);
      await deleteGoogleCalendarTokens(calendarCredentialRef(account));
    }),
  );
}
