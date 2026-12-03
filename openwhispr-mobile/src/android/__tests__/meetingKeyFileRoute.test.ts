import { meetingKeyFileRoute } from '../providers/liveMeeting';

let mockMeeting: Record<string, string> | undefined;
jest.mock('@/android/store/useConfigStore', () => ({
  useConfigStore: { getState: () => ({ config: { inference: { meeting: mockMeeting } } }) },
}));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredential: jest.fn(),
  getProviderCredentialReference: async (id: string) => `provider.${id}`,
}));

it('has no route without a key saved for meetings', async () => {
  mockMeeting = { mode: 'openwhispr' };
  await expect(meetingKeyFileRoute()).resolves.toBeNull();
});

it('keeps the live model when it also takes files', async () => {
  mockMeeting = { mode: 'providers', providerId: 'deepgram', modelId: 'nova-3' };
  await expect(meetingKeyFileRoute()).resolves.toMatchObject({
    mode: 'providers',
    scope: 'upload',
    providerId: 'deepgram',
    modelId: 'nova-3',
    credentialRef: 'provider.deepgram',
  });
});

it.each(['openai', 'deepgram', 'assemblyai'])(
  'sends a %s meeting through the same key on a model for files',
  async (providerId) => {
    mockMeeting = { mode: 'providers', providerId, modelId: 'some-live-model' };
    const route = await meetingKeyFileRoute();
    expect(route).toMatchObject({ mode: 'providers', scope: 'upload', providerId });
    expect(route?.modelId).toBeTruthy();
    expect(route?.modelId).not.toBe('some-live-model');
  },
);
