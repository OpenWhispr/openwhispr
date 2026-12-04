import { isProviderJobActive } from '@/lib/providerJobActivity';
import { APP_GROUP_KEYS, AppGroupStorage } from '../../modules/app-group-storage/src';
import { create } from 'zustand';
import {
  listPendingProviderRecoveryJobs,
  clearKeyboardProviderRecovery,
} from '@/lib/keyboardInferenceRoute';
import { AudioTools } from '../../modules/audio-tools/src';
import { transcribeAndCleanup } from '@/lib/transcribeAndCleanup';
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
import { getErrorMessage } from '@/lib/utils';
import type { KeyboardTone, Transcript, TranscriptionProvider } from '../types';
import { StorageService } from '../services/storage/StorageService';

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
  provider: TranscriptionProvider;
  localOnly?: boolean;
  inferenceRoute?: Transcript['inferenceRoute'];
  cleanupRoute?: Transcript['cleanupRoute'];
  cleanupUnavailable?: string;
  requestContext?: Transcript['requestContext'];
  keyboardTone?: KeyboardTone;
  // The translation target the dictation was recorded with, so a retry translates it too.
  translationTarget?: string;
  jobId?: string;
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
  // Incremented at the start of clearTranscripts() so in-flight keyboard orphan
  // cleanups can tell the history was wiped (or the account switched) mid-flight.
  clearGeneration: number;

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
  clearTranscripts: (options?: { clearMemoryImmediately?: boolean }) => Promise<void>;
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
          const translationTarget =
            job.requestContext === 'keyboard' ? keyboardTranslationTargetFor(job.jobId) : undefined;
          loaded.push({
            ...job.route,
            id: job.jobId,
            jobId: job.jobId,
            text: job.result?.text ?? '',
            originalText: job.result?.text,
            createdAt: now,
            updatedAt: now,
            requestContext: job.requestContext,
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
    clearGeneration: 0,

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
      const newTranscript: Transcript = {
        ...transcript,
        id,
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

        const failedTranscript: Transcript = {
          id,
          text: '',
          createdAt: transcript.createdAt ?? now,
          updatedAt: transcript.createdAt ?? now,
          audioUrl,
          audioFileName: transcript.audioFileName,
          audioMimeType: transcript.audioMimeType,
          duration: transcript.duration,
          provider: transcript.provider,
          ...(transcript.localOnly ? { localOnly: true } : {}),
          inferenceRoute: transcript.inferenceRoute,
          cleanupRoute: transcript.cleanupRoute,
          cleanupUnavailable: transcript.cleanupUnavailable,
          status: 'failed',
          errorMessage: transcript.errorMessage,
          requestContext: transcript.requestContext,
          keyboardTone: transcript.keyboardTone,
          translationTarget: transcript.translationTarget,
          jobId: transcript.jobId,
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
      const tempUris: string[] = [];
      let audioUri = current.audioUrl;
      let fileName = current.audioFileName;
      let mimeType = current.audioMimeType;

      set({ isLoading: true, error: null });
      retainActiveRetryAudio(current.audioUrl);
      try {
        if (provider === 'local' && !isWavAudioFile(current) && AudioTools.isAvailable()) {
          const transcoded = await AudioTools.transcodeToWav(current.audioUrl);
          audioUri = transcoded.uri;
          fileName = `${id}-retry.wav`;
          mimeType = 'audio/wav';
          tempUris.push(transcoded.uri);
        }

        const processed = await transcribeAndCleanup({
          audioUri,
          provider,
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
          requestContext: current.requestContext ?? 'recording',
          // History holds dictations and uploads only; meetings are notes.
          purpose: scope,
          keyboardTone: current.requestContext === 'keyboard' ? current.keyboardTone : undefined,
          // A keyboard Local take never translates: the take must not leave this iPhone.
          translationTarget:
            current.requestContext === 'keyboard' && !current.localOnly
              ? current.translationTarget
              : undefined,
        });

        const updated: Transcript = {
          ...current,
          text: processed.text,
          originalText: processed.originalText,
          duration: processed.transcription.duration,
          provider: processed.transcription.provider,
          inferenceRoute: processed.transcription.inferenceRoute,
          cleanupRoute: processed.transcription.cleanupRoute,
          cleanupUnavailable: processed.transcription.cleanupUnavailable,
          cleanupWarning: processed.transcription.cleanupWarning,
          translatedTo: processed.translatedTo,
          // Retry succeeded: the row is completed and no longer retryable.
          translationTarget: undefined,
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
        await exclusive(async () => {
          const target = get().transcripts.find((t) => t.id === id);
          const transcripts = get().transcripts.filter((t) => t.id !== id);
          await StorageService.saveTranscripts(transcripts);
          await deleteManagedTranscriptAudio(target?.audioUrl);
          set({ transcripts, isLoading: false });
        });
      } catch (error) {
        set({ error: (error as Error).message, isLoading: false });
      }
    },

    setCurrentTranscript: (transcript) => {
      set({ currentTranscript: transcript });
    },

    // Erases the whole history: Privacy & Data's Clear history, and when another account signs in
    // on this device. Storage is read inside the queue rather than loaded into the store first, so
    // a cold store never shows the rows it is erasing. Interrupted provider jobs and undelivered
    // keyboard transcripts go too; jobs still running, the keyboard's own active job and audio a
    // retry is using are left to their owners.
    clearTranscripts: async (options) => {
      const inMemoryBeforeClear = get().transcripts;
      set((state) => ({
        clearGeneration: state.clearGeneration + 1,
        ...(options?.clearMemoryImmediately
          ? { transcripts: [], currentTranscript: null }
          : undefined),
      }));
      try {
        await exclusive(async () => {
          set({ isLoading: true, error: null });
          // Stored rows are read best-effort, so corrupted storage can still be cleared; rows only
          // in memory count too, so none of their audio is left behind.
          const fromStorage = await StorageService.getTranscripts().catch((): Transcript[] => []);
          const stored = [...fromStorage, ...inMemoryBeforeClear, ...get().transcripts];
          await StorageService.clearTranscripts();
          set({ transcripts: [], currentTranscript: null, isLoaded: true });

          try {
            const audioToDelete = new Set<string>();
            for (const row of stored) {
              if (row.audioUrl && !activeRetryAudioUris.has(row.audioUrl)) {
                audioToDelete.add(row.audioUrl);
              }
            }

            // Only treat keyboard_recording_job_id as live while a handoff or capture is active;
            // a finished handoff leaves the id behind until the keyboard consumes or relaunches.
            let activeKeyboardJobId: string | null = null;
            try {
              const handoffActive =
                useHandoffStore.getState().isActive ||
                AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_ACTIVE) === '1';
              activeKeyboardJobId = handoffActive
                ? AppGroupStorage.getItem(APP_GROUP_KEYS.KEYBOARD_RECORDING_JOB_ID)
                : null;
            } catch (cleanupError) {
              if (__DEV__) {
                console.warn('[transcripts] failed to read active keyboard job:', cleanupError);
              }
            }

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

            // Drop idle orphaned raw and undelivered pending transcripts so neither orphanPoll nor
            // the keyboard can resurface or paste them after history is cleared or accounts switch.
            try {
              const orphanJobId = AppGroupStorage.getItem(
                APP_GROUP_KEYS.KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID,
              );
              if (!activeKeyboardJobId || orphanJobId !== activeKeyboardJobId) {
                AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ORPHANED_RAW_TRANSCRIPT);
                AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID);
                AppGroupStorage.removeItem(
                  APP_GROUP_KEYS.KEYBOARD_ORPHANED_TRANSCRIPT_CLEANED_JOB_ID,
                );
              }
              const pendingJobId = AppGroupStorage.getItem(
                APP_GROUP_KEYS.KEYBOARD_PENDING_TRANSCRIPT_JOB_ID,
              );
              if (!activeKeyboardJobId || pendingJobId !== activeKeyboardJobId) {
                AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_PENDING_TRANSCRIPT);
                AppGroupStorage.removeItem(APP_GROUP_KEYS.KEYBOARD_PENDING_TRANSCRIPT_JOB_ID);
              }
            } catch (cleanupError) {
              if (__DEV__) {
                console.warn('[transcripts] failed to clear keyboard slots:', cleanupError);
              }
            }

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
      } catch (error) {
        set({
          error: getErrorMessage(error, 'Failed to clear transcription history'),
          isLoading: false,
        });
        throw error;
      }
    },
  };
});
