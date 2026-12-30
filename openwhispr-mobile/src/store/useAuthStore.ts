import { create, type StoreApi } from 'zustand';
import * as SecureStore from 'expo-secure-store';
import {
  getStoredSession,
  clearSession,
  signInWithEmail,
  signUpWithEmail,
  signOut as signOutApi,
  signInWithGoogle as signInWithGoogleApi,
  signInWithApple as signInWithAppleApi,
  signInWithMicrosoft as signInWithMicrosoftApi,
  signInAnonymously,
  deleteAccount as deleteAccountApi,
  getSession,
  initAuthenticatedUser,
  type AuthUser,
  type SocialAuthResult,
} from '@/lib/authClient';
import { Sentry } from '@/lib/sentry';
import { useUsageStore } from '@/store/useUsageStore';
import { clearAllSessions as clearAgentSessions } from '@/services/agent/AgentComposerService';
import { claimNoteShareTokens, clearNoteShareTokens } from '@/lib/notes/noteShareTokens';
import { stopActiveMeeting } from '@/lib/notes/activeMeeting';
import { withChatHistory } from '@/lib/chat/withChatHistory';
import { consumePendingSharedImportId } from '@/lib/sharedCallImportLink';

const GUEST_SESSION_KEY = 'openwhispr_guest_session';

// Explicit auth choices wait for the startup request to finish writing its cookie,
// including failures, so its late result cannot overwrite the chosen session.
let anonymousSignInInFlight: Promise<void> | null = null;
let refreshSessionInFlight: Promise<void> | null = null;

function isSameAuthUser(a: AuthUser, b: AuthUser): boolean {
  return (
    a.id === b.id &&
    a.email === b.email &&
    a.name === b.name &&
    a.emailVerified === b.emailVerified &&
    a.isAnonymous === b.isAnonymous
  );
}

type SessionResult = {
  user: AuthUser | null;
  sessionCookie: string | null;
  error?: string | null;
};

interface AuthStore {
  user: AuthUser | null;
  sessionCookie: string | null;
  isGuest: boolean;
  isLoading: boolean;
  loadingProvider: 'google' | 'apple' | 'microsoft' | null;
  isInitialized: boolean;
  error: string | null;

  initialize: () => Promise<void>;
  refreshSession: () => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  signUp: (email: string, password: string, name?: string) => Promise<void>;
  signInWithGoogle: () => Promise<void>;
  signInWithApple: () => Promise<void>;
  signInWithMicrosoft: () => Promise<void>;
  continueAsGuest: () => Promise<void>;
  ensureAnonymousSession: () => Promise<void>;
  signOut: () => Promise<void>;
  deleteAccount: () => Promise<void>;
  clearError: () => void;
}

export const useAuthStore = create<AuthStore>((set) => ({
  user: null,
  sessionCookie: null,
  isGuest: false,
  isLoading: false,
  loadingProvider: null,
  isInitialized: false,
  error: null,

  initialize: async () => {
    set({ isLoading: true });
    await anonymousSignInInFlight?.catch(() => undefined);
    try {
      const user = await getSession();
      if (user) {
        await claimNoteShares(user);
        const sessionCookie = await getStoredSession();
        set({ user, sessionCookie, isGuest: false, isInitialized: true, isLoading: false });
      } else {
        const isGuest = (await SecureStore.getItemAsync(GUEST_SESSION_KEY)) === 'true';
        useUsageStore.getState().reset();
        set({ user: null, sessionCookie: null, isGuest, isInitialized: true, isLoading: false });
      }
    } catch {
      set({ isInitialized: true, isLoading: false });
    }
  },

  refreshSession: async () => {
    if (refreshSessionInFlight) return refreshSessionInFlight;
    const state = useAuthStore.getState();
    if (!state.user || state.isLoading || anonymousSignInInFlight) return;
    const initialUserId = state.user.id;
    const initialSessionCookie = state.sessionCookie;

    refreshSessionInFlight = (async () => {
      try {
        const freshUser = await getSession({ disableCookieCache: true });
        if (!freshUser || freshUser.id !== initialUserId) return;
        const afterUser = useAuthStore.getState();
        if (
          afterUser.isLoading ||
          afterUser.user?.id !== initialUserId ||
          afterUser.sessionCookie !== initialSessionCookie
        ) {
          return;
        }
        const freshCookie = await getStoredSession();
        const current = useAuthStore.getState();
        if (
          current.isLoading ||
          current.user?.id !== initialUserId ||
          current.sessionCookie !== initialSessionCookie
        ) {
          return;
        }
        const nextCookie = freshCookie ?? current.sessionCookie;
        if (isSameAuthUser(current.user, freshUser) && nextCookie === current.sessionCookie) {
          return;
        }
        set({ user: freshUser, sessionCookie: nextCookie });
      } catch {
        // Keep the current session state when the refresh fails transiently.
      }
    })().finally(() => {
      refreshSessionInFlight = null;
    });

    return refreshSessionInFlight;
  },

  signIn: async (email, password) => {
    set({ isLoading: true, error: null });
    await anonymousSignInInFlight?.catch(() => undefined);
    const result = await signInWithEmail(email, password);
    if (result.error || !result.user) {
      set({ isLoading: false, error: result.error || 'Sign in failed' });
      return;
    }
    await applyAuthenticatedSession(set, result);
  },

  signUp: async (email, password, name) => {
    set({ isLoading: true, error: null });
    await anonymousSignInInFlight?.catch(() => undefined);
    const result = await signUpWithEmail(email, password, name);
    if (result.error || !result.user) {
      set({ isLoading: false, error: result.error || 'Sign up failed' });
      return;
    }
    await applyAuthenticatedSession(set, result, name || email.split('@')[0]);
  },

  signInWithGoogle: async () => {
    set({ isLoading: true, loadingProvider: 'google', error: null });
    await anonymousSignInInFlight?.catch(() => undefined);
    await applyOAuthResult(set, await signInWithGoogleApi());
  },

  signInWithApple: async () => {
    set({ isLoading: true, loadingProvider: 'apple', error: null });
    await anonymousSignInInFlight?.catch(() => undefined);
    await applyOAuthResult(set, await signInWithAppleApi());
  },

  signInWithMicrosoft: async () => {
    set({ isLoading: true, loadingProvider: 'microsoft', error: null });
    await anonymousSignInInFlight?.catch(() => undefined);
    await applyOAuthResult(set, await signInWithMicrosoftApi());
  },

  continueAsGuest: async () => {
    set({ isLoading: true });
    try {
      await anonymousSignInInFlight?.catch(() => undefined);
      await clearSession();
      await SecureStore.setItemAsync(GUEST_SESSION_KEY, 'true');
      useUsageStore.getState().reset();
      set({ user: null, sessionCookie: null, isGuest: true, error: null });
    } finally {
      set({ isLoading: false });
    }
  },

  // Skips anyone who already chose "continue without an account" on a previous
  // build. Silently creating a server-side record for someone who declined one
  // is a consent question, not a plumbing detail — they keep the on-device
  // experience they opted into.
  ensureAnonymousSession: async () => {
    const { user, isGuest, isInitialized, isLoading } = useAuthStore.getState();
    if (!isInitialized || user || isGuest || isLoading) return;
    // The store check above can't dedupe concurrent callers, since `user` is
    // only set after the round trip — and each extra call would leave behind a
    // real, orphaned user row on the server.
    if (anonymousSignInInFlight) return anonymousSignInInFlight;

    anonymousSignInInFlight = (async () => {
      const result = await signInAnonymously();
      if (!result.user) {
        // This session is load-bearing for cloud transcription, usage limits
        // and the paywall for the whole first run, so a refusal the server
        // sent (route missing after a bad deploy, plugin off, rate limited)
        // must be loud. No response, or a 5xx, is the offline-at-first-launch
        // case the foreground retry exists for; it must not read as an outage.
        const refused = result.status !== null && result.status < 500;
        Sentry.captureMessage('Anonymous session could not be created', {
          level: refused ? 'error' : 'warning',
          tags: { feature: 'onboarding-auth' },
          extra: { reason: result.error ?? 'no user returned' },
        });
        return;
      }

      // Deliberately skips initAuthenticatedUser: the server bootstraps this
      // user on its first authenticated request, and there is no real address
      // to send a welcome or verification email to yet.
      set({ user: result.user, sessionCookie: result.sessionCookie, isGuest: false });
    })().finally(() => {
      anonymousSignInInFlight = null;
    });

    return anonymousSignInInFlight;
  },

  signOut: async () => {
    set({ isLoading: true });
    await anonymousSignInInFlight?.catch(() => undefined);
    // Chats go the way of the notes they quote: a guest or anonymous session keeps its notes for a
    // later sign-up to claim (see initSyncTriggers), so it keeps its chats too.
    const { user } = useAuthStore.getState();
    const realAccount = user !== null && !user.isAnonymous;
    await settleMeetingBeforeCredentialsGo();
    await signOutApi();
    await SecureStore.deleteItemAsync(GUEST_SESSION_KEY);
    useUsageStore.getState().reset();
    clearAgentSessions();
    withChatHistory((chats) => (realAccount ? chats.clearChatHistory() : chats.stopChatTurn()));
    await clearStagedSharedCallImports();
    set({ user: null, sessionCookie: null, isGuest: false, isLoading: false });
  },

  deleteAccount: async () => {
    set({ isLoading: true, error: null });
    await anonymousSignInInFlight?.catch(() => undefined);
    try {
      await settleMeetingBeforeCredentialsGo();
      const deletedUserId = useAuthStore.getState().user?.id;
      await deleteAccountApi();
      if (deletedUserId) await tolerateCacheFailure('clear', clearNoteShareTokens(deletedUserId));
      // Keys survive sign-out by design, but not account deletion. They are erased only
      // once the account is gone, so a failed delete keeps them. A failed erase leaves
      // them for Remove all provider keys rather than undoing a completed deletion.
      const { clearProviderCredentials } =
        require('@/services/providers/ProviderCredentials') as typeof import('@/services/providers/ProviderCredentials');
      await clearProviderCredentials().catch((error: unknown) => {
        console.warn('[auth] account deleted but provider keys were not erased:', error);
      });
      try {
        // Invalidate any in-flight calendar connect before wiping the deleted user's rows/tokens.
        const { resetCalendarRepository } =
          require('@/data/calendarRepository') as typeof import('@/data/calendarRepository');
        resetCalendarRepository();
        const { clearOwnedGoogleCalendars } =
          require('@/services/calendar/GoogleCalendarService') as typeof import('@/services/calendar/GoogleCalendarService');
        if (deletedUserId) await clearOwnedGoogleCalendars(deletedUserId);
      } catch (error) {
        Sentry.captureException(error, {
          tags: { feature: 'google-calendar', operation: 'delete_account' },
        });
      }
      await clearSession();
      await SecureStore.deleteItemAsync(GUEST_SESSION_KEY);
      useUsageStore.getState().reset();
      clearAgentSessions();
      withChatHistory((chats) => chats.clearChatHistory());
      // Clear the keyboard direct outbox first so any in-flight drain stops before History is wiped.
      try {
        const { clearKeyboardDirectOutbox } =
          require('@/lib/keyboardDirectOutbox') as typeof import('@/lib/keyboardDirectOutbox');
        await clearKeyboardDirectOutbox().catch(() => undefined);
      } catch {
        // Best-effort cleanup during account deletion.
      }
      try {
        const { useTranscriptStore } =
          require('@/store/useTranscriptStore') as typeof import('@/store/useTranscriptStore');
        await useTranscriptStore.getState().resetForAccountSwitch();
      } catch {
        // Best-effort cleanup during account deletion.
      }
      await clearStagedSharedCallImports();
      set({ user: null, sessionCookie: null, isGuest: false, isLoading: false });
    } catch (error) {
      set({ isLoading: false, error: error instanceof Error ? error.message : 'Delete failed' });
      throw error;
    }
  },

  clearError: () => set({ error: null }),
}));

async function clearStagedSharedCallImports(): Promise<void> {
  consumePendingSharedImportId();
  try {
    const { clearSharedCallImports } =
      require('@/lib/sharedCallImport') as typeof import('@/lib/sharedCallImport');
    await clearSharedCallImports().catch(() => undefined);
  } catch {
    // Best-effort — unavailable native modules in tests or non-iOS builds must not block sign-out.
  }
}

// A running meeting's cloud finalise needs the session, so it settles first. A failure to stop must
// not trap the user in the account they are leaving.
async function settleMeetingBeforeCredentialsGo(): Promise<void> {
  try {
    await stopActiveMeeting();
  } catch (error) {
    Sentry.captureException(error, {
      tags: { feature: 'meeting-session', operation: 'stop_on_sign_out' },
    });
  }
}

type SetState = StoreApi<AuthStore>['setState'];

// A local cache failure must not block sign-in or undo a completed account deletion.
async function tolerateCacheFailure(
  operation: 'claim' | 'clear',
  cleanup: Promise<void>,
): Promise<void> {
  try {
    await cleanup;
  } catch (error) {
    Sentry.captureException(error, {
      level: 'warning',
      tags: { feature: 'note-sharing', operation },
    });
  }
}

// Every real sign-in, including a session restored at launch, passes through here. Only real
// accounts can share, so an anonymous session leaves other accounts' stored links in place.
async function claimNoteShares(user: AuthUser | null): Promise<void> {
  if (user && !user.isAnonymous) {
    await tolerateCacheFailure('claim', claimNoteShareTokens(user.id));
  }
}

async function applyAuthenticatedSession(
  set: SetState,
  result: SessionResult,
  fallbackName?: string,
): Promise<void> {
  await SecureStore.deleteItemAsync(GUEST_SESSION_KEY);
  await initAuthenticatedUser(result.user, fallbackName);
  await claimNoteShares(result.user);
  useUsageStore.getState().reset();
  set({
    user: result.user,
    sessionCookie: result.sessionCookie,
    isGuest: false,
    isLoading: false,
    loadingProvider: null,
    error: result.error ?? null,
  });
}

async function applyOAuthResult(set: SetState, result: SocialAuthResult): Promise<void> {
  if (!result.success) {
    set({ isLoading: false, loadingProvider: null, error: result.error || null });
    return;
  }
  const user = result.sessionCookie ? await getSession() : null;
  await applyAuthenticatedSession(set, { user, sessionCookie: result.sessionCookie });
}
