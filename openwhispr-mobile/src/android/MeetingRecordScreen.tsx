import { useMeetingCalendar } from '@/android/shared/hooks/useMeetingCalendar';
import { useMeetingElapsedTime } from '@/android/shared/hooks/useMeetingElapsedTime';
import { useMeetingDraft } from '@/android/shared/hooks/useMeetingDraft';
import { LocalMeetingRecording } from '@/components/notes/LocalMeetingRecording.android';
import { useTranslation } from 'react-i18next';
import { useCallback, useEffect, useRef, useState } from 'react';
import type React from 'react';
import { Alert, PermissionsAndroid } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { usePreventRemove } from '@react-navigation/native';
import { useHeaderHeight } from '@react-navigation/elements';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import * as FileSystem from 'expo-file-system/legacy';
import { notesRepository } from '@/android/shared/data';
import type { Note } from '@/data/types';
import { useAudioRecording } from '@/android/hooks/useAudioRecording';
import { useKeyboardHeight } from '@/android/shared/hooks/useKeyboardHeight';
import { getPreferredTranscriptionLanguage } from '@/android/shared/lib/transcriptionLanguage';
import { useSuperwallGate } from '@/android/shared/hooks/useSuperwallGate';
import { useNotesStore } from '@/android/store/useNotesStore';
import { useAuthStore } from '@/android/store/useAuthStore';
import { canRunCloudMeeting } from '@/android/lib/accountAccess';
import { meetingKey } from './providers/liveMeeting';
import { meetingOnDevice } from './meetingRouting';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { CloudMeetingFinishError, useCloudMeeting } from '@/hooks/useCloudMeeting.android';
import {
  useMeetingLiveActivity,
  type MeetingActivityPhase,
} from '@/android/shared/hooks/useMeetingLiveActivity';
import { CloudMeetingRecording } from '@/components/notes/CloudMeetingRecording.android';
import { canTransition } from '@/android/shared/lib/diarization/transcriptionStatus';
import { MeetingSetup, StartingView } from '@/android/MeetingSetup';
import { LeaveRecordingSheet } from '@/android/notes/LeaveRecordingSheet';
import { requestMeetingSheet, type MeetingStartNotice } from '@/android/notes/meetingSheetRequest';
import { runMeetingWork } from '@/android/notes/meetingWork';
import { runSpeakerPass, saveLiveSpeakers } from '@/android/liveSpeakers/session';
import { forgetLinesSaved, whenLinesSaved } from '@/android/liveSpeakers/whenSaved';
import { LocalMeetingRecorder } from '@/android/LocalMeetingRecorder';
import { createLocalMeetingContext } from '@/android/localMeetingContext';
import { Sentry } from '@/android/lib/sentry';
import { SUPERWALL_PLACEMENTS } from '@/android/shared/lib/superwall';
import type { TranscriptionStatus } from '@/android/types';
import { dlog, newRunId } from '@/android/lib/debugLog';
import { setMeetingDebugRun } from '@/android/meetingModels';
import { AndroidDictation } from '../../modules/android-dictation/src';

/** Whether a meeting recording holds any audio past its WAV header. Unknown counts as yes. */
async function hasAudio(uri: string): Promise<boolean> {
  try {
    const info = await FileSystem.getInfoAsync(uri);
    return info.exists && !info.isDirectory && info.size > 44;
  } catch {
    return true;
  }
}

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
/** How long Stop waits for the recorder to close its file before the note opens anyway. */
const STOP_TIMEOUT_MS = 15_000;
type Phase =
  | 'prompt'
  | 'recording'
  | 'cloud-finalizing'
  | 'cloud-recording'
  | 'cloud-save-failed'
  | 'cancelling'
  /** Stop and save: the recorder is closing its file, then the note opens (R2c). */
  | 'saving';
type LocalCapture = {
  recorder: LocalMeetingRecorder;
  context: ReturnType<typeof createLocalMeetingContext>;
  controller: AbortController;
  noteId: number;
  expected: number | undefined;
  finishing: boolean;
  /** Debug-log run id; native capture lines carry it too (setMeetingRun). */
  run: string;
  /** When the microphone went live; the note keeps the recording's length from it. */
  startedAt?: number;
};
export const MeetingRecordScreen = (): React.JSX.Element => {
  const { t } = useTranslation('android');
  const [cloudSaveError, setCloudSaveError] = useState<string | null>(null);
  const [exitToNote, setExitToNote] = useState<number | null>(null);
  const finishingRef = useRef(false);
  const cloudRun = useRef<string | null>(null);
  const [starting, setStarting] = useState(false);
  const focused = useRef(true);
  const mounted = useRef(true);
  const requestGeneration = useRef(0);
  const requestBusy = useRef(false);
  const preparingLocalRecording = useRef(false);
  const localCapture = useRef<LocalCapture | null>(null);
  // Returns the recorder's stop, settled, for a caller that needs the file closed.
  const cancelLocalCapture = useRef<(why?: string) => Promise<unknown> | undefined>(
    () => undefined,
  );
  const finishLocalCapture = useRef<(error?: Error, why?: string) => Promise<void>>(
    async () => undefined,
  );
  const [leaveVisible, setLeaveVisible] = useState(false);
  /** The capture being cancelled had started recording (Saving…), not only starting. */
  const [cancelledRecording, setCancelledRecording] = useState(false);
  const [phase, setPhase] = useState<Phase>('prompt');
  // A sheet left open by an earlier run must never act on the next one.
  useEffect(() => {
    if (phase !== 'recording' && phase !== 'cloud-recording') setLeaveVisible(false);
  }, [phase]);
  /** Set when this start already sent the user back to the Record a meeting sheet. */
  const sentBack = useRef(false);
  const [noteId, setNoteId] = useState<number | null>(null);
  const [count, setCount] = useState<number | undefined>(undefined);
  // Wall-clock start of the current meeting (local or cloud), for the Live Activity timer.
  // recordingStartedAtRef is local-only and is cleared as soon as processing starts.
  const [meetingStartedAt, setMeetingStartedAt] = useState<number | null>(null);
  const headerHeight = useHeaderHeight();
  const insets = useSafeAreaInsets();
  // Only the recording phase has a notes field to keep above the keyboard.
  const keyboardHeight = useKeyboardHeight(phase === 'recording');
  const createMeetingNote = useNotesStore((s) => s.createMeetingNote);
  const transitionStatus = useNotesStore((s) => s.transitionStatus);
  const runMeetingPipeline = useNotesStore((s) => s.runMeetingPipeline);
  const finalizeCloudMeeting = useNotesStore((s) => s.finalizeCloudMeeting);
  const isDiarizerModelReady = useNotesStore((s) => s.isDiarizerModelReady);
  const isLocalAsrModelReady = useNotesStore((s) => s.isLocalAsrModelReady);
  const downloadDiarizerModel = useNotesStore((s) => s.downloadDiarizerModel);
  const { register: registerSuperwallGate } = useSuperwallGate();
  // Where the meeting was started from; createMeetingNote files it there when it still can.
  const params = useLocalSearchParams<{
    folderId?: string;
    spaceId?: string;
    eventId?: string;
    autostart?: string;
  }>();
  const startedIn = {
    folderId: params.folderId ? Number(params.folderId) : undefined,
    spaceId: params.spaceId ? Number(params.spaceId) : undefined,
  };
  useAudioRecording({ allowsBackgroundRecording: true, onError: () => setPhase('prompt') });
  const cloudMeeting = useCloudMeeting({
    enabled:
      phase === 'cloud-recording' || phase === 'cloud-finalizing' || phase === 'cloud-save-failed',
    noteId: noteId ?? undefined,
    language: getPreferredTranscriptionLanguage(),
  });
  const { selectedMeetingContext, calendarEvents, setSelectedCalendarEventId } =
    useMeetingCalendar(phase);
  // The calendar event picked on the Notes Start sheet names the note and links it (Figma R0).
  const pickedEventId = params.eventId ? Number(params.eventId) : null;
  useEffect(() => {
    if (pickedEventId != null && calendarEvents.some((event) => event.id === pickedEventId))
      setSelectedCalendarEventId(pickedEventId);
  }, [pickedEventId, calendarEvents, setSelectedCalendarEventId]);
  // Figma R5: a start that ends without recording goes back to the Record a meeting sheet, with
  // the folder and calendar event it was started with.
  const backToSheet = (notice: MeetingStartNotice | null) => {
    sentBack.current = true;
    requestMeetingSheet(notice, { ...startedIn, eventId: pickedEventId ?? undefined });
  };
  const startContext = JSON.stringify({
    ...startedIn,
    meeting: selectedMeetingContext,
  });
  const latestStartContext = useRef(startContext);
  latestStartContext.current = startContext;
  const invalidateStart = useCallback((why = 'screen_left') => {
    requestGeneration.current += 1;
    requestBusy.current = false;
    cancelLocalCapture.current(why);
    if (focused.current) setStarting(false);
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useFocusEffect(
    useCallback(() => {
      focused.current = true;
      return () => {
        focused.current = false;
        invalidateStart();
      };
    }, [invalidateStart]),
  );
  useEffect(() => {
    const unsubscribeAccount = useAuthStore.subscribe((state, previous) => {
      if (state.user?.id !== previous.user?.id || state.sessionCookie !== previous.sessionCookie)
        invalidateStart('account_change');
    });
    const unsubscribeMode = useProcessingModeStore.subscribe((state, previous) => {
      if (state.activeMode !== previous.activeMode) invalidateStart('mode_change');
    });
    return () => {
      unsubscribeAccount();
      unsubscribeMode();
    };
  }, [invalidateStart]);
  useEffect(() => invalidateStart('destination_change'), [startContext, invalidateStart]);
  const { elapsedSeconds, recordingStartedAtRef } = useMeetingElapsedTime(phase);
  const canWriteDraft = useCallback(
    (draftPhase: string) =>
      (draftPhase !== 'recording' && draftPhase !== 'saving') ||
      !!localCapture.current?.context.ownsNote(),
    [],
  );
  const { rawNotes, setRawNotes, lastSavedRawNotesRef, saveRawNotesNow } = useMeetingDraft(
    phase,
    noteId,
    canWriteDraft,
  );

  // Mark an in-flight note failed when we abandon a recording (guarded: skip if already terminal,
  // since processMeeting may have set 'failed' directly).
  const markNoteFailed = useCallback(
    (id: number): void => {
      const status = notesRepository.getNoteById(id)?.transcriptionStatus;
      if (status != null && canTransition(status as TranscriptionStatus, 'failed')) {
        transitionStatus(id, 'failed');
      }
    },
    [transitionStatus],
  );
  // Keep only the audio (Figma R3·2): the note opens as Saved for later, not failed.
  const markNoteSavedForLater = useCallback(
    (id: number): void => {
      const status = notesRepository.getNoteById(id)?.transcriptionStatus;
      if (status != null && canTransition(status as TranscriptionStatus, 'idle'))
        transitionStatus(id, 'idle');
      else markNoteFailed(id);
    },
    [markNoteFailed, transitionStatus],
  );
  // Saved for later says how long the recording is (Figma R3·2).
  const saveRecordingLength = (run: LocalCapture) => {
    if (run.startedAt == null || !run.context.ownsSavedNote()) return;
    notesRepository.updateNoteMeta(run.noteId, {
      audioDurationSeconds: Math.round((Date.now() - run.startedAt) / 1000),
    });
  };
  cancelLocalCapture.current = (why = 'cancel') => {
    const run = localCapture.current;
    if (!run) return;
    dlog.info('meet', 'stop', { run: run.run, reason: why, local: true });
    try {
      saveRawNotesNow();
    } catch (error) {
      Sentry.captureException(error);
    }
    localCapture.current = null;
    run.controller.abort();
    const stopped = run.recorder.stop().catch(Sentry.captureException);
    try {
      if (why === 'keep_audio') saveRecordingLength(run);
      if (run.context.ownsSavedNote())
        (why === 'keep_audio' ? markNoteSavedForLater : markNoteFailed)(run.noteId);
      else
        stopped
          .then(() =>
            run.context.recoverInterruptedNoteWhenOwnerReturns(run.recorder.uri, () =>
              markNoteFailed(run.noteId),
            ),
          )
          .catch(Sentry.captureException);
    } catch (error) {
      Sentry.captureException(error);
    } finally {
      run.context.dispose();
    }
    if (mounted.current) {
      setCancelledRecording(run.startedAt != null);
      setPhase('cancelling');
    }
    stopped
      .then(() => {
        if (mounted.current && !localCapture.current) {
          setStarting(false);
          setPhase('prompt');
          if (why === 'keep_audio') setExitToNote(run.noteId);
        }
      })
      .catch(Sentry.captureException);
    return stopped;
  };
  const startAndroidLocalRecording = async (
    expected: number | undefined,
    isCurrent: () => boolean,
  ) => {
    if (!isCurrent() || preparingLocalRecording.current || localCapture.current) return;
    preparingLocalRecording.current = true;
    setStarting(true);
    let run: LocalCapture | null = null;
    let createdNoteId: number | null = null;
    try {
      const permission = await PermissionsAndroid.request(
        PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
      );
      if (!isCurrent()) return;
      if (permission !== PermissionsAndroid.RESULTS.GRANTED) {
        backToSheet('mic');
        return;
      }
      // Native capture needs the durable note ID, but denial must not create a note.
      const note = createMeetingNote({
        ...startedIn,
        expectedSpeakerCount: expected,
        calendarEventId: selectedMeetingContext?.calendarEventId ?? null,
        title: selectedMeetingContext?.title ?? null,
        participants: selectedMeetingContext?.participants ?? null,
      });
      createdNoteId = note.id;
      const controller = new AbortController();
      const recorder = new LocalMeetingRecorder(note.id, (error) => {
        if (localCapture.current === run)
          finishLocalCapture.current(error, 'native_stop').catch(Sentry.captureException);
      });
      const context = createLocalMeetingContext(note.id, controller.signal);
      run = {
        recorder,
        context,
        controller,
        noteId: note.id,
        expected,
        finishing: false,
        run: startMeetingRun(),
      };
      dlog.info('meet', 'start', { run: run.run, local: true, speakers: expected });
      localCapture.current = run;
      notesRepository.updateNoteMeta(note.id, {
        sourceFile: recorder.uri,
      });
      context.signal.addEventListener(
        'abort',
        () => {
          if (localCapture.current === run) cancelLocalCapture.current('context_lost');
        },
        {
          once: true,
        },
      );
      await recorder.start();
      if (!isCurrent() || localCapture.current !== run) {
        if (localCapture.current === run) cancelLocalCapture.current();
        return;
      }
      context.checkpoint();
      setRawNotes(note.content);
      lastSavedRawNotesRef.current = note.content;
      setNoteId(note.id);
      const startedAt = Date.now();
      run.startedAt = startedAt;
      recordingStartedAtRef.current = startedAt;
      setMeetingStartedAt(startedAt);
      setPhase('recording');
    } catch (error) {
      dlog.failure('meet', 'start_failed', error, { run: run?.run, local: true });
      Sentry.captureException(error);
      const failed = run;
      const stopped =
        failed && localCapture.current === failed
          ? cancelLocalCapture.current('start_failed')
          : undefined;
      // Couldn't start says nothing was recorded (Figma R5·4), so a note with no audio goes. One
      // that caught some opens on its Couldn't transcribe card instead, with Try again.
      const recorded = failed ? await stopped?.then(() => hasAudio(failed.recorder.uri)) : false;
      if (createdNoteId != null && isCurrent()) {
        if (recorded) {
          markNoteFailed(createdNoteId);
          setPhase('prompt');
          setExitToNote(createdNoteId);
          return;
        }
        useNotesStore.getState().deleteNote(createdNoteId);
        if (failed)
          FileSystem.deleteAsync(failed.recorder.uri, { idempotent: true }).catch(
            Sentry.captureException,
          );
      }
      if (isCurrent()) {
        setPhase('prompt');
        backToSheet('failed');
      }
    } finally {
      preparingLocalRecording.current = false;
      if (isCurrent()) setStarting(false);
    }
  };

  const startRecording = startAndroidLocalRecording;
  const begin = async (expected: number | undefined): Promise<void> => {
    if (
      !focused.current ||
      phase === 'cancelling' ||
      requestBusy.current ||
      preparingLocalRecording.current ||
      localCapture.current
    )
      return;
    const requestId = ++requestGeneration.current;
    const ownerId = useAuthStore.getState().user?.id;
    const mode = useProcessingModeStore.getState().activeMode;
    const context = latestStartContext.current;
    const isCurrent = () =>
      focused.current &&
      requestId === requestGeneration.current &&
      ownerId === useAuthStore.getState().user?.id &&
      mode === useProcessingModeStore.getState().activeMode &&
      context === latestStartContext.current;
    const cloud = isCloudMeeting();
    dlog.info('meet', 'route', {
      mode: cloud ? 'cloud' : 'local',
      why: meetingKey()
        ? 'own_key'
        : cloud
          ? 'cloud_allowed'
          : meetingOnDevice()
            ? 'on_device'
            : 'no_account',
    });
    let launched = false;
    let recording: Promise<void> | undefined;
    sentBack.current = false;
    const authorize = async () => {
      if (!isCurrent()) return;
      const feature = () => {
        if (!isCurrent() || launched) return;
        launched = true;
        if (cloud) startCloudMeeting(expected);
        else
          recording = startRecording(expected, isCurrent).catch((error: unknown) => {
            Sentry.captureException(error);
          });
      };
      // Only OpenWhispr Cloud spends the account's cloud words: a meeting on this phone or on the
      // user's own key never meets a paywall.
      if (!cloud || meetingKey()) {
        feature();
        return;
      }
      const allowed = await registerSuperwallGate({
        placement: SUPERWALL_PLACEMENTS.meetingRecordStart,
        params: {
          expectedSpeakerCount: expected ?? 0,
          // Superwall's out-of-words audience gates only meetings that spend cloud words.
          cloud,
        },
        requiresAccount: false,
        feature,
      });
      // The paywall closed without a purchase.
      if (!allowed && !launched && isCurrent()) backToSheet(null);
    };
    requestBusy.current = true;
    setStarting(true);
    setCount(expected);
    try {
      if (cloud) {
        let granted = false;
        try {
          granted =
            (await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO)) ===
            PermissionsAndroid.RESULTS.GRANTED;
        } catch (error) {
          Sentry.captureException(error);
        }
        if (!isCurrent()) return;
        if (!granted) {
          backToSheet('mic');
          return;
        }
        await authorize();
        return;
      }
      // Figma R4: with no meeting model on the phone, back to the Record a meeting sheet, which
      // offers one (Start stays off until it lands).
      const speechReady = await isLocalAsrModelReady();
      if (!isCurrent()) return;
      if (!speechReady) {
        dlog.warn('meet', 'model', { kind: 'speech', ready: false });
        backToSheet(null);
        return;
      }
      // The speaker model downloads while the meeting records; separating speakers waits for it.
      const diarizerReady = await isDiarizerModelReady();
      if (!isCurrent()) return;
      if (!diarizerReady) {
        dlog.info('meet', 'model', { kind: 'diarization', ready: false });
        downloadDiarizerModel().catch(Sentry.captureException);
      }
      await authorize();
      await recording;
    } finally {
      if (requestId === requestGeneration.current) {
        requestBusy.current = false;
        if (focused.current && !preparingLocalRecording.current) setStarting(false);
      }
      // The account, the mode or the destination changed while starting; leaving says nothing.
      if (
        !sentBack.current &&
        !isCurrent() &&
        focused.current &&
        !localCapture.current &&
        !(cloud && launched)
      )
        backToSheet(null);
    }
  };
  finishLocalCapture.current = async (interrupted?: Error, why?: string) => {
    const run = localCapture.current;
    if (!run || run.finishing) return;
    run.finishing = true;
    const timer = Date.now();
    dlog.info('meet', 'stop', {
      run: run.run,
      reason: why ?? (interrupted ? 'native_stop' : 'user_stop'),
      local: true,
    });
    setPhase('saving');
    const openNote = () => {
      if (localCapture.current === run) localCapture.current = null;
      if (focused.current) {
        setPhase('prompt');
        setExitToNote(run.noteId);
      }
    };
    const failed = (error: unknown) => {
      dlog.failure('meet', 'save', error, {
        run: run.run,
        ok: false,
        local: true,
        ms: Date.now() - timer,
      });
      // A mode change stops the work, but the note stays its owner's: Try again, not Transcribing.
      if (run.context.ownsSavedNote()) markNoteFailed(run.noteId);
      else
        run.context.recoverInterruptedNoteWhenOwnerReturns(run.recorder.uri, () =>
          markNoteFailed(run.noteId),
        );
      if (!(error instanceof Error && error.name === 'AbortError')) Sentry.captureException(error);
    };
    let uri: string;
    try {
      // Back is held while saving, so a recorder that never answers can't hold it for good:
      // the note opens on Couldn't transcribe with Try again, and its audio stays on the phone.
      let stopTimer: ReturnType<typeof setTimeout> | undefined;
      uri = await Promise.race([
        run.recorder.stop(),
        new Promise<never>((_resolve, reject) => {
          stopTimer = setTimeout(
            () => reject(new Error('The recorder took too long to stop.')),
            STOP_TIMEOUT_MS,
          );
        }),
      ]).finally(() => clearTimeout(stopTimer));
      saveRecordingLength(run);
      run.context.checkpoint();
      saveRawNotesNow();
      if (interrupted) throw interrupted;
    } catch (error) {
      // The note opens on its Couldn't transcribe card (R2c·4), with Try again.
      failed(error);
      openNote();
      run.context.dispose();
      return;
    }
    // Figma R2c: the note opens at once, and its card follows the transcription on this phone.
    openNote();
    runMeetingWork(run.noteId, () => runMeetingPipeline(run.noteId, uri, run.expected), {
      onPhone: true,
      audioUri: uri,
      speakerModelLoading: () => useNotesStore.getState().isDiarizerModelDownloading(),
      willSummarize: () => useNotesStore.getState().willSummarizeMeeting(run.noteId),
    })
      .then(() => {
        run.context.checkpoint();
        dlog.info('meet', 'save', { run: run.run, ok: true, local: true, ms: Date.now() - timer });
      })
      .catch(failed)
      .finally(() => run.context.dispose());
  };
  const finish = async (): Promise<void> => finishLocalCapture.current();
  // Live with a key saved for meetings, or on OpenWhispr Cloud for an account that can use it.
  const isCloudMeeting = (): boolean =>
    !!meetingKey() ||
    (!meetingOnDevice() &&
      canRunCloudMeeting(
        useAuthStore.getState().user,
        useProcessingModeStore.getState().activeMode,
      ));

  // Android checks microphone access before authorization so denial leaves setup intact.
  // The realtime session checks again when capture starts. Once permitted, create the note
  // up front for live captions; a connection failure remains recoverable through finishCloud.
  const startCloudMeeting = (expected: number | undefined): void => {
    let note: Note;
    try {
      note = createMeetingNote({
        ...startedIn,
        expectedSpeakerCount: expected,
        calendarEventId: selectedMeetingContext?.calendarEventId ?? null,
        title: selectedMeetingContext?.title ?? null,
        participants: selectedMeetingContext?.participants ?? null,
        diarizationEnabled: false, // cloud realtime returns a flat transcript (no speakers)
      });
    } catch (error) {
      Sentry.captureException(error, {
        tags: {
          feature: 'meeting-calendar-context',
          calendar_context_operation: 'create_cloud_meeting_note',
          calendar_context_selected: !!selectedMeetingContext,
        },
      });
      dlog.failure('meet', 'start_failed', error, { cloud: true });
      setPhase('prompt');
      return;
    }
    cloudRun.current = startMeetingRun();
    dlog.info('meet', 'start', { run: cloudRun.current, cloud: true });
    setRawNotes(note.content);
    lastSavedRawNotesRef.current = note.content;
    setNoteId(note.id);
    setMeetingStartedAt(Date.now());
    notesRepository.updateNoteMeta(note.id, {
      sourceFile: `${FileSystem.documentDirectory}meeting-${note.id}.wav`,
    });
    finishingRef.current = false;
    setPhase('cloud-recording');
  };
  const {
    stop: stopCloud,
    elapsedSeconds: cloudElapsed,
    status: cloudStatus,
    speakerResult,
  } = cloudMeeting;
  const finishCloud = useCallback(
    async (why = 'user_stop'): Promise<void> => {
      if (finishingRef.current) return;
      finishingRef.current = true;
      const run = cloudRun.current ?? undefined;
      dlog.info('meet', 'stop', { run, reason: why, cloud: true });
      setPhase('cloud-finalizing');
      setCloudSaveError(null);
      let utterances;
      let interrupted: Error | null = null;
      try {
        utterances = await stopCloud();
      } catch (error) {
        interrupted = error instanceof Error ? error : new Error(String(error));
        utterances = error instanceof CloudMeetingFinishError ? error.utterances : [];
      }
      try {
        if (noteId == null) throw new Error('Meeting note is unavailable.');
        saveRawNotesNow();
        const labels = speakerResult?.();
        const saved = utterances;
        // Saved with the lines, not after the title, so the note never shows them unlabelled.
        if (labels)
          whenLinesSaved(noteId, () => saveLiveSpeakers(noteId, saved, cloudElapsed, labels));
        await finalizeCloudMeeting(noteId, utterances, cloudElapsed, {
          incomplete: interrupted !== null || cloudStatus === 'error',
        });
        dlog.info('meet', 'save', {
          run,
          ok: true,
          segments: utterances.length,
          seconds: cloudElapsed,
          incomplete: interrupted !== null || cloudStatus === 'error',
        });
      } catch (error) {
        dlog.failure('meet', 'save', error, { run, ok: false, segments: utterances?.length });
        if (noteId != null) forgetLinesSaved(noteId);
        // stopCloud retains its settled result, including partial text. Keep this
        // screen mounted so Retry can persist it without starting another recording.
        Sentry.captureException(error);
        setCloudSaveError(t('meetingSaveFailedBody'));
        setPhase('cloud-save-failed');
        finishingRef.current = false;
        return;
      }
      forgetLinesSaved(noteId);
      const speakers = speakerResult?.();
      if (speakers) {
        const owner = useAuthStore.getState();
        runSpeakerPass(
          { noteId, utterances, elapsedSeconds: cloudElapsed, result: speakers },
          {
            isCurrent: () => {
              const current = useAuthStore.getState();
              const note = notesRepository.getNoteById(noteId);
              return (
                current.user?.id === owner.user?.id &&
                current.sessionCookie === owner.sessionCookie &&
                !!note &&
                !note.deletedAt
              );
            },
          },
        ).catch(Sentry.captureException);
      }
      // An interrupted meeting opens as Transcript incomplete, with Try again.
      setPhase('prompt');
      setExitToNote(noteId);
    },
    [
      stopCloud,
      cloudElapsed,
      cloudStatus,
      finalizeCloudMeeting,
      noteId,
      saveRawNotesNow,
      speakerResult,
      t,
    ],
  );
  useEffect(() => {
    if (cloudMeeting.stopRequested && phase === 'cloud-recording')
      void finishCloud('notification_stop');
  }, [cloudMeeting.stopRequested, phase, finishCloud]);
  useEffect(() => {
    if (exitToNote != null && phase === 'prompt') router.replace(`/(tabs)/(notes)/${exitToNote}`);
  }, [exitToNote, phase]);
  usePreventRemove(
    phase === 'cloud-save-failed' ||
      phase === 'cloud-recording' ||
      phase === 'cloud-finalizing' ||
      phase === 'recording' ||
      phase === 'saving',
    () => {
      // Figma R5·1 / R3·1: the in-app sheet, not a system dialog.
      if (phase === 'recording' || phase === 'cloud-recording') {
        setLeaveVisible(true);
        return;
      }
      if (phase === 'saving') return;
      if (phase === 'cloud-finalizing') return;
      if (phase === 'cloud-save-failed') {
        Alert.alert(t('meetingSaveFailedTitle'), t('meetingSaveFailedBody'), [
          {
            text: t('cancel'),
            style: 'cancel',
          },
          {
            text: t('retry'),
            onPress: () => {
              void finishCloud();
            },
          },
          {
            text: t('meetingDiscardUnsaved'),
            style: 'destructive',
            onPress: () => {
              setPhase('prompt');
              setExitToNote(noteId);
            },
          },
        ]);
        return;
      }
    },
  );
  const meetingActivityPhase: MeetingActivityPhase =
    phase === 'recording' || phase === 'cloud-recording'
      ? 'recording'
      : phase === 'saving' || phase === 'cloud-finalizing'
        ? 'processing'
        : 'idle';
  useMeetingLiveActivity({
    phase: meetingActivityPhase,
    title: selectedMeetingContext?.title ?? null,
    startedAt: meetingStartedAt,
    onEndRequested: () => {
      if (phase !== 'recording' && phase !== 'cloud-recording') return;
      const stop =
        phase === 'cloud-recording'
          ? () => finishCloud('notification_stop')
          : () => finishLocalCapture.current(undefined, 'notification_stop');
      stop().catch(Sentry.captureException);
    },
  });
  if (phase === 'prompt' && exitToNote != null)
    return <StartingView status="saving" place={startedIn} />;
  if (phase === 'prompt') {
    return (
      <MeetingSetup
        title={selectedMeetingContext?.title}
        place={startedIn}
        busy={starting}
        autoStart={params.autostart === '1'}
        ready={pickedEventId == null || selectedMeetingContext != null}
        onStart={() => {
          if (starting) return;
          void begin(undefined).catch((error) => {
            dlog.failure('meet', 'start_failed', error, { local: true });
            Sentry.captureException(error);
            if (focused.current) backToSheet('failed');
          });
        }}
      />
    );
  }
  if (phase === 'recording') {
    return (
      <>
        <LocalMeetingRecording
          count={count}
          elapsedSeconds={elapsedSeconds}
          keyboardHeight={keyboardHeight}
          bottomInset={insets.bottom}
          headerHeight={headerHeight}
          rawNotes={rawNotes}
          setRawNotes={setRawNotes}
          onStop={finish}
          title={selectedMeetingContext?.title}
          noteId={noteId}
        />
        <LeaveRecordingSheet
          visible={leaveVisible}
          onPhone
          onStopAndSave={() => {
            setLeaveVisible(false);
            finishLocalCapture.current().catch(Sentry.captureException);
          }}
          onKeepRecording={() => setLeaveVisible(false)}
          onKeepOnlyAudio={() => {
            setLeaveVisible(false);
            cancelLocalCapture.current('keep_audio');
          }}
        />
      </>
    );
  }
  if (phase === 'cloud-recording' || phase === 'cloud-save-failed') {
    const recording = (
      <CloudMeetingRecording
        status={cloudSaveError ? 'error' : cloudMeeting.status}
        error={cloudSaveError ?? cloudMeeting.error}
        stopLabel={phase === 'cloud-save-failed' ? t('retry') : undefined}
        elapsedSeconds={cloudMeeting.elapsedSeconds}
        rawNotes={rawNotes}
        onChangeRawNotes={setRawNotes}
        utterances={cloudMeeting.utterances}
        partialText={cloudMeeting.partialText}
        speakerLabels={cloudMeeting.speakerLabels}
        title={selectedMeetingContext?.title}
        peopleCount={selectedMeetingContext?.participants?.length}
        noteId={noteId ?? undefined}
        onStop={() => {
          finishCloud().catch(Sentry.captureException);
        }}
      />
    );
    return phase === 'cloud-recording' ? (
      <>
        {recording}
        <LeaveRecordingSheet
          visible={leaveVisible}
          onPhone={false}
          onStopAndSave={() => {
            setLeaveVisible(false);
            finishCloud().catch(Sentry.captureException);
          }}
          onKeepRecording={() => setLeaveVisible(false)}
          onKeepOnlyAudio={
            meetingKey()
              ? undefined
              : () => {
                  setLeaveVisible(false);
                  dlog.info('meet', 'stop', {
                    run: cloudRun.current ?? undefined,
                    reason: 'keep_audio',
                    cloud: true,
                  });
                  cloudMeeting.cancel();
                  saveRawNotesNow();
                  if (noteId != null) markNoteSavedForLater(noteId);
                  setPhase('prompt');
                  setExitToNote(noteId);
                }
          }
        />
      </>
    ) : (
      recording
    );
  }

  // Stopping, saving or cancelling: the recording view, held, until the note opens. A start that
  // never recorded still reads Starting while it stops.
  return (
    <StartingView
      status={phase === 'cancelling' && !cancelledRecording ? 'starting' : 'saving'}
      title={selectedMeetingContext?.title}
      place={startedIn}
    />
  );
};
