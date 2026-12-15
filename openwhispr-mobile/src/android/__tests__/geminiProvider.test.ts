import { useConfigStore } from '@/store/useConfigStore';
import { geminiTextProvider, geminiTranscriptionProvider } from '../providers/gemini';
import { checkProviderKey } from '../settings/keyCheck';
import { providerModels, startingModel } from '../settings/ownKey';
import {
  createProviderExecution,
  type ProviderExecutionDependencies,
} from '@/services/providers/ProviderExecution.android';
import '../providers/register';

const mockRead = jest.fn(async (_uri: string, _options: object) => 'QUJD');
jest.mock('expo-file-system/legacy', () => ({
  EncodingType: { Base64: 'base64' },
  readAsStringAsync: (uri: string, options: object) => mockRead(uri, options),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: require('zustand').create(() => ({ config: {} })),
}));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredentialReference: async (id: string) => `provider.${id}`,
  getProviderCredential: async () => ({ apiKey: 'gemini-key' }),
  subscribeProviderCredentialChanges: () => () => undefined,
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

let fetchMock: jest.Mock;
const originalFetch = global.fetch;
beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock as never;
  mockRead.mockClear();
  useConfigStore.setState({ config: {} } as never);
});
afterAll(() => {
  global.fetch = originalFetch;
});

const sent = (call = 0) => {
  const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return {
    url,
    headers: init.headers as Record<string, string>,
    body: JSON.parse(String(init.body)),
  };
};

const answer = (text: string, finishReason = 'STOP') =>
  json({ candidates: [{ finishReason, content: { parts: [{ text }] } }] });

const textInput = {
  apiKey: 'gemini-key',
  systemPrompt: 'Clean up the transcript.',
  messages: [
    { role: 'user' as const, content: 'first' },
    { role: 'assistant' as const, content: 'reply' },
    { role: 'user' as const, content: 'um so hello there' },
  ],
};

describe('Gemini text', () => {
  test('sends the conversation to generateContent with the key in x-goog-api-key', async () => {
    fetchMock.mockResolvedValueOnce(answer('So, hello there.'));
    await expect(
      geminiTextProvider.complete({ ...textInput, modelId: 'gemini-3.8-flash', scope: 'notes' }),
    ).resolves.toBe('So, hello there.');
    const { url, headers, body } = sent();
    expect(url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent',
    );
    expect(headers['x-goog-api-key']).toBe('gemini-key');
    expect(headers.Authorization).toBeUndefined();
    expect(body).toEqual({
      systemInstruction: { parts: [{ text: 'Clean up the transcript.' }] },
      contents: [
        { role: 'user', parts: [{ text: 'first' }] },
        { role: 'model', parts: [{ text: 'reply' }] },
        { role: 'user', parts: [{ text: 'um so hello there' }] },
      ],
    });
  });

  test.each([
    ['gemini-3.5-flash-lite', 'minimal'],
    ['gemini-3.1-flash-lite', 'minimal'],
    ['gemini-3-flash-preview', 'minimal'],
    ['gemini-3.8-flash', 'low'],
    ['gemini-4-carbon', 'low'],
  ])('cleanup on %s thinks at its lowest level (%s)', async (modelId, level) => {
    fetchMock.mockResolvedValueOnce(answer('ok'));
    await geminiTextProvider.complete({ ...textInput, modelId, scope: 'cleanup' });
    expect(sent().body.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: level, includeThoughts: false },
    });
  });

  test.each(['gemini-3-flash-preview', 'gemini-3.1-flash-lite'] as const)(
    'honors explicit reasoningEffort on %s and omits thinkingConfig on Auto Assistant',
    async (modelId) => {
      fetchMock.mockImplementation(async () => answer('ok'));
      await geminiTextProvider.complete({
        ...textInput,
        modelId,
        scope: 'cleanup',
        reasoningEffort: 'medium',
      });
      expect(sent(0).body.generationConfig).toEqual({
        thinkingConfig: { thinkingLevel: 'medium', includeThoughts: false },
      });

      await geminiTextProvider.complete({
        ...textInput,
        modelId,
        scope: 'agent',
        reasoningEffort: 'high',
      });
      expect(sent(1).body.generationConfig).toEqual({
        thinkingConfig: { thinkingLevel: 'high', includeThoughts: false },
      });

      await geminiTextProvider.complete({
        ...textInput,
        modelId,
        scope: 'agent',
      });
      expect(sent(2).body.generationConfig).toBeUndefined();
      fetchMock.mockReset();
    },
  );

  test('leaves thought parts out of the answer', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: 'thinking…', thought: true }, { text: 'Answer.' }] },
          },
        ],
      }),
    );
    await expect(
      geminiTextProvider.complete({ ...textInput, modelId: 'gemini-3.8-flash', scope: 'agent' }),
    ).resolves.toBe('Answer.');
  });

  test.each([
    ['MAX_TOKENS', 'PROVIDER_RESPONSE_TRUNCATED'],
    ['SAFETY', 'PROVIDER_RESPONSE_INVALID'],
  ])('a reply that ended with %s is never used', async (reason, code) => {
    fetchMock.mockResolvedValueOnce(answer('half a', reason));
    await expect(
      geminiTextProvider.complete({ ...textInput, modelId: 'gemini-3.8-flash', scope: 'cleanup' }),
    ).rejects.toMatchObject({ code });
  });

  test('a blocked prompt with no candidates is an invalid response', async () => {
    fetchMock.mockResolvedValueOnce(json({ promptFeedback: { blockReason: 'SAFETY' } }));
    await expect(
      geminiTextProvider.complete({ ...textInput, modelId: 'gemini-3.8-flash', scope: 'cleanup' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
  });

  test('a 400 API_KEY_INVALID is a rejected key; other 400s stay request failures', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ error: { code: 400, details: [{ reason: 'API_KEY_INVALID' }] } }, 400),
    );
    await expect(
      geminiTextProvider.complete({ ...textInput, modelId: 'gemini-3.8-flash', scope: 'cleanup' }),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' });
    fetchMock.mockResolvedValueOnce(json({ error: { code: 400 } }, 400));
    await expect(
      geminiTextProvider.complete({ ...textInput, modelId: 'gemini-3.8-flash', scope: 'cleanup' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
  });

  test('a rate limit keeps its own code', async () => {
    fetchMock.mockResolvedValueOnce(json({}, 429));
    await expect(
      geminiTextProvider.complete({ ...textInput, modelId: 'gemini-3.8-flash', scope: 'cleanup' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
  });
});

describe('Gemini transcription', () => {
  const transcribe = (overrides: object = {}) =>
    geminiTranscriptionProvider.transcribe({
      apiKey: 'gemini-key',
      modelId: 'gemini-3.5-transcribe',
      audioUri: 'file:///recording.mp3',
      mimeType: 'audio/mpeg',
      language: 'en',
      prompt: 'OpenWhispr, Gizmo',
      ...overrides,
    });

  test('sends the audio inline to the Interactions API, kept off Google’s servers', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'completed', output_text: ' Hello there. ' }));
    await expect(transcribe()).resolves.toEqual({ text: 'Hello there.', duration: 0 });
    expect(mockRead).toHaveBeenCalledWith('file:///recording.mp3', { encoding: 'base64' });
    const { url, headers, body } = sent();
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions');
    expect(headers['x-goog-api-key']).toBe('gemini-key');
    expect(body).toEqual({
      model: 'gemini-3.5-transcribe',
      input: [{ type: 'audio', data: 'QUJD', mime_type: 'audio/mp3' }],
      store: false,
      generation_config: {
        transcription_config: {
          language_codes: ['en'],
          custom_vocabulary: ['OpenWhispr', 'Gizmo'],
        },
      },
    });
  });

  test('auto-detects the language and sends no config when there is nothing to set', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'completed', output_text: 'Hola.' }));
    await transcribe({ language: 'auto', prompt: undefined, mimeType: 'audio/m4a', modelId: '' });
    const { body } = sent();
    expect(body.model).toBe('gemini-transcribe-1');
    expect(body.generation_config).toBeUndefined();
    expect(body.input[0].mime_type).toBe('audio/m4a');
  });

  test.each(['gemini-transcribe-live-1', 'gemini-3.5-transcribe-live'])(
    'maps %s to gemini-transcribe-1 on batch fallback or retry',
    async (liveModel) => {
      fetchMock.mockResolvedValueOnce(json({ status: 'completed', output_text: 'Recovered.' }));
      await expect(transcribe({ modelId: liveModel })).resolves.toEqual({
        text: 'Recovered.',
        duration: 0,
      });
      expect(sent().body.model).toBe('gemini-transcribe-1');
    },
  );

  test('reads the steps when output_text is missing', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        status: 'completed',
        steps: [
          { content: [{ type: 'text', text: 'Part one' }] },
          { content: [{ type: 'text', text: 'part two.' }] },
        ],
      }),
    );
    await expect(transcribe()).resolves.toMatchObject({ text: 'Part one part two.' });
  });

  test('an unfinished interaction is a failure, never "no speech"', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'failed', output_text: '' }));
    await expect(transcribe()).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
  });

  test('an empty completed transcript is no speech', async () => {
    fetchMock.mockResolvedValueOnce(json({ status: 'completed', output_text: '  ' }));
    await expect(transcribe()).rejects.toMatchObject({ code: 'NO_SPEECH' });
  });
});

describe('Gemini through provider execution', () => {
  const dependencies = (fileSize: number): ProviderExecutionDependencies => ({
    getCredential: async () => ({ apiKey: 'gemini-key' }),
    fileSize: async () => fileSize,
    request: jest.fn(),
    requestFile: jest.fn(),
  });
  const route = (scope: 'cleanup' | 'dictation', modelId: string) => ({
    mode: 'providers' as const,
    scope,
    providerId: 'gemini',
    modelId,
    endpoint: 'https://generativelanguage.googleapis.com/v1beta',
    credentialRef: 'provider.gemini',
  });

  test('text goes to Gemini’s own client, not the OpenAI-compatible request', async () => {
    const deps = dependencies(0);
    fetchMock.mockResolvedValueOnce(answer('Hello there.'));
    await expect(
      createProviderExecution(deps).processProviderText({
        route: route('cleanup', 'gemini-3.5-flash-lite'),
        text: 'um hello there',
        systemPrompt: 'Clean up.',
        temperature: 0.3,
        maxTokens: 400,
      }),
    ).resolves.toEqual({ text: 'Hello there.', model: 'gemini-3.5-flash-lite' });
    expect(deps.request).not.toHaveBeenCalled();
    // No temperature or output cap: Gemini bills thinking against the cap.
    expect(sent().body).not.toHaveProperty('generationConfig.maxOutputTokens');
    expect(sent().body).not.toHaveProperty('generationConfig.temperature');
  });

  test('audio over 14 MB is refused before it is read', async () => {
    await expect(
      createProviderExecution(dependencies(15 * 1024 * 1024)).transcribeWithProvider({
        route: route('dictation', 'gemini-3.5-transcribe'),
        audioUri: 'file:///long.m4a',
      }),
    ).rejects.toMatchObject({ code: 'AUDIO_TOO_LARGE', message: expect.stringContaining('14 MB') });
    expect(mockRead).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('Gemini key and models', () => {
  test('the key check sends x-goog-api-key and reads API_KEY_INVALID as a refused key', async () => {
    fetchMock.mockResolvedValueOnce(json({ models: [] }));
    expect(await checkProviderKey('gemini', 'AIza-good')).toEqual({ state: 'connected' });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1');
    expect(init.headers).toMatchObject({ 'x-goog-api-key': 'AIza-good' });
    expect(init.headers).not.toHaveProperty('Authorization');

    fetchMock.mockResolvedValueOnce(
      json({ error: { details: [{ reason: 'API_KEY_INVALID' }] } }, 400),
    );
    expect(await checkProviderKey('gemini', 'AIza-bad')).toEqual({
      state: 'failed',
      reason: 'rejected',
      status: 400,
    });
  });

  test('cleanup starts on Flash-Lite, notes and the Assistant on 3.8 Flash, and uploads hide Live', () => {
    expect(providerModels('gemini', 'cleanup')).toEqual([
      'gemini-3.5-flash-lite',
      'gemini-3.8-flash',
      'gemini-3-flash-preview',
      'gemini-3.1-flash-lite',
      'gemini-4-hydrogen',
      'gemini-4-neon',
      'gemini-4-carbon',
    ]);
    expect(startingModel('gemini', 'notes')).toBe('gemini-3.8-flash');
    expect(startingModel('gemini', 'agent')).toBe('gemini-3.8-flash');
    expect(startingModel('gemini', 'dictation')).toBe('gemini-transcribe-1');
    expect(startingModel('gemini', 'upload')).toBe('gemini-transcribe-1');
    expect(providerModels('gemini', 'dictation')).toEqual([
      'gemini-transcribe-1',
      'gemini-transcribe-live-1',
      'gemini-3.5-transcribe',
    ]);
    expect(providerModels('gemini', 'upload')).toEqual([
      'gemini-transcribe-1',
      'gemini-3.5-transcribe',
    ]);
  });
});
