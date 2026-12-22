import { startKeyboardOpenAICredentialSync } from '@/lib/keyboardOpenAICredentialSync';

const mockWrite = jest.fn((_value: string | null) => true);
const mockGet = jest.fn();
let mockCredentialsChanged: ((ref: string | null) => void) | undefined;
let mockUser: { id: string } | null = null;
let mockRoute: 'openai' | 'cloud' = 'openai';
let mockAuthChanged: (() => void) | undefined;
let mockConfigChanged: (() => void) | undefined;

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    supportsKeyboardDirectOpenAI: true,
    setKeyboardOpenAICredential: (value: string | null) => mockWrite(value),
  },
}));
jest.mock('@/lib/keyboardDirectSetting', () => ({ keyboardDirectDictationEnabled: () => true }));
jest.mock('@/lib/accountAccess', () => ({ requiresRealAccount: (user: unknown) => !user }));
jest.mock('@/lib/inferenceRouting', () => ({
  snapshotTranscriptionJob: () =>
    mockRoute === 'cloud'
      ? { provider: 'cloud' }
      : {
          provider: 'byok',
          inferenceRoute: {
            mode: 'providers',
            scope: 'dictation',
            providerId: 'openai',
            endpoint: 'https://api.openai.com/v1',
            credentialRef: 'provider.openai',
            modelId: 'gpt-4o-transcribe',
          },
        },
}));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredential: (...args: unknown[]) => mockGet(...args),
  subscribeProviderCredentialChanges: (listener: (ref: string | null) => void) => {
    mockCredentialsChanged = listener;
    return () => {
      mockCredentialsChanged = undefined;
    };
  },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => ({ user: mockUser }),
    subscribe: (fn: () => void) => {
      mockAuthChanged = fn;
      return () => {
        mockAuthChanged = undefined;
      };
    },
  },
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => ({ config: {} }),
    subscribe: (fn: () => void) => {
      mockConfigChanged = fn;
      return () => {
        mockConfigChanged = undefined;
      };
    },
  },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { subscribe: () => () => {} },
}));

async function flush() {
  await Promise.resolve();
  await Promise.resolve();
}

beforeEach(() => {
  mockWrite.mockClear();
  mockGet.mockReset();
  mockRoute = 'openai';
  mockUser = null;
});

it('shares only the key for the explicit OpenAI selection and revokes before switching routes', async () => {
  mockGet.mockResolvedValue({ apiKey: 'fixture-key' });
  const stop = startKeyboardOpenAICredentialSync();
  expect(mockWrite).toHaveBeenLastCalledWith(null);
  await flush();
  expect(mockWrite).toHaveBeenLastCalledWith(
    JSON.stringify({ userId: 'device:keyboard-openai', apiKey: 'fixture-key' }),
  );
  mockRoute = 'cloud';
  mockConfigChanged?.();
  expect(mockWrite).toHaveBeenLastCalledWith(null);
  stop();
});

it('does not reintroduce a stale key when a newer credential event revokes it', async () => {
  let resolve!: (value: { apiKey: string }) => void;
  mockGet
    .mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    )
    .mockResolvedValue(null);
  const stop = startKeyboardOpenAICredentialSync();
  mockCredentialsChanged?.('provider.openai');
  resolve({ apiKey: 'fixture-old-key' });
  await flush();
  expect(mockWrite.mock.calls).toEqual([[null], [null]]);
  stop();
});

it('binds a credential to the current account and ignores late guest reads', async () => {
  let resolve!: (value: { apiKey: string }) => void;
  mockGet
    .mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    )
    .mockResolvedValue({ apiKey: 'fixture-account' });
  const stop = startKeyboardOpenAICredentialSync();
  mockUser = { id: 'user-1' };
  mockAuthChanged?.();
  resolve({ apiKey: 'fixture-guest' });
  await flush();
  expect(mockWrite.mock.calls).toEqual([
    [null],
    [null],
    [JSON.stringify({ userId: 'user-1', apiKey: 'fixture-account' })],
  ]);
  stop();
});
