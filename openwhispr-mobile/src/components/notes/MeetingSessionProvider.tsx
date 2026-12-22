import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import type React from 'react';
import * as FileSystem from 'expo-file-system/legacy';
import { notesRepository } from '@/data';
import type { Note } from '@/data/types';
import { LiveMeetingNoteContext, MeetingOpenContext } from '@/components/notes/liveMeetingNote';
import { useAudioRecording } from '@/hooks/useAudioRecording';
import { useLocalMeetingRecorder } from '@/hooks/useLocalMeetingRecorder';
import {
  useCloudMeeting,
  type CloudMeeting,
  type MeetingStartFailure,
} from '@/hooks/useCloudMeeting';
import { useMeetingLiveActivity, type MeetingActivityPhase } from '@/hooks/useMeetingLiveActivity';
import { useMeetingRecorderHealth } from '@/hooks/useMeetingRecorderHealth';
import type { buildCalendarMeetingContext } from '@/lib/calendar/meetingContext';
import { alertMeetingRecordingStopped, alertMeetingStartFailed } from '@/lib/alerts';
import { MEETING_NOTE_UNAVAILABLE } from '@/lib/notes/meetingNote';
import { canTransition } from '@/lib/diarization/transcriptionStatus';
import {
  alertCloudMeetingCapture,
  alertIfPartialCapture,
  useCapturePausedNotification,
  useCapturePausedPermission,
} from '@/lib/meetingCaptureAlerts';
import { reportCaptureInterrupted, reportMeetingFinished } from '@/lib/meetingCaptureTelemetry';
import { registerActiveMeeting } from '@/lib/notes/activeMeeting';
import { captureMeetingAccount, type MeetingAccountFence } from '@/lib/notes/meetingAccountFence';
import {
  captureCoverage,
  isCloudMeetingCapturing,
  meetingStartFailureFrom,
  meetingStartFailureNotice,
  type MeetingSessionPhase,
} from '@/lib/notes/meetingCapture';
import { DEFAULT_MEETING_TITLE } from '@/lib/notes/meetingConstants';
import { errorCode } from '@/lib/notes/meetingPostPass';
import { discardEmptyRecording, WAV_HEADER_BYTES } from '@/lib/notes/wavRange';
import { showMicPermissionAlert } from '@/lib/permissions';
import { Sentry } from '@/lib/sentry';
import { excludeMeetingFileFromBackup, meetingRecordingUri } from '@/lib/transcriptAudio';
import { getPreferredTranscriptionLanguage } from '@/lib/transcriptionLanguage';
import { useAuthStore } from '@/store/useAuthStore';
import { useNotesStore } from '@/store/useNotesStore';
import { isAccountLink } from '@/sync/syncIdentity';
import type { TranscriptionStatus } from '@/types';

export interface MeetingStartInput {
  expectedSpeakerCount?: number;
  folderId?: number;
  spaceId?: number;
  context: ReturnType<typeof buildCalendarMeetingContext> | null;
  /**
   * A meeting note that exists but hasn't been recorded (opened from Coming up): the meeting
   * records into it instead of creating one. Its own calendar context stands.
   */
  noteId?: number;
}

export interface MeetingSession {
  phase: MeetingSessionPhase;
  path: 'local' | 'cloud';
  noteId: number | null;
  title: string | null;
  expectedSpeakerCount: number | undefined;
  capturing: boolean;
  capturedSeconds: number;
  requestPauseNotifications: (() => void) | null;
  /** True while startLocal waits for the recorder, before the phase leaves 'idle'. */
  starting: boolean;
  cloud: Pick<
    CloudMeeting,
    'status' | 'error' | 'startFailure' | 'utterances' | 'partialText' | 'liveSinceMs' | 'recording'
  >;
  rawNotes: string;
  setRawNotes: (text: string) => void;
  startLocal: (input: MeetingStartInput) => Promise<boolean>;
  startCloud: (input: MeetingStartInput) => boolean;
  stop: () => Promise<void>;
  finishedNoteId: number | null;
  acknowledgeFinished: () => void;
}

const MeetingSessionContext = createContext<MeetingSession | null>(null);

const neverResume = (): boolean => false;

/**
 * Owns the meeting recording for the whole app, so leaving the recording screen (Back, a tab
 * switch) never ends a meeting. Mounted in the root layout above the auth switch; the screen and
 * any other surface are views of this session.
 */
export function MeetingSessionProvider({
  children,
}: {
  children: React.ReactNode;
}): React.JSX.Element {
  const [phase, setPhaseState] = useState<MeetingSessionPhase>('idle');
  const [noteId, setNoteId] = useState<number | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const [expectedSpeakerCount, setExpectedSpeakerCount] = useState<number | undefined>(undefined);
  // Wall-clock start of the current meeting (local or cloud): starts the Live Activity and
  // measures, at Stop, how much of the meeting the recording covers.
  const [meetingStartedAt, setMeetingStartedAt] = useState<number | null>(null);
  // Which recorder the current meeting uses, so processing still reads that one's clock.
  const [path, setPath] = useState<'local' | 'cloud'>('local');
  const [rawNotes, setRawNotesState] = useState('');
  const [finishedNoteId, setFinishedNoteId] = useState<number | null>(null);
  const lastSavedRawNotesRef = useRef('');
  // The utterance and error callbacks outlive renders. Set once the meeting's note exists, which
  // for an on-device meeting is before its recorder has started.
  const noteIdRef = useRef<number | null>(null);
  // Written with the state, never from a render: a finish started from outside React (sign-out)
  // can run before the render that follows a start has committed.
  const meetingStartedAtRef = useRef<number | null>(null);
  const expectedSpeakerCountRef = useRef<number | undefined>(undefined);
  const rawNotesRef = useRef('');
  // The account the meeting was started under, held to the end: processing steps that would use
  // the signed-in account's credentials or data skip themselves once it changes.
  const accountFenceRef = useRef<MeetingAccountFence | null>(null);
  // Bumped by every start and by a finish left to run detached (an account change while its
  // on-device processing still runs). A finish only touches the session while its generation is
  // current, so a detached one can never reset or redirect the meeting that replaced it.
  const generationRef = useRef(0);
  // Written with the state so two starts in one tick can't both read 'idle'.
  const phaseRef = useRef<MeetingSessionPhase>('idle');
  // Covers the wait for the recorder in startLocal, before the phase leaves 'idle'.
  const startingRef = useRef(false);
  // The same wait, for views: a screen opened meanwhile must not offer a second start.
  const [starting, setStarting] = useState(false);

  const setPhase = useCallback((next: MeetingSessionPhase): void => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const updateNote = useNotesStore((s) => s.updateNote);
  const createMeetingNote = useNotesStore((s) => s.createMeetingNote);
  const beginMeetingInNote = useNotesStore((s) => s.beginMeetingInNote);
  // Whether the live meeting records into a note the user made beforehand, which a refused start
  // must leave in place rather than delete.
  const existingNoteRef = useRef(false);
  const transitionStatus = useNotesStore((s) => s.transitionStatus);
  const deleteNote = useNotesStore((s) => s.deleteNote);
  const runMeetingPipeline = useNotesStore((s) => s.runMeetingPipeline);
  const finalizeCloudMeeting = useNotesStore((s) => s.finalizeCloudMeeting);
  const appendCloudMeetingUtterance = useNotesStore((s) => s.appendCloudMeetingUtterance);

  // Mark an in-flight note failed when we abandon a recording (guarded: skip if already terminal,
  // since processMeeting may have set 'failed' directly).
  const markNoteFailed = (id: number): void => {
    const status = useNotesStore.getState().notes.find((n) => n.id === id)?.transcriptionStatus;
    if (status != null && canTransition(status as TranscriptionStatus, 'failed')) {
      transitionStatus(id, 'failed');
    }
  };
  // The recorder's onError is built before `recording` exists; this is how it reaches the cancel.
  const cancelRecordingRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const recording = useAudioRecording({
    allowsBackgroundRecording: true,
    onError: () => {
      // useAudioRecording calls onError only from startRecording and from the dictation
      // stopRecording. A meeting stops through stopRecordingRaw, which never calls it, so this
      // path only handles a failed START. A late error while processing or during a cloud meeting
      // must not reset a meeting that is still being finished.
      if (startingRef.current && phaseRef.current === 'idle') {
        // No note yet. Stops the recorder and releases the meeting-local lease, which would
        // otherwise keep refusing every dictation until the next meeting.
        cancelRecordingRef.current().catch((error) => Sentry.captureException(error));
        return;
      }
      // Should a future change ever fire it mid-meeting, keep what was recorded: cancelling
      // deletes the recorder's file, so the meeting goes through the normal stop and finish.
      if (phaseRef.current === 'recording' && noteIdRef.current != null) {
        endMeetingRef.current().catch(Sentry.captureException);
      }
    },
  });
  cancelRecordingRef.current = recording.cancelRecording;
  // On-device meetings record with the capture module where it exists (iOS): straight into the
  // note's managed file, so a killed app leaves a recording launch recovery can transcribe. The
  // expo-audio recorder above stays for Android.
  const localRecorder = useLocalMeetingRecorder({
    onRecordingFailed: () => {
      if (phaseRef.current !== 'recording' || noteIdRef.current == null) return;
      // Nothing more is being kept (a full disk), so the meeting ends with what the file holds.
      alertMeetingRecordingStopped();
      endMeetingRef.current().catch(Sentry.captureException);
    },
  });
  // Unlike the rendered status, this is already set if Stop or Continue follows a refusal
  // in the same turn. A lost stream with the recorder still running is not an end.
  const cloudEndRef = useRef<{ startFailure: MeetingStartFailure | null } | null>(null);
  const captureGeneration = generationRef.current;
  const cloudMeeting = useCloudMeeting({
    enabled: phase === 'cloud-recording',
    // Readable while the meeting is finished; dropped once the session is idle again.
    retained: phase !== 'idle',
    language: getPreferredTranscriptionLanguage(),
    // The note exists before the session starts, so the recording has its own path from the start.
    recordingUri: noteId != null ? meetingRecordingUri(noteId) : undefined,
    onCaptureEnded: (startFailure) => {
      if (captureGeneration === generationRef.current) cloudEndRef.current = { startFailure };
    },
    onUtterance: (utterance, index, capturedMs) => {
      const currentNoteId = noteIdRef.current;
      if (currentNoteId != null) {
        appendCloudMeetingUtterance(currentNoteId, utterance, index, capturedMs);
      }
    },
  });

  const recorderHealth = useMeetingRecorderHealth(
    localRecorder.available ? localRecorder.healthRecorder : recording.audioRecorder,
    phase === 'recording',
    // The capture module restarts itself after an interruption.
    localRecorder.available ? neverResume : recording.canResumeRecording,
  );
  // One capture state and clock for both recorders, read by every view, the lock screen and
  // the paused notification.
  const capturing =
    path === 'cloud' ? isCloudMeetingCapturing(cloudMeeting.status) : recorderHealth.capturing;
  const capturedSeconds =
    path === 'cloud' ? cloudMeeting.capturedSeconds : Math.floor(recorderHealth.capturedMs / 1000);

  // On-device interruptions this meeting, for the finish report. The cloud hook counts its own.
  const localInterruptionsRef = useRef(0);
  // Stop, the lock screen's End and the notification can all ask to finish; a second finish
  // would stop an already stopped recorder and overwrite the first one's result mid-flight.
  const finishingRef = useRef(false);
  // The running finish, for callers that must wait on it rather than only start it.
  const inFlightFinishRef = useRef<{
    path: 'local' | 'cloud';
    captured: Promise<void>;
    done: Promise<void>;
  } | null>(null);
  const wasLocalCapturingRef = useRef(false);
  useEffect(() => {
    if (phase !== 'recording') {
      wasLocalCapturingRef.current = false;
      return;
    }
    if (wasLocalCapturingRef.current && !capturing) {
      localInterruptionsRef.current += 1;
      reportCaptureInterrupted({
        path: 'local',
        reason: 'recorder_stopped',
        capturedSeconds,
      });
    }
    wasLocalCapturingRef.current = capturing;
    // Only the capturing edge matters; capturedSeconds is read at that moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, capturing]);

  useEffect(() => {
    if (
      (phase !== 'recording' && phase !== 'cloud-recording') ||
      noteId == null ||
      rawNotes === lastSavedRawNotesRef.current
    ) {
      return;
    }

    const timeout = setTimeout(() => {
      updateNote(noteId, { content: rawNotes });
      lastSavedRawNotesRef.current = rawNotes;
    }, 800);
    return () => clearTimeout(timeout);
  }, [noteId, phase, rawNotes, updateNote]);

  const setRawNotes = useCallback((text: string): void => {
    rawNotesRef.current = text;
    setRawNotesState(text);
  }, []);

  const saveRawNotesNow = (): void => {
    const currentNoteId = noteIdRef.current;
    const text = rawNotesRef.current;
    if (currentNoteId == null || text === lastSavedRawNotesRef.current) return;
    updateNote(currentNoteId, { content: text });
    lastSavedRawNotesRef.current = text;
  };

  // Shared tail of both starts, once the note exists.
  const enterMeeting = (
    note: Note,
    input: MeetingStartInput,
    meetingPath: 'local' | 'cloud',
  ): void => {
    setRawNotes(note.content);
    lastSavedRawNotesRef.current = note.content;
    noteIdRef.current = note.id;
    setNoteId(note.id);
    existingNoteRef.current = input.noteId != null;
    meetingStartedAtRef.current = Date.now();
    // The transcript's offsets count from here; sync turns them into the times other devices
    // show. Without it they count from the note's creation, so a failed write doesn't stop the start.
    try {
      notesRepository.updateNoteMeta(note.id, { recordingStartedAt: meetingStartedAtRef.current });
    } catch (error) {
      Sentry.captureException(error, {
        tags: { feature: 'meeting-session', operation: 'stamp_recording_start' },
      });
    }
    expectedSpeakerCountRef.current = input.expectedSpeakerCount;
    accountFenceRef.current = captureMeetingAccount();
    generationRef.current += 1;
    cloudEndRef.current = null;
    setTitle(input.context?.title ?? null);
    setExpectedSpeakerCount(input.expectedSpeakerCount);
    setMeetingStartedAt(meetingStartedAtRef.current);
    setPath(meetingPath);
    setFinishedNoteId(null);
  };

  const isIdle = (): boolean => phaseRef.current === 'idle' && !startingRef.current;

  // A start that failed after its note was made, before the session took the note: a note that
  // was there beforehand (or is linked to a calendar event) goes back to waiting for a recording,
  // a new one is deleted, and another account's is only marked failed. The recorder has already
  // deleted its file.
  const releaseUnstartedNote = (id: number, existingNote: boolean, ownAccount: boolean): void => {
    if (!ownAccount) {
      failNoteSafely(id);
      return;
    }
    try {
      if (existingNote || notesRepository.getNoteById(id)?.calendarEventId) {
        resetNoteToUnrecorded(id);
      } else {
        deleteNote(id);
      }
    } catch (releaseError) {
      Sentry.captureException(releaseError, {
        tags: { feature: 'meeting-session', operation: 'release_unstarted_note' },
      });
      failNoteSafely(id);
    }
  };

  // The note comes first, as in a cloud meeting: the recording is written to the note's own path
  // from its first second. A refused start (no microphone access, a call holding the audio
  // session, a file that can't be created) takes the empty note back.
  const startLocalManaged = async (
    input: MeetingStartInput,
    account: MeetingAccountFence,
  ): Promise<boolean> => {
    const context = input.context;
    // Recording in Private mode makes a note private, which deletes its cloud copy; a start that
    // is then refused makes it a synced note again (as a new cloud copy).
    const madePrivate =
      input.noteId != null && notesRepository.getNoteById(input.noteId)?.isPrivate !== 1;
    const releaseNote = (id: number, ownAccount: boolean): void => {
      noteIdRef.current = null;
      releaseUnstartedNote(id, input.noteId != null, ownAccount);
      if (ownAccount && madePrivate && notesRepository.getNoteById(id)?.isPrivate === 1) {
        useNotesStore.getState().setNotePrivacy(id, false).catch(Sentry.captureException);
      }
    };
    let note: Note;
    try {
      const created =
        input.noteId != null
          ? beginMeetingInNote(input.noteId, { expectedSpeakerCount: input.expectedSpeakerCount })
          : createMeetingNote({
              folderId: input.folderId,
              spaceId: input.spaceId,
              expectedSpeakerCount: input.expectedSpeakerCount,
              calendarEventId: context?.calendarEventId ?? null,
              title: context?.title ?? null,
              participants: context?.participants ?? null,
            });
      if (!created) {
        alertMeetingStartFailed(MEETING_NOTE_UNAVAILABLE);
        return false;
      }
      note = created;
    } catch (error) {
      Sentry.captureException(error, {
        tags: {
          feature: 'meeting-calendar-context',
          calendar_context_operation: 'create_meeting_note',
          calendar_context_selected: !!context,
        },
      });
      return false;
    }
    // Held from here, so nothing deletes the note while the microphone prompt is up.
    noteIdRef.current = note.id;
    try {
      await localRecorder.start(meetingRecordingUri(note.id));
    } catch (error) {
      const ownAccount = account.isCurrent();
      releaseNote(note.id, ownAccount);
      if (ownAccount) {
        const notice = meetingStartFailureNotice(meetingStartFailureFrom(error));
        if (notice.kind === 'mic-permission') showMicPermissionAlert();
        else alertMeetingStartFailed(notice.message);
      }
      return false;
    }
    if (!account.isCurrent()) {
      await localRecorder.cancel().catch(Sentry.captureException);
      releaseNote(note.id, false);
      return false;
    }
    enterMeeting(note, input, 'local');
    localInterruptionsRef.current = 0;
    setPhase('recording');
    return true;
  };

  // With the expo-audio recorder the note is created only AFTER recording actually starts, so a
  // denied mic permission / recorder failure doesn't leave an orphan "recording" note behind
  // (startRecording re-throws on failure).
  const startLocalInner = async (input: MeetingStartInput): Promise<boolean> => {
    if (!isIdle()) return false;
    const account = captureMeetingAccount();
    startingRef.current = true;
    setStarting(true);
    try {
      if (localRecorder.available) return await startLocalManaged(input, account);
      try {
        await recording.startRecording();
      } catch {
        return false;
      }
      if (!account.isCurrent()) {
        await recording.cancelRecording().catch(Sentry.captureException);
        return false;
      }
      const context = input.context;
      let note: Note;
      try {
        const created =
          input.noteId != null
            ? beginMeetingInNote(input.noteId, {
                expectedSpeakerCount: input.expectedSpeakerCount,
              })
            : createMeetingNote({
                folderId: input.folderId,
                spaceId: input.spaceId,
                expectedSpeakerCount: input.expectedSpeakerCount,
                calendarEventId: context?.calendarEventId ?? null,
                title: context?.title ?? null,
                participants: context?.participants ?? null,
              });
        if (!created) {
          await recording.cancelRecording().catch(Sentry.captureException);
          alertMeetingStartFailed(MEETING_NOTE_UNAVAILABLE);
          return false;
        }
        note = created;
      } catch (error) {
        Sentry.captureException(error, {
          tags: {
            feature: 'meeting-calendar-context',
            calendar_context_operation: 'create_meeting_note',
            calendar_context_selected: !!context,
          },
        });
        await recording.cancelRecording().catch((cancelError) => {
          Sentry.captureException(cancelError, {
            tags: {
              feature: 'meeting-calendar-context',
              calendar_context_operation: 'cancel_after_context_failure',
            },
          });
        });
        return false;
      }
      enterMeeting(note, input, 'local');
      localInterruptionsRef.current = 0;
      setPhase('recording');
      return true;
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  };

  // Kept so a non-React stop can wait for a start that is still waiting on the recorder.
  const startPromiseRef = useRef<Promise<boolean> | null>(null);
  const startLocal = (input: MeetingStartInput): Promise<boolean> => {
    const started = startLocalInner(input);
    if (startingRef.current) startPromiseRef.current = started;
    return started;
  };

  // Cloud meetings don't pre-check the mic (the realtime session requests it); the note is
  // created up front so live captions have somewhere to land. A session whose start is refused
  // (no microphone, a call holding the audio session, the org's policy) ends the meeting at once
  // and takes the empty note with it (abandonFailedCloudStart); one that starts and later fails
  // waits for Stop.
  const startCloud = (input: MeetingStartInput): boolean => {
    if (!isIdle()) return false;
    const context = input.context;
    let note: Note;
    try {
      // Cloud realtime returns a flat transcript (no speakers).
      const created =
        input.noteId != null
          ? beginMeetingInNote(input.noteId, {
              expectedSpeakerCount: input.expectedSpeakerCount,
              diarizationEnabled: false,
            })
          : createMeetingNote({
              folderId: input.folderId,
              spaceId: input.spaceId,
              expectedSpeakerCount: input.expectedSpeakerCount,
              calendarEventId: context?.calendarEventId ?? null,
              title: context?.title ?? null,
              participants: context?.participants ?? null,
              diarizationEnabled: false,
            });
      if (!created) {
        alertMeetingStartFailed(MEETING_NOTE_UNAVAILABLE);
        return false;
      }
      note = created;
    } catch (error) {
      Sentry.captureException(error, {
        tags: {
          feature: 'meeting-calendar-context',
          calendar_context_operation: 'create_cloud_meeting_note',
          calendar_context_selected: !!context,
        },
      });
      return false;
    }
    enterMeeting(note, input, 'cloud');
    setPhase('cloud-recording');
    return true;
  };

  // The meeting is over, finished or abandoned; the next one starts from a clean slate.
  const returnToIdle = (): void => {
    noteIdRef.current = null;
    meetingStartedAtRef.current = null;
    expectedSpeakerCountRef.current = undefined;
    setNoteId(null);
    setTitle(null);
    setExpectedSpeakerCount(undefined);
    setMeetingStartedAt(null);
    setRawNotes('');
    lastSavedRawNotesRef.current = '';
    setPhase('idle');
  };
  // For callbacks held across renders; returnToIdle only uses setters and refs, so any render's works.
  const returnToIdleRef = useRef(returnToIdle);
  returnToIdleRef.current = returnToIdle;

  // Whether a finish still owns the session: no newer meeting and no detach since it began.
  const isCurrentGeneration = (generation: number): boolean => generationRef.current === generation;
  // Whether what a finish produced is still for the signed-in account: navigation and alerts about
  // another account's meeting must never reach this one.
  const isOwnAccount = (fence: MeetingAccountFence | null): boolean => fence?.isCurrent() ?? true;
  // Marks a meeting's note failed on a failure path. Never throws: the status write reads and
  // writes the database, and a throw here would skip the return to idle and leave the session in
  // 'processing' for the rest of the process. Safe after an account switch too: note ids are
  // never reused, so a write to a wiped row changes nothing.
  const failNoteSafely = (id: number): void => {
    try {
      markNoteFailed(id);
    } catch (markError) {
      Sentry.captureException(markError, {
        tags: { feature: 'meeting-session', operation: 'mark_note_failed' },
      });
    }
  };
  // A refused start in a note made beforehand: it goes back to waiting for its recording. Never
  // throws, for the same reason as failNoteSafely.
  const resetNoteToUnrecorded = (id: number): void => {
    try {
      if (notesRepository.getTranscriptionStatus(id) === 'recording') transitionStatus(id, 'idle');
    } catch (resetError) {
      Sentry.captureException(resetError, {
        tags: { feature: 'meeting-session', operation: 'reset_unrecorded_note' },
      });
      failNoteSafely(id);
    }
  };
  // Only called once the recorder has stopped and there is no audio to retry.
  // A new, untouched placeholder can go. Anything the user or sync contributed stays.
  const finishEmptyCapture = (
    id: number,
    existingNote: boolean,
    fence: MeetingAccountFence | null,
    generation: number,
  ): void => {
    if (!isCurrentGeneration(generation) || !isOwnAccount(fence)) {
      failNoteSafely(id);
      return;
    }
    try {
      const note = notesRepository.getNoteById(id);
      if (
        !note ||
        notesRepository.getTranscriptionStatus(id) !== 'recording' ||
        note.sourceFile ||
        note.transcript ||
        notesRepository.getSegments(id).length > 0
      ) {
        failNoteSafely(id);
        return;
      }
      if (
        !existingNote &&
        note.title === DEFAULT_MEETING_TITLE &&
        !note.content &&
        !rawNotesRef.current &&
        !note.enhancedContent &&
        !note.calendarEventId &&
        !note.participants &&
        !note.conflictServerNote
      ) {
        // The store refuses to delete the live note until the session lets go.
        returnToIdle();
        deleteNote(id);
      } else {
        resetNoteToUnrecorded(id);
      }
      alertMeetingStartFailed('Nothing was recorded. Tap Record meeting to try again.');
    } catch (error) {
      Sentry.captureException(error, {
        tags: { feature: 'meeting-session', operation: 'finish_empty_capture' },
      });
      failNoteSafely(id);
    }
  };
  // Reports a failed finish as a fixed message and a code: the error itself can carry a file path.
  const reportFinishFailure = (message: string, error: unknown): void => {
    Sentry.captureMessage(message, {
      level: 'error',
      tags: { feature: 'meeting-post-pass', error_code: errorCode(error) },
    });
  };

  const finish = async (onCaptureStopped: () => void): Promise<void> => {
    const finishingNoteId = noteIdRef.current;
    const finishingSpeakerCount = expectedSpeakerCountRef.current;
    const finishingExistingNote = existingNoteRef.current;
    const generation = generationRef.current;
    const fence = accountFenceRef.current;
    // After any await below, the session may have moved on without this finish.
    const settleIdle = (): void => {
      if (isCurrentGeneration(generation)) returnToIdle();
    };
    setPhase('processing');
    let recorderStopped = false;
    // Everything after the phase change is inside the try: a throw outside it would leave the
    // session in 'processing' for the rest of the process, refusing every new meeting.
    try {
      // Measured at Stop: transcription below can take minutes and must not count as missed time.
      const coverage = captureCoverage(
        recorderHealth.capturedMs,
        meetingStartedAtRef.current == null ? 0 : Date.now() - meetingStartedAtRef.current,
      );
      // The capture module wrote the meeting to the note's own path; expo-audio to a file in
      // Caches that is moved there below.
      const managed = localRecorder.available;
      if (managed) await localRecorder.stop();
      const uri = managed
        ? finishingNoteId != null
          ? meetingRecordingUri(finishingNoteId)
          : null
        : await recording.stopRecordingRaw();
      recorderStopped = true;
      onCaptureStopped();
      if (
        !uri ||
        finishingNoteId == null ||
        (await discardEmptyRecording(uri).catch(() => false))
      ) {
        if (finishingNoteId != null) {
          finishEmptyCapture(finishingNoteId, finishingExistingNote, fence, generation);
        }
        settleIdle();
        return;
      }
      const stableUri = managed
        ? uri
        : `${FileSystem.documentDirectory}meeting-${finishingNoteId}.wav`;
      if (!managed) {
        await FileSystem.copyAsync({ from: uri, to: stableUri });
        await excludeMeetingFileFromBackup(stableUri);
        // The recorder's own file is a second copy of the meeting that nothing else deletes.
        await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => undefined);
      }
      await runMeetingPipeline(finishingNoteId, stableUri, finishingSpeakerCount, {
        fence: fence ?? undefined,
      });
      reportMeetingFinished({
        path: 'local',
        coverage,
        interruptions: localInterruptionsRef.current,
        reconnects: 0,
        droppedSeconds: 0,
      });
      if (!isCurrentGeneration(generation)) return;
      returnToIdle();
      if (!isOwnAccount(fence)) return;
      setFinishedNoteId(finishingNoteId);
      alertIfPartialCapture(coverage);
    } catch (error) {
      if (finishingNoteId != null) {
        // Empty local captures already returned before this; a failure here means copying or
        // transcribing real audio failed, so never delete the note or discard audio as "empty".
        // The capture module's file is at the note's path even when its stop failed.
        if (recorderStopped || localRecorder.available) {
          await linkManagedRecording(finishingNoteId, { deleteIfEmpty: false });
        }
        failNoteSafely(finishingNoteId);
      }
      reportFinishFailure('meeting-local-finish-failed', error);
      settleIdle();
    }
  };

  const finishCloud = async (): Promise<void> => {
    // Read these before awaiting: the stop waits for the last turn and state moves on meanwhile.
    const captured = cloudMeeting.capturedSeconds;
    // From when capture began, not note creation: the first-run mic prompt and the connect
    // come in between and would read as missed meeting time.
    const elapsedMs = cloudMeeting.liveSinceMs == null ? 0 : Date.now() - cloudMeeting.liveSinceMs;
    const coverage = captureCoverage(
      (cloudMeeting.capturedSeconds - cloudMeeting.droppedSeconds) * 1000,
      elapsedMs,
    );
    const finishingNoteId = noteIdRef.current;
    const finishingExistingNote = existingNoteRef.current;
    const { interruptions, reconnects, droppedSeconds } = cloudMeeting;
    const generation = generationRef.current;
    const fence = accountFenceRef.current;
    const settleIdle = (): void => {
      if (isCurrentGeneration(generation)) returnToIdle();
    };
    setPhase('processing');
    // Set once the recording is on the note, so a failure afterwards doesn't look for it again.
    let recordingLinked = false;
    let recorderStopped = false;
    try {
      const result = await cloudMeeting.stop();
      recorderStopped = true;
      if (finishingNoteId == null) {
        settleIdle();
        return;
      }
      // Stop can win the race with the first frame even without a stream error.
      // Check the managed path too: a session that never attached can return no URI.
      if (!result.utterances.some((turn) => turn.text.trim())) {
        const uri = result.recordingUri ?? meetingRecordingUri(finishingNoteId);
        if (await discardEmptyRecording(uri).catch(() => false)) {
          finishEmptyCapture(finishingNoteId, finishingExistingNote, fence, generation);
          settleIdle();
          return;
        }
        result.recordingUri = uri;
      }
      // Linked before finalizing and before a failure: a failed note keeping its recording is
      // what Retry needs later.
      if (result.recordingUri) {
        notesRepository.updateNoteMeta(finishingNoteId, { sourceFile: result.recordingUri });
        recordingLinked = true;
      }
      const { owedMs, unsavedOwedMs = 0 } = await finalizeCloudMeeting(
        finishingNoteId,
        result,
        captured,
        {
          fence: fence ?? undefined,
        },
      );
      reportMeetingFinished({
        path: 'cloud',
        coverage,
        interruptions,
        reconnects,
        droppedSeconds,
      });
      if (!isCurrentGeneration(generation)) return;
      returnToIdle();
      if (!isOwnAccount(fence)) return;
      setFinishedNoteId(finishingNoteId);
      alertCloudMeetingCapture({
        elapsedMs,
        capturedMs: captured * 1000,
        // With a recording, audio the stream dropped is transcribed from the file (now, or
        // later when its list was saved), so nothing it recorded is missed.
        missedMs: result.recordingUri ? 0 : droppedSeconds * 1000,
        // Done, but part of the recording is still waiting to be transcribed: without this
        // the note would look complete until the stretches appear on their own later.
        owedMs,
        // Recorded, but its list of owed audio could not be saved, so it never will be.
        unsavedMs: unsavedOwedMs,
      });
    } catch (error) {
      if (finishingNoteId != null) {
        const empty =
          !recordingLinked &&
          (await linkManagedRecording(finishingNoteId, { deleteIfEmpty: recorderStopped }));
        if (recorderStopped && empty)
          finishEmptyCapture(finishingNoteId, finishingExistingNote, fence, generation);
        else failNoteSafely(finishingNoteId);
      }
      reportFinishFailure('meeting-finalize-failed', error);
      settleIdle();
    }
  };

  // A stop that failed before the recording was linked: the file the capture module wrote at the
  // note's managed path is still the meeting, and a failed note keeping it is what Retry needs.
  // Returns true only when `deleteIfEmpty` is true and the managed path is known to hold no audio.
  const linkManagedRecording = async (
    id: number,
    { deleteIfEmpty = true }: { deleteIfEmpty?: boolean } = {},
  ): Promise<boolean> => {
    try {
      const uri = meetingRecordingUri(id);
      if (deleteIfEmpty) {
        if (await discardEmptyRecording(uri)) return true;
      } else {
        const info = await FileSystem.getInfoAsync(uri);
        if (!info.exists || typeof info.size !== 'number' || info.size <= WAV_HEADER_BYTES) {
          return false;
        }
      }
      notesRepository.updateNoteMeta(id, { sourceFile: uri });
    } catch (linkError) {
      Sentry.captureException(linkError, {
        tags: { feature: 'meeting-session', operation: 'link_recording_after_failure' },
      });
    }
    return false;
  };

  // The failure this session already ended a meeting for: the effect and a Stop can both see it.
  const handledStartFailureRef = useRef<MeetingStartFailure | null>(null);
  // A cloud start the session or the org refused keeps nothing and leaves no session to stop, so
  // there is nothing to finish: the meeting ends now rather than waiting for Stop, and its note goes
  // unless the user already wrote in it. Synchronous, so no newer meeting can start in between.
  const abandonFailedCloudStart = (failure: MeetingStartFailure): void => {
    if (phaseRef.current !== 'cloud-recording' || finishingRef.current) return;
    if (handledStartFailureRef.current === failure) return;
    handledStartFailureRef.current = failure;
    const id = noteIdRef.current;
    const fence = accountFenceRef.current;
    const existingNote = existingNoteRef.current;
    const isCalendarNote = id != null && !!notesRepository.getNoteById(id)?.calendarEventId;
    const keepNote = existingNote || isCalendarNote || rawNotesRef.current.trim() !== '';
    // Before the session lets go of the note: the debounce stops with the meeting.
    if (keepNote) saveRawNotesNow();
    // First, so the store no longer refuses to delete the live meeting's note.
    returnToIdle();
    if (id == null) return;
    // An org refusal comes after capture began writing the meeting's file. None of it is kept,
    // or the launch repair would link it to a kept note for a Retry the org refuses again.
    FileSystem.deleteAsync(meetingRecordingUri(id), { idempotent: true }).catch(() => undefined);
    // Another account's note is never deleted from here, and nothing about it is shown.
    if ((existingNote || isCalendarNote) && isOwnAccount(fence)) {
      // The note was there before the meeting (or linked to a calendar event): wait for a retry.
      resetNoteToUnrecorded(id);
    } else if (keepNote || !isOwnAccount(fence)) {
      failNoteSafely(id);
    } else {
      try {
        // A soft delete: sync drops a note that never reached the cloud without a request, and
        // removes the cloud copy of one whose create went out while the start was failing.
        deleteNote(id);
      } catch (deleteError) {
        Sentry.captureException(deleteError, {
          tags: { feature: 'meeting-session', operation: 'delete_unstarted_note' },
        });
        failNoteSafely(id);
      }
    }
    if (!isOwnAccount(fence)) return;
    const notice = meetingStartFailureNotice(failure);
    if (notice.kind === 'mic-permission') showMicPermissionAlert();
    else alertMeetingStartFailed(notice.message);
  };
  const abandonFailedCloudStartRef = useRef(abandonFailedCloudStart);
  abandonFailedCloudStartRef.current = abandonFailedCloudStart;
  const cloudStartFailure = cloudMeeting.startFailure;
  useEffect(() => {
    if (cloudStartFailure != null) abandonFailedCloudStartRef.current(cloudStartFailure);
  }, [cloudStartFailure]);

  const endMeeting = async (): Promise<void> => {
    const active = phaseRef.current;
    if ((active !== 'recording' && active !== 'cloud-recording') || finishingRef.current) return;
    // A Stop that reaches a refused start before its effect does ends it the same way, once.
    const refusal = cloudEndRef.current?.startFailure ?? cloudMeeting.startFailure;
    if (active === 'cloud-recording' && refusal != null) {
      abandonFailedCloudStart(refusal);
      return;
    }
    finishingRef.current = true;
    const generation = generationRef.current;
    let markCaptured: () => void = () => undefined;
    const captured = new Promise<void>((resolve) => {
      markCaptured = resolve;
    });
    const done = (async (): Promise<void> => {
      try {
        // Saved before the stop awaits anything: the debounce is cancelled once processing starts.
        saveRawNotesNow();
        await (active === 'cloud-recording' ? finishCloud() : finish(markCaptured));
      } finally {
        // Also on failure, so a waiter on the capture never hangs.
        markCaptured();
        // A detached finish no longer owns these: they may belong to the meeting after it.
        if (isCurrentGeneration(generation)) {
          finishingRef.current = false;
          inFlightFinishRef.current = null;
        }
      }
    })();
    if (finishingRef.current) {
      inFlightFinishRef.current = {
        path: active === 'cloud-recording' ? 'cloud' : 'local',
        captured,
        done,
      };
    }
    await done;
  };
  // Callers (the lock screen, a later screen, a sign-out) hold one identity across renders; it
  // must still finish with this render's values, as the screen's own handler did.
  const endMeetingRef = useRef(endMeeting);
  endMeetingRef.current = endMeeting;
  const stop = useCallback((): Promise<void> => endMeetingRef.current(), []);

  // Handed to non-React callers (sign-out). Reads refs only, so it never goes stale.
  const stopSettled = useCallback(async (): Promise<void> => {
    if (startingRef.current) {
      await startPromiseRef.current?.catch(() => undefined);
    }
    if (inFlightFinishRef.current == null) endMeetingRef.current().catch(Sentry.captureException);
    const inFlight = inFlightFinishRef.current;
    if (inFlight == null) return;
    // A cloud finalise needs the session, so sign-out waits for all of it. On-device processing
    // can take minutes, so once capture has stopped it carries on alone. That is safe for the next
    // account: the pipeline holds the account it started under (accountFenceRef) and skips cloud
    // calls and voice-profile matching if the account changed; only on-device work continues, and
    // once the account changes the session lets go of it (detachFinish).
    await (inFlight.path === 'local' ? inFlight.captured : inFlight.done);
  }, []);
  // Lets a running finish carry on without the session: the generation moves on, so none of its
  // later effects (idle, navigation, alerts) apply, and the session is free for the next meeting.
  const detachFinish = useCallback((): void => {
    generationRef.current += 1;
    finishingRef.current = false;
    inFlightFinishRef.current = null;
    returnToIdleRef.current();
  }, []);

  // Nothing is settled when the provider unmounts: it sits above everything, so that only happens
  // on dev Fast Refresh, and a real process death runs no clean-up at all. Launch recovery
  // (meetingRecovery.ts) owns a note left in "recording": it links the file and backfills the tail.
  useEffect(() => {
    registerActiveMeeting({
      isActive: () => phaseRef.current !== 'idle' || startingRef.current,
      stop: stopSettled,
      noteId: () => noteIdRef.current,
    });
    return () => registerActiveMeeting(null);
  }, [stopSettled]);

  // A meeting belongs to the account that started it. Only a real change counts: not the first
  // sign-in at launch, not a guest session starting (both are null before), and not an anonymous
  // session signing up, which sync treats as the same person (isAccountLink).
  const userId = useAuthStore((state) => state.user?.id ?? null);
  const previousUserIdRef = useRef(userId);
  useEffect(() => {
    const previous = previousUserIdRef.current;
    previousUserIdRef.current = userId;
    if (previous == null || previous === userId) return;
    if (userId != null && isAccountLink(previous, userId)) return;
    // A finished meeting of the previous account must not open in this one.
    setFinishedNoteId(null);
    if (phaseRef.current === 'idle' && !startingRef.current) return;
    stopSettled()
      .then(() => {
        // Capture has stopped; what remains is the previous account's on-device processing, which
        // must neither hold the session (FINISHING… in the bar, new meetings refused) nor report
        // into this account when it ends.
        if (phaseRef.current === 'processing') detachFinish();
      })
      .catch(Sentry.captureException);
  }, [userId, stopSettled, detachFinish]);

  const acknowledgeFinished = useCallback((): void => setFinishedNoteId(null), []);

  const meetingActivityPhase: MeetingActivityPhase =
    phase === 'recording' || phase === 'cloud-recording'
      ? 'recording'
      : phase === 'processing'
        ? 'processing'
        : 'idle';
  useMeetingLiveActivity({
    phase: meetingActivityPhase,
    title,
    startedAt: meetingStartedAt,
    capturing,
    capturedSeconds,
    onEndRequested: () => {
      stop().catch(Sentry.captureException);
    },
  });

  // An ended cloud session never resumes, so it is never announced as paused.
  const canResumeCapture =
    meetingActivityPhase === 'recording' && !(path === 'cloud' && cloudMeeting.status === 'error');
  const isCurrentCapture = useCallback(
    () =>
      generationRef.current === captureGeneration &&
      !finishingRef.current &&
      (phaseRef.current === 'recording' ||
        (phaseRef.current === 'cloud-recording' && cloudEndRef.current == null)) &&
      accountFenceRef.current?.isCurrent() === true,
    [captureGeneration],
  );
  // Wait for actual audio so the notification prompt never lands on the microphone prompt.
  const requestPauseNotifications = useCapturePausedPermission(
    canResumeCapture && capturedSeconds > 0 ? isCurrentCapture : null,
  );
  useCapturePausedNotification(canResumeCapture, capturing);

  const value: MeetingSession = {
    phase,
    path,
    noteId,
    title,
    expectedSpeakerCount,
    capturing,
    capturedSeconds,
    requestPauseNotifications,
    starting,
    cloud: {
      status: cloudMeeting.status,
      error: cloudMeeting.error,
      startFailure: cloudMeeting.startFailure,
      utterances: cloudMeeting.utterances,
      partialText: cloudMeeting.partialText,
      liveSinceMs: cloudMeeting.liveSinceMs,
      recording: cloudMeeting.recording,
    },
    rawNotes,
    setRawNotes,
    startLocal,
    startCloud,
    stop,
    finishedNoteId,
    acknowledgeFinished,
  };

  const liveMeetingNoteId = phase !== 'idle' ? noteId : null;

  return (
    <MeetingSessionContext.Provider value={value}>
      <LiveMeetingNoteContext.Provider value={liveMeetingNoteId}>
        <MeetingOpenContext.Provider value={phase !== 'idle'}>
          {children}
        </MeetingOpenContext.Provider>
      </LiveMeetingNoteContext.Provider>
    </MeetingSessionContext.Provider>
  );
}

export function useMeetingSession(): MeetingSession {
  const session = useContext(MeetingSessionContext);
  if (session == null) {
    throw new Error('useMeetingSession must be used inside a MeetingSessionProvider.');
  }
  return session;
}
