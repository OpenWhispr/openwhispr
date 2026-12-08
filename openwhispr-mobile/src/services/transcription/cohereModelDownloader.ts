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

export interface CohereManifestFile {
  path: string;
  asset_path?: string;
  encoding?: 'raw' | 'byte-shuffle-gzip-v1';
  bytes: number;
  sha256: string;
  asset_bytes?: number;
  asset_sha256?: string;
}

export interface CohereManifest {
  schema_version: number;
  storage_block_bytes?: number;
  files: CohereManifestFile[];
}

export interface DownloadCohereModelOptions {
  onProgress?: (progress: number) => void;
  httpClient?: typeof globalThis.fetch;
}

const REVISION_MARKER = '.revision';
const ALREADY_RUNNING_MESSAGE = 'This model is already downloading.';
const DEFAULT_STORAGE_BLOCK_BYTES = 1_048_576;

let activeRun: DownloadRun | null = null;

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
    if (run.cancelled) throw new DownloadCancelledError();

    await prepareStaging(stagingDirectory, spec.manifestSha256);

    const manifestDest = `${stagingDirectory}/manifest.json`;
    await FileSystem.writeAsStringAsync(manifestDest, manifestText);
    await CohereASR.verifyFileSha256(manifestDest, spec.manifestSha256);

    const manifest = JSON.parse(manifestText) as CohereManifest;
    if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
      throw new Error('Cohere model manifest is missing its file list.');
    }

    const storageBlockBytes = manifest.storage_block_bytes ?? DEFAULT_STORAGE_BLOCK_BYTES;
    const totalTransferBytes = manifest.files.reduce(
      (sum, file) => sum + (file.asset_bytes ?? file.bytes),
      0,
    );
    let completedBytes = 0;
    const report = (activeBytes: number): void => {
      if (totalTransferBytes > 0) {
        options.onProgress?.(Math.min((completedBytes + activeBytes) / totalTransferBytes, 1));
      }
    };

    for (const file of manifest.files) {
      if (run.cancelled) throw new DownloadCancelledError();

      const restoredDest = `${stagingDirectory}/${file.path}`;
      const assetPath = file.asset_path ?? file.path;
      const transferBytes = file.asset_bytes ?? file.bytes;
      const encoding = file.encoding ?? 'raw';

      // Reuse already-restored verified files from a previous interrupted attempt.
      const existingRestored = await FileSystem.getInfoAsync(restoredDest);
      if (existingRestored.exists && existingRestored.size === file.bytes) {
        try {
          await CohereASR.verifyFileSha256(restoredDest, file.sha256, file.bytes);
          completedBytes += transferBytes;
          report(0);
          continue;
        } catch {
          await FileSystem.deleteAsync(restoredDest, { idempotent: true });
        }
      }

      await FileSystem.makeDirectoryAsync(parentDirectoryOf(restoredDest), { intermediates: true });

      if (encoding === 'byte-shuffle-gzip-v1') {
        const packedDest = `${stagingDirectory}/${assetPath}`;
        await FileSystem.makeDirectoryAsync(parentDirectoryOf(packedDest), { intermediates: true });
        const existingPacked = await FileSystem.getInfoAsync(packedDest);
        const packedAlreadyThere = existingPacked.exists && existingPacked.size === transferBytes;

        if (!packedAlreadyThere) {
          await downloadResumableFile({
            run,
            remotePath: assetPath,
            url: resolveAssetUrl(spec.manifestUrl, assetPath),
            destination: packedDest,
            expectedSize: transferBytes,
            onBytes: (written) => report(written),
          });
        }

        if (run.cancelled) throw new DownloadCancelledError();
        await CohereASR.unpackBsgzFile(
          packedDest,
          restoredDest,
          file.asset_sha256 ?? file.sha256,
          file.sha256,
          file.bytes,
          storageBlockBytes,
        );
        // Reclaim the packed .bsgz right after restoring to minimize peak storage usage.
        await FileSystem.deleteAsync(packedDest, { idempotent: true });
      } else {
        await downloadResumableFile({
          run,
          remotePath: assetPath,
          url: resolveAssetUrl(spec.manifestUrl, assetPath),
          destination: restoredDest,
          expectedSize: file.bytes,
          onBytes: (written) => report(written),
        });
        if (run.cancelled) throw new DownloadCancelledError();
        await CohereASR.verifyFileSha256(restoredDest, file.sha256, file.bytes);
      }

      completedBytes += transferBytes;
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
