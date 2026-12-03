import React, { useCallback, useEffect, useRef, useState } from 'react';
import { PermissionsAndroid } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { usePreventRemove } from '@react-navigation/native';
import { useTranslation } from 'react-i18next';
import { MeetingSetup, StartingView } from './MeetingSetup';
import { meetingRoute } from './meetingRouting';
import { LeaveRecordingSheet } from '@/android/notes/LeaveRecordingSheet';
import { requestMeetingSheet, type MeetingStartNotice } from '@/android/notes/meetingSheetRequest';
import { useMeetingCalendar } from '@/android/shared/hooks/useMeetingCalendar';
import { createCloudMeetingContext } from './cloudMeetingContext';
import { useCloudMeeting, CloudMeetingFinishError } from './useCloudMeeting';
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
type Capture = {
  noteId: number;
  sourceFile: string;
  context: ReturnType<typeof createCloudMeetingContext>;
  /** Debug-log run id; native capture lines carry it too (setMeetingRun). */
  run: string;
  /** Keep only the audio was picked: a cancel retried after it failed still saves it for later. */
  keepAudio?: boolean;
};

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
    // Another load for this account overtook this one (sign-in starts its own): wait for it.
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

/** How long a Cloud start waits for the account's plan before asking Superwall anyway. */
const USAGE_WAIT_MS = 5000;

/** Android live meetings (OpenWhispr Cloud or a key); the local screen owns the phone's own. */
export function CloudMeetingScreen(): React.JSX.Element {
  const { t } = useTranslation('android');
  const params = useLocalSearchParams<{
    folderId?: string;
    spaceId?: string;
    eventId?: string;
    autostart?: string;
  }>();
  const [phase, setPhase] = useState<Phase>('prompt');
  const [starting, setStarting] = useState(false);
  const [noteId, setNoteId] = useState<number>();
  const [rawNotes, setRawNotes] = useState('');
  const [exitToNote, setExitToNote] = useState<number | null>(null);
  const [leaveVisible, setLeaveVisible] = useState(false);
  // A sheet left open by an earlier run must never act on the next one.
  useEffect(() => {
    if (phase !== 'recording') setLeaveVisible(false);
  }, [phase]);
  const focused = useRef(true);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // The speaker model downloads quietly the first time meetings open, so live labels can start.
  useEffect(() => {
    void prefetchSpeakerModel();
  }, []);
  const generation = useRef(0);
  const busy = useRef(false);
  const finishing = useRef(false);
  const capture = useRef<Capture | null>(null);
  const raw = useRef('');
  raw.current = rawNotes;
  const lastSaved = useRef('');
  const { register } = useSuperwallGate();
  // The calendar event picked on the Notes Start sheet names the note and links it (Figma R0).
  const { calendarEvents, setSelectedCalendarEventId, selectedMeetingContext } =
    useMeetingCalendar(phase);
  const pickedEventId = params.eventId ? Number(params.eventId) : null;
  // Where it was started from and with which event, so a sheet opened again (a notice) keeps both.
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
  });
  const elapsedRef = useRef(0);
  elapsedRef.current = cloud.elapsedSeconds;
  const {
    cancel: cancelCloud,
    stop: stopCloud,
    elapsedSeconds: cloudElapsed,
    status: cloudStatus,
  } = cloud;
  const markFailed = useCallback((id: number) => {
    const status = notesRepository.getNoteById(id)?.transcriptionStatus;
    if (status != null && canTransition(status as TranscriptionStatus, 'failed'))
      useNotesStore.getState().transitionStatus(id, 'failed');
  }, []);
  // Keep only the audio (Figma R3·2): the note opens as Saved for later, not failed.
  const markSavedForLater = useCallback(
    (id: number) => {
      const status = notesRepository.getNoteById(id)?.transcriptionStatus;
      if (status != null && canTransition(status as TranscriptionStatus, 'idle'))
        useNotesStore.getState().transitionStatus(id, 'idle');
      else markFailed(id);
    },
    [markFailed],
  );
  const saveRaw = useCallback((run: Capture) => {
    if (capture.current !== run || !run.context.ownsNote() || raw.current === lastSaved.current)
      return;
    useNotesStore.getState().updateNote(run.noteId, { content: raw.current });
    lastSaved.current = raw.current;
  }, []);

  const cancel = useCallback(
    async (run: Capture | null, leave = false, why = 'cancel'): Promise<void> => {
      if (!run || capture.current !== run) return;
      if (why === 'keep_audio') run.keepAudio = true;
      const settle = run.keepAudio ? markSavedForLater : markFailed;
      // Read before cancelling, which stops the clock.
      const seconds = elapsedRef.current;
      dlog.info('meet', 'stop', { run: run.run, reason: why, cloud: true });
      let draftError: unknown;
      try {
        saveRaw(run);
      } catch (error) {
        draftError = error;
      }
      capture.current = null;
      const request = generation.current;
      if (mounted.current) setPhase('cancelling');
      try {
        await cancelCloud();
        if (draftError) throw draftError;
        const ownsSaved = run.context.ownsSavedNote();
        // Saved for later says how long the recording is (Figma R3·2).
        if (ownsSaved && run.keepAudio && seconds > 0)
          notesRepository.updateNoteMeta(run.noteId, { audioDurationSeconds: seconds });
        if (ownsSaved) settle(run.noteId);
        else
          run.context.recoverInterruptedNoteWhenOwnerReturns(run.sourceFile, () =>
            settle(run.noteId),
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
          setPhase('cancel-failed');
        } else {
          run.context.recoverInterruptedNoteWhenOwnerReturns(run.sourceFile, () =>
            settle(run.noteId),
          );
          run.context.dispose();
          if (mounted.current && !capture.current) {
            setRawNotes('');
            setPhase('prompt');
          }
        }
      }
    },
    [cancelCloud, markFailed, markSavedForLater, saveRaw],
  );
  const invalidate = useCallback(
    (why = 'screen_left') => {
      generation.current += 1;
      busy.current = false;
      cancel(capture.current, false, why).catch(Sentry.captureException);
      if (mounted.current) setStarting(false);
    },
    [cancel],
  );
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      return () => {
        focused.current = false;
        invalidate();
      };
    }, [invalidate]),
  );
  useEffect(() => {
    const auth = useAuthStore.subscribe((state, previous) => {
      if (state.user?.id !== previous.user?.id || state.sessionCookie !== previous.sessionCookie)
        invalidate('account_change');
    });
    const mode = useProcessingModeStore.subscribe((state, previous) => {
      if (state.activeMode !== previous.activeMode) invalidate('mode_change');
    });
    return () => {
      auth();
      mode();
    };
  }, [invalidate]);
  useEffect(() => invalidate('destination_change'), [params.folderId, params.spaceId, invalidate]);
  useEffect(() => {
    const run = capture.current;
    if (phase !== 'recording' || !run) return;
    const timer = setTimeout(() => saveRaw(run), 800);
    return () => clearTimeout(timer);
  }, [rawNotes, phase, saveRaw]);

  const begin = async () => {
    if (!focused.current || busy.current || capture.current || phase !== 'prompt') return;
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
    // Figma R5: a start that ends without recording goes back to the Record a meeting sheet.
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
          const run = { noteId: note.id, sourceFile, context, run: startMeetingRun() };
          dlog.info('meet', 'start', { run: run.run, cloud: true, why: meetingRoute() });
          capture.current = run;
          context.signal.addEventListener(
            'abort',
            () => {
              cancel(run, false, 'context_lost').catch(Sentry.captureException);
            },
            { once: true },
          );
          lastSaved.current = note.content;
          setRawNotes(note.content);
          setNoteId(note.id);
          finishing.current = false;
          setPhase('recording');
        } catch (error) {
          dlog.failure('meet', 'start_failed', error, { cloud: true });
          // Nothing was recorded (Figma R5·4), so the note made for it goes too.
          if (created != null && current()) useNotesStore.getState().deleteNote(created);
          Sentry.captureException(error);
          if (current()) back('failed');
        }
      };
      // Only OpenWhispr Cloud spends the account's words; a key meeting meets no paywall, and
      // nor does a paid plan.
      if (meetingRoute() !== 'cloud' || (await onPaidPlan())) feature();
      else {
        const allowed = await register({
          placement: SUPERWALL_PLACEMENTS.meetingRecordStart,
          // `cloud`: Superwall's out-of-words audience gates only meetings that spend cloud words.
          params: { expectedSpeakerCount: 0, cloud: true },
          requiresAccount: false,
          feature,
        });
        // The paywall closed without a purchase.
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
      // The account, the mode or the destination changed while starting; leaving says nothing.
      if (!launched && !sentBack && !current() && focused.current && !capture.current) back(null);
    }
  };

  // Stop and save opens the note at once (Figma R2b). The last words, the transcript and the
  // summary finish here in the background and report to the note's Summary card; leaving this
  // screen no longer cancels them, and a different account or a lost note stops them writing.
  const finish = useCallback(
    async (why = 'user_stop'): Promise<void> => {
      const run = capture.current;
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
      const draft = raw.current;
      const elapsed = cloudElapsed;
      const liveError = cloudStatus === 'error';
      // What was heard so far shows on the Transcript tab while the last words save.
      try {
        const status = notesRepository.getNoteById(run.noteId)?.transcriptionStatus;
        if (status != null && canTransition(status as TranscriptionStatus, 'transcribing'))
          useNotesStore.getState().transitionStatus(run.noteId, 'transcribing');
        if (cloud.utterances.length > 0)
          notesRepository.replaceSegments(
            run.noteId,
            mapUtterancesToSegments(cloud.utterances, elapsed).map((segment, index) => ({
              ...segment,
              noteId: run.noteId,
              speakerLabel: cloud.speakerLabels?.[cloud.utterances[index].itemId] ?? null,
            })),
          );
      } catch (error) {
        Sentry.captureException(error);
      }
      const stopping = stopCloud().then(
        (utterances) => ({ utterances, interrupted: null as Error | null }),
        (error: unknown) => ({
          utterances: error instanceof CloudMeetingFinishError ? error.utterances : [],
          interrupted: error instanceof Error ? error : new Error(String(error)),
        }),
      );
      capture.current = null;
      setCloudFinish(run.noteId, { stage: 'saving' });
      setPhase('prompt');
      setExitToNote(run.noteId);

      const abandon = () => {
        setCloudFinish(run.noteId, null);
        run.context.recoverInterruptedNoteWhenOwnerReturns(run.sourceFile, () =>
          markFailed(run.noteId),
        );
        run.context.dispose();
      };
      const settle = async (): Promise<void> => {
        const { utterances, interrupted } = await stopping;
        if (!owned()) return abandon();
        setCloudFinish(run.noteId, { stage: 'finishing' });
        try {
          if (!draftSaved) {
            useNotesStore.getState().updateNote(run.noteId, { content: draft });
            draftSaved = true;
          }
          const labels = cloud.speakerResult?.();
          // Saved with the lines, not after the title, so the note never shows them unlabelled.
          if (labels)
            whenLinesSaved(run.noteId, () =>
              saveLiveSpeakers(run.noteId, utterances, elapsed, labels),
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
        const speakers = cloud.speakerResult?.();
        if (speakers) {
          // Minutes for a long meeting, so the note opens first and corrects itself after.
          runSpeakerPass(
            { noteId: run.noteId, utterances, elapsedSeconds: elapsed, result: speakers },
            {
              // The context is disposed by then; the same account and a live note are enough.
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
        // An interrupted meeting opens as Transcript incomplete, with Try again.
      };
      await settle();
    },
    [
      stopCloud,
      cloudElapsed,
      cloudStatus,
      cloud.utterances,
      cloud.speakerLabels,
      cloud.speakerResult,
      saveRaw,
      markFailed,
      t,
    ],
  );
  useEffect(() => {
    if (cloud.stopRequested && phase === 'recording')
      finish('notification_stop').catch(Sentry.captureException);
  }, [cloud.stopRequested, phase, finish]);
  useEffect(() => {
    if (exitToNote != null && phase === 'prompt') router.replace(`/(tabs)/(notes)/${exitToNote}`);
  }, [exitToNote, phase]);
  usePreventRemove(phase !== 'prompt', () => {
    if (phase === 'cancelling') return;
    if (phase === 'cancel-failed') {
      cancel(capture.current, true, 'cancel_retry').catch(Sentry.captureException);
      return;
    }
    // Figma R3·1: the in-app sheet, not a system dialog.
    setLeaveVisible(true);
  });
  if (phase === 'prompt' && exitToNote != null)
    return <StartingView status="saving" place={place} />;
  if (phase === 'prompt')
    return (
      <MeetingSetup
        title={selectedMeetingContext?.title}
        place={place}
        busy={starting}
        autoStart={params.autostart === '1'}
        ready={pickedEventId == null || selectedMeetingContext != null}
        onStart={() => {
          begin().catch(Sentry.captureException);
        }}
      />
    );
  if (phase === 'recording' || phase === 'cancel-failed')
    return (
      <>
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
          title={selectedMeetingContext?.title}
          peopleCount={selectedMeetingContext?.participants?.length}
          noteId={noteId}
          onStop={() => {
            if (phase === 'cancel-failed')
              cancel(capture.current, true, 'cancel_retry').catch(Sentry.captureException);
            else finish().catch(Sentry.captureException);
          }}
        />
        <LeaveRecordingSheet
          visible={leaveVisible}
          onPhone={false}
          onStopAndSave={() => {
            setLeaveVisible(false);
            finish().catch(Sentry.captureException);
          }}
          onKeepRecording={() => setLeaveVisible(false)}
          onKeepOnlyAudio={
            // A key meeting is transcribed live on the key; a saved recording can't be sent to it
            // later (providers take 25 MB, about 13 minutes, and AssemblyAI has no batch model).
            meetingRoute() === 'own_key'
              ? undefined
              : () => {
                  setLeaveVisible(false);
                  cancel(capture.current, true, 'keep_audio').catch(Sentry.captureException);
                }
          }
        />
      </>
    );
  // Cancelling (Keep only the audio): the recording view, held, until the note opens.
  return <StartingView status="saving" title={selectedMeetingContext?.title} place={place} />;
}
