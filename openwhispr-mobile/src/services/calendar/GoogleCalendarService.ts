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
import {
  bumpGoogleCalendarGeneration,
  getGoogleCalendarGeneration,
  isGoogleCalendarGenerationCurrent,
} from './googleCalendarAccountGeneration';

interface GoogleCalendarServiceDeps {
  repo?: CalendarRepository;
}

const serializeScopes = (scopes: string[]): string => scopes.join(' ');

export async function connectGoogleCalendarAccount(
  input: ExchangeGoogleCalendarCodeInput,
  deps: GoogleCalendarServiceDeps = {},
): Promise<GoogleCalendarAccount | null> {
  const startedAt = getGoogleCalendarGeneration();
  const repo = deps.repo ?? calendarRepository;
  try {
    const { identity, tokens } = await exchangeGoogleCalendarCode(input);
    if (!isGoogleCalendarGenerationCurrent(startedAt)) return null;
    const account = repo.upsertAccount({
      googleSubject: identity.sub,
      email: identity.email ?? null,
      displayName: identity.name ?? null,
      grantedScopes: serializeScopes(tokens.scopes),
      status: 'connected',
      lastError: null,
    });
    await saveGoogleCalendarTokens(identity.sub, tokens);
    if (!isGoogleCalendarGenerationCurrent(startedAt)) {
      await deleteGoogleCalendarTokens(identity.sub).catch(() => {});
      repo.deleteAccountData(account.id);
      return null;
    }
    await syncGoogleCalendarList(account.id, { repo });
    if (!isGoogleCalendarGenerationCurrent(startedAt)) return null;
    await syncSelectedGoogleCalendarEventWindow(account.id, { repo });
    if (!isGoogleCalendarGenerationCurrent(startedAt)) return null;
    return repo.getAccountById(account.id) ?? account;
  } catch (error) {
    if (!isGoogleCalendarGenerationCurrent(startedAt)) return null;
    captureGoogleCalendarException(error, 'connect');
    throw error;
  }
}

export async function refreshGoogleCalendarAccount(
  accountId: number,
  deps: GoogleCalendarServiceDeps = {},
): Promise<void> {
  const startedAt = getGoogleCalendarGeneration();
  const repo = deps.repo ?? calendarRepository;
  await syncGoogleCalendarList(accountId, { repo });
  if (!isGoogleCalendarGenerationCurrent(startedAt)) return;
  await syncSelectedGoogleCalendarEventWindow(accountId, { repo });
}

// Account switch: the connections belong to the previous OpenWhispr user. Bump the generation
// fence and drop their cached rows before the first await, so nothing in flight or opened by the
// next user can write or read them; then erase their Keychain tokens. Grants are not revoked at
// Google so the previous user stays connected on their other devices.
export async function forgetAllGoogleCalendarAccounts(
  deps: GoogleCalendarServiceDeps = {},
): Promise<void> {
  bumpGoogleCalendarGeneration();
  const repo = deps.repo ?? calendarRepository;
  const accounts = repo.getAccounts();
  let firstFailure: unknown;
  let hasFailure = false;
  for (const account of accounts) {
    try {
      repo.deleteAccountData(account.id);
    } catch (error) {
      if (!hasFailure) {
        firstFailure = error;
        hasFailure = true;
      }
    }
  }
  const results = await Promise.allSettled(
    accounts.map((account) => deleteGoogleCalendarTokens(account.googleSubject)),
  );
  if (!hasFailure) {
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) {
      firstFailure = failure.reason;
      hasFailure = true;
    }
  }
  if (hasFailure) throw firstFailure;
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
