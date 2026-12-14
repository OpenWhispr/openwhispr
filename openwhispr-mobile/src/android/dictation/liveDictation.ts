import Constants from 'expo-constants';
import { AndroidDictation, dictationEvents } from '../../../modules/android-dictation/src';
import { api } from '@/android/lib/apiClient';
import { requiresRealAccount } from '@/android/lib/accountAccess';
import { dlog, startTimer, wordCount } from '@/android/lib/debugLog';
import { failureFields } from '@/android/dictation/dictationLog';
import {
  openCloudGatewayDictation,
  type CloudGatewayLiveSession,
  type WebSocketLike,
} from '@/android/dictation/cloudGatewayLive';
import { splitLlmDictionary } from '@/android/dictation/snippets';
import { countSpokenWords } from '@/android/insights';
import type { AndroidJob } from '@/android/pipeline';
import { promptTerms } from '@/android/providers/http';
import { getDictationAgentName } from '@/android/shared/lib/dictationAgent';
import { buildDictationHintTiers } from '@/android/shared/lib/dictationHints';
import {
  GROQ_PROMPT_CHARS,
  MAX_SHARED_KEYTERMS,
  PROMPT_HEAD_TERMS,
  formatDictionaryPrompt,
  promptLimitKeepingPersonal,
  sharedDictionaryPromptChars,
} from '@/android/shared/lib/transcriptionPromptCap';
import { UsageLimitError } from '@/android/shared/lib/usageLimitError';
import { getActiveCustomCleanupPrompt } from '@/android/shared/store/useCustomPromptsStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useUsageStore } from '@/android/store/useUsageStore';

/**
 * Live OpenWhispr Cloud bubble dictation: streams PCM audio over the regional WebSocket gateway
 * (`POST /api/gemini-live-token` -> `wss://.../v1/gemini/live`) while the bubble records, for
 * Dictation, Assistant (`write`), Translate (`translate`), and Edit selection (`edit`).
 *
 * `WavRecorder` writes the `.wav` backup in parallel, so any non-quota failure (transient network
 * blip, rate limit, slow handshake, or missed speech) returns `null` and lets `TranscriptionService`
 * upload the saved `.wav` to `POST /api/transcribe` without losing the take.
 */

interface GatewayTokenResponse {
  token?: string;
  clientSecret?: string;
  websocketUrl?: string;
  gatewayUrl?: string;
  model?: string;
  routedBackend?: string;
  supportsLivePartials?: boolean;
  targetLanguage?: string | null;
  omitLanguage?: boolean;
  cleanup?: boolean;
  cleanupModel?: string;
}

export interface LiveCloudDictationOutput {
  rawText: string;
  cleanedText?: string;
  cleanupModel?: string;
  cleanupMs?: number;
  durationSec: number;
  processingMs: number;
  model: string;
  backend?: string;
}

interface LiveTake {
  job: AndroidJob;
  run: string;
  abort: AbortController;
  session: CloudGatewayLiveSession | null;
  fatalError: Error | null;
  opening: Promise<CloudGatewayLiveSession | null>;
}

let current: LiveTake | null = null;
let listening = false;
let customSocketFactory: ((url: string, protocols: string[]) => WebSocketLike) | undefined;

/** Test seam for injecting a deterministic WebSocket factory without touching global WebSocket. */
export function setLiveDictationSocketFactoryForTests(
  factory?: (url: string, protocols: string[]) => WebSocketLike,
): void {
  customSocketFactory = factory;
}

function isCloudBubbleJob(job: AndroidJob): boolean {
  if (job.route.provider !== 'cloud' || !job.run) return false;
  if (!dictationEvents || !AndroidDictation?.streamDictationPcm) return false;
  const { user, sessionCookie } = useAuthStore.getState();
  // Guest onboarding sessions use `/api/transcribe` directly (`/api/gemini-live-token` requires an account).
  if (!sessionCookie || requiresRealAccount(user)) return false;
  return true;
}

function buildGatewayCleanupOptions(job: AndroidJob): Record<string, unknown> | undefined {
  if (job.mode !== 'dictate') return undefined;
  if (job.route.cleanupRoute?.mode !== 'openwhispr' || job.route.cleanupUnavailable) {
    return undefined;
  }
  const cfg = useConfigStore.getState().config;
  if (!(cfg?.cleanupEnabled ?? true)) return undefined;

  const spokenLang = job.language && job.language !== 'auto' ? job.language : undefined;
  const hintTiers = buildDictationHintTiers(true);
  const dictionary = splitLlmDictionary(hintTiers);
  const activeMode = useProcessingModeStore.getState().activeMode;
  const agentName = getDictationAgentName(cfg ?? { defaultMode: activeMode });
  const customPrompt = getActiveCustomCleanupPrompt();
  const tone = job.tone && job.tone !== 'default' ? job.tone : undefined;

  return {
    ...(spokenLang ? { language: spokenLang } : {}),
    ...(dictionary.personal.length > 0 ? { customDictionary: dictionary.personal } : {}),
    ...(dictionary.shared.length > 0 ? { sharedDictionary: dictionary.shared } : {}),
    ...(tone ? { tone } : {}),
    ...(tone && job.appCategory ? { appCategory: job.appCategory } : {}),
    ...(customPrompt ? { customPrompt } : {}),
    ...(agentName ? { agentName } : {}),
  };
}

interface ApiErrorShape {
  message?: string;
  status?: number;
  code?: string;
  data?: unknown;
}

// Duck-typed (matching ReasoningService) so unit tests mocking `apiClient` never pull in `expo/fetch`.
function isWeeklyWordLimitError(error: unknown): error is ApiErrorShape {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as ApiErrorShape;
  if (candidate.status !== 429 || candidate.code === 'RATE_LIMITED') return false;
  const payload = candidate.data as { limitReached?: unknown; code?: unknown } | undefined;
  if (payload?.code === 'RATE_LIMITED') return false;
  return payload?.limitReached === true;
}

async function openLiveSession(take: LiveTake): Promise<CloudGatewayLiveSession | null> {
  const { job } = take;
  const spokenLang = job.language && job.language !== 'auto' ? job.language : undefined;
  const cleanupOptions = buildGatewayCleanupOptions(job);

  try {
    const tokenData = await api.post<GatewayTokenResponse>(
      '/api/gemini-live-token',
      {
        purpose: 'dictation',
        gatewayVersion: 1,
        ...(spokenLang ? { language: spokenLang } : {}),
        ...(cleanupOptions ? { cleanup: true, cleanupOptions } : {}),
      },
      { signal: take.abort.signal },
    );
    if (current !== take || take.abort.signal.aborted) return null;

    const gatewayUrl = tokenData?.websocketUrl ?? tokenData?.gatewayUrl;
    const token = tokenData?.token ?? tokenData?.clientSecret;
    if (!gatewayUrl || !token) {
      dlog.info('dict', 'live.skipped', { run: take.run, why: 'no_gateway_url' });
      return null;
    }

    const promptTiers = buildDictationHintTiers(job.mode === 'dictate');
    const prompt = formatDictionaryPrompt(
      promptTiers,
      promptLimitKeepingPersonal(promptTiers, GROQ_PROMPT_CHARS),
      {
        sharedChars: sharedDictionaryPromptChars(GROQ_PROMPT_CHARS),
        sharedWords: MAX_SHARED_KEYTERMS,
        totalTerms: PROMPT_HEAD_TERMS,
      },
    );
    const session = openCloudGatewayDictation({
      gatewayUrl,
      token,
      model: tokenData.model,
      routedBackend: tokenData.routedBackend,
      supportsLivePartials: tokenData.supportsLivePartials,
      language: spokenLang,
      targetLanguage: tokenData.targetLanguage,
      omitLanguage: tokenData.omitLanguage,
      terms: promptTerms(prompt, 100),
      expectCleanup: Boolean(tokenData.cleanup && job.mode === 'dictate'),
      createSocket: customSocketFactory,
    });
    take.session = session;

    if (!AndroidDictation?.streamDictationPcm?.(take.run)) {
      dlog.info('dict', 'live.skipped', { run: take.run, why: 'take_not_held' });
      session.cancel();
      take.session = null;
      return null;
    }

    dlog.info('dict', 'live.start', {
      run: take.run,
      mode: job.mode,
      model: tokenData.model || 'gemini-3.5-transcribe-live',
      backend: tokenData.routedBackend || 'vertex-gemini-live',
      partials: tokenData.supportsLivePartials !== false,
      inline_cleanup: Boolean(tokenData.cleanup && job.mode === 'dictate'),
    });
    return session;
  } catch (error) {
    if (isWeeklyWordLimitError(error)) {
      take.fatalError = new UsageLimitError(error.message || 'Weekly word limit reached', {
        source: 'transcription',
        cause: error,
      });
      void useUsageStore
        .getState()
        .load()
        .catch(() => undefined);
      dlog.warn('dict', 'live.limit_reached', { run: take.run, ...failureFields(error) });
      return null;
    }
    if (!take.abort.signal.aborted) {
      dlog.warn('dict', 'live.skipped', {
        run: take.run,
        why: 'token_error',
        ...failureFields(error),
      });
    }
    return null;
  }
}

function reportStreamingUsage(
  take: LiveTake,
  rawText: string,
  audioMs: number,
  asrFinalMs: number,
  model: string,
): void {
  const version = Constants.expoConfig?.version;
  const spokenLang =
    take.job.language && take.job.language !== 'auto' ? take.job.language : undefined;
  const spokenWords = countSpokenWords(rawText);
  const audioDurationSeconds = Math.max(0.1, Math.round((audioMs / 1000) * 100) / 100);

  void api
    .post('/api/streaming-usage', {
      text: rawText,
      audioDurationSeconds,
      clientType: 'mobile',
      ...(version ? { appVersion: version, clientVersion: version } : {}),
      clientTranscriptionId: take.job.eventId,
      localDate: take.job.localDate,
      analyticsOccurredAt: take.job.startedAt,
      ...(spokenWords > 0 ? { analyticsWordCount: spokenWords, analyticsCounterVersion: 2 } : {}),
      sttProvider: 'gemini',
      sttModel: model,
      sttProcessingMs: Math.max(0, Math.round(asrFinalMs)),
      ...(spokenLang ? { sttLanguage: spokenLang } : {}),
    })
    .then(() => useUsageStore.getState().load())
    .catch((error: unknown) => {
      dlog.warn('net', 'streaming_usage.failed', { run: take.run, ...failureFields(error) });
    });
}

/** At a bubble take's start: opens a live Cloud WebSocket session while the bubble records. */
export function startLiveDictation(job: AndroidJob): void {
  cancelLiveDictation();
  if (!isCloudBubbleJob(job) || !job.run || !dictationEvents) return;
  if (!listening) {
    listening = true;
    dictationEvents.addListener('dictation-pcm', ({ run, audio, voiced }) => {
      if (current?.run === run) current.session?.send(audio, voiced);
    });
  }
  const take: LiveTake = {
    job,
    run: job.run,
    abort: new AbortController(),
    session: null,
    fatalError: null,
    opening: Promise.resolve(null),
  };
  take.opening = openLiveSession(take);
  current = take;
}

/** Cancels a live take that won't be transcribed (cancelled, silence, or superseded); [jobId] scopes to that take. */
export function cancelLiveDictation(jobId?: string): void {
  if (!current || (jobId && current.job.eventId !== jobId)) return;
  const active = current;
  current = null;
  active.abort.abort();
  active.session?.cancel();
  void active.opening.then((session) => session?.cancel());
}

/**
 * After Stop: returns the live Cloud gateway transcript (and inline cleanup when present), or `null`
 * so `TranscriptionService` runs the saved `.wav` through `POST /api/transcribe` instead.
 * Throws `UsageLimitError` immediately if the user's weekly free word quota is exhausted.
 */
export async function takeLiveCloudDictation(
  jobId: string,
  signal?: AbortSignal,
): Promise<LiveCloudDictationOutput | null> {
  const take = current;
  if (!take || take.job.eventId !== jobId) return null;
  current = null;

  const onAbort = () => {
    take.abort.abort();
    take.session?.cancel();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const elapsed = startTimer();
  try {
    const session = await take.opening;
    if (take.fatalError) {
      throw take.fatalError;
    }
    if (!session) {
      dlog.info('dict', 'live.result', { run: take.run, mode: 'batch', why: 'not_started' });
      return null;
    }
    const result = await session.finish();
    const stats = session.stats();
    const fields = {
      run: take.run,
      wait_ms: elapsed(),
      audio_ms: stats.audioMs,
      turns: stats.turns,
      interims: stats.interims,
      unheard_ms: stats.unheardMs,
      ended: stats.turnEnded,
      messages: stats.messages,
      after_end: stats.messagesAfterEnd,
      inline_cleanup: stats.inlineCleanup,
    };
    if (!result.ok) {
      dlog.warn('dict', 'live.result', { ...fields, mode: 'batch', why: result.why });
      return null;
    }

    dlog.info('dict', 'live.result', {
      ...fields,
      mode: 'live',
      model: result.model,
      backend: result.backend,
      partial_kept: result.partialKept || undefined,
      chars: result.rawText.length,
      words: wordCount(result.rawText),
    });

    reportStreamingUsage(take, result.rawText, stats.audioMs, result.asrFinalMs, result.model);

    return {
      rawText: result.rawText,
      cleanedText: result.cleanedText,
      cleanupModel: result.cleanupModel,
      cleanupMs: result.cleanupMs,
      durationSec: stats.audioMs / 1000,
      processingMs: result.asrFinalMs,
      model: result.model,
      backend: result.backend,
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
