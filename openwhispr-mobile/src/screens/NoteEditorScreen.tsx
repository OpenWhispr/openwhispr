import { useEffect, useMemo, useState, useCallback, useRef } from 'react';
import {
  View,
  TextInput,
  ScrollView,
  Pressable,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  AccessibilityInfo,
  Alert,
  findNodeHandle,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Text } from '@/components/ui/Text';
import { isMicPermissionError, showMicPermissionAlert } from '@/lib/permissions';
import { type Href, useLocalSearchParams, useRouter } from 'expo-router';
import { usePreventRemove } from 'expo-router/react-navigation';
import { useLiveMeetingNoteId, useMeetingOpen } from '@/components/notes/liveMeetingNote';
import { isMeetingBarShown, meetingBarStackOffset } from '@/components/notes/meetingBarLayout';
import { isCaptureLeaseHeld } from '@/lib/captureLease';
import { MEETING_RECORDING_REFUSAL } from '@/lib/meetingRecordingRefusal';
import { useNotesStore } from '@/store/useNotesStore';
import { useActionsStore } from '@/store/useActionsStore';
import { useAuthStore } from '@/store/useAuthStore';
import { useHandoffStore } from '@/store/useHandoffStore';
import { useProcessingModeStore } from '@/store/useProcessingModeStore';
import { useUsageStore } from '@/store/useUsageStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useDictionaryStore } from '@/store/useDictionaryStore';
import { extractCorrections } from '@/lib/correctionLearner';
import { buildDictationHintTiers, buildEffectiveDictionaryWords } from '@/lib/dictationHints';
import { useActionProcessing } from '@/hooks/useActionProcessing';
import { useAudioRecording } from '@/hooks/useAudioRecording';
import { useChatSendGate } from '@/hooks/useChatSendGate';
import { useSuperwallGate } from '@/hooks/useSuperwallGate';
import { useUsageLimitRecovery } from '@/hooks/useUsageLimitRecovery';
import { EditableMarkdown } from '@/components/notes/EditableMarkdown';
import {
  defaultNoteBodyView,
  getNoteBodyTabLabel,
  getNoteBodyTabs,
  resolveNoteBodyView,
  type NoteBodyView,
} from '@/lib/notes/noteBodyTabs';
import { parseSummaryStatus } from '@/lib/notes/summaryStatus';
import { NoteShareSheet } from '@/components/notes/NoteShareSheet';
import { NoteActionsMenu } from '@/components/notes/NoteActionsMenu';
import { ConflictBanner } from '@/components/notes/ConflictBanner';
import { VoiceSetupBanner } from '@/components/notes/VoiceSetupBanner';
import { ThatsMeSheet } from '@/components/notes/ThatsMeSheet';
import { shouldOfferVoiceSetup, voiceSetupCandidates } from '@/lib/notes/voiceSetupPrompt';
import { SpeakerProfileOwnerAlreadyExistsError } from '@/data/local/notesRepository';
import { VOICE_ALREADY_TAUGHT_ALERT } from '@/lib/voiceEnrollmentMessages';
import { NoteChatSheet } from '@/components/notes/NoteChatSheet';
import { SpeakerTranscript } from '@/components/notes/SpeakerTranscript';
import { TranscriptSheet } from '@/components/notes/TranscriptSheet';
import { NoteMetaRow } from '@/components/notes/NoteMetaRow';
import { AttendeesSheet } from '@/components/notes/AttendeesSheet';
import { MoveToFolderSheet } from '@/components/notes/MoveToFolderSheet';
import { useMoveNote } from '@/hooks/useMoveNote';
import { foldersInPrivateWorkspace, privateWorkspaceOf } from '@/lib/privateWorkspaces';
import {
  formatAttendeeChipLabel,
  formatNoteMetaDate,
  markViewer,
  noteTakenAt,
} from '@/lib/notes/noteMeta';
import { SpeakerRenameSheet } from '@/components/notes/SpeakerRenameSheet';
import { SpeakerMergeSheet } from '@/components/notes/SpeakerMergeSheet';
import { VoiceprintSuggestionSheet } from '@/components/notes/VoiceprintSuggestionSheet';
import { ReasoningService } from '@/services/reasoning/ReasoningService';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { GradientGlassSurface } from '@/components/ui/GradientGlassSurface';
import { Glass } from '@/components/ui/Glass';
import { GlassBackButton } from '@/components/ui/GlassBackButton';
import { TAB_BAR_CLEARANCE } from '@/components/ui/tabBarClearance';
import { TabScreenHeader } from '@/components/ui/TabScreenHeader';
import { buildNoteShareContent, exportNote } from '@/lib/noteExport';
import { AppFont } from '@/lib/fonts';
import { makeContentHash, safeHaptics } from '@/lib/utils';
import { isManagedMeetingAudioUri } from '@/lib/transcriptAudio';
import { BRAND } from '@/config/colors';
import { useThemePalette } from '@/hooks/useThemePalette';
import { SegmentedControl } from '@/components/ui/SegmentedControl';
import {
  cloudModeRequiresAccount,
  handleAccountRequiredError,
  requiresRealAccount,
  showAccountRequiredAlert,
} from '@/lib/accountAccess';
import { promptLocalModelFallback } from '@/lib/privateMode';
import { calendarOwnerUserId } from '@/lib/calendar/calendarAccountStatus';
import {
  getLocalReasoningReadiness,
  getLocalReasoningUnavailableMessage,
  isLocalContextLimitError,
  isLocalReasoningRequired,
  LocalReasoningError,
  shouldUseLocalReasoning,
} from '@/lib/localReasoning';
import { ChatEmptyAnswerError, toChatErrorMessage } from '@/lib/chat/chatErrorMessage';
import { providerDisplayName } from '@/lib/mobileProviders';
import { promptLocalReasoningFallback } from '@/lib/localReasoningFallback';
import {
  alertConflictCopySaved,
  alertMeetingWaitingForConnection,
  confirmCloudOnce,
  confirmDestructive,
} from '@/lib/alerts';
import { randomUUID } from '@/lib/uuid';
import { buildMeetingNotesInput, transcriptHasSpeakerLabels } from '@/lib/notes/meetingNotesInput';
import {
  isDefaultGenerateNotesAction,
  nothingToSummarizeHash,
} from '@/lib/notes/generateNotesPrompt';
import { isRegenerableNoteTitle } from '@/lib/notes/regenerableNoteTitle';
import {
  getCalendarSpeakerLabelSuggestions,
  getHumanParticipants,
  parseCalendarParticipants,
} from '@/lib/calendar/meetingContext';
import { findTodaysLinkedEvent, formatMeetingTimeRange } from '@/lib/calendar/upcomingMeetings';
import { isTranscriptionInProgress } from '@/lib/diarization/transcriptionStatus';
import { canRecordIntoMeetingNote } from '@/lib/notes/meetingNote';
import { calendarRepository } from '@/data/calendarRepository';
import { MeetingNoteHeader } from '@/components/notes/MeetingNoteHeader';
import { RecordMeetingCapsule } from '@/components/notes/RecordMeetingCapsule';
import { RecordingCapsule } from '@/components/ui/RecordingCapsule';
import { useElapsedSeconds } from '@/hooks/useElapsedSeconds';
import { useMeetingRecorderHealth } from '@/hooks/useMeetingRecorderHealth';
import {
  PARTIAL_DICTATION_TITLE,
  captureCoverage,
  partialDictationMessage,
  spokenDuration,
} from '@/lib/notes/meetingCapture';
import { SUPERWALL_PLACEMENTS } from '@/lib/superwall';
import { useKeyboardHeight } from '@/hooks/useKeyboardHeight';
import type { Note } from '@/data/types';
import type { ReasoningRoutingOptions } from '@/types';
import { buildNoteChatContext, type ChatOverNoteMessage } from '@/lib/notes/chatOverNote';
import { getNoteChatSuggestions } from '@/lib/notes/noteChatSuggestions';
import {
  formatTranscriptForExport,
  getSpeakerDisplayName,
  groupTranscriptSegments,
  groupTranscriptSegmentsForDisplay,
  type TranscriptBlock,
} from '@/lib/diarization/transcriptDisplay';
import { readableColumn } from '@/components/ui/readableColumn';
import { useReadableInset } from '@/components/ui/horizontalSafeArea';

const NOTE_EDITOR_BOTTOM_PADDING = 180;
const NOTE_EDITOR_KEYBOARD_BOTTOM_PADDING = 8;
const NOTE_EDITOR_KEYBOARD_RECORDING_BOTTOM_PADDING = 148;
const LONG_NOTE_DICTATION_NUDGE_SECONDS = 3 * 60;

export const isAudioTranscriptNote = (note: Note | null | undefined): boolean =>
  note?.diarizationEnabled === 1 || note?.noteType === 'meeting' || note?.noteType === 'upload';

function OpenMeetingButton({ onPress }: { onPress: () => void }): React.JSX.Element {
  return (
    <Pressable
      testID="open-meeting-button"
      accessibilityRole="button"
      onPress={onPress}
      hitSlop={8}
      className="rounded-full border border-brand-border bg-brand-surface px-3 py-1.5"
    >
      <Text className="text-[13px] font-medium text-brand-text">Open meeting</Text>
    </Pressable>
  );
}

const transcriptStatusText = (status: string): string => {
  switch (status) {
    case 'recording':
      return 'Recording audio...';
    case 'transcribing':
      return 'Transcribing audio...';
    case 'diarizing':
      return 'Separating speakers...';
    default:
      return 'Preparing transcript...';
  }
};

/** Where the editor sits: the screens it opens are pushed onto the same tab's stack. */
export interface NoteEditorStack {
  /** Where Back goes when there is nothing to go back to. */
  root: Href;
  /** The prefix of the stack's actions and voice-enrollment routes. */
  routePrefix: string;
}

const NOTES_EDITOR_STACK: NoteEditorStack = {
  root: '/(tabs)/(notes)',
  routePrefix: '/(tabs)/(notes)',
};

export default function NoteEditorScreen({
  stack = NOTES_EDITOR_STACK,
}: {
  stack?: NoteEditorStack;
}): React.JSX.Element {
  const { id } = useLocalSearchParams<{ id: string }>();
  const noteId = parseInt(id ?? '', 10);
  const router = useRouter();
  const liveMeetingNoteId = useLiveMeetingNoteId();
  const meetingOpen = useMeetingOpen();
  const handoffActive = useHandoffStore((s) => s.isActive);
  const signedInForMeetingBar = useAuthStore((s) => s.user != null || s.isGuest);
  const meetingBarShown = isMeetingBarShown({
    meetingOpen,
    signedIn: signedInForMeetingBar,
    handoffActive,
    onMeetingScreen: false,
  });

  const { palette } = useThemePalette();
  const notes = useNotesStore((s) => s.notes);
  const updateNote = useNotesStore((s) => s.updateNote);
  const deleteNote = useNotesStore((s) => s.deleteNote);
  const getNoteById = useNotesStore((s) => s.getNoteById);
  const transcriptRevision = useNotesStore((s) => s.transcriptRevision);
  const getNoteSegments = useNotesStore((s) => s.getNoteSegments);
  const getNoteSpeakers = useNotesStore((s) => s.getNoteSpeakers);
  const retryMeetingTranscription = useNotesStore((s) => s.retryMeetingTranscription);
  const retryMeetingSummary = useNotesStore((s) => s.retryMeetingSummary);
  const isMeetingAwaitingConnection = useNotesStore((s) => s.isMeetingAwaitingConnection);
  const renameSpeaker = useNotesStore((s) => s.renameSpeaker);
  const mergeSpeakers = useNotesStore((s) => s.mergeSpeakers);
  const confirmSpeakerSuggestion = useNotesStore((s) => s.confirmSpeakerSuggestion);
  const rejectSpeakerSuggestion = useNotesStore((s) => s.rejectSpeakerSuggestion);
  const getConflictedNote = useNotesStore((s) => s.getConflictedNote);
  const resolveConflictKeepMine = useNotesStore((s) => s.resolveConflictKeepMine);
  const resolveConflictKeepBoth = useNotesStore((s) => s.resolveConflictKeepBoth);
  const parkDraftConflict = useNotesStore((s) => s.parkDraftConflict);
  const resolveConflictUseServer = useNotesStore((s) => s.resolveConflictUseServer);
  const privateFolders = useNotesStore((s) => s.folders);
  const getAllPrivateFolders = useNotesStore((s) => s.getAllPrivateFolders);
  const defaultPrivateWorkspaceId = useNotesStore((s) => s.defaultPrivateWorkspaceId);
  const privateWorkspaces = useNotesStore((s) => s.privateWorkspaces);
  const spaceFolders = useNotesStore((s) => s.spaceFolders);
  const spaces = useNotesStore((s) => s.spaces);
  const getSpaceFolders = useNotesStore((s) => s.getSpaceFolders);
  const voiceProfiles = useNotesStore((s) => s.voiceProfiles);
  const meetingSpeakerEmbeddings = useNotesStore((s) => s.meetingSpeakerEmbeddingsByNoteId);
  const claimSpeakerAsMe = useNotesStore((s) => s.claimSpeakerAsMe);
  const loadVoiceProfiles = useNotesStore((s) => s.loadVoiceProfiles);
  // Until the config loads, treat the banner as dismissed so it can't flash.
  const voiceSetupDismissed = useConfigStore(
    (s) => !s.config || !!s.config.voiceSetupBannerDismissedAt,
  );
  const updateConfig = useConfigStore((s) => s.updateConfig);
  const note = useMemo<Note | null>(() => {
    if (Number.isNaN(noteId)) return null;
    return notes.find((n) => n.id === noteId) ?? getNoteById(noteId);
  }, [getNoteById, noteId, notes]);
  // note.conflictServerNote as a dep (rather than just noteId) re-derives this the moment a
  // conflict is parked or cleared, without waiting for anything else to change.
  const conflict = useMemo(
    () => getConflictedNote(noteId),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getConflictedNote, noteId, note?.conflictServerNote],
  );
  const user = useAuthStore((s) => s.user);
  const activeMode = useProcessingModeStore((s) => s.activeMode);
  const { register: registerSuperwallGate } = useSuperwallGate();
  const { handleUsageLimitReached, isRecoveringUsageLimit } = useUsageLimitRecovery();
  const autoLearnEnabled = useConfigStore((s) => s.config?.autoLearnCorrections ?? true);
  const notesMode = useConfigStore((s) => s.config?.inference?.notes?.mode);
  const notesProviderId = useConfigStore((s) => s.config?.inference?.notes?.providerId);
  const { chatEnabled, gate: gateChatSend } = useChatSendGate();
  const providerNotes = notesMode === 'providers';
  const addLearnedWords = useDictionaryStore((s) => s.addLearnedWords);

  const actions = useActionsStore((s) => s.actions);
  const initializeActions = useActionsStore((s) => s.initialize);

  const [title, setTitle] = useState(note?.title ?? '');
  const [content, setContent] = useState(note?.content ?? '');
  // The user's last tab pick; resolveNoteBodyView maps it onto the tabs this note has now.
  const [viewMode, setViewMode] = useState<NoteBodyView>(() =>
    defaultNoteBodyView({
      isAudioTranscript: isAudioTranscriptNote(note),
      hasEnhanced: !!note?.enhancedContent,
    }),
  );
  const [selection, setSelection] = useState<{ start: number; end: number }>({
    start: (note?.content ?? '').length,
    end: (note?.content ?? '').length,
  });
  const [activeSpeakerId, setActiveSpeakerId] = useState<number | null>(null);
  const [renameSheetVisible, setRenameSheetVisible] = useState(false);
  const [mergeSheetVisible, setMergeSheetVisible] = useState(false);
  const [suggestionSheetVisible, setSuggestionSheetVisible] = useState(false);
  const [chatVisible, setChatVisible] = useState(false);
  const [transcriptSheetVisible, setTranscriptSheetVisible] = useState(false);
  const [attendeesVisible, setAttendeesVisible] = useState(false);
  const [enhancedEditing, setEnhancedEditing] = useState(false);
  // Bumped to remount the generated-notes editor when its draft must be thrown away.
  const [enhancedEditorRevision, setEnhancedEditorRevision] = useState(0);
  const [shareVisible, setShareVisible] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatOverNoteMessage[]>([]);
  const [chatDraft, setChatDraft] = useState('');
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatLastQuestion, setChatLastQuestion] = useState('');
  const [isChatProcessing, setIsChatProcessing] = useState(false);
  const [isRetryingTranscript, setIsRetryingTranscript] = useState(false);
  // What a failed meeting's mark said, for the read it answers.
  const [awaitingConnectionRead, setAwaitingConnectionRead] = useState<{
    key: string;
    waiting: boolean;
  } | null>(null);
  const [awaitingConnectionCheck, setAwaitingConnectionCheck] = useState(0);
  const keyboardHeight = useKeyboardHeight();
  const insets = useSafeAreaInsets();
  const columnInset = useReadableInset();

  const contentRef = useRef(content);
  contentRef.current = content;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const titleRef = useRef(title);
  titleRef.current = title;
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Snapshot of what was loaded from disk; cleanup compares against this so we
  // don't bump updatedAt (and trigger sync + reorder) when nothing changed.
  const originalTitleRef = useRef(note?.title ?? '');
  const originalContentRef = useRef(note?.content ?? '');
  // Baseline for the correction learner — re-rooted after each dictation and
  // after each successful learn pass so we only diff truly new edits.
  const learnedBaselineRef = useRef(note?.content ?? '');
  const autoLearnEnabledRef = useRef(autoLearnEnabled);
  autoLearnEnabledRef.current = autoLearnEnabled;
  const chatAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    initializeActions();
  }, [initializeActions]);

  useEffect(() => {
    if (note) {
      setTitle(note.title);
      setContent(note.content);
      const end = note.content.length;
      setSelection({ start: end, end });
      originalTitleRef.current = note.title;
      originalContentRef.current = note.content;
      learnedBaselineRef.current = note.content;
      setViewMode(
        defaultNoteBodyView({
          isAudioTranscript: isAudioTranscriptNote(note),
          hasEnhanced: !!note.enhancedContent,
        }),
      );
    }
    chatAbortRef.current?.abort();
    chatAbortRef.current = null;
    setChatVisible(false);
    setTranscriptSheetVisible(false);
    setRenameSheetVisible(false);
    setMergeSheetVisible(false);
    setSuggestionSheetVisible(false);
    setActiveSpeakerId(null);
    setAttendeesVisible(false);
    setEnhancedEditing(false);
    setShareVisible(false);
    setChatMessages([]);
    setChatDraft('');
    setChatError(null);
    setChatLastQuestion('');
    setIsChatProcessing(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId]);

  useEffect(
    () => () => {
      chatAbortRef.current?.abort();
      chatAbortRef.current = null;
    },
    [],
  );

  // Until you type, the title and My notes follow the saved note, so a change pulled while the note
  // is open (an edit on desktop) isn't saved over by the text it replaced.
  useEffect(() => {
    if (!note) return;
    // The refs are set here too: a save that runs before the next render reads them.
    if (titleRef.current === originalTitleRef.current && note.title !== titleRef.current) {
      setTitle(note.title);
      titleRef.current = note.title;
      originalTitleRef.current = note.title;
    }
    if (contentRef.current === originalContentRef.current && note.content !== contentRef.current) {
      setContent(note.content);
      const end = note.content.length;
      setSelection({ start: end, end });
      contentRef.current = note.content;
      originalContentRef.current = note.content;
      learnedBaselineRef.current = note.content;
    }
    // A pull replaced text you have changed and not saved. Saving the draft now would overwrite
    // that edit unseen, so both are kept and the banner asks which to use.
    const titleDraft = titleRef.current !== originalTitleRef.current;
    const contentDraft = contentRef.current !== originalContentRef.current;
    const titleOverwritten =
      titleDraft && note.title !== originalTitleRef.current && note.title !== titleRef.current;
    const contentOverwritten =
      contentDraft &&
      note.content !== originalContentRef.current &&
      note.content !== contentRef.current;
    if (
      (titleOverwritten || contentOverwritten) &&
      parkDraftConflict(note.id, {
        ...(titleDraft ? { title: titleRef.current } : {}),
        ...(contentDraft ? { content: contentRef.current } : {}),
      })
    ) {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
      originalTitleRef.current = titleRef.current;
      originalContentRef.current = contentRef.current;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [note?.title, note?.content]);

  const isAudioTranscript = isAudioTranscriptNote(note);
  const transcriptStatus = note?.transcriptionStatus ?? 'idle';
  // Only the note the live session is recording has a meeting to go back to; a note stuck in
  // "recording" after a crash is waiting for recovery and keeps the plain wording.
  const isLiveMeetingNote = transcriptStatus === 'recording' && liveMeetingNoteId === noteId;
  const openMeeting = useCallback((): void => {
    router.push('/(tabs)/(notes)/meeting-record' as Href);
  }, [router]);
  // transcriptRevision is an intentional cache-bust dep: it bumps on local speaker/segment writes
  // (which don't change note identity) to force these reads to re-run.
  const transcriptSegments = useMemo(
    () => (isAudioTranscript && note ? getNoteSegments(note.id) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getNoteSegments, isAudioTranscript, note, transcriptRevision],
  );
  const speakers = useMemo(
    () => (isAudioTranscript && note ? getNoteSpeakers(note.id) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getNoteSpeakers, isAudioTranscript, note, transcriptRevision],
  );
  const transcriptBlocks = useMemo(
    () => groupTranscriptSegments(transcriptSegments, speakers),
    [speakers, transcriptSegments],
  );
  // What is on screen breaks a long stretch by one speaker up. Exports, prompts and the hash a
  // summary is checked against read `transcriptBlocks`, whose text older builds produced too.
  const displayBlocks = useMemo(
    () => groupTranscriptSegmentsForDisplay(transcriptSegments, speakers),
    [speakers, transcriptSegments],
  );
  const [voiceSetupVisible, setVoiceSetupVisible] = useState(false);
  const readScriptAfterSheetRef = useRef(false);
  const voiceCandidates = useMemo(
    () =>
      voiceSetupCandidates({
        segments: transcriptSegments,
        speakers,
        embeddingsByLabel: note ? meetingSpeakerEmbeddings[note.id] : undefined,
        profileIds: new Set(voiceProfiles.map((profile) => profile.id)),
      }),
    [meetingSpeakerEmbeddings, note, speakers, transcriptSegments, voiceProfiles],
  );
  const showVoiceSetupBanner = shouldOfferVoiceSetup({
    hasSpeakerLabels: note?.noteType === 'meeting' && note.diarizationEnabled === 1,
    transcriptStatus,
    hasOwnerProfile: voiceProfiles.some((profile) => profile.isOwner === 1),
    dismissed: voiceSetupDismissed,
    candidateCount: voiceCandidates.length,
  });
  // The banner and That's me need your profiles, and a meeting opened straight from
  // recording never passes a screen that loads them.
  useEffect(() => {
    loadVoiceProfiles();
  }, [loadVoiceProfiles]);
  useEffect(() => {
    setVoiceSetupVisible(false);
    readScriptAfterSheetRef.current = false;
  }, [noteId]);
  const hasTranscriptSegments = transcriptSegments.length > 0;
  const usesSegmentTranscript = isAudioTranscript && hasTranscriptSegments;
  const transcriptText = useMemo(
    () =>
      usesSegmentTranscript ? formatTranscriptForExport({ title, blocks: transcriptBlocks }) : '',
    [title, transcriptBlocks, usesSegmentTranscript],
  );
  const calendarParticipants = useMemo(
    () => parseCalendarParticipants(note?.participants ?? null) ?? [],
    [note?.participants],
  );
  const noteSpace = spaces.find((space) => space.id === note?.spaceId);
  // A Space missing from the list (access just revoked, or not synced yet) has no folders to offer,
  // and its notes must never be moved into private folders.
  const isSpaceUnknown = note?.spaceId != null && !noteSpace;
  const scopeSpaceId = noteSpace?.kind === 'team' ? noteSpace.id : null;
  // A personal note opened from search may sit in another workspace's Private than the one on
  // screen: it is offered its own Private's folders, and the others only as explicit moves.
  const notePrivate = useMemo(() => {
    if (scopeSpaceId != null || isSpaceUnknown) return null;
    const all = getAllPrivateFolders();
    const folder = all.find((f) => f.id === note?.folderId);
    const placed = folder
      ? privateWorkspaceOf(folder, defaultPrivateWorkspaceId)
      : (note?.privateWorkspaceId ?? defaultPrivateWorkspaceId);
    const listed = privateWorkspaces.map((w) => w.id);
    // A workspace the account left shows under the default's Private, so its notes move from
    // there too: a folder created in the lost workspace would be refused.
    const workspaceId = placed && !listed.includes(placed) ? defaultPrivateWorkspaceId : placed;
    return {
      workspaceId,
      folders: foldersInPrivateWorkspace(all, workspaceId, defaultPrivateWorkspaceId, listed),
    };
    // getAllPrivateFolders reads the repository; privateFolders stands in as the reload signal.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    defaultPrivateWorkspaceId,
    getAllPrivateFolders,
    isSpaceUnknown,
    note?.folderId,
    note?.privateWorkspaceId,
    privateFolders,
    privateWorkspaces,
    scopeSpaceId,
  ]);
  const targetFolders = useMemo(
    () =>
      isSpaceUnknown
        ? []
        : scopeSpaceId != null
          ? getSpaceFolders(scopeSpaceId)
          : (notePrivate?.folders ?? privateFolders),
    // getSpaceFolders reads the repository, so the store's folder lists stand in as the signal to
    // re-read: every folder reload (create, rename, move, sync) replaces them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [getSpaceFolders, isSpaceUnknown, notePrivate, privateFolders, scopeSpaceId, spaceFolders],
  );
  const folderName = targetFolders.find((folder) => folder.id === note?.folderId)?.name ?? null;
  const move = useMoveNote({
    scopeSpaceId,
    targetFolders,
    ...(notePrivate ? { privateWorkspaceId: notePrivate.workspaceId } : {}),
    excludeFolderId: note?.folderId ?? null,
  });
  const closeMove = move.close;
  // A picker left open would move a note it no longer shows, or a team note as a personal one.
  useEffect(() => {
    closeMove();
  }, [closeMove, noteId, isSpaceUnknown]);
  // The participants' `self` comes from the calendar of whoever created the note. Only the team
  // sync records an owner, so a note without one is yours, even when its Space is unknown here.
  const attendees = useMemo(
    () =>
      markViewer(calendarParticipants, {
        creatorIsViewer: !note?.ownerUserId || note.ownerUserId === user?.id,
        viewerEmail: user?.email ?? null,
      }),
    [calendarParticipants, note?.ownerUserId, user?.email, user?.id],
  );
  const attendeeLabel = formatAttendeeChipLabel(attendees);
  // A meeting note made from Coming up, not recorded yet: it shows when the meeting is, who's
  // invited, and a capsule to record it. Only this app's calendar link counts: a note desktop
  // linked to an event (a notes-only join, a manual start) keeps the usual editor and dictation.
  const isUnrecordedMeeting =
    note != null &&
    canRecordIntoMeetingNote(
      note,
      user?.id,
      note.spaceId == null || noteSpace?.kind === 'private',
      hasTranscriptSegments,
    );
  const calendarOwnerId = calendarOwnerUserId(user);
  const linkedEvent = useMemo(() => {
    if (!isUnrecordedMeeting || !calendarOwnerId) return null;
    try {
      return findTodaysLinkedEvent(
        note?.calendarEventId ?? null,
        calendarRepository.getAccounts(),
        calendarRepository,
      );
    } catch {
      return null;
    }
  }, [calendarOwnerId, isUnrecordedMeeting, note?.calendarEventId]);
  const meetingAttendeeChips = useMemo(() => getHumanParticipants(attendees), [attendees]);
  const recordMeeting = useCallback((): void => {
    router.push(`/(tabs)/(notes)/meeting-record?noteId=${noteId}` as Href);
  }, [noteId, router]);
  const hasSpeakerLabels = transcriptHasSpeakerLabels(transcriptSegments);
  const meetingNotesContext = useMemo(
    () =>
      note?.calendarEventId
        ? {
            eventTitle: title,
            participants: hasSpeakerLabels ? calendarParticipants : [],
          }
        : undefined,
    [calendarParticipants, hasSpeakerLabels, note?.calendarEventId, title],
  );
  const actionInputText = usesSegmentTranscript
    ? buildMeetingNotesInput({ rawNotes: content, transcript: transcriptText })
    : content;
  const generatedMeetingInputText = usesSegmentTranscript
    ? buildMeetingNotesInput({
        rawNotes: content,
        transcript: formatTranscriptForExport({
          title: meetingNotesContext ? undefined : title,
          blocks: transcriptBlocks,
          suppressUnlabeledSpeakerNames: true,
        }),
        meetingContext: meetingNotesContext,
      })
    : content;
  const actionInputRef = useRef(actionInputText);
  actionInputRef.current = actionInputText;
  const chatContextText = buildNoteChatContext({
    generatedNotes: note?.enhancedContent,
    sourceText: actionInputText,
  });
  const chatContextRef = useRef(chatContextText);
  chatContextRef.current = chatContextText;
  const generatedMeetingInputRef = useRef(generatedMeetingInputText);
  generatedMeetingInputRef.current = generatedMeetingInputText;
  const lastEnhancementInputHashRef = useRef('');
  const usesSegmentTranscriptRef = useRef(usesSegmentTranscript);
  usesSegmentTranscriptRef.current = usesSegmentTranscript;
  const hasSpeakerLabelsRef = useRef(hasSpeakerLabels);
  hasSpeakerLabelsRef.current = hasSpeakerLabels;
  // Desktop used to store an uploaded file's flat transcript as the note body. It now
  // stores it as the transcript, leaving the body for the user's own notes.
  const contentIsTranscript = note?.noteType === 'upload' && !hasTranscriptSegments;
  // Notes typed beside a recording, never the transcript itself.
  const hasTypedMeetingNotes = isAudioTranscript && !contentIsTranscript;
  const activeSpeaker =
    activeSpeakerId == null
      ? null
      : (speakers.find((speaker) => speaker.id === activeSpeakerId) ?? null);
  const activeSpeakerName = activeSpeaker
    ? getSpeakerDisplayName(activeSpeaker, activeSpeaker.sortOrder)
    : '';
  const attendeeSpeakerSuggestions = useMemo(() => {
    const currentName = activeSpeakerName.replace(/\?$/, '').trim().toLowerCase();
    return getCalendarSpeakerLabelSuggestions(calendarParticipants).filter(
      (suggestion) => suggestion.label.trim().toLowerCase() !== currentName,
    );
  }, [activeSpeakerName, calendarParticipants]);
  const isTranscriptInProgress = isTranscriptionInProgress(transcriptStatus);
  const shouldShowTranscriptStatus =
    isAudioTranscript && !hasTranscriptSegments && isTranscriptInProgress;
  const shouldShowTranscriptFailed =
    isAudioTranscript && !hasTranscriptSegments && transcriptStatus === 'failed';
  const shouldRenderPlainEditor =
    !isAudioTranscript ||
    (!hasTranscriptSegments && (transcriptStatus === 'idle' || transcriptStatus === 'done'));
  const shouldRenderPlainEditorRef = useRef(shouldRenderPlainEditor);
  shouldRenderPlainEditorRef.current = shouldRenderPlainEditor;
  const transcriptPending = shouldShowTranscriptStatus || shouldShowTranscriptFailed;
  // A failed meeting may only be waiting for the connection. Until its mark is read this is
  // null, so neither Retry nor the wait flashes up first.
  const awaitingConnectionKey = shouldShowTranscriptFailed
    ? `${noteId}:${note?.sourceFile ?? ''}:${awaitingConnectionCheck}`
    : null;
  const awaitingConnection =
    awaitingConnectionKey == null
      ? false
      : awaitingConnectionRead?.key === awaitingConnectionKey
        ? awaitingConnectionRead.waiting
        : null;
  useEffect(() => {
    // Read again each time the note fails: an upload tried meanwhile changes the answer.
    if (awaitingConnectionKey == null) {
      setAwaitingConnectionRead(null);
      return;
    }
    let cancelled = false;
    const settle = (waiting: boolean): void => {
      if (!cancelled) setAwaitingConnectionRead({ key: awaitingConnectionKey, waiting });
    };
    isMeetingAwaitingConnection(noteId).then(settle, () => settle(false));
    return () => {
      cancelled = true;
    };
  }, [awaitingConnectionKey, isMeetingAwaitingConnection, noteId]);
  const hasEnhanced = !!note?.enhancedContent;
  // An open editor keeps its tab, so clearing the notes to rewrite them doesn't close it.
  const hasEnhancedTab = hasEnhanced || enhancedEditing;
  // The summary pass only starts once the transcript is done, so its status shows only then.
  const summaryStatus =
    !hasEnhancedTab && transcriptStatus === 'done' ? parseSummaryStatus(note?.summaryStatus) : null;
  const summaryPending = summaryStatus != null;
  const bodyTabInput = useMemo(
    () => ({
      isUpload: note?.noteType === 'upload',
      usesSegmentTranscript,
      transcriptPending,
      contentIsTranscript,
      hasEnhanced: hasEnhancedTab,
      summaryPending,
    }),
    [
      contentIsTranscript,
      hasEnhancedTab,
      note?.noteType,
      summaryPending,
      transcriptPending,
      usesSegmentTranscript,
    ],
  );
  // A private note asks before any AI leaves this iPhone. Local Mode asks too for note chat; note
  // formatting follows its own selection there.
  const formattingRequiresCloudConfirmation = note?.isPrivate === 1;
  const chatRequiresCloudConfirmation =
    formattingRequiresCloudConfirmation || activeMode === 'private';

  const handleKeepMine = useCallback(() => {
    safeHaptics('selection');
    resolveConflictKeepMine(noteId);
  }, [noteId, resolveConflictKeepMine]);

  const handleClaimVoice = useCallback(
    (speakerId: number): boolean => {
      try {
        claimSpeakerAsMe(noteId, speakerId);
        safeHaptics('success');
        return true;
      } catch (error) {
        if (error instanceof SpeakerProfileOwnerAlreadyExistsError) {
          // A profile this screen didn't know about: reloading hides the banner.
          loadVoiceProfiles();
          Alert.alert(...VOICE_ALREADY_TAUGHT_ALERT);
        } else {
          Alert.alert(
            "Couldn't save your voice",
            'Read a short script instead to teach OpenWhispr your voice.',
          );
        }
        return false;
      }
    },
    [claimSpeakerAsMe, loadVoiceProfiles, noteId],
  );

  const openVoiceScript = useCallback(() => {
    router.push(`${stack.routePrefix}/voice-enrollment?owner=1&noteId=${noteId}`);
  }, [noteId, router, stack.routePrefix]);

  // iOS drops a push made while a page sheet is still sliding away, so it waits for the
  // sheet's onDismiss; Android's Modal has no onDismiss.
  const handleReadVoiceScript = useCallback(() => {
    setVoiceSetupVisible(false);
    if (Platform.OS === 'ios') readScriptAfterSheetRef.current = true;
    else openVoiceScript();
  }, [openVoiceScript]);

  const handleVoiceSetupDismissed = useCallback(() => {
    if (!readScriptAfterSheetRef.current) return;
    readScriptAfterSheetRef.current = false;
    openVoiceScript();
  }, [openVoiceScript]);

  const dismissVoiceSetup = useCallback(() => {
    safeHaptics('light');
    updateConfig({ voiceSetupBannerDismissedAt: new Date().toISOString() });
  }, [updateConfig]);

  const maybeLearnCorrections = useCallback(
    (newContent: string) => {
      if (!autoLearnEnabledRef.current) return;
      const baseline = learnedBaselineRef.current;
      if (baseline === newContent) return;
      // Shared words count as known, so a team word is never learned into Personal.
      const corrections = extractCorrections(baseline, newContent, buildEffectiveDictionaryWords());
      if (corrections.length > 0) {
        addLearnedWords(corrections);
      }
      learnedBaselineRef.current = newContent;
    },
    [addLearnedWords],
  );

  const flushDraft = useCallback((): void => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = null;
    const titleChanged = titleRef.current !== originalTitleRef.current;
    const contentChanged = contentRef.current !== originalContentRef.current;
    if (!titleChanged && !contentChanged) return;
    // A sync pull can write a remote edit to SQLite before its store reload reaches this screen.
    // Check the live row so flushing an unsaved draft parks a conflict instead of overwriting it.
    const current = getNoteById(noteId);
    const remoteTitleChanged =
      titleChanged &&
      current != null &&
      current.title !== originalTitleRef.current &&
      current.title !== titleRef.current;
    const remoteContentChanged =
      contentChanged &&
      current != null &&
      current.content !== originalContentRef.current &&
      current.content !== contentRef.current;
    if (
      (remoteTitleChanged || remoteContentChanged) &&
      parkDraftConflict(noteId, {
        ...(titleChanged ? { title: titleRef.current } : {}),
        ...(contentChanged ? { content: contentRef.current } : {}),
      })
    ) {
      originalTitleRef.current = titleRef.current;
      if (contentChanged) originalContentRef.current = contentRef.current;
      return;
    }
    updateNote(noteId, {
      ...(titleChanged ? { title: titleRef.current } : {}),
      ...(contentChanged ? { content: contentRef.current } : {}),
    });
    originalTitleRef.current = titleRef.current;
    if (contentChanged) {
      originalContentRef.current = contentRef.current;
      // Only notes that can be dictated into teach the dictionary; edits to notes typed beside a
      // transcript aren't transcription corrections.
      if (shouldRenderPlainEditorRef.current) maybeLearnCorrections(contentRef.current);
    }
  }, [noteId, getNoteById, parkDraftConflict, updateNote, maybeLearnCorrections]);

  const debouncedSave = useCallback((): void => {
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(flushDraft, 800);
  }, [flushDraft]);

  useEffect(() => flushDraft, [flushDraft]);

  // Edits to the generated notes save on their own debounce. The pending edit carries its note
  // id, so a flush that runs after switching notes still writes to the note that was edited.
  const pendingEnhancedRef = useRef<{ noteId: number; text: string } | null>(null);
  const enhancedSaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushEnhancedSave = useCallback(() => {
    if (enhancedSaveTimeoutRef.current) clearTimeout(enhancedSaveTimeoutRef.current);
    enhancedSaveTimeoutRef.current = null;
    const pending = pendingEnhancedRef.current;
    if (!pending) return;
    pendingEnhancedRef.current = null;
    updateNote(pending.noteId, { enhancedContent: pending.text });
  }, [updateNote]);
  const flushEnhancedSaveRef = useRef(flushEnhancedSave);
  flushEnhancedSaveRef.current = flushEnhancedSave;

  const discardEnhancedSave = useCallback(() => {
    if (enhancedSaveTimeoutRef.current) clearTimeout(enhancedSaveTimeoutRef.current);
    enhancedSaveTimeoutRef.current = null;
    pendingEnhancedRef.current = null;
  }, []);

  const handleEnhancedChange = useCallback(
    (text: string) => {
      pendingEnhancedRef.current = { noteId, text };
      if (enhancedSaveTimeoutRef.current) clearTimeout(enhancedSaveTimeoutRef.current);
      enhancedSaveTimeoutRef.current = setTimeout(flushEnhancedSave, 800);
    },
    [flushEnhancedSave, noteId],
  );

  const handleEnhancedEditingChange = useCallback(
    (editing: boolean) => {
      setEnhancedEditing(editing);
      if (!editing) flushEnhancedSave();
    },
    [flushEnhancedSave],
  );

  const adoptServerCopy = useCallback(
    (resolve: () => void) => {
      safeHaptics('selection');
      // Unsaved local edits would land on top of the server copy the user just chose.
      discardEnhancedSave();
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
      setEnhancedEditorRevision((revision) => revision + 1);
      resolve();
      // The editor's title/content state is a local draft, not derived straight from `note` on
      // every render — refresh it explicitly now that the repository holds the server's copy.
      const refreshed = getNoteById(noteId);
      if (refreshed) {
        setTitle(refreshed.title);
        setContent(refreshed.content);
        titleRef.current = refreshed.title;
        contentRef.current = refreshed.content;
        const end = refreshed.content.length;
        setSelection({ start: end, end });
        originalTitleRef.current = refreshed.title;
        originalContentRef.current = refreshed.content;
        learnedBaselineRef.current = refreshed.content;
        setViewMode(
          defaultNoteBodyView({
            isAudioTranscript: isAudioTranscriptNote(refreshed),
            hasEnhanced: !!refreshed.enhancedContent,
          }),
        );
      }
    },
    [discardEnhancedSave, noteId, getNoteById],
  );

  const handleUseServerCopy = useCallback(() => {
    adoptServerCopy(() => resolveConflictUseServer(noteId));
  }, [adoptServerCopy, noteId, resolveConflictUseServer]);

  const handleKeepBoth = useCallback(() => {
    // The copy is made from the saved note, so what is on screen is saved first.
    flushDraft();
    flushEnhancedSave();
    let copyId: number | null = null;
    adoptServerCopy(() => {
      copyId = resolveConflictKeepBoth(noteId);
    });
    if (copyId != null) alertConflictCopySaved();
  }, [adoptServerCopy, flushDraft, flushEnhancedSave, noteId, resolveConflictKeepBoth]);

  // Leaving the note flushes an unfinished edit to the generated notes; it carries its own id.
  useEffect(() => () => flushEnhancedSaveRef.current(), [noteId]);

  const handleTitleChange = useCallback(
    (text: string) => {
      setTitle(text);
      titleRef.current = text;
      debouncedSave();
    },
    [debouncedSave],
  );

  const handleContentChange = useCallback(
    (text: string) => {
      setContent(text);
      contentRef.current = text;
      debouncedSave();
    },
    [debouncedSave],
  );

  const handleEnhanceSuccess = useCallback(
    (enhancedContent: string, prompt: string, generatedTitle?: string) => {
      const updates: Parameters<typeof updateNote>[1] = {
        enhancedContent,
        enhancementPrompt: prompt,
        enhancedAtContentHash: lastEnhancementInputHashRef.current,
      };
      // Only overwrite the title while the note is still unnamed or carries a
      // placeholder default, so we don't clobber manual edits.
      if (generatedTitle && isRegenerableNoteTitle(titleRef.current)) {
        updates.title = generatedTitle;
        setTitle(generatedTitle);
        titleRef.current = generatedTitle;
        originalTitleRef.current = generatedTitle;
      }
      updateNote(noteId, updates);
      setViewMode('enhanced');
    },
    [noteId, updateNote],
  );

  const handleNothingToSummarize = useCallback(() => {
    // Notes the user already has are kept, and so is the hash they were written from.
    if (!getNoteById(noteId)?.enhancedContent?.trim()) {
      updateNote(noteId, {
        enhancedAtContentHash: nothingToSummarizeHash(lastEnhancementInputHashRef.current),
      });
    }
    Alert.alert(
      'Nothing to summarize',
      'This note has only greetings or filler, so no notes were written.',
    );
  }, [getNoteById, noteId, updateNote]);

  const handleEnhanceError = useCallback((message: string, error: unknown) => {
    if (handleAccountRequiredError(error, 'AI actions', { cloudOnly: true })) return;
    Alert.alert('Action failed', message);
  }, []);

  const { state: processingState, runAction } = useActionProcessing({
    onSuccess: handleEnhanceSuccess,
    onNothingToSummarize: handleNothingToSummarize,
    onError: handleEnhanceError,
  });

  const pendingPartialCheckRef = useRef<{ capturedMs: number; elapsedMs: number } | null>(null);

  const handleDictationComplete = useCallback(
    (text: string) => {
      const partialCheck = pendingPartialCheckRef.current;
      pendingPartialCheckRef.current = null;
      if (usesSegmentTranscriptRef.current) return;
      const current = contentRef.current;
      const { start, end } = selectionRef.current;
      const safeStart = Math.min(Math.max(start, 0), current.length);
      const safeEnd = Math.min(Math.max(end, safeStart), current.length);
      const newContent = current.slice(0, safeStart) + text + current.slice(safeEnd);
      const newCursor = safeStart + text.length;
      setContent(newContent);
      setSelection({ start: newCursor, end: newCursor });
      // Re-root the learner baseline to the freshly-dictated text so we only
      // learn from user edits performed after this dictation.
      learnedBaselineRef.current = newContent;
      // The save reads the ref, and an unmounted editor never re-renders to update it.
      contentRef.current = newContent;
      debouncedSave();
      safeHaptics('success');
      if (useProcessingModeStore.getState().activeMode === 'cloud') {
        useUsageStore.getState().load(true);
      }
      if (partialCheck) {
        const coverage = captureCoverage(partialCheck.capturedMs, partialCheck.elapsedMs);
        if (coverage.isPartial) {
          Alert.alert(PARTIAL_DICTATION_TITLE, partialDictationMessage(coverage));
        }
      }
    },
    [debouncedSave],
  );

  const handleDictationError = useCallback((error: Error) => {
    pendingPartialCheckRef.current = null;
    if (isMicPermissionError(error)) {
      // Only redirect to Settings when iOS couldn't show its own prompt —
      // see the matching comment in HomeScreen's onError.
      if (!error.nativePromptShown) {
        showMicPermissionAlert();
      }
      return;
    }
    Alert.alert('Dictation failed', error.message);
  }, []);

  const allowsNoteBackgroundRecording = Platform.OS === 'ios';
  const {
    isRecording,
    isProcessing,
    currentText,
    startRecording,
    stopRecording,
    cancelRecording,
    canResumeRecording,
    audioRecorder,
  } = useAudioRecording({
    allowsBackgroundRecording: allowsNoteBackgroundRecording,
    captureLeaseOwner: 'in-app-dictation',
    onComplete: handleDictationComplete,
    onError: handleDictationError,
    // A declined cloud retry keeps the recording, which the failed history row holds for a retry.
    onLocalModelMissing: (retryWithCloud) => promptLocalModelFallback(retryWithCloud),
    onUsageLimitReached: handleUsageLimitReached,
    recordsDictation: true,
  });

  // Never auto-resume MediaRecorder in the background on Android without a foreground service.
  const canResumeNoteRecording = useCallback(
    () => allowsNoteBackgroundRecording && (canResumeRecording?.() ?? false),
    [allowsNoteBackgroundRecording, canResumeRecording],
  );
  const hasHealthRecorder = audioRecorder != null;
  const dictationHealth = useMeetingRecorderHealth(
    audioRecorder ?? null,
    isRecording,
    canResumeNoteRecording,
  );
  const fallbackDictationSeconds = useElapsedSeconds(isRecording && !hasHealthRecorder);
  const dictationCapturing = hasHealthRecorder ? dictationHealth.capturing : isRecording;
  const dictationSeconds = hasHealthRecorder
    ? Math.floor(dictationHealth.capturedMs / 1000)
    : fallbackDictationSeconds;
  const dictationStartedAtRef = useRef<number | null>(null);
  const dictationCapturedMsRef = useRef(0);
  dictationCapturedMsRef.current = dictationHealth.capturedMs;
  const stoppingDictationRef = useRef(false);
  const [longDictationNudgeDismissed, setLongDictationNudgeDismissed] = useState(false);

  useEffect(() => {
    if (isRecording) {
      dictationStartedAtRef.current = Date.now();
      pendingPartialCheckRef.current = null;
      setLongDictationNudgeDismissed(false);
    } else {
      dictationStartedAtRef.current = null;
    }
  }, [isRecording]);

  const prevDictationCapturingRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!isRecording) {
      prevDictationCapturingRef.current = null;
      return;
    }
    if (
      prevDictationCapturingRef.current !== null &&
      prevDictationCapturingRef.current !== dictationCapturing
    ) {
      AccessibilityInfo.announceForAccessibility(
        dictationCapturing ? 'Dictation resumed' : 'Dictation paused',
      );
    }
    prevDictationCapturingRef.current = dictationCapturing;
  }, [isRecording, dictationCapturing]);

  usePreventRemove(isRecording, ({ repeat }) => {
    confirmDestructive(
      'Discard recording?',
      'Leaving now will stop and discard your active dictation recording.',
      () => {
        Promise.resolve(cancelRecording?.())
          .catch(() => undefined)
          .finally(() => {
            repeat();
          });
      },
      { destructiveLabel: 'Discard' },
    );
  });
  // The dictation button goes away when a take starts and the stop goes away when it is being
  // transcribed, so VoiceOver is moved to the stop and told what happens next.
  const dictationStopRef = useRef<React.ComponentRef<typeof Pressable>>(null);
  useEffect(() => {
    if (!isRecording) return;
    const timer = setTimeout(() => {
      const node = findNodeHandle(dictationStopRef.current);
      if (node != null) AccessibilityInfo.setAccessibilityFocus(node);
    }, 100);
    return () => clearTimeout(timer);
  }, [isRecording]);
  const wasProcessingDictationRef = useRef(false);
  useEffect(() => {
    if (isProcessing) AccessibilityInfo.announceForAccessibility('Transcribing dictation');
    else if (wasProcessingDictationRef.current) {
      AccessibilityInfo.announceForAccessibility('Dictation finished');
    }
    wasProcessingDictationRef.current = isProcessing;
  }, [isProcessing]);

  const handleDictate = useCallback(async () => {
    // First, so a refused press gives no haptic and never reaches the paywall.
    if (!isRecording && isCaptureLeaseHeld()) {
      Alert.alert('Dictation failed', MEETING_RECORDING_REFUSAL);
      return;
    }
    safeHaptics('medium');
    if (isRecording) {
      if (stoppingDictationRef.current) return;
      stoppingDictationRef.current = true;
      // Measure elapsed time at Stop — never after stopRecording(), which awaits upload/cleanup.
      const startedAt = dictationStartedAtRef.current;
      const elapsedMs = startedAt !== null ? Date.now() - startedAt : null;
      const capturedMs = dictationCapturedMsRef.current;
      pendingPartialCheckRef.current =
        hasHealthRecorder && elapsedMs !== null ? { capturedMs, elapsedMs } : null;
      try {
        await stopRecording();
      } catch {
        pendingPartialCheckRef.current = null;
        // Hook's onError → handleDictationError already surfaced this to the user.
      } finally {
        stoppingDictationRef.current = false;
      }
      return;
    }
    if (cloudModeRequiresAccount(activeMode, user)) {
      showAccountRequiredAlert('dictation');
      return;
    }
    try {
      if (activeMode === 'cloud' && user) {
        await registerSuperwallGate({
          placement: SUPERWALL_PLACEMENTS.noteDictationStart,
          params: { source: 'note_editor' },
          requiresAccount: false,
          feature: () => {
            startRecording().catch(() => {});
          },
        });
        return;
      }
      await startRecording();
    } catch {
      // Hook's onError → handleDictationError already surfaced this to the user.
    }
  }, [
    activeMode,
    hasHealthRecorder,
    isRecording,
    registerSuperwallGate,
    startRecording,
    stopRecording,
    user,
  ]);

  const handleExport = useCallback(
    (format: 'md' | 'txt'): void => {
      safeHaptics('light');
      // Export the generated notes as edited, not as last saved.
      flushEnhancedSave();
      exportNote(
        {
          title: titleRef.current || 'Untitled',
          content: buildNoteShareContent({
            viewMode: resolveNoteBodyView(viewMode, bodyTabInput),
            enhancedContent: getNoteById(noteId)?.enhancedContent ?? null,
            transcript: formatTranscriptForExport({ blocks: transcriptBlocks }),
            content: contentRef.current,
          }),
        },
        format,
      ).catch(() => Alert.alert('Export failed', 'Could not export this note. Please try again.'));
    },
    [bodyTabInput, flushEnhancedSave, getNoteById, noteId, transcriptBlocks, viewMode],
  );

  const handleViewTranscript = useCallback(() => {
    safeHaptics('light');
    setTranscriptSheetVisible(true);
  }, []);

  const handleCopyGeneratedNote = useCallback(() => {
    // Copy the generated notes as edited, not as last saved.
    flushEnhancedSave();
    const generatedContent = getNoteById(noteId)?.enhancedContent;
    if (!generatedContent?.trim()) return;
    safeHaptics('light');
    Clipboard.setStringAsync(generatedContent).catch(() => {
      Alert.alert('Copy failed', 'Could not copy the generated notes.');
    });
  }, [flushEnhancedSave, getNoteById, noteId]);

  const handleExportTranscript = useCallback(
    (format: 'md' | 'txt'): void => {
      safeHaptics('light');
      exportNote(
        {
          title: `${titleRef.current || 'Untitled'} Transcript`,
          content: formatTranscriptForExport({ blocks: transcriptBlocks }),
        },
        format,
      ).catch(() =>
        Alert.alert('Export failed', 'Could not export this transcript. Please try again.'),
      );
    },
    [transcriptBlocks],
  );

  const runSelectedAction = useCallback(
    (action: Parameters<typeof runAction>[0], routing?: ReasoningRoutingOptions) => {
      if (processingState === 'processing') return;
      // Save a queued edit now: it must not land on top of the new notes later, and it must
      // survive an action that fails.
      flushEnhancedSave();
      const inputText =
        usesSegmentTranscriptRef.current && isDefaultGenerateNotesAction(action)
          ? generatedMeetingInputRef.current
          : actionInputRef.current;
      lastEnhancementInputHashRef.current = makeContentHash(inputText);
      const isMeetingTranscript = usesSegmentTranscriptRef.current && note?.noteType === 'meeting';
      // On-device notes are written from the saved note, so the raw notes are saved first.
      if (isMeetingTranscript) flushDraft();
      runAction(action, inputText, {
        inputKind: usesSegmentTranscriptRef.current ? 'meeting-transcript' : 'plain-note',
        hasSpeakerLabels: hasSpeakerLabelsRef.current,
        dictionaryTiers: buildDictationHintTiers(false),
        meetingNoteId: isMeetingTranscript ? noteId : undefined,
        routing: {
          isPrivateNote: note?.isPrivate === 1,
          ...routing,
        },
      });
    },
    [
      flushDraft,
      flushEnhancedSave,
      note?.isPrivate,
      note?.noteType,
      noteId,
      processingState,
      runAction,
    ],
  );

  const runActionWithRouting = useCallback(
    async (action: Parameters<typeof runAction>[0]) => {
      const routing = { isPrivateNote: note?.isPrivate === 1 };
      // On-Device never leaves this phone: no account, paywall, or fallback to another service.
      if (notesMode === 'local') {
        const readiness = await getLocalReasoningReadiness();
        if (readiness.status === 'ready') {
          runSelectedAction(action, routing);
          return;
        }
        Alert.alert(
          'Local AI unavailable',
          `${getLocalReasoningUnavailableMessage(readiness)} Note Formatting is set to On-Device, so this note stays on your iPhone.`,
        );
        return;
      }

      const localRequired = providerNotes
        ? formattingRequiresCloudConfirmation
        : isLocalReasoningRequired(routing);

      if (localRequired) {
        if (await shouldUseLocalReasoning(routing)) {
          runSelectedAction(action, routing);
          return;
        }

        const readiness = await getLocalReasoningReadiness();
        const runElsewhereOnce = (): void =>
          runSelectedAction(action, { ...routing, allowCloudFallback: true });
        promptLocalReasoningFallback({
          readiness,
          signedIn: !!user,
          onEnableLocal: () => runSelectedAction(action, routing),
          onUseCloudOnce: user || providerNotes ? runElsewhereOnce : undefined,
          destinationName: providerNotes ? providerDisplayName(notesProviderId ?? '') : undefined,
        });
        return;
      }

      if (providerNotes) {
        runSelectedAction(action, routing);
        return;
      }

      if (requiresRealAccount(user)) {
        showAccountRequiredAlert('AI actions', { cloudOnly: true });
        return;
      }

      const gateAndRun = (actionRouting: ReasoningRoutingOptions) => {
        registerSuperwallGate({
          placement: SUPERWALL_PLACEMENTS.aiActionRun,
          params: { actionName: action.name },
          requiresAccount: false,
          feature: () => runSelectedAction(action, actionRouting),
        }).catch(() => {});
      };

      if (formattingRequiresCloudConfirmation) {
        confirmCloudOnce(
          `${action.name} sends this note to cloud AI for this request. Your note privacy and sync settings will not change.`,
          () => gateAndRun({ ...routing, allowCloudFallback: true }),
        );
        return;
      }

      gateAndRun(routing);
    },
    [
      note?.isPrivate,
      notesMode,
      notesProviderId,
      providerNotes,
      registerSuperwallGate,
      formattingRequiresCloudConfirmation,
      runSelectedAction,
      user,
    ],
  );

  const handleRunAction = useCallback(
    (action: Parameters<typeof runAction>[0]) => {
      // Decide from the notes on screen: an edit typed since the last save counts too.
      flushEnhancedSave();
      if (!getNoteById(noteId)?.enhancedContent?.trim()) {
        runActionWithRouting(action).catch(() => {});
        return;
      }
      confirmDestructive(
        'Replace enhanced notes?',
        'Running this action replaces the current enhanced notes, including any edits.',
        () => runActionWithRouting(action),
        { destructiveLabel: 'Replace' },
      );
    },
    [flushEnhancedSave, getNoteById, noteId, runActionWithRouting],
  );

  const startChatRequest = useCallback(
    async (question: string, appendUserMessage: boolean, allowRemoteContent = false) => {
      const trimmedQuestion = question.trim();
      const context = chatContextRef.current.trim();
      if (!trimmedQuestion || chatAbortRef.current) return;
      if (!context) {
        Alert.alert('Nothing to ask about', 'Add note content or finish the transcript first.');
        return;
      }

      const controller = new AbortController();
      const userMessage: ChatOverNoteMessage = {
        id: randomUUID(),
        role: 'user',
        text: trimmedQuestion,
        createdAt: Date.now(),
      };
      const history =
        !appendUserMessage &&
        chatMessages[chatMessages.length - 1]?.role === 'user' &&
        chatMessages[chatMessages.length - 1]?.text.trim() === trimmedQuestion
          ? chatMessages.slice(0, -1)
          : chatMessages;

      chatAbortRef.current = controller;
      setChatError(null);
      setChatLastQuestion(trimmedQuestion);
      setIsChatProcessing(true);
      if (appendUserMessage) {
        setChatDraft('');
        setChatMessages((current) => [...current, userMessage]);
      }

      const askAbout = (chatContext: string) =>
        ReasoningService.chatOverNote({
          context: chatContext,
          question: trimmedQuestion,
          history,
          signal: controller.signal,
          routing: { isPrivateNote: note?.isPrivate === 1, allowCloudFallback: allowRemoteContent },
        });
      const sourceContext = actionInputRef.current.trim();
      try {
        let response;
        try {
          response = await askAbout(context);
        } catch (error) {
          // The generated notes can push an on-device request past its limit; the note alone
          // still fits wherever it did before they were added.
          if (
            controller.signal.aborted ||
            !isLocalContextLimitError(error) ||
            !sourceContext ||
            sourceContext === context
          ) {
            throw error;
          }
          response = await askAbout(sourceContext);
        }
        if (controller.signal.aborted) return;
        if (!response.text.trim()) throw new ChatEmptyAnswerError();
        setChatMessages((current) => [
          ...current,
          {
            id: randomUUID(),
            role: 'assistant',
            text: response.text,
            createdAt: Date.now(),
          },
        ]);
      } catch (error) {
        if (controller.signal.aborted) return;
        // An on-device error's text comes from the native layer, so it gets the same worded copy as
        // the Chat tab, and so does an empty answer.
        setChatError(
          error instanceof LocalReasoningError || error instanceof ChatEmptyAnswerError
            ? toChatErrorMessage(error, { surface: 'noteChat' })
            : error instanceof Error
              ? error.message
              : 'Chat failed',
        );
      } finally {
        if (chatAbortRef.current === controller) {
          chatAbortRef.current = null;
          setIsChatProcessing(false);
        }
      }
    },
    [chatMessages, note?.isPrivate],
  );

  const runChatWithCloudConfirmation = useCallback(
    (question: string, appendUserMessage: boolean) => {
      gateChatSend(
        (allowCloudFallback) => {
          startChatRequest(question, appendUserMessage, allowCloudFallback).catch(() => {});
        },
        {
          consentMessage: chatRequiresCloudConfirmation
            ? 'Chat sends this note context to your selected AI service for this request. Your note privacy and sync settings will not change.'
            : null,
          source: 'note_chat',
        },
      );
    },
    [chatRequiresCloudConfirmation, gateChatSend, startChatRequest],
  );

  const handleAskNote = useCallback(() => {
    if (!chatContextRef.current.trim()) {
      Alert.alert('Nothing to ask about', 'Add note content or finish the transcript first.');
      return;
    }
    setChatVisible(true);
  }, []);

  const handleSendChat = useCallback(() => {
    runChatWithCloudConfirmation(chatDraft, true);
  }, [chatDraft, runChatWithCloudConfirmation]);

  const handleChatSuggestion = useCallback(
    (prompt: string) => {
      safeHaptics('light');
      runChatWithCloudConfirmation(prompt, true);
    },
    [runChatWithCloudConfirmation],
  );

  const handleRetryChat = useCallback(() => {
    if (!chatLastQuestion.trim()) return;
    runChatWithCloudConfirmation(chatLastQuestion, false);
  }, [chatLastQuestion, runChatWithCloudConfirmation]);

  const handleClearChat = useCallback(() => {
    if (isChatProcessing) return;
    setChatMessages([]);
    setChatDraft('');
    setChatError(null);
    setChatLastQuestion('');
  }, [isChatProcessing]);

  const handleCloseChat = useCallback(() => {
    if (chatAbortRef.current) {
      chatAbortRef.current.abort();
      chatAbortRef.current = null;
      setIsChatProcessing(false);
    }
    setChatVisible(false);
  }, []);

  const handleManageActions = useCallback(() => {
    router.push(`${stack.routePrefix}/actions`);
  }, [router, stack.routePrefix]);

  const handleDelete = useCallback(() => {
    confirmDestructive('Delete Note', 'This note will be deleted permanently.', () => {
      safeHaptics('warning');
      deleteNote(noteId);
      if (router.canGoBack()) router.back();
    });
  }, [deleteNote, noteId, router]);

  const handleRetryTranscript = useCallback(async () => {
    if (!note || isRetryingTranscript) return;
    safeHaptics('medium');
    setIsRetryingTranscript(true);
    try {
      const outcome = await retryMeetingTranscription(note.id);
      if (outcome === 'waiting-for-connection') {
        alertMeetingWaitingForConnection();
        setAwaitingConnectionCheck((check) => check + 1);
      }
    } catch (error) {
      Alert.alert(
        'Retry failed',
        error instanceof Error ? error.message : 'Could not retry this transcription.',
      );
    } finally {
      setIsRetryingTranscript(false);
    }
  }, [isRetryingTranscript, note, retryMeetingTranscription]);

  const handleRetrySummary = useCallback(() => {
    flushDraft();
    safeHaptics('medium');
    void retryMeetingSummary(noteId);
  }, [flushDraft, noteId, retryMeetingSummary]);

  const handleSpeakerPress = useCallback((block: TranscriptBlock) => {
    if (block.speakerId == null) return;
    setActiveSpeakerId(block.speakerId);
    safeHaptics('selection');
    if (block.speakerStatus === 'suggested') {
      setSuggestionSheetVisible(true);
      return;
    }
    Alert.alert(block.speakerName, undefined, [
      {
        text: 'Rename',
        onPress: () => setRenameSheetVisible(true),
      },
      {
        text: 'Merge',
        onPress: () => setMergeSheetVisible(true),
      },
      { text: 'Cancel', style: 'cancel' },
    ]);
  }, []);

  const handleConfirmSuggestion = useCallback(() => {
    if (activeSpeakerId == null) return;
    confirmSpeakerSuggestion(noteId, activeSpeakerId);
    setSuggestionSheetVisible(false);
    setActiveSpeakerId(null);
    safeHaptics('success');
  }, [activeSpeakerId, confirmSpeakerSuggestion, noteId]);

  const handleRejectSuggestion = useCallback(() => {
    if (activeSpeakerId == null) return;
    rejectSpeakerSuggestion(noteId, activeSpeakerId);
    setSuggestionSheetVisible(false);
    setActiveSpeakerId(null);
    safeHaptics('warning');
  }, [activeSpeakerId, noteId, rejectSpeakerSuggestion]);

  const handleRenameSpeaker = useCallback(
    (displayName: string) => {
      if (activeSpeakerId == null) return;
      renameSpeaker(noteId, activeSpeakerId, displayName);
      setRenameSheetVisible(false);
      setSuggestionSheetVisible(false);
    },
    [activeSpeakerId, noteId, renameSpeaker],
  );

  const handleMergeSpeaker = useCallback(
    (sourceSpeakerId: number, targetSpeakerId: number) => {
      mergeSpeakers(noteId, sourceSpeakerId, targetSpeakerId);
      setMergeSheetVisible(false);
      setSuggestionSheetVisible(false);
      setActiveSpeakerId(null);
    },
    [mergeSpeakers, noteId],
  );

  const contentEmpty = !actionInputText.trim();
  const isEnhancingHeader = processingState === 'processing';
  // A finished meeting gets a persistent Ask pill instead of a menu entry. Status alone
  // can't mean "finished": synced notes keep the local default 'idle' even with a full
  // transcript. Segment transcripts never show the dictate FAB, so the two can't overlap.
  const showAskPill =
    chatEnabled && usesSegmentTranscript && !isTranscriptInProgress && !contentEmpty;
  // The tab bar is hidden on the note editor, so the pill sits on the home-indicator inset.
  const askPillBottom = insets.bottom + ASK_PILL_GAP;
  // The pill lines up with the note's text column, which a wide window centres.
  const askPillSide = columnInset + 20;
  // Uploads can be lectures or voice memos, so only meetings get meeting-worded shortcuts.
  const chatSuggestions = getNoteChatSuggestions(
    usesSegmentTranscript && note?.noteType !== 'upload',
  );

  // A deleted note can still be opened from a chat's source link. Both stacks hide the native
  // header and the tab bar here, so the back button is the only way out.
  if (!note && !isNaN(noteId)) {
    return (
      <View className="flex-1 bg-systemBackground">
        <TabScreenHeader title="" left={<GlassBackButton fallbackRoute={stack.root} />} />
        <View className="flex-1 items-center justify-center">
          <Text className="text-tertiaryLabel">Note not found</Text>
        </View>
      </View>
    );
  }

  const bodyTabs = getNoteBodyTabs(bodyTabInput);
  const bodyView = resolveNoteBodyView(viewMode, bodyTabInput);
  const actionInputHash = makeContentHash(actionInputText);
  const generatedMeetingInputHash = usesSegmentTranscript
    ? makeContentHash(generatedMeetingInputText)
    : actionInputHash;
  // The note row stores the input hash, not the action id. Accept either hash so custom actions
  // (plain input) and default generated meeting notes (meeting input) both avoid false stale
  // markers without depending on the async action store.
  const isStale =
    hasEnhanced &&
    note?.enhancedAtContentHash !== actionInputHash &&
    note?.enhancedAtContentHash !== generatedMeetingInputHash;
  // Only a run that answered with the marker stores this value, so notes the user emptied, which
  // keep their plain hash, never show the notice.
  const hasNothingToSummarize =
    !hasEnhancedTab &&
    note?.enhancedAtContentHash === nothingToSummarizeHash(generatedMeetingInputHash);
  const isEnhancing = processingState === 'processing';

  // iOS only presents a modal above another when it is rendered inside it, so these follow the
  // transcript sheet while it is open.
  const speakerSheets = (
    <>
      <SpeakerRenameSheet
        visible={renameSheetVisible}
        initialName={activeSpeakerName}
        suggestions={attendeeSpeakerSuggestions}
        onCancel={() => setRenameSheetVisible(false)}
        onSave={handleRenameSpeaker}
      />
      <SpeakerMergeSheet
        visible={mergeSheetVisible}
        sourceSpeaker={activeSpeaker}
        speakers={speakers}
        onCancel={() => setMergeSheetVisible(false)}
        onMerge={handleMergeSpeaker}
      />
      <VoiceprintSuggestionSheet
        visible={suggestionSheetVisible}
        speakerName={activeSpeakerName}
        onConfirm={handleConfirmSuggestion}
        onReject={handleRejectSuggestion}
        onRename={() => {
          setSuggestionSheetVisible(false);
          setRenameSheetVisible(true);
        }}
        onMerge={() => {
          setSuggestionSheetVisible(false);
          setMergeSheetVisible(true);
        }}
        onCancel={() => setSuggestionSheetVisible(false)}
      />
    </>
  );

  return (
    <View className="flex-1 bg-systemBackground">
      {shareVisible ? (
        <NoteShareSheet
          noteId={noteId}
          onClose={() => setShareVisible(false)}
          onFlushDraft={() => {
            flushDraft();
            flushEnhancedSave();
          }}
          onExport={handleExport}
        />
      ) : null}
      <TabScreenHeader
        title={title || 'Untitled'}
        left={<GlassBackButton fallbackRoute={stack.root} />}
        right={
          <NoteActionsMenu
            noteId={noteId}
            actions={actions}
            hasContent={!contentEmpty}
            isRecording={isRecording}
            processing={isEnhancingHeader}
            onRunAction={handleRunAction}
            onManageActions={handleManageActions}
            onAskNote={chatEnabled && !showAskPill ? handleAskNote : undefined}
            askNoteDisabled={isChatProcessing || !chatContextText.trim()}
            onCopyGeneratedNote={note?.enhancedContent ? handleCopyGeneratedNote : undefined}
            onViewTranscript={usesSegmentTranscript ? handleViewTranscript : undefined}
            onShare={() => setShareVisible(true)}
            onDelete={
              liveMeetingNoteId === noteId || isRecording || isProcessing ? undefined : handleDelete
            }
          />
        }
      />
      <KeyboardAvoidingView
        className="flex-1 bg-systemBackground"
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={0}
      >
        <ScrollView
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          contentContainerStyle={[
            readableColumn,
            {
              paddingHorizontal: 20,
              paddingTop: 16,
              paddingBottom:
                keyboardHeight > 0
                  ? isRecording || isProcessing
                    ? NOTE_EDITOR_KEYBOARD_RECORDING_BOTTOM_PADDING
                    : NOTE_EDITOR_KEYBOARD_BOTTOM_PADDING
                  : showAskPill
                    ? askPillBottom + ASK_PILL_HEIGHT + ASK_PILL_GAP * 2
                    : NOTE_EDITOR_BOTTOM_PADDING,
            },
          ]}
        >
          <TextInput
            value={title}
            onChangeText={handleTitleChange}
            placeholder="Title"
            placeholderTextColor={palette.textTertiary}
            multiline
            className="mb-3 text-3xl font-bold leading-9 text-label"
            style={{ fontFamily: AppFont.bold }}
          />

          {isUnrecordedMeeting ? (
            <MeetingNoteHeader
              whenLabel={
                linkedEvent
                  ? `Today · ${formatMeetingTimeRange(linkedEvent)}`
                  : formatNoteMetaDate(
                      noteTakenAt(note?.createdAt, note?.cloudUpdatedAt ?? note?.updatedAt),
                      new Date(),
                    )
              }
              attendees={meetingAttendeeChips}
              onPressAttendees={() => setAttendeesVisible(true)}
            />
          ) : (
            <NoteMetaRow
              dateLabel={formatNoteMetaDate(
                noteTakenAt(note?.createdAt, note?.cloudUpdatedAt ?? note?.updatedAt),
                new Date(),
              )}
              attendeeLabel={attendeeLabel}
              folderLabel={folderName}
              onPressAttendees={() => setAttendeesVisible(true)}
              onPressFolder={note && !isSpaceUnknown ? () => move.open(note.id) : undefined}
            />
          )}

          {conflict && !isTranscriptInProgress ? (
            <ConflictBanner
              mine={{
                editedAt: note?.updatedAt ?? null,
                title,
                content,
                enhancedContent: note?.enhancedContent ?? null,
              }}
              server={
                conflict.conflictServerNote
                  ? {
                      editedAt: conflict.conflictServerNote.updated_at,
                      title: conflict.conflictServerNote.title,
                      content: conflict.conflictServerNote.content,
                      enhancedContent: conflict.conflictServerNote.enhanced_content ?? null,
                      deleted: conflict.conflictServerNote.deleted_at != null,
                    }
                  : null
              }
              canUseServerCopy={conflict.conflictServerNote != null}
              onKeepMine={handleKeepMine}
              onUseServer={handleUseServerCopy}
              onKeepBoth={handleKeepBoth}
            />
          ) : null}

          {showVoiceSetupBanner ? (
            <VoiceSetupBanner
              onSetUp={() => setVoiceSetupVisible(true)}
              onDismiss={dismissVoiceSetup}
            />
          ) : null}

          {bodyTabs.length > 1 ? (
            <SegmentedControl
              size="sm"
              itemAccessibilityRole="tab"
              className="mb-4"
              value={bodyView}
              onChange={(tab) => {
                safeHaptics('selection');
                setViewMode(tab);
              }}
              options={bodyTabs.map((tab) => ({
                value: tab,
                label: getNoteBodyTabLabel(tab, bodyTabInput),
                testID: `note-tab-${tab}`,
                liveDot: tab === 'enhanced' && isStale,
                dotColor: 'amber',
                dotTestID: tab === 'enhanced' ? 'enhanced-stale-indicator' : undefined,
              }))}
            />
          ) : null}

          {hasNothingToSummarize ? (
            <Text
              testID="nothing-to-summarize-notice"
              className="mb-3 text-[13px] text-secondaryLabel"
            >
              Nothing to summarize: this note has only greetings or filler.
            </Text>
          ) : null}

          {isRecording && currentText ? (
            <Text className="mb-2 text-[15px] italic text-brand-text opacity-70">
              {currentText}
            </Text>
          ) : null}

          <View className="relative">
            {bodyView === 'enhanced' && summaryStatus === 'failed' ? (
              <View testID="summary-failed" className="min-h-[180px] justify-center">
                <Text className="text-[15px] font-medium text-label">Summary failed</Text>
                <Text className="mt-1 text-[14px] leading-5 text-secondaryLabel">
                  The summary for this meeting could not be written. Your transcript is saved.
                </Text>
                <Pressable
                  testID="summary-retry"
                  accessibilityRole="button"
                  onPress={handleRetrySummary}
                  className="relative mt-4 h-11 flex-row items-center justify-center self-start overflow-hidden rounded-full bg-brand px-5 active:opacity-85"
                >
                  <GradientGlassSurface />
                  <SystemIcon name="arrow.clockwise" mdName="RotateCcw" size={15} color="#FFFFFF" />
                  <Text className="ml-2 text-[14px] font-semibold text-white">Retry summary</Text>
                </Pressable>
              </View>
            ) : bodyView === 'enhanced' && summaryStatus != null ? (
              <View
                testID="summary-in-progress"
                className="min-h-[180px] flex-row items-center justify-center gap-2"
              >
                <ActivityIndicator size="small" color={palette.textTertiary} />
                <Text className="text-[15px] text-secondaryLabel">Writing summary…</Text>
              </View>
            ) : bodyView === 'enhanced' ? (
              <EditableMarkdown
                key={`${noteId}-${enhancedEditorRevision}`}
                content={note?.enhancedContent ?? ''}
                editable={!isEnhancing}
                onChange={handleEnhancedChange}
                onEditingChange={handleEnhancedEditingChange}
              />
            ) : bodyView === 'notes' ? (
              <>
                {isLiveMeetingNote ? (
                  <View className="mb-2 flex-row items-center justify-between gap-3">
                    <Text className="flex-1 text-[13px] text-secondaryLabel">
                      This meeting is still recording.
                    </Text>
                    <OpenMeetingButton onPress={openMeeting} />
                  </View>
                ) : transcriptStatus === 'recording' ? (
                  <Text className="mb-2 text-[13px] text-secondaryLabel">
                    You can edit these notes once the recording stops.
                  </Text>
                ) : null}
                <TextInput
                  testID="note-content-input"
                  value={content}
                  onChangeText={handleContentChange}
                  selection={selection}
                  onSelectionChange={(e) => setSelection(e.nativeEvent.selection)}
                  placeholder={
                    isUnrecordedMeeting
                      ? 'Write notes here, or record the meeting and OpenWhispr writes them for you.'
                      : hasTypedMeetingNotes
                        ? 'Add your own notes…'
                        : 'Type or dictate…'
                  }
                  placeholderTextColor={palette.textTertiary}
                  multiline
                  // The recording screen still writes these notes until the recording stops.
                  editable={!isEnhancing && transcriptStatus !== 'recording'}
                  textAlignVertical="top"
                  className="min-h-[300px] text-base leading-6 text-label"
                  style={{ fontFamily: AppFont.regular, opacity: isEnhancing ? 0.4 : 1 }}
                />
              </>
            ) : shouldShowTranscriptStatus ? (
              <View className="min-h-[180px] flex-row items-center gap-3">
                <ActivityIndicator size="small" color={BRAND} />
                <Text className="text-[15px] text-secondaryLabel">
                  {isLiveMeetingNote
                    ? 'This meeting is still recording.'
                    : transcriptStatusText(transcriptStatus)}
                </Text>
                {isLiveMeetingNote ? <OpenMeetingButton onPress={openMeeting} /> : null}
              </View>
            ) : shouldShowTranscriptFailed && awaitingConnection !== false ? (
              <View className="min-h-[180px] justify-center">
                {awaitingConnection ? (
                  <Text className="text-[15px] leading-5 text-secondaryLabel">
                    {
                      "Waiting for a connection. This meeting will be transcribed when you're back online."
                    }
                  </Text>
                ) : null}
              </View>
            ) : shouldShowTranscriptFailed ? (
              <View className="min-h-[180px] justify-center">
                <Text className="text-[15px] font-medium text-label">Transcript failed</Text>
                <Text className="mt-1 text-[14px] leading-5 text-secondaryLabel">
                  Audio processing did not finish for this note.
                </Text>
                {note && isManagedMeetingAudioUri(note.id, note.sourceFile) ? (
                  <Pressable
                    onPress={handleRetryTranscript}
                    disabled={isRetryingTranscript}
                    className="relative mt-4 h-11 flex-row items-center justify-center overflow-hidden rounded-full bg-brand px-5 active:opacity-85 disabled:opacity-50"
                  >
                    <GradientGlassSurface />
                    {isRetryingTranscript ? (
                      <ActivityIndicator size="small" color="#FFFFFF" />
                    ) : (
                      <>
                        <SystemIcon
                          name="arrow.clockwise"
                          mdName="RotateCcw"
                          size={15}
                          color="#FFFFFF"
                        />
                        <Text className="ml-2 text-[14px] font-semibold text-white">
                          Retry transcription
                        </Text>
                      </>
                    )}
                  </Pressable>
                ) : (
                  <Text className="mt-3 text-[13px] leading-5 text-tertiaryLabel">
                    The original audio is no longer available, so this transcript cannot be retried.
                  </Text>
                )}
              </View>
            ) : (
              <SpeakerTranscript
                blocks={displayBlocks}
                showSpeakerNames={speakers.length > 0}
                selectedSpeakerId={activeSpeakerId}
                selectable
                onSpeakerPress={handleSpeakerPress}
              />
            )}

            {isEnhancing ? (
              <View
                className="absolute inset-0 items-center justify-center bg-systemBackground/60"
                style={{ borderRadius: 12 }}
              >
                <ActivityIndicator size="large" color={BRAND} />
                <Text className="mt-2 text-sm text-secondaryLabel">Enhancing...</Text>
              </View>
            ) : null}
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
      {isUnrecordedMeeting ? (
        keyboardHeight > 0 || meetingOpen ? null : (
          <View
            pointerEvents="box-none"
            style={{
              position: 'absolute',
              left: 0,
              right: 0,
              bottom: insets.bottom + ASK_PILL_GAP,
              alignItems: 'center',
            }}
          >
            <RecordMeetingCapsule onPress={recordMeeting} />
          </View>
        )
      ) : shouldRenderPlainEditor && (isRecording || isProcessing) ? (
        <View
          testID="dictation-capsule-dock"
          pointerEvents="box-none"
          style={{
            position: 'absolute',
            left: 0,
            right: 0,
            // Plain notes have no ask pill, so the capsule sits where the meeting bar does (the tab
            // bar is hidden here); while a meeting is open or finishing, it stacks above the bar.
            bottom:
              (keyboardHeight > 0 ? keyboardHeight + 12 : insets.bottom + 12) +
              (meetingBarShown ? meetingBarStackOffset() : 0),
            alignItems: 'center',
          }}
        >
          {isRecording &&
          !longDictationNudgeDismissed &&
          dictationSeconds >= LONG_NOTE_DICTATION_NUDGE_SECONDS ? (
            <View
              testID="long-dictation-meeting-nudge"
              className="mb-2 mx-4 flex-row items-center gap-2 rounded-2xl border border-separator bg-secondarySystemGroupedBackground px-3.5 py-2 shadow-sm"
              style={{ borderCurve: 'continuous', maxWidth: 360 }}
            >
              <Text className="flex-1 text-[12px] leading-4 text-secondaryLabel">
                Recording a long session? Use Record Meeting for live transcript and recovery.
              </Text>
              <Pressable
                onPress={() => setLongDictationNudgeDismissed(true)}
                hitSlop={10}
                className="p-2"
                accessibilityRole="button"
                accessibilityLabel="Dismiss tip"
              >
                <SystemIcon name="xmark" mdName="X" size={12} color="tertiaryLabel" />
              </Pressable>
            </View>
          ) : null}
          {isRecording ? (
            <RecordingCapsule
              testID="dictation-capsule"
              label={dictationCapturing ? 'RECORDING' : 'NOT RECORDING'}
              recordingAudio={dictationCapturing}
              seconds={dictationSeconds}
              accessibilityLabel={
                dictationCapturing
                  ? `Dictating, ${spokenDuration(dictationSeconds)}`
                  : `Dictation paused, ${spokenDuration(dictationSeconds)}`
              }
              onStop={() => {
                handleDictate().catch(() => undefined);
              }}
              stopAccessibilityLabel="Stop dictation"
              stopRef={dictationStopRef}
            />
          ) : (
            <RecordingCapsule
              testID="dictation-capsule"
              label="TRANSCRIBING…"
              recordingAudio={false}
              accessibilityLabel="Transcribing dictation"
            />
          )}
        </View>
      ) : shouldRenderPlainEditor ? (
        <Pressable
          onPress={handleDictate}
          disabled={isEnhancing || isRecoveringUsageLimit}
          accessibilityRole="button"
          accessibilityLabel="Start dictation"
          style={{
            position: 'absolute',
            right: columnInset + 20,
            bottom: FAB_BOTTOM,
            width: 56,
            height: 56,
            borderRadius: 28,
            backgroundColor: BRAND,
            alignItems: 'center',
            justifyContent: 'center',
            opacity: isRecoveringUsageLimit ? 0.5 : 1,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 4 },
            shadowOpacity: 0.18,
            shadowRadius: 8,
            elevation: 6,
          }}
        >
          <GradientGlassSurface shape="circle" />
          <SystemIcon name="mic.fill" mdName="Mic" size={24} color="#FFF" />
        </Pressable>
      ) : null}
      {showAskPill ? (
        <Pressable
          onPress={() => {
            safeHaptics('light');
            handleAskNote();
          }}
          testID="note-ask-pill"
          accessibilityRole="button"
          accessibilityLabel="Ask anything"
          accessibilityHint="Opens a chat about this note"
          style={{
            position: 'absolute',
            left: askPillSide,
            right: askPillSide,
            bottom: askPillBottom,
            shadowColor: '#000',
            shadowOffset: { width: 0, height: 4 },
            shadowOpacity: 0.12,
            shadowRadius: 10,
          }}
        >
          <Glass.Interactive style={{ height: ASK_PILL_HEIGHT, borderRadius: ASK_PILL_HEIGHT / 2 }}>
            <View className="flex-1 flex-row items-center justify-center gap-2">
              <SystemIcon
                name="bubble.left.fill"
                mdName="MessageCircle"
                size={17}
                color="secondaryLabel"
              />
              <Text className="text-[17px] font-medium text-label">Ask anything</Text>
            </View>
          </Glass.Interactive>
        </Pressable>
      ) : null}
      <NoteChatSheet
        visible={chatVisible}
        messages={chatMessages}
        draft={chatDraft}
        isProcessing={isChatProcessing}
        error={chatError}
        canSend={!!chatContextText.trim()}
        suggestions={chatSuggestions}
        onDraftChange={setChatDraft}
        onSend={handleSendChat}
        onSuggestion={handleChatSuggestion}
        onRetry={handleRetryChat}
        onClear={handleClearChat}
        onClose={handleCloseChat}
      />
      <AttendeesSheet
        visible={attendeesVisible}
        participants={attendees}
        onClose={() => setAttendeesVisible(false)}
      />
      {/* Hidden in the render where the Space disappears, before the picker is closed. */}
      {isSpaceUnknown ? null : <MoveToFolderSheet {...move.sheetProps} />}
      <TranscriptSheet
        visible={transcriptSheetVisible}
        blocks={displayBlocks}
        showSpeakerNames={speakers.length > 0}
        selectedSpeakerId={activeSpeakerId}
        shareText={transcriptText}
        onSpeakerPress={handleSpeakerPress}
        onExport={handleExportTranscript}
        onClose={() => setTranscriptSheetVisible(false)}
      >
        {transcriptSheetVisible ? speakerSheets : null}
      </TranscriptSheet>
      {transcriptSheetVisible ? null : speakerSheets}
      <ThatsMeSheet
        visible={voiceSetupVisible}
        candidates={voiceCandidates}
        onClaim={handleClaimVoice}
        onReadScript={handleReadVoiceScript}
        onClose={() => setVoiceSetupVisible(false)}
        onDismissed={handleVoiceSetupDismissed}
      />
    </View>
  );
}

// Lifts the floating mic FAB clear of the tab bar.
const FAB_BOTTOM = TAB_BAR_CLEARANCE + 32;
const ASK_PILL_HEIGHT = 52;
const ASK_PILL_GAP = 12;
