import { Platform } from 'react-native';
import { resolveMobileInferenceRoute } from '@/android/providers/mobileProviders';
import { ReasoningService } from '@/android/reasoning/ReasoningService';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import { getActiveCustomCleanupPrompt } from '@/android/shared/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { requiresRealAccount } from '@/android/lib/accountAccess';
import type {
  KeyboardTone,
  ToneAppCategory,
  LocalReasoningReadiness,
  ReasoningRequest,
  TextInferenceSnapshot,
} from '@/android/types';
import { getDictationAgentName } from '@/android/shared/lib/dictationAgent';
import { buildDictationHintTiers } from '@/android/shared/lib/dictationHints';
import { splitLlmDictionary, type LlmDictionary } from '@/android/dictation/snippets';
import { fitDictionaryOnDevice } from '@/android/shared/lib/onDeviceDictionary';
import {
  buildProviderPrompt,
  buildTunedCleanupPrompt,
} from '@/android/reasoning/buildProviderPrompt';
import { capDictionaryForLocalGguf, hasSpokenContent } from '@/android/cleanupOutput';
import { isTextEditModel, selectedCleanupModel } from '@/android/cleanupSelection';
import { splitAtSentenceEnds } from '@/android/splitAtSentenceEnds';
import {
  createTimeoutSignal,
  localCleanupInstructions,
} from '@/android/dictation/cleanupLifecycle';
import {
  LOCAL_CLEANUP_MAX_TRANSCRIPT_TOKENS,
  countLocalReasoningTokens,
  estimateLocalTokens,
  getLocalReasoningReadiness,
  getLocalReasoningUnavailableMessage,
  LocalReasoningError,
  UNSUPPORTED_LANGUAGE_MESSAGE,
} from '@/android/shared/lib/localReasoning';
import { withRetry, createApiRetryStrategy } from '@/android/shared/lib/retry';
import { dlog } from '@/android/lib/debugLog';
import { cleanupChecks, countWordHits } from '@/android/lib/debugLogChecks';
import { failureFields, routeFields } from '@/android/dictation/dictationLog';

// Only 'keyboard' and 'recording' are dictation, where the prompt is told the assistant's name.
type DictationCleanupContext = 'keyboard' | 'recording';
type CleanupContext = DictationCleanupContext | 'notes' | 'meeting';

export type CleanupSkip = 'setup' | 'failed';

interface CleanupOptions
  extends Pick<TextInferenceSnapshot, 'cleanupRoute' | 'cleanupUnavailable'> {
  inferenceRoute?: ReasoningRequest['inferenceRoute'];
  requireProvider?: boolean;
  /**
   * Cleanup didn't change the words. `setup` means it never ran because nothing is saved for it
   * under a key Default, or Cloud cleanup needs a signed-in account; `failed` means it ran, tried
   * to, or its saved choice can't run (a removed key, a model that isn't on the phone).
   */
  onSkipped?: (reason: string, kind: CleanupSkip) => void;
  signal?: AbortSignal;
  tone?: KeyboardTone;
  // Sent only with a tone; on its own it says nothing.
  appCategory?: ToneAppCategory;
  includeSnippetTriggers?: boolean;
  context?: CleanupContext;
  /** The debug log's id for the dictation this cleans. */
  run?: string;
}

export const CLEANUP_TIMEOUT_MS = 12_000;
export const CLEANUP_MAX_RETRIES = 1;
export const CLEANUP_INITIAL_RETRY_DELAY_MS = 750;

// Apple Intelligence writes a cleaned copy about as long as the transcript, at roughly 30 tokens a
// second on an iPhone 15 Pro (Apple's figure), so a long one can't finish in Cloud's 12 s. The rate
// here is lower so a slower or busier iPhone still finishes; the [reasoning] dev log reports the
// real one. The startup allowance covers the readiness and budget checks and loading the model.
const LOCAL_CLEANUP_TOKENS_PER_SECOND = 25;
const LOCAL_CLEANUP_STARTUP_MS = 5_000;

function localCleanupTimeoutMs(transcriptTokens: number): number {
  return Math.max(
    CLEANUP_TIMEOUT_MS,
    LOCAL_CLEANUP_STARTUP_MS + (transcriptTokens / LOCAL_CLEANUP_TOKENS_PER_SECOND) * 1000,
  );
}

const TOO_LONG_FOR_ON_DEVICE = 'This transcript is too long for On-Device cleanup.';

// Why an on-device pass can't run, or the transcript's length in tokens.
async function prepareLocalRun(
  text: string,
): Promise<{ skipReason: string } | { tokens?: number; readiness?: LocalReasoningReadiness }> {
  if (Platform.OS === 'android') return {};
  let readiness = await getLocalReasoningReadiness();
  // The cached answer outlives a fix in iOS Settings, so check again before refusing.
  if (readiness.status !== 'ready') readiness = await getLocalReasoningReadiness({ refresh: true });
  if (readiness.status !== 'ready') {
    return { skipReason: getLocalReasoningUnavailableMessage(readiness) };
  }
  const tokens = (await countLocalReasoningTokens({ prompt: text })) ?? estimateLocalTokens(text);
  return tokens > LOCAL_CLEANUP_MAX_TRANSCRIPT_TOKENS
    ? { skipReason: TOO_LONG_FOR_ON_DEVICE }
    : { tokens, readiness };
}

// Apple Intelligence's common failures say what happened. The only signal a cleanup run gets is
// its timeout, so a cancelled one took too long.
function cleanupFailureReason(error: unknown): string {
  if (Platform.OS === 'ios' && error instanceof LocalReasoningError) {
    if (error.code === 'APPLE_LLM_CANCELLED') return 'Apple Intelligence took too long.';
    if (error.code === 'APPLE_LLM_RATE_LIMITED') return 'Apple Intelligence was busy.';
    if (error.code === 'APPLE_LLM_UNSUPPORTED_LANGUAGE') return UNSUPPORTED_LANGUAGE_MESSAGE;
    if (error.code === 'LOCAL_CONTEXT_LIMIT' || error.code === 'APPLE_LLM_CONTEXT_LIMIT') {
      return TOO_LONG_FOR_ON_DEVICE;
    }
  }
  return 'Cleanup failed.';
}

function isDictationCleanupContext(context: CleanupContext | undefined): boolean {
  return context === 'keyboard' || context === 'recording';
}

// Applies the user's configured post-transcription cleanup. Returns the
// original text unchanged when cleanup is disabled or the reasoning call
// fails, so callers can always use the result as the canonical transcript.
export async function cleanupTranscript(
  rawText: string,
  options: CleanupOptions = {},
): Promise<string> {
  const cfg = useConfigStore.getState().config;
  const run = options.run;
  const skipped = (why: string) => dlog.info('clean', 'skipped', { run, why });
  if (!(cfg?.cleanupEnabled ?? true)) {
    skipped('off');
    return rawText;
  }
  // The serial pass goes through /api/reason, which refuses an anonymous
  // onboarding session (the fused pass inside /api/transcribe does not). Skip
  // the doomed round trip and hand the transcript back as is — exactly what
  // the failure path would have done after the 403.
  // Nothing to clean. Sending empty text to the reasoning model invites it to
  // echo its own instructions ("Transcribed speech to clean…") as the result,
  // which would then be inserted as a phantom transcript.
  if (!rawText.trim()) {
    skipped('too_short');
    return rawText;
  }

  const preferred = cfg?.preferredLanguage;
  const lang = preferred && preferred !== 'auto' ? preferred : undefined;
  const hintTiers = buildDictationHintTiers(options.includeSnippetTriggers ?? false);
  let dictionary = splitLlmDictionary(hintTiers);

  const activeMode = useProcessingModeStore.getState().activeMode;
  // The cleanup prompt keeps the assistant's name as dictated words. Saying it gives no command:
  // the voice assistant is the keyboard's compose button.
  const agentName = isDictationCleanupContext(options.context)
    ? getDictationAgentName(cfg ?? { defaultMode: activeMode })
    : undefined;

  const snapshottedRoute = options.inferenceRoute ?? options.cleanupRoute;
  if (options.cleanupUnavailable) {
    skipped('policy');
    // Nothing saved for cleanup is a setup choice; a saved provider that can't run has failed.
    options.onSkipped?.(options.cleanupUnavailable, cfg?.inference?.cleanup ? 'failed' : 'setup');
    return rawText;
  }
  const configuredRoute = snapshottedRoute ?? cfg?.inference?.cleanup;
  const requireProvider =
    options.requireProvider || (!configuredRoute && activeMode === 'providers');
  if (requireProvider && !snapshottedRoute && configuredRoute?.mode !== 'providers') {
    skipped('no_provider');
    options.onSkipped?.(
      'Choose a cleanup provider in AI Models. Your raw transcript is saved.',
      'setup',
    );
    return rawText;
  }
  if (
    (configuredRoute?.mode === 'openwhispr' || !configuredRoute) &&
    requiresRealAccount(useAuthStore.getState().user)
  ) {
    skipped('guest');
    options.onSkipped?.(
      'Sign in to use OpenWhispr cleanup. Your raw transcript is saved.',
      'setup',
    );
    return rawText;
  }
  const resolved = resolveMobileInferenceRoute({
    scope: 'cleanup',
    selection: configuredRoute ?? { mode: 'openwhispr' },
    privateContent: false,
    policy: { status: 'unmanaged' },
  });
  if (!resolved.ok) {
    skipped('no_route');
    // Only a saved route can fail to resolve.
    options.onSkipped?.(
      'The cleanup route is unavailable. Your raw transcript is saved.',
      'failed',
    );
    return rawText;
  }
  const inferenceRoute = resolved.route;
  // First-use CPU model loading and prefill are slower than a hosted request.
  // Keep the existing network timeout; local work remains user-cancellable.
  let timeoutMs =
    Platform.OS === 'android' && inferenceRoute.mode === 'local' ? 120_000 : CLEANUP_TIMEOUT_MS;
  // A cleanup provider route only ever comes from the provider the user saved for cleanup, so it is
  // sent there even in On-Device mode. An on-device route takes the privacy hint. A Cloud route is
  // either the user's choice or a Cloud fallback they just consented to while still in private
  // mode; hinting it would make ReasoningService demand local reasoning and fail the cleanup.
  const routing =
    inferenceRoute.mode === 'providers'
      ? { sendToChosenProvider: true }
      : inferenceRoute.mode === 'local'
        ? { isPrivateNote: useProcessingModeStore.getState().activeMode === 'private' }
        : undefined;
  // One request for the on-device budget and the call itself, so the two can't drift.
  const request: ReasoningRequest = {
    text: rawText,
    inferenceRoute,
    inferenceScope: 'cleanup',
    ...(routing ? { routing } : {}),
    // Pass spoken language only; omit locale (UI language, not dictation language)
    // so openwhispr-api uses the default English base prompt.
    language: lang,
    tone: options.tone,
    ...(options.tone && options.tone !== 'default' && options.appCategory
      ? { appCategory: options.appCategory }
      : {}),
    agentName,
    customPrompt: getActiveCustomCleanupPrompt(),
  };
  const withDictionary = ({ personal, shared }: LlmDictionary): ReasoningRequest => ({
    ...request,
    customDictionary: personal.length > 0 ? personal : undefined,
    ...(shared.length > 0 ? { sharedDictionary: shared } : {}),
  });
  // Say why an on-device pass can't run, rather than retrying into a generic failure.
  if (inferenceRoute.mode === 'local') {
    const localRun = await prepareLocalRun(rawText);
    if ('skipReason' in localRun) {
      skipped('no_model');
      options.onSkipped?.(`${localRun.skipReason} Your raw transcript is saved.`, 'failed');
      return rawText;
    }
    if (Platform.OS === 'ios' && localRun.tokens !== undefined) {
      timeoutMs = localCleanupTimeoutMs(localRun.tokens);
    }
    // Built as ReasoningService builds the on-device cleanup prompt.
    const readiness =
      localRun.readiness ??
      (Platform.OS === 'android'
        ? await getLocalReasoningReadiness({ scope: 'cleanup' })
        : undefined);
    const usesTextEdit = Platform.OS === 'android' && isTextEditModel(selectedCleanupModel(cfg));
    dictionary = await fitDictionaryOnDevice(
      hintTiers,
      (candidate) => {
        const capped = usesTextEdit ? capDictionaryForLocalGguf(candidate) : candidate;
        const candidateRequest = withDictionary(capped);
        if (usesTextEdit) {
          const tuned = buildTunedCleanupPrompt(candidateRequest);
          const sampleText = tuned.isDefaultProfile
            ? (splitAtSentenceEnds(rawText, 600)[0] ?? rawText)
            : rawText;
          return {
            instructions: tuned.systemPrompt,
            prompt: tuned.buildUserContent(sampleText),
          };
        }
        const prompt = buildProviderPrompt(candidateRequest);
        return {
          instructions: localCleanupInstructions(candidateRequest, prompt),
          prompt: prompt.text,
        };
      },
      readiness,
    );
    if (usesTextEdit) {
      dictionary = capDictionaryForLocalGguf(dictionary);
    }
  }
  const finalRequest = withDictionary(dictionary);
  const target = {
    run,
    ...routeFields(inferenceRoute),
    tone: options.tone,
    category: options.tone && options.tone !== 'default' ? options.appCategory : undefined,
    dict_sent: dictionary.personal.length + dictionary.shared.length,
    dict_total: hintTiers.reduce((total, tier) => total + tier.length, 0),
  };

  try {
    const startedAt = Date.now();
    let retryCount = 0;
    const result = await withRetry(
      async () => {
        const { signal, cancel } = createTimeoutSignal(timeoutMs, options);
        try {
          return await ReasoningService.processText({ ...finalRequest, signal, timeoutMs });
        } finally {
          cancel();
        }
      },
      {
        ...createApiRetryStrategy(),
        maxRetries: CLEANUP_MAX_RETRIES,
        initialDelay: CLEANUP_INITIAL_RETRY_DELAY_MS,
        onRetry: (attempt, error, delayMs) => {
          retryCount = attempt;
          dlog.warn('clean', 'retry', {
            run,
            retry: attempt,
            wait_ms: delayMs,
            ...failureFields(error),
          });
          if (__DEV__) {
            console.log(
              `[cleanup] retry=${attempt} delayMs=${delayMs} error=${
                configuredRoute?.mode === 'providers'
                  ? 'provider request failed'
                  : error instanceof Error
                    ? error.message
                    : String(error)
              }`,
            );
          }
        },
      },
    );
    if (__DEV__) {
      console.log(`[cleanup] elapsedMs=${Date.now() - startedAt} retries=${retryCount}`);
    }
    // A reasoning model can spend its whole reply thinking; an empty result
    // would otherwise replace the transcript with nothing. Pure-filler speech
    // ("uh um") legitimately cleans to empty so dictation treats it as noSpeech.
    if (!result.text.trim()) {
      if (!hasSpokenContent(rawText)) {
        dlog.info('clean', 'done', {
          ...target,
          model: result.model || target.model,
          ms: Date.now() - startedAt,
          retry: retryCount || undefined,
          in_chars: rawText.length,
          out_chars: 0,
        });
        return '';
      }
      dlog.warn('clean', 'fallback', {
        ...target,
        why: 'rejected_empty',
        ms: Date.now() - startedAt,
      });
      options.onSkipped?.('Cleanup returned no text. Your raw transcript is saved.', 'failed');
      return rawText;
    }
    try {
      // Log-only checks: nothing here rejects the reply. The instructions are compared without
      // the dictionary, so a dictionary word in the output isn't an echo.
      const sentWords = [...dictionary.personal, ...dictionary.shared];
      const checks = cleanupChecks(rawText, result.text, buildProviderPrompt(request).systemPrompt);
      dlog[checks.too_long || checks.echo ? 'warn' : 'info']('clean', 'done', {
        ...target,
        model: result.model || target.model,
        ms: Date.now() - startedAt,
        retry: retryCount || undefined,
        in_chars: rawText.length,
        out_chars: result.text.length,
        ratio: checks.ratio,
        too_long: checks.too_long,
        echo: checks.echo,
        reason: checks.echo_kind,
        dict_hits_in: sentWords.length ? countWordHits(rawText, sentWords) : undefined,
        dict_hits_out: sentWords.length ? countWordHits(result.text, sentWords) : undefined,
      });
    } catch {
      /* The log never changes the result. */
    }
    return result.text;
  } catch (err) {
    dlog.error('clean', 'fallback', {
      ...target,
      why: (err as { name?: unknown } | null)?.name === 'AbortError' ? 'timeout' : 'error',
      ...failureFields(err),
    });
    options.onSkipped?.(`${cleanupFailureReason(err)} Your raw transcript is saved.`, 'failed');
    if (configuredRoute?.mode !== 'providers')
      console.warn('Reasoning failed after retries, using original transcription:', err);
    return rawText;
  }
}
