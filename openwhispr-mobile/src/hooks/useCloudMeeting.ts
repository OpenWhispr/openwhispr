import { useCallback, useEffect, useRef, useState } from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import {
  startRealtimeMeetingWs,
  type RealtimeSession,
  type RealtimeUtterance,
} from '@/services/transcription/RealtimeMeetingWsService';
import type { AudioWindow } from '@/services/transcription/realtimeReconnect';
import { addRecordingFailedListener } from '../../modules/live-pcm-streaming/src';
import {
  deriveCloudMeetingStatus,
  initialCloudMeetingSession,
  meetingStartFailureFrom,
  trackCaptureGrowth,
  type CloudMeetingStatus,
  type MeetingStartFailure,
} from '@/lib/notes/meetingCapture';
import { reportCaptureInterrupted, reportSessionEnded } from '@/lib/meetingCaptureTelemetry';
import { isMeetingLimitError } from '@/lib/notes/meetingLimit';
import { WAV_HEADER_BYTES } from '@/lib/notes/wavRange';
import { createMeetingHallucinationGuard } from '@/lib/notes/meetingHallucinationFilter';

export type { CloudMeetingStatus, MeetingStartFailure } from '@/lib/notes/meetingCapture';

export interface CloudMeetingResult {
  utterances: RealtimeUtterance[];
  /** Windows of audio the live stream never received; the recording may still hold them. */
  droppedWindows: AudioWindow[];
  /**
   * The recording to read; null when it was never requested, no session ran, or its writer
   * failed before any audio reached the file.
   */
  recordingUri: string | null;
}

// A writer that fails keeps the file when it already holds audio, and that audio is still the
// only copy of what the stream missed. Unreadable counts as holding audio: never hide it.
const recordingHoldsAudio = async (uri: string): Promise<boolean> => {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    return info.exists && 'size' in info && info.size > WAV_HEADER_BYTES;
  } catch {
    return true;
  }
};

export interface CloudMeeting {
  status: CloudMeetingStatus;
  error: string | null;
  /**
   * Set when the meeting was never allowed to start: the session's start was refused (nothing was
   * captured and there is nothing to stop), or the org refused it before any token was granted
   * (capture has stopped and what it wrote is not kept). A session that ends mid-meeting leaves
   * it null.
   */
  startFailure: MeetingStartFailure | null;
  partialText: string;
  utterances: RealtimeUtterance[];
  /** Audio the mic actually delivered, in seconds. */
  capturedSeconds: number;
  /** Audio lost because no socket could take it during an outage, in seconds. */
  droppedSeconds: number;
  /** Times the mic stopped delivering audio. */
  interruptions: number;
  /** Times the socket dropped and had to reconnect; a first connect that failed isn't one. */
  reconnects: number;
  /**
   * Epoch ms at which the session started capturing; null until then. The mic prompt and
   * connect come before it, so a meeting's recorded share is measured from here.
   */
  liveSinceMs: number | null;
  /**
   * The session is also writing the meeting to its recording and the file hasn't failed, so
   * anything the live stream misses can still be transcribed from it after Stop.
   */
  recording: boolean;
  /** Stops the session, waits for the last turn, and returns every finalized utterance. */
  stop: () => Promise<CloudMeetingResult>;
}

/**
 * Owns a cloud realtime transcription session for a meeting. Starts the WebSocket
 * + native-PCM session when `enabled` becomes true, streams partial/finalized
 * utterances into state, and tracks captured and dropped time. Lives in
 * `MeetingRecordScreen` (not the presentational recording component) so the screen's
 * finish handler can call `stop()` and read the final utterances and captured time to
 * persist them.
 */
export function useCloudMeeting({
  enabled,
  retained = true,
  language,
  spokenLanguages,
  keyterms,
  recordingUri,
  onUtterance,
  onPlanLimitReached,
  onCaptureEnded,
}: {
  enabled: boolean;
  /**
   * Whether a stopped session's transcript stays readable (while its meeting is finished). When
   * false and not enabled, the session state is cleared: the hook lives for the app's lifetime and
   * must not keep a finished meeting, possibly another account's, in memory.
   */
  retained?: boolean;
  language?: string;
  /** The user's languages, which the hallucination guard goes by when no single one is set. */
  spokenLanguages?: readonly string[];
  keyterms?: string[];
  /** Where the capture module also writes the meeting's audio; none means no recording. */
  recordingUri?: string;
  onUtterance?: (utterance: RealtimeUtterance, index: number, capturedMs: number) => void;
  /** The live stream ended because the plan's monthly meeting hours are used up. */
  onPlanLimitReached?: () => void;
  /** A terminal event can race a user action before React renders the new status. */
  onCaptureEnded?: (startFailure: MeetingStartFailure | null) => void;
}): CloudMeeting {
  const [initial] = useState(() => initialCloudMeetingSession(Date.now()));
  const [started, setStarted] = useState(initial.started);
  const [failed, setFailed] = useState(initial.failed);
  const [capturing, setCapturing] = useState(initial.capturing);
  const [stalled, setStalled] = useState(initial.stalled);
  const [reconnecting, setReconnecting] = useState(initial.reconnecting);
  const [streamEnded, setStreamEnded] = useState(initial.streamEnded);
  const [error, setError] = useState<string | null>(initial.error);
  const [startFailure, setStartFailure] = useState<MeetingStartFailure | null>(
    initial.startFailure,
  );
  const [partialText, setPartialText] = useState(initial.partialText);
  const [utterances, setUtterances] = useState<RealtimeUtterance[]>(initial.utterances);
  const [capturedSeconds, setCapturedSeconds] = useState(initial.capturedSeconds);
  const [droppedSeconds, setDroppedSeconds] = useState(initial.droppedSeconds);
  const [interruptions, setInterruptions] = useState(initial.interruptions);
  const [reconnects, setReconnects] = useState(initial.reconnects);
  // Only a recorded meeting returns its session before the first socket is accepted.
  const [connected, setConnected] = useState(true);
  const [liveSinceMs, setLiveSinceMs] = useState<number | null>(null);
  const [recording, setRecording] = useState(false);

  // Which session the state above describes. Changed during render, not in an effect, so the
  // first render of a new session (or of idle) is already empty instead of showing the previous
  // meeting's transcript, clock and live time for a frame.
  const shownSession: 'live' | 'kept' | 'cleared' = enabled
    ? 'live'
    : retained
      ? 'kept'
      : 'cleared';
  // Starts as no session, so a hook mounted enabled sets up its first session the same way.
  const [stateSession, setStateSession] = useState<'live' | 'kept' | 'cleared'>('kept');
  const resetting = stateSession !== shownSession && shownSession !== 'kept';
  if (stateSession !== shownSession) {
    setStateSession(shownSession);
    if (resetting) {
      const fresh = initialCloudMeetingSession(Date.now());
      setStarted(fresh.started);
      setFailed(fresh.failed);
      setCapturing(fresh.capturing);
      setStalled(fresh.stalled);
      setReconnecting(fresh.reconnecting);
      setStreamEnded(fresh.streamEnded);
      setError(fresh.error);
      setStartFailure(fresh.startFailure);
      setPartialText(fresh.partialText);
      setUtterances(fresh.utterances);
      setCapturedSeconds(fresh.capturedSeconds);
      setDroppedSeconds(fresh.droppedSeconds);
      setInterruptions(fresh.interruptions);
      setReconnects(fresh.reconnects);
      // Only a recorded meeting returns its session before the first socket is accepted.
      setConnected(!(shownSession === 'live' && recordingUri));
      setLiveSinceMs(null);
      setRecording(false);
    }
  }

  const sessionRef = useRef<RealtimeSession | null>(null);
  const pendingCaptureRef = useRef<{
    start: Promise<RealtimeSession>;
    claimed: boolean;
  } | null>(null);
  const stoppedRef = useRef(false);
  // Bumped per recording so a previous session still draining its last turn can't write
  // into the next one.
  const generationRef = useRef(0);
  const utteranceCountRef = useRef(initial.utteranceCount);
  const clockRef = useRef(initial.clock);
  const micCapturingRef = useRef(initial.capturing);
  // Native reason for the latest not-capturing event; null while the mic reports capturing.
  const captureLostReasonRef = useRef<string | null>(null);
  // Set when the recording file stopped during the current session; cleared per session.
  const recordingFailedRef = useRef(false);
  // Kept across enabled→false while stop() drains so writer failures during finish() are observed.
  const failedSubRef = useRef<{ remove: () => void } | null>(null);
  const stoppingRef = useRef(false);
  const retainedRef = useRef(retained);
  retainedRef.current = retained;
  // Captured when the session starts: `stop` is memoized and the option may only arrive then.
  const recordingUriRef = useRef<string | undefined>(undefined);
  // A failed first connect is not a reconnect: nothing was connected to lose.
  const connectedRef = useRef(true);
  const onUtteranceRef = useRef(onUtterance);
  onUtteranceRef.current = onUtterance;
  const onPlanLimitReachedRef = useRef(onPlanLimitReached);
  onPlanLimitReachedRef.current = onPlanLimitReached;
  const droppedItemIdsRef = useRef<Set<string>>(new Set());
  const trimmedTextsRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    // The session itself, kept here because `stop()` clears sessionRef before the last
    // turn has drained and that turn still needs its captured time.
    let liveSession: RealtimeSession | null = null;
    const generation = generationRef.current + 1;
    generationRef.current = generation;
    const fresh = initialCloudMeetingSession(Date.now());
    stoppedRef.current = false;
    utteranceCountRef.current = fresh.utteranceCount;
    droppedItemIdsRef.current = new Set();
    trimmedTextsRef.current = new Map();
    clockRef.current = fresh.clock;
    micCapturingRef.current = fresh.capturing;
    captureLostReasonRef.current = null;
    recordingFailedRef.current = false;
    recordingUriRef.current = recordingUri;
    setRecording(!!recordingUri);
    connectedRef.current = !recordingUri;
    let recordingOnly = false;
    let captureEnded = false;
    const notifyCaptureEnded = (failure: MeetingStartFailure | null = null): void => {
      if (captureEnded) return;
      captureEnded = true;
      onCaptureEnded?.(failure);
    };
    // Attached before start: a file that can't be opened is reported before start resolves.
    // The generation check keeps an earlier session's late event off this one.
    failedSubRef.current?.remove();
    failedSubRef.current = addRecordingFailedListener(() => {
      if (generationRef.current !== generation) return;
      recordingFailedRef.current = true;
      if (recordingOnly) notifyCaptureEnded();
      setRecording(false);
    });
    let endReported = false;
    // Once per session: a close and a rejected start can both describe the same end.
    const reportEnded = (): void => {
      if (endReported) return;
      endReported = true;
      // The service gives no reason for a refused token apart from other failures.
      reportSessionEnded({
        path: 'cloud',
        reason: 'error',
        capturedSeconds: Math.floor((liveSession?.capturedMs() ?? 0) / 1000),
      });
    };
    // The session state itself was reset during the render that enabled this session.
    const isCurrent = (): boolean => generationRef.current === generation;
    const isLive = (): boolean => isCurrent() && !stoppedRef.current;
    // A refused start: the meeting ends at once and none of its recording is kept.
    const failStart = (e: unknown): void => {
      if (isMeetingLimitError(e)) onPlanLimitReachedRef.current?.();
      const failure = meetingStartFailureFrom(e);
      notifyCaptureEnded(failure);
      setError(failure.message);
      setStartFailure(failure);
      setFailed(true);
      reportEnded();
    };
    let dictionaryTerms = keyterms;
    if (dictionaryTerms === undefined) {
      try {
        /* eslint-disable @typescript-eslint/no-var-requires */
        const { buildEffectiveDictionaryWords } =
          require('@/lib/dictationHints') as typeof import('@/lib/dictationHints');
        /* eslint-enable @typescript-eslint/no-var-requires */
        dictionaryTerms = buildEffectiveDictionaryWords();
      } catch {
        dictionaryTerms = undefined;
      }
    }
    const hallucinationGuard = createMeetingHallucinationGuard({
      language,
      spokenLanguages,
      dictionaryTerms,
    });
    const start = startRealtimeMeetingWs(
      {
        language,
        recordingUri,
        ...(dictionaryTerms !== undefined ? { keyterms: dictionaryTerms } : {}),
      },
      {
        onPartial: (text) => {
          if (isLive()) setPartialText(text);
        },
        onAudioActivity: ({ startMs, endMs, rms, peak }) => {
          if (!isCurrent()) return;
          hallucinationGuard.recordAudioActivity(startMs, endMs, rms, peak);
        },
        onUtterance: (utterance) => {
          // Still delivered while Stop drains the last turn, so it is saved too.
          if (!isCurrent()) return;
          const decision = hallucinationGuard.evaluateFinal(utterance.text, {
            startMs: utterance.startMs,
            endMs: utterance.endMs,
            avgLogprob: utterance.avgLogprob,
          });
          if (decision.action === 'drop') {
            droppedItemIdsRef.current.add(utterance.itemId);
            setPartialText('');
            return;
          }
          if (decision.action === 'trim') {
            trimmedTextsRef.current.set(utterance.itemId, decision.text);
          }
          const cleanUtterance =
            decision.action === 'trim'
              ? { ...utterance, text: decision.text, timingEstimated: true }
              : utterance;
          const index = utteranceCountRef.current;
          utteranceCountRef.current += 1;
          setUtterances((prev) => [...prev, cleanUtterance]);
          setPartialText('');
          onUtteranceRef.current?.(cleanUtterance, index, liveSession?.capturedMs() ?? 0);
        },
        onError: (e) => {
          // Recorded for display only: the reducer forwards non-fatal server errors too, and
          // only an ended session (onClose, or a start that failed) is an error state.
          if (!isLive()) return;
          const message = (e as { error?: { message?: string } })?.error?.message;
          setError(typeof message === 'string' ? message : 'Transcription error');
        },
        onClose: () => {
          // A close we didn't initiate means the session ended.
          if (!isLive()) return;
          notifyCaptureEnded();
          setFailed(true);
          reportEnded();
        },
        onStreamEnded: ({ error: endError, capturing: keepsRecording, refusedStart }) => {
          if (!isLive()) return;
          // The org refused the meeting before any token: refused like a start the mic refused.
          if (refusedStart) {
            failStart(endError);
            return;
          }
          if (isMeetingLimitError(endError)) onPlanLimitReachedRef.current?.();
          // Capture stopped: the onError and onClose that follow end the session.
          if (!keepsRecording) {
            notifyCaptureEnded();
            return;
          }
          recordingOnly = true;
          if (recordingFailedRef.current) notifyCaptureEnded();
          setStreamEnded(true);
          setReconnecting(false);
          setPartialText('');
          setError(endError.message);
          reportEnded();
        },
        onConnected: () => {
          if (!isLive()) return;
          connectedRef.current = true;
          setConnected(true);
        },
        onReconnecting: () => {
          if (!isLive()) return;
          setPartialText('');
          setReconnecting(true);
          if (connectedRef.current) setReconnects((n) => n + 1);
        },
        onReconnected: () => {
          if (isLive()) setReconnecting(false);
        },
        onCaptureState: ({ capturing: next, reason }) => {
          if (!isLive()) return;
          captureLostReasonRef.current = next ? null : reason || 'unknown';
          setCapturing(next);
        },
      },
    );
    const capture = recordingUri ? { start, claimed: false } : null;
    pendingCaptureRef.current = capture;
    start
      .then((session) => {
        // Stop owns the writer, even when the effect has since been cleaned up.
        if (capture?.claimed) return;
        if (pendingCaptureRef.current === capture) pendingCaptureRef.current = null;
        if (cancelled || stoppedRef.current) {
          void session.stop();
          return;
        }
        liveSession = session;
        sessionRef.current = session;
        const now = Date.now();
        setLiveSinceMs(now);
        // Startup can take seconds; the stall clock starts when capture does.
        clockRef.current = { ...clockRef.current, lastGrowthAtMs: now };
        setStarted(true);
      })
      .catch((e) => {
        if (pendingCaptureRef.current === capture) pendingCaptureRef.current = null;
        if (!cancelled) failStart(e);
      });

    return () => {
      cancelled = true;
      pendingCaptureRef.current = null;
      stoppedRef.current = true;
      if (!stoppingRef.current && !retainedRef.current) {
        failedSubRef.current?.remove();
        failedSubRef.current = null;
      }
      void sessionRef.current?.stop();
      sessionRef.current = null;
    };
    // Start once when enabled; the languages are captured at start and never re-trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  useEffect(() => {
    if (!enabled && !retained && !stoppingRef.current) {
      failedSubRef.current?.remove();
      failedSubRef.current = null;
    }
  }, [enabled, retained]);

  useEffect(
    () => () => {
      failedSubRef.current?.remove();
      failedSubRef.current = null;
    },
    [],
  );

  useEffect(() => {
    // Keep ticking through reconnects and interruptions: the captured clock is how a
    // silent stall is noticed.
    if (!started || failed) return;
    const update = (): void => {
      const session = sessionRef.current;
      if (!session) return;
      const now = Date.now();
      const capturedMs = session.capturedMs();
      const growth = trackCaptureGrowth(clockRef.current, capturedMs, now);
      clockRef.current = growth.clock;
      setStalled(growth.stalled);
      setCapturedSeconds(Math.floor(capturedMs / 1000));
      setDroppedSeconds(Math.floor(session.droppedMs() / 1000));
    };
    update();
    const interval = setInterval(update, 1000);
    return () => clearInterval(interval);
  }, [started, failed]);

  // The native event and the stall check can both report one interruption; count it once.
  const micCapturing = capturing && !stalled;
  useEffect(() => {
    if (started && micCapturingRef.current && !micCapturing) {
      setInterruptions((n) => n + 1);
      reportCaptureInterrupted({
        path: 'cloud',
        // No native loss on record means the mic is reporting audio but none is arriving.
        reason: captureLostReasonRef.current ?? 'stalled',
        capturedSeconds: Math.floor((sessionRef.current?.capturedMs() ?? 0) / 1000),
      });
    }
    micCapturingRef.current = micCapturing;
  }, [started, micCapturing]);

  const stop = useCallback(async (): Promise<CloudMeetingResult> => {
    const stopGeneration = generationRef.current;
    stoppedRef.current = true;
    stoppingRef.current = true;
    try {
      const uri = recordingUriRef.current;
      let session = sessionRef.current;
      sessionRef.current = null;
      const pending = pendingCaptureRef.current;
      if (!session && pending) {
        // A recorded session starts locally, before connecting. Drain that writer
        // before anyone checks whether the file is empty or reuses its path.
        pending.claimed = true;
        pendingCaptureRef.current = null;
        session = await pending.start.catch(() => null);
      }
      if (!session) return { utterances: [], droppedWindows: [], recordingUri: null };
      await session.stop();
      // Read after the stop settles: the stop itself can add dropped windows or fail the file.
      const usable = !!uri && (!recordingFailedRef.current || (await recordingHoldsAudio(uri)));
      const droppedIds = droppedItemIdsRef.current;
      const trimmedTexts = trimmedTextsRef.current;
      const filteredUtterances = session
        .utterances()
        .filter((u) => !droppedIds.has(u.itemId))
        // A trimmed turn's times still span the words that were cut.
        .map((u) =>
          trimmedTexts.has(u.itemId)
            ? { ...u, text: trimmedTexts.get(u.itemId)!, timingEstimated: true }
            : u,
        );
      return {
        utterances: filteredUtterances,
        droppedWindows: session.droppedWindows(),
        recordingUri: uri && usable ? uri : null,
      };
    } finally {
      if (generationRef.current === stopGeneration) {
        stoppingRef.current = false;
        failedSubRef.current?.remove();
        failedSubRef.current = null;
      }
    }
  }, []);

  const status = deriveCloudMeetingStatus({
    started,
    // With the stream ended, a recording that failed too keeps nothing more of the meeting.
    failed: failed || (streamEnded && !recording),
    capturing: micCapturing,
    reconnecting,
    connected,
    streamEnded,
  });

  return {
    status,
    error,
    startFailure,
    partialText,
    utterances,
    capturedSeconds,
    droppedSeconds,
    interruptions,
    reconnects,
    liveSinceMs,
    recording,
    stop,
  };
}
