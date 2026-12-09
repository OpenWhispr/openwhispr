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
  /** Native ONNX Runtime (CPU) module linked for Cohere Transcribe 2 Nano (iOS dev/prod build). */
  cohereSupported?: boolean;
  cohereNanoDownloaded?: boolean;
  whisperDownloaded: boolean;
}

export interface LocalEngineSelectionOptions {
  /** Exclude engines that cannot produce word-level timestamps (e.g. meeting diarization). */
  requireWordTimestamps?: boolean;
}

export type LocalEngineChoice =
  | { engine: 'parakeet'; version: ParakeetVersion }
  | { engine: 'cohere' }
  | { engine: 'whisper' }
  | {
      engine: 'none';
      preferred:
        | 'openwhispr-ribbon-1'
        | 'parakeet-v2'
        | 'parakeet-v3'
        | 'cohere-transcribe-2.0-nano'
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

/**
 * The 14 languages natively supported by Cohere Transcribe 2 Nano (450M, auto language detection).
 * Mirrors desktop `src/models/localSetupTable.json` (`cohereLanguages`).
 */
export const COHERE_NANO_LANGUAGES: ReadonlySet<string> = new Set([
  'ar',
  'de',
  'el',
  'en',
  'es',
  'fr',
  'it',
  'ja',
  'ko',
  'nl',
  'pl',
  'pt',
  'vi',
  'zh',
]);

/** Region-stripped, deduped base ISO codes with 'auto'/empties removed. */
function normalizeLanguages(languages: readonly string[]): string[] {
  const normalized = languages
    .map((code) => code.trim().toLowerCase().split('-')[0])
    .filter((code) => code.length > 0 && code !== 'auto');
  return [...new Set(normalized)];
}

export function localModelKeyForParakeetVersion(
  version: ParakeetVersion,
): 'openwhispr-ribbon-1' | 'parakeet-v2' | 'parakeet-v3' {
  if (version === 'ribbon-1') return 'openwhispr-ribbon-1';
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
    default:
      return null;
  }
}

/**
 * The engine the user's language selection *should* use, ignoring what's downloaded:
 * - one or more languages, all inside Ribbon 1's 25 languages (incl. English) → OpenWhispr Ribbon 1
 * - one or more languages, all inside Cohere's 14 languages (CJK, Arabic, Vietnamese, or mixes
 *   with English/European languages in that set) → Cohere Transcribe 2 Nano
 * - empty ('auto') or anything outside both sets → Whisper (attempts all ~99 languages)
 *
 * Per-recording engine routing is impossible — the spoken language isn't known before
 * transcription — so a mixed selection like en+he must go to Whisper for everything.
 */
export function preferredEngineForLanguages(
  languages: readonly string[],
): { engine: 'parakeet'; version: ParakeetVersion } | { engine: 'cohere' } | { engine: 'whisper' } {
  const normalized = normalizeLanguages(languages);
  if (normalized.length === 0) {
    return { engine: 'whisper' };
  }
  if (normalized.every((code) => RIBBON_1_LANGUAGES.has(code))) {
    return { engine: 'parakeet', version: 'ribbon-1' };
  }
  if (normalized.every((code) => COHERE_NANO_LANGUAGES.has(code))) {
    return { engine: 'cohere' };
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
  if (model === 'parakeet-v2') return normalized.every((code) => code === 'en');
  if (model === 'cohere-transcribe-2.0-nano') {
    return normalized.every((code) => COHERE_NANO_LANGUAGES.has(code));
  }
  return normalized.every((code) => PARAKEET_V3_LANGUAGES.has(code));
}

/**
 * Whether a model the user picked runs for their languages. Multilingual auto-ID models
 * (Ribbon 1, Parakeet v3, Cohere Transcribe 2 Nano) also take auto-detect when explicitly picked
 * so the keyboard and app respect the user's choice even if Whisper base is installed.
 */
export function localModelTakesPick(model: LocalModelKey, languages: readonly string[]): boolean {
  if (localModelCoversLanguages(model, languages)) return true;
  if (normalizeLanguages(languages).length !== 0) return false;
  return (
    model === 'openwhispr-ribbon-1' ||
    model === 'parakeet-v3' ||
    model === 'cohere-transcribe-2.0-nano'
  );
}

function supportsWordTimestamps(model: LocalModelKey): boolean {
  return model !== 'cohere-transcribe-2.0-nano';
}

function isInstalled(model: LocalModelKey, availability: LocalEngineAvailability): boolean {
  if (model === 'whisper-base') return availability.whisperDownloaded;
  if (model === 'cohere-transcribe-2.0-nano') {
    return !!availability.cohereSupported && !!availability.cohereNanoDownloaded;
  }
  if (!availability.parakeetSupported) return false;
  if (model === 'openwhispr-ribbon-1') return !!availability.ribbon1Downloaded;
  return model === 'parakeet-v2'
    ? availability.parakeetV2Downloaded
    : availability.parakeetV3Downloaded;
}

// Automatic takes the first downloaded model here that covers every selected language.
// Ribbon 1 leads for English and 24 other European languages; existing Parakeet v2/v3 downloads still
// run seamlessly when Ribbon 1 isn't installed; Cohere Transcribe 2 Nano covers CJK, Arabic,
// Vietnamese (and its 14-language set); Whisper base covers the rest.
const AUTOMATIC_ORDER: readonly LocalModelKey[] = [
  'openwhispr-ribbon-1',
  'parakeet-v2',
  'parakeet-v3',
  'cohere-transcribe-2.0-nano',
  'whisper-base',
];

// With nothing downloaded that covers the languages, a model that misses some still beats no
// transcription. Whisper base never gets here since it covers all.
const UNCOVERED_FALLBACK_ORDER: readonly LocalModelKey[] = [
  'openwhispr-ribbon-1',
  'cohere-transcribe-2.0-nano',
  'parakeet-v3',
  'parakeet-v2',
];

function choiceFor(model: LocalModelKey): Exclude<LocalEngineChoice, { engine: 'none' }> {
  if (model === 'cohere-transcribe-2.0-nano') return { engine: 'cohere' };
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
  options?: LocalEngineSelectionOptions,
): LocalEngineChoice {
  const requireWordTimestamps = !!options?.requireWordTimestamps;
  const eligible = (model: LocalModelKey): boolean =>
    !requireWordTimestamps || supportsWordTimestamps(model);
  const installed = (model: LocalModelKey): boolean =>
    eligible(model) && isInstalled(model, availability);
  const usable = (model: LocalModelKey): boolean =>
    installed(model) && localModelCoversLanguages(model, languages);

  if (picked && installed(picked) && localModelTakesPick(picked, languages)) {
    return choiceFor(picked);
  }
  // A model that covers the languages is installed and only lacks word timestamps (Cohere): the
  // user set this phone up for those languages, so a model that misses them is no stand-in. The
  // caller asks for a timestamp-capable model instead.
  const coveredWithoutTimestamps = AUTOMATIC_ORDER.some(
    (candidate) =>
      !eligible(candidate) &&
      isInstalled(candidate, availability) &&
      localModelCoversLanguages(candidate, languages),
  );
  const model =
    AUTOMATIC_ORDER.find(usable) ??
    (coveredWithoutTimestamps ? undefined : UNCOVERED_FALLBACK_ORDER.find(installed));
  if (model) return choiceFor(model);

  const preferred = preferredEngineForLanguages(languages);
  if (preferred.engine === 'parakeet' && availability.parakeetSupported) {
    return { engine: 'none', preferred: localModelKeyForParakeetVersion(preferred.version) };
  }
  if (preferred.engine === 'cohere' && availability.cohereSupported && !requireWordTimestamps) {
    return { engine: 'none', preferred: 'cohere-transcribe-2.0-nano' };
  }
  return { engine: 'none', preferred: 'whisper' };
}
