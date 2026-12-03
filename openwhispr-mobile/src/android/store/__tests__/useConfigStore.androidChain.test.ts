// The Assistant's upgrade on Android's own chain: Android platform, and the Android inference
// modes (src/android/inferenceModePolicy.ts) that the app resolves on a phone. useConfigStore.test.ts
// runs the store on the default (iOS) chain.
const mockGetConfig = jest.fn();
const mockSaveConfig = jest.fn();

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));
jest.mock('@/lib/inferenceModes', () => jest.requireActual('@/lib/inferenceModes.android'));
jest.mock('@/services/storage/StorageService', () => ({
  StorageService: {
    getConfig: () => mockGetConfig(),
    saveConfig: (config: unknown) => mockSaveConfig(config),
    clearConfig: jest.fn(),
  },
}));
jest.mock('@/android/shared/services/storage/StorageService', () =>
  jest.requireMock('@/services/storage/StorageService'),
);
jest.mock('@/store/useProcessingModeStore', () => ({
  useProcessingModeStore: { getState: () => ({ resetToDefault: jest.fn() }) },
}));
jest.mock('@/android/shared/store/useProcessingModeStore', () =>
  jest.requireMock('@/store/useProcessingModeStore'),
);

let useConfigStore: (typeof import('@/store/useConfigStore.android'))['useConfigStore'];

beforeEach(() => {
  jest.resetModules();
  useConfigStore = require('@/store/useConfigStore.android').useConfigStore;
  jest.clearAllMocks();
  mockSaveConfig.mockResolvedValue(undefined);
  useConfigStore.setState({ config: null, isLoading: false, error: null });
});

const load = async (stored: Record<string, unknown>) => {
  mockGetConfig.mockResolvedValue(stored);
  await useConfigStore.getState().loadConfig();
  return useConfigStore.getState().config;
};

describe("Android's chain: the Assistant's upgrade", () => {
  it('saves the Assistant On device for an older Local Mode config with nothing saved', async () => {
    const config = await load({
      defaultMode: 'private',
      inference: { dictation: { mode: 'local' } },
    });
    expect(config).toMatchObject({
      localModeUpgraded: true,
      noteChatSplit: true,
      notesLocalModeSplit: true,
      assistantSplit: true,
    });
    // Android's upgrade only sets its flags; iOS's would hold uploads, cleanup and notes.
    expect(config?.pinnedInference).toBeUndefined();
    expect(config?.inference?.agent).toEqual({ mode: 'local' });
    expect(mockSaveConfig).toHaveBeenCalledWith(config);
  });

  it('keeps a Local Mode Assistant on the phone where cleanup was held on Cloud', async () => {
    const config = await load({
      defaultMode: 'private',
      inference: { dictation: { mode: 'local' }, cleanup: { mode: 'openwhispr' } },
      pinnedInference: ['cleanup'],
    });
    expect(config?.inference?.agent).toEqual({ mode: 'local' });
  });

  it("gives the Assistant cleanup's key, which leaving Local Mode then keeps", async () => {
    const key = { mode: 'providers', providerId: 'groq', modelId: 'llama' };
    const config = await load({ defaultMode: 'private', inference: { cleanup: key } });
    expect(config?.inference?.agent).toEqual(key);
  });

  it('copies a Cloud cleanup to the Assistant when dictation runs on Cloud', async () => {
    const config = await load({
      defaultMode: 'cloud',
      inference: { cleanup: { mode: 'openwhispr' } },
    });
    expect(config?.inference?.agent).toEqual({ mode: 'openwhispr' });
  });
});
