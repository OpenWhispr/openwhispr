const GENERIC_TITLE_PATTERNS: readonly RegExp[] = [
  /^(call|audio|voice|new)\s+recording(\s+\d+)?$/i,
  /^recording(\s+\d+)?$/i,
  /^voice\s+memo(\s+\d+)?$/i,
  /^audio(\s+\d+)?$/i,
  /^untitled(\s+\d+)?$/i,
  /^(ptt|aud)[-_]\d{6,8}[-_]wa\d+$/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^\d{4}[-_]\d{2}[-_]\d{2}([ T_-]\d{2}[-_:]\d{2}([-_:]\d{2})?)?$/,
  /^\d{8}[_-]\d{6}$/,
];

function isGenericRecordingTitle(value: string): boolean {
  const cleaned = value.trim();
  if (!cleaned) return true;
  return GENERIC_TITLE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

function stripFileExtension(fileName: string): string {
  const trimmed = fileName.trim();
  const dotIndex = trimmed.lastIndexOf('.');
  if (dotIndex <= 0) return trimmed;
  return trimmed.slice(0, dotIndex).trim();
}

/**
 * Picks a meaningful note title from a shared recording's metadata, or returns undefined
 * for generic Apple/OS filenames so post-call AI titling generates a descriptive name.
 */
export function deriveImportedCallTitle(
  fileName?: string | null,
  suggestedTitle?: string | null,
): string | undefined {
  const trimmedSuggested = suggestedTitle?.trim();
  if (trimmedSuggested && !isGenericRecordingTitle(trimmedSuggested)) {
    return trimmedSuggested;
  }
  const stem = fileName ? stripFileExtension(fileName) : '';
  if (stem && !isGenericRecordingTitle(stem)) {
    return stem;
  }
  return undefined;
}
