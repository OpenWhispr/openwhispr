import {
  isPromptUnsupportedResponse,
  requestProviderFileNative,
  requestProviderNative,
} from '../NativeProviderTransport';
import { getProviderCredentialReference } from '../ProviderCredentials';
import { createProviderExecution } from '../ProviderExecution';
const mockRequest = jest.fn();
const mockCancel = jest.fn();
jest.mock('../../../../modules/background-uploader/src', () => ({
  BackgroundUploader: {
    requestProvider: (...args: unknown[]) => mockRequest(...args),
    cancelProviderRequest: (...args: unknown[]) => mockCancel(...args),
  },
}));
// Hermes has no DOMException global; run the abort paths the way the device does.
const nodeDOMException = globalThis.DOMException;
beforeAll(() => {
  delete (globalThis as { DOMException?: unknown }).DOMException;
});
afterAll(() => {
  globalThis.DOMException = nodeDOMException;
});
beforeEach(() => jest.clearAllMocks());
it.each(['json', 'file'])(
  'rejects a late successful %s response after cancellation',
  async (kind) => {
    const controller = new AbortController();
    mockRequest.mockImplementation(async () => {
      controller.abort();
      return { status: 200, body: '{}', url: 'https://api.example.com', headers: {} };
    });
    const result =
      kind === 'json'
        ? requestProviderNative('https://api.example.com', { signal: controller.signal })
        : requestProviderFileNative({
            url: 'https://api.example.com',
            fileUri: 'file://audio.wav',
            fileFieldName: 'file',
            fileMimeType: 'audio/wav',
            fileName: 'audio.wav',
            parameters: {},
            headers: {},
            signal: controller.signal,
          });
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockCancel).toHaveBeenCalled();
  },
);
it.each(['json', 'file'])('sends the 300 second provider timeout for %s requests', async (kind) => {
  mockRequest.mockResolvedValue({
    status: 200,
    body: '{}',
    url: 'https://api.example.com',
    headers: {},
  });
  if (kind === 'json') await requestProviderNative('https://api.example.com', { method: 'GET' });
  else
    await requestProviderFileNative({
      url: 'https://api.example.com',
      fileUri: 'file://audio.wav',
      fileFieldName: 'file',
      fileMimeType: 'audio/wav',
      fileName: 'audio.wav',
      parameters: {},
      headers: {},
    });
  expect(mockRequest).toHaveBeenCalledWith(expect.objectContaining({ timeoutSeconds: 300 }));
});

it('tracks native promptUnsupported signal on redacted 400 responses and drives custom retry', async () => {
  mockRequest
    .mockResolvedValueOnce({
      status: 400,
      body: '',
      url: 'https://lan.example/v1/audio/transcriptions',
      headers: {},
      promptUnsupported: true,
    })
    .mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ text: 'native redacted retry ok' }),
      url: 'https://lan.example/v1/audio/transcriptions',
      headers: { 'content-type': 'application/json' },
      promptUnsupported: false,
    })
    .mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ text: 'native cached ok' }),
      url: 'https://lan.example/v1/audio/transcriptions',
      headers: { 'content-type': 'application/json' },
    });

  const probe = await requestProviderFileNative({
    url: 'https://lan.example/v1/audio/transcriptions',
    fileUri: 'file:///audio.m4a',
    fileFieldName: 'file',
    fileMimeType: 'audio/m4a',
    fileName: 'audio.m4a',
    parameters: { model: 'local-stt', prompt: 'OpenWhispr' },
    headers: {},
  });
  expect(probe.status).toBe(400);
  expect(await probe.text()).toBe('');
  expect(isPromptUnsupportedResponse(probe)).toBe(true);

  const okProbe = await requestProviderFileNative({
    url: 'https://lan.example/v1/audio/transcriptions',
    fileUri: 'file:///audio.m4a',
    fileFieldName: 'file',
    fileMimeType: 'audio/m4a',
    fileName: 'audio.m4a',
    parameters: { model: 'local-stt' },
    headers: {},
  });
  expect(isPromptUnsupportedResponse(okProbe)).toBe(false);

  // Full native -> ProviderExecution retry & cache flow with redacted 400 body.
  mockRequest.mockReset();
  mockRequest
    .mockResolvedValueOnce({
      status: 400,
      body: '',
      url: 'https://lan.example/v1/audio/transcriptions',
      headers: {},
      promptUnsupported: true,
    })
    .mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ text: 'native retry ok' }),
      url: 'https://lan.example/v1/audio/transcriptions',
      headers: { 'content-type': 'application/json' },
      promptUnsupported: false,
    })
    .mockResolvedValueOnce({
      status: 200,
      body: JSON.stringify({ text: 'native cached ok' }),
      url: 'https://lan.example/v1/audio/transcriptions',
      headers: { 'content-type': 'application/json' },
      promptUnsupported: false,
    });

  const execution = createProviderExecution({
    getCredential: async () => ({ apiKey: 'synthetic-key' }),
    fileSize: async () => 1024,
    request: requestProviderNative,
    requestFile: requestProviderFileNative,
  });
  const aliasRoute = {
    mode: 'providers' as const,
    scope: 'dictation' as const,
    providerId: 'custom' as const,
    modelId: 'local-stt',
    endpoint: 'https://lan.example/v1',
    credentialRef: await getProviderCredentialReference('custom', 'https://lan.example/v1'),
  };

  await expect(
    execution.transcribeWithProvider({
      route: aliasRoute,
      audioUri: 'file:///audio.m4a',
      prompt: 'OpenWhispr',
    }),
  ).resolves.toMatchObject({ text: 'native retry ok' });

  await expect(
    execution.transcribeWithProvider({
      route: aliasRoute,
      audioUri: 'file:///audio.m4a',
      prompt: 'OpenWhispr',
    }),
  ).resolves.toMatchObject({ text: 'native cached ok' });

  expect(mockRequest.mock.calls.map(([arg]) => arg.parameters.prompt)).toEqual([
    'OpenWhispr',
    undefined,
    undefined,
  ]);
});
