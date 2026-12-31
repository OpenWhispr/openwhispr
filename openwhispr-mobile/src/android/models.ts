import * as FileSystem from 'expo-file-system/legacy';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { AndroidDictation } from '../../modules/android-dictation/src';
import { create } from 'zustand';
import i18n from './strings';
import { withAndroidInference } from './inferenceQueue';
import { MOONSHINE_MODELS } from './moonshineModels';
import { AppState, Platform } from 'react-native';
import { MEETING_MODELS } from './meetingModels';
import { dlog, startTimer } from './lib/debugLog';
import type { AndroidTextEditModelId } from './types';

export const ANDROID_MODELS = {
  'openwhispr-ribbon-1': {
    title: 'Ribbon 1',
    kind: 'speech',
    bytes: 508_532_411,
    archive: {
      url: 'https://huggingface.co/OpenWhispr/ribbon-1/resolve/ba14e13d579ab6c5966abcd178a82bf4487cad90/onnx/sherpa-onnx-ribbon-1-int8.tar.bz2',
      bytes: 508_532_411,
      sha256: '903f8f3e2c96fb60d6916c4d4c85bbc1ec3d9eef9d887f6fb766761bd3b58695',
      manifestUrl:
        'https://huggingface.co/OpenWhispr/ribbon-1/resolve/a3feadd1ca72ec8b2224ee3968f44c861aaef714/config.json',
    },
    files: [
      {
        name: 'encoder.int8.onnx',
        bytes: 653_577_505,
        sha256: '887279c181d26e29273a113e36b32219299b3c3a1ec22bfcb3c184689562b8ff',
      },
      {
        name: 'decoder.int8.onnx',
        bytes: 11_921_134,
        sha256: '73b7d3408a3b8f45e133e2599e115f4b79d4595a9bef35528e421831ffe698aa',
      },
      {
        name: 'joiner.int8.onnx',
        bytes: 6_393_839,
        sha256: '8771ec3acc704e98d563b67ac6a8c2808d431d62cd41fa41fb2c6de8636f161e',
      },
      {
        name: 'tokens.txt',
        bytes: 93_982,
        sha256: '3fba64a109a97f2bbf093c69c7e8f2ba3ab768f37ce34bfadc53f6190ddcbf25',
      },
    ],
  },
  ...MOONSHINE_MODELS,
  ...MEETING_MODELS,
  'parakeet-v3': {
    title: 'Parakeet v3',
    kind: 'speech',
    // Gives word timings over long recordings, so it can transcribe meetings.
    meetings: true,
    bytes: 670478772,
    files: [
      {
        name: 'encoder.int8.onnx',
        bytes: 652184281,
        sha256: 'acfc2b4456377e15d04f0243af540b7fe7c992f8d898d751cf134c3a55fd2247',
      },
      {
        name: 'decoder.int8.onnx',
        bytes: 11845275,
        sha256: '179e50c43d1a9de79c8a24149a2f9bac6eb5981823f2a2ed88d655b24248db4e',
      },
      {
        name: 'joiner.int8.onnx',
        bytes: 6355277,
        sha256: '3164c13fc2821009440d20fcb5fdc78bff28b4db2f8d0f0b329101719c0948b3',
      },
      {
        name: 'tokens.txt',
        bytes: 93939,
        sha256: 'd58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d',
      },
    ],
  },
  'openwhispr-text-edit-0.8b-v1-q8_0': {
    title: 'OpenWhispr Text Edit 0.8B',
    kind: 'cleanup',
    bytes: 811_843_616,
    sha256: '679ae96080489d6f97fd50222d59f9b25a7401973325ae383e700e127ecf989b',
    url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-0.8b-GGUF/resolve/10d3c105d746f24f3ea7e18b151fef77ef62a39b/openwhispr-text-edit-0.8b-v1-Q8_0.gguf',
  },
  'openwhispr-text-edit-2b-v1-q4_k_m': {
    title: 'OpenWhispr Text Edit 2B',
    kind: 'cleanup',
    bytes: 1_274_396_960,
    sha256: '2e5df29a27a68d005b2fc32cc65c879f36b0f3cedf1d38f2e82bc838b6723f98',
    url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-2b-GGUF/resolve/c4bd05d030210d4da0389a15e17e991e0d932c1b/openwhispr-text-edit-2b-v1-Q4_K_M.gguf',
  },
  'openwhispr-text-edit-4b-v1-q4_k_m': {
    title: 'OpenWhispr Text Edit 4B',
    kind: 'cleanup',
    bytes: 2_708_804_800,
    sha256: 'a277a013b8861eca54726d38bb5bfa81e1f6aebeb8318e0e73cec3e9a66bdc86',
    url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-4b-GGUF/resolve/eb4ff9bb5187ff4f2b29f2fd26b8d2096a773d80/openwhispr-text-edit-4b-v1-Q4_K_M.gguf',
  },
  'qwen-small': {
    title: 'Qwen 0.5B',
    kind: 'text',
    bytes: 491400032,
    sha256: '74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db',
    url: 'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf',
  },
  'qwen-balanced': {
    title: 'Qwen3 1.7B',
    kind: 'text',
    bytes: 1107409472,
    sha256: 'b139949c5bd74937ad8ed8c8cf3d9ffb1e99c866c823204dc42c0d91fa181897',
    url: 'https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/d7f544eead698dbd1f15126ef60b45a1e1933222/Qwen3-1.7B-Q4_K_M.gguf',
  },
  'qwen35-2b': {
    title: 'Qwen3.5 2B',
    kind: 'text',
    bytes: 1280835840,
    sha256: 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
    url: 'https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf',
  },
} as const;
export type AndroidModelId = keyof typeof ANDROID_MODELS;

const GIB = 1024 ** 3;
// 8 GB phones report ~7.2–7.7 GiB usable totalMem; 12 GB+ phones report ~10.8–11.5 GiB.
export const EIGHT_GB_THRESHOLD_BYTES = 7.2 * GIB;
export const TWELVE_GB_THRESHOLD_BYTES = 10.8 * GIB;

export function readTotalMemoryBytes(): number | null {
  try {
    const direct = AndroidDictation?.getTotalMemoryBytes?.();
    if (typeof direct === 'number' && direct > 0) return direct;
    const profile = AndroidDictation?.getDeviceProfile?.();
    if (typeof profile?.totalMemoryBytes === 'number' && profile.totalMemoryBytes > 0)
      return profile.totalMemoryBytes;
  } catch {
    // Unavailable when native dictation is mocked or unlinked.
  }
  return null;
}

/**
 * The cleanup model used on every phone until someone picks one: the smallest OpenWhispr Text Edit
 * download (810 MB), matching `DEFAULT_TEXT_MODEL` (`qwen-small`). `recommendedCleanupModel()`
 * badges 2B on 8 GB+ phones in the picker without forcing the larger download upfront.
 */
export const DEFAULT_CLEANUP_MODEL = 'openwhispr-text-edit-0.8b-v1-q8_0' as const;

export function defaultCleanupModel(_totalMemBytes?: number | null): AndroidTextEditModelId {
  return DEFAULT_CLEANUP_MODEL;
}

export function recommendedCleanupModel(
  totalMemBytes: number | null | undefined = readTotalMemoryBytes(),
): AndroidTextEditModelId {
  return typeof totalMemBytes === 'number' && totalMemBytes >= EIGHT_GB_THRESHOLD_BYTES
    ? 'openwhispr-text-edit-2b-v1-q4_k_m'
    : DEFAULT_CLEANUP_MODEL;
}

/**
 * The text model used for Assistant and Note formatting until someone picks one: the smallest, so
 * trying On device is a quick download. Qwen3.5 2B is the Recommended pick in the list for better
 * quality. People who already have Qwen3 1.7B keep it (see `keepDownloadedTextModel`).
 */
export const DEFAULT_TEXT_MODEL = 'qwen-small' as const;

export function modelSupported(
  id: AndroidModelId,
  totalMemBytes: number | null | undefined = undefined,
): boolean {
  if (id.startsWith('moonshine-')) return Number(Platform.Version) >= 26;
  if (id === 'openwhispr-text-edit-4b-v1-q4_k_m') {
    const ram = totalMemBytes === undefined ? readTotalMemoryBytes() : totalMemBytes;
    return typeof ram === 'number' && ram >= TWELVE_GB_THRESHOLD_BYTES;
  }
  return true;
}

export function modelBytes(id: AndroidModelId): number {
  const entry = ANDROID_MODELS[id];
  if ('archive' in entry) return entry.archive.bytes;
  if ('files' in entry) return entry.files.reduce((sum, file) => sum + file.bytes, 0);
  return entry.bytes;
}

export const useModelDownloads = create<{ progress: Partial<Record<AndroidModelId, number>> }>(
  () => ({ progress: {} }),
);
function publishProgress(id: AndroidModelId, fraction?: number) {
  useModelDownloads.setState((state) => {
    const progress = { ...state.progress };
    if (fraction === undefined) delete progress[id];
    else progress[id] = fraction;
    return { progress };
  });
}
const active = new Map<AndroidModelId, DownloadJob>();
const verifiedFiles = new Map<string, { modified: number; sha256: string }>();

export function modelPath(id: AndroidModelId): string {
  const kind = ANDROID_MODELS[id].kind;
  return `${FileSystem.documentDirectory}android-models/${id}${kind === 'text' || kind === 'cleanup' ? '.gguf' : ''}`;
}

function filesFor(id: AndroidModelId) {
  if (id === 'parakeet-v3')
    return ANDROID_MODELS[id].files.map((file) => ({
      ...file,
      url: `https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8/resolve/2bda32ec70b097a55adaa07d9a7173915b43cc78/${file.name}`,
      destination: `${modelPath(id)}/${file.name}`,
    }));
  const model = ANDROID_MODELS[id];
  if ('files' in model)
    return model.files.map((file) => ({ ...file, destination: `${modelPath(id)}/${file.name}` }));
  return [{ ...model, destination: modelPath(id) }];
}

export async function modelReady(id: AndroidModelId): Promise<boolean> {
  if (!(id in ANDROID_MODELS) || !modelSupported(id)) return false;
  for (const file of filesFor(id)) {
    const info = await FileSystem.getInfoAsync(file.destination);
    if (!info.exists || info.isDirectory || info.size !== file.bytes) return false;
    const cached = verifiedFiles.get(file.destination);
    if (cached?.modified === info.modificationTime && cached?.sha256 === file.sha256) continue;
    if ((await AndroidDictation!.sha256(file.destination)) !== file.sha256) {
      verifiedFiles.delete(file.destination);
      return false;
    }
    verifiedFiles.set(file.destination, { modified: info.modificationTime, sha256: file.sha256 });
  }
  return true;
}

const MANIFEST_PING_TIMEOUT_MS = 3_000;

function pingModelManifest(manifestUrl: string | undefined): void {
  if (!manifestUrl || typeof fetch !== 'function') return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MANIFEST_PING_TIMEOUT_MS);
  if (typeof (timer as { unref?: () => void }).unref === 'function') {
    (timer as { unref: () => void }).unref();
  }
  void fetch(manifestUrl, {
    method: 'GET',
    credentials: 'omit',
    signal: controller.signal,
  })
    .catch(() => undefined)
    .finally(() => clearTimeout(timer));
}

const CONNECTION_LOST =
  /connection abort|connection reset|failed to connect|unable to resolve host|network is unreachable|network request failed|sockettimeout|timed out/i;

function mapTransferError(error: unknown, cancelled: boolean): never {
  if (cancelled) throw new Error(i18n.t('downloadCancelled'));
  if (error instanceof Error && /\bENOSPC\b|no space left on device/i.test(error.message))
    throw new Error(i18n.t('downloadStorage'));
  if (error instanceof Error && CONNECTION_LOST.test(error.message))
    throw new Error(i18n.t('downloadConnection'));
  throw error;
}

function appOnScreen(): Promise<void> {
  if (AppState.currentState !== 'background') return Promise.resolve();
  return new Promise((resolve) => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') return;
      subscription.remove();
      resolve();
    });
  });
}

type DownloadJob = { download?: FileSystem.DownloadResumable; cancelled: boolean };

/**
 * Downloads `url` to `temporary`. Android cuts the network seconds after the app leaves the
 * screen, so a connection lost that way continues from the bytes on disk once the app is back.
 */
async function transferFile(
  job: DownloadJob,
  url: string,
  temporary: string,
  onBytes: (written: number) => void,
): Promise<void> {
  let written = 0;
  for (;;) {
    if (job.cancelled) throw new Error(i18n.t('downloadCancelled'));
    let leftScreen = AppState.currentState === 'background';
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') leftScreen = true;
    });
    try {
      job.download = FileSystem.createDownloadResumable(
        url,
        temporary,
        {},
        (event) => onBytes(event.totalBytesWritten),
        written ? String(written) : undefined,
      );
      const response = await (written ? job.download.resumeAsync() : job.download.downloadAsync());
      if (job.cancelled || !response) throw new Error(i18n.t('downloadCancelled'));
      if (response.status !== (written ? 206 : 200))
        throw new Error(i18n.t('downloadFailed', { status: response.status }));
      return;
    } catch (error) {
      const lost = error instanceof Error && CONNECTION_LOST.test(error.message);
      if (job.cancelled || !leftScreen || !lost) mapTransferError(error, job.cancelled);
    } finally {
      subscription.remove();
    }
    await appOnScreen();
    const partial = await FileSystem.getInfoAsync(temporary);
    written = partial.exists ? partial.size : 0;
  }
}

const downloads = new Map<AndroidModelId, Promise<void>>();
/** The download of this model running now, whoever started it (the launch prefetch included). */
export function androidModelDownload(id: AndroidModelId): Promise<void> | undefined {
  return downloads.get(id);
}
export function downloadAndroidModel(
  id: AndroidModelId,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  const run = downloadModelFiles(id, onProgress);
  // Busy: `run` rejects without touching the download already running.
  if (downloads.has(id)) return run;
  const tracked = run.finally(() => {
    if (downloads.get(id) === tracked) downloads.delete(id);
  });
  downloads.set(id, tracked);
  return tracked;
}

async function filesIntactOnDisk(id: AndroidModelId): Promise<boolean> {
  for (const file of filesFor(id)) {
    const existing = await FileSystem.getInfoAsync(file.destination);
    if (
      !existing.exists ||
      existing.isDirectory ||
      existing.size !== file.bytes ||
      (await AndroidDictation!.sha256(file.destination)) !== file.sha256
    ) {
      return false;
    }
  }
  return true;
}

async function downloadModelFiles(
  id: AndroidModelId,
  onProgress?: (fraction: number) => void,
): Promise<void> {
  if (!modelSupported(id))
    throw new Error(
      id.startsWith('moonshine-')
        ? i18n.t('moonshineAndroidVersion')
        : 'This model requires 12 GB+ of RAM.',
    );
  if (active.has(id)) throw new Error(i18n.t('downloadBusy'));
  const job: DownloadJob = { cancelled: false };
  active.set(id, job);
  activateKeepAwakeAsync(id).catch(() => undefined);
  const elapsed = startTimer();
  // The debug log gets the 25 % steps only, not every progress event.
  let loggedStep = 0;
  let checksum: 'ok' | 'bad' | undefined;
  const totalBytes = modelBytes(id);
  const progress = (fraction: number) => {
    publishProgress(id, fraction);
    onProgress?.(fraction);
    const step = Math.floor(fraction * 4);
    if (step > loggedStep && step < 4) {
      loggedStep = step;
      dlog.info('model', 'download.progress', { model: id, percent: step * 25, ms: elapsed() });
    }
  };
  dlog.info('model', 'download.start', { model: id, bytes: totalBytes });
  progress(0);
  let completed = 0;
  try {
    const entry = ANDROID_MODELS[id];
    if ('archive' in entry) {
      const { archive } = entry;
      if (job.cancelled) throw new Error(i18n.t('downloadCancelled'));
      if (await filesIntactOnDisk(id)) {
        completed = archive.bytes;
        progress(1);
        dlog.info('model', 'download.done', {
          model: id,
          bytes: completed,
          ms: elapsed(),
          checksum: 'ok',
        });
        return;
      }
      for (const file of filesFor(id)) verifiedFiles.delete(file.destination);
      const dir = modelPath(id);
      const temporary = `${dir}.tar.bz2.part`;
      await FileSystem.deleteAsync(temporary, { idempotent: true });
      const unpackedBytes = entry.files.reduce((sum, file) => sum + file.bytes, 0);
      if ((await FileSystem.getFreeDiskStorageAsync()) < (archive.bytes + unpackedBytes) * 1.15)
        throw new Error(i18n.t('downloadStorage'));
      await FileSystem.makeDirectoryAsync(dir.slice(0, dir.lastIndexOf('/')), {
        intermediates: true,
      });
      try {
        await transferFile(job, archive.url, temporary, (written) =>
          progress(Math.min(0.95, written / archive.bytes)),
        );
        const info = await FileSystem.getInfoAsync(temporary);
        if (
          !info.exists ||
          info.isDirectory ||
          info.size !== archive.bytes ||
          (await AndroidDictation!.sha256(temporary)) !== archive.sha256
        ) {
          checksum = 'bad';
          throw new Error(i18n.t('downloadVerification'));
        }
        checksum = 'ok';
        if (job.cancelled) throw new Error(i18n.t('downloadCancelled'));
        progress(0.98);
        await AndroidDictation!.extractTarBz2(temporary, dir).catch(async (error: unknown) => {
          if (job.cancelled) {
            await FileSystem.deleteAsync(dir, { idempotent: true });
            throw new Error(i18n.t('downloadCancelled'));
          }
          throw error;
        });
        await FileSystem.deleteAsync(temporary, { idempotent: true });
        if (job.cancelled) {
          await FileSystem.deleteAsync(dir, { idempotent: true });
          throw new Error(i18n.t('downloadCancelled'));
        }
        if (!(await modelReady(id))) {
          checksum = 'bad';
          await FileSystem.deleteAsync(dir, { idempotent: true });
          throw new Error(i18n.t('downloadVerification'));
        }
        completed = archive.bytes;
        progress(1);
        pingModelManifest(archive.manifestUrl);
      } finally {
        job.download = undefined;
        await FileSystem.deleteAsync(temporary, { idempotent: true });
      }
    } else {
      for (const file of filesFor(id)) {
        if (job.cancelled) throw new Error(i18n.t('downloadCancelled'));
        const existing = await FileSystem.getInfoAsync(file.destination);
        if (
          existing.exists &&
          !existing.isDirectory &&
          existing.size === file.bytes &&
          (await AndroidDictation!.sha256(file.destination)) === file.sha256
        ) {
          completed += file.bytes;
          progress(completed / totalBytes);
          continue;
        }
        verifiedFiles.delete(file.destination);
        const temporary = `${file.destination}.part`;
        // A process interruption can leave this file occupying the space needed for a retry.
        await FileSystem.deleteAsync(temporary, { idempotent: true });
        if ((await FileSystem.getFreeDiskStorageAsync()) < file.bytes * 1.15)
          throw new Error(i18n.t('downloadStorage'));
        await FileSystem.makeDirectoryAsync(
          file.destination.slice(0, file.destination.lastIndexOf('/')),
          { intermediates: true },
        );
        try {
          await transferFile(job, (file as { url: string }).url, temporary, (written) =>
            progress(Math.min(0.98, (completed + written) / totalBytes)),
          );
          const info = await FileSystem.getInfoAsync(temporary);
          if (
            !info.exists ||
            info.isDirectory ||
            info.size !== file.bytes ||
            (await AndroidDictation!.sha256(temporary)) !== file.sha256
          ) {
            checksum = 'bad';
            throw new Error(i18n.t('downloadVerification'));
          }
          checksum = 'ok';
          if (job.cancelled) throw new Error(i18n.t('downloadCancelled'));
          await FileSystem.moveAsync({ from: temporary, to: file.destination });
          completed += file.bytes;
          progress(completed / totalBytes);
        } finally {
          job.download = undefined;
          await FileSystem.deleteAsync(temporary, { idempotent: true });
        }
      }
    }
    dlog.info('model', 'download.done', {
      model: id,
      bytes: completed,
      ms: elapsed(),
      checksum: checksum ?? 'ok',
    });
  } catch (error) {
    dlog.failure('model', 'download.failed', error, {
      model: id,
      bytes: completed,
      ms: elapsed(),
      checksum,
      cancelled: job.cancelled,
    });
    throw error;
  } finally {
    active.delete(id);
    deactivateKeepAwake(id).catch(() => undefined);
    publishProgress(id);
  }
}

export async function cancelAndroidDownload(id: AndroidModelId): Promise<void> {
  const job = active.get(id);
  if (!job) return;
  job.cancelled = true;
  if ('archive' in ANDROID_MODELS[id]) {
    AndroidDictation?.cancelExtractTarBz2?.(modelPath(id));
  }
  await job.download?.pauseAsync();
}

export async function removeAndroidModel(id: AndroidModelId): Promise<void> {
  if (active.has(id)) throw new Error(i18n.t('downloadBusy'));
  await withAndroidInference(async () => {
    const kind = ANDROID_MODELS[id].kind;
    if (kind === 'text' || kind === 'cleanup') {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { LocalTextModel } = require('./LocalTextModel') as typeof import('./LocalTextModel');
      await LocalTextModel.release();
    } else if (kind === 'speech') {
      if (id.startsWith('moonshine-')) await AndroidDictation!.releaseMoonshine();
      else await AndroidDictation!.releaseParakeet();
    }
    for (const file of filesFor(id)) verifiedFiles.delete(file.destination);
    await FileSystem.deleteAsync(modelPath(id), { idempotent: true });
  });
  dlog.info('model', 'deleted', { model: id });
}
