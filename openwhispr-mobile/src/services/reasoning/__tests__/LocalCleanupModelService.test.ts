import { AppState, NativeModules, Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import {
  buildTunedCleanupPrompt,
  OPENWHISPR_TUNED_SYSTEM_PROMPT,
  stripThinkingTags,
} from '../buildProviderPrompt';
import {
  assertPlausibleCleanupOutput,
  assertValidCleanupOutput,
  CleanupOutputInvalidError,
} from '@/lib/cleanupOutput';
import { splitAtSentenceEnds } from '@/lib/splitAtSentenceEnds';

const mockCompletion = jest.fn();
const mockStopCompletion = jest.fn(async () => undefined);
const mockRelease = jest.fn(async () => undefined);
const mockInitLlama = jest.fn(async (..._args: unknown[]) => ({
  completion: mockCompletion,
  stopCompletion: mockStopCompletion,
  release: mockRelease,
}));

jest.mock('llama.rn', () => ({
  initLlama: (...args: unknown[]) => mockInitLlama(...args),
}));

const mockDownloadResumableFile = jest.fn();
const mockReadStagedPartialBytes = jest.fn<Promise<number>, [string]>(async () => 0);
jest.mock('@/services/transcription/resumableModelDownloader', () => ({
  DownloadCancelledError: class DownloadCancelledError extends Error {},
  downloadResumableFile: (...args: unknown[]) => mockDownloadResumableFile(...args),
  readStagedPartialBytes: (uri: string) => mockReadStagedPartialBytes(uri),
}));

const mockParakeet = {
  isAvailable: jest.fn(() => false),
  deviceInfo: jest.fn(async () => ({ totalMemoryBytes: 8 * 1024 * 1024 * 1024 })),
  verifyFileSha256: jest.fn(async () => undefined),
  cleanupModelsDirectory: jest.fn<Promise<string | null>, []>(async () => null),
  existingCleanupModelsDirectories: jest.fn<Promise<string[]>, []>(async () => []),
};

jest.mock('../../../../modules/parakeet-asr/src', () => ({
  ParakeetASR: mockParakeet,
}));

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  getInfoAsync: jest.fn(),
  makeDirectoryAsync: jest.fn(async () => undefined),
  deleteAsync: jest.fn(async () => undefined),
  moveAsync: jest.fn(async () => undefined),
}));

import { LocalCleanupModelService } from '../LocalCleanupModelService';
import { LOCAL_CLEANUP_MODEL_SPECS } from '@/lib/localCleanupCatalog';

describe('tuned cleanup prompt & output validation', () => {
  it('uses desktop exact one-line instruction and bare <transcript> wrapper for default cleanup', () => {
    const prompt = buildTunedCleanupPrompt({
      text: 'um hello world',
      customDictionary: ['OpenWhispr', 'Ribbon 1'],
      tone: 'casual',
    });
    expect(prompt.isDefaultProfile).toBe(true);
    expect(prompt.systemPrompt.startsWith(OPENWHISPR_TUNED_SYSTEM_PROMPT)).toBe(true);
    expect(prompt.systemPrompt).toContain(
      'LANGUAGE CONTEXT: The language preference is set to auto-detect.',
    );
    expect(prompt.systemPrompt).toContain('OpenWhispr, Ribbon 1');
    expect(prompt.buildUserContent('um hello world')).toBe(
      '<transcript>\num hello world\n</transcript>',
    );
  });

  it('preserves user custom cleanup prompt instead of the tuned profile', () => {
    const prompt = buildTunedCleanupPrompt({
      text: 'hello',
      customPrompt: 'Convert to bullet points.',
    });
    expect(prompt.isDefaultProfile).toBe(false);
    expect(prompt.systemPrompt).toBe('Convert to bullet points.');
    expect(prompt.buildUserContent('hello')).toContain('Output only the cleaned transcript.');
  });

  it('strips closed, nested, case-insensitive, unclosed, and orphan thinking tags without wiping text', () => {
    expect(stripThinkingTags('<think>plan</think>Hello world.')).toBe('Hello world.');
    expect(stripThinkingTags('<THINK>plan</THINK>Hello world.')).toBe('Hello world.');
    expect(stripThinkingTags('<think>outer<think>inner</think>rest</think>Hello.')).toBe('Hello.');
    expect(stripThinkingTags('Hello</think> world.')).toBe('Hello world.');
    expect(stripThinkingTags('Hello<think>cut off')).toBe('Hello');
  });

  it('splits long transcripts on sentence boundaries up to maxWords', () => {
    const text = 'One two three. Four five six. Seven eight nine.';
    expect(splitAtSentenceEnds(text, 6)).toEqual([
      'One two three. Four five six.',
      'Seven eight nine.',
    ]);
  });

  it('rejects empty, runaway, and duplicated cleanup outputs', () => {
    expect(() =>
      assertPlausibleCleanupOutput('please send the quarterly report to sarah today', ''),
    ).toThrow(CleanupOutputInvalidError);
    expect(() =>
      assertPlausibleCleanupOutput(
        'hello there',
        'hello there I would be happy to assist you with whatever question you have today friend',
      ),
    ).toThrow(CleanupOutputInvalidError);
    expect(() =>
      assertValidCleanupOutput(
        'please schedule the meeting with alex for tomorrow morning',
        'Please schedule the meeting with Alex for tomorrow morning. Please schedule the meeting with Alex for tomorrow morning.',
      ),
    ).toThrow(CleanupOutputInvalidError);
  });
});

describe('LocalCleanupModelService', () => {
  const modelId = 'openwhispr-text-edit-2b-v1-q4_k_m';
  const spec = LOCAL_CLEANUP_MODEL_SPECS[modelId];

  beforeEach(async () => {
    jest.clearAllMocks();
    mockParakeet.isAvailable.mockReturnValue(false);
    mockParakeet.cleanupModelsDirectory.mockResolvedValue(null);
    mockParakeet.existingCleanupModelsDirectories.mockResolvedValue([]);
    mockParakeet.verifyFileSha256.mockResolvedValue(undefined);
    mockReadStagedPartialBytes.mockResolvedValue(0);
    await LocalCleanupModelService.cleanup();
    jest.spyOn(LocalCleanupModelService, 'isAvailable').mockReturnValue(true);
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      size: spec.sizeBytes,
      uri: `file:///docs/cleanup-models/${spec.fileName}`,
      modificationTime: 0,
    });
    mockCompletion.mockResolvedValue({
      text: '<think>silent</think>Send the quarterly report to Sarah today.',
      stopped_limit: false,
    });
  });

  afterEach(async () => {
    await LocalCleanupModelService.cleanup();
    jest.restoreAllMocks();
  });

  it('runs Metal GPU offloading on iOS foreground with jinja + enable_thinking false + temp 0', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    const result = await LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });

    expect(mockInitLlama).toHaveBeenCalledWith(
      expect.objectContaining({
        n_gpu_layers: 99,
        n_batch: 512,
        n_ubatch: 512,
        n_parallel: 1,
        use_mmap: true,
        flash_attn_type: 'auto',
        cache_type_k: 'q8_0',
        cache_type_v: 'q8_0',
      }),
    );
    expect(mockCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        temperature: 0,
        jinja: true,
        enable_thinking: false,
        chat_template_kwargs: { enable_thinking: false },
      }),
    );
    expect(result).toEqual({
      text: 'Send the quarterly report to Sarah today.',
      model: modelId,
    });
  });

  it('uses fast CPU flags (n_gpu_layers: 0, n_threads: 2, state cache, AMX/repack enabled) and releases when RAM is unknown/low', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });

    await LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });

    expect(mockInitLlama).toHaveBeenCalledWith(
      expect.objectContaining({
        n_gpu_layers: 0,
        no_gpu_devices: true,
        n_threads: 2,
        state_cache_budget_mb: 64,
        n_parallel: 1,
        use_mmap: true,
        flash_attn_type: 'off',
        cache_type_k: 'f16',
        cache_type_v: 'f16',
      }),
    );
    expect(mockInitLlama.mock.calls[0]?.[0]).not.toHaveProperty('no_extra_bufts', true);
    // CPU context is released immediately when backgrounded on <8 GB / unknown RAM devices.
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('keeps background CPU context warm on 8 GB+ devices so repeated dictations avoid cold reload', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.deviceInfo.mockResolvedValue({ totalMemoryBytes: 8 * 1024 * 1024 * 1024 });

    await LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });
    await LocalCleanupModelService.cleanText(modelId, {
      text: 'uh let us meet at three pm',
    });

    expect(mockInitLlama).toHaveBeenCalledTimes(1);
    expect(mockRelease).not.toHaveBeenCalled();

    // 4B model (2.71 GB) still releases immediately when backgrounded to avoid Jetsam pressure.
    const model4b = 'openwhispr-text-edit-4b-v1-q4_k_m';
    const spec4b = LOCAL_CLEANUP_MODEL_SPECS[model4b];
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: true,
      isDirectory: false,
      size: spec4b.sizeBytes,
      uri: `file:///docs/cleanup-models/${spec4b.fileName}`,
      modificationTime: 0,
    });
    await LocalCleanupModelService.cleanText(model4b, {
      text: 'um send the quarterly report to sarah today',
    });
    // First release was swapping from 2B -> 4B; second release is immediate post-completion unload.
    expect(mockRelease).toHaveBeenCalledTimes(2);
  });

  it('preserves warm background CPU context after GPU->CPU fallback on 8 GB+ devices', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.deviceInfo.mockResolvedValue({ totalMemoryBytes: 8 * 1024 * 1024 * 1024 });

    let onAppStateChange: ((state: string) => void) | undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
      if (event === 'change') {
        onAppStateChange = handler as (state: string) => void;
      }
      return { remove: jest.fn() };
    });

    const gpuRelease = jest.fn(async () => undefined);
    const cpuRelease = jest.fn(async () => undefined);
    let finishGpuCompletion!: () => void;
    mockInitLlama
      .mockResolvedValueOnce({
        completion: jest.fn(
          () =>
            new Promise((resolve) => {
              finishGpuCompletion = () => resolve({ text: 'partial', stopped_limit: false });
            }),
        ),
        stopCompletion: mockStopCompletion,
        release: gpuRelease,
      })
      .mockResolvedValueOnce({
        completion: jest.fn(async () => ({
          text: 'Send the quarterly report to Sarah today.',
          stopped_limit: false,
        })),
        stopCompletion: mockStopCompletion,
        release: cpuRelease,
      });

    const cleanPromise = LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });
    await new Promise((r) => setImmediate(r));

    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });
    onAppStateChange?.('background');
    finishGpuCompletion();

    const result = await cleanPromise;
    // Drain any queued operationChain callbacks from the AppState listener.
    await new Promise((r) => setImmediate(r));
    expect(result.text).toBe('Send the quarterly report to Sarah today.');
    expect(gpuRelease).toHaveBeenCalledTimes(1);
    expect(cpuRelease).not.toHaveBeenCalled();
  });

  it('deletes and sweeps staged .partial/.partial.parts across App Group and private cleanup directories', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    mockParakeet.isAvailable.mockReturnValue(true);
    const appGroupDir =
      '/var/mobile/Containers/Shared/AppGroup/Library/Application Support/CleanupModels';
    const privateDir = '/var/mobile/Library/Application Support/CleanupModels';
    mockParakeet.cleanupModelsDirectory.mockResolvedValue(appGroupDir);
    mockParakeet.existingCleanupModelsDirectories.mockResolvedValue([appGroupDir, privateDir]);

    mockReadStagedPartialBytes.mockImplementation(async (uri) =>
      uri.startsWith(`file://${appGroupDir}`) ? 42_000_000 : 0,
    );
    await expect(LocalCleanupModelService.stagedDownloadBytes(modelId)).resolves.toBe(42_000_000);

    await LocalCleanupModelService.deleteModel(modelId);
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(`file://${appGroupDir}/${spec.fileName}`, {
      idempotent: true,
    });
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
      `file://${appGroupDir}/${spec.fileName}.downloading.partial`,
      { idempotent: true },
    );
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
      `file://${appGroupDir}/${spec.fileName}.downloading.partial.parts`,
      { idempotent: true },
    );
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(`file://${privateDir}/${spec.fileName}`, {
      idempotent: true,
    });

    const localCleanupCatalog = require('@/lib/localCleanupCatalog');
    const gateSpy = jest
      .spyOn(localCleanupCatalog, 'isLocalCleanupGgufEnabled')
      .mockReturnValue(false);
    try {
      jest.mocked(FileSystem.deleteAsync).mockClear();
      await LocalCleanupModelService.clearOrphanedStagedDownloads();
      expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
        `file://${appGroupDir}/${spec.fileName}.downloading.partial`,
        { idempotent: true },
      );
      expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
        `file://${appGroupDir}/${spec.fileName}.downloading.partial.parts`,
        { idempotent: true },
      );
    } finally {
      gateSpy.mockRestore();
    }
  });

  it('removes AppState listeners when initLlama throws', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    const remove = jest.fn();
    jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove });
    mockInitLlama.mockRejectedValueOnce(new Error('load failed'));

    await expect(
      LocalCleanupModelService.cleanText(modelId, { text: 'hello world' }),
    ).rejects.toThrow('load failed');
    expect(remove).toHaveBeenCalledTimes(2);
  });

  it('aborts active GPU completion on inactive transition, retries on CPU, and releases CPU afterwards', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    let onAppStateChange: ((state: string) => void) | undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
      if (event === 'change') {
        onAppStateChange = handler as (state: string) => void;
      }
      return { remove: jest.fn() };
    });

    let finishGpuCompletion!: () => void;
    mockCompletion
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishGpuCompletion = () => resolve({ text: 'partial', stopped_limit: false });
          }),
      )
      .mockResolvedValueOnce({
        text: 'Send the quarterly report to Sarah today.',
        stopped_limit: false,
      });

    const cleanPromise = LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });

    await new Promise((r) => setImmediate(r));
    expect(mockInitLlama).toHaveBeenCalledTimes(1);
    expect(mockCompletion).toHaveBeenCalledTimes(1);

    // Transition to inactive (applicationWillResignActive) mid-completion.
    Object.defineProperty(AppState, 'currentState', { value: 'inactive', configurable: true });
    onAppStateChange?.('inactive');

    expect(mockStopCompletion).toHaveBeenCalledTimes(1);
    finishGpuCompletion();

    const result = await cleanPromise;
    expect(result.text).toBe('Send the quarterly report to Sarah today.');
    expect(mockInitLlama).toHaveBeenCalledTimes(2);
    expect(mockInitLlama).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        n_gpu_layers: 0,
        flash_attn_type: 'off',
        cache_type_k: 'f16',
        cache_type_v: 'f16',
      }),
    );
    expect(mockRelease).toHaveBeenCalledTimes(2);
  });

  it('releases Metal context immediately and reloads on CPU if app backgrounds during initLlama', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    const gpuRelease = jest.fn(async () => undefined);
    const cpuRelease = jest.fn(async () => undefined);
    const cpuCompletion = jest.fn(async () => ({
      text: 'Send the quarterly report to Sarah today.',
      stopped_limit: false,
    }));

    mockInitLlama
      .mockImplementationOnce(async () => {
        Object.defineProperty(AppState, 'currentState', {
          value: 'background',
          configurable: true,
        });
        return {
          completion: mockCompletion,
          stopCompletion: mockStopCompletion,
          release: gpuRelease,
        };
      })
      .mockResolvedValueOnce({
        completion: cpuCompletion,
        stopCompletion: mockStopCompletion,
        release: cpuRelease,
      });

    const result = await LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });

    expect(gpuRelease).toHaveBeenCalledTimes(1);
    expect(mockInitLlama).toHaveBeenCalledTimes(2);
    expect(mockInitLlama).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ n_gpu_layers: 0, cache_type_k: 'f16', cache_type_v: 'f16' }),
    );
    expect(cpuCompletion).toHaveBeenCalledTimes(1);
    expect(cpuRelease).toHaveBeenCalledTimes(1);
    expect(result.text).toBe('Send the quarterly report to Sarah today.');
  });

  it('releases context on iOS memoryWarning', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    let onMemoryWarning: (() => void) | undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((event, handler) => {
      if (event === 'memoryWarning') {
        onMemoryWarning = handler as () => void;
      }
      return { remove: jest.fn() };
    });

    await LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });
    expect(mockRelease).not.toHaveBeenCalled();

    onMemoryWarning?.();
    await new Promise((r) => setImmediate(r));
    expect(mockRelease).toHaveBeenCalledTimes(1);
  });

  it('prewarms KV prefix with 1-token prefill on 8 GB+ foreground iOS and deduplicates repeat calls', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    const eightGb = 8 * 1024 * 1024 * 1024;

    const first = await LocalCleanupModelService.prewarm(modelId, OPENWHISPR_TUNED_SYSTEM_PROMPT, {
      totalMemoryBytes: eightGb,
    });
    expect(first).toBe(true);
    expect(mockInitLlama).toHaveBeenCalledTimes(1);
    expect(mockCompletion).toHaveBeenCalledTimes(1);
    expect(mockCompletion).toHaveBeenCalledWith(
      expect.objectContaining({
        messages: [
          { role: 'system', content: OPENWHISPR_TUNED_SYSTEM_PROMPT },
          { role: 'user', content: '<transcript>\n' },
        ],
        temperature: 0,
        n_predict: 1,
        jinja: true,
        enable_thinking: false,
        chat_template_kwargs: { enable_thinking: false },
      }),
    );

    const second = await LocalCleanupModelService.prewarm(modelId, OPENWHISPR_TUNED_SYSTEM_PROMPT, {
      totalMemoryBytes: eightGb,
    });
    expect(second).toBe(true);
    expect(mockCompletion).toHaveBeenCalledTimes(1);

    const updatedPrompt = `${OPENWHISPR_TUNED_SYSTEM_PROMPT}\n\nCustom Dictionary: Ribbon 1`;
    const third = await LocalCleanupModelService.prewarm(modelId, updatedPrompt, {
      totalMemoryBytes: eightGb,
    });
    expect(third).toBe(true);
    expect(mockCompletion).toHaveBeenCalledTimes(2);
  });

  it('skips prewarm on < 8 GB devices or when backgrounded', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    const lowRam = await LocalCleanupModelService.prewarm(modelId, OPENWHISPR_TUNED_SYSTEM_PROMPT, {
      totalMemoryBytes: 6 * 1024 * 1024 * 1024,
    });
    expect(lowRam).toBe(false);
    expect(mockInitLlama).not.toHaveBeenCalled();

    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });
    const bg = await LocalCleanupModelService.prewarm(modelId, OPENWHISPR_TUNED_SYSTEM_PROMPT, {
      totalMemoryBytes: 8 * 1024 * 1024 * 1024,
    });
    expect(bg).toBe(false);
    expect(mockInitLlama).not.toHaveBeenCalled();
  });

  it('preempts an in-flight prewarm via stopCompletion when cleanText starts', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    let releasePrewarm!: () => void;
    mockCompletion
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releasePrewarm = () => resolve({ text: '', stopped_limit: true });
          }),
      )
      .mockResolvedValueOnce({
        text: 'Send the quarterly report to Sarah today.',
        stopped_limit: false,
      });

    const prewarmPromise = LocalCleanupModelService.prewarm(
      modelId,
      OPENWHISPR_TUNED_SYSTEM_PROMPT,
      { totalMemoryBytes: 8 * 1024 * 1024 * 1024 },
    );

    // Let prewarm reach ctx.completion.
    await new Promise((r) => setImmediate(r));
    expect(mockCompletion).toHaveBeenCalledTimes(1);

    const cleanPromise = LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });

    expect(mockStopCompletion).toHaveBeenCalledTimes(1);
    releasePrewarm();

    const [prewarmResult, cleanResult] = await Promise.all([prewarmPromise, cleanPromise]);
    expect(prewarmResult).toBe(false);
    expect(cleanResult.text).toBe('Send the quarterly report to Sarah today.');
  });

  it('prevents a pending prewarm from clobbering cleanText cancellation while awaiting isModelDownloaded', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    let resolvePrewarmInfo!: (val: FileSystem.FileInfo) => void;
    jest
      .mocked(FileSystem.getInfoAsync)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePrewarmInfo = resolve;
          }),
      )
      .mockResolvedValue({
        exists: true,
        isDirectory: false,
        size: spec.sizeBytes,
        uri: `file:///docs/cleanup-models/${spec.fileName}`,
        modificationTime: 0,
      });

    const prewarmPromise = LocalCleanupModelService.prewarm(
      modelId,
      OPENWHISPR_TUNED_SYSTEM_PROMPT,
      { totalMemoryBytes: 8 * 1024 * 1024 * 1024 },
    );

    // Let prewarm reach FileSystem.getInfoAsync inside isModelDownloaded.
    await new Promise((r) => setImmediate(r));

    // cleanText starts while prewarm is still awaiting isModelDownloaded.
    const cleanPromise = LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });

    resolvePrewarmInfo({
      exists: true,
      isDirectory: false,
      size: spec.sizeBytes,
      uri: `file:///docs/cleanup-models/${spec.fileName}`,
      modificationTime: 0,
    });

    const [prewarmResult, cleanResult] = await Promise.all([prewarmPromise, cleanPromise]);
    expect(prewarmResult).toBe(false);
    expect(cleanResult.text).toBe('Send the quarterly report to Sarah today.');
    expect(mockCompletion).toHaveBeenCalledTimes(1);
  });

  it('verifies SHA-256 on download and promotes a valid complete staged file without re-downloading', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.cleanupModelsDirectory.mockResolvedValue(
      '/var/mobile/Library/Application Support/CleanupModels',
    );

    const destUri = `file:///var/mobile/Library/Application Support/CleanupModels/${spec.fileName}`;
    const stagedUri = `${destUri}.downloading`;

    // Case 1: complete staged file exists and passes SHA-256 -> promote directly.
    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
      if (uri === stagedUri) {
        return {
          exists: true,
          isDirectory: false,
          size: spec.sizeBytes,
          uri,
          modificationTime: 0,
        };
      }
      return { exists: false, isDirectory: false, uri };
    });

    const onProgress = jest.fn();
    await LocalCleanupModelService.downloadModel(modelId, onProgress);
    expect(mockDownloadResumableFile).not.toHaveBeenCalled();
    expect(mockParakeet.verifyFileSha256).toHaveBeenCalledWith(
      stagedUri,
      spec.sha256,
      spec.sizeBytes,
    );
    expect(FileSystem.moveAsync).toHaveBeenCalledWith({ from: stagedUri, to: destUri });
    expect(onProgress).toHaveBeenCalledWith(1);

    // Case 2: fresh download fails SHA-256 -> deletes staged file and throws non-retryable error.
    jest.clearAllMocks();
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.cleanupModelsDirectory.mockResolvedValue(
      '/var/mobile/Library/Application Support/CleanupModels',
    );
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: false,
      isDirectory: false,
      uri: destUri,
    });
    mockDownloadResumableFile.mockResolvedValue(undefined);
    mockParakeet.verifyFileSha256.mockRejectedValueOnce(new Error('SHA-256 mismatch'));

    await expect(LocalCleanupModelService.downloadModel(modelId)).rejects.toMatchObject({
      code: 'MODEL_INTEGRITY_ERROR',
      retryable: false,
    });
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(stagedUri, { idempotent: true });
    expect(FileSystem.moveAsync).not.toHaveBeenCalled();
  });

  it('migrates legacy Documents/cleanup-models files to Application Support/CleanupModels on iOS', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.cleanupModelsDirectory.mockResolvedValue(
      '/var/mobile/Library/Application Support/CleanupModels',
    );

    const targetUri = `file:///var/mobile/Library/Application Support/CleanupModels/${spec.fileName}`;
    const legacyUri = `file:///docs/cleanup-models/${spec.fileName}`;

    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
      if (uri === legacyUri) {
        return {
          exists: true,
          isDirectory: false,
          size: spec.sizeBytes,
          uri,
          modificationTime: 0,
        };
      }
      return { exists: false, isDirectory: false, uri };
    });

    await expect(LocalCleanupModelService.isModelDownloaded(modelId)).resolves.toBe(true);
    expect(FileSystem.moveAsync).toHaveBeenCalledWith({ from: legacyUri, to: targetUri });
  });

  it('preserves meaningful short trailing chunks when the model returns empty and joins CJK without spaces', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    // Multi-chunk English where trailing meaningful chunk returns empty -> preserved.
    const longPart = `${Array.from({ length: 600 }, () => 'hi').join(' ')}.`;
    const input = `${longPart} Thanks!`;
    mockCompletion
      .mockResolvedValueOnce({ text: longPart, stopped_limit: false })
      .mockResolvedValueOnce({ text: '', stopped_limit: false });

    const englishResult = await LocalCleanupModelService.cleanText(modelId, { text: input });
    expect(englishResult.text.endsWith('Thanks!')).toBe(true);

    // Multi-chunk Chinese joined without ASCII spaces between CJK characters.
    const cjkSentenceA = `${'今天天气非常好'.repeat(160)}。`;
    const cjkSentenceB = `${'明天我们去公园散步'.repeat(40)}。`;
    mockCompletion
      .mockResolvedValueOnce({ text: cjkSentenceA, stopped_limit: false })
      .mockResolvedValueOnce({ text: cjkSentenceB, stopped_limit: false });

    const cjkResult = await LocalCleanupModelService.cleanText(modelId, {
      text: `${cjkSentenceA}${cjkSentenceB}`,
    });
    expect(cjkResult.text).toBe(`${cjkSentenceA}${cjkSentenceB}`);
  });

  it('cuts token-dense scripts into shorter parts so a part and its reply fit the context', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    mockCompletion.mockImplementation(async (params: { messages: { content: string }[] }) => ({
      text: params.messages[1].content.replace(/<\/?transcript>/g, '').trim(),
    }));
    const userContents = (): string[] =>
      mockCompletion.mock.calls.map(([params]) => params.messages[1].content as string);

    // 560 words in 3,360 characters: one part by the word limit alone.
    const hindi = 'यह एक लंबा वाक्य है जो बार बार दोहराया जाता है। '.repeat(70).trim();
    await LocalCleanupModelService.cleanText(modelId, { text: hindi });
    expect(userContents().length).toBeGreaterThan(1);
    for (const content of userContents()) expect(content.length).toBeLessThan(2400);

    mockCompletion.mockClear();
    const english = `${Array.from({ length: 599 }, () => 'hello').join(' ')}.`;
    await LocalCleanupModelService.cleanText(modelId, { text: english });
    expect(userContents()).toHaveLength(1);
  });

  it('keeps the model loaded for the dictation an already-warm prewarm is for', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });
    const memory = { totalMemoryBytes: 8 * 1024 * 1024 * 1024 };
    await LocalCleanupModelService.prewarm(modelId, OPENWHISPR_TUNED_SYSTEM_PROMPT, memory);

    const setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    expect(
      await LocalCleanupModelService.prewarm(modelId, OPENWHISPR_TUNED_SYSTEM_PROMPT, memory),
    ).toBe(true);
    expect(mockCompletion).toHaveBeenCalledTimes(1);
    expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 5 * 60 * 1000);
  });

  it('marks OUTPUT_TRUNCATED, AbortError, and missing model errors as non-retryable', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'active', configurable: true });

    mockCompletion.mockResolvedValueOnce({ text: 'partial', stopped_limit: true });
    await expect(
      LocalCleanupModelService.cleanText(modelId, { text: 'hello world' }),
    ).rejects.toMatchObject({ code: 'OUTPUT_TRUNCATED', retryable: false });

    for (const flag of ['context_full', 'truncated', 'interrupted']) {
      mockCompletion.mockResolvedValueOnce({ text: 'partial', [flag]: true });
      await expect(
        LocalCleanupModelService.cleanText(modelId, { text: 'hello world' }),
      ).rejects.toMatchObject({ code: 'OUTPUT_TRUNCATED', retryable: false });
    }

    const controller = new AbortController();
    controller.abort();
    await expect(
      LocalCleanupModelService.cleanText(modelId, {
        text: 'hello world',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: 'AbortError', retryable: false });

    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: false,
      isDirectory: false,
      uri: `file:///docs/cleanup-models/${spec.fileName}`,
    });
    await expect(
      LocalCleanupModelService.cleanText(modelId, { text: 'hello world' }),
    ).rejects.toMatchObject({ code: 'LOCAL_MODEL_MISSING', retryable: false });
  });

  it('enables GGUF cleanup on both iOS and Android by default and supports legacy sweep when gated off', async () => {
    jest.restoreAllMocks();
    const localCleanupCatalog = require('@/lib/localCleanupCatalog');
    const originalOS = Platform.OS;
    const originalRNLlama = NativeModules.RNLlama;
    NativeModules.RNLlama = {};
    try {
      Platform.OS = 'ios';
      expect(LocalCleanupModelService.isAvailable()).toBe(true);
      await expect(LocalCleanupModelService.getLegacyCleanupStorageBytes()).resolves.toBe(0);

      Platform.OS = 'android';
      expect(LocalCleanupModelService.isAvailable()).toBe(true);
      await expect(LocalCleanupModelService.getLegacyCleanupStorageBytes()).resolves.toBe(0);

      // When gated off on iOS, downloads/inference refuse cleanly while legacy inspection/deletion
      // still work without migrating files, and Android stays unaffected.
      const gateSpy = jest
        .spyOn(localCleanupCatalog, 'isLocalCleanupGgufEnabled')
        .mockImplementation(() => Platform.OS !== 'ios');
      try {
        Platform.OS = 'ios';
        expect(LocalCleanupModelService.isAvailable()).toBe(false);
        await expect(LocalCleanupModelService.downloadModel(modelId)).rejects.toMatchObject({
          message: 'On-device cleanup models are currently unavailable.',
          retryable: false,
        });
        await expect(
          LocalCleanupModelService.cleanText(modelId, { text: 'hello world' }),
        ).rejects.toMatchObject({
          message: 'On-device cleanup models are currently unavailable.',
          retryable: false,
        });
        await expect(LocalCleanupModelService.prewarm(modelId)).resolves.toBe(false);

        const truncatedBytes = 123_456_789;
        jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri: string) => ({
          exists: uri.endsWith(spec.fileName),
          isDirectory: false,
          size: uri.endsWith(spec.fileName) ? truncatedBytes : 0,
          uri,
          modificationTime: 0,
        }));
        await expect(LocalCleanupModelService.getLegacyCleanupStorageBytes()).resolves.toBe(
          truncatedBytes,
        );
        expect(FileSystem.moveAsync).not.toHaveBeenCalled();
        expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
          `file:///docs/cleanup-models/${spec.fileName}.downloading`,
          { idempotent: true },
        );
        await LocalCleanupModelService.deleteModel(modelId);
        expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
          `file:///docs/cleanup-models/${spec.fileName}`,
          { idempotent: true },
        );

        Platform.OS = 'android';
        jest.mocked(FileSystem.deleteAsync).mockClear();
        expect(LocalCleanupModelService.isAvailable()).toBe(true);
        await expect(LocalCleanupModelService.getLegacyCleanupStorageBytes()).resolves.toBe(0);
        await LocalCleanupModelService.clearOrphanedStagedDownloads();
        expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
      } finally {
        gateSpy.mockRestore();
      }
    } finally {
      Platform.OS = originalOS;
      if (originalRNLlama === undefined) {
        delete NativeModules.RNLlama;
      } else {
        NativeModules.RNLlama = originalRNLlama;
      }
    }
  });
});
