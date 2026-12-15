import { getDictionaryHintWords } from "../utils/snippets";

export const FOURIER_MODEL = "oruk-fourier-2b";
export const FOURIER_PREFERENCE_PREFIX = "openwhispr:fourier-english:";

export function fourierPreferenceKey(config) {
  if (
    !config?.success ||
    config.managed ||
    typeof config.optionalBatchModelAccount !== "string" ||
    !config.optionalBatchModelAccount ||
    !config.optionalBatchModels?.some(
      (model) => model?.id === FOURIER_MODEL && model.languages?.includes("en")
    )
  )
    return null;
  return FOURIER_PREFERENCE_PREFIX + config.optionalBatchModelAccount;
}

// A retry or chat take is already batch, so it needs no streaming bootstrap
// request. Main asks for the model only while its latest stt-config still
// offers the pilot to this account (see refreshFourierOffer).
export function savedAudioFourierAccount(settings, accountId) {
  if (
    !accountId ||
    settings.useLocalWhisper ||
    settings.cloudTranscriptionMode !== "openwhispr" ||
    globalThis.localStorage?.getItem(FOURIER_PREFERENCE_PREFIX + accountId) !== "1" ||
    hasDictionaryHints(settings)
  )
    return undefined;
  return accountId;
}

// Any dictionary word, snippet trigger or shared hint, whether or not it fits
// the transcription prompt, keeps a recording on the default model.
function hasDictionaryHints(settings) {
  return getDictionaryHintWords(settings).some((word) => word.trim());
}

export function selectedFourierBatch(config, settings, language) {
  if (
    settings?.useLocalWhisper ||
    settings?.cloudTranscriptionMode !== "openwhispr" ||
    language?.toLowerCase().split(/[-_]/)[0] !== "en" ||
    hasDictionaryHints(settings)
  )
    return false;
  const key = fourierPreferenceKey(config);
  return !!key && globalThis.localStorage?.getItem(key) === "1";
}

const FOURIER_OFFER_REFRESH_TIMEOUT_MS = 3000;

// Retries and chat takes don't load stt-config themselves. An opted-in account
// refreshes main's view of the offer before uploading, so a withdrawn pilot is
// no longer requested and an offered one isn't skipped as unknown. Resolves
// either way, within a few seconds.
export function refreshFourierOffer(settings, accountId) {
  const getSttConfig = globalThis.window?.electronAPI?.getSttConfig;
  if (!getSttConfig || !savedAudioFourierAccount(settings, accountId)) return Promise.resolve();
  let timer;
  return Promise.race([
    Promise.resolve()
      .then(getSttConfig)
      .catch(() => {}),
    new Promise((resolve) => {
      timer = setTimeout(resolve, FOURIER_OFFER_REFRESH_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}
