import { KNOWN_CALL_AUDIO_EXTENSION_PATTERN } from './callImportAudio';

const MAX_IMPORTED_CALL_TITLE_LENGTH = 120;

const GENERIC_TITLE_PATTERNS: readonly RegExp[] = [
  /^(call|audio|voice|new)[\s_-]+recording([\s_-]+\d+|\s*\(\d+\))?$/i,
  /^recording([\s_-]+\d+|\s*\(\d+\))?$/i,
  /^voice[\s_-]+memo([\s_-]+\d+|\s*\(\d+\))?$/i,
  /^(voice|audio)[\s_-]+(note|message)([\s_-]+\d+|\s*\(\d+\))?$/i,
  /^audio([\s_-]+\d+|\s*\(\d+\))?$/i,
  /^untitled([\s_-]+\d+|\s*\(\d+\))?$/i,
  /^(ptt|aud)[-_]\d{6,8}[-_]wa\d+(\s*\(\d+\))?$/i,
  /^(audio|ptt|voice)[-_]\d{4}[-_]\d{2}[-_]\d{2}([-_ T]\d{2}[-_:]\d{2}([-_:]\d{2})?)?(\s*\(\d+\))?$/i,
  /^whatsapp[\s_-]+(audio|ptt|voice(?:[\s_-]+note)?)(([\s_-]+\d{4}[-_]\d{2}[-_]\d{2}([\s_-]+at[\s_-]+\d{1,2}[.:_-]\d{2}(?:[.:_-]\d{2})?(?:[\s_-]*(?:am|pm))?)?(?:[-_][0-9a-f]{4,})?)|[\s_-]+\d+)?(\s*\(\d+\))?$/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^\d{4}[-_]\d{2}[-_]\d{2}([ T_-]\d{2}[-_:.]\d{2}([-_:.]\d{2})?)?(\s*\(\d+\))?$/,
  /^\d{8}[\s_-]\d{6}(\s*\(\d+\))?$/,
];

function isGenericRecordingTitle(value: string): boolean {
  const cleaned = value.trim();
  if (!cleaned) return true;
  return GENERIC_TITLE_PATTERNS.some((pattern) => pattern.test(cleaned));
}

function stripKnownAudioExtension(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.replace(KNOWN_CALL_AUDIO_EXTENSION_PATTERN, '').trim();
}

function normalizeCandidateTitle(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const collapsed = raw.replace(/\s+/g, ' ');
  const cleaned = stripKnownAudioExtension(collapsed)
    .slice(0, MAX_IMPORTED_CALL_TITLE_LENGTH)
    .trim();
  if (!cleaned || isGenericRecordingTitle(cleaned)) return undefined;
  return cleaned;
}

/**
 * Picks a meaningful note title from a shared recording's metadata, or returns undefined
 * for generic Apple/OS filenames so post-call AI titling generates a descriptive name.
 */
export function deriveImportedCallTitle(
  fileName?: string | null,
  suggestedTitle?: string | null,
): string | undefined {
  return normalizeCandidateTitle(suggestedTitle) ?? normalizeCandidateTitle(fileName);
}
