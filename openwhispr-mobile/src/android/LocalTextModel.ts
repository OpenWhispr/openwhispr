import { initLlama, type LlamaContext } from 'llama.rn';
import Constants from 'expo-constants';
import { DEFAULT_TEXT_MODEL, modelPath, modelReady } from './models';
import { keepDownloadedTextModel } from './settings/androidModels';
import type {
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

let context: LlamaContext | null = null;
let loaded: string | null = null;
let queue: Promise<unknown> = Promise.resolve();
const diagnostics = __DEV__ || Constants.expoConfig?.extra?.openWhispr?.isDevelopment === true;
function exclusive<T>(work: () => Promise<T>): Promise<T> {
  const result = queue.then(work, work);
  queue = result.catch(() => undefined);
  return result;
}
export type { AndroidTextModelId };
const TEXT_MODELS: readonly AndroidTextModelId[] = ['qwen-small', 'qwen-balanced', 'qwen35-2b'];
export function selectedTextModel(): AndroidTextModelId {
  const saved = useConfigStore.getState().config?.androidTextModel;
  // A value this build doesn't know (a newer build's model) falls back to the default.
  return saved && TEXT_MODELS.includes(saved) ? saved : DEFAULT_TEXT_MODEL;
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
/**
 * The text model a job runs on. The bubble can run before the app's own launch steps, so an
 * existing Qwen3 1.7B download is kept here too before the new default applies.
 */
export async function resolveTextModel(): Promise<AndroidTextModelId> {
  await keepDownloadedTextModel().catch(() => undefined);
  return selectedTextModel();
}
export async function androidTextReadiness(): Promise<LocalReasoningReadiness> {
  return {
    status: (await modelReady(await resolveTextModel())) ? 'ready' : 'modelNotReady',
    contextSize: 4096,
    tokenCounting: false,
  };
}
export const LocalTextModel = {
  async processText(
    request: ReasoningRequest & { responseSchema?: object },
    chosen?: AndroidTextModelId,
  ): Promise<ReasoningResponse> {
    const model = chosen ?? (await resolveTextModel());
    return withAndroidInference(() =>
      exclusive(async () => {
        if (request.signal?.aborted) throw new Error(i18n.t('generationCancelled'));
        await AndroidDictation!.releaseParakeet();
        await AndroidDictation!.releaseMoonshine();
        if (!(await modelReady(model))) throw new Error(i18n.t('textDownloadNeeded'));
        if (!context || loaded !== model) {
          const loadStartedAt = Date.now();
          if (diagnostics) console.info('[android-reasoning] loading', model);
          if (context) await context.release();
          context = null;
          loaded = null;
          context = await initLlama({
            model: modelPath(model),
            n_ctx: 4096,
            cpu_strict: false,
            n_gpu_layers: 0,
            use_mlock: false,
          });
          loaded = model;
          if (diagnostics)
            console.info('[android-reasoning] loaded', model, Date.now() - loadStartedAt);
        }
        const engine = context;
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
    ).catch((error: unknown) => {
      // Network retries cannot fix native loading or local generation failures.
      if (error instanceof Error) {
        Object.assign(error, { retryable: false });
        if (error.message === 'Context is full')
          Object.assign(error, { code: 'LOCAL_CONTEXT_LIMIT' });
      }
      throw error;
    });
  },
  async release(): Promise<void> {
    return exclusive(async () => {
      if (context) await context.release();
      context = null;
      loaded = null;
    });
  },
};
