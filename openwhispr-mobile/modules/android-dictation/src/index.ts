import { requireNativeModule, EventEmitter } from 'expo';
import { Platform } from 'react-native';

export interface Recording {
  uri: string;
  durationMs: number;
  noSpeech: boolean;
}
export type DictationMicrophone = 'default' | 'usb' | 'phone';
export interface MicrophoneCheck {
  device: string;
  signal: 'interrupted' | 'silent' | 'quiet' | 'sound';
}
export interface BubbleStatus {
  overlay: boolean;
  accessibility: boolean;
  enabled: boolean;
  batteryExempt: boolean;
  microphone: boolean;
}
export interface LocalSpeechResult {
  text: string;
  duration: number;
  processingMs: number;
  tokenTimings?: { token: string; startTime: number; endTime: number }[];
}
export interface LocalDiarizationResult {
  speakerCount: number;
  segments: { start: number; end: number; speakerId: number | null }[];
  embeddings: Record<number, number[]>;
}
export interface DeviceProfile {
  manufacturer: string;
  model: string;
  androidVersion: string;
  apiLevel: number;
  totalMemoryBytes: number;
  availableMemoryBytes: number;
  lowMemory: boolean;
  lowRamDevice: boolean;
  freeStorageBytes: number;
  cpuCores: number;
  thermalStatus: number | null;
  emulator: boolean;
}
export type BubbleStatusValue =
  | 'processing'
  | 'success'
  | 'retry'
  | 'retry-kept'
  | 'recover'
  | 'copied';
/** What the bubble's status tab says after a failed take (each with its own action). */
export type BubbleMessage =
  | 'no-speech'
  | 'offline'
  | 'out-of-words'
  | 'sign-in'
  | 'key-problem'
  | 'out-of-credit'
  | 'model-needed'
  | 'failed'
  | 'meeting-recording';
export interface BubbleStatusOptions {
  /** retry / retry-kept: what the status tab says. */
  message?: BubbleMessage;
}
export interface BubbleMenuContext {
  /** "Into {target}" under Translate (Settings › Bubble › Assistant › Translate). */
  translateTarget?: string;
  /** Why the Assistant row is greyed: "sign-in", "unavailable", or "" when it can be used. */
  assistantBlock?: '' | 'sign-in' | 'unavailable';
  /** Settings › Bubble › Assistant: "menu" when on, "talk" (Settings only) when off. */
  holdAction?: 'menu' | 'talk';
}
interface NativeDictation {
  getTotalMemoryBytes?(): number;
  getDeviceProfile(): DeviceProfile;
  getLocale(): string;
  /** Every language set on the phone, in its order. Missing on builds before the Assistant page. */
  getLocales?(): string[];
  getStatus(): BubbleStatus;
  openSettings(kind: 'overlay' | 'accessibility' | 'battery' | 'app'): void;
  /** Missing on builds before the sign-in redesign. */
  openEmailApp?(title: string): boolean;
  /** Whether this phone (or the backup it was restored from) finished onboarding. Missing on older builds. */
  hasSeenOnboardingTour?(): boolean;
  /** Remembers that onboarding finished, in Auto Backup. Missing on older builds. */
  setOnboardingTourSeen?(): void;
  /** Turns the floating bubble on or off and remembers the choice and size across restarts. */
  setEnabled(enabled: boolean, size: number): void;
  /** Starts the bubble again when the user left it on and its permissions are still granted. */
  restoreBubble(): boolean;
  /** The bubble pipeline is listening; the bubble sends the events it held for it. */
  pipelineReady(): Promise<void>;
  setPractice(visible: boolean): Promise<void>;
  /**
   * processing · success · retry (nothing kept: Retry listens again) · retry-kept (the recording
   * is kept: Retry sends onRetry) · recover (the text is kept in the app: the bubble offers to open it)
   */
  setStatus(status: BubbleStatusValue, options?: BubbleStatusOptions): Promise<void>;
  /** Writes the text where the dictation started; `highlight` keeps edited words selected for 1.2 s. */
  insert(text: string, options?: { highlight?: boolean; run?: string }): Promise<boolean>;
  /** Stores what the hold menu shows. Missing on builds before the hold menu. */
  setMenuContext?(context: BubbleMenuContext): void;
  /** Puts text on the clipboard (typing access is off, so nothing can paste). */
  copyText?(text: string): void;
  /** Shows the bubble's "Learned" tab; false when the bubble isn't on screen. */
  showLearnedTab(options: {
    words: string[];
    message: string;
    undo: string;
    undone: string;
  }): Promise<boolean>;
  /**
   * The bubble's take [run] goes live: its audio, from the first word, follows as `dictation-pcm`
   * events. False when that take isn't recording or its start is no longer held. Missing on older builds.
   */
  streamDictationPcm?(run: string): boolean;
  /** [voiceLevel]: getRecordingLevel follows the voice above the room, as the bubble's bars do. */
  startRecording(voiceLevel?: boolean): Promise<void>;
  stopRecording(cancel: boolean): Promise<Recording>;
  /** Loudness of the in-app recording, 0..1. Missing on builds before the Home recorder. */
  getRecordingLevel?(): number;
  /** Loudness of the meeting being recorded, 0..1. Missing on builds before the meeting waveform. */
  getMeetingLevel?(): number;
  startLocalMeeting(noteId: number, captureId: string, audioNamespace: string): Promise<void>;
  stopLocalMeeting(noteId: number, captureId: string): Promise<void>;
  decodeAudio(uri: string): Promise<Recording>;
  prepareCloudAudio(): string;
  cancelCloudAudio(id: string): void;
  splitCloudAudio(
    uri: string,
    seconds: number,
    id: string,
  ): Promise<{
    chunks: string[];
    durationMs: number;
  }>;
  cleanupCloudAudio(uris: string[]): Promise<void>;
  prepareSampleDecode(): string;
  cancelSampleDecode(id: string): void;
  decodeSampleAudio(uri: string, id: string): Promise<Recording>;
  sha256(uri: string): Promise<string>;
  extractTarBz2(archivePath: string, destDir: string): Promise<void>;
  cancelExtractTarBz2?(destDir: string): void;
  transcribeParakeet(uri: string, modelDirectory: string): Promise<LocalSpeechResult>;
  cancelParakeet(): void;
  releaseParakeet(): Promise<void>;
  transcribeMoonshine(
    uri: string,
    modelDirectory: string,
    model: 'moonshine-tiny' | 'moonshine-small',
  ): Promise<LocalSpeechResult>;
  cancelMoonshine(): void;
  releaseMoonshine(): Promise<void>;
  diarize(
    uri: string,
    modelDirectory: string,
    numberOfSpeakers: number,
    /** How far apart two voices must be to stay separate; 0.5 when left out. */
    threshold?: number,
  ): Promise<LocalDiarizationResult>;
  cancelDiarization(): void;
  /** A voiceprint for one span of a WAV that may still be recording, on a low-priority thread. */
  speakerEmbedding(
    uri: string,
    modelDirectory: string,
    startMs: number,
    endMs: number,
  ): Promise<number[]>;
  /** Drops queued voiceprints and frees the speaker model. */
  releaseSpeakerEmbedder(): void;
  /** Slices `[startMs, end]` of a meeting WAV to a temp file when `1 s <= tail <= maxTailMs`; O(1) memory. */
  sliceMeetingWav?(
    uri: string,
    startMs: number,
    maxTailMs?: number,
  ): Promise<{ durationMs: number; tailUri: string | null }>;
  // Debug log (Settings › Analytics). Missing on builds before it.
  setDebugLogging?(enabled: boolean): void;
  isDebugLogging?(): boolean;
  /** Lines already formatted by src/android/lib/debugLogFormat.ts. */
  debugLog?(lines: string[]): void;
  hasDebugLog?(): Promise<boolean>;
  clearDebugLog?(): Promise<void>;
  /** Writes header + log to a cache file for the share sheet; returns its file:// URI. */
  exportDebugLog?(header: string): Promise<string>;
  /** The run id for the next meeting capture, so native and JS lines share it. */
  setMeetingRun?(run: string | null): void;
  /** Who holds the microphone, or null when it's free. */
  getMicrophoneOwner?(): MicrophoneOwner | null;
  getDictationMicrophone?(): DictationMicrophone;
  setDictationMicrophone?(choice: DictationMicrophone): void;
  getUsbMicrophone?(): string | null;
  checkMicrophone?(): Promise<MicrophoneCheck>;
  cancelMicrophoneCheck?(): void;
  getDebugInfo?(): DebugInfo;
  /** Errors the native side saw (refused microphone, pipeline timeout), for Sentry. */
  takeErrorReports?(): Record<string, string>[];
  /** Consumes a pending screen open requested from the bubble before Root mounted. */
  takePendingOpen?(): string | null;
}
export type MicrophoneOwner = 'meeting' | 'bubble' | 'in_app' | 'practice';
export interface DebugInfo {
  manufacturer: string;
  model: string;
  release: string;
  sdk: number;
  ignoringBatteryOptimizations: boolean;
  microphone: boolean;
  overlay: boolean;
  accessibility: boolean;
  notifications: boolean;
  bubbleRunning: boolean;
  meetingRunning: boolean;
  processAgeMs: number;
  module: string;
  enabled: boolean;
  enabledSince: number;
  onAtLaunch: boolean;
  micOwner: MicrophoneOwner | null;
  micModule: string | null;
  micHeldMs: number | null;
}
export const AndroidDictation =
  Platform.OS === 'android' ? requireNativeModule<NativeDictation>('AndroidDictation') : null;
export const dictationEvents = AndroidDictation
  ? new EventEmitter<{
      /** `app`: the package of the app whose field was focused at the start ("" for none). */
      onStart: (event: { selection: string; mode?: string; app?: string; run?: string }) => void;
      /** `run`: the debug log's id for this dictation, made by the bubble. */
      onRecording: (event: Recording & { run?: string }) => void;
      onRetry: (event: { selection: string; app?: string }) => void;
      onDismiss: () => void;
      /** `owner`: who held the microphone when it couldn't start ("meeting", …), "" otherwise. */
      onError: (event: { message: string; owner?: string; run?: string }) => void;
      /** The native side has an error report waiting (takeErrorReports). */
      onErrorReport: () => void;
      /** The bubble's "Meeting recording" tab was tapped: the app opens. */
      onOpenApp: () => void;
      onCancel: () => void;
      onOpenResult: () => void;
      onOpenPlans: () => void;
      onOpenSignIn: () => void;
      onOpenModels: () => void;
      onOpenSettings: () => void;
      onStatusChange: () => void;
      /** Parakeet: windows decoded so far of the recording's total (a meeting's "Part 3 of 8"). */
      onSpeechProgress: (event: { done: number; total: number }) => void;
      /** The field the bubble typed into changed within 45 s: its text then and now. */
      onFieldEdited: (event: { before: string; after: string }) => void;
      /** Undo on the bubble's learned tab. */
      onLearnedUndo: (event: { words: string[] }) => void;
      /** "Won't learn" was tapped: learn the words again. */
      onLearnedRedo: (event: { words: string[] }) => void;
      /** The learned tab's words were tapped: the app opens on the Dictionary. */
      onOpenDictionary: () => void;
      /** 100 ms of a live take's audio: base64 PCM16, 16 kHz mono, and whether it held a voice. */
      'dictation-pcm': (event: { run: string; audio: string; voiced: boolean }) => void;
      'local-meeting-stopped': (event: { noteId: number; captureId: string }) => void;
      'local-meeting-error': (event: {
        noteId: number;
        captureId: string;
        message: string;
      }) => void;
    }>(AndroidDictation as never)
  : null;
