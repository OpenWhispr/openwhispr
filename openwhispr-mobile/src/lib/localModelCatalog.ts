import registry from '@/config/languageRegistry.json';
import {
  COHERE_NANO_LANGUAGES,
  PARAKEET_V3_LANGUAGES,
  localModelKeyForParakeetVersion,
  preferredEngineForLanguages,
  type LocalEngineAvailability,
} from '@/services/transcription/localEngine';

export type LocalModelKey =
  | 'openwhispr-ribbon-1'
  | 'parakeet-v2'
  | 'parakeet-v3'
  | 'cohere-transcribe-2.0-nano'
  | 'whisper-base';

export const LOCAL_MODEL_TITLES: Record<LocalModelKey, string> = {
  'openwhispr-ribbon-1': 'OpenWhispr Ribbon 1',
  'parakeet-v2': 'Parakeet v2',
  'parakeet-v3': 'Parakeet v3',
  'cohere-transcribe-2.0-nano': 'Cohere Transcribe 2 Nano',
  'whisper-base': 'Whisper base',
};

export interface ModelLanguage {
  code: string;
  label: string;
  flag: string;
}

// The languages the app offers in Transcription Language that a model can transcribe.
export function localModelLanguages(model: LocalModelKey): ModelLanguage[] {
  return (registry.languages as (ModelLanguage & { whisper?: boolean })[])
    .filter(({ code, whisper }) => {
      if (code === 'auto') return false;
      if (model === 'whisper-base') return !!whisper;
      const base = code.split('-')[0];
      if (model === 'parakeet-v2') return base === 'en';
      if (model === 'cohere-transcribe-2.0-nano') return COHERE_NANO_LANGUAGES.has(base);
      return PARAKEET_V3_LANGUAGES.has(base);
    })
    .map(({ code, label, flag }) => ({ code, label, flag }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

// A registry entry for a base language code; English exists only as regional variants.
export function languageByCode(code: string): ModelLanguage {
  const languages = registry.languages as ModelLanguage[];
  const entry =
    languages.find((language) => language.code === code) ??
    languages.find((language) => language.code.startsWith(`${code}-`));
  if (!entry) return { code, label: code, flag: '🌐' };
  return { code, label: entry.label.replace(/ \(.*\)$/, ''), flag: entry.flag };
}

export function isLocalModelKey(value: unknown): value is LocalModelKey {
  return typeof value === 'string' && Object.keys(LOCAL_MODEL_TITLES).includes(value);
}

/**
 * Nominal on-disk sizes shown before download and used for pre-download free-space checks.
 * Ribbon 1 CoreML unpacked size is ~635 MB (556 MB zip); Cohere Transcribe 2 Nano is ~482 MB
 * unpacked (285 MB packed download).
 */
export const LOCAL_MODEL_SIZE_BYTES: Record<LocalModelKey, number> = {
  'openwhispr-ribbon-1': 635_483_233,
  'parakeet-v2': 443 * 1024 * 1024,
  'parakeet-v3': 461 * 1024 * 1024,
  'cohere-transcribe-2.0-nano': 481_566_885,
  'whisper-base': 142 * 1024 * 1024,
};

export interface LocalModelCatalogEntry {
  key: LocalModelKey;
  engineName: 'OpenWhispr' | 'Parakeet' | 'Cohere' | 'Whisper';
  title: string;
  description: string;
  languagesNote: string;
  sizeBytes: number;
  recommended: boolean;
  downloaded: boolean;
}

/** The model the user's language selection should download (drives onboarding + recommendations). */
export function recommendedModelKey(
  languages: readonly string[],
  availability?: Pick<LocalEngineAvailability, 'parakeetSupported' | 'cohereSupported'>,
): LocalModelKey {
  const preferred = preferredEngineForLanguages(languages);
  if (preferred.engine === 'parakeet') {
    if (availability && !availability.parakeetSupported) return 'whisper-base';
    return localModelKeyForParakeetVersion(preferred.version);
  }
  if (preferred.engine === 'cohere') {
    if (availability && !availability.cohereSupported) return 'whisper-base';
    return 'cohere-transcribe-2.0-nano';
  }
  return 'whisper-base';
}

/**
 * Display rows for the transcription-models screen: all installable engines with the one the
 * user's language selection routes to marked recommended (and listed first). Native CoreML/ONNX
 * rows are omitted where their native module isn't linked (Android, Expo Go).
 */
export function getLocalModelCatalog(
  languages: readonly string[],
  availability: LocalEngineAvailability,
): LocalModelCatalogEntry[] {
  const recommended = recommendedModelKey(languages, availability);

  const entries: LocalModelCatalogEntry[] = [
    {
      key: 'openwhispr-ribbon-1',
      engineName: 'OpenWhispr',
      title: LOCAL_MODEL_TITLES['openwhispr-ribbon-1'],
      description:
        "OpenWhispr's fast CoreML speech model, trained for dictation and spoken code on Apple Neural Engine.",
      languagesNote: 'English & 24 European languages',
      sizeBytes: LOCAL_MODEL_SIZE_BYTES['openwhispr-ribbon-1'],
      recommended: recommended === 'openwhispr-ribbon-1',
      downloaded: !!availability.ribbon1Downloaded,
    },
    {
      key: 'cohere-transcribe-2.0-nano',
      engineName: 'Cohere',
      title: LOCAL_MODEL_TITLES['cohere-transcribe-2.0-nano'],
      description:
        'Compact multilingual speech model with automatic language detection for CJK, Arabic, Vietnamese, and European languages.',
      languagesNote: '14 languages incl. auto-detect',
      sizeBytes: LOCAL_MODEL_SIZE_BYTES['cohere-transcribe-2.0-nano'],
      recommended: recommended === 'cohere-transcribe-2.0-nano',
      downloaded: !!availability.cohereNanoDownloaded,
    },
    {
      key: 'parakeet-v2',
      engineName: 'Parakeet',
      title: LOCAL_MODEL_TITLES['parakeet-v2'],
      description: 'Fast English-only transcription on Apple Neural Engine.',
      languagesNote: 'English only',
      sizeBytes: LOCAL_MODEL_SIZE_BYTES['parakeet-v2'],
      recommended: recommended === 'parakeet-v2',
      downloaded: availability.parakeetV2Downloaded,
    },
    {
      key: 'parakeet-v3',
      engineName: 'Parakeet',
      title: LOCAL_MODEL_TITLES['parakeet-v3'],
      description: 'Fast transcription with automatic language detection.',
      languagesNote: '25 European languages',
      sizeBytes: LOCAL_MODEL_SIZE_BYTES['parakeet-v3'],
      recommended: recommended === 'parakeet-v3',
      downloaded: availability.parakeetV3Downloaded,
    },
    {
      key: 'whisper-base',
      engineName: 'Whisper',
      title: LOCAL_MODEL_TITLES['whisper-base'],
      description: 'Broad language coverage — the fallback for everything else.',
      languagesNote: '~99 languages incl. auto-detect',
      sizeBytes: LOCAL_MODEL_SIZE_BYTES['whisper-base'],
      recommended: recommended === 'whisper-base',
      downloaded: availability.whisperDownloaded,
    },
  ];

  const visible = entries.filter((entry) => {
    if (entry.engineName === 'OpenWhispr' || entry.engineName === 'Parakeet') {
      return availability.parakeetSupported;
    }
    if (entry.engineName === 'Cohere') {
      return !!availability.cohereSupported;
    }
    return true;
  });

  // Recommended first; otherwise keep the declaration order (stable sort).
  return visible.sort((a, b) => Number(b.recommended) - Number(a.recommended));
}
