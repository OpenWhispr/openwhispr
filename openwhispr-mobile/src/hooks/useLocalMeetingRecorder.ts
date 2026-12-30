import { useRef } from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import type { HealthRecorder } from '@/hooks/useMeetingRecorderHealth';
import { acquireCaptureLease, releaseCaptureLease } from '@/lib/captureLease';
import {
  addCaptureStateListener,
  addRecordingFailedListener,
  LivePCMStreaming,
} from '../../modules/live-pcm-streaming/src';

// The file is always 16 kHz; with no stream this rate only sizes a converter nothing reads.
const UNUSED_STREAM_RATE = 16000;

export interface LocalMeetingRecorder {
  /** False where the capture module doesn't exist (Android), which keeps the expo-audio recorder. */
  available: boolean;
  /** Whether the microphone is delivering audio, in the shape useMeetingRecorderHealth polls. */
  healthRecorder: HealthRecorder;
  /**
   * Starts recording straight into `recordingUri`. Rejects (with the capture module's `code`)
   * when the microphone or the file can't be opened; nothing is left behind then.
   */
  start: (recordingUri: string) => Promise<void>;
  /** Resolves once capture has stopped and the file is complete. A no-op when not recording. */
  stop: () => Promise<void>;
  /** Stops and deletes the recording. */
  cancel: () => Promise<void>;
}

interface Subscription {
  remove(): void;
}

/**
 * Records an on-device meeting with the capture module the cloud path uses, straight into the
 * note's managed file. The file is on disk from the first second with its header patched as it
 * grows, so a meeting whose app is killed is found and transcribed by launch recovery. The
 * module restarts capture itself after a call or a route change, so nothing here resumes it.
 */
export function useLocalMeetingRecorder(options: {
  /** The file stopped taking audio mid-meeting (usually a full disk); what it holds is intact. */
  onRecordingFailed: () => void;
}): LocalMeetingRecorder {
  const onRecordingFailedRef = useRef(options.onRecordingFailed);
  onRecordingFailedRef.current = options.onRecordingFailed;
  const recordingUriRef = useRef<string | null>(null);
  const capturingRef = useRef(false);
  const subscriptionsRef = useRef<(Subscription | null)[]>([]);

  const recorderRef = useRef<LocalMeetingRecorder | null>(null);
  if (recorderRef.current) return recorderRef.current;

  const isCapturing = (): boolean => recordingUriRef.current != null && capturingRef.current;
  const release = (): void => {
    for (const subscription of subscriptionsRef.current) subscription?.remove();
    subscriptionsRef.current = [];
    capturingRef.current = false;
    releaseCaptureLease('meeting-local');
  };

  const stop = async (): Promise<void> => {
    if (recordingUriRef.current == null) return;
    recordingUriRef.current = null;
    try {
      await LivePCMStreaming.stop();
    } finally {
      release();
    }
  };

  recorderRef.current = {
    available: LivePCMStreaming.isAvailable(),
    healthRecorder: {
      get isRecording() {
        return isCapturing();
      },
      getStatus: () => ({ isRecording: isCapturing() }),
      pause: () => undefined,
      record: () => undefined,
    },
    start: async (recordingUri) => {
      if (subscriptionsRef.current.length > 0) throw new Error('A meeting is already recording');
      let failedWhileStarting = false;
      // Capturing until an event says otherwise: one can arrive before the start resolves.
      capturingRef.current = true;
      subscriptionsRef.current = [
        addCaptureStateListener(({ state }) => {
          capturingRef.current = state === 'capturing';
        }),
        addRecordingFailedListener(() => {
          capturingRef.current = false;
          if (recordingUriRef.current == null) failedWhileStarting = true;
          else onRecordingFailedRef.current();
        }),
      ];
      // Parks the keyboard's warm microphone and refuses in-app dictation for the meeting.
      await acquireCaptureLease('meeting-local');
      try {
        await LivePCMStreaming.start(UNUSED_STREAM_RATE, { recordingUri, streamFrames: false });
        // The file can fail on its first write, before anything here could end the meeting.
        if (failedWhileStarting) {
          await LivePCMStreaming.stop();
          throw new Error('The recording file stopped while the meeting was starting');
        }
      } catch (error) {
        release();
        await FileSystem.deleteAsync(recordingUri, { idempotent: true }).catch(() => undefined);
        throw error;
      }
      recordingUriRef.current = recordingUri;
    },
    stop,
    cancel: async () => {
      const recordingUri = recordingUriRef.current;
      await stop();
      if (recordingUri) {
        await FileSystem.deleteAsync(recordingUri, { idempotent: true }).catch(() => undefined);
      }
    },
  };
  return recorderRef.current;
}
