jest.mock('expo-file-system/legacy', () => ({
  createDownloadResumable: jest.fn(),
  deleteAsync: jest.fn(async () => undefined),
  getInfoAsync: jest.fn(),
  makeDirectoryAsync: jest.fn(async () => undefined),
  moveAsync: jest.fn(async () => undefined),
  readAsStringAsync: jest.fn(),
  readDirectoryAsync: jest.fn(async () => []),
  writeAsStringAsync: jest.fn(async () => undefined),
}));
jest.mock('../../../../modules/parakeet-asr/src', () => ({
  ParakeetASR: {
    isAvailable: jest.fn(() => true),
    modelSpec: jest.fn(async () => ({
      repo: 'FluidInference/parakeet-tdt-0.6b-v2-coreml',
      directory: '/AppSupport/FluidAudio/Models/parakeet-tdt-0.6b-v2',
      stagingDirectory: '/AppSupport/FluidAudio/Models/parakeet-tdt-0.6b-v2.downloading',
      entries: ['Decoder.mlmodelc', 'parakeet_vocab.json'],
    })),
    installZipArchive: jest.fn(async () => undefined),
    deleteModel: jest.fn(async () => undefined),
  },
}));

import * as FileSystem from 'expo-file-system/legacy';
import { AppState, Platform } from 'react-native';
import { ParakeetASR } from '../../../../modules/parakeet-asr/src';
import {
  MAX_STALL_KICKS,
  STALL_WINDOW_MS,
  cancelParakeetDownload,
  downloadParakeetModel,
  listParakeetRemoteFiles,
  stagedParakeetBytes,
} from '../parakeetModelDownloader';
import { readStagedPartialBytes } from '../resumableModelDownloader';

const REPO = 'FluidInference/parakeet-tdt-0.6b-v2-coreml';
/** The repo's current commit, pinned for the whole run so listing, transfers and staging agree. */
const REVISION = 'ee09c569f73759e6d44c9bd16766f477b2b36d39';
const INSTALL = 'file:///AppSupport/FluidAudio/Models/parakeet-tdt-0.6b-v2';
const STAGING = `${INSTALL}.downloading`;
/** Records which revision the staged files were fetched from. */
const MARKER = `${STAGING}/.revision`;
const MODEL_API = `https://huggingface.co/api/models/${REPO}`;
const TREE_BASE = `${MODEL_API}/tree/${REVISION}`;
const WEIGHT = `${STAGING}/Decoder.mlmodelc/weights/weight.bin`;
/** One stall window plus one watchdog tick: exactly enough fake time for a single kick. */
const ONE_KICK_MS = STALL_WINDOW_MS + 10_000;

// Remote layout: two files inside the decoder bundle plus the root vocab. 1050 bytes total.
const REMOTE_SIZES: Record<string, number> = {
  'Decoder.mlmodelc/coremldata.bin': 100,
  'Decoder.mlmodelc/weights/weight.bin': 900,
  'parakeet_vocab.json': 50,
};
const TREE: Record<string, unknown> = {
  [MODEL_API]: { sha: REVISION },
  [`${TREE_BASE}/Decoder.mlmodelc?recursive=true`]: [
    { type: 'directory', path: 'Decoder.mlmodelc/weights', size: 0 },
    { type: 'file', path: 'Decoder.mlmodelc/coremldata.bin', size: 100 },
    { type: 'file', path: 'Decoder.mlmodelc/weights/weight.bin', size: 900 },
  ],
  [TREE_BASE]: [
    { type: 'file', path: 'README.md', size: 10 },
    { type: 'file', path: 'parakeet_vocab.json', size: 50 },
  ],
};

/** The decoder bundle plus a zero-byte file, which HuggingFace refuses to serve. */
const EMPTY_FILE = `${STAGING}/Decoder.mlmodelc/empty.bin`;
const EMPTY_FILE_TREE = [
  { type: 'file', path: 'Decoder.mlmodelc/coremldata.bin', size: 100 },
  { type: 'file', path: 'Decoder.mlmodelc/weights/weight.bin', size: 900 },
  { type: 'file', path: 'Decoder.mlmodelc/empty.bin', size: 0 },
];

type FakeResponse = { status: number; body: string };

function fakeFetch(overrides: Record<string, FakeResponse> = {}): typeof fetch {
  return jest.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const override = overrides[url];
    const tree = TREE[url];
    const response: FakeResponse = override
      ? override
      : tree
        ? { status: 200, body: JSON.stringify(tree) }
        : { status: 404, body: 'not found' };
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      text: async () => response.body,
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

const mockCreateDownloadResumable = FileSystem.createDownloadResumable as jest.MockedFunction<
  typeof FileSystem.createDownloadResumable
>;
const mockGetInfoAsync = FileSystem.getInfoAsync as jest.MockedFunction<
  typeof FileSystem.getInfoAsync
>;
const mockDeleteAsync = FileSystem.deleteAsync as jest.MockedFunction<
  typeof FileSystem.deleteAsync
>;
const mockMoveAsync = FileSystem.moveAsync as jest.MockedFunction<typeof FileSystem.moveAsync>;
const mockReadAsStringAsync = FileSystem.readAsStringAsync as jest.MockedFunction<
  typeof FileSystem.readAsStringAsync
>;
const mockReadDirectoryAsync = FileSystem.readDirectoryAsync as jest.MockedFunction<
  typeof FileSystem.readDirectoryAsync
>;
const mockWriteAsStringAsync = FileSystem.writeAsStringAsync as jest.MockedFunction<
  typeof FileSystem.writeAsStringAsync
>;
const mockParakeetASR = ParakeetASR as jest.Mocked<typeof ParakeetASR>;

/** Bytes "on disk" per destination uri, shared by the fake downloads and the getInfoAsync mock. */
const written = new Map<string, number>();
/** Contents of the staging revision marker; null when staging has no marker. */
let markerContent: string | null = null;

/** What getInfoAsync reports for a destination; `size` is overridable to fake a truncated file. */
function fakeFileInfo(
  uri: string,
  size: number | undefined = written.get(uri),
): FileSystem.FileInfo {
  if (uri === MARKER) {
    return (
      markerContent === null
        ? { exists: false, uri, isDirectory: false }
        : { exists: true, uri, size: markerContent.length, isDirectory: false }
    ) as never;
  }
  return written.has(uri)
    ? ({ exists: true, uri, size, isDirectory: false } as never)
    : ({ exists: false, uri, isDirectory: false } as never);
}

function remotePathOf(destination: string): string {
  return destination.slice(`${STAGING}/`.length);
}

/** Resolvers for every pauseAsync the fake is currently holding open (one per watchdog kick). */
type HeldPauses = Array<() => void>;

function releaseHeldPauses(held: HeldPauses): void {
  held.splice(0).forEach((release): void => release());
}

interface FakeResumableOptions {
  /** HTTP status a completed transfer reports, overall or per destination. */
  status?: number | ((destination: string) => number);
  /**
   * Destinations whose transfer never completes on its own (resolved only by pauseAsync).
   * `attempt` counts resumables created for that destination, starting at 1.
   */
  hang?: (destination: string, attempt: number) => boolean;
  /** When true, resumeAsync also hangs (used to exhaust the stall watchdog). */
  hangOnResume?: boolean;
  /**
   * The first N resumes each report fresh bytes and then hang again — a flaky link that recovers
   * after every kick. Later resumes complete normally.
   */
  progressThenHangOnResume?: number;
  /** HTTP status a completed *resume* reports (defaults to `status`). */
  resumeStatus?: number;
  /** When set, downloadAsync rejects with this error (the native transport failure). */
  rejectDownload?: Error;
  /** When true, pauseAsync rejects on every call instead of resolving the pending hang. */
  rejectPause?: boolean;
  /** When true, cancelAsync never settles the pending transfer (a native cancel that never completes). */
  cancelNeverSettles?: boolean;
  /**
   * Reject the pending transfer with this error on cancel instead of settling it. A real cancel
   * can do that: the native task fails its final move because staging is already gone.
   */
  rejectOnCancel?: Error;
  /**
   * Models the real native pause: it resolves the pending download immediately, but its own promise
   * (where the resume data lands) only settles when the test releases it.
   */
  deferPause?: HeldPauses;
  /**
   * Settle the pending transfer with `null` instead of `undefined` on pause/cancel. That is what a
   * device actually delivers: the legacy delegate resolves NSNull, which crosses the bridge as null
   * even though the typings promise undefined.
   */
  nativeNullSettle?: boolean;
}

const pauseMocks: jest.Mock[] = [];
const resumeMocks: jest.Mock[] = [];
const downloadMocks: jest.Mock[] = [];
const cancelMocks: jest.Mock[] = [];

function installResumableFactory(options: FakeResumableOptions = {}): void {
  const attempts = new Map<string, number>();
  mockCreateDownloadResumable.mockImplementation((_url, destination, _opts, callback) => {
    const attempt = (attempts.get(destination) ?? 0) + 1;
    attempts.set(destination, attempt);
    const expected = REMOTE_SIZES[remotePathOf(destination)] ?? 0;
    let pending: ((value: undefined | null) => void) | null = null;
    let failPending: ((error: Error) => void) | null = null;
    let cancelled = false;
    let resumes = 0;
    let reported = 0;
    const settled = options.nativeNullSettle ? null : undefined;
    const statusOf = (): number =>
      typeof options.status === 'function' ? options.status(destination) : (options.status ?? 200);
    const complete = (status = statusOf()): { status: number; uri: string } => {
      callback?.({ totalBytesWritten: expected / 2, totalBytesExpectedToWrite: expected });
      callback?.({ totalBytesWritten: expected, totalBytesExpectedToWrite: expected });
      written.set(destination, expected);
      return { status, uri: destination };
    };
    const hang = (): Promise<undefined | null> =>
      new Promise<undefined | null>((resolve, reject) => {
        pending = resolve;
        failPending = reject;
      });
    const downloadAsync = jest.fn(async () => {
      if (options.rejectDownload) throw options.rejectDownload;
      return options.hang?.(destination, attempt) ? hang() : complete();
    });
    // Like the real DownloadResumable: after cancelAsync a resume settles immediately without
    // touching native.
    const resumeAsync = jest.fn(async () => {
      if (cancelled) return settled;
      resumes += 1;
      if (options.hangOnResume) return hang();
      if (
        options.progressThenHangOnResume !== undefined &&
        resumes <= options.progressThenHangOnResume
      ) {
        reported += 1;
        callback?.({ totalBytesWritten: reported, totalBytesExpectedToWrite: expected });
        return hang();
      }
      return complete(options.resumeStatus ?? statusOf());
    });
    const pauseAsync = jest.fn(async () => {
      if (options.rejectPause) {
        throw new Error('native pause failed');
      }
      pending?.(settled);
      pending = null;
      const deferred = options.deferPause;
      if (deferred) {
        await new Promise<void>((resolve) => {
          deferred.push(resolve);
        });
      }
    });
    // Models the native task.cancel(): the pending transfer settles with no result and its
    // partially written temp data is discarded instead of being kept as resume data.
    const cancelAsync = jest.fn(async () => {
      cancelled = true;
      if (options.cancelNeverSettles) return;
      if (options.rejectOnCancel) {
        failPending?.(options.rejectOnCancel);
      } else {
        pending?.(settled);
      }
      pending = null;
      failPending = null;
    });
    pauseMocks.push(pauseAsync);
    resumeMocks.push(resumeAsync);
    downloadMocks.push(downloadAsync);
    cancelMocks.push(cancelAsync);
    return { downloadAsync, pauseAsync, resumeAsync, cancelAsync } as unknown as ReturnType<
      typeof FileSystem.createDownloadResumable
    >;
  });
}

async function flush(times = 30): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await Promise.resolve();
  }
}

function resumablesFor(destination: string): number {
  return mockCreateDownloadResumable.mock.calls.filter((call) => call[1] === destination).length;
}

/** Drives the downloader's AppState subscription (same helper as the screen suites). */
let appStateListeners: ((state: string) => void)[] = [];
let appStateRemove: jest.Mock;

describe('parakeetModelDownloader', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    written.clear();
    // Staging, when it holds anything, was fetched from the pinned revision unless a test says so.
    markerContent = REVISION;
    pauseMocks.length = 0;
    resumeMocks.length = 0;
    downloadMocks.length = 0;
    cancelMocks.length = 0;
    appStateListeners = [];
    appStateRemove = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _event: string,
      handler: (state: string) => void,
    ) => {
      appStateListeners.push(handler);
      return { remove: appStateRemove };
    }) as never);
    mockGetInfoAsync.mockImplementation(async (uri: string) => fakeFileInfo(uri));
    mockReadAsStringAsync.mockImplementation(async () => markerContent ?? '');
    mockWriteAsStringAsync.mockImplementation(async (uri: string, contents: string) => {
      if (uri === MARKER) {
        markerContent = contents;
      } else {
        written.set(uri, 0);
      }
    });
    mockDeleteAsync.mockImplementation(async (uri: string) => {
      if (uri === STAGING) {
        markerContent = null;
        [...written.keys()]
          .filter((key) => key.startsWith(`${STAGING}/`))
          .forEach((key) => written.delete(key));
      } else {
        written.delete(uri);
      }
    });
  });

  it('lists bundle files recursively and root files by exact name', async () => {
    const files = await listParakeetRemoteFiles(
      REPO,
      REVISION,
      ['Decoder.mlmodelc', 'parakeet_vocab.json'],
      fakeFetch(),
    );
    expect(files).toEqual([
      { path: 'Decoder.mlmodelc/coremldata.bin', size: 100 },
      { path: 'Decoder.mlmodelc/weights/weight.bin', size: 900 },
      { path: 'parakeet_vocab.json', size: 50 },
    ]);
  });

  it('rejects a listing whose file entry has no size', async () => {
    installResumableFactory();
    const httpClient = fakeFetch({
      [`${TREE_BASE}/Decoder.mlmodelc?recursive=true`]: {
        status: 200,
        body: JSON.stringify([{ type: 'file', path: 'Decoder.mlmodelc/coremldata.bin' }]),
      },
    });

    await expect(
      listParakeetRemoteFiles(REPO, REVISION, ['Decoder.mlmodelc'], httpClient),
    ).rejects.toThrow(/Unexpected response while listing/);

    // A sizeless entry has to stop the download before any bytes move: there would be nothing to
    // verify the finished file against, so partial weights could be installed as complete.
    await expect(downloadParakeetModel('v2', { httpClient })).rejects.toThrow(
      /Unexpected response while listing/,
    );
    expect(mockCreateDownloadResumable).not.toHaveBeenCalled();
  });

  it('rejects a model listing without a commit sha', async () => {
    installResumableFactory();
    const httpClient = fakeFetch({ [MODEL_API]: { status: 200, body: JSON.stringify({}) } });

    await expect(downloadParakeetModel('v2', { httpClient })).rejects.toThrow(
      /Unexpected response while listing/,
    );
    expect(mockCreateDownloadResumable).not.toHaveBeenCalled();
  });

  it('downloads every file into staging with byte-weighted progress, then installs atomically', async () => {
    installResumableFactory();
    const onProgress = jest.fn();

    await downloadParakeetModel('v2', { onProgress, httpClient: fakeFetch() });

    const destinations = mockCreateDownloadResumable.mock.calls.map((call) => call[1]);
    expect(destinations).toEqual([
      `${STAGING}/Decoder.mlmodelc/coremldata.bin`,
      WEIGHT,
      `${STAGING}/parakeet_vocab.json`,
    ]);
    // Transfers are pinned to the listed revision, never to the moving `main`.
    expect(mockCreateDownloadResumable.mock.calls[1][0]).toBe(
      `https://huggingface.co/${REPO}/resolve/${REVISION}/Decoder.mlmodelc/weights/weight.bin`,
    );

    const values = onProgress.mock.calls.map((call) => call[0] as number);
    expect(values).toContain(50 / 1050);
    expect(values).toContain(100 / 1050);
    expect(values[values.length - 1]).toBe(1);
    expect(values).toEqual([...values].sort((a, b) => a - b));

    // Install replaces whatever was there, and only after the last transfer finished.
    const lastTransfer = Math.max(...downloadMocks.map((mock) => mock.mock.invocationCallOrder[0]));
    const installDelete = mockDeleteAsync.mock.calls.findIndex((call) => call[0] === INSTALL);
    expect(installDelete).toBeGreaterThanOrEqual(0);
    const deleteOrder = mockDeleteAsync.mock.invocationCallOrder[installDelete];
    const [moveOrder] = mockMoveAsync.mock.invocationCallOrder;
    expect(mockMoveAsync).toHaveBeenCalledWith({ from: STAGING, to: INSTALL });
    expect(lastTransfer).toBeLessThan(deleteOrder);
    expect(deleteOrder).toBeLessThan(moveOrder);
  });

  it('skips files already complete in staging so a relaunched download resumes', async () => {
    installResumableFactory();
    written.set(WEIGHT, 900);
    const onProgress = jest.fn();

    await downloadParakeetModel('v2', { onProgress, httpClient: fakeFetch() });

    const destinations = mockCreateDownloadResumable.mock.calls.map((call) => call[1]);
    expect(destinations).toEqual([
      `${STAGING}/Decoder.mlmodelc/coremldata.bin`,
      `${STAGING}/parakeet_vocab.json`,
    ]);
    const values = onProgress.mock.calls.map((call) => call[0] as number);
    expect(values).toContain(1000 / 1050);
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('records the pinned revision in staging before any file is transferred', async () => {
    installResumableFactory();
    markerContent = null;

    await downloadParakeetModel('v2', { httpClient: fakeFetch() });

    const marker = mockWriteAsStringAsync.mock.calls.findIndex((call) => call[0] === MARKER);
    expect(mockWriteAsStringAsync.mock.calls[marker]).toEqual([MARKER, REVISION]);
    expect(mockWriteAsStringAsync.mock.invocationCallOrder[marker]).toBeLessThan(
      mockCreateDownloadResumable.mock.invocationCallOrder[0],
    );
  });

  it('clears staged files from another revision instead of reusing them', async () => {
    installResumableFactory();
    // Same size, different commit: size equality is not identity, so the old encoder must go.
    markerContent = 'a-previous-commit';
    written.set(WEIGHT, 900);

    await downloadParakeetModel('v2', { httpClient: fakeFetch() });

    const clear = mockDeleteAsync.mock.calls.findIndex((call) => call[0] === STAGING);
    expect(clear).toBeGreaterThanOrEqual(0);
    expect(mockDeleteAsync.mock.invocationCallOrder[clear]).toBeLessThan(
      mockCreateDownloadResumable.mock.invocationCallOrder[0],
    );
    expect(resumablesFor(WEIGHT)).toBe(1);
    expect(markerContent).toBe(REVISION);
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('rejects a non-2xx transfer, deletes the file and never installs', async () => {
    installResumableFactory({ status: 404 });

    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      /HTTP 404/,
    );
    expect(mockDeleteAsync).toHaveBeenCalledWith(`${STAGING}/Decoder.mlmodelc/coremldata.bin`, {
      idempotent: true,
    });
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('keeps earlier completed files staged when a later file fails', async () => {
    installResumableFactory({
      status: (destination) => (destination === WEIGHT ? 500 : 200),
    });

    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      /HTTP 500/,
    );
    expect(mockDeleteAsync).not.toHaveBeenCalledWith(STAGING, expect.anything());
    expect(written.get(`${STAGING}/Decoder.mlmodelc/coremldata.bin`)).toBe(100);
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('maps a rate-limited file download to the rate-limit message', async () => {
    installResumableFactory({ status: 429 });

    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      /rate-limiting/,
    );
    expect(mockDeleteAsync).toHaveBeenCalledWith(`${STAGING}/Decoder.mlmodelc/coremldata.bin`, {
      idempotent: true,
    });
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('reports a transport failure in plain language instead of the native error text', async () => {
    installResumableFactory({
      rejectDownload: new Error(
        'Unable to download file: Error Domain=NSURLErrorDomain Code=-1009 "The Internet connection appears to be offline."',
      ),
    });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await expect(download).rejects.toThrow(/connection/);
    await expect(download).rejects.not.toThrow(/NSURLErrorDomain/);
    expect(mockMoveAsync).not.toHaveBeenCalled();
    // The native description is still logged for developers.
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('rejects a file whose size on disk does not match the listing', async () => {
    installResumableFactory();
    mockGetInfoAsync.mockImplementation(async (uri: string) => fakeFileInfo(uri, 1));

    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      /incomplete/,
    );
    // The truncated body must not survive to be "reused" by the next attempt.
    expect(mockDeleteAsync).toHaveBeenCalledWith(`${STAGING}/Decoder.mlmodelc/coremldata.bin`, {
      idempotent: true,
    });
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('surfaces a rate-limited listing without downloading anything', async () => {
    installResumableFactory();
    const httpClient = fakeFetch({
      [`${TREE_BASE}/Decoder.mlmodelc?recursive=true`]: { status: 429, body: '' },
    });

    await expect(downloadParakeetModel('v2', { httpClient })).rejects.toThrow(/rate-limiting/);
    expect(mockCreateDownloadResumable).not.toHaveBeenCalled();
  });

  it('refuses a second run for a version that is still transferring', async () => {
    installResumableFactory({ hang: (destination) => destination === WEIGHT });

    const first = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    first.catch(() => undefined);
    await flush();
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);

    // A second finisher would delete the first run's install and move an incomplete tree over it.
    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      /already/i,
    );
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);

    // The refused run must not have displaced the live one: its cancel still reaches the transfer.
    await cancelParakeetDownload('v2');
    expect(cancelMocks[1]).toHaveBeenCalledTimes(1);
    await expect(first).rejects.toThrow(/cancelled/i);
  });

  it('cancel aborts the in-flight transfer, removes staging and rejects the download', async () => {
    installResumableFactory({ hang: (destination) => destination === WEIGHT });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);

    await cancelParakeetDownload('v2');

    // cancelAsync, not pauseAsync: a pause keeps up to 445 MB of resume data in tmp that nothing
    // will ever resume, and it only goes away when iOS purges tmp under storage pressure.
    expect(cancelMocks[1]).toHaveBeenCalledTimes(1);
    expect(pauseMocks[1]).not.toHaveBeenCalled();
    expect(mockDeleteAsync).toHaveBeenCalledWith(STAGING, { idempotent: true });
    await expect(download).rejects.toThrow(/cancelled/i);
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('cancel landing while the next file is starting stops it before any bytes move', async () => {
    installResumableFactory();
    const secondInfoRelease: { current: (() => void) | null } = { current: null };
    mockGetInfoAsync.mockImplementation(async (uri: string) => {
      if (uri === WEIGHT) {
        await new Promise<void>((resolve) => {
          secondInfoRelease.current = resolve;
        });
      }
      return fakeFileInfo(uri);
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();
    // First file finished and cleared itself off the run token; the second is stuck on the
    // getInfoAsync check that runs before its resumable is even created.
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(1);

    await cancelParakeetDownload('v2');
    expect(mockDeleteAsync).toHaveBeenCalledWith(STAGING, { idempotent: true });

    secondInfoRelease.current?.();
    await flush();

    await expect(download).rejects.toThrow(/cancelled/i);
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);
    expect(downloadMocks[1]).not.toHaveBeenCalled();
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('kicks a stalled transfer with pause/resume after the stall window', async () => {
    jest.useFakeTimers();
    installResumableFactory({ hang: (destination) => destination === WEIGHT });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
    await flush();

    expect(pauseMocks[1]).toHaveBeenCalledTimes(1);
    expect(resumeMocks[1]).toHaveBeenCalledTimes(1);
    await download;
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('resumes after a stall kick even though the native pause settles with null', async () => {
    jest.useFakeTimers();
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      nativeNullSettle: true,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();

    await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
    await flush();

    // A strict `=== undefined` loop would fall through to `result.status` on null and fail the
    // whole download on the first kick — the exact stall the watchdog exists to recover from.
    expect(resumeMocks[1]).toHaveBeenCalledTimes(1);
    await download;
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('keeps a transfer alive as long as each kick brings new bytes', async () => {
    jest.useFakeTimers();
    // A flaky link that recovers after every kick: more gaps than the kick budget, each followed
    // by real progress. Only consecutive dead kicks may count towards giving up.
    const recoveries = MAX_STALL_KICKS + 1;
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      progressThenHangOnResume: recoveries,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();

    for (let gap = 0; gap <= recoveries; gap += 1) {
      await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
      await flush();
    }

    expect(resumeMocks[1]).toHaveBeenCalledTimes(recoveries + 1);
    expect(cancelMocks[1]).not.toHaveBeenCalled();
    await download;
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('treats returning to the foreground as fresh progress so a suspended interval is not a stall', async () => {
    jest.useFakeTimers();
    installResumableFactory({ hang: (destination) => destination === WEIGHT });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    download.catch(() => undefined);
    await flush();

    // Timers do not run while the phone is locked; the background session does. The first tick
    // after unlocking sees a stale timestamp even though the transfer is healthy.
    await jest.advanceTimersByTimeAsync(STALL_WINDOW_MS - 10_000);
    appStateListeners.forEach((notify) => notify('background'));
    appStateListeners.forEach((notify) => notify('active'));
    await jest.advanceTimersByTimeAsync(20_000);
    await flush();

    expect(pauseMocks[1]).not.toHaveBeenCalled();

    await cancelParakeetDownload('v2');
    await expect(download).rejects.toThrow(/cancelled/i);
    // Every file's subscription is released with its transfer (the first file's already was).
    expect(appStateRemove).toHaveBeenCalledTimes(appStateListeners.length);
  });

  it('gives up with a stall error once the kicks are exhausted', async () => {
    jest.useFakeTimers();
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      hangOnResume: true,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    // Claim the rejection now so advancing the fake timers never trips an unhandled rejection.
    download.catch(() => undefined);
    await flush();

    for (let kick = 0; kick <= MAX_STALL_KICKS; kick += 1) {
      await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
      await flush();
    }

    await expect(download).rejects.toThrow(/stalled/);
    // Giving up cancels outright. Pausing first would park the partial body in tmp as resume data
    // that nothing ever resumes.
    expect(pauseMocks[1]).toHaveBeenCalledTimes(MAX_STALL_KICKS);
    expect(cancelMocks[1]).toHaveBeenCalledTimes(1);
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('gives up through the stall promise when the native cancel never settles the transfer', async () => {
    jest.useFakeTimers();
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      hangOnResume: true,
      cancelNeverSettles: true,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    download.catch(() => undefined);
    await flush();

    for (let kick = 0; kick <= MAX_STALL_KICKS; kick += 1) {
      await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
      await flush();
    }

    await expect(download).rejects.toThrow(/stalled/);
    expect(cancelMocks[1]).toHaveBeenCalledTimes(1);
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('gives up with a stall error even when pauseAsync itself keeps rejecting', async () => {
    jest.useFakeTimers();
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      rejectPause: true,
    });
    // Every rejected kick logs a __DEV__ warning; silence it so the suite output stays readable,
    // while still asserting the warning actually fires.
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    // Claim the rejection now so advancing the fake timers never trips an unhandled rejection.
    download.catch(() => undefined);
    await flush();

    for (let kick = 0; kick <= MAX_STALL_KICKS; kick += 1) {
      await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
      await flush();
    }

    await expect(download).rejects.toThrow(/stalled/);
    expect(pauseMocks[1]).toHaveBeenCalledTimes(MAX_STALL_KICKS);
    expect(cancelMocks[1]).toHaveBeenCalledTimes(1);
    expect(mockMoveAsync).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('retries a file once from a fresh URL when a resumed transfer answers non-2xx', async () => {
    jest.useFakeTimers();
    // The CDN link a resume replays is signed for an hour; past that it answers 403. The file is
    // not gone — a fresh resolve gets a fresh link.
    installResumableFactory({
      hang: (destination, attempt) => destination === WEIGHT && attempt === 1,
      resumeStatus: 403,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();
    await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
    await flush();

    await download;
    expect(resumablesFor(WEIGHT)).toBe(2);
    expect(mockCreateDownloadResumable.mock.calls[2][0]).toBe(
      `https://huggingface.co/${REPO}/resolve/${REVISION}/Decoder.mlmodelc/weights/weight.bin`,
    );
    // The 403 body that landed at the destination is not left behind for the retry to "verify".
    expect(mockDeleteAsync).toHaveBeenCalledWith(WEIGHT, { idempotent: true });
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('surfaces the status when the fresh retry fails as well', async () => {
    jest.useFakeTimers();
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      resumeStatus: 403,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    download.catch(() => undefined);
    await flush();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
      await flush();
    }

    await expect(download).rejects.toThrow(/HTTP 403/);
    expect(resumablesFor(WEIGHT)).toBe(2);
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('waits for the pause to store its resume data before resuming a stalled transfer', async () => {
    jest.useFakeTimers();
    const held: HeldPauses = [];
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      deferPause: held,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
    await flush();

    // The pause has already resolved the pending downloadAsync, but its own promise — where the
    // native side stores the resume data — has not settled. Resuming now would drop the Range
    // header and restart the 445 MB file from byte 0.
    expect(pauseMocks[1]).toHaveBeenCalledTimes(1);
    expect(resumeMocks[1]).not.toHaveBeenCalled();

    releaseHeldPauses(held);
    await flush();

    expect(resumeMocks[1]).toHaveBeenCalledTimes(1);
    await download;
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('does not resume a transfer cancelled while the stall pause was still in flight', async () => {
    jest.useFakeTimers();
    const held: HeldPauses = [];
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      deferPause: held,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    // Claim the rejection now so advancing the fake timers never trips an unhandled rejection.
    download.catch(() => undefined);
    await flush();
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);

    // A stall kick: pauseAsync has already resolved the pending downloadAsync, so the loop is
    // sitting on `await pausing` while the pause itself is still unsettled.
    await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
    await flush();
    expect(pauseMocks[1]).toHaveBeenCalledTimes(1);
    expect(resumeMocks[1]).not.toHaveBeenCalled();

    // The user cancels inside exactly that window, while the watchdog's pause is still held open.
    const cancel = cancelParakeetDownload('v2');
    await flush();
    releaseHeldPauses(held);
    await cancel;
    await flush();
    expect(cancelMocks[1]).toHaveBeenCalledTimes(1);

    // After cancelAsync a resume would settle without a result at once, spinning the loop with no
    // tick in between; the cancel check has to break it before the resume is even attempted.
    expect(resumeMocks[1]).not.toHaveBeenCalled();
    await expect(download).rejects.toThrow(/cancelled/i);
    expect(mockDeleteAsync).toHaveBeenCalledWith(STAGING, { idempotent: true });
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('reports a cancellation, not a connection failure, when cancel fails the native task', async () => {
    // Cancel deletes staging, so the native task can fail its final move instead of settling with
    // no result. The user asked for this; it must not surface as "check your connection".
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      rejectOnCancel: new Error('ERR_FILESYSTEM_CANNOT_SAVE: Unable to save file'),
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    download.catch(() => undefined);
    await flush();

    await cancelParakeetDownload('v2');

    await expect(download).rejects.toThrow(/cancelled/i);
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('gives up when the stall pause itself never settles', async () => {
    jest.useFakeTimers();
    // Never released: the native pause promise hangs. The loop must not wait on it forever — that
    // is the one state where a stalled transfer could never fail and never finish.
    const held: HeldPauses = [];
    installResumableFactory({
      hang: (destination) => destination === WEIGHT,
      deferPause: held,
    });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    download.catch(() => undefined);
    await flush();

    for (let kick = 0; kick <= MAX_STALL_KICKS; kick += 1) {
      await jest.advanceTimersByTimeAsync(ONE_KICK_MS);
      await flush();
    }

    await expect(download).rejects.toThrow(/stalled/);
    expect(resumeMocks[1]).not.toHaveBeenCalled();
    expect(mockMoveAsync).not.toHaveBeenCalled();
  });

  it('creates a zero-byte file locally instead of transferring it', async () => {
    // HuggingFace answers 500 for zero-byte files; FluidAudio creates them locally too.
    installResumableFactory();
    const httpClient = fakeFetch({
      [`${TREE_BASE}/Decoder.mlmodelc?recursive=true`]: {
        status: 200,
        body: JSON.stringify(EMPTY_FILE_TREE),
      },
    });

    await downloadParakeetModel('v2', { httpClient });

    expect(mockWriteAsStringAsync).toHaveBeenCalledWith(EMPTY_FILE, '');
    const destinations = mockCreateDownloadResumable.mock.calls.map((call) => call[1]);
    expect(destinations).not.toContain(EMPTY_FILE);
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('skips a zero-byte file a previous attempt already created', async () => {
    installResumableFactory();
    written.set(EMPTY_FILE, 0);
    const httpClient = fakeFetch({
      [`${TREE_BASE}/Decoder.mlmodelc?recursive=true`]: {
        status: 200,
        body: JSON.stringify(EMPTY_FILE_TREE),
      },
    });

    await downloadParakeetModel('v2', { httpClient });

    expect(mockWriteAsStringAsync).not.toHaveBeenCalledWith(EMPTY_FILE, '');
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('treats an HTML body answered with 200 as rate limiting', async () => {
    // HuggingFace serves an HTML error page with a 200 while it is overloaded.
    installResumableFactory();
    const httpClient = fakeFetch({
      [`${TREE_BASE}/Decoder.mlmodelc?recursive=true`]: {
        status: 200,
        body: '<!DOCTYPE html><html><body>error</body></html>',
      },
    });

    await expect(downloadParakeetModel('v2', { httpClient })).rejects.toThrow(/rate-limiting/);
    expect(mockCreateDownloadResumable).not.toHaveBeenCalled();
  });

  it('clears staging for a version with nothing in flight, for the Settings action', async () => {
    // "Clear partial download" cancels a key that is not downloading; it must reclaim the staged
    // files without touching any transfer.
    installResumableFactory();

    await cancelParakeetDownload('v2');

    expect(mockDeleteAsync).toHaveBeenCalledWith(STAGING, { idempotent: true });
    expect(mockCreateDownloadResumable).not.toHaveBeenCalled();
  });

  it('a run cancelled during listing never installs over the run that replaced it', async () => {
    installResumableFactory();
    const listingRelease: { current: (() => void) | null } = { current: null };
    const passthrough = fakeFetch();
    let blockNextCall = true;
    const blockedFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (blockNextCall) {
        blockNextCall = false;
        await new Promise<void>((resolve) => {
          listingRelease.current = resolve;
        });
      }
      return passthrough(input, init);
    }) as unknown as typeof fetch;

    const first = downloadParakeetModel('v2', { httpClient: blockedFetch });
    await flush();
    // Still listing: no resumable exists yet, so cancel can only rely on the run token.
    expect(mockCreateDownloadResumable).not.toHaveBeenCalled();

    await cancelParakeetDownload('v2');

    const second = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await second;
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(3);

    // The stale run wakes up only now. With a per-version cancel flag the restart above would have
    // cleared it, letting this run finish and rename its staging over the freshly installed model.
    listingRelease.current?.();
    await expect(first).rejects.toThrow(/cancelled/i);
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(3);
  });
});

describe('stagedParakeetBytes', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockParakeetASR.isAvailable.mockReturnValue(true);
    mockReadDirectoryAsync.mockResolvedValue([]);
  });

  it('reports what an interrupted attempt left in staging, without the revision marker', async () => {
    mockReadDirectoryAsync.mockImplementation(async (dir: string) => {
      if (dir === STAGING) return ['.revision', 'Decoder.mlmodelc'];
      if (dir === `${STAGING}/Decoder.mlmodelc`) return ['weights'];
      if (dir === `${STAGING}/Decoder.mlmodelc/weights`) return ['weight.bin'];
      return [];
    });
    mockGetInfoAsync.mockImplementation(async (uri: string) => {
      if (
        uri === STAGING ||
        uri === `${STAGING}/Decoder.mlmodelc` ||
        uri === `${STAGING}/Decoder.mlmodelc/weights`
      ) {
        return { exists: true, uri, size: 0, isDirectory: true, modificationTime: 0 };
      }
      if (uri === MARKER) {
        return { exists: true, uri, size: 40, isDirectory: false, modificationTime: 0 };
      }
      if (uri === WEIGHT) {
        return { exists: true, uri, size: 445, isDirectory: false, modificationTime: 0 };
      }
      return { exists: false, uri, isDirectory: false };
    });

    await expect(stagedParakeetBytes('v2')).resolves.toBe(445);
    expect(mockGetInfoAsync).toHaveBeenCalledWith(STAGING);
  });

  it('ignores sparse ftruncate .partial st_size and counts committed checkpoint bytes instead', async () => {
    const partialUri = `${WEIGHT}.partial`;
    const checkpointUri = `${WEIGHT}.partial.parts`;
    const checkpointJson = JSON.stringify({
      url: 'https://huggingface.co/test/weight.bin',
      totalBytes: 500_000_000,
      parts: [
        { start: 0, end: 249_999_999, cursor: 100_000_000 },
        { start: 250_000_000, end: 499_999_999, cursor: 275_000_000 },
      ],
    });

    mockReadDirectoryAsync.mockImplementation(async (dir: string) => {
      if (dir === STAGING) return ['.revision', 'Decoder.mlmodelc', 'parakeet_vocab.json'];
      if (dir === `${STAGING}/Decoder.mlmodelc`) return ['weights'];
      if (dir === `${STAGING}/Decoder.mlmodelc/weights`) {
        return ['weight.bin.partial', 'weight.bin.partial.parts'];
      }
      return [];
    });
    mockGetInfoAsync.mockImplementation(async (uri: string) => {
      if (
        uri === STAGING ||
        uri === `${STAGING}/Decoder.mlmodelc` ||
        uri === `${STAGING}/Decoder.mlmodelc/weights`
      ) {
        return { exists: true, uri, size: 0, isDirectory: true, modificationTime: 0 };
      }
      if (uri === `${STAGING}/parakeet_vocab.json`) {
        return { exists: true, uri, size: 50, isDirectory: false, modificationTime: 0 };
      }
      if (uri === partialUri) {
        // Sparse ftruncate pre-allocated full 500 MB st_size on disk!
        return { exists: true, uri, size: 500_000_000, isDirectory: false, modificationTime: 0 };
      }
      if (uri === checkpointUri) {
        return {
          exists: true,
          uri,
          size: checkpointJson.length,
          isDirectory: false,
          modificationTime: 0,
        };
      }
      return { exists: false, uri, isDirectory: false };
    });
    mockReadAsStringAsync.mockImplementation(async (uri: string) => {
      if (uri === checkpointUri) return checkpointJson;
      return '';
    });

    // 50 (vocab) + 100_000_000 (part 0) + 25_000_000 (part 1) — NOT 500_000_050!
    await expect(stagedParakeetBytes('v2')).resolves.toBe(125_000_050);
  });

  it('reports 0 when staging holds nothing but the revision marker', async () => {
    // A run interrupted right after pinning the revision left no transfer progress to reuse, so
    // Settings must not offer to "clear" 40 bytes.
    mockReadDirectoryAsync.mockResolvedValue(['.revision']);
    mockGetInfoAsync.mockImplementation(
      async (uri: string) =>
        ({
          exists: uri === STAGING || uri === MARKER,
          uri,
          size: 40,
          isDirectory: uri === STAGING,
          modificationTime: 0,
        }) as never,
    );

    await expect(stagedParakeetBytes('v2')).resolves.toBe(0);
  });

  it('reports 0 when nothing is staged', async () => {
    mockGetInfoAsync.mockResolvedValue({ exists: false, uri: STAGING, isDirectory: false });

    await expect(stagedParakeetBytes('v2')).resolves.toBe(0);
  });

  it('reports 0 without the native module instead of failing on modelSpec', async () => {
    mockParakeetASR.isAvailable.mockReturnValue(false);

    await expect(stagedParakeetBytes('v2')).resolves.toBe(0);
    expect(mockParakeetASR.modelSpec).not.toHaveBeenCalled();
  });
});

describe('readStagedPartialBytes', () => {
  const TARGET = 'file:///AppSupport/CleanupModels/model.gguf';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns the complete file size when the target file exists', async () => {
    mockGetInfoAsync.mockResolvedValueOnce({
      exists: true,
      uri: TARGET,
      size: 123_456,
      isDirectory: false,
      modificationTime: 0,
    });

    await expect(readStagedPartialBytes(TARGET)).resolves.toBe(123_456);
  });

  it('sums valid checkpoint cursors and ignores sparse .partial file size', async () => {
    const cp = JSON.stringify({
      totalBytes: 1_000_000,
      parts: [
        { start: 0, end: 499_999, cursor: 500_000 },
        { start: 500_000, end: 999_999, cursor: 620_000 },
      ],
    });
    mockGetInfoAsync.mockImplementation(async (uri: string) => {
      if (uri === `${TARGET}.partial`) {
        return { exists: true, uri, size: 1_000_000, isDirectory: false, modificationTime: 0 };
      }
      if (uri === `${TARGET}.partial.parts`) {
        return { exists: true, uri, size: cp.length, isDirectory: false, modificationTime: 0 };
      }
      return { exists: false, uri, isDirectory: false };
    });
    mockReadAsStringAsync.mockResolvedValueOnce(cp);

    await expect(readStagedPartialBytes(TARGET)).resolves.toBe(620_000);
  });

  it('returns 0 when .partial.parts has overlapping or invalid ranges', async () => {
    const corrupt = JSON.stringify({
      totalBytes: 1000,
      parts: [
        { start: 0, end: 600, cursor: 500 },
        { start: 500, end: 999, cursor: 900 },
      ],
    });
    mockGetInfoAsync.mockImplementation(async (uri: string) => {
      if (uri === `${TARGET}.partial` || uri === `${TARGET}.partial.parts`) {
        return { exists: true, uri, size: 1000, isDirectory: false, modificationTime: 0 };
      }
      return { exists: false, uri, isDirectory: false };
    });
    mockReadAsStringAsync.mockResolvedValueOnce(corrupt);

    await expect(readStagedPartialBytes(TARGET)).resolves.toBe(0);
  });

  it('returns 0 when .partial exists without a .partial.parts checkpoint', async () => {
    mockGetInfoAsync.mockImplementation(async (uri: string) => {
      if (uri === `${TARGET}.partial`) {
        return { exists: true, uri, size: 500_000, isDirectory: false, modificationTime: 0 };
      }
      return { exists: false, uri, isDirectory: false };
    });

    await expect(readStagedPartialBytes(TARGET)).resolves.toBe(0);
  });
});

describe('native FastModelDownloader integration', () => {
  const originalPlatformOS = Platform.OS;
  const originalAppState = AppState.currentState;
  const mockDownloadFile = jest.fn();
  const mockCancelDownload = jest.fn(async () => undefined);

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    written.clear();
    markerContent = REVISION;
    appStateListeners = [];
    appStateRemove = jest.fn();
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    jest.spyOn(AppState, 'addEventListener').mockImplementation(((
      _event: string,
      handler: (state: string) => void,
    ) => {
      appStateListeners.push(handler);
      return { remove: appStateRemove };
    }) as never);

    mockParakeetASR.isAvailable.mockReturnValue(true);
    mockParakeetASR.modelSpec.mockResolvedValue({
      repo: REPO,
      directory: '/AppSupport/FluidAudio/Models/parakeet-tdt-0.6b-v2',
      stagingDirectory: '/AppSupport/FluidAudio/Models/parakeet-tdt-0.6b-v2.downloading',
      entries: ['Decoder.mlmodelc', 'parakeet_vocab.json'],
    });
    (ParakeetASR as Record<string, unknown>).downloadFile = mockDownloadFile;
    (ParakeetASR as Record<string, unknown>).cancelDownload = mockCancelDownload;

    mockGetInfoAsync.mockImplementation(async (uri: string) => fakeFileInfo(uri));
    mockReadAsStringAsync.mockImplementation(async () => markerContent ?? '');
    mockWriteAsStringAsync.mockImplementation(async (uri: string, contents: string) => {
      if (uri === MARKER) markerContent = contents;
    });
    mockDeleteAsync.mockImplementation(async (uri: string) => {
      if (uri === STAGING) {
        markerContent = null;
        written.clear();
      } else {
        written.delete(uri);
      }
    });
  });

  afterEach(() => {
    delete (ParakeetASR as Record<string, unknown>).downloadFile;
    delete (ParakeetASR as Record<string, unknown>).cancelDownload;
    Object.defineProperty(Platform, 'OS', { value: originalPlatformOS, configurable: true });
    Object.defineProperty(AppState, 'currentState', {
      value: originalAppState,
      configurable: true,
    });
  });

  it('uses native downloadFile and keeps progress monotonic across BACKGROUND_PAUSED retries', async () => {
    jest.useFakeTimers();
    let weightAttempts = 0;

    mockDownloadFile.mockImplementation(
      async (
        _id: string,
        _url: string,
        destination: string,
        expectedBytes: number,
        onProgress?: (written: number, total: number) => void,
      ) => {
        if (destination === WEIGHT) {
          weightAttempts += 1;
          if (weightAttempts === 1) {
            onProgress?.(600, expectedBytes);
            Object.defineProperty(AppState, 'currentState', {
              value: 'background',
              configurable: true,
            });
            throw Object.assign(new Error('Download paused in background.'), {
              code: 'BACKGROUND_PAUSED',
            });
          }
          // Simulate a lower initial byte report on retry — UI progress must never jump backwards.
          jest.advanceTimersByTime(200);
          onProgress?.(400, expectedBytes);
          jest.advanceTimersByTime(200);
          onProgress?.(900, expectedBytes);
        } else {
          jest.advanceTimersByTime(200);
          onProgress?.(expectedBytes, expectedBytes);
        }
        written.set(destination, expectedBytes);
      },
    );

    const progressValues: number[] = [];
    const download = downloadParakeetModel('v2', {
      httpClient: fakeFetch(),
      onProgress: (p) => progressValues.push(p),
    });
    await flush();

    // Suspended waiting for foreground: second attempt has not started yet.
    expect(weightAttempts).toBe(1);

    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    appStateListeners.forEach((fn) => fn('active'));
    await flush();

    await download;
    expect(weightAttempts).toBe(2);
    expect(progressValues).toEqual([...progressValues].sort((a, b) => a - b));
    expect(progressValues[progressValues.length - 1]).toBe(1);
    expect(mockMoveAsync).toHaveBeenCalledTimes(1);
  });

  it('does not immediately spin when BACKGROUND_PAUSED arrives before AppState leaves active', async () => {
    jest.useFakeTimers();
    let weightAttempts = 0;

    mockDownloadFile.mockImplementation(
      async (_id: string, _url: string, destination: string, expectedBytes: number) => {
        if (destination === WEIGHT) {
          weightAttempts += 1;
          if (weightAttempts === 1) {
            // AppState.currentState is STILL 'active' when BACKGROUND_PAUSED lands!
            throw Object.assign(new Error('Download paused in background.'), {
              code: 'BACKGROUND_PAUSED',
            });
          }
        }
        written.set(destination, expectedBytes);
      },
    );

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await flush();
    expect(weightAttempts).toBe(1);

    // Bridge delivers 'background' 50ms later; grace timer at 1000ms must NOT resume while backgrounded.
    await jest.advanceTimersByTimeAsync(50);
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });
    appStateListeners.forEach((fn) => fn('background'));
    await jest.advanceTimersByTimeAsync(2000);
    await flush();
    expect(weightAttempts).toBe(1);

    // Returning to foreground wakes waitForForegroundOrCancel and finishes.
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    appStateListeners.forEach((fn) => fn('active'));
    await flush();
    await download;
    expect(weightAttempts).toBe(2);
  });

  it('wakes immediately on cancel while paused in background with zero poll lag', async () => {
    jest.useFakeTimers();

    mockDownloadFile.mockImplementation(
      async (_id: string, _url: string, destination: string, expectedBytes: number) => {
        if (destination === WEIGHT) {
          Object.defineProperty(AppState, 'currentState', {
            value: 'background',
            configurable: true,
          });
          throw Object.assign(new Error('Download paused in background.'), {
            code: 'BACKGROUND_PAUSED',
          });
        }
        written.set(destination, expectedBytes);
      },
    );

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    download.catch(() => undefined);
    await flush();

    // Without advancing fake timers at all (0ms), cancel must immediately wake and reject!
    await cancelParakeetDownload('v2');
    await expect(download).rejects.toThrow(/cancelled/i);
  });

  it('maps native IO_ERROR to a storage error instead of a connection error', async () => {
    mockDownloadFile.mockRejectedValueOnce(
      Object.assign(new Error("Couldn't write downloaded model file: No space left on device"), {
        code: 'IO_ERROR',
      }),
    );

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await expect(download).rejects.toThrow(/No space left on device/);
    await expect(download).rejects.not.toThrow(/Check your connection/);
  });

  it('maps native IO_ERROR without message to the fallback storage error', async () => {
    mockDownloadFile.mockRejectedValueOnce({ code: 'IO_ERROR' });

    const download = downloadParakeetModel('v2', { httpClient: fakeFetch() });
    await expect(download).rejects.toThrow(/device storage/i);
    await expect(download).rejects.not.toThrow(/Check your connection/);
  });

  it('maps native RATE_LIMITED and STALLED error codes accurately', async () => {
    mockDownloadFile.mockRejectedValueOnce(
      Object.assign(new Error('rate limited'), { code: 'RATE_LIMITED' }),
    );
    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      /rate-limiting/,
    );

    mockDownloadFile.mockRejectedValueOnce(
      Object.assign(new Error('stalled'), { code: 'STALLED' }),
    );
    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      /stalled/,
    );
  });

  it('does not bypass progress throttling when totalBytesExpectedToWrite is -1', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(10_000);
    // Disable native path to exercise throttleProgress with Expo's unknown-size (-1) callbacks.
    delete (ParakeetASR as Record<string, unknown>).downloadFile;

    mockCreateDownloadResumable.mockImplementationOnce(
      (_url, destination, _opts, callback) =>
        ({
          downloadAsync: jest.fn(async () => {
            callback?.({ totalBytesWritten: 10, totalBytesExpectedToWrite: -1 });
            callback?.({ totalBytesWritten: 20, totalBytesExpectedToWrite: -1 });
            callback?.({ totalBytesWritten: 30, totalBytesExpectedToWrite: -1 });
            written.set(destination, 100);
            return { status: 200, uri: destination };
          }),
          pauseAsync: jest.fn(async () => undefined),
          resumeAsync: jest.fn(async () => ({ status: 200, uri: destination })),
          cancelAsync: jest.fn(async () => undefined),
        }) as unknown as ReturnType<typeof FileSystem.createDownloadResumable>,
    );
    mockCreateDownloadResumable.mockImplementation((_url, destination) => {
      const size = REMOTE_SIZES[remotePathOf(destination)] ?? 0;
      return {
        downloadAsync: jest.fn(async () => {
          written.set(destination, size);
          return { status: 200, uri: destination };
        }),
        pauseAsync: jest.fn(async () => undefined),
        resumeAsync: jest.fn(async () => ({ status: 200, uri: destination })),
        cancelAsync: jest.fn(async () => undefined),
      } as unknown as ReturnType<typeof FileSystem.createDownloadResumable>;
    });

    const onProgress = jest.fn();
    await downloadParakeetModel('v2', { httpClient: fakeFetch(), onProgress });

    // Only the first of the 3 same-ms callbacks for coremldata.bin (10/1050) should emit;
    // 20/1050 and 30/1050 must be throttled despite totalBytesExpectedToWrite === -1.
    const emitted = onProgress.mock.calls.map((c) => c[0] as number);
    expect(emitted).toContain(10 / 1050);
    expect(emitted).not.toContain(20 / 1050);
    expect(emitted).not.toContain(30 / 1050);
  });

  it('falls back to expo-file-system when isFastDownloaderAvailable() is false on older iOS binaries', async () => {
    const parakeetObj = ParakeetASR as Record<string, unknown>;
    parakeetObj.isFastDownloaderAvailable = () => false;
    try {
      mockCreateDownloadResumable.mockImplementation((_url, destination) => {
        const size = REMOTE_SIZES[remotePathOf(destination)] ?? 0;
        return {
          downloadAsync: jest.fn(async () => {
            written.set(destination, size);
            return { status: 200, uri: destination };
          }),
          pauseAsync: jest.fn(async () => undefined),
          resumeAsync: jest.fn(async () => ({ status: 200, uri: destination })),
          cancelAsync: jest.fn(async () => undefined),
        } as unknown as ReturnType<typeof FileSystem.createDownloadResumable>;
      });

      await downloadParakeetModel('v2', { httpClient: fakeFetch() });
      expect(mockDownloadFile).not.toHaveBeenCalled();
      expect(mockCreateDownloadResumable).toHaveBeenCalled();
    } finally {
      delete parakeetObj.isFastDownloaderAvailable;
    }
  });

  it('preserves the incomplete-file error when native downloadFile lands a mismatched size', async () => {
    mockDownloadFile.mockImplementationOnce(async (_id, _url, destination: string) => {
      // Write wrong byte count (5 bytes instead of expected size).
      written.set(destination, 5);
    });

    await expect(downloadParakeetModel('v2', { httpClient: fakeFetch() })).rejects.toThrow(
      'The downloaded model file was incomplete. Please try again.',
    );
  });
});

describe('parakeetModelDownloader zip archives (Ribbon 1)', () => {
  const RIBBON_INSTALL = '/AppSupport/FluidAudio/Models/openwhispr-ribbon-1-coreml';
  const RIBBON_STAGING = `${RIBBON_INSTALL}.downloading`;
  const RIBBON_STAGING_URI = `file://${RIBBON_STAGING}`;
  const RIBBON_ARCHIVE_URI = `${RIBBON_STAGING_URI}/archive.zip`;
  const RIBBON_SHA = 'e'.repeat(64);
  const RIBBON_SIZE = 2000;

  beforeEach(() => {
    jest.clearAllMocks();
    written.clear();
    markerContent = null;
    mockParakeetASR.isAvailable.mockReturnValue(true);
    mockParakeetASR.installZipArchive.mockResolvedValue(undefined);
    mockParakeetASR.deleteModel.mockResolvedValue(undefined);
    mockParakeetASR.modelSpec.mockResolvedValue({
      kind: 'zip',
      repo: 'OpenWhispr/openwhispr-ribbon-1-coreml',
      directory: RIBBON_INSTALL,
      stagingDirectory: RIBBON_STAGING,
      entries: ['Encoder.mlmodelc', 'parakeet_vocab.json'],
      url: 'https://huggingface.co/OpenWhispr/openwhispr-ribbon-1-coreml/resolve/main/ribbon.zip',
      sha256: RIBBON_SHA,
      archiveRoot: 'openwhispr-ribbon-1-coreml',
      expectedSizeBytes: RIBBON_SIZE,
    });
    mockGetInfoAsync.mockImplementation(async (uri: string) => {
      if (uri === `${RIBBON_STAGING_URI}/.revision`) {
        return (
          markerContent === null
            ? { exists: false, uri, isDirectory: false }
            : { exists: true, uri, size: markerContent.length, isDirectory: false }
        ) as never;
      }
      const size = written.get(uri);
      return size !== undefined
        ? ({ exists: true, uri, size, isDirectory: false } as never)
        : ({ exists: false, uri, isDirectory: false } as never);
    });
    mockReadAsStringAsync.mockImplementation(async () => markerContent ?? '');
    mockWriteAsStringAsync.mockImplementation(async (uri: string, contents: string) => {
      if (uri === `${RIBBON_STAGING_URI}/.revision`) {
        markerContent = contents;
      }
    });
    mockDeleteAsync.mockImplementation(async (uri: string) => {
      if (uri === RIBBON_STAGING_URI) {
        markerContent = null;
        written.clear();
      } else {
        written.delete(uri);
      }
    });
    mockCreateDownloadResumable.mockImplementation((_url, destination, _opts, callback) => {
      return {
        downloadAsync: jest.fn(async () => {
          callback?.({
            totalBytesWritten: RIBBON_SIZE / 2,
            totalBytesExpectedToWrite: RIBBON_SIZE,
          });
          callback?.({ totalBytesWritten: RIBBON_SIZE, totalBytesExpectedToWrite: RIBBON_SIZE });
          written.set(destination, RIBBON_SIZE);
          return { status: 200, uri: destination };
        }),
        pauseAsync: jest.fn(async () => undefined),
        resumeAsync: jest.fn(async () => ({ status: 200, uri: destination })),
        cancelAsync: jest.fn(async () => undefined),
      } as unknown as ReturnType<typeof FileSystem.createDownloadResumable>;
    });
  });

  it('downloads zip, reserves 5% for installZipArchive, and finishes at 1', async () => {
    const progressValues: number[] = [];
    await downloadParakeetModel('ribbon-1', { onProgress: (p) => progressValues.push(p) });

    expect(mockParakeetASR.installZipArchive).toHaveBeenCalledWith(
      RIBBON_ARCHIVE_URI,
      'ribbon-1',
      RIBBON_SHA,
      'openwhispr-ribbon-1-coreml',
    );
    expect(progressValues).toContain(0.95);
    expect(progressValues[progressValues.length - 1]).toBe(1);
  });

  it('deletes a corrupt staged archive when installZipArchive fails so retry redownloads', async () => {
    mockParakeetASR.installZipArchive.mockRejectedValueOnce(
      Object.assign(new Error('Archive SHA-256 mismatch'), { code: 'ARCHIVE_CORRUPT' }),
    );

    await expect(downloadParakeetModel('ribbon-1')).rejects.toThrow(/SHA-256 mismatch/);

    expect(mockDeleteAsync).toHaveBeenCalledWith(RIBBON_ARCHIVE_URI, { idempotent: true });
    expect(written.has(RIBBON_ARCHIVE_URI)).toBe(false);

    // Retry downloads fresh archive instead of reusing the deleted corrupt one.
    await downloadParakeetModel('ribbon-1');
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);
    expect(mockParakeetASR.installZipArchive).toHaveBeenCalledTimes(2);
  });

  it('deletes the installed model if cancelled while installZipArchive is running', async () => {
    const installRelease: { current: (() => void) | null } = { current: null };
    mockParakeetASR.installZipArchive.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          installRelease.current = resolve;
        }),
    );

    const download = downloadParakeetModel('ribbon-1');
    await flush();
    expect(mockParakeetASR.installZipArchive).toHaveBeenCalledTimes(1);

    await cancelParakeetDownload('ribbon-1');
    installRelease.current?.();

    await expect(download).rejects.toThrow(/cancelled/i);
    expect(mockParakeetASR.deleteModel).toHaveBeenCalledWith('ribbon-1');
  });

  it('keeps the staged archive when the install fails for a reason other than a bad archive', async () => {
    mockParakeetASR.installZipArchive.mockRejectedValueOnce(
      new Error('The file couldn’t be saved because there isn’t enough space.'),
    );

    await expect(downloadParakeetModel('ribbon-1')).rejects.toThrow(/enough space/);

    expect(written.get(RIBBON_ARCHIVE_URI)).toBe(RIBBON_SIZE);

    // The retry installs from the staged archive without transferring it again.
    await downloadParakeetModel('ribbon-1');
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(1);
    expect(mockParakeetASR.installZipArchive).toHaveBeenCalledTimes(2);
  });

  it('holds a restart until the cancelled run has left the native install', async () => {
    const installRelease: { current: (() => void) | null } = { current: null };
    mockParakeetASR.installZipArchive.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          installRelease.current = resolve;
        }),
    );

    const cancelled = downloadParakeetModel('ribbon-1');
    await flush();
    await cancelParakeetDownload('ribbon-1');

    const restart = downloadParakeetModel('ribbon-1');
    await flush();
    // Nothing is staged while the first run's install, and the delete that follows it, can still
    // remove the staging directory.
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(1);
    expect(mockParakeetASR.deleteModel).not.toHaveBeenCalled();

    installRelease.current?.();
    await expect(cancelled).rejects.toThrow(/cancelled/i);
    await restart;

    expect(mockParakeetASR.deleteModel).toHaveBeenCalledTimes(1);
    expect(mockCreateDownloadResumable).toHaveBeenCalledTimes(2);
    expect(mockParakeetASR.installZipArchive).toHaveBeenCalledTimes(2);
    expect(mockParakeetASR.deleteModel.mock.invocationCallOrder[0]).toBeLessThan(
      mockCreateDownloadResumable.mock.invocationCallOrder[1],
    );
  });
});
