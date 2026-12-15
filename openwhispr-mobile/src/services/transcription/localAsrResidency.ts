import { AppState, type AppStateStatus } from 'react-native';

const GIB = 1024 * 1024 * 1024;

// 4 GB iPhones report ~3.6–3.9 GiB physicalMemory; 6 GB iPhones report ~5.5–5.7 GiB.
export const LOW_MEMORY_DEVICE_THRESHOLD_BYTES = 5.0 * GIB;

// Idle unload windows before releasing resident ASR weights (~600 MB CoreML / ~142+ MB Whisper).
export const STANDARD_FOREGROUND_IDLE_MS = 5 * 60 * 1000;
export const STANDARD_BACKGROUND_IDLE_MS = 60 * 1000;
export const LOW_MEMORY_FOREGROUND_IDLE_MS = 30 * 1000;
// Long enough for a dictation prepared at recording/handoff start to finish, short enough to
// reclaim RAM if the user cancels or never dictates after post-download preparation.
export const LOW_MEMORY_PREPARE_IDLE_MS = 45 * 1000;

export type AsrActivityKind = 'prepare' | 'transcribe';

export interface LocalAsrResidencyOptions {
  /** True while the engine currently holds native model weights in RAM. */
  isLoaded: () => boolean;
  /**
   * Serialized release invoked from idle timers, background transitions, and memory warnings.
   * Must be safe to call when already unloaded or when a new operation has started.
   */
  requestRelease: () => Promise<void>;
  /** Optional override for physical RAM lookup (defaults to cached ParakeetASR.deviceInfo). */
  getTotalMemoryBytes?: () => Promise<number | null>;
}

let cachedTotalMemoryBytes: number | null | undefined;
let memoryLookupPromise: Promise<number | null> | null = null;

function readParakeetDeviceMemory(): Promise<number | null> {
  try {
    const mod = require('../../../modules/parakeet-asr/src') as {
      ParakeetASR?: {
        isAvailable?: () => boolean;
        deviceInfo?: () => Promise<{ totalMemoryBytes?: number }>;
      };
    };
    const parakeet = mod.ParakeetASR;
    if (!parakeet?.isAvailable?.() || typeof parakeet.deviceInfo !== 'function') {
      return Promise.resolve(null);
    }
    return parakeet
      .deviceInfo()
      .then((info) =>
        typeof info?.totalMemoryBytes === 'number' && info.totalMemoryBytes > 0
          ? info.totalMemoryBytes
          : null,
      )
      .catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

export function getAsrDeviceTotalMemoryBytes(): Promise<number | null> {
  if (cachedTotalMemoryBytes !== undefined) {
    return Promise.resolve(cachedTotalMemoryBytes);
  }
  if (!memoryLookupPromise) {
    memoryLookupPromise = readParakeetDeviceMemory().then((bytes) => {
      cachedTotalMemoryBytes = bytes;
      memoryLookupPromise = null;
      return bytes;
    });
  }
  return memoryLookupPromise;
}

export function resetAsrDeviceMemoryCacheForTests(): void {
  cachedTotalMemoryBytes = undefined;
  memoryLookupPromise = null;
}

function isBackgroundState(state: string | null | undefined = AppState.currentState): boolean {
  return state === 'background';
}

function unrefTimerIfSupported(timer: ReturnType<typeof setTimeout>): void {
  if (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof timer.unref === 'function'
  ) {
    timer.unref();
  }
}

/**
 * Manages idle, background, and memory-warning unloading for an on-device ASR singleton.
 *
 * - Never aborts an in-flight prepare/transcribe: a memoryWarning during an operation defers
 *   release until that operation finishes (under the caller's exclusive lock).
 * - On 4 GB devices (`< 5 GiB` physical RAM), releases immediately after a background
 *   transcription completes and on entering background after a transcription, while keeping a
 *   short 45s safety window after `prepare()` so a recording started across an iOS 18 handoff
 *   still finds the model warm when the user taps Stop.
 * - On 6 GB+ devices, uses a 5-minute foreground / 60-second background idle timeout.
 */
export class LocalAsrResidency {
  private readonly options: LocalAsrResidencyOptions;
  private activeOps = 0;
  private lastActivity: AsrActivityKind | null = null;
  private releaseAfterOperation = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimerEpoch = 0;
  private appStateSub: { remove: () => void } | null = null;
  private memoryWarningSub: { remove: () => void } | null = null;
  private lowMemory: boolean | null = null;
  private memoryProbePromise: Promise<void> | null = null;

  constructor(options: LocalAsrResidencyOptions) {
    this.options = options;
  }

  /** True while a prepare or transcribe call is queued or executing. */
  isBusy(): boolean {
    return this.activeOps > 0;
  }

  /** Call synchronously right before enqueuing a serialized prepare/transcribe operation. */
  beginOperation(): void {
    this.activeOps += 1;
    this.clearIdleTimer();
    this.ensureListeners();
    this.ensureMemoryProbed();
  }

  /**
   * Call in `finally` inside the caller's serialized operation lock.
   * May invoke `releaseNow` directly under that lock when immediate unloading is required.
   */
  async endOperation(kind: AsrActivityKind, releaseNow: () => Promise<void>): Promise<void> {
    this.activeOps = Math.max(0, this.activeOps - 1);
    if (this.memoryProbePromise) {
      await this.memoryProbePromise;
    }

    if (!this.options.isLoaded()) {
      this.releaseAfterOperation = false;
      this.lastActivity = null;
      this.clearIdleTimer();
      if (this.activeOps === 0) {
        this.removeListeners();
      }
      return;
    }

    this.lastActivity = kind;
    this.ensureListeners();

    if (this.activeOps > 0) {
      return;
    }

    if (this.releaseAfterOperation) {
      this.releaseAfterOperation = false;
      await releaseNow();
      return;
    }

    if (kind === 'transcribe' && this.isLowMemory() && isBackgroundState()) {
      await releaseNow();
      return;
    }

    this.scheduleIdleUnload();
  }

  /** Call whenever the engine releases its native model weights. */
  onReleased(): void {
    this.clearIdleTimer();
    this.lastActivity = null;
    this.releaseAfterOperation = false;
    if (this.activeOps === 0) {
      this.removeListeners();
    }
  }

  /** Reset cached RAM tier for tests that swap mocked device memory between cases. */
  resetForTests(): void {
    this.clearIdleTimer();
    this.removeListeners();
    this.activeOps = 0;
    this.lastActivity = null;
    this.releaseAfterOperation = false;
    this.lowMemory = null;
    this.memoryProbePromise = null;
  }

  private isLowMemory(): boolean {
    return this.lowMemory === true;
  }

  private ensureMemoryProbed(): void {
    if (this.lowMemory !== null || this.memoryProbePromise) {
      return;
    }
    const readMemory = this.options.getTotalMemoryBytes ?? getAsrDeviceTotalMemoryBytes;
    this.memoryProbePromise = readMemory()
      .then((bytes) => {
        this.lowMemory =
          typeof bytes === 'number' && bytes > 0 && bytes < LOW_MEMORY_DEVICE_THRESHOLD_BYTES;
      })
      .catch(() => {
        this.lowMemory = false;
      })
      .finally(() => {
        this.memoryProbePromise = null;
      });
  }

  private ensureListeners(): void {
    if (!this.appStateSub) {
      this.appStateSub = AppState.addEventListener('change', (nextState) => {
        this.handleAppStateChange(nextState);
      });
    }
    if (!this.memoryWarningSub) {
      this.memoryWarningSub = AppState.addEventListener('memoryWarning', () => {
        this.handleMemoryWarning();
      });
    }
  }

  private removeListeners(): void {
    if (this.appStateSub) {
      this.appStateSub.remove();
      this.appStateSub = null;
    }
    if (this.memoryWarningSub) {
      this.memoryWarningSub.remove();
      this.memoryWarningSub = null;
    }
  }

  private handleMemoryWarning(): void {
    if (!this.options.isLoaded() && this.activeOps === 0) {
      return;
    }
    if (this.activeOps > 0) {
      this.releaseAfterOperation = true;
      return;
    }
    this.clearIdleTimer();
    this.options.requestRelease().catch(() => undefined);
  }

  private handleAppStateChange(nextState: AppStateStatus): void {
    if (!this.options.isLoaded()) {
      return;
    }
    if (nextState === 'background') {
      if (this.activeOps > 0) {
        return;
      }
      if (this.isLowMemory() && this.lastActivity === 'transcribe') {
        this.clearIdleTimer();
        this.options.requestRelease().catch(() => undefined);
        return;
      }
      this.scheduleIdleUnload(nextState);
      return;
    }
    if (nextState === 'active' && this.activeOps === 0) {
      this.scheduleIdleUnload(nextState);
    }
  }

  private computeIdleDelayMs(state: string | null | undefined): number {
    if (this.isLowMemory()) {
      return this.lastActivity === 'prepare'
        ? LOW_MEMORY_PREPARE_IDLE_MS
        : LOW_MEMORY_FOREGROUND_IDLE_MS;
    }
    return isBackgroundState(state) ? STANDARD_BACKGROUND_IDLE_MS : STANDARD_FOREGROUND_IDLE_MS;
  }

  private scheduleIdleUnload(state?: AppStateStatus): void {
    this.clearIdleTimer();
    const epoch = this.idleTimerEpoch;
    const delayMs = this.computeIdleDelayMs(state ?? AppState.currentState);
    const timer = setTimeout(() => {
      this.idleTimer = null;
      if (epoch !== this.idleTimerEpoch || this.activeOps > 0 || !this.options.isLoaded()) {
        return;
      }
      this.options.requestRelease().catch(() => undefined);
    }, delayMs);
    unrefTimerIfSupported(timer);
    this.idleTimer = timer;
  }

  private clearIdleTimer(): void {
    this.idleTimerEpoch += 1;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
