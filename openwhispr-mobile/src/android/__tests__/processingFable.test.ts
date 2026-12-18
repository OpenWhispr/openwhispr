import type { UserConfig } from '@/android/types';

const mockDiscover = jest.fn();
const mockProbe = jest.fn(async (): Promise<string | null> => null);
jest.mock('@/services/providers/ProviderExecution', () => ({
  discoverProviderModels: (...args: unknown[]) => mockDiscover(...args),
  probeTranscriptionEndpoint: (...args: unknown[]) => mockProbe(...(args as [])),
}));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
const mockKeys = new Map<string, string>();
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredential: async (reference: string) =>
    mockKeys.has(reference) ? { apiKey: mockKeys.get(reference) } : null,
  getProviderCredentialReference: async (id: string, endpoint?: string) =>
    id === 'custom' ? `custom.${endpoint ?? 'default'}` : `provider.${id}`,
  getProviderCredentialStatus: async (reference: string) => ({
    isConfigured: mockKeys.has(reference),
  }),
  removeProviderCredential: async (reference: string) => void mockKeys.delete(reference),
  setProviderCredential: async (reference: string, value: { apiKey: string }) =>
    void mockKeys.set(reference, value.apiKey),
  subscribeProviderCredentialChanges: () => () => undefined,
}));
jest.mock('@/android/strings', () => ({
  __esModule: true,
  default: { addResourceBundle: jest.fn(), t: (key: string) => key },
}));
jest.mock('../settings/kit', () => ({ showToast: jest.fn() }));
const mockReady = new Set<string>();
jest.mock('../models', () => {
  const models: Record<string, { kind: string; meetings?: boolean; title: string; bytes: number }> =
    {
      'openwhispr-ribbon-1': { kind: 'speech', title: 'Ribbon 1', bytes: 508_532_411 },
      'parakeet-v3': { kind: 'speech', meetings: true, title: 'Parakeet v3', bytes: 670_000_000 },
      'openwhispr-text-edit-0.8b-v1-q8_0': {
        kind: 'cleanup',
        title: 'OpenWhispr Text Edit 0.8B',
        bytes: 811_843_616,
      },
      'openwhispr-text-edit-2b-v1-q4_k_m': {
        kind: 'cleanup',
        title: 'OpenWhispr Text Edit 2B',
        bytes: 1_274_396_960,
      },
      'openwhispr-text-edit-4b-v1-q4_k_m': {
        kind: 'cleanup',
        title: 'OpenWhispr Text Edit 4B',
        bytes: 2_708_804_800,
      },
      'qwen-balanced': { kind: 'text', title: 'Qwen3 1.7B', bytes: 1_100_000_000 },
      'qwen-small': { kind: 'text', title: 'Qwen 0.5B', bytes: 491_400_032 },
      'meeting-speakers': { kind: 'diarization', title: 'Meeting speakers', bytes: 42_000_000 },
    };
  return {
    DEFAULT_TEXT_MODEL: 'qwen-small',
    defaultCleanupModel: () => 'openwhispr-text-edit-0.8b-v1-q8_0',
    recommendedCleanupModel: () => 'openwhispr-text-edit-0.8b-v1-q8_0',
    modelSupported: () => true,
    modelBytes: (id: string) => models[id]?.bytes ?? 0,
    ANDROID_MODELS: models,
    modelReady: async (id: string) => mockReady.has(id),
    downloadAndroidModel: jest.fn(async () => undefined),
    cancelAndroidDownload: jest.fn(async () => undefined),
    removeAndroidModel: jest.fn(async () => undefined),
    useModelDownloads: Object.assign(() => ({}), {
      getState: () => ({ progress: {} }),
      subscribe: () => () => undefined,
    }),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
require('../providers/register');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { useConfigStore } =
  require('@/android/store/useConfigStore') as typeof import('@/android/store/useConfigStore');

// The app's localStorage is SQLite-backed (installed by useConfigStore's kv-store import);
// define our in-memory stand-in after useConfigStore loads so it isn't overwritten.
const memory = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
    },
    removeItem: (key: string) => {
      memory.delete(key);
    },
  },
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const places = require('../processingFable/places') as typeof import('../processingFable/places');

const config = (inference: UserConfig['inference']) => ({ inference }) as UserConfig;

describe('Processing · Fable’s take', () => {
  beforeEach(() => {
    mockDiscover.mockReset();
    mockProbe.mockReset();
    mockProbe.mockResolvedValue(null);
    mockKeys.clear();
    mockReady.clear();
    memory.clear();
    places.resetCustomServersForTests?.();
    useConfigStore.setState({
      config: { inference: {} } as UserConfig,
      updateConfig: async (change: Partial<UserConfig>) => {
        useConfigStore.setState((state) => ({
          config: { ...state.config, ...change } as UserConfig,
        }));
      },
    } as never);
  });

  it('counts the tasks each provider can run, as the key sheet’s button names them', () => {
    expect(places.sourceTasks('openai')).toHaveLength(6);
    expect(places.sourceTasks('groq')).toEqual([
      'dictation',
      'upload',
      'cleanup',
      'notes',
      'agent',
    ]);
    expect(places.sourceTasks('deepgram')).toEqual(['dictation', 'upload', 'meeting']);
    expect(places.sourceTasks('assemblyai')).toEqual(['dictation', 'upload', 'meeting']);
    expect(places.sourceTasks('elevenlabs')).toEqual(['dictation', 'upload']);
    expect(places.sourceTasks('openrouter')).toEqual(['cleanup', 'notes', 'agent']);
  });

  it('puts each task in the place it runs on, meetings on Cloud until moved', () => {
    const current = config({
      dictation: { mode: 'local' },
      upload: { mode: 'providers', providerId: 'openai', modelId: 'gpt-transcribe' },
      cleanup: { mode: 'openwhispr' },
    });
    const at = (task: 'dictation' | 'upload' | 'cleanup' | 'meeting') =>
      places.placementOf(current, task, 'cloud', 'account');
    expect(at('dictation')).toEqual({ place: 'device' });
    expect(at('upload')).toEqual({ place: 'key', source: 'openai', modelId: 'gpt-transcribe' });
    expect(at('cleanup')).toEqual({ place: 'cloud' });
    expect(at('meeting')).toEqual({ place: 'cloud' });
  });

  // PR #3541: the Assistant shows where it runs, and never follows Text cleanup.
  it('shows an unsaved Assistant where it runs, never where Text cleanup is', () => {
    const at = (inference: UserConfig['inference']) =>
      places.placementOf(config(inference), 'agent', 'cloud', 'account');
    // Dictation on the phone: an unsaved Assistant runs there (keepTextLocal).
    expect(at({ dictation: { mode: 'local' }, cleanup: { mode: 'openwhispr' } })).toEqual({
      place: 'device',
    });
    // Dictation on Cloud: Cloud, whatever cleanup is set to.
    expect(at({ cleanup: { mode: 'local' } })).toEqual({ place: 'cloud' });
    // Saved: its own choice.
    expect(at({ dictation: { mode: 'local' }, agent: { mode: 'openwhispr' } })).toEqual({
      place: 'cloud',
    });
  });

  // I-65-5: unsaved Text cleanup runs on Cloud unless a key Default skips it for key dictation.
  it('shows an unsaved Text cleanup Skipped only under a key Default with key dictation', () => {
    const custom = { mode: 'providers' as const, providerId: 'custom', modelId: 'whisper-1' };
    const at = (inference: UserConfig['inference'], mode: 'cloud' | 'providers') =>
      places.placementOf(config(inference), 'cleanup', mode, 'account');
    expect(at({ dictation: custom }, 'cloud')).toEqual({ place: 'cloud' });
    expect(at({ dictation: custom }, 'providers')).toEqual({ place: 'cloud', skipped: true });
    expect(at({ dictation: custom, cleanup: { mode: 'openwhispr' } }, 'providers')).toEqual({
      place: 'cloud',
    });
    expect(at({ dictation: { mode: 'openwhispr' } }, 'providers')).toEqual({ place: 'cloud' });
    // Uploads on a key are skipped the same way.
    expect(at({ dictation: { mode: 'openwhispr' }, upload: custom }, 'providers')).toEqual({
      place: 'cloud',
      skipped: true,
    });
  });

  it('splits a custom server’s models into speech and text', () => {
    expect(
      places.splitModels(['whisper-large-v3', 'llama-3.3-70b', 'parakeet-tdt', 'nomic-embed-text']),
    ).toEqual({ speech: ['whisper-large-v3', 'parakeet-tdt'], text: ['llama-3.3-70b'] });
  });

  it('reads a speech server’s models by what it says they do, and faster-whisper size names', () => {
    // Speaches lists its installed models with a task: voices and voice detection are neither.
    expect(
      places.splitModels([
        { id: 'Systran/faster-whisper-small', task: 'automatic-speech-recognition' },
        { id: 'my-finetune-ct2', task: 'automatic-speech-recognition' },
        { id: 'speaches-ai/Kokoro-82M-v1.0-ONNX', task: 'text-to-speech' },
        { id: 'silero_vad_v5', task: 'voice-activity-detection' },
      ]),
    ).toEqual({ speech: ['Systran/faster-whisper-small', 'my-finetune-ct2'], text: [] });
    expect(
      places.splitModels(['large-v3', 'distil-large-v3', 'small.en', 'turbo', 'kokoro', 'qwen3']),
    ).toEqual({ speech: ['large-v3', 'distil-large-v3', 'small.en', 'turbo'], text: ['qwen3'] });
  });

  it('offers dictation on a speech server whose list names no speech model, or that has no list', async () => {
    // Lists only voices, but its transcription address answers: dictation on whisper-1.
    mockDiscover.mockResolvedValueOnce({
      models: [{ id: 'speaches-ai/Kokoro-82M-v1.0-ONNX', task: 'text-to-speech' }],
      endpoint: 'http://192.168.1.4:8000/v1',
    });
    mockProbe.mockResolvedValueOnce('http://192.168.1.4:8000/v1');
    expect(await places.checkCustomServer('http://192.168.1.4:8000', 'k')).toMatchObject({
      state: 'connected',
      speech: ['whisper-1'],
      text: [],
      endpoint: 'http://192.168.1.4:8000/v1',
    });
    expect(mockProbe).toHaveBeenLastCalledWith(
      expect.objectContaining({
        route: expect.objectContaining({
          endpoint: 'http://192.168.1.4:8000/v1',
          modelId: 'whisper-1',
        }),
        apiKey: 'k',
      }),
    );
    // No model list at all: the probe alone makes it a speech server.
    mockDiscover.mockRejectedValueOnce(Object.assign(new Error('404'), { code: 'NOT_FOUND' }));
    mockProbe.mockResolvedValueOnce('http://192.168.1.4:9000/v1');
    expect(await places.checkCustomServer('http://192.168.1.4:9000')).toMatchObject({
      state: 'connected',
      speech: ['whisper-1'],
      text: [],
      endpoint: 'http://192.168.1.4:9000/v1',
    });
    // A text-only server whose transcription address doesn't answer stays text-only.
    mockDiscover.mockResolvedValueOnce({ models: [{ id: 'llama3' }], endpoint: 'http://h/v1' });
    mockProbe.mockResolvedValueOnce(null);
    expect(await places.checkCustomServer('http://h')).toMatchObject({
      state: 'connected',
      speech: [],
      text: ['llama3'],
    });
    // A server that lists speech models is never probed.
    mockProbe.mockClear();
    mockDiscover.mockResolvedValueOnce({ models: [{ id: 'whisper-1' }], endpoint: 'http://h/v1' });
    await places.checkCustomServer('http://h');
    expect(mockProbe).not.toHaveBeenCalled();
  });

  it('reads an unreachable server as a failed address, and a 401 as a refused key', async () => {
    mockDiscover.mockRejectedValueOnce(new Error('Network request failed'));
    expect(await places.checkCustomServer('https://llm.example/v1')).toMatchObject({
      state: 'failed',
      reason: 'network',
    });
    mockDiscover.mockRejectedValueOnce(
      Object.assign(new Error('nope'), { code: 'INVALID_CREDENTIAL' }),
    );
    expect(await places.checkCustomServer('https://llm.example/v1', 'k')).toMatchObject({
      state: 'failed',
      reason: 'rejected',
    });
    mockDiscover.mockResolvedValueOnce({
      models: [{ id: 'whisper-1' }, { id: 'gpt-oss' }],
      endpoint: 'https://llm.example/v1',
    });
    expect(await places.checkCustomServer('https://llm.example', 'k')).toMatchObject({
      state: 'connected',
      speech: ['whisper-1'],
      text: ['gpt-oss'],
      endpoint: 'https://llm.example/v1',
    });
  });

  it('adds a key for every task it can run, and Undo takes the key and the tasks back', async () => {
    const { tasks, undo } = await places.addSource('groq', 'gsk_test', true);
    expect(tasks).toEqual(['dictation', 'upload', 'cleanup', 'notes', 'agent']);
    expect(mockKeys.get('provider.groq')).toBe('gsk_test');
    expect(useConfigStore.getState().config?.inference?.cleanup).toMatchObject({
      mode: 'providers',
      providerId: 'groq',
    });
    expect(useConfigStore.getState().config?.inference?.meeting).toBeUndefined();
    await undo();
    expect(mockKeys.has('provider.groq')).toBe(false);
    expect(useConfigStore.getState().config?.inference?.cleanup).toBeUndefined();
  });

  it('saves a custom server and runs speech and text tasks on the models it listed', async () => {
    await places.addSource('custom', '', true, {
      endpoint: 'http://192.168.1.4:8000/v1',
      speech: ['whisper-1'],
      text: ['gpt-oss'],
    });
    const inference = useConfigStore.getState().config?.inference;
    expect(inference?.dictation).toMatchObject({ providerId: 'custom', modelId: 'whisper-1' });
    expect(inference?.notes).toMatchObject({
      providerId: 'custom',
      modelId: 'gpt-oss',
      endpoint: 'http://192.168.1.4:8000/v1',
    });
    // No key was given, so none is referenced.
    expect(inference?.notes?.credentialRef).toBeUndefined();
    expect(inference?.meeting).toBeUndefined();
  });

  it('removing a key moves its tasks to Cloud, and Undo restores both', async () => {
    await places.addSource('openai', 'sk-test-4f2a', true);
    const undo = await places.removeSource('openai', true, 'account');
    expect(mockKeys.has('provider.openai')).toBe(false);
    expect(useConfigStore.getState().config?.inference?.dictation).toEqual({ mode: 'openwhispr' });
    expect(useConfigStore.getState().config?.inference?.meeting).toEqual({ mode: 'openwhispr' });
    await undo();
    expect(mockKeys.get('provider.openai')).toBe('sk-test-4f2a');
    expect(useConfigStore.getState().config?.inference?.dictation).toMatchObject({
      providerId: 'openai',
    });
  });

  it('on device moves the tasks whose model is here now and queues the rest', async () => {
    mockReady.add('openwhispr-ribbon-1');
    mockReady.add('parakeet-v3');
    await places.moveTasksOnDevice(['dictation', 'cleanup']);
    expect(useConfigStore.getState().config?.inference?.dictation).toEqual({ mode: 'local' });
    // Text Edit isn't on the phone: cleanup waits for it.
    expect(useConfigStore.getState().config?.inference?.cleanup).toBeUndefined();
    // Dictation (Ribbon 1) and Meetings (Parakeet v3) are here; Text Edit and Qwen remain.
    await expect(places.missingForEverything()).resolves.toEqual([
      'openwhispr-text-edit-0.8b-v1-q8_0',
      'qwen-small',
    ]);
  });

  it('Cancel stops the queued downloads; tasks that moved stay, waiting tasks stay put', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const models = require('../models') as {
      downloadAndroidModel: jest.Mock;
      cancelAndroidDownload: jest.Mock;
    };
    let fail: (error: Error) => void = () => undefined;
    models.downloadAndroidModel.mockImplementationOnce(
      () => new Promise((_, reject) => (fail = reject)),
    );
    models.cancelAndroidDownload.mockImplementationOnce(async () =>
      fail(new Error('downloadCancelled')),
    );
    mockReady.add('openwhispr-ribbon-1');
    mockReady.add('parakeet-v3');
    await places.moveTasksOnDevice(['dictation', 'cleanup', 'notes', 'meeting']);
    // Speech (Ribbon 1) and Meeting recording (Parakeet v3) are here; Text Edit and Qwen queue separately.
    expect(places.usePhoneQueue.getState().jobs.map((job) => job.id)).toEqual([
      'openwhispr-text-edit-0.8b-v1-q8_0',
      'qwen-small',
    ]);
    places.cancelPhoneDownloads();
    expect(models.cancelAndroidDownload).toHaveBeenCalledWith('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(places.usePhoneQueue.getState().jobs).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const inference = useConfigStore.getState().config?.inference;
    expect(inference?.dictation).toEqual({ mode: 'local' });
    expect(inference?.cleanup).toBeUndefined();
    expect(inference?.notes).toBeUndefined();
    expect(inference?.meeting).toEqual({ mode: 'local' });
  });

  it('offers Gemini and ElevenLabs live models on dictation, hides them on uploads, and labels them cleanly', async () => {
    expect(places.sourceModels('gemini', 'dictation')).toEqual([
      'gemini-transcribe-1',
      'gemini-transcribe-live-1',
      'gemini-3.5-transcribe',
    ]);
    expect(places.sourceModels('gemini', 'upload')).toEqual([
      'gemini-transcribe-1',
      'gemini-3.5-transcribe',
    ]);
    expect(places.sourceModels('elevenlabs', 'dictation')).toEqual([
      'scribe_v3',
      'scribe_v3_live',
      'scribe_v2',
    ]);
    expect(places.sourceModels('elevenlabs', 'upload')).toEqual(['scribe_v3', 'scribe_v2']);

    expect(places.modelLabel('gemini', 'cleanup', 'gemini-3-flash-preview')).toBe('Gemini 3 Flash');
    expect(places.modelLabel('gemini', 'cleanup', 'gemini-3.1-flash-lite')).toBe(
      'Gemini 3.1 Flash-Lite',
    );
    expect(places.modelLabel('gemini', 'dictation', 'gemini-transcribe-1')).toBe(
      'Gemini Transcribe 1',
    );
    expect(places.modelLabel('gemini', 'dictation', 'gemini-transcribe-live-1')).toBe(
      'Gemini Transcribe Live 1',
    );
    expect(places.modelLabel('gemini', 'upload', 'gemini-transcribe-live-1')).toBe(
      'Gemini Transcribe Live 1',
    );
    expect(places.modelLabel('elevenlabs', 'dictation', 'scribe_v3_live')).toBe('Scribe v3 Live');
    expect(places.modelLabel('elevenlabs', 'upload', 'scribe_v3_live')).toBe('Scribe v3 Live');

    await places.addSource('gemini', 'AIza-key', true);
    const geminiInference = useConfigStore.getState().config?.inference;
    expect(geminiInference?.dictation).toMatchObject({
      providerId: 'gemini',
      modelId: 'gemini-transcribe-1',
    });
    expect(geminiInference?.upload).toMatchObject({
      providerId: 'gemini',
      modelId: 'gemini-transcribe-1',
    });
    expect(geminiInference?.cleanup).toMatchObject({
      providerId: 'gemini',
      modelId: 'gemini-3.5-flash-lite',
    });
  });

  it('keeps separate speech and text custom servers with their own keys, tasks, removal, and Undo', async () => {
    const whisperUrl = 'http://192.168.1.50:8000/v1';
    const qwenUrl = 'http://192.168.1.50:11434/v1';

    const first = await places.addSource('custom', 'whisper-secret-1111', true, {
      endpoint: whisperUrl,
      speech: ['whisper-large-v3-turbo'],
      text: [],
    });
    expect(first.tasks).toEqual(['dictation', 'upload']);

    const second = await places.addSource('custom', 'qwen-secret-77b1', true, {
      endpoint: qwenUrl,
      speech: [],
      text: ['qwen2.5-14b-instruct', 'deepseek-r1-14b'],
    });
    expect(second.tasks).toEqual(['cleanup', 'notes', 'agent']);

    // Both keys survive in SecureStore — adding Server 2 never deletes Server 1's key.
    expect(mockKeys.get(`custom.${whisperUrl}`)).toBe('whisper-secret-1111');
    expect(mockKeys.get(`custom.${qwenUrl}`)).toBe('qwen-secret-77b1');

    const whisperSource = places.customSource(whisperUrl);
    const qwenSource = places.customSource(qwenUrl);
    expect(places.sourceName(whisperSource)).toBe('192.168.1.50:8000');
    expect(places.sourceName(qwenSource)).toBe('192.168.1.50:11434');

    const current = useConfigStore.getState().config;
    expect(places.tasksOn(whisperSource, current, 'providers', 'account')).toEqual([
      'dictation',
      'upload',
    ]);
    expect(places.tasksOn(qwenSource, current, 'providers', 'account')).toEqual([
      'cleanup',
      'notes',
      'agent',
    ]);
    expect(places.sourceCanRun(whisperSource, 'dictation')).toBe(true);
    expect(places.sourceCanRun(whisperSource, 'cleanup')).toBe(false);
    expect(places.sourceCanRun(qwenSource, 'cleanup')).toBe(true);
    expect(places.sourceModels(qwenSource, 'cleanup')).toEqual([
      'qwen2.5-14b-instruct',
      'deepseek-r1-14b',
    ]);

    // Removing Qwen clears only Qwen's key and moves only its 3 tasks to Cloud; Whisper stays intact.
    const undoRemoveQwen = await places.removeSource(qwenSource, true, 'account');
    expect(mockKeys.get(`custom.${whisperUrl}`)).toBe('whisper-secret-1111');
    expect(mockKeys.has(`custom.${qwenUrl}`)).toBe(false);
    const afterRemove = useConfigStore.getState().config;
    expect(afterRemove?.inference?.dictation).toMatchObject({
      providerId: 'custom',
      endpoint: whisperUrl,
      modelId: 'whisper-large-v3-turbo',
    });
    expect(afterRemove?.inference?.cleanup).toEqual({ mode: 'openwhispr' });
    expect(afterRemove?.inference?.notes).toEqual({ mode: 'openwhispr' });
    expect(afterRemove?.inference?.agent).toEqual({ mode: 'openwhispr' });

    // Undo puts Qwen and its 3 tasks right back alongside Whisper.
    await undoRemoveQwen();
    expect(mockKeys.get(`custom.${qwenUrl}`)).toBe('qwen-secret-77b1');
    expect(useConfigStore.getState().config?.inference?.cleanup).toMatchObject({
      providerId: 'custom',
      endpoint: qwenUrl,
      modelId: 'qwen2.5-14b-instruct',
    });

    // Undoing the original addSource for Qwen removes only Qwen and leaves Whisper untouched.
    await second.undo();
    expect(mockKeys.has(`custom.${qwenUrl}`)).toBe(false);
    expect(mockKeys.get(`custom.${whisperUrl}`)).toBe('whisper-secret-1111');
    expect(useConfigStore.getState().config?.inference?.dictation).toMatchObject({
      endpoint: whisperUrl,
    });
  });

  it('migrates the legacy single-server storage key, recovers config endpoints, updates same-URL servers in place, and disambiguates shared hosts', async () => {
    localStorage.setItem(
      'android-fable-custom-server',
      JSON.stringify({
        endpoint: 'https://llm.acme.internal/v1',
        speechModels: ['whisper-1'],
        textModels: [],
      }),
    );
    places.reloadCustomServersFromStorage();

    const legacySource = places.customSource('https://llm.acme.internal/v1');
    expect(places.sourceName(legacySource)).toBe('llm.acme.internal');
    expect(places.sourceCanRun(legacySource, 'dictation')).toBe(true);

    // An orphaned custom server already saved on a task in config.inference is recovered automatically.
    useConfigStore.setState({
      config: config({
        cleanup: {
          mode: 'providers',
          providerId: 'custom',
          endpoint: 'http://192.168.1.50:11434/v1',
          modelId: 'qwen2.5-14b-instruct',
        },
      }),
    } as never);
    const recoveredSource = places.customSource('http://192.168.1.50:11434/v1');
    expect(places.sourceCanRun(recoveredSource, 'cleanup')).toBe(true);
    expect(places.sourceModels(recoveredSource, 'cleanup')).toEqual(['qwen2.5-14b-instruct']);
    expect(
      places.placementOf(useConfigStore.getState().config, 'cleanup', 'providers', 'account'),
    ).toEqual({
      place: 'key',
      source: recoveredSource,
      modelId: 'qwen2.5-14b-instruct',
    });

    // Re-adding the same URL (with trailing slash) updates in place instead of duplicating.
    await places.addSource('custom', 'k-updated', false, {
      endpoint: 'https://llm.acme.internal/v1/',
      speech: ['whisper-1'],
      text: ['qwen2.5-7b'],
    });
    expect(places.useCustomServers.getState().servers).toHaveLength(1);
    expect(places.sourceCanRun(legacySource, 'cleanup')).toBe(true);

    // Two servers on the same host with different paths keep distinct readable labels.
    await places.addSource('custom', '', false, {
      endpoint: 'https://gw.acme.internal/whisper/v1',
      speech: ['whisper-1'],
      text: [],
    });
    await places.addSource('custom', '', false, {
      endpoint: 'https://gw.acme.internal/qwen/v1',
      speech: [],
      text: ['qwen3'],
    });
    expect(places.sourceName(places.customSource('https://gw.acme.internal/whisper/v1'))).toBe(
      'gw.acme.internal/whisper',
    );
    expect(places.sourceName(places.customSource('https://gw.acme.internal/qwen/v1'))).toBe(
      'gw.acme.internal/qwen',
    );
  });

  it('syncs credentialRef on active tasks when changing a custom server key, handles non-HTTPS synced endpoints, and resets providers mode when the last key is removed', async () => {
    const url = 'http://192.168.1.50:8000/v1';
    await places.addSource('custom', '', true, {
      endpoint: url,
      speech: ['whisper-1'],
      text: [],
    });
    const src = places.customSource(url);
    expect(useConfigStore.getState().config?.inference?.dictation?.credentialRef).toBeUndefined();

    // Adding a key later via changeSourceKey attaches credentialRef to active tasks immediately.
    await places.changeSourceKey(src, 'new-secret-9999');
    expect(useConfigStore.getState().config?.inference?.dictation?.credentialRef).toBe(
      `custom.${url}`,
    );

    // Clearing the key via re-add with Save server only removes credentialRef so runtime won't throw CREDENTIAL_MISSING.
    await places.addSource('custom', '', false, {
      endpoint: url,
      speech: ['whisper-1'],
      text: [],
    });
    expect(useConfigStore.getState().config?.inference?.dictation?.credentialRef).toBeUndefined();

    // Removing custom server while another key (openai on notes) remains keeps providers mode,
    // and removing that last key afterwards resets default mode back to openwhispr.
    await places.addSource('openai', 'sk-openai-1', false);
    await places.runOnSource('openai', 'notes');
    await places.removeSource(src, true, 'account');
    await places.removeSource('openai', true, 'account');
    expect(useConfigStore.getState().config?.inference?.notes).toEqual({ mode: 'openwhispr' });
  });
});
