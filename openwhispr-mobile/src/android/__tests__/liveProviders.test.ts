// Forked unchanged in src/android/shared: one module for both paths in this test.
jest.mock('@/store/useProcessingModeStore', () =>
  jest.requireActual('@/android/shared/store/useProcessingModeStore'),
);
import { useConfigStore } from '@/store/useConfigStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { liveAdapter } from '../providers/liveAdapter';
import { deepgramLiveSocket, deepgramProvider } from '../providers/deepgram';
import { assemblyAiLiveSocket, assemblyAiProvider, turnSpeakerRuns } from '../providers/assemblyai';
import { liveMeetingDeps, meetingKey } from '../providers/liveMeeting';
import { GEMINI_LIVE_ROTATION_MS, geminiLiveSocket } from '../providers/gemini';
import { checkProviderKey } from '../settings/keyCheck';

const mockUpload = jest.fn();
jest.mock('expo-file-system/legacy', () => ({
  FileSystemUploadType: { BINARY_CONTENT: 0 },
  createUploadTask: (url: string, fileUri: string, options: object) => ({
    uploadAsync: () => mockUpload(url, fileUri, options),
    cancelAsync: jest.fn(async () => undefined),
  }),
}));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: require('zustand').create(() => ({ config: {} })),
}));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/services/providers/ProviderCredentials', () => ({
  getProviderCredentialReference: async (id: string) => `provider.${id}`,
  getProviderCredential: async (reference: string) => ({ apiKey: `key-for-${reference}` }),
}));

/** A fake provider socket the adapter drives. */
class FakeSocket {
  readyState = 0;
  sent: (string | ArrayBuffer)[] = [];
  onopen: ((event?: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event?: unknown) => void) | null = null;
  onclose: ((event: { code?: number }) => void) | null = null;
  constructor(
    public url: string,
    public protocols?: string[],
  ) {}
  send(data: string | ArrayBuffer) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  receive(message: object) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

let socket: FakeSocket;
const originalWebSocket = global.WebSocket;
beforeEach(() => {
  mockUpload.mockReset();
  global.WebSocket = jest.fn((url: string, protocols?: string[]) => {
    socket = new FakeSocket(url, protocols);
    return socket;
  }) as never;
  useConfigStore.setState({ config: {} } as never);
  useProcessingModeStore.setState({ activeMode: 'cloud' });
});
afterAll(() => {
  global.WebSocket = originalWebSocket;
});

const events = (received: { data: string }[]) =>
  received.map((event) => JSON.parse(event.data) as Record<string, unknown>);

describe('live adapter', () => {
  it("answers the transport's Stop handshake so a Deepgram meeting finishes", () => {
    jest.useFakeTimers();
    const received: { data: string }[] = [];
    const adapter = deepgramLiveSocket('dg-key', 24000);
    adapter.onmessage = (event) => received.push(event);
    socket.open();
    adapter.send(
      JSON.stringify({ type: 'transcription_session.update', session: { turn_detection: null } }),
    );
    jest.runOnlyPendingTimers();
    expect(events(received).at(-1)).toEqual({
      type: 'transcription_session.updated',
      session: { turn_detection: null },
    });
    adapter.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    expect(socket.sent.at(-1)).toBe('{"type":"Finalize"}');
    socket.receive({
      type: 'Results',
      is_final: true,
      from_finalize: true,
      start: 1,
      duration: 1,
      channel: {
        alternatives: [
          {
            transcript: 'Last words.',
            words: [
              { punctuated_word: 'Last', start: 1, end: 1.4, speaker: 1 },
              { punctuated_word: 'words.', start: 1.4, end: 1.9, speaker: 1 },
            ],
          },
        ],
      },
    });
    const tail = events(received).slice(-2);
    expect(tail[0]).toMatchObject({ transcript: 'Last words.', speaker: '1' });
    expect(tail[1]).toEqual({ type: 'input_audio_buffer.committed' });
    jest.useRealTimers();
  });

  it('lets Stop finish when the provider never answers the commit', () => {
    jest.useFakeTimers();
    const received: { data: string }[] = [];
    const adapter = assemblyAiLiveSocket('token', 24000);
    adapter.onmessage = (event) => received.push(event);
    socket.open();
    adapter.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    expect(events(received)).toEqual([]);
    jest.advanceTimersByTime(3000);
    expect(events(received)).toEqual([{ type: 'input_audio_buffer.committed' }]);
    jest.useRealTimers();
  });

  it('turns audio appends into PCM bytes and a commit into the provider’s finish', () => {
    const adapter = liveAdapter({
      url: 'wss://x',
      commit: '{"type":"Finalize"}',
      translate: () => {},
    });
    socket.open();
    adapter.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: 'AQIDBA==' }));
    adapter.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    expect(Array.from(new Uint8Array(socket.sent[0] as ArrayBuffer))).toEqual([1, 2, 3, 4]);
    expect(socket.sent[1]).toBe('{"type":"Finalize"}');
  });

  it('shows the newest caption, clears it when the turn finishes, and keeps the timing', () => {
    const received: { data: string }[] = [];
    const adapter = liveAdapter({
      url: 'wss://x',
      translate: (message, emit) => {
        const { kind, text } = message as { kind: string; text: string };
        if (kind === 'partial') emit.partial(text);
        else emit.final(text, 1000, 2500);
      },
    });
    adapter.onmessage = (event) => received.push(event);
    socket.receive({ kind: 'partial', text: 'hello' });
    socket.receive({ kind: 'partial', text: 'hello there' });
    socket.receive({ kind: 'final', text: 'Hello there.' });
    const types = events(received).map((event) => event.type);
    expect(types).toEqual([
      'conversation.item.input_audio_transcription.delta',
      'conversation.item.input_audio_transcription.completed',
      'conversation.item.input_audio_transcription.delta',
      'conversation.item.input_audio_transcription.completed',
      'input_audio_buffer.speech_started',
      'input_audio_buffer.speech_stopped',
      'conversation.item.input_audio_transcription.completed',
    ]);
    const last = events(received).at(-1)!;
    expect(last.transcript).toBe('Hello there.');
    expect(events(received)[4].audio_start_ms).toBe(1000);
  });
});

describe('Deepgram', () => {
  it('streams Nova-3 at the meeting rate, with the key in the subprotocol', () => {
    deepgramLiveSocket('dg-key', 24000, 'de');
    expect(socket.protocols).toEqual(['token', 'dg-key']);
    expect(socket.url).toContain('model=nova-3');
    expect(socket.url).toContain('sample_rate=24000');
    expect(socket.url).toContain('language=de');
  });

  it('reads interim and final results', () => {
    const received: { data: string }[] = [];
    const adapter = deepgramLiveSocket('dg-key', 24000);
    adapter.onmessage = (event) => received.push(event);
    socket.receive({
      type: 'Results',
      is_final: false,
      channel: { alternatives: [{ transcript: 'hi' }] },
    });
    socket.receive({
      type: 'Results',
      is_final: true,
      start: 1.5,
      duration: 1,
      channel: { alternatives: [{ transcript: 'Hi all.' }] },
    });
    const final = events(received).at(-1)!;
    expect(final.transcript).toBe('Hi all.');
    expect(
      events(received).find((event) => event.type === 'input_audio_buffer.speech_stopped'),
    ).toMatchObject({ audio_end_ms: 2500 });
  });

  it('transcribes an upload with Nova-3 and the dictionary as key terms', async () => {
    mockUpload.mockResolvedValue({
      status: 200,
      body: JSON.stringify({
        metadata: { duration: 4.2 },
        results: { channels: [{ alternatives: [{ transcript: 'Ship it on Friday.' }] }] },
      }),
    });
    await expect(
      deepgramProvider.transcribe({
        apiKey: 'dg-key',
        modelId: 'nova-3',
        audioUri: 'file:///a.wav',
        mimeType: 'audio/wav',
        prompt: 'OpenWhispr, Gizmo',
      }),
    ).resolves.toEqual({ text: 'Ship it on Friday.', duration: 4.2 });
    const [url, , options] = mockUpload.mock.calls[0];
    expect(url).toContain('language=multi');
    expect(url).toContain('keyterm=OpenWhispr');
    expect(url).toContain('keyterm=Gizmo');
    expect(options.headers.Authorization).toBe('Token dg-key');
  });

  it('reports a refused key the way the other providers do', async () => {
    mockUpload.mockResolvedValue({ status: 401, body: '{}' });
    await expect(
      deepgramProvider.transcribe({ apiKey: 'bad', modelId: 'nova-3', audioUri: 'file:///a.wav' }),
    ).rejects.toMatchObject({ code: 'INVALID_CREDENTIAL' });
  });
});

describe('AssemblyAI', () => {
  it('keeps only the formatted copy of a finished turn', () => {
    const received: { data: string }[] = [];
    const adapter = assemblyAiLiveSocket('tmp-token', 24000);
    expect(socket.url).toContain('token=tmp-token');
    expect(socket.url).toContain('speech_model=assemblyai-stt-3-7-realtime');
    expect(socket.url).toContain('sample_rate=24000');
    adapter.onmessage = (event) => received.push(event);
    socket.receive({ type: 'Turn', transcript: 'hello every', end_of_turn: false });
    socket.receive({ type: 'Turn', transcript: 'hello everyone', end_of_turn: true });
    socket.receive({
      type: 'Turn',
      transcript: 'Hello, everyone.',
      end_of_turn: true,
      turn_is_formatted: true,
      words: [{ start: 200 }, { end: 1400 }],
    });
    const finals = events(received).filter(
      (event) =>
        event.type === 'conversation.item.input_audio_transcription.completed' && event.transcript,
    );
    expect(finals).toHaveLength(1);
    expect(finals[0].transcript).toBe('Hello, everyone.');
  });

  it('uploads, asks for an STT 3.7 transcript with Universal-2 behind it, and polls', async () => {
    jest.useFakeTimers();
    mockUpload.mockResolvedValue({
      status: 200,
      body: JSON.stringify({ upload_url: 'https://cdn/a' }),
    });
    const responses = [
      { id: 't1' },
      { status: 'processing' },
      { status: 'completed', text: 'All set.', audio_duration: 3 },
    ];
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => responses.shift(),
    })) as never;
    const result = assemblyAiProvider.transcribe({
      apiKey: 'aai-key',
      modelId: 'assemblyai-stt-3-7',
      audioUri: 'file:///a.wav',
      language: 'en',
    });
    await jest.advanceTimersByTimeAsync(1500);
    await expect(result).resolves.toEqual({ text: 'All set.', duration: 3 });
    const create = JSON.parse((global.fetch as jest.Mock).mock.calls[0][1].body);
    expect(create).toMatchObject({
      audio_url: 'https://cdn/a',
      speech_models: ['assemblyai-stt-3-7', 'universal-2'],
      language_code: 'en',
    });
    jest.useRealTimers();
  });
});

describe('live meetings on a key', () => {
  it('uses OpenWhispr Cloud with no key saved for meetings, and a saved key in any mode', () => {
    expect(liveMeetingDeps()).toEqual({});
    useConfigStore.setState({
      config: {
        inference: { meeting: { mode: 'providers', providerId: 'deepgram', modelId: 'nova-3' } },
      },
    } as never);
    // Tasks are independent now: the Default (or a leftover Local Mode) doesn't hide the key.
    useProcessingModeStore.setState({ activeMode: 'private' });
    expect(meetingKey()?.providerId).toBe('deepgram');
  });

  it('opens a Deepgram socket with the saved key for every leg', async () => {
    useConfigStore.setState({
      config: {
        inference: { meeting: { mode: 'providers', providerId: 'deepgram', modelId: 'nova-3' } },
      },
    } as never);
    const deps = liveMeetingDeps('en');
    const secret = await deps.fetchClientSecret!();
    expect(secret).toBe('key-for-provider.deepgram');
    deps.wsFactory!('wss://api.openai.com/v1/realtime', [
      'realtime',
      `openai-insecure-api-key.${secret}`,
    ]);
    expect(socket.protocols).toEqual(['token', 'key-for-provider.deepgram']);
  });

  it('mints an OpenAI Realtime secret on the phone with the user’s key', async () => {
    useConfigStore.setState({
      config: {
        inference: {
          meeting: { mode: 'providers', providerId: 'openai', modelId: 'gpt-4o-transcribe' },
        },
      },
    } as never);
    global.fetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ value: 'ek_1' }),
    })) as never;
    const deps = liveMeetingDeps('fr');
    expect(deps.wsFactory).toBeUndefined();
    await expect(deps.fetchClientSecret!()).resolves.toBe('ek_1');
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('https://api.openai.com/v1/realtime/client_secrets');
    expect(init.headers.Authorization).toBe('Bearer key-for-provider.openai');
    expect(JSON.parse(init.body).session.audio.input.transcription).toEqual({
      model: 'gpt-4o-transcribe',
      language: 'fr',
    });
  });
});

describe('key check for the speech providers', () => {
  it('sends Deepgram’s Token scheme and AssemblyAI’s bare key', async () => {
    const fetcher = jest.fn(
      async (_url: string, _init: RequestInit) => ({ status: 200 }) as Response,
    );
    await checkProviderKey('deepgram', 'dg', fetcher as never);
    await checkProviderKey('assemblyai', 'aai', fetcher as never);
    expect((fetcher.mock.calls[0][1].headers as Record<string, string>).Authorization).toBe(
      'Token dg',
    );
    expect(fetcher.mock.calls[1][0]).toBe('https://api.assemblyai.com/v2/transcript?limit=1');
    expect((fetcher.mock.calls[1][1].headers as Record<string, string>).Authorization).toBe('aai');
  });

  it('falls back to Deepgram’s projects when the token endpoint is missing', async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce({ status: 404 })
      .mockResolvedValueOnce({ status: 200 });
    await expect(checkProviderKey('deepgram', 'dg', fetcher as never)).resolves.toEqual({
      state: 'connected',
    });
    expect(fetcher.mock.calls[1][0]).toBe('https://api.deepgram.com/v1/projects');
  });
});

describe('Android model choices (researched 18 Nov 2026)', () => {
  const { providerModels, startingModel } =
    require('../settings/ownKey') as typeof import('../settings/ownKey');
  const { upgradeSavedModels } =
    require('../settings/androidModels') as typeof import('../settings/androidModels');
  require('../providers/register');

  it('starts OpenAI text on GPT-6 Luna and hides the retiring transcription models', () => {
    expect(providerModels('openai', 'cleanup')[0]).toBe('gpt-6-luna');
    expect(providerModels('openai', 'dictation')).not.toEqual(
      expect.arrayContaining(['gpt-4o-transcribe']),
    );
    expect(providerModels('openai', 'dictation')).not.toContain('whisper-1');
    expect(startingModel('openai', 'upload')).toBe('gpt-transcribe');
  });

  it('offers twelve current OpenRouter models, GPT-6 Luna first, and no GPT-4', () => {
    const models = providerModels('openrouter', 'cleanup');
    expect(models).toHaveLength(12);
    expect(models[0]).toBe('openai/gpt-6-luna');
    expect(models.some((id) => id.startsWith('openai/gpt-4'))).toBe(false);
  });

  it('moves saved choices off retired models, but leaves live OpenAI meetings on gpt-4o-transcribe', async () => {
    const updateConfig = jest.fn(async (change: object) =>
      useConfigStore.setState({
        config: { ...useConfigStore.getState().config, ...change },
      } as never),
    );
    useConfigStore.setState({
      updateConfig,
      config: {
        inference: {
          cleanup: { mode: 'providers', providerId: 'openrouter', modelId: 'openai/gpt-4.1-mini' },
          upload: { mode: 'providers', providerId: 'assemblyai', modelId: 'universal' },
          dictation: { mode: 'providers', providerId: 'openai', modelId: 'gpt-4o-transcribe' },
          meeting: { mode: 'providers', providerId: 'openai', modelId: 'gpt-4o-transcribe' },
        },
      },
    } as never);
    await upgradeSavedModels();
    const inference = useConfigStore.getState().config?.inference;
    expect(inference?.cleanup?.modelId).toBe('openai/gpt-6-luna');
    expect(inference?.upload?.modelId).toBe('assemblyai-stt-3-7');
    expect(inference?.dictation?.modelId).toBe('gpt-transcribe');
    expect(inference?.meeting?.modelId).toBe('gpt-4o-transcribe');
  });
});

describe('AssemblyAI turns', () => {
  it('splits a turn where its words change speaker, keeping the formatted text', () => {
    expect(
      turnSpeakerRuns('What went wrong? We set a date.', [
        { text: 'what', start: 100, end: 300, speaker: 'A' },
        { text: 'went', start: 300, end: 500, speaker: 'A' },
        { text: 'wrong', start: 500, end: 800, speaker: 'A' },
        { text: 'we', start: 1200, end: 1300, speaker: 'B' },
        { text: 'set', start: 1300, end: 1500, speaker: 'PENDING' },
        { text: 'a', start: 1500, end: 1600, speaker: 'B' },
        { text: 'date', start: 1600, end: 1900, speaker: 'B' },
      ]),
    ).toEqual([
      { text: 'What went wrong?', startMs: 100, endMs: 800, speaker: 'A' },
      { text: 'We set a date.', startMs: 1200, endMs: 1900, speaker: 'B' },
    ]);
  });

  it('leaves a one-speaker turn, or one without word speakers, whole', () => {
    expect(
      turnSpeakerRuns('Right.', [{ text: 'right', start: 0, end: 300, speaker: 'A' }]),
    ).toEqual([]);
    expect(turnSpeakerRuns('Hi there.', [{ text: 'hi' }, { text: 'there' }])).toEqual([]);
  });

  it('gives words before the first attributed one to that speaker', () => {
    expect(
      turnSpeakerRuns('so yes. Okay', [
        { text: 'so', start: 0, end: 100, speaker: 'PENDING' },
        { text: 'yes', start: 100, end: 300, speaker: 'B' },
        { text: 'okay', start: 900, end: 1200, speaker: 'A' },
      ]).map((run) => [run.text, run.speaker]),
    ).toEqual([
      ['so yes.', 'B'],
      ['Okay', 'A'],
    ]);
  });

  it('sends each piece of a split turn as its own line with its speaker', () => {
    const received: { data: string }[] = [];
    const adapter = assemblyAiLiveSocket('token', 24000);
    adapter.onmessage = (event) => received.push(event);
    socket.open();
    socket.receive({
      type: 'Turn',
      end_of_turn: true,
      turn_is_formatted: true,
      transcript: 'Ready? Yes.',
      speaker_label: 'B',
      words: [
        { text: 'ready', start: 0, end: 400, speaker: 'A' },
        { text: 'yes', start: 900, end: 1200, speaker: 'B' },
      ],
    });
    const lines = events(received).filter(
      (event) => event.type === 'conversation.item.input_audio_transcription.completed',
    );
    expect(lines.map((line) => [line.transcript, line.speaker])).toEqual([
      ['Ready?', 'A'],
      ['Yes.', 'B'],
    ]);
  });
});

describe('Gemini live meetings', () => {
  const setupComplete = () => socket.receive({ setupComplete: {} });
  const content = (serverContent: object) => socket.receive({ serverContent });
  // 24 kHz PCM16: 48,000 bytes is one second.
  const oneSecond = Buffer.alloc(48000).toString('base64');

  it('opens only once Gemini accepts the setup, then sends audio as JSON', () => {
    const adapter = geminiLiveSocket('AIza key', 24000, 'gemini-3.5-transcribe-live', 'en');
    const opened = jest.fn();
    adapter.onopen = opened;
    expect(socket.url).toBe(
      'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=AIza%20key',
    );
    socket.open();
    expect(JSON.parse(socket.sent[0] as string)).toEqual({
      setup: {
        model: 'models/gemini-3.5-transcribe-live',
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: { languageCodes: ['en'] },
        realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: 500 } },
      },
    });
    // Audio before setupComplete would be thrown away by Google, so the transport waits.
    expect(adapter.readyState).toBe(0);
    expect(opened).not.toHaveBeenCalled();
    adapter.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: 'AQIDBA==' }));
    expect(socket.sent).toHaveLength(1);
    setupComplete();
    expect(adapter.readyState).toBe(1);
    expect(opened).toHaveBeenCalledTimes(1);
    adapter.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: 'AQIDBA==' }));
    expect(JSON.parse(socket.sent[1] as string)).toEqual({
      realtimeInput: { audio: { data: 'AQIDBA==', mimeType: 'audio/pcm;rate=24000' } },
    });
  });

  it('reads Gemini’s replies from binary frames, as Google sends them', () => {
    const adapter = geminiLiveSocket('k', 24000);
    const opened = jest.fn();
    adapter.onopen = opened;
    socket.open();
    const bytes = new TextEncoder().encode(JSON.stringify({ setupComplete: {} }));
    socket.onmessage?.({
      data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });
    expect(opened).toHaveBeenCalledTimes(1);
    expect(adapter.readyState).toBe(1);
  });

  it('auto-detects the language when none was picked', () => {
    geminiLiveSocket('k', 24000, undefined, 'auto');
    socket.open();
    expect(JSON.parse(socket.sent[0] as string).setup.inputAudioTranscription).toEqual({});
  });

  it('turns captions and lines into Realtime events, timed by the audio sent', () => {
    const received: { data: string }[] = [];
    const adapter = geminiLiveSocket('k', 24000);
    adapter.onmessage = (event) => received.push(event);
    socket.open();
    setupComplete();
    for (let second = 0; second < 3; second++)
      adapter.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: oneSecond }));
    content({ interimInputTranscription: { text: 'Hello' } });
    for (let second = 0; second < 2; second++)
      adapter.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: oneSecond }));
    content({ inputTranscription: { text: 'Hello there.' }, generationComplete: true });
    // The next caption restates the finished line; only the new words show.
    content({ interimInputTranscription: { text: 'Hello there.Next one' } });
    expect(events(received)).toEqual([
      {
        type: 'conversation.item.input_audio_transcription.delta',
        item_id: 'partial_1',
        delta: 'Hello',
      },
      {
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'partial_1',
        transcript: '',
      },
      { type: 'input_audio_buffer.speech_started', item_id: 'turn_2', audio_start_ms: 2300 },
      { type: 'input_audio_buffer.speech_stopped', item_id: 'turn_2', audio_end_ms: 4200 },
      {
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'turn_2',
        transcript: 'Hello there.',
      },
      {
        type: 'conversation.item.input_audio_transcription.delta',
        item_id: 'partial_3',
        delta: 'Next one',
      },
    ]);
  });

  it('ends the stream on Stop and answers once Gemini finishes the last line', () => {
    jest.useFakeTimers();
    const received: { data: string }[] = [];
    const adapter = geminiLiveSocket('k', 24000);
    adapter.onmessage = (event) => received.push(event);
    socket.open();
    setupComplete();
    adapter.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    expect(JSON.parse(socket.sent.at(-1) as string)).toEqual({
      realtimeInput: { audioStreamEnd: true },
    });
    content({ inputTranscription: { text: 'Bye.' }, generationComplete: true });
    expect(events(received).at(-1)).toEqual({ type: 'input_audio_buffer.committed' });
    jest.useRealTimers();
  });

  it('reports a refused key as the close that ends the meeting', () => {
    const adapter = geminiLiveSocket('bad', 24000);
    const closed = jest.fn();
    adapter.onclose = closed;
    socket.open();
    socket.onclose?.({ code: 1007 });
    expect(closed).toHaveBeenCalledWith({ code: 1008 });
  });

  it('runs a meeting on the saved Gemini key, on a new session every 9 minutes', async () => {
    useConfigStore.setState({
      config: {
        inference: {
          meeting: {
            mode: 'providers',
            providerId: 'gemini',
            modelId: 'gemini-3.5-transcribe-live',
          },
        },
      },
    } as never);
    const deps = liveMeetingDeps('fr');
    expect(deps.rotationMs).toBe(GEMINI_LIVE_ROTATION_MS);
    expect(GEMINI_LIVE_ROTATION_MS).toBeLessThan(10 * 60 * 1000);
    const secret = await deps.fetchClientSecret!();
    expect(secret).toBe('key-for-provider.gemini');
    deps.wsFactory!('wss://api.openai.com/v1/realtime', [
      'realtime',
      `openai-insecure-api-key.${secret}`,
    ]);
    expect(socket.url).toContain('?key=key-for-provider.gemini');
    socket.open();
    expect(JSON.parse(socket.sent[0] as string).setup.inputAudioTranscription).toEqual({
      languageCodes: ['fr'],
    });
  });
});
