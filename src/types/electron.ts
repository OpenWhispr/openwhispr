import type { SarvamMode } from "../utils/sarvam.js";
import type { GeminiTranscriptionMode } from "../utils/gemini.js";
import type { ModelDefinition } from "../models/ModelRegistry";
import type { ReasoningConfig } from "../services/BaseReasoningService";
import type { PermissionGuideState, PermissionGuideAction } from "./permissionGuide";
import type { TinfoilCatalogModel } from "../models/tinfoilModels";
import type { UsageResponse } from "../lib/usageStore";
import type {
  AppRuleMatcherDescriptor,
  DictationTargetResolution,
  DictationTone,
  ToneAppCategory,
} from "../config/toneStyle";
import type { EffectivePolicySnapshot } from "./policy";
import type { SplitLiveSpeakers } from "../utils/transcriptSpeakerState";
import type { EnterpriseAudioSetupContext, EnterpriseAudioTestLink } from "./enterpriseAudio";
import type { TechnicalErrorDetailsData } from "../components/ui/useToast";
import type { ProviderSettingsTarget } from "../utils/describeProviderError";
import type { RemovedTranscriptSegment } from "../utils/diarizationCompletion";
import type { SettingsTarget } from "./agentInteractions";
import type {
  ManagedEnterpriseConfig,
  ManagedEnterpriseRequestContext,
} from "./enterpriseIdentity";
import type {
  CalendarAvailabilityRequest,
  CalendarAvailabilityResult,
  CalendarEvent,
  LinkableCalendarEvent,
  MicrosoftCalendarAccount,
} from "./calendar";
import type {
  ConnectorActionRecord,
  ConnectorCancelConnectResult,
  ConnectorCancelReason,
  ConnectorCommitResult,
  ConnectorConnectProgress,
  ConnectorConnectResult,
  ConnectorDestinationsResult,
  ConnectorDirectResult,
  ConnectorDisconnectResult,
  ConnectorEdits,
  ConnectorPrepareResult,
  ConnectorQueryResult,
  ConnectorStatus,
  ContactMatch,
  NoteAttendee,
  NoteAttendeesRequest,
} from "./connectors";
import type {
  CloudSkillEntry,
  CloudSkillMeta,
  SkillCloudExport,
  SkillCommitResult,
  SkillCreateInput,
  SkillDetail,
  SkillForModel,
  SkillInvalidRequest,
  SkillProposal,
  SkillProposalCheck,
  SkillRef,
  SkillSaveResult,
  SkillSummary,
  SkillSyncRow,
  SkillSyncUnavailable,
  SkillUpdate,
  SkillUploadItem,
  SkillUploadPreview,
  SkillWriteError,
} from "./skills";
import type {
  CloudSharedEntry,
  SharedDictionaryHideRecord,
  SharedDictionaryMeta,
  SharedDictionarySnapshot,
} from "./sharedDictionary";
import type { ScopedSharedHintWords, SharedHintWords } from "../utils/sharedDictionaryHints";
import type { VoiceCallLanguage, VoiceSpeechProfile } from "../services/voice/types";
import type { ChineseScriptTarget } from "../utils/chineseScript";
import type { EnglishVariantTarget } from "../utils/englishSpelling";

export type { SharedDictionarySnapshot } from "./sharedDictionary";

export type AgentSkillId = "openwhispr-cli" | "openwhispr-api";

export type AgentSkillAgentId = "claude-code" | "codex" | "opencode" | "pi";

export type AgentSkillInstallState =
  "not_installed" | "installed" | "outdated" | "symlink" | "invalid";

export interface AgentSkillTargetStatus {
  state: AgentSkillInstallState;
  displayPath: string;
}

export interface AgentSkillAgentStatus {
  id: AgentSkillAgentId;
  name: string;
  statuses: Record<AgentSkillId, AgentSkillTargetStatus>;
}

export interface AgentSkillsStatusResult {
  cli: {
    onPath: boolean;
    resolvedPath: string | null;
  };
  skills: Record<AgentSkillId, { available: boolean }>;
  agents: AgentSkillAgentStatus[];
}

export type AgentSkillActionError =
  | "invalid"
  | "unauthorized"
  | "unavailable"
  | "exists"
  | "symlink"
  | "invalidTarget"
  | "permission"
  | "noSpace"
  | "unknown";

export type AgentSkillInstallResult =
  | { ok: true; status: AgentSkillTargetStatus }
  | { ok: false; error: AgentSkillActionError; displayPath?: string };

export type AgentSkillRemoveResult =
  | { ok: true; removed: boolean; status: AgentSkillTargetStatus }
  | { ok: false; error: AgentSkillActionError };

export type LocalTranscriptionProvider = "whisper" | "nvidia" | "cohere";

export interface MainWindowInputRegion {
  viewportWidth: number;
  viewportHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ChineseScriptPreference = "simplified" | "traditional" | "as-transcribed";
export type EnglishVariantPreference = "as-transcribed" | "en-GB" | "en-US";

export type InferenceMode = "openwhispr" | "providers" | "local" | "self-hosted" | "enterprise";

/** Each LLM scope's resolved mode and model, from which the main process decides the shared llama-server. */
export interface LocalServerPrefs {
  useCleanupModel: boolean;
  cleanupMode: InferenceMode;
  cleanupModel: string;
  usesTransforms: boolean;
  hasEligibleTransforms?: boolean;
  useDictationAgent: boolean;
  dictationAgentMode: InferenceMode;
  dictationAgentModel: string;
  noteFormattingMode: InferenceMode;
  noteFormattingModel: string;
  chatAgentMode: InferenceMode;
  chatAgentModel: string;
  useDictationTranslation: boolean;
  translationMode: InferenceMode;
  translationModel: string;
}

export type SelfHostedType = "openai-compatible" | "lan";

export type TranscriptionStatus = "completed" | "failed" | "pending" | "discarded";

export interface PolicyFailureMetadata {
  error?: string;
  code?: string;
  status?: number;
  minAppVersion?: string;
  details?: unknown;
  messageKey?: string;
  messageParams?: Record<string, unknown>;
}

export interface NoteRecordingProviderModel {
  id: string;
  name: string;
  default?: boolean;
}

export interface NoteRecordingProvider {
  id: string;
  name: string;
  model?: string;
  defaultModel?: string;
  models: NoteRecordingProviderModel[];
}

// Session options every dictation streaming channel takes — the shared
// dictation-realtime-* set and the per-provider ones. `provider` is
// what fetchRealtimeToken's allowlist keys on — the renderer must always send
// it (built by dictationStreamingRouting.buildStreamingSessionOptions); the
// main process defaults a missing value to "openai-realtime" for pre-1.8.4
// renderers (#1624).
export interface DictationRealtimeSessionOptions {
  pipelineOptions?: {
    agentName?: string;
    customDictionary?: string[];
    sharedDictionary?: string[];
    customPrompt?: string;
    tone?: DictationTone;
    appCategory?: ToneAppCategory;
    language?: string;
    locale?: string;
    cleanupScript?: ChineseScriptTarget;
    cleanupEnglishVariant?: EnglishVariantTarget;
  };
  provider: string;
  baseUrl?: string;
  model?: string;
  mode?: "byok" | "openwhispr";
  transcriptionMode?: string;
  language?: string;
  sampleRate?: number;
  sarvamMode?: SarvamMode;
  geminiMode?: GeminiTranscriptionMode;
  sarvamCaptureId?: string;
  liveCaptureId?: string;
  keyterms?: string[];
  environment?: string;
  tenant?: string;
  preview?: boolean;
}

export interface DictationLanguageMetadata {
  language: string | null;
  languageConfidence: number | null;
  // Sum of detector scores for Hosted STT's 25 languages, not a calibrated probability.
  languageSupportedScore?: number;
  languageAudioSeconds?: number;
}

export type NoteRecordingConfigFailure = { success: false } & PolicyFailureMetadata;

export type NoteRecordingConfigResult =
  { success: true; providers: NoteRecordingProvider[] } | NoteRecordingConfigFailure;

export type TranscriptionErrorCode =
  | "TIMEOUT"
  | "NETWORK"
  | "SERVER_ERROR"
  | "OFFLINE"
  | "AUTH_EXPIRED"
  | "AUTH_REQUIRED"
  | "LIMIT_REACHED"
  | "PROVIDER_RATE_LIMITED"
  | "OPENROUTER_OUT_OF_CREDITS"
  | "API_KEY_MISSING"
  | "INVALID_KEY"
  | "MODEL_NOT_AVAILABLE"
  | "CUSTOM_ENDPOINT_INVALID"
  | "PROVIDER_AUTH_FAILED"
  | "PROVIDER_ACCESS_DENIED"
  | "PROVIDER_QUOTA_EXHAUSTED"
  | "PROVIDER_MODEL_NOT_FOUND"
  | "PROVIDER_PAYLOAD_TOO_LARGE"
  | "PROVIDER_BAD_REQUEST"
  | "PROVIDER_UNAVAILABLE"
  | "PROVIDER_TIMEOUT"
  | "PROVIDER_UNREACHABLE"
  | "PROVIDER_NO_RESPONSE"
  | "PROVIDER_ERROR"
  | "CRASH_RECOVERY"
  | null;

export type MeetingPromptVariant = "detected" | "starting" | "underway";

export type ParticipantNoticeMethod = "posted-by-openwhispr" | "told-by-member";

export type ParticipantNoticeFallbackReason =
  | "permission_denied"
  | "unsupported_platform"
  | "unsupported_client"
  | "no_active_meeting"
  | "lobby_waiting"
  | "ambiguous_meeting"
  | "chat_disabled"
  | "private_chat_only"
  | "draft_present"
  | "delivery_uncertain"
  | "chat_unavailable";

export type ParticipantNoticePromptAction = "confirm" | "retry" | "cancel";

export interface MeetingParticipantNoticePrompt {
  sessionId: string;
  reason: ParticipantNoticeFallbackReason;
  client: string | null;
  notice: string;
}

export interface MeetingParticipantNoticePosted {
  sessionId: string;
  client: string | null;
}

export interface MeetingParticipantNoticeStatus {
  sessionId: string;
  phase: "waiting-lobby" | "posting";
  client: string | null;
}

export type MeetingRecordingAdmissionResult =
  | { success: true; notificationMethod?: ParticipantNoticeMethod }
  | { success: false; code: string };

/** An app holding the microphone, as meeting detection names it. */
export interface MeetingDetectionApp {
  id: string;
  name: string;
}

export interface MeetingNotificationData {
  detectionId: string;
  source: string;
  key: string;
  event: { summary?: string | null } | null;
  variant: MeetingPromptVariant;
  joinUrl: string | null;
  /** Set while the org refuses meeting recording: the card can only join. */
  recordingRefusal?: Extract<
    MeetingError,
    | "POLICY_MEETING_RECORDING_DISABLED"
    | "POLICY_UNRESOLVABLE"
    | "POLICY_EXTERNAL_ATTENDEES"
    | "POLICY_ATTENDEES_UNVERIFIABLE"
  >;
  /** Apps behind an uncorroborated audio prompt that the card may offer to ignore. */
  apps?: MeetingDetectionApp[];
}

export interface MeetingFolderRef {
  folderId: number;
  spaceId: number;
}
export interface MeetingExistingNote {
  noteId: number;
  spaceId: number;
  folderId: number | null;
  spaceName: string;
  folderName: string | null;
  shared: boolean;
}
export interface MeetingDestinationContext {
  folders: FolderItem[];
  // The active workspace's Private and its teamspaces.
  spaces: SpaceItem[];
  // The active workspace's Private, where a new folder goes unless the user picks another space.
  privateSpaceId: number | null;
  defaultDestination: MeetingFolderRef | null;
  selectedDestination: MeetingFolderRef | null;
  recentDestinations: MeetingFolderRef[];
  existingNote: MeetingExistingNote | null;
}

export interface MeetingSurfaceState {
  revision: number;
  mode: "closed" | "list" | "form";
  contentHeight: number;
  regions: { x: number; y: number; width: number; height: number }[];
  focus: "request" | "release" | "keep";
}

export type MeetingError =
  | "STALE_NOTIFICATION"
  | "INVALID_REQUEST"
  | "FOLDERS_UNAVAILABLE"
  | "FOLDER_UNAVAILABLE"
  | "SPACE_UNAVAILABLE"
  | "FOLDER_NAME_REQUIRED"
  | "FOLDER_NAME_TAKEN"
  | "CREATE_FAILED"
  | "LINKED_NOTE_CHANGED"
  | "NOTE_UNAVAILABLE"
  | "START_FAILED"
  | "POLICY_MEETING_RECORDING_DISABLED"
  | "POLICY_EXTERNAL_ATTENDEES"
  | "POLICY_ATTENDEES_UNVERIFIABLE"
  | "POLICY_UNRESOLVABLE";

export type MeetingResult<T> =
  | { success: true; value: T }
  | { success: false; code: MeetingError; context?: MeetingDestinationContext };

/** Why auto-end concluded the meeting is over. */
export type MeetingAutoEndReason = "mic-released" | "silence" | "process-exit";

export interface MeetingAutoEndRequest {
  sessionId: string;
  reason?: MeetingAutoEndReason;
}

/** Fields a main-process handler resolves with in place of a rejected Error. */
export interface IpcErrorFields {
  error: string;
  code?: string;
  messageKey?: string;
  messageParams?: Record<string, string | number>;
  settingsTarget?: string;
  technicalDetails?: TechnicalErrorDetailsData;
  status?: number;
  surface?: "transcription" | "llm";
}

/**
 * Proxied-transcription IPC results. `ipcMain.handle` drops custom error props on
 * rejection, so these handlers resolve with a serialized error instead of throwing.
 */
export type ProxyTranscriptionResult<SuccessFields = unknown> =
  | ({ text: string; model?: string; error?: undefined } & SuccessFields)
  | (IpcErrorFields & { text?: undefined });

export interface AuthTokenState {
  token: string | null;
  generation: number;
  /** True when an encrypted token exists on disk but cannot be decrypted until the keychain unlocks. */
  locked?: boolean;
}

export interface AuthTokenMutationResult extends AuthTokenState {
  success: boolean;
  code?: string;
}

/** The validated account scope the main process holds, as seen by any window. */
export interface ActiveAccountScope {
  accountId: string;
  authGeneration: number;
}

export interface NoteWriteGuard {
  accountId: string | null;
  authGeneration: number;
  /** Wording and placement the user approved, checked again at the write. */
  destination?: {
    teamName?: string;
    folder?: { name: string; parentId: number | null; parentName?: string };
  };
  /** Allows same-account bearer token renewal while still rejecting sign-out or account change. */
  allowTokenRotation?: boolean;
}

// What main's database is scoped to: the signed-in account (null signed out),
// and whose rows are in view (signed out, the device's only account, if any).
export interface DatabaseAccountScope {
  accountId: string | null;
  visibleAccountId: string | null;
}

export interface TranscriptionItem {
  id: number;
  text: string;
  raw_text: string | null;
  timestamp: string;
  created_at: string;
  has_audio: number;
  audio_duration_ms: number | null;
  provider: string | null;
  model: string | null;
  status: TranscriptionStatus;
  error_message: string | null;
  error_code: TranscriptionErrorCode;
  route_kind?: string | null;
  /** The app rule this dictation ran with, so a Retry applies it again. */
  app_rule_id?: string | null;
  client_transcription_id: string;
  account_id?: string | null;
  cloud_id: string | null;
  sync_status: "synced" | "pending" | "error";
  deleted_at: string | null;
}

export type AnalyticsMode = "local" | "openwhispr_cloud" | "byok" | "self_hosted" | "unknown";

export interface AnalyticsEventInput {
  eventId: string;
  wordCount: number;
  occurredAt: string;
  localDate: string;
  spokenDurationMs?: number | null;
  mode: AnalyticsMode;
  provider?: string | null;
  model?: string | null;
}

export interface PendingAnalyticsEvent {
  event_id: string;
  occurred_at: string;
  local_date: string;
  word_count: number;
  spoken_duration_ms: number | null;
  mode: AnalyticsMode;
  provider: string | null;
  model: string | null;
  counter_version: number;
}

export interface PendingAnalyticsClear {
  cleared_through: string;
}

export interface AnalyticsSyncContext {
  accountId: string;
  authGeneration: number;
}

export interface AnalyticsDailyBucket {
  date: string;
  words: number;
  dictations: number;
  spokenDurationMs: number;
}

export interface AnalyticsSummary {
  totalWords: number;
  totalDictations: number;
  totalSpokenDurationMs: number;
  averageWpm: number | null;
  currentStreakDays: number;
  longestStreakDays: number;
  wpmCoveragePercent: number;
  daily: AnalyticsDailyBucket[];
  historyBackfillRetryRequired?: boolean;
}

export type LeaderboardMetric =
  "total_words" | "words_per_minute" | "current_daily_streak" | "desktop_words" | "mobile_words";

export type LeaderboardRange =
  | "today"
  | "last_7_days"
  | "last_4_weeks"
  | "last_6_months"
  | "month_to_date"
  | "quarter_to_date"
  | "all";

export interface AnalyticsParticipation {
  configured: boolean;
  enabled: boolean;
  updatedAt: string | null;
}

export interface LeaderboardMember {
  userId: string;
  name: string | null;
  // Withheld (null) on a domain board, where a shared mail suffix is the only
  // thing the listed people have in common.
  email: string | null;
  image: string | null;
  totalWords: number;
  desktopWords: number;
  mobileWords: number;
  averageWpm: number | null;
  currentStreakDays: number;
  rank: number;
}

export type LeaderboardAccessState =
  "ready" | "invite" | "accept_invite" | "request_join" | "create";

export interface LeaderboardAccessScope {
  key: string;
  kind: "workspace" | "domain";
  id: string;
  name: string;
  memberCount: number;
  state: "ready" | "invite";
  role: WorkspaceRole | null;
}

export interface LeaderboardAccess {
  state: LeaderboardAccessState;
  scopes: LeaderboardAccessScope[];
  domain: string | null;
  colleagueCount: number;
  invitation: {
    workspaceId: string;
    workspaceName: string;
    inviterName: string | null;
  } | null;
  joinableWorkspace: {
    id: string;
    name: string;
    memberCount: number;
    requestState: "none" | "pending";
  } | null;
}

export interface Leaderboard {
  scope: {
    key: string;
    kind: "workspace" | "domain";
    id: string;
    name: string;
  };
  viewerUserId: string | null;
  metric: LeaderboardMetric;
  range: LeaderboardRange;
  leaders: LeaderboardMember[];
  members: LeaderboardMember[];
  totalMembers: number;
  viewerRank: number | null;
  page: number;
  pageSize: number;
  generatedAt: string;
  refreshAfterSeconds: number;
}

// Where a folder name is already used in the space: a parent's id, or null at the
// top level. Or a default folder's name, which no subfolder in Private takes.
export interface FolderNameClash {
  takenName?: string;
  takenInFolderId?: number | null;
  reservedName?: string;
}

export interface DeviceNoteFolder {
  id: number;
  name: string;
  is_default: number;
  noteCount: number;
}

export interface DeviceNoteSummary {
  id: number;
  title: string;
  folder_id: number | null;
  created_at: string;
  updated_at: string;
  note_type: NoteItem["note_type"];
}

export interface DeviceNotesList {
  folders: DeviceNoteFolder[];
  notes: DeviceNoteSummary[];
}

export type DeviceNote = Pick<
  NoteItem,
  | "id"
  | "title"
  | "content"
  | "enhanced_content"
  | "transcript"
  | "participants"
  | "note_type"
  | "created_at"
  | "updated_at"
  | "audio_duration_seconds"
  | "folder_id"
>;

export interface DeviceNotesFailure {
  success: false;
  code: string;
  error: string;
}

// Only full rows may be used as editor drafts or mutation snapshots.
export type NoteSummary = Pick<
  NoteItem,
  | "id"
  | "title"
  | "note_type"
  | "folder_id"
  | "space_id"
  | "cloud_id"
  | "is_shared"
  | "owner_user_id"
  | "created_by_user_id"
  | "updated_by_user_id"
  | "created_at"
  | "updated_at"
  | "client_note_id"
  | "sync_status"
> & { list_only: 1; snippet?: string | null };

export type NoteListItem = NoteItem | NoteSummary;

export type CommandSearchNote = Pick<
  NoteItem,
  "id" | "title" | "note_type" | "folder_id" | "space_id" | "updated_at" | "content" | "transcript"
>;

export interface NoteItem {
  id: number;
  title: string;
  content: string;
  enhanced_content: string | null;
  enhancement_prompt: string | null;
  /** The client_id of the template that produced enhanced_content. */
  enhancement_template_id: string | null;
  enhanced_at_content_hash: string | null;
  note_type: "personal" | "meeting" | "upload";
  source_file: string | null;
  audio_duration_seconds: number | null;
  folder_id: number | null;
  space_id: number;
  transcript: string | null;
  calendar_event_id: string | null;
  participants: string | null;
  diarization_enabled: number | null;
  expected_speaker_count: number | null;
  cloud_id: string | null;
  is_shared: number;
  share_token: string | null;
  // The note's owner (CloudNote.user_id) — who created it, not who last
  // edited it. Only populated from the cloud; NULL on local-only rows and on
  // team notes mirrored before ownership shipped (the UI fails closed on
  // those until the owner backfill fills them).
  owner_user_id?: string | null;
  created_by_user_id?: string | null;
  // Last cloud editor; only populated on cloud pull (local edits don't set it).
  updated_by_user_id?: string | null;
  // Server updated_at this device last acked (push response or pull); echoed
  // as base_updated_at on the next PATCH. Null = pre-guard row, pushes LWW.
  cloud_updated_at?: string | null;
  cloud_revision?: number | null;
  cloud_create_rejected?: number;
  cloud_create_pending?: string | null;
  content_sync_operation?: "set" | "clear" | null;
  enhanced_content_sync_operation?: "set" | "clear" | null;
  // Local-only counters distinguish later edits/Undo from an in-flight snapshot.
  content_edit_generation?: number;
  enhanced_content_edit_generation?: number;
  created_at: string;
  updated_at: string;
  client_note_id: string;
  // folder_link_pending: nothing changed but the folder link still to send.
  sync_status: "synced" | "pending" | "error" | "folder_link_pending";
  deleted_at: string | null;
  // Computed by getNoteByClientId and getNoteForCloudRow while a parent folder
  // DELETE awaits its server result. Held notes stay hidden and must not be
  // pulled/queued alone.
  folder_delete_pending?: number;
  // 1 while a cloud-backed row that left a team space still owes its scope
  // retraction push (D6); cleared when the row settles.
  left_team?: number;
}

// Immutable view of every local field that affects a note push. The main
// process compares this atomically when the cloud response returns, so an
// in-flight create/PATCH cannot settle a newer edit or a purged identity.
export type NotePushSnapshot = Pick<
  NoteItem,
  | "client_note_id"
  | "title"
  | "content"
  | "enhanced_content"
  | "enhancement_prompt"
  | "enhancement_template_id"
  | "enhanced_at_content_hash"
  | "note_type"
  | "source_file"
  | "audio_duration_seconds"
  | "folder_id"
  | "space_id"
  | "transcript"
  | "calendar_event_id"
  | "participants"
  | "diarization_enabled"
  | "expected_speaker_count"
  | "created_at"
  | "updated_at"
  | "sync_status"
  | "deleted_at"
  | "cloud_updated_at"
  | "cloud_revision"
  | "content_sync_operation"
  | "enhanced_content_sync_operation"
  | "content_edit_generation"
  | "enhanced_content_edit_generation"
  | "left_team"
>;

export type NoteCreateSnapshot = NotePushSnapshot;
export type NoteUpdateSnapshot = NotePushSnapshot;

// The copy a pulled delete decided from. Must mirror NOTE_PULLED_DELETE_FIELDS
// in src/helpers/database.js.
export type NoteDeleteExpectation = Pick<
  NoteItem,
  "client_note_id" | "cloud_id" | "sync_status" | "deleted_at" | "updated_at"
>;

export interface NoteCreateAckResult {
  success: boolean;
  outcome:
    | "synced"
    | "pending"
    | "already-linked"
    | "orphaned"
    | "unresolved"
    | "awaiting-cloud"
    | "conflict";
  note?: NoteItem;
}

export interface NoteCreateAckWriteOptions {
  expectedAuthGeneration?: number;
  settleIfUnchanged?: boolean;
  cloudRevision?: number | null;
  // The server refused the create without writing it (write_applied: false).
  writeRejected?: boolean;
  cloudNote?: NoteCloudText;
  requiresReconciliation?: boolean;
  reconcilePending?: boolean;
  localFolderId?: number | null;
  localSpaceId?: number;
}

// A cloud note row's text fields, as a pull or a write response carries them.
export interface NoteCloudText {
  content?: string | null;
  enhanced_content?: string | null;
  enhancement_prompt?: string | null;
  enhanced_at_content_hash?: string | null;
  enhancement_template_id?: string | null;
  content_state?: "set" | "clear" | null;
  enhanced_content_state?: "set" | "clear" | null;
}

export interface NoteCloudBaseOptions {
  // The user chose Keep on the conflict banner.
  keepLocal?: boolean;
  // The conflicting cloud copy Keep merges against: fields this device never
  // edited take its values.
  cloudNote?: NoteCloudText;
}

export interface NoteUpdateAckResult {
  success: boolean;
  outcome: "synced" | "pending" | "identity-changed";
  changes: number;
  // Present when the ack took the server's copy of a text field.
  note?: NoteItem;
}

export type ShareVisibility = "private" | "link" | "domain" | "invited";

export type NotePermission = "owner" | "editor" | "viewer";

// "space" only appears as the implicit grant of a teamspace note's members.
export type NoteAccessPrincipalType = "user" | "email" | "team" | "space" | "folder" | "workspace";

export interface NoteAccessPrincipal {
  type: NoteAccessPrincipalType;
  id: string | null;
  email: string | null;
  name: string | null;
  image: string | null;
  member_count: number | null;
}

export interface NoteAccessGrant {
  id: string;
  principal: NoteAccessPrincipal;
  permission: Exclude<NotePermission, "owner">;
  source: "direct" | "team" | "space" | "folder" | "workspace";
  inherited: boolean;
  pending: boolean;
  created_at: string;
  updated_at: string;
}

export interface NoteAccessState {
  owner: NoteAccessPrincipal;
  grants: NoteAccessGrant[];
  my_permission: NotePermission;
  can_manage_access: boolean;
  can_manage_inherited_access: boolean;
}

export interface ShareSettings {
  visibility: ShareVisibility;
  token_prefix: string | null;
  domain_allowlist: string[];
  updated_by_user_id: string | null;
  updated_at: string | null;
}

export interface NoteShareInvitation {
  id: string;
  email: string;
  invited_by_user_id: string;
  accepted_at: string | null;
  revoked_at: string | null;
  last_emailed_at: string | null;
  created_at: string;
}

export interface FolderItem {
  id: number;
  name: string;
  is_default: number;
  sort_order: number;
  space_id: number;
  parent_folder_id: number | null;
  created_at: string;
  updated_at: string;
  client_folder_id: string;
  cloud_id: string | null;
  sync_status: "synced" | "pending" | "error";
  deleted_at: string | null;
  // The local account that owns a private folder; NULL for team folders and
  // device-owned ones not yet bound to an account's cloud.
  account_id?: string | null;
  // 1 while a cloud-backed row that left a team space still owes its scope
  // retraction push (D6); cleared when the row settles.
  left_team?: number;
}

export type FolderPushSnapshot = Pick<
  FolderItem,
  | "client_folder_id"
  | "name"
  | "is_default"
  | "sort_order"
  | "space_id"
  | "parent_folder_id"
  | "created_at"
  | "updated_at"
  | "sync_status"
  | "deleted_at"
  | "left_team"
>;

export interface FolderAckResult {
  success: boolean;
  outcome: "synced" | "pending" | "already-linked" | "identity-changed" | "unresolved";
  changes: number;
}

/** A team assigned to a space, as mirrored from GET /api/me/spaces. */
export interface SpaceTeamRef {
  id: string;
  name: string;
  // Explicit team membership role, if any (workspace admins may have none).
  my_role?: "admin" | "member" | null;
  // Per-assignment cap on what the team conveys (space_teams.access): its
  // team admins are space admins only when this is 'admin'. Absent on
  // mirrors written before the API shipped it; those rows are 'admin'.
  access?: "admin" | "member";
}

export interface SpaceItem {
  id: number;
  client_space_id: string;
  cloud_space_id: string | null;
  // Retained only for unambiguous adoption of pre-spaces team rows.
  cloud_team_id?: string | null;
  workspace_id: string | null;
  // A private space's account: one per account and workspace. Null on team
  // spaces and on the signed-out stand-in.
  account_id?: string | null;
  // 1 on the account's default private space once its default workspace is
  // bound. Not the API's is_default on workspaces or teamspaces.
  is_default_private?: number;
  kind: "private" | "team";
  name: string;
  emoji: string | null;
  sort_order: number;
  // Server-computed effective role: direct grant or best role across assigned
  // teams (ws owner/admin ⇒ admin).
  my_role: "admin" | "member" | null;
  // Direct space_members grant, null when access comes only via teams or the
  // workspace role. Absent on mirrors written before the API shipped it.
  my_direct_role?: TeamRole | null;
  // Server-computed permissions for the caller. Absent on mirrors written
  // before the API shipped it; read through spaceCan() so the role fallback applies.
  capabilities?: SpaceCapabilities | null;
  // Server-computed deduped union of direct members and assigned team rosters.
  member_count: number | null;
  teams: SpaceTeamRef[];
  sync_status: "synced" | "pending" | "error";
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

// Why main refused a move: a teamspace note or folder the cloud already has stays there (D31).
export type MoveRefusalCode = "team_row_synced";

export interface NoteMutationResult {
  success: boolean;
  note?: NoteItem;
  error?: string;
  code?: MoveRefusalCode | "AUTH_CONTEXT_CHANGED";
}

export interface WorkspaceScope {
  activeWorkspaceId: string | null;
  defaultWorkspaceId: string | null;
  accountId?: string | null;
}

export interface DictionaryEntryItem {
  id: number;
  account_id?: string | null;
  word: string;
  source: "manual" | "learned";
  created_at: string;
  updated_at: string;
  client_dict_id: string;
  cloud_id: string | null;
  sync_status: "synced" | "pending" | "error";
  deleted_at: string | null;
  // Set once the word was shared into a team list; the row stays live.
  shared_at: string | null;
  // 1 while a local set or clear of shared_at awaits its push.
  shared_at_dirty?: number;
  // 1 on a local tombstone of a moved word whose shared copy went.
  fallback_retired?: number;
}

export interface SnippetEntryItem {
  id: number;
  account_id?: string | null;
  trigger: string;
  replacement: string;
  created_at: string;
  updated_at: string;
  client_snippet_id: string;
  cloud_id: string | null;
  sync_status: "synced" | "pending" | "error";
  deleted_at: string | null;
}

export type WorkspaceRole = "owner" | "admin" | "member";

// Server-computed permissions, snake_case as sent by the API.
export interface WorkspaceCapabilities {
  manage_members: boolean;
  manage_teams: boolean;
  create_spaces: boolean;
  manage_settings: boolean;
  manage_billing: boolean;
  delete_workspace: boolean;
  transfer_ownership: boolean;
  leave: boolean;
  // The one plan gate a capability reflects: it tells a paywall from a missing permission.
  // Absent from an older API or a cache written before it, which reads as allowed.
  create_teams?: boolean;
  // Owners and admins upgrade or change the workspace's plan; `manage_billing` (the owner) still
  // gates the portal. Absent from APIs that predate one plan per workspace.
  upgrade_workspace?: boolean;
}

export interface SpaceCapabilities {
  edit_notes: boolean;
  manage_members: boolean;
  manage_settings: boolean;
  leave: boolean;
}

// Who to ask for access to a space: its admins, as GET /api/workspaces/:id/spaces lists them.
export interface SpaceAdminContact {
  user_id: string;
  name: string | null;
  email: string;
  image: string | null;
}

// A row of the workspace's space directory, which lists spaces the caller may not be in (yet).
export interface WorkspaceSpace {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  emoji: string | null;
  member_count: number;
  teams: { id: string; name: string; access?: TeamRole }[];
  // Everything below is absent from an older API.
  is_default?: boolean;
  is_open?: boolean;
  admins?: SpaceAdminContact[];
  my_role?: TeamRole | null;
  my_direct_role?: TeamRole | null;
  capabilities?: SpaceCapabilities | null;
  can_join?: boolean;
  // The caller is the only admin, so leaving or demoting themselves is refused.
  sole_admin?: boolean;
}

export interface SpaceInvitation {
  id: string;
  email: string;
  role: TeamRole;
  /** The role accepting gives across the workspace. An older API leaves it out. */
  workspace_role?: TeamRole;
  expires_at: string;
  created_at: string;
}

export interface Workspace {
  id: string;
  name: string;
  slug: string;
  created_by_user_id: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  plan: string;
  status: string;
  // "members": one plan for everyone, billed per member. "seats": seats bought and handed out
  // (Business and Enterprise before one plan per workspace). Absent from older APIs, which read as
  // "seats" with today's views.
  billing_model?: "seats" | "members";
  trial_ends_at: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  seats: number;
  // Optional: absent from API responses that predate unified billing.
  seats_used?: number;
  // Absent before API release 4.
  seat_limit?: number;
  created_at: string;
  updated_at: string;
  role: WorkspaceRole;
  is_billable?: boolean;
  billing_manager?: string | null;
  // Absent before API release 4.
  billing_manager_email?: string | null;
  member_count?: number;
  invitation_count?: number;
  // Absent on API responses that predate capabilities; read through workspaceCan().
  capabilities?: WorkspaceCapabilities;
  has_subscription?: boolean;
  // The caller's own default workspace (only the account it was made for sees true).
  is_default: boolean;
  // Some account's default workspace, the caller's or another member's.
  is_account_default: boolean;
  // Absent on API responses that predate workspace icons.
  icon_url?: string | null;
  // Email domains opted in to discover this workspace. Absent on older APIs (reads as []).
  discoverable_domains?: string[];
  // Enterprise "Require SSO", set in the admin console. Absent on older APIs.
  require_sso?: boolean;
}

export interface OwnedMemberContent {
  user_id: string;
  owned_notes: number;
  owned_spaces: number;
}

export interface MemberRemovalPreview {
  members: OwnedMemberContent[];
  already_removed: string[];
  transfer_required: boolean;
  can_wipe_devices?: boolean;
}

export interface MemberRemovalResult {
  removed: string[];
  already_removed: string[];
  transferred: { to: string; notes: number; spaces: number } | null;
}

export type InvitationBatchStatus =
  "invited" | "invalid_email" | "already_member" | "already_invited" | "directory_required";

export interface InvitationBatchResult {
  results: Array<{
    email: string;
    status: InvitationBatchStatus;
    email_sent?: boolean;
    /** With already_invited: that invitation now carries what the request named. Older APIs leave it out. */
    grants_added?: boolean;
  }>;
}

export interface MemberTeamRef {
  id: string;
  name: string;
}

export interface WorkspaceMember {
  user_id: string;
  role: WorkspaceRole;
  is_billable?: boolean;
  joined_at: string;
  email: string;
  name: string | null;
  image: string | null;
  teams?: MemberTeamRef[]; // absent from APIs before release 3
}

export type TeamRole = "admin" | "member";

export interface TeamCapabilities {
  manage_members: boolean;
  manage_settings: boolean;
  leave: boolean;
}

export interface Team {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string | null;
  emoji?: string | null;
  created_at: string;
  updated_at: string;
  member_count?: number;
  // Everything below is absent from an older API.
  directory_synced?: boolean;
  my_role?: TeamRole | null;
  my_direct_role?: TeamRole | null;
  capabilities?: TeamCapabilities;
  // The caller is the only admin, so leaving or stepping down is refused.
  sole_admin?: boolean;
  spaces?: { id: string; name: string; emoji: string | null; access: TeamRole }[];
}

export interface TeamInvitation {
  id: string;
  email: string;
  workspace_role: "admin" | "member";
  expires_at: string;
  created_at: string;
}

export interface WorkspaceGuestNote {
  id: string;
  title: string | null;
  permission: "viewer" | "editor";
  visibility: "link" | "domain" | "invited";
}

export interface WorkspaceGuest {
  email: string;
  name: string | null;
  image: string | null;
  notes: WorkspaceGuestNote[];
}

export interface GuestRemoval {
  removed: string[];
  not_found: string[];
  skipped_members: string[];
  link_shared_note_ids: string[];
}

export interface TeamMember {
  user_id: string;
  role: TeamRole;
  joined_at: string;
  email: string;
  name: string | null;
  image: string | null;
}

export interface WorkspaceInvitation {
  id: string;
  email: string;
  workspace_role: WorkspaceRole;
  team_ids: string[];
  invited_by_user_id: string;
  expires_at: string;
  created_at: string;
  accepted_at: string | null;
  revoked_at: string | null;
}

export interface JoinableMember {
  name: string | null;
  email: string;
  image: string | null;
}

/**
 * A workspace the signed-in user can act on, from GET /api/me/joinable.
 * `source` is why they can see it, `mode` is what the button does: a direct
 * invitation joins, while a company-domain match only earns the right to ask
 * an admin. Enterprise SSO and SCIM provision through the SSO callback.
 */
export interface JoinableWorkspace {
  source: "invitation" | "domain";
  mode: "join" | "request";
  request_state: "none" | "pending";
  invitation_id: string | null;
  workspace_id: string;
  workspace_name: string;
  workspace_slug: string;
  icon_url?: string | null;
  matched_domain?: string | null;
  role: WorkspaceRole;
  member_count: number;
  members: JoinableMember[];
  inviter_name: string | null;
  inviter_email: string | null;
}

export interface WorkspaceJoinRequest {
  id: string;
  user_id: string;
  name: string | null;
  email: string;
  image: string | null;
  created_at: string;
}

export interface InvitationPreview {
  id: string;
  email: string;
  workspace_role: WorkspaceRole;
  team_ids: string[];
  /** Live spaces the invite grants directly; absent from APIs that predate space grants. */
  space_names?: string[];
  expires_at: string;
  workspace_id: string;
  workspace_name: string;
  workspace_slug: string;
  inviter_name: string | null;
  inviter_email: string | null;
}

export interface WorkspaceApiKey {
  id: string;
  name: string;
  key_prefix: string;
  scopes: string[];
  last_used_at: string | null;
  expires_at: string | null;
  created_at: string;
  created_by_user_id: string | null;
  description: string | null;
}

export interface NewWorkspaceApiKey extends WorkspaceApiKey {
  key: string;
}

export interface TemplateSection {
  heading: string;
  instruction: string;
}

/** A template writes the AI summary; an action edits it or answers in the note chat. */
export type ActionKind = "template" | "action";
export type ActionOutput = "summary" | "chat";

export interface ActionItem {
  id: number;
  /** Stable across devices: a built-in's translation key, otherwise a UUID. */
  client_id: string;
  kind: ActionKind;
  name: string;
  description: string;
  /** A template's context, or an action's instructions. */
  prompt: string;
  sections: TemplateSection[] | null;
  output: ActionOutput | null;
  icon: string;
  is_builtin: number;
  sort_order: number;
  translation_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface GpuDevice {
  index: number;
  uuid: string;
  name: string;
  vramMb: number;
}

export interface GpuInfo {
  hasNvidiaGpu: boolean;
  gpuName?: string;
  driverVersion?: string;
  vramMb?: number;
  computeCap?: number;
  /** Whether the card meets the shipped CUDA build's minimum compute capability. */
  cudaSupported?: boolean;
}

export interface CudaWhisperStatus {
  downloaded: boolean;
  downloading: boolean;
  path: string | null;
  gpuInfo: GpuInfo;
  /** CUDA fell back to CPU on this machine and stays off until retried. */
  gpuFailed?: boolean;
  /** The whisper-server error line saved with that failure; null when none was readable. */
  gpuFailReason?: string | null;
  /** The pack the GPU card describes: the one every whisper start picks, else
   * an installed pack that failed (#1736). At most one pack reports true. */
  inUse?: boolean;
  /** An older release installed the pack and this version can't use it. */
  needsUpdate?: boolean;
  /** The bundled whisper-server is itself a GPU build and runs on the GPU, so no pack is offered. */
  bundledGpu?: boolean;
}

export interface VulkanWhisperStatus {
  downloaded: boolean;
  downloading: boolean;
  vulkan: VulkanGpuResult;
  hasNvidiaGpu: boolean;
  /** Vulkan fell back to CPU on this machine and stays off until retried. */
  gpuFailed?: boolean;
  /** The whisper-server error line saved with that failure; null when none was readable. */
  gpuFailReason?: string | null;
  /** The pack the GPU card describes: the one every whisper start picks, else
   * an installed pack that failed (#1736). At most one pack reports true. */
  inUse?: boolean;
  /** An older release installed the pack and this version can't use it. */
  needsUpdate?: boolean;
  /** The bundled whisper-server is itself a GPU build and runs on the GPU, so no pack is offered. */
  bundledGpu?: boolean;
}

export interface WhisperServerStatus {
  available: boolean;
  running: boolean;
  port: number | null;
  hostname: string;
  isRemote: boolean;
  modelPath: string | null;
  modelName: string | null;
  gpuBackend: "cuda" | "vulkan" | null;
  /** True only when the running server is actually using a local GPU backend. */
  gpuAccelerated: boolean;
}

export interface WhisperCheckResult {
  installed: boolean;
  working: boolean;
  error?: string;
}

export interface WhisperModelResult {
  success: boolean;
  model: string;
  downloaded: boolean;
  filesPresent?: boolean;
  size_mb?: number;
  error?: string;
  code?: string;
  isDownloading?: boolean;
  isInstalling?: boolean;
  downloadProgress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
}

export interface SecretSaveResult {
  success: boolean;
  code?: string;
  version?: number;
}

export interface WhisperModelDeleteResult {
  success: boolean;
  model: string;
  deleted: boolean;
  freed_bytes?: number;
  freed_mb?: number;
  code?: string;
  error?: string;
}

export interface WhisperModelsListResult {
  success: boolean;
  models: WhisperModelResult[];
  cache_dir: string;
}

export interface FFmpegAvailabilityResult {
  available: boolean;
  path?: string;
  error?: string;
}

export interface AudioDiagnosticsResult {
  platform: string;
  arch: string;
  resourcesPath: string | null;
  isPackaged: boolean;
  ffmpeg: { available: boolean; path: string | null; error: string | null };
  whisperBinary: { available: boolean; path: string | null; error: string | null };
  whisperServer: { available: boolean; path: string | null };
  modelsDir: string;
  models: string[];
}

export type SystemAudioMode = "native" | "loopback" | "portal" | "unsupported";
export type SystemAudioStrategy =
  "native" | "loopback" | "pipewire-loopback" | "wasapi-loopback" | "unsupported";

// Where a meeting recording started from and why it stopped, for the local audit log.
export type MeetingStartSource =
  "hotkey" | "tray" | "pill" | "prompt" | "calendar-join" | "record-button" | "new-note";
export type MeetingStopReason = "user" | "auto-end" | "policy" | "account-change" | "error";

export interface MeetingSystemAudioInterruption {
  systemAudioStrategy: SystemAudioStrategy;
  reason: "no_audio_delivered" | "device_invalidated" | "gone_quiet" | "loopback_takeover_failed";
  recovering: boolean;
}

export interface SystemAudioAccessResult {
  granted: boolean;
  status: "granted" | "denied" | "not-determined" | "restricted" | "unknown" | "unsupported";
  mode: SystemAudioMode;
  supportsPersistentGrant?: boolean;
  supportsPersistentPortalGrant?: boolean;
  supportsNativeCapture?: boolean;
  supportsOnboardingGrant?: boolean;
  requiresRuntimeSharePrompt?: boolean;
  strategy?: SystemAudioStrategy;
  restoreTokenAvailable?: boolean;
  portalVersion?: number | null;
  error?: string;
}

export interface ScreenRecordingAccessResult {
  granted: boolean;
  status: "granted" | "denied" | "not-determined" | "restricted" | "unknown" | "unsupported";
  supported: boolean;
  /** macOS only: granted mid-session, so capture stays broken until the app relaunches. */
  needsRelaunch?: boolean;
}

export type CloudReasonPurpose = "cleanup" | "assistant" | "translation" | "noteFormatting";

// Hosted STT's audio language estimate, reported for the backend's per-user gate.
export interface HostedSttLanguageRoutingTelemetry {
  version: 1;
  mode: "shadow" | "supported-0.30" | "supported-0.10";
  auto: boolean;
  eligible: boolean;
  analyzedSeconds: number | null;
  topLanguage: string | null;
  topScore: number | null;
  supportedScore: number | null;
  legacyFallback: boolean;
  top05Fallback: boolean;
  candidate030: boolean | null;
  candidate010: boolean | null;
  selectedFallback: boolean;
  fallbackAvailable: boolean;
}
export interface HostedSttCleanupTelemetry {
  status: "complete" | "fallback" | "skipped";
  model?: string;
  processingMs?: number;
  queueMs?: number;
  firstTextMs?: number;
  inputTokens?: number;
  outputTokens?: number;
}
export interface HostedSttTelemetry {
  hostedSttLanguageRouting?: HostedSttLanguageRoutingTelemetry;
  hostedSttCleanup?: HostedSttCleanupTelemetry;
}

export interface SttDetectedLanguageFields {
  sttDetectedLanguage?: string;
  sttDetectedLanguageConfidence?: number;
  sttDetectedLanguageAudioSeconds?: number;
  sttDetectedLanguageStatus?: "detected" | "unknown";
}

export interface ScreenContextActiveWindow {
  appName?: string;
  windowTitle?: string;
  urlHost?: string;
}

export interface ScreenContextImage {
  mediaType: string;
  /** Base64 image bytes, no data-URL prefix. */
  data: string;
  elementSummary?: string;
  activeWindow?: ScreenContextActiveWindow;
}

export type ReleaseNotes = string | Array<{ version: string; note: string | null }> | null;

export interface UpdateCheckResult {
  code?: string;
  updateAvailable: boolean;
  version?: string;
  releaseDate?: string;
  files?: any[];
  releaseNotes?: ReleaseNotes;
  message?: string;
}

export interface UpdateStatusResult {
  /** null while no verdict allows updates. */
  updateMode?: import("./policy").UpdateMode | null;
  policyReady?: boolean;
  /** The policy lookup failed with no verdict held; a check retries it. */
  policyUnavailable?: boolean;
  effectiveAutoUpdatesEnabled?: boolean;
  stagedUpdate?: boolean;
  updateAvailable: boolean;
  updateDownloaded: boolean;
  isDevelopment: boolean;
  isSupported: boolean;
}

export interface UpdateInfoResult {
  version?: string;
  releaseDate?: string;
  releaseNotes?: ReleaseNotes;
  files?: any[];
}

export interface UpdateResult {
  code?: string;
  /** The user kept the app open to save changes. */
  cancelled?: boolean;
  success: boolean;
  message: string;
}

export interface AppVersionResult {
  version: string;
}

export interface WhisperDownloadProgressData {
  type: "progress" | "verifying" | "installing" | "complete" | "error";
  model: string;
  percentage?: number;
  downloaded_bytes?: number;
  total_bytes?: number;
  error?: string;
  code?: string;
  result?: any;
  sequence?: number;
}

export interface LocalModelDownloadStatus {
  modelType: "whisper" | "parakeet" | "llm";
  modelId: string;
  phase: "downloading" | "verifying" | "installing";
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  sequence: number;
}

export interface ParakeetCheckResult {
  runtimes?: { offline: boolean; online: boolean };
  cohereOnnxSupported?: boolean;
  installed: boolean;
  working: boolean;
  supported?: boolean;
  path?: string;
  code?: string;
  message?: string;
  minimumMacOSVersion?: string;
}

export interface ParakeetModelResult {
  success: boolean;
  model: string;
  downloaded: boolean;
  filesPresent?: boolean;
  path?: string;
  size_bytes?: number;
  size_mb?: number;
  error?: string;
  code?: string;
  isDownloading?: boolean;
  isInstalling?: boolean;
  downloadProgress?: number;
  downloadedBytes?: number;
  totalBytes?: number;
}

export interface ParakeetModelDeleteResult {
  success: boolean;
  model: string;
  deleted: boolean;
  freed_bytes?: number;
  freed_mb?: number;
  code?: string;
  error?: string;
}

export interface ParakeetModelsListResult {
  success: boolean;
  models: ParakeetModelResult[];
  cache_dir: string;
}

export interface ParakeetDownloadProgressData {
  type: "progress" | "verifying" | "installing" | "complete" | "error";
  model: string;
  percentage?: number;
  downloaded_bytes?: number;
  total_bytes?: number;
  error?: string;
  code?: string;
  sequence?: number;
}

export interface ParakeetTranscriptionResult {
  success: boolean;
  text?: string;
  message?: string;
  error?: string;
}

export interface ParakeetDiagnosticsResult {
  platform: string;
  arch: string;
  resourcesPath: string | null;
  isPackaged: boolean;
  sherpaOnnx: { available: boolean; path: string | null };
  coreMl?: { available: boolean; path: string | null };
  cohereOnnx?: { available: boolean };
  modelsDir: string;
  models: string[];
}

export interface YdotoolStatus {
  isLinux: boolean;
  isWayland: boolean;
  hasYdotool: boolean;
  hasYdotoold: boolean;
  hasWtype: boolean;
  hasWlCopy: boolean;
  daemonRunning: boolean;
  hasService: boolean;
  hasUinput: boolean;
  hasUdevRule: boolean;
  hasGroup: boolean;
  isNixOS: boolean;
  isKde: boolean;
  isWlroots: boolean;
  isCosmic: boolean;
  requiresWlCopy: boolean;
}

export interface PasteToolsResult {
  platform: "darwin" | "win32" | "linux";
  available: boolean;
  method: string | null;
  requiresPermission: boolean;
  isWayland?: boolean;
  xwaylandAvailable?: boolean;
  terminalAware?: boolean;
  hasNativeBinary?: boolean;
  hasUinput?: boolean;
  hasWtype?: boolean;
  isWlroots?: boolean;
  isCosmic?: boolean;
  wlCopyMissing?: boolean;
  tools?: string[];
  recommendedInstall?: string;
}

export type GpuBackend = "vulkan" | "cpu" | "metal" | null;

export interface ControlWarmupPrompt {
  messages: { role: "system" | "user"; content: string }[];
  tools: {
    type: "function";
    function: { name: string; description?: string; parameters: unknown };
  }[];
  chat_template_kwargs?: { enable_thinking: false } | { reasoning_effort: string };
  think?: false;
}

export interface LlamaServerStatus {
  available: boolean;
  running: boolean;
  port: number | null;
  modelPath: string | null;
  modelName: string | null;
  backend: GpuBackend;
  gpuAccelerated: boolean;
  gpuFailed: boolean;
  gpuFailReason: string | null;
}

export interface VulkanGpuResult {
  available: boolean;
  deviceName?: string;
  reason?: string;
  error?: string;
}

export interface ComputerProfile {
  platform: "darwin" | "win32" | "linux";
  arch: string; // process.arch
  name: string | null; // "MacBook Pro", "Dell XPS 13 9310"; null = use the generic name
  formFactor: "laptop" | "desktop";
  processorName: string; // "Apple M5 Pro", "Intel Core i5-1235U"
  appleChip: { generation: number; tier: "" | "Pro" | "Max" | "Ultra" } | null;
  memoryGb: number; // installed GB: a Mac's own figure, Windows' modules, else snapped from usable; 0 = unread
  graphicsName: string | null; // null on Apple chips (UI shows "Built into chip")
  // Highest-VRAM Vulkan-vendor GPU read from the OS (may be a low-VRAM iGPU on Windows); gate on vramMb, not presence
  gpu: { name: string; vramMb: number | null } | null;
  parakeetSupported: boolean; // getParakeetCapability().supported (macOS 15.5 rule)
  systemLanguages: string[]; // preferred system languages, as tags, e.g. ["pt-BR", "en-US"]
}

/** What onboarding's local setup downloads: a speech model, a text model or the graphics pack. */
export type LocalSetupDownloadKind = "whisper" | "parakeet" | "llm" | "llamaVulkan";

/** Free space where local models download, and the room each download kind reserves. */
export interface LocalSetupSpace {
  availableBytes: number;
  /** The room each kind reserves while it downloads and unpacks (main's disk checks). */
  factors: Record<LocalSetupDownloadKind, number>;
}

export interface LlamaVulkanStatus {
  supported: boolean;
  downloaded: boolean;
  needsUpdate?: boolean;
  downloading?: boolean;
  error?: string;
}

export interface LlamaVulkanDownloadProgress {
  downloaded: number;
  total: number;
  percentage: number;
}

export interface LocalLLMModelStatus extends ModelDefinition {
  providerId?: string;
  providerName?: string;
  isDownloaded: boolean;
  isDownloading: boolean;
  downloadProgress: number;
  downloadedSize: number;
  totalSize: number;
  path: string | null;
}

export type LocalLLMDownloadProgressEvent =
  | {
      type?: "progress";
      modelId: string;
      progress: number;
      downloadedSize: number;
      totalSize: number;
      sequence?: number;
    }
  | {
      type: "complete";
      modelId: string;
      progress: 100;
      downloadedSize?: number;
      totalSize?: number;
      sequence?: number;
    }
  | {
      type: "error";
      modelId: string;
      error: string;
      code?: string;
      details?: unknown;
      sequence?: number;
    };

export interface ConversationPreview {
  device_only?: number;
  id: number;
  account_id?: string | null;
  title: string;
  created_at: string;
  updated_at: string;
  archived_at?: string | null;
  cloud_id?: string | null;
  client_conversation_id?: string;
  sync_status?: "synced" | "pending" | "error";
  deleted_at?: string | null;
  // Computed for sync lookups while the parent folder delete is unresolved.
  folder_delete_pending?: number;
  message_count: number;
  last_message?: string | null;
  last_message_role?: "user" | "assistant" | "system" | null;
  /** Set on a fork once the chat it was copied from is on this device. */
  parent_conversation_id?: number | null;
  /** The note the chat was started from, joined in by the Chat list queries. */
  note_id?: number | null;
  note_title?: string | null;
  note_deleted_at?: string | null;
  /** That note's space, for the Chat list's workspace scope. */
  note_space_id?: number | null;
}

export interface AgentMessageRow {
  id: number;
  conversation_id: number;
  role: "user" | "assistant" | "system";
  content: string;
  metadata?: string;
  created_at: string;
}

export interface AgentConversationWithMessages {
  device_only?: number;
  space_id?: number | null;
  folder_id?: number | null;
  note_space_id?: number | null;
  note_deleted_at?: string | null;
  id: number;
  title: string;
  note_id?: number | null;
  /** Main's live ownership claim; never stored or uploaded. */
  has_active_turn?: boolean;
  archived_at?: string;
  cloud_id?: string | null;
  client_conversation_id?: string | null;
  cloud_create_attempted?: number;
  created_at: string;
  updated_at: string;
  parent_conversation_id?: number | null;
  /** The parent's client id, which every device shares. */
  parent_client_conversation_id?: string | null;
  /** Text the fork was made from, sent as context with its next request. */
  fork_context?: string | null;
  /** The parent's title, while the parent still exists. */
  parent_title?: string | null;
  /** How many of a fork's first messages it copied from its parent. */
  fork_message_count?: number | null;
  messages: AgentMessageRow[];
}

export interface ConversationCreateSnapshot {
  client_conversation_id?: string | null;
  title: string;
  updated_at: string;
  message_count: number;
}

export interface ConversationCreateAckResult {
  success: boolean;
  outcome: "synced" | "changed" | "already-linked" | "delete-pending" | "orphaned" | "unresolved";
  cloud_id?: string | null;
}

export interface CloudRowWriteOptions {
  newKeyIfTaken?: boolean;
}

// Main refused a sync write because the sign-in that read or fetched it was
// replaced.
export interface StaleSyncWrite {
  success: false;
  changes: 0;
  stale: true;
}

export interface PrivatePlacementBackupCandidates {
  notes: string[];
  folders: string[];
}

export interface PrivatePlacementBackupRow {
  id: number;
  cloud_id: string;
  client_id: string;
  workspace_id: string;
}

export type OnboardingDemoKind = "dictation" | "assistant";
/**
 * "partial" streams the transcript, "processing" carries the final transcript,
 * "replying" streams the assistant demo's reply, and "level" mirrors the
 * microphone level while listening.
 */
export type OnboardingDemoStatus =
  "listening" | "level" | "processing" | "partial" | "replying" | "success" | "error";
export interface OnboardingDemoEvent {
  demoId: string;
  kind: OnboardingDemoKind;
  status: OnboardingDemoStatus;
  text?: string;
  message?: string;
  /** Tool the assistant is running while it replies (a tool registry name). */
  tool?: string;
  /** Microphone input level, 0..1, on "level" events. */
  level?: number;
}

/**
 * What the agent window shows: the pill, the composer above it, the modal, or
 * (standalone) a card the turn waits on, above the compact pill.
 */
export type AgentWindowLayout = "pill" | "typing" | "standalone" | "modal";

/** The agent window's voice take, which keeps dictation off the microphone while recording. */
export type AgentVoiceState = "idle" | "recording" | "transcribing";

export interface AnnotateTarget {
  id: string;
  label: string;
  shortLabel: string;
  sublabel: string;
  running: boolean;
  variant: "cli" | "desktop" | "web" | "ide" | "app" | "assistant" | "clipboard";
  deliveryMode:
    | "image-then-text"
    | "path-and-text"
    | "open-url-clipboard"
    | "assistant-direct"
    | "clipboard-only";
}

/**
 * The app a capture was taken over. `contextKey` stands for the page host, which
 * never leaves the main process: a stable digest, or null outside a browser page.
 */
export interface AnnotateSourceContext {
  appName: string | null;
  bundleId: string | null;
  contextKey: string | null;
}

export type AnnotateSessionMode = "deliver" | "assistant-attach";

export interface AnnotateOpenPayload {
  sessionId: string;
  mode?: AnnotateSessionMode;
  screenshot: {
    dataUrl: string;
    width: number;
    height: number;
    scaleFactor: number;
    displayBounds: { x: number; y: number; width: number; height: number };
  };
  targets: AnnotateTarget[];
  sourceContext: AnnotateSourceContext;
  initialTargetId?: string;
  initialNote?: string;
  initialNewChat?: boolean;
  /** True when Voice Assistant is actively recording during assistant-attach mode. */
  agentRecording?: boolean;
  /** True when the compact Voice Assistant recording pill is elevated above the crop overlay. */
  agentPillElevated?: boolean;
  /** Bottom clearance in CSS pixels to keep the floating action bar above the elevated pill. */
  agentPillClearancePx?: number;
  /** Top inset in CSS pixels to keep top-anchored overlay HUD clear of the macOS notch and top bars. */
  topInsetPx?: number;
}

export interface AnnotateAssistantAttachment {
  captureId: string;
  image: string;
  mediaType: string;
  width: number;
  height: number;
  annotated: boolean;
  cropMode: "full" | "region";
  manual: true;
}

export interface AnnotateAssistantAttachResult {
  success: boolean;
  cancelled?: boolean;
  error?: string;
  /** True when the user pressed the Voice Assistant hotkey while cropping to attach and submit in one step. */
  submitVoice?: boolean;
  attachment?: AnnotateAssistantAttachment;
}

export interface AnnotateSendToAppPayload {
  captureId?: string | null;
  target: string;
  prompt?: string;
  autoSubmit?: boolean;
  newChat?: boolean;
  includeScreenshot?: boolean;
}

export interface AnnotateSendToAppResult extends Omit<AnnotateDeliveryResult, "targetLabel"> {
  awaitingSelection?: boolean;
  deliveredVia?: "attached_capture" | "text_only";
  targetId?: string | null;
  targetLabel?: string | null;
  availableTargets?: string[];
}

export interface AnnotateStrokeSummary {
  tool: "circle" | "box" | "arrow";
  color: string;
  bounds: { x: number; y: number; width: number; height: number };
}

export interface AnnotateSubmitPayload {
  sessionId: string;
  pngBase64: string;
  width?: number;
  height?: number;
  cropMode?: "full" | "region";
  annotated?: boolean;
  fullPngBase64?: string;
  fullWidth?: number;
  fullHeight?: number;
  annotations?: AnnotateStrokeSummary[];
  transcript: string;
  targetId: string;
  autoSubmit: boolean;
  newChat?: boolean;
  saveCapture?: boolean;
  retentionDays?: number;
}

export interface AnnotateDeliveryResult {
  success: boolean;
  sessionEnded?: boolean;
  delivered?: boolean;
  autoSubmitted?: boolean;
  fallbackCopied?: boolean;
  mode?: string;
  targetLabel?: string;
  filePath?: string;
  captureId?: number;
  transcript?: string;
  reason?: string;
  error?: string;
}

/** A conversational wake-word command, sent from the dictation window to the agent window. */
export interface AgentWindowCommand {
  text: string;
  /** Where the command's text inference was routed when it was spoken (`inferenceRoutingKey`). */
  inferenceRoute?: string;
  /** The originating workspace when the command was spoken, checked again before dispatch. */
  workspaceId?: string | null;
  /** Base64 screenshot without a data-URL prefix. */
  attachment: {
    screenRoute?: string;
    image: string;
    mediaType: string;
    captureId?: string;
    width?: number;
    height?: number;
    annotated?: boolean;
    cropMode?: "full" | "region";
    manual?: boolean;
  } | null;
  /** Text selected in another app when the command was spoken. */
  selectedContext: { text: string; source: "external" } | null;
  /** When the command was spoken (ISO), so main can refuse it after an account change. */
  spokenAt?: string;
}

export interface ReferralItem {
  id: string;
  email: string;
  name: string | null;
  status: "pending" | "completed" | "rewarded";
  created_at: string;
  first_payment_at: string | null;
}

declare global {
  interface Window {
    commitHeldSpaceDeletes?: () => Promise<void>;
    /** False when something isn't stored. */
    savePendingNoteEdits?: () => Promise<boolean>;
    /** Flushes pending saves for a note (or all notes) and reports whether failed writes remain. */
    settleNoteSaves?: (noteId?: number) => Promise<boolean>;
    saveLiveTranscript?: () => Promise<boolean>;
    electronAPI: {
      // Basic window operations
      setOnboardingWindowMode?: (
        mode: "compact" | "expanded" | "local-setup" | "restore"
      ) => Promise<boolean>;
      setOnboardingActive?: (active: boolean) => Promise<boolean>;
      openPermissionGuide?: (state: PermissionGuideState) => Promise<boolean>;
      closePermissionGuide?: () => Promise<boolean>;
      getPermissionGuideState?: () => Promise<PermissionGuideState | null>;
      permissionGuideAction?: (action: PermissionGuideAction) => void;
      startPermissionGuideDrag?: (
        target: Pick<PermissionGuideState, "sessionId" | "permission">
      ) => void;
      onPermissionGuideState?: (callback: (state: PermissionGuideState) => void) => () => void;
      onPermissionGuideAction?: (callback: (action: PermissionGuideAction) => void) => () => void;
      agentWindowReady?: () => void;
      agentWindowSetPointerOverContent?: (over: boolean) => void;
      /** Bounds for a layout, and keyboard focus for typing in it. */
      agentWindowSetLayout?: (request: {
        layout: AgentWindowLayout;
        focus: boolean;
        /** standalone only: the card's measured height. */
        contentHeight?: number;
        /** pill only: the wider pill that reads "Waiting for answer". */
        wide?: boolean;
        /** A voice call's pill and the cards above it; its transcript is the typed modal. */
        call?: boolean;
      }) => Promise<boolean>;
      agentWindowHide?: () => Promise<boolean>;
      agentWindowSetDragging?: (dragging: boolean) => void;
      /** A new request: its Slack posts go to the conversation the latest press was over. */
      agentWindowRequestStarted?: () => void;
      /** False refuses a recording while dictation is using the microphone. */
      agentWindowSetVoiceState?: (state: AgentVoiceState, attempt: string) => Promise<boolean>;
      openAgentWindow?: () => Promise<boolean>;
      submitAgentCommand?: (command: AgentWindowCommand) => Promise<boolean>;
      /** `external`: the press came from another app, whose selection may be captured. */
      onAgentWindowHotkey?: (callback: (payload: { external: boolean }) => void) => () => void;
      onAgentWindowOpen?: (
        callback: (payload: { layout: AgentWindowLayout }) => void
      ) => () => void;
      annotateWindowReady?: () => void;
      annotateWindowFrameReady?: (sessionId: string) => void;
      annotateWindowSetVoiceState?: (state: AgentVoiceState, attempt: string) => Promise<boolean>;
      annotateWindowCancel?: () => Promise<boolean>;
      annotateWindowSubmit?: (payload: AnnotateSubmitPayload) => Promise<AnnotateDeliveryResult>;
      annotateOpenForAssistant?: () => Promise<AnnotateAssistantAttachResult>;
      annotateClearAttachedCapture?: (captureId?: string | null) => Promise<boolean>;
      annotateSendToApp?: (payload: AnnotateSendToAppPayload) => Promise<AnnotateSendToAppResult>;
      getSavedCapturesCount?: () => Promise<number>;
      deleteAllSavedCaptures?: () => Promise<{ success: boolean; deleted: number }>;
      onSavedCapturesChanged?: (callback: () => void) => () => void;
      onAnnotateWindowOpen?: (callback: (payload: AnnotateOpenPayload) => void) => () => void;
      onAnnotateWindowConfirm?: (callback: () => void) => () => void;
      onAnnotateWindowDismiss?: (callback: () => void) => () => void;
      onAgentWindowCommand?: (callback: (command: AgentWindowCommand) => void) => () => void;
      onAgentWindowDismiss?: (callback: () => void) => () => void;
      /** The dictation window's view of the agent's microphone: no dictation starts while it records. */
      onAgentRecordingChanged?: (callback: (recording: boolean) => void) => () => void;
      /** A global Esc for the window that registered it, while it records. */
      registerCancelHotkey?: (key: string) => Promise<unknown>;
      unregisterCancelHotkey?: () => Promise<{ success: boolean }>;
      onCancelHotkeyPressed?: (callback: () => void) => () => void;
      verifySystemAudioAccess?: () => Promise<SystemAudioAccessResult>;
      beginOnboardingDemo?: (session: { id: string; kind: OnboardingDemoKind }) => Promise<boolean>;
      endOnboardingDemo?: (id: string) => Promise<boolean>;
      stopOnboardingDemo?: (id: string) => Promise<boolean>;
      publishOnboardingDemoEvent?: (event: Omit<OnboardingDemoEvent, "demoId">) => Promise<boolean>;
      onOnboardingDemoEvent?: (callback: (event: OnboardingDemoEvent) => void) => () => void;
      testProviderConnection?: (config: {
        scope: "transcription" | "reasoning";
        provider: string;
        apiKey?: string;
        headers?: { name: string; value: string }[];
        baseUrl?: string;
        model?: string;
        clientId?: string;
        clientSecret?: string;
        environment?: string;
        tenant?: string;
      }) => Promise<{
        success: boolean;
        error?: string;
        errorCode?: string;
        status?: number;
        /** The provider gave no verdict (busy, down, unreachable); the setup may be used. */
        unverified?: boolean;
      }>;
      pasteText: (
        text: string,
        options?: {
          fromStreaming?: boolean;
          restoreClipboard?: boolean;
          allowClipboardFallback?: boolean;
          /** Paste exactly this text: no smart spacing, no AutoLearn. */
          raw?: boolean;
        }
      ) => Promise<
        | {
            success: true;
            pasted: boolean;
            reason?:
              "modifiers-held" | "accessibility-missing" | "wl-copy-missing" | "wl-copy-failed";
            targetAppName?: string;
            appControlScoped?: boolean;
          }
        | {
            success: false;
            pasted: false;
            code: "ACCESSIBILITY_PERMISSION_REQUIRED";
            clipboardCopied: true;
            targetAppName?: string;
          }
      >;
      captureSelectedText?: (options?: {
        probeEditable?: boolean;
        /** Fall back to a synthetic copy on macOS when AX reports an empty selection. */
        fallbackToClipboard?: boolean;
        /** Read the app in front now rather than the one the hotkey was pressed over. */
        refreshTarget?: boolean;
        /** Skip reading selection/caret when only refreshing the frontmost app target. */
        readSelection?: boolean;
      }) => Promise<
        | {
            status: "selected";
            sessionId: string;
            text: string;
            characterCount: number;
          }
        | {
            /** A writable field has the caret, with nothing selected: an answer can be typed there. */
            status: "editable";
            sessionId: string;
          }
        | {
            status: "none" | "unavailable" | "target_changed" | "too_large";
            code?: string;
            characterCount?: number;
            maxCharacters?: number;
          }
      >;
      cancelSelectionEdit?: (sessionId: string) => Promise<void>;
      replaceSelectedText?: (
        sessionId: string,
        text: string,
        options?: { restoreClipboard?: boolean; allowClipboardFallback?: boolean }
      ) => Promise<{
        success: boolean;
        code?:
          | "invalid_replacement"
          | "session_expired"
          | "cancelled"
          | "target_changed"
          | "selection_unavailable"
          | "selection_changed"
          | "paste_failed"
          | "modifiers_held"
          | "wl_copy_missing"
          | "wl_copy_failed"
          | "selection_manager_unavailable";
        error?: string;
      }>;
      pasteAtCapturedTarget?: (
        sessionId: string,
        text: string,
        options?: { manual?: boolean }
      ) => Promise<{ success: boolean; code?: string; unconfirmed?: boolean }>;
      hideWindow: (options?: { onlyIfIdle?: boolean }) => Promise<void>;
      showDictationPanel: () => Promise<void>;
      openSettingsSection?: (
        section:
          | SettingsTarget
          | ProviderSettingsTarget
          | "plansBilling"
          | `plansBilling:workspace:${string}`
      ) => Promise<{ success: boolean }>;
      captureDictationTarget?: () => Promise<{ success: boolean; pid: number | null }>;
      resolveDictationTarget?: (
        matchers: AppRuleMatcherDescriptor[]
      ) => Promise<DictationTargetResolution>;
      listDictationTargetApps?: () => Promise<{
        installedApps: Array<{ name: string; appId?: string }>;
      }>;
      onToggleDictation: (callback: () => void) => () => void;
      onToggleVoiceAgent?: (callback: () => void) => () => void;
      onToggleTranslation?: (callback: () => void) => () => void;
      onRunTransform?: (callback: (payload: { transformId: string }) => void) => () => void;
      onMeetingStartRefused?: (callback: (code: string) => void) => () => void;
      onMeetingRecordingSwitched?: (callback: (stoppedTitle: string) => void) => () => void;
      onStartDictation?: (callback: () => void) => () => void;
      onStopDictation?: (callback: () => void) => () => void;
      onPrepareDictation?: (callback: () => void) => () => void;
      onCancelDictationPreparation?: (callback: () => void) => () => void;
      onDictationForceStopped?: (
        callback: (payload?: { reason?: "timeout" | "reset" | "manual" }) => void
      ) => () => void;
      micWarmHoldChanged?: (active: boolean) => void;
      dictationLifecycleStateChanged: (
        state: "idle" | "preparing" | "recording" | "processing",
        attempt: string,
        voiceAgentRequested?: boolean
      ) => Promise<boolean>;

      // STT config
      getSttConfig?: () => Promise<
        | ({
            success: boolean;
            optionalBatchModelAccount?: string;
            optionalBatchModels?: Array<{ id: string; languages: string[] }>;
            dictation?: { mode: string };
            notes?: { mode: string };
            streamingProvider?: string;
            hostedSttPipeline?: string;
            geminiPipeline?: "gemma12" | "gemma31";
            hostedSttLanguageRouting?: "off" | "shadow" | "supported-0.30" | "supported-0.10";
          } & PolicyFailureMetadata)
        | null
      >;

      // Org policy (see src/types/policy.ts)
      getEffectivePolicy?: (options?: { refresh?: boolean }) => Promise<EffectivePolicySnapshot>;
      onEffectivePolicyChanged?: (
        callback: (snapshot: EffectivePolicySnapshot) => void
      ) => () => void;

      getNoteRecordingConfig?: () => Promise<NoteRecordingConfigResult | null>;

      // Database operations
      saveTranscription: (
        text: string,
        rawText?: string | null,
        options?: {
          status?: TranscriptionStatus;
          errorMessage?: string | null;
          errorCode?: TranscriptionErrorCode;
          routeKind?: string | null;
          appRuleId?: string;
          clientTranscriptionId?: string;
          analyticsOccurredAt?: string;
        }
      ) => Promise<{ id: number; success: boolean; transcription?: TranscriptionItem }>;
      getTranscriptions: (
        limit?: number,
        options?: { includeDiscarded?: boolean }
      ) => Promise<TranscriptionItem[]>;
      recordAnalyticsEvent: (
        input: AnalyticsEventInput
      ) => Promise<{ success: boolean; eventId?: string; ignored?: boolean }>;
      getAnalyticsSummary: () => Promise<AnalyticsSummary>;
      getPendingAnalyticsEvents: (
        limit?: number,
        context?: AnalyticsSyncContext
      ) => Promise<PendingAnalyticsEvent[]>;
      markAnalyticsEventsSynced: (
        eventIds: string[],
        context?: AnalyticsSyncContext
      ) => Promise<{ success: boolean; updated: number }>;
      getPendingAnalyticsDeletes: (
        limit?: number,
        context?: AnalyticsSyncContext
      ) => Promise<Array<{ event_id: string }>>;
      hardDeleteAnalyticsEvents: (
        eventIds: string[],
        context?: AnalyticsSyncContext
      ) => Promise<{ success: boolean; deleted: number }>;
      getPendingAnalyticsClear: (
        context?: AnalyticsSyncContext
      ) => Promise<PendingAnalyticsClear | null>;
      completeAnalyticsClear: (
        clearedThrough: string,
        context?: AnalyticsSyncContext
      ) => Promise<{ success: boolean; deleted: number }>;
      countUnclaimedAnalyticsEvents: (context?: AnalyticsSyncContext) => Promise<number>;
      countAnalyticsEventsAwaitingUpload: (context?: AnalyticsSyncContext) => Promise<number>;
      claimAnonymousAnalyticsEvents: (
        accountId: string,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; claimed: number; code?: string }>;
      clearTranscriptions: () => Promise<{ cleared: number; success: boolean }>;
      deleteTranscription: (id: number) => Promise<{ success: boolean }>;
      getTranscriptionById: (id: number) => Promise<TranscriptionItem | null>;

      // Audio retention operations
      saveTranscriptionAudio: (
        id: number,
        audioBuffer: ArrayBuffer,
        metadata?: { durationMs?: number; provider?: string; model?: string }
      ) => Promise<{ success: boolean; path?: string }>;
      mergeAudioSegments: (
        segments: Array<{ buffer: ArrayBuffer; mimeType: string }>
      ) => Promise<
        | { success: true; buffer: ArrayBuffer; mimeType: "audio/webm" }
        | { success: false; error: string }
      >;
      getAudioPath: (id: number) => Promise<string | null>;
      showAudioInFolder: (id: number) => Promise<{ success: boolean }>;
      getAudioBuffer: (id: number) => Promise<ArrayBuffer | null>;
      deleteTranscriptionAudio: (id: number) => Promise<{ success: boolean }>;
      getAudioStorageUsage: () => Promise<{ fileCount: number; totalBytes: number }>;
      deleteAllAudio: () => Promise<{ deleted: number; failed: boolean }>;
      syncRetentionSettings?: (settings: {
        audioRetentionDays: number;
        transcriptRetentionDays: number;
        dataRetentionEnabled: boolean;
        localHistoryPolicyResolved: boolean;
        annotateCaptureRetentionDays?: number;
      }) => void;
      retryTranscription: (
        id: number,
        settings?: {
          fourierAccount?: string;
          useLocalWhisper: boolean;
          localTranscriptionProvider: string;
          cloudTranscriptionMode: string;
          cloudTranscriptionProvider: string;
          cloudTranscriptionModel: string;
          cloudTranscriptionBaseUrl?: string;
          cortiEnvironment?: string;
          cortiTenant?: string;
          parakeetModel: string;
          cohereModel: string;
          whisperModel: string;
          preferredLanguage?: string;
          translationSourceLanguage?: string;
          sarvamMode?: SarvamMode;
          geminiTranscriptionMode?: GeminiTranscriptionMode;
          keyterms?: string[];
          transcriptionMode?: InferenceMode;
          remoteTranscriptionType?: SelfHostedType;
          remoteTranscriptionUrl?: string;
          remoteTranscriptionModel?: string;
          remoteTranscriptionConvertToWav?: boolean;
          customTranscriptionConvertToWav?: boolean;
          managed?: {
            kind: "managed";
            provider: "azure" | "openai-compatible";
            deployment: string;
            context: ManagedEnterpriseRequestContext;
          };
        }
      ) => Promise<{
        success: boolean;
        transcription?: TranscriptionItem;
        warning?: string;
        // The transcript as the provider rewrote it (AssemblyAI Dictation).
        cleanedText?: string;
        // True when Gemini Smart mode handled cleanup in the transcription pass.
        geminiSmart?: boolean;
        sttLanguage?: string;
        error?: string;
        code?: string;
        messageKey?: string;
      }>;
      updateTranscriptionText: (
        id: number,
        text: string,
        rawText: string
      ) => Promise<{ success: boolean; transcription?: TranscriptionItem; error?: string }>;

      // Dictionary operations
      getDictionary: () => Promise<string[]>;
      /** Replaces the whole dictionary — omitted words are deleted. Prefer applyDictionaryChanges. */
      setDictionary: (
        words: string[],
        listsAccountId?: string | null
      ) => Promise<{ success: boolean; stale?: boolean }>;
      /** Writes the cached list only into a database that has never held one. */
      seedDictionary?: (words: string[]) => Promise<{ success: boolean; seeded: boolean }>;
      applyDictionaryChanges?: (
        changes: { add?: string[]; remove?: string[] },
        listsAccountId?: string | null
      ) => Promise<{ success: boolean; added: number; removed: number; stale?: boolean }>;
      onDictionaryUpdated?: (callback: (words: string[]) => void) => () => void;
      getSnippets?: () => Promise<Array<{ trigger: string; replacement: string }>>;
      setSnippets?: (
        snippets: Array<{ trigger: string; replacement: string }>,
        listsAccountId?: string | null
      ) => Promise<{ success: boolean; stale?: boolean }>;
      seedSnippets?: (
        snippets: Array<{ trigger: string; replacement: string }>
      ) => Promise<{ success: boolean; seeded: boolean }>;
      onSnippetsUpdated?: (
        callback: (snippets: Array<{ trigger: string; replacement: string }>) => void
      ) => () => void;
      skillsList?: () => Promise<{ skills: SkillSummary[] }>;
      skillsGet?: (name: string) => Promise<SkillDetail | null>;
      /** A text file inside the skill, or null for anything else. */
      skillsReadFile?: (name: string, path: string) => Promise<{ text: string } | null>;
      skillsSetEnabled?: (
        name: string,
        enabled: boolean
      ) => Promise<{ ok: true } | SkillInvalidRequest>;
      skillsUninstall?: (
        name: string
      ) => Promise<{ ok: true } | { ok: false; error: SkillWriteError } | SkillInvalidRequest>;
      skillsReveal?: (name: string) => Promise<{ ok: boolean }>;
      skillsPreviewUpload?: (
        items: SkillUploadItem[]
      ) => Promise<{ items: SkillUploadPreview[] } | SkillInvalidRequest>;
      skillsCommitUpload?: (request: {
        tokens: string[];
        replace: string[];
      }) => Promise<SkillCommitResult | SkillInvalidRequest>;
      /** Frees previewed uploads that will not be installed. */
      skillsDiscardUploads?: (tokens: string[]) => Promise<{ ok: true } | SkillInvalidRequest>;
      skillsCreate?: (input: SkillCreateInput) => Promise<SkillSaveResult>;
      skillsAddRecommended?: (
        id: string,
        copy: { title: string; description: string }
      ) => Promise<SkillSaveResult>;
      /** The built-in creator, or a skill that is on and valid; null for anything else. */
      skillsReadForModel?: (
        ref: SkillRef & { file?: string; withFiles?: boolean }
      ) => Promise<SkillForModel | null>;
      skillsCheckProposal?: (
        request:
          { kind: "create"; proposal: SkillProposal } | { kind: "update"; update: SkillUpdate }
      ) => Promise<SkillProposalCheck | SkillInvalidRequest>;
      skillsSaveProposal?: (proposal: SkillProposal) => Promise<SkillSaveResult>;
      skillsApplyUpdate?: (update: SkillUpdate) => Promise<SkillSaveResult>;
      skillsMarkUsed?: (name: string) => Promise<void>;
      /** Puts back the copy a save or update kept, then forgets it. */
      skillsUndo?: (
        name: string,
        versionId: string
      ) => Promise<{ ok: true } | { ok: false; error: SkillWriteError } | SkillInvalidRequest>;
      onSkillsChanged?: (callback: () => void) => () => void;
      agentSkillsStatus?: (options?: {
        refresh?: boolean;
      }) => Promise<AgentSkillsStatusResult | null>;
      agentSkillsInstall?: (
        agentId: AgentSkillAgentId,
        skillId: AgentSkillId,
        options?: { overwrite?: boolean }
      ) => Promise<AgentSkillInstallResult>;
      agentSkillsRemove?: (
        agentId: AgentSkillAgentId,
        skillId: AgentSkillId
      ) => Promise<AgentSkillRemoveResult>;
      setAutoLearnEnabled?: (enabled: boolean) => void;
      onCorrectionsLearned?: (callback: (words: string[]) => void) => () => void;
      undoLearnedCorrections?: (words: string[]) => Promise<{ success: boolean }>;

      // Note operations
      saveNote: (
        title: string,
        content: string,
        noteType?: string,
        sourceFile?: string | null,
        audioDuration?: number | null,
        folderId?: number | null,
        spaceId?: number | null,
        transcript?: string | null,
        writeGuard?: NoteWriteGuard
      ) => Promise<{
        success: boolean;
        note?: NoteItem;
        error?: string;
        code?: "AUTH_CONTEXT_CHANGED";
      }>;
      getNote: (id: number) => Promise<NoteItem | null>;
      getNotes(
        noteType?: string | null,
        limit?: number,
        folderId?: number | null,
        spaceId?: number | null,
        spaceIds?: number[] | null
      ): Promise<NoteItem[]>;
      getNotes(
        noteType: string | null,
        limit: number,
        folderId: number | null,
        spaceId: number | null,
        spaceIds: number[] | null,
        options: { view: "list"; search?: string } | { view: "overview" }
      ): Promise<NoteSummary[]>;
      getNotes(
        noteType: string | null,
        limit: number,
        folderId: number | null,
        spaceId: number | null,
        spaceIds: number[] | null,
        options: { view: "links" }
      ): Promise<Pick<NoteItem, "id" | "title" | "content" | "enhanced_content" | "updated_at">[]>;
      getNotes(
        noteType: string | null,
        limit: number | undefined,
        folderId: number | null,
        spaceId: number | null,
        spaceIds: number[],
        options: { view: "command" }
      ): Promise<CommandSearchNote[]>;
      getSpaceNotes(spaceId: number, limit?: number): Promise<NoteItem[]>;
      getSpaceNotes(
        spaceId: number,
        limit: number,
        options: { view: "overview" }
      ): Promise<NoteSummary[]>;
      checkpointTranscript?: (
        id: number,
        checkpoint: { accountId: string | null; base?: string; append: boolean; segments: string }
      ) => Promise<{ success: boolean; revision?: string; code?: string; error?: string }>;
      updateNote: (
        id: number,
        updates: {
          clear_fields?: Array<"content" | "enhanced_content">;
          title?: string;
          content?: string;
          enhanced_content?: string | null;
          enhancement_prompt?: string | null;
          enhancement_template_id?: string | null;
          enhanced_at_content_hash?: string | null;
          folder_id?: number | null;
          space_id?: number;
          transcript?: string | null;
          calendar_event_id?: string | null;
          participants?: string | null;
          diarization_enabled?: number | null;
          expected_speaker_count?: number | null;
          client_note_id?: string;
          cloud_id?: string | null;
          cloud_updated_at?: string | null;
          owner_user_id?: string | null;
          updated_by_user_id?: string | null;
          left_team?: number;
        },
        options?:
          | {
              undoable: true;
              expected: NoteItem;
              turn?: string;
              writeGuard?: NoteWriteGuard;
              sharedCloudId?: string;
            }
          | { undoable?: false; writeGuard: NoteWriteGuard }
      ) => Promise<NoteMutationResult>;
      getNoteUndos: () => Promise<Array<{ token: string; noteId: number; title: string }>>;
      claimNoteUndo: (token: string) => Promise<boolean>;
      undoNoteUpdate: (
        token: string
      ) => Promise<{ success: boolean; note?: NoteItem; error?: string }>;
      discardNoteUndo: (id: number, token?: string) => Promise<void>;
      deleteNote: (id: number) => Promise<{ success: boolean }>;
      exportNote: (
        noteId: number,
        format: "txt" | "md"
      ) => Promise<{ success: boolean; error?: string }>;
      exportTranscript: (
        noteId: number,
        format: "txt" | "srt" | "json" | "md",
        /** recorderLabel names the original recorder when someone else exports the note. */
        options?: { recorderLabel?: string }
      ) => Promise<{ success: boolean; error?: string }>;
      exportDictionary: (words: string[]) => Promise<{ success: boolean; error?: string }>;
      searchNotes: (
        query: string,
        limit?: number,
        spaceId?: number | null,
        folderId?: number | null,
        spaceIds?: number[] | null,
        titleOnly?: boolean
      ) => Promise<NoteItem[]>;
      // spaceIds: the spaces the assistant may read; an empty list reads nothing.
      semanticSearchNotes: (
        query: string,
        limit?: number,
        spaceId?: number | null,
        folderId?: number | null,
        spaceIds?: readonly number[] | null
      ) => Promise<NoteItem[]>;
      updateNoteCloudId: (id: number, cloudId: string) => Promise<NoteItem>;
      updateNoteShareState: (
        id: number,
        state: { is_shared: number; share_token?: string | null }
      ) => Promise<NoteItem>;

      // Folder operations
      getFolders: (spaceId?: number | null) => Promise<FolderItem[]>;
      getDeviceNotes?: () => Promise<DeviceNotesList>;
      getDeviceNote?: (id: number) => Promise<DeviceNote | null>;
      moveDeviceNotes?: (request: {
        noteIds?: number[];
        folderId?: number;
        workspaceId?: string | null;
        /** One of the account's Private folders to file every note in. */
        targetFolderId?: number;
        accountId?: string | null;
      }) => Promise<{ success: true; moved: NoteItem[]; skipped: number } | DeviceNotesFailure>;
      getStandInOwnershipCandidates?: () => Promise<Array<{ id: number; cloud_id: string }>>;
      resolveStandInOwnership?: (request: {
        noteId: number;
        cloudId: string;
        owned: boolean;
        accountId?: string | null;
      }) => Promise<{ claimed: boolean } | DeviceNotesFailure>;
      onDeviceNotesChanged?: (callback: () => void) => () => void;
      createFolder: (
        name: string,
        spaceId?: number | null,
        writeGuard?: NoteWriteGuard,
        parentFolderId?: number | null
      ) => Promise<{ success: boolean; folder?: FolderItem; error?: string } & FolderNameClash>;
      deleteFolder: (
        id: number
      ) => Promise<{ success: boolean; error?: string; noteIds?: number[] }>;
      renameFolder: (
        id: number,
        name: string
      ) => Promise<{ success: boolean; folder?: FolderItem; error?: string } & FolderNameClash>;
      moveFolderToSpace: (
        id: number,
        spaceId: number
      ) => Promise<
        {
          success: boolean;
          folder?: FolderItem;
          notes?: NoteItem[];
          error?: string;
          code?: MoveRefusalCode;
        } & FolderNameClash
      >;
      setFolderParent: (
        id: number,
        parentFolderId: number | null,
        writeGuard?: NoteWriteGuard
      ) => Promise<{ success: boolean; folder?: FolderItem; error?: string } & FolderNameClash>;
      getFolderNoteCounts: () => Promise<
        Array<{ space_id: number; folder_id: number | null; count: number }>
      >;

      // Space operations
      getSpaces?: () => Promise<SpaceItem[]>;
      hasOtherAccountRows?: () => Promise<boolean>;
      accountChangedSince?: (occurredAt?: string) => Promise<boolean>;
      hasUnclaimedLegacyRows?: () => Promise<boolean>;
      // Main resolves where new private notes go from this. A call naming an
      // account is refused (ACCOUNT_CHANGED) once another one has signed in.
      setActiveWorkspaceScope?: (
        scope: WorkspaceScope
      ) => Promise<{ success: boolean; code?: string; error?: string }>;
      // The active workspace's private space, or the named workspace's. Null
      // for an invalid id.
      getPrivateSpaceId?: (
        workspaceId?: string | null,
        expectedAuthGeneration?: number
      ) => Promise<number | null>;
      // The account's default workspace's private space (its pending row
      // while that workspace isn't known yet); the stand-in signed out.
      getDefaultPrivateSpaceId?: {
        (): Promise<number>;
        (expectedAuthGeneration: number | undefined): Promise<number | null>;
      };
      bindDefaultPrivateSpace?: (
        defaultWorkspaceId: string,
        accountId?: string | null
      ) => Promise<{ success: boolean; code?: string; error?: string }>;
      // Copy to Private: a new local note in one of the account's private
      // spaces (in the folder given, else where a new note of its type goes).
      // The source keeps its cloud identity and sharing; the copy has neither.
      // Null when the note, space or folder isn't the account's to use.
      copyNoteToSpace?: (
        noteId: number,
        targetSpaceId: number,
        folderId?: number | null
      ) => Promise<NoteItem | null>;
      // Moves a lost workspace's Private into the default's (null) or the named
      // workspace's, locally. The default's own Private never moves.
      relocatePrivateSpace?: (
        fromWorkspaceId: string,
        toWorkspaceId: string | null,
        accountId?: string | null
      ) => Promise<{
        success: boolean;
        notes?: number;
        folders?: number;
        code?: string;
        error?: string;
      }>;
      setActiveAccountScope?: (
        accountId: string | null,
        expectedAuthGeneration?: number
      ) => Promise<{ success: boolean; code?: string; error?: string }>;
      closeActivationStream?: () => Promise<void>;
      beginActivationCapture?: () => Promise<string | null>;
      stopActivationCapture?: (id: string) => Promise<void>;
      finishActivationCapture?: (id: string, words: number) => Promise<void>;
      cancelActivationCapture?: (id: string) => Promise<void>;
      getActiveAccountScope?: () => Promise<ActiveAccountScope | null>;
      /** Dashboard funnel: binds a session the renderer just validated (app sign-in). */
      recordProductEventAppSession?: (context: AnalyticsSyncContext) => Promise<void>;
      /** Dashboard funnel: the final onboarding completion was persisted. */
      recordOnboardingCompleted?: (completion: {
        setupMode: string | null;
        flowVersion: string;
      }) => Promise<void>;
      /** Dashboard funnel: an original dictation finished, as its word count only. */
      recordDictationCompleted?: (dictation: {
        captureId: string;
        words: number;
        mode: string;
        startedAt?: string;
      }) => Promise<void>;
      getNoteWriteGuard?: () => Promise<NoteWriteGuard>;
      getDatabaseAccountScope?: () => Promise<DatabaseAccountScope>;
      onDatabaseAccountScopeChanged?: (
        callback: (scope: DatabaseAccountScope) => void
      ) => () => void;
      onActiveAccountScopeChanged?: (
        callback: (scope: ActiveAccountScope | null) => void
      ) => () => void;
      deleteAccountData?: (
        accountId: string,
        expectedAuthGeneration: number,
        options?: { erasingDevice?: boolean }
      ) => Promise<{
        success: boolean;
        code?: string;
        error?: string;
        deletedNoteIds?: number[];
        deletedFolderIds?: number[];
      }>;
      updateSpace?: (
        id: number,
        updates: { name?: string; emoji?: string | null }
      ) => Promise<{ success: boolean; space?: SpaceItem; error?: string }>;
      purgeSpace?: (
        id: number,
        options?: {
          mode?: "preserve-dirty" | "destructive";
          expectedAuthGeneration?: number;
        }
      ) => Promise<{
        success: boolean;
        code?: string;
        error?: string;
        noteIds?: number[];
        spaceId?: number;
        relocatedNotes?: NoteItem[];
        relocatedCount?: number;
        relocatedTitles?: string[];
        preservedForOtherAccounts?: boolean;
      }>;
      upsertSpaceFromCloud?: (space: Record<string, unknown>) => Promise<SpaceItem>;
      setSpaceSyncStatus?: (
        id: number,
        status: SpaceItem["sync_status"]
      ) => Promise<{ success: boolean; space?: SpaceItem | null }>;
      onSpacePurged?: (callback: (payload: { spaceId: number }) => void) => () => void;
      onSpaceSynced?: (callback: (space: SpaceItem) => void) => () => void;

      // Note files (markdown mirror)
      noteFilesSetEnabled?: (
        enabled: boolean,
        customPath?: string,
        options?: { skipRebuild?: boolean; startup?: boolean }
      ) => Promise<{ success: boolean; error?: string }>;
      noteFilesSetPath?: (path: string) => Promise<{ success: boolean; error?: string }>;
      noteFilesRebuild?: () => Promise<{ success: boolean; error?: string }>;
      noteFilesSetWorkspaceNames?: (
        workspaces: Array<{ id: string; name: string }>
      ) => Promise<{ success: boolean }>;
      noteFilesGetDefaultPath?: () => Promise<string>;
      noteFilesPickFolder?: () => Promise<{ canceled: boolean; path?: string }>;
      granolaImportPickAndPreview?: () => Promise<{
        canceled: boolean;
        success?: boolean;
        error?: string;
        fileName?: string;
        total?: number;
        newCount?: number;
        duplicateCount?: number;
        sampleTitles?: string[];
        rowIssueCount?: number;
      }>;
      granolaImportRun?: () => Promise<{
        success: boolean;
        error?: string;
        imported?: number;
        skipped?: number;
        errors?: Array<{ clientNoteId: string; error: string }>;
      }>;
      dragonImportPickFile?: () => Promise<{
        canceled: boolean;
        success?: boolean;
        error?: string;
        fileName?: string;
        bytes?: Uint8Array;
      }>;
      importerDetectInstalled?: () => Promise<{
        success: boolean;
        detected: Array<{ sourceId: string; detectedPath: string }>;
      }>;
      importerPreview?: (options: {
        sourceId: string;
        mode?: "auto" | "pick";
        pickDirectory?: boolean;
      }) => Promise<{
        canceled: boolean;
        success?: boolean;
        needsPicker?: boolean;
        error?: string;
        sourceId?: string;
        sourceLabel?: string;
        counts?: {
          dictionary: { total: number; samples: string[] };
          snippets: { total: number; samples: string[] };
          transcriptions: {
            total: number;
            newCount: number;
            duplicateCount: number;
            samples: string[];
          };
          notes: {
            total: number;
            newCount: number;
            duplicateCount: number;
            samples: string[];
          };
          appRules: { total: number; samples: string[] };
          customTransforms: { total: number; samples: string[] };
        };
        rendererItems?: {
          dictionary: string[];
          snippets: Array<{ trigger: string; replacement: string }>;
          appRules: Array<{
            id: string;
            enabled: boolean;
            name: string;
            match: { kind: "app" | "site"; appId?: string; appName?: string; urlHost?: string };
            style:
              | { mode: "inherit" }
              | { mode: "preset"; tone: "formal" | "casual" | "very_casual" | "excited" }
              | { mode: "custom"; instruction: string }
              | { mode: "raw" };
            overrides?: {
              language?: string;
              translationTarget?: string;
              autoPaste?: boolean;
              keepInClipboard?: boolean;
            };
          }>;
          customTransforms: Array<{
            id: string;
            name: string;
            instructions: string;
            respectToneStyle?: boolean;
          }>;
        };
        warningCount?: number;
      }>;
      importerCommit?: (selection?: {
        dictionary?: boolean;
        snippets?: boolean;
        transcriptions?: boolean;
        notes?: boolean;
        appRules?: boolean;
        customTransforms?: boolean;
      }) => Promise<{
        success: boolean;
        error?: string;
        sourceId?: string;
        notes?: { imported: number; skipped: number };
        transcriptions?: { imported: number; skipped: number };
        rendererPayload?: {
          dictionary: string[];
          snippets: Array<{ trigger: string; replacement: string }>;
          appRules: Array<{
            id: string;
            enabled: boolean;
            name: string;
            match: { kind: "app" | "site"; appId?: string; appName?: string; urlHost?: string };
            style:
              | { mode: "inherit" }
              | { mode: "preset"; tone: "formal" | "casual" | "very_casual" | "excited" }
              | { mode: "custom"; instruction: string }
              | { mode: "raw" };
            overrides?: {
              language?: string;
              translationTarget?: string;
              autoPaste?: boolean;
              keepInClipboard?: boolean;
            };
          }>;
          customTransforms: Array<{
            id: string;
            name: string;
            instructions: string;
            respectToneStyle?: boolean;
          }>;
        };
      }>;
      importerCancel?: () => Promise<{ success: boolean }>;
      onTranscriptionsChanged?: (
        callback: (payload: { imported?: number; sourceId?: string }) => void
      ) => () => void;
      showNoteFile?: (noteId: number) => Promise<{ success: boolean }>;
      showFolderInExplorer?: (folderId: number) => Promise<{ success: boolean }>;

      // Action operations
      getActions: () => Promise<ActionItem[]>;
      getAction: (id: number) => Promise<ActionItem | null>;
      createAction: (
        name: string,
        description: string,
        prompt: string,
        icon?: string,
        fields?: { kind?: ActionKind; sections?: TemplateSection[]; output?: ActionOutput }
      ) => Promise<{ success: boolean; action?: ActionItem; error?: string }>;
      updateAction: (
        id: number,
        updates: {
          name?: string;
          description?: string;
          prompt?: string;
          icon?: string;
          sort_order?: number;
          sections?: TemplateSection[];
          output?: ActionOutput;
        }
      ) => Promise<{ success: boolean; action?: ActionItem; error?: string }>;
      deleteAction: (id: number) => Promise<{ success: boolean; id?: number; error?: string }>;
      onActionCreated?: (callback: (action: ActionItem) => void) => () => void;
      onActionUpdated?: (callback: (action: ActionItem) => void) => () => void;
      onActionDeleted?: (callback: (payload: { id: number }) => void) => () => void;

      // Audio file operations
      saveTempAudio: (buffer: ArrayBuffer) => Promise<{ success: boolean; path: string }>;
      deleteTempAudio: (tempPath: string) => Promise<{ success: boolean; error?: string }>;
      selectAudioFile: (options?: { multiple?: boolean }) => Promise<{
        canceled: boolean;
        filePath?: string;
        filePaths?: string[];
      }>;
      getFileSize?: (filePath: string) => Promise<number>;
      transcribeAudioFile: (
        filePath: string,
        options?: {
          provider?: LocalTranscriptionProvider;
          model?: string;
          language?: string;
          requestId?: string;
          purpose?: "dictation" | "upload";
          [key: string]: unknown;
        }
      ) => Promise<{ success: boolean; text?: string; error?: string; code?: string }>;
      getPathForFile: (file: File) => string;

      // URL audio download
      downloadUrlAudio: (
        url: string,
        downloadId?: string
      ) => Promise<
        | {
            success: true;
            tempPath: string;
            title: string;
            durationSeconds: number | null;
            sizeBytes: number;
          }
        | { success: false; error: string; code?: string }
      >;
      cancelUrlDownload: (downloadId?: string) => Promise<{ success: boolean }>;
      deleteTempFile: (filePath: string) => Promise<{ success: boolean; error?: string }>;
      onUrlDownloadProgress?: (
        callback: (data: {
          stage: "resolving" | "downloading" | "ready";
          percent: number;
          title?: string;
          downloadId?: string;
        }) => void
      ) => () => void;

      // Note event listeners
      onNoteAdded?: (callback: (note: NoteItem) => void) => () => void;
      onNoteUpdated?: (callback: (note: NoteItem) => void) => () => void;
      /** `deletedHere`: deleted by the user on this device, not by a sync. */
      onNoteDeleted?: (
        callback: (payload: { id: number; deletedHere?: boolean }) => void
      ) => () => void;
      onNoteSynced?: (callback: (note: NoteItem) => void) => () => void;
      onFolderCreated?: (callback: (folder: FolderItem) => void) => () => void;
      onFolderRenamed?: (callback: (folder: FolderItem) => void) => () => void;
      onFolderSynced?: (callback: (folder: FolderItem) => void) => () => void;
      // noteIds: the notes the delete took with the folder (main's own delete and pulled ones).
      onFolderDeleted?: (
        callback: (payload: { id: number; noteIds?: number[]; deletedHere?: boolean }) => void
      ) => () => void;

      // Cross-window sync events
      emitSyncEvent?: (name: string, payload?: unknown) => Promise<{ success: boolean }>;
      onSyncEvent?: (callback: (event: { name: string; payload?: unknown }) => void) => () => void;
      settleNoteSaves?: (noteId?: number) => Promise<{ hasFailed: boolean }>;

      // Database event listeners
      onTranscriptionAdded?: (callback: (item: TranscriptionItem) => void) => () => void;
      onTranscriptionUpdated?: (callback: (item: TranscriptionItem) => void) => () => void;
      onTranscriptionDeleted?: (callback: (payload: { id: number }) => void) => () => void;
      onTranscriptionsCleared?: (callback: (payload: { cleared: number }) => void) => () => void;
      onAnalyticsChanged?: (callback: () => void) => () => void;

      // API key management
      getOpenAIKey: () => Promise<string>;
      saveOpenAIKey: (key: string) => Promise<SecretSaveResult>;
      getAnthropicKey: () => Promise<string | null>;
      saveAnthropicKey: (key: string) => Promise<SecretSaveResult>;
      getUiLanguage: () => Promise<string>;
      saveUiLanguage: (language: string) => Promise<{ success: boolean; language: string }>;
      setUiLanguage: (language: string) => Promise<{ success: boolean; language: string }>;
      saveAllKeysToEnv: () => Promise<{ success: boolean; path: string }>;
      onSecretKeyChanged?: (
        callback: (metadata: { key: string; version: number }) => void
      ) => () => void;
      syncStartupPreferences: (
        prefs: LocalServerPrefs & {
          useLocalWhisper: boolean;
          localTranscriptionProvider: LocalTranscriptionProvider;
          model?: string;
          language?: string;
          localCleanupPrompt?: string;
          keepLocalModelLoaded: boolean;
          unloadTranscriptionModelWhenIdle: boolean;
          policySettled: boolean;
        }
      ) => Promise<void>;

      // Clipboard operations
      checkAccessibilityPermission: (silent?: boolean) => Promise<boolean>;
      promptAccessibilityPermission: () => Promise<boolean>;
      readClipboard: () => Promise<string>;
      writeClipboard: (text: string) => Promise<{ success: boolean; xwaylandOnly?: boolean }>;
      copyLeaderboardImage: (dataUrl: string) => Promise<{ success: boolean; error?: string }>;
      saveLeaderboardImage: (
        dataUrl: string,
        suggestedName: string
      ) => Promise<{ success: boolean; canceled?: boolean; error?: string }>;
      checkPasteTools: () => Promise<PasteToolsResult>;

      // Audio

      // Whisper operations (whisper.cpp)
      transcribeLocalWhisper: (audioBlob: Blob | ArrayBuffer, options?: any) => Promise<any>;
      checkWhisperInstallation: (verifyExecutable?: boolean) => Promise<WhisperCheckResult>;
      downloadWhisperModel: (modelName: string) => Promise<WhisperModelResult>;
      onWhisperDownloadProgress: (
        callback: (event: undefined, data: WhisperDownloadProgressData) => void
      ) => () => void;
      checkModelStatus: (modelName: string) => Promise<WhisperModelResult>;
      listWhisperModels: () => Promise<WhisperModelsListResult>;
      isMeetingSpeechModelInUse: (
        family: "whisper" | "parakeet",
        model: string
      ) => Promise<boolean>;
      deleteWhisperModel: (modelName: string) => Promise<WhisperModelDeleteResult>;
      deleteAllWhisperModels: () => Promise<{
        success: boolean;
        code?: string;
        deleted_count?: number;
        freed_bytes?: number;
        freed_mb?: number;
        error?: string;
      }>;
      cancelWhisperDownload: () => Promise<{
        success: boolean;
        message?: string;
        error?: string;
      }>;

      // Whisper server lifecycle
      whisperServerStatus: () => Promise<WhisperServerStatus>;
      whisperGpuRetry: () => Promise<{ success: boolean; willRestart: boolean }>;

      // CUDA GPU acceleration
      listGpus?: () => Promise<GpuDevice[]>;
      setGpuDeviceIndex?: (
        purpose: "transcription" | "intelligence",
        uuid: string
      ) => Promise<{ success: boolean }>;
      getGpuDeviceIndex?: (purpose: "transcription" | "intelligence") => Promise<string>;
      detectGpu: () => Promise<GpuInfo>;
      getCudaWhisperStatus: () => Promise<CudaWhisperStatus>;
      downloadCudaWhisperBinary: () => Promise<{
        success: boolean;
        willRestart?: boolean;
        error?: string;
      }>;
      cancelCudaWhisperDownload: () => Promise<{ success: boolean }>;
      /** `error` and `path` are set when the pack's files stayed on disk: main
       * then switched the pack off (WHISPER_CUDA_ENABLED=false). */
      deleteCudaWhisperBinary: () => Promise<{ success: boolean; error?: string; path?: string }>;
      onCudaDownloadProgress: (
        callback: (data: {
          downloadedBytes: number;
          totalBytes: number;
          percentage: number;
        }) => void
      ) => () => void;
      onCudaFallbackNotification: (callback: () => void) => () => void;

      // Vulkan GPU acceleration (whisper on AMD/Intel GPUs)
      getVulkanWhisperStatus: () => Promise<VulkanWhisperStatus>;
      downloadVulkanWhisperBinary: () => Promise<{
        success: boolean;
        willRestart?: boolean;
        error?: string;
      }>;
      cancelVulkanWhisperDownload: () => Promise<{ success: boolean }>;
      /** Like deleteCudaWhisperBinary: `error` and `path` mean the files stayed and the pack is off. */
      deleteVulkanWhisperBinary: () => Promise<{
        success: boolean;
        deletedCount?: number;
        error?: string;
        path?: string;
      }>;
      onVulkanWhisperDownloadProgress: (
        callback: (data: {
          downloadedBytes: number;
          totalBytes: number;
          percentage: number;
        }) => void
      ) => () => void;
      onGpuFallbackNotification: (callback: () => void) => () => void;
      onWhisperGpuStatusChanged: (callback: () => void) => () => void;

      // One-time "GPU pack needs re-downloading" notice, taken by the window that shows it
      takeGpuPackMigrationNotice: () => Promise<{ packs: string[] } | null>;
      onGpuPackMigrationNoticeReady: (callback: () => void) => () => void;

      // Voice calls on the agent window (see voiceConversationIpc.js)
      voiceConversation?: {
        start: (options: {
          language: VoiceCallLanguage;
          preferredParakeet?: string;
          preferredWhisper?: string;
          /** The model that answers, for the harness report. */
          brainModel?: string;
        }) => Promise<{
          sessionId: number;
          sampleRate: number;
          loadMs: number;
          smartTurn: boolean;
        }>;
        sendMic: (samples: Float32Array) => void;
        /** Microphone off, or a card asking for a secret: nothing heard becomes a turn. */
        pauseInput: (sessionId: number, paused: boolean) => Promise<boolean>;
        /** A reply waits on the user's speech: a word or two ends the turn at its first pause. */
        holdReply: (sessionId: number, held: boolean) => void;
        /** The call's language changed: false when no downloaded model hears it. */
        setLanguage: (
          sessionId: number,
          request: {
            language: VoiceCallLanguage;
            preferredParakeet?: string;
            preferredWhisper?: string;
          }
        ) => Promise<boolean>;
        keepModelWarm: (modelId: string) => Promise<{ warmed: boolean }>;
        speak: (request: {
          utteranceId: string;
          text: string;
          profile: VoiceSpeechProfile;
        }) => Promise<{
          queueWaitMs?: number;
          firstAudioMs?: number | null;
          cancelled?: boolean;
        }>;
        /** Synthesizes short lines ahead of time so they play without a wait. */
        prepareSpeech: (request: {
          texts: readonly string[];
          profile: VoiceSpeechProfile;
        }) => Promise<{ queued: number }>;
        cancelSpeech: (utteranceId: string) => Promise<{ cancelled: boolean }>;
        /** Ends the named session; null ends whichever is running (e.g. one still starting). */
        stop: (sessionId: number | null) => Promise<{ stopped: boolean }>;
        getReadiness: (request: {
          language: VoiceCallLanguage;
          preferredParakeet?: string;
          preferredWhisper?: string;
          brain: { mode: string; model: string; provider: string; signedIn: boolean };
        }) => Promise<import("../services/voice/types").VoiceConversationReadiness>;
        /** The speech engine that hears each call language now, or null without one. */
        languages: (request: {
          preferredParakeet?: string;
          preferredWhisper?: string;
        }) => Promise<
          Array<{ language: VoiceCallLanguage; engine: "parakeet" | "whisper" | null }>
        >;
        downloadModels: () => Promise<{ ready: boolean; missing: string[]; missingBytes: number }>;
        cancelModelDownload: () => Promise<{ cancelled: boolean }>;
        openVoiceLicense: () => Promise<{ opened: boolean }>;
        onDownloadProgress: (
          callback: (progress: {
            model: string;
            downloadedBytes: number;
            totalBytes: number;
          }) => void
        ) => () => void;
        isHarness: () => Promise<boolean>;
        reportTurn: (report: import("../services/voice/types").VoiceTurnReport) => void;
        reportTurnEvent: (turnEvent: { type: "first-audio" | "flushed"; at: number }) => void;
        onHarnessDone: (callback: () => void) => () => void;
        onEvent: (
          callback: (event: import("../services/voice/types").VoiceConversationEvent) => void
        ) => () => void;
      };

      takeLocalDataWipeNotice: () => Promise<"workspace-removal" | null>;
      desktopAgent?: import("./desktopAgent").DesktopAgentBridge;

      // Parakeet operations (NVIDIA via sherpa-onnx)
      transcribeLocalParakeet: (
        audioBlob: ArrayBuffer,
        options?: {
          model?: string;
          language?: string;
          session?: string;
          closeSession?: boolean;
          cacheOnly?: boolean;
          includeTimings?: boolean;
          speechGate?: boolean;
        }
      ) => Promise<ParakeetTranscriptionResult>;
      checkParakeetInstallation: (
        verifyRuntime?: "offline" | "online"
      ) => Promise<ParakeetCheckResult>;
      downloadParakeetModel: (modelName: string) => Promise<ParakeetModelResult>;
      onParakeetDownloadProgress: (
        callback: (event: undefined, data: ParakeetDownloadProgressData) => void
      ) => () => void;
      checkParakeetModelStatus: (modelName: string) => Promise<ParakeetModelResult>;
      listParakeetModels: () => Promise<ParakeetModelsListResult>;
      deleteParakeetModel: (modelName: string) => Promise<ParakeetModelDeleteResult>;
      deleteAllParakeetModels: () => Promise<{
        success: boolean;
        code?: string;
        deleted_count?: number;
        freed_bytes?: number;
        freed_mb?: number;
        error?: string;
      }>;
      cancelParakeetDownload: () => Promise<
        {
          success: boolean;
          message?: string;
        } & PolicyFailureMetadata
      >;
      getParakeetDiagnostics: () => Promise<ParakeetDiagnosticsResult>;

      // Local AI model management
      modelGetAll: () => Promise<LocalLLMModelStatus[]>;
      modelGetActiveDownloads: () => Promise<LocalModelDownloadStatus[]>;
      modelCheck: (modelId: string) => Promise<boolean>;
      modelDownload: (modelId: string) => Promise<{
        success: boolean;
        path?: string;
        error?: string;
        code?: string;
        details?: string;
      }>;
      listRetiredLocalModels?: (inUse: string[]) => Promise<Array<{ id: string; name: string }>>;
      deleteRetiredLocalModels?: (inUse: string[]) => Promise<{ success: boolean }>;
      modelDelete: (modelId: string) => Promise<{
        success: boolean;
        error?: string;
        code?: string;
        details?: string;
      }>;
      modelDeleteAll: (options?: { includeSpeech: boolean }) => Promise<{
        success: boolean;
        error?: string;
        code?: string;
        details?: string;
      }>;
      modelCheckRuntime: () => Promise<{
        available: boolean;
        error?: string;
        code?: string;
        details?: string;
      }>;
      modelCancelDownload: (modelId: string) => Promise<{ success: boolean; error?: string }>;
      onModelDownloadProgress: (
        callback: (event: undefined, data: LocalLLMDownloadProgressEvent) => void
      ) => () => void;

      // Local reasoning
      processLocalReasoning: (
        text: string,
        modelId: string,
        agentName: string | null,
        config: ReasoningConfig
      ) => Promise<{
        success: boolean;
        text?: string;
        error?: string;
        code?: string;
        details?: Record<string, unknown>;
      }>;
      checkLocalReasoningAvailable: () => Promise<boolean>;
      /** The largest context this machine can give a bundled model; drives chunked note generation. */
      getLocalContextBudget: (modelId: string) => Promise<{
        success: boolean;
        maxContextTokens?: number;
        modelName?: string;
        error?: string;
      }>;
      /** Aborts the local request tagged with this `requestId`, if it is still in flight. */
      cancelLocalReasoning: (requestId: string) => Promise<void>;

      // Anthropic reasoning
      processAnthropicReasoning: (
        text: string,
        modelId: string,
        agentName: string | null,
        config: any
      ) => Promise<{ success: boolean; text?: string } & Partial<IpcErrorFields>>;
      cancelAnthropicReasoning?: (requestId?: string) => void;

      // Enterprise reasoning (Bedrock, Azure, Vertex, Managed Anthropic)
      processEnterpriseReasoning: (
        text: string,
        modelId: string,
        agentName: string | null,
        config: any
      ) => Promise<{
        success: boolean;
        text?: string;
        error?: string;
        code?: string;
        messageKey?: string;
        messageParams?: Record<string, string | number>;
        action?: string;
        actionKey?: string;
        copyCommand?: string;
        retryable?: boolean;
        technicalDetails?: {
          status?: number;
          exceptionType?: string;
          requestId?: string;
          underlyingError?: string;
        };
      }>;
      cancelEnterpriseReasoning?: (requestId?: string) => void;
      enterpriseStreamStart?: (payload: {
        streamId: string;
        provider: string;
        modelId: string;
        config: Record<string, unknown>;
        options: Record<string, unknown>;
      }) => Promise<{
        success: boolean;
        error?: string;
        code?: string;
        messageKey?: string;
        messageParams?: Record<string, string>;
        retryable?: boolean;
      }>;
      enterpriseStreamCancel?: (streamId: string) => Promise<void>;
      onEnterpriseStreamPart?: (
        callback: (payload: {
          streamId: string;
          part?: unknown;
          done?: boolean;
          error?: string;
          code?: string;
          messageKey?: string;
          messageParams?: Record<string, string>;
          retryable?: boolean;
        }) => void
      ) => () => void;
      listBedrockModels?: (config: Record<string, unknown>) => Promise<{
        success: boolean;
        models?: Array<{ value: string; label: string; vendor: string }>;
        error?: string;
      }>;

      // llama.cpp management
      llamaCppCheck: () => Promise<{ isInstalled: boolean; version?: string }>;
      llamaCppInstall: () => Promise<{ success: boolean; error?: string }>;
      llamaCppUninstall: () => Promise<{ success: boolean; error?: string }>;

      // llama-server
      llamaServerStart: (
        modelId: string,
        requestId?: string
      ) => Promise<{ success: boolean; port?: number; error?: string; code?: string }>;
      llamaServerPrewarmControl: (
        modelId: string,
        requestId: string,
        prompt?: ControlWarmupPrompt
      ) => Promise<boolean>;
      /** Cancel a pending server start or control warmup. */
      llamaServerCancelStart: (requestId: string) => Promise<void>;
      llamaServerStatus: () => Promise<LlamaServerStatus>;
      llamaGpuReset: () => Promise<{ success: boolean; willRestart?: boolean; error?: string }>;
      detectVulkanGpu?: () => Promise<VulkanGpuResult>;
      getComputerProfile: () => Promise<ComputerProfile>;
      getLocalSetupSpace: () => Promise<LocalSetupSpace>;
      getLlamaVulkanStatus?: () => Promise<LlamaVulkanStatus>;
      downloadLlamaVulkanBinary?: () => Promise<{
        success: boolean;
        cancelled?: boolean;
        error?: string;
      }>;
      cancelLlamaVulkanDownload?: () => Promise<{ success: boolean }>;
      deleteLlamaVulkanBinary?: () => Promise<{
        success: boolean;
        deletedCount?: number;
        error?: string;
        path?: string;
      }>;
      onLlamaVulkanDownloadProgress?: (
        callback: (data: LlamaVulkanDownloadProgress) => void
      ) => () => void;

      // Window control operations
      windowMinimize: () => Promise<void>;
      windowMaximize: () => Promise<void>;
      windowClose: () => Promise<void>;
      windowIsMaximized: () => Promise<boolean>;
      snapToMeetingMode: () => Promise<void>;
      restoreFromMeetingMode: () => Promise<void>;
      getPlatform: () => string;
      getSystemInfo: () => { platform: string; arch: string; osVersion: string };
      startWindowDrag: () => Promise<void>;
      stopWindowDrag: () => Promise<void>;
      startControlPanelDrag: () => Promise<void>;
      stopControlPanelDrag: () => Promise<void>;
      setMainWindowInteractivity: (interactive: boolean) => Promise<void>;
      setMainWindowInputRegion: (region: MainWindowInputRegion | null) => Promise<boolean>;
      onControlPanelVisibilityChanged: (callback: (visible: boolean) => void) => () => void;
      onMainWindowVisibilityChanged: (callback: (visible: boolean) => void) => () => void;
      setNotificationInteractivity: (interactive: boolean) => Promise<void>;
      resizeMainWindow: (
        sizeKey:
          | "BASE"
          | "RECORDING"
          | "DICTATION_ERROR"
          | "DICTATION_ERROR_WITH_TRANSCRIPT"
          | "WITH_MENU"
          | "WITH_TOAST"
          | "EXPANDED"
      ) => Promise<{
        success: boolean;
        bounds?: Electron.Rectangle;
        message?: string;
        changed?: boolean;
      }>;
      resizeAssistantWindowToContent: (surfaceHeight: number) => Promise<{
        success: boolean;
        bounds?: Electron.Rectangle;
        message?: string;
        changed?: boolean;
      }>;
      resizeDictationErrorWindowToContent: (
        surfaceHeight: number
      ) => Promise<{ success: boolean; bounds?: Electron.Rectangle; message?: string }>;

      // App management
      cleanupApp: (expectedGeneration?: number) => Promise<{
        success: boolean;
        message?: string;
        code?: "AUTH_CONTEXT_CHANGED";
        errors?: string[];
        authGeneration?: number;
      }>;
      relaunchApp: (expectedGeneration?: number) => Promise<void>;

      // Update operations
      checkForUpdates: () => Promise<UpdateCheckResult>;
      downloadUpdate: () => Promise<UpdateResult>;
      installUpdate: () => Promise<UpdateResult>;
      initialModelRegistrySnapshot: import("../models/registryData").RegistrySnapshot;
      getModelRegistry: () => Promise<import("../models/registryData").RegistrySnapshot>;
      onModelRegistryUpdated: (
        callback: (snapshot: import("../models/registryData").RegistrySnapshot) => void
      ) => () => void;
      getAppVersion: () => Promise<AppVersionResult>;
      getPostMigrationState: () => Promise<{ justMigrated: boolean }>;
      getOAuthProtocolRegistered: () => Promise<boolean>;
      getOAuthProtocol: () => Promise<string>;
      beginDesktopOAuthSignIn?: () => Promise<{
        state: string;
        codeChallenge: string;
        expiresAt: number;
      }>;
      markBundleMigrated: () => Promise<void>;
      markBundleMigrationDismissed: () => Promise<void>;
      getUpdateStatus: () => Promise<UpdateStatusResult>;
      getUpdateInfo: () => Promise<UpdateInfoResult | null>;
      setAutoUpdatesEnabled: (enabled: boolean) => Promise<{ success: boolean }>;

      // Update event listeners
      onUpdateStatusChanged?: (callback: (status: UpdateStatusResult) => void) => () => void;
      onUpdateAvailable: (callback: (event: undefined, info: any) => void) => () => void;
      onUpdateNotAvailable: (callback: (event: undefined, info: any) => void) => () => void;
      onUpdateDownloaded: (callback: (event: undefined, info: any) => void) => () => void;
      onUpdateDownloadProgress: (
        callback: (event: undefined, progressObj: any) => void
      ) => () => void;
      onUpdateError: (callback: (event: undefined, error: any) => void) => () => void;

      openExternal: (url: string) => Promise<{ success: boolean; error?: string }>;

      // Hotkey management
      updateHotkey: (key: string) => Promise<{ success: boolean; message: string }>;
      setHotkeyListeningMode?: (enabled: boolean) => Promise<{ success: boolean }>;
      getHotkeyModeInfo?: (hotkey?: string) => Promise<{
        isUsingGnome: boolean;
        gnomeHoldReleaseKey?: string | null;
        gnomeHoldInputAccessDenied?: boolean;
        isUsingHyprland: boolean;
        isUsingKDE: boolean;
        isUsingNativeShortcut: boolean;
        supportsPushToTalk: boolean;
        pushToTalkUnavailableReason: string | null;
        linuxInputAccessDenied?: boolean;
        waylandXWaylandOnly?: boolean;
        compositorBindCommand?: string;
      }>;
      getHyprlandConfigStatus?: () => Promise<{ canWrite: boolean; path: string } | null>;

      // Wayland paste diagnostics
      getYdotoolStatus?: () => Promise<YdotoolStatus>;

      // Globe key listener for hotkey capture (macOS only)
      onGlobeKeyPressed?: (callback: () => void) => () => void;
      onGlobeKeyReleased?: (callback: () => void) => () => void;

      // Hotkey registration events
      onHotkeyFallbackUsed?: (
        callback: (data: { original: string; fallback: string }) => void
      ) => () => void;
      onHotkeyRegistrationFailed?: (
        callback: (data: { hotkey: string; error: string; suggestions: string[] }) => void
      ) => () => void;
      onSettingUpdated?: (
        callback: (data: { key: string; value: unknown; persist?: boolean }) => void
      ) => () => void;
      onDictationKeyActive?: (callback: (key: string) => void) => () => void;
      onWindowsPushToTalkUnavailable?: (
        callback: (data: { reason: string; message: string; hotkey?: string | null }) => void
      ) => () => void;
      getPendingWindowsListenerBlocked?: () => Promise<{
        reason: string;
        message: string;
        hotkey: string | null;
      } | null>;
      onLinuxHotkeyUnrecognized?: (callback: (hotkey: string) => void) => () => void;
      takeLinuxHotkeyRefusals?: () => Promise<{ hotkey: string; error: string }[]>;
      onLinuxPttPermissionDenied?: (callback: () => void) => () => void;

      // Settings shortcut (Cmd+, / Ctrl+,)
      onShowSettings?: (
        callback: (request: { hostId: string; requestId: number; section?: string }) => void
      ) => () => void;
      getSettingsDocumentId?: () => Promise<number | null>;
      setSettingsHostReady?: (hostId: string, ready: boolean, documentId: number) => void;
      acknowledgeSettingsOpen?: (hostId: string, requestId: number) => void;

      // Accessibility permission events (macOS)
      markMacAccessibilityFeaturesReady?: (expectedAccountScope?: ActiveAccountScope) => void;
      onAccessibilityMissing?: (callback: () => void) => () => void;
      checkAccessibilityTrusted?: () => Promise<boolean>;

      // Gemini API key management
      getGeminiKey: () => Promise<string | null>;
      saveGeminiKey: (key: string) => Promise<SecretSaveResult>;
      proxyGeminiTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        model?: string;
        language?: string;
        keyterms?: string[];
        geminiMode?: GeminiTranscriptionMode;
      }) => Promise<ProxyTranscriptionResult>;

      // Groq API key management
      getGroqKey: () => Promise<string | null>;
      saveGroqKey: (key: string) => Promise<SecretSaveResult>;
      getOpenrouterKey: () => Promise<string | null>;
      saveOpenrouterKey: (key: string) => Promise<SecretSaveResult>;

      // xAI API key management
      getXaiKey?: () => Promise<string | null>;
      saveXaiKey?: (key: string) => Promise<SecretSaveResult>;
      proxyXaiTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        language?: string;
        keyterms?: string[];
      }) => Promise<ProxyTranscriptionResult>;

      getSarvamKey: () => Promise<string | null>;
      saveSarvamKey: (key: string) => Promise<SecretSaveResult>;
      proxySarvamTranscription: (data: {
        audioBuffer: ArrayBuffer;
        model: string;
        language?: string;
        sarvamMode?: SarvamMode;
        sarvamCaptureId?: string;
        keyterms?: string[];
      }) => Promise<ProxyTranscriptionResult>;
      // Mistral API key management
      getMistralKey: () => Promise<string | null>;
      saveMistralKey: (key: string) => Promise<SecretSaveResult>;
      proxyMistralTranscription: (data: {
        audioBuffer: ArrayBuffer;
        model?: string;
        language?: string;
        contextBias?: string[];
      }) => Promise<ProxyTranscriptionResult>;

      // Zoom Scribe transcription (Fast HTTP; Live streams over dictation-realtime)
      proxyZoomScribeTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        mimeType?: string;
        model?: string;
        language?: string;
        vocabulary?: string[];
      }) => Promise<ProxyTranscriptionResult>;

      // Corti credential management
      getCortiClientId?: () => Promise<string | null>;
      saveCortiClientId?: (key: string) => Promise<SecretSaveResult>;
      getCortiClientSecret?: () => Promise<string | null>;
      saveCortiClientSecret?: (key: string) => Promise<SecretSaveResult>;
      getCortiKey?: () => Promise<string | null>;
      saveCortiKey?: (key: string) => Promise<SecretSaveResult>;
      proxyCortiTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        language: string;
        environment: string;
        tenant: string;
      }) => Promise<ProxyTranscriptionResult>;
      getTinfoilKey?: () => Promise<string | null>;
      saveTinfoilKey?: (key: string) => Promise<SecretSaveResult>;
      getTinfoilChatModels?: () => Promise<TinfoilCatalogModel[]>;
      proxyTinfoilTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        language?: string;
        prompt?: string;
      }) => Promise<ProxyTranscriptionResult>;
      getDeepgramKey?: () => Promise<string | null>;
      saveDeepgramKey?: (key: string) => Promise<SecretSaveResult>;
      getAssemblyAIKey?: () => Promise<string | null>;
      saveAssemblyAIKey?: (key: string) => Promise<SecretSaveResult>;
      getZoomScribeKey?: () => Promise<string | null>;
      saveZoomScribeKey?: (key: string) => Promise<SecretSaveResult>;
      proxyAssemblyAiTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        mimeType?: string;
        durationSeconds?: number | null;
        language?: string;
        keyterms?: string[];
      }) => Promise<ProxyTranscriptionResult & { cleanedText?: string }>;
      getElevenlabsKey?: () => Promise<string | null>;
      saveElevenlabsKey?: (key: string) => Promise<SecretSaveResult>;
      proxyElevenlabsTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        model?: string;
        language?: string;
        keyterms?: string[];
      }) => Promise<ProxyTranscriptionResult<{ acceptedKeyterms: string[] }>>;
      getCohereKey?: () => Promise<string | null>;
      saveCohereKey?: (key: string) => Promise<SecretSaveResult>;
      proxyCohereTranscription?: (data: {
        audioBuffer: ArrayBuffer;
        model?: string;
        language?: string;
      }) => Promise<ProxyTranscriptionResult>;

      // Custom endpoint API keys
      getSelfHostedSttHeaders?: () => Promise<string | null>;
      saveSelfHostedSttHeaders?: (value: string) => Promise<SecretSaveResult>;
      getCustomTranscriptionKey?: () => Promise<string | null>;
      saveCustomTranscriptionKey?: (key: string) => Promise<SecretSaveResult>;
      getCleanupCustomKey?: () => Promise<string | null>;
      saveCleanupCustomKey?: (key: string) => Promise<SecretSaveResult>;
      getNoteFormattingCustomKey?: () => Promise<string | null>;
      saveNoteFormattingCustomKey?: (key: string) => Promise<SecretSaveResult>;
      getTranslationCustomKey?: () => Promise<string | null>;
      saveTranslationCustomKey?: (key: string) => Promise<SecretSaveResult>;
      getDictationAgentCustomKey?: () => Promise<string | null>;
      saveDictationAgentCustomKey?: (key: string) => Promise<SecretSaveResult>;
      getDictationAgentVisionCustomKey?: () => Promise<string | null>;
      saveDictationAgentVisionCustomKey?: (key: string) => Promise<SecretSaveResult>;
      getChatAgentCustomKey?: () => Promise<string | null>;
      saveChatAgentCustomKey?: (key: string) => Promise<SecretSaveResult>;

      // Enterprise provider key persistence
      getBedrockRegion?: () => Promise<string | null>;
      saveBedrockRegion?: (value: string) => Promise<void>;
      getBedrockProfile?: () => Promise<string | null>;
      saveBedrockProfile?: (value: string) => Promise<void>;
      getBedrockAccessKeyId?: () => Promise<string | null>;
      saveBedrockAccessKeyId?: (key: string) => Promise<SecretSaveResult>;
      getBedrockSecretAccessKey?: () => Promise<string | null>;
      saveBedrockSecretAccessKey?: (key: string) => Promise<SecretSaveResult>;
      getBedrockSessionToken?: () => Promise<string | null>;
      saveBedrockSessionToken?: (key: string) => Promise<SecretSaveResult>;
      getAzureEndpoint?: () => Promise<string | null>;
      saveAzureEndpoint?: (value: string) => Promise<void>;
      getAzureApiKey?: () => Promise<string | null>;
      saveAzureApiKey?: (key: string) => Promise<SecretSaveResult>;
      getAzureDeployment?: () => Promise<string | null>;
      saveAzureDeployment?: (value: string) => Promise<void>;
      getAzureApiVersion?: () => Promise<string | null>;
      saveAzureApiVersion?: (value: string) => Promise<void>;
      getVertexProject?: () => Promise<string | null>;
      saveVertexProject?: (value: string) => Promise<void>;
      getVertexLocation?: () => Promise<string | null>;
      saveVertexLocation?: (value: string) => Promise<void>;
      getVertexApiKey?: () => Promise<string | null>;
      saveVertexApiKey?: (key: string) => Promise<SecretSaveResult>;
      testEnterpriseConnection?: (
        provider: string,
        config: Record<string, unknown>
      ) => Promise<{
        success: boolean;
        error?: string;
        messageKey?: string;
        messageParams?: Record<string, string | number>;
        action?: string;
        actionKey?: string;
        copyCommand?: string;
        technicalDetails?: {
          status?: number;
          exceptionType?: string;
          requestId?: string;
          underlyingError?: string;
        };
      }>;
      getManagedEnterpriseConfig?: (
        accountId: string,
        workspaceId: string,
        expectedAuthGeneration: number,
        forceRefresh?: boolean
      ) => Promise<{
        success: boolean;
        status?: "network" | "current" | "cached" | "error";
        accountId?: string | null;
        workspaceId?: string | null;
        authGeneration?: number | null;
        config?: ManagedEnterpriseConfig;
        code?: string;
        error?: string;
        enforcementRequired?: boolean;
        enforcedScopes?: string[];
        enforcedAudioOperations?: string[];
      }>;
      onManagedEnterpriseConfigChanged?: (
        callback: (snapshot: {
          accountId: string;
          workspaceId: string;
          authGeneration: number;
          config: ManagedEnterpriseConfig | null;
          code: string | null;
          enforcementRequired?: boolean;
          enforcedScopes?: string[];
          enforcedAudioOperations?: string[];
        }) => void
      ) => () => void;
      clearManagedEnterpriseIdentity?: (options?: {
        next?: { accountId: string; workspaceId: string | null };
      }) => Promise<void>;
      getPendingEnterpriseAudioTest?: (
        consume?: boolean
      ) => Promise<EnterpriseAudioTestLink | null>;
      claimEnterpriseAudioTest?: () => Promise<EnterpriseAudioTestLink | null>;
      onEnterpriseAudioTestRequested?: (callback: () => void) => () => void;
      enterpriseAudioImportBootstrap?: (data: {
        provider: "azure" | "openai-compatible";
        context: EnterpriseAudioSetupContext;
      }) => Promise<{ success: boolean; imported?: boolean; messageKey?: string }>;
      enterpriseAudioStatus?: (data: {
        provider: "azure" | "openai-compatible";
        context: EnterpriseAudioSetupContext;
      }) => Promise<{
        success: boolean;
        slots?: { slot: string; present: boolean }[];
        operations?: ("batch" | "realtime")[];
        configFingerprint?: string;
        messageKey?: string;
      }>;
      enterpriseAudioSaveCredential?: (data: {
        provider: "azure" | "openai-compatible";
        context: EnterpriseAudioSetupContext;
        slot: string;
        secret?: string;
        remove?: boolean;
      }) => Promise<{ success: boolean; messageKey?: string }>;
      enterpriseAudioTest?: (data: {
        provider: "azure" | "openai-compatible";
        context: EnterpriseAudioSetupContext;
        operation: "batch" | "realtime";
        allowInferenceValidation: boolean;
      }) => Promise<{ success: boolean; passed?: boolean; code?: string; messageKey?: string }>;
      managedTranscribe?: (data: {
        audioBuffer: ArrayBuffer;
        fileName: string;
        mimeType: string;
        language?: string;
        prompt?: string;
        managed: {
          provider: "azure" | "openai-compatible";
          context: ManagedEnterpriseRequestContext;
        };
      }) => Promise<{
        text?: string;
        warning?: string;
        error?: string;
        code?: string;
        messageKey?: string;
      }>;

      // Dictation key persistence (file-based for reliable startup)
      getDictationKey?: () => Promise<string | null>;
      getActiveDictationKey?: () => Promise<string>;
      getEffectiveDefaultHotkey?: () => Promise<string>;
      saveDictationKey?: (key: string) => Promise<void>;

      // Activation mode persistence (file-based for reliable startup)
      getActivationMode?: () => Promise<"tap" | "push">;
      saveActivationMode?: (mode: "tap" | "push") => Promise<void>;

      // Debug logging
      getLogLevel?: () => Promise<string>;
      onLogLevelChanged?: (callback: () => void) => () => void;
      log?: (entry: {
        level: string;
        message: string;
        meta?: any;
        scope?: string;
        source?: string;
      }) => Promise<void>;
      getDebugState: () => Promise<{
        enabled: boolean;
        logPath: string | null;
        logLevel: string;
      }>;
      setDebugLogging: (enabled: boolean) => Promise<{
        success: boolean;
        enabled?: boolean;
        logPath?: string | null;
        error?: string;
      }>;
      openLogsFolder: () => Promise<{ success: boolean; error?: string }>;
      getModelRegistryUpdates: () => Promise<boolean>;
      setModelRegistryUpdates: (enabled: boolean) => Promise<{ success: boolean; error?: string }>;

      // FFmpeg availability
      checkFFmpegAvailability: () => Promise<FFmpegAvailabilityResult>;
      getAudioDiagnostics: () => Promise<AudioDiagnosticsResult>;

      // System settings helpers
      requestMicrophoneAccess?: () => Promise<{ granted: boolean }>;
      checkMicrophoneAccess?: () => Promise<{ granted: boolean; status: string }>;
      getSystemDefaultMicrophone?: (options?: { refresh?: boolean; wait?: boolean }) => Promise<{
        name: string;
        nativeId?: string;
        platform: string;
        source: "system" | "unavailable";
      }>;
      checkSystemAudioAccess?: () => Promise<SystemAudioAccessResult>;
      requestSystemAudioAccess?: () => Promise<SystemAudioAccessResult>;
      openMicrophoneSettings?: () => Promise<{ success: boolean; error?: string }>;
      openSoundInputSettings?: () => Promise<{ success: boolean; error?: string }>;
      openRecordingDevicesSettings?: () => Promise<{ success: boolean; error?: string }>;
      openAccessibilitySettings?: () => Promise<{ success: boolean; error?: string }>;
      openSystemAudioSettings?: () => Promise<{ success: boolean; error?: string }>;
      openScreenRecordingSettings?: () => Promise<{ success: boolean; error?: string }>;
      openLoginItemsSettings?: () => Promise<{ success: boolean; error?: string }>;
      checkScreenRecordingAccess?: () => Promise<ScreenRecordingAccessResult>;
      requestScreenRecordingAccess?: () => Promise<ScreenRecordingAccessResult>;
      captureScreenContext?: (options?: {
        atCursor?: boolean;
        preuploadCloud?: boolean;
      }) => Promise<ScreenContextImage | null>;
      invalidateScreenContext?: () => void;
      setScreenContextEnabled?: (enabled: boolean) => Promise<{ success: boolean }>;
      toggleMediaPlayback?: () => Promise<boolean>;
      pauseMediaPlayback?: (sessionId: string) => Promise<boolean>;
      resumeMediaPlayback?: (sessionId: string, restore: boolean) => Promise<boolean>;
      getModelCacheRoot?: () => Promise<string>;
      openWhisperModelsFolder?: () => Promise<{ success: boolean; error?: string }>;

      // Windows Push-to-Talk notifications
      notifyActivationModeChanged?: (mode: "tap" | "push") => void;
      notifyHotkeyChanged?: (hotkey: string) => void;
      registerMeetingHotkey?: (hotkey: string) => Promise<{ success: boolean; message?: string }>;
      notifyFloatingIconAutoHideChanged?: (enabled: boolean) => void;
      onFloatingIconAutoHideChanged?: (callback: (enabled: boolean) => void) => () => void;
      notifyStartMinimizedChanged?: (enabled: boolean) => void;
      notifyPanelStartPositionChanged?: (position: string) => void;
      getMainWindowHorizontalDirection?: () => Promise<"left" | "right">;
      onMainWindowHorizontalDirectionChanged?: (
        callback: (direction: "left" | "right") => void
      ) => () => void;
      onMainWindowWillResize?: (
        callback: (resize: {
          bounds: Electron.Rectangle;
          anchor: "bottom-left" | "bottom-right" | "center";
        }) => void
      ) => () => void;

      // Auto-start at login. requiresApproval is macOS-only: SMAppService can
      // register the login item and still leave it awaiting approval in System
      // Settings, which otherwise looks like a toggle that will not stick.
      getAutoStartEnabled?: () => Promise<{ enabled: boolean; requiresApproval: boolean }>;
      setAutoStartEnabled?: (enabled: boolean) => Promise<{ success: boolean; error?: string }>;

      // Auth
      authClearSession?: (expectedGeneration?: number) => Promise<{
        success: boolean;
        tokenState?: AuthTokenState;
        code?: "AUTH_CONTEXT_CHANGED";
        error?: string;
      }>;
      authGetToken?: () => Promise<string | null>;
      authGetTokenState?: () => Promise<AuthTokenState>;
      authSetToken?: (
        token: string,
        expectedGeneration: number
      ) => Promise<AuthTokenMutationResult>;
      onAuthTokenStateChanged?: (
        callback: (state: { generation: number; hasToken: boolean }) => void
      ) => () => void;
      onBrowserSignInStatus?: (
        callback: (status: {
          status: "exchanging" | "failed" | "cancelled";
          reason?: string;
        }) => void
      ) => () => void;

      // OpenWhispr Cloud API
      cloudTranscribe?: (
        audioBuffer: ArrayBuffer,
        opts: {
          fourierAccount?: string;
          language?: string;
          prompt?: string;
          useCase?: string;
          diarization?: boolean;
          localDate?: string;
          analyticsOccurredAt?: string;
          // Why a managed-streaming user's dictation went batch (rollout metric).
          streamingFallbackReason?: string;
        } & SttDetectedLanguageFields &
          HostedSttTelemetry
      ) => Promise<
        {
          success: boolean;
          text?: string;
          warning?: string;
          clientTranscriptionId?: string;
          wordsUsed?: number;
          wordsRemaining?: number;
          limitReached?: boolean;
        } & PolicyFailureMetadata
      >;
      cancelCloudTranscription?: () => void;
      cloudReason?: (
        text: string,
        opts: {
          requestId?: string;
          timeoutSeconds?: number;
          model?: string;
          agentName?: string;
          customDictionary?: string[];
          sharedDictionary?: string[];
          customPrompt?: string;
          systemPrompt?: string;
          requestPurpose?: "agent";
          promptMode?: "cleanup" | "agent";
          purpose?: CloudReasonPurpose;
          screenContext?: ScreenContextImage;
          tone?: DictationTone;
          appCategory?: ToneAppCategory;
          language?: string;
          locale?: string;
          cleanupScript?: ChineseScriptTarget;
          cleanupEnglishVariant?: EnglishVariantTarget;
          streamingFallbackReason?: string;
        } & SttDetectedLanguageFields &
          HostedSttTelemetry
      ) => Promise<
        {
          success: boolean;
          text?: string;
          model?: string;
          provider?: string;
          promptMode?: string;
          matchType?: string;
          screenContextApplied?: boolean;
          /** Managed cleanup can return the raw transcript after an empty model reply. */
          cleanupApplied?: boolean;
        } & Partial<IpcErrorFields>
      >;
      cancelCloudReason?: (requestId?: string) => void;
      cloudStreamingUsage?: (
        text: string,
        audioDurationSeconds: number,
        opts?: {
          sendLogs?: boolean;
          sttProvider?: string;
          sttModel?: string;
          sttProcessingMs?: number;
          sttLanguage?: string;
          audioSizeBytes?: number;
          audioFormat?: string;
          clientTotalMs?: number;
          clientTranscriptionId?: string;
          localDate?: string;
          analyticsOccurredAt?: string;
          analyticsWordCount?: number;
          analyticsCounterVersion?: number;
        } & SttDetectedLanguageFields &
          HostedSttTelemetry
      ) => Promise<{
        success: boolean;
        wordsUsed?: number;
        wordsRemaining?: number;
        limitReached?: boolean;
        error?: string;
        code?: string;
      }>;
      cloudHealthCheck?: () => Promise<{
        ok: boolean;
        status?: number;
        code?: string;
        messageKey?: string;
      }>;
      cloudUsage?: () => Promise<
        UsageResponse & {
          success: boolean;
          error?: string;
          code?: string;
        }
      >;
      cloudCheckout?: (
        opts?: {
          plan?: "monthly" | "annual";
          tier?: "pro" | "business";
        },
        expectedAuthGeneration?: number
      ) => Promise<{
        success: boolean;
        url?: string;
        error?: string;
        code?: string;
      }>;
      cloudBillingPortal?: (expectedAuthGeneration?: number) => Promise<{
        success: boolean;
        url?: string;
        error?: string;
        code?: string;
      }>;
      cloudSwitchPlan?: (opts: {
        plan: "monthly" | "annual";
        tier: "pro" | "business";
      }) => Promise<{
        success: boolean;
        alreadyOnPlan?: boolean;
        error?: string;
      }>;
      cloudPreviewSwitch?: (opts: {
        plan: "monthly" | "annual";
        tier: "pro" | "business";
      }) => Promise<{
        success: boolean;
        immediateAmount?: number;
        currency?: string;
        currentPriceAmount?: number;
        currentInterval?: string;
        newPriceAmount?: number;
        newInterval?: string;
        nextBillingDate?: string;
        alreadyOnPlan?: boolean;
        error?: string;
      }>;

      // Authenticated cloud API proxy (`public: true` skips the auth requirement)
      getAffiliateCandidate?: () => Promise<{
        config: { domain: string } | null;
        candidate: { link: string; clickId: string | null; saved: boolean } | null;
        generation: number;
      }>;
      saveAffiliateCandidate?: (input: {
        link: string;
        clickId?: string | null;
        saved?: boolean;
        generation: number;
        expectedCandidate?: { link: string; clickId: string | null; saved: boolean };
      }) => Promise<void>;
      resolveAffiliateLink?: (
        link: string,
        generation: number
      ) => Promise<{ link: string; clickId: string }>;
      onAffiliateLink?: (callback: () => void) => () => void;
      cloudApiRequest?: (opts: {
        method?: string;
        path: string;
        body?: unknown;
        public?: boolean;
        expectedAuthGeneration?: number;
        cache?: "no-store";
      }) => Promise<
        {
          success: boolean;
          data?: unknown;
          serverDate?: string;
        } & PolicyFailureMetadata
      >;

      // Cloud audio file transcription
      transcribeAudioFileCloud?: (
        filePath: string,
        options?: {
          requestId?: string;
          purpose?: "dictation" | "upload";
          fourierAccount?: string;
          language?: string;
          prompt?: string;
        }
      ) => Promise<
        {
          success: boolean;
          text?: string;
          segments?: Array<{ text: string; start: number; end: number }>;
          warning?: string;
          failedChunks?: number;
          totalChunks?: number;
        } & PolicyFailureMetadata
      >;

      cancelUploadTranscription?: (requestId: string) => Promise<{ success: boolean }>;

      onUploadTranscriptionProgress?: (
        callback: (data: { stage: string; chunksTotal: number; chunksCompleted: number }) => void
      ) => () => void;

      // BYOK audio file transcription
      getSarvamKeyGeneration: () => Promise<number>;
      transcribeAudioFileByok?: (options: {
        sarvamMode?: SarvamMode;
        sarvamKeyGeneration?: number | null;
        keyterms?: string[];
        filePath: string;
        durationSeconds?: number;
        requestId?: string;
        purpose?: "dictation" | "upload";
        apiKey: string;
        baseUrl: string;
        model: string;
        diarize?: boolean;
        timestamps?: boolean;
        provider?: string;
        language?: string;
        environment?: string;
        tenant?: string;
        transcriptionMode?: string;
        remoteTranscriptionUrl?: string;
        remoteTranscriptionModel?: string;
        convertToWav?: boolean;
        managed?: {
          kind: "managed";
          provider: "azure" | "openai-compatible";
          deployment: string;
          context: ManagedEnterpriseRequestContext;
        };
      }) => Promise<{
        success: boolean;
        provider?: string;
        text?: string;
        error?: string;
        code?: string;
        messageKey?: string;
        diarized?: boolean;
        segments?: Array<{ text: string; start: number; end: number; speaker?: string }>;
        warning?: string;
        failedChunks?: number;
        totalChunks?: number;
      }>;

      // Usage limit events
      notifyLimitReached?: (data: { wordsUsed: number; limit: number }) => void;
      onLimitReached?: (
        callback: (data: { wordsUsed: number; limit: number }) => void
      ) => () => void;

      // Workspace invitation deep link
      onWorkspaceInvitationToken?: (callback: (token: string) => void) => () => void;
      getPendingInvitationToken?: () => Promise<string | null>;

      // AssemblyAI Streaming
      assemblyAiStreamingWarmup?: (options?: { sampleRate?: number; language?: string }) => Promise<
        {
          success: boolean;
          alreadyWarm?: boolean;
        } & PolicyFailureMetadata
      >;
      assemblyAiStreamingStart?: (options?: { sampleRate?: number; language?: string }) => Promise<
        {
          success: boolean;
          usedWarmConnection?: boolean;
        } & PolicyFailureMetadata
      >;
      assemblyAiStreamingSend?: (audioBuffer: ArrayBuffer) => void;
      assemblyAiStreamingForceEndpoint?: () => void;
      assemblyAiStreamingStop?: () => Promise<{
        success: boolean;
        text?: string;
        error?: string;
      }>;
      assemblyAiStreamingStatus?: () => Promise<{
        isConnected: boolean;
        sessionId: string | null;
      }>;
      onAssemblyAiPartialTranscript?: (callback: (text: string) => void) => () => void;
      onAssemblyAiFinalTranscript?: (callback: (text: string) => void) => () => void;
      onAssemblyAiError?: (callback: (error: string) => void) => () => void;
      onAssemblyAiSessionEnd?: (
        callback: (data: { audioDuration?: number; text?: string }) => void
      ) => () => void;

      // Referral stats
      getReferralStats?: () => Promise<{
        referralCode: string;
        referralLink: string;
        totalReferrals: number;
        completedReferrals: number;
        pendingReferrals: number;
        totalMonthsEarned: number;
        referrals: Array<{
          id: string;
          email: string;
          name: string;
          status: "pending" | "completed" | "rewarded";
          created_at: string;
          first_payment_at: string | null;
          words_used: number;
        }>;
      }>;

      sendReferralInvite?: (email: string) => Promise<{
        success: boolean;
        invite: {
          id: string;
          recipientEmail: string;
          status: "sent" | "failed" | "opened" | "converted";
          sentAt: string;
        };
      }>;

      getReferralInvites?: () => Promise<{
        invites: Array<{
          id: string;
          recipientEmail: string;
          status: "sent" | "failed" | "opened" | "converted";
          sentAt: string;
          openedAt?: string;
          convertedAt?: string;
        }>;
      }>;

      // Agent Mode
      updateVoiceAgentHotkey?: (hotkey: string) => Promise<{ success: boolean; message?: string }>;
      getVoiceAgentKey?: () => Promise<string>;
      updateTranslationHotkey?: (hotkey: string) => Promise<{ success: boolean; message?: string }>;
      getTranslationKey?: () => Promise<string>;
      updateAnnotateHotkey?: (hotkey: string) => Promise<{ success: boolean; message?: string }>;
      getAnnotateKey?: () => Promise<string>;
      updateTransformHotkey?: (
        transformId: string,
        hotkey: string,
        label?: string,
        options?: { labelOnly?: boolean }
      ) => Promise<{ success: boolean; message?: string }>;
      getTransformHotkeys?: () => Promise<Record<string, string>>;
      createAgentConversation?: (
        title: string,
        noteId?: number | null,
        spaceId?: number | null,
        folderId?: number | null
      ) => Promise<{
        id: number;
        title: string;
        note_id?: number | null;
        space_id?: number | null;
        folder_id?: number | null;
        created_at: string;
        updated_at: string;
      } | null>;
      getConversationsForNote?: (
        noteId: number,
        limit?: number
      ) => Promise<
        Array<{
          id: number;
          title: string;
          created_at: string;
          updated_at: string;
          message_count: number;
        }>
      >;
      getConversationsForContainer?: (
        spaceId: number,
        folderId?: number | null,
        limit?: number
      ) => Promise<
        Array<{
          id: number;
          title: string;
          created_at: string;
          updated_at: string;
          message_count: number;
        }>
      >;
      getAgentConversations?: (limit?: number) => Promise<
        Array<{
          id: number;
          title: string;
          archived_at?: string;
          cloud_id?: string;
          client_conversation_id?: string;
          created_at: string;
          updated_at: string;
        }>
      >;
      claimAgentConversation?: (
        id: number,
        ownerId: string
      ) => Promise<{
        owned: boolean;
        conversation: AgentConversationWithMessages | null;
      }>;
      releaseAgentConversation?: (id: number, ownerId: string) => Promise<void>;
      onAgentConversationReleased?: (
        callback: (event: { conversationId: number }) => void
      ) => () => void;
      protectConversation?: (
        id: number,
        notes: ReadonlyArray<Pick<NoteItem, "id" | "space_id">>,
        deviceOnly: boolean,
        expectedAccountId: string | null
      ) => Promise<{ success: boolean }>;
      getAgentConversation?: (id: number) => Promise<AgentConversationWithMessages | null>;
      deleteAgentConversation?: (id: number) => Promise<{ success: boolean }>;
      updateAgentConversationTitle?: (id: number, title: string) => Promise<{ success: boolean }>;
      addAgentMessage?: (
        conversationId: number,
        role: "user" | "assistant" | "system",
        content: string,
        metadata?: Record<string, unknown>
      ) => Promise<AgentMessageRow | null>;
      updateAgentMessage?: (
        id: number,
        content: string,
        metadata?: Record<string, unknown>
      ) => Promise<AgentMessageRow | null>;
      /** Null when the conversation is gone or the message isn't in it. */
      forkAgentConversation?: (
        conversationId: number,
        throughMessageId: number,
        forkContext?: string | null
      ) => Promise<AgentConversationWithMessages | null>;
      getAgentMessages?: (conversationId: number) => Promise<AgentMessageRow[]>;
      getAgentConversationsWithPreview?: (
        limit?: number,
        offset?: number,
        includeArchived?: boolean,
        spaceIds?: number[]
      ) => Promise<ConversationPreview[]>;
      searchAgentConversations?: (
        query: string,
        limit?: number,
        spaceIds?: number[]
      ) => Promise<ConversationPreview[]>;
      archiveAgentConversation?: (id: number) => Promise<{ success: boolean }>;
      unarchiveAgentConversation?: (id: number) => Promise<{ success: boolean }>;
      updateAgentConversationCloudId?: (
        id: number,
        cloudId: string
      ) => Promise<{ success: boolean }>;
      semanticSearchConversations?: (
        query: string,
        limit?: number,
        spaceIds?: number[]
      ) => Promise<ConversationPreview[]>;

      // Deepgram Streaming
      deepgramStreamingWarmup?: (options?: { sampleRate?: number; language?: string }) => Promise<{
        success: boolean;
        alreadyWarm?: boolean;
        error?: string;
        code?: string;
      }>;
      deepgramStreamingStart?: (options?: {
        sampleRate?: number;
        language?: string;
        forceNew?: boolean;
      }) => Promise<
        {
          success: boolean;
          usedWarmConnection?: boolean;
        } & PolicyFailureMetadata
      >;
      deepgramStreamingSend?: (audioBuffer: ArrayBuffer) => void;
      deepgramStreamingFinalize?: () => void;
      deepgramStreamingStop?: () => Promise<{
        success: boolean;
        text?: string;
        error?: string;
      }>;
      deepgramStreamingStatus?: () => Promise<{
        isConnected: boolean;
        sessionId: string | null;
      }>;
      onDeepgramPartialTranscript?: (callback: (text: string) => void) => () => void;
      onDeepgramFinalTranscript?: (callback: (text: string) => void) => () => void;
      onDeepgramError?: (callback: (error: string) => void) => () => void;
      onDeepgramSessionEnd?: (
        callback: (data: { audioDuration?: number; text?: string }) => void
      ) => () => void;

      // Gemini Live Streaming
      geminiStreamingWarmup?: (options?: DictationRealtimeSessionOptions) => Promise<
        {
          success: boolean;
          alreadyWarm?: boolean;
          supportsLivePartials?: boolean;
          error?: string;
        } & PolicyFailureMetadata
      >;
      geminiStreamingStart?: (
        options?: DictationRealtimeSessionOptions & { forceNew?: boolean }
      ) => Promise<
        {
          success: boolean;
          usedWarmConnection?: boolean;
          supportsLivePartials?: boolean;
          error?: string;
        } & PolicyFailureMetadata
      >;
      geminiStreamingSend?: (audioBuffer: ArrayBuffer) => void;
      geminiStreamingFinalize?: () => Promise<{
        success: boolean;
        text?: string;
        model?: string;
        audioBytesSent?: number;
        asrFinalMs?: number;
        cleanupStatus?: "complete" | "fallback" | "skipped";
        cleanupText?: string;
        cleanupError?: string;
        cleanup?: Record<string, unknown>;
        cleanupOptions?: Record<string, unknown>;
        error?: string;
      }>;
      geminiStreamingStop?: () => Promise<{
        success: boolean;
        text?: string;
        model?: string;
        audioBytesSent?: number;
        error?: string;
      }>;
      geminiStreamingStatus?: () => Promise<{ isConnected: boolean; isConnecting: boolean }>;
      onGeminiPartialTranscript?: (callback: (text: string) => void) => () => void;
      onGeminiFinalTranscript?: (callback: (text: string) => void) => () => void;
      onGeminiError?: (callback: (error: string) => void) => () => void;
      onGeminiSessionEnd?: (callback: (data: { text?: string }) => void) => () => void;

      // Corti streaming (BYOK)
      cortiStreamingWarmup?: (options?: {
        environment?: string;
        tenant?: string;
        language?: string;
        keyterms?: string[];
      }) => Promise<{ success: boolean } & PolicyFailureMetadata>;
      cortiStreamingStart?: (options?: {
        environment?: string;
        tenant?: string;
        language?: string;
        keyterms?: string[];
      }) => Promise<{ success: boolean } & PolicyFailureMetadata>;
      cortiStreamingSend?: (audioBuffer: ArrayBuffer) => void;
      cortiStreamingFinalize?: () => void;
      cortiStreamingStop?: () => Promise<{
        success: boolean;
        text?: string;
        model?: string;
        audioBytesSent?: number;
        error?: string;
      }>;
      cortiStreamingStatus?: () => Promise<{ isConnected: boolean; sessionId: string | null }>;
      onCortiPartialTranscript?: (callback: (text: string) => void) => () => void;
      onCortiFinalTranscript?: (callback: (text: string) => void) => () => void;
      onCortiError?: (callback: (error: string) => void) => () => void;
      onCortiSessionEnd?: (callback: (data: { text?: string }) => void) => () => void;

      // Agent cloud streaming (event-based)
      startAgentStream?: (
        requestId: string,
        messages: Array<{ role: string; content: string | Array<unknown> }>,
        opts?: {
          systemPrompt?: string;
          tools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
          screenContext?: { data: string; mediaType: string };
        }
      ) => void;
      cancelAgentStream?: (requestId: string) => void;
      onAgentStreamChunk?: (
        callback: (payload: {
          requestId: string;
          chunk: {
            type: "content" | "tool_call" | "done" | "error";
            text?: string;
            id?: string;
            name?: string;
            arguments?: string;
            finishReason?: string;
            message?: string;
          };
        }) => void
      ) => () => void;
      onAgentStreamError?: (
        callback: (payload: PolicyFailureMetadata & { requestId: string; error: string }) => void
      ) => () => void;
      onAgentStreamEnd?: (callback: (payload: { requestId: string }) => void) => () => void;

      productHelp: (
        id: string,
        input: { topic: string; page?: string }
      ) => Promise<import("../services/help/productHelp").HelpResult>;
      cancelProductHelp: (id: string) => void;
      productHelpBasics: () => Promise<import("../services/help/productHelp").HelpBasics>;

      // Agent cloud tools
      agentOpenNote?: (noteId: number) => Promise<{ success: boolean; error?: string }>;
      agentWebSearch?: (
        query: string,
        numResults?: number
      ) => Promise<
        {
          success: boolean;
          results?: Array<{
            title: string;
            url: string;
            text: string;
            publishedDate?: string;
          }>;
        } & PolicyFailureMetadata
      >;

      // Google Calendar
      gcalStartOAuth?: (
        requestId?: string
      ) => Promise<{ success: boolean; email?: string; error?: string }>;
      calendarCancelConnect?: (requestId: string) => Promise<boolean>;
      gcalDisconnect?: (email?: string) => Promise<{ success: boolean; error?: string }>;
      gcalGetConnectionStatus?: () => Promise<{
        connected: boolean;
        accounts: Array<{ email: string }>;
        email: string | null;
        // Main couldn't read the logins, so the list says nothing.
        failed?: boolean;
      }>;
      gcalGetCalendars?: () => Promise<{ success: boolean; calendars: any[] }>;
      gcalSetCalendarSelection?: (
        calendarId: string,
        isSelected: boolean
      ) => Promise<{ success: boolean; error?: string }>;
      gcalSetPrimaryOnly?: (value: boolean) => Promise<{ success: boolean; error?: string }>;
      gcalSyncEvents?: () => Promise<{ success: boolean; error?: string }>;
      gcalGetUpcomingEvents?: (
        windowMinutes?: number,
        options?: { includeAllDay?: boolean }
      ) => Promise<{ success: boolean; events: any[] }>;
      connectorStatus?: () => Promise<ConnectorStatus[]>;
      connectorPrepare?: (
        connectorId: string,
        action: string,
        args: Record<string, unknown>
      ) => Promise<ConnectorPrepareResult>;
      /** Reads provider data for the model (an issue search); never writes. */
      connectorQuery?: (
        connectorId: string,
        action: string,
        args: Record<string, unknown>
      ) => Promise<ConnectorQueryResult>;
      connectorCommit?: (actionId: string, edits: ConnectorEdits) => Promise<ConnectorCommitResult>;
      /** Where a pending card may send instead: its bound Slack login's channels. */
      connectorDestinations?: (actionId: string) => Promise<ConnectorDestinationsResult>;
      /** Cancels a pending approval, or a direct run (by its runId) still waiting on policy. */
      connectorCancel?: (
        actionId: string,
        reason: ConnectorCancelReason
      ) => Promise<{ cancelled: boolean }>;
      connectorRunDirect?: (
        connectorId: string,
        action: string,
        args: Record<string, unknown>,
        runId?: string
      ) => Promise<ConnectorDirectResult>;
      connectorRecentActions?: (
        connectorId: string,
        limit?: number
      ) => Promise<ConnectorActionRecord[]>;
      connectorFindContacts?: (
        query: string
      ) => Promise<{ contacts: ContactMatch[]; hasMore?: boolean; unavailableReason?: string }>;
      /**
       * A note's participants, plus its calendar event's organizer, minus the
       * user and rooms (main applies find_contact's exclusions).
       */
      connectorNoteAttendees?: (
        request: NoteAttendeesRequest
      ) => Promise<{ attendees: NoteAttendee[]; unavailableReason?: string }>;
      /** `loginDomain`: Salesforce's sandbox or My Domain sign-in host, when not the default. */
      connectorConnect?: (
        connectorId: string,
        options?: { loginDomain?: string }
      ) => Promise<ConnectorConnectResult>;
      /**
       * Stops this connector's connect in progress, whichever account started it
       * (including one still waiting on policy); the connect ends as oauth_cancelled.
       */
      connectorCancelConnect?: (connectorId: string) => Promise<ConnectorCancelConnectResult>;
      connectorDisconnect?: (connectorId: string) => Promise<ConnectorDisconnectResult>;
      onConnectorStatusChanged?: (callback: (statuses: ConnectorStatus[]) => void) => () => void;
      onConnectorConnectProgress?: (
        callback: (progress: ConnectorConnectProgress) => void
      ) => () => void;
      calendarGetAvailability?: (
        request: CalendarAvailabilityRequest
      ) => Promise<
        | { success: true; availability: CalendarAvailabilityResult }
        | { success: false; error: string }
      >;
      gcalGetEvent?: (eventId: string) => Promise<{
        success: boolean;
        event: CalendarEvent | null;
      }>;
      calendarGetLinkableEvents?: () => Promise<{
        success: boolean;
        events: LinkableCalendarEvent[];
      }>;

      // Contacts
      searchContacts: (query: string) => Promise<{
        success: boolean;
        contacts: Array<{ email: string; display_name: string | null }>;
      }>;
      /** People to invite: the same calendars and contacts the assistant's find_contact reads. */
      searchInviteContacts: (
        query: string,
        exclude: string[]
      ) => Promise<{
        success: boolean;
        contacts: Array<{ email: string; name: string | null }>;
      }>;
      upsertContact: (contact: {
        email: string;
        displayName?: string | null;
      }) => Promise<{ success: boolean }>;
      getMD5Hash: (text: string) => Promise<string>;

      // Meeting transcription (streaming, dual-channel)
      meetingTranscriptionPrepare?: (options: {
        sessionId?: string;
        enterpriseSetupMode?: ManagedEnterpriseRequestContext["setupMode"];
        enterpriseIdentity?: Pick<
          ManagedEnterpriseRequestContext,
          "accountId" | "workspaceId" | "authGeneration"
        >;
        provider?: string;
        mode?: string;
        baseUrl?: string;
        model?: string;
        sarvamMode?: SarvamMode;
        language?: string;
        keyterms?: string[];
      }) => Promise<{ success: boolean; alreadyPrepared?: boolean } & PolicyFailureMetadata>;
      meetingTranscriptionStart?: (options: {
        enterpriseSetupMode?: ManagedEnterpriseRequestContext["setupMode"];
        enterpriseIdentity?: Pick<
          ManagedEnterpriseRequestContext,
          "accountId" | "workspaceId" | "authGeneration"
        >;
        provider?: string;
        mode?: string;
        baseUrl?: string;
        model?: string;
        sarvamMode?: SarvamMode;
        language?: string;
        keyterms?: string[];
        noteId?: number | null;
        sessionId: string;
        autoEndEligible: boolean;
        aecEnabled?: boolean;
        speakerIndexBase?: number;
        sharedMic?: boolean;
        startSource?: MeetingStartSource;
      }) => Promise<
        {
          success: boolean;
          sessionId?: string;
          error?: string;
          systemAudioMode?: SystemAudioMode;
          systemAudioStrategy?: SystemAudioStrategy;
          oneOnOneAttendee?: { displayName: string; email: string | null } | null;
          speakerIndexBase?: number;
        } & PolicyFailureMetadata
      >;
      /** "accepted": main registered the start, so a stop can cancel it; "retrying": a fresh connection attempt follows. */
      onMeetingTranscriptionStartProgress?: (
        callback: (sessionId: string, phase: "accepted" | "retrying") => void
      ) => () => void;
      checkMeetingRecordingStart?: (options: {
        noteId: number | null;
        sessionId: string;
        reuseRecentNotice?: boolean;
      }) => Promise<MeetingRecordingAdmissionResult>;
      releaseMeetingRecordingStart?: (sessionId: string) => void;
      onMeetingRecordingAdmissionRevoked?: (
        callback: (data: {
          sessionId: string;
          code:
            | "POLICY_EXTERNAL_ATTENDEES"
            | "POLICY_ATTENDEES_UNVERIFIABLE"
            | "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED"
            | "AUDIO_OPERATION_CANCELLED";
        }) => void
      ) => () => void;
      onMeetingParticipantNoticePrompt?: (
        callback: (prompt: MeetingParticipantNoticePrompt) => void
      ) => () => void;
      onMeetingParticipantNoticeDismiss?: (
        callback: (data: { sessionId: string }) => void
      ) => () => void;
      onMeetingParticipantNoticePosted?: (
        callback: (data: MeetingParticipantNoticePosted) => void
      ) => () => void;
      onMeetingParticipantNoticeStatus?: (
        callback: (data: MeetingParticipantNoticeStatus) => void
      ) => () => void;
      answerMeetingParticipantNotice?: (
        sessionId: string,
        action: ParticipantNoticePromptAction
      ) => void;
      /** An OpenWhispr Cloud meeting that just stopped used up the month's meeting hours. */
      onMeetingLimitReached?: (callback: () => void) => () => void;
      isMeetingRecordingDisabled?: () => Promise<boolean>;
      meetingRecordingRefused?: (details: {
        noteId: number | null;
        startSource?: MeetingStartSource;
        reason: string;
      }) => Promise<void>;
      meetingTranscriptionSend?: (
        buffer: ArrayBuffer,
        source: "mic" | "system",
        capturedAt?: number
      ) => void;
      meetingTranscriptionSetSystemAudioAvailable?: (
        sessionId: string,
        available: boolean
      ) => Promise<{ success: boolean; reason?: "stale-session" }>;
      meetingTranscriptionSetMicMuted?: (
        sessionId: string,
        muted: boolean
      ) => Promise<{ success: boolean; reason?: "stale-session" }>;
      meetingTranscriptionStop?: (
        expectedSessionId?: string,
        reason?: MeetingStopReason
      ) => Promise<{
        success: boolean;
        transcript?: string;
        partialTranscript?: boolean;
        diarizationSessionId?: string;
        error?: string;
        reason?: "stale-session";
      }>;
      meetingTranscriptionCancel?: () => Promise<{
        success: boolean;
        reason?: "recording-active";
      }>;
      onMeetingTranscriptionSegment?: (
        callback: (data: {
          text: string;
          source: "mic" | "system";
          type: "partial" | "final" | "retract";
          timestamp?: number;
          endTimestamp?: number;
          replaceText?: string;
        }) => void
      ) => () => void;
      onMeetingSpeakerIdentified?: (
        callback: (data: {
          speakerId: string;
          displayName?: string | null;
          startTime: number;
          endTime: number;
          speechStartTime?: number;
          speechEndTime?: number;
          retainFromTime?: number;
          retroactive?: boolean;
          tentative?: boolean;
          rejudged?: boolean;
        }) => void
      ) => () => void;
      onMeetingSpeakersMerged?: (
        callback: (
          merges: Array<{
            keep: string;
            remove: string;
            displayName?: string | null;
            similarity: number;
          }>
        ) => void
      ) => () => void;
      onMeetingSpeakerNameCleared?: (
        callback: (data: { speakerId: string; displayName: string }) => void
      ) => () => void;
      onMeetingSessionSpeakerConfigUpdated?: (
        callback: (config: { enabled: boolean; expectedCount: number; auto?: boolean }) => void
      ) => () => void;
      onMeetingTranscriptionError?: (callback: (error: string) => void) => () => void;
      onMeetingTranscriptionFatalError?: (callback: (error: string) => void) => () => void;
      onMeetingSystemAudioSilent?: (
        callback: (data: { systemAudioStrategy: SystemAudioStrategy }) => void
      ) => () => void;
      onMeetingLocalTranscriptionLagging?: (
        callback: (data: { backlogSeconds: number }) => void
      ) => () => void;
      onMeetingLocalTranscriptionCaughtUp?: (callback: () => void) => () => void;
      onMeetingSystemAudioDegraded?: (callback: () => void) => () => void;
      onMeetingSystemAudioInterrupted?: (
        callback: (data: MeetingSystemAudioInterruption) => void
      ) => () => void;
      onMeetingSystemAudioResumed?: (callback: () => void) => () => void;

      // Speaker diarization
      downloadDiarizationModels?: () => Promise<{ success: boolean; error?: string }>;
      getDiarizationModelStatus?: () => Promise<{
        available: boolean;
        modelsDownloaded: boolean;
      }>;
      deleteDiarizationModels?: () => Promise<{ success: boolean }>;
      cancelDiarizationDownload?: () => Promise<{
        success: boolean;
        message?: string;
        error?: string;
      }>;
      mergeSpeakerText?: (
        segments: Array<{ start: number; end: number; speaker: string }>,
        text: string,
        duration: number
      ) => Promise<{
        success: boolean;
        text?: string;
        segments?: Array<{ text: string; start: number; end: number; speaker: string }>;
        error?: string;
      }>;
      diarizeAudioFile?: (
        filePath: string,
        options?: { numSpeakers?: number; threshold?: number; requestId?: string }
      ) => Promise<{
        success: boolean;
        segments?: Array<{ start: number; end: number; speaker: string }>;
        durationSeconds?: number;
        error?: string;
        code?: string;
      }>;
      onDiarizationDownloadProgress?: (callback: (data: any) => void) => () => void;
      onMeetingDiarizationComplete?: (
        callback: (data: {
          sessionId?: string;
          noteId?: number | null;
          segments: Array<{
            id: string;
            text: string;
            source: "mic" | "system";
            timestamp?: number;
            speaker?: string;
            speakerName?: string;
            speakerIsPlaceholder?: boolean;
            suggestedName?: string;
            suggestedProfileId?: number;
            speakerStatus?: "provisional" | "confirmed" | "suggested" | "locked";
            speakerLocked?: boolean;
            speakerLockSource?: "user" | "diarization" | "suggestion";
            splitGroupId?: string;
            splitParentText?: string;
          }>;
          speakerEmbeddings?: Record<string, number[]> | null;
          removedSegments?: RemovedTranscriptSegment[];
          splitLiveSpeakers?: SplitLiveSpeakers;
          reconciledLiveSpeakerIds?: Record<string, string>;
        }) => void
      ) => () => void;

      // Speaker name mapping
      getSpeakerMappings?: (noteId: number) => Promise<
        Array<{
          note_id: number;
          speaker_id: string;
          profile_id: number | null;
          display_name: string;
        }>
      >;
      setSpeakerMapping?: (
        noteId: number,
        speakerId: string,
        displayName: string,
        email?: string | null,
        profileId?: number | null
      ) => Promise<{ success: boolean; profileId: number | null }>;
      lockLiveMeetingSegment?: (
        noteId: number,
        segmentId: string,
        displayName: string,
        profileId?: number | null,
        email?: string | null,
        meta?: {
          speakerId?: string;
          startTime?: number;
          endTime?: number;
          text?: string;
          source?: "mic" | "system";
          isYou?: boolean;
        }
      ) => Promise<{ success: boolean; speakerId?: string | null; profileId?: number | null }>;
      removeSpeakerMapping?: (noteId: number, speakerId: string) => Promise<{ success: boolean }>;
      getSpeakerProfiles?: () => Promise<
        Array<{
          id: number;
          display_name: string;
          email: string | null;
          sample_count: number;
          created_at: string;
          updated_at: string;
        }>
      >;
      attachSpeakerEmail?: (
        profileId: number,
        email: string | null
      ) => Promise<{
        success: boolean;
        error?: string;
        profile?: {
          id: number;
          display_name: string;
          email: string | null;
          sample_count: number;
          created_at: string;
          updated_at: string;
        };
      }>;
      mergeNoteSpeakers?: (
        noteId: number,
        sourceSpeakerId: string,
        targetSpeakerId: string,
        targetDisplayName?: string | null,
        targetProfileId?: number | null
      ) => Promise<{ success: boolean; profileId?: number | null; error?: string }>;
      deleteSpeakerProfile?: (
        profileId: number
      ) => Promise<{ success: boolean; deleted?: boolean; error?: string }>;
      renameSpeakerProfile?: (
        profileId: number,
        displayName: string,
        email?: string | null
      ) => Promise<{
        success: boolean;
        error?: string;
        profile?: {
          id: number;
          display_name: string;
          email: string | null;
          sample_count: number;
          created_at: string;
          updated_at: string;
        };
      }>;
      mergeSpeakerProfiles?: (
        targetProfileId: number,
        sourceProfileId: number
      ) => Promise<{
        success: boolean;
        error?: string;
        profile?: {
          id: number;
          display_name: string;
          email: string | null;
          sample_count: number;
          created_at: string;
          updated_at: string;
        };
      }>;
      saveNoteSpeakerEmbeddings?: (
        noteId: number,
        embeddings: Record<string, number[]>
      ) => Promise<{ success: boolean }>;

      // Dictation realtime streaming
      dictationRealtimeWarmup?: (
        options: DictationRealtimeSessionOptions
      ) => Promise<{ success: boolean } & PolicyFailureMetadata>;
      dictationRealtimeStart?: (
        options: DictationRealtimeSessionOptions
      ) => Promise<{ success: boolean } & PolicyFailureMetadata>;
      dictationRealtimeSend?: (buffer: ArrayBuffer, captureId?: string) => void;
      reserveSarvamDictation?: (captureId: string) => void;
      releaseSarvamDictation?: (captureId: string) => void;
      dictationRealtimeFinalize?: (captureId?: string) => Promise<
        {
          success: boolean;
          text?: string;
        } & Partial<DictationLanguageMetadata & IpcErrorFields>
      >;
      dictationRealtimeStop?: (captureId?: string) => Promise<{
        success: boolean;
        text: string;
        model?: string;
        finalStatus?: "completed" | "failed" | "aborted";
      }>;
      dictationRealtimeAbort?: (captureId: string) => Promise<{ success: boolean }>;
      onDictationRealtimePartial?: (callback: (text: string) => void) => () => void;
      onDictationRealtimeFinal?: (callback: (text: string) => void) => () => void;
      onDictationRealtimeLanguage?: (
        callback: (metadata: DictationLanguageMetadata) => void
      ) => () => void;
      onDictationRealtimeError?: (
        callback: (error: string | (IpcErrorFields & { sarvamCaptureId: string })) => void
      ) => () => void;
      onDictationRealtimeSessionEnd?: (callback: (data: { text: string }) => void) => () => void;

      // Google Calendar event listeners
      onGcalConnectionChanged?: (callback: (data: any) => void) => () => void;
      onGcalEventsSynced?: (callback: (data: any) => void) => () => void;

      // Microsoft Calendar
      mcalStartOAuth?: (
        requestId?: string,
        options?: { loginHint?: string }
      ) => Promise<{
        success: boolean;
        email?: string;
        tenantId?: string | null;
        needsReconnect?: boolean;
        error?: string;
      }>;
      mcalDisconnect?: (email?: string) => Promise<{ success: boolean; error?: string }>;
      mcalGetConnectionStatus?: () => Promise<{
        connected: boolean;
        accounts: MicrosoftCalendarAccount[];
        // Main couldn't read the logins, so the list says nothing.
        failed?: boolean;
      }>;
      mcalSetPrimaryOnly?: (value: boolean) => Promise<{ success: boolean; error?: string }>;
      onMcalConnectionChanged?: (
        callback: (data: { accounts: MicrosoftCalendarAccount[] }) => void
      ) => () => void;
      onMcalEventsSynced?: (callback: (data: any) => void) => () => void;

      // Apple Calendar (macOS EventKit)
      acalConnect?: (
        requestId?: string
      ) => Promise<{ success: boolean; reason?: string; error?: string }>;
      acalDisconnect?: () => Promise<{ success: boolean; error?: string }>;
      acalGetConnectionStatus?: () => Promise<{ connected: boolean; sourceNames: string[] }>;
      openCalendarPrivacySettings?: () => Promise<{ success: boolean; error?: string }>;
      onAcalConnectionChanged?: (
        callback: (data: { connected: boolean; sourceNames: string[] }) => void
      ) => () => void;
      onAcalEventsSynced?: (callback: (data: any) => void) => () => void;

      syncNotificationPreferences?: (
        prefs: Partial<{
          notificationsEnabled: boolean;
          notifyMeetingDetection: boolean;
          notifyCalendarReminders: boolean;
          meetingProcessDetection: boolean;
          meetingDetectionIgnoredApps: MeetingDetectionApp[];
        }>
      ) => Promise<{ success: boolean }>;
      setSpeakerDiarizationEnabled?: (
        enabled: boolean
      ) => Promise<{ success: boolean; error?: string }>;
      setMeetingSessionSpeakerConfig?: (config: {
        enabled: boolean;
        expectedCount: number;
        countIsExplicit?: boolean;
        sharedMic?: boolean;
        sessionId?: string | null;
      }) => Promise<{ success: boolean; error?: string }>;
      getWhisperVadConfig?: () => Promise<{
        success: boolean;
        config?: {
          dictationSileroEnabled: boolean;
          noteRecordingSileroEnabled: boolean;
          meetingSileroEnabled: boolean;
          threshold: number;
          minSpeechDurationMs: number;
          minSilenceDurationMs: number;
          maxSpeechDurationS: number;
          speechPadMs: number;
          samplesOverlap: number;
        };
        error?: string;
      }>;
      setWhisperVadConfig?: (config: {
        dictationSileroEnabled?: boolean;
        noteRecordingSileroEnabled?: boolean;
        meetingSileroEnabled?: boolean;
        threshold?: number;
        minSpeechDurationMs?: number;
        minSilenceDurationMs?: number;
        maxSpeechDurationS?: number;
        speechPadMs?: number;
        samplesOverlap?: number;
      }) => Promise<{ success: boolean; config?: Record<string, unknown>; error?: string }>;
      onMeetingNotificationData?: (callback: (data: MeetingNotificationData) => void) => () => void;
      onMeetingAutoEndRequested?: (
        callback: (request: MeetingAutoEndRequest) => void
      ) => () => void;
      onMeetingStopRequested?: (callback: (request: { sessionId: string }) => void) => () => void;
      getMeetingNotificationDestination: () => Promise<MeetingResult<MeetingDestinationContext>>;
      selectMeetingNotificationFolder: (
        folder: MeetingFolderRef
      ) => Promise<MeetingResult<MeetingDestinationContext>>;
      createMeetingNotificationFolder: (request: {
        requestId: string;
        name: string;
        spaceId: number;
      }) => Promise<MeetingResult<MeetingDestinationContext & { createdFolder: MeetingFolderRef }>>;
      onMeetingNotificationFolderCreated: (
        callback: (hint: { folderId: number }) => void
      ) => () => void;
      setMeetingNotificationSurface: (
        state: MeetingSurfaceState
      ) => Promise<MeetingResult<{ width: number; height: number; maxHeight: number }>>;
      onMeetingNotificationSurfaceClosed: (
        callback: (data: { revision: number }) => void
      ) => () => void;
      onMeetingNotificationSurfaceResized: (
        callback: (data: { revision: number }) => void
      ) => () => void;
      getMeetingNotificationData?: () => Promise<MeetingNotificationData | null>;
      meetingNotificationReady?: () => Promise<void>;
      meetingNotificationRespond?: (
        detectionId: string,
        action: string,
        options?: {
          existingNote?: Pick<MeetingExistingNote, "noteId" | "spaceId" | "folderId">;
        }
      ) => Promise<MeetingResult<null>>;
      confirmMeetingNoteNavigation: (
        navigationId: string,
        status?: "ready" | "cancel"
      ) => Promise<MeetingResult<NoteItem>>;
      joinCalendarMeeting?: (
        eventId: string,
        notesOnly?: boolean
      ) => Promise<{ success: boolean; code?: string; error?: string }>;
      // Resolves with nothing once started, or with why it could not start.
      startManualMeeting?: () => Promise<{ success: false; code?: string; error: string } | void>;
      getPendingMeetingNoteNavigation?: () => Promise<{
        navigationId?: string;
        noteSessionId?: string;
        spaceId?: number;
        noteId: number;
        folderId: number | null;
        event: any;
        trigger?: "hotkey" | "manual" | "calendar-join";
        startSource?: MeetingStartSource;
      } | null>;
      onMeetingNoteNavigationPending?: (callback: () => void) => () => void;
      meetingNoteOpenedWithoutRecording?: (noteSessionId: string) => Promise<void>;
      meetingNoteClosed?: (noteSessionId: string) => Promise<void>;
      getPendingNoteNavigation?: () => Promise<{
        noteId: number;
        folderId?: number | null;
        recordingSessionId?: string;
      } | null>;
      onNoteNavigationPending?: (callback: () => void) => () => void;
      onPreviewText?: (callback: (text: string) => void) => () => void;
      onPreviewAppend?: (callback: (text: string) => void) => () => void;
      onPreviewHold?: (callback: (payload: { showCleanup: boolean }) => void) => () => void;
      onPreviewResult?: (callback: (payload: { text: string }) => void) => () => void;
      onPreviewHide?: (callback: () => void) => () => void;
      startDictationPreview?: (opts: {
        provider: string;
        model: string;
        language?: string;
        display?: boolean;
      }) => Promise<{ success: boolean; error?: string; code?: string }>;
      stopDictationPreview?: (opts?: { showCleanup?: boolean; flushed?: boolean }) => Promise<{
        success: boolean;
        streamed?: boolean;
        text?: string;
        error?: string;
        code?: string;
      }>;
      dismissDictationPreview?: () => Promise<{ success: boolean }>;
      updateDictationPreview?: (
        text: string,
        opts?: { openSession?: boolean }
      ) => Promise<{ success: boolean }>;
      completeDictationPreview?: (payload: { text?: string }) => Promise<{ success: boolean }>;
      hideDictationPreview?: () => Promise<{ success: boolean }>;
      sendDictationPreviewAudio?: (data: ArrayBuffer) => void;

      // Sync operations
      // A sync pass's upload queue: team rows (and rows that left a team), plus
      // shared private notes for "syncable". An omitted scope includes personal Backup.
      getPendingNotes?: (scope?: "private" | "team" | "syncable" | null) => Promise<NoteItem[]>;
      getPendingNoteDeletes?: () => Promise<NoteItem[]>;
      getNoteByClientId?: (clientNoteId: string) => Promise<NoteItem | null>;
      getNoteForCloudRow?: (
        clientNoteId: string | null | undefined,
        cloudId: string
      ) => Promise<NoteItem | null>;
      upsertNoteFromCloud?: {
        (
          cloudNote: Record<string, unknown>,
          localFolderId: number | null,
          localSpaceId?: number | null
        ): Promise<NoteItem | null>;
        // A pull pinned to a sign-in: refused once that sign-in is replaced.
        // newKeyIfTaken stores a cloud row whose key is taken under a key of
        // its own without taking over another account's local row.
        (
          cloudNote: Record<string, unknown>,
          localFolderId: number | null,
          localSpaceId: number | null | undefined,
          expectedAuthGeneration: number | undefined,
          options?: CloudRowWriteOptions
        ): Promise<NoteItem | StaleSyncWrite | null>;
      };
      markNoteCreatesAttempted?: (
        clientNoteIds: string[],
        expectedAuthGeneration?: number
      ) => Promise<string[]>;
      renewNoteCloudIdentity?: (
        id: number,
        expectedClientNoteId: string,
        expectedCloudId: string | null,
        expectedSpaceId: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; note?: NoteItem }>;
      getPrivatePlacementBackupCandidates?: (
        expectedAuthGeneration: number
      ) => Promise<PrivatePlacementBackupCandidates | StaleSyncWrite>;
      getPrivatePlacementBackupRows?: (
        expectedAuthGeneration: number,
        candidates: PrivatePlacementBackupCandidates
      ) => Promise<{
        success: boolean;
        notes?: PrivatePlacementBackupRow[];
        folders?: PrivatePlacementBackupRow[];
      }>;
      queueUnlinkedPrivateFolders?: (
        expectedAuthGeneration: number
      ) => Promise<number | StaleSyncWrite>;
      acknowledgeNoteCreate?: (
        id: number,
        snapshot: NoteCreateSnapshot,
        cloudId: string,
        cloudUpdatedAt?: string | null,
        ownerUserId?: string | null,
        options?: NoteCreateAckWriteOptions
      ) => Promise<NoteCreateAckResult | StaleSyncWrite>;
      markNoteSyncedIfUnchanged?: (
        id: number,
        snapshot: NoteUpdateSnapshot,
        expectedCloudId: string,
        cloudUpdatedAt?: string | null,
        ownerUserId?: string | null,
        cloudRevision?: number | null,
        cloudNote?: NoteCloudText | null,
        expectedAuthGeneration?: number
      ) => Promise<NoteUpdateAckResult | StaleSyncWrite>;
      setNoteCloudBase?: (
        id: number,
        cloudUpdatedAt: string | null,
        cloudRevision?: number | null,
        options?: NoteCloudBaseOptions
      ) => Promise<{ success: boolean; note?: NoteItem }>;
      setNoteOwnerFromCloud?: (id: number, ownerUserId: string) => Promise<void>;
      countTeamNotesMissingOwner?: () => Promise<number>;
      countNotesMissingRevision?: (scope?: "private" | "team" | null) => Promise<number>;
      markNoteSyncError?: (id: number) => Promise<void>;
      keepDeletedNoteTranscript?: (
        id: number,
        transcript: string,
        writeGuard: NoteWriteGuard
      ) => Promise<{ success: boolean; id?: number; code?: "note_live"; error?: string }>;
      restoreNoteAfterDeniedDelete?: (
        id: number
      ) => Promise<{ success: boolean; id: number; pending?: boolean }>;
      // A pulled delete passes the copy it decided from: a row written since
      // stays (code "note_changed") for the pull to decide again.
      hardDeleteNote?: (
        id: number,
        expectedAuthGeneration?: number,
        options?: { expected?: NoteDeleteExpectation }
      ) => Promise<
        { success: boolean; id: number; code?: "note_changed"; error?: string } | StaleSyncWrite
      >;

      // An omitted scope includes personal folders for consented Backup.
      getPendingFolders?: (scope?: "private" | "team" | null) => Promise<FolderItem[]>;
      getFolderByClientId?: (clientFolderId: string) => Promise<FolderItem | null>;
      // The active account's folder bound to that cloud folder, under any key.
      getFolderByCloudId?: (cloudId: string) => Promise<FolderItem | null>;
      // Given an auth generation (a pull pinned to a sign-in), refused once
      // that sign-in is replaced. Options as for upsertNoteFromCloud.
      upsertFolderFromCloud?: (
        cloudFolder: Record<string, unknown>,
        localSpaceId?: number | null,
        expectedAuthGeneration?: number,
        options?: CloudRowWriteOptions
      ) => Promise<FolderItem | StaleSyncWrite>;
      acknowledgeFolderCreate?: (
        id: number,
        snapshot: FolderPushSnapshot,
        expectedCloudId: string | null,
        responseClientFolderId: string,
        cloudId: string,
        cloudUpdatedAt?: string | null,
        expectedAuthGeneration?: number
      ) => Promise<FolderAckResult | StaleSyncWrite>;
      markFolderSyncedIfUnchanged?: (
        id: number,
        snapshot: FolderPushSnapshot,
        expectedCloudId: string,
        expectedAuthGeneration?: number
      ) => Promise<FolderAckResult | StaleSyncWrite>;
      ensureAccountDefaultFolders?: (
        foreignCloudIds: string[],
        expectedScope: ActiveAccountScope
      ) => Promise<void>;
      getFolderIdMap?: () => Promise<FolderItem[]>;
      applyCloudFolderParents?: (
        links: Array<{
          cloudId: string;
          parentCloudId: string | null;
          snapshot: FolderPushSnapshot;
          adoptIfPending?: boolean;
        }>,
        expectedAuthGeneration?: number
      ) => Promise<void | StaleSyncWrite>;
      getPendingFolderDeletes?: () => Promise<FolderItem[]>;
      restoreFolderAfterDeniedDelete?: (id: number) => Promise<{
        success: boolean;
        id: number;
        folder?: FolderItem;
        notes?: NoteItem[];
        subfolders?: FolderItem[];
        conversationIds?: number[];
        reason?: "name-taken";
        error?: string;
      }>;
      hardDeleteFolder?: (
        id: number,
        expectedAuthGeneration?: number,
        options?: { preserveDirtyNotes?: boolean }
      ) => Promise<
        | {
            success: boolean;
            id: number;
            noteIds?: number[];
            preservedNotes?: NoteItem[];
            unfiledNotes?: NoteItem[];
            error?: string;
          }
        | StaleSyncWrite
      >;
      // A new client identity and no cloud link: the folder's cloud row is
      // left to whoever still has it.
      forkFolderIdentity?: (id: number) => Promise<{ success: boolean }>;
      relocateRevokedFolder?: (
        id: number,
        privateSpaceId: number,
        preserveFolder?: boolean
      ) => Promise<{
        success: boolean;
        folder?: FolderItem | null;
        relocatedNotes?: NoteItem[];
        deletedNoteIds?: number[];
        error?: string;
      }>;

      getPendingConversations?: () => Promise<ConversationPreview[]>;
      getPendingConversationDeletes?: () => Promise<ConversationPreview[]>;
      getConversationByClientId?: (clientId: string) => Promise<ConversationPreview | null>;
      /** Hands an unattributed chat to the account whose cloud returned it; its messages stay. */
      claimConversationFromCloud?: (
        cloudConv: Record<string, unknown>,
        expectedAuthGeneration: number
      ) => Promise<ConversationPreview | StaleSyncWrite | null>;
      upsertConversationFromCloud?: (
        cloudConv: Record<string, unknown>,
        messages: Array<Record<string, unknown>>,
        snapshot: ConversationPreview | null,
        expectedAuthGeneration: number
      ) => Promise<ConversationPreview | StaleSyncWrite | null>;
      markConversationCreateAttempted?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; stale?: boolean }>;
      /** Queues a linked chat whose cloud copy is missing messages for the next push. */
      markConversationPending?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; stale?: boolean }>;
      getSyncedLinkedConversations?: (
        expectedAuthGeneration: number
      ) => Promise<Array<{ id: number; cloud_id: string }> | StaleSyncWrite>;
      clearConversationCreateAttempted?: (id: number) => Promise<void>;
      acknowledgeConversationCreate?: (
        id: number,
        snapshot: ConversationCreateSnapshot,
        cloudId: string,
        accountId: string,
        authGeneration: number
      ) => Promise<ConversationCreateAckResult | undefined>;
      markConversationSynced?: (
        id: number,
        cloudId: string,
        snapshot: ConversationCreateSnapshot | null,
        cloudUpdatedAt: string | null,
        accountId: string,
        authGeneration: number
      ) => Promise<{ success: boolean } | undefined>;
      replaceConversationClientId?: (
        id: number,
        expectedClientId: string | null,
        accountId: string,
        authGeneration: number
      ) => Promise<{ success: boolean }>;
      hardDeleteConversation?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean } | StaleSyncWrite>;

      getPendingTranscriptions?: () => Promise<TranscriptionItem[]>;
      getTranscriptionByClientId?: (clientId: string) => Promise<TranscriptionItem | null>;
      getTranscriptionByCloudId?: (cloudId: string) => Promise<TranscriptionItem | null>;
      upsertTranscriptionFromCloud?: (
        cloudTranscription: Record<string, unknown>,
        expectedAuthGeneration: number
      ) => Promise<TranscriptionItem | StaleSyncWrite | null>;
      markTranscriptionSynced?: (
        id: number,
        cloudId: string,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; stale?: boolean }>;
      getPendingTranscriptionDeletes?: () => Promise<TranscriptionItem[]>;
      hardDeleteTranscription?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; id: number } | StaleSyncWrite>;

      getPendingDictionary?: () => Promise<DictionaryEntryItem[]>;
      getPendingDictionaryDeletes?: () => Promise<DictionaryEntryItem[]>;
      getDictionaryByClientId?: (clientDictId: string) => Promise<DictionaryEntryItem | null>;
      upsertDictionaryFromCloud?: (
        cloudEntry: Record<string, unknown>,
        expectedAuthGeneration: number
      ) => Promise<DictionaryEntryItem | StaleSyncWrite | null>;
      /** `pushed` (the row as pushed) keeps a row edited since then pending. */
      markDictionarySynced?: (
        id: number,
        cloudId: string,
        serverUpdatedAt: string | undefined,
        expectedWord: string | undefined,
        expectedSource: DictionaryEntryItem["source"] | undefined,
        serverSource: DictionaryEntryItem["source"] | undefined,
        pushed: Pick<DictionaryEntryItem, "word" | "shared_at" | "updated_at"> | undefined,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; changes: number; stale?: boolean }>;
      hardDeleteDictionary?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; id: number } | StaleSyncWrite>;
      clearDictionaryCloudId?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; stale?: boolean }>;
      /** Claims a pending word whose edit outlives its cloud tombstone, for re-creation. */
      keepNewerDictionaryEdit?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean } | StaleSyncWrite>;
      broadcastDictionaryUpdated?: () => Promise<{ success: boolean }>;
      /**
       * Live personal words matching `words` case-insensitively, in their stored
       * spelling. `accountId` is null on an unattributed row, whose cloud id may
       * be another account's.
       */
      getDictionaryEntriesByWords?: (
        words: string[]
      ) => Promise<Array<{ word: string; cloudId: string | null; accountId: string | null }>>;
      /**
       * Records a share the server accepted; sync state is left unchanged, except
       * for `pendingWords`, which went as plain words and still need shared_at pushed.
       */
      markDictionaryWordsShared?: (
        words: string[],
        sharedAt: string,
        options: { pendingWords?: string[]; expectedAuthGeneration: number | null }
      ) => Promise<{ marked: string[]; stale?: boolean }>;
      /** Live personal words that were shared into a team list. */
      getMovedDictionaryWords?: () => Promise<string[]>;
      /** Removes moved personal words whose shared copy is gone for the sharer. */
      /** `includeSynced: false` leaves rows the cloud has to the personal pull. */
      retireMovedDictionaryWords?: (
        words: string[],
        options: { includeSynced?: boolean; expectedAuthGeneration: number | null }
      ) => Promise<{ retired: string[]; stale?: boolean }>;
      /** Brings back fallbacks retired for these words, once their shared copy returns. */
      reviveRetiredDictionaryWords?: (
        words: string[],
        options: { expectedAuthGeneration: number | null }
      ) => Promise<{ revived: string[]; stale?: boolean }>;

      getSharedDictionary?: (workspaceId: string) => Promise<SharedDictionarySnapshot>;
      applySharedDictionaryPull?: (
        workspaceId: string,
        change: { upserts: CloudSharedEntry[]; deletedIds: string[]; meta?: SharedDictionaryMeta }
      ) => Promise<{ changed: number }>;
      /** Snapshot write: the workspace's entries become exactly `full.entries`. */
      replaceSharedDictionary?: (
        workspaceId: string,
        full: { entries: CloudSharedEntry[]; meta: SharedDictionaryMeta }
      ) => Promise<{ changed: number }>;
      applySharedDictionaryHides?: (
        workspaceId: string,
        change: { hidden: SharedDictionaryHideRecord[]; unhidden: string[] }
      ) => Promise<{ changed: number }>;
      replaceSharedDictionaryHides?: (
        workspaceId: string,
        hidden: SharedDictionaryHideRecord[]
      ) => Promise<{ changed: number }>;
      /** With no workspace, clears every workspace's shared words. `changed` counts rows removed. */
      clearSharedDictionary?: (
        workspaceId?: string,
        expectedGeneration?: number
      ) => Promise<{ changed: number; code?: "AUTH_CONTEXT_CHANGED" }>;
      /** Clears every workspace's shared words except these workspaces'. */
      pruneSharedDictionary?: (keepWorkspaceIds: string[]) => Promise<{ changed: number }>;
      /** Sends capped prompt hints for auto-learn and eligible shared hints for local hotwords. */
      setSharedDictionaryHints?: (
        promptHints: SharedHintWords,
        hotwordHints: ScopedSharedHintWords
      ) => Promise<void>;

      getPendingSnippets?: () => Promise<SnippetEntryItem[]>;
      getPendingSnippetDeletes?: () => Promise<SnippetEntryItem[]>;
      getSnippetForCloudMerge?: (
        cloudEntry: Record<string, unknown>,
        expectedAuthGeneration: number
      ) => Promise<SnippetEntryItem | StaleSyncWrite | null>;
      upsertSnippetFromCloud?: (
        cloudEntry: Record<string, unknown>,
        expectedAuthGeneration: number
      ) => Promise<SnippetEntryItem | StaleSyncWrite | null>;
      markSnippetSynced?: (
        id: number,
        cloudId: string,
        serverUpdatedAt: string | undefined,
        expectedTrigger: string | undefined,
        expectedReplacement: string | undefined,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; changes: number; stale?: boolean }>;
      hardDeleteSnippet?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; id: number } | StaleSyncWrite>;
      clearSnippetCloudId?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean; stale?: boolean }>;
      /** As keepNewerDictionaryEdit, for a snippet. */
      keepNewerSnippetEdit?: (
        id: number,
        expectedAuthGeneration: number
      ) => Promise<{ success: boolean } | StaleSyncWrite>;
      broadcastSnippetsUpdated?: () => Promise<{ success: boolean }>;

      getPendingSkills?: () => Promise<SkillSyncRow[]>;
      getPendingSkillDeletes?: () => Promise<SkillSyncRow[]>;
      exportSkillForCloud?: (name: string) => Promise<SkillCloudExport>;
      getSkillForCloudMerge?: (
        cloudEntry: CloudSkillMeta
      ) => Promise<SkillSyncRow | null | SkillSyncUnavailable>;
      /** False when the entry was skipped for good; a failed write answers why. */
      applySkillFromCloud?: (
        cloudEntry: CloudSkillEntry,
        expectedLocal: SkillSyncRow | null
      ) => Promise<boolean | { ok: false; error: SkillWriteError }>;
      markSkillSynced?: (
        name: string,
        cloudId: string,
        serverUpdatedAt: string | undefined,
        expectedHash: string,
        expectedEnabled: boolean
      ) => Promise<{ success: boolean; changes: number } | null>;
      hardDeleteSkill?: (name: string) => Promise<{ success: boolean } | null>;
      queueSkillCloudDelete?: (
        name: string,
        cloudId: string
      ) => Promise<{ success: boolean } | null>;
      clearSkillCloudId?: (name: string) => Promise<{ success: boolean } | null>;
      broadcastSkillsUpdated?: () => Promise<void>;
    };

    api?: {
      sendDebugLog: (message: string) => void;
    };
  }
}
