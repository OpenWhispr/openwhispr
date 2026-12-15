export const ALLOWED_CALL_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'm4a',
  'mp3',
  'wav',
  'aac',
  'caf',
  'aiff',
  'aif',
  'flac',
  'mp4',
]);

export const UNSUPPORTED_OPUS_EXTENSIONS: ReadonlySet<string> = new Set(['opus', 'ogg', 'webm']);

export const KNOWN_CALL_AUDIO_EXTENSION_PATTERN =
  /\.(m4a|mp3|wav|aac|caf|aiff|aif|flac|mp4|ogg|opus|webm)$/i;

const UNSUPPORTED_OPUS_PATH_PATTERN = /\.(ogg|opus|webm)([?#].*)?$/i;

const ALLOWED_CALL_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  'audio/m4a',
  'audio/x-m4a',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/aac',
  'audio/x-caf',
  'audio/aiff',
  'audio/x-aiff',
  'audio/flac',
  'audio/x-flac',
  'video/mp4',
]);

export const UNSUPPORTED_OPUS_AUDIO_MESSAGE =
  "This audio format can't be imported into call notes yet. Export the recording as M4A, WAV, or MP3 and try again.";

export const UNSUPPORTED_CALL_AUDIO_MESSAGE =
  'Unsupported file type. Please choose an M4A, WAV, MP3, AAC, CAF, AIFF, or FLAC file.';

export function isUnsupportedOpusAudio(
  fileName?: string | null,
  audioUri?: string | null,
): boolean {
  const trimmedName = fileName?.trim();
  const trimmedUri = audioUri?.trim();
  return Boolean(
    (trimmedName && UNSUPPORTED_OPUS_PATH_PATTERN.test(trimmedName)) ||
      (trimmedUri && UNSUPPORTED_OPUS_PATH_PATTERN.test(trimmedUri)),
  );
}

export function validatePickedCallAudio(
  name?: string | null,
  mimeType?: string | null,
): string | null {
  const trimmedName = name?.trim();
  const ext = trimmedName?.includes('.')
    ? trimmedName.split('.').pop()?.trim().toLowerCase()
    : undefined;
  const baseMime = mimeType?.split(';')[0]?.trim().toLowerCase();
  if (
    (ext && UNSUPPORTED_OPUS_EXTENSIONS.has(ext)) ||
    baseMime === 'audio/ogg' ||
    baseMime === 'audio/opus' ||
    baseMime === 'audio/webm'
  ) {
    return UNSUPPORTED_OPUS_AUDIO_MESSAGE;
  }
  if (ext && ALLOWED_CALL_AUDIO_EXTENSIONS.has(ext)) return null;
  if (baseMime && ALLOWED_CALL_AUDIO_MIME_TYPES.has(baseMime)) return null;
  return UNSUPPORTED_CALL_AUDIO_MESSAGE;
}
