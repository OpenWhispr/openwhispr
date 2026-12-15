import {
  readKeyboardLocalCleanup,
  refreshKeyboardLocalCleanup,
  subscribeKeyboardLocalCleanup,
} from '@/lib/keyboardLocalCleanup';
import { useConfigStore } from '@/store/useConfigStore';

const mockResolveLocalCleanupChoice = jest.fn();

jest.mock('@/services/reasoning/LocalCleanupModelService', () => ({
  resolveLocalCleanupChoice: (...args: unknown[]) => mockResolveLocalCleanupChoice(...args),
}));

jest.mock('@/store/useConfigStore', () => {
  const { create } = jest.requireActual('zustand');
  return { useConfigStore: create(() => ({ config: null })) };
});

describe('keyboardLocalCleanup', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    useConfigStore.setState({ config: null });
    mockResolveLocalCleanupChoice.mockResolvedValue({
      choice: { engine: 'none', preferred: 'openwhispr-text-edit-0.8b-v1-q8_0' },
    });
    await refreshKeyboardLocalCleanup();
  });

  it('caches the resolved OpenWhispr Text Edit model and notifies listeners on change', async () => {
    const listener = jest.fn();
    const unsubscribe = subscribeKeyboardLocalCleanup(listener);

    useConfigStore.setState({
      config: {
        defaultMode: 'private',
        inference: {
          cleanup: { mode: 'local', modelId: 'openwhispr-text-edit-0.8b-v1-q8_0' },
        },
      },
    });
    mockResolveLocalCleanupChoice.mockResolvedValueOnce({
      choice: { engine: 'openwhispr-gguf', modelId: 'openwhispr-text-edit-0.8b-v1-q8_0' },
    });

    await refreshKeyboardLocalCleanup();
    expect(mockResolveLocalCleanupChoice).toHaveBeenLastCalledWith(
      'openwhispr-text-edit-0.8b-v1-q8_0',
    );
    expect(readKeyboardLocalCleanup()).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(listener).toHaveBeenCalledTimes(1);

    // Identical result does not re-notify listeners.
    mockResolveLocalCleanupChoice.mockResolvedValueOnce({
      choice: { engine: 'openwhispr-gguf', modelId: 'openwhispr-text-edit-0.8b-v1-q8_0' },
    });
    await refreshKeyboardLocalCleanup();
    expect(listener).toHaveBeenCalledTimes(1);

    // Switching to Apple Intelligence clears the GGUF model.
    mockResolveLocalCleanupChoice.mockResolvedValueOnce({
      choice: { engine: 'apple-fm' },
    });
    await refreshKeyboardLocalCleanup();
    expect(readKeyboardLocalCleanup()).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });

  it('ignores stale refreshes that finish out of order', async () => {
    let resolveFirst!: (val: unknown) => void;
    const first = new Promise((resolve) => {
      resolveFirst = resolve;
    });
    mockResolveLocalCleanupChoice.mockReturnValueOnce(first).mockResolvedValueOnce({
      choice: { engine: 'openwhispr-gguf', modelId: 'openwhispr-text-edit-2b-v1-q4_k_m' },
    });

    const p1 = refreshKeyboardLocalCleanup();
    const p2 = refreshKeyboardLocalCleanup();
    await p2;
    expect(readKeyboardLocalCleanup()).toBe('openwhispr-text-edit-2b-v1-q4_k_m');

    resolveFirst({
      choice: { engine: 'openwhispr-gguf', modelId: 'openwhispr-text-edit-0.8b-v1-q8_0' },
    });
    await p1;
    expect(readKeyboardLocalCleanup()).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
  });
});
