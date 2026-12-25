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
  readStagedPartialBytes,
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

// One transfer per version at a time; the store already serializes downloads. The map holds the
// *current* run, but each run owns its cancelled flag: a run cancelled while it was still listing
// files must stay cancelled even after a restart registers a replacement, otherwise it runs to
// completion and renames its staging directory over the live run's.
const activeRuns = new Map<ParakeetVersion, DownloadRun>();
// Native archive installs still in flight, kept past their run's cancel. installZipArchive
// extracts inside the version's staging directory and removes it when done, so the next run must
// not stage anything there until the install has settled.
const pendingInstalls = new Map<ParakeetVersion, Promise<void>>();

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

/**
 * Verifies and installs a staged archive. A run cancelled meanwhile still finishes the native
 * install, so what it installed is removed again before the cancel is reported.
 */
async function installArchive(
  run: DownloadRun,
  version: ParakeetVersion,
  archiveFile: string,
  sha256: string | undefined,
  archiveRoot: string | undefined,
): Promise<void> {
  try {
    await ParakeetASR.installZipArchive(archiveFile, version, sha256, archiveRoot);
  } catch (error) {
    // Only a bad archive is worth 556 MB of transfer again; one that failed to unpack for lack of
    // space installs from staging once there is room.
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

/**
 * Download one CoreML/FluidAudio speech version into its install directory using
 * background-session resumable downloads: Parakeet v2/v3 one HuggingFace file at a time, OpenWhispr
 * Ribbon 1 as one pinned, SHA-256 verified zip archive. Completed files left in staging by an
 * interrupted run at the same revision are reused, so a relaunch only redoes the file that was in
 * flight.
 */
export async function downloadParakeetModel(
  version: ParakeetVersion,
  options: DownloadParakeetModelOptions = {},
): Promise<void> {
  const httpClient = options.httpClient ?? globalThis.fetch;
  // Two live runs would race each other's staging and install; a second finisher could replace a
  // complete install with an incomplete tree.
  const current = activeRuns.get(version);
  if (current && !current.cancelled) {
    throw new Error(ALREADY_RUNNING_MESSAGE);
  }
  const run: DownloadRun = { cancelled: false, resumable: null };
  activeRuns.set(version, run);

  try {
    const pendingInstall = pendingInstalls.get(version);
    if (pendingInstall) await pendingInstall;

    const spec = await ParakeetASR.modelSpec(version);
    const installDirectory = `file://${spec.directory}`;
    const stagingDirectory = `file://${spec.stagingDirectory}`;

    if (spec.kind === 'zip') {
      if (!spec.url) {
        throw new Error(`Missing download URL for model "${version}".`);
      }
      const revision = spec.sha256 ?? spec.url;
      if (run.cancelled) throw new DownloadCancelledError();
      await prepareStaging(stagingDirectory, revision);

      const archiveFile = `${stagingDirectory}/archive.zip`;
      const existing = await FileSystem.getInfoAsync(archiveFile);
      const expectedSize = spec.expectedSizeBytes;
      const alreadyStaged =
        existing.exists &&
        (expectedSize !== undefined ? existing.size === expectedSize : existing.size > 0);

      if (!alreadyStaged) {
        await downloadResumableFile({
          run,
          remotePath: `${version}.zip`,
          url: spec.url,
          destination: archiveFile,
          expectedSize,
          onBytes: (written, totalExpected) => {
            const denom = expectedSize ?? totalExpected ?? 0;
            if (denom > 0) {
              // Reserve last 5% for SHA-256 verification and streaming extraction.
              options.onProgress?.(Math.min((written / denom) * 0.95, 0.95));
            }
          },
        });
      }

      if (run.cancelled) throw new DownloadCancelledError();
      options.onProgress?.(0.95);
      const install = installArchive(run, version, archiveFile, spec.sha256, spec.archiveRoot);
      const settled = install.then(
        () => undefined,
        () => undefined,
      );
      pendingInstalls.set(version, settled);
      try {
        await install;
      } finally {
        if (pendingInstalls.get(version) === settled) pendingInstalls.delete(version);
      }
      options.onProgress?.(1);
      return;
    }

    const revision = await fetchRevision(httpClient, spec.repo);
    const files = await listParakeetRemoteFiles(spec.repo, revision, spec.entries, httpClient);

    if (run.cancelled) throw new DownloadCancelledError();
    await prepareStaging(stagingDirectory, revision);

    const totalBytes = files.reduce((sum, file) => sum + file.size, 0);
    let completedBytes = 0;
    const report = (activeBytes: number): void => {
      if (totalBytes > 0) {
        options.onProgress?.(Math.min((completedBytes + activeBytes) / totalBytes, 1));
      }
    };

    for (const file of files) {
      if (run.cancelled) throw new DownloadCancelledError();

      const destination = `${stagingDirectory}/${file.path}`;
      const existing = await FileSystem.getInfoAsync(destination);
      if (existing.exists && existing.size === file.size) {
        completedBytes += file.size;
        report(0);
        continue;
      }

      await FileSystem.makeDirectoryAsync(parentDirectoryOf(destination), { intermediates: true });
      if (file.size === 0) {
        // HuggingFace answers 500 for zero-byte files; FluidAudio creates them locally as well.
        await FileSystem.writeAsStringAsync(destination, '');
        continue;
      }

      await downloadResumableFile({
        run,
        remotePath: file.path,
        url: `${HUGGINGFACE_BASE_URL}/${spec.repo}/resolve/${revision}/${encodeURI(file.path)}`,
        destination,
        expectedSize: file.size,
        onBytes: (written) => report(written),
      });
      completedBytes += file.size;
      report(0);
    }

    if (run.cancelled) throw new DownloadCancelledError();

    // Only a complete, verified set ever lands where FluidAudio's modelsExist() looks; the move is a
    // same-directory rename. Any leftover from FluidAudio's own (broken) downloader is replaced.
    // The revision marker moves along: FluidAudio reads only the files it names, and keeping it
    // means a failed move leaves staging reusable instead of forcing a full re-download.
    await FileSystem.deleteAsync(installDirectory, { idempotent: true });
    await FileSystem.moveAsync({ from: stagingDirectory, to: installDirectory });
  } finally {
    // Deregister only if a restart hasn't already claimed the slot for its own run.
    if (activeRuns.get(version) === run) activeRuns.delete(version);
  }
}

/** Stop the in-flight transfer for a version and reclaim its staging directory. */
export async function cancelParakeetDownload(version: ParakeetVersion): Promise<void> {
  // modelSpec below rejects off-iOS / in Expo Go, where deleteModel and release simply no-op.
  if (!ParakeetASR.isAvailable()) return;
  const run = activeRuns.get(version);
  if (run) {
    run.cancelled = true;
    // cancelAsync rather than pauseAsync: both settle the pending downloadAsync/resumeAsync, but
    // a pause keeps the partial body (up to 556 MB) in tmp as resume data nothing will ever use,
    // and iOS only reclaims it under storage pressure. A plain cancel discards it right away.
    if (run.cancelNative) {
      await run.cancelNative().catch(() => undefined);
    }
    if (run.resumable) {
      await run.resumable.cancelAsync().catch(() => undefined);
    }
  }
  await FileSystem.deleteAsync(await stagingDirectoryUri(version), { idempotent: true });
}

async function sumStagedDirectoryBytes(directoryUri: string): Promise<number> {
  let entries: string[];
  try {
    entries = await FileSystem.readDirectoryAsync(directoryUri);
  } catch {
    return 0;
  }

  let total = 0;
  for (const entry of entries) {
    if (entry === REVISION_MARKER || entry.endsWith('.partial.parts')) {
      continue;
    }
    const entryUri = `${directoryUri}/${entry}`;
    if (entry.endsWith('.partial')) {
      const baseUri = entryUri.slice(0, -'.partial'.length);
      const baseInfo = await FileSystem.getInfoAsync(baseUri);
      if (!baseInfo.exists) {
        total += await readStagedPartialBytes(baseUri);
      }
      continue;
    }

    const info = await FileSystem.getInfoAsync(entryUri);
    if (!info.exists) continue;
    if (info.isDirectory) {
      total += await sumStagedDirectoryBytes(entryUri);
    } else {
      total += info.size;
    }
  }
  return total;
}

/**
 * Bytes of reusable transfer progress a previous attempt left in staging for this version (0 when
 * nothing is staged). Sparse `ftruncate`-preallocated `.partial` files are accounted by their
 * `.partial.parts` checkpoint cursors rather than filesystem `st_size`.
 */
export async function stagedParakeetBytes(version: ParakeetVersion): Promise<number> {
  if (!ParakeetASR.isAvailable()) return 0;
  const stagingDirectory = await stagingDirectoryUri(version);
  const staging = await FileSystem.getInfoAsync(stagingDirectory);
  if (!staging.exists || !staging.isDirectory) return 0;
  return sumStagedDirectoryBytes(stagingDirectory);
}
