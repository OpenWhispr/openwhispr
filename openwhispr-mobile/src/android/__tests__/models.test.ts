jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///documents/',
  getInfoAsync: jest.fn(),
  getFreeDiskStorageAsync: jest.fn(async () => 4_000_000_000),
  makeDirectoryAsync: jest.fn(async () => undefined),
  createDownloadResumable: jest.fn(),
  moveAsync: jest.fn(async () => undefined),
  deleteAsync: jest.fn(async () => undefined),
}));
jest.mock('expo-keep-awake', () => ({
  activateKeepAwakeAsync: jest.fn(async () => undefined),
  deactivateKeepAwake: jest.fn(async () => undefined),
}));
jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: {
    sha256: jest.fn(),
    extractTarBz2: jest.fn(async () => undefined),
    cancelExtractTarBz2: jest.fn(),
    getTotalMemoryBytes: jest.fn((): number => 0),
    releaseParakeet: jest.fn(async () => undefined),
    releaseMoonshine: jest.fn(async () => undefined),
  },
}));
const mockReleaseLocalText = jest.fn(async () => undefined);
jest.mock('../LocalTextModel', () => ({
  LocalTextModel: { release: () => mockReleaseLocalText() },
}));
const mockConfigState: {
  config: {
    androidTextModel?: string;
    androidSpeechModel?: string;
    androidCleanupModel?: string;
  } | null;
  updateConfig: jest.Mock;
} = { config: {}, updateConfig: jest.fn(async () => undefined) };
jest.mock('@/android/store/useConfigStore', () => ({
  useConfigStore: { getState: () => mockConfigState },
}));
import { AppState, Platform, type AppStateStatus } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { AndroidDictation } from '../../../modules/android-dictation/src';
import {
  ANDROID_MODELS,
  androidModelDownload,
  cancelAndroidDownload,
  DEFAULT_CLEANUP_MODEL,
  defaultCleanupModel,
  DEFAULT_TEXT_MODEL,
  downloadAndroidModel,
  EIGHT_GB_THRESHOLD_BYTES,
  modelBytes,
  modelPath,
  modelReady,
  modelSupported,
  recommendedCleanupModel,
  removeAndroidModel,
  TWELVE_GB_THRESHOLD_BYTES,
  useModelDownloads,
} from '../models';
import i18n from '../strings';
import { keepDownloadedSpeechModel, keepDownloadedTextModel } from '../settings/androidModels';
import { catalogRowsForKind, MODEL_ROWS } from '../settings/modelCatalog';
import { DEFAULT_SPEECH_MODEL, meetingSpeechModels } from '../speechSelection';

const id = 'qwen-small';
const model = ANDROID_MODELS[id];
let modified = 0;
beforeEach(async () => {
  jest.clearAllMocks();
  jest.mocked(FileSystem.getFreeDiskStorageAsync).mockReset().mockResolvedValue(4_000_000_000);
  jest.mocked(FileSystem.createDownloadResumable).mockReset();
  jest.mocked(FileSystem.deleteAsync).mockReset().mockResolvedValue(undefined);
  jest.mocked(FileSystem.moveAsync).mockReset().mockResolvedValue(undefined);
  await i18n.changeLanguage('en');
  modified++;
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => ({
    exists: true,
    isDirectory: false,
    size: model.bytes,
    modificationTime: modified,
    uri,
  }));
  jest.mocked(AndroidDictation!.sha256).mockResolvedValue(model.sha256);
  jest.mocked(FileSystem.createDownloadResumable).mockReturnValue({
    downloadAsync: jest.fn(async () => ({ status: 200 })),
  } as never);
});

it('rejects same-sized corrupt weights during readiness', async () => {
  jest.mocked(AndroidDictation!.sha256).mockResolvedValue('corrupt');
  await expect(modelReady(id)).resolves.toBe(false);
});
it('reuses a checksum only while file metadata is unchanged', async () => {
  await expect(modelReady(id)).resolves.toBe(true);
  await expect(modelReady(id)).resolves.toBe(true);
  expect(AndroidDictation!.sha256).toHaveBeenCalledTimes(1);
  modified++;
  jest.mocked(AndroidDictation!.sha256).mockResolvedValue('corrupt');
  await expect(modelReady(id)).resolves.toBe(false);
});
it('repairs same-sized corrupt files and verifies their replacement', async () => {
  jest
    .mocked(AndroidDictation!.sha256)
    .mockResolvedValueOnce('corrupt')
    .mockResolvedValue(model.sha256);
  await downloadAndroidModel(id);
  expect(FileSystem.createDownloadResumable).toHaveBeenCalledTimes(1);
  expect(FileSystem.moveAsync).toHaveBeenCalledWith({
    from: `${modelPath(id)}.part`,
    to: modelPath(id),
  });
});
it('never installs a downloaded file with the wrong checksum', async () => {
  jest.mocked(AndroidDictation!.sha256).mockResolvedValue('corrupt');
  await expect(downloadAndroidModel(id)).rejects.toThrow();
  expect(FileSystem.moveAsync).not.toHaveBeenCalled();
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(`${modelPath(id)}.part`, {
    idempotent: true,
  });
});
it('does not require free space to reuse already verified weights', async () => {
  jest.mocked(FileSystem.getFreeDiskStorageAsync).mockResolvedValueOnce(0);
  await downloadAndroidModel(id);
  expect(FileSystem.createDownloadResumable).not.toHaveBeenCalled();
});

it.each([
  {
    title: 'reclaims an interrupted download so a low-space retry can finish',
    budget: 1_100_000_000,
    ready: true,
  },
  {
    title: 'still refuses a download when reclaiming its partial file is insufficient',
    budget: 700_000_000,
    ready: false,
  },
])('$title', async ({ budget, ready }) => {
  const destination = modelPath(id);
  const partial = `${destination}.part`;
  const otherPartial = `${modelPath('parakeet-v3')}/encoder.int8.onnx.part`;
  const preservedModel = ANDROID_MODELS['qwen-balanced'];
  const preservedPath = modelPath('qwen-balanced');
  const files = new Map([
    [partial, { size: 400_000_000, sha256: 'incomplete' }],
    [otherPartial, { size: 200_000_000, sha256: 'other-incomplete' }],
    [preservedPath, { size: preservedModel.bytes, sha256: preservedModel.sha256 }],
  ]);
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
    const file = files.get(uri);
    return file
      ? { exists: true, isDirectory: false, size: file.size, modificationTime: modified, uri }
      : { exists: false, isDirectory: false, uri };
  });
  jest
    .mocked(FileSystem.getFreeDiskStorageAsync)
    .mockImplementation(
      async () =>
        budget +
        preservedModel.bytes -
        [...files.values()].reduce((total, file) => total + file.size, 0),
    );
  jest.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
    files.delete(uri);
  });
  jest.mocked(FileSystem.moveAsync).mockImplementation(async ({ from, to }) => {
    const file = files.get(from);
    if (!file) throw new Error('Cannot move a missing file');
    files.set(to, file);
    files.delete(from);
  });
  jest.mocked(AndroidDictation!.sha256).mockImplementation(async (uri) => {
    const file = files.get(uri);
    if (!file) throw new Error('Cannot hash a missing file');
    return file.sha256;
  });
  jest.mocked(FileSystem.createDownloadResumable).mockImplementation(
    (_url, uri) =>
      ({
        downloadAsync: jest.fn(async () => {
          files.set(uri, { size: model.bytes, sha256: model.sha256 });
          return { status: 200 };
        }),
      }) as never,
  );

  const downloading = downloadAndroidModel(id);
  if (ready) await expect(downloading).resolves.toBeUndefined();
  else {
    await expect(downloading).rejects.toThrow(i18n.t('downloadStorage'));
    expect(FileSystem.createDownloadResumable).not.toHaveBeenCalled();
  }
  await expect(modelReady(id)).resolves.toBe(ready);
  expect(files.has(partial)).toBe(false);
  expect(files.get(otherPartial)).toEqual({ size: 200_000_000, sha256: 'other-incomplete' });
  expect(files.get(preservedPath)).toEqual({
    size: preservedModel.bytes,
    sha256: preservedModel.sha256,
  });
  expect(useModelDownloads.getState().progress[id]).toBeUndefined();
});

it('requires the current balanced artifact rather than accepting cached Qwen2.5 weights', async () => {
  jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => ({
    exists: true,
    isDirectory: false,
    size: 1117320736,
    modificationTime: modified,
    uri,
  }));
  jest
    .mocked(AndroidDictation!.sha256)
    .mockResolvedValue('6a1a2eb6d15622bf3c96857206351ba97e1af16c30d7a74ee38970e434e9407e');
  await expect(modelReady('qwen-balanced')).resolves.toBe(false);
});

it('pins Qwen3.5 2B to an exact Unsloth commit, size and checksum', () => {
  expect(ANDROID_MODELS['qwen35-2b']).toMatchObject({
    kind: 'text',
    bytes: 1280835840,
    sha256: 'aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223',
    url: 'https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf',
  });
  expect(modelPath('qwen35-2b')).toMatch(/android-models\/qwen35-2b\.gguf$/);
});

it.each([
  'Software caused connection abort',
  'Connection reset',
  'Unable to resolve host "model.example.invalid": No address associated with hostname',
  'Failed to connect to model.example.invalid/192.0.2.1:443',
  'Network is unreachable',
  'Read timed out',
])('explains an interrupted download and permits retry after %s', async (message) => {
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
    exists: false,
    isDirectory: false,
    uri: modelPath(id),
  });
  jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
    downloadAsync: jest.fn().mockRejectedValue(new Error(message)),
  } as never);

  await expect(downloadAndroidModel(id)).rejects.toThrow(
    'The model download was interrupted. Check your connection and try again.',
  );
  expect(useModelDownloads.getState().progress[id]).toBeUndefined();
  expect(FileSystem.moveAsync).not.toHaveBeenCalled();
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(`${modelPath(id)}.part`, {
    idempotent: true,
  });

  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
    exists: false,
    isDirectory: false,
    uri: modelPath(id),
  });
  await expect(downloadAndroidModel(id)).resolves.toBeUndefined();
  expect(FileSystem.moveAsync).toHaveBeenCalledWith({
    from: `${modelPath(id)}.part`,
    to: modelPath(id),
  });
});

describe('a connection lost while the app is off screen', () => {
  const screen = AppState as { currentState: AppStateStatus };
  const listeners = new Set<(state: AppStateStatus) => void>();
  const show = (state: AppStateStatus) => {
    screen.currentState = state;
    [...listeners].forEach((listener) => listener(state));
  };
  const missing = { exists: false, isDirectory: false, uri: modelPath(id) } as const;
  const info = (size: number) =>
    ({ exists: true, isDirectory: false, size, modificationTime: modified, uri: '' }) as const;
  const original = screen.currentState;
  const subscribe = AppState.addEventListener;
  beforeEach(() => {
    screen.currentState = 'active';
    AppState.addEventListener = ((_type: string, listener: (state: AppStateStatus) => void) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    }) as never;
    jest
      .mocked(FileSystem.getInfoAsync)
      .mockResolvedValueOnce(missing)
      .mockResolvedValueOnce(info(1000));
    jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
      downloadAsync: jest.fn(async () => {
        show('background');
        throw new Error('Software caused connection abort');
      }),
    } as never);
  });
  afterEach(() => {
    screen.currentState = original;
    AppState.addEventListener = subscribe;
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  it('continues from the bytes on disk once the app is back', async () => {
    const resumeAsync = jest.fn(async () => ({ status: 206 }));
    jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({ resumeAsync } as never);
    const download = downloadAndroidModel(id);
    await flush();
    expect(FileSystem.createDownloadResumable).toHaveBeenCalledTimes(1);
    expect(deactivateKeepAwake).not.toHaveBeenCalled();
    show('active');
    await download;
    expect(jest.mocked(FileSystem.createDownloadResumable).mock.calls[1][4]).toBe('1000');
    expect(resumeAsync).toHaveBeenCalledTimes(1);
    expect(FileSystem.moveAsync).toHaveBeenCalledTimes(1);
    expect(listeners.size).toBe(0);
    expect(activateKeepAwakeAsync).toHaveBeenCalledWith(id);
    expect(deactivateKeepAwake).toHaveBeenCalledWith(id);
  });

  it('never installs a file when the server ignores the range', async () => {
    jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
      resumeAsync: jest.fn(async () => ({ status: 200 })),
    } as never);
    const outcome = downloadAndroidModel(id).catch((error: unknown) => error);
    await flush();
    show('active');
    expect(await outcome).toBeInstanceOf(Error);
    expect(FileSystem.moveAsync).not.toHaveBeenCalled();
  });
});

it('localizes an interrupted model download in Arabic', async () => {
  await i18n.changeLanguage('ar');
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
    exists: false,
    isDirectory: false,
    uri: modelPath(id),
  });
  jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
    downloadAsync: jest.fn().mockRejectedValue(new Error('Software caused connection abort')),
  } as never);
  await expect(downloadAndroidModel(id)).rejects.toThrow(
    'انقطع تنزيل النموذج. تحقق من اتصالك بالإنترنت وحاول مرة أخرى.',
  );
});

it.each(['file-info', 'checksum', 'storage', 'directory'] as const)(
  'starts no transfer when cancelled during the %s preparation step',
  async (stage) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const preparationStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const waitForCancellation = async () => {
      entered();
      await held;
    };
    const missing = { exists: false, isDirectory: false, uri: modelPath(id) } as const;
    if (stage === 'file-info') {
      jest.mocked(FileSystem.getInfoAsync).mockImplementationOnce(async () => {
        await waitForCancellation();
        return missing;
      });
    } else if (stage === 'checksum') {
      jest.mocked(AndroidDictation!.sha256).mockImplementationOnce(async () => {
        await waitForCancellation();
        return 'corrupt';
      });
    } else {
      jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce(missing);
      if (stage === 'storage') {
        jest.mocked(FileSystem.getFreeDiskStorageAsync).mockImplementationOnce(async () => {
          await waitForCancellation();
          return 4_000_000_000;
        });
      } else {
        jest.mocked(FileSystem.makeDirectoryAsync).mockImplementationOnce(waitForCancellation);
      }
    }

    const outcome = downloadAndroidModel(id).catch((error: unknown) => error);
    await preparationStarted;
    await cancelAndroidDownload(id);
    release();

    expect(await outcome).toEqual(expect.objectContaining({ message: 'Download cancelled.' }));
    expect(FileSystem.createDownloadResumable).not.toHaveBeenCalled();
    expect(FileSystem.moveAsync).not.toHaveBeenCalled();
    expect(useModelDownloads.getState().progress[id]).toBeUndefined();

    jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce(missing);
    await expect(downloadAndroidModel(id)).resolves.toBeUndefined();
    expect(FileSystem.createDownloadResumable).toHaveBeenCalledTimes(1);
    expect(FileSystem.moveAsync).toHaveBeenCalledWith({
      from: `${modelPath(id)}.part`,
      to: modelPath(id),
    });
  },
);

it.each(['Software caused connection abort', 'write failed: ENOSPC (No space left on device)'])(
  'keeps explicit cancellation separate from %s',
  async (message) => {
    let rejectTransfer!: (error: Error) => void;
    const transfer = new Promise<never>((_, reject) => {
      rejectTransfer = reject;
    });
    let started!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
      exists: false,
      isDirectory: false,
      uri: modelPath(id),
    });
    jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
      downloadAsync: jest.fn(() => {
        started();
        return transfer;
      }),
      pauseAsync: jest.fn(async () => undefined),
    } as never);

    const downloading = downloadAndroidModel(id);
    const outcome = downloading.catch((error: Error) => error);
    await downloadStarted;
    await cancelAndroidDownload(id);
    rejectTransfer(new Error(message));
    expect(await outcome).toEqual(expect.objectContaining({ message: 'Download cancelled.' }));
    expect(useModelDownloads.getState().progress[id]).toBeUndefined();
    expect(FileSystem.moveAsync).not.toHaveBeenCalled();
  },
);

it.each([
  [
    'en',
    'write failed: ENOSPC (No space left on device)',
    'Free some storage before downloading this model.',
  ],
  [
    'ar',
    'write failed: ENOSPC (No space left on device)',
    'أفرغ بعض مساحة التخزين قبل تنزيل هذا النموذج.',
  ],
  ['en', 'No space left on device', 'Free some storage before downloading this model.'],
])(
  'explains exhausted storage in %s and permits a clean retry',
  async (language, message, expected) => {
    await i18n.changeLanguage(language);
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
      exists: false,
      isDirectory: false,
      uri: modelPath(id),
    });
    jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
      downloadAsync: jest.fn().mockRejectedValue(new Error(message)),
    } as never);
    await expect(downloadAndroidModel(id)).rejects.toThrow(expected);
    expect(useModelDownloads.getState().progress[id]).toBeUndefined();
    expect(FileSystem.moveAsync).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(`${modelPath(id)}.part`, {
      idempotent: true,
    });
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
      exists: false,
      isDirectory: false,
      uri: modelPath(id),
    });
    await expect(downloadAndroidModel(id)).resolves.toBeUndefined();
    await expect(modelReady(id)).resolves.toBe(true);
  },
);

it('preserves an unrelated filesystem error rather than claiming storage is exhausted', async () => {
  const error = new Error('Permission denied');
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
    exists: false,
    isDirectory: false,
    uri: modelPath(id),
  });
  jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
    downloadAsync: jest.fn().mockRejectedValue(error),
  } as never);
  await expect(downloadAndroidModel(id)).rejects.toBe(error);
});

describe('new text model default', () => {
  beforeEach(() => {
    mockConfigState.config = {};
    mockConfigState.updateConfig.mockClear();
  });
  it('is the smallest model, Qwen 0.5B', () => {
    expect(DEFAULT_TEXT_MODEL).toBe('qwen-small');
    expect(ANDROID_MODELS[DEFAULT_TEXT_MODEL].title).toBe('Qwen 0.5B');
  });
  it('keeps Qwen3 1.7B for someone who downloaded it without picking it', async () => {
    await keepDownloadedTextModel();
    expect(FileSystem.getInfoAsync).toHaveBeenCalledWith(modelPath('qwen-balanced'));
    expect(mockConfigState.updateConfig).toHaveBeenCalledWith(
      { androidTextModel: 'qwen-balanced' },
      'migration',
    );
  });
  it('leaves a new user without Qwen3 1.7B on the new default', async () => {
    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => ({
      exists: false,
      isDirectory: false,
      uri,
    }));
    await keepDownloadedTextModel();
    expect(mockConfigState.updateConfig).not.toHaveBeenCalled();
  });
  it('never overrides a model someone picked', async () => {
    mockConfigState.config = { androidTextModel: 'qwen-small' };
    await keepDownloadedTextModel();
    expect(FileSystem.getInfoAsync).not.toHaveBeenCalled();
    expect(mockConfigState.updateConfig).not.toHaveBeenCalled();
  });
});

it('shares the download running so a second caller can wait for it, and a busy call keeps it', async () => {
  jest.mocked(FileSystem.getInfoAsync).mockResolvedValueOnce({
    exists: false,
    isDirectory: false,
    uri: modelPath(id),
  });
  let finish!: () => void;
  jest.mocked(FileSystem.createDownloadResumable).mockReturnValueOnce({
    downloadAsync: jest.fn(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ status: 200 });
        }),
    ),
  } as never);
  const first = downloadAndroidModel(id);
  expect(androidModelDownload(id)).toBe(first);
  await expect(downloadAndroidModel(id)).rejects.toThrow(i18n.t('downloadBusy'));
  expect(androidModelDownload(id)).toBe(first);
  await new Promise((resolve) => setTimeout(resolve, 0));
  finish();
  await first;
  expect(androidModelDownload(id)).toBeUndefined();
});

describe('Ribbon 1 (openwhispr-ribbon-1) archive download & migration', () => {
  const ribbon = ANDROID_MODELS['openwhispr-ribbon-1'];
  const dir = modelPath('openwhispr-ribbon-1');
  const archivePart = `${dir}.tar.bz2.part`;
  const originalFetch = global.fetch;

  beforeEach(() => {
    mockConfigState.config = {};
    mockConfigState.updateConfig.mockClear();
    global.fetch = jest.fn(async () => ({ ok: true }) as Response);
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('sets Ribbon 1 as default dictation speech model while keeping Parakeet v3 alone for meetings', () => {
    expect(DEFAULT_SPEECH_MODEL).toBe('openwhispr-ribbon-1');
    expect(meetingSpeechModels()).toEqual(['parakeet-v3']);
    expect(modelBytes('openwhispr-ribbon-1')).toBe(508_532_411);
    expect(ribbon).toMatchObject({
      title: 'Ribbon 1',
      kind: 'speech',
      archive: {
        url: 'https://huggingface.co/OpenWhispr/ribbon-1/resolve/ba14e13d579ab6c5966abcd178a82bf4487cad90/onnx/sherpa-onnx-ribbon-1-int8.tar.bz2',
        bytes: 508_532_411,
        sha256: '903f8f3e2c96fb60d6916c4d4c85bbc1ec3d9eef9d887f6fb766761bd3b58695',
        manifestUrl:
          'https://huggingface.co/OpenWhispr/ribbon-1/resolve/a3feadd1ca72ec8b2224ee3968f44c861aaef714/config.json',
      },
      files: [
        {
          name: 'encoder.int8.onnx',
          bytes: 653_577_505,
          sha256: '887279c181d26e29273a113e36b32219299b3c3a1ec22bfcb3c184689562b8ff',
        },
        {
          name: 'decoder.int8.onnx',
          bytes: 11_921_134,
          sha256: '73b7d3408a3b8f45e133e2599e115f4b79d4595a9bef35528e421831ffe698aa',
        },
        {
          name: 'joiner.int8.onnx',
          bytes: 6_393_839,
          sha256: '8771ec3acc704e98d563b67ac6a8c2808d431d62cd41fa41fb2c6de8636f161e',
        },
        {
          name: 'tokens.txt',
          bytes: 93_982,
          sha256: '3fba64a109a97f2bbf093c69c7e8f2ba3ab768f37ce34bfadc53f6190ddcbf25',
        },
      ],
    });
    expect('meetings' in ribbon).toBe(false);
  });

  it('downloads .tar.bz2, verifies archive SHA-256, extracts, verifies extracted files, cleans up archive, and pings manifestUrl', async () => {
    const disk = new Map<string, { size: number; sha256: string }>();
    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
      const entry = disk.get(uri);
      return entry
        ? { exists: true, isDirectory: false, size: entry.size, modificationTime: modified, uri }
        : { exists: false, isDirectory: false, uri };
    });
    jest.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
      disk.delete(uri);
    });
    jest.mocked(AndroidDictation!.sha256).mockImplementation(async (uri) => {
      const entry = disk.get(uri);
      if (!entry) throw new Error(`Missing file: ${uri}`);
      return entry.sha256;
    });
    jest.mocked(FileSystem.createDownloadResumable).mockImplementation(
      (url, uri) =>
        ({
          downloadAsync: jest.fn(async () => {
            expect(url).toBe(ribbon.archive.url);
            expect(uri).toBe(archivePart);
            disk.set(uri, { size: ribbon.archive.bytes, sha256: ribbon.archive.sha256 });
            return { status: 200 };
          }),
        }) as never,
    );
    jest
      .mocked(AndroidDictation!.extractTarBz2)
      .mockImplementationOnce(async (fromPath, destDir) => {
        expect(fromPath).toBe(archivePart);
        expect(destDir).toBe(dir);
        for (const file of ribbon.files) {
          disk.set(`${destDir}/${file.name}`, { size: file.bytes, sha256: file.sha256 });
        }
      });

    await downloadAndroidModel('openwhispr-ribbon-1');

    expect(AndroidDictation!.extractTarBz2).toHaveBeenCalledTimes(1);
    expect(disk.has(archivePart)).toBe(false);
    await expect(modelReady('openwhispr-ribbon-1')).resolves.toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      ribbon.archive.manifestUrl,
      expect.objectContaining({
        method: 'GET',
        credentials: 'omit',
        signal: expect.any(AbortSignal),
      }),
    );

    // Re-running when already verified on disk does not re-download or re-ping manifestUrl.
    jest.mocked(global.fetch).mockClear();
    jest.mocked(FileSystem.createDownloadResumable).mockClear();
    await downloadAndroidModel('openwhispr-ribbon-1');
    expect(FileSystem.createDownloadResumable).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('requires free space for both archive and unpacked files (* 1.15) before downloading Ribbon 1', async () => {
    jest.mocked(FileSystem.getInfoAsync).mockResolvedValue({
      exists: false,
      isDirectory: false,
      uri: dir,
    });
    // 800 MB covers the 509 MB archive alone, but not archive + 672 MB unpacked * 1.15 (~1.36 GB).
    jest.mocked(FileSystem.getFreeDiskStorageAsync).mockResolvedValueOnce(800_000_000);
    await expect(downloadAndroidModel('openwhispr-ribbon-1')).rejects.toThrow(
      i18n.t('downloadStorage'),
    );
    expect(FileSystem.createDownloadResumable).not.toHaveBeenCalled();
    expect(AndroidDictation!.extractTarBz2).not.toHaveBeenCalled();
  });

  it('rejects a corrupt Ribbon 1 archive checksum without extracting and deletes .part in finally', async () => {
    const disk = new Map<string, { size: number; sha256: string }>();
    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
      const entry = disk.get(uri);
      return entry
        ? { exists: true, isDirectory: false, size: entry.size, modificationTime: modified, uri }
        : { exists: false, isDirectory: false, uri };
    });
    jest.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
      disk.delete(uri);
    });
    jest.mocked(FileSystem.createDownloadResumable).mockImplementation(
      (_url, uri) =>
        ({
          downloadAsync: jest.fn(async () => {
            disk.set(uri, { size: ribbon.archive.bytes, sha256: 'bad-archive-sha' });
            return { status: 200 };
          }),
        }) as never,
    );
    jest.mocked(AndroidDictation!.sha256).mockResolvedValueOnce('bad-archive-sha');

    await expect(downloadAndroidModel('openwhispr-ribbon-1')).rejects.toThrow(
      i18n.t('downloadVerification'),
    );
    expect(AndroidDictation!.extractTarBz2).not.toHaveBeenCalled();
    expect(disk.has(archivePart)).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('cooperatively cancels an in-flight .tar.bz2 extraction when cancelAndroidDownload is called', async () => {
    const disk = new Map<string, { size: number; sha256: string }>();
    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
      const entry = disk.get(uri);
      return entry
        ? { exists: true, isDirectory: false, size: entry.size, modificationTime: modified, uri }
        : { exists: false, isDirectory: false, uri };
    });
    jest.mocked(FileSystem.deleteAsync).mockImplementation(async (uri) => {
      disk.delete(uri);
    });
    jest.mocked(AndroidDictation!.sha256).mockResolvedValueOnce(ribbon.archive.sha256);
    jest.mocked(FileSystem.createDownloadResumable).mockImplementationOnce(
      (_url, uri) =>
        ({
          downloadAsync: jest.fn(async () => {
            disk.set(uri, { size: ribbon.archive.bytes, sha256: ribbon.archive.sha256 });
            return { status: 200 };
          }),
          pauseAsync: jest.fn(async () => undefined),
        }) as never,
    );

    let extractStarted!: () => void;
    const extracting = new Promise<void>((resolve) => {
      extractStarted = resolve;
    });
    let rejectExtract!: (error: Error) => void;
    jest.mocked(AndroidDictation!.extractTarBz2).mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectExtract = reject;
          extractStarted();
        }),
    );
    jest.mocked(AndroidDictation!.cancelExtractTarBz2!).mockImplementationOnce(() => {
      rejectExtract(new Error('ERR_EXTRACT: Download cancelled.'));
    });

    const outcome = downloadAndroidModel('openwhispr-ribbon-1').catch((error: Error) => error);
    await extracting;
    expect(useModelDownloads.getState().progress['openwhispr-ribbon-1']).toBe(0.98);

    await cancelAndroidDownload('openwhispr-ribbon-1');
    expect(AndroidDictation!.cancelExtractTarBz2).toHaveBeenCalledWith(dir);

    expect(await outcome).toEqual(expect.objectContaining({ message: 'Download cancelled.' }));
    expect(disk.has(archivePart)).toBe(false);
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(dir, { idempotent: true });
    expect(useModelDownloads.getState().progress['openwhispr-ribbon-1']).toBeUndefined();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('keeps Parakeet v3 for existing users who downloaded it without picking a speech model, unless Ribbon 1 is also present', async () => {
    const parakeetDir = modelPath('parakeet-v3');
    const parakeetSizes = new Map(
      ANDROID_MODELS['parakeet-v3'].files.map((file) => [
        `${parakeetDir}/${file.name}`,
        file.bytes,
      ]),
    );
    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
      const size = parakeetSizes.get(uri);
      return size !== undefined
        ? { exists: true, isDirectory: false, size, modificationTime: modified, uri }
        : { exists: false, isDirectory: false, uri };
    });

    await keepDownloadedSpeechModel();
    expect(mockConfigState.updateConfig).toHaveBeenCalledWith(
      { androidSpeechModel: 'parakeet-v3' },
      'migration',
    );

    // If Ribbon 1 is also on disk, do not pin back to Parakeet v3.
    mockConfigState.updateConfig.mockClear();
    const ribbonSizes = new Map(ribbon.files.map((file) => [`${dir}/${file.name}`, file.bytes]));
    jest.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => {
      const size = parakeetSizes.get(uri) ?? ribbonSizes.get(uri);
      return size !== undefined
        ? { exists: true, isDirectory: false, size, modificationTime: modified, uri }
        : { exists: false, isDirectory: false, uri };
    });
    await keepDownloadedSpeechModel();
    expect(mockConfigState.updateConfig).not.toHaveBeenCalled();

    // If user already picked a speech model, never override it.
    mockConfigState.config = { androidSpeechModel: 'moonshine-small' };
    await keepDownloadedSpeechModel();
    expect(mockConfigState.updateConfig).not.toHaveBeenCalled();
  });
});

describe('OpenWhispr Text Edit (0.8B / 2B / 4B) specs, RAM defaults, and catalog visibility', () => {
  beforeEach(() => {
    mockConfigState.config = {};
    jest.mocked(AndroidDictation!.getTotalMemoryBytes!).mockReturnValue(0);
    mockReleaseLocalText.mockClear();
  });

  it('pins all 3 OpenWhispr Text Edit cleanup GGUF models to exact revisions, sizes, and SHA-256s', () => {
    expect(ANDROID_MODELS['openwhispr-text-edit-0.8b-v1-q8_0']).toEqual({
      title: 'OpenWhispr Text Edit 0.8B',
      kind: 'cleanup',
      bytes: 811_843_616,
      sha256: '679ae96080489d6f97fd50222d59f9b25a7401973325ae383e700e127ecf989b',
      url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-0.8b-GGUF/resolve/10d3c105d746f24f3ea7e18b151fef77ef62a39b/openwhispr-text-edit-0.8b-v1-Q8_0.gguf',
    });
    expect(ANDROID_MODELS['openwhispr-text-edit-2b-v1-q4_k_m']).toEqual({
      title: 'OpenWhispr Text Edit 2B',
      kind: 'cleanup',
      bytes: 1_274_396_960,
      sha256: '2e5df29a27a68d005b2fc32cc65c879f36b0f3cedf1d38f2e82bc838b6723f98',
      url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-2b-GGUF/resolve/c4bd05d030210d4da0389a15e17e991e0d932c1b/openwhispr-text-edit-2b-v1-Q4_K_M.gguf',
    });
    expect(ANDROID_MODELS['openwhispr-text-edit-4b-v1-q4_k_m']).toEqual({
      title: 'OpenWhispr Text Edit 4B',
      kind: 'cleanup',
      bytes: 2_708_804_800,
      sha256: 'a277a013b8861eca54726d38bb5bfa81e1f6aebeb8318e0e73cec3e9a66bdc86',
      url: 'https://huggingface.co/OpenWhispr/openwhispr-text-edit-4b-GGUF/resolve/eb4ff9bb5187ff4f2b29f2fd26b8d2096a773d80/openwhispr-text-edit-4b-v1-Q4_K_M.gguf',
    });
    expect(modelPath('openwhispr-text-edit-0.8b-v1-q8_0')).toMatch(
      /android-models\/openwhispr-text-edit-0\.8b-v1-q8_0\.gguf$/,
    );
  });

  it('defaults cleanup to 0.8B on all phones, badges 2B at 8 GB+ RAM, gates 4B to 12 GB+ RAM, and lists Qwen models underneath Text Edit in cleanup only', () => {
    const sixGb = 5.6 * 1024 ** 3;
    const eightGb = 7.5 * 1024 ** 3;
    const twelveGb = 11.2 * 1024 ** 3;

    expect(DEFAULT_CLEANUP_MODEL).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(EIGHT_GB_THRESHOLD_BYTES).toBeCloseTo(7.2 * 1024 ** 3, 0);
    expect(TWELVE_GB_THRESHOLD_BYTES).toBeCloseTo(10.8 * 1024 ** 3, 0);

    // Default cleanup model is ALWAYS 0.8B regardless of RAM so onboarding & first-run download stay fast.
    expect(defaultCleanupModel(null)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(defaultCleanupModel(sixGb)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(defaultCleanupModel(eightGb)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(defaultCleanupModel(twelveGb)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');

    // Recommended badge shifts from 0.8B (< 8 GB) to 2B (>= 8 GB).
    expect(recommendedCleanupModel(null)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModel(sixGb)).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModel(eightGb)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(recommendedCleanupModel(twelveGb)).toBe('openwhispr-text-edit-2b-v1-q4_k_m');

    // Every physical model appears once in MODEL_ROWS (no duplicate Qwen rows).
    const allRowIds = MODEL_ROWS.map((row) => row.id);
    expect(new Set(allRowIds).size).toBe(allRowIds.length);

    // Assistant & Note formatting (`kind: 'text'`) NEVER includes OpenWhispr Text Edit.
    expect(catalogRowsForKind('text').map((row) => [row.id, Boolean(row.recommended)])).toEqual([
      ['qwen35-2b', true],
      ['qwen-balanced', false],
      ['qwen-small', false],
    ]);

    jest.mocked(AndroidDictation!.getTotalMemoryBytes!).mockReturnValue(sixGb);
    expect(defaultCleanupModel()).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModel()).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(modelSupported('openwhispr-text-edit-0.8b-v1-q8_0')).toBe(true);
    expect(modelSupported('openwhispr-text-edit-2b-v1-q4_k_m')).toBe(true);
    expect(modelSupported('openwhispr-text-edit-4b-v1-q4_k_m')).toBe(false);
    expect(catalogRowsForKind('cleanup').map((row) => [row.id, Boolean(row.recommended)])).toEqual([
      ['openwhispr-text-edit-0.8b-v1-q8_0', true],
      ['openwhispr-text-edit-2b-v1-q4_k_m', false],
      ['qwen35-2b', false],
      ['qwen-balanced', false],
      ['qwen-small', false],
    ]);

    jest.mocked(AndroidDictation!.getTotalMemoryBytes!).mockReturnValue(eightGb);
    expect(defaultCleanupModel()).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(recommendedCleanupModel()).toBe('openwhispr-text-edit-2b-v1-q4_k_m');
    expect(modelSupported('openwhispr-text-edit-4b-v1-q4_k_m')).toBe(false);
    expect(catalogRowsForKind('cleanup').map((row) => [row.id, Boolean(row.recommended)])).toEqual([
      ['openwhispr-text-edit-0.8b-v1-q8_0', false],
      ['openwhispr-text-edit-2b-v1-q4_k_m', true],
      ['qwen35-2b', false],
      ['qwen-balanced', false],
      ['qwen-small', false],
    ]);

    // Restored backup with 4B selected NEVER bypasses the 12 GB RAM gate on < 12 GB phones.
    mockConfigState.config = { androidCleanupModel: 'openwhispr-text-edit-4b-v1-q4_k_m' };
    expect(modelSupported('openwhispr-text-edit-4b-v1-q4_k_m')).toBe(false);
    expect(modelSupported('openwhispr-text-edit-4b-v1-q4_k_m', sixGb)).toBe(false);
    mockConfigState.config = {};

    jest.mocked(AndroidDictation!.getTotalMemoryBytes!).mockReturnValue(twelveGb);
    expect(defaultCleanupModel()).toBe('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(modelSupported('openwhispr-text-edit-4b-v1-q4_k_m')).toBe(true);
    expect(catalogRowsForKind('cleanup').map((row) => [row.id, Boolean(row.recommended)])).toEqual([
      ['openwhispr-text-edit-0.8b-v1-q8_0', false],
      ['openwhispr-text-edit-2b-v1-q4_k_m', true],
      ['openwhispr-text-edit-4b-v1-q4_k_m', false],
      ['qwen35-2b', false],
      ['qwen-balanced', false],
      ['qwen-small', false],
    ]);

    const originalVersion = Platform.Version;
    Object.defineProperty(Platform, 'Version', { configurable: true, value: 34 });
    try {
      // Speech catalog puts Ribbon 1 first with Recommended, and Parakeet v3 second without Recommended.
      expect(catalogRowsForKind('speech').map((row) => [row.id, Boolean(row.recommended)])).toEqual(
        [
          ['openwhispr-ribbon-1', true],
          ['parakeet-v3', false],
          ['moonshine-small', false],
          ['moonshine-tiny', false],
        ],
      );
    } finally {
      Object.defineProperty(Platform, 'Version', { configurable: true, value: originalVersion });
    }
  });

  it('releases LocalTextModel when removing a cleanup model and releases Parakeet transducer when removing Ribbon 1', async () => {
    await removeAndroidModel('openwhispr-text-edit-0.8b-v1-q8_0');
    expect(mockReleaseLocalText).toHaveBeenCalledTimes(1);
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(
      modelPath('openwhispr-text-edit-0.8b-v1-q8_0'),
      { idempotent: true },
    );

    await removeAndroidModel('openwhispr-ribbon-1');
    expect(AndroidDictation!.releaseParakeet).toHaveBeenCalledTimes(1);
    expect(AndroidDictation!.releaseMoonshine).not.toHaveBeenCalled();
    expect(FileSystem.deleteAsync).toHaveBeenCalledWith(modelPath('openwhispr-ribbon-1'), {
      idempotent: true,
    });
  });
});
