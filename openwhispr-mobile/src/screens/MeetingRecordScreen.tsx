import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { Alert, ScrollView, View } from 'react-native';
import { router, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useHeaderHeight, useNavigation } from 'expo-router/react-navigation';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { Button } from '@/components/ui/Button';
import { readableColumn } from '@/components/ui/readableColumn';
import { ProcessingWaveform } from '@/components/features/WaveformVisualizer';
import { CalendarEventPicker } from '@/components/notes/CalendarEventPicker';
import { CapturePausedPermissionBanner } from '@/components/notes/CapturePausedPermissionBanner';
import { CloudMeetingRecording } from '@/components/notes/CloudMeetingRecording';
import {
  useMeetingSession,
  type MeetingSession,
  type MeetingStartInput,
} from '@/components/notes/MeetingSessionProvider';
import { RecordingNotesCard } from '@/components/notes/RecordingNotesCard';
import { SpeakerCountPrompt } from '@/components/notes/SpeakerCountPrompt';
import { BRAND } from '@/config/colors';
import { calendarRepository } from '@/data/calendarRepository';
import type { GoogleCalendarEvent } from '@/data/calendarTypes';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import { useSuperwallGate } from '@/hooks/useSuperwallGate';
import { canRunCloudMeeting } from '@/lib/accountAccess';
import {
  alertMeetingStartFailed,
  alertMeetingStorageFull,
  alertMeetingStorageLow,
  confirmEndMeeting,
} from '@/lib/alerts';
import { checkMeetingStorage } from '@/lib/notes/meetingStorage';
import { MEETING_NOTE_UNAVAILABLE } from '@/lib/notes/meetingNote';
import {
  buildCalendarMeetingContext,
  getSpeakerCountSuggestion,
  parseCalendarParticipants,
} from '@/lib/calendar/meetingContext';
import { LOCAL_MODEL_TITLES } from '@/lib/localModelCatalog';
import { getMeetingCalendarEventSuggestions } from '@/lib/calendar/meetingSuggestions';
import { Sentry } from '@/lib/sentry';
import { formatClock, type MeetingSessionPhase } from '@/lib/notes/meetingCapture';
import { SUPERWALL_PLACEMENTS } from '@/lib/superwall';
import { useAuthStore } from '@/store/useAuthStore';
import { useGoogleCalendarStore } from '@/store/useGoogleCalendarStore';
import { meetingNoteBlockedByPrivateMode, useNotesStore } from '@/store/useNotesStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { modelDownloadHref } from '@/lib/modelDownloadLink';

// What the screen walks through before a meeting exists; once one does, the session's phase wins.
type PreStartPhase = 'prompt' | 'unsupported' | 'needs-model' | 'downloading';
// The summary is written once the note is open, where the note shows its own progress.
const LOCAL_PIPELINE_STAGES: Partial<Record<string, { title: string; detail: string }>> = {
  transcribing: {
    title: 'Transcribing…',
    detail: 'Turning the recording into text on this device',
  },
  diarizing: { title: 'Identifying speakers…', detail: 'Working out who said what' },
};

type Phase = PreStartPhase | 'starting' | Exclude<MeetingSessionPhase, 'idle'>;

/**
 * A view of the app-wide meeting session: it gathers what a meeting needs and starts one, then
 * shows it. Leaving the screen (Back, a tab switch) never stops the meeting; only Stop does.
 */
export const MeetingRecordScreen = (): React.JSX.Element => {
  const revision = useGoogleCalendarStore((s) => s.accountRevision);
  return <MeetingRecord key={revision} revision={revision} />;
};

const MeetingRecord = ({ revision }: { revision: number }): React.JSX.Element => {
  const session = useMeetingSession();
  // Callbacks that resolve later (a download, the paywall) must start with the current session.
  const sessionRef = useRef<MeetingSession>(session);
  sessionRef.current = session;
  const confirmStop = useCallback((): void => {
    const current = sessionRef.current;
    // Capture has already permanently stopped on a cloud error; don't ask "Keep recording".
    if (current.path === 'cloud' && current.cloud.status === 'error') {
      current.stop().catch(Sentry.captureException);
      return;
    }
    confirmEndMeeting(() => {
      sessionRef.current.stop().catch(Sentry.captureException);
    });
  }, []);
  const [localPhase, setLocalPhase] = useState<PreStartPhase>('prompt');
  const [count, setCount] = useState<number | undefined>(undefined);
  const [calendarEvents, setCalendarEvents] = useState<GoogleCalendarEvent[]>([]);
  const [selectedCalendarEventId, setSelectedCalendarEventId] = useState<number | null>(null);
  // Tracks a calendar note created from the picker so retrying after an empty stop reuses it.
  const lastCalendarNoteRef = useRef<{ eventId: number; noteId: number } | null>(null);
  // A download or paywall that resolves after the user has left must not start a meeting.
  const mountedRef = useRef(true);
  const gateAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      gateAbortRef.current?.abort();
    };
  }, []);

  // A finish reported before this screen opened belongs to a meeting the user already left; it is
  // acknowledged without navigating. Latched at mount so StrictMode's second effect run agrees.
  const staleFinishRef = useRef<number | null>(session.finishedNoteId);
  // Every finish this screen has navigated for, so StrictMode's second effect run or a re-render
  // never replaces to the same note twice. Kept for the screen's life.
  const navigatedNoteRef = useRef<number | null>(null);
  // Set when this screen replaces itself with the finished note, so the render after the
  // acknowledgement keeps the processing view instead of flashing the prompt. State, not a ref:
  // clearing it (the screen is shown again, or a new meeting starts) must re-render.
  const [handedOff, setHandedOff] = useState(false);
  const handingOff =
    session.phase === 'idle' &&
    ((session.finishedNoteId != null && session.finishedNoteId !== staleFinishRef.current) ||
      handedOff);
  // While the provider waits for the recorder the meeting has no phase yet; the prompt would
  // invite a second start the provider refuses anyway.
  const phase: Phase = handingOff
    ? 'processing'
    : session.phase !== 'idle'
      ? session.phase
      : session.starting
        ? 'starting'
        : localPhase;

  const navigation = useNavigation();
  const headerHeight = useHeaderHeight();
  const insets = useSafeAreaInsets();
  // Only the recording phase has a notes field to keep above the keyboard.
  const keyboardHeight = useKeyboardHeight(phase === 'recording');
  const googleCalendarAccounts = useGoogleCalendarStore((s) => s.accounts);
  const loadGoogleCalendars = useGoogleCalendarStore((s) => s.load);
  const isDiarizerAvailable = useNotesStore((s) => s.isDiarizerAvailable);
  const isDiarizerModelReady = useNotesStore((s) => s.isDiarizerModelReady);
  const isLocalAsrModelReady = useNotesStore((s) => s.isLocalAsrModelReady);
  const missingMeetingAsrModel = useNotesStore((s) => s.missingMeetingAsrModel);
  const downloadDiarizerModel = useNotesStore((s) => s.downloadDiarizerModel);
  const { register: registerSuperwallGate } = useSuperwallGate();
  // Where the meeting was started from; createMeetingNote files it there when it still can.
  // Ignored while a meeting runs: it was filed when it started.
  const params = useLocalSearchParams<{ folderId?: string; spaceId?: string; noteId?: string }>();
  const startedIn = {
    folderId: params.folderId ? Number(params.folderId) : undefined,
    spaceId: params.spaceId ? Number(params.spaceId) : undefined,
  };
  // A meeting note made from Coming up records into itself, with its own meeting's title and
  // attendees. A stale route must never silently start a different meeting.
  const getNoteById = useNotesStore((s) => s.getNoteById);
  // The on-device pipeline moves the note through its statuses while this screen waits.
  const processingNoteId =
    phase === 'processing' && session.path === 'local'
      ? (session.noteId ?? session.finishedNoteId)
      : null;
  const processingStatus = useNotesStore((s) =>
    processingNoteId == null
      ? null
      : ((s.notes.find((note) => note.id === processingNoteId) ?? s.getNoteById?.(processingNoteId))
          ?.transcriptionStatus ?? null),
  );
  const targetNote = useMemo(() => {
    const id = params.noteId ? Number(params.noteId) : NaN;
    if (!Number.isFinite(id) || !getNoteById) return null;
    const note = getNoteById(id);
    if (!note || note.deletedAt != null || note.noteType !== 'meeting') return null;
    return (note.transcriptionStatus ?? 'idle') === 'idle' ? note : null;
  }, [getNoteById, params.noteId]);
  const targetSpeakerHint = useMemo(
    () =>
      targetNote
        ? getSpeakerCountSuggestion(
            parseCalendarParticipants(targetNote.participants ?? null) ?? [],
          )
        : undefined,
    [targetNote],
  );

  // Whether the user is looking at this screen. A screen left mounted in the Notes stack while
  // the user is on another tab must not pull them into the note when a meeting finishes.
  const focusedRef = useRef(false);
  const { finishedNoteId, acknowledgeFinished } = session;
  useEffect(() => {
    if (finishedNoteId == null) return;
    if (!focusedRef.current && finishedNoteId !== navigatedNoteRef.current) {
      // Acknowledged like a finish from before the screen opened: on return, the start prompt.
      staleFinishRef.current = finishedNoteId;
    }
    if (finishedNoteId === staleFinishRef.current) {
      acknowledgeFinished();
      return;
    }
    if (navigatedNoteRef.current === finishedNoteId) return;
    navigatedNoteRef.current = finishedNoteId;
    setHandedOff(true);
    const route = `/(tabs)/(notes)/${finishedNoteId}` as const;
    // Reopening from the live note or the meeting bar supplies no target parameter.
    // Return to the original editor only when it's the same note.
    const state = navigation.getState();
    const previous = state?.routes[state.index - 1];
    if (
      previous?.name === '[id]' &&
      previous.params &&
      'id' in previous.params &&
      String(previous.params.id) === String(finishedNoteId)
    ) {
      router.back();
    } else {
      router.replace(route);
    }
    acknowledgeFinished();
  }, [finishedNoteId, acknowledgeFinished, navigation]);

  // A screen the replace didn't remove (or one the user comes back to) must not stay on
  // "Preparing meeting notes…": once it has been left and is shown again, show its normal phase.
  const blurredRef = useRef(false);
  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      if (blurredRef.current) {
        blurredRef.current = false;
        setHandedOff(false);
      }
      return () => {
        focusedRef.current = false;
        blurredRef.current = true;
      };
    }, []),
  );
  // A new meeting replaces the finished one; when it ends, its own outcome decides the view.
  useEffect(() => {
    if (session.phase !== 'idle') setHandedOff(false);
  }, [session.phase]);

  useEffect(() => {
    if (
      session.phase !== 'idle' &&
      session.noteId != null &&
      selectedCalendarEventId != null &&
      !targetNote
    ) {
      lastCalendarNoteRef.current = { eventId: selectedCalendarEventId, noteId: session.noteId };
    }
  }, [session.noteId, session.phase, selectedCalendarEventId, targetNote]);

  const accountsById = useMemo(
    () => new Map(googleCalendarAccounts.map((account) => [account.id, account])),
    [googleCalendarAccounts],
  );
  const selectedCalendarEvent = useMemo(
    () => calendarEvents.find((event) => event.id === selectedCalendarEventId) ?? null,
    [calendarEvents, selectedCalendarEventId],
  );
  const selectedMeetingContext = useMemo(() => {
    if (!selectedCalendarEvent) return null;
    try {
      return buildCalendarMeetingContext(
        selectedCalendarEvent,
        accountsById.get(selectedCalendarEvent.accountId),
      );
    } catch (error) {
      Sentry.captureException(error, {
        tags: { feature: 'meeting-calendar-context', calendar_context_operation: 'build' },
      });
      return null;
    }
  }, [accountsById, selectedCalendarEvent]);

  useEffect(() => {
    if (phase !== 'prompt') return;
    loadGoogleCalendars().catch((error) => {
      Sentry.captureException(error, { tags: { feature: 'meeting-calendar-suggestions' } });
    });
  }, [loadGoogleCalendars, phase]);

  useEffect(() => {
    if (phase !== 'prompt') return;
    try {
      const events = getMeetingCalendarEventSuggestions(googleCalendarAccounts, calendarRepository);
      setCalendarEvents(events);
      setSelectedCalendarEventId((current) =>
        current != null && !events.some((event) => event.id === current) ? null : current,
      );
    } catch (error) {
      setCalendarEvents([]);
      setSelectedCalendarEventId(null);
      Sentry.captureException(error, { tags: { feature: 'meeting-calendar-suggestions' } });
    }
  }, [googleCalendarAccounts, phase]);

  const resolveReusableCalendarNote = () => {
    if (targetNote || !selectedCalendarEvent) return null;
    const recent = lastCalendarNoteRef.current;
    if (!recent || recent.eventId !== selectedCalendarEvent.id || !getNoteById) return null;
    const note = getNoteById(recent.noteId);
    if (
      !note ||
      note.deletedAt != null ||
      note.noteType !== 'meeting' ||
      (note.transcriptionStatus ?? 'idle') !== 'idle' ||
      note.sourceFile ||
      note.transcript ||
      (selectedMeetingContext?.calendarEventId &&
        note.calendarEventId !== selectedMeetingContext.calendarEventId)
    ) {
      return null;
    }
    return note;
  };

  const buildStartInput = (
    expected: number | undefined,
    reusedNoteId: number | undefined = resolveReusableCalendarNote()?.id,
  ): MeetingStartInput =>
    targetNote || reusedNoteId != null
      ? {
          expectedSpeakerCount: expected,
          context: null,
          noteId: targetNote?.id ?? reusedNoteId,
        }
      : {
          expectedSpeakerCount: expected,
          folderId: startedIn.folderId,
          spaceId: startedIn.spaceId,
          context: selectedMeetingContext,
        };

  // Both paths write the meeting to a file, and one that fills the disk mid-meeting loses the
  // rest. Asked right before the start, so a meeting another gate refuses never hears about
  // storage; false also when the screen or the account went away during the read, and for a
  // second tap while the first is still reading.
  const checkingStorageRef = useRef(false);
  const hasRoomToRecord = async (): Promise<boolean> => {
    if (checkingStorageRef.current) return false;
    checkingStorageRef.current = true;
    const storage = await checkMeetingStorage().finally(() => {
      checkingStorageRef.current = false;
    });
    if (
      !mountedRef.current ||
      useGoogleCalendarStore.getState().accountRevision !== revision ||
      sessionRef.current.phase !== 'idle'
    ) {
      return false;
    }
    if (storage.level === 'full') {
      alertMeetingStorageFull();
      return false;
    }
    if (storage.level === 'low') alertMeetingStorageLow(storage.minutes);
    return true;
  };

  // Once the session holds the meeting its phase is shown, so the screen's own phase goes back to
  // the prompt: that is what shows if the meeting fails to start or ends without a note.
  const startLocalMeeting = async (input: MeetingStartInput): Promise<void> => {
    if (await hasRoomToRecord()) await sessionRef.current.startLocal(input);
    if (mountedRef.current) setLocalPhase('prompt');
  };

  // A private note stays on this device, so recording into one takes the on-device path even in
  // Cloud mode.
  const isCloudMeeting = (noteIdForCheck?: number): boolean =>
    canRunCloudMeeting(
      useAuthStore.getState().user,
      useProcessingModeStore.getState().activeMode,
    ) && !(noteIdForCheck != null && getNoteById?.(noteIdForCheck)?.isPrivate === 1);

  const begin = async (expected: number | undefined): Promise<void> => {
    if (useGoogleCalendarStore.getState().accountRevision !== revision) return;
    // A meeting already running is shown instead of the prompt; never start a second one.
    if (sessionRef.current.phase !== 'idle') return;
    const reused = resolveReusableCalendarNote();
    const target = targetNote ? getNoteById(targetNote.id) : reused;
    if (params.noteId != null && !target) {
      alertMeetingStartFailed(MEETING_NOTE_UNAVAILABLE);
      return;
    }
    if (target && meetingNoteBlockedByPrivateMode(target)) {
      Alert.alert(
        'Switch to Cloud mode to record',
        'This note is in a team space, and Private mode keeps meetings on this device. Switch to Cloud mode to record into it.',
      );
      return;
    }
    setCount(expected);
    const input = buildStartInput(expected, reused?.id);
    // Cloud realtime path (signed in + not private): stream live captions instead of the
    // on-device whisper + diarizer pipeline, skipping the on-device model gates below.
    if (isCloudMeeting(target?.id)) {
      if (await hasRoomToRecord()) sessionRef.current.startCloud(input);
      return;
    }
    // Don't walk the user through record → transcribe only to fail: gate on platform support and a
    // downloaded speech model up front.
    if (!(await isDiarizerAvailable())) {
      if (mountedRef.current) setLocalPhase('unsupported');
      return;
    }
    if (!(await isLocalAsrModelReady())) {
      const missing = await missingMeetingAsrModel();
      if (!mountedRef.current) return;
      const title = missing ? LOCAL_MODEL_TITLES[missing] : 'a local speech model';
      Alert.alert(
        'Speech model needed',
        `Download ${title} in Settings → AI Models → Dictation → Manage downloads, then try again.`,
        [
          { text: 'Not now', style: 'cancel' },
          { text: 'Download', onPress: () => router.push(modelDownloadHref('speech')) },
        ],
      );
      setLocalPhase('prompt');
      return;
    }
    if (!(await isDiarizerModelReady())) {
      if (mountedRef.current) setLocalPhase('needs-model');
      return;
    }
    if (!mountedRef.current) return;

    gateAbortRef.current?.abort();
    const gateAbort = new AbortController();
    gateAbortRef.current = gateAbort;
    await registerSuperwallGate({
      placement: SUPERWALL_PLACEMENTS.meetingRecordStart,
      params: { expectedSpeakerCount: expected ?? 0 },
      requiresAccount: false,
      signal: gateAbort.signal,
      feature: () => {
        startLocalMeeting(input).catch((error) => {
          Sentry.captureException(error);
          if (mountedRef.current) setLocalPhase('prompt');
        });
      },
    });
  };

  const confirmDownload = async (): Promise<void> => {
    setLocalPhase('downloading');
    try {
      await downloadDiarizerModel();
      await startLocalMeeting(buildStartInput(count));
    } catch (error) {
      Sentry.captureException(error);
      if (mountedRef.current) setLocalPhase('prompt');
    }
  };

  if (phase === 'prompt') {
    return (
      <SpeakerCountPrompt
        eventSlot={
          params.noteId == null && calendarEvents.length > 0 ? (
            <CalendarEventPicker
              events={calendarEvents}
              selectedEventId={selectedCalendarEventId}
              accountsById={accountsById}
              onSelect={setSelectedCalendarEventId}
            />
          ) : null
        }
        selectedEventTitle={targetNote ? targetNote.title : (selectedMeetingContext?.title ?? null)}
        countHint={targetNote ? targetSpeakerHint : selectedMeetingContext?.suggestedSpeakerCount}
        countHintKey={targetNote ? `note-${targetNote.id}` : selectedCalendarEventId}
        onSubmit={(n) => {
          begin(n).catch((error) => {
            Sentry.captureException(error);
            if (mountedRef.current) setLocalPhase('prompt');
          });
        }}
      />
    );
  }
  if (phase === 'unsupported') {
    return (
      <View className="flex-1 bg-systemBackground">
        <View className="flex-1 gap-4 px-6" style={[readableColumn, { paddingTop: headerHeight }]}>
          <Text accessibilityRole="header" className="text-2xl font-bold text-label">
            Not available on this device
          </Text>
          <Text className="text-base text-secondaryLabel">
            Meeting diarization runs on the Apple Neural Engine and needs iOS 17+ in a development
            or production build (not Expo Go or other platforms).
          </Text>
          <Button variant="secondary" onPress={() => router.back()}>
            Go back
          </Button>
        </View>
      </View>
    );
  }
  if (phase === 'needs-model') {
    return (
      <View className="flex-1 bg-systemBackground">
        <View className="flex-1 gap-4 px-6" style={[readableColumn, { paddingTop: headerHeight }]}>
          <Text accessibilityRole="header" className="text-2xl font-bold text-label">
            Download diarization model
          </Text>
          <Text className="text-base text-secondaryLabel">
            A one-time ~100 MB download. Runs fully on-device after that.
          </Text>
          <Button
            testID="model-download"
            onPress={() => {
              confirmDownload().catch(Sentry.captureException);
            }}
          >
            Download
          </Button>
          <Button testID="model-cancel" variant="secondary" onPress={() => setLocalPhase('prompt')}>
            Cancel
          </Button>
        </View>
      </View>
    );
  }
  if (phase === 'recording') {
    const { expectedSpeakerCount, capturing, capturedSeconds } = session;
    const countLabel =
      expectedSpeakerCount != null
        ? `${expectedSpeakerCount} ${expectedSpeakerCount === 1 ? 'person' : 'people'}`
        : 'Auto-detecting';
    // The view fills the screen, so the keyboard covers the home-indicator inset too.
    const footerBottomPadding =
      keyboardHeight > 0 ? keyboardHeight + 12 : Math.max(insets.bottom + 32, 56);
    return (
      <View className="flex-1 bg-systemBackground">
        <View className="flex-1 px-6" style={[readableColumn, { paddingTop: headerHeight }]}>
          <ScrollView
            className="grow-0"
            alwaysBounceVertical={false}
            scrollsToTop={false}
            contentContainerClassName="items-center pb-2 pt-4"
          >
            <View className="mb-3 flex-row items-center gap-2">
              <View
                className={`h-2 w-2 rounded-full ${capturing ? 'bg-systemRed' : 'bg-tertiaryLabel'}`}
              />
              <Text className="text-[14px] font-medium text-secondaryLabel">
                {capturing ? 'Recording' : 'Not recording'}
              </Text>
            </View>
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              className="text-[60px] font-semibold leading-none tracking-tight text-label"
              style={{ fontVariant: ['tabular-nums'] }}
            >
              {formatClock(capturedSeconds)}
            </Text>
            {capturing ? null : (
              <Text className="mt-3 text-center text-[13px] text-systemRed">
                The microphone was interrupted. Trying to resume…
              </Text>
            )}
            <View className="mt-5 flex-row flex-wrap justify-center gap-2">
              <View
                className="rounded-full border border-separator bg-secondarySystemGroupedBackground px-3 py-1.5"
                style={{ borderCurve: 'continuous' }}
              >
                <Text className="text-[12px] font-semibold text-secondaryLabel">{countLabel}</Text>
              </View>
              <View
                className="rounded-full border border-separator bg-secondarySystemGroupedBackground px-3 py-1.5"
                style={{ borderCurve: 'continuous' }}
              >
                <Text className="text-[12px] font-semibold text-secondaryLabel">On-device</Text>
              </View>
            </View>
          </ScrollView>
          <RecordingNotesCard
            className="mb-4 mt-6"
            value={session.rawNotes}
            onChangeText={session.setRawNotes}
            keyboardVisible={keyboardHeight > 0}
          />
          {session.requestPauseNotifications && keyboardHeight === 0 ? (
            <CapturePausedPermissionBanner onContinue={session.requestPauseNotifications} />
          ) : null}
          <View style={{ paddingBottom: footerBottomPadding }}>
            <Button testID="meeting-stop" variant="destructive" size="lg" onPress={confirmStop}>
              Stop
            </Button>
          </View>
        </View>
      </View>
    );
  }

  if (phase === 'cloud-recording') {
    return (
      <CloudMeetingRecording
        status={session.cloud.status}
        captureStarted={session.cloud.liveSinceMs !== null}
        error={session.cloud.error}
        startFailed={session.cloud.startFailure != null}
        recording={session.cloud.recording}
        capturedSeconds={session.capturedSeconds}
        rawNotes={session.rawNotes}
        onChangeRawNotes={session.setRawNotes}
        utterances={session.cloud.utterances}
        partialText={session.cloud.partialText}
        onRequestPauseNotifications={session.requestPauseNotifications}
        onStop={confirmStop}
      />
    );
  }

  if (phase === 'starting') {
    return (
      <View className="flex-1 items-center justify-center gap-7 bg-systemBackground px-6">
        <ProcessingWaveform color={BRAND} size={48} />
        <Text className="text-lg font-semibold text-label">Starting recording…</Text>
      </View>
    );
  }

  // phase === 'processing' | 'downloading'
  const localStage =
    session.path === 'local' ? LOCAL_PIPELINE_STAGES[processingStatus ?? ''] : null;
  return (
    <View className="flex-1 items-center justify-center gap-7 bg-systemBackground px-6">
      <ProcessingWaveform color={BRAND} size={48} />
      <View className="items-center gap-1.5">
        <Text testID="meeting-processing-stage" className="text-lg font-semibold text-label">
          {phase === 'downloading'
            ? 'Downloading model…'
            : (localStage?.title ?? 'Preparing meeting notes…')}
        </Text>
        <Text className="text-[13px] text-tertiaryLabel">
          {phase === 'downloading'
            ? 'One-time ~100 MB · then fully on-device'
            : session.path === 'cloud'
              ? 'Finishing the transcript…'
              : (localStage?.detail ?? 'Transcribing · separating voices · finalizing note')}
        </Text>
      </View>
    </View>
  );
};
