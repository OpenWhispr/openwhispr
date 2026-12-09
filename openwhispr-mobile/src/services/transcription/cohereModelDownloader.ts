import * as FileSystem from 'expo-file-system/legacy';
import { CohereASR } from '../../../modules/cohere-asr/src';
import {
  DownloadCancelledError,
  RATE_LIMIT_MESSAGE,
  downloadResumableFile,
  isRateLimited,
  parentDirectoryOf,
  type DownloadRun,
} from './resumableModelDownloader';

export type CohereAssetEncoding = 'raw' | 'byte-shuffle-gzip-v1';

export interface CohereManifestFileEntry {
  asset: string;
  encoding: CohereAssetEncoding;
  bytes: number;
  sha256: string;
  asset_bytes: number;
  asset_sha256: string;
}

export interface CohereManifest {
  schema_version: 1;
  architecture: 'encoder-cached-decoder';
  storage_block_bytes: 1_048_576;
  files: Record<string, CohereManifestFileEntry>;
  prompts: Record<string, Record<string, number[]>>;
  eos_token_id: number;
  max_length: number;
}

export interface CohereManifestEntry {
  name: string;
  asset: string;
  encoding: CohereAssetEncoding;
  bytes: number;
  sha256: string;
  assetBytes: number;
  assetSha256: string;
}

export interface DownloadCohereModelOptions {
  onProgress?: (progress: number) => void;
  httpClient?: typeof globalThis.fetch;
}

const REVISION_MARKER = '.revision';
const ALREADY_RUNNING_MESSAGE = 'This model is already downloading.';
const EXPECTED_STORAGE_BLOCK_BYTES = 1_048_576;
const SUPPORTED_ENCODINGS = new Set<string>(['raw', 'byte-shuffle-gzip-v1']);
const SHA256_RE = /^[a-f0-9]{64}$/;
const TRANSFER_PROGRESS_WEIGHT = 0.95;
const RESTORE_PROGRESS_WEIGHT = 0.05;

let activeRun: DownloadRun | null = null;

function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.startsWith('/') || value.includes('\\')) {
    return false;
  }
  const parts = value.split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

export function parseCohereManifest(
  text: string,
  requiredFiles: readonly string[],
): { manifest: CohereManifest; entries: CohereManifestEntry[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Invalid Cohere ONNX bundle manifest JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid Cohere ONNX bundle manifest');
  }
  const manifest = raw as Record<string, unknown>;
  if (
    manifest.schema_version !== 1 ||
    manifest.architecture !== 'encoder-cached-decoder' ||
    manifest.storage_block_bytes !== EXPECTED_STORAGE_BLOCK_BYTES
  ) {
    throw new Error('Unsupported Cohere ONNX bundle manifest version or layout');
  }

  const files = manifest.files;
  const prompts = manifest.prompts as Record<string, Record<string, unknown>> | undefined;
  if (
    !files ||
    typeof files !== 'object' ||
    Array.isArray(files) ||
    !prompts ||
    typeof prompts !== 'object' ||
    Array.isArray(prompts) ||
    !Array.isArray(prompts.auto?.clean) ||
    !Number.isSafeInteger(manifest.eos_token_id) ||
    !Number.isSafeInteger(manifest.max_length) ||
    (manifest.max_length as number) <= 0
  ) {
    throw new Error('Incomplete Cohere ONNX bundle manifest');
  }

  const remaining = new Set(requiredFiles.filter((file) => file !== 'manifest.json'));
  const entries: CohereManifestEntry[] = [];
  for (const [name, rawEntry] of Object.entries(files as Record<string, unknown>)) {
    if (!isSafeRelativePath(name) || !remaining.delete(name)) {
      throw new Error('Invalid Cohere ONNX bundle manifest entry');
    }
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) {
      throw new Error('Invalid Cohere ONNX bundle manifest entry');
    }
    const entry = rawEntry as Record<string, unknown>;
    if (
      !isSafeRelativePath(entry.asset) ||
      typeof entry.encoding !== 'string' ||
      !SUPPORTED_ENCODINGS.has(entry.encoding) ||
      typeof entry.sha256 !== 'string' ||
      !SHA256_RE.test(entry.sha256) ||
      typeof entry.asset_sha256 !== 'string' ||
      !SHA256_RE.test(entry.asset_sha256) ||
      !Number.isSafeInteger(entry.bytes) ||
      (entry.bytes as number) <= 0 ||
      !Number.isSafeInteger(entry.asset_bytes) ||
      (entry.asset_bytes as number) <= 0
    ) {
      throw new Error('Invalid Cohere ONNX bundle manifest entry');
    }

    entries.push({
      name,
      asset: entry.asset,
      encoding: entry.encoding as CohereAssetEncoding,
      bytes: entry.bytes as number,
      sha256: entry.sha256,
      assetBytes: entry.asset_bytes as number,
      assetSha256: entry.asset_sha256,
    });
  }

  if (remaining.size > 0 || entries.length === 0) {
    throw new Error('Incomplete Cohere ONNX bundle manifest');
  }

  return { manifest: raw as CohereManifest, entries };
}

function resolveAssetUrl(manifestUrl: string, assetPath: string): string {
  const base = manifestUrl.slice(0, manifestUrl.lastIndexOf('/') + 1);
  return `${base}${encodeURI(assetPath)}`;
}

async function prepareStaging(stagingDirectory: string, revision: string): Promise<void> {
  const marker = `${stagingDirectory}/${REVISION_MARKER}`;
  const info = await FileSystem.getInfoAsync(marker);
  if (info.exists && (await FileSystem.readAsStringAsync(marker)) === revision) return;
  await FileSystem.deleteAsync(stagingDirectory, { idempotent: true });
  await FileSystem.makeDirectoryAsync(stagingDirectory, { intermediates: true });
  await FileSystem.writeAsStringAsync(marker, revision);
}

export async function downloadCohereModel(options: DownloadCohereModelOptions = {}): Promise<void> {
  const httpClient = options.httpClient ?? globalThis.fetch;
  if (activeRun && !activeRun.cancelled) {
    throw new Error(ALREADY_RUNNING_MESSAGE);
  }
  const run: DownloadRun = { cancelled: false, resumable: null };
  activeRun = run;

  try {
    const spec = await CohereASR.modelSpec();
    const installDirectory = `file://${spec.directory}`;
    const stagingDirectory = `file://${spec.stagingDirectory}`;

    const manifestResp = await httpClient(spec.manifestUrl, {
      headers: { Accept: 'application/json' },
    });
    if (isRateLimited(manifestResp.status)) {
      throw new Error(RATE_LIMIT_MESSAGE);
    }
    if (!manifestResp.ok) {
      throw new Error(`Couldn't fetch Cohere manifest (HTTP ${manifestResp.status}).`);
    }
    const manifestText = await manifestResp.text();
    if (manifestText.trimStart().startsWith('<')) {
      throw new Error(RATE_LIMIT_MESSAGE);
    }
    if (run.cancelled) throw new DownloadCancelledError();

    await prepareStaging(stagingDirectory, spec.manifestSha256);

    const manifestDest = `${stagingDirectory}/manifest.json`;
    await FileSystem.writeAsStringAsync(manifestDest, manifestText);
    await CohereASR.verifyFileSha256(manifestDest, spec.manifestSha256);

    const { manifest, entries } = parseCohereManifest(manifestText, spec.requiredFiles);
    const storageBlockBytes = manifest.storage_block_bytes;
    const totalTransferBytes = entries.reduce((sum, entry) => sum + entry.assetBytes, 0);
    const totalRestoredBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    let completedTransferBytes = 0;
    let completedRestoredBytes = 0;

    const report = (activeTransferBytes: number): void => {
      const transferFraction =
        totalTransferBytes > 0
          ? Math.min((completedTransferBytes + activeTransferBytes) / totalTransferBytes, 1)
          : 1;
      const restoreFraction =
        totalRestoredBytes > 0 ? Math.min(completedRestoredBytes / totalRestoredBytes, 1) : 1;
      options.onProgress?.(
        Math.min(
          transferFraction * TRANSFER_PROGRESS_WEIGHT + restoreFraction * RESTORE_PROGRESS_WEIGHT,
          1,
        ),
      );
    };

    for (const entry of entries) {
      if (run.cancelled) throw new DownloadCancelledError();

      const restoredDest = `${stagingDirectory}/${entry.name}`;

      // Reuse already-restored verified files from a previous interrupted attempt.
      const existingRestored = await FileSystem.getInfoAsync(restoredDest);
      if (existingRestored.exists && existingRestored.size === entry.bytes) {
        try {
          await CohereASR.verifyFileSha256(restoredDest, entry.sha256, entry.bytes);
          completedTransferBytes += entry.assetBytes;
          completedRestoredBytes += entry.bytes;
          report(0);
          continue;
        } catch {
          await FileSystem.deleteAsync(restoredDest, { idempotent: true });
        }
      }

      await FileSystem.makeDirectoryAsync(parentDirectoryOf(restoredDest), { intermediates: true });

      if (entry.encoding === 'byte-shuffle-gzip-v1') {
        const packedDest = `${stagingDirectory}/${entry.asset}`;
        await FileSystem.makeDirectoryAsync(parentDirectoryOf(packedDest), { intermediates: true });
        const existingPacked = await FileSystem.getInfoAsync(packedDest);
        const packedAlreadyThere =
          existingPacked.exists && existingPacked.size === entry.assetBytes;

        if (!packedAlreadyThere) {
          await downloadResumableFile({
            run,
            remotePath: entry.asset,
            url: resolveAssetUrl(spec.manifestUrl, entry.asset),
            destination: packedDest,
            expectedSize: entry.assetBytes,
            onBytes: (written) => report(written),
          });
        }

        completedTransferBytes += entry.assetBytes;
        report(0);

        if (run.cancelled) throw new DownloadCancelledError();
        try {
          await CohereASR.unpackBsgzFile(
            packedDest,
            restoredDest,
            entry.assetSha256,
            entry.sha256,
            entry.bytes,
            storageBlockBytes,
          );
        } finally {
          // Reclaim packed .bsgz right after restoring or failing so a corrupted
          // archive never traps retries in an infinite verification loop.
          await FileSystem.deleteAsync(packedDest, { idempotent: true });
        }
      } else {
        await downloadResumableFile({
          run,
          remotePath: entry.asset,
          url: resolveAssetUrl(spec.manifestUrl, entry.asset),
          destination: restoredDest,
          expectedSize: entry.bytes,
          onBytes: (written) => report(written),
        });
        completedTransferBytes += entry.assetBytes;
        report(0);

        if (run.cancelled) throw new DownloadCancelledError();
        try {
          await CohereASR.verifyFileSha256(restoredDest, entry.sha256, entry.bytes);
        } catch (error) {
          await FileSystem.deleteAsync(restoredDest, { idempotent: true });
          throw error;
        }
      }

      completedRestoredBytes += entry.bytes;
      report(0);
    }

    if (run.cancelled) throw new DownloadCancelledError();

    await FileSystem.deleteAsync(installDirectory, { idempotent: true });
    await FileSystem.moveAsync({ from: stagingDirectory, to: installDirectory });
  } finally {
    if (activeRun === run) activeRun = null;
  }
}

export async function cancelCohereDownload(): Promise<void> {
  if (!CohereASR.isAvailable()) return;
  if (activeRun) {
    activeRun.cancelled = true;
    if (activeRun.resumable) {
      await activeRun.resumable.cancelAsync().catch(() => undefined);
    }
  }
  const spec = await CohereASR.modelSpec();
  await FileSystem.deleteAsync(`file://${spec.stagingDirectory}`, { idempotent: true });
}

export async function stagedCohereBytes(): Promise<number> {
  if (!CohereASR.isAvailable()) return 0;
  const spec = await CohereASR.modelSpec();
  const stagingDirectory = `file://${spec.stagingDirectory}`;
  const [staging, marker] = await Promise.all([
    FileSystem.getInfoAsync(stagingDirectory),
    FileSystem.getInfoAsync(`${stagingDirectory}/${REVISION_MARKER}`),
  ]);
  if (!staging.exists) return 0;
  return Math.max(staging.size - (marker.exists ? marker.size : 0), 0);
}
