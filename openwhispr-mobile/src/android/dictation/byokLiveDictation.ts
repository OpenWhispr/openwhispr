import { AndroidDictation, dictationEvents } from '../../../modules/android-dictation/src';
import { dlog, startTimer, wordCount } from '@/android/lib/debugLog';
import { failureFields, rememberSentWords } from '@/android/dictation/dictationLog';
import type { AndroidJob } from '@/android/pipeline';
import { elevenLabsKeytermTiers, elevenLabsKeyterms } from '@/android/providers/elevenlabs';
import {
  ELEVENLABS_LIVE_MODEL,
  MAX_REALTIME_KEYTERMS,
  MAX_REALTIME_KEYTERM_CHARS,
  openElevenLabsLiveDictation,
} from '@/android/providers/elevenLabsLive';
import { GEMINI_LIVE_MODEL, openGeminiLiveDictation } from '@/android/providers/geminiLive';
import { promptTerms } from '@/android/providers/http';
import type { ByokLiveSession } from '@/android/providers/liveAudio';
import { buildDictationHintTiers } from '@/android/shared/lib/dictationHints';
import {
  MAX_SHARED_KEYTERMS,
  PROMPT_HEAD_TERMS,
  dictionaryPromptLimit,
  formatDictionaryPrompt,
  sharedDictionaryPromptChars,
} from '@/android/shared/lib/transcriptionPromptCap';
import { resolveMobileProviderRoute } from '@/lib/inferenceRouting';
import { subscribeProviderCredentialChanges } from '@/services/providers/ProviderCredentials';
import { providerApiKey } from '@/services/providers/ProviderExecution.android';

/**
 * Live BYOK bubble dictation coordinator (`gemini-transcribe-live-1` & `scribe_v3_live`):
 * streams 16 kHz PCM from `DictationPcmTap` while the bubble records, with normal release-to-paste
 * behavior (no live preview popup or field typing). `WavRecorder` writes the `.wav` backup in
 * parallel, so any live session failure or retry returns `null` and falls straight through to the
 * provider's batch model (`gemini-transcribe-1` / `scribe_v3`).
 */

type ByokLiveProviderId = 'elevenlabs' | 'gemini';

interface LiveTake {
  jobId: string;
  run: string;
  providerId: ByokLiveProviderId;
  modelId: string;
  credentialRef?: string;
  abort: AbortController;
  session: ByokLiveSession | null;
  opening: Promise<ByokLiveSession | null>;
}

let current: LiveTake | null = null;
let listening = false;

export function isByokLiveModel(
  providerId: string | undefined,
  modelId: string | undefined,
): providerId is ByokLiveProviderId {
  return (
    (providerId === 'elevenlabs' && modelId === ELEVENLABS_LIVE_MODEL) ||
    (providerId === 'gemini' && modelId === GEMINI_LIVE_MODEL)
  );
}

function buildLiveTerms(
  providerId: ByokLiveProviderId,
  route: { providerId: string; endpoint: string; modelId: string },
  includeSnippets: boolean,
): string[] {
  const byokTiers = buildDictationHintTiers(includeSnippets);
  if (providerId === 'elevenlabs') {
    const promptTiers = elevenLabsKeytermTiers(byokTiers, MAX_REALTIME_KEYTERM_CHARS);
    const limit = MAX_REALTIME_KEYTERMS * (MAX_REALTIME_KEYTERM_CHARS + 2);
    const prompt = formatDictionaryPrompt(promptTiers, limit, {
      sharedChars: sharedDictionaryPromptChars(limit),
      sharedWords: MAX_SHARED_KEYTERMS,
      totalTerms: MAX_REALTIME_KEYTERMS,
    });
    return elevenLabsKeyterms(
      promptTerms(prompt, Number.MAX_SAFE_INTEGER),
      MAX_REALTIME_KEYTERMS,
      MAX_REALTIME_KEYTERM_CHARS,
    );
  }
  const limit = dictionaryPromptLimit(route);
  const prompt = formatDictionaryPrompt(byokTiers, limit, {
    sharedChars: sharedDictionaryPromptChars(limit),
    sharedWords: MAX_SHARED_KEYTERMS,
    totalTerms: PROMPT_HEAD_TERMS,
  });
  return promptTerms(prompt, 100);
}

async function openTake(take: LiveTake, job: AndroidJob): Promise<ByokLiveSession | null> {
  try {
    const route = await resolveMobileProviderRoute('dictation', job.route.inferenceRoute);
    if (!isByokLiveModel(route.providerId, route.modelId)) {
      return null;
    }
    take.credentialRef = route.credentialRef;
    const apiKey = await providerApiKey(route);
    if (current !== take || take.abort.signal.aborted) return null;

    const terms = buildLiveTerms(route.providerId, route, job.mode ? job.mode === 'dictate' : true);
    rememberSentWords(take.run, terms);

    const session =
      route.providerId === 'elevenlabs'
        ? openElevenLabsLiveDictation({ apiKey, language: job.language, terms })
        : openGeminiLiveDictation({ apiKey, language: job.language, terms });
    take.session = session;

    if (!AndroidDictation?.streamDictationPcm?.(take.run)) {
      dlog.info('dict', 'live.skipped', {
        run: take.run,
        provider: route.providerId,
        model: route.modelId,
        why: 'take_not_held',
      });
      session.cancel();
      take.session = null;
      return null;
    }

    dlog.info('dict', 'live.start', {
      run: take.run,
      provider: route.providerId,
      model: route.modelId,
    });
    return session;
  } catch (error) {
    if (!take.abort.signal.aborted) {
      dlog.warn('dict', 'live.skipped', {
        run: take.run,
        provider: take.providerId,
        model: take.modelId,
        why: 'route',
        ...failureFields(error),
      });
    }
    return null;
  }
}

/** At a bubble take's start: opens a live BYOK WebSocket session when a streaming model is selected. */
export function startByokLiveDictation(job: AndroidJob): void {
  cancelByokLiveDictation();
  const inferenceRoute = job.route.inferenceRoute;
  if (
    job.route.provider !== 'byok' ||
    !job.run ||
    !dictationEvents ||
    !AndroidDictation?.streamDictationPcm ||
    !isByokLiveModel(inferenceRoute?.providerId, inferenceRoute?.modelId)
  ) {
    return;
  }
  if (!listening) {
    listening = true;
    dictationEvents.addListener('dictation-pcm', ({ run, audio, voiced }) => {
      if (current?.run === run) current.session?.send(audio, voiced);
    });
    subscribeProviderCredentialChanges((changed) => {
      if (current && (changed === null || changed === current.credentialRef)) {
        cancelByokLiveDictation();
      }
    });
  }
  const take: LiveTake = {
    jobId: job.eventId,
    run: job.run,
    providerId: inferenceRoute.providerId,
    modelId: inferenceRoute.modelId!,
    credentialRef: inferenceRoute.credentialRef,
    abort: new AbortController(),
    session: null,
    opening: Promise.resolve(null),
  };
  take.opening = openTake(take, job);
  current = take;
}

/** Cancels an active live BYOK session (on cancel, `noSpeech`, account switch, or take completion). */
export function cancelByokLiveDictation(jobId?: string): void {
  if (!current || (jobId && current.jobId !== jobId)) return;
  const active = current;
  current = null;
  active.abort.abort();
  active.session?.cancel();
  void active.opening.then((session) => session?.cancel());
}

/**
 * Consumes the live BYOK transcript for `jobId` at most once (retries get `null` and run batch).
 * Logs counts and timings only, never transcript text.
 */
export async function takeByokLiveTranscript(
  jobId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const take = current;
  if (!take || take.jobId !== jobId) return null;
  current = null;

  const onAbort = () => {
    take.abort.abort();
    take.session?.cancel();
  };
  if (signal?.aborted) {
    onAbort();
    return null;
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  const elapsed = startTimer();
  try {
    const session = await take.opening;
    if (!session) {
      dlog.info('dict', 'live.result', {
        run: take.run,
        provider: take.providerId,
        model: take.modelId,
        mode: 'batch',
        why: 'not_started',
      });
      return null;
    }
    if (signal?.aborted) {
      session.cancel();
      return null;
    }
    const result = await session.finish();
    const stats = session.stats();
    const fields = {
      run: take.run,
      provider: take.providerId,
      model: take.modelId,
      wait_ms: elapsed(),
      audio_ms: stats.audioMs,
      turns: stats.turns,
      interims: stats.interims,
      unheard_ms: stats.unheardMs,
      ended: stats.turnEnded,
      messages: stats.messages,
      after_end: stats.messagesAfterEnd,
    };
    if (!result.ok) {
      dlog.warn('dict', 'live.result', {
        ...fields,
        mode: 'batch',
        why: result.why,
        err_code: stats.errorCode,
        close_code: stats.closeCode,
      });
      return null;
    }
    dlog.info('dict', 'live.result', {
      ...fields,
      mode: 'live',
      partial_kept: result.partialKept || undefined,
      chars: result.text.length,
      words: wordCount(result.text),
    });
    return result.text;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
