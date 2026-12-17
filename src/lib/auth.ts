import { createAuthClient } from "better-auth/react";
import { ssoClient } from "@better-auth/sso/client";
import { openExternalLink } from "../utils/externalLinks";
import {
  authContextFetch,
  handleAuthRequestError,
  handleAuthRequestResponse,
  handleAuthRequestSuccess,
  isSignedOutGeneration,
  observeAuthTokenStateEvent,
  prepareAuthRequest,
  sessionAwaitsVerdict,
  subscribeAuthRequestContext,
} from "./authRequestContext";
import { clearOfflineAccountProfile } from "./offlineAccountProfile";
import { refreshEffectivePolicy, usePolicyStore } from "../stores/policyStore";
import i18n from "../i18n";
import { ACCOUNTS_ENABLED } from "../config/accounts";

// A build without OpenWhispr accounts (src/config/accounts.ts) never talks to the
// auth server: every request the auth client would make fails here first.
function accountsDisabledError(): Error {
  return Object.assign(new Error(i18n.t("auth.errors.accountsDisabled")), {
    code: "ACCOUNTS_DISABLED",
  });
}

async function deviceAwareAuthFetch(...args: Parameters<typeof fetch>): Promise<Response> {
  if (!ACCOUNTS_ENABLED) throw accountsDisabledError();
  if (window.electronAPI?.getEffectivePolicy && !usePolicyStore.getState().deviceReady)
    await refreshEffectivePolicy();
  const policy = usePolicyStore.getState();
  if (policy.localOnly || policy.code === "DEVICE_POLICY_INVALID") {
    throw Object.assign(new Error(i18n.t("auth.errors.signInDisabledByDevice")), {
      code: "DEVICE_POLICY_BLOCKED",
    });
  }
  return authContextFetch(...args);
}

export const AUTH_URL = import.meta.env.VITE_AUTH_URL || "https://auth.openwhispr.com";
// Recorded by the API as the origin of an account created here; sent only when
// Electron names the platform, so an unknown one stays unknown.
const REGISTRATION_OS: string | undefined = (
  { darwin: "macos", win32: "windows", linux: "linux" } as Record<string, string>
)[window.electronAPI?.getPlatform?.() ?? ""];
export const authClient = createAuthClient({
  baseURL: AUTH_URL,
  plugins: [ssoClient()],
  fetchOptions: {
    credentials: "omit",
    customFetchImpl: deviceAwareAuthFetch,
    headers: {
      "x-openwhispr-source": "desktop",
      ...(REGISTRATION_OS ? { "x-openwhispr-os": REGISTRATION_OS } : {}),
    },
    onRequest: prepareAuthRequest,
    onResponse: handleAuthRequestResponse,
    onSuccess: handleAuthRequestSuccess,
    onError: handleAuthRequestError,
  },
});

export function refreshSession(): void {
  authClient.$store.notify("$sessionSignal");
}

let authRefetchTimer: ReturnType<typeof setTimeout> | null = null;
window.electronAPI?.onAuthTokenStateChanged?.((state) => {
  observeAuthTokenStateEvent(state);
  // Main broadcasts a successful compare-and-set rotation before the IPC
  // invocation resolves. Deferring avoids aborting the exact session request
  // that is about to bind the new generation.
  if (authRefetchTimer) clearTimeout(authRefetchTimer);
  authRefetchTimer = setTimeout(() => {
    authRefetchTimer = null;
    refreshSession();
  }, 0);
});

// Better Auth refetches the session only when the window becomes visible or
// the OS reports `online`. Neither fires when the auth server recovers while
// the network stayed up, so an account shown without a validated credential
// (offline, or after a failed refetch) would keep sync and account actions
// fenced until a restart. Ask again on focus and once a minute until a verdict.
// A request still in flight is left to finish: starting another cancels it, so
// a slow server would never get to answer.
const SESSION_VERDICT_RETRY_MS = 60_000;
let stopSessionVerdictRetry: (() => void) | null = null;

function syncSessionVerdictRetry(): void {
  const waiting = sessionAwaitsVerdict();
  if (waiting === (stopSessionVerdictRetry != null)) return;
  if (!waiting) {
    stopSessionVerdictRetry?.();
    stopSessionVerdictRetry = null;
    return;
  }
  const retry = (): void => {
    if (!authClient.$store.atoms.session.value?.isRefetching) {
      authClient.$store.notify("$sessionSignal");
    }
  };
  window.addEventListener("focus", retry);
  const timer = setInterval(retry, SESSION_VERDICT_RETRY_MS);
  stopSessionVerdictRetry = () => {
    clearInterval(timer);
    window.removeEventListener("focus", retry);
  };
}
subscribeAuthRequestContext(syncSessionVerdictRetry);

export type SocialProvider = "google" | "microsoft" | "apple";

const LAST_SIGN_IN_STORAGE_KEY = "openwhispr:lastSignInTime";
const GRACE_PERIOD_MS = 60_000;
const GRACE_RETRY_COUNT = 6;
const INITIAL_GRACE_RETRY_DELAY_MS = 500;

let lastSignInTime: number | null = null;

function getLocalStorageSafe(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function loadLastSignInTimeFromStorage(): number | null {
  const storage = getLocalStorageSafe();
  if (!storage) return null;

  const raw = storage.getItem(LAST_SIGN_IN_STORAGE_KEY);
  if (!raw) return null;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    storage.removeItem(LAST_SIGN_IN_STORAGE_KEY);
    return null;
  }

  return parsed;
}

function persistLastSignInTime(value: number | null): void {
  const storage = getLocalStorageSafe();
  if (!storage) return;

  if (value === null) {
    storage.removeItem(LAST_SIGN_IN_STORAGE_KEY);
  } else {
    storage.setItem(LAST_SIGN_IN_STORAGE_KEY, String(value));
  }
}

function getLastSignInTime(): number | null {
  const stored = loadLastSignInTimeFromStorage();
  if (stored !== null) {
    lastSignInTime = stored;
  }
  return lastSignInTime;
}

function createAuthExpiredError(originalError: unknown): Error {
  const error = originalError instanceof Error ? originalError : new Error("Session expired");
  Object.assign(error, {
    code: "AUTH_EXPIRED",
    messageKey: "hooks.audioRecording.errorDescriptions.sessionExpired",
  });
  return error;
}

function clearLastSignInTime(): void {
  lastSignInTime = null;
  persistLastSignInTime(null);
}

function markSignedOutState(): void {
  const storage = getLocalStorageSafe();
  storage?.setItem("isSignedIn", "false");
  clearLastSignInTime();
  // A sign-out while offline never reaches reconciliation's purge.
  clearOfflineAccountProfile();
}

export function updateLastSignInTime(): void {
  const now = Date.now();
  lastSignInTime = now;
  persistLastSignInTime(now);
}

export function isWithinGracePeriod(): boolean {
  const startedAt = getLastSignInTime();
  if (!startedAt) return false;

  const elapsed = Math.max(0, Date.now() - startedAt);
  return elapsed < GRACE_PERIOD_MS;
}

export function getGracePeriodRemainingMs(): number {
  const startedAt = getLastSignInTime();
  if (!startedAt) return 0;
  return Math.max(0, GRACE_PERIOD_MS - Math.max(0, Date.now() - startedAt));
}

// Remote account deletion already ended the server session. A second remote
// sign-out could pick up a replacement credential while preparing its request.
export async function signOutDeletedAccount(expectedGeneration: number) {
  const result = await window.electronAPI?.authClearSession?.(expectedGeneration);
  const state = result?.tokenState;
  if (!state || state.token || !(await isSignedOutGeneration(state.generation))) {
    throw new Error(result?.error ?? "Could not clear the deleted account session");
  }
  credentialAccountCache = null;
  markSignedOutState();
  return { success: result?.success === true, authGeneration: state.generation };
}

export async function signOut(): Promise<void> {
  credentialAccountCache = null;
  await window.electronAPI?.closeActivationStream?.().catch(() => undefined);
  try {
    await authClient.signOut({});
  } catch {
    // Local sign-out must still cross a credential generation boundary when
    // the server is offline; the remote session can expire independently.
  } finally {
    if (window.electronAPI?.authClearSession) {
      await window.electronAPI.authClearSession().catch(() => undefined);
    }
    markSignedOutState();
  }
}

export async function withSessionRefresh<T>(operation: () => Promise<T>): Promise<T> {
  const startedInGracePeriod = isWithinGracePeriod();
  let graceRetriesUsed = 0;

  while (true) {
    try {
      return await operation();
    } catch (error: any) {
      const isAuthExpired =
        error?.code === "AUTH_EXPIRED" ||
        error?.message?.toLowerCase().includes("session expired") ||
        error?.message?.toLowerCase().includes("auth expired");

      if (!isAuthExpired) {
        throw error;
      }

      if (startedInGracePeriod && graceRetriesUsed < GRACE_RETRY_COUNT) {
        const delayMs = INITIAL_GRACE_RETRY_DELAY_MS * Math.pow(2, graceRetriesUsed);
        graceRetriesUsed += 1;
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }

      throw createAuthExpiredError(error);
    }
  }
}

const DESKTOP_OAUTH_CALLBACK_URL = "https://openwhispr.com/auth/desktop-callback";

async function buildDesktopOAuthCallbackUrl(): Promise<string> {
  const [protocol, attempt] = await Promise.all([
    window.electronAPI?.getOAuthProtocol?.(),
    window.electronAPI?.beginDesktopOAuthSignIn?.(),
  ]);
  if (!attempt?.state || !attempt?.codeChallenge) {
    throw new Error(i18n.t("auth.errors.generic"));
  }
  const callbackUrl = new URL(DESKTOP_OAUTH_CALLBACK_URL);
  callbackUrl.searchParams.set("protocol", protocol || "openwhispr");
  callbackUrl.searchParams.set("code_challenge", attempt.codeChallenge);
  callbackUrl.searchParams.set("state", attempt.state);
  return callbackUrl.toString();
}

async function desktopSignInUrl(provider: SocialProvider | "sso"): Promise<URL> {
  const callbackURL = await buildDesktopOAuthCallbackUrl();
  const url = new URL(AUTH_URL);
  // The desktop shim lives beside Better Auth's /api/auth. Keep any deployment prefix.
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/api\/auth$/, "");
  url.pathname = `${prefix}/api/desktop-signin/${provider}`;
  url.searchParams.set("callbackURL", callbackURL);
  return url;
}

export async function signInWithSocial(provider: SocialProvider): Promise<{ error?: Error }> {
  try {
    if (!ACCOUNTS_ENABLED) throw accountsDisabledError();
    if (usePolicyStore.getState().localOnly)
      throw new Error(i18n.t("auth.errors.signInDisabledByDevice"));
    const isElectron = Boolean((window as any).electronAPI);

    if (isElectron) {
      // OAuth must be initiated from the user's browser, not the renderer:
      // the state cookie Better Auth sets has to land in the same cookie jar
      // that handles the /api/auth/callback/* round-trip. The shim endpoint
      // does the POST server-side and 302s with the cookies attached.
      const url = await desktopSignInUrl(provider);
      // The browser carries none of the app's headers to the shim.
      if (REGISTRATION_OS) url.searchParams.set("os", REGISTRATION_OS);
      openExternalLink(url.toString());
      return {};
    }

    const callbackURL = `${window.location.href.split("?")[0].split("#")[0]}?panel=true`;
    await authClient.signIn.social({ provider, callbackURL, newUserCallbackURL: callbackURL });
    return {};
  } catch (error) {
    return { error: error instanceof Error ? error : new Error("Social sign-in failed") };
  }
}

export async function signInWithSSO(email: string): Promise<{ error?: Error }> {
  try {
    if (!ACCOUNTS_ENABLED) throw accountsDisabledError();
    if (usePolicyStore.getState().localOnly)
      throw new Error(i18n.t("auth.errors.signInDisabledByDevice"));
    const isElectron = Boolean((window as any).electronAPI);

    if (isElectron) {
      // Same browser-handoff rationale as signInWithSocial: the SSO state cookie
      // must land in the browser's cookie jar. The /sso shim routes by work-email
      // domain and 302s to the workspace's IdP with the cookies attached.
      const url = await desktopSignInUrl("sso");
      url.searchParams.set("email", email);
      openExternalLink(url.toString());
      return {};
    }

    const callbackURL = `${window.location.href.split("?")[0].split("#")[0]}?panel=true`;
    await authClient.signIn.sso({ email, callbackURL });
    return {};
  } catch (error) {
    return { error: error instanceof Error ? error : new Error("Single sign-on failed") };
  }
}

export async function requestPasswordReset(email: string): Promise<{ error?: Error }> {
  try {
    const { error } = await authClient.requestPasswordReset({
      email: email.trim(),
      redirectTo: "https://openwhispr.com/reset-password",
    });
    if (error) {
      return { error: toAuthActionError(error, "Failed to send reset email") };
    }
    return {};
  } catch (error) {
    return { error: error instanceof Error ? error : new Error("Failed to send reset email") };
  }
}

export interface AuthActionError extends Error {
  code?: string;
}

function toAuthActionError(source: unknown, fallbackMessage: string): AuthActionError {
  if (source instanceof Error) return source as AuthActionError;
  if (source && typeof source === "object") {
    const record = source as { message?: string; code?: string };
    const error: AuthActionError = new Error(record.message || fallbackMessage);
    if (record.code) error.code = record.code;
    return error;
  }
  return new Error(fallbackMessage);
}

export async function updateDisplayName(name: string): Promise<{ error?: AuthActionError }> {
  try {
    const { error } = await authClient.updateUser({ name });
    if (error) return { error: toAuthActionError(error, "Failed to update name") };
    return {};
  } catch (error) {
    return { error: toAuthActionError(error, "Failed to update name") };
  }
}

export async function changePassword(params: {
  currentPassword: string;
  newPassword: string;
  revokeOtherSessions: boolean;
}): Promise<{ error?: AuthActionError }> {
  try {
    const { error } = await authClient.changePassword({
      currentPassword: params.currentPassword,
      newPassword: params.newPassword,
      revokeOtherSessions: params.revokeOtherSessions,
    });
    if (error) return { error: toAuthActionError(error, "Failed to change password") };
    return {};
  } catch (error) {
    return { error: toAuthActionError(error, "Failed to change password") };
  }
}

export const ADMIN_URL = import.meta.env.VITE_ADMIN_URL || "https://admin.openwhispr.com";

/**
 * Open the enterprise admin console signed in: the desktop session lives in
 * the app (bearer token), not the user's browser, so a single-use short-lived
 * token carries it across. Verification on the console's /handoff page sets
 * the cross-subdomain session cookie. If token generation fails for any
 * reason, fall back to the bare console URL and let the user sign in there.
 */
export async function openAdminConsole(): Promise<void> {
  if (!ACCOUNTS_ENABLED || usePolicyStore.getState().localOnly) return;
  let url = ADMIN_URL;
  try {
    // The generated $fetch types don't discriminate on `throw`, and the
    // payload arrives bare or under `data` depending on the client version.
    const result = (await authClient.$fetch("/one-time-token/generate", { throw: true })) as {
      token?: string;
      data?: { token?: string } | null;
    };
    const token = result.token ?? result.data?.token;
    if (token) {
      // The token rides the URL fragment so it never reaches server logs,
      // proxies, or analytics beacons — the console reads it client-side.
      url = `${ADMIN_URL}/handoff#token=${encodeURIComponent(token)}`;
    }
  } catch {
    // Fall through to the bare console URL.
  }
  openExternalLink(url);
}

// Cache only successful results; errors fail open without being cached. Cleared
// in signOut() so a different account never inherits a stale value.
let credentialAccountCache: boolean | null = null;

export async function hasCredentialAccount(): Promise<boolean> {
  if (credentialAccountCache !== null) return credentialAccountCache;
  try {
    const { data, error } = await authClient.listAccounts({ query: {} });
    if (error || !data) return true;
    credentialAccountCache = data.some((account) => account.providerId === "credential");
    return credentialAccountCache;
  } catch {
    return true;
  }
}
