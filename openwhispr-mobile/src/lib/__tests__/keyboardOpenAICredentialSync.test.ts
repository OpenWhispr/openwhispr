import { startKeyboardOpenAIKeySync } from '@/lib/keyboardOpenAICredentialSync';
import { AppGroupStorage } from '../../../modules/app-group-storage/src';

const mockWrite = jest.fn((_value: string | null) => true);
const mockGet = jest.fn();
let mockCredentialsChanged: ((reference: string | null) => void) | undefined;

jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: {
    supportsKeyboardDirectOpenAI: true,
    setKeyboardOpenAICredential: (value: string | null) => mockWrite(value),
  },
}));
jest.mock('@/lib/accountAccess', () => ({ requiresRealAccount: (user: unknown) => !user }));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredential: (...args: unknown[]) => mockGet(...args),
  subscribeProviderCredentialChanges: (listener: (reference: string | null) => void) => {
    mockCredentialsChanged = listener;
    return () => {
      mockCredentialsChanged = undefined;
    };
  },
}));

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const key = (userId: string, apiKey: string) => JSON.stringify({ userId, apiKey });

function deferredKey() {
  let resolve!: (value: { apiKey: string }) => void;
  mockGet.mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  return (apiKey: string) => resolve({ apiKey });
}

beforeEach(() => {
  mockWrite.mockClear().mockReturnValue(true);
  mockGet.mockReset();
  AppGroupStorage.supportsKeyboardDirectOpenAI = true;
});

it('shares the key once, without removing it first, and withdraws it when the route ends', async () => {
  mockGet.mockResolvedValue({ apiKey: 'fixture-key' });
  const sync = startKeyboardOpenAIKeySync();
  sync.share('u1');
  sync.share('u1');
  await flush();
  expect(mockWrite.mock.calls).toEqual([[key('u1', 'fixture-key')]]);
  expect(mockGet).toHaveBeenCalledTimes(1);
  sync.share(null);
  expect(mockWrite).toHaveBeenLastCalledWith(null);
  sync.stop();
});

it('withdraws a key an earlier launch left once nothing sends to OpenAI', () => {
  const sync = startKeyboardOpenAIKeySync();
  sync.share(null);
  expect(mockWrite.mock.calls).toEqual([[null]]);
  expect(mockGet).not.toHaveBeenCalled();
  sync.stop();
});

it('replaces a changed key, never writing the old one after it', async () => {
  const resolveOld = deferredKey();
  mockGet.mockResolvedValue({ apiKey: 'fixture-new' });
  const sync = startKeyboardOpenAIKeySync();
  sync.share('u1');
  mockCredentialsChanged?.('provider.groq');
  expect(mockWrite).not.toHaveBeenCalled();
  mockCredentialsChanged?.('provider.openai');
  resolveOld('fixture-old');
  await flush();
  expect(mockWrite.mock.calls).toEqual([[null], [key('u1', 'fixture-new')]]);
  sync.stop();
});

it('binds the key to the current owner and ignores a late read for the last one', async () => {
  const resolveGuest = deferredKey();
  mockGet.mockResolvedValue({ apiKey: 'fixture-account' });
  const sync = startKeyboardOpenAIKeySync();
  sync.share('device:keyboard-openai');
  sync.share('u1');
  resolveGuest('fixture-guest');
  await flush();
  expect(mockWrite.mock.calls).toEqual([[null], [key('u1', 'fixture-account')]]);
  sync.stop();
});

it('tries again on the next call after a failed read or write', async () => {
  mockGet.mockRejectedValueOnce(new Error('locked')).mockResolvedValue({ apiKey: 'fixture-key' });
  const sync = startKeyboardOpenAIKeySync();
  sync.share('u1');
  await flush();
  expect(mockWrite).not.toHaveBeenCalled();

  mockWrite.mockReturnValueOnce(false);
  sync.share('u1');
  await flush();
  sync.share('u1');
  await flush();
  sync.share('u1');
  await flush();
  expect(mockWrite.mock.calls).toEqual([[key('u1', 'fixture-key')], [key('u1', 'fixture-key')]]);
  sync.stop();
});

it('touches nothing on a native build without the shared key', () => {
  AppGroupStorage.supportsKeyboardDirectOpenAI = false;
  mockCredentialsChanged = undefined;
  const sync = startKeyboardOpenAIKeySync();
  sync.share('u1');
  sync.share(null);
  expect(mockCredentialsChanged).toBeUndefined();
  expect(mockGet).not.toHaveBeenCalled();
  expect(mockWrite).not.toHaveBeenCalled();
  sync.stop();
});

it('re-syncs on reset-all-keys signal and clears when no OpenAI key is stored', async () => {
  mockGet.mockResolvedValueOnce({ apiKey: 'fixture-key' }).mockResolvedValueOnce(null);
  const sync = startKeyboardOpenAIKeySync();
  sync.share('u1');
  await flush();
  mockCredentialsChanged?.(null);
  await flush();
  expect(mockWrite.mock.calls).toEqual([[key('u1', 'fixture-key')], [null], [null]]);
  sync.stop();
});

it('retries a failed withdrawal on the next share(null) call', () => {
  mockWrite.mockReturnValueOnce(false).mockReturnValueOnce(true);
  const sync = startKeyboardOpenAIKeySync();
  sync.share(null);
  sync.share(null);
  expect(mockWrite.mock.calls).toEqual([[null], [null]]);
  sync.stop();
});

it('ignores an in-flight read that resolves after stop()', async () => {
  const resolveLate = deferredKey();
  const sync = startKeyboardOpenAIKeySync();
  sync.share('u1');
  sync.stop();
  resolveLate('late-key');
  await flush();
  expect(mockWrite).not.toHaveBeenCalled();
});

it('re-shares when a key is saved after an earlier read or write failed', async () => {
  mockGet.mockRejectedValueOnce(new Error('locked')).mockResolvedValue({ apiKey: 'fixture-saved' });
  const sync = startKeyboardOpenAIKeySync();
  sync.share('u1');
  await flush();
  expect(mockWrite).not.toHaveBeenCalled();

  mockCredentialsChanged?.('provider.openai');
  await flush();
  expect(mockWrite.mock.calls).toEqual([[null], [key('u1', 'fixture-saved')]]);
  sync.stop();
});
