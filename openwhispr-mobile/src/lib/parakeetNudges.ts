import {
  localModelCoversLanguages,
  preferredEngineForLanguages,
  type LocalEngineAvailability,
} from '@/services/transcription/localEngine';
import type { ProcessingMode, UserConfig } from '@/types';

export interface ParakeetNudge {
  // 'missing-model' is a coverage gap, not a speed upgrade: no downloaded model transcribes the
  // selected languages, so it can't be dismissed.
  kind: 'pick-language' | 'faster-model' | 'missing-model';
  /**
   * Base ISO code to personalize the copy with ("Dictating in English?…"). Present when the
   * device's detected languages (pick-language) or the user's selection (faster-model) map to a
   * Parakeet-eligible setup, or a single selected language has no model (missing-model);
   * absent → use generic copy.
   */
  suggestedLanguageCode?: string;
}

export interface ParakeetNudgeInput {
  activeMode: ProcessingMode;
  /** The user's selected languages (getPreferredTranscriptionLanguages()); [] = auto. */
  languages: readonly string[];
  /** Detected device/keyboard languages (detectPreferredLanguages()). */
  deviceLanguages: readonly string[];
  availability: LocalEngineAvailability;
  config: Pick<
    UserConfig,
    'parakeetAutoLanguageNudgeDismissedAt' | 'parakeetUpgradeNudgeDismissedAt'
  >;
}

function hasCoveringLocalModel(
  languages: readonly string[],
  availability: LocalEngineAvailability,
): boolean {
  if (availability.whisperDownloaded) return true;
  if (
    availability.parakeetSupported &&
    ((!!availability.ribbon1Downloaded &&
      localModelCoversLanguages('openwhispr-ribbon-1', languages)) ||
      (availability.parakeetV3Downloaded && localModelCoversLanguages('parakeet-v3', languages)) ||
      (availability.parakeetV2Downloaded && localModelCoversLanguages('parakeet-v2', languages)))
  ) {
    return true;
  }
  return (
    !!availability.cohereSupported &&
    !!availability.cohereNanoDownloaded &&
    localModelCoversLanguages('cohere-transcribe-2.0-nano', languages)
  );
}

function modelNudge(
  languages: readonly string[],
  covered: boolean,
  config: ParakeetNudgeInput['config'],
): ParakeetNudge | null {
  if (!covered) {
    return {
      kind: 'missing-model',
      ...(languages.length === 1 ? { suggestedLanguageCode: languages[0] } : {}),
    };
  }
  if (config.parakeetUpgradeNudgeDismissedAt) return null;
  return { kind: 'faster-model', suggestedLanguageCode: languages[0] };
}

/**
 * Which one-time Parakeet banner (if any) to show on Home. Pure decision logic — dismissal
 * writes and navigation live in the banner component. Never fires outside private mode; dismissal
 * silences optional speed upgrades when an installed model already covers the user's languages.
 * A language-coverage gap is its own nudge, which stays until a covering model is downloaded.
 */
export function getParakeetNudge(input: ParakeetNudgeInput): ParakeetNudge | null {
  const { activeMode, languages, deviceLanguages, availability, config } = input;
  if (
    activeMode !== 'private' ||
    (!availability.parakeetSupported && !availability.cohereSupported)
  ) {
    return null;
  }

  const preferred = preferredEngineForLanguages(languages);
  const covered = hasCoveringLocalModel(languages, availability);

  if (preferred.engine === 'parakeet' && availability.parakeetSupported) {
    // Any installed CoreML TDT model covering the languages satisfies the faster-model nudge.
    const downloaded =
      preferred.version === 'ribbon-1'
        ? !!availability.ribbon1Downloaded ||
          availability.parakeetV3Downloaded ||
          (availability.parakeetV2Downloaded && localModelCoversLanguages('parakeet-v2', languages))
        : preferred.version === 'v2'
          ? availability.parakeetV2Downloaded
          : availability.parakeetV3Downloaded;
    if (downloaded) return null;
    return modelNudge(languages, covered, config);
  }

  if (preferred.engine === 'cohere' && availability.cohereSupported) {
    if (availability.cohereNanoDownloaded) return null;
    return modelNudge(languages, covered, config);
  }

  // Selection routes to Whisper ('auto' or a set neither Ribbon/Parakeet nor Cohere covers).
  // Suggest picking a language when the device's own languages would qualify.
  if (config.parakeetAutoLanguageNudgeDismissedAt) {
    return null;
  }
  const devicePreferred = preferredEngineForLanguages(deviceLanguages);
  const qualifies =
    (devicePreferred.engine === 'parakeet' && availability.parakeetSupported) ||
    (devicePreferred.engine === 'cohere' && availability.cohereSupported);
  return {
    kind: 'pick-language',
    ...(qualifies ? { suggestedLanguageCode: deviceLanguages[0]?.split('-')[0] } : {}),
  };
}
