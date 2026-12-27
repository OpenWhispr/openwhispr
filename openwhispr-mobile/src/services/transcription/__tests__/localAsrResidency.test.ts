import { AppState, type AppStateStatus } from 'react-native';
import {
  LOW_MEMORY_BACKGROUND_IDLE_MS,
  LOW_MEMORY_FOREGROUND_IDLE_MS,
  LocalAsrResidency,
  STANDARD_BACKGROUND_IDLE_MS,
  STANDARD_FOREGROUND_IDLE_MS,
} from '../localAsrResidency';
import { GIB } from '@/lib/deviceMemory';

const FOUR_GB_REPORTED_BYTES = 3.7 * GIB;
const EIGHT_GB_REPORTED_BYTES = 7.6 * GIB;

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

  function createHarness(
    totalMemoryBytes: number | null | (() => Promise<number | null>),
    options?: { releaseRejects?: boolean },
  ) {
    let loaded = false;
    const release = jest.fn(async () => {
      loaded = false;
      residency.onReleased();
      if (options?.releaseRejects) {
        throw new Error('native release failed');
      }
    });
    const getTotalMemoryBytes =
      typeof totalMemoryBytes === 'function' ? totalMemoryBytes : async () => totalMemoryBytes;
    const residency = new LocalAsrResidency({
      isLoaded: () => loaded,
      requestRelease: () => release(),
      getTotalMemoryBytes,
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

  it('tracks wall-clock idle time across inactive->active blips, backgrounding, and suspension', async () => {
    const h = createHarness(EIGHT_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);

    // Transient inactive -> active (Face ID / Control Center) must not reset or prematurely unload.
    jest.advanceTimersByTime(STANDARD_FOREGROUND_IDLE_MS - 10_000);
    setAppState('inactive');
    changeHandler?.('inactive');
    expect(h.release).not.toHaveBeenCalled();

    setAppState('active');
    changeHandler?.('active');
    jest.advanceTimersByTime(9_999);
    expect(h.release).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(h.release).toHaveBeenCalledTimes(1);

    // Idle 4m50s in foreground then entering background (> 60s elapsed) releases immediately.
    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);
    jest.advanceTimersByTime(STANDARD_FOREGROUND_IDLE_MS - 10_000);
    setAppState('background');
    changeHandler?.('background');
    expect(h.release).toHaveBeenCalledTimes(2);

    // Simulated iOS suspension: wall clock jumps > 5m while suspended, then active resumes.
    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60 * 1000);
    setAppState('active');
    changeHandler?.('active');
    expect(h.release).toHaveBeenCalledTimes(3);
    nowSpy.mockRestore();
  });

  it('gives 4 GB background dictations a 15s grace window for back-to-back replies, then unloads', async () => {
    setAppState('background');
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).not.toHaveBeenCalled();

    // A second dictation within 15s cancels the idle timer and keeps the model warm.
    jest.advanceTimersByTime(LOW_MEMORY_BACKGROUND_IDLE_MS - 5_000);
    h.residency.beginOperation();
    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).not.toHaveBeenCalled();

    jest.advanceTimersByTime(LOW_MEMORY_BACKGROUND_IDLE_MS - 1);
    expect(h.release).not.toHaveBeenCalled();

    jest.advanceTimersByTime(1);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.isLoaded()).toBe(false);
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

  it('immediately releases passive prepare (HomeScreen / download compile) on background on any device', async () => {
    for (const ram of [FOUR_GB_REPORTED_BYTES, EIGHT_GB_REPORTED_BYTES]) {
      setAppState('active');
      const h = createHarness(ram);

      h.residency.beginOperation();
      h.setLoaded(true);
      await h.residency.endOperation('prepare', h.release);
      expect(h.release).not.toHaveBeenCalled();

      setAppState('background');
      changeHandler?.('background');
      expect(h.release).toHaveBeenCalledTimes(1);
    }
  });

  it('keeps a prepared model resident for >60s while a keyboard recording is active, then releases on cancel', async () => {
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    // Simulates iOS 18 cold handoff: recording starts, prepare() runs, returnToHost backgrounds app.
    h.residency.setRecordingActive(true);
    h.residency.beginOperation('prepare');
    h.setLoaded(true);
    await h.residency.endOperation('prepare', h.release);

    setAppState('background');
    changeHandler?.('background');

    // Long 90s dictation must NOT evict the pre-warmed model mid-recording.
    jest.advanceTimersByTime(90_000);
    expect(h.release).not.toHaveBeenCalled();

    // Cancelled or no-speech recording releases the unused prepared model immediately.
    h.residency.setRecordingActive(false);
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('clears the recording hold as soon as transcribe begins so post-transcribe backgrounding releases on 4 GB', async () => {
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    h.residency.setRecordingActive(true);
    h.residency.beginOperation('prepare');
    h.setLoaded(true);
    await h.residency.endOperation('prepare', h.release);

    h.residency.beginOperation('transcribe');
    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).not.toHaveBeenCalled();

    // User backgrounds during post-transcribe cleanup/DB writes -> immediate release on 4 GB.
    setAppState('background');
    changeHandler?.('background');
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('releases immediately when a background prepare finishes after the recording was already cancelled', async () => {
    setAppState('background');
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

    h.residency.setRecordingActive(true);
    h.residency.beginOperation('prepare');
    h.setLoaded(true);

    // User cancels before prepare() finishes.
    h.residency.setRecordingActive(false);
    expect(h.release).not.toHaveBeenCalled();

    await h.residency.endOperation('prepare', h.release);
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

  it('defers memoryWarning while an operation is in flight and preserves it across mid-op onReleased', async () => {
    const h = createHarness(EIGHT_GB_REPORTED_BYTES);

    h.residency.beginOperation();
    h.setLoaded(true);

    // Warning arrives mid-op, then a model swap releases the previous weights before loading new ones.
    memoryWarningHandler?.();
    h.residency.onReleased();
    h.setLoaded(true);
    expect(h.release).not.toHaveBeenCalled();

    await h.residency.endOperation('transcribe', h.release);
    expect(h.release).toHaveBeenCalledTimes(1);
    expect(h.isLoaded()).toBe(false);
  });

  it('preserves a memoryWarning that arrived while idle if a new operation preempts releaseIfIdle', async () => {
    let loaded = true;
    let deferredRelease!: () => void;
    const release = jest.fn(async () => {
      if (residency.isBusy()) return;
      loaded = false;
      residency.onReleased();
    });
    const residency = new LocalAsrResidency({
      isLoaded: () => loaded,
      requestRelease: () =>
        new Promise<void>((resolve) => {
          deferredRelease = () => {
            release().finally(resolve);
          };
        }),
      getTotalMemoryBytes: async () => EIGHT_GB_REPORTED_BYTES,
    });

    residency.beginOperation();
    await residency.endOperation('transcribe', release);

    // Warning arrives while idle, then a new transcribe begins before requestRelease executes.
    memoryWarningHandler?.();
    residency.beginOperation();
    deferredRelease();
    await Promise.resolve();
    expect(loaded).toBe(true);

    await residency.endOperation('transcribe', release);
    expect(loaded).toBe(false);
  });

  it('waits for a queued operation behind prepare before applying deferred release', async () => {
    setAppState('background');
    const h = createHarness(FOUR_GB_REPORTED_BYTES);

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

  it('catches releaseNow rejections inside endOperation so residency never breaks an operation', async () => {
    const h = createHarness(EIGHT_GB_REPORTED_BYTES, { releaseRejects: true });

    h.residency.beginOperation();
    h.setLoaded(true);
    memoryWarningHandler?.();

    await expect(h.residency.endOperation('transcribe', h.release)).resolves.toBeUndefined();
    expect(h.release).toHaveBeenCalledTimes(1);
  });

  it('defaults to standard timeouts when device memory lookup returns null or rejects', async () => {
    const h = createHarness(async () => {
      throw new Error('unavailable');
    });

    h.residency.beginOperation();
    h.setLoaded(true);
    await h.residency.endOperation('transcribe', h.release);

    jest.advanceTimersByTime(LOW_MEMORY_FOREGROUND_IDLE_MS);
    expect(h.release).not.toHaveBeenCalled();

    jest.advanceTimersByTime(STANDARD_FOREGROUND_IDLE_MS - LOW_MEMORY_FOREGROUND_IDLE_MS);
    expect(h.release).toHaveBeenCalledTimes(1);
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
