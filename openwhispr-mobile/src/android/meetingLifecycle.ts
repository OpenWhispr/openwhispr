import { notesRepository } from '@/android/shared/data';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { getMeetingTranscriptionId } from '@/android/shared/lib/notes/meetingTranscriptionId';
import { getPreferredTranscriptionLanguage } from '@/android/shared/lib/transcriptionLanguage';
import type { MeetingLifecycle } from '@/android/store/createNotesStore';
import { createLocalMeetingContext } from './localMeetingContext';
import { createCloudMeetingContext } from './cloudMeetingContext';
import { meetingOnDevice } from './meetingRouting';
import { dlog, newRunId, startTimer } from '@/android/lib/debugLog';
import { setMeetingDebugRun } from './meetingModels';
import { clearLiveMeetingClean, isLiveMeetingClean } from './liveMeetingCheckpoint';
import type { RealtimeUtterance } from '@/android/shared/services/transcription/realtimeEvents';
import type { LiveSpeakerResult } from './liveSpeakers/live';

const MAX_TAIL_RECOVERY_MS = 180_000;

const latestRetryAttempts = new Map<string, symbol>();

export const androidMeetingLifecycle: MeetingLifecycle = {
  createContext: createLocalMeetingContext,
  // Any meeting model will do; which one is on the phone is the notes store's readiness check.
  canUseLocalAsr: () => {
    const { meetingSpeechModels } =
      require('@/android/speechSelection') as typeof import('@/android/speechSelection');
    return meetingSpeechModels().length > 0;
  },
  deferMissingModelRecovery: true,
  localGenerationOptions: (checkpoint) => ({ checkpoint }),
  async retryTranscription(note, get) {
    const noteId = note.id;
    const user = useAuthStore.getState().user;
    const attemptKey = JSON.stringify([user?.id ?? null, noteId]);
    const attempt = Symbol();
    // A newer Local or Cloud retry invalidates callbacks from older uploads.
    latestRetryAttempts.set(attemptKey, attempt);
    const run = newRunId('m');
    setMeetingDebugRun(run);
    const elapsed = startTimer();
    const onPhone = !!note.isPrivate || meetingOnDevice();
    // A key saved for meetings transcribes the recording too, signed in or not, and spends no
    // OpenWhispr words; without one it goes to OpenWhispr Cloud, which needs an account.
    const { meetingKey, meetingKeyFileRoute } =
      require('./providers/liveMeeting') as typeof import('./providers/liveMeeting');
    const keyRoute = onPhone || !meetingKey() ? null : await meetingKeyFileRoute();
    dlog.info('meet', 'retry', {
      run,
      mode: onPhone ? 'local' : keyRoute ? 'own_key' : 'cloud',
      private: !!note.isPrivate,
    });
    if (onPhone) {
      await get().runMeetingPipeline(
        noteId,
        note.sourceFile,
        note.expectedSpeakerCount ?? undefined,
      );
      return;
    }
    if (!keyRoute && (!user || user.isAnonymous))
      throw new Error('Sign in to retry this meeting with Cloud.');
    const context = createCloudMeetingContext(noteId);
    try {
      context?.checkpoint();
      get().transitionStatus(noteId, 'transcribing');
      const { TranscriptionService } =
        require('@/android/transcription/TranscriptionService') as typeof import('@/android/transcription/TranscriptionService');
      const { retryLines } =
        require('./liveSpeakers/retrySpeakers') as typeof import('./liveSpeakers/retrySpeakers');
      const { saveLiveSpeakers, runSpeakerPass } =
        require('./liveSpeakers/session') as typeof import('./liveSpeakers/session');
      const { whenLinesSaved, forgetLinesSaved } =
        require('./liveSpeakers/whenSaved') as typeof import('./liveSpeakers/whenSaved');
      const { AndroidDictation } =
        require('../../modules/android-dictation/src') as typeof import('../../modules/android-dictation/src');
      const FileSystem =
        require('expo-file-system/legacy') as typeof import('expo-file-system/legacy');

      const savedSegments = notesRepository.getSegments(noteId);
      const nonEmptySaved = savedSegments.filter((seg) => seg.text.trim());
      const wasLiveClean = nonEmptySaved.length > 0 && isLiveMeetingClean(noteId);

      // Fast path for a clean live meeting interrupted mid-recording: keep all checkpointed turns
      // & speaker labels intact and transcribe only the short tail after the last saved turn.
      let fastRecovered: { utterances: RealtimeUtterance[]; result: LiveSpeakerResult } | null =
        null;
      if (wasLiveClean && AndroidDictation?.sliceMeetingWav) {
        const lastEndMs = Math.max(0, ...nonEmptySaved.map((seg) => seg.endMs));
        let tailUri: string | null = null;
        try {
          const sliced = await AndroidDictation.sliceMeetingWav(
            note.sourceFile,
            lastEndMs,
            MAX_TAIL_RECOVERY_MS,
          );
          tailUri = sliced.tailUri;
          if (sliced.durationMs > 0 && sliced.durationMs - lastEndMs <= MAX_TAIL_RECOVERY_MS) {
            const labels: Record<string, string> = {};
            const spans: LiveSpeakerResult['spans'] = {};
            const utterances: RealtimeUtterance[] = nonEmptySaved.map((seg, index) => {
              const itemId = `checkpoint-${noteId}-${index}`;
              if (seg.speakerLabel) labels[itemId] = seg.speakerLabel;
              spans[itemId] = {
                itemId,
                startMs: seg.startMs,
                endMs: seg.endMs,
                estimated: false,
                providerSpeaker: null,
              };
              return { itemId, text: seg.text, startMs: seg.startMs, endMs: seg.endMs };
            });
            if (tailUri) {
              let tailText = '';
              try {
                const tailResult = await TranscriptionService.transcribe({
                  audioUri: tailUri,
                  ...(keyRoute
                    ? { provider: 'byok' as const, inferenceRoute: keyRoute }
                    : { provider: 'cloud' as const }),
                  requestContext: 'file',
                  purpose: 'meeting',
                  clientTranscriptionId: `${getMeetingTranscriptionId(notesRepository, noteId)}:tail`,
                  signal: context?.signal,
                  fileName: `meeting-${noteId}-tail.wav`,
                  mimeType: 'audio/wav',
                  language: getPreferredTranscriptionLanguage(),
                });
                context?.checkpoint();
                tailText = tailResult.text.trim();
              } catch (tailUploadError) {
                const status = (tailUploadError as { status?: number })?.status;
                const detail = String(
                  (tailUploadError as { body?: unknown; message?: unknown })?.body ??
                    (tailUploadError as { message?: unknown })?.message ??
                    '',
                );
                // When the few seconds after the last checkpointed turn contain only room silence,
                // `/api/transcribe` returns 422 UNPROCESSABLE_AUDIO — keep all saved turns without
                // re-uploading the entire 30–120 minute recording.
                if (status === 422 && detail.includes('UNPROCESSABLE_AUDIO')) {
                  context?.checkpoint();
                  tailText = '';
                } else {
                  throw tailUploadError;
                }
              }
              if (tailText) {
                const endMs = Math.max(lastEndMs + 500, Math.round(sliced.durationMs));
                const itemId = `checkpoint-${noteId}-tail`;
                spans[itemId] = {
                  itemId,
                  startMs: lastEndMs,
                  endMs,
                  estimated: true,
                  providerSpeaker: null,
                };
                utterances.push({ itemId, text: tailText, startMs: lastEndMs, endMs });
              }
            }
            fastRecovered = {
              utterances,
              result: { labels, spans, providerLabelled: false },
            };
          } else if (sliced.durationMs - lastEndMs > MAX_TAIL_RECOVERY_MS) {
            clearLiveMeetingClean(noteId);
          }
        } catch (tailError) {
          if ((tailError as { name?: string })?.name === 'AbortError') throw tailError;
          // Fall back to full-recording transcription below if tail slicing/upload fails.
          fastRecovered = null;
        } finally {
          if (tailUri) {
            await FileSystem.deleteAsync(tailUri, { idempotent: true }).catch(() => undefined);
          }
        }
      }

      let lines: { utterances: RealtimeUtterance[]; result: LiveSpeakerResult };
      let providerTurnsCount = 0;
      if (fastRecovered) {
        lines = fastRecovered;
      } else {
        const result = await TranscriptionService.transcribe({
          audioUri: note.sourceFile,
          ...(keyRoute
            ? { provider: 'byok' as const, inferenceRoute: keyRoute }
            : { provider: 'cloud' as const }),
          requestContext: 'file',
          purpose: 'meeting',
          clientTranscriptionId: getMeetingTranscriptionId(notesRepository, noteId),
          signal: context?.signal,
          fileName: `meeting-${noteId}.wav`,
          mimeType: 'audio/wav',
          language: getPreferredTranscriptionLanguage(),
        });
        context?.checkpoint();
        if (!result.text.trim()) throw new Error('No speech found in the recording.');
        providerTurnsCount = result.turns?.length ?? 0;
        // The saved lines' speakers carry over to the new transcript (retrySpeakers.ts).
        lines = retryLines({
          noteId,
          text: result.text,
          durationMs: Math.max(0, result.duration * 1000),
          turns: result.turns,
          saved: savedSegments,
          knownLabels: notesRepository.getSpeakers(noteId).map((speaker) => speaker.speakerLabel),
        });
      }
      const seconds =
        Math.max(0, ...lines.utterances.map((utterance) => utterance.endMs ?? 0)) / 1000;
      whenLinesSaved(noteId, () =>
        saveLiveSpeakers(noteId, lines.utterances, seconds, lines.result),
      );
      try {
        await get().finalizeCloudMeeting(noteId, lines.utterances, seconds);
        clearLiveMeetingClean(noteId);
      } finally {
        forgetLinesSaved(noteId);
      }
      dlog.info('meet', 'save', {
        run,
        ok: true,
        segments: lines.utterances.length,
        labelled: Object.keys(lines.result.labels).length,
        turns: providerTurnsCount,
        seconds: Math.round(seconds),
        ms: elapsed(),
      });
      // Lines the saved transcript missed get their speaker from the recording, after the note
      // opens (minutes for a long meeting), as a live meeting's do. Not when no line has a time
      // of its own (nothing was saved before): guessed times would guess the speakers too.
      const placed = Object.values(lines.result.spans).some((span) => !span.estimated);
      if (placed)
        runSpeakerPass(
          { noteId, utterances: lines.utterances, elapsedSeconds: seconds, result: lines.result },
          {
            isCurrent: () => {
              const current = notesRepository.getNoteById(noteId);
              return (
                latestRetryAttempts.get(attemptKey) === attempt &&
                (useAuthStore.getState().user?.id ?? null) === (user?.id ?? null) &&
                !!current &&
                !current.deletedAt
              );
            },
          },
        ).catch((error: unknown) => dlog.failure('meet', 'speakers', error, { run }));
    } catch (error) {
      dlog.failure('meet', 'save', error, { run, ok: false, ms: elapsed() });
      const restoreRetry = () => {
        if (latestRetryAttempts.get(attemptKey) !== attempt) return;
        if (notesRepository.getTranscriptionStatus(noteId) === 'transcribing')
          get().transitionStatus(noteId, 'failed');
      };
      if (context.ownsSavedNote()) restoreRetry();
      else context.recoverInterruptedNoteWhenOwnerReturns(note.sourceFile, restoreRetry);
      throw error;
    } finally {
      context?.dispose();
    }
  },
};
