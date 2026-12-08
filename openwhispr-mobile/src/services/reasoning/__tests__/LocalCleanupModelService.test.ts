import { AppState, Platform } from 'react-native';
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

  it('strips closed, unclosed, and orphan thinking tags', () => {
    expect(stripThinkingTags('<think>plan</think>Hello world.')).toBe('Hello world.');
    expect(stripThinkingTags('plan</think>Hello world.')).toBe('Hello world.');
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

  it('uses CPU (n_gpu_layers: 0) when backgrounded on iOS to avoid background Metal abort', async () => {
    Object.defineProperty(Platform, 'OS', { value: 'ios', configurable: true });
    Object.defineProperty(AppState, 'currentState', { value: 'background', configurable: true });

    await LocalCleanupModelService.cleanText(modelId, {
      text: 'um send the quarterly report to sarah today',
    });

    expect(mockInitLlama).toHaveBeenCalledWith(
      expect.objectContaining({
        n_gpu_layers: 0,
        n_parallel: 1,
        use_mmap: true,
        flash_attn_type: 'off',
      }),
    );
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
});
