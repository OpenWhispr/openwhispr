import { Platform } from 'react-native';
import type { ParakeetVersion } from '@/android/shared/modules/parakeet-asr/index';
import type { TranscriptionResponse } from '@/android/types';
import type { LocalModelKey } from '@/android/shared/lib/localModelCatalog';
import { getPreferredTranscriptionLanguages } from '@/android/shared/lib/transcriptionLanguage';
import { LocalParakeetService } from '@/android/shared/services/transcription/LocalParakeetService';
import { LocalWhisperService } from '@/android/shared/services/transcription/LocalWhisperService';
import {
  selectLocalEngine,
  preferredEngineForLanguages,
  type LocalEngineAvailability,
  type LocalEngineChoice,
} from '@/android/shared/services/transcription/localEngine';
import { dlog, startTimer } from '@/android/lib/debugLog';
import { failureFields } from '@/android/dictation/dictationLog';

export interface LocalEngineDescriptor {
  engine: 'parakeet' | 'whisper' | 'moonshine' | 'tinyasr';
  version?: ParakeetVersion;
  label: string;
}

export interface LocalTranscribeOptions {
  /** Single-language hint for the Whisper branch (today's behavior, passed through verbatim). */
  language?: string;
  wordTimestamps?: boolean;
  /** Android local work observes cancellation while queued and during native ASR. */
  signal?: AbortSignal;
  /** Whisper initial prompt (dictionary/snippet hints). Parakeet has no prompt input — dropped there. */
  prompt?: string;
  /** The model picked for this workflow; unset or unusable means the automatic choice. */
  model?: LocalModelKey;
}

function descriptorFor(
  preferred: ReturnType<typeof preferredEngineForLanguages>,
): LocalEngineDescriptor {
  if (preferred.engine === 'parakeet') {
    return {
      engine: 'parakeet',
      version: preferred.version,
      label: preferred.version === 'v2' ? 'Parakeet v2' : 'Parakeet v3',
    };
  }
  return { engine: 'whisper', label: 'Whisper base' };
}

function missingModelError(choice: Extract<LocalEngineChoice, { engine: 'none' }>): Error {
  const label =
    choice.preferred === 'whisper'
      ? 'Whisper'
      : choice.preferred === 'parakeet-v2'
        ? 'Parakeet v2'
        : 'Parakeet v3';
  // Message must satisfy isLocalModelMissingError (TranscriptionService.ts) so the Home
  // screen's download-or-cloud-once prompt keeps working.
  return new Error(`Model "${label}" is not available. Please download it first from Settings.`);
}

/**
 * Single entry point for on-device transcription. Routes each request to Parakeet (v2/v3) or
 * Whisper based on the user's selected languages and which models are installed — callers never
 * pick an engine themselves. Routing policy lives in localEngine.ts.
 */
export class LocalTranscriptionService {
  static isAvailable(): boolean {
    if (Platform.OS === 'android') return true;
    return LocalWhisperService.isAvailable() || LocalParakeetService.isAvailable();
  }

  static async getAvailability(): Promise<LocalEngineAvailability> {
    if (Platform.OS === 'android') {
      const { modelReady } = await import('@/android/models');
      return {
        parakeetSupported: true,
        parakeetV2Downloaded: false,
        parakeetV3Downloaded:
          (await modelReady('openwhispr-ribbon-1')) || (await modelReady('parakeet-v3')),
        whisperDownloaded: false,
      };
    }
    const parakeetSupported = LocalParakeetService.isAvailable();
    const [parakeetV2Downloaded, parakeetV3Downloaded] = parakeetSupported
      ? await Promise.all([
          LocalParakeetService.isModelDownloaded('v2'),
          LocalParakeetService.isModelDownloaded('v3'),
        ])
      : [false, false];

    const whisperModels = LocalWhisperService.isAvailable()
      ? await LocalWhisperService.getAvailableModels()
      : [];

    return {
      parakeetSupported,
      parakeetV2Downloaded,
      parakeetV3Downloaded,
      // The fallback tier is specifically multilingual Whisper base. English-only or smaller
      // legacy artifacts must not make unsupported-language routes appear ready.
      whisperDownloaded: whisperModels.some((model) => model.name === 'base' && model.downloaded),
    };
  }

  private static async resolveEngine(model?: LocalModelKey): Promise<{
    languages: string[];
    choice: LocalEngineChoice;
  }> {
    const languages = getPreferredTranscriptionLanguages();
    const availability = await this.getAvailability();
    return { languages, choice: selectLocalEngine(languages, availability, model) };
  }

  static async transcribe(
    audioUri: string,
    options: LocalTranscribeOptions = {},
  ): Promise<TranscriptionResponse> {
    if (Platform.OS === 'android') {
      const { LocalSpeechModel } = await import('@/android/LocalSpeechModel');
      const elapsed = startTimer();
      const fields = { lang: options.language ?? 'auto' };
      try {
        const response = await LocalSpeechModel.transcribe(audioUri, options);
        dlog.info('dict', 'local.transcribed', {
          model: options.model,
          lang: fields.lang,
          kind: response.endpoint,
          ms: elapsed(),
          chars: response.text?.length ?? 0,
        });
        return response;
      } catch (error) {
        dlog.error('dict', 'local.failed', {
          model: options.model,
          lang: fields.lang,
          ms: elapsed(),
          ...failureFields(error),
        });
        throw error;
      }
    }
    const { languages, choice } = await this.resolveEngine(options.model);

    if (choice.engine === 'parakeet') {
      // Don't keep both runtimes' weights resident (~600 MB + ~500 MB) — release the idle one.
      await LocalWhisperService.cleanup();
      const response = await LocalParakeetService.transcribe(audioUri, {
        version: choice.version,
        // Exactly one selected language → pass the decoder hint; multi-in-v3 → auto language ID.
        language: languages.length === 1 ? languages[0] : undefined,
        wordTimestamps: options.wordTimestamps,
      });
      return { ...response, endpoint: `parakeet-${choice.version}` };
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
   * Never downloads; a Parakeet choice that isn't installed resolves to Whisper or a no-op.
   */
  static async prepareForLanguage(language?: string, model?: LocalModelKey): Promise<void> {
    // Android loads speech on demand and releases it before text generation to bound RAM.
    if (Platform.OS === 'android') return;
    const { choice } = await this.resolveEngine(model);
    if (choice.engine === 'parakeet') {
      await LocalParakeetService.prepare(choice.version);
      return;
    }
    if (choice.engine === 'whisper') {
      await LocalWhisperService.prepareForLanguage(language);
    }
  }

  /** True when the engine the current selection routes to has its model installed. */
  static async isReadyForLanguage(): Promise<boolean> {
    if (Platform.OS === 'android') {
      const { modelReady } = await import('@/android/models');
      const { selectedSpeechModel } = await import('@/android/speechSelection');
      const { speechModelSupportsLanguages } = await import('@/android/speechCapabilities');
      const model = selectedSpeechModel();
      return (
        speechModelSupportsLanguages(model, getPreferredTranscriptionLanguages()) &&
        modelReady(model)
      );
    }
    const { choice } = await this.resolveEngine();
    return choice.engine !== 'none';
  }

  /** Display descriptor for the engine the current selection *should* use (installed or not). */
  static preferredEngineDescriptor(): LocalEngineDescriptor {
    if (Platform.OS === 'android') {
      const { selectedSpeechModel } =
        require('@/android/speechSelection') as typeof import('@/android/speechSelection');
      const { speechEngine } =
        require('@/android/speechCapabilities') as typeof import('@/android/speechCapabilities');
      const model = selectedSpeechModel();
      const engine = speechEngine(model);
      if (engine === 'tinyasr') return { engine, label: 'TinyASR' };
      if (engine === 'moonshine')
        return {
          engine,
          label:
            model === 'moonshine-tiny' ? 'Moonshine Tiny Streaming' : 'Moonshine Small Streaming',
        };
      return {
        engine: 'parakeet',
        version: 'v3',
        label: model === 'openwhispr-ribbon-1' ? 'Ribbon 1' : 'Parakeet v3',
      };
    }
    return descriptorFor(preferredEngineForLanguages(getPreferredTranscriptionLanguages()));
  }

  static async cancelTranscription(): Promise<void> {
    if (Platform.OS === 'android') {
      const { LocalSpeechModel } = await import('@/android/LocalSpeechModel');
      LocalSpeechModel.cancel();
      dlog.info('dict', 'local.cancel');
      return;
    }
    await Promise.all([
      LocalWhisperService.cancelTranscription(),
      LocalParakeetService.cancelTranscription(),
    ]);
  }
}
