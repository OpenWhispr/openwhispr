jest.mock('../../../modules/android-dictation/src', () => ({
  AndroidDictation: {
    transcribeParakeet: jest.fn(),
    cancelParakeet: jest.fn(),
    transcribeMoonshine: jest.fn(),
    cancelMoonshine: jest.fn(),
    transcribeTinyAsr: jest.fn(),
    cancelTinyAsr: jest.fn(),
    releaseParakeet: jest.fn(async () => undefined),
    releaseMoonshine: jest.fn(async () => undefined),
  },
}));
jest.mock('../models', () => ({
  modelReady: jest.fn(),
  modelPath: (id: string) => `file:///models/${id}`,
}));
jest.mock('../speechSelection', () => ({
  selectedSpeechModel: jest.fn(() => 'parakeet-v3'),
  meetingSpeechModel: jest.fn(async () => 'parakeet-v3'),
  canTranscribeMeetings: (id: string) => id === 'parakeet-v3',
}));
jest.mock('@/lib/transcriptionLanguage', () => ({
  getPreferredTranscriptionLanguages: jest.fn(() => []),
}));
jest.mock('@/android/shared/lib/transcriptionLanguage', () =>
  jest.requireMock('@/lib/transcriptionLanguage'),
);
jest.mock('../LocalTextModel', () => ({
  LocalTextModel: { release: jest.fn(async () => undefined) },
}));

import { LocalSpeechModel } from '../LocalSpeechModel';
import { LocalTextModel } from '../LocalTextModel';
import { AndroidDictation } from '../../../modules/android-dictation/src';
import { modelReady } from '../models';
import { meetingSpeechModel, selectedSpeechModel } from '../speechSelection';
import { withAndroidInference } from '../inferenceQueue';
import { getPreferredTranscriptionLanguages } from '@/lib/transcriptionLanguage';
import { PARAKEET_LANGUAGES, speechModelSupportsLanguages } from '../speechCapabilities';

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(getPreferredTranscriptionLanguages).mockReturnValue([]);
  jest.mocked(selectedSpeechModel).mockReturnValue('parakeet-v3');
  jest.mocked(meetingSpeechModel).mockResolvedValue('parakeet-v3');
  jest
    .mocked(AndroidDictation!.transcribeMoonshine)
    .mockResolvedValue({ text: 'Hello.', duration: 1, processingMs: 50 });
  jest
    .mocked(AndroidDictation!.transcribeTinyAsr)
    .mockResolvedValue({ text: 'Hallo.', duration: 1, processingMs: 50 });
  jest.mocked(modelReady).mockResolvedValue(true);
  jest.mocked(AndroidDictation!.transcribeParakeet).mockResolvedValue({
    text: 'Hello.',
    duration: 1,
    processingMs: 120,
    tokenTimings: [
      { token: ' Hello', startTime: 0, endTime: 0.5 },
      { token: '.', startTime: 0.5, endTime: 0.5 },
    ],
  });
});
it('uses Parakeet with shared word timings and frees the text runtime first', async () => {
  const result = await LocalSpeechModel.transcribe('file:///sample.wav', {
    wordTimestamps: true,
    language: 'en-US',
  });
  expect(result).toMatchObject({
    endpoint: 'parakeet-v3',
    provider: 'local',
    segments: [{ text: 'Hello.', t0: 0, t1: 50 }],
  });
  expect(AndroidDictation!.transcribeParakeet).toHaveBeenCalledWith(
    'file:///sample.wav',
    'file:///models/parakeet-v3',
  );
  expect(jest.mocked(LocalTextModel.release).mock.invocationCallOrder[0]).toBeLessThan(
    jest.mocked(AndroidDictation!.transcribeParakeet).mock.invocationCallOrder[0],
  );
});

it('refuses unsupported languages instead of silently sending them elsewhere', async () => {
  await expect(
    LocalSpeechModel.transcribe('file:///sample.wav', { language: 'ja' }),
  ).rejects.toThrow('25 European');
  expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
});
it('refuses missing model weights without invoking the runtime', async () => {
  jest.mocked(modelReady).mockResolvedValue(false);
  await expect(LocalSpeechModel.transcribe('file:///sample.wav', {})).rejects.toThrow(/download/i);
  expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
});

it.each(['moonshine-tiny', 'moonshine-small'] as const)(
  'keeps ordinary %s transcription available without requesting word timings',
  async (model) => {
    jest.mocked(selectedSpeechModel).mockReturnValue(model);
    const result = await LocalSpeechModel.transcribe('file:///sample.wav', {
      language: 'en-GB',
      wordTimestamps: false,
    });
    expect(result).toMatchObject({ endpoint: model, text: 'Hello.' });
    expect(result.segments).toBeUndefined();
    expect(AndroidDictation!.transcribeMoonshine).toHaveBeenCalledWith(
      'file:///sample.wav',
      `file:///models/${model}`,
      model,
    );
    expect(AndroidDictation!.releaseParakeet).toHaveBeenCalled();
    expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
  },
);
it('rejects a non-English Moonshine request without switching engines or using the network', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('moonshine-tiny');
  await expect(
    LocalSpeechModel.transcribe('file:///sample.wav', { language: 'fr' }),
  ).rejects.toThrow('English only');
  expect(AndroidDictation!.transcribeMoonshine).not.toHaveBeenCalled();
  expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
});
it.each([
  ['the one spoken language', 'de-DE', [], ['de']],
  ['every listed language', 'auto', ['en', 'ru', 'de'], ['en', 'ru', 'de']],
  ['no languages on auto-detect', 'auto', [], []],
])('tells TinyASR %s', async (_, language, preferred, expected) => {
  jest.mocked(selectedSpeechModel).mockReturnValue('tinyasr');
  jest.mocked(getPreferredTranscriptionLanguages).mockReturnValue(preferred);
  const result = await LocalSpeechModel.transcribe('file:///sample.wav', { language });
  expect(result).toMatchObject({ endpoint: 'tinyasr', text: 'Hallo.' });
  expect(AndroidDictation!.transcribeTinyAsr).toHaveBeenCalledWith(
    'file:///sample.wav',
    'file:///models/tinyasr',
    expected,
  );
  expect(AndroidDictation!.releaseParakeet).toHaveBeenCalled();
  expect(AndroidDictation!.releaseMoonshine).toHaveBeenCalled();
});
it('rejects a language TinyASR does not know', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('tinyasr');
  await expect(
    LocalSpeechModel.transcribe('file:///sample.wav', { language: 'ru' }),
  ).rejects.toThrow('TinyASR supports');
  expect(AndroidDictation!.transcribeTinyAsr).not.toHaveBeenCalled();
});
it('names the supported languages when TinyASR hears another one', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('tinyasr');
  jest
    .mocked(AndroidDictation!.transcribeTinyAsr)
    .mockRejectedValue(Object.assign(new Error('native'), { code: 'ERR_TINYASR_LANGUAGE' }));
  await expect(LocalSpeechModel.transcribe('file:///sample.wav', {})).rejects.toMatchObject({
    message: expect.stringContaining('TinyASR supports'),
    retryable: false,
  });
});
it('cancels the TinyASR engine when a TinyASR dictation is cancelled', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('tinyasr');
  let finish!: () => void;
  jest.mocked(AndroidDictation!.transcribeTinyAsr).mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ text: 'Hallo.', duration: 1, processingMs: 50 });
      }),
  );
  const pending = LocalSpeechModel.transcribe('file:///sample.wav', {});
  await new Promise(setImmediate);
  LocalSpeechModel.cancel();
  finish();
  await expect(pending).rejects.toThrow(/cancel/i);
  expect(AndroidDictation!.cancelTinyAsr).toHaveBeenCalled();
  expect(AndroidDictation!.cancelMoonshine).not.toHaveBeenCalled();
});
it('rejects a multilingual selection the model knows none of', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('moonshine-small');
  jest.mocked(getPreferredTranscriptionLanguages).mockReturnValue(['fr', 'de']);
  await expect(
    LocalSpeechModel.transcribe('file:///sample.wav', { language: 'auto' }),
  ).rejects.toThrow('English only');
  expect(AndroidDictation!.transcribeMoonshine).not.toHaveBeenCalled();
});
it('transcribes a recording when the model knows one of the listed languages', async () => {
  jest.mocked(getPreferredTranscriptionLanguages).mockReturnValue(['en', 'af']);
  const result = await LocalSpeechModel.transcribe('file:///sample.m4a', {});
  expect(result).toMatchObject({ endpoint: 'parakeet-v3', text: 'Hello.' });
  expect(AndroidDictation!.transcribeParakeet).toHaveBeenCalled();
});
it('still needs every listed language for a meeting', async () => {
  jest.mocked(getPreferredTranscriptionLanguages).mockReturnValue(['en', 'af']);
  await expect(
    LocalSpeechModel.transcribe('file:///sample.wav', { wordTimestamps: true }),
  ).rejects.toThrow('25 European');
  expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
});
it('keeps the selected model while waiting for another local job', async () => {
  let unblock!: () => void;
  const blocker = withAndroidInference(
    () =>
      new Promise<void>((resolve) => {
        unblock = resolve;
      }),
  );
  await Promise.resolve();
  jest.mocked(selectedSpeechModel).mockReturnValue('moonshine-small');
  const pending = LocalSpeechModel.transcribe('file:///sample.wav', {});
  jest.mocked(selectedSpeechModel).mockReturnValue('parakeet-v3');
  unblock();
  await blocker;
  expect((await pending).endpoint).toBe('moonshine-small');
});
it('discards Moonshine results cancelled during native inference', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('moonshine-tiny');
  jest.mocked(AndroidDictation!.transcribeMoonshine).mockImplementation(async () => {
    LocalSpeechModel.cancel();
    return { text: 'Discard me', duration: 1, processingMs: 50 };
  });
  await expect(LocalSpeechModel.transcribe('file:///sample.wav', {})).rejects.toThrow('cancelled');
  expect(AndroidDictation!.cancelMoonshine).toHaveBeenCalled();
});
it('discards a native result when cancellation arrives during inference', async () => {
  jest.mocked(AndroidDictation!.transcribeParakeet).mockImplementation(async () => {
    LocalSpeechModel.cancel();
    return { text: 'Discard me', duration: 1, processingMs: 10, tokenTimings: [] };
  });
  await expect(LocalSpeechModel.transcribe('file:///sample.wav', {})).rejects.toThrow('cancelled');
  expect(AndroidDictation!.cancelParakeet).toHaveBeenCalled();
});

it('a dictation cancel never stops a meeting decoding in the background', async () => {
  let finish!: () => void;
  jest.mocked(AndroidDictation!.transcribeParakeet).mockImplementationOnce(
    () =>
      new Promise((done) => {
        finish = () =>
          done({
            text: 'Meeting.',
            duration: 1,
            processingMs: 10,
            tokenTimings: [{ token: ' Meeting.', startTime: 0, endTime: 0.5 }],
          });
      }),
  );
  const meeting = LocalSpeechModel.transcribe('file:///meeting.wav', { wordTimestamps: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const dictation = LocalSpeechModel.transcribe('file:///take.wav', {});
  LocalSpeechModel.cancel();
  expect(AndroidDictation!.cancelParakeet).not.toHaveBeenCalled();
  finish();
  await expect(meeting).resolves.toMatchObject({ text: 'Meeting.' });
  await expect(dictation).rejects.toThrow('cancelled');
  expect(AndroidDictation!.transcribeParakeet).toHaveBeenCalledTimes(1);
});

it('uses the explicitly pinned speech model without changing the saved selection', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('parakeet-v3');
  await LocalSpeechModel.transcribe('file:///sample.wav', {
    androidModel: 'moonshine-tiny',
    language: 'en',
  });
  expect(AndroidDictation!.transcribeMoonshine).toHaveBeenCalled();
  expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
});
it('does not cancel another job when an aborted sample is waiting in the inference queue', async () => {
  let release!: () => void;
  const occupied = withAndroidInference(
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  await Promise.resolve();
  const controller = new AbortController();
  const waiting = LocalSpeechModel.transcribe('file:///sample.wav', { signal: controller.signal });
  controller.abort();
  expect(AndroidDictation!.cancelParakeet).not.toHaveBeenCalled();
  release();
  await occupied;
  await expect(waiting).rejects.toThrow();
  expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
});

it.each(['moonshine-tiny', 'moonshine-small'] as const)(
  'rejects required word timing for %s before loading a model when no meeting model is on the phone',
  async (model) => {
    jest.mocked(selectedSpeechModel).mockReturnValue(model);
    jest.mocked(meetingSpeechModel).mockResolvedValue(null);
    await expect(
      LocalSpeechModel.transcribe('file:///meeting.wav', { wordTimestamps: true }),
    ).rejects.toThrow(/Parakeet/);
    expect(AndroidDictation!.transcribeMoonshine).not.toHaveBeenCalled();
    expect(AndroidDictation!.transcribeParakeet).not.toHaveBeenCalled();
    expect(LocalTextModel.release).not.toHaveBeenCalled();
  },
);

it.each(['moonshine-tiny', 'moonshine-small'] as const)(
  'transcribes a meeting with Parakeet while %s stays the dictation model',
  async (model) => {
    jest.mocked(selectedSpeechModel).mockReturnValue(model);
    await LocalSpeechModel.transcribe('file:///meeting.wav', { wordTimestamps: true });
    expect(AndroidDictation!.transcribeParakeet).toHaveBeenCalledWith(
      'file:///meeting.wav',
      'file:///models/parakeet-v3',
    );
    expect(AndroidDictation!.transcribeMoonshine).not.toHaveBeenCalled();
  },
);

it('names the recording it decodes while the native engine runs, then clears it', async () => {
  const { speechJobUri } = jest.requireActual('../speechJob') as typeof import('../speechJob');
  let during: string | null = null;
  jest.mocked(AndroidDictation!.transcribeParakeet).mockImplementationOnce(async () => {
    during = speechJobUri();
    return { text: 'Hi.', duration: 1, processingMs: 5, tokenTimings: [] };
  });
  await LocalSpeechModel.transcribe('file:///meeting-7.wav', { wordTimestamps: true });
  expect(during).toBe('file:///meeting-7.wav');
  expect(speechJobUri()).toBeNull();
});

it('transcribes dictation with Ribbon 1 via sherpa-onnx transducer and switches to Parakeet v3 for meetings', async () => {
  jest.mocked(selectedSpeechModel).mockReturnValue('openwhispr-ribbon-1');
  const dictation = await LocalSpeechModel.transcribe('file:///sample.wav', {
    language: 'fr-FR',
  });
  expect(dictation).toMatchObject({ endpoint: 'openwhispr-ribbon-1', text: 'Hello.' });
  expect(AndroidDictation!.transcribeParakeet).toHaveBeenCalledWith(
    'file:///sample.wav',
    'file:///models/openwhispr-ribbon-1',
  );
  expect(AndroidDictation!.transcribeMoonshine).not.toHaveBeenCalled();

  jest.mocked(AndroidDictation!.transcribeParakeet).mockClear();
  await LocalSpeechModel.transcribe('file:///meeting.wav', { wordTimestamps: true });
  expect(AndroidDictation!.transcribeParakeet).toHaveBeenCalledWith(
    'file:///meeting.wav',
    'file:///models/parakeet-v3',
  );
});

it('supports the exact same 25 European languages on Ribbon 1 as Parakeet v3', () => {
  expect(PARAKEET_LANGUAGES.size).toBe(25);
  expect(speechModelSupportsLanguages('openwhispr-ribbon-1', [...PARAKEET_LANGUAGES])).toBe(true);
  expect(speechModelSupportsLanguages('parakeet-v3', [...PARAKEET_LANGUAGES])).toBe(true);
  expect(speechModelSupportsLanguages('openwhispr-ribbon-1', ['ja'])).toBe(false);
  expect(speechModelSupportsLanguages('openwhispr-ribbon-1', ['auto'])).toBe(true);
});
