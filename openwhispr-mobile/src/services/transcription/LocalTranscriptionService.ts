import type { ParakeetVersion } from '../../../modules/parakeet-asr/src';
import type { TranscriptionResponse } from '../../types';
import { LOCAL_MODEL_TITLES, type LocalModelKey } from '../../lib/localModelCatalog';
import { getPreferredTranscriptionLanguages } from '../../lib/transcriptionLanguage';
import { LocalGigaamService } from './LocalGigaamService';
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

type TranscriptionPurpose = 'dictation' | 'upload' | 'meeting';

export interface LocalTranscribeOptions {
  purpose?: TranscriptionPurpose;
  /** Single-language hint for the Whisper branch. */
  language?: string;
  wordTimestamps?: boolean;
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
  private static inference = Promise.resolve();

  // An in-flight CPU decode must finish and release its model before another engine loads.
  private static runExclusive<T>(action: () => Promise<T>): Promise<T> {
    if (!LocalGigaamService.isAvailable()) return action();
    const next = this.inference.then(action);
    this.inference = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  static isAvailable(): boolean {
    return (
      LocalWhisperService.isAvailable() ||
      LocalParakeetService.isAvailable() ||
      LocalGigaamService.isAvailable()
    );
  }

  static async getAvailability(
    purpose: TranscriptionPurpose = 'dictation',
  ): Promise<LocalEngineAvailability> {
    const parakeetSupported = LocalParakeetService.isAvailable();

    const [ribbon1Downloaded, parakeetV2Downloaded, parakeetV3Downloaded] = parakeetSupported
      ? await Promise.all([
          LocalParakeetService.isModelDownloaded('ribbon-1'),
          LocalParakeetService.isModelDownloaded('v2'),
          LocalParakeetService.isModelDownloaded('v3'),
        ])
      : [false, false, false];

    const whisperModels = LocalWhisperService.isAvailable()
      ? await LocalWhisperService.getAvailableModels()
      : [];

    const gigaamSupported = purpose === 'dictation' && LocalGigaamService.isAvailable();

    return {
      ...(gigaamSupported
        ? {
            gigaam: { downloaded: await LocalGigaamService.isModelDownloaded().catch(() => false) },
          }
        : {}),
      parakeetSupported,
      ribbon1Downloaded,
      parakeetV2Downloaded,
      parakeetV3Downloaded,
      // The fallback tier is specifically multilingual Whisper base. English-only or smaller
      // legacy artifacts must not make unsupported-language routes appear ready.
      whisperDownloaded: whisperModels.some((model) => model.name === 'base' && model.downloaded),
    };
  }

  private static async resolveEngine(
    model?: LocalModelKey,
    purpose?: TranscriptionPurpose,
  ): Promise<{
    languages: string[];
    choice: LocalEngineChoice;
  }> {
    const languages = getPreferredTranscriptionLanguages();
    const availability = await this.getAvailability(purpose);
    return { languages, choice: selectLocalEngine(languages, availability, model) };
  }

  static transcribe(
    audioUri: string,
    options: LocalTranscribeOptions = {},
  ): Promise<TranscriptionResponse> {
    return this.runExclusive(() => this.transcribeSelected(audioUri, options));
  }

  private static async transcribeSelected(
    audioUri: string,
    options: LocalTranscribeOptions,
  ): Promise<TranscriptionResponse> {
    const { languages, choice } = await this.resolveEngine(options.model, options.purpose);

    if (choice.engine === 'gigaam') {
      await Promise.all([LocalWhisperService.cleanup(), LocalParakeetService.cleanup()]);
      return LocalGigaamService.transcribe(audioUri);
    }

    if (choice.engine === 'parakeet') {
      // Don't keep both runtimes' weights resident (~600 MB + ~500 MB) — release the idle one.
      await LocalWhisperService.cleanup();
      const response = await LocalParakeetService.transcribe(audioUri, {
        version: choice.version,
        // Exactly one selected language → pass the decoder hint; several → auto language ID.
        language: languages.length === 1 ? languages[0] : undefined,
        wordTimestamps: options.wordTimestamps,
      });
      return { ...response, endpoint: localModelKeyForParakeetVersion(choice.version) };
    }

    if (choice.engine === 'whisper') {
      await LocalParakeetService.cleanup();
      const modelName = await LocalWhisperService.getRecommendedModelForLanguage(options.language);
      const response = await LocalWhisperService.transcribe(audioUri, {
        modelName,
        language: options.language,
        wordTimestamps: options.wordTimestamps,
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
  static prepareForLanguage(language?: string, model?: LocalModelKey): Promise<void> {
    return this.runExclusive(async () => {
      const { choice } = await this.resolveEngine(model);
      if (choice.engine === 'gigaam') {
        // GigaAM loads per take. Drop any warm model from the previous engine.
        await Promise.all([LocalWhisperService.cleanup(), LocalParakeetService.cleanup()]);
      } else if (choice.engine === 'parakeet') {
        await LocalParakeetService.prepare(choice.version);
      } else if (choice.engine === 'whisper') {
        await LocalWhisperService.prepareForLanguage(language);
      }
    });
  }

  /** True when a model that can run the current selection is installed. */
  static async isReadyForLanguage(purpose?: TranscriptionPurpose): Promise<boolean> {
    const { choice } = await this.resolveEngine(undefined, purpose);
    return choice.engine !== 'none';
  }

  /** The model to download before a meeting can be transcribed, or null when one is ready. */
  static async missingMeetingModel(): Promise<LocalModelKey | null> {
    const { choice } = await this.resolveEngine(undefined, 'meeting');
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
}
