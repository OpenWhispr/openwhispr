import 'expo-sqlite/localStorage/install';
import type { InferencePolicy, ScopePolicy } from '@/android/providers/mobileProviders';
import { api, BASE_URL } from '@/android/lib/apiClient';
import { useAuthStore } from '@/android/store/useAuthStore';
import { subscribeProviderCredentialChanges } from '@/services/providers/ProviderCredentials';

interface PolicyShape {
  version: 1;
  transcription: ScopePolicy;
  llm: ScopePolicy;
  features: { agentEnabled: boolean };
}
interface PolicyData {
  managed: boolean;
  policy: PolicyShape | null;
  policyUpdatedAt: string | null;
}
interface PolicyCache {
  data: PolicyData | null;
  requiresManagedPolicy: boolean;
}
type AuthState = ReturnType<typeof useAuthStore.getState>;
interface PolicyIdentity {
  accountId: string;
  user: AuthState['user'];
  sessionCookie: string | null;
}
interface InFlightPolicy {
  identity: PolicyIdentity;
  promise: Promise<InferencePolicy>;
}

// One `set policy` line per fetch: where the verdict came from and what it allows (mode and
// provider ids only). A fetch that answers `pending` says why, since that is what refuses a
// provider request as POLICY_UNRESOLVED.
function logPolicy(
  result: string,
  policy: InferencePolicy,
  extra: Record<string, string | number | boolean | undefined> = {},
): InferencePolicy {
  try {
    const { dlog } = require('@/android/lib/debugLog') as typeof import('@/android/lib/debugLog');
    const level = policy.status === 'pending' ? 'warn' : 'info';
    dlog[level]('set', 'policy', { result, status: policy.status, ...extra });
    if (policy.status === 'managed')
      for (const [scope, rules] of [
        ['transcription', policy.transcription],
        ['llm', policy.llm],
      ] as const)
        dlog.info('set', 'policy.scope', {
          scope,
          allowed_modes: rules.allowedModes.join(','),
          allowed_providers: rules.allowedByokProviders.join(',') || 'none',
          enabled: scope === 'llm' ? policy.agentEnabled : undefined,
        });
  } catch {
    /* The log never changes a verdict. */
  }
  return policy;
}

const POLICY_MODES = new Set(['openwhispr', 'providers', 'local', 'self-hosted', 'enterprise']);
const snapshots = new Map<string, PolicyCache>();
const inFlight = new Map<string, InFlightPolicy>();
const policyListeners = new Set<() => void>();

/** Runs [listener] whenever a fetched or cached policy is saved; returns the unsubscribe. */
export function subscribeProviderPolicy(listener: () => void): () => void {
  policyListeners.add(listener);
  return (): void => {
    policyListeners.delete(listener);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseScope(value: unknown): ScopePolicy | null {
  if (!isRecord(value)) return null;
  const { allowedModes, allowedByokProviders } = value;
  if (
    !Array.isArray(allowedModes) ||
    !allowedModes.every(
      (mode: unknown): mode is string => typeof mode === 'string' && POLICY_MODES.has(mode),
    ) ||
    !Array.isArray(allowedByokProviders) ||
    !allowedByokProviders.every(
      (provider: unknown): provider is string =>
        typeof provider === 'string' && provider.length > 0,
    )
  )
    return null;
  return { allowedModes: [...allowedModes], allowedByokProviders: [...allowedByokProviders] };
}

function parsePolicy(value: unknown): PolicyShape | null {
  if (!isRecord(value) || value.version !== 1 || !isRecord(value.features)) return null;
  const transcription = parseScope(value.transcription);
  const llm = parseScope(value.llm);
  if (!transcription || !llm || typeof value.features.agentEnabled !== 'boolean') return null;
  return {
    version: 1,
    transcription,
    llm,
    features: { agentEnabled: value.features.agentEnabled },
  };
}

// The API sends Postgres' text form ("2026-11-27 13:00:00.123456+00"). V8 parses
// it, but Hermes doesn't, so it is rewritten as ISO 8601 before parsing; an
// unparseable date would discard a valid policy and block every cloud request.
const POSTGRES_TIMESTAMP =
  /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

export function parsePolicyTimestamp(value: string): number {
  const match = POSTGRES_TIMESTAMP.exec(value.trim());
  if (!match) return Date.parse(value);
  const [, date, time, fraction, zone] = match;
  const millis = fraction ? `.${fraction.padEnd(3, '0').slice(0, 3)}` : '';
  const offset =
    zone === 'Z' ? 'Z' : zone.length === 3 ? `${zone}:00` : zone.replace(/^([+-]\d{2}):?/, '$1:');
  return Date.parse(`${date}T${time}${millis}${offset}`);
}

function parsePolicyData(value: unknown): PolicyData | null {
  if (!isRecord(value) || typeof value.managed !== 'boolean') return null;
  const policy = value.policy == null ? null : parsePolicy(value.policy);
  if (value.managed) {
    if (
      !policy ||
      typeof value.policyUpdatedAt !== 'string' ||
      !Number.isFinite(parsePolicyTimestamp(value.policyUpdatedAt))
    )
      return null;
    return { managed: true, policy, policyUpdatedAt: value.policyUpdatedAt };
  }
  if ((value.policy != null && !policy) || value.policyUpdatedAt != null) return null;
  return { managed: false, policy, policyUpdatedAt: null };
}

function getApiOrigin(): string {
  return new URL(BASE_URL).origin;
}

function cacheKey(accountId: string): string {
  return `openwhispr.provider-policy.v1.${encodeURIComponent(getApiOrigin())}.${encodeURIComponent(accountId)}`;
}

// Provider keys and workflow settings survive sign-out, so the last managed
// account's policy keeps applying until another account replaces it or every
// provider key is reset.
function signedOutAccountKey(): string {
  return `openwhispr.provider-policy.v1.${encodeURIComponent(getApiOrigin())}.signed-out-account`;
}

function forgetSignedOutAccount(): void {
  try {
    localStorage.removeItem(signedOutAccountKey());
  } catch {
    // Nothing more to do: a failed removal keeps the stricter policy.
  }
}

subscribeProviderCredentialChanges((reference): void => {
  if (reference === null) forgetSignedOutAccount();
});

function readCache(accountId: string): PolicyCache {
  const existing = snapshots.get(accountId);
  if (existing) return existing;
  try {
    const raw = localStorage.getItem(cacheKey(accountId));
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (
      isRecord(parsed) &&
      parsed.version === 1 &&
      parsed.accountId === accountId &&
      parsed.apiOrigin === getApiOrigin() &&
      typeof parsed.requiresManagedPolicy === 'boolean'
    ) {
      const data = parsePolicyData(parsed.data);
      if (data || parsed.requiresManagedPolicy) {
        const cached = { data, requiresManagedPolicy: parsed.requiresManagedPolicy };
        snapshots.set(accountId, cached);
        return cached;
      }
    }
  } catch {
    // An unreadable cache never grants permission; a verified network response can still resolve it.
  }
  return { data: null, requiresManagedPolicy: false };
}

function writeCache(identity: PolicyIdentity, cached: PolicyCache): void {
  const { accountId } = identity;
  // An automatic anonymous session must never lift a restriction.
  if (!identity.user?.isAnonymous) {
    try {
      if (cached.data?.managed || cached.requiresManagedPolicy)
        localStorage.setItem(signedOutAccountKey(), accountId);
      else localStorage.removeItem(signedOutAccountKey());
    } catch {
      // Unwritable storage leaves the previous signed-out policy in place.
    }
  }
  snapshots.set(accountId, cached);
  try {
    localStorage.setItem(
      cacheKey(accountId),
      JSON.stringify({
        version: 1,
        accountId,
        apiOrigin: getApiOrigin(),
        ...cached,
      }),
    );
  } catch {
    // Keep the verified session snapshot if device persistence is unavailable.
  }
  for (const listener of policyListeners) {
    try {
      listener();
    } catch {
      // A listener never stops the policy from being saved or the others from hearing it.
    }
  }
}

function identityIsCurrent(identity: PolicyIdentity): boolean {
  const current = useAuthStore.getState();
  return (
    !current.isGuest &&
    current.user === identity.user &&
    current.user?.id === identity.accountId &&
    current.sessionCookie === identity.sessionCookie
  );
}

function toInferencePolicy(data: PolicyData): InferencePolicy {
  if (!data.managed) return { status: 'unmanaged' };
  if (!data.policy) return { status: 'pending' };
  return {
    status: 'managed',
    transcription: data.policy.transcription,
    llm: data.policy.llm,
    agentEnabled: data.policy.features.agentEnabled,
  };
}

function fallbackPolicy(accountId: string): InferencePolicy {
  const cached = readCache(accountId);
  if (!cached.data || (cached.requiresManagedPolicy && !cached.data.managed))
    return { status: 'pending' };
  return toInferencePolicy(cached.data);
}

function markManagedPolicyRequired(identity: PolicyIdentity): void {
  const cached = readCache(identity.accountId);
  if (!cached.data?.managed) writeCache(identity, { ...cached, requiresManagedPolicy: true });
}

function signedOutPolicy(): InferencePolicy | null {
  let accountId: string | null;
  try {
    accountId = localStorage.getItem(signedOutAccountKey());
  } catch {
    return { status: 'pending' };
  }
  return accountId ? fallbackPolicy(accountId) : null;
}

async function fetchPolicy(identity: PolicyIdentity): Promise<InferencePolicy> {
  const controller = new AbortController();
  const timeout = setTimeout((): void => controller.abort(), 10_000);
  try {
    const response = await api.get<unknown>('/api/workspace-policy', {
      headers: { 'x-openwhispr-policy-version': '1' },
      signal: controller.signal,
    });
    if (!identityIsCurrent(identity)) return logPolicy('identity_changed', { status: 'pending' });
    const rawData = isRecord(response) ? response.data : null;
    const data = parsePolicyData(rawData);
    if (!data) {
      if (isRecord(rawData) && rawData.managed === true) markManagedPolicyRequired(identity);
      return logPolicy('parse_failed', fallbackPolicy(identity.accountId), {
        managed: isRecord(rawData) && rawData.managed === true,
        has_context: rawData !== null,
      });
    }
    const current = readCache(identity.accountId).data;
    // Match desktop: last-good managed policies do not expire during an outage, and
    // a lagging server replica cannot roll a policy back to an older revision.
    if (
      current?.managed &&
      data.managed &&
      current.policyUpdatedAt &&
      data.policyUpdatedAt &&
      parsePolicyTimestamp(data.policyUpdatedAt) < parsePolicyTimestamp(current.policyUpdatedAt)
    ) {
      return logPolicy('older_ignored', toInferencePolicy(current));
    }
    writeCache(identity, { data, requiresManagedPolicy: false });
    return logPolicy('server', toInferencePolicy(data));
  } catch (error: unknown) {
    if (!identityIsCurrent(identity)) return logPolicy('identity_changed', { status: 'pending' });
    if (isRecord(error) && error.code === 'POLICY_UNRESOLVABLE')
      markManagedPolicyRequired(identity);
    return logPolicy('error_fallback', fallbackPolicy(identity.accountId), {
      code: isRecord(error) && typeof error.code === 'string' ? error.code : undefined,
      status_code: isRecord(error) && typeof error.status === 'number' ? error.status : undefined,
      aborted: isRecord(error) && error.name === 'AbortError',
    });
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * The last policy this phone fetched or saved for whoever is signed in, without asking the server:
 * for decisions that can't wait on the network (the bubble's hold menu, a route snapshot). Nothing
 * saved yet reads as `pending`, never as a refusal.
 */
export function peekProviderPolicy(): InferencePolicy {
  const current = useAuthStore.getState();
  if (current.isGuest || !current.user) return signedOutPolicy() ?? { status: 'unmanaged' };
  if (current.user.isAnonymous) {
    const remembered = signedOutPolicy();
    if (remembered) return remembered;
  }
  return fallbackPolicy(current.user.id);
}

export async function getProviderPolicy(): Promise<InferencePolicy> {
  const current = useAuthStore.getState();
  if (current.isGuest || !current.user) return signedOutPolicy() ?? { status: 'unmanaged' };
  if (current.user.isAnonymous) {
    const remembered = signedOutPolicy();
    if (remembered) return remembered;
  }
  const identity: PolicyIdentity = {
    accountId: current.user.id,
    user: current.user,
    sessionCookie: current.sessionCookie,
  };
  const pending = inFlight.get(identity.accountId);
  if (
    pending &&
    pending.identity.user === identity.user &&
    pending.identity.sessionCookie === identity.sessionCookie
  )
    return pending.promise;
  const promise = fetchPolicy(identity).finally((): void => {
    if (inFlight.get(identity.accountId)?.promise === promise) inFlight.delete(identity.accountId);
  });
  inFlight.set(identity.accountId, { identity, promise });
  return promise;
}
