import type { InferencePolicy } from '@/android/providers/mobileProviders';

const mockGet = jest.fn();
const mockAuthState = {
  user: { id: 'user-1' } as { id: string; isAnonymous?: boolean } | null,
  isGuest: false,
  sessionCookie: 'cookie' as string | null,
};
const stored = new Map<string, string>();

jest.mock('expo-sqlite/localStorage/install', () => ({}));
jest.mock('@/android/lib/apiClient', () => ({
  BASE_URL: 'https://api.openwhispr.test',
  api: { get: (...args: unknown[]): Promise<unknown> => mockGet(...args) },
}));
jest.mock('@/android/store/useAuthStore', () => ({
  useAuthStore: { getState: (): typeof mockAuthState => mockAuthState },
}));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  subscribeProviderCredentialChanges: (): (() => void) => (): void => {},
}));

// Hermes parses ISO 8601 but not Postgres' "YYYY-MM-DD HH:MM:SS.ffffff+00" text form.
const nodeParse = Date.parse;
const hermesParse = (value: string): number =>
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?(Z|[+-]\d{2}:\d{2})$/.test(value)
    ? nodeParse(value)
    : NaN;

function managedEnvelope(updatedAt: string): unknown {
  return {
    data: {
      managed: true,
      policyUpdatedAt: updatedAt,
      policy: {
        version: 1,
        transcription: {
          allowedModes: ['openwhispr', 'providers'],
          allowedByokProviders: ['openai'],
        },
        llm: { allowedModes: ['openwhispr', 'providers'], allowedByokProviders: ['openai'] },
        features: { agentEnabled: true },
      },
    },
  };
}

let getProviderPolicy: () => Promise<InferencePolicy>;
let parsePolicyTimestamp: (value: string) => number;

beforeEach(() => {
  jest.resetModules();
  stored.clear();
  mockGet.mockReset();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string): string | null => stored.get(key) ?? null,
      setItem: (key: string, value: string): void => {
        stored.set(key, value);
      },
      removeItem: (key: string): void => {
        stored.delete(key);
      },
    },
  });
  jest.spyOn(Date, 'parse').mockImplementation(hermesParse);
  ({ getProviderPolicy, parsePolicyTimestamp } =
    require('../ProviderPolicy') as typeof import('../ProviderPolicy'));
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('resolves a managed policy whose timestamp is in Postgres text form', async () => {
  mockGet.mockResolvedValue(managedEnvelope('2026-11-27 13:40:12.345678+00'));
  await expect(getProviderPolicy()).resolves.toEqual({
    status: 'managed',
    transcription: { allowedModes: ['openwhispr', 'providers'], allowedByokProviders: ['openai'] },
    llm: { allowedModes: ['openwhispr', 'providers'], allowedByokProviders: ['openai'] },
    agentEnabled: true,
  });
});

test('an older Postgres-form revision cannot roll back a newer cached policy', async () => {
  mockGet.mockResolvedValueOnce(managedEnvelope('2026-11-27 13:40:12.5+00'));
  await getProviderPolicy();
  const older = managedEnvelope('2026-11-27 13:40:12.4+00') as {
    data: { policy: { features: { agentEnabled: boolean } } };
  };
  older.data.policy.features.agentEnabled = false;
  mockGet.mockResolvedValueOnce(older);
  await expect(getProviderPolicy()).resolves.toMatchObject({ agentEnabled: true });
});

test('parses the timestamp forms the API and desktop use', () => {
  const instant = nodeParse('2026-11-27T13:40:12.345Z');
  expect(parsePolicyTimestamp('2026-11-27 13:40:12.345678+00')).toBe(instant);
  expect(parsePolicyTimestamp('2026-11-27 15:40:12.345+02:00')).toBe(instant);
  expect(parsePolicyTimestamp('2026-11-27T13:40:12.345Z')).toBe(instant);
  expect(parsePolicyTimestamp('2026-08-05 00:00:00+00')).toBe(nodeParse('2026-08-05T00:00:00Z'));
  expect(Number.isFinite(parsePolicyTimestamp('invalid'))).toBe(false);
});
