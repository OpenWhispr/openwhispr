import { requireOptionalNativeModule } from 'expo-modules-core';

interface GigaamNativeModule {
  modelRoot(): Promise<string>;
  verifyFile(uri: string, expectedSha256: string): Promise<boolean>;
  transcribe(wavUri: string, modelDirectoryUri: string): Promise<string>;
}

export const GigaamASR = requireOptionalNativeModule<GigaamNativeModule>('GigaamASR');
