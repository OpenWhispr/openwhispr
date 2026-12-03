import { api, ApiError } from '@/lib/apiClient';

/** Where the desktop app is downloaded; the email links here too. */
export const DESKTOP_DOWNLOAD_URL = 'https://openwhispr.com/download';

export type DesktopLinkResult = { status: 'sent'; email: string } | { status: 'rate_limited' };

/**
 * Emails the signed-in user a link to the desktop app. A real account is required; the server
 * allows three an hour, and says so with a 429.
 */
export async function emailDesktopLink(): Promise<DesktopLinkResult> {
  try {
    const result = await api.post<{ success: boolean; email: string }>('/api/desktop-link/email');
    return { status: 'sent', email: result.email };
  } catch (error) {
    if (error instanceof ApiError && error.status === 429) return { status: 'rate_limited' };
    throw error;
  }
}
