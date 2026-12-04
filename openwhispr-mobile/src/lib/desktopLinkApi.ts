import { api, ApiError } from '@/lib/apiClient';

/** Where the desktop app is downloaded; the email links here too. */
export const DESKTOP_DOWNLOAD_URL = 'https://openwhispr.com/download';

export type DesktopLinkResult =
  /** `email` is null when the server didn't say where it sent it. */
  | { status: 'sent'; email: string | null }
  /** `retryAfterSeconds` is null when the server didn't say (older APIs). */
  | { status: 'rate_limited'; retryAfterSeconds: number | null }
  | { status: 'session_expired' }
  | { status: 'email_not_verified' }
  | { status: 'no_email' }
  /** The request never reached the server. */
  | { status: 'unreachable' };

/** expo/fetch rejects with a FetchError (not exported) when the request never gets out. */
function isNetworkFailure(error: unknown): boolean {
  return (
    !(error instanceof ApiError) &&
    error instanceof Error &&
    /^(fetch failed|network request failed)/i.test(error.message)
  );
}

/**
 * Emails the signed-in user a link to the desktop app. A real account with a verified email
 * address is required, and the server allows three an hour. Throws an anonymous session's
 * 403 ACCOUNT_REQUIRED (for `handleAccountRequiredError`) and any other server failure.
 */
export async function emailDesktopLink(): Promise<DesktopLinkResult> {
  try {
    const result = await api.post<{ success: boolean; email?: string }>('/api/desktop-link/email');
    return {
      status: 'sent',
      email: typeof result?.email === 'string' && result.email ? result.email : null,
    };
  } catch (error) {
    if (isNetworkFailure(error)) return { status: 'unreachable' };
    if (!(error instanceof ApiError)) throw error;
    if (error.status === 429) {
      return { status: 'rate_limited', retryAfterSeconds: error.retryAfterSeconds ?? null };
    }
    if (error.status === 401) return { status: 'session_expired' };
    if (error.status === 403 && error.code === 'EMAIL_NOT_VERIFIED') {
      return { status: 'email_not_verified' };
    }
    if (error.status === 404 && error.code === 'NO_EMAIL') return { status: 'no_email' };
    throw error;
  }
}
