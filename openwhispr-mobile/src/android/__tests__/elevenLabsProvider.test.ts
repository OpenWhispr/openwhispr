import {
  elevenLabsKeyterms,
  elevenLabsProvider,
  normalizeElevenLabsLanguage,
} from '../providers/elevenlabs';
import { promptTerms } from '../providers/http';
import {
  ELEVENLABS_MAX_KEYTERMS,
  dictionaryPromptLimit,
  formatDictionaryPrompt,
} from '../shared/lib/transcriptionPromptCap';
import { KEY_CHECK_TIMEOUT_MS, checkProviderKey } from '../settings/keyCheck';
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

const abortError = () => Object.assign(new Error('Aborted'), { name: 'AbortError' });

/** A response whose body fails as it is read, as one cancelled mid-read does. */
const unreadable = (status: number, error: Error) =>
  ({
    ok: false,
    status,
    text: () => Promise.reject(error),
    json: () => Promise.reject(error),
  }) as unknown as Response;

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
    expect(normalizeElevenLabsLanguage('auto')).toBeUndefined();
    expect(normalizeElevenLabsLanguage('tl')).toBe('fil');
  });

  test.each(['scribe_v3_live', 'scribe_v3_realtime'])(
    'maps %s to scribe_v3 on batch fallback or retry',
    async (liveModel) => {
      fetchMock.mockResolvedValueOnce(json({ text: 'Recovered.' }));
      await expect(transcribe({ modelId: liveModel })).resolves.toEqual({
        text: 'Recovered.',
        duration: 0,
      });
      expect(sent().form.get('model_id')).toBe('scribe_v3');
    },
  );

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

  test('a keyterm refusal in the array shape is retried without them', async () => {
    fetchMock
      .mockResolvedValueOnce(
        json({ detail: [{ type: 'value_error', loc: ['body', 'keyterms', 3], msg: 'bad' }] }, 422),
      )
      .mockResolvedValueOnce(json({ text: 'Hello.' }));
    await expect(transcribe()).resolves.toMatchObject({ text: 'Hello.' });
    expect(sent(1).form.getAll('keyterms')).toEqual([]);
  });

  test('a too-short recording on the retry without keyterms is still no speech', async () => {
    fetchMock
      .mockResolvedValueOnce(json({ detail: { param: 'keyterms' } }, 400))
      .mockResolvedValueOnce(json({ detail: { status: 'audio_too_short' } }, 400));
    await expect(transcribe()).rejects.toMatchObject({ code: 'NO_SPEECH' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('a refusal without keyterms sent is not retried', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: { param: 'keyterms' } }, 400));
    await expect(transcribe({ prompt: undefined })).rejects.toMatchObject({
      code: 'PROVIDER_REQUEST_FAILED',
      status: 400,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('the caller’s cancel signal reaches the request', async () => {
    const controller = new AbortController();
    fetchMock.mockResolvedValueOnce(json({ text: 'Hello.' }));
    await transcribe({ signal: controller.signal });
    expect((fetchMock.mock.calls[0] as [string, RequestInit])[1].signal).toBe(controller.signal);
  });

  test('a cancel stays a cancel, whether it lands before the answer or while it is read', async () => {
    fetchMock.mockRejectedValueOnce(abortError());
    await expect(transcribe()).rejects.toMatchObject({ name: 'AbortError' });
    fetchMock.mockResolvedValueOnce(unreadable(500, abortError()));
    await expect(transcribe()).rejects.toMatchObject({ name: 'AbortError' });
    // Any other failure reading the body falls back to the status.
    fetchMock.mockResolvedValueOnce(unreadable(500, new TypeError('stream')));
    await expect(transcribe()).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  test('402, 429 and 5xx map as for every provider', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: { status: 'payment_required' } }, 402));
    await expect(transcribe()).rejects.toMatchObject({ code: 'PROVIDER_QUOTA_EXCEEDED' });
    fetchMock.mockResolvedValueOnce(json({ detail: { status: 'too_many_requests' } }, 429));
    await expect(transcribe()).rejects.toMatchObject({ code: 'PROVIDER_RATE_LIMITED' });
    fetchMock.mockResolvedValueOnce(json({}, 503));
    await expect(transcribe()).rejects.toMatchObject({
      code: 'PROVIDER_UNAVAILABLE',
      retryable: true,
    });
  });

  test('quota_exceeded on 400 or 401 is a quota problem; missing_permissions names the key', async () => {
    fetchMock.mockResolvedValueOnce(json({ detail: { status: 'quota_exceeded' } }, 400));
    await expect(transcribe()).rejects.toMatchObject({ code: 'PROVIDER_QUOTA_EXCEEDED' });
    fetchMock.mockResolvedValueOnce(json({ detail: { status: 'missing_permissions' } }, 401));
    await expect(transcribe()).rejects.toMatchObject({
      code: 'INVALID_CREDENTIAL',
      message: 'ElevenLabs says this key has no permission for speech to text.',
    });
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
    expect(
      elevenLabsKeyterms(
        ['short', 'x'.repeat(21), ...Array.from({ length: 60 }, (_, i) => `rt${i}`)],
        50,
        20,
      ),
    ).toHaveLength(50);
  });

  test('personal words win the 100 keyterms over shared ones', () => {
    const personal = Array.from({ length: 80 }, (_, i) => `mine${i}`);
    const shared = Array.from({ length: 60 }, (_, i) => `ours${i}`);
    const route = {
      providerId: 'elevenlabs',
      endpoint: 'https://api.elevenlabs.io/v1',
      modelId: 'scribe_v3',
    };
    const prompt = formatDictionaryPrompt([personal, shared], dictionaryPromptLimit(route), {
      totalTerms: ELEVENLABS_MAX_KEYTERMS,
    });
    const terms = elevenLabsKeyterms(promptTerms(prompt, Number.MAX_SAFE_INTEGER));
    expect(terms).toHaveLength(100);
    expect(terms).toEqual(expect.arrayContaining(personal));
    // 100 terms of 50 characters fit the prompt ElevenLabs gets, not the 900-char Whisper cap.
    const long = Array.from({ length: 100 }, (_, i) => `${i}`.padStart(50, 'k'));
    expect(
      elevenLabsKeyterms(
        promptTerms(formatDictionaryPrompt([long], dictionaryPromptLimit(route)), 1000),
      ),
    ).toHaveLength(100);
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

  test('any refusal naming the file means the key is good, whatever its wording', async () => {
    expect(
      await probe({ detail: { code: 'missing_input', param: 'file', message: 'Reworded.' } }, 400),
    ).toEqual({ state: 'connected' });
    expect(
      await probe({ detail: [{ type: 'value_error', loc: ['body', 'file'], msg: 'x' }] }, 422),
    ).toEqual({ state: 'connected' });
  });

  test('another 400 or 422 is ElevenLabs’ own error, and 5xx gives no verdict', async () => {
    expect(await probe({ detail: { param: 'model_id' } }, 422)).toEqual({
      state: 'failed',
      reason: 'status',
      status: 422,
    });
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad Request</html>', { status: 400 }));
    expect(await checkProviderKey('elevenlabs', 'xi-key')).toEqual({
      state: 'failed',
      reason: 'status',
      status: 400,
    });
    expect(await probe({}, 503)).toEqual({ state: 'unverified', reason: 'status', status: 503 });
  });

  test('a key without speech-to-text permission is refused; 400 quota_exceeded is still the key', async () => {
    expect(await probe({ detail: { status: 'missing_permissions' } }, 401)).toEqual({
      state: 'failed',
      reason: 'rejected',
      status: 401,
    });
    expect(await probe({ detail: { status: 'quota_exceeded' } }, 400)).toEqual({
      state: 'connected',
    });
  });

  test('a rate limit, a failed request or a timeout gives no verdict', async () => {
    expect(await probe({ detail: { status: 'too_many_requests' } }, 429)).toEqual({
      state: 'unverified',
      reason: 'status',
      status: 429,
    });
    fetchMock.mockRejectedValueOnce(new TypeError('Network request failed'));
    expect(await checkProviderKey('elevenlabs', 'xi-key')).toEqual({
      state: 'unverified',
      reason: 'network',
    });
    jest.useFakeTimers();
    try {
      fetchMock.mockImplementationOnce(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener('abort', () => reject(abortError())),
          ),
      );
      const result = checkProviderKey('elevenlabs', 'xi-key');
      jest.advanceTimersByTime(KEY_CHECK_TIMEOUT_MS);
      expect(await result).toEqual({ state: 'unverified', reason: 'timeout' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('a failure reading the answer is no answer, not a verdict', async () => {
    fetchMock.mockResolvedValueOnce(unreadable(400, new TypeError('Network request failed')));
    expect(await checkProviderKey('elevenlabs', 'xi-key')).toEqual({
      state: 'unverified',
      reason: 'network',
    });
  });
});

describe('ElevenLabs as a key', () => {
  test('runs dictation on Scribe (including Live) and uploads on batch Scribe only, never meetings or text', () => {
    expect(providerModels('elevenlabs', 'dictation')).toEqual([
      'scribe_v3',
      'scribe_v3_live',
      'scribe_v2',
    ]);
    expect(providerModels('elevenlabs', 'upload')).toEqual(['scribe_v3', 'scribe_v2']);
    expect(providerCanRun('elevenlabs', 'cleanup')).toBe(false);
    expect(providerCanRun('elevenlabs', 'agent')).toBe(false);
    expect(providerCanRun('elevenlabs', 'meeting')).toBe(false);
    expect(KEY_PROVIDERS.find((item) => item.id === 'elevenlabs')?.keyUrl).toBe(
      'https://elevenlabs.io/app/settings/api-keys',
    );
  });
});
