import { useCallback, useEffect, useRef, useState } from 'react';
import {
  startRealtimeMeetingWs,
  type RealtimeSession,
  type RealtimeUtterance,
} from './RealtimeMeetingWsService';
import { finishSpeakers, startSpeakers, type LiveSpeakerResult } from '@/android/liveSpeakers/live';
import {
  CloudMeetingFinishError,
  getPersistentCloudRuntime,
  startPersistentCloudRuntime,
  useActiveMeetingStore,
  type CloudMeetingStatus,
  type PersistentCloudRuntime,
} from './activeMeetingStore';

export { CloudMeetingFinishError, type CloudMeetingStatus };

export interface CloudMeeting {
  status: CloudMeetingStatus;
  error: string | null;
  partialText: string;
  utterances: RealtimeUtterance[];
  elapsedSeconds: number;
  /** Stops the session and returns the finalized utterances captured so far. */
  stop: () => Promise<RealtimeUtterance[]>;
  cancel: () => Promise<void>;
  stopRequested: boolean;
  /** Speaker label per utterance id, a beat behind the text. */
  speakerLabels?: Record<string, string>;
  /** What speaker labelling knew when the meeting stopped (after `stop` settles). */
  speakerResult?: () => LiveSpeakerResult | null;
}

/**
 * Owns a cloud realtime transcription session for a meeting. When `keepAliveOnUnmount` is true
 * (Android live meetings), the session lives in `activeMeetingStore` so navigating across tabs or
 * screens leaves capture, timers, and SQLite checkpoints running and re-attaches on return.
 */
export function useCloudMeeting({
  enabled,
  language,
  noteId,
  keepAliveOnUnmount = false,
}: {
  enabled: boolean;
  language?: string;
  noteId?: number;
  keepAliveOnUnmount?: boolean;
}): CloudMeeting {
  // Persistent store-backed path for live Android meetings that survive screen navigation.
  const storeState = useActiveMeetingStore();
  const persistentRef = useRef<PersistentCloudRuntime | null>(null);

  // Scoped component-local path when `keepAliveOnUnmount` is false (default hook contract).
  const [stopRequested, setStopRequested] = useState(false);
  const [status, setStatus] = useState<CloudMeetingStatus>('connecting');
  const [error, setError] = useState<string | null>(null);
  const [partialText, setPartialText] = useState('');
  const [utterances, setUtterances] = useState<RealtimeUtterance[]>([]);
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [speakerLabels, setSpeakerLabels] = useState<Record<string, string>>({});
  const liveRef = useRef<ReturnType<typeof startSpeakers>>(null);
  const speakerResultRef = useRef<LiveSpeakerResult | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const finishRef = useRef<Promise<RealtimeUtterance[]> | null>(null);
  const sessionRef = useRef<RealtimeSession | null>(null);
  const startupRef = useRef<Promise<RealtimeSession> | null>(null);
  const startedAtRef = useRef<number | null>(null);
  const stoppedRef = useRef(false);

  useEffect(() => {
    if (!enabled) {
      persistentRef.current = null;
      return;
    }
    if (keepAliveOnUnmount) {
      const existing = getPersistentCloudRuntime(noteId);
      persistentRef.current = existing ?? startPersistentCloudRuntime({ language, noteId });
      return () => {
        // Keep running while the meeting remains registered as active; clean up otherwise.
        const activeNoteId = useActiveMeetingStore.getState().capture?.noteId;
        if (activeNoteId != null && (noteId === undefined || activeNoteId === noteId)) {
          return;
        }
        const current = getPersistentCloudRuntime(noteId);
        if (current) void current.cancel().catch(() => undefined);
      };
    }

    let cancelled = false;
    stoppedRef.current = false;
    finishRef.current = null;
    startedAtRef.current = null;
    const controller = new AbortController();
    controllerRef.current = controller;
    setStopRequested(false);
    setUtterances([]);
    setSpeakerLabels({});
    speakerResultRef.current = null;
    setPartialText('');
    setError(null);
    setElapsedSeconds(0);
    setStatus('connecting');
    let deps: ReturnType<typeof import('./providers/liveMeeting').liveMeetingDeps>;
    try {
      const { liveMeetingDeps } =
        require('./providers/liveMeeting') as typeof import('./providers/liveMeeting');
      deps = liveMeetingDeps(language);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setStatus('error');
      return;
    }
    const live = startSpeakers(noteId, (labels) => {
      if (!cancelled && !controller.signal.aborted) setSpeakerLabels(labels);
    });
    liveRef.current = live;
    const startup = startRealtimeMeetingWs(
      { language, noteId, signal: controller.signal },
      {
        onStopRequested: () => {
          if (!cancelled && !controller.signal.aborted) setStopRequested(true);
        },
        onPartial: (text) => {
          if (!cancelled && !controller.signal.aborted) setPartialText(text);
        },
        onUtterances: (captured) => {
          if (cancelled || controller.signal.aborted) return;
          setUtterances(captured);
          setPartialText('');
        },
        onError: (e) => {
          if (cancelled || controller.signal.aborted || stoppedRef.current) return;
          const message = (e as { error?: { message?: string } })?.error?.message;
          setError(typeof message === 'string' ? message : 'Transcription error');
          setStatus('error');
        },
        onClose: () => {
          if (!cancelled && !controller.signal.aborted && !stoppedRef.current) setStatus('error');
        },
        onReconnecting: () => {
          if (!cancelled && !controller.signal.aborted && !stoppedRef.current) {
            setPartialText('');
            setStatus('reconnecting');
          }
        },
        onReconnected: () => {
          if (!cancelled && !controller.signal.aborted && !stoppedRef.current) setStatus('live');
        },
      },
      live ? live.wrap(deps) : deps,
    );
    startupRef.current = startup;
    startup
      .then((session) => {
        if (cancelled || controller.signal.aborted || stoppedRef.current) {
          return session.stop();
        }
        sessionRef.current = session;
        startedAtRef.current = Date.now();
        setStatus('live');
      })
      .catch((e) => {
        if (cancelled || controller.signal.aborted || stoppedRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
        setStatus('error');
      });

    return () => {
      cancelled = true;
      stoppedRef.current = true;
      if (finishRef.current) return;
      liveRef.current?.stop();
      controller.abort();
      void sessionRef.current?.stop();
      sessionRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, keepAliveOnUnmount, noteId]);

  useEffect(() => {
    if (keepAliveOnUnmount) return;
    if (status !== 'live' && status !== 'reconnecting') return;
    const update = () => {
      const startedAt = startedAtRef.current;
      if (startedAt == null) return;
      setElapsedSeconds(Math.floor((Date.now() - startedAt) / 1000));
    };
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [status, keepAliveOnUnmount]);

  const stop = useCallback((): Promise<RealtimeUtterance[]> => {
    if (keepAliveOnUnmount) {
      const runtime = persistentRef.current ?? getPersistentCloudRuntime(noteId);
      if (!runtime) {
        return Promise.reject(new Error('Meeting stopped before recording was ready.'));
      }
      return runtime.stop();
    }
    if (finishRef.current) return finishRef.current;
    stoppedRef.current = true;
    finishRef.current = (async () => {
      const session = sessionRef.current;
      if (!session) {
        liveRef.current?.stop();
        controllerRef.current?.abort();
        await startupRef.current?.then(
          (started) => started.stop(),
          () => undefined,
        );
        throw new Error('Meeting stopped before recording was ready.');
      }
      try {
        if (session.finish) await session.finish();
        else await session.stop();
        return session.utterances();
      } catch (cause) {
        throw new CloudMeetingFinishError(cause, session.utterances());
      } finally {
        if (sessionRef.current === session) sessionRef.current = null;
        speakerResultRef.current = await finishSpeakers(liveRef.current).catch(() => null);
      }
    })();
    return finishRef.current;
  }, [keepAliveOnUnmount, noteId]);

  const cancel = useCallback(async (): Promise<void> => {
    if (keepAliveOnUnmount) {
      const runtime = persistentRef.current ?? getPersistentCloudRuntime(noteId);
      persistentRef.current = null;
      if (runtime) await runtime.cancel();
      return;
    }
    stoppedRef.current = true;
    liveRef.current?.stop();
    controllerRef.current?.abort();
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) await session.stop();
    else
      await startupRef.current?.then(
        (started) => started.stop(),
        () => undefined,
      );
  }, [keepAliveOnUnmount, noteId]);

  const speakerResult = useCallback(() => {
    if (keepAliveOnUnmount) {
      return (persistentRef.current ?? getPersistentCloudRuntime(noteId))?.speakerResult() ?? null;
    }
    return speakerResultRef.current;
  }, [keepAliveOnUnmount, noteId]);

  if (keepAliveOnUnmount) {
    return {
      status: storeState.status,
      error: storeState.error,
      partialText: storeState.partialText,
      utterances: storeState.utterances,
      elapsedSeconds: storeState.elapsedSeconds,
      stop,
      cancel,
      stopRequested: storeState.stopRequested,
      speakerLabels: storeState.speakerLabels,
      speakerResult,
    };
  }

  return {
    status,
    error,
    partialText,
    utterances,
    elapsedSeconds,
    stop,
    cancel,
    stopRequested,
    speakerLabels,
    speakerResult,
  };
}
