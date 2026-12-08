import { AppState, NativeModules, Platform, TurboModuleRegistry } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import {
  EIGHT_GB_DEVICE_THRESHOLD_BYTES,
  LOCAL_CLEANUP_MODEL_KEYS,
  LOCAL_CLEANUP_MODEL_SPECS,
  selectLocalCleanupEngine,
  type LocalCleanupAvailability,
  type LocalCleanupChoice,
  type LocalCleanupModelKey,
  type LocalCleanupOptionKey,
} from '@/lib/localCleanupCatalog';
import { getLocalReasoningReadiness } from '@/lib/localReasoning';
import { assertPlausibleCleanupOutput, assertValidCleanupOutput } from '@/lib/cleanupOutput';
import { splitAtSentenceEnds } from '@/lib/splitAtSentenceEnds';
import {
  DownloadCancelledError,
  downloadResumableFile,
  type DownloadRun,
} from '@/services/transcription/resumableModelDownloader';
import { buildTunedCleanupPrompt, stripThinkingTags } from './buildProviderPrompt';
import type { ReasoningRequest, ReasoningResponse } from '@/types';

type LlamaContextLike = {
  completion: (params: Record<string, unknown>) => Promise<{
    text: string;
    stopped_limit?: boolean;
  }>;
  stopCompletion: () => Promise<void>;
  release: () => Promise<void>;
};

type LlamaRnModule = {
  initLlama: (params: Record<string, unknown>) => Promise<LlamaContextLike>;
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

const CLEANUP_MODELS_DIR = `${FileSystem.documentDirectory ?? ''}cleanup-models`;
const MAX_CHUNK_WORDS = 600;
const IDLE_UNLOAD_MS = 5 * 60 * 1000;
const CONTEXT_SIZE = 4096;
const BATCH_SIZE = 512;

const activeDownloadRuns = new Map<LocalCleanupModelKey, DownloadRun>();

function calculateMaxTokens(textLength: number): number {
  return Math.max(512, Math.min(textLength * 2, 2048));
}

function modelFileUri(key: LocalCleanupModelKey): string {
  return `${CLEANUP_MODELS_DIR}/${LOCAL_CLEANUP_MODEL_SPECS[key].fileName}`;
}

function stagingFileUri(key: LocalCleanupModelKey): string {
  return `${modelFileUri(key)}.downloading`;
}

let cachedDeviceMemoryBytes: number | null | undefined;

export async function getDeviceTotalMemoryBytes(): Promise<number | null> {
  if (cachedDeviceMemoryBytes !== undefined) return cachedDeviceMemoryBytes;
  try {
    const { ParakeetASR } =
      require('../../../modules/parakeet-asr/src') as typeof import('../../../modules/parakeet-asr/src');
    if (!ParakeetASR.isAvailable()) {
      cachedDeviceMemoryBytes = null;
      return null;
    }
    const info = await ParakeetASR.deviceInfo();
    cachedDeviceMemoryBytes =
      typeof info.totalMemoryBytes === 'number' && info.totalMemoryBytes > 0
        ? info.totalMemoryBytes
        : null;
  } catch {
    cachedDeviceMemoryBytes = null;
  }
  return cachedDeviceMemoryBytes;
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
      : Promise.resolve({
          'openwhispr-text-edit-0.8b-v1-q8_0': false,
          'openwhispr-text-edit-2b-v1-q4_k_m': false,
          'openwhispr-text-edit-4b-v1-q4_k_m': false,
        }),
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
  private static warmedPromptKey: string | null = null;
  private static prewarmCancelled = false;
  private static prewarmInFlight = false;
  private static activeCleanups = 0;
  private static operationChain: Promise<unknown> = Promise.resolve();
  private static idleTimer: ReturnType<typeof setTimeout> | null = null;
  private static appStateSub: { remove: () => void } | null = null;

  private static runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationChain.then(operation, operation);
    this.operationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  static isAvailable(): boolean {
    const nativeLinked =
      Boolean(TurboModuleRegistry?.get?.('RNLlama')) || Boolean(NativeModules?.RNLlama);
    return nativeLinked && getLlamaModule() !== null;
  }

  static async isModelDownloaded(key: LocalCleanupModelKey): Promise<boolean> {
    if (!FileSystem.documentDirectory) return false;
    try {
      const info = await FileSystem.getInfoAsync(modelFileUri(key));
      if (!info.exists) return false;
      return info.size === LOCAL_CLEANUP_MODEL_SPECS[key].sizeBytes;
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
    if (!FileSystem.documentDirectory) return 0;
    try {
      const info = await FileSystem.getInfoAsync(stagingFileUri(key));
      return info.exists ? info.size : 0;
    } catch {
      return 0;
    }
  }

  static async downloadModel(
    key: LocalCleanupModelKey,
    onProgress?: (progress: number) => void,
  ): Promise<void> {
    const current = activeDownloadRuns.get(key);
    if (current && !current.cancelled) {
      throw new Error('This model is already downloading.');
    }

    const spec = LOCAL_CLEANUP_MODEL_SPECS[key];
    const run: DownloadRun = { cancelled: false, resumable: null };
    activeDownloadRuns.set(key, run);

    try {
      await FileSystem.makeDirectoryAsync(CLEANUP_MODELS_DIR, { intermediates: true });
      const dest = modelFileUri(key);
      const staged = stagingFileUri(key);

      if (await this.isModelDownloaded(key)) {
        onProgress?.(1);
        return;
      }

      await FileSystem.deleteAsync(staged, { idempotent: true });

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
      if (run.resumable) {
        await run.resumable.cancelAsync().catch(() => undefined);
      }
    }
    if (FileSystem.documentDirectory) {
      await FileSystem.deleteAsync(stagingFileUri(key), { idempotent: true }).catch(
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
      if (FileSystem.documentDirectory) {
        await FileSystem.deleteAsync(modelFileUri(key), { idempotent: true });
        await FileSystem.deleteAsync(stagingFileUri(key), { idempotent: true });
      }
    });
  }

  static async cleanup(): Promise<void> {
    this.cancelPrewarm();
    await this.runExclusive(() => this.releaseContext());
  }

  static cancelPrewarm(): void {
    this.prewarmCancelled = true;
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
      return true;
    }

    this.prewarmCancelled = false;
    return this.runExclusive(async () => {
      if (this.prewarmCancelled || !this.shouldUseMetalGpu() || this.activeCleanups > 0) {
        return false;
      }

      const ctx = await this.ensureLoaded(modelId);
      if (this.prewarmCancelled || !this.shouldUseMetalGpu()) {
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
        if (!this.prewarmCancelled && this.loadedModelId === modelId) {
          this.warmedPromptKey = promptKey;
          return true;
        }
        return false;
      } catch {
        return false;
      } finally {
        this.prewarmInFlight = false;
        this.scheduleIdleUnload();
      }
    });
  }

  static async cleanText(
    modelId: LocalCleanupModelKey,
    request: ReasoningRequest,
  ): Promise<ReasoningResponse> {
    if (!this.isAvailable()) {
      throw new Error('On-device cleanup models require a native iOS or Android build.');
    }
    this.cancelPrewarm();
    if (!(await this.isModelDownloaded(modelId))) {
      throw new Error(
        `Model "${LOCAL_CLEANUP_MODEL_SPECS[modelId].title}" is not available. Please download it first from Settings.`,
      );
    }

    this.activeCleanups += 1;

    try {
      return await this.runExclusive(async () => {
        if (request.signal?.aborted) {
          const err = new Error('Cleanup cancelled.');
          err.name = 'AbortError';
          throw err;
        }

        const ctx = await this.ensureLoaded(modelId);
        this.clearIdleTimer();

        const profile = buildTunedCleanupPrompt(request);
        const chunks = splitAtSentenceEnds(request.text, MAX_CHUNK_WORDS);
        const cleanedParts: string[] = [];

        const onAbort = (): void => {
          ctx.stopCompletion().catch(() => undefined);
        };
        request.signal?.addEventListener('abort', onAbort, { once: true });

        try {
          for (const part of chunks) {
            if (request.signal?.aborted) {
              const err = new Error('Cleanup cancelled.');
              err.name = 'AbortError';
              throw err;
            }

            const userContent = profile.buildUserContent(part);
            const maxTokens = request.maxTokens ?? calculateMaxTokens(part.length);

            const result = await ctx.completion({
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

            if (request.signal?.aborted) {
              const err = new Error('Cleanup cancelled.');
              err.name = 'AbortError';
              throw err;
            }

            if (result.stopped_limit) {
              throw Object.assign(new Error('On-device cleanup output was truncated.'), {
                code: 'OUTPUT_TRUNCATED',
              });
            }

            const cleaned = stripThinkingTags(result.text ?? '');
            if (profile.isDefaultProfile) {
              assertPlausibleCleanupOutput(part, cleaned);
            }
            if (cleaned) cleanedParts.push(cleaned);
          }

          const joined = cleanedParts.join(' ');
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
          this.scheduleIdleUnload();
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

  private static async ensureLoaded(modelId: LocalCleanupModelKey): Promise<LlamaContextLike> {
    const wantGpu = this.shouldUseMetalGpu();
    if (this.context && this.loadedModelId === modelId && this.loadedWithGpu === wantGpu) {
      return this.context;
    }

    await this.releaseContext();
    const llama = getLlamaModule();
    if (!llama) {
      throw new Error('llama.rn native module is unavailable.');
    }

    this.ensureAppStateListener();
    const ctx = await llama.initLlama({
      model: modelFileUri(modelId),
      n_ctx: CONTEXT_SIZE,
      n_batch: BATCH_SIZE,
      n_ubatch: BATCH_SIZE,
      n_parallel: 1,
      n_gpu_layers: wantGpu ? 99 : 0,
      use_mmap: true,
      use_mlock: false,
      flash_attn_type: wantGpu ? 'auto' : 'off',
      cache_type_k: 'q8_0',
      cache_type_v: 'q8_0',
    });

    this.context = ctx;
    this.loadedModelId = modelId;
    this.loadedWithGpu = wantGpu;
    this.warmedPromptKey = null;
    return ctx;
  }

  private static ensureAppStateListener(): void {
    if (this.appStateSub) return;
    this.appStateSub = AppState.addEventListener('change', (state) => {
      if (state === 'background' && this.context && this.loadedWithGpu) {
        this.cleanup().catch(() => undefined);
      }
    });
  }

  private static clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private static scheduleIdleUnload(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.cleanup().catch(() => undefined);
    }, IDLE_UNLOAD_MS);
  }

  private static async releaseContext(): Promise<void> {
    this.clearIdleTimer();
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
