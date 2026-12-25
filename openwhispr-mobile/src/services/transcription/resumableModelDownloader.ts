import { AppState, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

/**
 * Shared background-session resumable file transfer primitive used by the Parakeet/Ribbon 1 and
 * OpenWhispr Text Edit GGUF downloaders.
 */

/**
 * No bytes on the active file for this long means the connection is stalled. FluidAudio settled
 * on the same window after seeing the HF CDN freeze mid-encoder (FluidInference/FluidAudio#810).
 */
export const STALL_WINDOW_MS = 120_000;
/** Consecutive dead pause/resume kicks a stalled transfer gets before we give up with an error. */
export const MAX_STALL_KICKS = 3;
const WATCHDOG_TICK_MS = 10_000;
const PROGRESS_THROTTLE_MS = 150;
const BACKGROUND_PAUSE_GRACE_MS = 1_000;
/** File in staging that records the revision its contents were fetched from. */
export const REVISION_MARKER = '.revision';

export const RATE_LIMIT_MESSAGE =
  'Hugging Face is rate-limiting downloads right now. Please try again in a few minutes.';
export const ALREADY_RUNNING_MESSAGE = 'This model is already downloading.';
const STALLED_MESSAGE = 'The download stalled. Check your connection and try again.';
const TRANSPORT_MESSAGE = "Couldn't download the model. Check your connection and try again.";
const STORAGE_ERROR_MESSAGE =
  'Could not save the model to device storage. Free up space and try again.';

/** One attempt at downloading a model. Cancellation is tracked here rather than per model. */
export interface DownloadRun {
  /** Set by the downloader's cancel; every cancel check inside this run reads it. */
  cancelled: boolean;
  /** The transfer currently in flight, so a cancel can abort it. Null between files. */
  resumable: FileSystem.DownloadResumable | null;
  /** Cancels an active native iOS FastModelDownloader transfer, when one is running. */
  cancelNative?: (() => Promise<void>) | null;
}

interface OneFileDownload {
  run: DownloadRun;
  remotePath: string;
  url: string;
  destination: string;
  expectedSize?: number;
  onBytes: (bytesWritten: number, totalExpectedBytes?: number) => void;
}

export class DownloadCancelledError extends Error {
  constructor() {
    super('Download cancelled.');
    this.name = 'DownloadCancelledError';
  }
}

class DownloadStalledError extends Error {
  constructor() {
    super(STALLED_MESSAGE);
    this.name = 'DownloadStalledError';
  }
}

/** A resumed task answered non-2xx: its resume data replays a signed CDN link that has expired. */
class ResumeRejectedError extends Error {
  constructor(readonly status: number) {
    super(`Resumed transfer answered HTTP ${status}.`);
    this.name = 'ResumeRejectedError';
  }
}

export function isRateLimited(status: number): boolean {
  return status === 429 || status === 503;
}

export function parentDirectoryOf(uri: string): string {
  return uri.slice(0, uri.lastIndexOf('/'));
}

function httpError(remotePath: string, status: number): Error {
  return new Error(`Couldn't download ${remotePath} (HTTP ${status}).`);
}

interface FastDownloaderCheckpointPart {
  start: number;
  end: number;
  cursor: number;
}

interface FastDownloaderCheckpoint {
  totalBytes: number;
  parts: FastDownloaderCheckpointPart[];
}

function parseCheckpointWrittenBytes(raw: string): number {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 0;
  }
  if (!parsed || typeof parsed !== 'object') return 0;
  const cp = parsed as Partial<FastDownloaderCheckpoint>;
  if (
    typeof cp.totalBytes !== 'number' ||
    !Number.isFinite(cp.totalBytes) ||
    cp.totalBytes <= 0 ||
    !Array.isArray(cp.parts) ||
    cp.parts.length === 0
  ) {
    return 0;
  }

  let expectedStart = 0;
  let written = 0;
  for (const part of cp.parts) {
    if (
      !part ||
      typeof part !== 'object' ||
      typeof part.start !== 'number' ||
      typeof part.end !== 'number' ||
      typeof part.cursor !== 'number' ||
      !Number.isInteger(part.start) ||
      !Number.isInteger(part.end) ||
      !Number.isInteger(part.cursor)
    ) {
      return 0;
    }
    if (
      part.start !== expectedStart ||
      part.start < 0 ||
      part.end < part.start ||
      part.end >= cp.totalBytes ||
      part.cursor < part.start ||
      part.cursor > part.end + 1
    ) {
      return 0;
    }
    written += Math.max(0, Math.min(part.cursor, part.end + 1) - part.start);
    expectedStart = part.end + 1;
  }
  return expectedStart === cp.totalBytes ? written : 0;
}

/**
 * Reusable bytes staged for `fileUri`:
 * - If the complete staged file exists at `fileUri`, returns its size.
 * - Else if `${fileUri}.partial` and `${fileUri}.partial.parts` exist, sums the committed
 *   per-part cursors from the checkpoint (never the sparse `ftruncate` file size).
 * - Otherwise returns 0.
 */
export async function readStagedPartialBytes(fileUri: string): Promise<number> {
  const complete = await FileSystem.getInfoAsync(fileUri);
  if (complete.exists && !complete.isDirectory) {
    return complete.size;
  }
  const partialUri = `${fileUri}.partial`;
  const checkpointUri = `${fileUri}.partial.parts`;
  const [partialInfo, checkpointInfo] = await Promise.all([
    FileSystem.getInfoAsync(partialUri),
    FileSystem.getInfoAsync(checkpointUri),
  ]);
  if (
    !partialInfo.exists ||
    partialInfo.isDirectory ||
    !checkpointInfo.exists ||
    checkpointInfo.isDirectory
  ) {
    return 0;
  }
  try {
    const raw = await FileSystem.readAsStringAsync(checkpointUri);
    return parseCheckpointWrittenBytes(raw);
  } catch {
    return 0;
  }
}

/**
 * Keep staging only if it was fetched from this revision; otherwise start it over with the marker
 * written first, so a run interrupted at any later point still leaves an attributable directory.
 */
export async function prepareStaging(stagingDirectory: string, revision: string): Promise<void> {
  const marker = `${stagingDirectory}/${REVISION_MARKER}`;
  const info = await FileSystem.getInfoAsync(marker);
  if (info.exists && (await FileSystem.readAsStringAsync(marker)) === revision) return;
  await FileSystem.deleteAsync(stagingDirectory, { idempotent: true });
  await FileSystem.makeDirectoryAsync(stagingDirectory, { intermediates: true });
  await FileSystem.writeAsStringAsync(marker, revision);
}

/**
 * Race a transfer against the watchdog's give-up. A rejected transfer is the native transport
 * failing (offline, DNS, TLS); its NSError description is not something to show a user.
 */
async function transfer(
  run: DownloadRun,
  start: () => Promise<FileSystem.FileSystemDownloadResult | undefined>,
  stalled: Promise<never>,
): Promise<FileSystem.FileSystemDownloadResult | undefined | null> {
  try {
    return await Promise.race([start(), stalled]);
  } catch (error) {
    if (error instanceof DownloadStalledError) throw error;
    // A cancel deletes staging, so the native task can fail its final move instead of settling
    // with no result. The user asked for that; it is not a broken connection.
    if (run.cancelled) throw new DownloadCancelledError();
    if (__DEV__) {
      console.warn('[resumableModelDownloader] transfer failed', error);
    }
    throw new Error(TRANSPORT_MESSAGE);
  }
}

function throttleProgress(
  onBytes: (bytesWritten: number, totalExpectedBytes?: number) => void,
): (bytesWritten: number, totalExpectedBytes?: number) => void {
  let lastEmitAt = 0;
  return (bytesWritten: number, totalExpectedBytes?: number): void => {
    const now = Date.now();
    const isComplete =
      totalExpectedBytes !== undefined &&
      totalExpectedBytes > 0 &&
      bytesWritten >= totalExpectedBytes;
    if (!isComplete && now - lastEmitAt < PROGRESS_THROTTLE_MS) return;
    lastEmitAt = now;
    onBytes(bytesWritten, totalExpectedBytes);
  };
}

type NativeFastDownloader = {
  isAvailable: () => boolean;
  isFastDownloaderAvailable?: () => boolean;
  downloadFile?: (
    id: string,
    url: string,
    destinationUri: string,
    expectedBytes?: number,
    onProgress?: (bytesWritten: number, totalBytes: number) => void,
  ) => Promise<void>;
  cancelDownload?: (id: string) => Promise<void>;
};

let nativeDownloadCounter = 0;

function getNativeFastDownloader(): NativeFastDownloader | null {
  if (Platform.OS !== 'ios') return null;
  try {
    const mod = require('../../../modules/parakeet-asr/src') as {
      ParakeetASR?: NativeFastDownloader;
    };
    const parakeet = mod.ParakeetASR;
    const supported =
      typeof parakeet?.isFastDownloaderAvailable === 'function'
        ? parakeet.isFastDownloaderAvailable()
        : Boolean(parakeet?.isAvailable());
    if (supported && typeof parakeet?.downloadFile === 'function') {
      return parakeet;
    }
  } catch {
    // Fall back to expo-file-system.
  }
  return null;
}

function errorMessageOf(error: unknown): string | null {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message.trim().length > 0 ? message.trim() : null;
}

function waitForForegroundOrCancel(run: DownloadRun): Promise<void> {
  if (run.cancelled) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    // BACKGROUND_PAUSED can reach JS a tick before AppState flips from 'active' to
    // 'background'/'inactive'. Wait briefly before assuming the app is already foregrounded so we
    // don't spin in a tight restart loop while backgrounded.
    let sawNonActive = AppState.currentState !== 'active';

    const finish = (): void => {
      if (settled) return;
      settled = true;
      sub.remove();
      clearInterval(poll);
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      if (run.cancelNative === wakeOnCancel) {
        run.cancelNative = null;
      }
      resolve();
    };

    const wakeOnCancel = async (): Promise<void> => {
      finish();
    };
    run.cancelNative = wakeOnCancel;

    const sub = AppState.addEventListener('change', (state) => {
      if (run.cancelled || state === 'active') {
        finish();
      } else {
        sawNonActive = true;
      }
    });

    const graceTimer = sawNonActive
      ? undefined
      : setTimeout(() => {
          if (run.cancelled || (!sawNonActive && AppState.currentState === 'active')) {
            finish();
          }
        }, BACKGROUND_PAUSE_GRACE_MS);

    const poll = setInterval(() => {
      if (run.cancelled || (sawNonActive && AppState.currentState === 'active')) {
        finish();
      }
    }, 500);
  });
}

async function downloadWithNativeFastDownloader(
  downloader: NativeFastDownloader,
  download: OneFileDownload,
): Promise<void> {
  const emitBytes = throttleProgress(download.onBytes);
  let maxEmittedBytes = 0;

  while (true) {
    if (download.run.cancelled) {
      throw new DownloadCancelledError();
    }
    const id = `dl-${Date.now()}-${++nativeDownloadCounter}`;
    download.run.cancelNative = async () => {
      await downloader.cancelDownload?.(id).catch(() => undefined);
    };

    try {
      await downloader.downloadFile!(
        id,
        download.url,
        download.destination,
        download.expectedSize,
        (written, total) => {
          if (written > maxEmittedBytes) {
            maxEmittedBytes = written;
          }
          emitBytes(maxEmittedBytes, total > 0 ? total : download.expectedSize);
        },
      );
      break;
    } catch (error) {
      if (error instanceof DownloadCancelledError || download.run.cancelled) {
        throw new DownloadCancelledError();
      }
      const code = (error as { code?: string })?.code;
      if (code === 'BACKGROUND_PAUSED') {
        download.run.cancelNative = null;
        await waitForForegroundOrCancel(download.run);
        continue;
      }
      if (code === 'CANCELLED') throw new DownloadCancelledError();
      if (code === 'RATE_LIMITED') throw new Error(RATE_LIMIT_MESSAGE);
      if (code === 'STALLED') throw new DownloadStalledError();
      if (code === 'IO_ERROR') {
        throw new Error(errorMessageOf(error) ?? STORAGE_ERROR_MESSAGE);
      }
      if (code === 'INCOMPLETE') {
        throw new Error('The downloaded model file was incomplete. Please try again.');
      }
      if (code === 'HTTP_ERROR') {
        const message = errorMessageOf(error);
        if (message) {
          throw error instanceof Error ? error : new Error(message);
        }
      }
      if (__DEV__) {
        console.warn('[resumableModelDownloader] native transfer failed', error);
      }
      throw new Error(TRANSPORT_MESSAGE);
    } finally {
      download.run.cancelNative = null;
    }
  }

  if (download.run.cancelled) {
    throw new DownloadCancelledError();
  }
  const info = await FileSystem.getInfoAsync(download.destination);
  if (
    !info.exists ||
    (download.expectedSize !== undefined && info.size !== download.expectedSize)
  ) {
    await FileSystem.deleteAsync(download.destination, { idempotent: true });
    throw new Error('The downloaded model file was incomplete. Please try again.');
  }
}

async function downloadOneFile(download: OneFileDownload): Promise<void> {
  const emitBytes = Platform.OS === 'ios' ? throttleProgress(download.onBytes) : download.onBytes;
  let lastProgressAt = Date.now();
  let kicks = 0;
  let gaveUp = false;
  let resumed = false;
  let rejectStalled: ((error: Error) => void) | null = null;
  // Settles only if the watchdog gives up; see the watchdog below.
  const stalled = new Promise<never>((_resolve, reject) => {
    rejectStalled = reject;
  });

  const resumable = FileSystem.createDownloadResumable(
    download.url,
    download.destination,
    // sessionType defaults to BACKGROUND on iOS: the transfer survives the phone locking and app
    // switches, exactly like the Whisper download. The finished file only appears at
    // `destination` once complete, so staging never holds partial files.
    {},
    (event: FileSystem.DownloadProgressData): void => {
      lastProgressAt = Date.now();
      // Bytes arrived, so the last kick worked. Only consecutive dead kicks count towards giving up.
      kicks = 0;
      emitBytes(event.totalBytesWritten, event.totalBytesExpectedToWrite);
    },
  );
  download.run.resumable = resumable;

  // Holds the most recent pauseAsync. pauseAsync resolves the pending downloadAsync/resumeAsync with
  // undefined *before* its own promise settles, and the resume data only lands on the JS object when
  // that promise resolves — resuming in that gap restarts the file from byte 0.
  let pausing: Promise<void> = Promise.resolve();
  let watchdog: ReturnType<typeof setInterval> | undefined;
  // JS timers stop while the app is suspended; the background session does not. Without this the
  // first tick after unlocking would read the pre-suspension timestamp as a two-minute stall and
  // kick a transfer that was progressing the whole time.
  const foreground = AppState.addEventListener('change', (state): void => {
    if (state === 'active') lastProgressAt = Date.now();
  });

  try {
    // A cancel landing in the gap between the caller's per-file check and this registration must
    // stop the transfer before it starts: nothing else can pause a download that never called
    // downloadAsync(), and the caller may already have deleted the staging directory this would
    // write into.
    if (download.run.cancelled) {
      throw new DownloadCancelledError();
    }

    // pauseAsync resolves the pending downloadAsync/resumeAsync with undefined; the loop below
    // reacts to that. But a pause can itself reject (the native task already finished, or the OS
    // couldn't produce resume data), and giving up must not depend on that succeeding — otherwise
    // a stall could hang forever with no rejection. `stalled` gives the watchdog an unconditional
    // way to end the transfer once the kicks are exhausted.
    watchdog = setInterval((): void => {
      if (gaveUp || Date.now() - lastProgressAt < STALL_WINDOW_MS) return;
      lastProgressAt = Date.now();
      kicks += 1;
      if (kicks > MAX_STALL_KICKS) {
        // Cancel outright. Pausing first would park the partial body in tmp as resume data that
        // nothing ever resumes.
        gaveUp = true;
        resumable.cancelAsync().catch(() => undefined);
        rejectStalled?.(new DownloadStalledError());
        return;
      }
      pausing = resumable.pauseAsync().then(
        (): void => undefined,
        (error: unknown): void => {
          if (__DEV__) {
            console.warn(
              '[resumableModelDownloader] pauseAsync failed while kicking a stalled transfer',
              error,
            );
          }
        },
      );
    }, WATCHDOG_TICK_MS);

    let result = await transfer(download.run, () => resumable.downloadAsync(), stalled);
    // `== null`: the typings say a paused/cancelled task resolves undefined, but the legacy iOS
    // delegate resolves NSNull, which reaches JS as null.
    while (result == null) {
      // Unconditional give-up. `stalled` normally wins the race, but after cancelAsync every
      // resumeAsync resolves undefined immediately, so without this guard an unlucky microtask
      // order would spin the loop forever.
      if (gaveUp) throw new DownloadStalledError();
      // The pause has to have stored its resume data before we resume, or the Range header is lost.
      // Raced against the give-up: a native pause that never settles must not park the loop here
      // forever, which is the one state where a stalled transfer neither fails nor finishes.
      await Promise.race([pausing, stalled]);
      // Checked *after* that wait, not before it: a cancel landing while the pause was in flight
      // has already deleted the staging directory, and a resume would start a fresh native task
      // for a file nothing will ever install.
      if (download.run.cancelled) throw new DownloadCancelledError();
      resumed = true;
      result = await transfer(download.run, () => resumable.resumeAsync(), stalled);
    }

    if (result.status < 200 || result.status >= 300) {
      await FileSystem.deleteAsync(download.destination, { idempotent: true });
      if (isRateLimited(result.status)) throw new Error(RATE_LIMIT_MESSAGE);
      if (resumed) throw new ResumeRejectedError(result.status);
      throw httpError(download.remotePath, result.status);
    }

    // A truncated body or an HTML error page must never be installed as model weights.
    const info = await FileSystem.getInfoAsync(download.destination);
    if (
      !info.exists ||
      (download.expectedSize !== undefined && info.size !== download.expectedSize)
    ) {
      await FileSystem.deleteAsync(download.destination, { idempotent: true });
      throw new Error('The downloaded model file was incomplete. Please try again.');
    }
  } finally {
    foreground.remove();
    if (watchdog !== undefined) clearInterval(watchdog);
    if (download.run.resumable === resumable) {
      download.run.resumable = null;
    }
  }
}

/**
 * Downloads one file with a background URLSession and a stall watchdog. Resume data replays the
 * CDN link the first request was redirected to, and that link is signed for about an hour, so a
 * resumed transfer that comes back non-2xx is retried once from scratch: a fresh task follows a
 * fresh redirect.
 */
export async function downloadResumableFile(download: OneFileDownload): Promise<void> {
  const nativeDownloader = getNativeFastDownloader();
  if (nativeDownloader) {
    await downloadWithNativeFastDownloader(nativeDownloader, download);
    return;
  }

  try {
    await downloadOneFile(download);
  } catch (error) {
    if (!(error instanceof ResumeRejectedError)) throw error;
    try {
      await downloadOneFile(download);
    } catch (retryError) {
      throw retryError instanceof ResumeRejectedError
        ? httpError(download.remotePath, retryError.status)
        : retryError;
    }
  }
}
