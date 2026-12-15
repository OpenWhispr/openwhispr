import * as FileSystem from 'expo-file-system/legacy';
import type {
  PlatformTextProvider,
  PlatformTranscriptionProvider,
} from '@/android/providers/mobileProviders';
import { ProviderExecutionError } from '@/android/providers/ProviderExecutionError';
import { scopedReasoningEffort } from '@/android/providers/reasoningLevels';
import { noSpeech, promptTerms, requestJson, statusError } from './http';

const NAME = 'Gemini';
const API = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_BATCH_MODEL = 'gemini-transcribe-1';

/** Google refuses a bad key with 400 + API_KEY_INVALID rather than 401. */
function refuse(status: number, body: string): ProviderExecutionError | undefined {
  return status === 400 && body.includes('API_KEY_INVALID') ? statusError(NAME, 401) : undefined;
}

const headers = (apiKey: string) => ({
  'Content-Type': 'application/json',
  'x-goog-api-key': apiKey,
});

/**
 * Cleanup's thinking floor, as desktop sends it: Flash-Lite and Gemini 3 Flash take "minimal",
 * and 3.8 Flash and the Gemini 4 models refuse it, so they get "low".
 */
const MINIMAL_THINKING = new Set([
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-3-flash-preview',
]);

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
    { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash' },
    { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite' },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
  ],
  async complete({ apiKey, modelId, scope, systemPrompt, messages, reasoningEffort, signal }) {
    const chosenEffort = scopedReasoningEffort(scope, 'gemini', modelId, reasoningEffort);
    const thinkingLevel =
      chosenEffort ??
      (scope === 'cleanup' ? (MINIMAL_THINKING.has(modelId) ? 'minimal' : 'low') : undefined);
    const body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: messages.map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: message.content }],
      })),
      ...(thinkingLevel
        ? {
            generationConfig: {
              thinkingConfig: {
                thinkingLevel,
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
 * Gemini batch transcription, served by the Interactions API. Live models run over WebSockets,
 * so any batch fallback or retry maps them to `gemini-transcribe-1`. The audio goes inline as
 * base64 in a request Google caps at 20 MB, so files are held to 14 MB.
 */
export const geminiTranscriptionProvider: PlatformTranscriptionProvider = {
  id: 'gemini',
  name: NAME,
  endpoint: API,
  models: [
    { id: DEFAULT_BATCH_MODEL, name: 'Gemini Transcribe 1' },
    { id: 'gemini-transcribe-live-1', name: 'Gemini Transcribe Live 1', streaming: true },
    { id: 'gemini-3.5-transcribe', name: 'Gemini 3.5 Transcribe' },
  ],
  maxAudioBytes: 14 * 1024 * 1024,
  async transcribe({ apiKey, modelId, audioUri, mimeType, language, prompt, signal }) {
    const trimmedModel = modelId?.trim();
    const batchModel =
      !trimmedModel || /-live(?:-\d+)?$/i.test(trimmedModel) ? DEFAULT_BATCH_MODEL : trimmedModel;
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
          model: batchModel,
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
