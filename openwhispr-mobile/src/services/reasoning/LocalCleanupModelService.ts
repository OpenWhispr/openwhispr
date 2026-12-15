import { AppState, NativeModules, Platform, TurboModuleRegistry } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import {
  EIGHT_GB_DEVICE_THRESHOLD_BYTES,
  isLocalCleanupGgufEnabled,
  LOCAL_CLEANUP_MODEL_KEYS,
  LOCAL_CLEANUP_MODEL_SPECS,
  selectLocalCleanupEngine,
  type LocalCleanupAvailability,
  type LocalCleanupChoice,
  type LocalCleanupModelKey,
  type LocalCleanupModelSpec,
  type LocalCleanupOptionKey,
} from '@/lib/localCleanupCatalog';
import { getLocalReasoningReadiness } from '@/lib/localReasoning';
import {
  assertPlausibleCleanupOutput,
  assertValidCleanupOutput,
  hasSpokenContent,
} from '@/lib/cleanupOutput';
import { joinTextSegments, splitAtSentenceEnds } from '@/lib/splitAtSentenceEnds';
import {
  DownloadCancelledError,
  downloadResumableFile,
  readStagedPartialBytes,
  type DownloadRun,
} from '@/services/transcription/resumableModelDownloader';
import { buildTunedCleanupPrompt, stripThinkingTags } from './buildProviderPrompt';
import type { LlamaContext, NativeCompletionResult } from 'llama.rn';
import type { ReasoningRequest, ReasoningResponse } from '@/types';

type LlamaRnModule = Pick<typeof import('llama.rn'), 'initLlama'>;
type LlamaContextLike = Pick<LlamaContext, 'completion' | 'stopCompletion' | 'release'>;

type ParakeetASRModuleLike = {
  isAvailable: () => boolean;
  deviceInfo: () => Promise<{ totalMemoryBytes?: number }>;
  verifyFileSha256?: (
    filePath: string,
    expectedSha256: string,
    expectedBytes?: number,
  ) => Promise<void>;
  cleanupModelsDirectory?: () => Promise<string | null>;
  existingCleanupModelsDirectory?: () => Promise<string | null>;
  existingCleanupModelsDirectories?: () => Promise<string[]>;
};

let llamaModule: LlamaRnModule | null | undefined;

function getLlamaModule(): LlamaRnModule | null {
  if (llamaModule !== undefined) return llamaModule;
  try {
    const mod = require('llama.rn') as LlamaRnModule | undefined;
    llamaModule = mod && typeof mod.initLlama === 'function' ? mod : null;
  } catch {
    llamaModule = null;
  }
  return llamaModule;
}

function getParakeetModule(): ParakeetASRModuleLike | null {
  try {
    const mod = require('../../../modules/parakeet-asr/src') as {
      ParakeetASR?: ParakeetASRModuleLike;
    };
    return mod.ParakeetASR ?? null;
  } catch {
    return null;
  }
}

const MAX_CHUNK_WORDS = 600;
const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const BACKGROUND_CPU_IDLE_UNLOAD_MS = 60 * 1000;
const CONTEXT_SIZE = 4096;
const BATCH_SIZE = 512;
// Chat-template tokens around the system and user messages.
const TEMPLATE_TOKENS = 64;
const MIN_CHUNK_TOKENS = 256;

const activeDownloadRuns = new Map<LocalCleanupModelKey, DownloadRun>();

function calculateMaxTokens(textLength: number): number {
  return Math.max(512, Math.min(textLength * 2, 2048));
}

// An upper bound, not a count: scripts outside ASCII run up to about a token a character, ASCII
// about one per three.
function estimateTokens(text: string): number {
  const nonAscii = text.match(/[\u0080-\uFFFF]/g)?.length ?? 0;
  return nonAscii + Math.ceil((text.length - nonAscii) / 3);
}

// A part and its cleaned copy, which is about as long, must fit the context beside the system
// prompt. English keeps the 600-word part; token-dense scripts get shorter ones.
function maxChunkChars(text: string, systemPrompt: string): number {
  const chunkTokens = Math.max(
    MIN_CHUNK_TOKENS,
    Math.floor((CONTEXT_SIZE - estimateTokens(systemPrompt) - TEMPLATE_TOKENS) / 2),
  );
  const tokensPerChar = Math.max(1, estimateTokens(text)) / Math.max(1, text.length);
  return Math.min(MAX_CHUNK_WORDS * 6, Math.max(1, Math.floor(chunkTokens / tokensPerChar)));
}

function markNonRetryable(err: unknown): Error {
  if (err instanceof Error) {
    return Object.assign(err, { retryable: false });
  }
  return Object.assign(new Error(String(err)), { retryable: false });
}

function createAbortError(): Error {
  const err = new Error('Cleanup cancelled.');
  err.name = 'AbortError';
  return Object.assign(err, { retryable: false });
}

function legacyCleanupModelsDir(): string | null {
  const docDir = FileSystem.documentDirectory;
  if (!docDir) return null;
  return `${docDir.replace(/\/$/, '')}/cleanup-models`;
}

async function getCleanupModelsDir(): Promise<string | null> {
  if (Platform.OS === 'ios') {
    const parakeet = getParakeetModule();
    if (parakeet?.isAvailable() && typeof parakeet.cleanupModelsDirectory === 'function') {
      try {
        const nativeDir = await parakeet.cleanupModelsDirectory();
        if (typeof nativeDir === 'string' && nativeDir.length > 0) {
          const trimmed = nativeDir.replace(/\/$/, '');
          return trimmed.startsWith('file://') ? trimmed : `file://${trimmed}`;
        }
      } catch {
        // Fall through to documentDirectory fallback.
      }
    }
  }
  return legacyCleanupModelsDir();
}

async function getExistingCleanupDirs(): Promise<string[]> {
  const dirs: string[] = [];
  const pushNormalized = (raw: string | null | undefined): void => {
    if (typeof raw !== 'string' || raw.length === 0) return;
    const trimmed = raw.replace(/\/$/, '');
    const uri = trimmed.startsWith('file://') ? trimmed : `file://${trimmed}`;
    if (!dirs.includes(uri)) {
      dirs.push(uri);
    }
  };
  if (Platform.OS === 'ios') {
    const parakeet = getParakeetModule();
    if (parakeet?.isAvailable()) {
      try {
        if (typeof parakeet.existingCleanupModelsDirectories === 'function') {
          const nativeDirs = await parakeet.existingCleanupModelsDirectories();
          for (const nativeDir of nativeDirs) {
            pushNormalized(nativeDir);
          }
        } else {
          const lookup =
            typeof parakeet.existingCleanupModelsDirectory === 'function'
              ? parakeet.existingCleanupModelsDirectory
              : typeof parakeet.cleanupModelsDirectory === 'function'
                ? parakeet.cleanupModelsDirectory
                : null;
          if (lookup) {
            pushNormalized(await lookup());
          }
        }
      } catch {
        // Ignore native lookup failure; still inspect legacy Documents directory below.
      }
    }
  }
  pushNormalized(legacyCleanupModelsDir());
  return dirs;
}

function cleanupUnavailableMessage(): string {
  return isLocalCleanupGgufEnabled()
    ? 'On-device cleanup models require a native iOS or Android build.'
    : 'On-device cleanup models are currently unavailable.';
}

let orphanedStagedSwept = false;

function modelFileUri(dir: string, key: LocalCleanupModelKey): string {
  return `${dir}/${LOCAL_CLEANUP_MODEL_SPECS[key].fileName}`;
}

function stagingFileUri(dir: string, key: LocalCleanupModelKey): string {
  return `${modelFileUri(dir, key)}.downloading`;
}

async function migrateLegacyModelIfNeeded(
  key: LocalCleanupModelKey,
  targetDir: string,
): Promise<boolean> {
  const legacyDir = legacyCleanupModelsDir();
  if (!legacyDir || legacyDir === targetDir) return false;
  const legacyUri = modelFileUri(legacyDir, key);
  try {
    const legacyInfo = await FileSystem.getInfoAsync(legacyUri);
    if (!legacyInfo.exists || legacyInfo.size !== LOCAL_CLEANUP_MODEL_SPECS[key].sizeBytes) {
      return false;
    }
    await FileSystem.makeDirectoryAsync(targetDir, { intermediates: true });
    await FileSystem.moveAsync({ from: legacyUri, to: modelFileUri(targetDir, key) });
    return true;
  } catch {
    try {
      const migratedInfo = await FileSystem.getInfoAsync(modelFileUri(targetDir, key));
      return migratedInfo.exists && migratedInfo.size === LOCAL_CLEANUP_MODEL_SPECS[key].sizeBytes;
    } catch {
      return false;
    }
  }
}

async function verifyStagedFileIntegrity(
  stagedUri: string,
  spec: LocalCleanupModelSpec,
): Promise<void> {
  const parakeet = getParakeetModule();
  if (!parakeet?.isAvailable() || typeof parakeet.verifyFileSha256 !== 'function') {
    return;
  }
  try {
    await parakeet.verifyFileSha256(stagedUri, spec.sha256, spec.sizeBytes);
  } catch (error) {
    await FileSystem.deleteAsync(stagedUri, { idempotent: true }).catch(() => undefined);
    const detail = error instanceof Error && error.message ? `: ${error.message}` : '';
    throw Object.assign(
      new Error(`Downloaded model "${spec.title}" failed integrity verification${detail}.`),
      { code: 'MODEL_INTEGRITY_ERROR', retryable: false },
    );
  }
}

let cachedDeviceMemoryBytes: number | undefined;

export async function getDeviceTotalMemoryBytes(): Promise<number | null> {
  try {
    const parakeet = getParakeetModule();
    if (!parakeet?.isAvailable()) {
      return null;
    }
    if (cachedDeviceMemoryBytes !== undefined) return cachedDeviceMemoryBytes;
    const info = await parakeet.deviceInfo();
    if (typeof info.totalMemoryBytes === 'number' && info.totalMemoryBytes > 0) {
      cachedDeviceMemoryBytes = info.totalMemoryBytes;
      return cachedDeviceMemoryBytes;
    }
    return null;
  } catch {
    return null;
  }
}

export async function resolveLocalCleanupChoice(
  picked?: LocalCleanupOptionKey,
  options?: { refreshAppleReadiness?: boolean },
): Promise<{
  choice: LocalCleanupChoice;
  availability: LocalCleanupAvailability;
  appleReadiness: Awaited<ReturnType<typeof getLocalReasoningReadiness>>;
}> {
  const llamaSupported = LocalCleanupModelService.isAvailable();
  const [downloaded, appleReadiness, totalMemoryBytes] = await Promise.all([
    llamaSupported
      ? LocalCleanupModelService.getDownloadedMap()
      : Promise.resolve(
          Object.fromEntries(LOCAL_CLEANUP_MODEL_KEYS.map((key) => [key, false])) as Record<
            LocalCleanupModelKey,
            boolean
          >,
        ),
    getLocalReasoningReadiness(options?.refreshAppleReadiness ? { refresh: true } : undefined),
    llamaSupported ? getDeviceTotalMemoryBytes() : Promise.resolve(null),
  ]);
  const availability: LocalCleanupAvailability = {
    llamaSupported,
    downloaded,
    appleFmReady: appleReadiness.status === 'ready',
    totalMemoryBytes,
  };
  return { choice: selectLocalCleanupEngine(availability, picked), availability, appleReadiness };
}

export class LocalCleanupModelService {
  private static context: LlamaContextLike | null = null;
  private static loadedModelId: LocalCleanupModelKey | null = null;
  private static loadedWithGpu = false;
  private static initializingGpu = false;
  private static completionInFlight = false;
  private static gpuBackgroundAborted = false;
  private static warmedPromptKey: string | null = null;
  private static prewarmEpoch = 0;
  private static prewarmInFlight = false;
  private static activeCleanups = 0;
  private static operationChain: Promise<unknown> = Promise.resolve();
  private static idleTimer: ReturnType<typeof setTimeout> | null = null;
  private static appStateSub: { remove: () => void } | null = null;
  private static memoryWarningSub: { remove: () => void } | null = null;

  private static runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationChain.then(operation, operation);
    this.operationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  static isAvailable(): boolean {
    if (!isLocalCleanupGgufEnabled()) return false;
    const nativeLinked =
      Boolean(TurboModuleRegistry?.get?.('RNLlama')) || Boolean(NativeModules?.RNLlama);
    return nativeLinked && getLlamaModule() !== null;
  }

  static async isModelDownloaded(key: LocalCleanupModelKey): Promise<boolean> {
    const dir = await getCleanupModelsDir();
    if (!dir) return false;
    try {
      const info = await FileSystem.getInfoAsync(modelFileUri(dir, key));
      if (info.exists) {
        return info.size === LOCAL_CLEANUP_MODEL_SPECS[key].sizeBytes;
      }
      return await migrateLegacyModelIfNeeded(key, dir);
    } catch {
      return false;
    }
  }

  static async getDownloadedMap(): Promise<Record<LocalCleanupModelKey, boolean>> {
    const results = await Promise.all(
      LOCAL_CLEANUP_MODEL_KEYS.map(
        async (key) => [key, await this.isModelDownloaded(key)] as const,
      ),
    );
    return Object.fromEntries(results) as Record<LocalCleanupModelKey, boolean>;
  }

  static async stagedDownloadBytes(key: LocalCleanupModelKey): Promise<number> {
    const dirs = await getExistingCleanupDirs();
    let best = 0;
    for (const dir of dirs) {
      const bytes = await readStagedPartialBytes(stagingFileUri(dir, key)).catch(() => 0);
      if (bytes > best) best = bytes;
    }
    return best;
  }

  /**
   * Removes any interrupted `.gguf.downloading` (and `.partial`/`.partial.parts`) staging files
   * left on disk while GGUF cleanup is gated off (no GGUF download can resume while disabled, so
   * leaving them strands up to ~2.7 GB).
   */
  static async clearOrphanedStagedDownloads(): Promise<void> {
    if (isLocalCleanupGgufEnabled()) return;
    const dirs = await getExistingCleanupDirs();
    await Promise.all(
      dirs.flatMap((folder) =>
        LOCAL_CLEANUP_MODEL_KEYS.flatMap((key) => {
          const staged = stagingFileUri(folder, key);
          return [staged, `${staged}.partial`, `${staged}.partial.parts`].map((uri) =>
            FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined),
          );
        }),
      ),
    );
    orphanedStagedSwept = true;
  }

  /**
   * Read-only inspection of actual on-disk bytes for any legacy `.gguf` files (including truncated
   * or older-revision files) across both storage directories, without creating directories or
   * moving files. Returns all zeros when GGUF cleanup is enabled on this platform.
   */
  static async getLegacyCleanupFileSizes(): Promise<Record<LocalCleanupModelKey, number>> {
    const empty: Record<LocalCleanupModelKey, number> = {
      'openwhispr-text-edit-0.8b-v1-q8_0': 0,
      'openwhispr-text-edit-2b-v1-q4_k_m': 0,
      'openwhispr-text-edit-4b-v1-q4_k_m': 0,
    };
    if (isLocalCleanupGgufEnabled()) return empty;
    const dirs = await getExistingCleanupDirs();
    if (dirs.length === 0) return empty;
    const totals: Record<LocalCleanupModelKey, number> = { ...empty };
    await Promise.all(
      dirs.flatMap((folder) =>
        LOCAL_CLEANUP_MODEL_KEYS.map(async (key) => {
          try {
            const info = await FileSystem.getInfoAsync(modelFileUri(folder, key));
            if (info.exists && info.size > 0) {
              totals[key] += info.size;
            }
          } catch {
            // Ignore unreadable paths; best-effort storage scan.
          }
        }),
      ),
    );
    return totals;
  }

  /**
   * Total bytes occupied by previously downloaded GGUF files while GGUF cleanup is gated off.
   * Also cleans up any interrupted `.gguf.downloading` staging files once per session.
   */
  static async getLegacyCleanupStorageBytes(): Promise<number> {
    if (isLocalCleanupGgufEnabled()) return 0;
    if (!orphanedStagedSwept) {
      await this.clearOrphanedStagedDownloads().catch(() => undefined);
    }
    const sizes = await this.getLegacyCleanupFileSizes().catch(() => null);
    if (!sizes) return 0;
    return LOCAL_CLEANUP_MODEL_KEYS.reduce((sum, key) => sum + sizes[key], 0);
  }

  static async downloadModel(
    key: LocalCleanupModelKey,
    onProgress?: (progress: number) => void,
  ): Promise<void> {
    if (!this.isAvailable()) {
      throw Object.assign(new Error(cleanupUnavailableMessage()), {
        retryable: false,
      });
    }
    const current = activeDownloadRuns.get(key);
    if (current && !current.cancelled) {
      throw new Error('This model is already downloading.');
    }

    const spec = LOCAL_CLEANUP_MODEL_SPECS[key];
    const run: DownloadRun = { cancelled: false, resumable: null };
    activeDownloadRuns.set(key, run);

    try {
      const dir = await getCleanupModelsDir();
      if (!dir) {
        throw Object.assign(new Error('Local model storage directory is unavailable.'), {
          retryable: false,
        });
      }

      await FileSystem.makeDirectoryAsync(dir, { intermediates: true });
      const dest = modelFileUri(dir, key);
      const staged = stagingFileUri(dir, key);

      if (await this.isModelDownloaded(key)) {
        onProgress?.(1);
        return;
      }

      const stagedInfo = await FileSystem.getInfoAsync(staged).catch(() => null);
      if (stagedInfo?.exists) {
        if (stagedInfo.size === spec.sizeBytes) {
          try {
            await verifyStagedFileIntegrity(staged, spec);
            await FileSystem.deleteAsync(dest, { idempotent: true });
            await FileSystem.moveAsync({ from: staged, to: dest });
            onProgress?.(1);
            return;
          } catch {
            // Corrupt staged file was deleted by verifyStagedFileIntegrity; re-download cleanly.
          }
        } else {
          await FileSystem.deleteAsync(staged, { idempotent: true });
        }
      }

      await downloadResumableFile({
        run,
        remotePath: spec.fileName,
        url: spec.url,
        destination: staged,
        expectedSize: spec.sizeBytes,
        onBytes: (written) => {
          if (spec.sizeBytes > 0) {
            onProgress?.(Math.min(written / spec.sizeBytes, 1));
          }
        },
      });

      if (run.cancelled) throw new DownloadCancelledError();

      await verifyStagedFileIntegrity(staged, spec);
      if (run.cancelled) throw new DownloadCancelledError();
      await FileSystem.deleteAsync(dest, { idempotent: true });
      await FileSystem.moveAsync({ from: staged, to: dest });
      onProgress?.(1);
    } finally {
      if (activeDownloadRuns.get(key) === run) {
        activeDownloadRuns.delete(key);
      }
    }
  }

  static async cancelModelDownload(key: LocalCleanupModelKey): Promise<void> {
    const run = activeDownloadRuns.get(key);
    if (run) {
      run.cancelled = true;
      if (run.cancelNative) {
        await run.cancelNative().catch(() => undefined);
      }
      if (run.resumable) {
        await run.resumable.cancelAsync().catch(() => undefined);
      }
    }
    const dirs = await getExistingCleanupDirs();
    for (const dir of dirs) {
      const staged = stagingFileUri(dir, key);
      await FileSystem.deleteAsync(staged, { idempotent: true }).catch(() => undefined);
      await FileSystem.deleteAsync(`${staged}.partial`, { idempotent: true }).catch(
        () => undefined,
      );
      await FileSystem.deleteAsync(`${staged}.partial.parts`, { idempotent: true }).catch(
        () => undefined,
      );
    }
  }

  static async deleteModel(key: LocalCleanupModelKey): Promise<void> {
    this.cancelPrewarm();
    await this.runExclusive(async () => {
      if (this.loadedModelId === key) {
        await this.releaseContext();
      }
      const dirs = await getExistingCleanupDirs();
      for (const dir of dirs) {
        const staged = stagingFileUri(dir, key);
        await FileSystem.deleteAsync(modelFileUri(dir, key), { idempotent: true });
        await FileSystem.deleteAsync(staged, { idempotent: true });
        await FileSystem.deleteAsync(`${staged}.partial`, { idempotent: true });
        await FileSystem.deleteAsync(`${staged}.partial.parts`, { idempotent: true });
      }
    });
  }

  static async cleanup(): Promise<void> {
    this.cancelPrewarm();
    cachedDeviceMemoryBytes = undefined;
    orphanedStagedSwept = false;
    await this.runExclusive(() => this.releaseContext());
  }

  static cancelPrewarm(): void {
    this.prewarmEpoch += 1;
    if (this.prewarmInFlight && this.context) {
      this.context.stopCompletion().catch(() => undefined);
    }
  }

  // Loads the model and prefills the KV / DeltaNet prefix (`systemPrompt` + `<transcript>\n`)
  // on 8 GB+ foreground iOS devices; skipped on 4–6 GB phones to preserve speech Jetsam headroom.
  static async prewarm(
    modelId: LocalCleanupModelKey,
    systemPrompt?: string,
    options?: { totalMemoryBytes?: number | null },
  ): Promise<boolean> {
    if (!this.isAvailable() || !this.shouldUseMetalGpu() || this.activeCleanups > 0) {
      return false;
    }

    const epoch = this.prewarmEpoch;

    const totalMemoryBytes =
      options?.totalMemoryBytes !== undefined
        ? options.totalMemoryBytes
        : await getDeviceTotalMemoryBytes();
    if (
      typeof totalMemoryBytes === 'number' &&
      totalMemoryBytes > 0 &&
      totalMemoryBytes < EIGHT_GB_DEVICE_THRESHOLD_BYTES
    ) {
      return false;
    }

    if (epoch !== this.prewarmEpoch || !this.shouldUseMetalGpu() || this.activeCleanups > 0) {
      return false;
    }

    if (!(await this.isModelDownloaded(modelId))) {
      return false;
    }

    const trimmedSystem = systemPrompt?.trim() ?? '';
    const promptKey = `${modelId}\0${trimmedSystem}`;
    if (
      this.context &&
      this.loadedModelId === modelId &&
      this.loadedWithGpu &&
      (!trimmedSystem || this.warmedPromptKey === promptKey)
    ) {
      // The dictation this prewarm is for must not find the model unloaded by an older timer.
      this.scheduleIdleUnload();
      return true;
    }

    return this.runExclusive(async () => {
      if (epoch !== this.prewarmEpoch || !this.shouldUseMetalGpu() || this.activeCleanups > 0) {
        return false;
      }

      const ctx = await this.ensureLoaded(modelId, { allowCpuFallback: false });
      if (
        !ctx ||
        epoch !== this.prewarmEpoch ||
        !this.shouldUseMetalGpu() ||
        this.activeCleanups > 0
      ) {
        return false;
      }

      if (!trimmedSystem || this.warmedPromptKey === promptKey) {
        this.scheduleIdleUnload();
        return true;
      }

      this.clearIdleTimer();
      this.prewarmInFlight = true;
      try {
        await ctx.completion({
          messages: [
            { role: 'system', content: trimmedSystem },
            { role: 'user', content: '<transcript>\n' },
          ],
          temperature: 0,
          n_predict: 1,
          jinja: true,
          enable_thinking: false,
          chat_template_kwargs: { enable_thinking: false },
        });
        if (epoch === this.prewarmEpoch && this.loadedModelId === modelId) {
          this.warmedPromptKey = promptKey;
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        this.prewarmInFlight = false;
        if (this.context) {
          this.scheduleIdleUnload();
        }
      }
    });
  }

  static async cleanText(
    modelId: LocalCleanupModelKey,
    request: ReasoningRequest,
  ): Promise<ReasoningResponse> {
    if (!this.isAvailable()) {
      throw Object.assign(new Error(cleanupUnavailableMessage()), {
        retryable: false,
      });
    }

    // Increment synchronously before any await so concurrent prewarm() bails out immediately.
    this.activeCleanups += 1;
    this.cancelPrewarm();

    try {
      if (!(await this.isModelDownloaded(modelId))) {
        throw Object.assign(
          new Error(
            `Model "${LOCAL_CLEANUP_MODEL_SPECS[modelId].title}" is not available. Please download it first in Settings → AI Models → Text Cleanup.`,
          ),
          { code: 'LOCAL_MODEL_MISSING', retryable: false },
        );
      }

      return await this.runExclusive(async () => {
        if (request.signal?.aborted) {
          throw createAbortError();
        }

        let ctx = await this.ensureLoaded(modelId);
        if (!ctx) {
          throw Object.assign(new Error('Failed to load on-device cleanup model.'), {
            retryable: false,
          });
        }
        this.clearIdleTimer();

        const profile = buildTunedCleanupPrompt(request);
        const chunks = splitAtSentenceEnds(
          request.text,
          MAX_CHUNK_WORDS,
          maxChunkChars(request.text, profile.systemPrompt),
        );
        const cleanedParts: string[] = [];

        const onAbort = (): void => {
          this.context?.stopCompletion().catch(() => undefined);
        };
        request.signal?.addEventListener('abort', onAbort, { once: true });

        try {
          for (const part of chunks) {
            if (request.signal?.aborted) {
              throw createAbortError();
            }

            if (this.loadedWithGpu && !this.shouldUseMetalGpu()) {
              this.gpuBackgroundAborted = false;
              const cpuCtx = await this.ensureLoaded(modelId, { forceCpu: true });
              if (!cpuCtx) {
                throw Object.assign(new Error('Failed to load on-device cleanup model.'), {
                  retryable: false,
                });
              }
              ctx = cpuCtx;
            }

            const userContent = profile.buildUserContent(part);
            const maxTokens = request.maxTokens ?? calculateMaxTokens(part.length);

            let result: NativeCompletionResult;
            let retriedOnCpu = false;
            while (true) {
              const runningOnGpu = this.loadedWithGpu;
              this.gpuBackgroundAborted = false;
              this.completionInFlight = true;
              try {
                result = await ctx.completion({
                  messages: [
                    { role: 'system', content: profile.systemPrompt },
                    { role: 'user', content: userContent },
                  ],
                  temperature: request.temperature ?? 0,
                  n_predict: maxTokens,
                  jinja: true,
                  enable_thinking: false,
                  chat_template_kwargs: { enable_thinking: false },
                });
              } catch (err) {
                if (
                  runningOnGpu &&
                  !retriedOnCpu &&
                  !request.signal?.aborted &&
                  (this.gpuBackgroundAborted || !this.shouldUseMetalGpu())
                ) {
                  retriedOnCpu = true;
                  this.gpuBackgroundAborted = false;
                  await this.releaseContext();
                  const cpuCtx = await this.ensureLoaded(modelId, { forceCpu: true });
                  if (!cpuCtx) throw markNonRetryable(err);
                  ctx = cpuCtx;
                  continue;
                }
                console.warn('[LocalCleanupModel] completion failed', {
                  modelId,
                  mode: runningOnGpu ? 'gpu' : 'cpu',
                  error: err instanceof Error ? err.message : String(err),
                });
                throw markNonRetryable(err);
              } finally {
                this.completionInFlight = false;
              }

              if (request.signal?.aborted) {
                throw createAbortError();
              }

              if (
                runningOnGpu &&
                !retriedOnCpu &&
                (this.gpuBackgroundAborted || !this.shouldUseMetalGpu())
              ) {
                retriedOnCpu = true;
                this.gpuBackgroundAborted = false;
                await this.releaseContext();
                const cpuCtx = await this.ensureLoaded(modelId, { forceCpu: true });
                if (!cpuCtx) {
                  throw Object.assign(new Error('Failed to reload on-device cleanup model.'), {
                    retryable: false,
                  });
                }
                ctx = cpuCtx;
                continue;
              }
              break;
            }

            // Each of these ends the reply before the model finished it.
            if (
              result.stopped_limit ||
              result.context_full ||
              result.truncated ||
              result.interrupted
            ) {
              throw Object.assign(new Error('On-device cleanup output was truncated.'), {
                code: 'OUTPUT_TRUNCATED',
                retryable: false,
              });
            }

            const cleaned = stripThinkingTags(result.text ?? '');
            if (profile.isDefaultProfile) {
              assertPlausibleCleanupOutput(part, cleaned);
            }
            if (cleaned) {
              cleanedParts.push(cleaned);
            } else if (chunks.length > 1 && hasSpokenContent(part)) {
              cleanedParts.push(part.trim());
            }
          }

          const joined = joinTextSegments(cleanedParts);
          if (profile.isDefaultProfile && joined) {
            assertValidCleanupOutput(request.text, joined);
          }

          this.warmedPromptKey = `${modelId}\0${profile.systemPrompt.trim()}`;
          return {
            text: joined,
            model: modelId,
          };
        } finally {
          request.signal?.removeEventListener('abort', onAbort);
          if (!this.context) {
            // Context was already released (e.g. failed reload); nothing to retain or unload.
          } else if (!this.loadedWithGpu && AppState.currentState !== 'active') {
            const totalMemoryBytes = await getDeviceTotalMemoryBytes();
            const hasAmpleRam =
              modelId !== 'openwhispr-text-edit-4b-v1-q4_k_m' &&
              typeof totalMemoryBytes === 'number' &&
              totalMemoryBytes >= EIGHT_GB_DEVICE_THRESHOLD_BYTES;
            if (hasAmpleRam) {
              this.scheduleIdleUnload(BACKGROUND_CPU_IDLE_UNLOAD_MS);
            } else {
              await this.releaseContext();
            }
          } else {
            this.scheduleIdleUnload();
          }
        }
      });
    } finally {
      this.activeCleanups = Math.max(0, this.activeCleanups - 1);
    }
  }

  private static shouldUseMetalGpu(): boolean {
    if (Platform.OS !== 'ios') return false;
    // iOS 26 terminates background Metal compute work with SIGABRT; only offload layers to GPU
    // while the app is active in the foreground.
    return AppState.currentState === 'active';
  }

  private static async ensureLoaded(
    modelId: LocalCleanupModelKey,
    options?: { forceCpu?: boolean; allowCpuFallback?: boolean },
  ): Promise<LlamaContextLike | null> {
    const wantGpu = !options?.forceCpu && this.shouldUseMetalGpu();
    if (this.context && this.loadedModelId === modelId && this.loadedWithGpu === wantGpu) {
      return this.context;
    }

    await this.releaseContext();
    const llama = getLlamaModule();
    if (!llama) {
      throw Object.assign(new Error('llama.rn native module is unavailable.'), {
        retryable: false,
      });
    }

    const dir = await getCleanupModelsDir();
    if (!dir) {
      throw Object.assign(new Error('Local model storage directory is unavailable.'), {
        retryable: false,
      });
    }

    this.ensureAppStateListener();
    this.gpuBackgroundAborted = false;
    if (wantGpu) {
      this.initializingGpu = true;
    }

    let ctx: LlamaContextLike;
    try {
      ctx = await llama.initLlama({
        model: modelFileUri(dir, modelId),
        n_ctx: CONTEXT_SIZE,
        n_batch: BATCH_SIZE,
        n_ubatch: BATCH_SIZE,
        n_parallel: 1,
        n_gpu_layers: wantGpu ? 99 : 0,
        no_gpu_devices: !wantGpu,
        // llama.rn defaults Apple CPU threads to common_cpu_get_num_math() / 2, which yields 1
        // thread on 2-P-core iPhones. Use 2 threads on iOS CPU (both P-cores, avoiding E-core
        // barrier stalls) and keep extra buffer types (AMX_INT8 / CPU_REPACK) enabled in the main
        // app where RAM allows it.
        ...(Platform.OS === 'ios' && !wantGpu ? { n_threads: 2 } : {}),
        state_cache_budget_mb: wantGpu ? 160 : 64,
        use_mmap: true,
        use_mlock: false,
        flash_attn_type: wantGpu ? 'auto' : 'off',
        cache_type_k: wantGpu ? 'q8_0' : 'f16',
        cache_type_v: wantGpu ? 'q8_0' : 'f16',
      });
    } catch (err) {
      if (!this.context) {
        this.removeAppStateListeners();
      }
      console.warn('[LocalCleanupModel] initLlama failed', {
        modelId,
        mode: wantGpu ? 'gpu' : 'cpu',
        error: err instanceof Error ? err.message : String(err),
      });
      throw markNonRetryable(err);
    } finally {
      if (wantGpu) {
        this.initializingGpu = false;
      }
    }

    if (wantGpu && (!this.shouldUseMetalGpu() || this.gpuBackgroundAborted)) {
      await ctx.release().catch(() => undefined);
      this.gpuBackgroundAborted = false;
      if (options?.allowCpuFallback === false) {
        if (!this.context) {
          this.removeAppStateListeners();
        }
        return null;
      }
      return this.ensureLoaded(modelId, { forceCpu: true });
    }

    this.context = ctx;
    this.loadedModelId = modelId;
    this.loadedWithGpu = wantGpu;
    this.warmedPromptKey = null;
    return ctx;
  }

  private static ensureAppStateListener(): void {
    if (!this.appStateSub) {
      this.appStateSub = AppState.addEventListener('change', (state) => {
        if (state !== 'active' && (this.loadedWithGpu || this.initializingGpu)) {
          this.gpuBackgroundAborted = true;
          this.prewarmEpoch += 1;
          if (this.context && (this.prewarmInFlight || this.completionInFlight)) {
            this.context.stopCompletion().catch(() => undefined);
          }
          // Release only if a Metal GPU context is still loaded while off-foreground, so an active
          // GPU->CPU fallback that keeps a warm CPU context on 8 GB+ devices is not torn down.
          this.runExclusive(async () => {
            if (this.loadedWithGpu && !this.shouldUseMetalGpu()) {
              await this.releaseContext();
            }
          }).catch(() => undefined);
        }
      });
    }
    if (!this.memoryWarningSub) {
      this.memoryWarningSub = AppState.addEventListener('memoryWarning', () => {
        this.cleanup().catch(() => undefined);
      });
    }
  }

  private static removeAppStateListeners(): void {
    if (this.appStateSub) {
      this.appStateSub.remove();
      this.appStateSub = null;
    }
    if (this.memoryWarningSub) {
      this.memoryWarningSub.remove();
      this.memoryWarningSub = null;
    }
  }

  private static clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private static scheduleIdleUnload(delayMs: number = IDLE_UNLOAD_MS): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.cleanup().catch(() => undefined);
    }, delayMs);
  }

  private static async releaseContext(): Promise<void> {
    this.clearIdleTimer();
    if (!this.initializingGpu) {
      this.removeAppStateListeners();
    }
    const ctx = this.context;
    this.context = null;
    this.loadedModelId = null;
    this.loadedWithGpu = false;
    this.warmedPromptKey = null;
    if (ctx) {
      await ctx.release().catch(() => undefined);
    }
  }
}
