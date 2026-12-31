const mockGetAvailability = jest.fn();
const mockGetPickedLocalModel = jest.fn(() => 'parakeet-v2');
const mockGetPreferredLanguages = jest.fn(() => ['en']);

jest.mock('@/services/transcription/LocalTranscriptionService', () => ({
  LocalTranscriptionService: {
    getAvailability: (...args: unknown[]) => mockGetAvailability(...args),
  },
}));
jest.mock('@/lib/inferenceRouting', () => ({
  getPickedLocalModel: () => mockGetPickedLocalModel(),
}));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: () => mockGetPreferredLanguages(),
}));

type KeyboardLocalEngineModule = typeof import('@/lib/keyboardLocalEngine');

function loadModule(): KeyboardLocalEngineModule {
  jest.resetModules();
  return require('@/lib/keyboardLocalEngine') as KeyboardLocalEngineModule;
}

beforeEach(() => {
  mockGetAvailability.mockReset();
  mockGetPickedLocalModel.mockReset().mockReturnValue('parakeet-v2');
  mockGetPreferredLanguages.mockReset().mockReturnValue(['en']);
});

describe('keyboardLocalEngine', () => {
  it('refresh resolves the picked model and notifies', async () => {
    const mod = loadModule();
    expect(mod.hasResolvedKeyboardLocalEngine()).toBe(false);
    mockGetAvailability.mockResolvedValueOnce({
      parakeetSupported: true,
      parakeetV2Downloaded: true,
      parakeetV3Downloaded: false,
      whisperDownloaded: false,
    });
    const listener = jest.fn();
    const unsubscribe = mod.subscribeKeyboardLocalEngine(listener);
    await mod.refreshKeyboardLocalEngine();
    expect(mod.hasResolvedKeyboardLocalEngine()).toBe(true);
    expect(mod.readKeyboardLocalEngine()).toEqual({ engine: 'parakeet', version: 'v2' });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  // Whisper is a handoff to the app, so this pick must reach the keyboard as Parakeet.
  it('keeps a picked Parakeet v3 on auto-detect with Whisper base downloaded', async () => {
    const mod = loadModule();
    mockGetPickedLocalModel.mockReturnValueOnce('parakeet-v3');
    mockGetPreferredLanguages.mockReturnValueOnce([]);
    mockGetAvailability.mockResolvedValueOnce({
      parakeetSupported: true,
      parakeetV2Downloaded: true,
      parakeetV3Downloaded: true,
      whisperDownloaded: true,
    });
    await mod.refreshKeyboardLocalEngine();
    expect(mod.hasResolvedKeyboardLocalEngine()).toBe(true);
    expect(mod.readKeyboardLocalEngine()).toEqual({ engine: 'parakeet', version: 'v3' });
  });

  it('a failed initial availability read still marks resolved and yields null', async () => {
    const mod = loadModule();
    expect(mod.hasResolvedKeyboardLocalEngine()).toBe(false);
    mockGetAvailability.mockRejectedValueOnce(new Error('native module gone'));
    const listener = jest.fn();
    const unsubscribe = mod.subscribeKeyboardLocalEngine(listener);
    await mod.refreshKeyboardLocalEngine();
    expect(mod.hasResolvedKeyboardLocalEngine()).toBe(true);
    expect(mod.readKeyboardLocalEngine()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('keeps resolved false when a stale refresh settles before a newer refresh completes', async () => {
    const mod = loadModule();
    let resolveFirst!: (value: unknown) => void;
    let resolveSecond!: (value: unknown) => void;
    mockGetAvailability
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (resolveSecond = resolve)));

    const first = mod.refreshKeyboardLocalEngine();
    const second = mod.refreshKeyboardLocalEngine();

    resolveFirst({
      parakeetSupported: true,
      parakeetV2Downloaded: false,
      parakeetV3Downloaded: false,
      whisperDownloaded: false,
    });
    await first;
    expect(mod.hasResolvedKeyboardLocalEngine()).toBe(false);

    resolveSecond({
      parakeetSupported: true,
      parakeetV2Downloaded: true,
      parakeetV3Downloaded: false,
      whisperDownloaded: false,
    });
    await second;
    expect(mod.hasResolvedKeyboardLocalEngine()).toBe(true);
    expect(mod.readKeyboardLocalEngine()).toEqual({ engine: 'parakeet', version: 'v2' });
  });
});
