import type { ParakeetVersion } from '../../../modules/parakeet-asr/src';
import type { LocalModelKey } from '@/lib/localModelCatalog';

/**
 * Pure routing policy for on-device transcription: which local engine handles the user's
 * selected languages. No I/O — availability is passed in — so the full matrix is unit-testable.
 */

export interface LocalEngineAvailability {
  /** Native CoreML/FluidAudio module linked (iOS dev/prod build; false on Android and Expo Go). */
  parakeetSupported: boolean;
  ribbon1Downloaded?: boolean;
  parakeetV2Downloaded: boolean;
  parakeetV3Downloaded: boolean;
  parakeet110mDownloaded?: boolean;
  whisperDownloaded: boolean;
}

export type LocalEngineChoice =
  | { engine: 'parakeet'; version: ParakeetVersion }
  | { engine: 'whisper' }
  | {
      engine: 'none';
      preferred:
        | 'openwhispr-ribbon-1'
        | 'parakeet-v2'
        | 'parakeet-v3'
        | 'parakeet-110m'
        | 'whisper';
    };

/**
 * The 25 European languages covered by OpenWhispr Ribbon 1 and NVIDIA parakeet-tdt-0.6b-v3.
 * FluidAudio's `Language` enum covers every code here for per-language decoder filtering.
 */
export const PARAKEET_V3_LANGUAGES: ReadonlySet<string> = new Set([
  'bg',
  'hr',
  'cs',
  'da',
  'nl',
  'en',
  'et',
  'fi',
  'fr',
  'de',
  'el',
  'hu',
  'it',
  'lv',
  'lt',
  'mt',
  'pl',
  'pt',
  'ro',
  'ru',
  'sk',
  'sl',
  'es',
  'sv',
  'uk',
]);

export const RIBBON_1_LANGUAGES: ReadonlySet<string> = PARAKEET_V3_LANGUAGES;

/** Region-stripped, deduped base ISO codes with 'auto'/empties removed. */
function normalizeLanguages(languages: readonly string[]): string[] {
  const normalized = languages
    .map((code) => code.trim().toLowerCase().split('-')[0])
    .filter((code) => code.length > 0 && code !== 'auto');
  return [...new Set(normalized)];
}

export function localModelKeyForParakeetVersion(
  version: ParakeetVersion,
): 'openwhispr-ribbon-1' | 'parakeet-v2' | 'parakeet-v3' | 'parakeet-110m' {
  if (version === 'ribbon-1') return 'openwhispr-ribbon-1';
  if (version === '110m') return 'parakeet-110m';
  return version === 'v2' ? 'parakeet-v2' : 'parakeet-v3';
}

export function parakeetVersionForLocalModelKey(key: LocalModelKey): ParakeetVersion | null {
  switch (key) {
    case 'openwhispr-ribbon-1':
      return 'ribbon-1';
    case 'parakeet-v2':
      return 'v2';
    case 'parakeet-v3':
      return 'v3';
    case 'parakeet-110m':
      return '110m';
    default:
      return null;
  }
}

/**
 * The engine the user's language selection *should* use, ignoring what's downloaded:
 * - one or more languages, all inside Ribbon 1's 25 languages (incl. English) → OpenWhispr Ribbon 1
 * - empty ('auto') or anything outside that set → Whisper (attempts all ~99 languages)
 *
 * Per-recording engine routing is impossible — the spoken language isn't known before
 * transcription — so a mixed selection like en+he must go to Whisper for everything.
 */
export function preferredEngineForLanguages(
  languages: readonly string[],
): { engine: 'parakeet'; version: ParakeetVersion } | { engine: 'whisper' } {
  const normalized = normalizeLanguages(languages);
  if (normalized.length === 0) {
    return { engine: 'whisper' };
  }
  if (normalized.every((code) => RIBBON_1_LANGUAGES.has(code))) {
    return { engine: 'parakeet', version: 'ribbon-1' };
  }
  return { engine: 'whisper' };
}

/**
 * Whether a model can transcribe every selected language. Automatic leaves auto-detect to
 * Whisper, which attempts ~99 languages; see localModelTakesPick for a model the user picked.
 */
export function localModelCoversLanguages(
  model: LocalModelKey,
  languages: readonly string[],
): boolean {
  if (model === 'whisper-base') return true;
  const normalized = normalizeLanguages(languages);
  if (normalized.length === 0) return false;
  if (model === 'parakeet-v2' || model === 'parakeet-110m') {
    return normalized.every((code) => code === 'en');
  }
  return normalized.every((code) => PARAKEET_V3_LANGUAGES.has(code));
}

/**
 * Whether a model the user picked runs for their languages. Multilingual auto-ID models
 * (Ribbon 1, Parakeet v3) also take auto-detect when explicitly picked so the keyboard and app
 * respect the user's choice even if Whisper base is installed.
 */
export function localModelTakesPick(model: LocalModelKey, languages: readonly string[]): boolean {
  if (localModelCoversLanguages(model, languages)) return true;
  if (normalizeLanguages(languages).length !== 0) return false;
  return model === 'openwhispr-ribbon-1' || model === 'parakeet-v3';
}

function isInstalled(model: LocalModelKey, availability: LocalEngineAvailability): boolean {
  if (model === 'whisper-base') return availability.whisperDownloaded;
  if (!availability.parakeetSupported) return false;
  if (model === 'openwhispr-ribbon-1') return !!availability.ribbon1Downloaded;
  if (model === 'parakeet-110m') return !!availability.parakeet110mDownloaded;
  return model === 'parakeet-v2'
    ? availability.parakeetV2Downloaded
    : availability.parakeetV3Downloaded;
}

// Automatic takes the first downloaded model here that covers every selected language.
// Ribbon 1 leads for English and 24 other European languages; existing Parakeet v2/v3 downloads still
// run seamlessly when Ribbon 1 isn't installed; the smaller Parakeet 110M runs English only when
// none of the larger models is installed; Whisper base covers the rest.
const AUTOMATIC_ORDER: readonly LocalModelKey[] = [
  'openwhispr-ribbon-1',
  'parakeet-v2',
  'parakeet-v3',
  'parakeet-110m',
  'whisper-base',
];

// With nothing downloaded that covers the languages, a model that misses some still beats no
// transcription. Whisper base never gets here since it covers all.
const UNCOVERED_FALLBACK_ORDER: readonly LocalModelKey[] = [
  'openwhispr-ribbon-1',
  'parakeet-v3',
  'parakeet-v2',
  'parakeet-110m',
];

function choiceFor(model: LocalModelKey): Exclude<LocalEngineChoice, { engine: 'none' }> {
  const version = parakeetVersionForLocalModelKey(model);
  return version ? { engine: 'parakeet', version } : { engine: 'whisper' };
}

/**
 * Resolve the engine against what's actually installed: the picked model (when it takes the
 * languages, see localModelTakesPick), else the first entry of AUTOMATIC_ORDER that is downloaded
 * and covers the languages, else any downloaded model. 'none' (caller surfaces a download prompt)
 * when nothing usable is downloaded.
 */
export function selectLocalEngine(
  languages: readonly string[],
  availability: LocalEngineAvailability,
  // The model the user picked for this workflow. A missing or unsuitable pick falls back to the
  // automatic choice, so a deleted model or a language change never breaks transcription.
  picked?: LocalModelKey,
): LocalEngineChoice {
  const installed = (model: LocalModelKey): boolean => isInstalled(model, availability);
  const usable = (model: LocalModelKey): boolean =>
    installed(model) && localModelCoversLanguages(model, languages);

  if (picked && installed(picked) && localModelTakesPick(picked, languages)) {
    return choiceFor(picked);
  }
  const model = AUTOMATIC_ORDER.find(usable) ?? UNCOVERED_FALLBACK_ORDER.find(installed);
  if (model) return choiceFor(model);

  const preferred = preferredEngineForLanguages(languages);
  if (preferred.engine === 'parakeet' && availability.parakeetSupported) {
    return { engine: 'none', preferred: localModelKeyForParakeetVersion(preferred.version) };
  }
  return { engine: 'none', preferred: 'whisper' };
}
