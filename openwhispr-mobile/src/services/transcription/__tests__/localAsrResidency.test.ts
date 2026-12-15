import { AppState, type AppStateStatus } from 'react-native';
import {
  LOW_MEMORY_FOREGROUND_IDLE_MS,
  LOW_MEMORY_PREPARE_IDLE_MS,
  LocalAsrResidency,
  STANDARD_BACKGROUND_IDLE_MS,
  STANDARD_FOREGROUND_IDLE_MS,
} from '../localAsrResidency';

const FOUR_GB_REPORTED_BYTES = 3.7 * 1024 * 1024 * 1024;
const EIGHT_GB_REPORTED_BYTES = 7.6 * 1024 * 1024 * 1024;

describe('LocalAsrResidency', () => {
  let changeHandler: ((state: AppStateStatus) => void) | null = null;
  let memoryWarningHandler: (() => void) | null = null;
  let removeChange: jest.Mock;
  let removeMemoryWarning: jest.Mock;

  const setAppState = (state: AppStateStatus): void => {
    Object.defineProperty(AppState, 'currentState', { value: state, configurable: true });
  };

  beforeEach(() => {
    jest.useFakeTimers();
    changeHandler = null;
    memoryWarningHandler = null;
    removeChange = jest.fn();
    removeMemoryWarning = jest.fn();
    setAppState('active');
    jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
      if (event === 'change') {
        changeHandler = handler as (state: AppStateStatus) => void;
        return { remove: removeChange };
      }
      if (event === 'memoryWarning') {
        memoryWarningHandler = handler as () => void;
        return { remove: removeMemoryWarning };
      }
      return { remove: jest.fn() };
    });
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  function createHarness(totalMemoryBytes: number | null) {
    let loaded = false;
    const release = jest.fn(async () => {
      loaded = false;
      residency.onReleased();
    });
    const residency = new LocalAsrResidency({
      isLoaded: () => loaded,
      requestRelease: () => release(),
      getTotalMemoryBytes: async () => totalMemoryBytes,
    });
    return {
      residency,
      release,
      setLoaded: (value: boolean) => {
        loaded = value;
      },
      isLoaded: () => loaded,
    };
  }

  it('releases after 5 minutes idle in foreground and 60s in background on 8 GB devices', async () => {
    const h = createHarness(EIGHT_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);

    jest.advanceTimersByTime(STANDARD_FOREGROUND_IDLE_MS - 1);
    expect(h.release).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(removeChange).toHaveBeenCalledTimes(1);
    expect(removeMemoryWarning).toHaveBeenCalledTimes(1);

    // Background transition shortens the idle window to 60s.
    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);

    setAppState('background');
    changeHandler?.('background');

    jest.advanceTimersByTime(STANDARD_BACKGROUND_IDLE_MS - 1);
    expect(h.release).toHaveBeenCalledTimes(1);

    jest.advanceTimersByTime(1);
    expect(h.release).toHaveBeenCalledTimes(2);
  });

  it('immediately releases after a background transcribe on 4 GB devices', async () => {
    setAppState('background');
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);

    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.isLoaded()).toBe(false);
    expect(removeChange).toHaveBeenCalledTimes(1);
    expect(removeMemoryWarning).toHaveBeenCalledTimes(1);
  });

  it('immediately releases on entering background after a foreground transcribe on 4 GB devices', async () => {
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).not.toHaveBeenCalled();

    setAppState('background');
    changeHandler?.('background');

    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.isLoaded()).toBe(false);
  });

  it('keeps a prepared model warm across a 4 GB background handoff, then unloads after 45s if unused', async () => {
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    // Simulates iOS 18 handoff: prepare() runs while active, then returnToHost backgrounds the app.
    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('prepare', h.release);

    setAppState('background');
    changeHandler?.('background');
    expect(h.release).not.toHaveBeenCalled();

    jest.advanceTimersByTime(LOW_MEMORY_PREPARE_IDLE_MS - 1);
    expect(h.release).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('releases after 30s idle in foreground after transcribe on 4 GB devices', async () => {
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);

    jest.advanceTimersByTime(LOW_MEMORY_FOREGROUND_IDLE_MS - 1);
    expect(h.release).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('releases immediately on memoryWarning when idle', async () => {
    const h = createHarness(EIGHT_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).not.toHaveBeenCalled();

    memoryWarningHandler?.();
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.isLoaded()).toBe(false);
  });

  it('defers memoryWarning while an operation is in flight and releases as soon as it finishes', async () => {
    const h = createHarness(EIGHT_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);

    // Memory warning arrives mid-transcription (even on the very first cold run).
    memoryWarningHandler?.();
    expect(h.release).not.toHaveBeenCalled();

    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.isLoaded()).toBe(false);
  });

  it('waits for a queued operation behind prepare before applying deferred release', async () => {
    setAppState('background');
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    // prepare() starts, and transcribe() is queued before prepare() finishes.
    h.residency.beginOperation();
    h.residency.beginOperation();
    h.setLoaded(true);
    memoryWarningHandler?.();

    await h.residency.endOperation('prepare', h.release);
    expect(h.release).not.toHaveBeenCalled();
    expect(h.isLoaded()).toBe(true);

    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.isLoaded()).toBe(false);
  });

  it('removes listeners cleanly if cold prepare fails without loading a model', async () => {
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    await h.residency.endOperation('prepare', h.release);

    expect(h.release).not.toHaveBeenCalled();
    expect(removeChange).toHaveBeenCalledTimes(1);
    expect(removeMemoryWarning).toHaveBeenCalledTimes(1);
  });
});
