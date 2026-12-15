// OpenWhisprShare opens <scheme>://import-call?id=<importId>, which expo-router lands on
// app/import-call.tsx. When the link arrives while OnboardingFlow or AuthScreen is covering
// the navigator, we capture the pending import ID here so RootLayout navigates to
// /import-call once the user finishes onboarding or signs in.
export const SHARED_IMPORT_ROUTE = 'import-call';

let pendingImportId: string | null = null;

export function extractSharedImportId(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed, 'openwhispr://local');
    const id = parsed.searchParams.get('id')?.trim();
    return id ? id : null;
  } catch {
    return null;
  }
}

export function capturePendingSharedImportId(rawUrl: string): void {
  pendingImportId = extractSharedImportId(rawUrl) ?? '';
}

/** Returns true when a share deep-link arrived while onboarding or auth was covering the navigator. */
export function hasPendingSharedImportId(): boolean {
  return pendingImportId !== null;
}

/** Returns the pending import id (or '' when no id param was present), or null if none is queued. */
export function consumePendingSharedImportId(): string | null {
  const id = pendingImportId;
  pendingImportId = null;
  return id;
}

/** Clears the pending import id only when it matches `expected`, returning true if cleared. */
export function consumePendingSharedImportIdIfMatches(expected: string): boolean {
  if (pendingImportId !== expected) return false;
  pendingImportId = null;
  return true;
}

export function isSharedImportUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const protocol = parsed.protocol.toLowerCase();
    // Never intercept http(s) universal links (e.g. affiliate or web URLs).
    if (protocol === 'http:' || protocol === 'https:') {
      return false;
    }
    const host = parsed.host.toLowerCase();
    const pathSegment = parsed.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
    return (
      (host === SHARED_IMPORT_ROUTE && pathSegment === '') ||
      (host === '' && pathSegment === SHARED_IMPORT_ROUTE)
    );
  } catch {
    const normalized = trimmed
      .split(/[?#]/)[0]
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase();
    return normalized === SHARED_IMPORT_ROUTE;
  }
}
