jest.mock('../LocalWhisperService', () => ({
  LocalWhisperService: {
    isAvailable: jest.fn(() => true),
    getAvailableModels: jest.fn(async () => [{ name: 'base', size: 1, downloaded: true }]),
    getRecommendedModelForLanguage: jest.fn(async () => 'base'),
    transcribe: jest.fn(async () => ({ text: 'whisper text', duration: 1, provider: 'local' })),
    prepareForLanguage: jest.fn(async () => undefined),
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
    cancelTranscription: jest.fn(async () => undefined),
    cleanup: jest.fn(async () => undefined),
  },
}));
jest.mock('../LocalCohereService', () => ({
  LocalCohereService: {
    isAvailable: jest.fn(() => true),
    isModelDownloaded: jest.fn(async () => true),
    transcribe: jest.fn(async () => ({ text: 'cohere text', duration: 2, provider: 'local' })),
    prepare: jest.fn(async () => undefined),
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
import { LocalCohereService } from '../LocalCohereService';
import { getPreferredTranscriptionLanguages } from '../../../lib/transcriptionLanguage';
import { LocalTranscriptionService } from '../LocalTranscriptionService';

const mockWhisper = LocalWhisperService as jest.Mocked<typeof LocalWhisperService>;
const mockParakeet = LocalParakeetService as jest.Mocked<typeof LocalParakeetService>;
const mockCohere = LocalCohereService as jest.Mocked<typeof LocalCohereService>;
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
    mockCohere.isAvailable.mockReturnValue(true);
    mockCohere.isModelDownloaded.mockResolvedValue(true);
    mockCohere.transcribe.mockResolvedValue({
      text: 'cohere text',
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
    expect(mockCohere.cleanup).toHaveBeenCalled();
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

  it('routes Japanese dictation to Cohere Transcribe 2 Nano and releases idle runtimes', async () => {
    setLanguages(['ja']);
    const response = await LocalTranscriptionService.transcribe('file://a.wav', {
      language: 'ja',
    });
    expect(mockCohere.transcribe).toHaveBeenCalledWith('file://a.wav', { language: 'ja' });
    expect(mockWhisper.cleanup).toHaveBeenCalled();
    expect(mockParakeet.cleanup).toHaveBeenCalled();
    expect(response.endpoint).toBe('cohere-transcribe-2.0-nano');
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
    expect(mockCohere.cleanup).toHaveBeenCalled();
    expect(response.endpoint).toBe('whisper-base');
  });

  it('falls back to Whisper when CoreML/ONNX models are missing', async () => {
    setLanguages(['en']);
    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    mockCohere.isModelDownloaded.mockResolvedValue(false);
    const response = await LocalTranscriptionService.transcribe('file://a.wav', {
      language: 'en',
    });
    expect(mockWhisper.transcribe).toHaveBeenCalled();
    expect(response.endpoint).toBe('whisper-base');
  });

  it('throws a downloadable-model error when no engine has a model', async () => {
    setLanguages(['en']);
    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    mockCohere.isModelDownloaded.mockResolvedValue(false);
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

  it('prepareForLanguage warms the engine the selection routes to', async () => {
    setLanguages(['en']);
    await LocalTranscriptionService.prepareForLanguage('en');
    expect(mockParakeet.prepare).toHaveBeenCalledWith('ribbon-1');
    expect(mockWhisper.prepareForLanguage).not.toHaveBeenCalled();

    jest.clearAllMocks();
    mockParakeet.isAvailable.mockReturnValue(true);
    mockParakeet.isModelDownloaded.mockResolvedValue(true);
    mockCohere.isAvailable.mockReturnValue(true);
    mockCohere.isModelDownloaded.mockResolvedValue(true);
    mockWhisper.isAvailable.mockReturnValue(true);
    mockWhisper.getAvailableModels.mockResolvedValue([{ name: 'base', size: 1, downloaded: true }]);
    setLanguages(['ja']);
    await LocalTranscriptionService.prepareForLanguage('ja');
    expect(mockCohere.prepare).toHaveBeenCalled();
    expect(mockWhisper.prepareForLanguage).not.toHaveBeenCalled();
  });

  it('prepareForLanguage never downloads: undownloaded Ribbon/Cohere resolves to Whisper', async () => {
    setLanguages(['en']);
    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    mockCohere.isModelDownloaded.mockResolvedValue(false);
    await LocalTranscriptionService.prepareForLanguage('en');
    expect(mockParakeet.prepare).not.toHaveBeenCalled();
    expect(mockCohere.prepare).not.toHaveBeenCalled();
    expect(mockWhisper.prepareForLanguage).toHaveBeenCalledWith('en');
  });

  it('isReadyForLanguage reflects whether the routed engine has its model', async () => {
    setLanguages(['en']);
    await expect(LocalTranscriptionService.isReadyForLanguage()).resolves.toBe(true);

    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    mockCohere.isModelDownloaded.mockResolvedValue(false);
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
    setLanguages(['ja']);
    expect(LocalTranscriptionService.preferredEngineDescriptor()).toEqual({
      engine: 'cohere',
      label: 'Cohere Transcribe 2 Nano',
    });
    setLanguages(['en', 'he']);
    expect(LocalTranscriptionService.preferredEngineDescriptor()).toEqual({
      engine: 'whisper',
      label: 'Whisper base',
    });

    mockParakeet.isAvailable.mockReturnValue(false);
    mockCohere.isAvailable.mockReturnValue(false);
    setLanguages(['en']);
    expect(LocalTranscriptionService.preferredEngineDescriptor()).toEqual({
      engine: 'whisper',
      label: 'Whisper base',
    });
    setLanguages(['ja']);
    expect(LocalTranscriptionService.preferredEngineDescriptor()).toEqual({
      engine: 'whisper',
      label: 'Whisper base',
    });
  });

  it('routes wordTimestamps transcription away from Cohere to Whisper', async () => {
    setLanguages(['ja']);
    const response = await LocalTranscriptionService.transcribe('file://meeting.wav', {
      language: 'ja',
      wordTimestamps: true,
    });
    expect(mockCohere.transcribe).not.toHaveBeenCalled();
    expect(mockWhisper.transcribe).toHaveBeenCalledWith('file://meeting.wav', {
      modelName: 'base',
      language: 'ja',
      wordTimestamps: true,
      prompt: undefined,
    });
    expect(response.endpoint).toBe('whisper-base');
  });

  it('reports not ready for meetings when only Cohere is downloaded', async () => {
    setLanguages(['ja']);
    mockParakeet.isModelDownloaded.mockResolvedValue(false);
    mockWhisper.getAvailableModels.mockResolvedValue([]);
    mockCohere.isModelDownloaded.mockResolvedValue(true);

    await expect(LocalTranscriptionService.isReadyForLanguage()).resolves.toBe(true);
    await expect(
      LocalTranscriptionService.isReadyForLanguage({ requireWordTimestamps: true }),
    ).resolves.toBe(false);
  });

  it('cancelTranscription fans out to all local engines', async () => {
    await LocalTranscriptionService.cancelTranscription();
    expect(mockWhisper.cancelTranscription).toHaveBeenCalled();
    expect(mockParakeet.cancelTranscription).toHaveBeenCalled();
    expect(mockCohere.cancelTranscription).toHaveBeenCalled();
  });
});
