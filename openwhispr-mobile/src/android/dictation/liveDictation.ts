import { AndroidDictation, dictationEvents } from '../../../modules/android-dictation/src';
import { resolveMobileProviderRoute } from '@/lib/inferenceRouting';
import { providerApiKey } from '@/services/providers/ProviderExecution.android';
import { buildDictationHintTiers } from '@/android/shared/lib/dictationHints';
import {
  MAX_SHARED_KEYTERMS,
  dictionaryPromptLimit,
  formatDictionaryPrompt,
  sharedDictionaryPromptChars,
} from '@/android/shared/lib/transcriptionPromptCap';
import { promptTerms } from '@/android/providers/http';
import { openGeminiLiveDictation, type GeminiLiveDictation } from '@/android/providers/geminiLive';
import type { AndroidJob } from '@/android/pipeline';
import { dlog, startTimer, wordCount } from '@/android/lib/debugLog';
import { failureFields } from '@/android/dictation/dictationLog';

/**
 * Live Gemini dictation: a bubble take on a Gemini key streams to Gemini Live while it records,
 * and its transcript stands in for the batch request after Stop. The recording is saved as
 * always, and anything short of a clean live transcript leaves the batch request to run on it.
 * Nothing live is shown; cleanup and insertion start from the transcript as before.
 */

interface LiveTake {
  jobId: string;
  run: string;
  session: GeminiLiveDictation | null;
  opening: Promise<GeminiLiveDictation | null>;
}

// One microphone, so at most one take.
let current: LiveTake | null = null;
let listening = false;

const isGeminiDictation = (job: AndroidJob) =>
  job.route.provider === 'byok' && job.route.inferenceRoute?.providerId === 'gemini';

async function open(take: LiveTake, job: AndroidJob): Promise<GeminiLiveDictation | null> {
  try {
    // The batch request's checks: the workspace policy and the saved key.
    const route = await resolveMobileProviderRoute('dictation', job.route.inferenceRoute);
    const apiKey = await providerApiKey(route);
    if (current !== take) return null;
    const limit = dictionaryPromptLimit(route);
    const prompt = formatDictionaryPrompt(buildDictationHintTiers(true), limit, {
      sharedChars: sharedDictionaryPromptChars(limit),
      sharedWords: MAX_SHARED_KEYTERMS,
    });
    const session = openGeminiLiveDictation({
      apiKey,
      language: job.language,
      terms: promptTerms(prompt, 100),
    });
    take.session = session;
    if (!AndroidDictation?.streamDictationPcm?.(take.run)) {
      dlog.info('dict', 'live.skipped', { run: take.run, why: 'take_not_held' });
      session.cancel();
      take.session = null;
      return null;
    }
    dlog.info('dict', 'live.start', { run: take.run, model: 'gemini-3.5-transcribe-live' });
    return session;
  } catch (error) {
    dlog.warn('dict', 'live.skipped', { run: take.run, why: 'route', ...failureFields(error) });
    return null;
  }
}

/** At a bubble take's start: opens its live session when dictation runs on a Gemini key. */
export function startLiveDictation(job: AndroidJob): void {
  cancelLiveDictation();
  if (!isGeminiDictation(job) || !job.run || !dictationEvents) return;
  if (!listening) {
    listening = true;
    dictationEvents.addListener('dictation-pcm', ({ run, audio, voiced }) => {
      if (current?.run === run) current.session?.send(audio, voiced);
    });
  }
  const take: LiveTake = {
    jobId: job.eventId,
    run: job.run,
    session: null,
    opening: Promise.resolve(null),
  };
  take.opening = open(take, job);
  current = take;
}

/** Ends a take that won't be transcribed (cancelled, failed before transcription); [jobId] only that take. */
export function cancelLiveDictation(jobId?: string): void {
  if (!current || (jobId && current.jobId !== jobId)) return;
  current.session?.cancel();
  void current.opening.then((session) => session?.cancel());
  current = null;
}

/**
 * After Stop: the take's live transcript, or null for the batch request to run instead. A take is
 * answered once; a retry goes to the batch request.
 */
export async function takeLiveTranscript(
  jobId: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const take = current;
  if (!take || take.jobId !== jobId) return null;
  current = null;
  const elapsed = startTimer();
  const session = await take.opening;
  if (!session) {
    dlog.info('dict', 'live.result', { run: take.run, mode: 'batch', why: 'not_started' });
    return null;
  }
  const cancel = () => session.cancel();
  signal?.addEventListener('abort', cancel, { once: true });
  const result = await session.finish().finally(() => signal?.removeEventListener('abort', cancel));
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
  };
  if (!result.ok) {
    dlog.warn('dict', 'live.result', { ...fields, mode: 'batch', why: result.why });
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
}
