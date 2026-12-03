import { elevenLabsKeyterms, elevenLabsProvider } from '../providers/elevenlabs';
import { checkProviderKey } from '../settings/keyCheck';
import { KEY_PROVIDERS, providerCanRun, providerModels } from '../settings/ownKey';
import '../providers/register';

jest.mock('expo-file-system/legacy', () => ({}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: require('zustand').create(() => ({ config: {} })),
}));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredentialReference: async (id: string) => `provider.${id}`,
  getProviderCredential: async () => ({ apiKey: 'xi-key' }),
  subscribeProviderCredentialChanges: () => () => undefined,
}));

/** Records what goes into a multipart body, as React Native's FormData takes a file part. */
class RecordingForm {
  entries: [string, unknown][] = [];
  append(name: string, value: unknown) {
    this.entries.push([name, value]);
  }
  get(name: string) {
    return this.entries.find(([key]) => key === name)?.[1];
  }
  getAll(name: string) {
    return this.entries.filter(([key]) => key === name).map(([, value]) => value);
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

let fetchMock: jest.Mock;
const originalFetch = global.fetch;
const originalFormData = global.FormData;
beforeEach(() => {
  fetchMock = jest.fn();
  global.fetch = fetchMock as never;
  global.FormData = RecordingForm as never;
});
afterAll(() => {
  global.fetch = originalFetch;
  global.FormData = originalFormData;
});

const sent = (call = 0) => {
  const [url, init] = fetchMock.mock.calls[call] as [string, RequestInit];
  return {
    url,
    method: init.method,
    headers: init.headers as Record<string, string>,
    form: init.body as unknown as RecordingForm,
  };
};

const transcribe = (input: Partial<Parameters<typeof elevenLabsProvider.transcribe>[0]> = {}) =>
  elevenLabsProvider.transcribe({
    apiKey: 'xi-key',
    modelId: 'scribe_v3',
    audioUri: 'file:///take.m4a',
    mimeType: 'audio/mp4',
    language: 'en',
    prompt: 'OpenWhispr, Gizmo',
    ...input,
  });

describe('ElevenLabs transcription', () => {
  test('posts the recording as multipart with xi-api-key, the model, language and keyterms', async () => {
    fetchMock.mockResolvedValueOnce(json({ text: ' Hello there. ' }));
    await expect(transcribe()).resolves.toEqual({ text: 'Hello there.', duration: 0 });
    const { url, method, headers, form } = sent();
    expect(url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(method).toBe('POST');
    expect(headers['xi-api-key']).toBe('xi-key');
    expect(headers.Authorization).toBeUndefined();
    expect(form.get('file')).toEqual({
      uri: 'file:///take.m4a',
      name: 'audio.m4a',
      type: 'audio/mp4',
    });
    expect(form.get('model_id')).toBe('scribe_v3');
    expect(form.get('language_code')).toBe('en');
    expect(form.get('tag_audio_events')).toBe('false');
    expect(form.getAll('keyterms')).toEqual(['OpenWhispr', 'Gizmo']);
  });

  test('auto-detects the language, sends no keyterms without a dictionary, and maps Tagalog', async () => {
    fetchMock.mockResolvedValueOnce(json({ text: 'Hola.' }));
    await transcribe({ language: 'auto', prompt: undefined, modelId: '' });
    expect(sent().form.get('language_code')).toBeUndefined();
    expect(sent().form.get('model_id')).toBe('scribe_v3');
    expect(sent().form.getAll('keyterms')).toEqual([]);

    fetchMock.mockResolvedValueOnce(json({ text: 'Kumusta.' }));
    await transcribe({ language: 'tl' });
    expect(sent(1).form.get('language_code')).toBe('fil');
  });

  test('an empty or [pause] transcript is no speech', async () => {
    fetchMock.mockResolvedValueOnce(json({ text: '  ' }));
    await expect(transcribe()).rejects.toMatchObject({ code: 'NO_SPEECH' });
    fetchMock.mockResolvedValueOnce(json({ text: '[pause]' }));
    await expect(transcribe()).rejects.toMatchObject({ code: 'NO_SPEECH' });
  });

  test('audio under ElevenLabs’ minimum is no speech, not a failure', async () => {
    fetchMock.mockResolvedValueOnce(
      json({ detail: { status: 'audio_too_short', message: 'Audio is too short.' } }, 400),
    );
    await expect(transcribe()).rejects.toMatchObject({ code: 'NO_SPEECH' });
  });

  test('a refusal naming the keyterms is retried once without them', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({ detail: { param: 'keyterms', message: 'too many words' } }, 400),
      )
      .mockResolvedValueOnce(json({ text: 'Hello.' }));
    await expect(transcribe()).resolves.toMatchObject({ text: 'Hello.' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(sent(1).form.getAll('keyterms')).toEqual([]);
  });

  test('other refusals keep their status codes', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: { status: 'invalid_api_key' } }, 401));
    await expect(transcribe()).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' });
    fetchMock.mockResolvedValueOnce(json({ detail: { status: 'quota_exceeded' } }, 401));
    await expect(transcribe()).rejects.toMatchObject({ code: 'PROVIDER_QUOTA_EXCEEDED' });
    fetchMock.mockResolvedValueOnce(json({ detail: { param: 'model_id' } }, 422));
    await expect(transcribe()).rejects.toMatchObject({ code: 'PROVIDER_REQUEST_FAILED' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test('keyterms follow desktop’s limits', () => {
    const long = 'x'.repeat(51);
    expect(
      elevenLabsKeyterms([
        'Gizmo',
        'gizmo',
        '  Open   Whispr ',
        long,
        'one two three four five six',
        'a<b',
      ]),
    ).toEqual(['Gizmo', 'Open Whispr']);
    expect(elevenLabsKeyterms(Array.from({ length: 150 }, (_, i) => `term${i}`))).toHaveLength(100);
  });
});

describe('ElevenLabs key check', () => {
  const probe = (body: unknown, status: number) => {
    fetchMock.mockResolvedValueOnce(json(body, status));
    return checkProviderKey('elevenlabs', 'xi-key');
  };

  test('posts scribe_v3 with no file and the key in xi-api-key', async () => {
    await probe(
      {
        detail: {
          code: 'invalid_parameters',
          param: 'file',
          message: 'Must provide either file or a URL parameter.',
        },
      },
      400,
    );
    const { url, method, headers, form } = sent();
    expect(url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(method).toBe('POST');
    expect(headers['xi-api-key']).toBe('xi-key');
    expect(form.get('model_id')).toBe('scribe_v3');
    expect(form.get('file')).toBeUndefined();
  });

  test('the missing-file answer means the key is good, in either shape', async () => {
    expect(
      await probe(
        {
          detail: {
            code: 'invalid_parameters',
            param: 'file',
            message: 'Must provide either file or a URL parameter.',
          },
        },
        400,
      ),
    ).toEqual({ state: 'connected' });
    expect(
      await probe(
        { detail: [{ type: 'missing', loc: ['body', 'file'], msg: 'Field required' }] },
        422,
      ),
    ).toEqual({ state: 'connected' });
  });

  test('401 or invalid_api_key is a refused key', async () => {
    expect(await probe({ detail: { status: 'invalid_api_key' } }, 401)).toEqual({
      state: 'failed',
      reason: 'rejected',
      status: 401,
    });
    expect(await probe({ detail: { code: 'invalid_api_key' } }, 400)).toEqual({
      state: 'failed',
      reason: 'rejected',
      status: 400,
    });
  });

  test('a key out of credit is still the user’s key', async () => {
    expect(await probe({ detail: { status: 'payment_required' } }, 402)).toEqual({
      state: 'connected',
    });
    expect(await probe({ detail: { status: 'quota_exceeded' } }, 401)).toEqual({
      state: 'connected',
    });
  });

  test('another 400 or 422 is unverified, and 5xx gives no verdict', async () => {
    expect(await probe({ detail: { param: 'model_id' } }, 422)).toEqual({
      state: 'unverified',
      reason: 'status',
      status: 422,
    });
    expect(await probe({}, 503)).toEqual({ state: 'unverified', reason: 'status', status: 503 });
  });
});

describe('ElevenLabs as a key', () => {
  test('runs dictation and uploads on Scribe, never meetings or text', () => {
    expect(providerModels('elevenlabs', 'dictation')).toEqual(['scribe_v3', 'scribe_v2']);
    expect(providerModels('elevenlabs', 'upload')).toEqual(['scribe_v3', 'scribe_v2']);
    expect(providerCanRun('elevenlabs', 'cleanup')).toBe(false);
    expect(providerCanRun('elevenlabs', 'agent')).toBe(false);
    expect(providerCanRun('elevenlabs', 'meeting')).toBe(false);
    expect(KEY_PROVIDERS.find((item) => item.id === 'elevenlabs')?.keyUrl).toBe(
      'https://elevenlabs.io/app/settings/api-keys',
    );
  });
});
