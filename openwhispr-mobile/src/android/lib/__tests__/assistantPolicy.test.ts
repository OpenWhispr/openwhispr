const mockPeek = jest.fn();
const mockGet = jest.fn();
jest.mock('@/android/shared/services/providers/ProviderPolicy', () => ({
  peekProviderPolicy: () => mockPeek(),
  getProviderPolicy: () => mockGet(),
  subscribeProviderPolicy: () => () => undefined,
}));

import {
  assistantOffByWorkspace,
  assistantOffInPolicy,
  refreshAssistantPolicy,
} from '@/android/lib/assistantPolicy';

const managed = (agentEnabled: boolean) => ({
  status: 'managed' as const,
  transcription: { allowedModes: ['openwhispr'], allowedByokProviders: [] },
  llm: { allowedModes: ['openwhispr'], allowedByokProviders: [] },
  agentEnabled,
});

beforeEach(() => {
  jest.useRealTimers();
  mockPeek.mockReset();
  mockGet.mockReset();
});

it('only a received managed policy with the assistant off turns it off', () => {
  expect(assistantOffInPolicy(managed(false))).toBe(true);
  expect(assistantOffInPolicy(managed(true))).toBe(false);
  expect(assistantOffInPolicy({ status: 'unmanaged' })).toBe(false);
  // Not fetched yet, or offline with nothing saved: the Assistant stays.
  expect(assistantOffInPolicy({ status: 'pending' })).toBe(false);
});

it('reads the policy saved on the phone, and an unreadable one never blocks', () => {
  mockPeek.mockReturnValue(managed(false));
  expect(assistantOffByWorkspace()).toBe(true);
  mockPeek.mockImplementation(() => {
    throw new Error('storage');
  });
  expect(assistantOffByWorkspace()).toBe(false);
});

it('takes the fresh policy over the saved one', async () => {
  mockPeek.mockReturnValue(managed(true));
  mockGet.mockResolvedValue(managed(false));
  await expect(refreshAssistantPolicy()).resolves.toBe(true);
});

it('falls back to the saved policy when the server answers pending or fails', async () => {
  mockPeek.mockReturnValue(managed(false));
  mockGet.mockResolvedValue({ status: 'pending' });
  await expect(refreshAssistantPolicy()).resolves.toBe(true);
  mockGet.mockRejectedValue(new Error('offline'));
  await expect(refreshAssistantPolicy()).resolves.toBe(true);
});

it('waits at most the given time for a slow server', async () => {
  jest.useFakeTimers();
  mockPeek.mockReturnValue({ status: 'unmanaged' });
  mockGet.mockReturnValue(new Promise(() => undefined));
  const result = refreshAssistantPolicy(1500);
  jest.advanceTimersByTime(1500);
  await expect(result).resolves.toBe(false);
});
