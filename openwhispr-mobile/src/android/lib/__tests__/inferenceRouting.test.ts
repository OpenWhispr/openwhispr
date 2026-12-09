import { Platform } from 'react-native';
const mockGetPolicy = jest.fn();
let mockSavedPolicy: unknown = { status: 'unmanaged' };
jest.mock('@/services/providers/ProviderPolicy', () => ({
  getProviderPolicy: (): Promise<unknown> => mockGetPolicy(),
  peekProviderPolicy: (): unknown => mockSavedPolicy,
}));
jest.mock('@/android/shared/services/providers/ProviderPolicy', () =>
  jest.requireMock('@/services/providers/ProviderPolicy'),
);
import {
  getInferenceSelection,
  getTranscriptionProvider,
  snapshotTranscriptionJob,
  resolveMobileProviderRoute,
} from '@/lib/inferenceRouting';
const mockState = { config: { defaultMode: 'cloud', inference: {} } as Record<string, unknown> };
const mockProcessing = { activeMode: 'cloud' };
jest.mock('@/store/useConfigStore', () => ({ useConfigStore: { getState: () => mockState } }));
jest.mock('@/android/store/useConfigStore', () => jest.requireMock('@/store/useConfigStore'));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => mockProcessing },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);
let mockUser: { id: string; isAnonymous: boolean } | null = null;
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));
jest.mock('@/android/store/useAuthStore', () => jest.requireMock('@/store/useAuthStore'));

jest.mock('@/lib/inferenceRouting', () => {
  const defaultRouting =
    jest.requireActual<typeof import('@/lib/inferenceRouting')>('@/lib/inferenceRouting');
  const androidRouting = jest.requireActual<typeof import('@/lib/inferenceRouting.android')>(
    '@/lib/inferenceRouting.android',
  );
  const { Platform: mockPlatform } = jest.requireActual(
    'react-native',
  ) as typeof import('react-native');
  return new Proxy(
    {},
    {
      get:
        (_target, key: keyof typeof defaultRouting) =>
        (...args: unknown[]) => {
          const routing = mockPlatform.OS === 'android' ? androidRouting : defaultRouting;
          return (routing[key] as (...values: unknown[]) => unknown)(...args);
        },
    },
  );
});

// A keyboard recording also snapshots the voice assistant's route for a wand job.
const KEYBOARD_TEXT_SCOPES = ['cleanup', 'agent'] as const;

describe('mobile inference routing', () => {
  beforeEach(() => {
    mockState.config = { defaultMode: 'cloud', inference: {} };
    mockProcessing.activeMode = 'cloud';
    mockUser = null;
  });
  it('does not opt existing configuration into providers', () => {
    expect(getInferenceSelection('dictation')).toBeUndefined();
    expect(getTranscriptionProvider('dictation')).toBe('cloud');
  });
  it('resolves independently selected upload provider', () => {
    mockState.config.inference = {
      upload: {
        mode: 'providers',
        providerId: 'groq',
        modelId: 'whisper-large-v3-turbo',
        credentialRef: 'provider.groq',
      },
    };
    expect(getTranscriptionProvider('upload')).toBe('byok');
    expect(getTranscriptionProvider('dictation')).toBe('cloud');
  });
  it('keeps private mode on-device despite saved provider settings', () => {
    mockState.config.inference = { dictation: { mode: 'providers', providerId: 'openai' } };
    mockProcessing.activeMode = 'private';
    expect(getTranscriptionProvider('dictation')).toBe('local');
  });
  it('does not reuse dictation providers for unconfigured uploads', () => {
    mockProcessing.activeMode = 'providers';
    mockState.config.inference = { dictation: { mode: 'providers', providerId: 'openai' } };
    expect(getTranscriptionProvider('dictation')).toBe('byok');
    expect(getTranscriptionProvider('upload')).toBe('cloud');
  });
});

it('snapshots a job before settings change', () => {
  mockProcessing.activeMode = 'providers';
  mockState.config.inference = {
    dictation: {
      mode: 'providers',
      providerId: 'groq',
      modelId: 'whisper-large-v3-turbo',
      credentialRef: 'provider.groq',
    },
  };
  const snapshot = snapshotTranscriptionJob('dictation');
  mockState.config.inference = { dictation: { mode: 'openwhispr' } };
  expect(snapshot.provider).toBe('byok');
  expect(snapshot.inferenceRoute?.providerId).toBe('groq');
});

it('freezes explicit Cloud cleanup and separate agent selection for a BYOK recording', () => {
  mockProcessing.activeMode = 'cloud';
  mockState.config.inference = {
    dictation: {
      mode: 'providers',
      providerId: 'groq',
      modelId: 'whisper-large-v3-turbo',
      credentialRef: 'provider.groq',
    },
    cleanup: { mode: 'openwhispr' },
    agent: {
      mode: 'providers',
      providerId: 'openai',
      modelId: 'gpt-4.1-mini',
      credentialRef: 'provider.openai',
    },
  };
  const snapshot = snapshotTranscriptionJob('dictation', KEYBOARD_TEXT_SCOPES);
  expect(snapshot.cleanupRoute).toEqual({ mode: 'openwhispr', scope: 'cleanup' });
  expect(snapshot.agentRoute).toMatchObject({
    mode: 'providers',
    scope: 'agent',
    providerId: 'openai',
  });
});

it('freezes legacy Cloud text routes rather than rereading later provider settings', () => {
  mockProcessing.activeMode = 'cloud';
  mockState.config.inference = {};
  const snapshot = snapshotTranscriptionJob('dictation', KEYBOARD_TEXT_SCOPES);
  expect(snapshot.cleanupRoute).toEqual({ mode: 'openwhispr', scope: 'cleanup' });
  expect(snapshot.agentRoute).toEqual({ mode: 'openwhispr', scope: 'agent' });
});

it('rechecks private mode after awaiting workspace policy', async () => {
  mockProcessing.activeMode = 'cloud';
  let resolvePolicy!: (value: unknown) => void;
  mockGetPolicy.mockReturnValue(
    new Promise((resolve): void => {
      resolvePolicy = resolve;
    }),
  );
  const pending = resolveMobileProviderRoute('agent', {
    mode: 'providers',
    providerId: 'openai',
    modelId: 'gpt-4.1-mini',
    credentialRef: 'provider.openai',
  });
  mockProcessing.activeMode = 'private';
  resolvePolicy({ status: 'unmanaged' });
  await expect(pending).rejects.toThrow('Private content');
});

it('refuses a persisted selection for a provider the mobile build does not ship', async () => {
  mockGetPolicy.mockResolvedValue({ status: 'unmanaged' });
  await expect(
    resolveMobileProviderRoute('dictation', {
      mode: 'providers',
      providerId: 'deepgram',
      modelId: 'nova-3',
      credentialRef: 'provider.deepgram',
    }),
  ).rejects.toMatchObject({
    message: 'This provider does not support the selected workflow.',
    retryable: false,
    code: 'PROVIDER_UNSUPPORTED',
  });
});

it('marks text stages unavailable for an unsupported provider instead of falling back', () => {
  mockProcessing.activeMode = 'cloud';
  mockState.config.inference = {
    dictation: {
      mode: 'providers',
      providerId: 'groq',
      modelId: 'whisper-large-v3-turbo',
      credentialRef: 'provider.groq',
    },
    cleanup: {
      mode: 'providers',
      providerId: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      credentialRef: 'provider.anthropic',
    },
  };
  const snapshot = snapshotTranscriptionJob('dictation');
  expect(snapshot.cleanupRoute).toBeUndefined();
  expect(snapshot.cleanupUnavailable).toBe(
    'Complete cleanup provider setup in AI Models. Your raw transcript is saved.',
  );
});

it('re-snapshots Cloud text stages for a consented cloud fallback', () => {
  mockProcessing.activeMode = 'private';
  mockState.config.inference = {};
  const { snapshotTextInference } =
    require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
  expect(snapshotTextInference('cloud')).toEqual({
    cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
  });
});

// Dictation and uploads only clean; the voice assistant's route is for the keyboard's wand jobs.
it.each(['dictation', 'upload'] as const)('leaves the voice assistant out of a %s job', (scope) => {
  mockProcessing.activeMode = 'cloud';
  mockState.config.inference = { agent: OPENAI_TEXT };
  const snapshot = snapshotTranscriptionJob(scope);
  expect(snapshot.cleanupRoute).toEqual({ mode: 'openwhispr', scope: 'cleanup' });
  expect(snapshot).not.toHaveProperty('agentRoute');
  expect(snapshot).not.toHaveProperty('agentUnavailable');
});

it('refuses Bring Your Own Key dictation with no provider chosen instead of using Cloud', () => {
  mockProcessing.activeMode = 'providers';
  mockState.config.inference = {};
  expect(getTranscriptionProvider('dictation')).toBe('byok');
  expect(() => snapshotTranscriptionJob('dictation')).toThrow(
    expect.objectContaining({
      message: 'Choose a transcription provider in AI Models.',
      retryable: false,
    }),
  );
});

it('marks text stages unavailable, never Cloud, for BYOK dictation with no text choice', () => {
  mockProcessing.activeMode = 'providers';
  mockState.config.inference = {
    dictation: {
      mode: 'providers',
      providerId: 'groq',
      modelId: 'whisper-large-v3-turbo',
      credentialRef: 'provider.groq',
    },
  };
  const snapshot = snapshotTranscriptionJob('dictation', KEYBOARD_TEXT_SCOPES);
  expect(snapshot.cleanupRoute).toBeUndefined();
  expect(snapshot.agentRoute).toBeUndefined();
  expect(snapshot.cleanupUnavailable).toBe(
    'Choose a cleanup provider in AI Models. Your raw transcript is saved.',
  );
  expect(snapshot.agentUnavailable).toBe(
    'Choose a voice assistant provider in AI Models. Your raw transcript is saved.',
  );
});

const OPENAI_TEXT = {
  mode: 'providers' as const,
  providerId: 'openai',
  modelId: 'gpt-5-mini',
  credentialRef: 'provider.openai',
};

// Local Mode keeps dictation on this phone; cleanup runs what is saved for it, and so does the voice
// assistant, which has no on-device version.
it.each([
  ['a provider', OPENAI_TEXT, { mode: 'providers', providerId: 'openai', modelId: 'gpt-5-mini' }],
  ['OpenWhispr Cloud', { mode: 'openwhispr' }, { mode: 'openwhispr' }],
  ['On-Device', { mode: 'local' }, { mode: 'local' }],
])('cleans a Local Mode recording with %s saved for cleanup there', (_label, cleanup, route) => {
  mockProcessing.activeMode = 'private';
  mockUser = { id: 'u', isAnonymous: false };
  mockState.config.inference = { dictation: { mode: 'local' }, cleanup, agent: OPENAI_TEXT };
  const snapshot = snapshotTranscriptionJob('dictation', KEYBOARD_TEXT_SCOPES);
  expect(snapshot.provider).toBe('local');
  expect(snapshot.cleanupRoute).toMatchObject({ ...route, scope: 'cleanup' });
  expect(snapshot.agentRoute).toMatchObject({
    mode: 'providers',
    providerId: 'openai',
    modelId: 'gpt-5-mini',
    scope: 'agent',
  });
});

it('runs a Local Mode voice assistant with nothing saved on OpenWhispr Cloud', () => {
  mockProcessing.activeMode = 'private';
  mockUser = { id: 'u', isAnonymous: false };
  mockState.config.inference = { dictation: { mode: 'local' } };
  const snapshot = snapshotTranscriptionJob('dictation', KEYBOARD_TEXT_SCOPES);
  expect(snapshot.provider).toBe('local');
  expect(snapshot.agentRoute).toEqual({ mode: 'openwhispr', scope: 'agent' });
});

// With nothing saved, Local Mode cleans on OpenWhispr Cloud only for a signed-in account.
it.each([
  ['a signed-in account', { id: 'u', isAnonymous: false }, 'openwhispr'],
  ['an anonymous session', { id: 'a', isAnonymous: true }, 'local'],
  ['no session', null, 'local'],
])('cleans a Local Mode recording with nothing saved for %s', (_label, user, mode) => {
  mockProcessing.activeMode = 'private';
  mockUser = user;
  mockState.config.inference = { dictation: { mode: 'local' } };
  expect(snapshotTranscriptionJob('dictation').cleanupRoute).toEqual({ mode, scope: 'cleanup' });
});

// Cloud cleaning a transcript made on this phone needs a signed-in account, whatever the mode, so
// without one it is pinned here and left raw (cleanupRunsOnDevice is false for a Cloud choice).
it.each([
  ['an anonymous session', { id: 'a', isAnonymous: true }],
  ['no session', null],
])('keeps a saved Cloud cleanup of an On-Device transcript here for %s', (_label, user) => {
  mockUser = user;
  for (const mode of ['private', 'cloud'] as const) {
    mockProcessing.activeMode = mode;
    mockState.config.inference = { upload: { mode: 'local' }, cleanup: { mode: 'openwhispr' } };
    expect(snapshotTranscriptionJob('upload').cleanupRoute).toEqual({
      mode: 'local',
      scope: 'cleanup',
    });
  }
});

// Uploads in Local Mode run what is saved for them, or OpenWhispr Cloud when there is a session.
const HELD = { mode: 'openwhispr' };
it.each([
  ['nothing saved, with a session', undefined, { id: 'a', isAnonymous: true }, 'cloud'],
  ['nothing saved, with no session', undefined, null, 'local'],
  ['a provider saved', { mode: 'providers', providerId: 'groq' }, null, 'byok'],
  ['On-Device saved', { mode: 'local' }, { id: 'u', isAnonymous: false }, 'local'],
  ['Cloud saved, with no session', { mode: 'openwhispr' }, null, 'cloud'],
  ['Cloud held automatically, with a session', HELD, { id: 'a', isAnonymous: true }, 'cloud'],
  // Held when dictation left Cloud, before the user signed out and continued as a guest.
  ['Cloud held automatically, with no session', HELD, null, 'local'],
])('routes a Local Mode upload with %s', (_label, upload, user, provider) => {
  mockProcessing.activeMode = 'private';
  mockUser = user;
  mockState.config = {
    defaultMode: 'private',
    inference: upload ? { upload } : {},
    ...(upload === HELD ? { pinnedInference: ['upload'] } : {}),
  };
  expect(getTranscriptionProvider('upload')).toBe(provider);
  expect(getTranscriptionProvider('dictation')).toBe('local');
});

it('sends an On-Device upload outside Local Mode to the provider saved for cleanup', () => {
  mockProcessing.activeMode = 'cloud';
  mockState.config.inference = { upload: { mode: 'local' }, cleanup: OPENAI_TEXT };
  const snapshot = snapshotTranscriptionJob('upload');
  expect(snapshot.provider).toBe('local');
  expect(snapshot.cleanupRoute).toMatchObject({
    mode: 'providers',
    scope: 'cleanup',
    providerId: 'openai',
    modelId: 'gpt-5-mini',
  });
});

describe('Android Local Mode keeps the existing privacy boundary', () => {
  const originalOS = Platform.OS;
  beforeEach(() => {
    Platform.OS = 'android';
    mockProcessing.activeMode = 'private';
    mockUser = { id: 'signed-in', isAnonymous: false };
  });
  afterEach(() => {
    Platform.OS = originalOS;
  });

  it.each([undefined, { mode: 'openwhispr' }, { mode: 'providers', providerId: 'openai' }])(
    'keeps uploads local with saved choice %j even for a signed-in account',
    (upload) => {
      mockState.config = { defaultMode: 'private', inference: { upload } };
      expect(snapshotTranscriptionJob('upload').provider).toBe('local');
    },
  );
  it('keeps cleanup of a local transcript on the phone when cleanup has no choice saved', () => {
    mockState.config = { defaultMode: 'private', inference: {} };
    expect(snapshotTranscriptionJob('dictation').cleanupRoute).toEqual({
      mode: 'local',
      scope: 'cleanup',
    });
  });
  // Processing v2 (Josh, 18 Nov): every task runs its own engine, so a transcript made on the
  // phone is cleaned up where cleanup is set to run.
  it('cleans a local transcript on Cloud when cleanup is set to Cloud', () => {
    mockState.config = { defaultMode: 'private', inference: { cleanup: { mode: 'openwhispr' } } };
    expect(snapshotTranscriptionJob('dictation').cleanupRoute).toEqual({
      mode: 'openwhispr',
      scope: 'cleanup',
    });
  });
  it('preserves the explicit transcript-only BYOK cleanup choice', () => {
    mockState.config = {
      defaultMode: 'private',
      inference: {
        cleanup: {
          mode: 'providers',
          providerId: 'openai',
          modelId: 'gpt-4.1-mini',
          credentialRef: 'provider.openai',
        },
      },
    };
    expect(snapshotTranscriptionJob('dictation')).toMatchObject({
      provider: 'local',
      cleanupRoute: { mode: 'providers', providerId: 'openai' },
    });
  });
});

// I-65-5 (Josh, 8 Dec): an unsaved Text cleanup runs where Processing shows it, whoever
// transcribed: OpenWhispr Cloud under a Cloud Default, skipped under a key Default.
describe('Android: unsaved Text cleanup with a key dictation', () => {
  const originalOS = Platform.OS;
  // A custom server takes the same route as any key (provider 'byok').
  const GROQ_SPEECH = {
    mode: 'providers' as const,
    providerId: 'groq',
    modelId: 'whisper-large-v3-turbo',
    credentialRef: 'provider.groq',
  };
  beforeEach(() => {
    Platform.OS = 'android';
    mockUser = { id: 'signed-in', isAnonymous: false };
  });
  afterEach(() => {
    Platform.OS = originalOS;
    mockProcessing.activeMode = 'cloud';
  });

  it('cleans on Cloud under the Cloud Default', () => {
    mockProcessing.activeMode = 'cloud';
    mockState.config = { defaultMode: 'cloud', inference: { dictation: GROQ_SPEECH } };
    const snapshot = snapshotTranscriptionJob('dictation');
    expect(snapshot.provider).toBe('byok');
    expect(snapshot.cleanupRoute).toEqual({ mode: 'openwhispr', scope: 'cleanup' });
    expect(snapshot.cleanupUnavailable).toBeUndefined();
  });

  it('skips it under a key Default', () => {
    mockProcessing.activeMode = 'providers';
    mockState.config = { defaultMode: 'providers', inference: { dictation: GROQ_SPEECH } };
    const snapshot = snapshotTranscriptionJob('dictation');
    expect(snapshot.cleanupRoute).toBeUndefined();
    expect(snapshot.cleanupUnavailable).toBe(
      'Choose a cleanup provider in AI Models. Your raw transcript is saved.',
    );
  });

  it('keeps a saved cleanup choice under a key Default', () => {
    mockProcessing.activeMode = 'providers';
    mockState.config = {
      defaultMode: 'providers',
      inference: { dictation: GROQ_SPEECH, cleanup: { mode: 'openwhispr' } },
    };
    expect(snapshotTranscriptionJob('dictation').cleanupRoute).toEqual({
      mode: 'openwhispr',
      scope: 'cleanup',
    });
  });
});

describe('a workspace that turned the assistant off (features.agentEnabled: false)', () => {
  const managed = (agentEnabled: boolean) => ({
    status: 'managed',
    transcription: { allowedModes: ['openwhispr', 'local'], allowedByokProviders: [] },
    llm: { allowedModes: ['openwhispr', 'local'], allowedByokProviders: [] },
    agentEnabled,
  });
  const originalOS = Platform.OS;
  beforeEach(() => {
    Platform.OS = 'android';
    mockUser = { id: 'u', isAnonymous: false };
  });
  afterEach(() => {
    Platform.OS = originalOS;
    mockSavedPolicy = { status: 'unmanaged' };
  });

  it.each([
    ['Cloud', { mode: 'openwhispr' }],
    ['On device', { mode: 'local' }],
  ])('gives the Assistant no route on %s, and leaves cleanup alone', (_label, agent) => {
    mockState.config = {
      defaultMode: 'cloud',
      inference: { cleanup: { mode: 'openwhispr' }, agent },
    };
    mockSavedPolicy = managed(false);
    const snapshot = snapshotTranscriptionJob('dictation', KEYBOARD_TEXT_SCOPES);
    expect(snapshot.agentRoute).toBeUndefined();
    expect(snapshot.agentUnavailable).toBe('Agent features are turned off by your organization.');
    expect(snapshot.cleanupRoute).toEqual({ mode: 'openwhispr', scope: 'cleanup' });
    expect(snapshot.cleanupUnavailable).toBeUndefined();
  });

  it.each([
    ['the assistant on', managed(true)],
    ['an unmanaged account', { status: 'unmanaged' }],
    // Offline or not fetched yet: never takes the Assistant away.
    ['a policy not received yet', { status: 'pending' }],
  ])('keeps the On device Assistant for %s', (_label, policy) => {
    mockState.config = { defaultMode: 'cloud', inference: { agent: { mode: 'local' } } };
    mockSavedPolicy = policy;
    expect(snapshotTranscriptionJob('dictation', KEYBOARD_TEXT_SCOPES).agentRoute).toEqual({
      mode: 'local',
      scope: 'agent',
    });
  });
});

// PR #3541: the Assistant runs its own route, never Text cleanup's.
describe("Android: the Assistant's route is its own", () => {
  const originalOS = Platform.OS;
  beforeEach(() => {
    Platform.OS = 'android';
    mockProcessing.activeMode = 'cloud';
    mockUser = { id: 'signed-in', isAnonymous: false };
  });
  afterEach(() => {
    Platform.OS = originalOS;
  });

  it('keeps an unsaved Assistant on the phone for words transcribed there, whatever cleanup is set to', () => {
    mockState.config = {
      defaultMode: 'cloud',
      inference: { dictation: { mode: 'local' }, cleanup: { mode: 'openwhispr' } },
    };
    const job = snapshotTranscriptionJob('dictation', ['cleanup', 'agent']);
    expect(job.provider).toBe('local');
    expect(job.cleanupRoute).toEqual({ mode: 'openwhispr', scope: 'cleanup' });
    expect(job.agentRoute).toEqual({ mode: 'local', scope: 'agent' });
  });

  it('runs a saved Assistant where it is set, apart from cleanup', () => {
    mockState.config = {
      defaultMode: 'cloud',
      inference: {
        dictation: { mode: 'local' },
        cleanup: { mode: 'local' },
        agent: { mode: 'openwhispr' },
      },
    };
    const job = snapshotTranscriptionJob('dictation', ['cleanup', 'agent']);
    expect(job.cleanupRoute).toEqual({ mode: 'local', scope: 'cleanup' });
    expect(job.agentRoute).toEqual({ mode: 'openwhispr', scope: 'agent' });
  });
});
