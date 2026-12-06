import * as FileSystem from 'expo-file-system/legacy';
import { GigaamASR } from '../../../modules/gigaam-asr/src';
import type { TranscriptionResponse } from '../../types';
import {
  cancelNativeModelDownload,
  downloadNativeModelFiles,
  stagedNativeModelBytes,
} from './parakeetModelDownloader';

const modelKey = 'gigaam-v4-ctc';
const repo = 'ai-babai/gigaam-v4-onnx';
const revision = 'b383b237364db47ff2e0682cde51be5396c97b7b';
const files = [
  {
    path: 'ctc-e2e/model.int8.onnx',
    size: 242080937,
    sha256: '0f61ec8ca69517cb68e24531c5000053b80ab84cf7071cc294571edfae493462',
  },
  {
    path: 'ctc-e2e/tokens.txt',
    size: 843,
    sha256: 'c6a37fab667d53c37e66835c90083808daa116c3993c5e93ce518b5a3896de6e',
  },
] as const;

async function modelDirectories() {
  if (!GigaamASR) throw new Error('GigaAM v4 CTC requires a native iOS build.');
  const root = await GigaamASR.modelRoot();
  return {
    installDirectory: `${root}${revision}`,
    stagingDirectory: `${root}${revision}.staging`,
  };
}

export class LocalGigaamService {
  private static operations = Promise.resolve();

  private static runExclusive<T>(action: () => Promise<T>): Promise<T> {
    const next = this.operations.then(action);
    this.operations = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  static isAvailable(): boolean {
    return GigaamASR !== null;
  }

  static async isModelDownloaded(): Promise<boolean> {
    if (!this.isAvailable()) return false;
    const { installDirectory } = await modelDirectories();
    const results = await Promise.all(
      files.map(async ({ path, size }) => {
        const info = await FileSystem.getInfoAsync(`${installDirectory}/${path}`);
        return info.exists && !info.isDirectory && info.size === size;
      }),
    );
    return results.every(Boolean);
  }

  static async downloadModel(onProgress?: (progress: number) => void): Promise<void> {
    const native = GigaamASR;
    if (!native) throw new Error('GigaAM v4 CTC requires a native iOS build.');
    await downloadNativeModelFiles(
      modelKey,
      async () => ({
        repo,
        revision,
        files,
        ...(await modelDirectories()),
        verify: async (directory) => {
          for (const { path, sha256 } of files) {
            if (!(await native.verifyFile(`${directory}/${path}`, sha256))) {
              throw new Error('GigaAM v4 CTC download failed its checksum. Please try again.');
            }
          }
        },
      }),
      { onProgress },
    );
  }

  static async cancelModelDownload(): Promise<void> {
    await cancelNativeModelDownload(
      modelKey,
      async () => (await modelDirectories()).stagingDirectory,
    );
  }

  static async stagedDownloadBytes(): Promise<number> {
    if (!this.isAvailable()) return 0;
    const { stagingDirectory } = await modelDirectories();
    return stagedNativeModelBytes(stagingDirectory);
  }

  static deleteModel(): Promise<void> {
    return this.runExclusive(async () => {
      const { installDirectory } = await modelDirectories();
      await this.cancelModelDownload();
      await FileSystem.deleteAsync(installDirectory, { idempotent: true });
    });
  }

  static transcribe(audioUri: string): Promise<TranscriptionResponse> {
    return this.runExclusive(() => this.transcribeRecording(audioUri));
  }

  private static async transcribeRecording(audioUri: string): Promise<TranscriptionResponse> {
    const native = GigaamASR;
    if (!native || !(await this.isModelDownloaded())) {
      throw new Error(
        'Model "GigaAM v4 CTC" is not available. Please download it first from Settings.',
      );
    }

    const { AudioTools } =
      require('../../../modules/audio-tools/src') as typeof import('../../../modules/audio-tools/src');
    const started = Date.now();
    const { installDirectory } = await modelDirectories();
    const wav = await AudioTools.transcodeToWav(audioUri);
    try {
      const text = await native.transcribe(wav.uri, `${installDirectory}/ctc-e2e`);
      return {
        text,
        duration: wav.durationMs / 1000,
        provider: 'local',
        processingMs: Date.now() - started,
        endpoint: modelKey,
      };
    } finally {
      await AudioTools.cleanup([wav.uri]).catch(() => undefined);
    }
  }
}
