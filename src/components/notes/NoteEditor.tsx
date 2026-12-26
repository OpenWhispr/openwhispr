import { useState, useRef, useEffect, useMemo, useCallback, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { useUiLocale } from "../../hooks/useUiLocale";
import { usePolicySnapshot, useTranscriptionChoiceRefusal } from "../../hooks/usePolicy";
import { openProviderSettings } from "../../utils/describeProviderError";
import { meetingRecordingRefusal } from "../../stores/policyRules";
import {
  Loader2,
  FileText,
  Sparkles,
  AlignLeft,
  MessageSquareText,
  Link2,
  Lock,
  FolderOpen,
  Search,
  Plus,
  Check,
  ChevronDown,
  Copy,
  ShieldCheck,
  Users,
  AlertTriangle,
  X,
} from "../icons";
import ShareNoteDialog, { type NoteExportOption } from "./ShareNoteDialog";
import { reconcileLocalShareState } from "./shareNoteRules";
import {
  canOrganizeNote,
  noteCapabilities,
  resolveNotePermission,
  type NoteAclState,
} from "../../lib/notePermissions";
import { ownsNote } from "../../lib/spacePermissions";
import SpaceSettingsDialog from "./SpaceSettingsDialog";
import {
  getNoteFromStore,
  markNoteEdited,
  useShareCacheEntry,
  useNoteConflict,
  useSpaces,
  clearNoteConflict,
  navigateToContainer,
  persistNoteShareState,
  updateNoteInStore,
  updateShareCache,
} from "../../stores/noteStore";
import { NoteSharingService } from "../../services/NoteSharingService";
import { fetchSpaceRoster, useSpaceRoster } from "../../hooks/useSpaceRoster";
import { useAuth } from "../../hooks/useAuth";
import { useToast } from "../ui/useToast";
import { RichTextEditor } from "../ui/RichTextEditor";
import { NoteBacklinks } from "../ui/editorBlocks/NoteBacklinks";
import type { Editor } from "@tiptap/react";
import { MeetingTranscriptChat, SelectionBar } from "./MeetingTranscriptChat";
import type { SpeakerMergeTarget } from "./MeetingSpeakerControls";
import {
  dismissConnectionStartFailure,
  useIsNoteDiarizing,
  useMeetingRecordingStore,
  watchConnectionStartStatus,
  type TranscriptSegment,
} from "../../stores/meetingRecordingStore";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "../ui/dropdown-menu";
import { cn } from "../lib/utils";
import { PAGE_CONTENT_WIDTH_CLASS } from "../ui/pageWidth";
import {
  SPLIT_BUTTON_DIVIDER_CLASS,
  SPLIT_BUTTON_GROUP_CLASS,
  SPLIT_BUTTON_SEGMENT_CLASS,
} from "../ui/splitButton";
import type { CalendarEvent } from "../../types/calendar";
import type { NoteItem, FolderItem, ActionItem, ActionKind } from "../../types/electron";
import type { ActionProcessingState } from "../../hooks/useActionProcessing";
import type { NoteActionProgress } from "../../stores/actionProcessingStore";
import ActionProcessingOverlay from "./ActionProcessingOverlay";
import NoteBottomBar from "./NoteBottomBar";
import NoteRecordControl, { RecordingWave } from "./NoteRecordControl";
import MicMuteButton from "./MicMuteButton";
import ThemedEmptyIllustration from "../ui/ThemedEmptyIllustration";
import transcriptsEmptyLight from "../../assets/empty-states/notes-transcripts-light.svg";
import transcriptsEmptyDark from "../../assets/empty-states/notes-transcripts-dark.svg";
import { Button } from "../ui/button";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { useSettingsStore } from "../../stores/settingsStore";
import { GENERATE_NOTES_KEY } from "../../helpers/builtinActions";
import EmbeddedChat, { type EmbeddedChatMode } from "./EmbeddedChat";
import { useEmbeddedChat } from "../../hooks/useEmbeddedChat";
import ActionChips from "./ActionChips";
import ActionPicker from "./ActionPicker";
import { getActionIcon } from "./actionIcons";
import TemplatePicker from "./TemplatePicker";
import {
  getActionCta,
  getActionDescription,
  getActionName,
  initializeActions,
  resolveDefaultTemplate,
  resolveTemplate,
  useActionsOfKind,
} from "../../stores/actionStore";
import { compileChatActionPrompt } from "../../helpers/templatePrompts";
import type { SlashCommand } from "../chat/slashCommands";
import { formatNoteDate, formatRelativeTime, formatShortDate } from "../../utils/dateFormatting";
import { collectKnownPeople, type MeetingIdentity } from "../../utils/llmTranscript";
import {
  isNoteRecorder,
  noteRecorderUserId,
  recorderTranscriptLabel,
  resolveNoteRecorder,
  resolveSpeakerAssignmentName,
} from "../../utils/noteRecorder";
import { noteChatTranscript } from "../../utils/transcriptEvidence";
import { parseTranscriptSegments } from "../../utils/parseTranscriptSegments";
import {
  applyTranscriptSpeakerPatch,
  isTranscriptSpeakerLocked,
  isYouSpeakerName,
  lockTranscriptSpeaker,
  serializeTranscriptSegments,
} from "../../utils/transcriptSpeakerState";
import {
  assignSegmentsToSpeakerTarget,
  getSpeakerNumber,
  mergeQueuedSpeakerRename,
  mergeSpeakerSegments,
  queueSpeakerRename,
  isSyntheticSpeakerId,
  replaceSpeakerNameInSummary,
  splitTranscriptSegment,
  summaryMentionsSpeaker,
  type MeetingSpeakerRosterEntry,
  type SpeakerRenameRecord,
} from "../../utils/speakerRoster";
import NoteParticipants from "./NoteParticipants";
import { parseNoteParticipants } from "../../utils/noteAttendees";
import { observeFloatingChatLayout } from "./floatingChatLayout";
import {
  MEETING_RECORDING_REFUSAL_KEYS,
  NOTE_META_CHIP_CLASS,
  folderMatchesQuery,
  folderPathLabel,
  shouldOfferMeetingSummary,
} from "./shared";

const SEGMENT_BUTTON_CLASS =
  "relative z-1 flex h-[26px] items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors duration-150 @max-[400px]/note-editor:gap-1 @max-[400px]/note-editor:px-2 @max-[400px]/note-editor:text-[11px] @max-[330px]/note-editor:[&>svg]:hidden @max-[330px]/note-editor:[&>span[aria-hidden]]:hidden";

const TRANSCRIPT_EXPORT_LABEL_KEYS = {
  txt: "notes.editor.asTranscriptText",
  srt: "notes.editor.asSubtitles",
  md: "notes.editor.asTranscriptMarkdown",
  json: "notes.editor.asJson",
} as const;
type TranscriptCopyFormat = "clean" | "md";
const TRANSCRIPT_COPY_FORMAT_KEY = "transcriptCopyFormat";
const TRANSCRIPT_COPY_FORMAT_LABEL_KEYS = {
  clean: "notes.editor.withoutTimestamps",
  md: "notes.editor.withTimestamps",
} as const;
const TRANSCRIPT_COPY_TOOLTIP_KEYS = {
  clean: "notes.editor.copyTranscriptWithoutTimestamps",
  md: "notes.editor.copyTranscriptWithTimestamps",
} as const;
function readTranscriptCopyFormat(): TranscriptCopyFormat {
  try {
    return localStorage.getItem(TRANSCRIPT_COPY_FORMAT_KEY) === "md" ? "md" : "clean";
  } catch {
    return "clean";
  }
}
const COPY_LABEL_KEYS = {
  raw: "notes.editor.copyNotes",
  enhanced: "notes.editor.copySummary",
} as const;
const NOTE_EXPORT_LABEL_KEYS = {
  md: "notes.editor.asMarkdown",
  txt: "notes.editor.asPlainText",
} as const;

export interface Enhancement {
  content: string;
  isStale: boolean;
  onChange: (sourceNoteId: number, content: string) => void;
}

type MeetingViewMode = "raw" | "transcript" | "enhanced";

type SpeakerProfileOption = { id?: number; display_name: string; email: string | null };

function buildKnownSpeakers(
  profiles: SpeakerProfileOption[],
  segments: TranscriptSegment[],
  mappings: Record<string, string>
): SpeakerProfileOption[] {
  const seen = new Set<string>();
  const list: SpeakerProfileOption[] = [];
  for (const p of profiles) {
    const key = p.display_name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(p);
  }
  for (const segment of segments) {
    if (!segment.speaker) continue;
    const name = mappings[segment.speaker] || segment.speakerName;
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ display_name: name, email: null });
  }
  return list;
}

type LiveMeetingTranscriptChatProps = Omit<
  ComponentProps<typeof MeetingTranscriptChat>,
  | "segments"
  | "micPartial"
  | "systemPartial"
  | "systemPartialSpeakerId"
  | "systemPartialSpeakerName"
  | "micMuted"
>;

// Subscribes to live transcript state at this leaf so per-update re-renders
// don't reach the editor/chat (which would drop text selection).
function LiveMeetingTranscriptChat({
  speakerProfiles,
  speakerMappings,
  ...props
}: LiveMeetingTranscriptChatProps) {
  const segments = useMeetingRecordingStore((s) => s.segments);
  const micPartial = useMeetingRecordingStore((s) => s.micPartial);
  const systemPartial = useMeetingRecordingStore((s) => s.systemPartial);
  const systemPartialSpeakerId = useMeetingRecordingStore((s) => s.systemPartialSpeakerId);
  const systemPartialSpeakerName = useMeetingRecordingStore((s) => s.systemPartialSpeakerName);
  const micMuted = useMeetingRecordingStore((s) => s.micMuted);

  const knownSpeakers = useMemo(
    () => buildKnownSpeakers(speakerProfiles ?? [], segments, speakerMappings ?? {}),
    [segments, speakerMappings, speakerProfiles]
  );

  return (
    <MeetingTranscriptChat
      {...props}
      segments={segments}
      micPartial={micPartial}
      systemPartial={systemPartial}
      systemPartialSpeakerId={systemPartialSpeakerId}
      systemPartialSpeakerName={systemPartialSpeakerName}
      micMuted={micMuted}
      speakerMappings={speakerMappings}
      speakerProfiles={knownSpeakers}
    />
  );
}

interface NoteEditorProps {
  note: NoteItem;
  onTitleChange: (sourceNoteId: number, title: string) => void;
  onContentChange: (sourceNoteId: number, content: string) => void;
  isSaving: boolean;
  isRecording: boolean;
  isProcessing: boolean;
  recordingAllowed?: boolean;
  onStartRecording: () => void;
  onStopRecording: () => void;
  onExportNote?: (format: "md" | "txt") => void;
  /** recorderLabel names the original recorder when someone else exports the note. */
  onExportTranscript?: (format: "txt" | "srt" | "json" | "md", recorderLabel?: string) => void;
  enhancement?: Enhancement;
  /** Runs a template, or an action that edits the summary, on this note. */
  onRunNoteAction?: (action: ActionItem) => void;
  onManageActions?: (kind: ActionKind) => void;
  actionProcessingState?: ActionProcessingState;
  actionName?: string | null;
  actionProgress?: NoteActionProgress | null;
  onCancelAction?: () => void;
  onLiveSpeakerLock?: (speakerId: string, displayName: string, recorderName?: string) => void;
  onLiveSegmentLock?: (
    segmentId: string,
    displayName: string,
    options?: { recorderName?: string; isYou?: boolean }
  ) => { speakerId: string; startTime?: number; endTime?: number } | null;
  sessionDiarizationEnabled?: boolean;
  sessionExpectedCount?: number;
  sessionSharedMic?: boolean;
  userTouchedStepper?: boolean;
  liveSpeakerDetectionActive?: boolean;
  onSetSessionSharedMic?: (sharedMic: boolean) => void;
  onSetSessionExpectedCount?: (count: number) => void;
  folderName?: string | null;
  /** The linked event's stored row; undefined while it is being looked up. */
  linkedEvent?: CalendarEvent | null;
  folders?: FolderItem[];
  onMoveToFolder?: (noteId: number, folderId: number) => void;
  onCreateFolderAndMove?: (noteId: number, folderName: string) => void;
  /** Cancels the owner's debounced autosaves before an external copy is applied. */
  onCancelPendingSaves?: (noteId: number) => void;
  /** Saves the owner's debounced autosaves now; rejects when a save fails. */
  onFlushPendingSaves?: (noteId: number) => Promise<void>;
  pendingSummaryAction?: ActionItem | null;
  onQueuePendingSummary?: (noteId: number, action: ActionItem) => void;
  onClearPendingSummary?: (noteId: number) => void;
}

export default function NoteEditor({
  note,
  onTitleChange,
  onContentChange,
  isSaving,
  isRecording,
  isProcessing,
  recordingAllowed = true,
  onStartRecording,
  onStopRecording,
  onExportNote,
  onExportTranscript,
  enhancement,
  onRunNoteAction,
  onManageActions,
  actionProcessingState,
  actionName,
  actionProgress,
  onCancelAction,
  onLiveSpeakerLock,
  onLiveSegmentLock,
  sessionDiarizationEnabled,
  sessionExpectedCount,
  sessionSharedMic,
  userTouchedStepper,
  liveSpeakerDetectionActive,
  onSetSessionSharedMic,
  onSetSessionExpectedCount,
  folderName,
  linkedEvent,
  folders,
  onMoveToFolder,
  onCreateFolderAndMove,
  onCancelPendingSaves,
  onFlushPendingSaves,
  pendingSummaryAction,
  onQueuePendingSummary,
  onClearPendingSummary,
}: NoteEditorProps) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const connectionStartStatus = useMeetingRecordingStore((state) =>
    state.recordingNoteId === note.id ? state.connectionStartStatus : null
  );
  const recordingRefusal = meetingRecordingRefusal(usePolicySnapshot());
  const recordingChoiceRefusal = useTranscriptionChoiceRefusal("meeting");
  // An upload's transcription lives in its transcript, so until the user writes
  // notes it opens there rather than on an empty "Your notes".
  const opensOnTranscript =
    note.note_type === "upload" && !!note.transcript && !note.content.trim();
  const defaultViewMode: MeetingViewMode = enhancement
    ? "enhanced"
    : opensOnTranscript
      ? "transcript"
      : "raw";
  const [selectedViewMode, setSelectedViewMode] = useState<MeetingViewMode>(defaultViewMode);
  // Stored as chosen, clamped on read: AI Summary is the only tab that can stop
  // rendering, and a tab that no longer renders can never be the current one.
  const viewMode: MeetingViewMode =
    selectedViewMode === "enhanced" && !enhancement ? "raw" : selectedViewMode;
  const [chatMode, setChatMode] = useState<EmbeddedChatMode>("hidden");
  const [chatDraft, setChatDraft] = useState("");
  const closeChat = useCallback(() => {
    if (
      document.activeElement instanceof HTMLElement &&
      document.activeElement.closest("[data-note-chat-panel]")
    ) {
      document.activeElement.blur();
    }
    setChatMode("hidden");
  }, []);
  const [folderSearch, setFolderSearch] = useState("");
  const [isCreatingFolder, setIsCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const isDiarizing = useIsNoteDiarizing(note.id);
  const [localPendingSummariesByNote, setLocalPendingSummariesByNote] = useState<
    Record<number, ActionItem>
  >({});
  const isPendingSummaryControlled =
    onQueuePendingSummary !== undefined || onClearPendingSummary !== undefined;
  const activePendingSummary = isPendingSummaryControlled
    ? (pendingSummaryAction ?? null)
    : (localPendingSummariesByNote[note.id] ?? null);
  const queuePendingSummaryForNote = useCallback(
    (targetNoteId: number, action: ActionItem) => {
      if (onQueuePendingSummary) {
        onQueuePendingSummary(targetNoteId, action);
        return;
      }
      setLocalPendingSummariesByNote((prev) => ({ ...prev, [targetNoteId]: action }));
    },
    [onQueuePendingSummary]
  );
  const clearPendingSummaryForNote = useCallback(
    (targetNoteId: number) => {
      if (onClearPendingSummary) {
        onClearPendingSummary(targetNoteId);
        return;
      }
      setLocalPendingSummariesByNote((prev) => {
        if (!(targetNoteId in prev)) return prev;
        const next = { ...prev };
        delete next[targetNoteId];
        return next;
      });
    },
    [onClearPendingSummary]
  );
  const handleStartRecording = (): void => {
    dismissConnectionStartFailure();
    clearPendingSummaryForNote(note.id);
    markNoteEdited(note.id);
    onStartRecording();
  };
  const handleRetryConnection = (): void => {
    handleStartRecording();
  };
  const [summaryRenameState, setSummaryRenameState] = useState<{
    noteId: number;
    renames: SpeakerRenameRecord[];
  }>({ noteId: note.id, renames: [] });
  const [summarySyncUndo, setSummarySyncUndo] = useState<{
    noteId: number;
    previousContent: string;
  } | null>(null);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);
  const [shareIntent, setShareIntent] = useState<"open" | "copy-link">("open");
  const [membersDialogOpen, setMembersDialogOpen] = useState(false);
  const [aclRetryVersion, setAclRetryVersion] = useState(0);
  const [aclRequest, setAclRequest] = useState<{
    cloudId: string;
    state: Extract<NoteAclState, "loading" | "unavailable">;
  } | null>(null);
  const { isSignedIn, user } = useAuth();
  const shareCache = useShareCacheEntry(note.cloud_id);
  const spaces = useSpaces();
  const space = useMemo(
    () => spaces.find((s) => s.id === note.space_id) ?? null,
    [spaces, note.space_id]
  );
  const isTeamNote = space?.kind === "team";
  // Persisted flag is the restart-safe truth; the live cache overlays it for
  // the current session (it reflects server state before the flag persists).
  const isShared = shareCache ? shareCache.share.visibility !== "private" : Boolean(note.is_shared);
  const aclState: NoteAclState = shareCache
    ? "loaded"
    : !note.cloud_id || !isSignedIn
      ? "unavailable"
      : aclRequest?.cloudId === note.cloud_id
        ? aclRequest.state
        : "loading";
  const ownedByUser = ownsNote(note, user?.id);
  const notePermission = resolveNotePermission({
    cachedPermission: shareCache?.access?.my_permission,
    aclState,
    isTeamNote,
    locallyOwned: ownedByUser,
  });
  const shareCapabilities = noteCapabilities(notePermission);
  const canEditNote = shareCapabilities.canEdit;
  // While this note shows its connection banner, a failed start is told there, not in a toast.
  const showsConnectionFailure = canEditNote && recordingAllowed;
  useEffect(
    () => (showsConnectionFailure ? watchConnectionStartStatus(note.id) : undefined),
    [note.id, showsConnectionFailure]
  );
  // Re-filing is owner-only on shared personal notes (a denied folder_id
  // PATCH would fork an unexpected Personal copy); team members keep
  // same-space folder moves.
  const canMoveToFolders = canOrganizeNote(notePermission, {
    isTeamNote,
    hasCloudCopy: Boolean(note.cloud_id),
  });
  useEffect(() => {
    if (!isSignedIn || !note.cloud_id || shareCache) return;
    const cloudId = note.cloud_id;
    let cancelled = false;
    setAclRequest({ cloudId, state: "loading" });
    NoteSharingService.getShareSettings(cloudId)
      .then((res) => {
        if (cancelled) return;
        updateShareCache(cloudId, (entry) => ({
          share: res.share,
          invitations: res.invitations,
          access: res.access ?? entry?.access,
          rawToken: entry?.rawToken ?? null,
        }));
        const update = reconcileLocalShareState(
          { isShared: Boolean(note.is_shared), shareToken: note.share_token ?? null },
          res.share
        );
        if (update) {
          void persistNoteShareState(note.id, update).catch((err) =>
            console.error("Share flag persist failed:", err)
          );
        }
      })
      .catch((err) => {
        if (cancelled) return;
        setAclRequest({ cloudId, state: "unavailable" });
        console.error("Failed to load note permissions:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [
    aclRetryVersion,
    isSignedIn,
    isTeamNote,
    note.cloud_id,
    note.id,
    note.is_shared,
    note.share_token,
    shareCache,
  ]);
  useEffect(() => {
    if (
      !isSignedIn ||
      !note.cloud_id ||
      shareCache ||
      aclRequest?.cloudId !== note.cloud_id ||
      aclRequest.state !== "unavailable"
    ) {
      return;
    }
    const retryWhenOnline = () => setAclRetryVersion((version) => version + 1);
    window.addEventListener("online", retryWhenOnline);
    return () => window.removeEventListener("online", retryWhenOnline);
  }, [aclRequest, isSignedIn, note.cloud_id, shareCache]);
  // A newer cloud copy arrived while this note had unpushed edits (plan §7.3).
  const conflict = useNoteConflict(note.client_note_id);
  const [conflictEditorName, setConflictEditorName] = useState<string | null>(null);
  const conflictEditorId =
    conflict?.updated_by_user_id && user?.id && conflict.updated_by_user_id !== user.id
      ? conflict.updated_by_user_id
      : null;
  const conflictSpaceId = space?.cloud_space_id ?? null;
  useEffect(() => {
    if (!conflictEditorId || !conflictSpaceId) {
      setConflictEditorName(null);
      return;
    }
    let cancelled = false;
    fetchSpaceRoster(conflictSpaceId)
      .then((roster) => {
        if (cancelled) return;
        const member = roster.find((m) => m.user_id === conflictEditorId);
        setConflictEditorName(member ? (member.name ?? member.email) : null);
      })
      .catch(() => {
        if (!cancelled) setConflictEditorName(null);
      });
    return () => {
      cancelled = true;
    };
  }, [conflictEditorId, conflictSpaceId]);
  const [diarizedSegments, setDiarizedSegments] = useState<TranscriptSegment[] | null>(null);
  const isLiveTranscript = isRecording || isProcessing;
  if (isLiveTranscript && diarizedSegments !== null) {
    setDiarizedSegments(null);
  }
  const [speakerMappings, setSpeakerMappings] = useState<Record<string, string>>({});
  const [speakerProfiles, setSpeakerProfiles] = useState<
    Array<{ id: number; display_name: string; email: string | null }>
  >([]);
  const editorRef = useRef<Editor | null>(null);

  const parsedParticipants = useMemo(
    () => parseNoteParticipants(note.participants),
    [note.participants]
  );

  const titleRef = useRef<HTMLDivElement>(null);
  const prevNoteIdRef = useRef<number>(note.id);

  const segmentScrollRef = useRef<HTMLDivElement>(null);
  const segmentContainerRef = useRef<HTMLDivElement>(null);
  const summaryTabRef = useRef<HTMLDivElement>(null);
  const [indicatorStyle, setIndicatorStyle] = useState<React.CSSProperties>({ opacity: 0 });
  const scheduleUiUpdate = useCallback((callback: () => void) => {
    const frameId = window.requestAnimationFrame(callback);
    return () => window.cancelAnimationFrame(frameId);
  }, []);

  const hasMeetingTranscript = !!note.transcript;

  const filteredFolders = useMemo(
    () =>
      folderSearch && folders
        ? folders.filter(
            (f) =>
              folderMatchesQuery(f, t, folderSearch) ||
              folderPathLabel(f, folders, t).toLowerCase().includes(folderSearch.toLowerCase())
          )
        : (folders ?? []),
    [folders, folderSearch, t]
  );

  const displaySegments = useMemo<TranscriptSegment[]>(() => {
    if (diarizedSegments && diarizedSegments.length > 0) return diarizedSegments;
    return parseTranscriptSegments(note.transcript || "");
  }, [diarizedSegments, note.transcript]);

  const templates = useActionsOfKind("template");
  const noteActions = useActionsOfKind("action");
  const defaultSummaryTemplateId = useSettingsStore((state) => state.defaultSummaryTemplateId);
  const defaultTemplate = resolveDefaultTemplate(templates, defaultSummaryTemplateId);
  const noteTemplate = resolveTemplate(templates, note.enhancement_template_id);
  const isDefaultAiSummary = defaultTemplate?.translation_key === GENERATE_NOTES_KEY;
  const summaryCalloutLabel = isDefaultAiSummary
    ? t("notes.editor.generateSummary")
    : t("notes.editor.generateWithTemplate", {
        template: defaultTemplate ? getActionName(defaultTemplate, t) : "",
      });
  const isActionRunning = actionProcessingState === "processing";
  const isWaitingForSummaryDiarization = Boolean(activePendingSummary && isDiarizing);
  const hasNoteMaterial = !!note.content.trim() || hasMeetingTranscript;
  const canRunTemplate =
    !!onRunNoteAction && !!noteTemplate && canEditNote && !isLiveTranscript && hasNoteMaterial;
  // The AI Summary tab names the template that wrote the summary, when it still exists.
  const summaryLabel =
    noteTemplate && noteTemplate.client_id === note.enhancement_template_id
      ? getActionName(noteTemplate, t)
      : t("notes.editor.aiSummary");

  useEffect(() => {
    initializeActions();
  }, []);

  const hasChatSegments = displaySegments.length > 0;
  const showSummaryCallout =
    !!onRunNoteAction &&
    !!defaultTemplate &&
    shouldOfferMeetingSummary({
      isRecording,
      hasTranscriptSegments: hasNoteMaterial,
      hasSummary: !!enhancement,
      canEdit: canEditNote,
      isProcessingAction:
        isProcessing || actionProcessingState === "processing" || isWaitingForSummaryDiarization,
    });

  const knownSpeakers = useMemo(
    () => buildKnownSpeakers(speakerProfiles, displaySegments, speakerMappings),
    [displaySegments, speakerMappings, speakerProfiles]
  );

  const recordedByUser = isNoteRecorder(note, user?.id);
  const recorderId = noteRecorderUserId(note);
  const recorderRoster = useSpaceRoster(
    !recordedByUser && recorderId && isTeamNote ? (space?.cloud_space_id ?? null) : null
  );
  const noteRecorder = recorderId ? recorderRoster?.get(recorderId) : undefined;
  const meetingIdentity = useMemo<MeetingIdentity>(
    () =>
      resolveNoteRecorder({
        recordedByUser,
        user: { name: user?.name, email: user?.email },
        recorder: noteRecorder,
        participants: parsedParticipants,
      }),
    [recordedByUser, user?.name, user?.email, noteRecorder, parsedParticipants]
  );
  const recorderLabel = recorderTranscriptLabel(meetingIdentity, recordedByUser, t);
  // Exports name the recorder only on a note known to be someone else's.
  const knownRecorderId = recorderId ?? note.owner_user_id;
  const exportRecorderLabel =
    !recordedByUser && user?.id && knownRecorderId && knownRecorderId !== user.id
      ? recorderLabel
      : undefined;

  const mentionPeople = useMemo(
    () => collectKnownPeople(meetingIdentity, speakerMappings, displaySegments),
    [meetingIdentity, speakerMappings, displaySegments]
  );

  // The chat labels speakers as get_note does, so a name it sees can be searched
  // for, and says whether the note taker is the user.
  const chatTranscript = useMemo(
    () =>
      noteChatTranscript(
        displaySegments,
        speakerMappings,
        recordedByUser ? meetingIdentity : null
      ) ??
      note.transcript ??
      undefined,
    [displaySegments, meetingIdentity, note.transcript, recordedByUser, speakerMappings]
  );

  const embeddedChat = useEmbeddedChat({
    noteId: note.id,
    folderId: note.folder_id,
    noteTitle: note.title,
    noteContent: note.content,
    noteTranscript: chatTranscript,
    noteSummary: enhancement?.content,
    noteParticipants: parsedParticipants,
    noteOwnedByUser: recordedByUser,
    selfEmail: user?.email ?? null,
    noteCalendarEventId: note.calendar_event_id,
    onNewChatUnsent: setChatDraft,
  });

  const refreshSpeakerProfiles = useCallback(() => {
    window.electronAPI?.getSpeakerProfiles?.().then((profiles) => {
      setSpeakerProfiles(
        (profiles || []).map((profile) => ({
          id: profile.id,
          display_name: profile.display_name,
          email: profile.email,
        }))
      );
    });
  }, []);

  const syncSelectedSegment = useCallback(() => {
    const container = segmentContainerRef.current;
    if (!container) return;

    const buttons = container.querySelectorAll<HTMLElement>("[data-segment-button]");
    const activeBtn = Array.from(buttons).find((btn) => btn.dataset.segmentValue === viewMode);
    if (!activeBtn) {
      setIndicatorStyle((style) => ({ ...style, opacity: 0 }));
      return;
    }

    const cr = container.getBoundingClientRect();
    const br = activeBtn.getBoundingClientRect();
    setIndicatorStyle({
      width: br.width,
      height: br.height,
      transform: `translateX(${br.left - cr.left}px)`,
      opacity: 1,
    });

    // Long translations can make the tab strip scroll; keep the selected tab in view.
    const scroller = segmentScrollRef.current;
    if (!scroller) return;
    const sr = scroller.getBoundingClientRect();
    if (br.left < sr.left) scroller.scrollLeft -= sr.left - br.left;
    else if (br.right > sr.right) scroller.scrollLeft += br.right - sr.right;
  }, [viewMode]);

  useEffect(() => {
    syncSelectedSegment();
  }, [syncSelectedSegment]);

  useEffect(() => {
    const observer = new ResizeObserver(() => syncSelectedSegment());
    if (segmentContainerRef.current) observer.observe(segmentContainerRef.current);
    if (segmentScrollRef.current) observer.observe(segmentScrollRef.current);
    return () => observer.disconnect();
  }, [syncSelectedSegment]);

  const prevProcessingStateRef = useRef(actionProcessingState);
  useEffect(() => {
    let cancelScheduledUpdate: (() => void) | undefined;

    if (prevProcessingStateRef.current === "processing" && actionProcessingState === "success") {
      cancelScheduledUpdate = scheduleUiUpdate(() => {
        setSelectedViewMode("enhanced");
        setSummaryRenameState({ noteId: note.id, renames: [] });
        setSummarySyncUndo(null);
      });
    }
    prevProcessingStateRef.current = actionProcessingState;

    return cancelScheduledUpdate;
  }, [actionProcessingState, note.id, scheduleUiUpdate]);

  useEffect(() => {
    if (note.id !== prevNoteIdRef.current) {
      prevNoteIdRef.current = note.id;
      return scheduleUiUpdate(() => {
        setChatMode("hidden");
        setChatDraft("");
        setDiarizedSegments(null);
        setSummaryRenameState({ noteId: note.id, renames: [] });
        setSummarySyncUndo(null);
        setSpeakerMappings({});
        setSelectedViewMode(defaultViewMode);
        if (titleRef.current && titleRef.current.textContent !== note.title) {
          titleRef.current.textContent = note.title || "";
        }
        editorRef.current?.commands.focus();
      });
    }
  }, [note.id, note.title, defaultViewMode, scheduleUiUpdate]);

  const refreshSpeakerMappings = useCallback(() => {
    window.electronAPI?.getSpeakerMappings?.(note.id).then((mappings) => {
      const map: Record<string, string> = {};
      for (const m of mappings || []) map[m.speaker_id] = m.display_name;
      setSpeakerMappings(map);
    });
  }, [note.id]);

  const selfPersistedTranscriptsRef = useRef<Set<string>>(new Set());
  const trackSelfPersistedTranscript = useCallback((serialized: string) => {
    const tracked = selfPersistedTranscriptsRef.current;
    tracked.add(serialized);
    if (tracked.size > 10) {
      const oldest = tracked.values().next().value;
      if (oldest !== undefined) tracked.delete(oldest);
    }
  }, []);
  const prevExternalTranscriptRef = useRef<{ noteId: number; transcript: string | null }>({
    noteId: note.id,
    transcript: note.transcript ?? null,
  });

  useEffect(() => {
    refreshSpeakerMappings();
    refreshSpeakerProfiles();
  }, [refreshSpeakerMappings, refreshSpeakerProfiles]);

  // Sync open editor state when note.transcript changes externally (e.g., speaker profile
  // rename/merge in Settings or cloud sync) without clobbering in-editor saves.
  useEffect(() => {
    const prev = prevExternalTranscriptRef.current;
    const currentTranscript = note.transcript ?? null;
    prevExternalTranscriptRef.current = { noteId: note.id, transcript: currentTranscript };
    if (prev.noteId !== note.id) {
      selfPersistedTranscriptsRef.current.clear();
      return;
    }
    if (isLiveTranscript) {
      return;
    }
    if (prev.transcript === currentTranscript) {
      if (currentTranscript !== null) {
        selfPersistedTranscriptsRef.current.delete(currentTranscript);
      }
      return;
    }
    if (currentTranscript !== null && selfPersistedTranscriptsRef.current.has(currentTranscript)) {
      selfPersistedTranscriptsRef.current.delete(currentTranscript);
      return;
    }
    setDiarizedSegments(null);
    refreshSpeakerMappings();
    refreshSpeakerProfiles();
  }, [isLiveTranscript, note.id, note.transcript, refreshSpeakerMappings, refreshSpeakerProfiles]);

  useEffect(() => {
    if (titleRef.current && titleRef.current.textContent !== note.title) {
      titleRef.current.textContent = note.title || "";
    }
  }, [note.title]);

  // Persistence happens in meetingRecordingStore's module-level listener
  // (#1495); this only mirrors a published result into the rendered note's UI.
  const completedDiarization = useMeetingRecordingStore((s) => s.completedDiarization);
  useEffect(() => {
    if (!completedDiarization || completedDiarization.noteId !== note.id) return;
    // Consume so a remount can't repaint this overlay over newer edits; the
    // transcript itself is already persisted.
    useMeetingRecordingStore.setState({ completedDiarization: null });

    const enriched = completedDiarization.segments;
    if (enriched.length === 0) return;
    const serialized = serializeTranscriptSegments(enriched);
    const storedNote = getNoteFromStore(note.id) ?? note;
    if (serialized !== (getNoteFromStore(note.id)?.transcript ?? note.transcript)) {
      trackSelfPersistedTranscript(serialized);
    }
    setDiarizedSegments(enriched);
    updateNoteInStore({ ...storedNote, transcript: serialized });
    // Diarization moves a live speaker's name to the voice it matched, whose id
    // can differ from the one the name was given to.
    refreshSpeakerMappings();
  }, [completedDiarization, note, refreshSpeakerMappings, trackSelfPersistedTranscript]);

  // If the user requested a summary while diarization was in flight, run it once
  // speaker labels finish finalizing so placeholder names aren't baked into the summary.
  useEffect(() => {
    if (
      !activePendingSummary ||
      isDiarizing ||
      completedDiarization?.noteId === note.id ||
      isRecording ||
      isProcessing ||
      isActionRunning ||
      !canEditNote
    ) {
      return;
    }
    clearPendingSummaryForNote(note.id);
    onRunNoteAction?.(activePendingSummary);
  }, [
    activePendingSummary,
    canEditNote,
    clearPendingSummaryForNote,
    completedDiarization?.noteId,
    isActionRunning,
    isDiarizing,
    isProcessing,
    isRecording,
    note.id,
    onRunNoteAction,
  ]);

  const requestNoteAction = useCallback(
    (action: ActionItem) => {
      const isSummaryAction = action.kind === "template" || action.output === "summary";
      if (isDiarizing && isSummaryAction) {
        queuePendingSummaryForNote(note.id, action);
        return;
      }
      onRunNoteAction?.(action);
    },
    [isDiarizing, note.id, onRunNoteAction, queuePendingSummaryForNote]
  );

  const youLabel = t("notes.speaker.you");
  const resolveSummaryTargetIdentity = useCallback(
    (nextLabel: string, email?: string | null) => {
      if (isYouSpeakerName(nextLabel, youLabel)) {
        return {
          label: meetingIdentity.selfName || nextLabel,
          email: email ?? meetingIdentity.selfEmail ?? null,
        };
      }
      return { label: nextLabel, email: email ?? null };
    },
    [meetingIdentity.selfEmail, meetingIdentity.selfName, youLabel]
  );

  const recordSummarySpeakerRename = useCallback(
    (
      previousLabel: string | undefined,
      nextLabel: string,
      email?: string | null,
      speakerKey?: string
    ) => {
      if (!canEditNote || !enhancement?.content || !previousLabel) return;
      const trimmedPrev = previousLabel.trim();
      const trimmedRawNext = nextLabel.trim();
      if (
        !trimmedPrev ||
        !trimmedRawNext ||
        trimmedPrev.toLowerCase() === trimmedRawNext.toLowerCase()
      ) {
        return;
      }
      const resolvedTarget = resolveSummaryTargetIdentity(trimmedRawNext, email);
      const trimmedNext = resolvedTarget.label.trim();
      if (!trimmedNext || trimmedPrev.toLowerCase() === trimmedNext.toLowerCase()) {
        return;
      }
      setSummaryRenameState((prev) => {
        const base = prev.noteId === note.id ? prev.renames : [];
        const alreadyReferenced =
          summaryMentionsSpeaker(enhancement.content, trimmedPrev) ||
          base.some((entry) => entry.to.toLowerCase() === trimmedPrev.toLowerCase());
        if (!alreadyReferenced)
          return prev.noteId === note.id ? prev : { noteId: note.id, renames: [] };
        return {
          noteId: note.id,
          renames: queueSpeakerRename(
            base,
            trimmedPrev,
            trimmedNext,
            resolvedTarget.email,
            speakerKey
          ),
        };
      });
    },
    [canEditNote, enhancement?.content, note.id, resolveSummaryTargetIdentity]
  );

  const recordSummarySpeakerMerge = useCallback(
    (
      sourceSpeakerKeys: string[],
      targetSpeakerKey: string,
      previousLabel: string | undefined,
      target: Pick<SpeakerMergeTarget, "displayName" | "isMapped" | "isSuggested">,
      email?: string | null
    ) => {
      if (!canEditNote || !enhancement?.content) return;
      const trimmedPrev = previousLabel?.trim() ?? "";
      // Never queue an unconfirmed suggestion name (or unmapped cluster) into Summary Sync.
      const canQueueTargetRename = target.isMapped && !target.isSuggested;
      const trimmedRawNext = canQueueTargetRename ? target.displayName.trim() : "";
      const resolvedTarget = trimmedRawNext
        ? resolveSummaryTargetIdentity(trimmedRawNext, email)
        : null;
      const trimmedNext = resolvedTarget?.label.trim() ?? "";

      setSummaryRenameState((prev) => {
        const base = prev.noteId === note.id ? prev.renames : [];
        const canRecordRename =
          Boolean(
            trimmedPrev && trimmedNext && trimmedPrev.toLowerCase() !== trimmedNext.toLowerCase()
          ) &&
          (summaryMentionsSpeaker(enhancement.content, trimmedPrev) ||
            base.some((entry) => entry.to.toLowerCase() === trimmedPrev.toLowerCase()));
        const nextRenames = mergeQueuedSpeakerRename(
          base,
          sourceSpeakerKeys,
          targetSpeakerKey,
          canRecordRename ? trimmedPrev : undefined,
          canQueueTargetRename ? trimmedNext : undefined,
          canRecordRename ? resolvedTarget?.email : undefined
        );
        if (nextRenames === base && prev.noteId === note.id) return prev;
        return { noteId: note.id, renames: nextRenames };
      });
    },
    [canEditNote, enhancement?.content, note.id, resolveSummaryTargetIdentity]
  );

  const activeSummaryRenames = useMemo(() => {
    if (!canEditNote) return [];
    const renames = summaryRenameState.noteId === note.id ? summaryRenameState.renames : [];
    if (!enhancement?.content || renames.length === 0) return [];
    return renames.filter((entry) => summaryMentionsSpeaker(enhancement.content, entry.from));
  }, [canEditNote, enhancement?.content, note.id, summaryRenameState]);

  const handleApplySummarySpeakerSync = useCallback(() => {
    if (!canEditNote || !enhancement || activeSummaryRenames.length === 0) return;
    const previousContent = enhancement.content;
    const { content, replacedCount } = replaceSpeakerNameInSummary(
      previousContent,
      activeSummaryRenames
    );
    if (replacedCount > 0) {
      setSummarySyncUndo({ noteId: note.id, previousContent });
      enhancement.onChange(note.id, content);
    }
    setSummaryRenameState({ noteId: note.id, renames: [] });
  }, [activeSummaryRenames, canEditNote, enhancement, note.id]);

  const handleUndoSummarySpeakerSync = useCallback(() => {
    if (!canEditNote || !enhancement || !summarySyncUndo || summarySyncUndo.noteId !== note.id) {
      return;
    }
    enhancement.onChange(note.id, summarySyncUndo.previousContent);
    setSummarySyncUndo(null);
  }, [canEditNote, enhancement, note.id, summarySyncUndo]);

  const resolveCurrentClusterLabel = useCallback(
    (speakerId: string, segments: TranscriptSegment[]) => {
      if (speakerMappings[speakerId]) return speakerMappings[speakerId];
      const match = segments.find((s) => s.speaker === speakerId);
      if (match?.speakerName) return match.speakerName;
      if (speakerId === "you") return recorderLabel;
      return t("notes.speaker.label", { n: getSpeakerNumber(speakerId) });
    },
    [recorderLabel, speakerMappings, t]
  );

  const persistDisplaySegments = useCallback(
    async (nextSegments: TranscriptSegment[], updateOverlay = true): Promise<boolean> => {
      const previousDiarized = diarizedSegments;
      if (updateOverlay) {
        setDiarizedSegments(nextSegments);
      }
      const serialized = serializeTranscriptSegments(nextSegments);
      trackSelfPersistedTranscript(serialized);
      try {
        const result = await window.electronAPI?.updateNote(note.id, {
          transcript: serialized,
        });
        if (result?.success === false) {
          selfPersistedTranscriptsRef.current.delete(serialized);
          if (updateOverlay && prevNoteIdRef.current === note.id) {
            setDiarizedSegments((current) =>
              current === nextSegments ? previousDiarized : current
            );
          }
          return false;
        }
        const storedNote = getNoteFromStore(note.id) ?? note;
        updateNoteInStore(result?.note ?? { ...storedNote, transcript: serialized });
        return true;
      } catch {
        selfPersistedTranscriptsRef.current.delete(serialized);
        if (updateOverlay && prevNoteIdRef.current === note.id) {
          setDiarizedSegments((current) => (current === nextSegments ? previousDiarized : current));
        }
        return false;
      }
    },
    [diarizedSegments, note, trackSelfPersistedTranscript]
  );

  const handleMapSpeaker = useCallback(
    async (
      speakerId: string,
      displayName: string,
      email?: string | null,
      profileId?: number | null,
      recorderName?: string,
      profileName = displayName
    ): Promise<void> => {
      markNoteEdited(note.id);
      const segments = isLiveTranscript
        ? useMeetingRecordingStore.getState().segments
        : displaySegments;
      const previousLabel = resolveCurrentClusterLabel(speakerId, segments);
      const hasOtherRecorders = segments.some((segment) => segment.recorderName);
      const scopeSelfSpeaker = speakerId === "you" && hasOtherRecorders;
      displayName = resolveSpeakerAssignmentName(
        displayName,
        user,
        recordedByUser && !hasOtherRecorders,
        t
      );
      if (isLiveTranscript) {
        // Apply the lock before awaiting setSpeakerMapping so an in-flight stop
        // persists it instead of racing past the speaker-mapping IPC.
        onLiveSpeakerLock?.(speakerId, displayName, recorderName);
      }
      const currentClusterMapped = speakerMappings[speakerId];
      // The reserved self ID is shared by recording sessions. Its corrections
      // live on those sessions' rows, never in a mapping that renames all of them.
      if (!scopeSelfSpeaker) {
        setSpeakerMappings((prev) => ({ ...prev, [speakerId]: displayName }));
        await window.electronAPI?.setSpeakerMapping?.(
          note.id,
          speakerId,
          profileName,
          email,
          profileId
        );
      }

      recordSummarySpeakerRename(previousLabel, displayName, email, speakerId);

      if (isLiveTranscript) {
        refreshSpeakerProfiles();
        return;
      }

      const clusterRows = displaySegments.filter(
        (s) => s.speaker === speakerId && (!scopeSelfSpeaker || s.recorderName === recorderName)
      );
      const distinctLockedNames = new Set(
        clusterRows
          .filter((s) => isTranscriptSpeakerLocked(s) && s.speakerName)
          .map((s) => s.speakerName!)
      );
      const hasUnlockedOrMixedSibling = clusterRows.some(
        (s) => !isTranscriptSpeakerLocked(s) || !s.speakerName || distinctLockedNames.size > 1
      );
      const detachedOverridesByName = new Map<string, string>();
      const resolveDetachedOverrideId = (lockedName: string) => {
        const existing = detachedOverridesByName.get(lockedName);
        if (existing) return existing;
        const suffix =
          typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
            ? crypto.randomUUID().slice(0, 8)
            : `${Date.now()}`;
        const minted = `override_${suffix}`;
        detachedOverridesByName.set(lockedName, minted);
        return minted;
      };

      const currentSegments = displaySegments.map((s) => {
        if (s.speaker !== speakerId || (scopeSelfSpeaker && s.recorderName !== recorderName)) {
          return s;
        }
        const preserveLockedTurn =
          isTranscriptSpeakerLocked(s) &&
          Boolean(s.speakerName) &&
          s.speakerName !== displayName &&
          ((currentClusterMapped
            ? s.speakerName !== currentClusterMapped
            : hasUnlockedOrMixedSibling) ||
            Boolean(s.speaker?.startsWith("override_") && speakerId !== s.speaker));

        if (preserveLockedTurn && s.speakerName) {
          return lockTranscriptSpeaker(s, {
            speaker: s.speaker?.startsWith("override_")
              ? s.speaker
              : resolveDetachedOverrideId(s.speakerName),
            speakerName: s.speakerName,
            speakerIsPlaceholder: false,
            suggestedName: undefined,
            suggestedProfileId: undefined,
          });
        }

        return lockTranscriptSpeaker(s, {
          speakerName: displayName,
          speaker: speakerId,
          speakerIsPlaceholder: false,
          suggestedName: undefined,
          suggestedProfileId: undefined,
        });
      });
      await persistDisplaySegments(currentSegments);

      refreshSpeakerProfiles();
    },
    [
      displaySegments,
      user,
      recordedByUser,
      t,
      isLiveTranscript,
      note.id,
      onLiveSpeakerLock,
      persistDisplaySegments,
      recordSummarySpeakerRename,
      refreshSpeakerProfiles,
      resolveCurrentClusterLabel,
      speakerMappings,
    ]
  );

  const handleConfirmSuggestion = useCallback(
    async (speakerId: string, suggestedName: string, profileId: number, recorderName?: string) => {
      const displayName = isYouSpeakerName(suggestedName, t("notes.speaker.you"))
        ? recorderName || recorderLabel
        : suggestedName;
      await handleMapSpeaker(speakerId, displayName, null, profileId, recorderName, suggestedName);
    },
    [handleMapSpeaker, recorderLabel, t]
  );

  const handleAttachSpeakerEmail = useCallback(
    async (profileId: number, email: string | null) => {
      const result = await window.electronAPI?.attachSpeakerEmail?.(profileId, email);
      if (result?.success) {
        refreshSpeakerProfiles();
      }
    },
    [refreshSpeakerProfiles]
  );

  const handleDismissSuggestion = useCallback(
    async (speakerId: string): Promise<void> => {
      if (isLiveTranscript) return;
      markNoteEdited(note.id);
      const currentSegments = displaySegments.map((s) =>
        s.speaker === speakerId
          ? applyTranscriptSpeakerPatch(s, {
              suggestedName: undefined,
              suggestedProfileId: undefined,
            })
          : s
      );
      await persistDisplaySegments(currentSegments);
    },
    [note.id, displaySegments, isLiveTranscript, persistDisplaySegments]
  );

  const [selectedSegmentIds, setSelectedSegmentIds] = useState<Set<string>>(new Set());
  const [selectionNoteId, setSelectionNoteId] = useState(note.id);
  if (selectionNoteId !== note.id) {
    setSelectionNoteId(note.id);
    setSelectedSegmentIds(new Set());
  } else if (isLiveTranscript && selectedSegmentIds.size > 0) {
    setSelectedSegmentIds(new Set());
  }

  const handleToggleSelect = useCallback((segmentId: string) => {
    setSelectedSegmentIds((prev) => {
      const next = new Set(prev);
      if (next.has(segmentId)) next.delete(segmentId);
      else next.add(segmentId);
      return next;
    });
  }, []);

  const handleClearSelection = useCallback(() => {
    setSelectedSegmentIds(new Set());
  }, []);

  useEffect(() => {
    if (selectedSegmentIds.size === 0) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") handleClearSelection();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedSegmentIds.size, handleClearSelection]);

  const assignSegmentsSpeaker = useCallback(
    async (
      targetSegmentIds: Set<string>,
      rawDisplayName: string,
      email?: string | null,
      profileId?: number,
      options?: { recordSummaryRename?: boolean }
    ) => {
      const shouldRecordSummaryRename = options?.recordSummaryRename !== false;
      if (!targetSegmentIds.size) return;
      if (isLiveTranscript) {
        if (targetSegmentIds.size !== 1) return;
        markNoteEdited(note.id);
        const [segmentId] = targetSegmentIds;
        const liveSegments = useMeetingRecordingStore.getState().segments;
        const targetSeg = liveSegments.find((s) => s.id === segmentId);
        if (!targetSeg) return;
        const hasOtherLiveRecorders = liveSegments.some((segment) => segment.recorderName);
        const isYou = isYouSpeakerName(rawDisplayName, t("notes.speaker.you"));
        const resolvedDisplayName = resolveSpeakerAssignmentName(
          rawDisplayName,
          user,
          recordedByUser && !hasOtherLiveRecorders,
          t
        );
        const recorderName = isYou
          ? targetSeg.recorderName || user?.name?.trim() || recorderLabel
          : undefined;
        const previousSpeakerId = targetSeg.speaker;
        const previousLabel = previousSpeakerId
          ? resolveCurrentClusterLabel(previousSpeakerId, liveSegments)
          : null;
        const soleTurnInCluster =
          Boolean(previousSpeakerId && previousSpeakerId !== "you") &&
          liveSegments.every((s) => s.id === segmentId || s.speaker !== previousSpeakerId);

        const locked = onLiveSegmentLock?.(segmentId, resolvedDisplayName, {
          recorderName,
          isYou,
        });
        await window.electronAPI?.lockLiveMeetingSegment?.(
          note.id,
          segmentId,
          resolvedDisplayName,
          profileId ?? null,
          email ?? null,
          {
            speakerId: locked?.speakerId,
            startTime: locked?.startTime ?? targetSeg.timestamp,
            endTime: locked?.endTime ?? targetSeg.endTimestamp,
            text: targetSeg.text,
            source: targetSeg.source,
            isYou,
          }
        );
        if (shouldRecordSummaryRename && soleTurnInCluster && previousSpeakerId) {
          recordSummarySpeakerRename(previousLabel, resolvedDisplayName, email, previousSpeakerId);
        }
        refreshSpeakerProfiles();
        return;
      }
      markNoteEdited(note.id);
      const hasOtherRecorders = displaySegments.some((segment) => segment.recorderName);
      const displayName = resolveSpeakerAssignmentName(
        rawDisplayName,
        user,
        recordedByUser && !hasOtherRecorders,
        t
      );

      // If every turn of an affected speaker cluster is being reassigned, update
      // its speaker_mappings entry as well so cluster-level identity stays consistent.
      const affectedSpeakers = new Set<string>();
      for (const segment of displaySegments) {
        if (targetSegmentIds.has(segment.id) && segment.speaker) {
          affectedSpeakers.add(segment.speaker);
        }
      }
      const fullySelectedClusters: string[] = [];
      for (const speakerId of affectedSpeakers) {
        if (speakerId === "you" && hasOtherRecorders) continue;
        const clusterSegments = displaySegments.filter((s) => s.speaker === speakerId);
        if (
          clusterSegments.length > 0 &&
          clusterSegments.every((s) => targetSegmentIds.has(s.id))
        ) {
          fullySelectedClusters.push(speakerId);
        }
      }

      for (const speakerId of fullySelectedClusters) {
        const previousLabel = resolveCurrentClusterLabel(speakerId, displaySegments);
        setSpeakerMappings((prev) => ({ ...prev, [speakerId]: displayName }));
        await window.electronAPI?.setSpeakerMapping?.(
          note.id,
          speakerId,
          rawDisplayName,
          email,
          profileId
        );
        if (shouldRecordSummaryRename) {
          recordSummarySpeakerRename(previousLabel, displayName, email, speakerId);
        }
      }

      const fullySelectedSet = new Set(fullySelectedClusters);
      const isAssigningSelf = isYouSpeakerName(displayName, t("notes.speaker.you"));
      const existingMatchingClusterId = isAssigningSelf
        ? "you"
        : (Object.entries(speakerMappings).find(
            ([id, mappedName]) =>
              id !== "you" && mappedName.trim().toLowerCase() === displayName.trim().toLowerCase()
          )?.[0] ??
          displaySegments.find(
            (s) =>
              s.speaker &&
              s.speaker !== "you" &&
              s.speakerName?.trim().toLowerCase() === displayName.trim().toLowerCase()
          )?.speaker);
      let mintedOverrideId: string | null = null;
      const resolveOverrideSpeakerId = () => {
        if (existingMatchingClusterId) return existingMatchingClusterId;
        if (!mintedOverrideId) {
          const suffix =
            typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
              ? crypto.randomUUID().slice(0, 8)
              : `${Date.now()}`;
          mintedOverrideId = `override_${suffix}`;
        }
        return mintedOverrideId;
      };

      const nextSegments = displaySegments.map((segment) => {
        if (!targetSegmentIds.has(segment.id)) return segment;
        const keepClusterId = segment.speaker && fullySelectedSet.has(segment.speaker);
        const nextSpeakerId = keepClusterId ? segment.speaker : resolveOverrideSpeakerId();
        return lockTranscriptSpeaker(segment, {
          speaker: nextSpeakerId,
          speakerName: displayName,
          speakerIsPlaceholder: false,
          suggestedName: undefined,
          suggestedProfileId: undefined,
        });
      });
      await persistDisplaySegments(nextSegments);
      if (fullySelectedClusters.length > 0) {
        refreshSpeakerProfiles();
      }
    },
    [
      displaySegments,
      isLiveTranscript,
      note.id,
      onLiveSegmentLock,
      persistDisplaySegments,
      recordSummarySpeakerRename,
      recordedByUser,
      recorderLabel,
      refreshSpeakerProfiles,
      resolveCurrentClusterLabel,
      speakerMappings,
      t,
      user,
    ]
  );

  const handleRenameRosterEntry = useCallback(
    async (
      entry: MeetingSpeakerRosterEntry,
      displayName: string,
      email?: string | null,
      profileId?: number
    ) => {
      if (isLiveTranscript) {
        const ids = entry.speakerIds.filter((id) => Boolean(id) && !isSyntheticSpeakerId(id));
        for (const id of ids) {
          await handleMapSpeaker(id, displayName, email, profileId, entry.recorderName);
        }
        return;
      }
      if (entry.segmentIds.length === 0) return;
      const targetIds = new Set(entry.segmentIds);
      const hasOtherRecorders = displaySegments.some((segment) => segment.recorderName);
      const resolvedDisplayName = resolveSpeakerAssignmentName(
        displayName,
        user,
        recordedByUser && !hasOtherRecorders,
        t
      );
      await assignSegmentsSpeaker(targetIds, displayName, email, profileId, {
        recordSummaryRename: false,
      });
      const sourceSpeakerKeys = [
        ...entry.speakerIds.filter((id) => Boolean(id) && !isSyntheticSpeakerId(id)),
        ...(!isSyntheticSpeakerId(entry.speakerId) ? [entry.speakerId] : []),
        entry.key,
      ];
      const canonicalSpeakerKey =
        entry.speakerIds.find((id) => !isSyntheticSpeakerId(id)) ??
        (!isSyntheticSpeakerId(entry.speakerId) ? entry.speakerId : entry.key);
      recordSummarySpeakerMerge(
        sourceSpeakerKeys,
        canonicalSpeakerKey,
        entry.summaryLabel,
        { displayName: resolvedDisplayName, isMapped: true, isSuggested: false },
        email
      );
    },
    [
      assignSegmentsSpeaker,
      displaySegments,
      handleMapSpeaker,
      isLiveTranscript,
      recordSummarySpeakerMerge,
      recordedByUser,
      t,
      user,
    ]
  );

  const handleMergeRosterEntry = useCallback(
    async (entry: MeetingSpeakerRosterEntry, target: SpeakerMergeTarget) => {
      if (isLiveTranscript || entry.segmentIds.length === 0) return;
      markNoteEdited(note.id);
      const targetIds = new Set(entry.segmentIds);
      const hasOtherRecorders = displaySegments.some((segment) => segment.recorderName);
      const scopeTargetSelf = target.speakerId === "you" && hasOtherRecorders;

      const fullySelectedSourceIds = entry.speakerIds.filter((id) => {
        if (!id || id === target.speakerId) return false;
        const clusterSegments = displaySegments.filter((s) => s.speaker === id);
        return clusterSegments.length > 0 && clusterSegments.every((s) => targetIds.has(s.id));
      });

      const nextSegments = assignSegmentsToSpeakerTarget(displaySegments, targetIds, target);

      const targetProfile =
        target.isMapped && !scopeTargetSelf
          ? speakerProfiles.find(
              (p) => p.display_name.toLowerCase() === target.displayName.toLowerCase()
            )
          : undefined;

      if (fullySelectedSourceIds.length > 0) {
        setSpeakerMappings((prev) => {
          const next = { ...prev };
          for (const sourceId of fullySelectedSourceIds) {
            delete next[sourceId];
          }
          if (target.isMapped && !scopeTargetSelf) {
            next[target.speakerId] = target.displayName;
          }
          return next;
        });
      }

      const persisted = await persistDisplaySegments(nextSegments);
      if (!persisted) {
        refreshSpeakerMappings();
        return;
      }
      for (const sourceId of fullySelectedSourceIds) {
        await window.electronAPI?.mergeNoteSpeakers?.(
          note.id,
          sourceId,
          target.speakerId,
          target.isMapped && !scopeTargetSelf ? target.displayName : null,
          targetProfile?.id ?? null
        );
      }
      const sourceSpeakerKeys = [
        ...entry.speakerIds.filter((id) => Boolean(id) && !isSyntheticSpeakerId(id)),
        ...(!isSyntheticSpeakerId(entry.speakerId) ? [entry.speakerId] : []),
        entry.key,
      ];
      recordSummarySpeakerMerge(
        sourceSpeakerKeys,
        target.speakerId,
        entry.summaryLabel,
        target,
        targetProfile?.email
      );
      if (fullySelectedSourceIds.length > 0) {
        refreshSpeakerMappings();
        refreshSpeakerProfiles();
      }
    },
    [
      displaySegments,
      isLiveTranscript,
      note.id,
      persistDisplaySegments,
      recordSummarySpeakerMerge,
      refreshSpeakerMappings,
      refreshSpeakerProfiles,
      speakerProfiles,
    ]
  );

  const assignSegmentsCluster = useCallback(
    async (targetSegmentIds: Set<string>, target: SpeakerMergeTarget) => {
      if (!targetSegmentIds.size || isLiveTranscript || !target.speakerId) return;
      markNoteEdited(note.id);
      const hasOtherRecorders = displaySegments.some((segment) => segment.recorderName);
      const scopeTargetSelf = target.speakerId === "you" && hasOtherRecorders;

      const affectedSourceIds = new Set<string>();
      for (const segment of displaySegments) {
        if (
          targetSegmentIds.has(segment.id) &&
          segment.speaker &&
          segment.speaker !== target.speakerId &&
          !isSyntheticSpeakerId(segment.speaker)
        ) {
          affectedSourceIds.add(segment.speaker);
        }
      }
      const fullySelectedSourceIds = Array.from(affectedSourceIds).filter((sourceId) => {
        if (sourceId === "you" && hasOtherRecorders) return false;
        const clusterSegments = displaySegments.filter((s) => s.speaker === sourceId);
        return (
          clusterSegments.length > 0 && clusterSegments.every((s) => targetSegmentIds.has(s.id))
        );
      });

      const nextSegments = assignSegmentsToSpeakerTarget(displaySegments, targetSegmentIds, target);
      if (fullySelectedSourceIds.length > 0) {
        setSpeakerMappings((prev) => {
          const next = { ...prev };
          for (const sourceId of fullySelectedSourceIds) {
            delete next[sourceId];
          }
          if (target.isMapped && !scopeTargetSelf) {
            next[target.speakerId] = target.displayName;
          }
          return next;
        });
      }

      const persisted = await persistDisplaySegments(nextSegments);
      if (!persisted) {
        if (fullySelectedSourceIds.length > 0) refreshSpeakerMappings();
        return;
      }
      for (const sourceId of fullySelectedSourceIds) {
        await window.electronAPI?.mergeNoteSpeakers?.(
          note.id,
          sourceId,
          target.speakerId,
          target.isMapped && !scopeTargetSelf ? target.displayName : null,
          null
        );
      }
      if (fullySelectedSourceIds.length > 0) {
        refreshSpeakerMappings();
        refreshSpeakerProfiles();
      }
    },
    [
      displaySegments,
      isLiveTranscript,
      note.id,
      persistDisplaySegments,
      refreshSpeakerMappings,
      refreshSpeakerProfiles,
    ]
  );

  const handleAssignSegment = useCallback(
    async (segmentId: string, displayName: string, email?: string | null, profileId?: number) => {
      await assignSegmentsSpeaker(new Set([segmentId]), displayName, email, profileId);
    },
    [assignSegmentsSpeaker]
  );

  const handleAssignSegmentCluster = useCallback(
    async (segmentId: string, target: SpeakerMergeTarget) => {
      await assignSegmentsCluster(new Set([segmentId]), target);
    },
    [assignSegmentsCluster]
  );

  const handleBulkAssignName = useCallback(
    async (displayName: string, email?: string | null, profileId?: number) => {
      if (!selectedSegmentIds.size) return;
      await assignSegmentsSpeaker(selectedSegmentIds, displayName, email, profileId);
      handleClearSelection();
    },
    [assignSegmentsSpeaker, handleClearSelection, selectedSegmentIds]
  );

  const handleBulkAssignCluster = useCallback(
    async (target: SpeakerMergeTarget) => {
      if (!selectedSegmentIds.size) return;
      await assignSegmentsCluster(selectedSegmentIds, target);
      handleClearSelection();
    },
    [assignSegmentsCluster, handleClearSelection, selectedSegmentIds]
  );

  const handleMergeSpeakers = useCallback(
    async (sourceSpeakerId: string, target: SpeakerMergeTarget) => {
      if (isLiveTranscript || !sourceSpeakerId || sourceSpeakerId === target.speakerId) return;
      markNoteEdited(note.id);
      const previousLabel = resolveCurrentClusterLabel(sourceSpeakerId, displaySegments);
      const hasOtherRecorders = displaySegments.some((segment) => segment.recorderName);
      const scopeTargetSelf = target.speakerId === "you" && hasOtherRecorders;
      const nextSegments = mergeSpeakerSegments(displaySegments, sourceSpeakerId, target);

      const targetProfile =
        target.isMapped && !scopeTargetSelf
          ? speakerProfiles.find(
              (p) => p.display_name.toLowerCase() === target.displayName.toLowerCase()
            )
          : undefined;

      setSpeakerMappings((prev) => {
        const next = { ...prev };
        delete next[sourceSpeakerId];
        if (target.isMapped && !scopeTargetSelf) {
          next[target.speakerId] = target.displayName;
        }
        return next;
      });

      const persisted = await persistDisplaySegments(nextSegments);
      if (!persisted) {
        refreshSpeakerMappings();
        return;
      }
      await window.electronAPI?.mergeNoteSpeakers?.(
        note.id,
        sourceSpeakerId,
        target.speakerId,
        target.isMapped && !scopeTargetSelf ? target.displayName : null,
        targetProfile?.id ?? null
      );
      recordSummarySpeakerMerge(
        [sourceSpeakerId],
        target.speakerId,
        previousLabel,
        target,
        targetProfile?.email
      );
      refreshSpeakerMappings();
      refreshSpeakerProfiles();
    },
    [
      displaySegments,
      isLiveTranscript,
      note.id,
      persistDisplaySegments,
      recordSummarySpeakerMerge,
      refreshSpeakerMappings,
      refreshSpeakerProfiles,
      resolveCurrentClusterLabel,
      speakerProfiles,
    ]
  );

  const handleSplitSegment = useCallback(
    async (
      segmentId: string,
      splitIndex: number,
      secondSpeaker: {
        speakerId?: string;
        speakerName: string;
        source?: "mic" | "system";
        isMapped?: boolean;
        suggestedName?: string;
        suggestedProfileId?: number;
        recorderName?: string;
      }
    ) => {
      if (isLiveTranscript) return;
      markNoteEdited(note.id);
      const hasOtherRecorders = displaySegments.some((segment) => segment.recorderName);
      let resolvedSecondSpeaker = secondSpeaker;
      if (!secondSpeaker.speakerId) {
        const resolvedName = resolveSpeakerAssignmentName(
          secondSpeaker.speakerName,
          user,
          recordedByUser && !hasOtherRecorders,
          t
        );
        const isAssigningSelf = isYouSpeakerName(resolvedName, t("notes.speaker.you"));
        const existingMatchingClusterId = isAssigningSelf
          ? "you"
          : (Object.entries(speakerMappings).find(
              ([id, mappedName]) =>
                id !== "you" &&
                mappedName.trim().toLowerCase() === resolvedName.trim().toLowerCase()
            )?.[0] ??
            displaySegments.find(
              (s) =>
                s.speaker &&
                s.speaker !== "you" &&
                s.speakerName?.trim().toLowerCase() === resolvedName.trim().toLowerCase()
            )?.speaker);
        resolvedSecondSpeaker = {
          ...secondSpeaker,
          speakerId: existingMatchingClusterId,
          speakerName: resolvedName,
          source: isAssigningSelf ? "mic" : secondSpeaker.source,
          recorderName: undefined,
        };
      }
      const nextSegments = splitTranscriptSegment(
        displaySegments,
        segmentId,
        splitIndex,
        resolvedSecondSpeaker
      );
      if (nextSegments === displaySegments) return;
      await persistDisplaySegments(nextSegments);
    },
    [
      displaySegments,
      isLiveTranscript,
      note.id,
      persistDisplaySegments,
      recordedByUser,
      speakerMappings,
      t,
      user,
    ]
  );

  const handleTitleInput = useCallback(() => {
    if (titleRef.current) {
      const text = titleRef.current.textContent || "";
      onTitleChange(note.id, text);
    }
  }, [note.id, onTitleChange]);

  const handleTitleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      editorRef.current?.commands.focus();
    }
  }, []);

  const handleTitlePaste = useCallback((e: React.ClipboardEvent) => {
    e.preventDefault();
    const text = e.clipboardData.getData("text/plain").replace(/\n/g, " ");
    document.execCommand("insertText", false, text);
  }, []);

  const contentScrollRef = useRef<HTMLDivElement>(null);

  const getActiveScroller = useCallback((root: HTMLDivElement): HTMLElement | null => {
    const candidates = [root, ...Array.from(root.querySelectorAll<HTMLElement>("*"))].filter(
      (el) => el.scrollHeight - el.clientHeight > 2
    );
    if (!candidates.length) return null;
    return candidates.reduce((a, b) =>
      b.scrollHeight - b.clientHeight > a.scrollHeight - a.clientHeight ? b : a
    );
  }, []);

  const floatingChatPanelRef = useCallback(
    (panel: HTMLDivElement, container: HTMLElement): (() => void) | undefined => {
      const contentRoot = contentScrollRef.current;
      if (!contentRoot) return undefined;

      return observeFloatingChatLayout({
        panel,
        container,
        contentRoot,
        getActiveScroller: (): HTMLElement | null => getActiveScroller(contentRoot),
      });
    },
    [getActiveScroller]
  );

  const handleContentChange = useCallback(
    (newValue: string) => {
      onContentChange(note.id, newValue);
    },
    [note.id, onContentChange]
  );

  const handleEnhancedChange = useCallback(
    (value: string) => {
      setSummarySyncUndo(null);
      enhancement?.onChange(note.id, value);
    },
    [enhancement, note.id]
  );

  // Whatever the ask bar sends starts a new conversation, which carries on in the docked chat.
  const handleAskSubmit = useCallback(
    (text: string) => {
      setChatMode("sidebar");
      // The chat is still replying: keep the question as the draft instead of dropping it.
      if (embeddedChat.agentState !== "idle") {
        setChatDraft(text);
        return;
      }
      embeddedChat.sendInNewChat(text);
    },
    [embeddedChat]
  );

  // The chat shows the action's name while the model gets its prompt. Run from the docked
  // chat, it continues the open conversation; from the ask bar, it starts a new one.
  const handleChatAction = useCallback(
    (action: ActionItem) => {
      if (embeddedChat.agentState !== "idle") return;
      const cta = getActionCta(action, t);
      const options = {
        requestText: compileChatActionPrompt(action, { fromSummary: !!enhancement }),
        // Its result belongs in the chat: the editor promises the note stays as it is.
        keepNotesUnchanged: true,
      };
      if (chatMode === "sidebar") {
        void embeddedChat.sendMessage(cta, options);
        return;
      }
      setChatMode("sidebar");
      embeddedChat.sendInNewChat(cta, options);
    },
    [chatMode, embeddedChat, enhancement, t]
  );

  const runAction = useCallback(
    (action: ActionItem) => {
      if (action.output === "chat") {
        handleChatAction(action);
        return;
      }
      // Uncover the summary the action rewrites; a docked chat already sits beside it.
      if (chatMode === "floating") closeChat();
      requestNoteAction(action);
    },
    [chatMode, closeChat, handleChatAction, requestNoteAction]
  );
  const offersActions =
    !isLiveTranscript &&
    canEditNote &&
    !(viewMode === "transcript" && !hasMeetingTranscript && !hasChatSegments);
  // A summary action waits for a run already writing the summary; a chat action
  // for the reply the chat is still writing.
  const canRunAction = (action: ActionItem) =>
    hasNoteMaterial &&
    (action.kind === "template" || action.output === "summary"
      ? !isActionRunning && !isWaitingForSummaryDiarization
      : embeddedChat.agentState === "idle");
  const actionCommands: SlashCommand[] | undefined = offersActions
    ? noteActions.map((action) => ({
        id: action.client_id,
        label: getActionName(action, t),
        icon: getActionIcon(action),
        hint: t(
          action.output === "summary" ? "notes.actions.output.summary" : "notes.actions.output.chat"
        ),
        description: getActionDescription(action, t),
        disabled: !canRunAction(action),
        run: () => runAction(action),
      }))
    : undefined;
  const chipProps = {
    actions: noteActions,
    canRun: canRunAction,
    onRunAction: runAction,
    onManageActions: () => onManageActions?.("action"),
  };

  const handleChatInputFocus = useCallback(() => {
    if (chatMode === "hidden") {
      setChatMode("floating");
    }
  }, [chatMode]);

  // Apply the newer cloud copy over the local edits, keeping the note's
  // current local placement.
  const handleConflictRefresh = useCallback(async () => {
    if (!conflict) return;
    // Cancel any queued autosave FIRST: a pending debounced save holds the
    // pre-refresh buffer and would both block the editor resync and clobber
    // the cloud copy in SQLite a second later.
    onCancelPendingSaves?.(note.id);
    const fresh = await window.electronAPI.upsertNoteFromCloud?.(
      conflict as unknown as Record<string, unknown>,
      note.folder_id,
      note.space_id
    );
    clearNoteConflict(note.client_note_id);
    // With no save pending, the owner's external-update resync applies the
    // fresh copy to the visible editor buffer.
    if (fresh) {
      // The row may have adopted the cloud copy's key; nothing may wait under it.
      clearNoteConflict(fresh.client_note_id);
      updateNoteInStore(fresh);
    }
  }, [conflict, note.client_note_id, note.folder_id, note.id, note.space_id, onCancelPendingSaves]);

  // Keep the local edits, overwriting the cloud revision the user just saw.
  // Advancing the base first is what lets the next push succeed instead of
  // 409ing against the same conflict and re-raising the banner. A field this
  // device never edited takes the cloud copy's value, a clear included, rather
  // than resurrecting the old text.
  const handleConflictKeep = useCallback(async () => {
    try {
      if (conflict) {
        // Unsaved edits are part of what the user keeps. Saving them first also
        // means no debounced save lands after Keep, writing the draft back over
        // a clear Keep took; with none pending, the store copy resyncs the editor.
        await onFlushPendingSaves?.(note.id);
        const result = await window.electronAPI.setNoteCloudBase?.(
          note.id,
          conflict.updated_at,
          conflict.revision,
          { keepLocal: true, cloudNote: conflict }
        );
        if (result?.note) updateNoteInStore(result.note);
      }
      clearNoteConflict(note.client_note_id);
    } catch (err) {
      // The banner stays, so Keep can be retried.
      console.error("Failed to keep local note edits:", err);
    }
  }, [conflict, note.id, note.client_note_id, onFlushPendingSaves]);

  const noteDate = formatNoteDate(note.created_at, locale);
  const shortDate = formatShortDate(note.created_at, locale);

  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const [transcriptCopyFormat, setTranscriptCopyFormat] =
    useState<TranscriptCopyFormat>(readTranscriptCopyFormat);
  const copiedTimeoutRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copiedTimeoutRef.current) window.clearTimeout(copiedTimeoutRef.current);
    },
    []
  );
  // The live transcript isn't saved until recording stops, so the stored copy would be stale.
  const canCopy =
    viewMode === "transcript"
      ? hasMeetingTranscript && !isRecording
      : viewMode === "enhanced"
        ? !!enhancement?.content.trim()
        : !!note.content.trim();

  const handleCopy = useCallback(
    async (format: TranscriptCopyFormat = transcriptCopyFormat) => {
      try {
        let text: string;
        if (viewMode === "transcript") {
          const result = await window.electronAPI.formatTranscript(note.id, format, {
            recorderLabel: exportRecorderLabel,
          });
          if (!result.success || result.content == null) throw new Error(result.error);
          text = result.content;
        } else {
          text = viewMode === "enhanced" ? (enhancement?.content ?? "") : note.content;
        }
        await navigator.clipboard.writeText(text);
        setCopied(true);
        if (copiedTimeoutRef.current) window.clearTimeout(copiedTimeoutRef.current);
        copiedTimeoutRef.current = window.setTimeout(() => setCopied(false), 1500);
      } catch (err) {
        console.error("Note copy failed:", err);
        toast({ title: t("notes.editor.copyFailed"), variant: "destructive" });
      }
    },
    [
      transcriptCopyFormat,
      viewMode,
      note.id,
      note.content,
      enhancement?.content,
      exportRecorderLabel,
      toast,
      t,
    ]
  );

  const copyTranscriptAs = useCallback(
    (format: TranscriptCopyFormat) => {
      setTranscriptCopyFormat(format);
      try {
        localStorage.setItem(TRANSCRIPT_COPY_FORMAT_KEY, format);
      } catch {}
      void handleCopy(format);
    },
    [handleCopy]
  );

  const copyLabel = copied
    ? t("notes.editor.copied")
    : viewMode === "transcript"
      ? t(TRANSCRIPT_COPY_TOOLTIP_KEYS[transcriptCopyFormat])
      : t(COPY_LABEL_KEYS[viewMode as keyof typeof COPY_LABEL_KEYS]);

  const openShare = useCallback((intent: "open" | "copy-link") => {
    setShareIntent(intent);
    setShareDialogOpen(true);
  }, []);

  const exportOptions = useMemo<NoteExportOption[]>(() => {
    if (viewMode === "transcript" && onExportTranscript) {
      return (["txt", "srt", "md", "json"] as const).map((format) => ({
        id: format,
        label: t(TRANSCRIPT_EXPORT_LABEL_KEYS[format]),
        onSelect: () => onExportTranscript(format, exportRecorderLabel),
      }));
    }
    if (!onExportNote) return [];
    return (["md", "txt"] as const).map((format) => ({
      id: format,
      label: t(NOTE_EXPORT_LABEL_KEYS[format]),
      onSelect: () => onExportNote(format),
    }));
  }, [viewMode, onExportTranscript, onExportNote, exportRecorderLabel, t]);

  return (
    <div className="flex h-full min-h-0">
      <div className="@container/note-editor flex-1 min-w-0 flex flex-col">
        <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-5 pt-5 pb-0")}>
          <div
            dir="auto"
            ref={titleRef}
            contentEditable={canEditNote}
            suppressContentEditableWarning
            onInput={handleTitleInput}
            onKeyDown={handleTitleKeyDown}
            onPaste={handleTitlePaste}
            data-placeholder={t("notes.editor.untitled")}
            className="text-3xl font-medium leading-tight text-primary bg-transparent outline-none tracking-[-0.01em] [overflow-wrap:anywhere] @max-[400px]/note-editor:text-[26px] empty:before:content-[attr(data-placeholder)] empty:before:text-primary/45 empty:before:pointer-events-none"
            role="textbox"
            aria-label={t("notes.editor.noteTitle")}
          />
          <div className="mt-3 flex flex-wrap items-center gap-2 [&>*]:max-w-full">
            <NoteParticipants
              noteId={note.id}
              participants={parsedParticipants}
              dateLabel={shortDate || undefined}
              dateTitle={noteDate}
              noteCreatedAt={note.created_at}
              linkedEventId={note.calendar_event_id || null}
              linkedEvent={linkedEvent}
              canEdit={canEditNote}
              ownedByUser={ownedByUser}
            />
            {isTeamNote && space && (
              <>
                <button
                  type="button"
                  onClick={() => navigateToContainer(space.id, null)}
                  className={NOTE_META_CHIP_CLASS}
                >
                  {space.emoji ? (
                    <span className="text-[11px] leading-none shrink-0" aria-hidden="true">
                      {space.emoji}
                    </span>
                  ) : (
                    <Users size={14} className="shrink-0 text-primary/60" />
                  )}
                  <span dir="auto" className="truncate max-w-32">
                    {space.name}
                  </span>
                </button>
                {folders && onMoveToFolder && (canMoveToFolders || folderName) && (
                  <span aria-hidden="true" className="text-xs text-primary/45">
                    /
                  </span>
                )}
              </>
            )}
            {folders && onMoveToFolder && !canMoveToFolders && folderName && (
              <span className={cn(NOTE_META_CHIP_CLASS, "cursor-default")}>
                <FolderOpen size={14} className="shrink-0 text-primary/60" />
                <span dir="auto" className="truncate">
                  {folderName}
                </span>
              </span>
            )}
            {folders && onMoveToFolder && canMoveToFolders && (
              <DropdownMenu
                onOpenChange={(open) => {
                  if (!open) {
                    setFolderSearch("");
                    setIsCreatingFolder(false);
                    setNewFolderName("");
                  }
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button className={NOTE_META_CHIP_CLASS}>
                    <FolderOpen size={14} className="shrink-0 text-primary/60" />
                    {folderName ? (
                      <span dir="auto" className="truncate">
                        {folderName}
                      </span>
                    ) : (
                      t("notes.editor.noFolder")
                    )}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={6} className="min-w-44 p-1">
                  {folders.length > 5 && (
                    <>
                      <div className="relative px-1.5 py-0.5">
                        <Search
                          size={9}
                          className="absolute start-3.5 top-1/2 -translate-y-1/2 text-primary/45 pointer-events-none"
                        />
                        <input
                          dir="auto"
                          value={folderSearch}
                          onChange={(e) => setFolderSearch(e.target.value)}
                          onKeyDown={(e) => e.stopPropagation()}
                          placeholder={t("notes.context.searchFolders")}
                          className="input-inline w-full ps-4.5 pe-1 py-0.5 text-xs text-primary placeholder:text-primary/45 outline-none border-none appearance-none"
                        />
                      </div>
                      <DropdownMenuSeparator />
                    </>
                  )}
                  <div className="overflow-y-auto max-h-48">
                    {filteredFolders.map((folder) => {
                      const isCurrent = folder.id === note.folder_id;
                      return (
                        <DropdownMenuItem
                          key={folder.id}
                          disabled={isCurrent}
                          onClick={() => onMoveToFolder(note.id, folder.id)}
                          className="text-xs gap-2 rounded-md px-2 py-1.5"
                        >
                          <FolderOpen size={11} className="text-primary/45 shrink-0" />
                          <span dir="auto" className="truncate flex-1">
                            {folderPathLabel(folder, folders, t)}
                          </span>
                          {isCurrent && <Check size={9} className="text-brand-solid shrink-0" />}
                        </DropdownMenuItem>
                      );
                    })}
                    {folderSearch && filteredFolders.length === 0 && (
                      <p className="text-xs text-primary/45 text-center py-1.5">
                        {t("notes.context.noResults")}
                      </p>
                    )}
                  </div>
                  {onCreateFolderAndMove && (
                    <>
                      <DropdownMenuSeparator />
                      {isCreatingFolder ? (
                        <div className="px-1">
                          <input
                            dir="auto"
                            autoFocus
                            value={newFolderName}
                            onChange={(e) => setNewFolderName(e.target.value)}
                            onKeyDown={(e) => {
                              e.stopPropagation();
                              if (e.key === "Enter" && newFolderName.trim()) {
                                onCreateFolderAndMove(note.id, newFolderName.trim());
                                setNewFolderName("");
                                setIsCreatingFolder(false);
                              }
                              if (e.key === "Escape") {
                                setIsCreatingFolder(false);
                                setNewFolderName("");
                              }
                            }}
                            placeholder={t("notes.folders.folderName")}
                            className="input-inline w-full px-2 py-1.5 rounded-md bg-transparent text-xs text-primary placeholder:text-primary/45 outline-none border-none appearance-none"
                          />
                        </div>
                      ) : (
                        <DropdownMenuItem
                          onSelect={(e) => {
                            e.preventDefault();
                            setIsCreatingFolder(true);
                          }}
                          className="text-xs gap-2 rounded-md px-2 py-1.5 text-primary/45"
                        >
                          <Plus size={10} />
                          {t("notes.context.newFolder")}
                        </DropdownMenuItem>
                      )}
                    </>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {isTeamNote && space?.cloud_space_id && (
              <button
                type="button"
                onClick={() => setMembersDialogOpen(true)}
                aria-label={t("notes.spaces.teamsMembers.title", { space: space.name })}
                className={NOTE_META_CHIP_CLASS}
              >
                <Users size={14} className="shrink-0 text-primary/60" />
                {/* member_count tracks explicit rosters only — the audience always includes the viewer */}
                {Math.max(1, space.member_count ?? 1)}
              </button>
            )}
            {isSaving && (
              <span className="inline-flex items-center gap-1 text-xs text-primary/45 tabular-nums">
                <Loader2 size={10} className="animate-spin" />
                {t("notes.editor.saving")}
              </span>
            )}
            {isDiarizing &&
              !(viewMode === "transcript" && (hasChatSegments || isLiveTranscript)) && (
                <span
                  role="status"
                  className="inline-flex items-center gap-1.5 rounded-md border border-default/60 bg-surface-secondary/60 px-2 py-0.5 text-[11px] font-medium text-secondary"
                >
                  <Loader2 size={11} className="animate-spin text-brand-solid shrink-0" />
                  {t("notes.speaker.pill.finalizing")}
                </span>
              )}
          </div>
          <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
            <div
              ref={segmentScrollRef}
              className="scrollbar-hidden flex min-w-0 max-w-full items-center overflow-x-auto"
            >
              <div
                ref={segmentContainerRef}
                className="relative flex shrink-0 items-center rounded-full bg-surface-tertiary p-0.5 dark:bg-surface-secondary"
              >
                <div
                  className="pointer-events-none absolute top-0.5 left-0 rounded-full bg-surface-primary shadow-sm transition-[width,height,transform,opacity] duration-200 ease-out dark:bg-surface-tertiary"
                  style={indicatorStyle}
                />
                <button
                  data-segment-button
                  data-segment-value="transcript"
                  onClick={() => setSelectedViewMode("transcript")}
                  className={cn(
                    SEGMENT_BUTTON_CLASS,
                    viewMode === "transcript"
                      ? "text-primary"
                      : "text-primary/60 hover:text-primary/80"
                  )}
                >
                  {isRecording ? <RecordingWave /> : <MessageSquareText size={12} />}
                  {t("notes.editor.transcript")}
                </button>
                <button
                  data-segment-button
                  data-segment-value="raw"
                  onClick={() => setSelectedViewMode("raw")}
                  className={cn(
                    SEGMENT_BUTTON_CLASS,
                    viewMode === "raw" ? "text-primary" : "text-primary/60 hover:text-primary/80"
                  )}
                >
                  <AlignLeft size={12} />
                  {t("notes.editor.notes")}
                </button>
                {enhancement && (
                  <div
                    ref={summaryTabRef}
                    data-segment-button
                    data-segment-value="enhanced"
                    className={cn(
                      "relative z-1 flex items-center",
                      viewMode === "enhanced"
                        ? "text-primary"
                        : "text-primary/60 hover:text-primary/80"
                    )}
                  >
                    <button
                      onClick={() => setSelectedViewMode("enhanced")}
                      className={cn(SEGMENT_BUTTON_CLASS, canRunTemplate && "pe-1")}
                    >
                      <Sparkles size={12} />
                      <span className="max-w-32 truncate">{summaryLabel}</span>
                      {enhancement.isStale && (
                        <span
                          className="h-1 w-1 rounded-full bg-amber-solid/60"
                          title={t("notes.editor.staleIndicator")}
                        />
                      )}
                    </button>
                    {canRunTemplate && noteTemplate && (
                      <TemplatePicker
                        templates={templates}
                        current={noteTemplate}
                        onRun={(template) => requestNoteAction(template)}
                        onManage={() => onManageActions?.("template")}
                        disabled={isActionRunning}
                        alignTo={summaryTabRef}
                      >
                        <button
                          type="button"
                          aria-label={t("notes.templates.select")}
                          className={cn(SEGMENT_BUTTON_CLASS, "ps-1 pe-2")}
                        >
                          <ChevronDown size={12} />
                        </button>
                      </TemplatePicker>
                    )}
                  </div>
                )}
              </div>
            </div>
            <div className="flex w-full shrink-0 flex-wrap items-center gap-2 @[650px]/note-editor:w-auto">
              {canEditNote && (
                <NoteRecordControl
                  isRecording={isRecording}
                  isProcessing={isProcessing}
                  disabled={!recordingAllowed}
                  disabledReason={t(
                    recordingChoiceRefusal?.messageKey ??
                      MEETING_RECORDING_REFUSAL_KEYS[recordingRefusal]
                  )}
                  onStart={handleStartRecording}
                  onStop={onStopRecording}
                />
              )}
              {canEditNote && isRecording && <MicMuteButton />}
              <div
                className={cn(
                  SPLIT_BUTTON_GROUP_CLASS,
                  "h-[30px] shrink-0",
                  !canCopy && "pointer-events-none opacity-40"
                )}
              >
                <button
                  type="button"
                  onClick={() => void handleCopy()}
                  disabled={!canCopy}
                  aria-label={copyLabel}
                  title={copyLabel}
                  className={cn(SPLIT_BUTTON_SEGMENT_CLASS, "w-[30px] justify-center")}
                >
                  {copied ? (
                    <Check size={13} className="text-brand-solid" />
                  ) : (
                    <Copy size={13} className="text-primary/60" />
                  )}
                </button>
                {viewMode === "transcript" && (
                  <>
                    <span aria-hidden="true" className={SPLIT_BUTTON_DIVIDER_CLASS} />
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <button
                          type="button"
                          disabled={!canCopy}
                          aria-label={t("notes.editor.copyOptions")}
                          title={t("notes.editor.copyOptions")}
                          className={cn(SPLIT_BUTTON_SEGMENT_CLASS, "w-[22px] justify-center")}
                        >
                          <ChevronDown size={11} className="text-primary/60" />
                        </button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" sideOffset={6} className="min-w-48 p-1">
                        {(["clean", "md"] as const).map((format) => (
                          <DropdownMenuItem
                            key={format}
                            onClick={() => copyTranscriptAs(format)}
                            className="text-xs gap-2 rounded-md px-2 py-1.5"
                          >
                            <span className="flex-1">
                              {t(TRANSCRIPT_COPY_FORMAT_LABEL_KEYS[format])}
                            </span>
                            {format === transcriptCopyFormat && (
                              <Check size={11} className="text-brand-solid shrink-0" />
                            )}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                )}
              </div>
              <div className={cn(SPLIT_BUTTON_GROUP_CLASS, "h-[30px] shrink-0")}>
                <button
                  type="button"
                  onClick={() => openShare("open")}
                  className={cn(SPLIT_BUTTON_SEGMENT_CLASS, "gap-1.5 ps-2.5 pe-3")}
                >
                  <Lock size={13} className={isShared ? "text-brand-solid" : "text-primary/60"} />
                  {t("noteEditor.share.button")}
                </button>
                <span aria-hidden="true" className={SPLIT_BUTTON_DIVIDER_CLASS} />
                <button
                  type="button"
                  onClick={() => openShare("copy-link")}
                  aria-label={t("noteEditor.share.dialog.copyLink")}
                  className={cn(SPLIT_BUTTON_SEGMENT_CLASS, "w-[30px] justify-center")}
                >
                  <Link2 size={13} className="text-primary/60" />
                </button>
              </div>
            </div>
          </div>
        </div>

        {conflict && (
          <div
            className={cn(
              "h-8 mt-2 shrink-0",
              "bg-amber-surface",
              "border-y border-amber",
              "animate-in slide-in-from-top-2 duration-300"
            )}
          >
            <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
              <span className="w-1 h-1 rounded-full bg-amber-solid/60 shrink-0" />
              <p className="text-[11px] text-primary/50 flex-1 truncate">
                {t("notes.spaces.conflictBanner")}
                {conflictEditorName && (
                  <span className="text-primary/45">
                    {" "}
                    {t("notes.spaces.editedBy", {
                      name: conflictEditorName,
                      time: formatRelativeTime(conflict.updated_at, t, locale),
                    })}
                  </span>
                )}
              </p>
              <button
                onClick={handleConflictRefresh}
                className="text-[11px] font-medium text-primary/50 hover:text-primary/70 transition-colors shrink-0 px-1 -mx-1 rounded outline-none focus-visible:ring-1 focus-visible:ring-focus/30"
              >
                {t("notes.spaces.conflictRefresh")}
              </button>
              <button
                onClick={handleConflictKeep}
                className="text-[11px] font-medium text-primary/45 hover:text-primary/55 transition-colors shrink-0 px-1 -mx-1 rounded outline-none focus-visible:ring-1 focus-visible:ring-focus/30"
              >
                {t("notes.spaces.conflictKeep")}
              </button>
            </div>
          </div>
        )}

        {connectionStartStatus === "retrying" && (
          <div className="h-8 mt-2 shrink-0 border-y border-default/50 bg-surface-secondary/40">
            <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
              <Loader2
                aria-hidden="true"
                className="w-3 h-3 shrink-0 animate-spin text-primary/50"
              />
              <p
                role="status"
                title={t("notes.editor.retryingConnection")}
                className="text-[11px] text-primary/60 flex-1 truncate"
              >
                {t("notes.editor.retryingConnection")}
              </p>
            </div>
          </div>
        )}

        {/* Without permission to record, the policy banner below explains instead. */}
        {connectionStartStatus === "failed" && showsConnectionFailure && (
          <div className="h-8 mt-2 shrink-0 border-y border-amber-solid/20 bg-amber-solid/8 dark:bg-amber-solid/10">
            <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
              <AlertTriangle aria-hidden="true" className="w-3 h-3 shrink-0 text-amber-solid" />
              <p
                role="alert"
                title={t("notes.editor.connectionStartFailed")}
                className="text-[11px] text-amber flex-1 truncate"
              >
                {t("notes.editor.connectionStartFailed")}
              </p>
              <button
                type="button"
                onClick={handleRetryConnection}
                disabled={isProcessing}
                className="shrink-0 rounded-sm text-[11px] font-medium text-amber hover:underline disabled:opacity-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
              >
                {t("notes.editor.retryConnection")}
              </button>
              <button
                type="button"
                onClick={dismissConnectionStartFailure}
                aria-label={t("common.dismiss")}
                className="shrink-0 rounded-sm p-0.5 text-amber/70 hover:text-amber focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
              >
                <X aria-hidden="true" className="w-3 h-3" />
              </button>
            </div>
          </div>
        )}

        {/* The org's meeting switch and a refused local model earn a banner; other restrictions just disable recording. */}
        {canEditNote &&
          !recordingAllowed &&
          (recordingRefusal === "disabled" || recordingChoiceRefusal) && (
            <div className="h-8 mt-2 shrink-0 border-y border-amber-solid/20 bg-amber-solid/8 dark:bg-amber-solid/10">
              <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
                <AlertTriangle aria-hidden="true" className="w-3 h-3 shrink-0 text-amber-solid" />
                <p role="status" className="text-[11px] text-amber flex-1 truncate">
                  {t(recordingChoiceRefusal?.messageKey ?? MEETING_RECORDING_REFUSAL_KEYS.disabled)}
                </p>
                {recordingChoiceRefusal && (
                  <button
                    type="button"
                    onClick={() => openProviderSettings("noteRecording")}
                    className="shrink-0 rounded-sm text-[11px] font-medium text-amber hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40"
                  >
                    {t("providerErrors.openSettings")}
                  </button>
                )}
              </div>
            </div>
          )}

        {canEditNote &&
          enhancement &&
          !isActionRunning &&
          (activeSummaryRenames.length > 0 || summarySyncUndo?.noteId === note.id) && (
            <div className="h-8 mt-2 shrink-0 border-y border-default/60 bg-surface-secondary/50">
              <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "flex h-full items-center gap-2 px-5")}>
                <Sparkles aria-hidden="true" className="w-3 h-3 shrink-0 text-brand-solid" />
                {activeSummaryRenames.length > 0 ? (
                  <>
                    <p role="status" className="text-[11px] text-primary/75 flex-1 truncate">
                      {t("notes.speaker.summaryOutOfSyncBanner")}
                    </p>
                    <button
                      type="button"
                      onClick={handleApplySummarySpeakerSync}
                      className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium bg-brand-solid/10 text-brand hover:bg-brand-solid/15 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
                    >
                      {t("notes.speaker.updateSummaryAction")}
                    </button>
                    {canRunTemplate && noteTemplate && (
                      <button
                        type="button"
                        onClick={() => {
                          setSummaryRenameState({ noteId: note.id, renames: [] });
                          requestNoteAction(noteTemplate);
                        }}
                        className="shrink-0 rounded-md px-1.5 py-0.5 text-[11px] font-medium text-secondary hover:text-primary hover:bg-text-primary/5 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
                      >
                        {t("notes.speaker.regenerateSummaryAction")}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSummaryRenameState({ noteId: note.id, renames: [] })}
                      aria-label={t("common.dismiss")}
                      className="shrink-0 rounded-sm p-0.5 text-secondary hover:text-primary hover:bg-text-primary/5 active:scale-95 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
                    >
                      <X aria-hidden="true" className="w-3 h-3" />
                    </button>
                  </>
                ) : (
                  <>
                    <p role="status" className="text-[11px] text-primary/75 flex-1 truncate">
                      {t("notes.speaker.summaryUpdated")}
                    </p>
                    <button
                      type="button"
                      onClick={handleUndoSummarySpeakerSync}
                      className="shrink-0 rounded-md px-2 py-0.5 text-[11px] font-medium bg-brand-solid/10 text-brand hover:bg-brand-solid/15 active:scale-[0.98] transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
                    >
                      {t("notes.spaces.undo")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setSummarySyncUndo(null)}
                      aria-label={t("common.dismiss")}
                      className="shrink-0 rounded-sm p-0.5 text-secondary hover:text-primary hover:bg-text-primary/5 active:scale-95 transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-focus"
                    >
                      <X aria-hidden="true" className="w-3 h-3" />
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

        {/* notes that link here with [[title]]. */}
        <NoteBacklinks
          noteId={note.id}
          title={note.title || ""}
          className={cn(PAGE_CONTENT_WIDTH_CLASS, "shrink-0 px-5")}
        />
        <div className="flex-1 relative min-h-0">
          <div ref={contentScrollRef} className="h-full overflow-y-auto">
            {viewMode === "transcript" && (hasChatSegments || isLiveTranscript) ? (
              isLiveTranscript ? (
                <LiveMeetingTranscriptChat
                  isRecording={isRecording}
                  recorderLabel={recorderLabel}
                  contentClassName={PAGE_CONTENT_WIDTH_CLASS}
                  speakerMappings={speakerMappings}
                  speakerProfiles={speakerProfiles}
                  participants={parsedParticipants}
                  isDiarizing={isDiarizing}
                  sessionDiarizationEnabled={sessionDiarizationEnabled}
                  sessionExpectedCount={sessionExpectedCount}
                  sessionSharedMic={sessionSharedMic}
                  userTouchedStepper={userTouchedStepper}
                  liveSpeakerDetectionActive={liveSpeakerDetectionActive}
                  onSetSessionSharedMic={onSetSessionSharedMic}
                  onSetSessionExpectedCount={onSetSessionExpectedCount}
                  onMapSpeaker={handleMapSpeaker}
                  onAssignSegment={handleAssignSegment}
                  onConfirmSuggestion={handleConfirmSuggestion}
                  onDismissSuggestion={handleDismissSuggestion}
                  onAttachSpeakerEmail={handleAttachSpeakerEmail}
                />
              ) : (
                <MeetingTranscriptChat
                  contentClassName={PAGE_CONTENT_WIDTH_CLASS}
                  recorderLabel={recorderLabel}
                  segments={displaySegments}
                  speakerMappings={speakerMappings}
                  speakerProfiles={knownSpeakers}
                  participants={parsedParticipants}
                  isDiarizing={isDiarizing}
                  sessionDiarizationEnabled={sessionDiarizationEnabled}
                  sessionExpectedCount={sessionExpectedCount}
                  sessionSharedMic={sessionSharedMic}
                  userTouchedStepper={userTouchedStepper}
                  liveSpeakerDetectionActive={liveSpeakerDetectionActive}
                  onSetSessionSharedMic={onSetSessionSharedMic}
                  onSetSessionExpectedCount={onSetSessionExpectedCount}
                  onMapSpeaker={handleMapSpeaker}
                  onRenameRosterEntry={handleRenameRosterEntry}
                  onAssignSegment={handleAssignSegment}
                  onAssignSegmentCluster={handleAssignSegmentCluster}
                  onMergeSpeakers={handleMergeSpeakers}
                  onMergeRosterEntry={handleMergeRosterEntry}
                  onSplitSegment={handleSplitSegment}
                  onConfirmSuggestion={handleConfirmSuggestion}
                  onDismissSuggestion={handleDismissSuggestion}
                  onAttachSpeakerEmail={handleAttachSpeakerEmail}
                  selectedSegmentIds={selectedSegmentIds}
                  onToggleSelect={handleToggleSelect}
                />
              )
            ) : viewMode === "transcript" && hasMeetingTranscript ? (
              // Each tab keys its own editor, so undo never crosses tabs: an
              // undo step from one tab would replay over the other and save it.
              <RichTextEditor key="transcript" value={note.transcript || ""} disabled />
            ) : viewMode === "transcript" ? (
              <div
                className={cn(
                  PAGE_CONTENT_WIDTH_CLASS,
                  "flex min-h-80 flex-col items-center px-4 pt-16 text-center"
                )}
              >
                <ThemedEmptyIllustration
                  light={transcriptsEmptyLight}
                  dark={transcriptsEmptyDark}
                  width={590}
                  height={77}
                />
                <h2 className="mt-12 text-xl font-semibold text-primary">
                  {t("notes.editor.transcriptEmptyTitle")}
                </h2>
                <p className="mt-2 max-w-xs text-base leading-6 text-secondary">
                  {t("notes.editor.transcriptEmptyDescription")}
                </p>
                {canEditNote && recordingAllowed && connectionStartStatus !== "failed" && (
                  <Button
                    className="mt-6 rounded-full px-5 font-medium"
                    onClick={handleStartRecording}
                    disabled={isProcessing}
                  >
                    {t("notes.editor.startRecording")}
                  </Button>
                )}
              </div>
            ) : viewMode === "enhanced" && enhancement ? (
              <RichTextEditor
                key="enhanced"
                value={enhancement.content}
                onChange={handleEnhancedChange}
                disabled={!canEditNote}
                mentionPeople={mentionPeople}
              />
            ) : (
              <RichTextEditor
                key="raw"
                value={note.content}
                onChange={handleContentChange}
                editorRef={editorRef}
                placeholder={t("notes.editor.startWriting")}
                disabled={
                  !canEditNote ||
                  actionProcessingState === "processing" ||
                  isWaitingForSummaryDiarization
                }
                mentionPeople={mentionPeople}
              />
            )}
          </div>
          <ActionProcessingOverlay
            state={
              isWaitingForSummaryDiarization ? "processing" : (actionProcessingState ?? "idle")
            }
            actionName={
              isWaitingForSummaryDiarization && activePendingSummary
                ? (getActionName(activePendingSummary, t) ?? actionName ?? null)
                : (actionName ?? null)
            }
            statusLabel={
              isWaitingForSummaryDiarization
                ? t("notes.speaker.waitingForSpeakersBeforeSummary")
                : null
            }
            progress={actionProgress ?? null}
            onRunNow={
              isWaitingForSummaryDiarization && activePendingSummary && canEditNote
                ? () => {
                    clearPendingSummaryForNote(note.id);
                    onRunNoteAction?.(activePendingSummary);
                  }
                : undefined
            }
            onCancel={
              isWaitingForSummaryDiarization
                ? () => clearPendingSummaryForNote(note.id)
                : onCancelAction
            }
          />
          <div
            className="absolute bottom-0 left-0 right-0 h-20 pointer-events-none"
            style={{
              background: "linear-gradient(to bottom, transparent, var(--color-surface-primary))",
            }}
          />
          {!isLiveTranscript && selectedSegmentIds.size > 0 && (
            <div className="absolute bottom-20 left-1/2 -translate-x-1/2 z-20 pointer-events-auto">
              <SelectionBar
                onClear={handleClearSelection}
                speakerProfiles={knownSpeakers}
                participants={parsedParticipants}
                onAssignName={handleBulkAssignName}
                onAssignCluster={handleBulkAssignCluster}
                segments={displaySegments}
                selectedSegments={displaySegments.filter((segment) =>
                  selectedSegmentIds.has(segment.id)
                )}
                speakerMappings={speakerMappings}
                recorderLabel={recorderLabel}
                t={t}
              />
            </div>
          )}
          <NoteBottomBar
            isRecording={isLiveTranscript}
            draftText={chatDraft}
            onDraftChange={setChatDraft}
            onAskSubmit={handleAskSubmit}
            onInputFocus={handleChatInputFocus}
            onInputEscape={closeChat}
            onClickOutside={closeChat}
            chatOpen={chatMode === "floating"}
            floatingPanelRef={floatingChatPanelRef}
            actionPicker={
              offersActions &&
              noteActions.length > 0 && (
                <ActionPicker
                  actions={noteActions}
                  canRun={canRunAction}
                  onRunAction={runAction}
                  onManageActions={() => onManageActions?.("action")}
                />
              )
            }
            actionChips={offersActions && <ActionChips {...chipProps} />}
            slashCommands={actionCommands}
            callout={
              showSummaryCallout &&
              defaultTemplate &&
              selectedSegmentIds.size === 0 && (
                <Button
                  className="h-9 max-w-full min-w-0 gap-2 px-4 text-sm"
                  aria-label={summaryCalloutLabel}
                  onClick={() => requestNoteAction(defaultTemplate)}
                >
                  <AlignLeft size={16} className="shrink-0" />
                  <span className="truncate">
                    {isDefaultAiSummary ? (
                      summaryCalloutLabel
                    ) : (
                      <BidiInterpolatedText
                        text={t("notes.editor.generateWithTemplate", {
                          template: BIDI_VALUE_TOKEN,
                        })}
                        value={getActionName(defaultTemplate, t)}
                        dir="auto"
                      />
                    )}
                  </span>
                </Button>
              )
            }
            footnote={
              viewMode === "transcript" &&
              (hasChatSegments || isLiveTranscript) && (
                <>
                  <ShieldCheck size={10} className="shrink-0" />
                  <span>{t("notes.speaker.consentNotice")}</span>
                </>
              )
            }
            hideInput={chatMode === "sidebar"}
          />
        </div>
      </div>
      {chatMode === "sidebar" && (
        <EmbeddedChat
          onClose={closeChat}
          messages={embeddedChat.messages}
          agentState={embeddedChat.agentState}
          draftText={chatDraft}
          onDraftChange={setChatDraft}
          onTextSubmit={embeddedChat.sendMessage}
          onCancel={embeddedChat.cancelStream}
          noteConversations={embeddedChat.noteConversations}
          activeConversationId={embeddedChat.activeConversationId}
          onSwitchConversation={embeddedChat.switchConversation}
          onNewChat={embeddedChat.startNewChat}
          actionChips={offersActions && <ActionChips {...chipProps} docked />}
          slashCommands={actionCommands}
        />
      )}
      <ShareNoteDialog
        open={shareDialogOpen}
        onOpenChange={setShareDialogOpen}
        note={note}
        exportOptions={exportOptions}
        copyLinkOnOpen={shareIntent === "copy-link"}
      />
      {isTeamNote && space?.cloud_space_id && (
        <SpaceSettingsDialog
          space={space}
          open={membersDialogOpen}
          onOpenChange={setMembersDialogOpen}
          initialTab="members"
        />
      )}
    </div>
  );
}
