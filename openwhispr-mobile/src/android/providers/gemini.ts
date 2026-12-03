import * as FileSystem from 'expo-file-system/legacy';
import type {
  PlatformTextProvider,
  PlatformTranscriptionProvider,
} from '@/android/providers/mobileProviders';
import { ProviderExecutionError } from '@/android/providers/ProviderExecutionError';
import { liveAdapter } from './liveAdapter';
import { noSpeech, promptTerms, requestJson, statusError } from './http';

const NAME = 'Gemini';
const API = 'https://generativelanguage.googleapis.com/v1beta';
const TRANSCRIBE_MODEL = 'gemini-3.5-transcribe';

/** Google refuses a bad key with 400 + API_KEY_INVALID rather than 401. */
function refuse(status: number, body: string): ProviderExecutionError | undefined {
  return status === 400 && body.includes('API_KEY_INVALID') ? statusError(NAME, 401) : undefined;
}

const headers = (apiKey: string) => ({
  'Content-Type': 'application/json',
  'x-goog-api-key': apiKey,
});

/**
 * Cleanup's thinking floor, as desktop sends it: Flash-Lite takes "minimal", and 3.8 Flash and
 * the Gemini 4 models refuse it, so they get "low".
 */
const MINIMAL_THINKING = new Set(['gemini-3.5-flash-lite']);

type GeminiCandidate = {
  finishReason?: string;
  content?: { parts?: { text?: string; thought?: boolean }[] };
};

/** Gemini's generateContent, with no output cap: Gemini bills thinking against it. */
export const geminiTextProvider: PlatformTextProvider = {
  id: 'gemini',
  name: NAME,
  endpoint: API,
  // 3.8 Flash first; cleanup starts on Flash-Lite instead (androidModels.ts).
  models: [
    { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
    { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite' },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  ],
  async complete({ apiKey, modelId, scope, systemPrompt, messages, signal }) {
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: messages.map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      })),
      ...(scope === 'cleanup'
        ? {
            generationConfig: {
              thinkingConfig: {
                thinkingLevel: MINIMAL_THINKING.has(modelId) ? 'minimal' : 'low',
                includeThoughts: false,
              },
            },
          }
        : {}),
    };
    const response = (await requestJson(
      NAME,
      `${API}/models/${encodeURIComponent(modelId)}:generateContent`,
      { method: 'POST', headers: headers(apiKey), body: JSON.stringify(body), signal },
      refuse,
    )) as { candidates?: GeminiCandidate[] };
    const candidate = response.candidates?.[0];
    // A cut-off cleanup would silently replace the full transcript it was given.
    if (candidate?.finishReason === 'MAX_TOKENS')
      throw new ProviderExecutionError(
        'PROVIDER_RESPONSE_TRUNCATED',
        `${NAME} stopped before finishing. Try a model with a larger output limit.`,
      );
    const text = (candidate?.content?.parts ?? [])
      .filter((part) => !part.thought && typeof part.text === 'string')
      .map((part) => part.text)
      .join('')
      .trim();
    // A block (SAFETY, RECITATION, …) or an empty answer must not pass as a result.
    if (candidate?.finishReason !== 'STOP' || !text)
      throw new ProviderExecutionError(
        'PROVIDER_RESPONSE_INVALID',
        `${NAME} returned an empty or incomplete response.`,
      );
    return text;
  },
};

/** Gemini names these types its own way. */
const MIME_TYPES: Record<string, string> = { 'audio/mpeg': 'audio/mp3', 'audio/mp4': 'audio/aac' };

/**
 * Gemini 3.5 Transcribe, served only by the Interactions API. The audio goes inline as base64
 * in a request Google caps at 20 MB, so files are held to 14 MB.
 */
export const geminiTranscriptionProvider: PlatformTranscriptionProvider = {
  id: 'gemini',
  name: NAME,
  endpoint: API,
  models: [{ id: TRANSCRIBE_MODEL, name: 'Gemini 3.5 Transcribe' }],
  maxAudioBytes: 14 * 1024 * 1024,
  async transcribe({ apiKey, modelId, audioUri, mimeType, language, prompt, signal }) {
    const data = await FileSystem.readAsStringAsync(audioUri, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const terms = promptTerms(prompt, 100);
    const transcription = {
      ...(language && language !== 'auto' ? { language_codes: [language] } : {}),
      ...(terms.length ? { custom_vocabulary: terms } : {}),
    };
    const type = mimeType || 'audio/m4a';
    const response = (await requestJson(
      NAME,
      `${API}/interactions`,
      {
        method: 'POST',
        headers: headers(apiKey),
        body: JSON.stringify({
          model: modelId || TRANSCRIBE_MODEL,
          input: [{ type: 'audio', data, mime_type: MIME_TYPES[type] ?? type }],
          store: false,
          ...(Object.keys(transcription).length
            ? { generation_config: { transcription_config: transcription } }
            : {}),
        }),
        signal,
      },
      refuse,
    )) as {
      status?: string;
      output_text?: string;
      steps?: { content?: { type?: string; text?: string }[] }[];
    };
    // Anything short of completed (failed, cancelled, …) is a failure, never "no speech".
    if (response.status && response.status !== 'completed')
      throw new ProviderExecutionError(
        'PROVIDER_REQUEST_FAILED',
        `${NAME} couldn't transcribe this audio.`,
      );
    // output_text holds the transcript; the documented sample leaves it out, so the steps back it up.
    const text = (
      response.output_text?.trim() ||
      (response.steps ?? [])
        .flatMap((step) => step.content ?? [])
        .filter((part) => part.type === 'text' && typeof part.text === 'string')
        .map((part) => part.text)
        .join(' ')
    ).trim();
    if (!text) throw noSpeech();
    return { text, duration: 0 };
  },
};

const LIVE_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
export const GEMINI_LIVE_MODEL = 'gemini-3.5-transcribe-live';
/** Google ends a Live connection after about 10 minutes, so a meeting moves to a new one first. */
export const GEMINI_LIVE_ROTATION_MS = 9 * 60 * 1000;
/**
 * The pause that ends a line, as quickTurns.ts sets for OpenAI: people answer within half a
 * second, and a line that holds two voices can't be given one speaker.
 */
const LINE_PAUSE_MS = 500;
// Gemini sends no timings: a line starts a little before its first caption arrived and ends
// about one pause (plus the reply's trip) before its final text did.
const CAPTION_LAG_MS = 700;
const END_TAIL_MS = 800;

type GeminiLiveMessage = {
  setupComplete?: unknown;
  serverContent?: {
    interimInputTranscription?: { text?: string };
    inputTranscription?: { text?: string };
    generationComplete?: boolean;
  };
};

/**
 * A live Gemini 3.5 Transcribe Live socket that speaks the OpenAI Realtime events the meeting
 * transport uses. The key goes in the address, the only way Google takes a plain API key here;
 * Google reports a refused key by closing with 1007 or 1008. Speakers come from the phone.
 */
export function geminiLiveSocket(
  apiKey: string,
  sampleRate: number,
  model = GEMINI_LIVE_MODEL,
  language?: string,
) {
  // A language only when one was picked: languageCodes on its own also turns off punctuation.
  const transcription = language && language !== 'auto' ? { languageCodes: [language] } : {};
  let turnStartMs: number | null = null;
  let lastEndMs = 0;
  let finals: string[] = [];
  return liveAdapter({
    url: `${LIVE_URL}?key=${encodeURIComponent(apiKey)}`,
    sampleRate,
    refusedCloseCodes: [1007, 1008],
    setup: JSON.stringify({
      setup: {
        model: `models/${model}`,
        generationConfig: { responseModalities: ['TEXT'] },
        inputAudioTranscription: transcription,
        realtimeInputConfig: { automaticActivityDetection: { silenceDurationMs: LINE_PAUSE_MS } },
      },
    }),
    audio: (data) =>
      JSON.stringify({
        realtimeInput: { audio: { data, mimeType: `audio/pcm;rate=${sampleRate}` } },
      }),
    // Gemini has no "finish this line": the end of the stream finishes it.
    commit: JSON.stringify({ realtimeInput: { audioStreamEnd: true } }),
    translate(raw, emit) {
      const message = raw as GeminiLiveMessage;
      if (message.setupComplete) emit.ready();
      const content = message.serverContent;
      if (!content) return;
      const partial = content.interimInputTranscription?.text;
      if (partial) {
        turnStartMs ??= Math.max(lastEndMs, emit.audioMs() - CAPTION_LAG_MS);
        emit.partial(newText(partial, finals));
      }
      const final = content.inputTranscription?.text?.trim();
      if (final) {
        const endMs = Math.max(lastEndMs + 1, emit.audioMs() - END_TAIL_MS);
        const startMs = Math.min(turnStartMs ?? lastEndMs, endMs - 1);
        emit.final(final, startMs, endMs);
        finals = [...finals.slice(-4), final];
        lastEndMs = endMs;
        turnStartMs = null;
      }
      if (content.generationComplete) emit.committed();
    },
  });
}

/** A caption sometimes restates the lines already finished, run together; only the rest is new. */
function newText(partial: string, finals: string[]): string {
  let text = partial.trimStart();
  for (const line of finals) {
    if (text.startsWith(line)) text = text.slice(line.length).trimStart();
  }
  return text;
}
