const mockVerifyFileSha256 = jest.fn(async (..._args: unknown[]) => undefined);
const mockUnpackBsgzFile = jest.fn(async (..._args: unknown[]) => undefined);
const mockModelSpec = jest.fn(async () => ({
  manifestUrl:
    'https://huggingface.co/whisperian/cohere-transcribe-2.0-nano-onnx/resolve/abc/manifest.json',
  manifestSha256: 'manifest-sha',
  directory: '/shared/SpeechModels/cohere-transcribe-2.0-nano',
  stagingDirectory: '/shared/SpeechModels/cohere-transcribe-2.0-nano.downloading',
  requiredFiles: ['manifest.json', 'frontend.f32', 'encoder/model.onnx.data'],
}));

jest.mock('../../../../modules/cohere-asr/src', () => ({
  CohereASR: {
    isAvailable: () => true,
    modelSpec: () => mockModelSpec(),
    verifyFileSha256: (...args: unknown[]) => mockVerifyFileSha256(...args),
    unpackBsgzFile: (...args: unknown[]) => mockUnpackBsgzFile(...args),
  },
}));

const mockDownloadResumableFile = jest.fn(
  async ({ onBytes, expectedSize }: { onBytes: (n: number) => void; expectedSize?: number }) => {
    onBytes(expectedSize ?? 100);
  },
);

jest.mock('../resumableModelDownloader', () => ({
  ...jest.requireActual('../resumableModelDownloader'),
  downloadResumableFile: (...args: unknown[]) =>
    mockDownloadResumableFile(
      ...(args as [{ onBytes: (n: number) => void; expectedSize?: number }]),
    ),
}));

const mockFileInfo = jest.fn(async (..._args: unknown[]) => ({ exists: false, size: 0 }));
const mockWriteString = jest.fn(async (..._args: unknown[]) => undefined);
const mockDelete = jest.fn(async (..._args: unknown[]) => undefined);
const mockMakeDir = jest.fn(async (..._args: unknown[]) => undefined);
const mockMove = jest.fn(async (..._args: unknown[]) => undefined);

jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: (...args: unknown[]) => mockFileInfo(...args),
  readAsStringAsync: jest.fn(async () => ''),
  writeAsStringAsync: (...args: unknown[]) => mockWriteString(...args),
  deleteAsync: (...args: unknown[]) => mockDelete(...args),
  makeDirectoryAsync: (...args: unknown[]) => mockMakeDir(...args),
  moveAsync: (...args: unknown[]) => mockMove(...args),
}));

import { downloadCohereModel } from '../cohereModelDownloader';

describe('cohereModelDownloader', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('verifies manifest SHA-256, downloads raw and bsgz assets, unpacks bsgz, and installs atomically', async () => {
    const manifest = {
      schema_version: 1,
      storage_block_bytes: 1_048_576,
      files: [
        {
          path: 'frontend.f32',
          asset_path: 'frontend.f32',
          encoding: 'raw',
          bytes: 100,
          sha256: 'frontend-sha',
        },
        {
          path: 'encoder/model.onnx.data',
          asset_path: 'encoder/model.onnx.data.bsgz',
          encoding: 'byte-shuffle-gzip-v1',
          bytes: 1000,
          sha256: 'restored-sha',
          asset_bytes: 400,
          asset_sha256: 'packed-sha',
        },
      ],
    };

    const httpClient = jest.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(manifest),
    })) as unknown as typeof globalThis.fetch;

    const progressValues: number[] = [];
    await downloadCohereModel({
      httpClient,
      onProgress: (p) => progressValues.push(p),
    });

    expect(mockVerifyFileSha256).toHaveBeenCalledWith(
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/manifest.json',
      'manifest-sha',
    );
    expect(mockVerifyFileSha256).toHaveBeenCalledWith(
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/frontend.f32',
      'frontend-sha',
      100,
    );
    expect(mockUnpackBsgzFile).toHaveBeenCalledWith(
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/encoder/model.onnx.data.bsgz',
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/encoder/model.onnx.data',
      'packed-sha',
      'restored-sha',
      1000,
      1_048_576,
    );
    expect(mockMove).toHaveBeenCalledWith({
      from: 'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading',
      to: 'file:///shared/SpeechModels/cohere-transcribe-2.0-nano',
    });
    expect(progressValues[progressValues.length - 1]).toBe(1);
  });
});
