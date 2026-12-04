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
  CalendarConnectionChangedError,
  syncGoogleCalendarList,
  syncSelectedGoogleCalendarEventWindow,
} from './googleCalendarSync';
import { captureGoogleCalendarException } from './googleCalendarTelemetry';

interface GoogleCalendarServiceDeps {
  repo?: CalendarRepository;
}

class CalendarAccountChangedError extends Error {
  constructor() {
    super('Account changed. Connect Google Calendar again.');
    this.name = 'CalendarAccountChangedError';
  }
}

const isCurrentConnection = (
  repo: CalendarRepository,
  account: Pick<GoogleCalendarAccount, 'id' | 'credentialRef'>,
): boolean => {
  const current = repo.getAccountById(account.id);
  return current !== null && current.credentialRef === account.credentialRef;
};

const serializeScopes = (scopes: string[]): string => scopes.join(' ');

export async function connectGoogleCalendarAccount(
  input: ExchangeGoogleCalendarCodeInput,
  deps: GoogleCalendarServiceDeps = {},
): Promise<GoogleCalendarAccount> {
  const repo = deps.repo ?? getCalendarRepository();
  try {
    const { identity, tokens } = await exchangeGoogleCalendarCode(input);
    if (!deps.repo && getCalendarRepository() !== repo) {
      throw new CalendarAccountChangedError();
    }
    const credentialRef = randomUUID();
    await saveGoogleCalendarTokens(credentialRef, tokens);
    let account: GoogleCalendarAccount;
    let previous: GoogleCalendarAccount | null;
    try {
      if (!deps.repo && getCalendarRepository() !== repo) {
        throw new CalendarAccountChangedError();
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
    if (retired) {
      try {
        await deleteGoogleCalendarTokens(retired);
      } catch (cleanupError) {
        captureGoogleCalendarException(cleanupError, 'connect_cleanup');
      }
    }
    const synced = await syncGoogleCalendarList(account.id, { repo });
    if (synced) await syncSelectedGoogleCalendarEventWindow(account.id, { repo });
    return repo.getAccountById(account.id) ?? account;
  } catch (error) {
    if (
      !(error instanceof CalendarAccountChangedError) &&
      !(error instanceof CalendarConnectionChangedError)
    ) {
      captureGoogleCalendarException(error, 'connect');
    }
    throw error;
  }
}

export async function refreshGoogleCalendarAccount(
  accountId: number,
  deps: GoogleCalendarServiceDeps = {},
): Promise<void> {
  const repo = deps.repo ?? getCalendarRepository();
  try {
    const synced = await syncGoogleCalendarList(accountId, { repo });
    if (!synced) return;
    await syncSelectedGoogleCalendarEventWindow(accountId, { repo });
  } catch (error) {
    if (error instanceof CalendarConnectionChangedError) return;
    throw error;
  }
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
      isCurrentConnection(repo, account) &&
      !repo.hasAnotherGoogleConnection(accountId)
    ) {
      await revokeGoogleCalendarToken(tokenToRevoke);
    }
  } catch (error) {
    captureGoogleCalendarException(error, 'disconnect_revoke');
  } finally {
    // A reconnect while revocation was pending owns a new credential.
    if (isCurrentConnection(repo, account)) {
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
