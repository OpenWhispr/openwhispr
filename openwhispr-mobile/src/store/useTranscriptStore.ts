import { isProviderJobActive } from '@/lib/providerJobActivity';
import { APP_GROUP_KEYS, AppGroupStorage } from '../../modules/app-group-storage/src';
import { create } from 'zustand';
import {
  listPendingProviderRecoveryJobs,
  clearKeyboardProviderRecovery,
} from '@/lib/keyboardInferenceRoute';
import { AudioTools } from '../../modules/audio-tools/src';
import { transcribeAndCleanup } from '@/lib/transcribeAndCleanup';
import { applyStyleRuleToRequest } from '@/lib/keyboardStyleRules';
import { readKeyboardStyleRuleSnapshot, readKeyboardToneSnapshot } from '@/lib/keyboardToneSync';
import { getPreferredTranscriptionLanguage } from '@/lib/transcriptionLanguage';
import { toFriendlyTranscriptionErrorMessage } from '@/lib/transcriptionErrors';
import {
  deleteManagedTranscriptAudio,
  garbageCollectTranscriptAudio,
  isManagedTranscriptAudioUri,
  isWavAudioFile,
  retainTranscriptAudio,
  RETAINED_AUDIO_MAX_AGE_MS,
  transcriptAudioExists,
} from '@/lib/transcriptAudio';
import { useHandoffStore } from '@/store/useHandoffStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { snapshotTextInference, snapshotTranscriptionJob } from '@/lib/inferenceRouting';
import { logTranscriptionCompleted } from '@/lib/appsflyer';
import { normalizeSpokenDurationMs } from '@/lib/dictationStats';
import { getErrorMessage } from '@/lib/utils';
import type { KeyboardTone, Transcript, TranscriptionProvider } from '../types';
import type { RemoteTranscription } from '../data/remote/transcriptionsApi';
import { StorageService } from '../services/storage/StorageService';

// Tracks an in-flight account-switch transcript wipe/re-adoption so outbox drains wait for it.
let activeAccountReconcile: Promise<void> | null = null;

export function registerPendingTranscriptReconcile(promise: Promise<void>): void {
  const settled = promise.catch(() => undefined);
  const next = (activeAccountReconcile ?? Promise.resolve()).then(() => settled);
  activeAccountReconcile = next;
  next.then(() => {
    if (activeAccountReconcile === next) activeAccountReconcile = null;
  });
}

export function getPendingTranscriptReconcile(): Promise<void> | null {
  return activeAccountReconcile;
}

export type TranscriptionSyncAck = {
  localId: string;
  cloudId: string;
  clientTranscriptionId: string;
  syncedAt: number;
};

export type AddTranscriptInput = Omit<Transcript, 'id' | 'createdAt' | 'updatedAt'> & {
  id?: string;
  /** When it was dictated, for one the keyboard finished while the app was away; else now. */
  createdAt?: number;
};

export type FailedTranscriptInput = {
  id?: string;
  audioUrl: string;
  audioFileName?: string;
  audioMimeType?: string;
  duration?: number;
  spokenDurationMs?: number;
  provider: TranscriptionProvider;
  localOnly?: boolean;
  inferenceRoute?: Transcript['inferenceRoute'];
  cleanupRoute?: Transcript['cleanupRoute'];
  cleanupUnavailable?: string;
  requestContext?: Transcript['requestContext'];
  keyboardTone?: KeyboardTone;
  keyboardStyleRule?: Transcript['keyboardStyleRule'];
  // The translation target the dictation was recorded with, so a retry translates it too.
  translationTarget?: string;
  jobId?: string;
  clientTranscriptionId?: string;
  errorMessage: string;
  createdAt?: number;
};

interface TranscriptState {
  transcripts: Transcript[];
  currentTranscript: Transcript | null;
  isLoading: boolean;
  // True once the stored history has been read. Every write persists the whole
  // list, so a write before the first read would replace history with one row.
  isLoaded: boolean;
  error: string | null;

  loadTranscripts: () => Promise<void>;
  addTranscript: (transcript: AddTranscriptInput, mayWrite?: () => boolean) => Promise<void>;
  addFailedTranscript: (
    transcript: FailedTranscriptInput,
    options?: { mayWrite?: () => boolean; keepSourceAudio?: boolean },
  ) => Promise<void>;
  retryTranscript: (id: string) => Promise<Transcript>;
  updateTranscript: (id: string, updates: Partial<Transcript>) => Promise<void>;
  deleteTranscript: (id: string) => Promise<void>;
  setCurrentTranscript: (transcript: Transcript | null) => void;
  clearTranscripts: (options?: { deleteFromCloud?: boolean }) => Promise<void>;
  getHistoryEpoch: () => number;
  getAccountSwitchEpoch: () => number;
  getUnsyncedTranscripts: () => Promise<Transcript[]>;
  applySyncedTranscriptions: (
    remoteItems: RemoteTranscription[],
    expectedEpoch?: number,
  ) => Promise<void>;
  markTranscriptionsSynced: (
    acks: TranscriptionSyncAck[],
    expectedAccountSwitchEpoch?: number,
  ) => Promise<void>;
  markTranscriptionsRejected: (
    localIds: string[],
    expectedAccountSwitchEpoch?: number,
  ) => Promise<void>;
  dropCloudIdsForAccountLink: () => Promise<void>;
  resetForAccountSwitch: () => Promise<void>;
}

export function createTranscriptId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

const normalizeTranscript = (transcript: Transcript): Transcript => ({
  ...transcript,
  status: transcript.status ?? 'completed',
  retryCount: transcript.retryCount ?? 0,
});

const RETRY_JOB_ID = /^(.+)-retry-\d+$/;

// The target a keyboard job was recorded with. Lazy: keyboardTranslationSync reaches back into the
// stores this one is loaded beside.
function keyboardTranslationTargetFor(jobId: string): string | undefined {
  const { readKeyboardTranslationSnapshot } =
    require('@/lib/keyboardTranslationSync') as typeof import('@/lib/keyboardTranslationSync');
  return readKeyboardTranslationSnapshot(jobId) ?? undefined;
}

// Lazy: keyboardDirectOutbox imports useTranscriptStore at module load time.
function clearDirectOutbox(): Promise<void> {
  const { clearKeyboardDirectOutbox } =
    require('@/lib/keyboardDirectOutbox') as typeof import('@/lib/keyboardDirectOutbox');
  return clearKeyboardDirectOutbox();
}

// Lazy: sync modules import useTranscriptStore; keep the store decoupled from SQLite/sync startup.
function requestTranscriptionSync(): void {
  try {
    const { requestSync } = require('@/sync/syncEngine') as typeof import('@/sync/syncEngine');
    void requestSync('after-write');
  } catch {
    // Sync engine unavailable in isolated store tests.
  }
}

function loadTranscriptionDeleteQueue(): typeof import('@/sync/transcriptionDeleteQueue') | null {
  try {
    return require('@/sync/transcriptionDeleteQueue') as typeof import('@/sync/transcriptionDeleteQueue');
  } catch {
    return null;
  }
}

function queueCloudTranscriptionDeletes(cloudIds: string[]): void {
  if (cloudIds.length === 0) return;
  const queue = loadTranscriptionDeleteQueue();
  if (!queue) return;
  try {
    if (typeof queue.queueTranscriptionDeletes === 'function') {
      queue.queueTranscriptionDeletes(cloudIds);
    } else {
      for (const cloudId of cloudIds) {
        queue.queueTranscriptionDelete(cloudId);
      }
    }
  } catch (error) {
    if (__DEV__) {
      console.warn('[transcripts] failed to queue cloud transcription deletes:', error);
    }
  }
}

function queueCloudTranscriptionDelete(cloudId: string): void {
  if (!cloudId) return;
  queueCloudTranscriptionDeletes([cloudId]);
}

function getPendingDeleteCloudIds(): Set<string> {
  const queue = loadTranscriptionDeleteQueue();
  if (!queue) return new Set();
  try {
    return new Set(queue.getPendingTranscriptionDeletes().map((entry) => entry.cloudId));
  } catch {
    return new Set();
  }
}

function clearTranscriptionsPullCursor(): void {
  try {
    const { notesRepository } = require('@/data') as typeof import('@/data');
    const { TRANSCRIPTIONS_CURSOR_KEY } =
      require('@/sync/pullCursors') as typeof import('@/sync/pullCursors');
    notesRepository.clearSyncState(TRANSCRIPTIONS_CURSOR_KEY);
  } catch {
    // Sync storage unavailable in isolated store tests.
  }
}

function normalizeSyncedProvider(provider: string | null): TranscriptionProvider {
  if (provider === 'local' || provider?.startsWith('local-')) return 'local';
  if (provider === 'byok') return 'byok';
  return 'cloud';
}

function normalizeSyncedRequestContext(
  source: string | null | undefined,
): Transcript['requestContext'] {
  if (source === 'file' || source === 'upload') return 'file';
  if (source === 'keyboard') return 'keyboard';
  return undefined;
}

function parseTimestampMs(iso: string | null | undefined, fallback: number): number {
  if (!iso) return fallback;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// Bumped on clearTranscripts() and resetForAccountSwitch() so any pull page
// captured before the wipe is discarded rather than repopulating cleared state.
let historyEpoch = 0;
// Bumped only on resetForAccountSwitch() so an in-flight push ack that lands
// during sign-out or account switch does not mistake the cleared state for a
// user delete and queue permanent cloud deletes.
let accountSwitchEpoch = 0;

function clearIdleKeyboardRecovery(audioToDelete: Set<string>): void {
  // Only treat keyboard_recording_job_id as live while a handoff or capture is active;
  // a finished handoff leaves the id behind until the keyboard consumes or relaunches.
  const handoffActive =
    useHandoffStore.getState().isActive ||
    AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_ACTIVE) === '1';
  const activeKeyboardJobId = handoffActive
    ? AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_JOB_ID)
    : null;

  // Drop idle provider recovery entries so an interrupted dictation isn't restored on next load.
  try {
    for (const job of listPendingProviderRecoveryJobs()) {
      if (job.jobId === activeKeyboardJobId || isProviderJobActive(job.jobId)) continue;
      clearKeyboardProviderRecovery(job.jobId);
      if (job.audioUri && !activeRetryAudioUris.has(job.audioUri)) {
        audioToDelete.add(job.audioUri);
      }
    }
  } catch (cleanupError) {
    if (__DEV__) {
      console.warn('[transcripts] failed to clear provider recovery:', cleanupError);
    }
  }

  // Drop any idle orphaned Cloud raw transcript so orphanPoll won't re-insert it.
  const orphanJobId = AppGroupStorage.getItem(
    APP_GROUP_KEYS.KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID,
  );
  if (!activeKeyboardJobId || orphanJobId !== activeKeyboardJobId) {
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ORPHANED_RAW_TRANSCRIPT);
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID);
    AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ORPHANED_TRANSCRIPT_CLEANED_JOB_ID);
  }
}

function deleteAudioBestEffort(uri: string | undefined, message: string): Promise<void> {
  return deleteManagedTranscriptAudio(uri).catch((cleanupError) => {
    if (__DEV__) {
      console.warn(`[transcripts] ${message}:`, cleanupError);
    }
  });
}

// Audio files actively being transcoded or uploaded by retryTranscript(), so
// clearTranscripts() doesn't unlink them mid-flight; the retry cleans up when it settles.
const activeRetryAudioUris = new Map<string, number>();

function retainActiveRetryAudio(uri: string): void {
  activeRetryAudioUris.set(uri, (activeRetryAudioUris.get(uri) ?? 0) + 1);
}

function releaseActiveRetryAudio(uri: string): void {
  const next = (activeRetryAudioUris.get(uri) ?? 0) - 1;
  if (next > 0) activeRetryAudioUris.set(uri, next);
  else activeRetryAudioUris.delete(uri);
}

// A raw transcript recovered after an interruption skips the steps that ran after it, translation
// included, so the row says the text wasn't translated either.
function recoveredRawWarning(translationTarget: string | undefined): string {
  return translationTarget
    ? 'Recovered the raw transcript after an interruption. Cleanup and translation were not repeated.'
    : 'Recovered the raw transcript after an interruption. Cleanup was not repeated.';
}

// Shared so a write that has to wait for history and the app's own startup load
// read storage once.
let inFlightLoad: Promise<void> | null = null;
// History reads and the storage step of each write run one at a time, so a reload
// can't collect audio a write is about to point at or replace a list it just saved.
let historyQueue: Promise<unknown> = Promise.resolve();
function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  const run = historyQueue.then(operation, operation);
  historyQueue = run.catch(() => undefined);
  return run;
}

export const useTranscriptStore = create<TranscriptState>((set, get) => {
  const ensureLoaded = async (): Promise<void> => {
    if (!get().isLoaded) await get().loadTranscripts();
    if (!get().isLoaded) throw new Error('Transcript history is unavailable. Try again.');
  };

  const readHistory = async (): Promise<void> => {
    set({ isLoading: true, error: null });
    try {
      const now = Date.now();
      const loaded = (await StorageService.getTranscripts()).map(normalizeTranscript);
      const pendingJobs = listPendingProviderRecoveryJobs();
      const activeKeyboardJobId = AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_JOB_ID);
      const recoveredJobIds: string[] = [];
      for (const job of pendingJobs) {
        // The keyboard handoff owns insertion and cleanup for its active job.
        if (
          job.jobId === activeKeyboardJobId ||
          isProviderJobActive(job.jobId) ||
          job.error ||
          !job.route
        )
          continue;
        // A retry saves its recovery entry as `<job id>-retry-<ms>`. One killed
        // mid-request belongs to the row it was retrying, which still has its audio.
        const retriedKey = RETRY_JOB_ID.exec(job.jobId)?.[1];
        const retriedIndex = retriedKey
          ? loaded.findIndex((row) => row.id === retriedKey || row.jobId === retriedKey)
          : -1;
        if (retriedIndex >= 0) {
          const retried = loaded[retriedIndex];
          if (job.result) {
            loaded[retriedIndex] = {
              ...retried,
              ...job.route,
              text: job.result.text,
              originalText: job.result.text,
              updatedAt: now,
              status: 'completed',
              audioUrl: undefined,
              cleanupWarning: recoveredRawWarning(retried.translationTarget),
              errorMessage: undefined,
              translationTarget: undefined,
              retryCount: (retried.retryCount ?? 0) + 1,
            };
          }
        } else if (!loaded.some((row) => row.id === job.jobId || row.jobId === job.jobId)) {
          if (!job.result && !job.audioUri) continue;
          const recoveredTone =
            job.requestContext === 'keyboard' ? readKeyboardToneSnapshot(job.jobId) : undefined;
          const recoveredRule =
            job.requestContext === 'keyboard'
              ? (readKeyboardStyleRuleSnapshot(job.jobId) ?? undefined)
              : undefined;
          const rawTranslationTarget =
            job.requestContext === 'keyboard' ? keyboardTranslationTargetFor(job.jobId) : undefined;
          const translationTarget =
            job.requestContext === 'keyboard' && recoveredRule
              ? applyStyleRuleToRequest({ translationTarget: rawTranslationTarget }, recoveredRule)
                  .translationTarget
              : rawTranslationTarget;
          loaded.push({
            ...job.route,
            id: job.jobId,
            jobId: job.jobId,
            text: job.result?.text ?? '',
            originalText: job.result?.text,
            createdAt: now,
            updatedAt: now,
            requestContext: job.requestContext,
            ...(recoveredTone ? { keyboardTone: recoveredTone } : {}),
            ...(recoveredRule ? { keyboardStyleRule: recoveredRule } : {}),
            status: job.result ? 'completed' : 'failed',
            audioUrl: job.result ? undefined : job.audioUri,
            cleanupWarning: job.result ? recoveredRawWarning(translationTarget) : undefined,
            // Only a failed row is retried, and its retry translates as the dictation would have.
            translationTarget: job.result ? undefined : translationTarget,
            errorMessage: job.result
              ? undefined
              : 'The provider upload was interrupted. Retry uses the original provider.',
            retryCount: 0,
          });
        }
        recoveredJobIds.push(job.jobId);
      }

      // Expire retained audio for failed rows past the retention window: drop the
      // uri so the row becomes non-retryable, and let the GC below delete the file.
      let mutated = recoveredJobIds.length > 0;
      const transcripts = loaded.map((transcript) => {
        if (
          transcript.status === 'failed' &&
          isManagedTranscriptAudioUri(transcript.audioUrl) &&
          now - transcript.updatedAt > RETAINED_AUDIO_MAX_AGE_MS
        ) {
          mutated = true;
          return { ...transcript, audioUrl: undefined };
        }
        return transcript;
      });
      if (mutated) {
        await StorageService.saveTranscripts(transcripts);
      }
      set({ transcripts, isLoading: false, isLoaded: true });
      for (const jobId of recoveredJobIds) clearKeyboardProviderRecovery(jobId);
      if (
        recoveredJobIds.length > 0 &&
        transcripts.some(
          (row) =>
            !row.cloudId && !row.localOnly && row.status !== 'failed' && row.text.trim().length > 0,
        )
      ) {
        requestTranscriptionSync();
      }

      // Reclaim every managed file no surviving row still points at — expired
      // audio (cleared above) plus orphans from interrupted captures.
      const keepUris = transcripts
        .map((transcript) => transcript.audioUrl)
        .filter((uri): uri is string => isManagedTranscriptAudioUri(uri));
      for (const job of pendingJobs) {
        if (!recoveredJobIds.includes(job.jobId) && isManagedTranscriptAudioUri(job.audioUri)) {
          keepUris.push(job.audioUri!);
        }
      }
      const pendingJobId = activeKeyboardJobId;
      const pendingAudio =
        pendingJobId && AppGroupStorage.getItem(`keyboard_upload_audio.${pendingJobId}`);
      if (
        pendingAudio &&
        isManagedTranscriptAudioUri(pendingAudio) &&
        !keepUris.includes(pendingAudio)
      )
        keepUris.push(pendingAudio);
      await garbageCollectTranscriptAudio(keepUris).catch((error) => {
        if (__DEV__) {
          console.warn('[transcripts] audio garbage collection failed:', error);
        }
      });
    } catch (error) {
      set({ error: (error as Error).message, isLoading: false });
    }
  };

  return {
    transcripts: [],
    currentTranscript: null,
    isLoading: false,
    isLoaded: false,
    error: null,

    loadTranscripts: () => {
      inFlightLoad ??= exclusive(readHistory).finally(() => {
        inFlightLoad = null;
      });
      return inFlightLoad;
    },

    addTranscript: async (transcript, mayWrite) => {
      await ensureLoaded();
      const id = transcript.id ?? createTranscriptId();
      const now = Date.now();
      const spokenDurationMs = normalizeSpokenDurationMs(transcript.spokenDurationMs);
      const { spokenDurationMs: _rawSpokenDurationMs, ...rest } = transcript;
      const newTranscript: Transcript = {
        ...rest,
        id,
        ...(spokenDurationMs !== undefined ? { spokenDurationMs } : {}),
        // A completed transcript is never retried, so it has no use for its audio.
        audioUrl: undefined,
        status: 'completed',
        errorMessage: undefined,
        retryCount: transcript.retryCount ?? 0,
        createdAt: transcript.createdAt ?? now,
        updatedAt: transcript.createdAt ?? now,
      };

      try {
        const saved = await exclusive(async () => {
          if (mayWrite && !mayWrite()) return false;
          set({ isLoading: true, error: null });
          const transcripts = [
            ...get().transcripts.filter((existing) => existing.id !== newTranscript.id),
            newTranscript,
          ];
          await StorageService.saveTranscripts(transcripts);
          set({ transcripts, isLoading: false });
          return true;
        });
        if (!saved) return;
        if (newTranscript.jobId) clearKeyboardProviderRecovery(newTranscript.jobId);
        if (newTranscript.text.trim()) {
          logTranscriptionCompleted({
            source: newTranscript.requestContext ?? 'recording',
            provider: newTranscript.provider,
          });
          if (!newTranscript.localOnly) {
            requestTranscriptionSync();
          }
        }
        // Release any retained copy (e.g. a previously-failed row with the same id
        // whose retry just succeeded) once the completed state is persisted.
        // Best-effort: deletion is idempotent and a leftover file is only waste.
        await deleteManagedTranscriptAudio(transcript.audioUrl).catch((cleanupError) => {
          if (__DEV__) {
            console.warn('[transcripts] failed to release retained audio:', cleanupError);
          }
        });
      } catch (error) {
        set({ error: (error as Error).message, isLoading: false });
        throw error;
      }
    },

    addFailedTranscript: async (transcript, options) => {
      await ensureLoaded();
      return exclusive(async () => {
        const id = transcript.id ?? createTranscriptId();
        const now = Date.now();
        if (options?.mayWrite && !options.mayWrite()) return;
        if (!transcript.audioUrl) throw new Error('Audio file not found');
        const audioUrl = isManagedTranscriptAudioUri(transcript.audioUrl)
          ? transcript.audioUrl
          : await retainTranscriptAudio(transcript.audioUrl, {
              transcriptId: id,
              audioFileName: transcript.audioFileName,
              audioMimeType: transcript.audioMimeType,
              keepSource: options?.keepSourceAudio,
            });
        if (options?.mayWrite && !options.mayWrite()) return;

        const failedSpokenDurationMs = normalizeSpokenDurationMs(transcript.spokenDurationMs);
        const failedTranscript: Transcript = {
          id,
          text: '',
          createdAt: transcript.createdAt ?? now,
          updatedAt: transcript.createdAt ?? now,
          audioUrl,
          audioFileName: transcript.audioFileName,
          audioMimeType: transcript.audioMimeType,
          duration: transcript.duration,
          ...(failedSpokenDurationMs !== undefined
            ? { spokenDurationMs: failedSpokenDurationMs }
            : {}),
          provider: transcript.provider,
          ...(transcript.localOnly ? { localOnly: true } : {}),
          inferenceRoute: transcript.inferenceRoute,
          cleanupRoute: transcript.cleanupRoute,
          cleanupUnavailable: transcript.cleanupUnavailable,
          status: 'failed',
          errorMessage: transcript.errorMessage,
          requestContext: transcript.requestContext,
          keyboardTone: transcript.keyboardTone,
          ...(transcript.keyboardStyleRule
            ? { keyboardStyleRule: transcript.keyboardStyleRule }
            : {}),
          translationTarget: transcript.translationTarget,
          jobId: transcript.jobId,
          ...(transcript.clientTranscriptionId
            ? { clientTranscriptionId: transcript.clientTranscriptionId }
            : {}),
          retryCount: 0,
        };

        set({ isLoading: true, error: null });
        try {
          const transcripts = [
            ...get().transcripts.filter((existing) => existing.id !== id),
            failedTranscript,
          ];
          await StorageService.saveTranscripts(transcripts);
          set({ transcripts, isLoading: false });
          if (failedTranscript.jobId) clearKeyboardProviderRecovery(failedTranscript.jobId);
        } catch (error) {
          set({ error: (error as Error).message, isLoading: false });
          throw error;
        }
      });
    },

    retryTranscript: async (id) => {
      await ensureLoaded();
      const current = get().transcripts.find((t) => t.id === id);
      if (!current) throw new Error('Transcript not found');
      if (!current.audioUrl) throw new Error('Audio file not found');

      if (!(await transcriptAudioExists(current.audioUrl))) {
        const message = 'Audio file not found';
        await get().updateTranscript(id, {
          status: 'failed',
          errorMessage: message,
          retryCount: (current.retryCount ?? 0) + 1,
        });
        throw new Error(message);
      }

      if (current.provider === 'byok' && !current.inferenceRoute) {
        throw new Error('The original provider route is unavailable. Start a new transcription.');
      }
      const { activeMode } = useProcessingModeStore.getState();
      const scope = current.requestContext === 'file' ? 'upload' : 'dictation';
      // Provider recordings keep their original route, and so does a keyboard Local take, which
      // must never leave this iPhone. Other Cloud and On-Device recordings follow the current mode,
      // including the provider it now selects; in Local Mode, uploads follow what is chosen for them.
      const rerouted =
        current.provider !== 'byok' &&
        !current.localOnly &&
        (activeMode === 'providers' || (activeMode === 'private' && scope === 'upload'))
          ? snapshotTranscriptionJob(scope)
          : undefined;
      const provider =
        rerouted?.provider ??
        (current.localOnly
          ? 'local'
          : current.provider === 'byok'
            ? 'byok'
            : activeMode === 'private'
              ? 'local'
              : 'cloud');
      const inferenceRoute = rerouted ? rerouted.inferenceRoute : current.inferenceRoute;
      const textRoutes =
        rerouted ?? (provider === current.provider ? current : snapshotTextInference(provider));
      if (provider !== 'local' && activeMode === 'private' && scope === 'dictation') {
        throw new Error(
          'This recording used a remote provider. Change Dictation from On-Device in Account → AI Models to retry its original route.',
        );
      }
      const retryCount = (current.retryCount ?? 0) + 1;
      const retryJobId = `${current.jobId ?? id}-retry-${Date.now()}`;
      const retryClientTranscriptionId =
        current.clientTranscriptionId ?? current.jobId ?? retryJobId;
      const tempUris: string[] = [];
      let audioUri = current.audioUrl;
      let fileName = current.audioFileName;
      let mimeType = current.audioMimeType;
      let transcodedDurationMs: number | undefined;

      set({ isLoading: true, error: null });
      retainActiveRetryAudio(current.audioUrl);
      try {
        if (provider === 'local' && !isWavAudioFile(current) && AudioTools.isAvailable()) {
          const transcoded = await AudioTools.transcodeToWav(current.audioUrl);
          audioUri = transcoded.uri;
          fileName = `${id}-retry.wav`;
          mimeType = 'audio/wav';
          transcodedDurationMs = normalizeSpokenDurationMs(transcoded.durationMs);
          tempUris.push(transcoded.uri);
        }

        const processed = await transcribeAndCleanup({
          audioUri,
          provider,
          localOnly: current.localOnly,
          inferenceRoute,
          cleanupRoute:
            textRoutes.cleanupRoute ??
            (provider !== 'byok'
              ? { mode: provider === 'local' ? 'local' : 'openwhispr', scope: 'cleanup' }
              : undefined),
          cleanupUnavailable:
            textRoutes.cleanupUnavailable ??
            (provider === 'byok' && !textRoutes.cleanupRoute
              ? 'The original cleanup route is unavailable. Your raw transcript is saved.'
              : undefined),
          language: getPreferredTranscriptionLanguage(),
          fileName,
          mimeType,
          jobId: retryJobId,
          clientTranscriptionId: retryClientTranscriptionId,
          requestContext: current.requestContext ?? 'recording',
          // History holds dictations and uploads only; meetings are notes.
          purpose: scope,
          keyboardTone: current.requestContext === 'keyboard' ? current.keyboardTone : undefined,
          keyboardStyleRule:
            current.requestContext === 'keyboard' ? current.keyboardStyleRule : undefined,
          // A keyboard Local take never translates: the take must not leave this iPhone.
          translationTarget:
            current.requestContext === 'keyboard' && !current.localOnly
              ? current.translationTarget
              : undefined,
        });

        const spokenDurationMs =
          scope === 'dictation'
            ? (normalizeSpokenDurationMs(current.spokenDurationMs) ??
              transcodedDurationMs ??
              normalizeSpokenDurationMs(current.duration ? current.duration * 1000 : undefined))
            : normalizeSpokenDurationMs(current.spokenDurationMs);

        const updated: Transcript = {
          ...current,
          text: processed.text,
          originalText: processed.originalText,
          duration: processed.transcription.duration,
          ...(spokenDurationMs !== undefined ? { spokenDurationMs } : {}),
          provider: processed.transcription.provider,
          inferenceRoute: processed.transcription.inferenceRoute,
          cleanupRoute: processed.transcription.cleanupRoute,
          cleanupUnavailable: processed.transcription.cleanupUnavailable,
          cleanupWarning: processed.transcription.cleanupWarning,
          translatedTo: processed.translatedTo,
          // Retry succeeded: the row is completed and no longer retryable.
          translationTarget: undefined,
          clientTranscriptionId: retryClientTranscriptionId,
          audioUrl: undefined,
          status: 'completed',
          errorMessage: undefined,
          retryCount,
          updatedAt: Date.now(),
        };
        await exclusive(async () => {
          const existing = get().transcripts;
          if (!existing.some((t) => t.id === id)) {
            set({ isLoading: false });
            return;
          }
          const transcripts = existing.map((t) => (t.id === id ? updated : t));
          await StorageService.saveTranscripts(transcripts);
          set({ transcripts, isLoading: false });
        });
        if (updated.text.trim()) {
          logTranscriptionCompleted({
            source: updated.requestContext ?? 'recording',
            provider: updated.provider,
          });
          if (!updated.localOnly) {
            requestTranscriptionSync();
          }
        }
        // Release the retained audio once the completed state is persisted, the
        // same way a first-pass success does.
        await deleteAudioBestEffort(current.audioUrl, 'failed to release retained audio');
        return updated;
      } catch (error) {
        const updated: Transcript = {
          ...current,
          // A rerouted Cloud or On-Device recording keeps its own route, so the next
          // retry follows the current mode instead of staying on this provider.
          ...(rerouted
            ? {}
            : {
                provider,
                inferenceRoute,
                cleanupRoute: textRoutes.cleanupRoute,
                cleanupUnavailable: textRoutes.cleanupUnavailable,
              }),
          status: 'failed',
          errorMessage: toFriendlyTranscriptionErrorMessage(error),
          retryCount,
          updatedAt: Date.now(),
        };
        let rowStillExists = false;
        await exclusive(async () => {
          const existing = get().transcripts;
          rowStillExists = existing.some((t) => t.id === id);
          if (!rowStillExists) {
            set({ isLoading: false });
            return;
          }
          const transcripts = existing.map((t) => (t.id === id ? updated : t));
          await StorageService.saveTranscripts(transcripts);
          set({ transcripts, isLoading: false });
        });
        // If history was cleared while this retry ran, clearTranscripts() spared our audio
        // so the in-flight read wouldn't break; now that the retry has settled, delete it.
        if (!rowStillExists) {
          await deleteAudioBestEffort(current.audioUrl, 'failed to release cleared retry audio');
        }
        throw error;
      } finally {
        releaseActiveRetryAudio(current.audioUrl);
        // The row keeps its own audio and result, so the retry's recovery entry is
        // never needed once the retry settles.
        clearKeyboardProviderRecovery(retryJobId);
        await AudioTools.cleanup(tempUris).catch((cleanupError) => {
          if (__DEV__) {
            console.warn('[transcripts] failed to clean up retry temp audio:', cleanupError);
          }
        });
      }
    },

    updateTranscript: async (id, updates) => {
      set({ isLoading: true, error: null });
      try {
        await ensureLoaded();
        await exclusive(async () => {
          const transcripts = get().transcripts.map((t) =>
            t.id === id ? { ...t, ...updates, updatedAt: Date.now() } : t,
          );
          await StorageService.saveTranscripts(transcripts);
          set({ transcripts, isLoading: false });
        });
      } catch (error) {
        set({ error: (error as Error).message, isLoading: false });
      }
    },

    deleteTranscript: async (id) => {
      set({ isLoading: true, error: null });
      try {
        await ensureLoaded();
        let deletedCloudId: string | undefined;
        let audioUrlToDelete: string | undefined;
        await exclusive(async () => {
          const target = get().transcripts.find((t) => t.id === id);
          deletedCloudId = target?.cloudId;
          audioUrlToDelete = target?.audioUrl;
          const transcripts = get().transcripts.filter((t) => t.id !== id);
          await StorageService.saveTranscripts(transcripts);
          if (deletedCloudId) {
            queueCloudTranscriptionDelete(deletedCloudId);
          }
          const current = get().currentTranscript;
          set({
            transcripts,
            ...(current?.id === id ? { currentTranscript: null } : {}),
            isLoading: false,
          });
        });
        await deleteAudioBestEffort(audioUrlToDelete, 'failed to release deleted transcript audio');
        if (deletedCloudId) {
          requestTranscriptionSync();
        }
      } catch (error) {
        set({ error: (error as Error).message, isLoading: false });
      }
    },

    setCurrentTranscript: (transcript) => {
      set({ currentTranscript: transcript });
    },

    clearTranscripts: async (options) => {
      const deleteFromCloud = options?.deleteFromCloud !== false;
      try {
        let queuedCloudDeletes = false;
        await exclusive(async () => {
          set({ isLoading: true, error: null });
          // Read stored rows best-effort if not yet loaded so corrupted storage can still be cleared.
          const stored = get().isLoaded
            ? get().transcripts
            : await StorageService.getTranscripts().catch(() => []);
          historyEpoch += 1;
          await StorageService.clearTranscripts();
          if (deleteFromCloud) {
            const cloudIds = stored
              .map((row) => row.cloudId)
              .filter((cloudId): cloudId is string => Boolean(cloudId));
            if (cloudIds.length > 0) {
              queueCloudTranscriptionDeletes(cloudIds);
              queuedCloudDeletes = true;
            }
          } else {
            // Local-only clear while cloud backup is off: reset the pull cursor
            // so re-enabling cloud backup later re-downloads cloud history.
            clearTranscriptionsPullCursor();
          }
          set({ transcripts: [], currentTranscript: null, isLoaded: true });

          try {
            const audioToDelete = new Set<string>();
            for (const row of stored) {
              if (row.audioUrl && !activeRetryAudioUris.has(row.audioUrl)) {
                audioToDelete.add(row.audioUrl);
              }
            }

            clearIdleKeyboardRecovery(audioToDelete);

            // Drop queued keyboard direct-dictation outbox records and cancel any in-flight drain.
            await clearDirectOutbox().catch((cleanupError) => {
              if (__DEV__) {
                console.warn('[transcripts] failed to clear keyboard direct outbox:', cleanupError);
              }
            });

            // Best effort: a file left behind is collected by the next startup load.
            await Promise.all(
              [...audioToDelete].map((uri) =>
                deleteAudioBestEffort(uri, 'failed to release cleared audio'),
              ),
            );
          } finally {
            set({ isLoading: false });
          }
        });
        if (queuedCloudDeletes) {
          requestTranscriptionSync();
        }
      } catch (error) {
        set({
          error: getErrorMessage(error, 'Failed to clear transcription history'),
          isLoading: false,
        });
        throw error;
      }
    },

    getHistoryEpoch: () => historyEpoch,
    getAccountSwitchEpoch: () => accountSwitchEpoch,

    getUnsyncedTranscripts: async () => {
      await ensureLoaded();
      return exclusive(async () =>
        get().transcripts.filter(
          (t) =>
            !t.cloudId &&
            !t.localOnly &&
            !t.syncRejected &&
            t.status !== 'failed' &&
            typeof t.text === 'string' &&
            t.text.trim().length > 0,
        ),
      );
    },

    applySyncedTranscriptions: async (remoteItems, expectedEpoch) => {
      if (remoteItems.length === 0) return;
      await ensureLoaded();
      const audioToDelete: string[] = [];
      await exclusive(async () => {
        if (expectedEpoch !== undefined && expectedEpoch !== historyEpoch) return;
        const pendingDeletes = getPendingDeleteCloudIds();
        const now = Date.now();
        const rows = [...get().transcripts];
        const removedIndices = new Set<number>();
        const byCloudId = new Map<string, number[]>();
        const byClientId = new Map<string, number[]>();
        const byJobId = new Map<string, number[]>();
        const byId = new Map<string, number[]>();

        const addIndex = (map: Map<string, number[]>, key: string | undefined, idx: number) => {
          if (!key) return;
          const bucket = map.get(key);
          if (bucket) bucket.push(idx);
          else map.set(key, [idx]);
        };

        const indexRow = (row: Transcript, idx: number) => {
          addIndex(byCloudId, row.cloudId, idx);
          addIndex(byClientId, row.clientTranscriptionId, idx);
          addIndex(byJobId, row.jobId, idx);
          addIndex(byId, row.id, idx);
        };

        rows.forEach((row, idx) => indexRow(row, idx));

        const findMatchingIndices = (remote: RemoteTranscription): number[] => {
          const matches = new Set<number>();
          const collect = (map: Map<string, number[]>, key: string | null | undefined) => {
            if (!key) return;
            const bucket = map.get(key);
            if (!bucket) return;
            for (const idx of bucket) {
              if (!removedIndices.has(idx)) matches.add(idx);
            }
          };
          collect(byCloudId, remote.id);
          if (remote.client_transcription_id) {
            collect(byClientId, remote.client_transcription_id);
            collect(byJobId, remote.client_transcription_id);
            collect(byId, remote.client_transcription_id);
          }
          return [...matches];
        };

        let mutated = false;
        let removedCurrent = false;
        const currentId = get().currentTranscript?.id;

        for (const remote of remoteItems) {
          if (remote.deleted_at) {
            for (const idx of findMatchingIndices(remote)) {
              const row = rows[idx];
              removedIndices.add(idx);
              mutated = true;
              if (row.id === currentId) removedCurrent = true;
              if (row.audioUrl && !activeRetryAudioUris.has(row.audioUrl)) {
                audioToDelete.push(row.audioUrl);
              }
            }
            continue;
          }

          if (pendingDeletes.has(remote.id)) continue;
          if (!remote.text || !remote.text.trim()) continue;

          const matchedIndices = findMatchingIndices(remote);
          if (matchedIndices.length > 0) {
            const idx = matchedIndices[0];
            const existing = rows[idx];
            const nextClientId = remote.client_transcription_id ?? existing.clientTranscriptionId;
            const upgradedFailed = existing.status === 'failed';
            if (
              existing.cloudId !== remote.id ||
              existing.clientTranscriptionId !== nextClientId ||
              upgradedFailed
            ) {
              if (
                upgradedFailed &&
                existing.audioUrl &&
                !activeRetryAudioUris.has(existing.audioUrl)
              ) {
                audioToDelete.push(existing.audioUrl);
              }
              const updatedRow: Transcript = {
                ...existing,
                cloudId: remote.id,
                ...(nextClientId ? { clientTranscriptionId: nextClientId } : {}),
                syncedAt: now,
                ...(upgradedFailed
                  ? {
                      text: remote.text,
                      ...(remote.raw_text ? { originalText: remote.raw_text } : {}),
                      status: 'completed' as const,
                      errorMessage: undefined,
                      audioUrl: undefined,
                    }
                  : {}),
              };
              rows[idx] = updatedRow;
              indexRow(updatedRow, idx);
              mutated = true;
            }
            continue;
          }

          const createdAt = parseTimestampMs(remote.created_at, now);
          const updatedAt = parseTimestampMs(remote.updated_at, createdAt);
          const spokenDurationMs = normalizeSpokenDurationMs(remote.audio_duration_ms ?? undefined);
          const requestContext = normalizeSyncedRequestContext(remote.source);
          const inserted: Transcript = {
            id: remote.client_transcription_id || `cloud-${remote.id}`,
            cloudId: remote.id,
            ...(remote.client_transcription_id
              ? { clientTranscriptionId: remote.client_transcription_id }
              : {}),
            syncedAt: now,
            text: remote.text,
            ...(remote.raw_text ? { originalText: remote.raw_text } : {}),
            createdAt,
            updatedAt,
            ...(spokenDurationMs !== undefined ? { spokenDurationMs } : {}),
            ...(requestContext ? { requestContext } : {}),
            provider: normalizeSyncedProvider(remote.provider),
            status: 'completed',
            retryCount: 0,
          };
          const newIdx = rows.push(inserted) - 1;
          indexRow(inserted, newIdx);
          mutated = true;
        }

        if (mutated) {
          const next =
            removedIndices.size > 0 ? rows.filter((_, idx) => !removedIndices.has(idx)) : rows;
          await StorageService.saveTranscripts(next);
          set({
            transcripts: next,
            ...(removedCurrent ? { currentTranscript: null } : {}),
          });
        }
      });

      if (audioToDelete.length > 0) {
        await Promise.all(
          audioToDelete.map((uri) =>
            deleteAudioBestEffort(uri, 'failed to release tombstoned transcript audio'),
          ),
        );
      }
    },

    markTranscriptionsSynced: async (acks, expectedAccountSwitchEpoch) => {
      if (acks.length === 0) return;
      if (
        expectedAccountSwitchEpoch !== undefined &&
        accountSwitchEpoch !== expectedAccountSwitchEpoch
      ) {
        return;
      }
      await ensureLoaded();
      const byLocalId = new Map(acks.map((ack) => [ack.localId, ack]));
      const orphanedCloudIds: string[] = [];
      await exclusive(async () => {
        if (
          expectedAccountSwitchEpoch !== undefined &&
          accountSwitchEpoch !== expectedAccountSwitchEpoch
        ) {
          return;
        }
        const matchedLocalIds = new Set<string>();
        let mutated = false;
        const next = get().transcripts.map((row) => {
          const ack = byLocalId.get(row.id);
          if (!ack) return row;
          matchedLocalIds.add(row.id);
          mutated = true;
          return {
            ...row,
            cloudId: ack.cloudId,
            clientTranscriptionId: ack.clientTranscriptionId,
            syncedAt: ack.syncedAt,
          };
        });
        for (const ack of acks) {
          if (!matchedLocalIds.has(ack.localId)) {
            orphanedCloudIds.push(ack.cloudId);
          }
        }
        if (orphanedCloudIds.length > 0) {
          queueCloudTranscriptionDeletes(orphanedCloudIds);
        }
        if (mutated) {
          await StorageService.saveTranscripts(next);
          set({ transcripts: next });
        }
      });
      if (orphanedCloudIds.length > 0) {
        requestTranscriptionSync();
      }
    },

    markTranscriptionsRejected: async (localIds, expectedAccountSwitchEpoch) => {
      if (localIds.length === 0) return;
      if (
        expectedAccountSwitchEpoch !== undefined &&
        accountSwitchEpoch !== expectedAccountSwitchEpoch
      ) {
        return;
      }
      await ensureLoaded();
      const rejected = new Set(localIds);
      await exclusive(async () => {
        if (
          expectedAccountSwitchEpoch !== undefined &&
          accountSwitchEpoch !== expectedAccountSwitchEpoch
        ) {
          return;
        }
        let mutated = false;
        const next = get().transcripts.map((row) => {
          if (!rejected.has(row.id) || row.syncRejected) return row;
          mutated = true;
          return { ...row, syncRejected: true };
        });
        if (mutated) {
          await StorageService.saveTranscripts(next);
          set({ transcripts: next });
        }
      });
    },

    dropCloudIdsForAccountLink: async () => {
      await ensureLoaded();
      await exclusive(async () => {
        let mutated = false;
        const next = get().transcripts.map((row) => {
          if (
            row.cloudId === undefined &&
            row.syncedAt === undefined &&
            row.syncRejected === undefined
          ) {
            return row;
          }
          mutated = true;
          const {
            cloudId: _cloudId,
            syncedAt: _syncedAt,
            syncRejected: _syncRejected,
            ...rest
          } = row;
          return rest;
        });
        if (mutated) {
          await StorageService.saveTranscripts(next);
          set({ transcripts: next });
        }
      });
    },

    resetForAccountSwitch: async () => {
      // Clear in-memory state immediately so no caller between the auth transition
      // and the queued storage wipe can observe the previous user's transcripts.
      historyEpoch += 1;
      accountSwitchEpoch += 1;
      const snapshotBeforeClear = get().isLoaded ? get().transcripts : null;
      set({ transcripts: [], currentTranscript: null, isLoaded: false, error: null });
      await exclusive(async () => {
        const stored =
          snapshotBeforeClear ?? (await StorageService.getTranscripts().catch(() => []));
        await StorageService.clearTranscripts();
        set({ transcripts: [], currentTranscript: null, isLoaded: true, error: null });
        const audioToDelete = new Set<string>();
        for (const row of stored) {
          if (row.audioUrl && !activeRetryAudioUris.has(row.audioUrl)) {
            audioToDelete.add(row.audioUrl);
          }
        }
        clearIdleKeyboardRecovery(audioToDelete);
        if (audioToDelete.size > 0) {
          await Promise.all(
            [...audioToDelete].map((uri) =>
              deleteAudioBestEffort(uri, 'failed to release audio on account switch'),
            ),
          );
        }
      });
    },
  };
});
