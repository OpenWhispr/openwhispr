import { CohereASR } from '../../../modules/cohere-asr/src';
import type { TranscriptionResponse } from '../../types';
import {
  cancelCohereDownload,
  downloadCohereModel,
  stagedCohereBytes,
} from './cohereModelDownloader';
import { refreshKeyboardEngine } from './keyboardEngineRefresh';

export interface CohereTranscribeServiceOptions {
  language?: string;
  transcriptMode?: 'clean' | 'verbatim';
}

export class LocalCohereService {
  private static prepared = false;
  private static operationChain: Promise<unknown> = Promise.resolve();

  private static runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.operationChain.then(operation, operation);
    this.operationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  static isAvailable(): boolean {
    return CohereASR.isAvailable();
  }

  static async isModelDownloaded(): Promise<boolean> {
    return CohereASR.isModelDownloaded();
  }

  static async modelSizeBytes(): Promise<number> {
    return CohereASR.modelSizeBytes();
  }

  static async downloadModel(onProgress?: (progress: number) => void): Promise<void> {
    await downloadCohereModel({ onProgress });
    refreshKeyboardEngine();
  }

  static async cancelModelDownload(): Promise<void> {
    await cancelCohereDownload();
  }

  static async stagedDownloadBytes(): Promise<number> {
    return stagedCohereBytes();
  }

  static async deleteModel(): Promise<void> {
    await this.runExclusive(async () => {
      if (this.prepared) {
        await CohereASR.release();
        this.prepared = false;
      }
      await CohereASR.deleteModel();
    });
    refreshKeyboardEngine();
  }

  static async prepare(): Promise<void> {
    await this.runExclusive(() => this.ensurePrepared());
  }

  private static async ensurePrepared(): Promise<void> {
    if (this.prepared) return;
    await CohereASR.prepare();
    this.prepared = true;
  }

  static async transcribe(
    audioUri: string,
    options: CohereTranscribeServiceOptions = {},
  ): Promise<TranscriptionResponse> {
    if (!this.isAvailable()) {
      throw new Error(
        'Cohere Transcribe 2 Nano is not available. Build the app with `npx expo run:ios` to enable local transcription.',
      );
    }
    if (!(await CohereASR.isModelDownloaded())) {
      throw new Error(
        'Model "Cohere Transcribe 2 Nano" is not available. Please download it first from Settings.',
      );
    }

    return this.runExclusive(async () => {
      await this.ensurePrepared();

      const startTime = Date.now();
      const result = await CohereASR.transcribe(audioUri, {
        language: options.language,
        transcriptMode: options.transcriptMode ?? 'clean',
      });

      return {
        text: result.text.trim(),
        duration: result.audioSeconds,
        provider: 'local' as const,
        processingMs: Date.now() - startTime,
      };
    });
  }

  static async cancelTranscription(): Promise<void> {
    await this.runExclusive(() => this.releaseEngine());
  }

  static async cleanup(): Promise<void> {
    await this.runExclusive(() => this.releaseEngine());
  }

  private static async releaseEngine(): Promise<void> {
    if (!this.prepared) return;
    await CohereASR.release();
    this.prepared = false;
  }
}
