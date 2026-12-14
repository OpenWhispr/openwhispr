import { initLlama, type LlamaContext } from 'llama.rn';
import Constants from 'expo-constants';
import { modelPath, modelReady } from './models';
import {
  CLEANUP_MODELS,
  isCleanupModel,
  isTextEditModel,
  selectedCleanupModel,
  selectedTextModelFor,
  TEXT_EDIT_MODELS,
} from './cleanupSelection';
import type {
  AndroidCleanupModelId,
  AndroidTextEditModelId,
  AndroidTextModelId,
  ReasoningRequest,
  ReasoningResponse,
  LocalReasoningReadiness,
} from '@/android/types';
import { useConfigStore } from '@/android/store/useConfigStore';
import { AndroidDictation } from '../../modules/android-dictation/src';
import { withAndroidInference } from './inferenceQueue';
import i18n from './strings';
import { buildLocalReasoningInstructions } from './localPrompt';
import {
  buildProviderPrompt,
  buildTunedCleanupPrompt,
  stripThinkingTags,
} from '@/android/reasoning/buildProviderPrompt';
import {
  assertPlausibleCleanupOutput,
  assertValidCleanupOutput,
  hasSpokenContent,
} from './cleanupOutput';
import { joinTextSegments, splitAtSentenceEnds } from './splitAtSentenceEnds';

let context: LlamaContext | null = null;
let loaded: string | null = null;
let queue: Promise<unknown> = Promise.resolve();
const diagnostics = __DEV__ || Constants.expoConfig?.extra?.openWhispr?.isDevelopment === true;

const CONTEXT_SIZE = 4096;
const MAX_CHUNK_WORDS = 600;
const TEMPLATE_TOKENS = 64;
const MIN_CHUNK_TOKENS = 256;

function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work, work);
  queue = result.catch(() => undefined);
  return result;
}

export type { AndroidCleanupModelId, AndroidTextEditModelId, AndroidTextModelId };
export {
  CLEANUP_MODELS,
  isCleanupModel,
  isTextEditModel,
  selectedCleanupModel,
  selectedTextModelFor,
  TEXT_EDIT_MODELS,
};

export function selectedTextModel(): AndroidTextModelId {
  return selectedTextModelFor(useConfigStore.getState().config);
}

/**
 * Models whose chat template thinks unless told not to. Each runs on that template with thinking
 * off, and the answer is read from the parsed content. Qwen3.5 takes no presence penalty: its
 * card's 2.0 (and Qwen3's 1.5) made it swap words, drop "not 7.5" and turn "might launch" into
 * "is scheduled" in host cleanup screening, where 0 kept 12 of 13 fixtures intact.
 */
const NON_THINKING_SAMPLING: Partial<
  Record<
    AndroidTextModelId,
    { top_k: number; top_p: number; min_p: number; penalty_present: number }
  >
> = {
  'qwen-balanced': { top_k: 20, top_p: 0.8, min_p: 0, penalty_present: 1.5 },
  'qwen35-2b': { top_k: 20, top_p: 0.8, min_p: 0, penalty_present: 0 },
};

const TUNED_CLEANUP_SAMPLING = {
  top_k: 20,
  top_p: 0.8,
  min_p: 0,
  penalty_present: 0,
} as const;

function calculateCleanupMaxTokens(textLength: number): number {
  return Math.max(512, Math.min(textLength * 2, 2048));
}

function estimateTokens(text: string): number {
  const nonAscii = text.match(/[\u0080-\uFFFF]/g)?.length ?? 0;
  return nonAscii + Math.ceil((text.length - nonAscii) / 3);
}

function maxChunkChars(text: string, systemPrompt: string): number {
  const chunkTokens = Math.max(
    MIN_CHUNK_TOKENS,
    Math.floor((CONTEXT_SIZE - estimateTokens(systemPrompt) - TEMPLATE_TOKENS) / 2),
  );
  const tokensPerChar = Math.max(1, estimateTokens(text)) / Math.max(1, text.length);
  return Math.min(MAX_CHUNK_WORDS * 6, Math.max(1, Math.floor(chunkTokens / tokensPerChar)));
}

async function ensureContextLoaded(
  model: AndroidTextModelId | AndroidCleanupModelId,
): Promise<LlamaContext> {
  if (!context || loaded !== model) {
    const loadStartedAt = Date.now();
    if (diagnostics) console.info('[android-reasoning] loading', model);
    if (context) await context.release();
    context = null;
    loaded = null;
    context = await initLlama({
      model: modelPath(model),
      n_ctx: CONTEXT_SIZE,
      cpu_strict: false,
      n_gpu_layers: 0,
      use_mlock: false,
    });
    loaded = model;
    if (diagnostics) console.info('[android-reasoning] loaded', model, Date.now() - loadStartedAt);
  }
  return context;
}

function normalizeLocalError(error: unknown): never {
  // Network retries cannot fix native loading or local generation failures.
  if (error instanceof Error) {
    Object.assign(error, { retryable: false });
    if (error.message === 'Context is full') Object.assign(error, { code: 'LOCAL_CONTEXT_LIMIT' });
  }
  throw error;
}

export async function androidTextReadiness(): Promise<LocalReasoningReadiness> {
  return {
    status: (await modelReady(selectedTextModel())) ? 'ready' : 'modelNotReady',
    contextSize: CONTEXT_SIZE,
    tokenCounting: false,
  };
}

export async function androidCleanupReadiness(): Promise<LocalReasoningReadiness> {
  return {
    status: (await modelReady(selectedCleanupModel())) ? 'ready' : 'modelNotReady',
    contextSize: CONTEXT_SIZE,
    tokenCounting: false,
  };
}

export const LocalTextModel = {
  async cleanText(
    request: ReasoningRequest,
    model: AndroidCleanupModelId = selectedCleanupModel(),
  ): Promise<ReasoningResponse> {
    if (!isTextEditModel(model)) {
      return LocalTextModel.processText({ ...request, ...buildProviderPrompt(request) }, model);
    }
    return withAndroidInference(() =>
      exclusive(async () => {
        if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
        await AndroidDictation!.releaseParakeet();
        await AndroidDictation!.releaseMoonshine();
        if (!(await modelReady(model))) throw new Error(i18n.t('textDownloadNeeded'));
        const engine = await ensureContextLoaded(model);
        const stop = () => {
          void Promise.resolve()
            .then(() => engine.stopCompletion())
            .catch(() => undefined);
        };
        request.signal?.addEventListener('abort', stop, { once: true });
        try {
          if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
          const startedAt = Date.now();
          const profile = buildTunedCleanupPrompt(request);
          const chunks = splitAtSentenceEnds(
            request.text,
            MAX_CHUNK_WORDS,
            maxChunkChars(request.text, profile.systemPrompt),
          );
          const cleanedParts: string[] = [];

          for (const part of chunks) {
            if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
            const result = await engine.completion({
              messages: [
                { role: 'system', content: profile.systemPrompt },
                { role: 'user', content: profile.buildUserContent(part) },
              ],
              temperature: 0,
              ...TUNED_CLEANUP_SAMPLING,
              jinja: true,
              enable_thinking: false,
              chat_template_kwargs: { enable_thinking: false },
              reasoning_format: 'auto' as const,
              n_predict: request.maxTokens ?? calculateCleanupMaxTokens(part.length),
              stop: ['<|im_end|>', '<|endoftext|>'],
            });
            if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
            if (result.context_full || result.truncated) {
              throw Object.assign(new Error('Local model context is full.'), {
                code: 'LOCAL_CONTEXT_LIMIT',
              });
            }
            if (result.stopped_limit) {
              throw Object.assign(new Error(i18n.t('responseTooLong')), {
                code: 'LOCAL_OUTPUT_LIMIT',
              });
            }
            const cleaned = stripThinkingTags((result.content || result.text) ?? '');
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
          } else if (!profile.isDefaultProfile && !joined) {
            throw new Error(i18n.t('emptyResponse'));
          }
          if (diagnostics)
            console.info('[android-reasoning] cleanup complete', model, Date.now() - startedAt);
          return { text: joined, model };
        } finally {
          request.signal?.removeEventListener('abort', stop);
        }
      }),
    ).catch(normalizeLocalError);
  },
  async processText(
    request: ReasoningRequest & { responseSchema?: object },
    model: AndroidTextModelId | AndroidCleanupModelId = selectedTextModel(),
  ): Promise<ReasoningResponse> {
    if (isTextEditModel(model)) {
      return LocalTextModel.cleanText(request, model);
    }
    return withAndroidInference(() =>
      exclusive(async () => {
        if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
        await AndroidDictation!.releaseParakeet();
        await AndroidDictation!.releaseMoonshine();
        if (!(await modelReady(model))) throw new Error(i18n.t('textDownloadNeeded'));
        const engine = await ensureContextLoaded(model);
        const stop = () => {
          // llama.rn's JSI implementation can return void despite its Promise type.
          void Promise.resolve()
            .then(() => engine.stopCompletion())
            .catch(() => undefined);
        };
        request.signal?.addEventListener('abort', stop, { once: true });
        try {
          // Cancellation can arrive while native model initialization is pending.
          if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
          const startedAt = Date.now();
          const sampling = NON_THINKING_SAMPLING[model];
          const result = await engine.completion({
            messages: [
              {
                role: 'system',
                content:
                  buildLocalReasoningInstructions(request) ||
                  'Follow the instruction. Return only the requested text.',
              },
              { role: 'user', content: request.text },
            ],
            ...(request.responseSchema
              ? {
                  response_format: {
                    type: 'json_schema' as const,
                    json_schema: { strict: true, schema: request.responseSchema },
                  },
                }
              : {}),
            // Qwen3 and Qwen3.5 can think. Keep editing on their non-thinking chat template.
            ...(sampling
              ? {
                  jinja: true,
                  enable_thinking: false,
                  reasoning_format: 'auto' as const,
                  ...sampling,
                }
              : {}),
            n_predict: Math.min(request.maxTokens ?? 384, 900),
            temperature: request.temperature ?? 0,
            stop: ['<|im_end|>', '<|endoftext|>'],
          });
          if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
          if (result.context_full || result.truncated) {
            throw Object.assign(new Error('Local model context is full.'), {
              code: 'LOCAL_CONTEXT_LIMIT',
            });
          }
          if (result.stopped_limit) {
            throw Object.assign(new Error(i18n.t('responseTooLong')), {
              code: 'LOCAL_OUTPUT_LIMIT',
            });
          }
          if (diagnostics)
            console.info(
              '[android-reasoning] complete',
              model,
              Date.now() - startedAt,
              JSON.stringify(result.timings),
            );
          const text = (sampling ? result.content : result.text)?.trim();
          if (!text) throw new Error(i18n.t('emptyResponse'));
          return { text, model };
        } finally {
          request.signal?.removeEventListener('abort', stop);
        }
      }),
    ).catch(normalizeLocalError);
  },
  async release(): Promise<void> {
    return exclusive(async () => {
      if (context) await context.release();
      context = null;
      loaded = null;
    });
  },
};
