import { UsageLimitError } from '@/android/shared/lib/usageLimitError';
import { isAccountRequiredError } from '@/android/shared/lib/accountRequiredError';
import { toFriendlyTranscriptionErrorMessage } from '@/android/shared/lib/transcriptionErrors';
import type { BubbleMessage } from '../../modules/android-dictation/src';
import type { DictationMode } from './pipeline';

/**
 * The provider code of a failure from the person's own key, by name rather than instanceof: the
 * Android and the shared provider clients each define a ProviderExecutionError.
 */
function ownKeyCode(error: unknown): string | undefined {
  const failure = error as { name?: unknown; code?: unknown } | undefined;
  return failure?.name === 'ProviderExecutionError' && typeof failure.code === 'string'
    ? failure.code
    : undefined;
}

/** What the bubble shows after a failed take, and whether its recording is worth sending again. */
export interface BubbleFailure {
  message: BubbleMessage;
  /** Kept recordings are sent again by Retry; the rest are deleted. */
  keep: boolean;
}

/** The pipeline's own error messages (i18n.t in the bubble's runtime). */
export interface PipelineMessages {
  noSpeech: string;
  speechDownloadNeeded: string;
  textDownloadNeeded: string;
}

/**
 * Turns a failed take into the status tab's message. Each kind of failure has its own words and its
 * own action, instead of one "Didn't catch that" for everything:
 * - silence → "Didn't hear you · Try again" (listens again; nothing to keep)
 * - offline or timed out → "No connection · Retry" (the recording is kept)
 * - weekly words used up → "Out of words · See plans"
 * - signed out → "You’re signed out · Sign in"
 * - the person's own key refused → "Check your provider · See keys"; out of credit → "Out of credit ·
 *   See keys" (the recording waits while they fix the key, and the bubble offers Retry on their way back)
 * - a local model not downloaded → "Needs a model download · Download"
 * - anything else → "That didn’t work · Try again" (the recording is kept)
 */
export function bubbleFailure(
  error: unknown,
  noSpeech: boolean,
  messages: PipelineMessages,
): BubbleFailure {
  const text = (error as Error | undefined)?.message ?? '';
  // The recorder's own silence check, the pipeline's, or the server's 422 ("No speech detected").
  if (noSpeech || text === messages.noSpeech || /no speech/i.test(text))
    return { message: 'no-speech', keep: false };
  // The person's own key, refused or out of credit. ElevenLabs reports its quota as a 401: go by code.
  const ownKey = ownKeyCode(error);
  if (ownKey === 'INVALID_CREDENTIAL') return { message: 'key-problem', keep: true };
  if (ownKey === 'PROVIDER_QUOTA_EXCEEDED') return { message: 'out-of-credit', keep: true };
  // Only Cloud's statuses mean signed out or out of words. An own key's rate limit or outage keeps
  // the recording as "That didn’t work · Try again".
  const status = ownKey === undefined ? (error as { status?: number })?.status : undefined;
  if (error instanceof UsageLimitError || status === 429)
    return { message: 'out-of-words', keep: false };
  // The server's ACCOUNT_REQUIRED, a 401 ("Session expired. Please sign in again."), or the app's own
  // "Sign in to use …" / "Create an account to use …" refusals.
  if (
    isAccountRequiredError(error) ||
    status === 401 ||
    /session expired|sign in (again|to use)|create an account to use/i.test(text)
  )
    return { message: 'sign-in', keep: false };
  if (text === messages.speechDownloadNeeded || text === messages.textDownloadNeeded)
    return { message: 'model-needed', keep: false };
  if (/connection/i.test(toFriendlyTranscriptionErrorMessage(error)))
    return { message: 'offline', keep: true };
  return { message: 'failed', keep: true };
}

/** Edit selection needs text to edit; the other menu modes work at the caret too. */
export function bubbleMode(value: string | undefined, selection: string): DictationMode {
  if (value === 'write' || value === 'translate') return value;
  if (value === 'edit') return selection ? 'edit' : 'write';
  return 'dictate';
}
