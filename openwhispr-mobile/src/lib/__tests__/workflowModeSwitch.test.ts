import { Alert } from 'react-native';

const mockUpdateConfig = jest.fn().mockResolvedValue(undefined);
const mockSetActiveMode = jest.fn();
const mockPush = jest.fn();
const mockPrivateReadiness = jest.fn();
const mockLocalReasoningReadiness = jest.fn();
let mockConfig: Record<string, unknown> | null = null;
let mockUser: Record<string, unknown> | null = { id: 'user-1' };
let mockActiveMode = 'cloud';

jest.mock('expo-router', () => ({ router: { push: (...args: unknown[]) => mockPush(...args) } }));
jest.mock('@/store/useConfigStore', () => ({
  useConfigStore: {
    getState: () => ({ config: mockConfig, updateConfig: mockUpdateConfig }),
  },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: {
    getState: () => ({ activeMode: mockActiveMode, setActiveMode: mockSetActiveMode }),
  },
}));
jest.mock('@/store/useAuthStore', () => ({
  useAuthStore: { getState: () => ({ user: mockUser }) },
}));
jest.mock('@/lib/privateMode', () => ({
  getPrivateModeReadiness: () => mockPrivateReadiness(),
  getPrivateModeUnavailableMessage: () => 'Native modules are missing.',
}));
jest.mock('@/lib/localReasoning', () => ({
  ...jest.requireActual('@/lib/localReasoning'),
  getLocalReasoningReadiness: (...args: unknown[]) => mockLocalReasoningReadiness(...args),
  getLocalReasoningUnavailableMessage: () => 'Apple Intelligence is turned off.',
}));

import { pickLocalModel, switchWorkflowMode } from '../workflowModeSwitch';

let alert: jest.SpyInstance;

// Turning Local Mode on from Cloud moves only dictation; the rest stay on Cloud, where they ran.
const LOCAL_FROM_CLOUD = {
  defaultMode: 'private',
  inference: {
    dictation: { mode: 'local' },
    upload: { mode: 'openwhispr' },
    cleanup: { mode: 'openwhispr' },
    notes: { mode: 'openwhispr' },
    noteChat: { mode: 'openwhispr' },
    agent: { mode: 'openwhispr' },
  },
  pinnedInference: ['upload', 'cleanup', 'notes', 'noteChat', 'agent'],
};

beforeEach(() => {
  jest.clearAllMocks();
  mockConfig = { defaultMode: 'cloud', inference: { dictation: { mode: 'openwhispr' } } };
  mockUser = { id: 'user-1' };
  mockActiveMode = 'cloud';
  mockPrivateReadiness.mockResolvedValue({ status: 'ready', modelName: 'Parakeet v2' });
  mockLocalReasoningReadiness.mockResolvedValue({ status: 'ready', tokenCounting: false });
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
});

it('asks a signed-out user to sign in before switching to Cloud', async () => {
  mockUser = null;
  mockConfig = { defaultMode: 'private' };
  await expect(switchWorkflowMode('cleanup', 'openwhispr')).resolves.toBe('refused');
  expect(alert).toHaveBeenCalledWith(
    'Sign in required',
    'Sign in to use cloud AI with cloud processing, or set Dictation to On-Device in Account → AI Models.',
    expect.any(Array),
  );
  expect(mockUpdateConfig).not.toHaveBeenCalled();
});

// Local Mode dictates on this phone, so Cloud cleanup is a separate pass that needs an account.
it('asks an anonymous user to create an account before Cloud cleanup in Local Mode', async () => {
  mockUser = { id: 'a', isAnonymous: true };
  mockActiveMode = 'private';
  mockConfig = { defaultMode: 'private', inference: { dictation: { mode: 'local' } } };
  await expect(switchWorkflowMode('cleanup', 'openwhispr')).resolves.toBe('refused');
  expect(alert).toHaveBeenCalledWith(
    'Create an account',
    'Create an account to use cloud cleanup with cloud processing.',
    expect.any(Array),
  );
  expect(mockUpdateConfig).not.toHaveBeenCalled();
});

// Bring Your Own Key dictation also needs the separate Cloud pass.
it('asks an anonymous user to create an account before Cloud cleanup under Bring Your Own Key', async () => {
  mockUser = { id: 'a', isAnonymous: true };
  mockActiveMode = 'providers';
  mockConfig = { defaultMode: 'providers' };
  await expect(switchWorkflowMode('cleanup', 'openwhispr')).resolves.toBe('refused');
  expect(alert).toHaveBeenCalledWith(
    'Create an account',
    'Create an account to use cloud cleanup with cloud processing, or set Dictation to On-Device in Account → AI Models.',
    expect.any(Array),
  );
  expect(mockUpdateConfig).not.toHaveBeenCalled();
});

it('lets an anonymous user pick Cloud cleanup outside Local Mode, where Cloud dictates', async () => {
  mockUser = { id: 'a', isAnonymous: true };
  await expect(switchWorkflowMode('cleanup', 'openwhispr')).resolves.toBe('switched');
  expect(alert).not.toHaveBeenCalled();
});

it('switches dictation to On-Device along with the app mode', async () => {
  await expect(switchWorkflowMode('dictation', 'local')).resolves.toBe('switched');
  expect(mockSetActiveMode).toHaveBeenCalledWith('private', true);
  expect(mockUpdateConfig).toHaveBeenCalledWith(LOCAL_FROM_CLOUD);
});

it('opens the model list when no on-device transcription model is downloaded', async () => {
  mockPrivateReadiness.mockResolvedValue({ status: 'missing', modelName: 'Parakeet v2' });
  await expect(switchWorkflowMode('upload', 'local')).resolves.toBe('needs-model');
  // Every speech model is offered there, not just the one recommended for the language.
  expect(alert).not.toHaveBeenCalled();
  expect(mockPush).toHaveBeenCalledWith({
    pathname: '/(account)/model-download',
    params: { kind: 'speech' },
  });
  expect(mockUpdateConfig).not.toHaveBeenCalled();
});

it('switches uploads to On-Device with the model picked for them before', async () => {
  mockConfig = {
    defaultMode: 'cloud',
    inference: { dictation: { mode: 'openwhispr' } },
    rememberedInference: { upload: { local: { mode: 'local', modelId: 'whisper-base' } } },
  };
  await expect(switchWorkflowMode('upload', 'local')).resolves.toBe('switched');
  expect(mockUpdateConfig).toHaveBeenCalledWith({
    inference: {
      dictation: { mode: 'openwhispr' },
      upload: { mode: 'local', modelId: 'whisper-base' },
    },
  });
  expect(mockSetActiveMode).not.toHaveBeenCalled();
});

// Settings can fix these, so the page finishes the switch once Apple Intelligence is ready.
it.each(['appleIntelligenceOff', 'modelNotReady'])(
  'waits for Apple Intelligence when it is %s',
  async (status) => {
    mockLocalReasoningReadiness.mockResolvedValue({ status });
    await expect(switchWorkflowMode('cleanup', 'local')).resolves.toBe('not-ready');
    expect(alert).toHaveBeenCalledWith(
      'On-Device Unavailable',
      'Apple Intelligence is turned off. Keep this page open and On-Device turns on once Apple Intelligence is ready.',
    );
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  },
);

// Changing the iPhone's language restarts the app, so the page sends the user back instead.
it('asks to come back once the language is changed rather than waiting', async () => {
  mockLocalReasoningReadiness.mockResolvedValue({ status: 'unsupportedLanguage' });
  await expect(switchWorkflowMode('cleanup', 'local')).resolves.toBe('refused');
  expect(alert).toHaveBeenCalledWith(
    'On-Device Unavailable',
    'Apple Intelligence is turned off. Then come back and choose On-Device again.',
  );
  expect(mockUpdateConfig).not.toHaveBeenCalled();
});

// Nothing in iOS Settings makes these ready, so the page must not wait for them.
it.each(['unsupportedDevice', 'disabled', 'unavailable'])(
  'refuses a text workflow on-device when Apple Intelligence is %s',
  async (status) => {
    mockLocalReasoningReadiness.mockResolvedValue({ status });
    await expect(switchWorkflowMode('cleanup', 'local')).resolves.toBe('refused');
    expect(alert).toHaveBeenCalledWith(
      'On-Device Unavailable',
      'Apple Intelligence is turned off.',
    );
    expect(mockUpdateConfig).not.toHaveBeenCalled();
  },
);

it('switches a text workflow to On-Device when Apple Intelligence is ready', async () => {
  await expect(switchWorkflowMode('notes', 'local')).resolves.toBe('switched');
  expect(mockUpdateConfig).toHaveBeenCalledWith({
    inference: { dictation: { mode: 'openwhispr' }, notes: { mode: 'local' } },
  });
});

it('saves a picked model for the workflow and remembers it for the next switch', async () => {
  mockConfig = { defaultMode: 'private', inference: { dictation: { mode: 'local' } } };
  await pickLocalModel('dictation', 'parakeet-v3');
  expect(mockUpdateConfig).toHaveBeenCalledWith({
    inference: { dictation: { mode: 'local', modelId: 'parakeet-v3' } },
    rememberedInference: {
      dictation: { local: { mode: 'local', modelId: 'parakeet-v3' } },
    },
  });
});

it('picking Automatic clears the model', async () => {
  mockConfig = {
    defaultMode: 'private',
    inference: { dictation: { mode: 'local', modelId: 'parakeet-v3' } },
  };
  await pickLocalModel('dictation', undefined);
  expect(mockUpdateConfig).toHaveBeenCalledWith({
    inference: { dictation: { mode: 'local' } },
    rememberedInference: { dictation: { local: { mode: 'local' } } },
  });
});

describe('a workflow held on its old mode when dictation moved to your own key', () => {
  beforeEach(() => {
    mockConfig = {
      defaultMode: 'providers',
      inference: {
        dictation: { mode: 'providers', providerId: 'openai', modelId: 'whisper-1' },
        upload: { mode: 'local' },
        notes: { mode: 'local' },
      },
      pinnedInference: ['upload', 'notes'],
    };
  });

  it('becomes the user choice once a mode is tapped for it', async () => {
    await expect(switchWorkflowMode('upload', 'openwhispr')).resolves.toBe('switched');
    expect(mockUpdateConfig.mock.calls[0][0]).toMatchObject({
      inference: { upload: { mode: 'openwhispr' } },
      pinnedInference: ['notes'],
    });
  });

  it('becomes the user choice once a model is picked for it', async () => {
    await pickLocalModel('upload', 'whisper-base');
    expect(mockUpdateConfig.mock.calls[0][0]).toMatchObject({
      inference: { upload: { mode: 'local', modelId: 'whisper-base' } },
      pinnedInference: ['notes'],
    });
  });
});

// Dictation owns the app mode: On-Device turns Local Mode on, OpenWhispr Cloud turns it off.
describe('switching dictation', () => {
  it('to On-Device turns Local Mode on', async () => {
    await expect(switchWorkflowMode('dictation', 'local')).resolves.toBe('switched');
    expect(mockSetActiveMode).toHaveBeenCalledWith('private', true);
    expect(mockUpdateConfig).toHaveBeenCalledWith(LOCAL_FROM_CLOUD);
  });

  // Only dictation moves: with an account, uploads and cleanup stay on Cloud, where Local Mode ran
  // them, and so do note formatting and the voice assistant, which ran their own choices there.
  // Note chat, which Local Mode asked about before sending it to Cloud, stays on this phone.
  it('to OpenWhispr Cloud turns Local Mode off and leaves the other workflows where they ran', async () => {
    mockActiveMode = 'private';
    mockConfig = { defaultMode: 'private', inference: { dictation: { mode: 'local' } } };
    await expect(switchWorkflowMode('dictation', 'openwhispr')).resolves.toBe('switched');
    expect(mockSetActiveMode).toHaveBeenCalledWith('cloud', true);
    expect(mockUpdateConfig).toHaveBeenCalledWith({
      defaultMode: 'cloud',
      inference: {
        dictation: { mode: 'openwhispr' },
        upload: { mode: 'openwhispr' },
        cleanup: { mode: 'openwhispr' },
        notes: { mode: 'openwhispr' },
        noteChat: { mode: 'local' },
        agent: { mode: 'openwhispr' },
      },
      pinnedInference: ['upload', 'cleanup', 'notes', 'noteChat', 'agent'],
    });
  });

  // Leaving Local Mode holds what ran there, which no longer depends on Apple Intelligence.
  it('does not check Apple Intelligence when dictation leaves Local Mode', async () => {
    mockActiveMode = 'private';
    mockConfig = { defaultMode: 'private', inference: { dictation: { mode: 'local' } } };
    await switchWorkflowMode('dictation', 'openwhispr');
    expect(mockLocalReasoningReadiness).not.toHaveBeenCalled();
  });

  // Without an account Local Mode cleaned on this phone, while a session uploaded to Cloud.
  it('to OpenWhispr Cloud holds cleanup on this phone for an anonymous session', async () => {
    mockUser = { id: 'a', isAnonymous: true };
    mockActiveMode = 'private';
    mockConfig = { defaultMode: 'private', inference: { dictation: { mode: 'local' } } };
    await expect(switchWorkflowMode('dictation', 'openwhispr')).resolves.toBe('switched');
    expect(mockUpdateConfig).toHaveBeenCalledWith({
      defaultMode: 'cloud',
      inference: {
        dictation: { mode: 'openwhispr' },
        upload: { mode: 'openwhispr' },
        cleanup: { mode: 'local' },
        notes: { mode: 'openwhispr' },
        noteChat: { mode: 'local' },
        agent: { mode: 'openwhispr' },
      },
      pinnedInference: ['upload', 'cleanup', 'notes', 'noteChat', 'agent'],
    });
  });

  // Local Mode cleans On-Device whatever is saved for cleanup, so switching leaves the user's
  // cleanup choice as it is.
  it.each([
    ['local', { mode: 'local' }],
    ['local', { mode: 'openwhispr' }],
    ['local', { mode: 'providers', providerId: 'openai', modelId: 'gpt-5-mini' }],
    ['openwhispr', { mode: 'local' }],
    ['openwhispr', { mode: 'openwhispr' }],
  ] as const)('to %s keeps a saved %j cleanup', async (mode, cleanup) => {
    const from = mode === 'local' ? 'cloud' : 'private';
    mockActiveMode = from;
    mockConfig = {
      defaultMode: from,
      inference: { dictation: { mode: mode === 'local' ? 'openwhispr' : 'local' }, cleanup },
    };
    await expect(switchWorkflowMode('dictation', mode)).resolves.toBe('switched');
    expect(mockUpdateConfig.mock.calls[0][0].inference.cleanup).toEqual(cleanup);
  });
});

// On-Device dictation moves only dictation, so turning it on offers to move note formatting too.
describe('offering On-Device note formatting', () => {
  const OFFER = 'Format notes on this iPhone too?';
  const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  function offer(): { onPress?: () => void }[] | undefined {
    return alert.mock.calls.find(([title]) => title === OFFER)?.[2];
  }

  it('offers it when dictation turns Local Mode on and Apple Intelligence is ready', async () => {
    await switchWorkflowMode('dictation', 'local');
    await flush();
    expect(alert).toHaveBeenCalledWith(
      OFFER,
      'Dictation now stays on this iPhone. Note formatting and titles still use OpenWhispr Cloud.',
      expect.any(Array),
    );

    offer()?.[1].onPress?.();
    await flush();
    expect(mockUpdateConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        inference: expect.objectContaining({ notes: { mode: 'local' } }),
      }),
    );
  });

  it('leaves note formatting alone on Not Now', async () => {
    await switchWorkflowMode('dictation', 'local');
    await flush();
    offer()?.[0].onPress?.();
    await flush();
    expect(mockUpdateConfig).toHaveBeenCalledTimes(1);
  });

  it('does not offer it when Apple Intelligence is not ready', async () => {
    mockLocalReasoningReadiness.mockResolvedValue({
      status: 'modelNotReady',
      tokenCounting: false,
    });
    await switchWorkflowMode('dictation', 'local');
    await flush();
    expect(offer()).toBeUndefined();
  });

  it('does not offer it when note formatting is already On-Device', async () => {
    mockConfig = {
      defaultMode: 'cloud',
      inference: { dictation: { mode: 'openwhispr' }, notes: { mode: 'local' } },
    };
    await switchWorkflowMode('dictation', 'local');
    await flush();
    expect(offer()).toBeUndefined();
  });

  it('does not offer it for another workflow or when leaving Local Mode', async () => {
    await switchWorkflowMode('upload', 'local');
    mockActiveMode = 'private';
    await switchWorkflowMode('dictation', 'openwhispr');
    await flush();
    expect(offer()).toBeUndefined();
  });
});
