import { requireNativeModule } from 'expo';
import { Platform } from 'react-native';

export interface CohereModelSpec {
  manifestUrl: string;
  manifestSha256: string;
  directory: string;
  stagingDirectory: string;
  requiredFiles: string[];
}

export interface CoherePrepareResult {
  loadMs: number;
  modelSizeBytes: number;
}

export interface CohereTranscribeOptions {
  /** ISO-639-1 language hint or 'auto'. */
  language?: string;
  /** 'clean' (default) or 'verbatim'. */
  transcriptMode?: 'clean' | 'verbatim';
}

export interface CohereTranscribeResult {
  text: string;
  audioSeconds: number;
  inferMs: number;
  rtfx: number;
}

interface NativeCohereASR {
  isModelDownloaded(): Promise<boolean>;
  modelSpec(): Promise<CohereModelSpec>;
  verifyFileSha256(
    fileUri: string,
    expectedSha256: string,
    expectedBytes: number | null,
  ): Promise<void>;
  unpackBsgzFile(
    srcUri: string,
    destUri: string,
    expectedPackedSha256: string,
    expectedRestoredSha256: string,
    expectedRestoredBytes: number,
    storageBlockBytes: number,
  ): Promise<void>;
  deleteModel(): Promise<void>;
  modelSizeBytes(): Promise<number>;
  prepare(): Promise<CoherePrepareResult>;
  transcribe(wavUri: string, options: CohereTranscribeOptions): Promise<CohereTranscribeResult>;
  release(): Promise<void>;
}

const NativeModule: NativeCohereASR | null = (() => {
  if (Platform.OS !== 'ios') return null;
  try {
    return requireNativeModule('CohereASR');
  } catch {
    return null;
  }
})();

function requireNative(): NativeCohereASR {
  if (!NativeModule) {
    throw new Error('CohereASR is only available on a native iOS 17+ build (not Expo Go).');
  }
  return NativeModule;
}

export const CohereASR = {
  isAvailable(): boolean {
    return NativeModule !== null;
  },

  async isModelDownloaded(): Promise<boolean> {
    return NativeModule ? NativeModule.isModelDownloaded() : false;
  },

  async modelSpec(): Promise<CohereModelSpec> {
    return requireNative().modelSpec();
  },

  async verifyFileSha256(
    fileUri: string,
    expectedSha256: string,
    expectedBytes?: number,
  ): Promise<void> {
    await requireNative().verifyFileSha256(fileUri, expectedSha256, expectedBytes ?? null);
  },

  async unpackBsgzFile(
    srcUri: string,
    destUri: string,
    expectedPackedSha256: string,
    expectedRestoredSha256: string,
    expectedRestoredBytes: number,
    storageBlockBytes: number,
  ): Promise<void> {
    await requireNative().unpackBsgzFile(
      srcUri,
      destUri,
      expectedPackedSha256,
      expectedRestoredSha256,
      expectedRestoredBytes,
      storageBlockBytes,
    );
  },

  async deleteModel(): Promise<void> {
    if (NativeModule) await NativeModule.deleteModel();
  },

  async modelSizeBytes(): Promise<number> {
    return NativeModule ? NativeModule.modelSizeBytes() : 0;
  },

  async prepare(): Promise<CoherePrepareResult> {
    return requireNative().prepare();
  },

  async transcribe(
    wavUri: string,
    options: CohereTranscribeOptions = {},
  ): Promise<CohereTranscribeResult> {
    return requireNative().transcribe(wavUri, options);
  },

  async release(): Promise<void> {
    if (NativeModule) await NativeModule.release();
  },
};
