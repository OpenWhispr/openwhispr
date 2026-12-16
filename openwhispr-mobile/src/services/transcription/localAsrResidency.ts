import { AppState, type AppStateStatus } from 'react-native';
import { GIB, getDeviceTotalMemoryBytes, resetDeviceMemoryCacheForTests } from '@/lib/deviceMemory';

// 4 GB iPhones report ~3.6–3.9 GiB physicalMemory; 6 GB iPhones report ~5.5–5.7 GiB.
export const LOW_MEMORY_DEVICE_THRESHOLD_BYTES = 5.0 * GIB;

// Idle unload windows before releasing resident ASR weights (~600 MB CoreML / ~142+ MB Whisper).
export const STANDARD_FOREGROUND_IDLE_MS = 5 * 60 * 1000;
export const STANDARD_BACKGROUND_IDLE_MS = 60 * 1000;
export const LOW_MEMORY_FOREGROUND_IDLE_MS = 30 * 1000;
// Short grace window for back-to-back background keyboard dictations on 4 GB devices while the
// background audio session keeps JS alive, without leaving ~600 MB resident between sessions.
export const LOW_MEMORY_BACKGROUND_IDLE_MS = 15 * 1000;

export type AsrActivityKind = 'prepare' | 'transcribe';

export interface LocalAsrResidencyOptions {
  /** True while the engine currently holds native model weights in RAM. */
  isLoaded: () => boolean;
  /**
   * Serialized release invoked from idle timers, background transitions, and memory warnings.
   * Must be safe to call when already unloaded or when a new operation has started.
   */
  requestRelease: () => Promise<void>;
  /** Optional override for physical RAM lookup (defaults to cached getDeviceTotalMemoryBytes). */
  getTotalMemoryBytes?: () => Promise<number | null>;
}

const residencyInstances = new Set<LocalAsrResidency>();

export function resetAllLocalAsrResidencyForTests(): void {
  resetDeviceMemoryCacheForTests();
  for (const instance of residencyInstances) {
    instance.resetForTests();
  }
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
 *   release until all active/queued operations finish (under the caller's exclusive lock).
 * - While a keyboard recording is active (`setRecordingActive(true)`), idle timers and
 *   background handoff transitions never evict the pre-warmed model mid-recording.
 * - Passive `prepare()` calls (HomeScreen pre-warm, post-download compile) release immediately
 *   when entering background without an active recording so suspended apps never pin ~600 MB.
 * - Tracks wall-clock `idleSinceMs` so transient `inactive -> active` focus blips and iOS
 *   background suspension never extend the idle deadline.
 */
export class LocalAsrResidency {
  private readonly options: LocalAsrResidencyOptions;
  private activeOps = 0;
  private recordingActive = false;
  private lastActivity: AsrActivityKind | null = null;
  private releaseAfterOperation = false;
  private idleSinceMs: number | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private idleTimerEpoch = 0;
  private appStateSub: { remove: () => void } | null = null;
  private memoryWarningSub: { remove: () => void } | null = null;
  private lowMemory: boolean | null = null;
  private memoryProbePromise: Promise<void> | null = null;

  constructor(options: LocalAsrResidencyOptions) {
    this.options = options;
    residencyInstances.add(this);
  }

  /** True while a prepare or transcribe call is queued or executing. */
  isBusy(): boolean {
    return this.activeOps > 0;
  }

  /**
   * Marks whether a recording session (e.g. keyboard handoff or warm background dictation) is
   * actively capturing audio and expects any pre-warmed ASR model to stay resident until Stop.
   */
  setRecordingActive(active: boolean): void {
    if (this.recordingActive === active) {
      return;
    }
    this.recordingActive = active;
    if (active) {
      this.idleSinceMs = null;
      this.clearIdleTimer();
      return;
    }
    if (!this.options.isLoaded() || this.activeOps > 0) {
      return;
    }
    if (this.releaseAfterOperation) {
      this.clearIdleTimer();
      this.options.requestRelease().catch(() => undefined);
      return;
    }
    // Cancelled or no-speech background recording: drop a model that was only prepared.
    if (this.lastActivity === 'prepare' && isBackgroundState()) {
      this.clearIdleTimer();
      this.options.requestRelease().catch(() => undefined);
      return;
    }
    this.idleSinceMs = Date.now();
    this.scheduleIdleUnload();
  }

  /** Call synchronously right before enqueuing a serialized prepare/transcribe operation. */
  beginOperation(kind: AsrActivityKind = 'transcribe'): void {
    this.activeOps += 1;
    // Once transcription begins, audio capture for this take has ended; activeOps protects the
    // model while transcribing so residency can resume immediately on completion.
    if (kind === 'transcribe') {
      this.recordingActive = false;
    }
    this.idleSinceMs = null;
    this.clearIdleTimer();
    this.ensureListeners();
    this.ensureMemoryProbed();
  }

  /**
   * Call in `finally` inside the caller's serialized operation lock.
   * May invoke `releaseNow` directly under that lock when immediate unloading is required;
   * release errors are caught so residency cleanup never discards a completed transcription.
   */
  async endOperation(kind: AsrActivityKind, releaseNow: () => Promise<void>): Promise<void> {
    try {
      if (this.memoryProbePromise) {
        await this.memoryProbePromise;
      }
    } finally {
      this.activeOps = Math.max(0, this.activeOps - 1);
    }

    if (!this.options.isLoaded()) {
      this.idleSinceMs = null;
      this.clearIdleTimer();
      if (this.activeOps === 0) {
        this.releaseAfterOperation = false;
        this.lastActivity = null;
        this.removeListeners();
      }
      return;
    }

    this.lastActivity = kind;

    if (this.activeOps > 0) {
      return;
    }

    if (this.releaseAfterOperation) {
      this.releaseAfterOperation = false;
      await releaseNow().catch(() => undefined);
      return;
    }

    if (this.recordingActive) {
      return;
    }

    if (kind === 'prepare' && isBackgroundState()) {
      await releaseNow().catch(() => undefined);
      return;
    }

    this.idleSinceMs = Date.now();
    this.scheduleIdleUnload();
  }

  /** Call whenever the engine releases its native model weights. */
  onReleased(): void {
    this.idleSinceMs = null;
    this.clearIdleTimer();
    if (this.activeOps === 0) {
      this.lastActivity = null;
      this.releaseAfterOperation = false;
      this.removeListeners();
    }
  }

  /** Reset cached state for unit tests. */
  resetForTests(): void {
    this.clearIdleTimer();
    this.removeListeners();
    this.activeOps = 0;
    this.recordingActive = false;
    this.lastActivity = null;
    this.releaseAfterOperation = false;
    this.idleSinceMs = null;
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
    const readMemory = this.options.getTotalMemoryBytes ?? getDeviceTotalMemoryBytes;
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
    // Always latch so a warning is preserved even if a new operation preempts releaseIfIdle().
    this.releaseAfterOperation = true;
    if (this.activeOps > 0) {
      return;
    }
    this.clearIdleTimer();
    this.options.requestRelease().catch(() => undefined);
  }

  private handleAppStateChange(nextState: AppStateStatus): void {
    if (!this.options.isLoaded() || this.activeOps > 0 || this.recordingActive) {
      return;
    }
    if (nextState === 'background') {
      // Passive prepare (HomeScreen / post-download compile) or 4 GB app backgrounding: release
      // immediately before iOS suspends the app and freezes JS timers.
      if (this.lastActivity === 'prepare' || this.isLowMemory()) {
        this.clearIdleTimer();
        this.options.requestRelease().catch(() => undefined);
        return;
      }
      this.scheduleIdleUnload(nextState);
      return;
    }
    if (nextState === 'active') {
      this.scheduleIdleUnload(nextState);
    }
  }

  private computeIdleDelayMs(state: string | null | undefined): number {
    if (this.isLowMemory()) {
      return isBackgroundState(state)
        ? LOW_MEMORY_BACKGROUND_IDLE_MS
        : LOW_MEMORY_FOREGROUND_IDLE_MS;
    }
    return isBackgroundState(state) ? STANDARD_BACKGROUND_IDLE_MS : STANDARD_FOREGROUND_IDLE_MS;
  }

  private scheduleIdleUnload(state?: AppStateStatus): void {
    this.clearIdleTimer();
    const delayMs = this.computeIdleDelayMs(state ?? AppState.currentState);
    const elapsedMs = this.idleSinceMs === null ? 0 : Math.max(0, Date.now() - this.idleSinceMs);
    const remainingMs = delayMs - elapsedMs;
    if (remainingMs <= 0) {
      this.options.requestRelease().catch(() => undefined);
      return;
    }
    const epoch = this.idleTimerEpoch;
    const timer = setTimeout(() => {
      if (this.idleTimer === timer) {
        this.idleTimer = null;
      }
      if (
        epoch !== this.idleTimerEpoch ||
        this.activeOps > 0 ||
        this.recordingActive ||
        !this.options.isLoaded()
      ) {
        return;
      }
      this.options.requestRelease().catch(() => undefined);
    }, remainingMs);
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
