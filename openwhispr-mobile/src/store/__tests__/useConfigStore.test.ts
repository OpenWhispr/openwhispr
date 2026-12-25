const mockGetConfig = jest.fn();
const mockSaveConfig = jest.fn();
const mockClearConfig = jest.fn();
const mockResetToDefault = jest.fn();

jest.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
jest.mock('@/services/storage/StorageService', () => ({
  StorageService: {
    getConfig: () => mockGetConfig(),
    saveConfig: (config: unknown) => mockSaveConfig(config),
    clearConfig: () => mockClearConfig(),
  },
}));
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: {
    getState: () => ({ resetToDefault: mockResetToDefault, isUserOverride: false }),
  },
}));

import { useConfigStore } from '../useConfigStore';

beforeEach(() => {
  jest.clearAllMocks();
  mockSaveConfig.mockResolvedValue(undefined);
  mockClearConfig.mockResolvedValue(undefined);
  useConfigStore.setState({
    config: null,
    hydrated: false,
    loadError: null,
    isLoading: false,
    error: null,
  });
});

// A config from before Local Mode's Cloud defaults must never reach Cloud with them.
it('upgrades a Local Mode config from before the Cloud defaults before anything reads it', async () => {
  mockGetConfig.mockResolvedValue({
    defaultMode: 'private',
    inference: { dictation: { mode: 'local' } },
  });

  await useConfigStore.getState().loadConfig();

  const upgraded = {
    defaultMode: 'private',
    localModeUpgraded: true,
    noteChatSplit: true,
    noteChatEnabled: true,
    notesLocalModeSplit: true,
    inference: {
      dictation: { mode: 'local' },
      upload: { mode: 'local' },
      cleanup: { mode: 'local' },
      notes: { mode: 'local' },
    },
    pinnedInference: ['upload', 'cleanup', 'notes'],
  };
  expect(useConfigStore.getState().config).toEqual(upgraded);
  expect(mockSaveConfig).toHaveBeenCalledWith(upgraded);
});

it('still upgrades the loaded config when saving it fails', async () => {
  mockGetConfig.mockResolvedValue({ defaultMode: 'private' });
  mockSaveConfig.mockRejectedValue(new Error('disk full'));

  await useConfigStore.getState().loadConfig();

  expect(useConfigStore.getState().config).toMatchObject({
    localModeUpgraded: true,
    pinnedInference: ['upload', 'cleanup', 'notes'],
  });
  expect(useConfigStore.getState().error).toBeNull();
});

it('leaves an upgraded config alone', async () => {
  const config = {
    defaultMode: 'private',
    localModeUpgraded: true,
    noteChatSplit: true,
    notesLocalModeSplit: true,
  };
  mockGetConfig.mockResolvedValue(config);

  await useConfigStore.getState().loadConfig();

  expect(useConfigStore.getState().config).toBe(config);
  expect(mockSaveConfig).not.toHaveBeenCalled();
});

it('starts a new install on the Cloud defaults', async () => {
  mockGetConfig.mockResolvedValue(null);

  await useConfigStore.getState().loadConfig();

  expect(useConfigStore.getState().config).toMatchObject({
    localModeUpgraded: true,
    noteChatSplit: true,
    notesLocalModeSplit: true,
  });
  expect(mockSaveConfig).not.toHaveBeenCalled();
});

// Note chat once shared the voice assistant's setting, so it keeps that setting after updating.
it('splits note chat from the voice assistant before anything reads the config', async () => {
  const groq = {
    mode: 'providers',
    providerId: 'groq',
    modelId: 'llama',
    credentialRef: 'provider.groq',
  };
  mockGetConfig.mockResolvedValue({
    defaultMode: 'cloud',
    localModeUpgraded: true,
    inference: { agent: groq },
  });

  await useConfigStore.getState().loadConfig();

  const split = {
    defaultMode: 'cloud',
    localModeUpgraded: true,
    noteChatSplit: true,
    noteChatEnabled: true,
    notesLocalModeSplit: true,
    inference: { agent: groq, noteChat: groq },
  };
  expect(useConfigStore.getState().config).toEqual(split);
  expect(mockSaveConfig).toHaveBeenCalledWith(split);
});

// Local Mode once formatted notes on this iPhone whatever was saved, so the update keeps a Local
// Mode config's note formatting there unless the user chose otherwise.
describe('note formatting leaving Local Mode', () => {
  const upgradedBefore = { localModeUpgraded: true, noteChatSplit: true };

  it('holds note formatting On-Device for a Local Mode config with nothing saved', async () => {
    mockGetConfig.mockResolvedValue({ ...upgradedBefore, defaultMode: 'private' });

    await useConfigStore.getState().loadConfig();

    expect(useConfigStore.getState().config).toMatchObject({
      notesLocalModeSplit: true,
      inference: { notes: { mode: 'local' } },
      pinnedInference: ['notes'],
    });
  });

  it('holds a note formatting Cloud hold On-Device too', async () => {
    mockGetConfig.mockResolvedValue({
      ...upgradedBefore,
      defaultMode: 'private',
      inference: { notes: { mode: 'openwhispr' } },
      pinnedInference: ['notes'],
    });

    await useConfigStore.getState().loadConfig();

    expect(useConfigStore.getState().config).toMatchObject({
      inference: { notes: { mode: 'local' } },
      pinnedInference: ['notes'],
    });
  });

  it("keeps the user's own note formatting choice", async () => {
    const groq = { mode: 'providers', providerId: 'groq', modelId: 'llama' };
    mockGetConfig.mockResolvedValue({
      ...upgradedBefore,
      defaultMode: 'private',
      inference: { notes: groq },
    });

    await useConfigStore.getState().loadConfig();

    expect(useConfigStore.getState().config?.inference?.notes).toEqual(groq);
    expect(useConfigStore.getState().config?.pinnedInference).toBeUndefined();
  });

  it('leaves a config outside Local Mode alone', async () => {
    mockGetConfig.mockResolvedValue({ ...upgradedBefore, defaultMode: 'cloud' });

    await useConfigStore.getState().loadConfig();

    expect(useConfigStore.getState().config).toEqual({
      ...upgradedBefore,
      defaultMode: 'cloud',
      notesLocalModeSplit: true,
    });
  });
});

describe('hydration and failure privacy fence', () => {
  it('marks hydrated=true and loadError=null when initial loadConfig succeeds', async () => {
    mockGetConfig.mockResolvedValue({
      defaultMode: 'private',
      localModeUpgraded: true,
      noteChatSplit: true,
      notesLocalModeSplit: true,
    });

    await useConfigStore.getState().loadConfig();

    expect(useConfigStore.getState()).toMatchObject({
      hydrated: true,
      loadError: null,
      error: null,
      isLoading: false,
    });
    expect(mockResetToDefault).toHaveBeenCalledWith('private');
  });

  it('keeps hydrated=false and records loadError when initial loadConfig fails', async () => {
    mockGetConfig.mockRejectedValue(new Error('storage unreadable'));

    await useConfigStore.getState().loadConfig();

    expect(useConfigStore.getState()).toMatchObject({
      hydrated: false,
      loadError: 'storage unreadable',
      error: 'storage unreadable',
      isLoading: false,
      config: expect.objectContaining({ defaultMode: 'cloud', usageAnalyticsEnabled: false }),
    });
    expect(mockResetToDefault).toHaveBeenCalledWith('cloud');
  });

  it('preserves hydrated Private config and mode when a subsequent loadConfig fails', async () => {
    const privateConfig = {
      defaultMode: 'private' as const,
      localModeUpgraded: true,
      noteChatSplit: true,
      notesLocalModeSplit: true,
    };
    mockGetConfig.mockResolvedValueOnce(privateConfig);
    await useConfigStore.getState().loadConfig();
    mockResetToDefault.mockClear();

    mockGetConfig.mockRejectedValueOnce(new Error('transient read error'));
    await useConfigStore.getState().loadConfig();

    expect(useConfigStore.getState()).toMatchObject({
      config: privateConfig,
      hydrated: true,
      loadError: null,
      error: 'transient read error',
      isLoading: false,
    });
    expect(mockResetToDefault).not.toHaveBeenCalled();
  });

  it('preserves hydrated=true and loadError=null when updateConfig fails', async () => {
    const privateConfig = {
      defaultMode: 'private' as const,
      localModeUpgraded: true,
      noteChatSplit: true,
      notesLocalModeSplit: true,
    };
    mockGetConfig.mockResolvedValueOnce(privateConfig);
    await useConfigStore.getState().loadConfig();

    mockSaveConfig.mockRejectedValueOnce(new Error('disk full'));
    await useConfigStore.getState().updateConfig({ defaultMode: 'cloud' });

    expect(useConfigStore.getState()).toMatchObject({
      config: privateConfig,
      hydrated: true,
      loadError: null,
      error: 'disk full',
      isLoading: false,
    });
  });

  it('marks hydrated=true and loadError=null when resetConfig succeeds', async () => {
    useConfigStore.setState({ hydrated: false, loadError: 'prior error' });

    await useConfigStore.getState().resetConfig();

    expect(useConfigStore.getState()).toMatchObject({
      hydrated: true,
      loadError: null,
      error: null,
      isLoading: false,
      config: expect.objectContaining({ defaultMode: 'cloud' }),
    });
  });
});
