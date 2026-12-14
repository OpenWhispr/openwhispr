import type { PlatformTranscriptionProvider } from '@/android/providers/mobileProviders';
import { ProviderExecutionError } from '@/android/providers/ProviderExecutionError';
import {
  ELEVENLABS_MAX_KEYTERM_CHARS,
  ELEVENLABS_MAX_KEYTERMS,
} from '@/android/shared/lib/transcriptionPromptCap';
import { noSpeech, promptTerms, requestJson } from './http';

const NAME = 'ElevenLabs';
const URL = 'https://api.elevenlabs.io/v1/speech-to-text';
const MODEL = 'scribe_v3';

// Desktop's limits (src/utils/elevenLabsKeyterms.js). ElevenLabs refuses the whole request for
// one term outside them, and bills at least 20 s for a request with more than 100 terms.
const MAX_KEYTERM_WORDS = 5;
// \s misses U+001C to U+001F and U+0085, which ElevenLabs reads as whitespace too.
// eslint-disable-next-line no-control-regex
const KEYTERM_WHITESPACE = /[\s\u001c-\u001f\u0085]+/g;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_KEYTERM_CHARS = /[<>{}[\]\\\u0000-\u0008\u000e-\u001b]/;
/** Scribe answers silence with this text instead of an empty one (desktop scribeSilence.js). */
export const SCRIBE_SILENCE_MARKER = '[pause]';
// ElevenLabs lists Filipino rather than Tagalog.
const LANGUAGE_CODES: Record<string, string> = { tl: 'fil' };

export function normalizeElevenLabsLanguage(language: string | undefined): string | undefined {
  return language && language !== 'auto' ? (LANGUAGE_CODES[language] ?? language) : undefined;
}

const normalizeKeyterm = (raw: string): string => raw.replace(KEYTERM_WHITESPACE, ' ').trim();

/** Whether ElevenLabs takes this dictionary term as a keyterm rather than refusing the request. */
export function isElevenLabsKeyterm(
  raw: string,
  maxChars = ELEVENLABS_MAX_KEYTERM_CHARS,
  maxWords = MAX_KEYTERM_WORDS,
): boolean {
  const term = normalizeKeyterm(raw);
  return (
    !!term &&
    [...term].length <= maxChars &&
    term.split(' ').length <= maxWords &&
    !FORBIDDEN_KEYTERM_CHARS.test(term)
  );
}

/**
 * The dictionary tiers with the terms ElevenLabs would refuse taken out, so they don't use up
 * the keyterm budget before the keyterms are picked. Tier order (personal first) is kept.
 */
export function elevenLabsKeytermTiers(
  tiers: string[][],
  maxChars = ELEVENLABS_MAX_KEYTERM_CHARS,
): string[][] {
  return tiers.map((tier) =>
    tier
      .map((entry) =>
        promptTerms(entry, Number.MAX_SAFE_INTEGER)
          .filter((raw) => isElevenLabsKeyterm(raw, maxChars))
          .join(', '),
      )
      .filter(Boolean),
  );
}

/** Dictionary words ElevenLabs takes as keyterms: deduplicated, each within its limits. */
export function elevenLabsKeyterms(
  terms: string[],
  maxTerms = ELEVENLABS_MAX_KEYTERMS,
  maxChars = ELEVENLABS_MAX_KEYTERM_CHARS,
): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  if (maxTerms <= 0 || maxChars <= 0) return kept;
  for (const raw of terms) {
    if (!isElevenLabsKeyterm(raw, maxChars)) continue;
    const term = normalizeKeyterm(raw);
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    kept.push(term);
    if (kept.length >= maxTerms) break;
  }
  return kept;
}

/** ElevenLabs names the field it refused; only a keyterms refusal is retried without them. */
function isKeytermRefusal(body: string): boolean {
  let detail: unknown;
  try {
    detail = (JSON.parse(body) as { detail?: unknown })?.detail;
  } catch {
    return false;
  }
  const keytermField = (field: unknown) => field === 'keyterms' || field === 'keywords';
  if (Array.isArray(detail))
    return detail.some(
      (error: { loc?: unknown[] }) => error?.loc?.[0] === 'body' && keytermField(error.loc[1]),
    );
  return keytermField((detail as { param?: unknown } | undefined)?.param);
}

/** Tells a keyterm refusal and a too-short recording apart from other failures. */
class Refused extends Error {
  constructor(readonly kind: 'keyterms' | 'tooShort') {
    super(kind);
  }
}

const fileName = (mimeType: string | undefined) =>
  mimeType?.includes('wav') ? 'audio.wav' : mimeType?.includes('webm') ? 'audio.webm' : 'audio.m4a';

/** ElevenLabs Scribe batch transcription: the recording in one multipart request, text out. */
export const elevenLabsProvider: PlatformTranscriptionProvider = {
  id: 'elevenlabs',
  name: NAME,
  endpoint: 'https://api.elevenlabs.io/v1',
  models: [
    { id: MODEL, name: 'Scribe v3' },
    { id: 'scribe_v3_live', name: 'Scribe v3 Live', streaming: true },
    { id: 'scribe_v2', name: 'Scribe v2' },
  ],
  async transcribe({ apiKey, modelId, audioUri, mimeType, language, prompt, signal }) {
    const languageCode = normalizeElevenLabsLanguage(language);
    const trimmedModel = modelId?.trim();
    const batchModel =
      !trimmedModel || /_(realtime|live)$/i.test(trimmedModel) ? MODEL : trimmedModel;
    const send = (terms: string[]) => {
      const form = new FormData();
      // React Native reads a file part from its uri.
      form.append('file', {
        uri: audioUri,
        name: fileName(mimeType),
        type: mimeType || 'audio/mp4',
      } as unknown as Blob);
      form.append('model_id', batchModel);
      // Scribe tags sounds like "(laughter)" unless told not to, and they would be pasted.
      form.append('tag_audio_events', 'false');
      form.append('timestamps_granularity', 'none');
      if (languageCode) form.append('language_code', languageCode);
      for (const term of terms) form.append('keyterms', term);
      return requestJson(
        NAME,
        URL,
        { method: 'POST', headers: { 'xi-api-key': apiKey }, body: form, signal },
        (status, body) => {
          if (status === 400 && /audio_too_short/.test(body)) throw new Refused('tooShort');
          if (terms.length && (status === 400 || status === 422) && isKeytermRefusal(body))
            throw new Refused('keyterms');
          // Desktop's providerHttpErrors: a key with no credit left answers 400 or 401
          // quota_exceeded, and one without speech-to-text permission 401 missing_permissions.
          if ((status === 400 || status === 401) && /"status"\s*:\s*"quota_exceeded"/.test(body))
            return new ProviderExecutionError(
              'PROVIDER_QUOTA_EXCEEDED',
              `${NAME} reports a billing or quota problem for this key.`,
              { status },
            );
          if (status === 401 && /"status"\s*:\s*"missing_permissions"/.test(body))
            return new ProviderExecutionError(
              'INVALID_CREDENTIAL',
              `${NAME} says this key has no permission for speech to text.`,
              { status },
            );
          return undefined;
        },
      ) as Promise<{ text?: unknown }>;
    };

    const terms = elevenLabsKeyterms(promptTerms(prompt, Number.MAX_SAFE_INTEGER));
    let body: { text?: unknown };
    try {
      body = await send(terms).catch((error: unknown) => {
        // ElevenLabs counts a term's words its own way; retry without hints when it names them.
        if (error instanceof Refused && error.kind === 'keyterms') return send([]);
        throw error;
      });
    } catch (error) {
      // A tap records under ElevenLabs' 100 ms minimum: no speech, not a failure.
      if (error instanceof Refused) throw noSpeech();
      throw error;
    }
    if (typeof body?.text !== 'string')
      throw new ProviderExecutionError(
        'PROVIDER_REQUEST_FAILED',
        `${NAME} sent back no transcript.`,
      );
    const text = body.text.trim();
    if (!text || text === SCRIBE_SILENCE_MARKER) throw noSpeech();
    return { text, duration: 0 };
  },
};
