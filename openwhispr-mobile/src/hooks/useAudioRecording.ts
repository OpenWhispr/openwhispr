import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import * as FileSystem from 'expo-file-system/legacy';
import { createTranscriptId, useTranscriptStore } from '../store/useTranscriptStore';
import {
  snapshotTextInference,
  snapshotTranscriptionJob,
  type TranscriptionJobRoute,
} from '../lib/inferenceRouting';
import { transcribeAndCleanup } from '../lib/transcribeAndCleanup';
import { prewarmLocalCleanup } from '../lib/prewarmLocalCleanup';
import { isLocalModelMissingError } from '../services/transcription/TranscriptionService';
import { analyzeSpeechActivity, createNoSpeechError } from '../lib/speechActivity';
import {
  isMicPermissionError,
  isNoSpeechError,
  MicPermissionError,
  NO_SPEECH_ERROR_MESSAGE,
} from '../lib/permissions';
import { getPreferredTranscriptionLanguage } from '../lib/transcriptionLanguage';
import {
  isMeetingRecordingRefusal,
  MEETING_RECORDING_REFUSAL,
} from '../lib/meetingRecordingRefusal';
import {
  acquireCaptureLease,
  isCaptureLeaseHeld,
  isDictationLeaseHeld,
  releaseCaptureLease,
  type CaptureLeaseOwner,
} from '../lib/captureLease';
import { toFriendlyTranscriptionErrorMessage } from '../lib/transcriptionErrors';
import { deleteManagedTranscriptAudio, retainTranscriptAudio } from '../lib/transcriptAudio';
import { isUsageLimitError, type UsageLimitError } from '../lib/usageLimitError';
import { randomUUID } from '../lib/uuid';
import {
  captureDictationContext,
  recordDictationCompleted,
  type ProductEventsCaptureContext,
} from '../lib/productEvents';
import { countSpokenWords } from '../lib/wordCount';
import { normalizeSpokenDurationMs } from '../lib/dictationStats';
import type { TranscriptionProvider } from '../types';
import {
  getExpoAudioModule,
  isExpoAudioAvailable,
  getDefaultRecorderOptions,
} from '../utils/expoAudio';
import { useAudioRecorder } from 'expo-audio';

const ACTIVE_DICTATION_REFUSAL = 'Another recording is already in progress.';

let nextDictationLeaseId = 0;

export interface UseAudioRecordingOptions {
  onComplete?: (text: string) => void;
  onError?: (error: Error) => void;
  allowsBackgroundRecording?: boolean;
  // Distinguishes a meeting recorder ('meeting-local') from note/in-app dictation
  // ('in-app-dictation') when background recording is enabled. Defaults to 'meeting-local' when
  // allowsBackgroundRecording is true, otherwise 'in-app-dictation'.
  captureLeaseOwner?: Exclude<CaptureLeaseOwner, 'meeting-cloud'>;
  // Defaults to true. When false, nothing reaches transcript history (no row on
  // success or failure) and the recording is deleted once its outcome is known.
  saveToHistory?: boolean;
  // Private mode but the on-device model is unavailable. We never fall back to
  // the cloud silently — the caller prompts, and may invoke retryWithCloud to
  // transcribe the recording we already captured. Call discard when the user
  // declines; it deletes the recording only when saveToHistory is false, since
  // otherwise the failed history row keeps it for a later retry.
  onLocalModelMissing?: (retryWithCloud: () => void, discard: () => Promise<void>) => void;
  // Cloud quota is exhausted. The caller can present billing, refresh backend
  // usage, then invoke retryWithCloud only if quota/subscription now permits it.
  onUsageLimitReached?: (
    error: UsageLimitError,
    retryWithCloud: () => Promise<void>,
  ) => void | Promise<void>;
  // Defaults to true. When false the recording gets its raw transcript back: no cleanup pass,
  // fused or separate, and no snippet expansion, so nothing rewrites it or takes it to a cleanup
  // route its transcription never used.
  cleanup?: boolean;
  // Polled from the moment the recording stops. Once it returns true, transcription retries and
  // cleanup stop and the recording is discarded without reaching history, onComplete or onError.
  shouldCancel?: () => boolean;
  // Defaults to false. True for original dictation (the home screen, a note), which reports its
  // word count, never its words, toward the dashboard's first 200 words. A question to the chat,
  // a meeting or a voice sample is not dictation.
  recordsDictation?: boolean;
}

type RetainedRecordingAudio = {
  id: string;
  audioUrl: string;
  audioFileName?: string;
  audioMimeType?: string;
  spokenDurationMs?: number;
};

// Marks cleanup unavailable for a recording without cleanup: the job then skips the fused cloud
// cleanup and the separate pass alike, even with the cleanup route it fills in for itself.
const CLEANUP_OFF = 'Cleanup is off for this recording.';

const fileNameFromUri = (uri: string): string | undefined => uri.split('/').pop() || undefined;

const mimeTypeFromFileName = (fileName?: string): string | undefined => {
  const extension = fileName?.split('.').pop()?.toLowerCase();
  if (extension === 'wav' || extension === 'wave') return 'audio/wav';
  if (extension === 'm4a') return 'audio/m4a';
  if (extension === 'mp3') return 'audio/mpeg';
  return undefined;
};

export function useAudioRecording(options: UseAudioRecordingOptions = {}) {
  const [isRecording, setIsRecording] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [currentText, setCurrentText] = useState('');

  // Import expo-audio module
  const expoAudio = getExpoAudioModule();
  const addTranscript = useTranscriptStore((state) => state.addTranscript);
  const addFailedTranscript = useTranscriptStore((state) => state.addFailedTranscript);
  const jobRouteRef = useRef<TranscriptionJobRoute>({ provider: 'cloud' });
  const captureContextRef = useRef<ProductEventsCaptureContext | null>(null);
  const recordingStartedAtRef = useRef<number | null>(null);
  // Held only across an async start: prevents overlapping double-taps from racing permissions,
  // capture-lease acquisition, or recorder preparation.
  const startingRef = useRef(false);
  // Held only across a native stop: whichever stop or cancel claims it owns the recording, so a
  // second one never stops it again or deletes the file the first is transcribing.
  const stoppingRef = useRef(false);
  // Whether the recording this hook started is still open. A call or Siri pauses the recorder,
  // which then reports not recording, so cancel can't read that from the recorder.
  const openRef = useRef(false);
  // All in-app recordings park the keyboard's warm mic for as long as they capture so its
  // 10-minute idle timeout cannot deactivate AVAudioSession underneath AVAudioRecorder.
  const dictationLeaseOwnerRef = useRef<`in-app-dictation:${string}` | null>(null);
  if (!dictationLeaseOwnerRef.current) {
    dictationLeaseOwnerRef.current = `in-app-dictation:${++nextDictationLeaseId}`;
  }
  const leaseOwnerRef = useRef<Exclude<CaptureLeaseOwner, 'meeting-cloud'> | null>(null);
  // An acquire can still be pending when the hook unmounts; it must not leave the lease held.
  const mountedRef = useRef(true);

  const recorderOptions = getDefaultRecorderOptions();
  const audioRecorder = useAudioRecorder(recorderOptions);
  const isSupported = isExpoAudioAvailable() && !!audioRecorder;
  const allowsBackgroundRecording = options.allowsBackgroundRecording === true;
  const requestedLeaseOwner =
    options.captureLeaseOwner ?? (allowsBackgroundRecording ? 'meeting-local' : 'in-app-dictation');
  const isMeetingCapture = requestedLeaseOwner === 'meeting-local';
  const leaseOwner: Exclude<CaptureLeaseOwner, 'meeting-cloud'> = isMeetingCapture
    ? 'meeting-local'
    : dictationLeaseOwnerRef.current;
  const saveToHistory = options.saveToHistory !== false;
  const cleanup = options.cleanup !== false;
  const isCancelled = (): boolean => options.shouldCancel?.() === true;

  // Call only once the native recorder has stopped: releasing sooner lets the warm mic re-arm
  // while this recorder's teardown is still deactivating the shared audio session.
  const releaseLease = (): void => {
    const heldOwner = leaseOwnerRef.current;
    if (!heldOwner) return;
    leaseOwnerRef.current = null;
    releaseCaptureLease(heldOwner);
  };

  const isMeetingCaptureRef = useRef(isMeetingCapture);
  isMeetingCaptureRef.current = isMeetingCapture;
  const recorderRef = useRef(audioRecorder);
  recorderRef.current = audioRecorder;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!isMeetingCaptureRef.current && openRef.current && !stoppingRef.current) {
        stoppingRef.current = true;
        openRef.current = false;
        recordingStartedAtRef.current = null;
        let uri: string | null | undefined;
        try {
          uri = recorderRef.current?.uri;
        } catch {
          uri = undefined;
        }
        new Promise<void>((resolve) => {
          resolve(recorderRef.current?.stop());
        })
          .catch(() => undefined)
          .finally(() => {
            stoppingRef.current = false;
            releaseLease();
            if (uri && typeof FileSystem.deleteAsync === 'function') {
              FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
            }
          });
        return;
      }
      if (!stoppingRef.current) {
        releaseLease();
      }
    };
  }, []);

  const ensureAudioSupport = () => {
    if (!isSupported || !expoAudio || !audioRecorder) {
      const error = new Error(
        'Audio recording is unavailable in Expo Go. Build and run a development client (e.g. `expo run:ios`) to test recording features.',
      );
      if (__DEV__) {
        console.warn('[audio] Attempted to use recording without native module support.');
      }
      throw error;
    }
    return { expoAudio, audioRecorder };
  };

  const startRecording = async () => {
    if (startingRef.current) return;
    startingRef.current = true;
    // A second start while a capture is open reuses its lease, so only the call that acquired
    // may release it when it fails.
    let acquiredHere = false;
    try {
      // Before any audio-session call. The meeting recorder holds this lease itself, so only
      // hooks that are not the meeting recorder are refused.
      if (!isMeetingCapture && isCaptureLeaseHeld()) {
        throw new Error(MEETING_RECORDING_REFUSAL);
      }
      if (!isMeetingCapture && !leaseOwnerRef.current && isDictationLeaseHeld()) {
        throw new Error(ACTIVE_DICTATION_REFUSAL);
      }
      const { expoAudio: audioModule, audioRecorder: recorder } = ensureAudioSupport();

      // Check status before requesting: iOS shows its system dialog only on
      // the very first-ever request for this install. If canAskAgain is
      // already false here, the upcoming request call is guaranteed to
      // return silently with no native UI.
      const priorStatus = await audioModule.AudioModule.getRecordingPermissionsAsync();
      const nativePromptShown = !priorStatus.granted && priorStatus.canAskAgain;

      const { granted, canAskAgain } =
        await audioModule.AudioModule.requestRecordingPermissionsAsync();
      if (!granted) {
        throw new MicPermissionError('Microphone permission not granted', {
          canAskAgain,
          nativePromptShown,
        });
      }

      if (Platform.OS === 'android' && allowsBackgroundRecording) {
        const notificationPermission =
          await audioModule.AudioModule.requestNotificationPermissionsAsync();
        if (!notificationPermission.granted) {
          throw new Error(
            'Notification permission is required to keep recording in the background.',
          );
        }
      }

      if (!leaseOwnerRef.current) {
        await acquireCaptureLease(leaseOwner);
        leaseOwnerRef.current = leaseOwner;
        acquiredHere = true;
        if (!mountedRef.current) {
          releaseLease();
          // Reject so the caller doesn't create a meeting note for a recording that never began.
          throw new Error('Recording was abandoned before it started');
        }
      }

      try {
        await audioModule.AudioModule.setAudioModeAsync({
          allowsRecording: true,
          playsInSilentMode: true,
          interruptionMode: 'mixWithOthers',
          shouldPlayInBackground: allowsBackgroundRecording,
          shouldRouteThroughEarpiece: false,
          allowsBackgroundRecording,
        });
      } catch (audioModeError) {
        console.warn('[audio] Failed to set audio mode:', audioModeError);
      }

      // Release any stale state from a previous recording attempt.
      if (recorder.isRecording) {
        recordingStartedAtRef.current = null;
        try {
          await recorder.stop();
        } catch {}
      }

      jobRouteRef.current = cleanup
        ? snapshotTranscriptionJob('dictation')
        : { ...snapshotTranscriptionJob('dictation', []), cleanupUnavailable: CLEANUP_OFF };
      await recorder.prepareToRecordAsync(recorderOptions);
      if (!mountedRef.current) {
        throw new Error('Recording was abandoned before it started');
      }
      captureContextRef.current = options.recordsDictation ? captureDictationContext() : null;
      await recorder.record();
      recordingStartedAtRef.current = Date.now();
      openRef.current = true;

      if (cleanup && !isMeetingCapture) {
        prewarmLocalCleanup({
          cleanupRoute: jobRouteRef.current?.cleanupRoute,
          context: 'recording',
        }).catch(() => undefined);
      }

      setIsRecording(true);
      setCurrentText('');
    } catch (error) {
      if (acquiredHere) releaseLease();
      // Permission denial is a normal user state — surfaced by onError as a
      // friendly alert. Skip console.error so dev LogBox doesn't show a red toast.
      if (!isMicPermissionError(error) && !isMeetingRecordingRefusal(error)) {
        console.error('[audio] Start recording error:', error);
      }
      if (mountedRef.current && error instanceof Error) {
        options.onError?.(error);
      }
      throw error;
    } finally {
      startingRef.current = false;
    }
  };

  const stopRecording = async (): Promise<void> => {
    let sourceUriToDiscard: string | null = null;
    try {
      const { audioRecorder: recorder } = ensureAudioSupport();

      if ((!isRecording && !openRef.current) || stoppingRef.current) {
        return;
      }

      // Keep this capture's owner even if another session or recording starts while it processes.
      const captureContext = captureContextRef.current;
      const elapsedMs =
        recordingStartedAtRef.current !== null
          ? Date.now() - recordingStartedAtRef.current
          : undefined;
      stoppingRef.current = true;
      const paused = !recorder.isRecording;
      try {
        await recorder.stop();
        recordingStartedAtRef.current = null;
        openRef.current = false;
      } catch (stopError) {
        recordingStartedAtRef.current = null;
        openRef.current = false;
        if (!paused) {
          setIsRecording(false);
          throw stopError;
        }
      } finally {
        stoppingRef.current = false;
        // Also on a rejected stop: a failed stop must not leave the keyboard's mic parked.
        releaseLease();
      }

      const uri = recorder.uri;
      if (!saveToHistory) sourceUriToDiscard = uri ?? null;

      setIsRecording(false);
      setIsProcessing(true);

      if (!uri) {
        throw new Error('No recording URI - recorder may not have started properly');
      }

      const fileInfo = await FileSystem.getInfoAsync(uri).catch((error) => {
        console.warn('[audio] Could not verify recording file:', error);
        return null;
      });

      if (fileInfo) {
        if (!fileInfo.exists) {
          throw new Error(
            'Recording file was not created. Audio recording may not work in the iOS Simulator. Please try on a physical device.',
          );
        }
        if (fileInfo.size === 0) {
          throw new Error(
            'Recording file is empty. No audio was captured. This may be a simulator limitation.',
          );
        }
      }

      const speechAnalysis = await analyzeSpeechActivity(uri, 'recording');
      if (speechAnalysis?.noSpeechLikely) {
        throw createNoSpeechError();
      }
      const spokenDurationMs =
        normalizeSpokenDurationMs(speechAnalysis?.durationMs) ??
        normalizeSpokenDurationMs(elapsedMs);
      const clientTranscriptionId = `recording-${randomUUID()}`;

      const retained = await retainRecording(uri, spokenDurationMs);
      sourceUriToDiscard = null;
      const transcriptionProvider = jobRouteRef.current.provider;
      try {
        await finalizeRecording(
          retained,
          transcriptionProvider,
          clientTranscriptionId,
          false,
          captureContext,
        );
      } catch (transcribeError) {
        if (isCancelled()) {
          await discardRetainedAudio(retained);
          return;
        }
        if (isNoSpeechError(transcribeError)) {
          await deleteManagedTranscriptAudio(retained.audioUrl);
          throw new Error(NO_SPEECH_ERROR_MESSAGE);
        }
        // Private mode with no on-device model. Never upload silently — hand the
        // choice to the caller. The recording is kept so an approved cloud retry
        // can reuse it without re-recording.
        if (
          transcriptionProvider === 'local' &&
          isLocalModelMissingError(transcribeError) &&
          options.onLocalModelMissing
        ) {
          if (saveToHistory) {
            await addFailedRecording(
              retained,
              transcriptionProvider,
              clientTranscriptionId,
              transcribeError,
            );
          }
          options.onLocalModelMissing(
            () => {
              retryWithCloud(retained, clientTranscriptionId, captureContext);
            },
            () => (saveToHistory ? Promise.resolve() : discardRetainedAudio(retained)),
          );
          return;
        }
        // Cloud quota exhausted. Keep the recording so an approved retry can
        // reuse it, then hand the billing/retry decision to the caller.
        if (isUsageLimitError(transcribeError) && options.onUsageLimitReached) {
          if (saveToHistory) {
            await addFailedRecording(
              retained,
              transcriptionProvider,
              clientTranscriptionId,
              transcribeError,
            );
          }
          await options.onUsageLimitReached(transcribeError, () =>
            retryWithCloud(retained, clientTranscriptionId, captureContext),
          );
          // Recovery is over, retried or declined; a retry already removed it.
          if (!saveToHistory) await discardRetainedAudio(retained);
          return;
        }
        if (saveToHistory) {
          await addFailedRecording(
            retained,
            transcriptionProvider,
            clientTranscriptionId,
            transcribeError,
          );
        } else {
          await discardRetainedAudio(retained);
        }
        throw transcribeError;
      }
    } catch (error) {
      if (isCancelled()) return;
      options.onError?.(error as Error);
      throw error;
    } finally {
      // Retention normally removes the source. An ephemeral question must also lose it when
      // validation or copying fails before managed audio can take ownership.
      if (sourceUriToDiscard) {
        await FileSystem.deleteAsync(sourceUriToDiscard, { idempotent: true }).catch(
          () => undefined,
        );
      }
      setIsProcessing(false);
    }
  };

  const retainRecording = async (
    uri: string,
    spokenDurationMs?: number,
  ): Promise<RetainedRecordingAudio> => {
    const id = createTranscriptId();
    const audioFileName = fileNameFromUri(uri);
    const audioMimeType = mimeTypeFromFileName(audioFileName);
    const audioUrl = await retainTranscriptAudio(uri, {
      transcriptId: id,
      audioFileName,
      audioMimeType,
    });
    return { id, audioUrl, audioFileName, audioMimeType, spokenDurationMs };
  };

  // Never lets a cleanup failure replace the result or error being reported.
  const discardRetainedAudio = async (retained: RetainedRecordingAudio): Promise<void> => {
    await deleteManagedTranscriptAudio(retained.audioUrl).catch(() => undefined);
  };

  const addFailedRecording = async (
    retained: RetainedRecordingAudio,
    provider: TranscriptionProvider,
    clientTranscriptionId: string,
    error: unknown,
  ) => {
    try {
      await addFailedTranscript({
        id: retained.id,
        audioUrl: retained.audioUrl,
        audioFileName: retained.audioFileName,
        audioMimeType: retained.audioMimeType,
        ...(retained.spokenDurationMs !== undefined
          ? { spokenDurationMs: retained.spokenDurationMs }
          : {}),
        provider,
        inferenceRoute: provider === 'byok' ? jobRouteRef.current.inferenceRoute : undefined,
        cleanupRoute: jobRouteRef.current.cleanupRoute,
        cleanupUnavailable: jobRouteRef.current.cleanupUnavailable,
        requestContext: 'recording',
        jobId: retained.id,
        clientTranscriptionId,
        errorMessage: toFriendlyTranscriptionErrorMessage(error),
      });
    } catch (failedRowError) {
      if (__DEV__) {
        console.warn('[audio] Failed to save retryable failed transcript:', failedRowError);
      }
    }
  };

  const finalizeRecording = async (
    retained: RetainedRecordingAudio,
    provider: TranscriptionProvider,
    clientTranscriptionId: string,
    retranscribe: boolean,
    captureContext: ProductEventsCaptureContext | null,
  ) => {
    if (isCancelled()) {
      await discardRetainedAudio(retained);
      return;
    }
    const processedResult = await transcribeAndCleanup(
      {
        ...jobRouteRef.current,
        audioUri: retained.audioUrl,
        provider,
        inferenceRoute: provider === 'byok' ? jobRouteRef.current.inferenceRoute : undefined,
        cleanupRoute: jobRouteRef.current.cleanupRoute,
        cleanupUnavailable: jobRouteRef.current.cleanupUnavailable,
        language: getPreferredTranscriptionLanguage(),
        fileName: retained.audioFileName,
        mimeType: retained.audioMimeType,
        requestContext: 'recording',
        // Meetings end through stopRecordingRaw and never reach this upload.
        purpose: 'dictation',
        jobId: retained.id,
        clientTranscriptionId,
      },
      {
        onRawTranscript: (text) => setCurrentText(text),
        shouldCancel: isCancelled,
      },
    );

    if (isCancelled()) {
      await discardRetainedAudio(retained);
      return;
    }
    // Snippets expand only the final text; originalText stays the transcript as heard.
    const finalText = cleanup ? processedResult.text : processedResult.originalText;
    if (!finalText.trim()) {
      throw new Error(NO_SPEECH_ERROR_MESSAGE);
    }
    if (options.recordsDictation && captureContext) {
      recordDictationCompleted({
        context: captureContext,
        captureId: clientTranscriptionId,
        words: countSpokenWords(processedResult.originalText),
        provider: processedResult.transcription.provider,
        source: 'dictation',
        retranscribe,
      });
    }

    if (!saveToHistory) {
      await discardRetainedAudio(retained);
      setCurrentText(finalText);
      options.onComplete?.(finalText);
      return;
    }

    // The transcript is already paid for, so a history write failure must not lose it.
    const saved = await addTranscript({
      id: retained.id,
      text: finalText,
      originalText: processedResult.originalText,
      audioUrl: retained.audioUrl,
      audioFileName: retained.audioFileName,
      audioMimeType: retained.audioMimeType,
      duration: processedResult.transcription.duration,
      ...(retained.spokenDurationMs !== undefined
        ? { spokenDurationMs: retained.spokenDurationMs }
        : {}),
      provider: processedResult.transcription.provider,
      inferenceRoute: processedResult.transcription.inferenceRoute,
      cleanupRoute: processedResult.transcription.cleanupRoute,
      cleanupUnavailable: processedResult.transcription.cleanupUnavailable,
      cleanupWarning: processedResult.transcription.cleanupWarning,
      requestContext: 'recording',
      jobId: retained.id,
      clientTranscriptionId,
    }).then(
      () => true,
      () => false,
    );

    setCurrentText(finalText);
    options.onComplete?.(finalText);
    if (!saved) options.onError?.(new Error('Your transcript could not be saved to history.'));
  };

  // Consented cloud transcription of an already-captured private-mode recording.
  const retryWithCloud = async (
    retained: RetainedRecordingAudio,
    clientTranscriptionId: string,
    captureContext: ProductEventsCaptureContext | null,
  ) => {
    setIsProcessing(true);
    try {
      // The private-mode snapshot pinned local text stages; a consented Cloud
      // upload should clean the way a Cloud recording would.
      jobRouteRef.current = cleanup
        ? { provider: 'cloud', ...snapshotTextInference('cloud') }
        : { provider: 'cloud', cleanupUnavailable: CLEANUP_OFF };
      await finalizeRecording(retained, 'cloud', clientTranscriptionId, true, captureContext);
    } catch (error) {
      if (isCancelled()) {
        await discardRetainedAudio(retained);
        return;
      }
      if (isUsageLimitError(error) && options.onUsageLimitReached) {
        await options.onUsageLimitReached(error, () =>
          retryWithCloud(retained, clientTranscriptionId, captureContext),
        );
        if (!saveToHistory) await discardRetainedAudio(retained);
        return;
      }
      if (!saveToHistory) {
        await discardRetainedAudio(retained);
      } else if (!isNoSpeechError(error)) {
        await addFailedRecording(retained, 'cloud', clientTranscriptionId, error);
      }
      options.onError?.(
        isNoSpeechError(error) ? new Error(NO_SPEECH_ERROR_MESSAGE) : (error as Error),
      );
    } finally {
      setIsProcessing(false);
    }
  };

  // A cancelled recording is discarded, so the file it was writing goes too. A recording another
  // stop already claimed is left to it, file and processing state alike. The claim is held until
  // the recording is gone, so a send landing meanwhile can't stop it again and read the deleted file.
  const cancelRecording = async (): Promise<void> => {
    if (stoppingRef.current) return;
    if (!audioRecorder || (!audioRecorder.isRecording && !openRef.current)) {
      setIsRecording(false);
      return;
    }
    stoppingRef.current = true;
    recordingStartedAtRef.current = null;
    // Read before stopping: the recorder may move on to a new file once it stops.
    const uri = audioRecorder.uri;
    try {
      const paused = !audioRecorder.isRecording;
      try {
        // A paused recorder ignores cancel; stopping it finishes the file so it can be deleted.
        await audioRecorder.stop();
      } catch (stopError) {
        if (!paused) {
          openRef.current = false;
          setIsRecording(false);
          throw stopError;
        }
      } finally {
        // Also on a rejected stop: a failed stop must not leave the keyboard's mic parked.
        releaseLease();
      }
      openRef.current = false;
      if (uri) {
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
      }
      setIsRecording(false);
      setIsProcessing(false);
      setCurrentText('');
    } finally {
      stoppingRef.current = false;
    }
  };

  // Meeting-specific: stops recording and returns the raw URI without running the dictation finalize path.
  // A call or Siri may have paused the recorder, so "open" comes from openRef, not from the recorder:
  // the audio captured up to the pause must still reach the caller.
  const stopRecordingRaw = async (): Promise<string | null> => {
    if (!openRef.current) {
      // Nothing to stop, but never leave the keyboard's mic parked.
      releaseLease();
      return null;
    }
    stoppingRef.current = true;
    recordingStartedAtRef.current = null;
    const paused = !audioRecorder.isRecording;
    try {
      // A paused recorder may refuse to stop even though its file is complete; keep the file.
      await audioRecorder.stop();
      openRef.current = false;
    } catch (stopError) {
      if (!paused) throw stopError;
      openRef.current = false;
    } finally {
      stoppingRef.current = false;
      releaseLease();
    }
    setIsRecording(false);
    setIsProcessing(false);
    return audioRecorder.uri ?? null;
  };

  // Reads the refs at call time so a caller can hold one identity: asking a recorder to resume
  // while a stop is awaiting it would restart the recording the user is ending.
  const canResumeRecording = (): boolean => openRef.current && !stoppingRef.current;

  return {
    isRecording,
    isProcessing,
    currentText,
    isSupported,
    startRecording,
    stopRecording,
    stopRecordingRaw,
    cancelRecording,
    canResumeRecording,
    audioRecorder,
  };
}
