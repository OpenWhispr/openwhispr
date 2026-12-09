import * as FileSystem from 'expo-file-system/legacy';
import { ParakeetASR, type ParakeetVersion } from '../../../modules/parakeet-asr/src';
import {
  DownloadCancelledError,
  MAX_STALL_KICKS,
  RATE_LIMIT_MESSAGE,
  STALL_WINDOW_MS,
  downloadResumableFile,
  isRateLimited,
  parentDirectoryOf,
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
const REVISION_MARKER = '.revision';
const UNEXPECTED_LISTING_MESSAGE =
  'Unexpected response while listing the model files. Please try again.';
const ALREADY_RUNNING_MESSAGE = 'This model is already downloading.';

const activeRuns = new Map<ParakeetVersion, DownloadRun>();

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
  if (!Array.isArray(parsed)) {
    throw new Error(UNEXPECTED_LISTING_MESSAGE);
  }
  return parsed as HuggingFaceTreeItem[];
}

async function fetchRevision(httpClient: typeof globalThis.fetch, repo: string): Promise<string> {
  const parsed = await fetchJson(httpClient, `${HUGGINGFACE_BASE_URL}/api/models/${repo}`);
  const sha = (parsed as { sha?: unknown } | null)?.sha;
  if (typeof sha !== 'string' || sha.length === 0) {
    throw new Error(UNEXPECTED_LISTING_MESSAGE);
  }
  return sha;
}

function toRemoteFile(item: HuggingFaceTreeItem): ParakeetRemoteFile {
  if (typeof item.size !== 'number') {
    throw new Error(UNEXPECTED_LISTING_MESSAGE);
  }
  return { path: item.path, size: item.size };
}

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

async function prepareStaging(stagingDirectory: string, revision: string): Promise<void> {
  const marker = `${stagingDirectory}/${REVISION_MARKER}`;
  const info = await FileSystem.getInfoAsync(marker);
  if (info.exists && (await FileSystem.readAsStringAsync(marker)) === revision) return;
  await FileSystem.deleteAsync(stagingDirectory, { idempotent: true });
  await FileSystem.makeDirectoryAsync(stagingDirectory, { intermediates: true });
  await FileSystem.writeAsStringAsync(marker, revision);
}

/**
 * Download one CoreML/FluidAudio speech version (Parakeet v2/v3 via HF tree or OpenWhispr
 * Ribbon 1 via pinned SHA-256 verified zip archive) into its install directory.
 */
export async function downloadParakeetModel(
  version: ParakeetVersion,
  options: DownloadParakeetModelOptions = {},
): Promise<void> {
  const httpClient = options.httpClient ?? globalThis.fetch;
  const current = activeRuns.get(version);
  if (current && !current.cancelled) {
    throw new Error(ALREADY_RUNNING_MESSAGE);
  }
  const run: DownloadRun = { cancelled: false, resumable: null };
  activeRuns.set(version, run);

  try {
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
      try {
        await ParakeetASR.installZipArchive(archiveFile, version, spec.sha256, spec.archiveRoot);
      } catch (error) {
        await FileSystem.deleteAsync(archiveFile, { idempotent: true });
        throw error;
      }
      if (run.cancelled) {
        await ParakeetASR.deleteModel(version).catch(() => undefined);
        throw new DownloadCancelledError();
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

    await FileSystem.deleteAsync(installDirectory, { idempotent: true });
    await FileSystem.moveAsync({ from: stagingDirectory, to: installDirectory });
  } finally {
    if (activeRuns.get(version) === run) activeRuns.delete(version);
  }
}

export async function cancelParakeetDownload(version: ParakeetVersion): Promise<void> {
  if (!ParakeetASR.isAvailable()) return;
  const run = activeRuns.get(version);
  if (run) {
    run.cancelled = true;
    if (run.resumable) {
      await run.resumable.cancelAsync().catch(() => undefined);
    }
  }
  await FileSystem.deleteAsync(await stagingDirectoryUri(version), { idempotent: true });
}

export async function stagedParakeetBytes(version: ParakeetVersion): Promise<number> {
  if (!ParakeetASR.isAvailable()) return 0;
  const stagingDirectory = await stagingDirectoryUri(version);
  const [staging, marker] = await Promise.all([
    FileSystem.getInfoAsync(stagingDirectory),
    FileSystem.getInfoAsync(`${stagingDirectory}/${REVISION_MARKER}`),
  ]);
  if (!staging.exists) return 0;
  return Math.max(staging.size - (marker.exists ? marker.size : 0), 0);
}
