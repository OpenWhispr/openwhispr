// Android's copy of the app types (src/types/index.ts as beta had it).
import type {
  InferenceScope,
  InferenceSelection,
  InferenceRoute,
  MobileInferenceScope,
  SpeakerTurn,
} from '@/android/providers/mobileProviders';

export type ProcessingMode = 'cloud' | 'private' | 'providers';
export type TranscriptionProvider = 'local' | 'cloud' | 'byok';
export type KeyboardTone = 'default' | 'formal' | 'casual' | 'very_casual' | 'excited';
// The kind of app a dictation goes into, as openwhispr-api's /api/reason takes it (`appCategory`).
export type ToneAppCategory = 'personal' | 'work' | 'email' | 'other';
export type AndroidStyleContext = 'personal' | 'work' | 'email' | 'notes';
export type InferenceMode = 'openwhispr' | 'local' | 'providers';

export type AndroidSpeechModelId =
  | 'openwhispr-ribbon-1'
  | 'parakeet-v3'
  | 'moonshine-tiny'
  | 'moonshine-small';
export type AndroidTextEditModelId =
  | 'openwhispr-text-edit-0.8b-v1-q8_0'
  | 'openwhispr-text-edit-2b-v1-q4_k_m'
  | 'openwhispr-text-edit-4b-v1-q4_k_m';
export type AndroidTextModelId = 'qwen-small' | 'qwen-balanced' | 'qwen35-2b';
export type AndroidCleanupModelId = AndroidTextEditModelId | AndroidTextModelId;

export interface UserConfig {
  androidTextModel?: AndroidTextModelId;
  androidCleanupModel?: AndroidCleanupModelId;
  androidSpeechModel?: AndroidSpeechModelId;
  androidHistoryDays?: number;
  insightsSyncEnabled?: boolean;
  androidBubbleSize?: number;
  androidTranslationTarget?: { code: string; label: string };
  androidStyleContext?: AndroidStyleContext;
  androidStyleTones?: Partial<Record<AndroidStyleContext, KeyboardTone>>;
  inference?: Partial<Record<InferenceScope, InferenceSelection>>;
  rememberedInference?: Partial<Record<InferenceScope, Record<string, InferenceSelection>>>;
  // Workflows set automatically, by Local Mode holding them on this iPhone or a dictation change
  // keeping them where they ran, as opposed to ones the user chose on their own page; a dictation
  // change keeps these and only onboarding releases them.
  pinnedInference?: MobileInferenceScope[];
  // Android Local Mode returns to the previous provider and its automatic workflow selections.
  privateModeReturn?: { pinned: Partial<Record<MobileInferenceScope, InferenceSelection>> };
  // Set once a config follows Local Mode's OpenWhispr Cloud defaults for uploads and cleanup. New
  // installs start with it; older configs get it from localModeUpgradeConfig at launch.
  localModeUpgraded?: boolean;
  // Set once note chat has its own selection, copied from the voice assistant's it used to share.
  // New installs start with it; older configs get it from noteChatSplitConfig at launch.
  noteChatSplit?: boolean;
  // Set once note formatting follows its own selection in Local Mode instead of running on this
  // iPhone. New installs start with it; older configs get it from notesLocalModeSplitConfig.
  notesLocalModeSplit?: boolean;
  // Set once the Assistant has its own selection, copied from Text cleanup's that it followed while
  // nothing was saved for it. New installs start with it; older configs get it from
  // assistantSplitConfig at launch.
  assistantSplit?: boolean;
  defaultMode: ProcessingMode;
  cleanupEnabled?: boolean;
  autoGenerateNoteTitle?: boolean;
  autoLearnCorrections?: boolean;
  preferredLanguage?: string;
  languages?: string[];
  cloudBackupEnabled?: boolean;
  usageAnalyticsEnabled?: boolean;
  // Its own key, so dismissing the old notes-list voice card doesn't also hide this.
  voiceSetupBannerDismissedAt?: string;
  // One-time Parakeet nudges on the Home banner: pick a language to unlock the
  // faster on-device model / download the faster model for a qualifying language.
  parakeetAutoLanguageNudgeDismissedAt?: string;
  parakeetUpgradeNudgeDismissedAt?: string;
  // One-time Home nudge toward the hardware-keyboard dictation shortcut, shown
  // the first time a hardware keyboard is attached.
  hardwareKeyboardNudgeDismissedAt?: string;
  // When Google Play's rating prompt was last requested (src/android/lib/appReview.ts).
  appReviewRequestedAt?: string;
  keyboardTone?: KeyboardTone;
  // Apple Foundation Models local generation for notes. Default on; users can
  // disable it from AI Models.
  appleLocalIntelligenceEnabled?: boolean;
  // Voice assistant: the keyboard's compose wand (Cloud and Bring Your Own Key, default on)
  dictationAgentEnabled?: boolean;
  // Note chat, which once shared dictationAgentEnabled's switch (saved apart by noteChatSplitConfig).
  noteChatEnabled?: boolean;
  dictationAgentName?: string;
  dictationAgentShareContext?: boolean;
}

export function inferenceToProcessingMode(mode: InferenceMode): ProcessingMode {
  return mode === 'local' ? 'private' : mode === 'providers' ? 'providers' : 'cloud';
}

export function processingToInferenceMode(mode: ProcessingMode): InferenceMode {
  return mode === 'private' ? 'local' : mode === 'providers' ? 'providers' : 'openwhispr';
}

export interface TextInferenceSnapshot {
  cleanupRoute?: InferenceRoute;
  agentRoute?: InferenceRoute;
  cleanupUnavailable?: string;
  agentUnavailable?: string;
}

// Dictation and uploads only take the cleanup route; the Assistant's route belongs to the bubble's
// Assistant, Translate and Edit selection jobs and the keyboard's wand jobs.
export type CleanupInferenceSnapshot = Pick<
  TextInferenceSnapshot,
  'cleanupRoute' | 'cleanupUnavailable'
>;

export interface Transcript extends CleanupInferenceSnapshot {
  cleanupWarning?: string;
  inferenceRoute?: Extract<InferenceRoute, { mode: 'providers' }>;
  id: string;
  text: string;
  originalText?: string;
  reasonedText?: string;
  createdAt: number;
  updatedAt: number;
  audioUrl?: string;
  audioFileName?: string;
  audioMimeType?: string;
  duration?: number;
  provider: TranscriptionProvider;
  status?: 'completed' | 'failed';
  errorMessage?: string;
  requestContext?: 'keyboard' | 'recording' | 'file';
  keyboardTone?: KeyboardTone;
  jobId?: string;
  clientTranscriptionId?: string;
  retryCount?: number;
}

export interface ReasoningRequest {
  inferenceScope?: InferenceScope;
  inferenceRoute?: InferenceRoute;
  text: string;
  model?: string;
  systemPrompt?: string;
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  // When systemPrompt is omitted, the API resolves the cleanup prompt via
  // openwhispr-api/lib/prompts.ts: `language` is the spoken dictation language,
  // and `locale` is the UI locale (omitted on English-only Mobile).
  language?: string;
  locale?: string;
  customDictionary?: string[];
  // Teammates' words (at most 200, 2,000 characters), kept apart from the
  // personal customDictionary: the API and the prompts built here quote them as
  // data. Omitted when empty, so a personal-only request is what it always was.
  sharedDictionary?: string[];
  // Keyboard dictation tone. Sent only for keyboard cleanup with a non-default
  // tone; the API appends a matching instruction in cleanup mode unless a
  // custom prompt is set.
  tone?: KeyboardTone;
  // The kind of app the text goes into, sent with a tone: the API (and the provider prompt built
  // here) adds a line saying it is a chat message or an email. Never set without a tone.
  appCategory?: ToneAppCategory;
  // User's custom cleanup prompt, sent as a TEMPLATE: the API substitutes
  // {{agentName}} and still appends language and dictionary, but no tone.
  // Ignored when systemPrompt is set.
  customPrompt?: string;
  // Fills {{agentName}} in the cleanup prompt, which keeps the assistant's name
  // as dictated words.
  agentName?: string;
  routing?: ReasoningRoutingOptions;
  // "agent" for the bubble's Assistant, Translate and Edit selection, so OpenWhispr Cloud applies a
  // workspace's "assistant off" switch to them (403 POLICY_FEATURE_BLOCKED) as it does on desktop.
  requestPurpose?: 'agent';
}

export interface ReasoningResponse {
  text: string;
  model: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface ReasoningRoutingOptions {
  isPrivateNote?: boolean;
  allowCloudFallback?: boolean;
  // The provider route is the one the user saved for this workflow, which is their
  // consent to send it this content, even in On-Device mode.
  sendToChosenProvider?: boolean;
}

export type LocalReasoningStatus =
  | 'ready'
  | 'disabled'
  | 'unavailable'
  // This iPhone can never run Apple Intelligence, or not on its iOS version.
  | 'unsupportedDevice'
  | 'unsupportedOS'
  | 'appleIntelligenceOff'
  | 'modelNotReady'
  // Apple Intelligence doesn't support the iPhone's language, which Settings can change.
  | 'unsupportedLanguage';

export interface LocalReasoningReadiness {
  status: LocalReasoningStatus;
  contextSize?: number;
  tokenCounting?: boolean;
  // The iPhone's language, named for unsupportedLanguage.
  deviceLanguage?: string;
}

export type LocalReasoningErrorCode =
  | 'APPLE_LLM_GUARDRAIL'
  | 'APPLE_LLM_CONTEXT_LIMIT'
  | 'APPLE_LLM_OUTPUT_LIMIT'
  | 'APPLE_LLM_RATE_LIMITED'
  | 'APPLE_LLM_UNAVAILABLE'
  | 'APPLE_LLM_UNSUPPORTED_LANGUAGE'
  | 'APPLE_LLM_FAILED'
  | 'APPLE_LLM_CANCELLED'
  | 'LOCAL_CONTEXT_LIMIT'
  | 'LOCAL_REASONING_UNAVAILABLE'
  | 'LOCAL_REASONING_FAILED';

export interface MeetingActionItem {
  text: string;
  owner?: string | null;
}

export interface StructuredMeetingNotes {
  summary: string;
  keyDiscussionPoints: string[];
  decisions: string[];
  actionItems: MeetingActionItem[];
  followUps: string[];
}

// What the audio is for. /api/transcribe applies org policy to it instead of
// inferring it from requestContext, where 'recording' would fit a meeting too.
export type AudioPurpose = 'dictation' | 'meeting' | 'upload';

export interface TranscriptionRequest extends CleanupInferenceSnapshot {
  signal?: AbortSignal;
  inferenceRoute?: Extract<InferenceRoute, { mode: 'providers' }>;
  audioUri: string;
  provider: TranscriptionProvider;
  language?: string;
  fileName?: string;
  mimeType?: string;
  jobId?: string;
  clientTranscriptionId?: string;
  requestContext?: 'keyboard' | 'recording' | 'file';
  purpose?: AudioPurpose;
  // Per-job snapshot of the keyboard tone taken at record-start. Threaded to
  // cleanup; never re-read live. Only set for keyboard dictation.
  keyboardTone?: KeyboardTone;
  // The kind of app taken with keyboardTone at record-start; cleanup sends it with the tone.
  keyboardAppCategory?: ToneAppCategory;
  timeoutSeconds?: number;
}

export interface TranscriptionResponse extends CleanupInferenceSnapshot {
  cleanupWarning?: string;
  /**
   * Set with cleanupWarning when cleanup never ran because of how processing is set up, rather than
   * failing: there is nothing to recover, so the raw transcript is the result.
   */
  cleanupNotRun?: true;
  inferenceRoute?: Extract<InferenceRoute, { mode: 'providers' }>;
  text: string;
  originalText?: string;
  duration: number;
  provider: TranscriptionProvider;
  endpoint?: string;
  cleanupApplied?: boolean;
  fusedCleanup?: boolean;
  processingMs?: number;
  cleanupMs?: number;
  uploadMs?: number;
  bodyBuildMs?: number;
  fileSizeBytes?: number;
  mimeType?: string;
  serverTiming?: Record<string, string | number | boolean | null>;
  /** Present only when word timestamps were requested (meeting path). t0/t1 in centiseconds. */
  segments?: WhisperSegment[];
  /** A saved meeting sent whole to a key whose provider labels speakers (Deepgram, AssemblyAI). */
  turns?: SpeakerTurn[];
}

/** Raw whisper.rn segment. t0/t1 are CENTISECONDS (hundredths of a second). */
export interface WhisperSegment {
  text: string;
  t0: number;
  t1: number;
}

// Auth types
export interface AuthUser {
  id: string;
  email: string;
  name?: string;
  emailVerified: boolean;
}

// Note types
export type NoteType = 'personal' | 'meeting' | 'upload';
export type { Note, Folder, Action, NoteUpdate, ActionUpdate } from '@/android/shared/data';
export type { TranscriptionStatus } from '@/android/shared/lib/diarization/diarizer';

// Dictionary types
export type DictionaryWords = string[];

// Referral types
export interface ReferralStats {
  referralCode: string;
  referralLink: string;
  totalReferrals: number;
  completedReferrals: number;
  totalMonthsEarned: number;
  referrals: ReferralEntry[];
}

export interface ReferralEntry {
  id: string;
  email: string;
  name: string;
  status: 'pending' | 'completed' | 'rewarded';
  created_at: string;
  words_used: number;
}

export interface ReferralInvite {
  id: string;
  recipientEmail: string;
  status: 'sent' | 'opened' | 'converted' | 'failed';
  sentAt: string;
}
