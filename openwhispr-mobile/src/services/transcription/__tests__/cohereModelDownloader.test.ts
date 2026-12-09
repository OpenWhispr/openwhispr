const MANIFEST_SHA = 'a'.repeat(64);
const FRONTEND_SHA = 'b'.repeat(64);
const RESTORED_SHA = 'c'.repeat(64);
const PACKED_SHA = 'd'.repeat(64);

const mockVerifyFileSha256 = jest.fn(async (..._args: unknown[]) => undefined);
const mockUnpackBsgzFile = jest.fn(async (..._args: unknown[]) => undefined);
const mockModelSpec = jest.fn(async () => ({
  manifestUrl:
    'https://huggingface.co/whisperian/cohere-transcribe-2.0-nano-onnx/resolve/abc/manifest.json',
  manifestSha256: MANIFEST_SHA,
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

import {
  cancelCohereDownload,
  downloadCohereModel,
  parseCohereManifest,
} from '../cohereModelDownloader';

function validManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    architecture: 'encoder-cached-decoder',
    storage_block_bytes: 1_048_576,
    eos_token_id: 3,
    max_length: 512,
    prompts: {
      auto: {
        clean: [13764, 7, 4, 5, 222, 21],
      },
    },
    files: {
      'frontend.f32': {
        asset: 'frontend.f32',
        encoding: 'raw',
        bytes: 100,
        sha256: FRONTEND_SHA,
        asset_bytes: 100,
        asset_sha256: FRONTEND_SHA,
      },
      'encoder/model.onnx.data': {
        asset: 'encoder/model.onnx.data.bsgz',
        encoding: 'byte-shuffle-gzip-v1',
        bytes: 1000,
        sha256: RESTORED_SHA,
        asset_bytes: 400,
        asset_sha256: PACKED_SHA,
      },
    },
    ...overrides,
  };
}

function makeHttpClient(body: string, status = 200): typeof globalThis.fetch {
  return jest.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    text: async () => body,
  })) as unknown as typeof globalThis.fetch;
}

describe('cohereModelDownloader', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockVerifyFileSha256.mockResolvedValue(undefined);
    mockUnpackBsgzFile.mockResolvedValue(undefined);
    mockFileInfo.mockResolvedValue({ exists: false, size: 0 });
  });

  it('verifies manifest SHA-256, downloads raw and bsgz assets, unpacks bsgz, scales progress, and installs atomically', async () => {
    const httpClient = makeHttpClient(JSON.stringify(validManifest()));

    const progressValues: number[] = [];
    let progressWhenUnpackStarts = -1;
    mockUnpackBsgzFile.mockImplementation(async () => {
      progressWhenUnpackStarts = progressValues[progressValues.length - 1] ?? -1;
    });

    await downloadCohereModel({
      httpClient,
      onProgress: (p) => progressValues.push(p),
    });

    expect(mockVerifyFileSha256).toHaveBeenCalledWith(
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/manifest.json',
      MANIFEST_SHA,
    );
    expect(mockVerifyFileSha256).toHaveBeenCalledWith(
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/frontend.f32',
      FRONTEND_SHA,
      100,
    );
    expect(mockUnpackBsgzFile).toHaveBeenCalledWith(
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/encoder/model.onnx.data.bsgz',
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/encoder/model.onnx.data',
      PACKED_SHA,
      RESTORED_SHA,
      1000,
      1_048_576,
    );
    expect(mockDelete).toHaveBeenCalledWith(
      'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/encoder/model.onnx.data.bsgz',
      { idempotent: true },
    );
    expect(mockMove).toHaveBeenCalledWith({
      from: 'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading',
      to: 'file:///shared/SpeechModels/cohere-transcribe-2.0-nano',
    });

    // Progress must stay strictly below 1 while the final .bsgz unpack is running, be monotonic, and end at 1.
    expect(progressWhenUnpackStarts).toBeGreaterThanOrEqual(0.95);
    expect(progressWhenUnpackStarts).toBeLessThan(1);
    expect(progressValues).toEqual([...progressValues].sort((a, b) => a - b));
    expect(progressValues[progressValues.length - 1]).toBe(1);
  });

  const PACKED_ARCHIVE =
    'file:///shared/SpeechModels/cohere-transcribe-2.0-nano.downloading/encoder/model.onnx.data.bsgz';

  it('deletes a corrupt staged .bsgz archive so a retry downloads it again', async () => {
    const httpClient = makeHttpClient(JSON.stringify(validManifest()));
    mockUnpackBsgzFile.mockRejectedValueOnce(
      Object.assign(new Error('Packed archive SHA-256 mismatch'), { code: 'UNPACK_CORRUPT' }),
    );

    await expect(downloadCohereModel({ httpClient })).rejects.toThrow(/SHA-256 mismatch/);

    expect(mockDelete).toHaveBeenCalledWith(PACKED_ARCHIVE, { idempotent: true });
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('keeps an intact .bsgz archive when unpacking fails for another reason', async () => {
    const httpClient = makeHttpClient(JSON.stringify(validManifest()));
    mockUnpackBsgzFile.mockRejectedValueOnce(
      Object.assign(new Error('No space left on device'), { code: 'UNPACK_ERROR' }),
    );

    await expect(downloadCohereModel({ httpClient })).rejects.toThrow(/No space left/);

    expect(mockDelete).not.toHaveBeenCalledWith(PACKED_ARCHIVE, { idempotent: true });
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('leaves the archive path alone when the run was cancelled during the unpack', async () => {
    const httpClient = makeHttpClient(JSON.stringify(validManifest()));
    mockUnpackBsgzFile.mockImplementationOnce(async () => {
      await cancelCohereDownload();
      return undefined;
    });

    await expect(downloadCohereModel({ httpClient })).rejects.toThrow(/cancelled/);

    expect(mockDelete).not.toHaveBeenCalledWith(PACKED_ARCHIVE, { idempotent: true });
    expect(mockMove).not.toHaveBeenCalled();
  });

  it('treats an HTML 200 manifest response as rate limiting before SHA-256 verification', async () => {
    const httpClient = makeHttpClient('  <!DOCTYPE html><html><body>Rate limited</body></html>');

    await expect(downloadCohereModel({ httpClient })).rejects.toThrow(/rate-limiting/);
    expect(mockVerifyFileSha256).not.toHaveBeenCalled();
    expect(mockWriteString).not.toHaveBeenCalled();
  });

  it('rejects invalid manifest schemas, missing required files, and missing asset hashes', () => {
    const required = ['manifest.json', 'frontend.f32', 'encoder/model.onnx.data'];

    // Array files (wrong schema)
    expect(() =>
      parseCohereManifest(JSON.stringify(validManifest({ files: [] })), required),
    ).toThrow(/Incomplete Cohere ONNX bundle manifest/);

    // Unsupported schema version / architecture / block size
    expect(() =>
      parseCohereManifest(JSON.stringify(validManifest({ schema_version: 2 })), required),
    ).toThrow(/Unsupported Cohere ONNX bundle manifest/);
    expect(() =>
      parseCohereManifest(JSON.stringify(validManifest({ architecture: 'other' })), required),
    ).toThrow(/Unsupported Cohere ONNX bundle manifest/);
    expect(() =>
      parseCohereManifest(JSON.stringify(validManifest({ storage_block_bytes: 4096 })), required),
    ).toThrow(/Unsupported Cohere ONNX bundle manifest/);

    // Missing required file
    const missingRequired = validManifest();
    delete (missingRequired.files as Record<string, unknown>)['encoder/model.onnx.data'];
    expect(() => parseCohereManifest(JSON.stringify(missingRequired), required)).toThrow(
      /Incomplete Cohere ONNX bundle manifest/,
    );

    // Missing asset_sha256 (must not silently fall back to sha256)
    const missingAssetSha = validManifest();
    delete (missingAssetSha.files as Record<string, Record<string, unknown>>)[
      'encoder/model.onnx.data'
    ].asset_sha256;
    expect(() => parseCohereManifest(JSON.stringify(missingAssetSha), required)).toThrow(
      /Invalid Cohere ONNX bundle manifest entry/,
    );
  });

  it('rejects path traversal in manifest file names and asset paths', () => {
    const required = ['manifest.json', 'frontend.f32', 'encoder/model.onnx.data'];

    const traversalKey = validManifest({
      files: {
        '../evil.f32': {
          asset: 'frontend.f32',
          encoding: 'raw',
          bytes: 100,
          sha256: FRONTEND_SHA,
          asset_bytes: 100,
          asset_sha256: FRONTEND_SHA,
        },
      },
    });
    expect(() => parseCohereManifest(JSON.stringify(traversalKey), required)).toThrow(
      /Invalid Cohere ONNX bundle manifest entry/,
    );

    for (const unsafeAsset of ['../escape.bsgz', '/etc/passwd', 'encoder\\model.bsgz']) {
      const traversalAsset = validManifest();
      (traversalAsset.files as Record<string, Record<string, unknown>>)[
        'encoder/model.onnx.data'
      ].asset = unsafeAsset;
      expect(() => parseCohereManifest(JSON.stringify(traversalAsset), required)).toThrow(
        /Invalid Cohere ONNX bundle manifest entry/,
      );
    }
  });
});
