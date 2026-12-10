import * as FileSystem from 'expo-file-system/legacy';
import { ParakeetASR, type ParakeetVersion } from '../../../modules/parakeet-asr/src';
import {
  ALREADY_RUNNING_MESSAGE,
  DownloadCancelledError,
  MAX_STALL_KICKS,
  RATE_LIMIT_MESSAGE,
  REVISION_MARKER,
  STALL_WINDOW_MS,
  downloadResumableFile,
  isRateLimited,
  parentDirectoryOf,
  prepareStaging,
  type DownloadRun,
} from './resumableModelDownloader';

export { STALL_WINDOW_MS, MAX_STALL_KICKS };

export interface ParakeetRemoteFile {
  /** Path relative to the HuggingFace repo root, e.g. "Encoder.mlmodelc/weights/weight.bin". */
  path: string;
  /** Size in bytes from the HuggingFace tree listing. Never negative. */
  size: number;
}

export interface DownloadParakeetModelOptions {
  /** Fraction complete in [0, 1], byte-weighted across every file of the model. */
  onProgress?: (progress: number) => void;
  /** Injectable for tests; defaults to the global fetch. */
  httpClient?: typeof globalThis.fetch;
}

interface HuggingFaceTreeItem {
  type: 'file' | 'directory';
  path: string;
  size?: number;
}

const HUGGINGFACE_BASE_URL = 'https://huggingface.co';
const UNEXPECTED_LISTING_MESSAGE =
  'Unexpected response while listing the model files. Please try again.';
const ARCHIVE_CORRUPT_CODE = 'ARCHIVE_CORRUPT';

interface ModelDownloadRun extends DownloadRun {
  key: string;
}

const activeRuns = new Map<string, ModelDownloadRun>();
const fileOperations = new Map<string, Promise<unknown>>();
const installingArchives = new Set<string>();

// A cancel or a publication must finish using a path before the next run writes there.
function withModelFiles<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = fileOperations.get(key);
  const next = previous ? previous.then(operation, operation) : operation();
  fileOperations.set(key, next);
  const release = (): void => {
    if (fileOperations.get(key) === next) fileOperations.delete(key);
  };
  next.then(release, release);
  return next;
}

function throwIfCancelled(run: DownloadRun): void {
  if (run.cancelled) throw new DownloadCancelledError();
}

function stageRevision(run: ModelDownloadRun, directory: string, revision: string): Promise<void> {
  return withModelFiles(run.key, () => {
    throwIfCancelled(run);
    return prepareStaging(directory, revision);
  });
}

async function stagingDirectoryUri(version: ParakeetVersion): Promise<string> {
  const spec = await ParakeetASR.modelSpec(version);
  return `file://${spec.stagingDirectory}`;
}

async function fetchJson(httpClient: typeof globalThis.fetch, url: string): Promise<unknown> {
  const response = await httpClient(url, { headers: { Accept: 'application/json' } });
  if (isRateLimited(response.status)) {
    throw new Error(RATE_LIMIT_MESSAGE);
  }
  if (!response.ok) {
    throw new Error(`Couldn't list the model files (HTTP ${response.status}). Please try again.`);
  }
  const body = await response.text();
  // HuggingFace occasionally answers 200 with an HTML error page while it is overloaded.
  if (body.trimStart().startsWith('<')) {
    throw new Error(RATE_LIMIT_MESSAGE);
  }
  return JSON.parse(body);
}

async function fetchTree(
  httpClient: typeof globalThis.fetch,
  url: string,
): Promise<HuggingFaceTreeItem[]> {
  const parsed = await fetchJson(httpClient, url);
  // A 200 carrying something other than the tree array (an error envelope, a redirect payload)
  // must fail as a listing error instead of crashing on items.filter further down.
  if (!Array.isArray(parsed)) {
    throw new Error(UNEXPECTED_LISTING_MESSAGE);
  }
  return parsed as HuggingFaceTreeItem[];
}

/**
 * The repo's current commit. Listing, transfers and staging are all pinned to it: `main` can move
 * between two attempts, and a re-export of the same architecture produces weight files of exactly
 * the same size, so size-based reuse of staged files is only safe within one revision.
 */
async function fetchRevision(httpClient: typeof globalThis.fetch, repo: string): Promise<string> {
  const parsed = await fetchJson(httpClient, `${HUGGINGFACE_BASE_URL}/api/models/${repo}`);
  const sha = (parsed as { sha?: unknown } | null)?.sha;
  if (typeof sha !== 'string' || sha.length === 0) {
    throw new Error(UNEXPECTED_LISTING_MESSAGE);
  }
  return sha;
}

/** The tree API sizes every file entry; a missing size means the listing itself is malformed. */
function toRemoteFile(item: HuggingFaceTreeItem): ParakeetRemoteFile {
  if (typeof item.size !== 'number') {
    throw new Error(UNEXPECTED_LISTING_MESSAGE);
  }
  return { path: item.path, size: item.size };
}

/**
 * Resolve FluidAudio's required entries to concrete files at one revision. `.mlmodelc` bundles are
 * directories (coremldata.bin, model.mil, weights/weight.bin, …) listed with one recursive call
 * each; plain entries (the vocab json) are looked up in the repo root.
 */
export async function listParakeetRemoteFiles(
  repo: string,
  revision: string,
  entries: readonly string[],
  httpClient: typeof globalThis.fetch = globalThis.fetch,
): Promise<ParakeetRemoteFile[]> {
  const treeUrl = `${HUGGINGFACE_BASE_URL}/api/models/${repo}/tree/${revision}`;
  const files: ParakeetRemoteFile[] = [];
  let rootListing: HuggingFaceTreeItem[] | null = null;

  for (const entry of entries) {
    if (entry.endsWith('.mlmodelc')) {
      const items = await fetchTree(httpClient, `${treeUrl}/${entry}?recursive=true`);
      const bundleFiles = items.filter((item) => item.type === 'file');
      if (bundleFiles.length === 0) {
        throw new Error(`Model bundle "${entry}" is missing from ${repo}.`);
      }
      bundleFiles.forEach((item) => files.push(toRemoteFile(item)));
      continue;
    }

    if (rootListing === null) {
      rootListing = await fetchTree(httpClient, treeUrl);
    }
    const match = rootListing.find((item) => item.type === 'file' && item.path === entry);
    if (!match) {
      throw new Error(`Model file "${entry}" is missing from ${repo}.`);
    }
    files.push(toRemoteFile(match));
  }

  return files;
}

async function installArchive(
  run: ModelDownloadRun,
  version: ParakeetVersion,
  archiveFile: string,
  sha256: string | undefined,
  archiveRoot: string | undefined,
): Promise<void> {
  try {
    await ParakeetASR.installZipArchive(archiveFile, version, sha256, archiveRoot);
  } catch (error) {
    // A corrupt archive must be fetched again. An extraction blocked by lack of space can resume.
    if ((error as { code?: string }).code === ARCHIVE_CORRUPT_CODE) {
      await FileSystem.deleteAsync(archiveFile, { idempotent: true });
    }
    throw error;
  }
  if (run.cancelled) {
    await ParakeetASR.deleteModel(version).catch(() => undefined);
    throw new DownloadCancelledError();
  }
}

async function downloadArchive(
  run: ModelDownloadRun,
  version: ParakeetVersion,
  spec: Awaited<ReturnType<typeof ParakeetASR.modelSpec>>,
  onProgress?: (progress: number) => void,
): Promise<void> {
  const { url, sha256, archiveRoot, expectedSizeBytes: expectedSize } = spec;
  if (!url) throw new Error(`Missing download URL for model "${version}".`);

  const stagingDirectory = `file://${spec.stagingDirectory}`;
  await stageRevision(run, stagingDirectory, sha256 ?? url);

  const destination = `${stagingDirectory}/archive.zip`;
  const existing = await FileSystem.getInfoAsync(destination);
  if (
    !existing.exists ||
    existing.size !== (expectedSize ?? existing.size) ||
    existing.size === 0
  ) {
    await withModelFiles(run.key, () =>
      downloadResumableFile({
        run,
        remotePath: `${version}.zip`,
        url,
        destination,
        expectedSize,
        onBytes: (written, totalExpected) => {
          const denom = expectedSize ?? totalExpected ?? 0;
          if (denom > 0) {
            // Reserve last 5% for SHA-256 verification and streaming extraction.
            onProgress?.(Math.min((written / denom) * 0.95, 0.95));
          }
        },
      }),
    );
  }

  await withModelFiles(run.key, async () => {
    throwIfCancelled(run);
    installingArchives.add(run.key);
    try {
      onProgress?.(0.95);
      await installArchive(run, version, destination, sha256, archiveRoot);
    } finally {
      installingArchives.delete(run.key);
    }
  });
  throwIfCancelled(run);
  onProgress?.(1);
}

/** Install one FluidAudio model: a verified Ribbon 1 archive or revision-pinned Parakeet files. */
export function downloadParakeetModel(
  version: ParakeetVersion,
  options: DownloadParakeetModelOptions = {},
): Promise<void> {
  return runDownload(version, async (run) => {
    const spec = await ParakeetASR.modelSpec(version);
    if (spec.kind === 'zip') {
      await downloadArchive(run, version, spec, options.onProgress);
      return;
    }
    const httpClient = options.httpClient ?? globalThis.fetch;
    const revision = await fetchRevision(httpClient, spec.repo);
    const files = await listParakeetRemoteFiles(spec.repo, revision, spec.entries, httpClient);
    await installNativeModelFiles(
      run,
      {
        repo: spec.repo,
        installDirectory: `file://${spec.directory}`,
        stagingDirectory: `file://${spec.stagingDirectory}`,
        revision,
        files,
      },
      options.onProgress,
    );
  });
}

interface NativeModelDownload {
  repo: string;
  installDirectory: string;
  stagingDirectory: string;
  revision: string;
  files: readonly ParakeetRemoteFile[];
  verify?: (directory: string) => Promise<void>;
}

async function downloadStagedFiles(
  { repo, revision, files, stagingDirectory }: NativeModelDownload,
  run: ModelDownloadRun,
  onProgress?: (progress: number) => void,
): Promise<void> {
  const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
  let completedBytes = 0;
  const report = (activeBytes: number): void => {
    if (!run.cancelled && totalBytes > 0) {
      onProgress?.(Math.min((completedBytes + activeBytes) / totalBytes, 1));
    }
  };

  for (const file of files) {
    throwIfCancelled(run);

    const destination = `${stagingDirectory}/${file.path}`;
    const existing = await FileSystem.getInfoAsync(destination);
    if (existing.exists && existing.size === file.size) {
      completedBytes += file.size;
      report(0);
      continue;
    }

    await withModelFiles(run.key, () => {
      // A late file-info read may finish after cancellation has already cleared staging.
      if (run.cancelled) return Promise.resolve();
      const directory = FileSystem.makeDirectoryAsync(parentDirectoryOf(destination), {
        intermediates: true,
      });
      // HuggingFace answers 500 for zero-byte files; FluidAudio creates them locally as well.
      return file.size === 0
        ? directory.then(() => FileSystem.writeAsStringAsync(destination, ''))
        : directory;
    });
    if (file.size === 0) continue;

    await withModelFiles(run.key, () =>
      downloadResumableFile({
        run,
        remotePath: file.path,
        url: `${HUGGINGFACE_BASE_URL}/${repo}/resolve/${revision}/${encodeURI(file.path)}`,
        destination,
        expectedSize: file.size,
        onBytes: report,
      }),
    );
    completedBytes += file.size;
    report(0);
  }
}

async function runDownload(
  key: string,
  download: (run: ModelDownloadRun) => Promise<void>,
): Promise<void> {
  const current = activeRuns.get(key);
  if (current && !current.cancelled) throw new Error(ALREADY_RUNNING_MESSAGE);
  const run: ModelDownloadRun = { key, cancelled: false, resumable: null };
  activeRuns.set(key, run);

  try {
    await download(run);
  } catch (error) {
    throwIfCancelled(run);
    throw error;
  } finally {
    if (activeRuns.get(key) === run) activeRuns.delete(key);
  }
}

/** Install revision-pinned files using the same resumable transport as Ribbon and Parakeet. */
export function downloadNativeModelFiles(
  key: string,
  spec: () => Promise<NativeModelDownload>,
  options: DownloadParakeetModelOptions,
): Promise<void> {
  return runDownload(key, async (run) =>
    installNativeModelFiles(run, await spec(), options.onProgress),
  );
}

async function installNativeModelFiles(
  run: ModelDownloadRun,
  download: NativeModelDownload,
  onProgress?: (progress: number) => void,
): Promise<void> {
  const { installDirectory, stagingDirectory, revision, verify } = download;
  await stageRevision(run, stagingDirectory, revision);
  await downloadStagedFiles(download, run, onProgress);
  throwIfCancelled(run);

  if (verify) {
    try {
      await verify(stagingDirectory);
    } catch (error) {
      await withModelFiles(run.key, async () => {
        throwIfCancelled(run);
        await FileSystem.deleteAsync(stagingDirectory, { idempotent: true });
      });
      throw error;
    }
  }

  await withModelFiles(run.key, async () => {
    throwIfCancelled(run);
    await FileSystem.deleteAsync(installDirectory, { idempotent: true });
    throwIfCancelled(run);
    // Once the rename starts, a late cancel clears staging and leaves the published model.
    await FileSystem.moveAsync({ from: stagingDirectory, to: installDirectory });
  });
}

/** Stop the in-flight transfer for a version and reclaim its staging directory. */
export async function cancelParakeetDownload(version: ParakeetVersion): Promise<void> {
  if (!ParakeetASR.isAvailable()) return;
  await cancelNativeModelDownload(version, () => stagingDirectoryUri(version));
}

export async function cancelNativeModelDownload(
  key: string,
  stagingDirectory: () => Promise<string>,
): Promise<void> {
  const run = activeRuns.get(key);
  if (run) run.cancelled = true;
  // Abort before waiting for the queue: the active transfer holds it until the delegate settles.
  const abort = run?.resumable?.cancelAsync().catch(() => undefined);
  const cleanup = withModelFiles(key, async () => {
    await abort;
    // The watchdog may reject the transport before the cancelled native delegate settles.
    await run?.nativeTransfer?.catch(() => undefined);
    await FileSystem.deleteAsync(await stagingDirectory(), { idempotent: true });
  });
  if (installingArchives.has(key)) {
    // Extraction is non-interruptible. Let the caller switch modes while retry remains queued.
    void cleanup.catch(() => undefined);
    return;
  }
  await cleanup;
}

/**
 * Bytes of transfer progress a previous attempt left in staging for this version (0 when nothing
 * is staged). The free-space gate subtracts them from what a retry still needs, and Settings
 * offers to clear them.
 */
export async function stagedParakeetBytes(version: ParakeetVersion): Promise<number> {
  if (!ParakeetASR.isAvailable()) return 0;
  return stagedNativeModelBytes(await stagingDirectoryUri(version));
}

export async function stagedNativeModelBytes(stagingDirectory: string): Promise<number> {
  // getInfoAsync sums a directory's contents recursively on iOS.
  const [staging, marker] = await Promise.all([
    FileSystem.getInfoAsync(stagingDirectory),
    FileSystem.getInfoAsync(`${stagingDirectory}/${REVISION_MARKER}`),
  ]);
  if (!staging.exists) return 0;
  // The revision marker is bookkeeping, not progress worth keeping or clearing.
  return Math.max(staging.size - (marker.exists ? marker.size : 0), 0);
}
