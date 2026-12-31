import type { AndroidSpeechModelId } from './speechSelection';

export const PARAKEET_LANGUAGES = new Set([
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
  'sk',
  'sl',
  'es',
  'sv',
  'ru',
  'uk',
]);
const ENGINE_LANGUAGES = {
  parakeet: PARAKEET_LANGUAGES,
  moonshine: new Set(['en']),
  tinyasr: new Set(['en', 'es', 'it', 'pt', 'fr', 'de']),
};
type SpeechEngine = keyof typeof ENGINE_LANGUAGES;

const UNSUPPORTED_LANGUAGE_MESSAGE = {
  parakeet: 'unsupportedLanguage',
  moonshine: 'moonshineEnglishOnly',
  tinyasr: 'tinyAsrLanguages',
} as const satisfies Record<SpeechEngine, string>;

export const baseLanguage = (language: string) => language.toLowerCase().split(/[-_]/)[0];

/** The native engine that runs a speech model. */
export function speechEngine(model: AndroidSpeechModelId): SpeechEngine {
  if (model.startsWith('moonshine-')) return 'moonshine';
  return model === 'tinyasr' ? 'tinyasr' : 'parakeet';
}

/** The message key for a language the model can't transcribe. */
export const unsupportedLanguageMessage = (model: AndroidSpeechModelId) =>
  UNSUPPORTED_LANGUAGE_MESSAGE[speechEngine(model)];

export function speechModelSupportsLanguages(
  model: AndroidSpeechModelId,
  languages: readonly string[],
): boolean {
  return languages.every((language) => {
    const base = baseLanguage(language);
    return base === 'auto' || ENGINE_LANGUAGES[speechEngine(model)].has(base);
  });
}

/** The listed languages a speech model can't transcribe, in the order listed. */
export function unsupportedSpeechLanguages(
  model: AndroidSpeechModelId,
  languages: readonly string[],
): string[] {
  return languages.filter((language) => !speechModelSupportsLanguages(model, [language]));
}

/**
 * Whether a recording can go to a speech model. The model detects the language itself, so one
 * listed language it knows is enough; an empty list means auto-detect.
 */
export function speechModelCoversRecording(
  model: AndroidSpeechModelId,
  languages: readonly string[],
): boolean {
  return (
    languages.length === 0 || unsupportedSpeechLanguages(model, languages).length < languages.length
  );
}
