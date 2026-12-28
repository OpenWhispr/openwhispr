import { EventEmitter, requireNativeModule } from 'expo';
import { Platform } from 'react-native';
import { NO_RETURN_TARGET, parseReturnOutcome, type ReturnOutcome } from './returnOutcome';

export { NO_RETURN_TARGET, parseReturnOutcome, type ReturnOutcome } from './returnOutcome';

type EventSubscription = {
  remove(): void;
};

interface AppGroupStorageModule {
  setItem(key: string, value: string): boolean;
  getItem(key: string): string | null;
  removeItem(key: string): boolean;
  setKeyboardStatus(status: string, detail?: string | null): void;
  markKeyboardTiming(name: string): void;
  analyzeSpeechActivity(fileUri: string): Promise<SpeechActivityAnalysis>;
  convertRecordingToWav(fileUri: string): Promise<RecordingConversionResult>;
  getActiveInputModes(): string[];
  isKeyboardExtensionEnabled?(): boolean | null;
  returnToPreviousApp(): Promise<unknown>;
  openHostApp(): Promise<unknown>;
  startNativeRecording(): boolean;
  stopNativeRecording(): void;
  endProcessingTask(): void;
  armWarmMic(): void;
  acquireCaptureLease(owner: string): Promise<void>;
  releaseCaptureLease(owner: string): void;
  isHardwareKeyboardConnected(): boolean;
  markHotkeyJsReady(): void;
  setKeyboardSessionCredential?(cookie: string | null): boolean;
  setKeyboardOpenAICredential?(credential: string | null): boolean;
  getAppGroupContainerPath?(): string | null;
  wrapPcmAsWav?(pcmPath: string, wavPath: string): boolean;
  supportsKeyboardDirectPauseAudio?: boolean;
  supportsKeyboardAppleCleanup?: boolean;
  supportsKeyboardLeftHandedMode?: boolean;
  supportsKeyboardChinesePinyin?: boolean;
}

export interface SpeechActivityAnalysis {
  durationMs: number;
  analyzedMs: number;
  speechActivityMs: number;
  speechRatio: number;
  peakDb: number;
  averageDb: number;
  noiseFloorDb: number;
  thresholdDb: number;
  noSpeechLikely: boolean;
  reason?: string;
  confidence: number;
}

export interface RecordingConversionResult {
  fileUri: string;
  fileName: string;
  mimeType: string;
  fileSizeBytes?: number;
}

type AppGroupStorageEvents = {
  onRecordingStopped: (event: {
    fileUri: string;
    fileName?: string;
    mimeType?: string;
    recordingFormat?: string;
    jobId?: string;
    fileSizeBytes?: number;
    recordingDurationMs?: number;
  }) => void;
  onRecordingError: (event: { message: string }) => void;
  onBackgroundRecordingStarted: () => void;
  onKeyboardStatusChanged: (event: {
    status?: string;
    error?: string;
    updatedAtMs?: string;
    jobId?: string;
    hasPendingTranscript?: boolean;
    hasOrphanedRawTranscript?: boolean;
    trigger?: string;
  }) => void;
  onAgentAction: () => void;
  onHardwareKeyboardChanged: (event: { connected: boolean }) => void;
};

const NativeModule: AppGroupStorageModule | null =
  Platform.OS === 'ios' ? requireNativeModule('AppGroupStorage') : null;

const NativeModuleEvents = NativeModule
  ? new EventEmitter<AppGroupStorageEvents>(NativeModule as any)
  : null;

export const AppGroupStorage = {
  supportsKeyboardDirectDictation: typeof NativeModule?.setKeyboardSessionCredential === 'function',
  supportsKeyboardDirectOpenAI: typeof NativeModule?.setKeyboardOpenAICredential === 'function',
  supportsKeyboardDirectPauseAudio: Boolean(NativeModule?.supportsKeyboardDirectPauseAudio),
  supportsKeyboardAppleCleanup: Boolean(NativeModule?.supportsKeyboardAppleCleanup),
  supportsKeyboardLeftHandedMode: Boolean(NativeModule?.supportsKeyboardLeftHandedMode),
  supportsKeyboardChinesePinyin: Boolean(NativeModule?.supportsKeyboardChinesePinyin),

  setItem(key: string, value: string): boolean {
    if (!NativeModule) return false;
    return NativeModule.setItem(key, value);
  },

  getItem(key: string): string | null {
    if (!NativeModule) return null;
    return NativeModule.getItem(key);
  },

  removeItem(key: string): boolean {
    if (!NativeModule) return false;
    return NativeModule.removeItem(key);
  },

  /**
   * Shares the session with the keyboard, as `{"userId", "cookie"}` JSON (null removes it).
   * False when it couldn't.
   */
  setKeyboardSessionCredential(credential: string | null): boolean {
    return NativeModule?.setKeyboardSessionCredential?.(credential) ?? false;
  },

  /** The OpenAI key is shared only through a dedicated Keychain item, not defaults. */
  setKeyboardOpenAICredential(credential: string | null): boolean {
    return NativeModule?.setKeyboardOpenAICredential?.(credential) ?? false;
  },

  /** The App Group container's path, where the keyboard leaves its own dictations. */
  getAppGroupContainerPath(): string | null {
    return NativeModule?.getAppGroupContainerPath?.() ?? null;
  },

  /** Wraps a raw 16 kHz mono 16-bit take the keyboard left behind in a WAV file. */
  wrapPcmAsWav(pcmPath: string, wavPath: string): boolean {
    return NativeModule?.wrapPcmAsWav?.(pcmPath, wavPath) ?? false;
  },

  setKeyboardStatus(status: string, detail?: string | null): void {
    if (!NativeModule) return;
    NativeModule.setKeyboardStatus(status, detail ?? null);
  },

  markKeyboardTiming(name: string): void {
    if (!NativeModule) return;
    NativeModule.markKeyboardTiming(name);
  },

  async analyzeSpeechActivity(fileUri: string): Promise<SpeechActivityAnalysis | null> {
    if (!NativeModule) return null;
    try {
      return await NativeModule.analyzeSpeechActivity(fileUri);
    } catch (error) {
      if (__DEV__) {
        console.warn('[app-group-storage] speech activity analysis failed:', error);
      }
      return null;
    }
  },

  async convertRecordingToWav(fileUri: string): Promise<RecordingConversionResult | null> {
    if (!NativeModule) return null;
    try {
      return await NativeModule.convertRecordingToWav(fileUri);
    } catch (error) {
      if (__DEV__) {
        console.warn('[app-group-storage] recording WAV conversion failed:', error);
      }
      return null;
    }
  },

  /**
   * Returns the iOS user's currently installed keyboard languages as locale
   * tags (e.g. ['en-US', 'he-IL', 'emoji']). Empty array on platforms or
   * builds where the native module is unavailable.
   */
  getActiveInputModes(): string[] {
    if (!NativeModule) return [];
    try {
      return NativeModule.getActiveInputModes();
    } catch {
      return [];
    }
  },

  /**
   * Returns whether THIS app build's exact keyboard extension bundle ID is
   * enabled in iOS Settings (via AppleKeyboards). Returns null on non-iOS
   * platforms or older native builds without this function so JS can fall back.
   */
  isKeyboardExtensionEnabled(): boolean | null {
    if (!NativeModule || typeof NativeModule.isKeyboardExtensionEnabled !== 'function') return null;
    try {
      return NativeModule.isKeyboardExtensionEnabled() ?? null;
    } catch {
      return null;
    }
  },

  /** Sends the user back to the keyboard's host app. Resolves `no_target` whenever it can't. */
  async returnToPreviousApp(): Promise<ReturnOutcome> {
    if (!NativeModule) return NO_RETURN_TARGET;
    try {
      return parseReturnOutcome(await NativeModule.returnToPreviousApp());
    } catch {
      return NO_RETURN_TARGET;
    }
  },

  /** "Back to <App>" button: reopens the host resolved by the last return. */
  async openHostApp(): Promise<ReturnOutcome> {
    if (!NativeModule) return NO_RETURN_TARGET;
    try {
      return parseReturnOutcome(await NativeModule.openHostApp());
    } catch {
      return NO_RETURN_TARGET;
    }
  },

  startNativeRecording(): boolean {
    if (!NativeModule) return false;
    return NativeModule.startNativeRecording();
  },

  stopNativeRecording(): void {
    if (!NativeModule) return;
    NativeModule.stopNativeRecording();
  },

  endProcessingTask(): void {
    if (!NativeModule) return;
    NativeModule.endProcessingTask();
  },

  /**
   * Warms the dictation mic after the user grants microphone access. The native
   * side never warms without permission (warming is what raises the system
   * prompt), so a fresh grant would otherwise go unnoticed until the next
   * foreground and leave the keyboard reporting "not ready".
   */
  armWarmMic(): void {
    if (!NativeModule) return;
    NativeModule.armWarmMic();
  },

  /**
   * Parks the keyboard's warm mic while `owner` captures audio. The warm mic
   * shares the app's audio session, and its idle teardown would otherwise
   * deactivate the session under a meeting recording. Resolves once parked,
   * so start capture only after it settles.
   */
  async acquireCaptureLease(owner: string): Promise<void> {
    if (!NativeModule) return;
    await NativeModule.acquireCaptureLease(owner);
  },

  /** Ends `owner`'s hold; the last release re-arms the warm mic in the foreground. */
  releaseCaptureLease(owner: string): void {
    if (!NativeModule) return;
    NativeModule.releaseCaptureLease(owner);
  },

  /** True while a hardware keyboard (e.g. a Magic Keyboard) is attached. */
  isHardwareKeyboardConnected(): boolean {
    if (!NativeModule) return false;
    return NativeModule.isHardwareKeyboardConnected();
  },

  /**
   * Tells the hardware-keyboard hotkey (plugins/hotkey-dictation) that this
   * process's recording listeners are subscribed. The native side stamps the
   * process id, so a stamp left by a process that died never counts.
   */
  markHotkeyJsReady(): void {
    if (!NativeModule) return;
    NativeModule.markHotkeyJsReady();
  },
};

export function addRecordingStoppedListener(
  callback: (event: {
    fileUri: string;
    fileName?: string;
    mimeType?: string;
    recordingFormat?: string;
    jobId?: string;
    fileSizeBytes?: number;
    recordingDurationMs?: number;
  }) => void,
): EventSubscription | null {
  if (!NativeModuleEvents) return null;
  return NativeModuleEvents.addListener('onRecordingStopped', callback);
}

export function addRecordingErrorListener(
  callback: (event: { message: string }) => void,
): EventSubscription | null {
  if (!NativeModuleEvents) return null;
  return NativeModuleEvents.addListener('onRecordingError', callback);
}

export function addBackgroundRecordingStartedListener(
  callback: () => void,
): EventSubscription | null {
  if (!NativeModuleEvents) return null;
  return NativeModuleEvents.addListener('onBackgroundRecordingStarted', callback);
}

export function addKeyboardStatusChangedListener(
  callback: (event: {
    status?: string;
    error?: string;
    updatedAtMs?: string;
    jobId?: string;
    hasPendingTranscript?: boolean;
    hasOrphanedRawTranscript?: boolean;
    trigger?: string;
  }) => void,
): EventSubscription | null {
  if (!NativeModuleEvents) return null;
  return NativeModuleEvents.addListener('onKeyboardStatusChanged', callback);
}

/**
 * Fired when the keyboard posts a one-shot agent action (regenerate). The event
 * is a poke: the payload lives in `keyboard_agent_action` / `_at_ms`, which the
 * listener reads via getItem, mirroring the background-recording-started event.
 */
export function addAgentActionListener(callback: () => void): EventSubscription | null {
  if (!NativeModuleEvents) return null;
  return NativeModuleEvents.addListener('onAgentAction', callback);
}

export function addHardwareKeyboardChangedListener(
  callback: (event: { connected: boolean }) => void,
): EventSubscription | null {
  if (!NativeModuleEvents) return null;
  return NativeModuleEvents.addListener('onHardwareKeyboardChanged', callback);
}

export const APP_GROUP_KEYS = {
  KEYBOARD_PENDING_TRANSCRIPT: 'keyboard_pending_transcript',
  KEYBOARD_PENDING_TRANSCRIPT_JOB_ID: 'keyboard_pending_transcript_job_id',
  KEYBOARD_ORPHANED_RAW_TRANSCRIPT: 'keyboard_orphaned_raw_transcript',
  KEYBOARD_ORPHANED_RAW_TRANSCRIPT_JOB_ID: 'keyboard_orphaned_raw_transcript_job_id',
  // The orphan slot's job id when the native uploader kept text the server already cleaned (fused
  // cleanup), so the app translates it without cleaning it again.
  KEYBOARD_ORPHANED_TRANSCRIPT_CLEANED_JOB_ID: 'keyboard_orphaned_transcript_cleaned_job_id',
  KEYBOARD_RECORDING_JOB_ID: 'keyboard_recording_job_id',
  KEYBOARD_RECORDING_FORMAT: 'keyboard_recording_format',
  KEYBOARD_COMPRESSED_AUDIO_UNSUPPORTED: 'keyboard_compressed_audio_unsupported',
  KEYBOARD_COMPRESSED_AUDIO_UNSUPPORTED_AT_MS: 'keyboard_compressed_audio_unsupported_at_ms',
  KEYBOARD_RECORDING_ACTIVE: 'keyboard_recording_active',
  KEYBOARD_AUDIO_LEVEL: 'keyboard_audio_level',
  KEYBOARD_STOP_REQUESTED: 'keyboard_stop_requested',
  KEYBOARD_CANCEL_REQUESTED: 'keyboard_cancel_requested',
  KEYBOARD_SHOWN_AT_MS: 'keyboard_shown_at_ms',
  KEYBOARD_HANDOFF_INTENT_AT_MS: 'keyboard_handoff_intent_at_ms',
  KEYBOARD_TRANSCRIPTION_STATUS: 'keyboard_transcription_status',
  KEYBOARD_TRANSCRIPTION_ERROR: 'keyboard_transcription_error',
  KEYBOARD_TRANSCRIPTION_STATUS_UPDATED_AT_MS: 'keyboard_transcription_status_updated_at_ms',
  KEYBOARD_DICTATION_TONE: 'keyboard_dictation_tone',
  KEYBOARD_RECORDING_TONE: 'keyboard_recording_tone',
  KEYBOARD_RECORDING_TONE_JOB_ID: 'keyboard_recording_tone_job_id',
  KEYBOARD_TONE_APPLICABLE: 'keyboard_tone_applicable',
  // Custom style rules: app writes enabled rules JSON; active rule id is shared with the keyboard;
  // per-job snapshot freezes the active rule at record-start.
  KEYBOARD_STYLE_RULES: 'keyboard_style_rules',
  KEYBOARD_ACTIVE_STYLE_RULE_ID: 'keyboard_active_style_rule_id',
  KEYBOARD_RECORDING_STYLE_RULE: 'keyboard_recording_style_rule',
  KEYBOARD_RECORDING_STYLE_RULE_JOB_ID: 'keyboard_recording_style_rule_job_id',
  // Dictation translation: the chosen target (absent = Off), the languages the current route can
  // translate into (JSON), whether translation applies at all, and the per-job frozen target.
  KEYBOARD_TRANSLATION_TARGET: 'keyboard_translation_target',
  KEYBOARD_TRANSLATION_LANGUAGES: 'keyboard_translation_languages',
  KEYBOARD_TRANSLATION_APPLICABLE: 'keyboard_translation_applicable',
  KEYBOARD_TRANSLATION_RECENTS: 'keyboard_translation_recents',
  KEYBOARD_RECORDING_TRANSLATION: 'keyboard_recording_translation',
  KEYBOARD_RECORDING_TRANSLATION_JOB_ID: 'keyboard_recording_translation_job_id',
  // The direct-dictation snapshot the keyboard reads (src/lib/keyboardDirectSync.ts).
  KEYBOARD_DIRECT_CONFIG: 'keyboard_direct_config',
  // The user's calendar for the keyboard's own assistant requests; absent when it may not be read.
  KEYBOARD_ASSISTANT_CONTEXT: 'keyboard_assistant_context',
  BACKGROUND_SESSION_READY: 'background_session_ready',
  // Hotkey dictation: "<pid>:<ms>", stamped by markHotkeyJsReady once
  // useKeyboardHandoff's recording listeners are subscribed; the hotkey's cold
  // start waits for it. Native clears it at launch.
  HOTKEY_JS_READY_AT_MS: 'hotkey_js_ready_at_ms',
  // Native → keyboard: epoch ms, refreshed every 5 s while a meeting holds the capture lease
  // (removed on the last release and at launch). Older than 15 s counts as not held.
  CAPTURE_LEASE_HEARTBEAT_MS: 'capture_lease_heartbeat_ms',
  // Agent mode — config mirrors (app → keyboard; persisted across launches like tone keys)
  KEYBOARD_AGENT_ENABLED: 'keyboard_agent_enabled',
  KEYBOARD_AGENT_APPLICABLE: 'keyboard_agent_applicable',
  KEYBOARD_AGENT_NAME: 'keyboard_agent_name',
  KEYBOARD_AGENT_SHARE_CONTEXT: 'keyboard_agent_share_context',
  // App → keyboard: hide the example instructions until this time (ms), while onboarding's
  // voice assistant step says what to dictate.
  KEYBOARD_AGENT_HINTS_HIDDEN_UNTIL_MS: 'keyboard_agent_hints_hidden_until_ms',
  // Agent mode — one-shot / per-job keys (cleared on app launch)
  KEYBOARD_AGENT_REQUEST: 'keyboard_agent_request',
  KEYBOARD_AGENT_JOB: 'keyboard_agent_job',
  KEYBOARD_AGENT_RESULT: 'keyboard_agent_result',
  KEYBOARD_AGENT_ACTION: 'keyboard_agent_action',
  KEYBOARD_AGENT_ACTION_AT_MS: 'keyboard_agent_action_at_ms',
  // App-side only: bookkeeping for the Full Access probe (see keyboardFullAccessProbe).
  // The keyboard never reads it; it lives here because the probe's whole subject
  // is whether this container is reachable from the extension.
  KEYBOARD_FULL_ACCESS_PROBE: 'keyboard_full_access_probe',
  /**
   * Build identity (marketing+build, e.g. "1.4.0+42") stamped by the same
   * keyboard write as KEYBOARD_SHOWN_AT_MS — proof of WHICH build last held
   * Full Access. Written by the extension, read by the probe.
   */
  KEYBOARD_SHOWN_VERSION: 'keyboard_shown_version',
} as const;
