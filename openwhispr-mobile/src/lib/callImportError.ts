export type CallImportErrorCode =
  | 'UNSUPPORTED_FORMAT'
  | 'EMPTY_AUDIO'
  | 'MEETING_ACTIVE'
  | 'UNSUPPORTED_PLATFORM'
  | 'ACCOUNT_REQUIRED'
  | 'LOCAL_MODEL_REQUIRED'
  | 'ACCOUNT_CHANGED'
  | 'MODE_CHANGED';

export class CallImportError extends Error {
  readonly code: CallImportErrorCode;

  constructor(code: CallImportErrorCode, message: string) {
    super(message);
    this.name = 'CallImportError';
    this.code = code;
  }
}

export function getCallImportErrorCode(error: unknown): string | null {
  if (error instanceof CallImportError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

export function isExpectedCallImportRefusal(error: unknown): boolean {
  const code = getCallImportErrorCode(error);
  return (
    code === 'UNSUPPORTED_FORMAT' ||
    code === 'AUDIO_UNSUPPORTED_OGG_CODEC' ||
    code === 'EMPTY_AUDIO' ||
    code === 'MEETING_ACTIVE' ||
    code === 'UNSUPPORTED_PLATFORM' ||
    code === 'ACCOUNT_REQUIRED' ||
    code === 'LOCAL_MODEL_REQUIRED' ||
    code === 'ACCOUNT_CHANGED' ||
    code === 'MODE_CHANGED'
  );
}

export function isDiskFullCallImportError(error: unknown): boolean {
  const code = getCallImportErrorCode(error);
  if (code === 'AUDIO_DISK_FULL_ERROR') return true;
  // AudioToolsModule natively inspects Cocoa/POSIX/OSStatus domains and maps disk-full to
  // AUDIO_DISK_FULL_ERROR, so transcode/chunk errors must not false-positive on user filenames.
  if (code === 'AUDIO_TRANSCODE_ERROR' || code === 'AUDIO_CHUNK_ERROR') return false;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /\b(?:ENOSPC|SQLITE_FULL)\b|no space left|out of space|disk is full|(?:not|isn['’]t) enough space|NSFileWriteOutOfSpaceError/i.test(
    message,
  );
}

export function toFriendlyCallImportError(error: unknown): string {
  const code = getCallImportErrorCode(error);
  if (isDiskFullCallImportError(error)) {
    return 'Not enough storage space to import this call recording. Free up space and try again.';
  }
  if (code === 'AUDIO_UNSUPPORTED_OGG_CODEC') {
    return 'Only Opus audio inside Ogg files is supported. Export as M4A, WAV, MP3, or OPUS.';
  }
  if (code === 'AUDIO_TRANSCODE_ERROR' || code === 'AUDIO_CHUNK_ERROR') {
    return "Couldn't read this audio file. Please choose an M4A, WAV, MP3, or OPUS recording.";
  }
  if (error instanceof CallImportError && error.message.trim()) {
    return error.message.trim();
  }
  return "Couldn't import this call recording. Please try again.";
}
