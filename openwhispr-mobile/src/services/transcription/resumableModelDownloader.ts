import { AppState } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';

/**
 * Shared background-session resumable file transfer primitive used by Parakeet/Ribbon 1,
 * Cohere Transcribe 2 Nano, and OpenWhispr Text Edit GGUF downloaders.
 */

export const STALL_WINDOW_MS = 120_000;
export const MAX_STALL_KICKS = 3;
const WATCHDOG_TICK_MS = 10_000;

export const RATE_LIMIT_MESSAGE =
  'Hugging Face is rate-limiting downloads right now. Please try again in a few minutes.';
export const STALLED_MESSAGE = 'The download stalled. Check your connection and try again.';
export const TRANSPORT_MESSAGE =
  "Couldn't download the model. Check your connection and try again.";

export interface DownloadRun {
  cancelled: boolean;
  resumable: FileSystem.DownloadResumable | null;
}

export interface OneFileDownload {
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

export class DownloadStalledError extends Error {
  constructor() {
    super(STALLED_MESSAGE);
    this.name = 'DownloadStalledError';
  }
}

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

async function transfer(
  run: DownloadRun,
  start: () => Promise<FileSystem.FileSystemDownloadResult | undefined>,
  stalled: Promise<never>,
): Promise<FileSystem.FileSystemDownloadResult | undefined | null> {
  try {
    return await Promise.race([start(), stalled]);
  } catch (error) {
    if (error instanceof DownloadStalledError) throw error;
    if (run.cancelled) throw new DownloadCancelledError();
    if (__DEV__) {
      console.warn('[resumableModelDownloader] transfer failed', error);
    }
    throw new Error(TRANSPORT_MESSAGE);
  }
}

async function downloadOneFile(download: OneFileDownload): Promise<void> {
  let lastProgressAt = Date.now();
  let kicks = 0;
  let gaveUp = false;
  let resumed = false;
  let rejectStalled: ((error: Error) => void) | null = null;
  const stalled = new Promise<never>((_resolve, reject) => {
    rejectStalled = reject;
  });

  const resumable = FileSystem.createDownloadResumable(
    download.url,
    download.destination,
    {},
    (event: FileSystem.DownloadProgressData): void => {
      lastProgressAt = Date.now();
      kicks = 0;
      download.onBytes(event.totalBytesWritten, event.totalBytesExpectedToWrite);
    },
  );
  download.run.resumable = resumable;

  let pausing: Promise<void> = Promise.resolve();
  let watchdog: ReturnType<typeof setInterval> | undefined;
  const foreground = AppState.addEventListener('change', (state): void => {
    if (state === 'active') lastProgressAt = Date.now();
  });

  try {
    if (download.run.cancelled) {
      throw new DownloadCancelledError();
    }

    watchdog = setInterval((): void => {
      if (gaveUp || Date.now() - lastProgressAt < STALL_WINDOW_MS) return;
      lastProgressAt = Date.now();
      kicks += 1;
      if (kicks > MAX_STALL_KICKS) {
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
    while (result == null) {
      if (gaveUp) throw new DownloadStalledError();
      await Promise.race([pausing, stalled]);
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
 * Downloads one file with background URLSession, stall watchdog, and a single retry from scratch
 * if a resumed transfer hits an expired signed CDN redirect.
 */
export async function downloadResumableFile(download: OneFileDownload): Promise<void> {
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
