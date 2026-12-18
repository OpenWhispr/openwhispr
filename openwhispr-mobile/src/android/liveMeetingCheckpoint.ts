import { AppState, type AppStateStatus } from 'react-native';
import type { NewSpeaker } from '@/data/types';
import { applyProvisional } from '@/android/shared/lib/diarization/speakerState';
import { mapUtterancesToSegments } from '@/android/shared/lib/notes/cloudMeetingSegments';
import type { RealtimeUtterance } from '@/android/shared/services/transcription/realtimeEvents';

export const LIVE_MEETING_CLEAN_PREFIX = 'meetingLiveClean:';
export const LIVE_CHECKPOINT_INTERVAL_MS = 3000;

interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const memoryFallback = new Map<string, string>();

const defaultStorage: KeyValueStorage = {
  getItem(key) {
    try {
      const { notesRepository } =
        require('@/android/shared/data') as typeof import('@/android/shared/data');
      if (typeof notesRepository?.getSyncState === 'function') {
        return notesRepository.getSyncState(key);
      }
    } catch {
      /* Fall back to in-memory map when SQLite repo is mocked in isolated tests. */
    }
    return memoryFallback.get(key) ?? null;
  },
  setItem(key, value) {
    memoryFallback.set(key, value);
    try {
      const { notesRepository } =
        require('@/android/shared/data') as typeof import('@/android/shared/data');
      notesRepository?.setSyncState?.(key, value);
    } catch {
      /* Keep in memoryFallback for tests. */
    }
  },
  removeItem(key) {
    memoryFallback.delete(key);
    try {
      const { notesRepository } =
        require('@/android/shared/data') as typeof import('@/android/shared/data');
      notesRepository?.clearSyncState?.(key);
    } catch {
      /* Already removed from memoryFallback. */
    }
  },
};

function getCleanStorage(): KeyValueStorage {
  return defaultStorage;
}

export function setLiveMeetingClean(
  noteId: number,
  clean: boolean,
  storage: KeyValueStorage = getCleanStorage(),
): void {
  const key = `${LIVE_MEETING_CLEAN_PREFIX}${noteId}`;
  try {
    if (clean) storage.setItem(key, '1');
    else storage.removeItem(key);
  } catch {
    /* Best-effort recovery hint; never disrupt live recording. */
  }
}

export function isLiveMeetingClean(
  noteId: number,
  storage: KeyValueStorage = getCleanStorage(),
): boolean {
  const key = `${LIVE_MEETING_CLEAN_PREFIX}${noteId}`;
  try {
    return storage.getItem(key) === '1';
  } catch {
    return false;
  }
}

export function clearLiveMeetingClean(
  noteId: number,
  storage: KeyValueStorage = getCleanStorage(),
): void {
  setLiveMeetingClean(noteId, false, storage);
}

export function consumeLiveMeetingClean(
  noteId: number,
  storage: KeyValueStorage = getCleanStorage(),
): boolean {
  const present = isLiveMeetingClean(noteId, storage);
  if (present) clearLiveMeetingClean(noteId, storage);
  return present;
}

export interface LiveMeetingCheckpointer {
  update(
    utterances: RealtimeUtterance[],
    speakerLabels: Record<string, string> | undefined,
    elapsedSeconds: number,
    clean: boolean,
  ): void;
  flushNow(): void;
  dispose(clearCleanMarker?: boolean): void;
}

/**
 * Checkpoints finalized Cloud meeting utterances and provisional speaker labels to local SQLite
 * every few seconds (and immediately when the app backgrounds) without triggering Cloud sync.
 * If the process is killed mid-meeting, all finalized turns and speaker attributions survive.
 */
export function createLiveMeetingCheckpointer(
  noteId: number,
  options?: {
    intervalMs?: number;
    storage?: KeyValueStorage;
    canWrite?: () => boolean;
  },
): LiveMeetingCheckpointer {
  const intervalMs = options?.intervalMs ?? LIVE_CHECKPOINT_INTERVAL_MS;
  const storage = options?.storage ?? getCleanStorage();
  const canWrite = options?.canWrite ?? (() => true);

  let latestUtterances: RealtimeUtterance[] = [];
  let latestLabels: Record<string, string> | undefined;
  let latestElapsed = 0;
  let lastClean: boolean | null = null;
  let lastUtterancesRef: RealtimeUtterance[] | null = null;
  let lastLabelsRef: Record<string, string> | undefined;
  let dirty = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastFlushedSignature = '';
  let lastFlushedAt = Date.now();

  const clearTimer = () => {
    if (timer != null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const writeCheckpoint = () => {
    clearTimer();
    if (disposed || !dirty || !latestUtterances.length || !canWrite()) return;
    dirty = false;
    const { notesRepository } =
      require('@/android/shared/data') as typeof import('@/android/shared/data');
    const checkpointFn = notesRepository.checkpointLiveTranscript;
    if (!checkpointFn) return;

    const signature = JSON.stringify([
      latestUtterances.length,
      latestUtterances[latestUtterances.length - 1]?.itemId,
      latestUtterances[latestUtterances.length - 1]?.text,
      latestLabels ?? {},
    ]);
    if (signature === lastFlushedSignature) return;

    try {
      const segments = mapUtterancesToSegments(latestUtterances, latestElapsed).map(
        (segment, index) => ({
          ...segment,
          noteId,
          speakerLabel: latestLabels?.[latestUtterances[index].itemId] ?? null,
        }),
      );
      const provisional = applyProvisional({}, { displayName: null });
      const uniqueLabels = [
        ...new Set(
          segments
            .map((segment) => segment.speakerLabel)
            .filter((label): label is string => !!label),
        ),
      ];
      const speakerRows: NewSpeaker[] = uniqueLabels.map((speakerLabel) => ({
        noteId,
        speakerLabel,
        displayName: null,
        speakerStatus: provisional.speakerStatus ?? 'provisional',
        speakerLocked: 0,
      }));
      checkpointFn.call(notesRepository, noteId, segments, speakerRows);
      lastFlushedSignature = signature;
      lastFlushedAt = Date.now();
    } catch {
      /* Never interrupt an active meeting if a background checkpoint fails. */
    }
  };

  const appStateSub = AppState.addEventListener?.('change', (next: AppStateStatus) => {
    if (next !== 'active') writeCheckpoint();
  });

  return {
    update(utterances, speakerLabels, elapsedSeconds, clean) {
      if (disposed) return;
      latestElapsed = elapsedSeconds;
      const effectiveClean = clean && utterances.length > 0;
      if (effectiveClean !== lastClean) {
        lastClean = effectiveClean;
        setLiveMeetingClean(noteId, effectiveClean, storage);
      }
      if (!utterances.length) return;
      if (utterances === lastUtterancesRef && speakerLabels === lastLabelsRef) return;
      lastUtterancesRef = utterances;
      lastLabelsRef = speakerLabels;
      latestUtterances = utterances;
      latestLabels = speakerLabels;
      dirty = true;
      if (Date.now() - lastFlushedAt >= intervalMs) {
        writeCheckpoint();
      } else if (timer == null) {
        timer = setTimeout(writeCheckpoint, intervalMs);
        (timer as { unref?: () => void })?.unref?.();
      }
    },
    flushNow() {
      writeCheckpoint();
    },
    dispose(clearCleanMarker = true) {
      if (disposed) return;
      disposed = true;
      clearTimer();
      appStateSub?.remove();
      if (clearCleanMarker) {
        lastClean = false;
        setLiveMeetingClean(noteId, false, storage);
      }
    },
  };
}
