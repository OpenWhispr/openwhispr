import { AppState } from 'react-native';
import { CohereASR } from '../../../modules/cohere-asr/src';
import type { TranscriptionResponse } from '../../types';
import {
  cancelCohereDownload,
  downloadCohereModel,
  stagedCohereBytes,
} from './cohereModelDownloader';
import { refreshKeyboardEngine } from './keyboardEngineRefresh';

const IDLE_UNLOAD_MS = 5 * 60 * 1000;

export interface CohereTranscribeServiceOptions {
  language?: string;
  transcriptMode?: 'clean' | 'verbatim';
}

export class LocalCohereService {
  private static prepared = false;
  private static activeTranscriptions = 0;
  private static operationChain: Promise<unknown> = Promise.resolve();
  private static idleTimer: ReturnType<typeof setTimeout> | null = null;
  private static memoryWarningSub: { remove: () => void } | null = null;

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
      await this.releaseEngine();
      await CohereASR.deleteModel();
    });
    refreshKeyboardEngine();
  }

  static async prepare(): Promise<void> {
    await this.runExclusive(async () => {
      await this.ensurePrepared();
      this.scheduleIdleUnload();
    });
  }

  private static async ensurePrepared(): Promise<void> {
    this.ensureMemoryWarningListener();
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

    this.activeTranscriptions += 1;
    try {
      return await this.runExclusive(async () => {
        this.clearIdleTimer();
        await this.ensurePrepared();

        const startTime = Date.now();
        try {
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
        } finally {
          if (this.prepared) {
            this.scheduleIdleUnload();
          }
        }
      });
    } finally {
      this.activeTranscriptions = Math.max(0, this.activeTranscriptions - 1);
    }
  }

  static async cancelTranscription(): Promise<void> {
    await this.runExclusive(() => this.releaseEngine());
  }

  static async cleanup(): Promise<void> {
    await this.runExclusive(() => this.releaseEngine());
  }

  private static ensureMemoryWarningListener(): void {
    if (this.memoryWarningSub) return;
    this.memoryWarningSub = AppState.addEventListener('memoryWarning', () => {
      if (this.prepared && this.activeTranscriptions === 0) {
        this.cleanup().catch(() => undefined);
      }
    });
  }

  private static clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private static scheduleIdleUnload(): void {
    this.clearIdleTimer();
    this.idleTimer = setTimeout(() => {
      if (this.activeTranscriptions === 0) {
        this.cleanup().catch(() => undefined);
      }
    }, IDLE_UNLOAD_MS);
  }

  private static async releaseEngine(): Promise<void> {
    this.clearIdleTimer();
    if (!this.prepared) return;
    await CohereASR.release();
    this.prepared = false;
  }
}
