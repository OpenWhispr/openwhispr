import { Platform } from 'react-native';
import { withActiveProviderJob } from '@/android/shared/lib/providerJobActivity';
import { snapshotTextInference } from '@/lib/inferenceRouting';
import {
  TranscriptionService,
  isLocalModelMissingError,
} from '@/android/transcription/TranscriptionService';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import { getActiveCustomCleanupPrompt } from '@/android/shared/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { useSnippetsStore } from '@/android/store/useSnippetsStore';
import { requiresRealAccount } from '@/android/lib/accountAccess';
import { cleanupRunsOnDevice } from '@/lib/aiWorkflows';
import { cleanupTranscript } from '@/android/dictation/cleanupTranscript';
import { isDictationContext } from '@/android/shared/lib/dictationHints';
import { getLocalReasoningReadiness } from '@/android/shared/lib/localReasoning';
import { isNoSpeechError } from '@/android/shared/lib/permissions';
import { withRetry, type RetryOptions } from '@/android/shared/lib/retry';
import { expandSnippets } from '@/android/dictation/snippets';
import { isUsageLimitError } from '@/android/shared/lib/usageLimitError';
import { transcriptionLifecycle } from '@/android/transcription/transcriptionLifecycle';
import {
  cleanupToneForRequest,
  prepareDictation,
  transcriptionOnly,
} from '@/android/dictation/dictationLifecycle';
import type { TranscriptionRequest, TranscriptionResponse } from '@/android/types';
import { dlog, startTimer, wordCount } from '@/android/lib/debugLog';
import { bindRun, failureFields, sentWordsFor } from '@/android/dictation/dictationLog';
import { countWordHits } from '@/android/lib/debugLogChecks';

type ProcessingStage = 'transcribing' | 'cleaning';

export interface DictationProcessingLifecycle {
  signal?: AbortSignal;
  // Voice actions process the raw speech themselves; skip cleanup, agent actions and snippets.
  transcriptionOnly?: boolean;
  onStage?: (stage: ProcessingStage, details?: { fusedCleanup?: boolean }) => void;
  onTranscribeDone?: (result: TranscriptionResponse) => void;
  onCleanupDone?: (result: TranscriptionResponse) => void;
  onRawTranscript?: (text: string, result: TranscriptionResponse) => void;
  onFusedCleanupFallback?: (error: unknown) => void;
  // Polled after transcription completes, before the cleanup pass.
  // When it returns true the cleanup call is skipped and the raw transcript is
  // returned — the caller discards it. Lets a keyboard cancel avoid paying for
  // cleanup of a result the user already abandoned.
  shouldCancel?: () => boolean;
  /** The debug log's id for this dictation, carried on every line it writes. */
  run?: string;
}

export interface DictationProcessingResult {
  text: string;
  originalText: string;
  transcription: TranscriptionResponse;
  cleanupApplied: boolean;
  fusedCleanup: boolean;
}

// The transcript before any cleanup pass: returned for local/private transcripts
// that no chosen cleanup will clean, and when a cancel short-circuits cleanup.
function rawTranscriptResult(transcription: TranscriptionResponse): DictationProcessingResult {
  const originalText = transcription.originalText || transcription.text;
  return {
    text: originalText,
    originalText,
    transcription,
    cleanupApplied: false,
    fusedCleanup: false,
  };
}

// The pinned route decides where cleanup runs: a transcript made on this phone is cleaned where
// Text cleanup is set to run, Cloud, a key or On device (androidRoutingPolicy.keepTextLocal), as
// its Processing row shows. With nothing saved the route is pinned on the phone. Whether a pinned
// On-device cleanup still runs is read live, like cleanupEnabled.
function cleansLocalTranscript(request: TranscriptionRequest): boolean {
  if (!request.cleanupRoute) return false;
  if (request.cleanupRoute.mode !== 'local') return true;
  return cleanupRunsOnDevice(
    useConfigStore.getState().config,
    useProcessingModeStore.getState().activeMode,
    'none',
  );
}

// Cleanup runs On-Device without the user having saved On-Device for it: unset or held on Cloud in
// Local Mode, or held there automatically (pinnedInference), which a dictation change keeps in any
// mode. When Apple Intelligence can't run, AI Models already says that cleanup is skipped, so it is
// skipped quietly rather than warning on every transcript the user never asked to clean. The cached
// readiness outlives a fix in iOS Settings, so it is checked again before skipping.
async function skipsLocalModeCleanup(request: TranscriptionRequest): Promise<boolean> {
  if (Platform.OS === 'android' || request.cleanupRoute?.mode !== 'local') return false;
  const config = useConfigStore.getState().config;
  if (config?.inference?.cleanup?.mode === 'local' && !config.pinnedInference?.includes('cleanup'))
    return false;
  if ((await getLocalReasoningReadiness()).status === 'ready') return false;
  return (await getLocalReasoningReadiness({ refresh: true })).status !== 'ready';
}

// Android Style also applies to Qwen. The iOS keyboard offers tones only for Cloud/provider
// cleanup, so a tone picked there before Local Mode must not rewrite local dictations.
function cleanupContextForRequest(
  requestContext: TranscriptionRequest['requestContext'],
): 'keyboard' | 'recording' | undefined {
  if (requestContext === 'keyboard') return 'keyboard';
  if (requestContext === 'recording') return 'recording';
  return undefined;
}

// A failed transcription is only worth retrying when the failure is transient:
// a dropped connection or a 5xx server blip. Deterministic failures — auth,
// oversized audio, rate limits (4xx), a missing on-device model, no speech, or
// the fused-cleanup-unavailable signal (which must fall back, not retry) — won't
// recover from a retry and have to surface immediately.
export function isRetryableTranscriptionError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false;
  if (TranscriptionService.isFusedCleanupUnavailableError(error)) return false;
  if (isLocalModelMissingError(error)) return false;
  if (isNoSpeechError(error)) return false;
  if (isUsageLimitError(error)) return false;

  if (typeof error === 'object' && error !== null && 'retryable' in error) {
    const retryable = (error as { retryable?: unknown }).retryable;
    if (typeof retryable === 'boolean') return retryable;
  }

  const status =
    typeof error === 'object' && error !== null && 'status' in error
      ? (error as { status?: number }).status
      : undefined;
  if (status === undefined) return true; // network error, no HTTP response
  return status >= 500 && status !== 501; // 501 signals endpoint-unavailable, not transient
}

function transcriptionRetry(lifecycle: DictationProcessingLifecycle): RetryOptions {
  return {
    maxRetries: 2,
    initialDelay: 1000,
    // Stop the moment the user abandons the dictation; don't burn backoff time
    // retrying a result they've already cancelled.
    shouldRetry: (error) =>
      !transcriptionLifecycle.cancellationRequested(lifecycle) &&
      !lifecycle.shouldCancel?.() &&
      isRetryableTranscriptionError(error),
    onRetry: (attempt, error, delayMs) => {
      dlog.warn('dict', 'retry', {
        run: lifecycle.run,
        retry: attempt,
        wait_ms: delayMs,
        ...failureFields(error),
      });
      if (__DEV__) {
        console.warn(
          `[transcribeAndCleanup] transcription failed; retry ${attempt} in ${delayMs}ms`,
          error,
        );
      }
    },
  };
}

// One `dict transcribed` / `dict failed` line per transcription, retries included: where it ran,
// how long it took and how much came back. Never the words.
async function loggedTranscription(
  request: TranscriptionRequest,
  lifecycle: DictationProcessingLifecycle,
  fused: boolean,
  transcribe: () => Promise<TranscriptionResponse>,
): Promise<TranscriptionResponse> {
  const elapsed = startTimer();
  const fields = {
    run: lifecycle.run,
    provider: request.provider,
    model: request.inferenceRoute?.modelId,
    lang: request.language ?? 'auto',
    kind: fused ? 'fused' : 'serial',
  };
  try {
    const result = await transcribe();
    const sent = sentWordsFor(lifecycle.run);
    dlog.info('dict', 'transcribed', {
      ...fields,
      provider: result.provider ?? request.provider,
      ms: elapsed(),
      server_ms: result.processingMs,
      chars: (result.originalText || result.text).length,
      words: wordCount(result.originalText || result.text),
      cleanup: fused ? !!result.cleanupApplied : undefined,
      // How many of the dictionary words sent came back in the transcript: no provider reports
      // which it used, so this is the closest count of "accepted".
      dict_sent: sent.length || undefined,
      dict_hits: sent.length ? countWordHits(result.originalText || result.text, sent) : undefined,
    });
    return result;
  } catch (error) {
    dlog.error('dict', 'failed', { ...fields, ms: elapsed(), ...failureFields(error) });
    throw error;
  }
}

async function shouldAttemptFusedCloudCleanup(request: TranscriptionRequest): Promise<boolean> {
  if (
    request.provider !== 'cloud' ||
    request.cleanupRoute?.mode !== 'openwhispr' ||
    request.cleanupUnavailable
  ) {
    return false;
  }
  // A non-default keyboard tone must use the serial path: tone is injected via
  // /api/reason, which only the serial cleanup pass calls. That endpoint refuses
  // anonymous sessions, so they keep the fused cleanup and go without the tone.
  if (
    request.requestContext === 'keyboard' &&
    request.keyboardTone &&
    request.keyboardTone !== 'default' &&
    !requiresRealAccount(useAuthStore.getState().user)
  ) {
    return false;
  }
  // Same for a custom cleanup prompt: it is injected via /api/reason, and the
  // fused /api/transcribe cleanup accepts flags only.
  if (getActiveCustomCleanupPrompt() !== undefined) {
    return false;
  }
  if (!TranscriptionService.canAttemptFusedCloudCleanup()) {
    return false;
  }

  const cfg = useConfigStore.getState().config;
  const cleanupEnabled = cfg?.cleanupEnabled ?? true;
  if (!cleanupEnabled) {
    return false;
  }

  // Large/undecodable audio is uploaded as chunks, which the fused
  // transcribe+clean endpoint can't process (cleanup needs the full
  // transcript). Fall back to serial transcribe (chunked) + a separate cleanup
  // pass on the stitched text.
  if (await TranscriptionService.requestNeedsChunking(request)) {
    return false;
  }

  return true;
}

async function runSerialTranscribeAndCleanup(
  request: TranscriptionRequest,
  lifecycle: DictationProcessingLifecycle,
): Promise<DictationProcessingResult> {
  lifecycle.onStage?.('transcribing', { fusedCleanup: false });
  const transcription = await loggedTranscription(request, lifecycle, false, () =>
    withRetry(() => TranscriptionService.transcribe(request), transcriptionRetry(lifecycle)),
  );
  lifecycle.onTranscribeDone?.(transcription);

  const originalText = transcription.text;
  lifecycle.onRawTranscript?.(originalText, transcription);

  if (transcriptionOnly(lifecycle)) return rawTranscriptResult(transcription);

  // A transcript made on this phone leaves it only for the cleanup route pinned for it;
  // otherwise it is cleaned On device or not at all.
  if (transcription.provider === 'local' && !cleansLocalTranscript(request)) {
    dlog.info('clean', 'skipped', { run: lifecycle.run, why: 'local_transcript' });
    return rawTranscriptResult(transcription);
  }

  // Cancelled while transcribing: skip the cleanup call entirely. The
  // caller discards this result, so cleaning it would only waste the work.
  if (lifecycle.shouldCancel?.()) {
    dlog.info('clean', 'skipped', { run: lifecycle.run, why: 'cancelled' });
    return rawTranscriptResult(transcription);
  }
  if (await skipsLocalModeCleanup(request)) {
    dlog.info('clean', 'skipped', { run: lifecycle.run, why: 'no_model' });
    return rawTranscriptResult(transcription);
  }

  let cleanupWarning: string | undefined;
  let cleanupNotRun: true | undefined;
  lifecycle.onStage?.('cleaning', { fusedCleanup: false });
  // Tone applies only to keyboard dictation; snippet triggers to dictation
  // contexts (recording/keyboard) — never to file uploads.
  const finalText = await cleanupTranscript(originalText, {
    ...transcriptionLifecycle.signalOptions(lifecycle),
    inferenceRoute: request.cleanupRoute,
    cleanupUnavailable: request.cleanupUnavailable,
    requireProvider: transcription.provider === 'byok',
    onSkipped: (message, kind) => {
      cleanupWarning = message;
      cleanupNotRun = kind === 'setup' || undefined;
    },
    tone: cleanupToneForRequest(request),
    appCategory: request.keyboardAppCategory,
    includeSnippetTriggers: isDictationContext(request.requestContext),
    context: cleanupContextForRequest(request.requestContext),
    run: lifecycle.run,
  });
  const cleanupApplied = finalText !== originalText;
  const cleanedTranscription: TranscriptionResponse = {
    ...transcription,
    cleanupWarning,
    cleanupNotRun,
    text: finalText,
    originalText,
    cleanupApplied,
    fusedCleanup: false,
  };
  lifecycle.onCleanupDone?.(cleanedTranscription);

  return {
    text: finalText,
    originalText,
    transcription: cleanedTranscription,
    cleanupApplied,
    fusedCleanup: false,
  };
}

async function runTranscribeAndCleanup(
  request: TranscriptionRequest,
  lifecycle: DictationProcessingLifecycle = {},
): Promise<DictationProcessingResult> {
  if (!transcriptionOnly(lifecycle) && (await shouldAttemptFusedCloudCleanup(request))) {
    lifecycle.onStage?.('transcribing', { fusedCleanup: true });
    try {
      const transcription = await loggedTranscription(request, lifecycle, true, () =>
        withRetry(
          () => TranscriptionService.transcribeWithCloudCleanup(request),
          transcriptionRetry(lifecycle),
        ),
      );
      lifecycle.onTranscribeDone?.(transcription);

      const originalText = transcription.originalText || transcription.text;
      lifecycle.onRawTranscript?.(originalText, transcription);
      if (transcription.cleanupApplied) {
        if (lifecycle.shouldCancel?.()) return rawTranscriptResult(transcription);
        lifecycle.onCleanupDone?.(transcription);
        return {
          text: transcription.text,
          originalText,
          transcription,
          cleanupApplied: true,
          fusedCleanup: true,
        };
      }

      // Fused cleanup didn't apply; a separate cleanup pass would follow. Skip
      // it when the user has cancelled — the caller discards this result.
      if (lifecycle.shouldCancel?.()) {
        return rawTranscriptResult(transcription);
      }

      lifecycle.onStage?.('cleaning', { fusedCleanup: false });
      let cleanupWarning: string | undefined;
      let cleanupNotRun: true | undefined;
      const finalText = await cleanupTranscript(originalText, {
        ...transcriptionLifecycle.signalOptions(lifecycle),
        onSkipped: (reason, kind): void => {
          cleanupWarning = reason;
          cleanupNotRun = kind === 'setup' || undefined;
        },
        inferenceRoute: request.cleanupRoute,
        tone: cleanupToneForRequest(request),
        appCategory: request.keyboardAppCategory,
        includeSnippetTriggers: isDictationContext(request.requestContext),
        context: cleanupContextForRequest(request.requestContext),
        run: lifecycle.run,
      });
      const cleanedTranscription: TranscriptionResponse = {
        ...transcription,
        cleanupWarning,
        cleanupNotRun,
        text: finalText,
        originalText,
        cleanupApplied: finalText !== originalText,
        fusedCleanup: false,
      };
      lifecycle.onCleanupDone?.(cleanedTranscription);
      return {
        text: finalText,
        originalText,
        transcription: cleanedTranscription,
        cleanupApplied: finalText !== originalText,
        fusedCleanup: false,
      };
    } catch (error) {
      if (!TranscriptionService.isFusedCleanupUnavailableError(error)) {
        throw error;
      }
      dlog.warn('clean', 'fallback', {
        run: lifecycle.run,
        why: 'fused_unavailable',
        ...failureFields(error),
      });
      lifecycle.onFusedCleanupFallback?.(error);
    }
  }

  return runSerialTranscribeAndCleanup(request, lifecycle);
}

// Single chokepoint for snippet expansion: every dictation path (fused, serial,
// local/private, cancelled) flows through here. Expand the FINAL text — and the
// mirrored transcription.text — for dictation contexts only (`recording` /
// `keyboard`); `file` uploads are left untouched, matching desktop. `originalText`
// stays the raw, unexpanded transcript.
async function processTranscriptionJob(
  request: TranscriptionRequest,
  lifecycle: DictationProcessingLifecycle = {},
): Promise<DictationProcessingResult> {
  const captured = snapshotTextInference(request.provider);
  const pinnedRequest: TranscriptionRequest = {
    ...request,
    cleanupRoute: request.cleanupRoute ?? captured.cleanupRoute,
    cleanupUnavailable:
      request.cleanupUnavailable ??
      (request.cleanupRoute ? undefined : captured.cleanupUnavailable),
  };
  if (request.provider === 'byok' && !request.inferenceRoute) {
    throw new Error('The original provider route is unavailable. Start a new transcription.');
  }
  const result = await runTranscribeAndCleanup(pinnedRequest, lifecycle);
  result.transcription = {
    ...result.transcription,
    cleanupRoute: pinnedRequest.cleanupRoute,
    cleanupUnavailable: pinnedRequest.cleanupUnavailable,
  };
  if (transcriptionOnly(lifecycle) || !isDictationContext(request.requestContext)) return result;

  const snippetState = useSnippetsStore.getState();
  if (!snippetState.isLoaded || snippetState.entries.length === 0) return result;

  const expanded = expandSnippets(result.text, snippetState.entries);
  dlog.info('words', 'snippets', {
    run: lifecycle.run,
    snippets: snippetState.entries.length,
    expanded: expanded !== result.text,
    in_chars: result.text.length,
    out_chars: expanded.length,
  });
  if (expanded === result.text) return result;

  return {
    ...result,
    text: expanded,
    transcription: { ...result.transcription, text: expanded },
  };
}

export async function transcribeAndCleanup(
  request: TranscriptionRequest,
  lifecycle: DictationProcessingLifecycle = {},
): Promise<DictationProcessingResult> {
  const [preparedRequest, preparedLifecycle] = prepareDictation(request, lifecycle);
  bindRun(request.jobId ?? request.clientTranscriptionId, lifecycle.run);
  return withActiveProviderJob(
    request.provider === 'byok' ? (request.jobId ?? request.clientTranscriptionId) : undefined,
    () => processTranscriptionJob(preparedRequest, preparedLifecycle),
  );
}
