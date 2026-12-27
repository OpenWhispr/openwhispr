import {
  clearKeyboardDirectOutbox,
  drainKeyboardDirectOutbox,
  startKeyboardDirectOutbox,
  type OutboxDeps,
} from '@/lib/keyboardDirectOutbox';

const mockList = jest.fn();
const mockRead = jest.fn();
const mockSave = jest.fn();
let mockActiveUserId = 'u1';
let mockInitialized = true;
let mockOnAuth: (() => void) | undefined;

jest.mock('expo-file-system/legacy', () => ({
  readDirectoryAsync: (...args: string[]) => mockList(...args),
  readAsStringAsync: (...args: string[]) => mockRead(...args),
  deleteAsync: async () => undefined,
}));
jest.mock('react-native', () => ({
  Platform: require('./reactNativePlatformMock').mockIosPlatform,
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
jest.mock('expo-router', () => ({ router: { push: jest.fn() } }));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: {
    getState: () => ({ user: { id: mockActiveUserId }, isInitialized: mockInitialized }),
    subscribe: (listener: () => void) => {
      mockOnAuth = listener;
      return () => {
        mockOnAuth = undefined;
      };
    },
  },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({}) },
}));
jest.mock('@/store/useTranscriptStore', () => ({
  useTranscriptStore: {
    getState: () => ({ isLoaded: true, transcripts: [], addTranscript: mockSave }),
  },
}));
jest.mock('@/lib/productEvents', () => ({
  captureDictationContext: jest.fn(),
  recordDictationCompleted: jest.fn(),
}));
jest.mock('../../../modules/app-group-storage/src', () => ({
  AppGroupStorage: { getAppGroupContainerPath: () => '/group' },
}));

const NOW = Date.parse('2026-11-20T12:00:00.000Z');
const MINUTE = 60_000;

function record(overrides: Record<string, unknown> = {}) {
  return {
    jobId: 'job-1',
    status: 'completed',
    userId: 'u1',
    startedAtMs: NOW - 30 * MINUTE,
    completedAtMs: NOW - 29 * MINUTE,
    durationMs: 4_000,
    tone: 'formal',
    text: 'Send it to a@b.co.',
    originalText: 'send it to my email',
    cleanupApplied: true,
    ...overrides,
  };
}

function harness(
  files: Record<string, string>,
  options: { userId?: string | null; history?: string[]; wrapFails?: boolean } = {},
) {
  const disk = { ...files };
  const added: unknown[] = [];
  const failed: unknown[] = [];
  const events: unknown[] = [];
  const deps: OutboxDeps = {
    files: {
      list: async () => Object.keys(disk),
      read: async (name) => disk[name] ?? null,
      size: async (name) => disk[name]?.length ?? null,
      remove: async (name) => {
        delete disk[name];
      },
      uri: (name) => `file:///group/direct-dictations/${name}`,
    },
    now: () => NOW,
    userId: () => (options.userId === undefined ? 'u1' : options.userId),
    hasTranscript: async (jobId) => (options.history ?? []).includes(jobId),
    addTranscript: async (input) => {
      added.push(input);
    },
    addFailedTranscript: async (input) => {
      failed.push(input);
    },
    recordCompleted: (input) => {
      events.push(input);
    },
    wrapPcmAsWav: async (pcmName, wavName) => {
      if (options.wrapFails || !(pcmName in disk)) return false;
      disk[wavName] = `wav(${disk[pcmName]})`;
      return true;
    },
  };
  return { disk, added, failed, events, deps };
}

it('imports a guest OpenAI take without touching another account and pins the retry route', async () => {
  const owner = 'device:keyboard-openai';
  const h = harness(
    {
      'job-1.json': JSON.stringify(
        record({
          userId: owner,
          engine: 'openai',
          openAIModel: 'gpt-4o-transcribe',
          openAICleanupModel: 'gpt-5-mini',
          status: 'failed',
        }),
      ),
      'job-1.m4a': 'fake audio',
      'job-2.json': JSON.stringify(record({ jobId: 'job-2', userId: 'u2' })),
    },
    { userId: owner },
  );
  expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({ completed: 0, failed: 1, dropped: 0 });
  expect(h.failed[0]).toMatchObject({
    provider: 'byok',
    inferenceRoute: {
      mode: 'providers',
      scope: 'dictation',
      providerId: 'openai',
      modelId: 'gpt-4o-transcribe',
      endpoint: 'https://api.openai.com/v1',
      credentialRef: 'provider.openai',
    },
    cleanupRoute: { modelId: 'gpt-5-mini', scope: 'cleanup' },
  });
  expect(h.disk['job-2.json']).toBeDefined();
});

it('brings a guest’s OpenAI takes into the account that signs in', async () => {
  const h = harness({
    'job-1.json': JSON.stringify(
      record({
        userId: 'device:keyboard-openai',
        engine: 'openai',
        openAIModel: 'gpt-4o-transcribe',
      }),
    ),
  });
  expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({ completed: 1, failed: 0, dropped: 0 });
  expect(h.added[0]).toMatchObject({
    provider: 'byok',
    cleanupUnavailable: 'Cleanup is off for this recording.',
    cleanupWarning: undefined,
  });
  expect(h.events).toEqual([]);
  expect(h.disk).toEqual({});
});

it('waits for an in-flight account-switch transcript wipe before importing guest takes', async () => {
  const order: string[] = [];
  let finishWipe!: () => void;
  const h = harness({
    'job-1.json': JSON.stringify(
      record({
        userId: 'device:keyboard-openai',
        engine: 'openai',
        openAIModel: 'gpt-4o-transcribe',
      }),
    ),
  });
  const baseAdd = h.deps.addTranscript;
  h.deps.addTranscript = async (input, mayWrite) => {
    order.push('add');
    await baseAdd(input, mayWrite);
  };
  h.deps.waitForAccountReconcile = () =>
    new Promise<void>((resolve) => {
      finishWipe = () => {
        order.push('wipe');
        resolve();
      };
    });

  const draining = drainKeyboardDirectOutbox(h.deps);
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(h.added).toEqual([]);
  finishWipe();
  await draining;
  expect(order).toEqual(['wipe', 'add']);
  expect(h.added).toHaveLength(1);
});

it.each([
  ['OpenAI cleanup failed', { openAICleanupModel: 'gpt-5-mini', cleanupApplied: false }, true],
  ['on-device cleanup failed', { openAIAppleCleanup: true, cleanupApplied: false }, true],
  ['cleanup worked', { openAICleanupModel: 'gpt-5-mini', cleanupApplied: true }, false],
  [
    'a raw style asked for none',
    {
      openAICleanupModel: 'gpt-5-mini',
      cleanupApplied: false,
      styleRule: { id: 'r1', name: 'Raw', mode: 'raw' },
    },
    false,
  ],
])('warns in History only when cleanup failed: %s', async (_label, fields, warns) => {
  const h = harness({
    'job-1.json': JSON.stringify(
      record({ engine: 'openai', openAIModel: 'gpt-4o-transcribe', ...fields }),
    ),
  });
  await drainKeyboardDirectOutbox(h.deps);
  expect((h.added[0] as { cleanupWarning?: string }).cleanupWarning).toBe(
    warns ? 'Cleanup failed. Your raw transcript is saved.' : undefined,
  );
});

it('pins apple-fm cleanup route for failed OpenAI takes that used Apple Intelligence cleanup', async () => {
  const h = harness({
    'job-1.json': JSON.stringify(
      record({
        status: 'failed',
        engine: 'openai',
        openAIModel: 'gpt-4o-transcribe',
        openAIAppleCleanup: true,
        text: undefined,
        originalText: undefined,
      }),
    ),
    'job-1.m4a': 'audio-bytes',
  });
  await drainKeyboardDirectOutbox(h.deps);
  expect(h.failed[0]).toMatchObject({
    provider: 'byok',
    inferenceRoute: {
      mode: 'providers',
      providerId: 'openai',
      modelId: 'gpt-4o-transcribe',
      scope: 'dictation',
    },
    cleanupRoute: {
      mode: 'local',
      scope: 'cleanup',
      modelId: 'apple-fm',
    },
  });
});

it('waits for sign-in to be restored before reading anything', async () => {
  mockList.mockReset().mockResolvedValue([]);
  mockInitialized = false;
  const stop = startKeyboardDirectOutbox();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockList).not.toHaveBeenCalled();
    mockInitialized = true;
    mockOnAuth?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockList).toHaveBeenCalledTimes(1);
  } finally {
    mockInitialized = true;
    stop();
    mockList.mockReset();
  }
});

it('drains the new account after a switch interrupts an in-flight pass', async () => {
  let finishListing!: (names: string[]) => void;
  mockList
    .mockImplementationOnce(
      () =>
        new Promise<string[]>((resolve) => {
          finishListing = resolve;
        }),
    )
    .mockResolvedValueOnce(['job-2.json']);
  mockRead.mockImplementation(async (path: string) =>
    path.endsWith('job-1.json')
      ? JSON.stringify(record())
      : JSON.stringify(record({ jobId: 'job-2', userId: 'u2' })),
  );
  mockActiveUserId = 'u1';
  const stop = startKeyboardDirectOutbox();
  try {
    mockActiveUserId = 'u2';
    mockOnAuth?.();
    finishListing(['job-1.json']);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mockList).toHaveBeenCalledTimes(2);
    expect(mockSave).toHaveBeenCalledTimes(1);
    expect(mockSave).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job-2' }),
      expect.any(Function),
    );
  } finally {
    stop();
  }
});

describe('drainKeyboardDirectOutbox', () => {
  it('turns a completed dictation into a History row and a counted event, dated when it finished', async () => {
    const h = harness({ 'job-1.json': JSON.stringify(record()) });
    const result = await drainKeyboardDirectOutbox(h.deps);
    expect(result).toEqual({ completed: 1, failed: 0, dropped: 0 });
    expect(h.added).toEqual([
      {
        id: 'job-1',
        jobId: 'job-1',
        text: 'Send it to a@b.co.',
        originalText: 'send it to my email',
        provider: 'cloud',
        requestContext: 'keyboard',
        keyboardTone: 'formal',
        duration: 4,
        spokenDurationMs: 4000,
        createdAt: NOW - 29 * MINUTE,
      },
    ]);
    expect(h.events).toEqual([
      { captureId: 'job-1', words: 5, occurredAt: NOW - 29 * MINUTE, provider: 'cloud' },
    ]);
    expect(h.disk).toEqual({});
  });

  it('records translatedTo on the History row', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({ text: 'Envíalo a a@b.co.', translationTarget: 'es', translatedTo: 'es' }),
      ),
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.added).toEqual([
      expect.objectContaining({
        text: 'Envíalo a a@b.co.',
        originalText: 'send it to my email',
        translatedTo: 'es',
      }),
    ]);
  });

  it('leaves translatedTo off a row the keyboard did not translate', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({ translationTarget: 'es', translatedTo: null, translationFailed: false }),
      ),
    });
    await drainKeyboardDirectOutbox(h.deps);
    // An unchanged reply was already in the target language: no warning.
    expect(h.added).toEqual([
      expect.objectContaining({ translatedTo: undefined, cleanupWarning: undefined }),
    ]);
  });

  it('warns on a row the keyboard could not translate', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({ translationTarget: 'es', translatedTo: null, translationFailed: true }),
      ),
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.added).toEqual([
      expect.objectContaining({
        text: 'Send it to a@b.co.',
        translatedTo: undefined,
        cleanupWarning: "Couldn't translate to Spanish. The text was left untranslated.",
      }),
    ]);
  });

  it('warns about nothing without a target, or for a record from before the flag', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(record({ translationFailed: true })),
      'job-2.json': JSON.stringify(record({ jobId: 'job-2', translationTarget: 'es' })),
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.added).toEqual([
      expect.objectContaining({ id: 'job-1', cleanupWarning: undefined }),
      expect.objectContaining({ id: 'job-2', cleanupWarning: undefined }),
    ]);
  });

  it('keeps a record if the account changes during the History lookup', async () => {
    const json = JSON.stringify(record());
    const h = harness({ 'job-1.json': json });
    h.deps.hasTranscript = async () => {
      h.deps.userId = () => 'u2';
      return false;
    };
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.added).toEqual([]);
    expect(h.events).toEqual([]);
    expect(h.disk).toEqual({ 'job-1.json': json });
  });

  it('removes an interrupted encoder output when a job is imported', async () => {
    const h = harness({ 'job-1.json': JSON.stringify(record()), 'job-1.partial.m4a': 'partial' });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.disk).toEqual({});
  });

  it('adds nothing twice', async () => {
    const h = harness({ 'job-1.json': JSON.stringify(record()) }, { history: ['job-1'] });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.added).toEqual([]);
    expect(h.events).toEqual([]);
    expect(h.disk).toEqual({});
  });

  it("drops another account's dictations with their audio", async () => {
    const h = harness({
      'job-1.json': JSON.stringify(record({ userId: 'u2', status: 'failed' })),
      'job-1.m4a': 'audio',
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 0,
      dropped: 1,
    });
    expect(h.added).toEqual([]);
    expect(h.failed).toEqual([]);
    expect(h.disk).toEqual({});
  });

  it('reads and deletes nothing when nobody is signed in', async () => {
    const h = harness({ 'job-1.json': JSON.stringify(record()) }, { userId: null });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 0,
      dropped: 0,
    });
    expect(Object.keys(h.disk)).toEqual(['job-1.json']);
  });

  it('turns a failed dictation into a retryable row that takes its audio', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(record({ status: 'failed', text: null, originalText: null })),
      'job-1.m4a': 'audio',
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 1,
      dropped: 0,
    });
    expect(h.failed).toEqual([
      {
        id: 'job-1',
        jobId: 'job-1',
        audioUrl: 'file:///group/direct-dictations/job-1.m4a',
        audioFileName: 'job-1.m4a',
        audioMimeType: 'audio/mp4',
        duration: 4,
        spokenDurationMs: 4000,
        provider: 'cloud',
        requestContext: 'keyboard',
        keyboardTone: 'formal',
        errorMessage: "Couldn't transcribe. Tap to retry.",
        createdAt: NOW - 30 * MINUTE,
      },
    ]);
    expect(h.disk).toEqual({});
  });

  it('gives a failed dictation the target it was recorded with, so a retry translates it', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({ status: 'failed', text: null, originalText: null, translationTarget: 'es' }),
      ),
      'job-1.m4a': 'audio',
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.failed).toEqual([expect.objectContaining({ translationTarget: 'es' })]);
    // translatedTo means it was translated; this row wasn't.
    expect(h.failed[0]).not.toHaveProperty('translatedTo');
  });

  it('preserves audio for a later drain when saving the History row fails', async () => {
    const files = {
      'job-1.json': JSON.stringify(record({ status: 'failed' })),
      'job-1.m4a': 'audio',
    };
    const h = harness(files);
    const save = h.deps.addFailedTranscript;
    h.deps.addFailedTranscript = async () => {
      throw new Error('storage unavailable');
    };
    await expect(drainKeyboardDirectOutbox(h.deps)).rejects.toThrow('storage unavailable');
    expect(h.disk).toEqual(files);
    h.deps.addFailedTranscript = save;
    expect((await drainKeyboardDirectOutbox(h.deps)).failed).toBe(1);
    expect(h.disk).toEqual({});
  });

  it('recovers the duration of a raw take interrupted before the keyboard saved it', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(record({ status: 'pending', durationMs: 0 })),
      'job-1.pcm': 'x'.repeat(64000),
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.failed).toEqual([expect.objectContaining({ duration: 2, spokenDurationMs: 2000 })]);
  });

  it('leaves a recent pending dictation to the keyboard', async () => {
    const files = {
      'job-1.json': JSON.stringify(record({ status: 'pending', startedAtMs: NOW - 5 * MINUTE })),
      'job-1.m4a': 'audio',
    };
    const h = harness(files);
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 0,
      dropped: 0,
    });
    expect(h.disk).toEqual(files);
  });

  it('treats a pending dictation older than 10 minutes as failed', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(record({ status: 'pending', startedAtMs: NOW - 11 * MINUTE })),
      'job-1.m4a': 'audio',
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 1,
      dropped: 0,
    });
    expect(h.failed).toHaveLength(1);
  });

  it('skips and keeps a record it cannot read', async () => {
    const h = harness({ 'broken.json': '{' });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 0,
      dropped: 0,
    });
    expect(Object.keys(h.disk)).toEqual(['broken.json']);
  });

  it('leaves audio with no record alone: the keyboard writes the record first', async () => {
    const h = harness({ 'job-9.m4a': 'audio' });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.disk).toEqual({ 'job-9.m4a': 'audio' });
  });

  it('rescues a take the keyboard was killed before encoding as a retryable WAV', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(record({ status: 'pending', startedAtMs: NOW - 11 * MINUTE })),
      'job-1.pcm': 'raw',
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 1,
      dropped: 0,
    });
    expect(h.failed).toEqual([
      expect.objectContaining({
        id: 'job-1',
        audioUrl: 'file:///group/direct-dictations/job-1.wav',
        audioFileName: 'job-1.wav',
        audioMimeType: 'audio/wav',
      }),
    ]);
    expect(h.disk).toEqual({});
  });

  it('drops a failed dictation with no audio left, since there is nothing to retry', async () => {
    const h = harness({ 'job-1.json': JSON.stringify(record({ status: 'failed' })) });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 0,
      dropped: 1,
    });
    expect(h.failed).toEqual([]);
    expect(h.disk).toEqual({});
  });

  it('keeps the raw take and record when WAV conversion temporarily fails', async () => {
    const h = harness(
      { 'job-1.json': JSON.stringify(record({ status: 'failed' })), 'job-1.pcm': 'raw' },
      { wrapFails: true },
    );
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 0,
      dropped: 0,
    });
    expect(h.disk['job-1.pcm']).toBe('raw');
    expect(h.disk['job-1.json']).toBeDefined();
  });

  it('imports a completed Parakeet take as a local transcript', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({
          engine: 'parakeet-v2',
          text: 'send it to my email',
          originalText: null,
          cleanupApplied: null,
        }),
      ),
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 1,
      failed: 0,
      dropped: 0,
    });
    expect(h.added).toEqual([
      {
        id: 'job-1',
        jobId: 'job-1',
        text: 'send it to my email',
        originalText: 'send it to my email',
        provider: 'local',
        localOnly: true,
        requestContext: 'keyboard',
        keyboardTone: 'formal',
        duration: 4,
        spokenDurationMs: 4000,
        createdAt: NOW - 29 * MINUTE,
      },
    ]);
    expect(h.events).toEqual([
      { captureId: 'job-1', words: 5, occurredAt: NOW - 29 * MINUTE, provider: 'local' },
    ]);
    expect(h.disk).toEqual({});
  });

  it('a failed Parakeet take becomes a retryable local row', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({ engine: 'parakeet-v3', status: 'failed', text: null, originalText: null }),
      ),
      'job-1.pcm': 'raw',
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 1,
      dropped: 0,
    });
    expect(h.failed).toEqual([
      {
        id: 'job-1',
        jobId: 'job-1',
        audioUrl: 'file:///group/direct-dictations/job-1.wav',
        audioFileName: 'job-1.wav',
        audioMimeType: 'audio/wav',
        duration: 4,
        spokenDurationMs: 4000,
        provider: 'local',
        localOnly: true,
        requestContext: 'keyboard',
        keyboardTone: 'formal',
        errorMessage: "Couldn't transcribe. Tap to retry.",
        createdAt: NOW - 30 * MINUTE,
      },
    ]);
    expect(h.disk).toEqual({});
  });

  it('turns a Parakeet take the keyboard was killed while transcribing into a local row', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({
          engine: 'parakeet-v2',
          status: 'pending',
          startedAtMs: NOW - 11 * MINUTE,
          text: null,
          originalText: null,
        }),
      ),
      'job-1.pcm': 'raw',
      'job-1.wav': 'stale wav the transcriber was reading',
    });
    expect((await drainKeyboardDirectOutbox(h.deps)).failed).toBe(1);
    expect(h.failed).toEqual([
      expect.objectContaining({
        provider: 'local',
        localOnly: true,
        audioFileName: 'job-1.wav',
        audioMimeType: 'audio/wav',
      }),
    ]);
    expect(h.disk).toEqual({});
  });

  it('leaves a recent pending Parakeet take to the keyboard', async () => {
    const files = {
      'job-1.json': JSON.stringify(
        record({ engine: 'parakeet-v2', status: 'pending', startedAtMs: NOW - 5 * MINUTE }),
      ),
      'job-1.pcm': 'raw',
    };
    const h = harness(files);
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.failed).toEqual([]);
    expect(h.disk).toEqual(files);
  });

  it('a record without engine still imports as cloud', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(record()),
      'job-2.json': JSON.stringify(
        record({ jobId: 'job-2', engine: 'cloud', status: 'failed', text: null }),
      ),
      'job-2.m4a': 'audio',
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.added).toEqual([expect.objectContaining({ id: 'job-1', provider: 'cloud' })]);
    expect(h.events).toEqual([expect.objectContaining({ provider: 'cloud' })]);
    expect(h.failed).toEqual([expect.objectContaining({ id: 'job-2', provider: 'cloud' })]);
    expect(h.failed[0]).not.toHaveProperty('localOnly');
  });

  it('drops a voice assistant instruction instead of making it a History row', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({
          engine: 'assistant',
          status: 'pending',
          startedAtMs: NOW - 20 * MINUTE,
          text: null,
          originalText: null,
        }),
      ),
      'job-1.m4a': 'audio',
      'job-2.json': JSON.stringify(
        record({ jobId: 'job-2', engine: 'assistant', status: 'failed', text: null }),
      ),
      'job-2.pcm': 'raw',
      'job-3.json': JSON.stringify(
        record({ jobId: 'job-3', engine: 'assistant', status: 'completed', text: 'rewrite it' }),
      ),
      'job-4.json': JSON.stringify(
        record({
          jobId: 'job-4',
          engine: 'assistant',
          status: 'pending',
          startedAtMs: NOW - 2 * MINUTE,
          text: null,
          originalText: null,
        }),
      ),
      'job-4.m4a': 'in-flight',
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 0,
      failed: 0,
      dropped: 3,
    });
    expect(h.added).toEqual([]);
    expect(h.failed).toEqual([]);
    expect(Object.keys(h.disk).sort()).toEqual(['job-4.json', 'job-4.m4a']);
  });

  it('treats an engine it does not know as local, never as cloud', async () => {
    const h = harness({
      'job-1.json': JSON.stringify(
        record({ engine: 'whisper-tiny', status: 'failed', text: null, originalText: null }),
      ),
      'job-1.pcm': 'raw',
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.failed).toEqual([expect.objectContaining({ provider: 'local', localOnly: true })]);
  });

  it('never gives a failed local take a translation target, so its retry stays on the device', async () => {
    // The keyboard never records one for a Local take; a record that claims one anyway (hand-edited,
    // or a future engine) must not turn its retry into a translate request.
    const h = harness({
      'job-1.json': JSON.stringify(
        record({
          engine: 'parakeet-v3',
          status: 'failed',
          text: null,
          originalText: null,
          translationTarget: 'es',
        }),
      ),
      'job-1.pcm': 'raw',
    });
    await drainKeyboardDirectOutbox(h.deps);
    expect(h.failed).toEqual([
      expect.objectContaining({ provider: 'local', localOnly: true, translationTarget: undefined }),
    ]);
  });

  it("leaves the keyboard's model log alone", async () => {
    const h = harness({
      'local-model.log': '2027-01-15T08:00:00Z load parakeet-v2 ready in 0.5 s\n',
      'job-1.json': JSON.stringify(record()),
    });
    expect(await drainKeyboardDirectOutbox(h.deps)).toEqual({
      completed: 1,
      failed: 0,
      dropped: 0,
    });
    expect(h.disk).toEqual({
      'local-model.log': '2027-01-15T08:00:00Z load parakeet-v2 ready in 0.5 s\n',
    });
  });

  it('does nothing without the App Group folder', async () => {
    const h = harness({});
    expect(await drainKeyboardDirectOutbox({ ...h.deps, files: null })).toEqual({
      completed: 0,
      failed: 0,
      dropped: 0,
    });
  });
});

describe('clearKeyboardDirectOutbox', () => {
  it('removes completed, failed, and pending dictations with their audio while keeping model logs', async () => {
    const h = harness({
      'local-model.log': 'model log\n',
      'job-completed.json': JSON.stringify(record({ jobId: 'job-completed', status: 'completed' })),
      'job-failed.json': JSON.stringify(record({ jobId: 'job-failed', status: 'failed' })),
      'job-failed.m4a': 'audio',
      'job-pending.json': JSON.stringify(
        record({ jobId: 'job-pending', status: 'pending', startedAtMs: NOW - 2 * MINUTE }),
      ),
      'job-pending.pcm': 'raw',
      'job-pending.wav': 'wav',
      'job-pending.partial.m4a': 'partial',
    });

    await clearKeyboardDirectOutbox(h.deps.files);

    expect(h.disk).toEqual({ 'local-model.log': 'model log\n' });
  });

  it('cancels an in-flight startKeyboardDirectOutbox drain so cleared dictations are not written back', async () => {
    mockList.mockReset();
    mockRead.mockReset();
    mockSave.mockReset();
    let finishListing!: (names: string[]) => void;
    mockList
      .mockImplementationOnce(
        () =>
          new Promise<string[]>((resolve) => {
            finishListing = resolve;
          }),
      )
      .mockResolvedValueOnce([]);
    mockRead.mockResolvedValueOnce(JSON.stringify(record({ jobId: 'job-1', userId: 'u1' })));
    mockActiveUserId = 'u1';

    const stop = startKeyboardDirectOutbox();
    try {
      await clearKeyboardDirectOutbox();
      finishListing(['job-1.json']);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockSave).not.toHaveBeenCalled();
    } finally {
      stop();
    }
  });

  it('restores a failed direct take from its frozen styleRule snapshot without leaking stale tone', async () => {
    const h = harness({
      'job-failed-rule.json': JSON.stringify(
        record({
          jobId: 'job-failed-rule',
          status: 'failed',
          tone: 'formal',
          styleRuleId: 'rule-deleted',
          styleRule: {
            id: 'rule-deleted',
            mode: 'custom',
            customStyle: 'Use tight bullet points',
            language: 'en-GB',
            translationTarget: 'es',
          },
          text: undefined,
          originalText: undefined,
        }),
      ),
      'job-failed-rule.m4a': 'audio-bytes',
    });
    h.deps.resolveStyleRule = () => null;

    await drainKeyboardDirectOutbox(h.deps);

    expect(h.failed).toHaveLength(1);
    expect(h.failed[0]).toEqual(
      expect.objectContaining({
        jobId: 'job-failed-rule',
        keyboardTone: 'default',
        keyboardStyleRule: expect.objectContaining({
          id: 'rule-deleted',
          style: { mode: 'custom', instruction: 'Use tight bullet points' },
          overrides: { language: 'en-GB', translationTarget: 'es' },
        }),
      }),
    );
  });
});
