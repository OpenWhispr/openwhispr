import { AndroidDictation } from '../../modules/android-dictation/src';
import { modelPath, modelReady } from './models';
import { LocalTextModel } from './LocalTextModel';
import { withAndroidInference } from './inferenceQueue';
import { tokenTimingsToWhisperSegments } from '@/android/transcription/parakeetSegments';
import type { TranscriptionResponse } from '@/android/types';
import i18n from './strings';
import Constants from 'expo-constants';
import {
  canTranscribeMeetings,
  meetingSpeechModel,
  selectedSpeechModel,
  type AndroidSpeechModelId,
} from './speechSelection';
import {
  baseLanguage,
  speechEngine,
  speechModelCoversRecording,
  speechModelSupportsLanguages,
  unsupportedLanguageMessage,
} from './speechCapabilities';
import { getPreferredTranscriptionLanguages } from '@/android/shared/lib/transcriptionLanguage';
import { dlog, startTimer } from '@/android/lib/debugLog';
import { meetingDebugRun } from './meetingModels';
import { setSpeechJobUri } from './speechJob';

const diagnostics = __DEV__ || Constants.expoConfig?.extra?.openWhispr?.isDevelopment === true;

// cancel() reaches dictation jobs only: a meeting decodes in the background after Stop, and a
// bubble take cancelled meanwhile must never end it. Meetings stop through their own signal.
let dictationGeneration = 0;
let running: { meeting: boolean; cancel: () => void } | null = null;
export const LocalSpeechModel = {
  async transcribe(
    uri: string,
    options: {
      language?: string;
      wordTimestamps?: boolean;
      androidModel?: AndroidSpeechModelId;
      signal?: AbortSignal;
    },
  ): Promise<TranscriptionResponse> {
    const meeting = options.wordTimestamps === true;
    const job = dictationGeneration;
    const cancelled = () =>
      options.signal?.aborted === true || (!meeting && job !== dictationGeneration);
    // Word timings mean a meeting, which uses a meeting model whatever dictation uses.
    const model =
      options.androidModel ??
      (options.wordTimestamps
        ? ((await meetingSpeechModel(
            options.language && options.language !== 'auto' ? [options.language] : undefined,
          )) ?? selectedSpeechModel())
        : selectedSpeechModel());
    return withAndroidInference(async () => {
      if (cancelled()) throw new Error(i18n.t('cancelled'));
      if (options.wordTimestamps && !canTranscribeMeetings(model))
        throw new Error(i18n.t('meetingSpeechNeeded'));
      const languages =
        options.language && options.language !== 'auto'
          ? [options.language]
          : getPreferredTranscriptionLanguages();
      // A meeting needs every language. Anything else here is a recording to transcribe whole:
      // the model detects its language, so one listed language it knows is enough. Dictation
      // checks the full list before it records (ensureAndroidModels).
      const usable = options.wordTimestamps
        ? speechModelSupportsLanguages(model, languages)
        : speechModelCoversRecording(model, languages);
      if (!usable) throw new Error(i18n.t(unsupportedLanguageMessage(model)));
      const ready = await modelReady(model);
      // Meetings only (word timings); dictation and uploads log on their own paths.
      if (options.wordTimestamps)
        dlog[ready ? 'info' : 'warn']('meet', 'model', { run: meetingDebugRun(), model, ready });
      if (!ready) throw new Error(i18n.t('speechDownloadNeeded'));
      await LocalTextModel.release();
      const engine = speechEngine(model);
      if (engine !== 'moonshine') await AndroidDictation!.releaseMoonshine();
      if (engine !== 'parakeet') await AndroidDictation!.releaseParakeet();
      if (cancelled()) throw new Error(i18n.t('cancelled'));
      // The native engine decodes compressed uploads and owns its temporary PCM file.
      const cancel = () => {
        if (engine === 'parakeet') AndroidDictation!.cancelParakeet();
        else if (engine === 'moonshine') AndroidDictation!.cancelMoonshine();
        else AndroidDictation!.cancelTinyAsr();
      };
      options.signal?.addEventListener('abort', cancel, { once: true });
      const current = { meeting, cancel };
      running = current;
      setSpeechJobUri(uri);
      const elapsed = startTimer();
      const result = await (async () => {
        const directory = modelPath(model);
        if (engine === 'parakeet')
          return await AndroidDictation!.transcribeParakeet(uri, directory);
        if (engine === 'tinyasr')
          return await AndroidDictation!
            .transcribeTinyAsr(
              uri,
              directory,
              // All of them, also the ones it can't transcribe, so it can tell when one of those is spoken.
              languages.map(baseLanguage).filter((language) => language !== 'auto'),
            )
            .catch((error: { code?: string }) => {
              throw error.code === 'ERR_TINYASR_LANGUAGE'
                ? Object.assign(new Error(i18n.t(unsupportedLanguageMessage(model))), {
                    retryable: false,
                  })
                : error;
            });
        return await AndroidDictation!.transcribeMoonshine(
          uri,
          directory,
          model as 'moonshine-tiny' | 'moonshine-small',
        );
      })().finally(() => {
        options.signal?.removeEventListener('abort', cancel);
        if (running === current) {
          running = null;
          setSpeechJobUri(null);
        }
      });
      if (cancelled()) throw new Error(i18n.t('cancelled'));
      if (options.wordTimestamps)
        dlog.info('meet', 'chunk', {
          run: meetingDebugRun(),
          model,
          audio_ms: Math.round((result.duration ?? 0) * 1000),
          ms: result.processingMs ?? elapsed(),
          chars: result.text.length,
        });
      if (diagnostics)
        console.log(`[android-speech] model=${model} elapsedMs=${result.processingMs}`);
      return {
        text: result.text,
        duration: result.duration,
        processingMs: result.processingMs,
        provider: 'local',
        endpoint: model,
        ...(options.wordTimestamps && result.tokenTimings
          ? { segments: tokenTimingsToWhisperSegments(result.tokenTimings) }
          : {}),
      };
    });
  },
  cancel() {
    dictationGeneration++;
    if (running && !running.meeting) running.cancel();
  },
};
