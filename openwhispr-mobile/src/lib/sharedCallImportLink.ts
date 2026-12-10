// OpenWhisprShare opens <scheme>://import-call?id=<importId>, which expo-router lands on
// app/import-call.tsx. On a warm resume the link arrives ahead of `didBecomeActive`, so
// without this stamp (and holding flag while transcoding) the resume reset in app/_layout.tsx
// would replace the imported note with Home before routing finishes (see resolveResumeAction).
export const SHARED_IMPORT_ROUTE = 'import-call';

const FRESH_MS = 10_000;
const HOLDING_MAX_MS = 5 * 60 * 1000;

let openedAt = 0;
let holdingSince = 0;
let pendingImportId: string | null = null;

export function markSharedImportLink(): void {
  openedAt = Date.now();
}

export function isSharedImportLinkFresh(): boolean {
  const age = Date.now() - openedAt;
  return openedAt > 0 && age >= 0 && age < FRESH_MS;
}

export function setSharedImportHolding(holding: boolean): void {
  holdingSince = holding ? Date.now() : 0;
}

export function isSharedImportHolding(): boolean {
  if (holdingSince <= 0) return false;
  const age = Date.now() - holdingSince;
  if (age < 0 || age >= HOLDING_MAX_MS) {
    holdingSince = 0;
    return false;
  }
  return true;
}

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

/** Returns the pending import id (or '' when no id param was present), or null if none is queued. */
export function consumePendingSharedImportId(): string | null {
  const id = pendingImportId;
  pendingImportId = null;
  return id;
}

export function isSharedImportUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.host.toLowerCase();
    const pathSegment = parsed.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
    return host === SHARED_IMPORT_ROUTE || pathSegment === SHARED_IMPORT_ROUTE;
  } catch {
    const normalized = trimmed
      .split('?')[0]
      .replace(/^\/+|\/+$/g, '')
      .toLowerCase();
    return normalized === SHARED_IMPORT_ROUTE;
  }
}
