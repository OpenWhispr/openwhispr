import { Platform } from 'react-native';
import type { ReasoningRequest, ReasoningResponse, ReasoningRoutingOptions } from '@/android/types';
import type { InferenceSelection } from '@/android/providers/mobileProviders';
import { buildProviderPrompt, stripThinkingTags } from '@/android/reasoning/buildProviderPrompt';
import { api } from '@/android/lib/apiClient';
import {
  buildChatOverNotePayload,
  type ChatOverNoteRequest,
} from '@/android/shared/lib/notes/chatOverNote';
import {
  fitsLocalCleanupOutput,
  fitsLocalReasoningBudget,
  getLocalReasoningReadiness,
  getLocalReasoningUnavailableMessage,
  isLocalReasoningRequired,
  LocalReasoningError,
} from '@/android/shared/lib/localReasoning';
import {
  buildLocalReasoningInstructions,
  LocalReasoningService,
} from '@/services/reasoning/LocalReasoningService';
import { dlog, startTimer } from '@/android/lib/debugLog';
import { failureFields } from '@/android/dictation/dictationLog';
import { ASSISTANT_OFF_BY_WORKSPACE } from '@/android/lib/assistantPolicy';

// Cleanup's lines go under `clean`, everything else (Assistant, translate, note chat) under `asst`.
const logArea = (scope: string | undefined) => (!scope || scope === 'cleanup' ? 'clean' : 'asst');

// Where processText will send a request, for the log only: it must never throw.
function placementFields(request: ReasoningRequest): Record<string, string | boolean | undefined> {
  try {
    const placement = resolveReasoningPlacement(request);
    return {
      scope: request.inferenceScope ?? 'cleanup',
      mode: placement.selection?.mode ?? 'openwhispr',
      provider: placement.selection?.providerId,
      model: placement.selection?.modelId,
      local: placement.localRequired,
    };
  } catch {
    return { scope: request.inferenceScope ?? 'cleanup' };
  }
}

interface ApiErrorLike {
  status?: number;
  code?: string;
}

// Duck-typed (not `instanceof ApiError`) so this module doesn't need to pull
// in the real apiClient — existing tests mock `{ api: { post } }` in
// isolation and would otherwise see an undefined ApiError import.
function isPolicyModeBlocked(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as ApiErrorLike;
  return e.status === 403 && e.code === 'POLICY_MODE_BLOCKED';
}

function isAssistantBlocked(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as ApiErrorLike;
  return e.status === 403 && e.code === 'POLICY_FEATURE_BLOCKED';
}

interface ReasonApiResponse {
  text: string;
  model: string;
  provider: string;
  processingMs: number;
}

interface CallApiOptions {
  systemPrompt?: string;
  customPrompt?: string;
  language?: string;
  locale?: string;
  customDictionary?: string[];
  sharedDictionary?: string[];
  tone?: string;
  appCategory?: string;
  agentName?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Cleanup keeps the dictated text when the server returns none. A chat answer must not, or the
   * whole prompt, notes included, would show as the answer.
   */
  keepTextOnEmptyReply?: boolean;
  requestPurpose?: 'agent';
}

export interface ReasoningPlacement {
  selection: InferenceSelection | undefined;
  usesProviders: boolean;
  localSelected: boolean;
  chosenProvider: boolean;
  privateContent: boolean;
  /** The request must try the local model first. */
  localRequired: boolean;
}

/** Where processText sends a request, so callers can fit a prompt to that route first. */
export function resolveReasoningPlacement(
  request: Pick<ReasoningRequest, 'inferenceScope' | 'inferenceRoute' | 'routing'>,
): ReasoningPlacement {
  const { getInferenceSelection } =
    require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
  const { routing } = request;
  const scope = request.inferenceScope ?? 'cleanup';
  const configuredSelection = request.inferenceRoute ?? getInferenceSelection(scope);
  const selection = configuredSelection ? { ...configuredSelection } : undefined;
  const usesProviders = selection?.mode === 'providers';
  const localSelected = selection?.mode === 'local';
  const chosenProvider = usesProviders && routing?.sendToChosenProvider === true;
  let privateContent = !chosenProvider && routing?.isPrivateNote === true;
  // Local Mode keeps requests on Android local unless the user chose otherwise. On iOS,
  // note formatting follows its own selection; cleanup and note chat retain the local preference.
  if (
    (Platform.OS === 'android' || scope !== 'notes') &&
    ((usesProviders && !chosenProvider) || localSelected)
  ) {
    const { useProcessingModeStore } =
      require('@/android/shared/store/useProcessingModeStore') as typeof import('@/android/shared/store/useProcessingModeStore');
    privateContent ||= useProcessingModeStore.getState().activeMode === 'private';
  }
  const localRequired =
    localSelected ||
    (usesProviders ? privateContent : !!routing && isLocalReasoningRequired(routing));
  return { selection, usesProviders, localSelected, chosenProvider, privateContent, localRequired };
}

export class ReasoningService {
  private static async callApi(
    text: string,
    options: CallApiOptions = {},
  ): Promise<ReasoningResponse> {
    const body: Record<string, unknown> = {
      text,
      clientType: 'mobile',
    };

    if (options.systemPrompt) {
      // Caller (e.g. action processing) provided its own prompt — preserve it
      // and skip server-side resolution.
      body.systemPrompt = options.systemPrompt;
    } else {
      // Let the API resolve the cleanup prompt: `language` is the spoken dictation
      // language, while `locale` is the UI locale (omitted on English-only Mobile).
      // promptMode "cleanup" keeps the API from treating a dictation that addresses
      // the assistant by name as a command: the voice assistant is the keyboard's
      // compose button.
      body.promptMode = 'cleanup';
      if (options.language) body.language = options.language;
      if (options.locale) body.locale = options.locale;
      if (options.customDictionary && options.customDictionary.length > 0) {
        body.customDictionary = options.customDictionary;
      }
      if (options.sharedDictionary && options.sharedDictionary.length > 0) {
        body.sharedDictionary = options.sharedDictionary;
      }
      if (options.tone && options.tone !== 'default') {
        body.tone = options.tone;
        if (options.appCategory) body.appCategory = options.appCategory;
      }
      if (options.customPrompt) body.customPrompt = options.customPrompt;
    }

    if (options.agentName) {
      body.agentName = options.agentName;
    }
    if (options.requestPurpose) body.requestPurpose = options.requestPurpose;

    let data: ReasonApiResponse;
    const elapsed = startTimer();
    try {
      data = await api.post<ReasonApiResponse>('/api/reason', body, {
        signal: options.signal,
        headers: options.timeoutMs
          ? {
              'X-OpenWhispr-Client-Timeout-Ms': String(options.timeoutMs),
              'X-OpenWhispr-Cleanup-Timeout-Ms': String(options.timeoutMs),
            }
          : undefined,
      });
    } catch (error) {
      if (isPolicyModeBlocked(error)) {
        throw new Error("Your organization's policy doesn't allow OpenWhispr cloud AI.");
      }
      if (isAssistantBlocked(error)) throw new Error(ASSISTANT_OFF_BY_WORKSPACE);
      throw error;
    }

    dlog.info('net', 'reason.reply', {
      route: 'POST /api/reason',
      ms: elapsed(),
      provider: data.provider || 'cloud',
      model: data.model || 'unknown',
      server_ms: data.processingMs,
      client_prompt: !!options.systemPrompt,
      purpose: options.requestPurpose,
      dict_sent: (options.customDictionary?.length ?? 0) + (options.sharedDictionary?.length ?? 0),
      empty: !data.text || undefined,
    });
    const keepText = options.keepTextOnEmptyReply ?? true;
    const content = stripThinkingTags(data.text || (keepText ? text : ''));

    if (__DEV__) {
      console.log(
        `[reasoning] provider=${data.provider || 'cloud'} model=${data.model || 'unknown'} serverMs=${
          data.processingMs ?? 'unknown'
        }`,
      );
    }

    return {
      text: content,
      model: data.model || 'unknown',
    };
  }

  static async processText(request: ReasoningRequest): Promise<ReasoningResponse> {
    const area = logArea(request.inferenceScope);
    const fields = placementFields(request);
    const elapsed = startTimer();
    dlog.info(area, 'reasoning.request', {
      ...fields,
      in_chars: request.text?.length ?? 0,
      system: !!request.systemPrompt,
    });
    try {
      const result = await ReasoningService.processTextOnRoute(request);
      dlog.info(area, 'reasoning.done', {
        ...fields,
        model: result.model || (fields.model as string | undefined),
        ms: elapsed(),
        out_chars: result.text.length,
      });
      return result;
    } catch (error) {
      dlog.error(area, 'reasoning.failed', { ...fields, ms: elapsed(), ...failureFields(error) });
      throw error;
    }
  }

  private static async processTextOnRoute(request: ReasoningRequest): Promise<ReasoningResponse> {
    const {
      text,
      systemPrompt,
      customPrompt,
      language,
      locale,
      customDictionary,
      sharedDictionary,
      signal,
      timeoutMs,
      tone,
      appCategory,
      agentName,
      routing,
      requestPurpose,
    } = request;
    const { resolveMobileProviderRoute } =
      require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
    const scope = request.inferenceScope ?? 'cleanup';
    const {
      selection,
      usesProviders,
      localSelected,
      chosenProvider,
      privateContent,
      localRequired,
    } = resolveReasoningPlacement(request);
    const allowCloudFallback = routing?.allowCloudFallback === true;
    const localRequest =
      (usesProviders || localSelected) && !systemPrompt
        ? { ...request, ...buildProviderPrompt(request) }
        : request;

    if (localRequired) {
      if (
        Platform.OS === 'android' &&
        scope === 'cleanup' &&
        !systemPrompt &&
        (localSelected || usesProviders || !!routing)
      ) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { isTextEditModel, LocalTextModel, selectedCleanupModel } =
          require('@/android/LocalTextModel') as typeof import('@/android/LocalTextModel');
        const readiness = await getLocalReasoningReadiness({ scope: 'cleanup' });
        if (readiness.status === 'ready') {
          const cleanupModel = selectedCleanupModel();
          if (isTextEditModel(cleanupModel)) {
            try {
              return await LocalTextModel.cleanText(request, cleanupModel);
            } catch (error) {
              if (!allowCloudFallback || signal?.aborted) throw error;
              dlog.warn(logArea(scope), 'local.fallback', {
                scope,
                why: 'local_failed',
                ...failureFields(error),
              });
            }
          } else {
            const qwenCleanupRequest = { ...request, ...buildProviderPrompt(request) };
            const instructions = buildLocalReasoningInstructions(qwenCleanupRequest);
            const fits = await fitsLocalReasoningBudget({
              instructions,
              prompt: qwenCleanupRequest.text,
              readiness,
            });
            if (!fits) {
              dlog.warn(logArea(scope), 'local.too_long', { scope, cloud: allowCloudFallback });
              if (!allowCloudFallback) {
                throw new LocalReasoningError(
                  'LOCAL_CONTEXT_LIMIT',
                  'This request is too large for the selected local model.',
                );
              }
            } else {
              try {
                return await LocalTextModel.processText(qwenCleanupRequest, cleanupModel);
              } catch (error) {
                if (!allowCloudFallback || signal?.aborted) throw error;
                dlog.warn(logArea(scope), 'local.fallback', {
                  scope,
                  why: 'local_failed',
                  ...failureFields(error),
                });
              }
            }
          }
        } else if (!allowCloudFallback) {
          throw new LocalReasoningError(
            'LOCAL_REASONING_UNAVAILABLE',
            getLocalReasoningUnavailableMessage(readiness),
            { readiness },
          );
        }
      } else {
        if (!localRequest.systemPrompt && !allowCloudFallback) {
          throw new LocalReasoningError(
            'LOCAL_REASONING_UNAVAILABLE',
            'This content cannot be sent to cloud AI without explicit confirmation.',
          );
        }

        if (localRequest.systemPrompt) {
          const readiness = await getLocalReasoningReadiness();
          if (readiness.status === 'ready') {
            const instructions = buildLocalReasoningInstructions(localRequest);
            const fits =
              (await fitsLocalReasoningBudget({
                instructions,
                prompt: localRequest.text,
                readiness,
              })) &&
              // The input fitting the context isn't enough for cleanup: its reply is as long as the
              // transcript, and Apple Intelligence cuts it off at LOCAL_OUTPUT_TOKEN_RESERVE without an
              // error.
              (Platform.OS !== 'ios' ||
                scope !== 'cleanup' ||
                (await fitsLocalCleanupOutput(text)));

            if (!fits) {
              dlog.warn(logArea(scope), 'local.too_long', { scope, cloud: allowCloudFallback });
              if (!allowCloudFallback) {
                throw new LocalReasoningError(
                  'LOCAL_CONTEXT_LIMIT',
                  Platform.OS === 'android'
                    ? 'This request is too large for the selected local model.'
                    : 'This request is too large for local Apple Intelligence.',
                );
              }
            } else {
              try {
                return await LocalReasoningService.processText(localRequest);
              } catch (error) {
                // A cancelled or timed-out request is over; it must not start again in the cloud.
                if (!allowCloudFallback || signal?.aborted) throw error;
                dlog.warn(logArea(scope), 'local.fallback', {
                  scope,
                  why: 'local_failed',
                  ...failureFields(error),
                });
              }
            }
          } else if (!allowCloudFallback) {
            throw new LocalReasoningError(
              'LOCAL_REASONING_UNAVAILABLE',
              getLocalReasoningUnavailableMessage(readiness),
              { readiness },
            );
          }
        }
      }
    }

    if (localSelected) {
      throw new LocalReasoningError(
        'LOCAL_REASONING_UNAVAILABLE',
        'On-device AI is unavailable for this request. Choose a provider or OpenWhispr Cloud in AI Models.',
      );
    }

    if (usesProviders) {
      const route = await resolveMobileProviderRoute(
        scope,
        selection,
        privateContent,
        allowCloudFallback || chosenProvider,
      );
      const { processProviderText } =
        require('@/services/providers/ProviderExecution') as typeof import('@/services/providers/ProviderExecution');
      const prompt = { systemPrompt: localRequest.systemPrompt as string, text: localRequest.text };
      const result = await processProviderText({
        route,
        ...prompt,
        temperature: request.temperature ?? (request.systemPrompt ? undefined : 0),
        maxTokens: request.maxTokens,
        signal,
      });
      return { ...result, text: stripThinkingTags(result.text) };
    }

    return this.callApi(text, {
      systemPrompt,
      customPrompt,
      language,
      locale,
      customDictionary,
      sharedDictionary,
      signal,
      timeoutMs,
      tone,
      appCategory,
      agentName,
      requestPurpose,
    });
  }

  static async chatOverNote(request: ChatOverNoteRequest): Promise<ReasoningResponse> {
    return this.chat({
      ...buildChatOverNotePayload(request),
      signal: request.signal,
      routing: request.routing,
      inferenceRoute: request.inferenceRoute,
    });
  }

  /** Sends an already-built chat payload through the Note Chat route. */
  static async chat(request: {
    systemPrompt: string;
    text: string;
    signal?: AbortSignal;
    routing?: ReasoningRoutingOptions;
    inferenceRoute?: ReasoningRequest['inferenceRoute'];
  }): Promise<ReasoningResponse> {
    const { getInferenceSelection } =
      require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
    const selection = request.inferenceRoute ?? getInferenceSelection('noteChat');
    if (selection?.mode === 'providers' || selection?.mode === 'local') {
      return this.processText({
        text: request.text,
        systemPrompt: request.systemPrompt,
        signal: request.signal,
        inferenceScope: 'noteChat',
        inferenceRoute: request.inferenceRoute,
        routing: request.routing,
      });
    }
    // Cloud note chat keeps its pre-BYOK behavior: the consent dialog in the
    // editor is the privacy gate, and the answer always comes from the hosted model.
    return this.callApi(request.text, {
      systemPrompt: request.systemPrompt,
      signal: request.signal,
      keepTextOnEmptyReply: false,
    });
  }
}
