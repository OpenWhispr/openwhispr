import React, { useCallback, useEffect, useRef, useState } from 'react';
import { PermissionsAndroid } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { usePreventRemove } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { MeetingSetup, StartingView } from './MeetingSetup';
import { meetingRoute } from './meetingRouting';
import { requestMeetingSheet, type MeetingStartNotice } from '@/android/notes/meetingSheetRequest';
import { useMeetingCalendar } from '@/android/shared/hooks/useMeetingCalendar';
import { createCloudMeetingContext } from './cloudMeetingContext';
import { useCloudMeeting, CloudMeetingFinishError } from './useCloudMeeting';
import {
  createLiveMeetingCheckpointer,
  getPersistentCloudRuntime,
  setActiveCloudCapture,
  setBackgroundNotificationStopHandler,
  updateActiveCloudDraft,
  updateActiveCloudSnapshot,
  useActiveMeetingStore,
  type ActiveCloudCapture,
} from './activeMeetingStore';
import { CloudMeetingRecording } from '@/components/notes/CloudMeetingRecording.android';
import { notesRepository } from '@/android/shared/data';
import { useNotesStore } from '@/android/store/useNotesStore';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { useSuperwallGate } from '@/android/shared/hooks/useSuperwallGate';
import { SUPERWALL_PLACEMENTS } from '@/android/shared/lib/superwall';
import { meetingAudioDirectory } from '@/lib/meetingAudioStorage';
import { canTransition } from '@/android/shared/lib/diarization/transcriptionStatus';
import { getPreferredTranscriptionLanguage } from '@/android/shared/lib/transcriptionLanguage';
import { Sentry } from '@/android/lib/sentry';
import { mapUtterancesToSegments } from '@/android/shared/lib/notes/cloudMeetingSegments';
import { setCloudFinish } from './notes/cloudFinishStore';
import { runSpeakerPass, saveLiveSpeakers } from './liveSpeakers/session';
import { forgetLinesSaved, whenLinesSaved } from './liveSpeakers/whenSaved';
import { prefetchSpeakerModel } from './liveSpeakers/speakerModel';
import type { TranscriptionStatus } from '@/android/types';
import { dlog, newRunId } from '@/android/lib/debugLog';
import { setMeetingDebugRun } from './meetingModels';
import { AndroidDictation } from '../../modules/android-dictation/src';

type Phase = 'prompt' | 'recording' | 'cancelling' | 'cancel-failed';

/** Names the meeting for the debug log, here and in the native capture service. */
function startMeetingRun(): string {
  const run = newRunId('m');
  setMeetingDebugRun(run);
  try {
    AndroidDictation?.setMeetingRun?.(run);
  } catch {
    /* The log must never break a meeting. */
  }
  return run;
}

/**
 * Whether the signed-in account is on a paid plan, which has every cloud word and so meets no
 * paywall. Read for this account: right after a sign-in the store may hold nothing for it yet, and
 * Superwall, which learns the plan a moment later, would show the out-of-words paywall to a
 * paying account.
 */
async function onPaidPlan(): Promise<boolean> {
  try {
    const { useUsageStore, getUsageOwnerKey } =
      require('./store/useUsageStore') as typeof import('./store/useUsageStore');
    const owner = getUsageOwnerKey();
    if (!owner) return false;
    const held = useUsageStore.getState();
    if (held.usage && held.ownerKey === owner) return held.usage.isSubscribed;
    const result = await held.load(true);
    if (result.status === 'loaded') return result.usage.isSubscribed;
    return await new Promise<boolean>((resolve) => {
      let unsubscribe = () => {};
      const timer = setTimeout(() => settle(false), USAGE_WAIT_MS);
      function settle(paid: boolean) {
        clearTimeout(timer);
        unsubscribe();
        resolve(paid);
      }
      const check = (state: ReturnType<typeof useUsageStore.getState>) => {
        if (state.usage && state.ownerKey === owner) settle(state.usage.isSubscribed);
        else if (!state.isLoading) settle(false);
      };
      unsubscribe = useUsageStore.subscribe(check);
      check(useUsageStore.getState());
    });
  } catch {
    return false;
  }
}

const USAGE_WAIT_MS = 5000;

/** Android live meetings (OpenWhispr Cloud or a key); survives tab and screen navigation. */
export function CloudMeetingScreen(): React.JSX.Element {
  const { t } = useTranslation('android');
  const params = useLocalSearchParams<{
    folderId?: string;
    spaceId?: string;
    eventId?: string;
    autostart?: string;
  }>();

  const heldAtMount = useActiveMeetingStore.getState().capture;
  const [phase, setPhase] = useState<Phase>(() => (heldAtMount ? 'recording' : 'prompt'));
  const [starting, setStarting] = useState(false);
  const [noteId, setNoteId] = useState<number | undefined>(() => heldAtMount?.noteId);
  const [rawNotes, setRawNotesState] = useState<string>(() => heldAtMount?.rawNotes ?? '');
  const [exitToNote, setExitToNote] = useState<number | null>(null);

  const focused = useRef(true);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    prefetchSpeakerModel().catch(() => undefined);
  }, []);

  const generation = useRef(0);
  const busy = useRef(false);
  const finishing = useRef(false);
  const autoStartConsumed = useRef(false);
  const capture = useRef<ActiveCloudCapture | null>(heldAtMount);
  const raw = useRef(rawNotes);
  raw.current = rawNotes;
  const lastSaved = useRef(heldAtMount?.lastSavedRawNotes ?? '');

  const setRawNotes = useCallback((value: string) => {
    raw.current = value;
    setRawNotesState(value);
    updateActiveCloudDraft(value);
  }, []);

  const { register } = useSuperwallGate();
  const { calendarEvents, setSelectedCalendarEventId, selectedMeetingContext } =
    useMeetingCalendar(phase);
  const pickedEventId = params.eventId ? Number(params.eventId) : null;
  const place = {
    folderId: params.folderId ? Number(params.folderId) : undefined,
    spaceId: params.spaceId ? Number(params.spaceId) : undefined,
    eventId: pickedEventId ?? undefined,
  };
  useEffect(() => {
    if (pickedEventId != null && calendarEvents.some((event) => event.id === pickedEventId))
      setSelectedCalendarEventId(pickedEventId);
  }, [pickedEventId, calendarEvents, setSelectedCalendarEventId]);
  const meetingContext = useRef(selectedMeetingContext);
  meetingContext.current = selectedMeetingContext;

  const cloud = useCloudMeeting({
    enabled: phase === 'recording',
    language: getPreferredTranscriptionLanguage(),
    noteId,
    keepAliveOnUnmount: true,
  });
  const {
    cancel: cancelCloud,
    stop: stopCloud,
    elapsedSeconds: cloudElapsed,
    status: cloudStatus,
    utterances: cloudUtterances,
    speakerLabels: cloudSpeakerLabels,
    speakerResult: cloudSpeakerResult,
  } = cloud;

  // Fallback store sync when `useCloudMeeting` is mocked in unit tests (in production,
  // `PersistentCloudRuntime` already updates `activeMeetingStore` directly).
  useEffect(() => {
    const activeRun = capture.current;
    if (phase !== 'recording' || !activeRun) return;
    if (getPersistentCloudRuntime(activeRun.noteId)) return;
    updateActiveCloudSnapshot({
      status: cloud.status,
      error: cloud.error ?? null,
      partialText: cloud.partialText ?? '',
      utterances: cloud.utterances,
      elapsedSeconds: cloud.elapsedSeconds,
      speakerLabels: cloud.speakerLabels ?? {},
      stopRequested: cloud.stopRequested,
    });
  }, [
    phase,
    cloud.status,
    cloud.error,
    cloud.partialText,
    cloud.utterances,
    cloud.elapsedSeconds,
    cloud.speakerLabels,
    cloud.stopRequested,
  ]);

  const markFailed = useCallback((id: number) => {
    const status = notesRepository.getNoteById(id)?.transcriptionStatus;
    if (status != null && canTransition(status as TranscriptionStatus, 'failed'))
      useNotesStore.getState().transitionStatus(id, 'failed');
  }, []);

  const saveRaw = useCallback((run: ActiveCloudCapture) => {
    const latestText = mounted.current ? raw.current : run.rawNotes;
    if (
      useActiveMeetingStore.getState().capture !== run ||
      !run.context.ownsNote() ||
      latestText === run.lastSavedRawNotes
    )
      return;
    useNotesStore.getState().updateNote(run.noteId, { content: latestText });
    lastSaved.current = latestText;
    updateActiveCloudDraft(latestText, latestText);
  }, []);

  const cancel = useCallback(
    async (run: ActiveCloudCapture | null, leave = false, why = 'cancel'): Promise<void> => {
      if (!run || useActiveMeetingStore.getState().capture !== run) return;
      dlog.info('meet', 'stop', { run: run.run, reason: why, cloud: true });
      let draftError: unknown;
      try {
        saveRaw(run);
      } catch (error) {
        draftError = error;
      }
      run.disposeGuards?.();
      run.checkpointer.flushNow();
      run.checkpointer.dispose(true);
      capture.current = null;
      setActiveCloudCapture(null);
      setBackgroundNotificationStopHandler(null);
      const request = generation.current;
      if (mounted.current) setPhase('cancelling');
      try {
        if (mounted.current) {
          await cancelCloud();
        } else {
          await getPersistentCloudRuntime(run.noteId)?.cancel();
        }
        if (draftError) throw draftError;
        const ownsSaved = run.context.ownsSavedNote();
        if (ownsSaved) markFailed(run.noteId);
        else
          run.context.recoverInterruptedNoteWhenOwnerReturns(run.sourceFile, () =>
            markFailed(run.noteId),
          );
        dlog.info('meet', 'cancelled', { run: run.run, saved: ownsSaved });
        if (mounted.current && !capture.current) {
          setPhase('prompt');
          if (leave && focused.current && ownsSaved && generation.current === request)
            setExitToNote(run.noteId);
        }
        run.context.dispose();
      } catch (error) {
        dlog.failure('meet', 'cancel_failed', error, { run: run.run });
        Sentry.captureException(error);
        if (mounted.current && !capture.current && run.context.ownsSavedNote()) {
          capture.current = run;
          setActiveCloudCapture(run);
          setPhase('cancel-failed');
        } else {
          run.context.recoverInterruptedNoteWhenOwnerReturns(run.sourceFile, () =>
            markFailed(run.noteId),
          );
          run.context.dispose();
          if (mounted.current && !capture.current) {
            setRawNotesState('');
            setPhase('prompt');
          }
        }
      }
    },
    [cancelCloud, markFailed, saveRaw],
  );

  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;

  /** Cancels only a pending setup/permission/paywall start; an active recording survives blur. */
  const abandonPendingStart = useCallback(() => {
    generation.current += 1;
    busy.current = false;
    if (mounted.current) setStarting(false);
  }, []);

  const invalidateActiveOrPending = useCallback(
    (why: string) => {
      abandonPendingStart();
      cancelRef
        .current(useActiveMeetingStore.getState().capture, false, why)
        .catch(Sentry.captureException);
    },
    [abandonPendingStart],
  );

  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      const held = useActiveMeetingStore.getState().capture;
      if (held && held !== capture.current) {
        capture.current = held;
        lastSaved.current = held.lastSavedRawNotes;
        setRawNotesState(held.rawNotes);
        setNoteId(held.noteId);
        setPhase('recording');
      }
      return () => {
        focused.current = false;
        const active = capture.current;
        if (active) {
          // Navigating away keeps the meeting recording in the background; flush drafts & lines.
          try {
            saveRaw(active);
          } catch (error) {
            Sentry.captureException(error);
          }
          active.checkpointer.flushNow();
          return;
        }
        abandonPendingStart();
      };
    }, [abandonPendingStart, saveRaw]),
  );

  // While on the setup prompt (no active capture yet), account/mode/destination changes abort start.
  useEffect(() => {
    const auth = useAuthStore.subscribe((state, previous) => {
      if (state.user?.id !== previous.user?.id || state.sessionCookie !== previous.sessionCookie) {
        if (!useActiveMeetingStore.getState().capture) invalidateActiveOrPending('account_change');
      }
    });
    const mode = useProcessingModeStore.subscribe((state, previous) => {
      if (state.activeMode !== previous.activeMode) {
        if (!useActiveMeetingStore.getState().capture) invalidateActiveOrPending('mode_change');
      }
    });
    return () => {
      auth();
      mode();
    };
  }, [invalidateActiveOrPending]);

  useEffect(() => {
    if (!useActiveMeetingStore.getState().capture) abandonPendingStart();
  }, [params.folderId, params.spaceId, abandonPendingStart]);

  useEffect(() => {
    const run = capture.current;
    if (phase !== 'recording' || !run) return;
    const timer = setTimeout(() => {
      try {
        saveRaw(run);
      } catch (error) {
        Sentry.captureException(error);
      }
    }, 800);
    return () => clearTimeout(timer);
  }, [rawNotes, phase, saveRaw]);

  const finish = useCallback(
    async (why = 'user_stop'): Promise<void> => {
      const run = capture.current ?? useActiveMeetingStore.getState().capture;
      if (!run || !run.context.ownsNote() || finishing.current) return;
      finishing.current = true;
      dlog.info('meet', 'stop', { run: run.run, reason: why, cloud: true });
      const identity = useAuthStore.getState();
      const owned = () => {
        const current = useAuthStore.getState();
        return (
          run.context.ownsNote() &&
          current.user?.id === identity.user?.id &&
          current.sessionCookie === identity.sessionCookie
        );
      };
      let draftSaved = true;
      try {
        saveRaw(run);
      } catch (error) {
        draftSaved = false;
        Sentry.captureException(error);
      }
      const draft = mounted.current ? raw.current : run.rawNotes;
      const storeSnapshot = useActiveMeetingStore.getState();
      const elapsed = mounted.current ? cloudElapsed : storeSnapshot.elapsedSeconds;
      const liveError = (mounted.current ? cloudStatus : storeSnapshot.status) === 'error';
      const currentUtterances = mounted.current ? cloudUtterances : storeSnapshot.utterances;
      const currentSpeakerLabels = mounted.current
        ? cloudSpeakerLabels
        : storeSnapshot.speakerLabels;

      run.disposeGuards?.();
      run.checkpointer.flushNow();
      run.checkpointer.dispose(true);
      setBackgroundNotificationStopHandler(null);

      try {
        const status = notesRepository.getNoteById(run.noteId)?.transcriptionStatus;
        if (status != null && canTransition(status as TranscriptionStatus, 'transcribing'))
          useNotesStore.getState().transitionStatus(run.noteId, 'transcribing');
        if (currentUtterances.length > 0)
          notesRepository.replaceSegments(
            run.noteId,
            mapUtterancesToSegments(currentUtterances, elapsed).map((segment, index) => ({
              ...segment,
              noteId: run.noteId,
              speakerLabel: currentSpeakerLabels?.[currentUtterances[index].itemId] ?? null,
            })),
          );
      } catch (error) {
        Sentry.captureException(error);
      }

      const heldRuntime = getPersistentCloudRuntime(run.noteId);
      const stopPromise = mounted.current
        ? stopCloud()
        : (heldRuntime?.stop() ?? Promise.resolve(currentUtterances));

      const stopping = stopPromise.then(
        (utterances) => ({ utterances, interrupted: null as Error | null }),
        (error: unknown) => ({
          utterances:
            error instanceof CloudMeetingFinishError ? error.utterances : currentUtterances,
          interrupted: error instanceof Error ? error : new Error(String(error)),
        }),
      );

      capture.current = null;
      setActiveCloudCapture(null);
      setCloudFinish(run.noteId, { stage: 'saving' });
      if (mounted.current) {
        setPhase('prompt');
        if (focused.current) setExitToNote(run.noteId);
      }

      const abandon = () => {
        setCloudFinish(run.noteId, null);
        run.context.recoverInterruptedNoteWhenOwnerReturns(run.sourceFile, () =>
          markFailed(run.noteId),
        );
        run.context.dispose();
        finishing.current = false;
      };
      const settle = async (): Promise<void> => {
        const { utterances, interrupted } = await stopping;
        if (!owned()) return abandon();
        setCloudFinish(run.noteId, { stage: 'finishing' });
        const fallbackSpeakerResult =
          currentSpeakerLabels && Object.keys(currentSpeakerLabels).length > 0
            ? { labels: currentSpeakerLabels, spans: {}, providerLabelled: false }
            : null;
        const runtimeSpeakerResult =
          (mounted.current ? cloudSpeakerResult?.() : null) ??
          heldRuntime?.speakerResult() ??
          fallbackSpeakerResult;
        try {
          if (!draftSaved) {
            useNotesStore.getState().updateNote(run.noteId, { content: draft });
            draftSaved = true;
          }
          if (runtimeSpeakerResult)
            whenLinesSaved(run.noteId, () =>
              saveLiveSpeakers(run.noteId, utterances, elapsed, runtimeSpeakerResult),
            );
          await useNotesStore.getState().finalizeCloudMeeting(run.noteId, utterances, elapsed, {
            incomplete: interrupted !== null || liveError,
          });
          dlog.info('meet', 'save', {
            run: run.run,
            ok: true,
            segments: utterances.length,
            seconds: elapsed,
            incomplete: interrupted !== null || liveError,
          });
        } catch (error) {
          dlog.failure('meet', 'save', error, {
            run: run.run,
            ok: false,
            segments: utterances.length,
          });
          forgetLinesSaved(run.noteId);
          if (!owned()) return abandon();
          Sentry.captureException(error);
          finishing.current = false;
          setCloudFinish(run.noteId, {
            stage: 'failed',
            retry: () => {
              settle().catch(Sentry.captureException);
            },
          });
          return;
        }
        if (!owned()) return abandon();
        forgetLinesSaved(run.noteId);
        const speakers =
          (mounted.current ? cloudSpeakerResult?.() : null) ?? heldRuntime?.speakerResult() ?? null;
        if (speakers) {
          runSpeakerPass(
            { noteId: run.noteId, utterances, elapsedSeconds: elapsed, result: speakers },
            {
              isCurrent: () => {
                const current = useAuthStore.getState();
                const note = notesRepository.getNoteById(run.noteId);
                return (
                  current.user?.id === identity.user?.id &&
                  current.sessionCookie === identity.sessionCookie &&
                  !!note &&
                  !note.deletedAt
                );
              },
            },
          ).catch(Sentry.captureException);
        }
        setCloudFinish(run.noteId, null);
        run.context.dispose();
        finishing.current = false;
      };
      await settle();
    },
    [
      stopCloud,
      cloudElapsed,
      cloudStatus,
      cloudUtterances,
      cloudSpeakerLabels,
      cloudSpeakerResult,
      saveRaw,
      markFailed,
    ],
  );

  const finishRef = useRef(finish);
  finishRef.current = finish;

  useEffect(() => {
    if (useActiveMeetingStore.getState().capture) {
      setBackgroundNotificationStopHandler(() => {
        finishRef.current('notification_stop').catch(Sentry.captureException);
      });
    }
  }, [phase]);

  const begin = async () => {
    if (
      !focused.current ||
      busy.current ||
      capture.current ||
      useActiveMeetingStore.getState().capture ||
      phase !== 'prompt'
    )
      return;
    autoStartConsumed.current = true;
    busy.current = true;
    setStarting(true);
    const request = ++generation.current;
    const identity = useAuthStore.getState();
    const mode = useProcessingModeStore.getState().activeMode;
    const current = () =>
      focused.current &&
      generation.current === request &&
      useAuthStore.getState().user?.id === identity.user?.id &&
      useAuthStore.getState().sessionCookie === identity.sessionCookie &&
      useProcessingModeStore.getState().activeMode === mode;
    let launched = false;
    let sentBack = false;
    const back = (notice: MeetingStartNotice | null) => {
      sentBack = true;
      requestMeetingSheet(notice, place);
    };
    try {
      const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO);
      if (!current()) return;
      if (granted !== PermissionsAndroid.RESULTS.GRANTED) {
        back('mic');
        return;
      }
      const feature = () => {
        if (!current() || launched) return;
        launched = true;
        let created: number | undefined;
        try {
          const directory = meetingAudioDirectory();
          if (!directory) throw new Error('Meeting audio storage is unavailable.');
          const note = useNotesStore.getState().createMeetingNote({
            folderId: params.folderId ? Number(params.folderId) : undefined,
            spaceId: params.spaceId ? Number(params.spaceId) : undefined,
            diarizationEnabled: false,
            calendarEventId: meetingContext.current?.calendarEventId ?? null,
            title: meetingContext.current?.title ?? null,
            participants: meetingContext.current?.participants ?? null,
          });
          created = note.id;
          const sourceFile = `${directory}meeting-${note.id}.wav`;
          notesRepository.updateNoteMeta(note.id, { sourceFile });
          const context = createCloudMeetingContext(note.id);
          const checkpointer = createLiveMeetingCheckpointer(note.id, {
            canWrite: () => context.ownsNote(),
          });
          const run: ActiveCloudCapture = {
            noteId: note.id,
            sourceFile,
            context,
            run: startMeetingRun(),
            title: meetingContext.current?.title ?? note.title ?? null,
            peopleCount: meetingContext.current?.participants?.length,
            place,
            rawNotes: note.content,
            lastSavedRawNotes: note.content,
            checkpointer,
          };
          // Store-level guards stay active even while CloudMeetingScreen is unmounted across tabs.
          const unsubAuth = useAuthStore.subscribe((state, previous) => {
            if (
              state.user?.id !== previous.user?.id ||
              state.sessionCookie !== previous.sessionCookie
            ) {
              cancelRef.current(run, false, 'account_change').catch(Sentry.captureException);
            }
          });
          const unsubMode = useProcessingModeStore.subscribe((state, previous) => {
            if (state.activeMode !== previous.activeMode) {
              cancelRef.current(run, false, 'mode_change').catch(Sentry.captureException);
            }
          });
          const onContextAbort = () => {
            cancelRef.current(run, false, 'context_lost').catch(Sentry.captureException);
          };
          context.signal.addEventListener('abort', onContextAbort, { once: true });
          run.disposeGuards = () => {
            unsubAuth();
            unsubMode();
            context.signal.removeEventListener('abort', onContextAbort);
          };

          dlog.info('meet', 'start', { run: run.run, cloud: true, why: meetingRoute() });
          capture.current = run;
          setActiveCloudCapture(run);
          setBackgroundNotificationStopHandler(() => {
            finishRef.current('notification_stop').catch(Sentry.captureException);
          });
          lastSaved.current = note.content;
          setRawNotesState(note.content);
          setNoteId(note.id);
          finishing.current = false;
          setPhase('recording');
        } catch (error) {
          dlog.failure('meet', 'start_failed', error, { cloud: true });
          if (created != null && current()) useNotesStore.getState().deleteNote(created);
          Sentry.captureException(error);
          if (current()) back('failed');
        }
      };
      if (meetingRoute() !== 'cloud' || (await onPaidPlan())) feature();
      else {
        const allowed = await register({
          placement: SUPERWALL_PLACEMENTS.meetingRecordStart,
          params: { expectedSpeakerCount: 0, cloud: true },
          requiresAccount: false,
          feature,
        });
        if (!allowed && !launched && current()) back(null);
      }
    } catch (error) {
      Sentry.captureException(error);
      if (current()) back('failed');
    } finally {
      if (current()) {
        busy.current = false;
        setStarting(false);
      }
      if (!launched && !sentBack && !current() && focused.current && !capture.current) back(null);
    }
  };

  useEffect(() => {
    const activeRun = capture.current;
    if (!cloud.stopRequested || phase !== 'recording' || !activeRun) return;
    if (
      getPersistentCloudRuntime(activeRun.noteId) &&
      !useActiveMeetingStore.getState().stopRequested
    )
      return;
    finish('notification_stop').catch(Sentry.captureException);
  }, [cloud.stopRequested, phase, finish]);

  useEffect(() => {
    if (exitToNote != null && phase === 'prompt') router.replace(`/(tabs)/(notes)/${exitToNote}`);
  }, [exitToNote, phase]);

  // Only block navigation while a cancel is settling or failed; normal recording stays alive in
  // the background with `ActiveMeetingBanner` so the user can switch tabs and return freely.
  usePreventRemove(phase === 'cancelling' || phase === 'cancel-failed', () => {
    if (phase === 'cancelling') return;
    if (phase === 'cancel-failed') {
      cancel(capture.current, true, 'cancel_retry').catch(Sentry.captureException);
    }
  });

  const activeCapture = capture.current ?? heldAtMount;

  if (phase === 'prompt' && exitToNote != null)
    return <StartingView status="saving" place={place} />;
  if (phase === 'prompt')
    return (
      <MeetingSetup
        title={selectedMeetingContext?.title}
        place={place}
        busy={starting}
        autoStart={params.autostart === '1' && !autoStartConsumed.current}
        ready={pickedEventId == null || selectedMeetingContext != null}
        onStart={() => {
          begin().catch(Sentry.captureException);
        }}
      />
    );
  if (phase === 'recording' || phase === 'cancel-failed')
    return (
      <CloudMeetingRecording
        status={phase === 'cancel-failed' ? 'error' : cloud.status}
        error={phase === 'cancel-failed' ? t('meetingSaveFailedBody') : cloud.error}
        stopLabel={phase === 'cancel-failed' ? t('retry') : undefined}
        elapsedSeconds={cloud.elapsedSeconds}
        rawNotes={rawNotes}
        onChangeRawNotes={setRawNotes}
        utterances={cloud.utterances}
        partialText={cloud.partialText}
        speakerLabels={cloud.speakerLabels}
        title={activeCapture?.title ?? selectedMeetingContext?.title}
        peopleCount={activeCapture?.peopleCount ?? selectedMeetingContext?.participants?.length}
        noteId={noteId}
        onStop={() => {
          if (phase === 'cancel-failed')
            cancel(capture.current, true, 'cancel_retry').catch(Sentry.captureException);
          else finish().catch(Sentry.captureException);
        }}
      />
    );
  return <StartingView status="saving" title={selectedMeetingContext?.title} place={place} />;
}
