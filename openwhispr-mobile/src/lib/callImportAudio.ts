export const ALLOWED_CALL_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  'm4a',
  'mp3',
  'wav',
  'opus',
  'ogg',
  'oga',
  'aac',
  'caf',
  'aiff',
  'aif',
  'flac',
  'mp4',
]);

export const UNSUPPORTED_CONTAINER_EXTENSIONS: ReadonlySet<string> = new Set(['webm']);

export const KNOWN_CALL_AUDIO_EXTENSION_PATTERN =
  /\.(m4a|mp3|wav|aac|caf|aiff|aif|flac|mp4|ogg|oga|opus|webm)$/i;

const UNSUPPORTED_CONTAINER_PATH_PATTERN = /\.webm([?#].*)?$/i;

const ALLOWED_CALL_AUDIO_MIME_TYPES: ReadonlySet<string> = new Set([
  'audio/m4a',
  'audio/x-m4a',
  'audio/mp4',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/opus',
  'audio/x-opus',
  'audio/ogg',
  'audio/x-ogg',
  'audio/oga',
  'application/ogg',
  'audio/aac',
  'audio/x-caf',
  'audio/aiff',
  'audio/x-aiff',
  'audio/flac',
  'audio/x-flac',
  'video/mp4',
]);

export const UNSUPPORTED_CONTAINER_AUDIO_MESSAGE =
  "This audio format can't be imported into call notes yet. Export the recording as M4A, WAV, MP3, or OPUS and try again.";

export const UNSUPPORTED_CALL_AUDIO_MESSAGE =
  'Unsupported file type. Please choose an M4A, WAV, MP3, OPUS, AAC, CAF, AIFF, or FLAC file.';

export function isUnsupportedCallAudioContainer(
  fileName?: string | null,
  audioUri?: string | null,
): boolean {
  const trimmedName = fileName?.trim();
  const trimmedUri = audioUri?.trim();
  return Boolean(
    (trimmedName && UNSUPPORTED_CONTAINER_PATH_PATTERN.test(trimmedName)) ||
      (trimmedUri && UNSUPPORTED_CONTAINER_PATH_PATTERN.test(trimmedUri)),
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
  if ((ext && UNSUPPORTED_CONTAINER_EXTENSIONS.has(ext)) || baseMime === 'audio/webm') {
    return UNSUPPORTED_CONTAINER_AUDIO_MESSAGE;
  }
  if (ext && ALLOWED_CALL_AUDIO_EXTENSIONS.has(ext)) return null;
  if (baseMime && ALLOWED_CALL_AUDIO_MIME_TYPES.has(baseMime)) return null;
  return UNSUPPORTED_CALL_AUDIO_MESSAGE;
}
