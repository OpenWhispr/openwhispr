import type { ParakeetVersion } from '../../../modules/parakeet-asr/src';
import type { TranscriptionResponse } from '../../types';
import { LOCAL_MODEL_TITLES, type LocalModelKey } from '../../lib/localModelCatalog';
import { getPreferredTranscriptionLanguages } from '../../lib/transcriptionLanguage';
import { LocalCohereService } from './LocalCohereService';
import { LocalParakeetService } from './LocalParakeetService';
import { LocalWhisperService } from './LocalWhisperService';
import {
  localModelKeyForParakeetVersion,
  preferredEngineForLanguages,
  selectLocalEngine,
  type LocalEngineAvailability,
  type LocalEngineChoice,
  type LocalEngineSelectionOptions,
} from './localEngine';

export interface LocalEngineDescriptor {
  engine: 'parakeet' | 'cohere' | 'whisper';
  version?: ParakeetVersion;
  label: string;
}

export interface LocalTranscribeOptions {
  /** Single-language hint for the Whisper/Cohere branch. */
  language?: string;
  wordTimestamps?: boolean;
  /** Whisper initial prompt (dictionary/snippet hints). Parakeet/Ribbon/Cohere drop this. */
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
  if (preferred.engine === 'cohere') {
    return { engine: 'cohere', label: LOCAL_MODEL_TITLES['cohere-transcribe-2.0-nano'] };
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
 * Parakeet (CoreML ANE), Cohere Transcribe 2 Nano (ONNX Runtime + CoreML EP), or Whisper based on
 * the user's selected languages and installed models. Routing policy lives in localEngine.ts.
 */
export class LocalTranscriptionService {
  static isAvailable(): boolean {
    return (
      LocalWhisperService.isAvailable() ||
      LocalParakeetService.isAvailable() ||
      LocalCohereService.isAvailable()
    );
  }

  static async getAvailability(): Promise<LocalEngineAvailability> {
    const parakeetSupported = LocalParakeetService.isAvailable();
    const cohereSupported = LocalCohereService.isAvailable();

    const [ribbon1Downloaded, parakeetV2Downloaded, parakeetV3Downloaded] = parakeetSupported
      ? await Promise.all([
          LocalParakeetService.isModelDownloaded('ribbon-1'),
          LocalParakeetService.isModelDownloaded('v2'),
          LocalParakeetService.isModelDownloaded('v3'),
        ])
      : [false, false, false];

    const cohereNanoDownloaded = cohereSupported
      ? await LocalCohereService.isModelDownloaded()
      : false;

    const whisperModels = LocalWhisperService.isAvailable()
      ? await LocalWhisperService.getAvailableModels()
      : [];

    return {
      parakeetSupported,
      ribbon1Downloaded,
      parakeetV2Downloaded,
      parakeetV3Downloaded,
      cohereSupported,
      cohereNanoDownloaded,
      whisperDownloaded: whisperModels.some((model) => model.name === 'base' && model.downloaded),
    };
  }

  private static async resolveEngine(
    model?: LocalModelKey,
    options?: LocalEngineSelectionOptions,
  ): Promise<{
    languages: string[];
    choice: LocalEngineChoice;
  }> {
    const languages = getPreferredTranscriptionLanguages();
    const availability = await this.getAvailability();
    return { languages, choice: selectLocalEngine(languages, availability, model, options) };
  }

  static async transcribe(
    audioUri: string,
    options: LocalTranscribeOptions = {},
  ): Promise<TranscriptionResponse> {
    const { languages, choice } = await this.resolveEngine(options.model, {
      requireWordTimestamps: Boolean(options.wordTimestamps),
    });

    if (choice.engine === 'parakeet') {
      // Release idle runtimes before loading weights to keep iOS memory headroom comfortable.
      await Promise.all([LocalWhisperService.cleanup(), LocalCohereService.cleanup()]);
      const response = await LocalParakeetService.transcribe(audioUri, {
        version: choice.version,
        language: languages.length === 1 ? languages[0] : undefined,
        wordTimestamps: options.wordTimestamps,
      });
      const endpoint =
        choice.version === 'ribbon-1' ? 'openwhispr-ribbon-1' : `parakeet-${choice.version}`;
      return { ...response, endpoint };
    }

    if (choice.engine === 'cohere') {
      await Promise.all([LocalWhisperService.cleanup(), LocalParakeetService.cleanup()]);
      const response = await LocalCohereService.transcribe(audioUri, {
        language: languages.length === 1 ? languages[0] : 'auto',
      });
      return { ...response, endpoint: 'cohere-transcribe-2.0-nano' };
    }

    if (choice.engine === 'whisper') {
      await Promise.all([LocalParakeetService.cleanup(), LocalCohereService.cleanup()]);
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

  static async prepareForLanguage(language?: string, model?: LocalModelKey): Promise<void> {
    const { choice } = await this.resolveEngine(model);
    if (choice.engine === 'parakeet') {
      await LocalParakeetService.prepare(choice.version);
      return;
    }
    if (choice.engine === 'cohere') {
      await LocalCohereService.prepare();
      return;
    }
    if (choice.engine === 'whisper') {
      await LocalWhisperService.prepareForLanguage(language);
    }
  }

  static async isReadyForLanguage(options?: LocalEngineSelectionOptions): Promise<boolean> {
    const { choice } = await this.resolveEngine(undefined, options);
    return choice.engine !== 'none';
  }

  static preferredEngineDescriptor(): LocalEngineDescriptor {
    const preferred = preferredEngineForLanguages(getPreferredTranscriptionLanguages());
    if (preferred.engine === 'parakeet' && !LocalParakeetService.isAvailable()) {
      return descriptorFor({ engine: 'whisper' });
    }
    if (preferred.engine === 'cohere' && !LocalCohereService.isAvailable()) {
      return descriptorFor({ engine: 'whisper' });
    }
    return descriptorFor(preferred);
  }

  static async cancelTranscription(): Promise<void> {
    await Promise.all([
      LocalWhisperService.cancelTranscription(),
      LocalParakeetService.cancelTranscription(),
      LocalCohereService.cancelTranscription(),
    ]);
  }
}
