import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { AudioPurpose, TranscriptionRequest, TranscriptionResponse } from '@/android/types';
import {
  API_ENDPOINTS,
  CLOUD_CHUNK_CONCURRENCY,
  CLOUD_CHUNK_SECONDS,
  CLOUD_INLINE_LIMIT,
  CLOUD_INPROCESS_UPLOAD_LIMIT,
} from '@/android/shared/config/constants';
import { LocalWhisperService } from '@/android/shared/services/transcription/LocalWhisperService';
import { LocalTranscriptionService } from '@/android/transcription/LocalTranscriptionService';
import { useAuthStore } from '@/android/store/useAuthStore';
import { getClientVersionHeader } from '@/android/lib/apiClient';
import {
  buildDictationHintTiers,
  buildLlmDictionary,
  isDictationContext,
} from '@/android/shared/lib/dictationHints';
import {
  ELEVENLABS_MAX_KEYTERMS,
  GROQ_PROMPT_CHARS,
  MAX_SHARED_KEYTERMS,
  PROMPT_HEAD_TERMS,
  WHISPER_PROMPT_CHARS,
  dictionaryPromptLimit,
  formatDictionaryPrompt,
  promptLimitKeepingPersonal,
  sharedDictionaryPromptChars,
} from '@/android/shared/lib/transcriptionPromptCap';
import { BackgroundUploader } from '../../../modules/background-uploader/src';
import { CloudAudioTools as AudioTools } from '@/android/transcription/cloudAudio';
import { providerAudioLimitBytes } from '@/android/providers/audioLimits';
import { AppGroupStorage, APP_GROUP_KEYS } from '@/android/shared/modules/app-group-storage/index';
import { CLEANUP_TIMEOUT_MS } from '@/android/dictation/cleanupTranscript';
import { withRetry } from '@/android/shared/lib/retry';
import { wordLimitErrorFromBody } from '@/android/shared/services/transcription/wordLimit';
import { transcriptionPolicyErrorFromResponse } from '@/android/shared/services/transcription/policyErrors';
import { transcriptionLifecycle } from '@/android/transcription/transcriptionLifecycle';
import { uploadTranscriptionAudio } from '@/android/transcription/uploadTranscriptionAudio';
import { dlog } from '@/android/lib/debugLog';
import { elevenLabsKeytermTiers } from '@/android/providers/elevenlabs';
import { rememberSentWords, runFor } from '@/android/dictation/dictationLog';

// How many dictionary words went with a request, and how many there were: counts, never the words.
// The words sent are remembered in memory under the run, so the `dict transcribed` line can count
// how many of them came back in the transcript.
function dictionaryCounts(
  tiers: string[][],
  prompt: string,
  run?: string,
): { dict_sent: number; dict_total: number } {
  rememberSentWords(run, prompt ? prompt.split(', ') : []);
  return {
    dict_sent: prompt ? prompt.split(', ').length : 0,
    dict_total: tiers.reduce((total, tier) => total + tier.length, 0),
  };
}

const TRANSCRIBE_ENDPOINT = '/api/transcribe';
const TRANSCRIBE_AND_CLEAN_ENDPOINT =
  process.env.EXPO_PUBLIC_TRANSCRIBE_CLEAN_ENDPOINT || TRANSCRIBE_ENDPOINT;
const CLOUD_TRANSCRIPTION_TIMEOUT_SECONDS = 45;
const FUSED_CLEANUP_TIMEOUT_SECONDS = 60;
const TRANSCRIPTION_TIMEOUT_MS = CLOUD_TRANSCRIPTION_TIMEOUT_SECONDS * 1000;

let fusedCleanupEndpointUnavailable = false;

export class FusedCleanupUnavailableError extends Error {
  readonly status?: number;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'FusedCleanupUnavailableError';
    this.status = status;
  }
}

export class TranscriptionApiError extends Error {
  readonly status: number;
  readonly body: string;
  readonly endpointLabel: string;

  constructor(endpointLabel: string, status: number, body: string) {
    super(`Transcription error: ${body}`);
    this.name = 'TranscriptionApiError';
    this.status = status;
    this.body = body;
    this.endpointLabel = endpointLabel;
  }
}

const MIME_TO_EXTENSION: Record<string, string> = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/mpga': 'mp3',
  'audio/m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/oga': 'ogg',
  'audio/opus': 'ogg',
  'audio/webm': 'webm',
};

const EXTENSION_TO_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  mp4: 'audio/mp4',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  wave: 'audio/wav',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  webm: 'audio/webm',
};

const sanitizeExtension = (value?: string): string | undefined => {
  if (!value) {
    return undefined;
  }
  return value.replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
};

const normalizeExtension = (value?: string): string | undefined => {
  const sanitized = sanitizeExtension(value);
  if (!sanitized) {
    return undefined;
  }
  if (sanitized === 'opus') {
    return 'ogg';
  }
  return sanitized;
};

const normalizeMimeType = (value?: string): string | undefined => {
  if (!value) {
    return undefined;
  }
  const lower = value.toLowerCase();
  if (lower === 'audio/opus') {
    return 'audio/ogg';
  }
  if (lower === 'application/octet-stream') {
    return undefined;
  }
  return lower;
};

const getExtensionFromUri = (uri: string): string | undefined => {
  if (!uri) {
    return undefined;
  }
  const withoutQuery = uri.split(/[?#]/)[0];
  const match = withoutQuery.match(/\.([a-zA-Z0-9]+)$/);
  return normalizeExtension(match?.[1]);
};

const getFileNameFromUri = (uri: string): string | undefined => {
  if (!uri) {
    return undefined;
  }
  const withoutQuery = uri.split(/[?#]/)[0];
  const lastSegment = withoutQuery.split('/').pop();
  if (!lastSegment || !lastSegment.includes('.')) {
    return undefined;
  }
  try {
    return decodeURIComponent(lastSegment);
  } catch {
    return lastSegment;
  }
};

const getExtensionFromFileName = (name?: string): string | undefined => {
  if (!name || !name.includes('.')) {
    return undefined;
  }
  return normalizeExtension(name.split('.').pop());
};

const inferNormalizedExtension = (
  audioUri: string,
  fileName?: string,
  mimeType?: string,
): string => {
  const normalizedMimeType = normalizeMimeType(mimeType);
  const inferredExtension =
    getExtensionFromFileName(fileName) ||
    getExtensionFromUri(audioUri) ||
    (normalizedMimeType ? MIME_TO_EXTENSION[normalizedMimeType] : undefined) ||
    'wav';
  return normalizeExtension(inferredExtension) || 'wav';
};

const getFileSizeBytes = async (uri: string): Promise<number | undefined> => {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    return info.exists ? (info as any).size : undefined;
  } catch {
    return undefined;
  }
};

// Formats the cloud accepts as-is for inline uploads (the server resolves the
// media type from the multipart Content-Type/filename, not container magic
// bytes). Excludes m4a/mp4 by default so non-keyboard uploads keep their WAV
// transcode.
const INLINE_SAFE_EXTENSIONS = new Set(['wav', 'mp3', 'flac', 'webm']);

// Keyboard recordings are small AAC/m4a clips, which normalizeAudioMediaType
// maps to audio/mp4 — accepted natively by the STT providers. Uploading them
// inline skips the WAV transcode plus chunked background-session upload (which
// also blocks fused cleanup), the slow path behind dictations stuck on
// "Transcribing". Scoped to the keyboard context because its
// retryKeyboardAudioAsWav fallback is what covers a provider rejecting the
// compressed upload; other contexts have no such fallback.
const KEYBOARD_INLINE_SAFE_EXTENSIONS = new Set([...INLINE_SAFE_EXTENSIONS, 'm4a', 'mp4']);

// normalizeExtension collapses both .ogg and .opus to 'ogg', so this matches
// any Ogg-Opus upload. AVFoundation can't decode these, so they take the
// container-split chunking path instead of the WAV transcode path.
export const isOggOpus = (fileName?: string, mimeType?: string, uri?: string): boolean => {
  const extension =
    getExtensionFromFileName(fileName) || (uri ? getExtensionFromUri(uri) : undefined);
  if (extension === 'ogg') {
    return true;
  }
  const normalized = (mimeType || '').toLowerCase();
  return normalized === 'audio/ogg' || normalized === 'audio/opus';
};

// Single source of truth for the cloud chunking decision, shared by the
// dispatch in transcribeWithApi and the up-front requestNeedsChunking check so
// the two can't drift. Returns null when the file fits an inline upload.
const planCloudChunking = (
  fileSize: number | undefined,
  normalizedExtension: string,
  fileName?: string,
  mimeType?: string,
  audioUri?: string,
  inlineSafeExtensions: Set<string> = INLINE_SAFE_EXTENSIONS,
): 'ogg' | 'wav' | null => {
  // An unknown size means we couldn't stat the file; treat it as over the inline
  // limit so a large upload is never sent whole to the ~4.5MB gateway by mistake.
  const overInlineLimit = fileSize === undefined || fileSize > CLOUD_INLINE_LIMIT;
  if (isOggOpus(fileName, mimeType, audioUri)) {
    return overInlineLimit ? 'ogg' : null;
  }
  if (overInlineLimit || !inlineSafeExtensions.has(normalizedExtension)) {
    return 'wav';
  }
  return null;
};

type UploadHttpResponse = {
  status: number;
  body: string;
  uploadMs?: number;
  bodyBuildMs?: number;
};

const UPLOAD_MAX_RETRIES = 2;
const UPLOAD_INITIAL_RETRY_DELAY_MS = 1000;

// 501 is excluded: it's deterministic, and the fused-cleanup path detects
// endpoint unavailability from it.
const isTransientUploadStatus = (status: number): boolean => status >= 500 && status !== 501;

// Retries the raw upload on network failure (rejection) or a transient 5xx,
// with backoff. Everything else — 4xx, 501 — is returned untouched so callers
// keep their existing status handling. The audio file is on disk, so a retry
// costs only time; without it one network blip forces the user to re-dictate.
// Retries are billing-safe: requests carry a clientTranscriptionId the server
// upserts usage rows on.
const uploadWithRetry = async (
  upload: () => Promise<UploadHttpResponse>,
  label: string,
  signal?: AbortSignal,
): Promise<UploadHttpResponse> => {
  try {
    return await withRetry(
      async () => {
        transcriptionLifecycle.assertCurrent({ signal });
        const response = await upload();
        transcriptionLifecycle.assertCurrent({ signal });
        if (isTransientUploadStatus(response.status)) {
          throw new TranscriptionApiError(label, response.status, response.body);
        }
        return response;
      },
      {
        maxRetries: UPLOAD_MAX_RETRIES,
        initialDelay: UPLOAD_INITIAL_RETRY_DELAY_MS,
        ...transcriptionLifecycle.uploadRetryOptions(signal),
        onRetry: (attempt, error, delayMs) => {
          if (__DEV__) {
            console.warn(
              `[transcription] ${label} upload retry=${attempt} delayMs=${delayMs}:`,
              error instanceof Error ? error.message : error,
            );
          }
        },
      },
    );
  } catch (error) {
    // Retries exhausted on a 5xx: hand the response back so callers keep
    // their existing status handling. Network rejections keep propagating.
    if (error instanceof TranscriptionApiError) {
      return { status: error.status, body: error.body };
    }
    throw error;
  }
};

// Minimal status/text extraction for chunk uploads, which hit the plain
// transcribe endpoint and only need the raw text back (no fused cleanup or
// server-timing parsing — those are single-shot concerns).
const parseChunkTranscriptionText = (response: { status: number; body: string }): string => {
  // A quiet section must not discard speech from the rest of an Android recording.
  if (
    Platform.OS === 'android' &&
    response.status === 422 &&
    parseJsonBody(response.body).code === 'NO_SPEECH_DETECTED'
  ) {
    return '';
  }
  if (response.status === 401) {
    throw new Error('Session expired. Please sign in again.');
  }
  if (response.status === 429) {
    throw wordLimitErrorFromBody(response.body);
  }
  if (response.status === 413) {
    throw new Error(
      'Audio is too large for cloud transcription. Please record a shorter clip or upload a smaller file.',
    );
  }
  const policyError = transcriptionPolicyErrorFromResponse(response.status, response.body);
  if (policyError) {
    throw policyError;
  }
  if (response.status !== 200) {
    console.error('API transcription error:', response.body);
    throw new TranscriptionApiError('transcribe', response.status, response.body);
  }
  return parseJsonBody(response.body).text ?? '';
};

const stitchChunkTexts = (texts: string[]): string => texts.join(' ').replace(/\s+/g, ' ').trim();
const promptWords = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** The answer holds only the prompt's own words (the dictionary sent back), no speech. */
export function isPromptEcho(text: string, prompt: string): boolean {
  const heard = promptWords(text);
  if (!prompt || heard.length === 0) return false;
  const given = new Set([...promptWords(prompt), 'context']);
  return heard.every((word) => given.has(word));
}

// Parts sent to a key's provider at once: fewer than Cloud's, to stay inside its rate limits.
const PROVIDER_PART_CONCURRENCY = 3;

const readNumber = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string') {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return undefined;
};

const parseJsonBody = (body: string): Record<string, any> => {
  const parsed = JSON.parse(body);
  return parsed && typeof parsed === 'object' ? parsed : {};
};

const normalizeServerTiming = (
  value: unknown,
): Record<string, string | number | boolean | null> | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }

  const timing: Record<string, string | number | boolean | null> = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (
      typeof raw === 'string' ||
      typeof raw === 'number' ||
      typeof raw === 'boolean' ||
      raw === null
    ) {
      timing[key] = raw;
    }
  }

  return Object.keys(timing).length > 0 ? timing : undefined;
};

const extractText = (...values: unknown[]): string => {
  for (const value of values) {
    if (typeof value === 'string') {
      return value;
    }
  }
  return '';
};

const isFusedEndpointUnavailableStatus = (status: number) =>
  status === 404 || status === 405 || status === 501;

const isProviderAudioFormatError = (body: string): boolean =>
  /model\s+does\s+not\s+support\s+the\s+format|does\s+not\s+support\s+the\s+format|unsupported\s+(audio\s+)?format|format\s+(is\s+)?not\s+supported/i.test(
    body,
  );

const isWavAudio = (request: Pick<TranscriptionRequest, 'audioUri' | 'fileName' | 'mimeType'>) => {
  const mime = normalizeMimeType(request.mimeType);
  if (mime === 'audio/wav' || mime === 'audio/x-wav' || mime === 'audio/wave') {
    return true;
  }
  const extension =
    getExtensionFromFileName(request.fileName) || getExtensionFromUri(request.audioUri);
  return extension === 'wav' || extension === 'wave';
};

export class TranscriptionService {
  static isAudioFormatUnsupportedError(error: unknown): boolean {
    if (error instanceof TranscriptionApiError) {
      return isProviderAudioFormatError(error.body);
    }
    if (error instanceof Error) {
      return isProviderAudioFormatError(error.message);
    }
    return false;
  }

  private static canRetryKeyboardAudioAsWav(
    request: TranscriptionRequest,
    error: unknown,
  ): boolean {
    return (
      !transcriptionLifecycle.cancellationRequested(request) &&
      request.requestContext === 'keyboard' &&
      request.provider === 'cloud' &&
      !isWavAudio(request) &&
      this.isAudioFormatUnsupportedError(error)
    );
  }

  private static async retryKeyboardAudioAsWav<T>(
    request: TranscriptionRequest,
    error: unknown,
    retry: (fallbackRequest: TranscriptionRequest) => Promise<T>,
  ): Promise<T> {
    if (!this.canRetryKeyboardAudioAsWav(request, error)) {
      throw error;
    }

    const converted = await AppGroupStorage.convertRecordingToWav(request.audioUri);
    if (!converted) {
      throw error;
    }

    AppGroupStorage.setItem(APP_GROUP_KEYS.KEYBOARD_COMPRESSED_AUDIO_UNSUPPORTED, '1');
    AppGroupStorage.setItem(
      APP_GROUP_KEYS.KEYBOARD_COMPRESSED_AUDIO_UNSUPPORTED_AT_MS,
      String(Date.now()),
    );
    dlog.warn('dict', 'wav_retry', { run: runFor(request.clientTranscriptionId ?? request.jobId) });
    if (__DEV__) {
      console.warn(
        `[transcription] compressed keyboard audio rejected; retrying as WAV fileSize=${converted.fileSizeBytes ?? 'unknown'}`,
      );
    }

    try {
      return await retry({
        ...request,
        audioUri: converted.fileUri,
        fileName: converted.fileName,
        mimeType: converted.mimeType,
      });
    } finally {
      FileSystem.deleteAsync(converted.fileUri, { idempotent: true }).catch((deleteError) => {
        if (__DEV__) {
          console.warn('[transcription] failed to delete temporary WAV fallback:', deleteError);
        }
      });
    }
  }

  private static async transcribeWithApi(
    audioUri: string,
    language?: string,
    fileName?: string,
    mimeType?: string,
    jobId?: string,
    options: {
      endpointPath?: string;
      endpointLabel?: string;
      extraParameters?: Record<string, string>;
      extraHeaders?: Record<string, string>;
      timeoutSeconds?: number;
      requestContext?: TranscriptionRequest['requestContext'];
      purpose?: AudioPurpose;
      clientTranscriptionId?: string;
      fusedCleanup?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<TranscriptionResponse> {
    transcriptionLifecycle.assertCurrent(options);
    const sessionCookie = useAuthStore.getState().sessionCookie;
    if (!sessionCookie) {
      throw new Error('Not authenticated. Please sign in to use cloud transcription.');
    }

    const normalizedMimeType = normalizeMimeType(mimeType);
    const normalizedExtension = inferNormalizedExtension(audioUri, fileName, mimeType);

    let finalMimeType = normalizedMimeType || EXTENSION_TO_MIME[normalizedExtension] || 'audio/wav';
    // m4a/AAC uploads go out as audio/mp4 — the MIME backends reliably accept.
    if (finalMimeType === 'audio/x-m4a' || finalMimeType === 'audio/m4a') {
      finalMimeType = 'audio/mp4';
    }
    const uploadFileName =
      fileName || getFileNameFromUri(audioUri) || `recording.${normalizedExtension}`;

    const parameters: Record<string, string> = {
      clientType: 'mobile',
      ...options.extraParameters,
    };
    if (!parameters.transcriptionTimeoutMs) {
      parameters.transcriptionTimeoutMs = String(TRANSCRIPTION_TIMEOUT_MS);
    }
    if (!parameters.totalTimeoutMs) {
      parameters.totalTimeoutMs = String(
        (options.timeoutSeconds ?? CLOUD_TRANSCRIPTION_TIMEOUT_SECONDS) * 1000,
      );
    }
    if (jobId) {
      parameters.jobId = jobId;
    }
    const clientTranscriptionId = options.clientTranscriptionId ?? jobId;
    if (clientTranscriptionId) {
      // Dedupe key for retries: the server upserts usage rows on
      // (user_id, client_transcription_id), so a retry after a timeout that
      // actually succeeded server-side can't double-count words.
      parameters.clientTranscriptionId = clientTranscriptionId;
    }
    if (language) {
      parameters.language = language;
    }
    if (options.requestContext) {
      parameters.requestContext = options.requestContext;
      Object.assign(
        parameters,
        transcriptionLifecycle.uploadParameters(options.requestContext, options.purpose),
      );
    }
    if (options.purpose) {
      parameters.purpose = options.purpose;
    }
    if (options.requestContext === 'keyboard') {
      parameters.normalizeAudio = '1';
      parameters.audioNormalization = 'speech-16k-mono';
      parameters.clientAudioMimeType = finalMimeType;
      parameters.clientAudioFileName = uploadFileName;
    }
    // OpenWhispr Cloud's Groq provider keeps only the head 896 characters, its
    // Whisper decoder reads only the decoder window, and its Gemini route keeps
    // the first PROMPT_HEAD_TERMS terms, so shared words fill at most that;
    // personal words are never cut.
    const promptTiers = buildDictationHintTiers(isDictationContext(options.requestContext));
    const prompt = formatDictionaryPrompt(
      promptTiers,
      promptLimitKeepingPersonal(promptTiers, GROQ_PROMPT_CHARS),
      {
        sharedChars: sharedDictionaryPromptChars(GROQ_PROMPT_CHARS),
        sharedWords: MAX_SHARED_KEYTERMS,
        totalTerms: PROMPT_HEAD_TERMS,
      },
    );
    if (prompt) {
      parameters.prompt = prompt;
    }

    const endpointPath = options.endpointPath ?? TRANSCRIBE_ENDPOINT;
    const endpointLabel = options.endpointLabel ?? 'transcribe';
    const timeoutSeconds = options.timeoutSeconds ?? CLOUD_TRANSCRIPTION_TIMEOUT_SECONDS;
    const headers: Record<string, string> = {
      Cookie: sessionCookie,
      'X-OpenWhispr-Client-Timeout-Ms': String(timeoutSeconds * 1000),
      'X-OpenWhispr-Transcription-Timeout-Ms': String(TRANSCRIPTION_TIMEOUT_MS),
      ...getClientVersionHeader(),
      ...(options.requestContext === 'keyboard'
        ? { 'X-OpenWhispr-Audio-Normalization': 'speech-16k-mono' }
        : {}),
      ...options.extraHeaders,
    };

    const fileSizeBytes = await getFileSizeBytes(audioUri);
    transcriptionLifecycle.assertCurrent(options);

    // The gateway rejects bodies over ~4.5MB and the cloud only detects certain
    // container formats, so large or undecodable audio is split and uploaded as
    // chunks. Fused cleanup can't run per-chunk, so callers gate it out (see
    // requestNeedsChunking) and clean the stitched transcript separately.
    if (AudioTools.isAvailable() && !options.fusedCleanup) {
      const plan = planCloudChunking(
        fileSizeBytes,
        normalizedExtension,
        fileName,
        mimeType,
        audioUri,
        options.requestContext === 'keyboard'
          ? KEYBOARD_INLINE_SAFE_EXTENSIONS
          : INLINE_SAFE_EXTENSIONS,
      );
      if (plan === 'ogg' && Platform.OS !== 'android') {
        const { chunks, durationMs } = await AudioTools.splitOggOpus(audioUri, CLOUD_INLINE_LIMIT);
        return this.transcribeChunked(
          chunks,
          'audio/ogg',
          parameters,
          sessionCookie,
          transcriptionLifecycle.signalOptions(options).signal,
          durationMs,
        );
      }
      if (plan === 'wav' || (plan === 'ogg' && Platform.OS === 'android')) {
        const { chunks, durationMs } = await AudioTools.splitToChunks(
          audioUri,
          CLOUD_CHUNK_SECONDS,
          ...transcriptionLifecycle.signalArguments(options),
        );
        dlog.info('dict', 'chunked', {
          run: runFor(clientTranscriptionId),
          count: chunks.length,
          audio_ms: durationMs,
          bytes: fileSizeBytes,
          ...dictionaryCounts(promptTiers, prompt, runFor(clientTranscriptionId)),
        });
        return this.transcribeChunked(
          chunks,
          'audio/wav',
          parameters,
          sessionCookie,
          transcriptionLifecycle.signalOptions(options).signal,
          durationMs,
        );
      }
    }

    // Keyboard dictations run while the app is backgrounded, where the system
    // schedules background-URLSession transfers lazily — small clips stalled on
    // "Transcribing" until the app was foregrounded. Small keyboard uploads
    // therefore go in-process (full priority, completes within the
    // stop-recording background task); big files keep the background session,
    // whose survive-app-death property outweighs latency at that size.
    const preferInProcessUpload =
      options.requestContext === 'keyboard' &&
      fileSizeBytes !== undefined &&
      fileSizeBytes <= CLOUD_INPROCESS_UPLOAD_LIMIT;
    const useBackgroundSession = BackgroundUploader.isAvailable() && !preferInProcessUpload;

    const uploadStartedAt = Date.now();
    const response = await uploadWithRetry(
      () =>
        useBackgroundSession
          ? BackgroundUploader.upload({
              url: `${API_ENDPOINTS.OPENWHISPR_API}${endpointPath}`,
              fileUri: audioUri,
              fileFieldName: 'file',
              fileMimeType: finalMimeType,
              fileName: uploadFileName,
              parameters,
              timeoutSeconds,
              headers,
            })
          : uploadTranscriptionAudio(
              `${API_ENDPOINTS.OPENWHISPR_API}${endpointPath}`,
              audioUri,
              {
                httpMethod: 'POST',
                uploadType: FileSystem.FileSystemUploadType.MULTIPART,
                // uploadAsync defaults to a background NSURLSession on iOS — the
                // exact lazily-scheduled transport this path exists to avoid
                // (observed: 24s for a 163KB clip until the app was foregrounded).
                sessionType: FileSystem.FileSystemSessionType.FOREGROUND,
                fieldName: 'file',
                mimeType: finalMimeType,
                parameters,
                headers,
              },
              ...transcriptionLifecycle.signalArguments(options),
            ),
      endpointLabel,
      ...transcriptionLifecycle.signalArguments(options),
    );
    const uploadMs = Date.now() - uploadStartedAt;
    dlog.info('dict', 'upload', {
      run: runFor(clientTranscriptionId),
      route: `POST ${endpointPath}`,
      status: response.status,
      ms: uploadMs,
      method: useBackgroundSession ? 'background' : 'in_process',
      bytes: fileSizeBytes,
      mime: finalMimeType,
      fused: !!options.fusedCleanup,
      ...dictionaryCounts(promptTiers, prompt, runFor(clientTranscriptionId)),
    });

    // No speech is an expected outcome (silence, background noise), not a
    // failure. The server signals it with 422 + NO_SPEECH_DETECTED. Surface a
    // recognizable no-speech error (see isNoSpeechError) so callers show the
    // gentle "no speech" state — not an error toast — and skip the error log
    // and generic throw below.
    if (
      response.status === 422 &&
      typeof response.body === 'string' &&
      /NO_SPEECH_DETECTED|no speech/i.test(response.body)
    ) {
      throw new Error('No speech detected');
    }

    if (response.status === 401) {
      throw new Error('Session expired. Please sign in again.');
    }

    if (response.status === 429) {
      throw wordLimitErrorFromBody(response.body);
    }

    if (response.status === 413) {
      throw new Error(
        'Audio is too large for cloud transcription. Please record a shorter clip or upload a smaller file.',
      );
    }

    const policyError = transcriptionPolicyErrorFromResponse(response.status, response.body);
    if (policyError) {
      throw policyError;
    }

    if (response.status !== 200) {
      if (options.fusedCleanup && isFusedEndpointUnavailableStatus(response.status)) {
        throw new FusedCleanupUnavailableError(
          `Fused cleanup endpoint unavailable: HTTP ${response.status} ${response.body}`,
          response.status,
        );
      }
      console.error(
        `[transcription] ${endpointLabel} API error status=${response.status} file=${uploadFileName} mime=${finalMimeType}:`,
        response.body,
      );
      throw new TranscriptionApiError(endpointLabel, response.status, response.body);
    }

    const data = parseJsonBody(response.body);
    const processingMs = readNumber(
      data.processingMs,
      data.processing_ms,
      data.transcriptionMs,
      data.transcription_ms,
      data.sttProcessingMs,
      data.stt_processing_ms,
    );
    const cleanupMs = readNumber(
      data.cleanupMs,
      data.cleanup_ms,
      data.reasoningMs,
      data.reasoning_ms,
    );
    const originalText = extractText(
      data.originalText,
      data.original_text,
      data.rawText,
      data.raw_text,
      data.rawTranscript,
      data.raw_transcript,
    );
    const text = extractText(
      data.text,
      data.cleanedText,
      data.cleaned_text,
      data.transcript,
      originalText,
    );
    const serverTiming = normalizeServerTiming(
      data.serverTiming ?? data.server_timing ?? data.timings ?? data.timing ?? data.metrics,
    );
    const cleanupApplied =
      typeof data.cleanupApplied === 'boolean'
        ? data.cleanupApplied
        : typeof data.cleanup_applied === 'boolean'
          ? data.cleanup_applied
          : false;

    if (__DEV__) {
      console.log(
        `[transcription] ${endpointLabel} status=${response.status} transport=${useBackgroundSession ? 'background' : 'in-process'} fileSize=${fileSizeBytes ?? 'unknown'} mime=${finalMimeType} uploadMs=${uploadMs} bodyBuildMs=${
          'bodyBuildMs' in response && typeof response.bodyBuildMs === 'number'
            ? response.bodyBuildMs
            : 'unknown'
        } serverMs=${processingMs ?? 'unknown'} cleanupMs=${cleanupMs ?? 'unknown'}`,
      );
    }

    return {
      text,
      originalText: originalText || undefined,
      duration: 0,
      provider: 'cloud',
      endpoint: endpointPath,
      cleanupApplied,
      fusedCleanup: options.fusedCleanup || false,
      processingMs,
      cleanupMs,
      uploadMs:
        'uploadMs' in response && typeof response.uploadMs === 'number'
          ? response.uploadMs
          : uploadMs,
      bodyBuildMs:
        'bodyBuildMs' in response && typeof response.bodyBuildMs === 'number'
          ? response.bodyBuildMs
          : undefined,
      fileSizeBytes,
      mimeType: finalMimeType,
      serverTiming,
    };
  }

  // Mirrors the chunk-dispatch decision in transcribeWithApi so callers can
  // decide up front (e.g. to skip the fused-cleanup endpoint, which can't run
  // per-chunk) without triggering a split.
  static async requestNeedsChunking(request: TranscriptionRequest): Promise<boolean> {
    if (request.provider !== 'cloud' || !AudioTools.isAvailable()) {
      return false;
    }
    const normalizedExtension = inferNormalizedExtension(
      request.audioUri,
      request.fileName,
      request.mimeType,
    );
    const fileSize = await getFileSizeBytes(request.audioUri);
    return (
      planCloudChunking(
        fileSize,
        normalizedExtension,
        request.fileName,
        request.mimeType,
        request.audioUri,
        request.requestContext === 'keyboard'
          ? KEYBOARD_INLINE_SAFE_EXTENSIONS
          : INLINE_SAFE_EXTENSIONS,
      ) !== null
    );
  }

  // Uploads chunks with bounded concurrency, preserves order, and owns their
  // cleanup (deleted even on failure). On the first failure, workers stop
  // picking up new chunks so a quota (429) failure can't keep spending backend
  // usage; every worker settles before cleanup runs, so no chunk file is
  // deleted out from under an in-flight upload.
  private static async transcribeChunked(
    chunkUris: string[],
    chunkMimeType: string,
    parameters: Record<string, string>,
    sessionCookie: string,
    signal: AbortSignal | undefined,
    durationMs: number,
  ): Promise<TranscriptionResponse> {
    try {
      const texts: string[] = new Array(chunkUris.length);
      let nextIndex = 0;
      let firstError: unknown = null;

      const worker = async (): Promise<void> => {
        while (firstError === null) {
          const cancellation = transcriptionLifecycle.cancellationError(signal);
          if (cancellation) {
            firstError = cancellation;
            return;
          }
          const index = nextIndex++;
          if (index >= chunkUris.length) {
            return;
          }
          // Each chunk records its own usage row, so each needs a distinct
          // dedupe key — stable across retries of the same chunk.
          const chunkParameters = parameters.clientTranscriptionId
            ? {
                ...parameters,
                clientTranscriptionId: `${parameters.clientTranscriptionId}-chunk${index}`,
              }
            : parameters;
          try {
            const response = await uploadWithRetry(
              () =>
                this.uploadAudioFile(
                  chunkUris[index],
                  chunkMimeType,
                  chunkParameters,
                  sessionCookie,
                  signal,
                ),
              'transcribe',
              signal,
            );
            texts[index] = parseChunkTranscriptionText(response);
          } catch (error) {
            firstError ??= error;
            return;
          }
        }
      };

      const workerCount = Math.min(CLOUD_CHUNK_CONCURRENCY, chunkUris.length);
      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      if (firstError !== null) throw firstError;
      const text = stitchChunkTexts(texts);
      if (Platform.OS === 'android' && !text) throw new Error('No speech detected');
      return {
        text,
        duration: transcriptionLifecycle.chunkDuration(durationMs),
        provider: 'cloud',
      };
    } finally {
      await AudioTools.cleanup(chunkUris);
    }
  }

  /**
   * A key's transcription of a recording longer than its provider takes in one upload: 2-minute
   * WAV parts, a few at a time, joined in order. A silent part adds nothing; all silent is no speech.
   * OpenAI's gpt-4o models sometimes answer a 2-minute part with the dictionary prompt instead of
   * the speech (seen on the A73, 3 Dec): such a part is sent once more without the prompt.
   */
  private static async transcribeProviderParts(
    audioUri: string,
    transcribePart: (uri: string, index: number, withPrompt: boolean) => Promise<{ text: string }>,
    request: TranscriptionRequest,
    prompt: string,
  ): Promise<{ text: string; duration: number }> {
    const { chunks, durationMs } = await AudioTools.splitToChunks(
      audioUri,
      CLOUD_CHUNK_SECONDS,
      ...transcriptionLifecycle.signalArguments(request),
    );
    try {
      const texts: string[] = new Array(chunks.length).fill('');
      const signal = transcriptionLifecycle.signalOptions(request).signal;
      let nextIndex = 0;
      let firstError: unknown = null;
      let silence: unknown = null;
      const worker = async (): Promise<void> => {
        while (firstError === null) {
          const cancellation = transcriptionLifecycle.cancellationError(signal);
          if (cancellation) {
            firstError = cancellation;
            return;
          }
          const index = nextIndex++;
          if (index >= chunks.length) return;
          try {
            let { text } = await transcribePart(chunks[index], index, true);
            if (isPromptEcho(text, prompt)) {
              dlog.warn('dict', 'provider.part_echo', { index });
              ({ text } = await transcribePart(chunks[index], index, false));
            }
            texts[index] = text;
          } catch (error) {
            if ((error as { code?: unknown })?.code === 'NO_SPEECH') {
              silence ??= error;
              continue;
            }
            firstError ??= error;
            return;
          }
        }
      };
      const workers = Math.min(PROVIDER_PART_CONCURRENCY, chunks.length);
      await Promise.all(Array.from({ length: workers }, () => worker()));
      if (firstError !== null) throw firstError;
      const text = stitchChunkTexts(texts);
      if (!text && silence !== null) throw silence;
      return { text, duration: transcriptionLifecycle.chunkDuration(durationMs) };
    } finally {
      await AudioTools.cleanup(chunks);
    }
  }

  private static uploadAudioFile(
    audioUri: string,
    mimeType: string,
    parameters: Record<string, string>,
    sessionCookie: string,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: string }> {
    const url = `${API_ENDPOINTS.OPENWHISPR_API}${TRANSCRIBE_ENDPOINT}`;
    // Keyboard chunks take the in-process transport for the same reason small
    // inline uploads do: the system schedules background-session transfers
    // lazily while the app is backgrounded, which is exactly when keyboard
    // dictations run.
    const preferInProcessUpload = parameters.requestContext === 'keyboard';
    if (BackgroundUploader.isAvailable() && !preferInProcessUpload) {
      return BackgroundUploader.upload({
        url,
        fileUri: audioUri,
        fileFieldName: 'file',
        fileMimeType: mimeType,
        parameters,
        headers: { Cookie: sessionCookie, ...getClientVersionHeader() },
      });
    }
    return uploadTranscriptionAudio(
      url,
      audioUri,
      {
        httpMethod: 'POST',
        uploadType: FileSystem.FileSystemUploadType.MULTIPART,
        sessionType: FileSystem.FileSystemSessionType.FOREGROUND,
        fieldName: 'file',
        mimeType,
        parameters,
        headers: { Cookie: sessionCookie, ...getClientVersionHeader() },
      },
      ...transcriptionLifecycle.signalArguments({ signal }),
    );
  }

  private static async transcribeLocally(
    audioUri: string,
    language?: string,
    requestContext?: TranscriptionRequest['requestContext'],
    signal?: AbortSignal,
    runId?: string,
  ): Promise<TranscriptionResponse> {
    if (!LocalTranscriptionService.isAvailable()) {
      throw new Error(
        'Local transcription is not available. Please use cloud transcription or build the app with the native modules enabled.',
      );
    }

    const startedAt = Date.now();
    // Dictionary words + (dictation-only) snippet triggers as the Whisper initial
    // prompt, so on-device/private transcription recognizes them too. (Parakeet has
    // no prompt input; the facade drops it on that branch.)
    // Shared words fill at most the decoder window, within the same caps as
    // OpenWhispr Cloud (as on desktop); personal words are never cut.
    const promptTiers = buildDictationHintTiers(isDictationContext(requestContext));
    const prompt = formatDictionaryPrompt(
      promptTiers,
      promptLimitKeepingPersonal(promptTiers, WHISPER_PROMPT_CHARS),
      {
        sharedChars: sharedDictionaryPromptChars(WHISPER_PROMPT_CHARS),
        sharedWords: MAX_SHARED_KEYTERMS,
        totalTerms: PROMPT_HEAD_TERMS,
      },
    );
    const { getPickedLocalModel } =
      require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
    const model = getPickedLocalModel(requestContext === 'file' ? 'upload' : 'dictation');
    const response = await LocalTranscriptionService.transcribe(audioUri, {
      ...transcriptionLifecycle.signalOptions({ signal }),
      language,
      prompt: prompt || undefined,
      model,
    });
    dlog.info('dict', 'local.done', {
      run: runId,
      model: typeof model === 'string' ? model : undefined,
      kind: response.endpoint,
      lang: language ?? 'auto',
      ms: Date.now() - startedAt,
      ...dictionaryCounts(promptTiers, prompt, runId),
    });
    if (__DEV__) {
      console.log(
        `[transcription] local engine=${response.endpoint} elapsedMs=${Date.now() - startedAt}`,
      );
    }
    return response;
  }

  static canAttemptFusedCloudCleanup(): boolean {
    return !fusedCleanupEndpointUnavailable;
  }

  static isFusedCleanupUnavailableError(error: unknown): boolean {
    return error instanceof FusedCleanupUnavailableError;
  }

  static async transcribeWithCloudCleanup(
    request: TranscriptionRequest,
  ): Promise<TranscriptionResponse> {
    transcriptionLifecycle.assertCurrent(request);
    const liveJobId =
      request.requestContext === 'keyboard'
        ? (request.jobId ?? request.clientTranscriptionId)
        : undefined;
    if (liveJobId) {
      const { takeLiveCloudDictation } =
        require('@/android/dictation/liveDictation') as typeof import('@/android/dictation/liveDictation');
      const live = await takeLiveCloudDictation(
        liveJobId,
        transcriptionLifecycle.signalOptions(request).signal,
      );
      transcriptionLifecycle.assertCurrent(request);
      if (live) {
        const cleaned = live.cleanedText !== undefined;
        return {
          text: cleaned ? live.cleanedText! : live.rawText,
          originalText: live.rawText,
          duration: live.durationSec,
          provider: 'cloud',
          endpoint: 'gemini-gateway',
          cleanupApplied: cleaned,
          fusedCleanup: cleaned,
          processingMs: live.processingMs,
          cleanupMs: live.cleanupMs,
        };
      }
    }
    if (fusedCleanupEndpointUnavailable) {
      throw new FusedCleanupUnavailableError('Fused cleanup endpoint already marked unavailable');
    }

    const cleanupLanguage =
      request.language && request.language !== 'auto' ? request.language : undefined;
    const extraParameters: Record<string, string> = {
      cleanup: 'full',
      cleanupEnabled: '1',
      cleanupProvider: 'cloud',
      cleanupTimeoutMs: String(CLEANUP_TIMEOUT_MS),
      transcriptionTimeoutMs: String(TRANSCRIPTION_TIMEOUT_MS),
      totalTimeoutMs: String(FUSED_CLEANUP_TIMEOUT_SECONDS * 1000),
      responseFormat: 'text+raw+timings',
    };

    // Pass spoken language only; omit cleanupLocale (UI locale) so the API uses
    // the default English base prompt.
    if (cleanupLanguage) {
      extraParameters.cleanupLanguage = cleanupLanguage;
    }
    // Teammates' words go in their own field, which the API quotes as data; a
    // personal-only request is what it always was.
    const cleanupHints = buildLlmDictionary(isDictationContext(request.requestContext));
    if (cleanupHints.personal.length > 0) {
      extraParameters.customDictionary = JSON.stringify(cleanupHints.personal);
    }
    if (cleanupHints.shared.length > 0) {
      extraParameters.sharedDictionary = JSON.stringify(cleanupHints.shared);
    }

    const runFusedCleanup = (candidate: TranscriptionRequest) =>
      this.transcribeWithApi(
        candidate.audioUri,
        candidate.language,
        candidate.fileName,
        candidate.mimeType,
        candidate.jobId,
        {
          endpointPath: TRANSCRIBE_AND_CLEAN_ENDPOINT,
          endpointLabel: 'transcribe-clean',
          extraParameters,
          timeoutSeconds: candidate.timeoutSeconds ?? FUSED_CLEANUP_TIMEOUT_SECONDS,
          requestContext: candidate.requestContext,
          purpose: candidate.purpose,
          clientTranscriptionId: candidate.clientTranscriptionId,
          fusedCleanup: true,
          ...transcriptionLifecycle.signalOptions(candidate),
          extraHeaders: {
            'X-OpenWhispr-Cleanup-Timeout-Ms': String(CLEANUP_TIMEOUT_MS),
          },
        },
      );

    try {
      return await runFusedCleanup(request);
    } catch (error) {
      if (error instanceof FusedCleanupUnavailableError) {
        fusedCleanupEndpointUnavailable = true;
        throw error;
      }
      return this.retryKeyboardAudioAsWav(request, error, async (fallbackRequest) => {
        try {
          return await runFusedCleanup(fallbackRequest);
        } catch (retryError) {
          if (retryError instanceof FusedCleanupUnavailableError) {
            fusedCleanupEndpointUnavailable = true;
          }
          throw retryError;
        }
      });
    }
  }

  static async transcribe(request: TranscriptionRequest): Promise<TranscriptionResponse> {
    transcriptionLifecycle.assertCurrent(request);
    const { audioUri, provider, language } = request;

    const runCloud = (candidate: TranscriptionRequest) =>
      this.transcribeWithApi(
        candidate.audioUri,
        candidate.language,
        candidate.fileName,
        candidate.mimeType,
        candidate.jobId,
        {
          requestContext: candidate.requestContext,
          purpose: candidate.purpose,
          clientTranscriptionId: candidate.clientTranscriptionId,
          timeoutSeconds: candidate.timeoutSeconds,
          ...transcriptionLifecycle.signalOptions(candidate),
        },
      );

    switch (provider) {
      case 'byok': {
        const { resolveMobileProviderRoute } =
          require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
        // Metro loads ProviderExecution.android.ts here; typed as that, since it takes
        // `speakerTurns` and returns the provider's `turns`.
        const { transcribeWithProvider } =
          require('@/services/providers/ProviderExecution') as typeof import('@/services/providers/ProviderExecution.android');
        const scope = request.requestContext === 'file' ? 'upload' : 'dictation';
        // Local Mode keeps dictation on this iPhone, but an upload goes to the provider saved for
        // uploads.
        const route = await resolveMobileProviderRoute(
          scope,
          request.inferenceRoute,
          false,
          scope === 'upload' && Platform.OS !== 'android',
        );
        transcriptionLifecycle.assertCurrent(request);
        const recoveryJobId = request.jobId ?? request.clientTranscriptionId;
        if (scope === 'dictation' && recoveryJobId) {
          const { takeByokLiveTranscript } =
            require('@/android/dictation/byokLiveDictation') as typeof import('@/android/dictation/byokLiveDictation');
          const liveText = await takeByokLiveTranscript(
            recoveryJobId,
            transcriptionLifecycle.signalOptions(request).signal,
          );
          transcriptionLifecycle.assertCurrent(request);
          if (liveText !== null) {
            return {
              text: liveText,
              duration: 0,
              provider: 'byok',
              inferenceRoute: route,
              endpoint: route.providerId,
            };
          }
        }
        const routeSnapshot = recoveryJobId
          ? JSON.stringify({
              version: 1,
              jobId: recoveryJobId,
              requestContext: request.requestContext,
              route: {
                provider: 'byok',
                inferenceRoute: route,
                cleanupRoute: request.cleanupRoute,
                cleanupUnavailable: request.cleanupUnavailable,
              },
            })
          : undefined;
        const promptLimit = dictionaryPromptLimit(route);
        const byokTiers = buildDictationHintTiers(isDictationContext(request.requestContext));
        const elevenLabs = route.providerId === 'elevenlabs';
        const promptTiers = elevenLabs ? elevenLabsKeytermTiers(byokTiers) : byokTiers;
        const prompt = formatDictionaryPrompt(promptTiers, promptLimit, {
          sharedChars: sharedDictionaryPromptChars(promptLimit),
          sharedWords: MAX_SHARED_KEYTERMS,
          // ElevenLabs keeps the first 100 terms of a prompt that opens with shared words, so
          // shared words stop where the user's own would be cut.
          ...(elevenLabs && { totalTerms: ELEVENLABS_MAX_KEYTERMS }),
        });
        dlog.info('dict', 'provider.request', {
          run: runFor(recoveryJobId),
          provider: route.providerId,
          model: route.modelId,
          lang: language ?? 'auto',
          ...dictionaryCounts(byokTiers, prompt, runFor(recoveryJobId)),
        });
        // A recording over the provider's own upload limit goes in 2-minute parts, as Cloud does.
        const fileSize = await getFileSizeBytes(audioUri);
        transcriptionLifecycle.assertCurrent(request);
        if (
          fileSize !== undefined &&
          fileSize > providerAudioLimitBytes(route.providerId) &&
          AudioTools.isAvailable()
        ) {
          const parts = await this.transcribeProviderParts(
            audioUri,
            (part, index, withPrompt) =>
              transcribeWithProvider({
                route,
                audioUri: part,
                fileName: `part-${index}.wav`,
                mimeType: 'audio/wav',
                language,
                prompt: (withPrompt && prompt) || undefined,
                ...transcriptionLifecycle.signalOptions(request),
              }),
            request,
            prompt,
          );
          dlog.info('dict', 'provider.parts', {
            run: runFor(recoveryJobId),
            provider: route.providerId,
            bytes: fileSize,
          });
          return { ...parts, provider: 'byok', inferenceRoute: route, endpoint: route.providerId };
        }
        const result = await transcribeWithProvider({
          route,
          audioUri,
          fileName: request.fileName,
          mimeType: request.mimeType,
          language,
          prompt: prompt || undefined,
          routeSnapshot,
          // Try again on a key meeting: the provider's speakers keep the transcript's labels.
          speakerTurns: request.purpose === 'meeting' && request.requestContext === 'file',
          ...transcriptionLifecycle.signalOptions(request),
        }).catch((error: unknown) => {
          // Silence leaves nothing to recover, and every caller discards the audio.
          if (recoveryJobId && (error as { code?: unknown })?.code === 'NO_SPEECH') {
            const { clearKeyboardProviderRecovery } =
              require('@/android/lib/keyboardInferenceRoute') as typeof import('@/android/lib/keyboardInferenceRoute');
            clearKeyboardProviderRecovery(recoveryJobId);
          }
          throw error;
        });
        return { ...result, provider: 'byok', inferenceRoute: route, endpoint: route.providerId };
      }

      case 'local':
        // Private mode must never silently leave the device. If the on-device
        // model is unavailable we surface the error so the caller can ask the
        // user for explicit consent before any cloud fallback.
        return await this.transcribeLocally(
          audioUri,
          language,
          request.requestContext,
          ...transcriptionLifecycle.signalArguments(request),
          runFor(request.clientTranscriptionId ?? request.jobId),
        );

      case 'cloud': {
        const liveJobId =
          request.requestContext === 'keyboard'
            ? (request.jobId ?? request.clientTranscriptionId)
            : undefined;
        if (liveJobId) {
          const { takeLiveCloudDictation } =
            require('@/android/dictation/liveDictation') as typeof import('@/android/dictation/liveDictation');
          const live = await takeLiveCloudDictation(
            liveJobId,
            transcriptionLifecycle.signalOptions(request).signal,
          );
          transcriptionLifecycle.assertCurrent(request);
          if (live) {
            return {
              text: live.rawText,
              originalText: live.rawText,
              duration: live.durationSec,
              provider: 'cloud',
              endpoint: 'gemini-gateway',
              processingMs: live.processingMs,
            };
          }
        }
        try {
          return await runCloud(request);
        } catch (error) {
          return this.retryKeyboardAudioAsWav(request, error, runCloud);
        }
      }

      default:
        throw new Error(`Unsupported transcription provider: ${provider}`);
    }
  }

  // Whisper-specific by design: these back the legacy whisper model management flows.
  // Parakeet model management goes through LocalParakeetService / useModelDownloadStore.
  static async getAvailableLocalModels(): Promise<string[]> {
    const models = await LocalWhisperService.getAvailableModels();
    return models.map((m) => m.name);
  }

  static async downloadLocalModel(
    modelName: string,
    onProgress?: (progress: number) => void,
  ): Promise<void> {
    await LocalWhisperService.downloadModel(modelName, onProgress);
  }

  static isLocalAvailable(): boolean {
    return LocalTranscriptionService.isAvailable();
  }

  static async prepareLocal(language?: string): Promise<void> {
    if (!LocalTranscriptionService.isAvailable()) {
      return;
    }
    const { getPickedLocalModel } =
      require('@/lib/inferenceRouting') as typeof import('@/lib/inferenceRouting');
    await LocalTranscriptionService.prepareForLanguage(language, getPickedLocalModel('dictation'));
  }
}

export function isLocalModelMissingError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /not available|model path not found|please download/i.test(error.message);
}
