jest.mock('../LocalWhisperService', () => ({
  LocalWhisperService: {
    isAvailable: jest.fn(() => true),
    getAvailableModels: jest.fn(async () => [{ name: 'base', size: 1, downloaded: true }]),
    getRecommendedModelForLanguage: jest.fn(async () => 'base'),
    transcribe: jest.fn(async () => ({ text: 'whisper text', duration: 1, provider: 'local' })),
    prepareForLanguage: jest.fn(async () => undefined),
    setRecordingActive: jest.fn(),
    cancelTranscription: jest.fn(async () => undefined),
    cleanup: jest.fn(async () => undefined),
  },
}));
jest.mock('../LocalParakeetService', () => ({
  LocalParakeetService: {
    isAvailable: jest.fn(() => true),
    isModelDownloaded: jest.fn(async () => true),
    transcribe: jest.fn(async () => ({ text: 'parakeet text', duration: 2, provider: 'local' })),
    prepare: jest.fn(async () => undefined),
    setRecordingActive: jest.fn(),
    cancelTranscription: jest.fn(async () => undefined),
    cleanup: jest.fn(async () => undefined),
  },
}));
jest.mock('../../../lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: jest.fn(() => []),
  getPreferredTranscriptionLanguage: jest.fn(() => undefined),
}));

import { LocalWhisperService } from '../LocalWhisperService';
import { LocalParakeetService } from '../LocalParakeetService';
import { getPreferredTranscriptionLanguages } from '../../../lib/transcriptionLanguage';
import { LocalTranscriptionService } from '../LocalTranscriptionService';

const mockWhisper = LocalWhisperService as jest.Mocked<typeof LocalWhisperService>;
const mockParakeet = LocalParakeetService as jest.Mocked<typeof LocalParakeetService>;
const mockGetLanguages = getPreferredTranscriptionLanguages as jest.MockedFunction<
  typeof getPreferredTranscriptionLanguages
>;

const setLanguages = (languages: string[]): void => {
  mockGetLanguages.mockReturnValue(languages);
};

describe('LocalTranscriptionService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setLanguages([]);
    mockWhisper.isAvailable.mockReturnValue(true);
    mockWhisper.getAvailableModels.mockResolvedValue([{ name: 'base', size: 1, downloaded: true }]);
    mockWhisper.getRecommendedModelForLanguage.mockResolvedValue('base');
    mockWhisper.transcribe.mockResolvedValue({
      text: 'whisper text',
      duration: 1,
      provider: 'local',
    });
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.isModelDownloaded.mockResolvedValue(true);
    mockParakeet.transcribe.mockResolvedValue({
      text: 'parakeet text',
      duration: 2,
      provider: 'local',
    });
  });

  it('transcribes with the model picked for the workflow', async () => {
    setLanguages(['en']);
    const response = await LocalTranscriptionService.transcribe('file://a.wav', {
      language: 'en',
      model: 'parakeet-v3',
    });
    expect(mockParakeet.transcribe).toHaveBeenCalledWith(
      'file://a.wav',
      expect.objectContaining({ version: 'v3' }),
    );
    expect(response.endpoint).toBe('parakeet-v3');
  });

  it('warms the picked model instead of the automatic one', async () => {
    setLanguages(['en']);
    await LocalTranscriptionService.prepareForLanguage('en', 'whisper-base');
    expect(mockWhisper.prepareForLanguage).toHaveBeenCalledWith('en');
    expect(mockParakeet.prepare).not.toHaveBeenCalled();
  });

  it('routes English dictation to OpenWhispr Ribbon 1 with the language hint', async () => {
    setLanguages(['en']);
    const response = await LocalTranscriptionService.transcribe('file://a.wav', {
      language: 'en',
      prompt: 'hint words',
    });
    expect(mockParakeet.transcribe).toHaveBeenCalledWith('file://a.wav', {
      version: 'ribbon-1',
      language: 'en',
      wordTimestamps: undefined,
    });
    expect(mockWhisper.cleanup).toHaveBeenCalled();
    expect(mockWhisper.transcribe).not.toHaveBeenCalled();
    expect(response.endpoint).toBe('openwhispr-ribbon-1');
  });

  it('routes a European multi-selection to Ribbon 1 with auto language ID (no hint)', async () => {
    setLanguages(['en', 'de']);
    const response = await LocalTranscriptionService.transcribe('file://a.wav', {});
    expect(mockParakeet.transcribe).toHaveBeenCalledWith('file://a.wav', {
      version: 'ribbon-1',
      language: undefined,
      wordTimestamps: undefined,
    });
    expect(response.endpoint).toBe('openwhispr-ribbon-1');
  });

  it('routes auto and uncovered selections to Whisper, passing prompt + language through', async () => {
    setLanguages([]);
    const response = await LocalTranscriptionService.transcribe('file://a.wav', {
      prompt: 'jargon',
      wordTimestamps: true,
    });
    expect(mockWhisper.transcribe).toHaveBeenCalledWith('file://a.wav', {
      modelName: 'base',
      language: undefined,
      wordTimestamps: true,
      prompt: 'jargon',
    });
    expect(mockParakeet.cleanup).toHaveBeenCalled();
    expect(response.endpoint).toBe('whisper-base');
  });

  it('forwards segmentTimestamps:true and preserves segmentGranularity for both Parakeet and Whisper', async () => {
    setLanguages(['en']);
    mockParakeet.transcribe.mockResolvedValueOnce({
      text: 'parakeet text',
      duration: 2,
      provider: 'local',
      segments: [{ text: 'parakeet', t0: 0, t1: 50 }],
      segmentGranularity: 'word',
    });
    const parakeetRes = await LocalTranscriptionService.transcribe('file://a.wav', {
      wordTimestamps: false,
      segmentTimestamps: true,
    });
    expect(mockParakeet.transcribe).toHaveBeenCalledWith('file://a.wav', {
      version: 'ribbon-1',
      language: 'en',
      wordTimestamps: false,
      segmentTimestamps: true,
    });
    expect(parakeetRes.segmentGranularity).toBe('word');

    setLanguages([]);
    mockWhisper.transcribe.mockResolvedValueOnce({
      text: 'whisper text',
      duration: 1,
      provider: 'local',
      segments: [{ text: 'whisper text', t0: 0, t1: 100 }],
      segmentGranularity: 'utterance',
    });
    const whisperRes = await LocalTranscriptionService.transcribe('file://b.wav', {
      wordTimestamps: false,
      segmentTimestamps: true,
    });
    expect(mockWhisper.transcribe).toHaveBeenCalledWith('file://b.wav', {
      modelName: 'base',
      language: undefined,
      wordTimestamps: false,
      segmentTimestamps: true,
      prompt: undefined,
    });
    expect(whisperRes.segmentGranularity).toBe('utterance');
  });

  it('omits segmentTimestamps from both Parakeet and Whisper calls when unset', async () => {
    setLanguages(['en']);
    await LocalTranscriptionService.transcribe('file://a.wav', { wordTimestamps: false });
    expect(mockParakeet.transcribe.mock.calls[0][1]).not.toHaveProperty('segmentTimestamps');

    setLanguages([]);
    await LocalTranscriptionService.transcribe('file://b.wav', { wordTimestamps: false });
    expect(mockWhisper.transcribe.mock.calls[0][1]).not.toHaveProperty('segmentTimestamps');
  });

  it('falls back to Whisper when CoreML/ONNX models are missing', async () => {
    setLanguages(['en']);
    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    const response = await LocalTranscriptionService.transcribe('file://a.wav', {
      language: 'en',
    });
    expect(mockWhisper.transcribe).toHaveBeenCalled();
    expect(response.endpoint).toBe('whisper-base');
  });

  it('throws a downloadable-model error when no engine has a model', async () => {
    setLanguages(['en']);
    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    mockWhisper.getAvailableModels.mockResolvedValue([]);
    await expect(LocalTranscriptionService.transcribe('file://a.wav', {})).rejects.toThrow(
      /not available.*download/i,
    );
  });

  it('does not treat legacy Whisper artifacts as the multilingual base fallback', async () => {
    mockWhisper.getAvailableModels.mockResolvedValue([
      { name: 'base.en', size: 1, downloaded: true },
      { name: 'tiny', size: 1, downloaded: true },
    ]);

    await expect(LocalTranscriptionService.getAvailability()).resolves.toMatchObject({
      whisperDownloaded: false,
    });
  });

  it('getAvailability keeps the other models when the native build predates Parakeet 110M', async () => {
    mockParakeet.isModelDownloaded.mockImplementation(async (version) => {
      if (version === '110m') throw new Error("Unknown model version '110m'");
      return true;
    });

    await expect(LocalTranscriptionService.getAvailability()).resolves.toMatchObject({
      ribbon1Downloaded: true,
      parakeetV2Downloaded: true,
      parakeetV3Downloaded: true,
      parakeet110mDownloaded: false,
    });
  });

  it('prepareForLanguage warms the engine the selection routes to and releases the other engine', async () => {
    setLanguages(['en']);
    await LocalTranscriptionService.prepareForLanguage('en');
    expect(mockWhisper.cleanup).toHaveBeenCalled();
    expect(mockParakeet.prepare).toHaveBeenCalledWith('ribbon-1');
    expect(mockWhisper.prepareForLanguage).not.toHaveBeenCalled();
  });

  it('prepareForLanguage never downloads: undownloaded Ribbon resolves to Whisper and releases Parakeet', async () => {
    setLanguages(['en']);
    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    await LocalTranscriptionService.prepareForLanguage('en');
    expect(mockParakeet.cleanup).toHaveBeenCalled();
    expect(mockParakeet.prepare).not.toHaveBeenCalled();
    expect(mockWhisper.prepareForLanguage).toHaveBeenCalledWith('en');
  });

  it('isReadyForLanguage reflects whether the routed engine has its model', async () => {
    setLanguages(['en']);
    await expect(LocalTranscriptionService.isReadyForLanguage()).resolves.toBe(true);

    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    mockWhisper.getAvailableModels.mockResolvedValue([]);
    await expect(LocalTranscriptionService.isReadyForLanguage()).resolves.toBe(false);
  });

  it('describes the preferred engine for display', () => {
    setLanguages(['en']);
    expect(LocalTranscriptionService.preferredEngineDescriptor()).toEqual({
      engine: 'parakeet',
      version: 'ribbon-1',
      label: 'OpenWhispr Ribbon 1',
    });
    setLanguages(['en', 'he']);
    expect(LocalTranscriptionService.preferredEngineDescriptor()).toEqual({
      engine: 'whisper',
      label: 'Whisper base',
    });

    mockParakeet.isAvailable.mockReturnValue(false);
    setLanguages(['en']);
    expect(LocalTranscriptionService.preferredEngineDescriptor()).toEqual({
      engine: 'whisper',
      label: 'Whisper base',
    });
  });

  it('cancelTranscription fans out to all local engines', async () => {
    await LocalTranscriptionService.cancelTranscription();
    expect(mockWhisper.cancelTranscription).toHaveBeenCalled();
    expect(mockParakeet.cancelTranscription).toHaveBeenCalled();
  });

  it('cleanup fans out to release all local engines even if one rejects', async () => {
    let finishParakeet!: () => void;
    let parakeetSettled = false;
    mockWhisper.cleanup.mockRejectedValueOnce(new Error('whisper release error'));
    mockParakeet.cleanup.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishParakeet = () => {
            parakeetSettled = true;
            resolve();
          };
        }),
    );

    const pending = LocalTranscriptionService.cleanup();
    await Promise.resolve();
    expect(parakeetSettled).toBe(false);
    finishParakeet();
    await pending;
    expect(parakeetSettled).toBe(true);
    expect(mockWhisper.cleanup).toHaveBeenCalled();
    expect(mockParakeet.cleanup).toHaveBeenCalled();
  });

  it('setRecordingActive fans out to both local engines', () => {
    LocalTranscriptionService.setRecordingActive(true);
    expect(mockParakeet.setRecordingActive).toHaveBeenCalledWith(true);
    expect(mockWhisper.setRecordingActive).toHaveBeenCalledWith(true);
  });

  it('continues transcribing even if releasing the alternate idle engine rejects', async () => {
    setLanguages(['en']);
    mockWhisper.cleanup.mockRejectedValueOnce(new Error('idle release failed'));
    const res = await LocalTranscriptionService.transcribe('file://a.wav', { language: 'en' });
    expect(res.text).toBe('parakeet text');
  });
});
