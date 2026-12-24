import type { ParakeetVersion } from '../../../modules/parakeet-asr/src';
import type { TranscriptionResponse } from '../../types';
import { LOCAL_MODEL_TITLES, type LocalModelKey } from '../../lib/localModelCatalog';
import { getPreferredTranscriptionLanguages } from '../../lib/transcriptionLanguage';
import { LocalParakeetService } from './LocalParakeetService';
import { LocalWhisperService } from './LocalWhisperService';
import {
  localModelKeyForParakeetVersion,
  preferredEngineForLanguages,
  selectLocalEngine,
  type LocalEngineAvailability,
  type LocalEngineChoice,
} from './localEngine';

export interface LocalEngineDescriptor {
  engine: 'parakeet' | 'whisper';
  version?: ParakeetVersion;
  label: string;
}

export interface LocalTranscribeOptions {
  /** Single-language hint for the Whisper branch. */
  language?: string;
  /** Explicit style-rule language override: null = auto-detect, string = single base language. */
  languageOverride?: string | null;
  wordTimestamps?: boolean;
  /** Return utterance-level timed segments without forcing Whisper's maxLen=1 BPE token split. */
  segmentTimestamps?: boolean;
  /** Whisper initial prompt (dictionary/snippet hints). Parakeet/Ribbon drop this. */
  prompt?: string;
  /** The model picked for this workflow; unset or unusable means the automatic choice. */
  model?: LocalModelKey;
}

function descriptorFor(
  preferred: ReturnType<typeof preferredEngineForLanguages>,
): LocalEngineDescriptor {
  if (preferred.engine === 'parakeet') {
    const key = localModelKeyForParakeetVersion(preferred.version);
    return {
      engine: 'parakeet',
      version: preferred.version,
      label: LOCAL_MODEL_TITLES[key],
    };
  }
  return { engine: 'whisper', label: LOCAL_MODEL_TITLES['whisper-base'] };
}

function missingModelError(choice: Extract<LocalEngineChoice, { engine: 'none' }>): Error {
  const label = choice.preferred === 'whisper' ? 'Whisper' : LOCAL_MODEL_TITLES[choice.preferred];
  // Message must satisfy isLocalModelMissingError (TranscriptionService.ts) so the Home
  // screen's download-or-cloud-once prompt keeps working.
  return new Error(`Model "${label}" is not available. Please download it first from Settings.`);
}

/**
 * Single entry point for on-device transcription. Routes each request to OpenWhispr Ribbon 1 /
 * Parakeet (CoreML ANE) or Whisper based on the user's selected languages and installed models —
 * callers never pick an engine themselves.
 * Routing policy lives in localEngine.ts.
 */
export class LocalTranscriptionService {
  static isAvailable(): boolean {
    return LocalWhisperService.isAvailable() || LocalParakeetService.isAvailable();
  }

  static async getAvailability(): Promise<LocalEngineAvailability> {
    const parakeetSupported = LocalParakeetService.isAvailable();

    const [ribbon1Downloaded, parakeetV2Downloaded, parakeetV3Downloaded, parakeet110mDownloaded] =
      parakeetSupported
        ? await Promise.all([
            LocalParakeetService.isModelDownloaded('ribbon-1'),
            LocalParakeetService.isModelDownloaded('v2'),
            LocalParakeetService.isModelDownloaded('v3'),
            // A native build from before the 110M slot rejects the version; the other models
            // must stay usable there.
            LocalParakeetService.isModelDownloaded('110m').catch(() => false),
          ])
        : [false, false, false, false];

    const whisperModels = LocalWhisperService.isAvailable()
      ? await LocalWhisperService.getAvailableModels()
      : [];

    return {
      parakeetSupported,
      ribbon1Downloaded,
      parakeetV2Downloaded,
      parakeetV3Downloaded,
      parakeet110mDownloaded,
      // The fallback tier is specifically multilingual Whisper base. English-only or smaller
      // legacy artifacts must not make unsupported-language routes appear ready.
      whisperDownloaded: whisperModels.some((model) => model.name === 'base' && model.downloaded),
    };
  }

  private static async resolveEngine(
    model?: LocalModelKey,
    languageOverride?: string | null,
  ): Promise<{
    languages: string[];
    choice: LocalEngineChoice;
  }> {
    const languages =
      languageOverride === null
        ? []
        : languageOverride
          ? [languageOverride]
          : getPreferredTranscriptionLanguages();
    const availability = await this.getAvailability();
    return { languages, choice: selectLocalEngine(languages, availability, model) };
  }

  static async transcribe(
    audioUri: string,
    options: LocalTranscribeOptions = {},
  ): Promise<TranscriptionResponse> {
    const { languages, choice } = await this.resolveEngine(options.model, options.languageOverride);

    if (choice.engine === 'parakeet') {
      // Don't keep both runtimes' weights resident (~600 MB + ~500 MB) — release the idle one.
      await LocalWhisperService.cleanup().catch(() => undefined);
      const response = await LocalParakeetService.transcribe(audioUri, {
        version: choice.version,
        // Exactly one selected language → pass the decoder hint; several → auto language ID.
        language: languages.length === 1 ? languages[0] : undefined,
        wordTimestamps: options.wordTimestamps,
        ...(options.segmentTimestamps ? { segmentTimestamps: true } : {}),
      });
      return { ...response, endpoint: localModelKeyForParakeetVersion(choice.version) };
    }

    if (choice.engine === 'whisper') {
      await LocalParakeetService.cleanup().catch(() => undefined);
      const modelName = await LocalWhisperService.getRecommendedModelForLanguage(options.language);
      const response = await LocalWhisperService.transcribe(audioUri, {
        modelName,
        language: options.language,
        wordTimestamps: options.wordTimestamps,
        ...(options.segmentTimestamps ? { segmentTimestamps: true } : {}),
        prompt: options.prompt,
      });
      return { ...response, endpoint: `whisper-${modelName}` };
    }

    throw missingModelError(choice);
  }

  /**
   * Warm the engine the current language selection routes to (keyboard/Home pre-warm path).
   * Never downloads; a choice that isn't installed resolves to another installed model or a no-op.
   */
  static async prepareForLanguage(language?: string, model?: LocalModelKey): Promise<void> {
    const { choice } = await this.resolveEngine(model);
    if (choice.engine === 'parakeet') {
      await LocalWhisperService.cleanup().catch(() => undefined);
      await LocalParakeetService.prepare(choice.version);
      return;
    }
    if (choice.engine === 'whisper') {
      await LocalParakeetService.cleanup().catch(() => undefined);
      await LocalWhisperService.prepareForLanguage(language);
    }
  }

  /** True when a model that can run the current selection is installed. */
  static async isReadyForLanguage(model?: LocalModelKey): Promise<boolean> {
    const { choice } = await this.resolveEngine(model);
    return choice.engine !== 'none';
  }

  /** The model to download before a meeting can be transcribed, or null when one is ready. */
  static async missingMeetingModel(): Promise<LocalModelKey | null> {
    const { choice } = await this.resolveEngine();
    if (choice.engine !== 'none') return null;
    return choice.preferred === 'whisper' ? 'whisper-base' : choice.preferred;
  }

  /** Display descriptor for the engine the current selection *should* use (installed or not). */
  static preferredEngineDescriptor(): LocalEngineDescriptor {
    const preferred = preferredEngineForLanguages(getPreferredTranscriptionLanguages());
    if (preferred.engine === 'parakeet' && !LocalParakeetService.isAvailable()) {
      return descriptorFor({ engine: 'whisper' });
    }
    return descriptorFor(preferred);
  }

  static async cancelTranscription(): Promise<void> {
    await Promise.all([
      LocalWhisperService.cancelTranscription(),
      LocalParakeetService.cancelTranscription(),
    ]);
  }

  static setRecordingActive(active: boolean): void {
    LocalParakeetService.setRecordingActive(active);
    LocalWhisperService.setRecordingActive(active);
  }

  static async cleanup(): Promise<void> {
    await Promise.allSettled([LocalWhisperService.cleanup(), LocalParakeetService.cleanup()]);
  }
}
