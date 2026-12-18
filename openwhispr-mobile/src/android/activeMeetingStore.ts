import { create } from 'zustand';
import type { RealtimeSession, RealtimeUtterance } from './RealtimeMeetingWsService';
import type { LiveSpeakerResult } from '@/android/liveSpeakers/live';
import {
  createLiveMeetingCheckpointer,
  type LiveMeetingCheckpointer,
} from './liveMeetingCheckpoint';
import type { createCloudMeetingContext } from './cloudMeetingContext';

export type CloudMeetingStatus = 'connecting' | 'live' | 'reconnecting' | 'error';

export class CloudMeetingFinishError extends Error {
  constructor(
    error: unknown,
    readonly utterances: RealtimeUtterance[],
  ) {
    super(error instanceof Error ? error.message : String(error));
    this.name = 'CloudMeetingFinishError';
  }
}

export interface MeetingPlace {
  folderId?: number;
  spaceId?: number;
  eventId?: number;
}

export interface ActiveCloudCapture {
  noteId: number;
  sourceFile: string;
  context: ReturnType<typeof createCloudMeetingContext>;
  run: string;
  title: string | null;
  peopleCount?: number;
  place: MeetingPlace;
  rawNotes: string;
  lastSavedRawNotes: string;
  checkpointer: LiveMeetingCheckpointer;
  disposeGuards?: () => void;
}

export interface ActiveMeetingBannerState {
  noteId: number;
  title: string | null;
  status: CloudMeetingStatus;
  elapsedSeconds: number;
}

interface ActiveMeetingStoreState {
  capture: ActiveCloudCapture | null;
  banner: ActiveMeetingBannerState | null;
  status: CloudMeetingStatus;
  error: string | null;
  partialText: string;
  utterances: RealtimeUtterance[];
  elapsedSeconds: number;
  speakerLabels: Record<string, string>;
  stopRequested: boolean;
  cleanSession: boolean;
}

const INITIAL_SESSION_FIELDS = {
  status: 'connecting' as CloudMeetingStatus,
  error: null as string | null,
  partialText: '',
  utterances: [] as RealtimeUtterance[],
  elapsedSeconds: 0,
  speakerLabels: {} as Record<string, string>,
  stopRequested: false,
  cleanSession: true,
};

export const useActiveMeetingStore = create<ActiveMeetingStoreState>(() => ({
  capture: null,
  banner: null,
  ...INITIAL_SESSION_FIELDS,
}));

function syncBanner() {
  const state = useActiveMeetingStore.getState();
  if (!state.capture) {
    if (state.banner !== null) useActiveMeetingStore.setState({ banner: null });
    return;
  }
  useActiveMeetingStore.setState({
    banner: {
      noteId: state.capture.noteId,
      title: state.capture.title,
      status: state.status,
      elapsedSeconds: state.elapsedSeconds,
    },
  });
}

export function setActiveCloudCapture(capture: ActiveCloudCapture | null): void {
  const prev = useActiveMeetingStore.getState().capture;
  if (!capture || prev?.noteId !== capture.noteId) {
    useActiveMeetingStore.setState({ capture, ...INITIAL_SESSION_FIELDS });
  } else {
    useActiveMeetingStore.setState({ capture });
  }
  syncBanner();
}

export function updateActiveCloudDraft(rawNotes: string, lastSavedRawNotes?: string): void {
  const current = useActiveMeetingStore.getState().capture;
  if (!current) return;
  current.rawNotes = rawNotes;
  if (lastSavedRawNotes !== undefined) current.lastSavedRawNotes = lastSavedRawNotes;
}

export function updateActiveCloudSnapshot(patch: Partial<typeof INITIAL_SESSION_FIELDS>): void {
  useActiveMeetingStore.setState(patch);
  syncBanner();
  const state = useActiveMeetingStore.getState();
  if (state.capture) {
    state.capture.checkpointer.update(
      state.utterances,
      state.speakerLabels,
      state.elapsedSeconds,
      state.cleanSession && state.status !== 'error',
    );
  }
}

/**
 * Releases any idle on-device dictation/cleanup models before starting a Cloud meeting so they do
 * not sit co-resident in native RAM across a 30–120 minute recording. Best-effort and non-blocking.
 */
export function releaseIdleLocalModelsBestEffort(): void {
  try {
    const { releaseLoadedLlamaContext } =
      require('@/android/llamaContextHolder') as typeof import('@/android/llamaContextHolder');
    releaseLoadedLlamaContext().catch(() => undefined);
  } catch {
    /* Optional in unit tests. */
  }
  try {
    const { AndroidDictation } =
      require('../../modules/android-dictation/src') as typeof import('../../modules/android-dictation/src');
    AndroidDictation?.releaseParakeet?.()?.catch?.(() => undefined);
    AndroidDictation?.releaseMoonshine?.()?.catch?.(() => undefined);
  } catch {
    /* Optional in unit tests. */
  }
}

export interface PersistentCloudRuntime {
  readonly noteId: number | undefined;
  stop(): Promise<RealtimeUtterance[]>;
  cancel(): Promise<void>;
  speakerResult(): LiveSpeakerResult | null;
}

interface InternalRuntime extends PersistentCloudRuntime {
  stopped: boolean;
  finishing: boolean;
  cleanup(): void;
}

let activeRuntime: InternalRuntime | null = null;
let onBackgroundNotificationStop: (() => void) | null = null;

export function setBackgroundNotificationStopHandler(handler: (() => void) | null): void {
  onBackgroundNotificationStop = handler;
}

export function getPersistentCloudRuntime(noteId?: number): PersistentCloudRuntime | null {
  if (!activeRuntime || activeRuntime.stopped) return null;
  if (noteId !== undefined && activeRuntime.noteId !== noteId) return null;
  return activeRuntime;
}

export function startPersistentCloudRuntime(options: {
  language?: string;
  noteId?: number;
}): PersistentCloudRuntime {
  if (
    activeRuntime &&
    !activeRuntime.stopped &&
    options.noteId !== undefined &&
    activeRuntime.noteId === options.noteId
  ) {
    return activeRuntime;
  }
  activeRuntime?.cleanup();
  activeRuntime = null;

  updateActiveCloudSnapshot({ ...INITIAL_SESSION_FIELDS });
  releaseIdleLocalModelsBestEffort();

  const controller = new AbortController();
  let stopped = false;
  let finishing = false;
  let startedAt: number | null = null;
  let clockTimer: ReturnType<typeof setInterval> | null = null;
  let sessionRef: RealtimeSession | null = null;
  let finishPromise: Promise<RealtimeUtterance[]> | null = null;
  let speakerResultValue: LiveSpeakerResult | null = null;

  const stopClock = () => {
    if (clockTimer != null) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };

  const startClock = () => {
    stopClock();
    const tick = () => {
      if (startedAt == null || stopped) return;
      const elapsedSeconds = Math.floor((Date.now() - startedAt) / 1000);
      updateActiveCloudSnapshot({ elapsedSeconds });
    };
    tick();
    clockTimer = setInterval(tick, 1000);
    (clockTimer as { unref?: () => void })?.unref?.();
  };

  let deps: ReturnType<typeof import('./providers/liveMeeting').liveMeetingDeps> | null = null;
  try {
    const { liveMeetingDeps } =
      require('./providers/liveMeeting') as typeof import('./providers/liveMeeting');
    deps = liveMeetingDeps(options.language);
  } catch (error) {
    stopped = true;
    updateActiveCloudSnapshot({
      error: error instanceof Error ? error.message : String(error),
      status: 'error',
      cleanSession: false,
    });
    const failedRuntime: InternalRuntime = {
      noteId: options.noteId,
      stopped: true,
      finishing: false,
      stop: async () => {
        throw new Error('Meeting stopped before recording was ready.');
      },
      cancel: async () => undefined,
      speakerResult: () => null,
      cleanup: () => undefined,
    };
    activeRuntime = failedRuntime;
    return failedRuntime;
  }

  const { startRealtimeMeetingWs } =
    require('./RealtimeMeetingWsService') as typeof import('./RealtimeMeetingWsService');
  const { finishSpeakers, startSpeakers } =
    require('@/android/liveSpeakers/live') as typeof import('@/android/liveSpeakers/live');

  const live = startSpeakers(options.noteId, (labels) => {
    if (stopped || controller.signal.aborted) return;
    updateActiveCloudSnapshot({ speakerLabels: labels });
  });

  const startup = startRealtimeMeetingWs(
    { language: options.language, noteId: options.noteId, signal: controller.signal },
    {
      onStopRequested: () => {
        if (stopped || controller.signal.aborted) return;
        updateActiveCloudSnapshot({ stopRequested: true });
        onBackgroundNotificationStop?.();
      },
      onPartial: (text) => {
        if (stopped || controller.signal.aborted) return;
        const elapsedSeconds =
          startedAt != null
            ? Math.floor((Date.now() - startedAt) / 1000)
            : useActiveMeetingStore.getState().elapsedSeconds;
        updateActiveCloudSnapshot({ partialText: text, elapsedSeconds });
      },
      onUtterances: (captured) => {
        if (stopped || controller.signal.aborted) return;
        const elapsedSeconds =
          startedAt != null
            ? Math.floor((Date.now() - startedAt) / 1000)
            : useActiveMeetingStore.getState().elapsedSeconds;
        updateActiveCloudSnapshot({ utterances: captured, partialText: '', elapsedSeconds });
      },
      onError: (e) => {
        if (stopped || controller.signal.aborted) return;
        const message = (e as { error?: { message?: string } })?.error?.message;
        updateActiveCloudSnapshot({
          error: typeof message === 'string' ? message : 'Transcription error',
          status: 'error',
          cleanSession: false,
        });
      },
      onClose: () => {
        if (!stopped && !controller.signal.aborted) {
          updateActiveCloudSnapshot({ status: 'error', cleanSession: false });
        }
      },
      onReconnecting: () => {
        if (!stopped && !controller.signal.aborted) {
          updateActiveCloudSnapshot({
            partialText: '',
            status: 'reconnecting',
            cleanSession: false,
          });
        }
      },
      onReconnected: () => {
        if (!stopped && !controller.signal.aborted) {
          updateActiveCloudSnapshot({ status: 'live' });
        }
      },
    },
    live ? live.wrap(deps) : deps,
  );

  startup
    .then((session) => {
      if (stopped || controller.signal.aborted) {
        return session.stop();
      }
      sessionRef = session;
      startedAt = Date.now();
      updateActiveCloudSnapshot({ status: 'live' });
      startClock();
    })
    .catch((e) => {
      if (stopped || controller.signal.aborted) return;
      updateActiveCloudSnapshot({
        error: e instanceof Error ? e.message : String(e),
        status: 'error',
        cleanSession: false,
      });
    });

  const runtime: InternalRuntime = {
    noteId: options.noteId,
    get stopped() {
      return stopped;
    },
    set stopped(v: boolean) {
      stopped = v;
    },
    get finishing() {
      return finishing;
    },
    set finishing(v: boolean) {
      finishing = v;
    },
    stop(): Promise<RealtimeUtterance[]> {
      if (finishPromise) return finishPromise;
      stopped = true;
      finishing = true;
      stopClock();
      useActiveMeetingStore.getState().capture?.checkpointer.flushNow();
      finishPromise = (async () => {
        const session = sessionRef;
        if (!session) {
          live?.stop();
          controller.abort();
          await startup.then(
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
          if (sessionRef === session) sessionRef = null;
          speakerResultValue = await finishSpeakers(live).catch(() => null);
          finishing = false;
          if (activeRuntime === runtime) activeRuntime = null;
        }
      })();
      return finishPromise;
    },
    async cancel(): Promise<void> {
      stopped = true;
      stopClock();
      useActiveMeetingStore.getState().capture?.checkpointer.flushNow();
      live?.stop();
      controller.abort();
      const session = sessionRef;
      sessionRef = null;
      if (activeRuntime === runtime) activeRuntime = null;
      if (session) await session.stop();
      else
        await startup.then(
          (started) => started.stop(),
          () => undefined,
        );
    },
    speakerResult: () => speakerResultValue,
    cleanup() {
      if (finishing) return;
      stopped = true;
      stopClock();
      live?.stop();
      controller.abort();
      const session = sessionRef;
      sessionRef = null;
      void session?.stop();
    },
  };

  activeRuntime = runtime;
  return runtime;
}

export function resetActiveMeetingForTests(): void {
  const prev = useActiveMeetingStore.getState().capture;
  prev?.disposeGuards?.();
  prev?.checkpointer.dispose(true);
  activeRuntime?.cleanup();
  activeRuntime = null;
  onBackgroundNotificationStop = null;
  useActiveMeetingStore.setState({
    capture: null,
    banner: null,
    ...INITIAL_SESSION_FIELDS,
  });
}

export { createLiveMeetingCheckpointer };
