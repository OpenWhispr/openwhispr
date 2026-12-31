import { refreshEnterpriseIdentityForUse } from "./enterpriseIdentityStore";
import { getManagedTranscriptionResolution } from "../services/managedTranscription";
import { create } from "zustand";
import {
  answerMeetingModelRecovery,
  canUseMeetingRecoveryCloud,
  checkMeetingModel,
  recoverMeetingModel,
  showMeetingModelRecovery,
  type MeetingModelIssue,
} from "./meetingModelRecovery";
import i18n from "../i18n";
import { getSettings, selectResolvedMeetingTranscription, useSettingsStore } from "./settingsStore";
import { fetchProviders, useStreamingProvidersStore } from "./streamingProvidersStore";
import { getMeetingStreamingTranscriptionProviders } from "../models/ModelRegistry";
import {
  mergeMeetingKeyterms,
  resolveMeetingTranscriptionOptions,
} from "../helpers/meetingTranscriptionRouting";
import {
  blocksExternalAttendees,
  isValidParticipantNoticeMethod,
  requiresMeetingAdmission,
  requiresParticipantNotification,
} from "../helpers/meetingRecordingPolicy";
import { followsSystemDefaultMic } from "../helpers/micSelectionRecovery";
import { resolvePreferredMicrophone } from "../helpers/microphoneSelection";
import { ActiveMicRecoveryController } from "../helpers/activeMicRecovery";
import { getBaseLanguageCode, getProviderLanguageHint } from "../utils/languageSupport";
import {
  getEffectiveDictionaryWords,
  getKeytermDictionaryWords,
  getPersonalDictionaryWords,
} from "../utils/snippets";
import { describeProviderError } from "../utils/describeProviderError";
import {
  resolveInitialSpeakerCountOverride,
  resolveParticipantSpeakerCountSync,
} from "../utils/participants";
import type {
  MeetingRecordingAdmissionResult,
  MeetingStartSource,
  MeetingStopReason,
  MeetingSystemAudioInterruption,
  NoteItem,
  NoteWriteGuard,
  SystemAudioAccessResult,
  SystemAudioStrategy,
} from "../types/electron";
import type { CalendarAttendee } from "../types/calendar";
import type { OrgPolicy } from "../types/policy";
import {
  DEFAULT_SYSTEM_AUDIO_ACCESS,
  getDisplayCaptureModeForStrategy,
  getFallbackSystemAudioAccess,
  isRendererSystemAudioStrategy,
} from "../utils/systemAudioAccess";
import {
  DEFAULT_EXPECTED_SPEAKER_COUNT,
  MAX_SPEAKER_COUNT,
} from "../constants/speakerDetection.json";
import logger from "../utils/logger";
import {
  isAudioFeatureAllowed,
  canChooseMeetingModel,
  isTranscriptionContextAllowed,
  meetingRecordingRefusal,
  transcriptionChoiceRefusal,
  type PolicyDecisionSnapshot,
} from "./policyRules";
import { usePolicyStore } from "./policyStore";
import { useWorkspaceStore } from "./workspaceStore";
import {
  lockTranscriptSpeaker,
  normalizeTranscriptSegment,
  serializeTranscriptSegments,
  type TranscriptSpeakerLockSource,
  type TranscriptSpeakerStatus,
} from "../utils/transcriptSpeakerState";
import { parseSeedSegments } from "../utils/parseTranscriptSegments";
import {
  mergeSessionDiarization,
  resolveDiarizationTarget,
  selectBaseSegments,
} from "../utils/diarizationCompletion";
import { createSerialQueue } from "../utils/serialQueue";
import {
  buildMeetingWorkletSource,
  MEETING_INPUT_2_SUGGESTION,
  type MeetingWorkletOptions,
} from "../utils/meetingWorkletSource";
import { reduceMeetingSegmentEvent, type MeetingSegmentEvent } from "./meetingSegmentReducer";
import {
  pickSpeakerForRange,
  pickIdentificationForPoint,
  pruneIdentifications,
  rangeOverlapMs,
  rangedLabelChanges,
  isWithinSpeech,
  retroactiveMayMoveRangedRow,
  takesRowFromOtherSpeaker,
} from "../helpers/speakerRangeMatch";
import {
  canStopMeetingRecordingSession,
  createMeetingRecordingStartCoordinator,
  createMeetingRecordingStopBarrier,
  createMeetingRecordingSessionId,
  teardownFailedMeetingRecordingSetup,
  type MeetingRecordingStartOperation,
} from "../helpers/meetingRecordingSession";
import { getMeetingNoteRecordingArgs } from "../helpers/meetingRecordingNote";
import {
  holdsTranscript,
  labelledTranscriptHolds,
  persistFinalTranscriptAroundStop,
  transcriptRowsOf,
} from "../helpers/meetingTranscriptPersistence";
import { registerLocalNoteDeleted, registerUnsavedWritesReset } from "../lib/noteSaveSettling";

export interface TranscriptSegment {
  id: string;
  text: string;
  source: "mic" | "system";
  timestamp?: number;
  recordingStartTimestamp?: number;
  endTimestamp?: number;
  speaker?: string;
  speakerName?: string;
  /** Session recorder for self-labelled lines appended to somebody else's note. */
  recorderName?: string;
  speakerIsPlaceholder?: boolean;
  suggestedName?: string;
  suggestedProfileId?: number;
  speakerStatus?: TranscriptSpeakerStatus;
  speakerLocked?: boolean;
  speakerLockSource?: TranscriptSpeakerLockSource;
  /** A user named the current speaker, but later audio may still reassign the row. */
  speakerNameFromUser?: boolean;
}

export const SIDE_PANEL_BREAKPOINT_PX = 1024;

interface SpeakerIdentification {
  speakerId: string;
  displayName?: string | null;
  startTime: number;
  endTime: number;
  /** The window without its padding: the speaker's own audio. */
  speechStartTime?: number;
  speechEndTime?: number;
  /** An earlier window of a voice main just confirmed; it relabels rows but isn't the current speaker. */
  retroactive?: boolean;
  retainFromTime?: number;
  tentative?: boolean;
  rejudged?: boolean;
}

interface RecentSystemSpeaker {
  speakerId: string;
  speakerName: string | null;
  speakerIsPlaceholder: boolean;
  updatedAt: number;
}

interface MeetingRecordingState {
  isRecording: boolean;
  isTranscribing: boolean;
  isStopping: boolean;
  connectionStartStatus: "retrying" | "failed" | null;
  recordingNoteId: number | null;
  recordingNoteTitle: string | null;
  recordingFolderId: number | null;
  /** Wall-clock start of the live recording. The note header's timer derives its
   * elapsed seconds from this, so switching notes — which remounts the editor —
   * keeps the real duration. Meaningful only while `isRecording`. */
  recordingStartedAt: number | null;
  segments: TranscriptSegment[];
  transcript: string;
  micPartial: string;
  systemPartial: string;
  systemPartialSpeakerId: string | null;
  systemPartialSpeakerName: string | null;
  diarizationSessionId: string | null;
  /** Notes currently awaiting post-recording speaker diarization, keyed by String(noteId). */
  diarizingNoteIds: Record<string, boolean>;
  /** Latest diarization result published for UI mirroring; consumed (nulled) by the editor that applies it. */
  completedDiarization: { noteId: number; segments: TranscriptSegment[] } | null;
  sessionDiarizationEnabled: boolean;
  sessionExpectedCount: number;
  sessionSharedMic: boolean;
  userTouchedStepper: boolean;
  /** A live identification has arrived on this session's system stream. */
  liveSpeakerDetectionActive: boolean;
  error: string | null;
  /** Bumped on every error report so identical repeated errors still re-notify. */
  errorNonce: number;
  /** Latched once per recording when main reports the system-audio tap has produced only silence. */
  systemAudioSilentWarning: boolean;
  /** True while local meeting transcription is far behind real time; clears once it catches up. */
  localTranscriptionLaggingWarning: boolean;
  /** Limits the lag toast to one per recording, across later lags and component remounts. */
  localTranscriptionLaggingWarningDelivered: boolean;
  /** Most recent interruption; quiet warnings clear when audible system audio resumes. */
  systemAudioInterrupted: { recovering: boolean; reason: string } | null;
  /** Bumped on every interruption report so a repeated one still re-notifies. */
  systemAudioInterruptedNonce: number;
  systemAudioInterruptedDeliveredNonce: number;
  currentMicLevel: number;
  micCaptureStatus: "inactive" | "active" | "reconnecting" | "unavailable";
  /** The user muted the microphone for this recording; system audio keeps going. */
  micMuted: boolean;
  /** Latched once per recording when the mic's input 1 stays silent while input 2
   * carries speech; MeetingRecordingMount offers to switch to Input 2. */
  micInput2Suggested: boolean;
  windowWidth: number;
  /** The new note a recording went on in after its note vanished, for the notes view to announce
   * (it clears this once shown). `lostTitle` names the vanished note. */
  recordingCopy: {
    noteId: number;
    spaceId: number;
    folderId: number | null;
    lostTitle: string;
    transcriptChanged?: boolean;
  } | null;
}

const MEETING_AUDIO_BUFFER_SIZE = 800;
const MEETING_STOP_FLUSH_TIMEOUT_MS = 50;
const MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
} as const;

const SYSTEM_SPEAKER_CARRY_FORWARD_MS = 1_500;

const buildTranscriptText = (segments: TranscriptSegment[]) =>
  segments
    .map((segment) => segment.text)
    .join(" ")
    .trim();

// Seeds come from synced transcript JSON, so an index past safe integers is ignored.
const getSpeakerNumericIndex = (speakerId?: string): number | null => {
  if (!speakerId) return null;
  const match = /^speaker_(\d+)$/.exec(speakerId);
  const index = match ? Number(match[1]) : null;
  return index != null && Number.isSafeInteger(index) ? index : null;
};

const isSegmentWithinIdentificationWindow = (
  segment: TranscriptSegment,
  identification: SpeakerIdentification
) => {
  if (segment.source !== "system" || segment.timestamp == null) return false;
  return (
    segment.timestamp >= identification.startTime && segment.timestamp <= identification.endTime
  );
};

// MeetingRecordingMount translates the `managedConfig:<key>` sentinel.
// It carries only the key, so a key with params is translated here.
const describeMeetingSetupError = (err: unknown): string => {
  const { code, error, message, messageKey, messageParams } = (err ?? {}) as {
    code?: string;
    error?: string;
    message?: string;
    messageKey?: string;
    messageParams?: Record<string, string | number>;
  };
  if (code === "AUTH_EXPIRED" || code === "AUTH_REQUIRED") return "signInRequired";
  if (code === "MEETING_LIMIT_REACHED") return "meetingLimitReached";
  if (code && MEETING_POLICY_REFUSALS.has(code)) return code;
  if (code === "MEETING_CONNECTION_RETRIES_EXHAUSTED" && !messageKey)
    return "connectionStartFailed";
  if (messageKey && messageParams) return describeProviderError(err, i18n.t).description;
  if (messageKey) return `managedConfig:${messageKey}`;
  return message || error || "Failed to start meeting transcription";
};

const MAX_MEETING_KEYTERMS = 100;

const getMeetingTranscriptionOptions = (
  cloudForThisRecording = false,
  attendeeNames?: readonly string[]
) => {
  const { accountId, authGeneration } = usePolicyStore.getState();
  const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
  const enterpriseIdentity =
    accountId && workspaceId && authGeneration != null
      ? { accountId, workspaceId, authGeneration }
      : undefined;
  const managed = getManagedTranscriptionResolution("realtime");
  if (managed?.kind === "error")
    throw Object.assign(new Error(managed.message), {
      code: managed.code,
      messageKey: managed.messageKey,
    });
  if (managed?.kind === "managed")
    return {
      provider: "enterprise-realtime",
      mode: "enterprise",
      model: managed.deployment,
      managedContext: managed.context,
      enterpriseIdentity,
      language: getProviderLanguageHint(
        managed.provider,
        getBaseLanguageCode(getSettings().preferredLanguage)
      ),
      spokenLanguages: getSettings().spokenLanguages,
    };
  const state = getSettings();
  const resolved = selectResolvedMeetingTranscription(state);
  const language = getBaseLanguageCode(state.preferredLanguage);
  const isSarvam =
    !cloudForThisRecording &&
    resolved.transcriptionMode === "providers" &&
    resolved.cloudTranscriptionProvider === "sarvam";
  const baseKeyterms = (
    isSarvam ? getEffectiveDictionaryWords(state) : getKeytermDictionaryWords(state)
  ).filter(Boolean);
  const personalCount = getPersonalDictionaryWords(state).filter(Boolean).length;
  const keyterms = mergeMeetingKeyterms(baseKeyterms, attendeeNames, {
    personalCount,
    cap: isSarvam ? Infinity : MAX_MEETING_KEYTERMS,
  });

  return {
    ...resolveMeetingTranscriptionOptions({
      transcriptionMode: cloudForThisRecording ? "openwhispr" : resolved.transcriptionMode,
      language,
      localProvider: resolved.localTranscriptionProvider,
      whisperModel: resolved.whisperModel,
      parakeetModel: resolved.parakeetModel,
      cohereModel: resolved.cohereModel,
      selectedProvider: resolved.cloudTranscriptionProvider,
      selectedModel: resolved.cloudTranscriptionModel,
      remoteTranscriptionUrl: resolved.remoteTranscriptionUrl,
      remoteTranscriptionModel: resolved.remoteTranscriptionModel,
      byokProviders: getMeetingStreamingTranscriptionProviders(),
      managedProviders: useStreamingProvidersStore.getState().providers,
      sarvamMode: state.meetingSarvamMode,
      cortiEnvironment: state.cortiEnvironment,
      cortiTenant: state.cortiTenant,
      keyterms,
    }),
    // A model revoked mid-start stays blank for main to refuse, not the default chosen above.
    ...(!cloudForThisRecording && state.policyBlockedLocalScopes?.includes("meeting")
      ? { localModel: "" }
      : {}),
    enterpriseIdentity,
    enterpriseSetupMode: state.enterpriseTranscriptionSetupMode,
    spokenLanguages: state.spokenLanguages,
  };
};

const stopMediaStream = (stream: MediaStream | null) => {
  try {
    stream?.getTracks().forEach((track) => track.stop());
  } catch {}
};

const getDisplayCaptureOptions = (mode: "loopback" | "portal") => {
  if (mode === "loopback") {
    return { video: true, audio: true };
  }

  return {
    video: true,
    audio: true,
    systemAudio: "include",
    windowAudio: "system",
    selfBrowserSurface: "exclude",
  } as DisplayMediaStreamOptions & {
    systemAudio?: "include";
    windowAudio?: "system";
    selfBrowserSurface?: "exclude";
  };
};

const requestSystemAudioDisplayStream = async (mode: "loopback" | "portal") => {
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia(getDisplayCaptureOptions(mode));
    const audioTrack = stream.getAudioTracks()[0];

    if (!audioTrack) {
      stopMediaStream(stream);
      return { stream: null, error: new Error("No system-audio track was returned.") };
    }

    stream.getVideoTracks().forEach((track) => track.stop());
    return { stream, error: null };
  } catch (error) {
    return { stream: null, error: error as Error };
  }
};

const prepareMeetingSystemAudioCapture = (
  initialSystemAudioAccess: SystemAudioAccessResult,
  beginCapture: () => boolean
) => {
  const initialSystemAudioStrategy = initialSystemAudioAccess.strategy ?? "unsupported";
  const initialDisplayCaptureStrategy = isRendererSystemAudioStrategy(initialSystemAudioStrategy)
    ? initialSystemAudioStrategy
    : null;
  const systemCapturePromise =
    initialDisplayCaptureStrategy && beginCapture()
      ? requestSystemAudioDisplayStream(
          getDisplayCaptureModeForStrategy(initialDisplayCaptureStrategy)
        )
      : Promise.resolve({ stream: null, error: null });

  return {
    initialSystemAudioStrategy,
    initialDisplayCaptureStrategy,
    systemCapturePromise,
  };
};

const ensureRendererSystemAudioCapture = async ({
  initialDisplayCaptureStrategy,
  systemAudioStrategy,
  systemCaptureResult,
}: {
  initialDisplayCaptureStrategy: "loopback" | null;
  systemAudioStrategy: SystemAudioStrategy;
  systemCaptureResult: { stream: MediaStream | null; error: Error | null };
}) => {
  if (
    systemCaptureResult.stream ||
    systemCaptureResult.error ||
    !isRendererSystemAudioStrategy(systemAudioStrategy) ||
    initialDisplayCaptureStrategy
  ) {
    return systemCaptureResult;
  }

  return requestSystemAudioDisplayStream(getDisplayCaptureModeForStrategy(systemAudioStrategy));
};

const getMeetingWorkletBlobUrl = (() => {
  let blobUrl: string | null = null;

  return () => {
    if (blobUrl) return blobUrl;

    const code = buildMeetingWorkletSource(MEETING_AUDIO_BUFFER_SIZE);

    blobUrl = URL.createObjectURL(new Blob([code], { type: "application/javascript" }));
    return blobUrl;
  };
})();

export const primeMeetingWorklet = () => {
  getMeetingWorkletBlobUrl();
};

const getMeetingMicConstraints = async (
  refreshSystemDefault = false
): Promise<MediaStreamConstraints> => {
  try {
    const resolution = await resolvePreferredMicrophone({
      settings: getSettings(),
      refreshSystemDefault,
    });
    if (resolution.device?.deviceId) {
      logger.debug(
        "Resolved meeting microphone input",
        { mode: resolution.mode, status: resolution.status, label: resolution.device.label },
        "meeting"
      );
      return {
        audio: {
          deviceId: { exact: resolution.device.deviceId },
          ...MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS,
        },
      };
    }
  } catch (err) {
    logger.debug(
      "Failed to resolve microphone for meeting transcription",
      { error: (err as Error).message },
      "meeting"
    );
  }

  return { audio: MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS };
};

const createAudioPipeline = async ({
  stream,
  context,
  onChunk,
  workletOptions,
  onSuggestInput2,
}: {
  stream: MediaStream;
  context: AudioContext;
  onChunk: (chunk: ArrayBuffer) => void;
  workletOptions?: MeetingWorkletOptions | (() => MeetingWorkletOptions);
  onSuggestInput2?: () => void;
}) => {
  if (context.state === "suspended") {
    await context.resume();
  }

  await context.audioWorklet.addModule(getMeetingWorkletBlobUrl());

  const resolvedOptions =
    typeof workletOptions === "function" ? workletOptions() : (workletOptions ?? {});
  const source = context.createMediaStreamSource(stream);
  // The worklet reads one channel of the device (meetingWorkletSource.ts), so
  // its node must hand over every channel. "max" is the default; it is spelled
  // out so the node can't be made mono (Web Audio's 0.5·(L+R), which halves a
  // one-sided mic under main's level gates) without that showing here. Its
  // mono output mirrors the selected channel for the live mic meter.
  const processor = new AudioWorkletNode(context, "meeting-pcm-processor", {
    channelCountMode: "max",
    outputChannelCount: [1],
    processorOptions: resolvedOptions,
  });
  const silentGain = context.createGain();
  silentGain.gain.value = 0;

  processor.port.onmessage = (event) => {
    const chunk = event.data;
    if (chunk === MEETING_INPUT_2_SUGGESTION) {
      onSuggestInput2?.();
      return;
    }
    if (!(chunk instanceof ArrayBuffer)) return;
    onChunk(chunk);
  };

  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(context.destination);

  return { source, processor, channel: resolvedOptions.channel ?? 0 };
};

// Detach the AudioContext from hardware output — when BT headphones switch to
// HFP, the default-output context can stall on the sample-rate mismatch.
const detachFromOutputDevice = async (ctx: AudioContext) => {
  if ("setSinkId" in ctx) {
    try {
      await (ctx as unknown as { setSinkId: (cfg: { type: string }) => Promise<void> }).setSinkId({
        type: "none",
      });
    } catch {}
  }
};

const flushAndDisconnectProcessor = async (processor: AudioWorkletNode | null) => {
  if (!processor) return;

  try {
    processor.port.postMessage("stop");
    await new Promise((resolve) => {
      window.setTimeout(resolve, MEETING_STOP_FLUSH_TIMEOUT_MS);
    });
  } catch {}

  processor.port.onmessage = null;
  processor.disconnect();
};

let segmentCounter = 0;

// Pipeline lives in module scope — not on React refs — so it survives
// view changes and re-mounts of the consumer view.
let micContext: AudioContext | null = null;
let micSource: MediaStreamAudioSourceNode | null = null;
let micProcessor: AudioWorkletNode | null = null;
let micStream: MediaStream | null = null;
let micAnalyser: AnalyserNode | null = null;
let micRecovery: ActiveMicRecoveryController | null = null;
let systemContext: AudioContext | null = null;
let systemSource: MediaStreamAudioSourceNode | null = null;
let systemProcessor: AudioWorkletNode | null = null;
let systemStream: MediaStream | null = null;
let isRecordingFlag = false;
let isStartingFlag = false;
let isStoppingFlag = false;
let activeRecordingSessionId: string | null = null;
// The session a stop is ending. Main decodes what it still has buffered and sends
// those lines and final speaker windows before it answers, so they stay live.
let stoppingSessionId: string | null = null;
let stopDrainCleanups: Array<() => void> = [];
const meetingRecordingStartCoordinator = createMeetingRecordingStartCoordinator();

// Notes whose editor is on screen, which show a failed connection in place.
const connectionStatusViewers = new Map<number, number>();

const isConnectionStatusShown = (noteId: number | null | undefined): boolean =>
  noteId != null && connectionStatusViewers.has(noteId);

/** The note's editor shows its connection notice while mounted; leaving the note ends a failed one. */
export function watchConnectionStartStatus(noteId: number): () => void {
  connectionStatusViewers.set(noteId, (connectionStatusViewers.get(noteId) ?? 0) + 1);
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    const viewers = (connectionStatusViewers.get(noteId) ?? 1) - 1;
    if (viewers > 0) {
      connectionStatusViewers.set(noteId, viewers);
      return;
    }
    connectionStatusViewers.delete(noteId);
    const current = useMeetingRecordingStore.getState();
    if (current.connectionStartStatus !== "failed" || current.recordingNoteId !== noteId) return;
    // Defer clearing past a synchronous StrictMode unmount/remount cycle;
    // leaving the note for real leaves it with no viewers on the microtask.
    queueMicrotask(() => {
      if (connectionStatusViewers.has(noteId)) return;
      const state = useMeetingRecordingStore.getState();
      if (state.connectionStartStatus === "failed" && state.recordingNoteId === noteId)
        useMeetingRecordingStore.setState({ connectionStartStatus: null });
    });
  };
}

export function dismissConnectionStartFailure(): void {
  if (useMeetingRecordingStore.getState().connectionStartStatus === "failed")
    useMeetingRecordingStore.setState({ connectionStartStatus: null });
}
// Why the first stop cancelled a start still in progress, for its teardown.
let startCancelReason: MeetingStopReason | null = null;
const meetingRecordingStopBarrier = createMeetingRecordingStopBarrier();
let isPrepared = false;
let segmentsRefValue: TranscriptSegment[] = [];
// A resumed note seeds the recording with its earlier transcript, but that
// session's diarization covers only its own audio, so its result must not be
// matched against the seeded rows. Keyed by diarization session at stop.
let sessionSeedLength = 0;
let sessionRecorderName: string | undefined;
let recordingSequence = 0;
let lastStoppingSequence = 0;
interface DiarizationSeed {
  noteId: number | null;
  sequence: number;
  seedLength: number;
  savedRowCount: number | null;
  fallbackTranscript: string;
  recorderName?: string;
}
const seedByDiarizationSession = new Map<string, DiarizationSeed>();
const enqueueDiarizationCompletion = createSerialQueue();
const DIARIZATION_SAFETY_TIMEOUT_MS = 120_000;
const diarizationTimeoutsByNoteId = new Map<string, ReturnType<typeof setTimeout>>();
let preparePromise: Promise<number | null> | null = null;
interface PendingMeetingStart {
  args: StartRecordingArgs;
  background: boolean;
  choosingModel: boolean;
}
let awaitingMeetingAdmission: {
  pending: PendingMeetingStart;
  sessionId: string;
  result: Promise<StartRecordingResult>;
} | null = null;
let ipcCleanups: Array<() => void> = [];
let speakerIdentifications: SpeakerIdentification[] = [];
// Ranged rows (local-model rows, and cloud rows whose provider times the end of
// speech) can arrive after the identifications that heard them, so each one
// keeps the end of its audio range (it starts at the row's timestamp) and is picked
// again from the kept identifications whenever a new one hears part of it.
const segmentRangeEnds = new Map<string, number>();
// A point label based on padding or a tentative window can still move after naming.
const unsettledPointRows = new Set<string>();
const explicitlyLockedSegmentIds = new Set<string>();
let nextPlaceholderSpeakerIndex = 0;
// First speaker index this session owns; a resumed note's earlier sessions keep the
// ids below it. Main may raise it (see _resolveMeetingSpeakerIndexBase).
let sessionSpeakerIndexBase = 0;
let systemPartialSpeakerIdValue: string | null = null;
let recentSystemSpeaker: RecentSystemSpeaker | null = null;
let speakerLocks: Map<string, string> = new Map();
let pushConfigTimeout: ReturnType<typeof setTimeout> | null = null;
let sessionSystemAudioActive = false;
// True while the recording's own note is deleted mid-recording, so a live save
// never writes the transcript back onto its tombstone.
let recordingNoteDeleted = false;
// Another writer replaced the last acknowledged transcript. Keep their
// revision in place and continue this recording in its own Private note.
let recordingTranscriptChanged = false;
// The user deleted the recording's note here, so its transcript goes with it. A note
// deleted any other way (on another device, with its folder) goes on in a copy.
let recordingNoteDeletedByUser = false;
// Read as the recording starts: the account a copy may be made for, and where the
// note lives, so a Private note's copy stays in that Private.
let recordingOwnerAccountId: string | null | undefined;
let recordingOwnerPromise: Promise<void> | null = null;
let liveCheckpoint: {
  noteId: number;
  revision: string;
  segments: readonly TranscriptSegment[];
} | null = null;
interface UnsavedFinalTranscript {
  noteId: number;
  transcript: string;
  /** What this recording added to it, which is all a copy takes. */
  recorded: string;
  /** The note's transcript when the save failed; undefined when it couldn't be read. */
  stored: string | null | undefined;
  ownerAccountId: string | null | undefined;
  spaceId: number | null;
  diarizationSessionId: string | null;
  /** The attempt under way, which a second quit joins rather than making a second copy. */
  retrying?: Promise<boolean>;
}
// Final transcripts a stop couldn't save, tried again at quit. A note recorded again can have two.
const unsavedFinalTranscripts = new Set<UnsavedFinalTranscript>();
let recordingNoteSpaceId: number | null = null;
// Each note a recording moved off, by the copy it went on in.
const recordingNoteCopies = new Map<number, number>();
let recordingRescue: { lostNoteId: number; promise: Promise<number | null> } | null = null;

export const useMeetingRecordingStore = create<MeetingRecordingState>()(() => ({
  isRecording: false,
  isTranscribing: false,
  isStopping: false,
  recordingNoteId: null,
  connectionStartStatus: null,
  recordingNoteTitle: null,
  recordingFolderId: null,
  recordingStartedAt: null,
  segments: [],
  transcript: "",
  micPartial: "",
  systemPartial: "",
  systemPartialSpeakerId: null,
  systemPartialSpeakerName: null,
  diarizationSessionId: null,
  diarizingNoteIds: {},
  completedDiarization: null,
  sessionDiarizationEnabled:
    (getSettings() as { speakerDiarizationEnabled?: boolean }).speakerDiarizationEnabled ?? true,
  sessionExpectedCount: DEFAULT_EXPECTED_SPEAKER_COUNT,
  sessionSharedMic: false,
  userTouchedStepper: false,
  liveSpeakerDetectionActive: false,
  error: null,
  errorNonce: 0,
  systemAudioSilentWarning: false,
  localTranscriptionLaggingWarning: false,
  localTranscriptionLaggingWarningDelivered: false,
  systemAudioInterrupted: null,
  systemAudioInterruptedNonce: 0,
  systemAudioInterruptedDeliveredNonce: 0,
  currentMicLevel: 0,
  micCaptureStatus: "inactive",
  micMuted: false,
  micInput2Suggested: false,
  windowWidth: typeof window !== "undefined" ? window.innerWidth : SIDE_PANEL_BREAKPOINT_PX,
  recordingCopy: null,
}));

export function setNoteDiarizing(noteId: number, active: boolean): void {
  const key = String(noteId);
  const existingTimer = diarizationTimeoutsByNoteId.get(key);
  if (existingTimer) {
    clearTimeout(existingTimer);
    diarizationTimeoutsByNoteId.delete(key);
  }
  const { diarizingNoteIds: current, sessionSharedMic } = useMeetingRecordingStore.getState();
  if (active) {
    if (!current[key]) {
      useMeetingRecordingStore.setState({
        diarizingNoteIds: { ...current, [key]: true },
      });
    }
    // Shared mic labels the microphone in a second pass, after the call's own.
    const passes = sessionSharedMic ? 2 : 1;
    const timer = setTimeout(() => {
      diarizationTimeoutsByNoteId.delete(key);
      const latest = useMeetingRecordingStore.getState().diarizingNoteIds;
      if (!latest[key]) return;
      const next = { ...latest };
      delete next[key];
      useMeetingRecordingStore.setState({ diarizingNoteIds: next });
    }, DIARIZATION_SAFETY_TIMEOUT_MS * passes);
    if (
      typeof timer === "object" &&
      timer &&
      "unref" in timer &&
      typeof timer.unref === "function"
    ) {
      timer.unref();
    }
    diarizationTimeoutsByNoteId.set(key, timer);
  } else if (current[key]) {
    const next = { ...current };
    delete next[key];
    useMeetingRecordingStore.setState({ diarizingNoteIds: next });
  }
}

function clearDiarizingIfNoPending(noteId: number | null | undefined): void {
  if (noteId == null) return;
  for (const pending of seedByDiarizationSession.values()) {
    if (pending.noteId === noteId) return;
  }
  setNoteDiarizing(noteId, false);
}

export function useIsNoteDiarizing(noteId: number | null | undefined): boolean {
  return useMeetingRecordingStore((s) =>
    noteId != null ? Boolean(s.diarizingNoteIds[String(noteId)]) : false
  );
}

function setSessionSystemAudioActive(active: boolean): void {
  sessionSystemAudioActive = active;
  if (!active && useMeetingRecordingStore.getState().liveSpeakerDetectionActive) {
    useMeetingRecordingStore.setState({ liveSpeakerDetectionActive: false });
  }
}

const PARTICIPANT_NOTICE_REQUIRED = "POLICY_PARTICIPANT_NOTIFICATION_REQUIRED";

// Org-policy refusals: the main process's own sentinel and the refusal codes it
// forwards. Each ends the recording; MeetingRecordingMount explains it.
const MEETING_POLICY_REFUSALS = new Set([
  "policyRestricted",
  "POLICY_MEETING_RECORDING_DISABLED",
  "AUDIO_PURPOSE_REQUIRED",
  "POLICY_EXTERNAL_ATTENDEES",
  "POLICY_ATTENDEES_UNVERIFIABLE",
  PARTICIPANT_NOTICE_REQUIRED,
  "POLICY_UNRESOLVABLE",
  "POLICY_MODEL_BLOCKED",
  "POLICY_LOCAL_MODE_BLOCKED",
  "POLICY_APP_VERSION_BLOCKED",
]);

// Main-process errors that mean main has already ended the recording: a policy
// refusal, or the recording belonging to an account or workspace no longer active.
const MEETING_MAIN_STOPS = new Set([
  ...MEETING_POLICY_REFUSALS,
  "accountChanged",
  "workspaceChanged",
  "sarvamCredentialChanged",
]);

// The last session main ended itself, so a policy stop of the same session
// from this window doesn't explain it a second time.
let mainStoppedSessionId: string | null = null;

// Main ended a recording because the policy could not be checked. Unlike
// POLICY_UNRESOLVABLE at start, there is nothing to try again in a moment.
const POLICY_UNRESOLVED_STOP = "policyUnresolvedStop";

// The sentinel explaining a meeting policy refuses, for a start or a stop.
function meetingPolicyRefusalError(policy: PolicyDecisionSnapshot): string {
  switch (meetingRecordingRefusal(policy)) {
    case "unresolved":
      return "POLICY_UNRESOLVABLE";
    case "disabled":
      return "POLICY_MEETING_RECORDING_DISABLED";
    default:
      return "policyRestricted";
  }
}

// Managed audio outranks the personal selection, which a restricted model list
// may refuse, but not the org's meeting recording switch. Judged on the realtime
// route, since a batch-only deployment leaves meetings on the personal one.
function isMeetingAllowedByPolicy(policy: PolicyDecisionSnapshot): boolean {
  if (!isAudioFeatureAllowed(policy, "meeting")) return false;
  const settings = getSettings();
  return (
    !!getManagedTranscriptionResolution("realtime") ||
    canChooseMeetingModel(policy, settings) ||
    isTranscriptionContextAllowed(policy, settings, "meeting")
  );
}

const PROVIDER_FETCH_DEADLINE_MS = 1_500;

async function ensureCloudMeetingProvidersLoaded(cloudForThisRecording = false): Promise<void> {
  if (useStreamingProvidersStore.getState().providers !== null) return;
  if (!window.electronAPI?.getNoteRecordingConfig) return;
  const resolved = selectResolvedMeetingTranscription(getSettings());
  if (!cloudForThisRecording && resolved.transcriptionMode !== "openwhispr") return;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      fetchProviders(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, PROVIDER_FETCH_DEADLINE_MS);
        (timer as unknown as { unref?: () => void })?.unref?.();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function resolveReadyMeetingStart(
  operation: MeetingRecordingStartOperation,
  pending: PendingMeetingStart,
  previousIssue?: MeetingModelIssue
): Promise<{
  options: ReturnType<typeof getMeetingTranscriptionOptions>;
  args: StartRecordingArgs;
} | null> {
  const { args } = pending;
  await ensureCloudMeetingProvidersLoaded(false);
  if (!operation.isCurrent()) return null;
  const options = getMeetingTranscriptionOptions(false, args.attendeeNames);
  const start = { args, options };
  if (options.provider !== "local" || !("localProvider" in options)) return start;

  const removed = getSettings().meetingRemovedLocalModel;
  const modelId = removed || options.localModel;
  // A saved deletion names the model, even if the selected provider has since changed.
  const modelProvider = removed ? undefined : options.localProvider;
  // A deliberately blank, policy-revoked model is refused by main.
  if (!modelId) return start;
  const issue =
    previousIssue?.modelId === modelId
      ? previousIssue
      : await checkMeetingModel(modelProvider, modelId);
  if (!operation.isCurrent()) return null;
  if (!issue && !removed) return start;
  pending.choosingModel = true;
  // Release suppression of unrelated reminders while this note waits for a user choice.
  if (args.noteSessionId) {
    await window.electronAPI.meetingNoteOpenedWithoutRecording?.(args.noteSessionId);
    if (!operation.isCurrent()) return null;
  }
  const choice = await recoverMeetingModel(
    operation,
    issue ?? { modelId, inventoryError: false, modelAvailable: true },
    modelProvider,
    pending.background,
    args
  ).catch((error: unknown) => {
    if (operation.isCurrent()) reportMeetingError(describeMeetingSetupError(error));
    return null;
  });
  if (!choice) return null;
  const cloud = choice.mode === "cloud";
  if (cloud ? !canUseMeetingRecoveryCloud() : !isMeetingAllowedByPolicy(usePolicyStore.getState()))
    return null;
  const nextArgs = choice.note
    ? { ...args, seedSegments: undefined, ...getMeetingNoteRecordingArgs(choice.note) }
    : args;
  if (cloud) {
    await ensureCloudMeetingProvidersLoaded(true);
    if (!operation.isCurrent()) return null;
  }
  const confirmed = getMeetingTranscriptionOptions(cloud, nextArgs.attendeeNames);
  if (cloud ? confirmed.mode !== "openwhispr" : confirmed.provider !== "local") return null;
  return {
    options: confirmed,
    args: nextArgs,
  };
}

function reportMeetingError(error: string, extra: Partial<MeetingRecordingState> = {}): void {
  useMeetingRecordingStore.setState((state) => ({
    ...extra,
    error,
    errorNonce: state.errorNonce + 1,
  }));
}

export const getMicAnalyser = (): AnalyserNode | null => micAnalyser;

// A disabled track keeps delivering silent frames on the same clock, so the
// provider socket, the audio timeline and the mic gate all carry on as if the
// user had simply stopped talking. The meeting app's own mic is untouched.
const applyMicMuted = (stream: MediaStream | null, muted: boolean): void => {
  stream?.getAudioTracks().forEach((track) => {
    track.enabled = !muted;
  });
};

export function setMicMuted(muted: boolean): void {
  if (!isRecordingFlag) return;
  if (useMeetingRecordingStore.getState().micMuted === muted) return;
  applyMicMuted(micStream, muted);
  useMeetingRecordingStore.setState(
    muted ? { micMuted: true, micPartial: "", currentMicLevel: 0 } : { micMuted: false }
  );
  logger.debug("Meeting microphone mute changed", { muted }, "meeting");
  // Main's auto-end can't hear the room through a muted mic. A start still
  // connecting resends this once its session is live.
  if (activeRecordingSessionId) {
    void window.electronAPI
      ?.meetingTranscriptionSetMicMuted?.(activeRecordingSessionId, muted)
      .catch(() => undefined);
  }
}

// Input 1 by default; the input 2 detection runs only while it would have
// something to offer: streaming input 1, suggestion not turned down.
const meetingMicWorkletOptions = (): MeetingWorkletOptions => {
  const { meetingMicChannel, meetingMicChannelHintDismissed } = getSettings();
  return {
    channel: meetingMicChannel,
    suggestInput2: meetingMicChannel === 0 && !meetingMicChannelHintDismissed,
  };
};

// A channel picked in Settings or from the suggestion applies to a recording
// in progress from the next audio block, and clears any open suggestion toast.
useSettingsStore.subscribe((state, previous) => {
  if (state.meetingMicChannel !== previous.meetingMicChannel) {
    micProcessor?.port.postMessage({ channel: state.meetingMicChannel });
    if (useMeetingRecordingStore.getState().micInput2Suggested) {
      useMeetingRecordingStore.setState({ micInput2Suggested: false });
    }
    return;
  }
  if (
    state.meetingMicChannelHintDismissed &&
    !previous.meetingMicChannelHintDismissed &&
    useMeetingRecordingStore.getState().micInput2Suggested
  ) {
    useMeetingRecordingStore.setState({ micInput2Suggested: false });
  }
});

/** The user took the suggestion: Note Recording streams Input 2 from now on. */
export function acceptMicInput2Suggestion(): void {
  useMeetingRecordingStore.setState({ micInput2Suggested: false });
  useSettingsStore.getState().setMeetingMicChannel(1);
  logger.info("Meeting mic switched to input 2 from the suggestion", {}, "meeting");
}

/** The user kept Input 1: the suggestion isn't offered again. */
export function dismissMicInput2Suggestion(): void {
  useMeetingRecordingStore.setState({ micInput2Suggested: false });
  useSettingsStore.getState().setMeetingMicChannelHintDismissed(true);
}

export const getActiveRecordingSessionId = (): string | null => activeRecordingSessionId;

type SpeakerConfigPayload = {
  enabled: boolean;
  expectedCount: number;
  countIsExplicit: boolean;
  sharedMic: boolean;
};

let pendingPushConfig: SpeakerConfigPayload | null = null;

// Named for its recording, so one left by a cancelled start never reaches the next.
function sendSpeakerConfig(payload: SpeakerConfigPayload) {
  return window.electronAPI?.setMeetingSessionSpeakerConfig?.({
    ...payload,
    sessionId: activeRecordingSessionId,
  });
}

function sendSpeakerConfigNow(payload: SpeakerConfigPayload) {
  if (pushConfigTimeout) {
    clearTimeout(pushConfigTimeout);
    pushConfigTimeout = null;
  }
  pendingPushConfig = null;
  return sendSpeakerConfig(payload);
}

async function flushPendingSpeakerConfig() {
  if (!pendingPushConfig) return;
  const payload = pendingPushConfig;
  await Promise.resolve(sendSpeakerConfigNow(payload)).catch(() => undefined);
}

function pushConfig(payload: SpeakerConfigPayload) {
  pendingPushConfig = payload;
  if (pushConfigTimeout) clearTimeout(pushConfigTimeout);
  pushConfigTimeout = setTimeout(() => {
    pushConfigTimeout = null;
    if (!pendingPushConfig) return;
    const next = pendingPushConfig;
    pendingPushConfig = null;
    void sendSpeakerConfig(next);
  }, 150);
}

export function setSessionSharedMic(sharedMic: boolean): void {
  useMeetingRecordingStore.setState({ sessionSharedMic: sharedMic });
  const state = useMeetingRecordingStore.getState();
  // Send immediately so toggling on right as call audio starts (or toggling off
  // before a stepper press or stop) never races with a 150 ms debounce timer.
  void sendSpeakerConfigNow({
    enabled: state.sessionDiarizationEnabled,
    expectedCount: state.sessionExpectedCount,
    countIsExplicit: state.userTouchedStepper,
    sharedMic,
  });
}

export function setSessionExpectedCount(count: number): void {
  const clamped = Math.max(1, Math.min(MAX_SPEAKER_COUNT, count));
  useMeetingRecordingStore.setState({
    sessionExpectedCount: clamped,
    userTouchedStepper: true,
  });
  const state = useMeetingRecordingStore.getState();
  pushConfig({
    enabled: state.sessionDiarizationEnabled,
    expectedCount: clamped,
    countIsExplicit: true,
    sharedMic: state.sessionSharedMic,
  });
  const noteId = useMeetingRecordingStore.getState().recordingNoteId;
  if (noteId != null) {
    window.electronAPI?.updateNote?.(noteId, { expected_speaker_count: clamped });
  }
}

// Instant stepper feedback when the roster changes mid-recording. The
// authoritative cap update happens in main (db-update-note →
// _refreshMeetingSpeakerConfigFromNote), which broadcasts
// meeting-session-speaker-config-updated back to this store — so no pushConfig
// here, or the config would be marked as an explicit stepper choice.
export function syncSessionExpectedCountFromParticipants(
  noteId: number,
  participants: readonly CalendarAttendee[]
): void {
  const state = useMeetingRecordingStore.getState();
  const expectedCount = resolveParticipantSpeakerCountSync({
    recordingNoteId: state.recordingNoteId,
    noteId,
    userTouchedStepper: state.userTouchedStepper,
    currentExpectedCount: state.sessionExpectedCount,
    participants,
  });
  if (expectedCount == null) return;

  const clamped = Math.max(1, Math.min(MAX_SPEAKER_COUNT, expectedCount));
  if (clamped === state.sessionExpectedCount) return;

  useMeetingRecordingStore.setState({ sessionExpectedCount: clamped });
}

function setSystemPartialSpeakerIdentity(speakerId: string | null, speakerName: string | null) {
  systemPartialSpeakerIdValue = speakerId;
  useMeetingRecordingStore.setState({
    systemPartialSpeakerId: speakerId,
    systemPartialSpeakerName: speakerName,
  });
}

interface HeardSpeaker {
  speakerId: string;
  displayName: string | null;
  overlapMs: number;
}

function labelRangedSegment(segment: TranscriptSegment, heard: HeardSpeaker): TranscriptSegment {
  // Another speaker's name must never stay on a row that turned out to be someone else.
  const keptName = segment.speaker === heard.speakerId ? segment.speakerName : undefined;
  return normalizeTranscriptSegment({
    ...segment,
    speaker: heard.speakerId,
    speakerName: heard.displayName ?? keptName,
    speakerIsPlaceholder: false,
    speakerStatus: "confirmed",
  });
}

function labelSegmentByRange(
  segment: TranscriptSegment,
  start: number,
  end: number
): TranscriptSegment {
  segmentRangeEnds.set(segment.id, end);
  const heard: HeardSpeaker | null = pickSpeakerForRange(speakerIdentifications, start, end);
  return heard ? labelRangedSegment(segment, heard) : segment;
}

function relabelRangedSegment(
  segment: TranscriptSegment,
  end: number,
  identification: SpeakerIdentification
): TranscriptSegment {
  const start = segment.timestamp;
  // Only rows in this identification's audio can change; re-picking the rest would
  // let a label flip as old identifications age out.
  if (
    start == null ||
    rangeOverlapMs(start, end, identification.startTime, identification.endTime) <= 0 ||
    !retroactiveMayMoveRangedRow(segment, start, end, identification, speakerIdentifications)
  ) {
    return segment;
  }
  const heard: HeardSpeaker | null = pickSpeakerForRange(speakerIdentifications, start, end);
  return heard && rangedLabelChanges(segment, heard) ? labelRangedSegment(segment, heard) : segment;
}

function applySpeakerIdentification(
  segment: TranscriptSegment,
  identification: SpeakerIdentification
): TranscriptSegment {
  if (segment.source !== "system" || segment.speakerLocked) return segment;

  const rangeEnd = segmentRangeEnds.get(segment.id);
  if (rangeEnd != null) return relabelRangedSegment(segment, rangeEnd, identification);

  if (!isSegmentWithinIdentificationWindow(segment, identification)) return segment;

  const timestamp = segment.timestamp as number;
  const inSpeech = isWithinSpeech(identification, timestamp);
  const isConfirmed =
    segment.speaker && !segment.speakerIsPlaceholder && segment.speakerStatus !== "provisional";
  if (isConfirmed && !takesRowFromOtherSpeaker(segment, timestamp, identification)) {
    if (inSpeech && !identification.tentative) unsettledPointRows.delete(segment.id);
    return segment;
  }

  // An identification without a speech range is taken at its word.
  if (!identification.tentative && (inSpeech || identification.speechStartTime == null)) {
    unsettledPointRows.delete(segment.id);
  } else {
    unsettledPointRows.add(segment.id);
  }

  // A provisional row can carry the previous speaker's name; it stays with that speaker.
  const keptName = segment.speaker === identification.speakerId ? segment.speakerName : undefined;
  return normalizeTranscriptSegment({
    ...segment,
    speaker: identification.speakerId,
    speakerName: identification.displayName ?? keptName,
    speakerIsPlaceholder: false,
    speakerStatus: "confirmed",
  });
}

// A system row this session hasn't confirmed was only carried onto its speaker,
// so it shows the user's name for them but stays movable until an identification
// confirms it. So does a row given a tentative label or heard through padding alone, until
// its speaker is heard in the row's own audio. A ranged row is never locked either, even once confirmed: it
// is picked from whichever identifications overlap it so far, and a new voice
// answering inside the previous speaker's window is picked for them until its own
// (retroactive) window arrives; the re-pick keeps or drops the name. Other
// confirmed and already locked system rows, an earlier session's rows (nothing can
// confirm them now), and mic rows are locked under the name.
function nameSpeakerRow(segment: TranscriptSegment, name: string): TranscriptSegment {
  const patch = {
    speakerName: name,
    speakerIsPlaceholder: false,
    suggestedName: undefined,
    suggestedProfileId: undefined,
  };
  if (
    segment.source === "system" &&
    !segment.speakerLocked &&
    (segment.speakerStatus !== "confirmed" ||
      segmentRangeEnds.has(segment.id) ||
      unsettledPointRows.has(segment.id)) &&
    !isEarlierSessionSpeaker(segment.speaker)
  ) {
    return normalizeTranscriptSegment({ ...segment, ...patch, speakerNameFromUser: true });
  }
  return lockTranscriptSpeaker(segment, patch);
}

function applyUserSpeakerName(segment: TranscriptSegment): TranscriptSegment {
  if (segment.speakerLocked || !segment.speaker) return segment;
  const lockedName = speakerLocks.get(segment.speaker);
  if (lockedName) return nameSpeakerRow(segment, lockedName);
  return segment.speakerNameFromUser ? { ...segment, speakerNameFromUser: undefined } : segment;
}

function rememberSystemSpeaker(
  speakerId: string | null,
  speakerName: string | null,
  speakerIsPlaceholder: boolean,
  updatedAt = Date.now()
) {
  recentSystemSpeaker = speakerId
    ? {
        speakerId,
        speakerName,
        speakerIsPlaceholder,
        updatedAt,
      }
    : null;
}

function getRecentSystemSpeaker(nowMs: number) {
  if (!recentSystemSpeaker) return null;
  return nowMs - recentSystemSpeaker.updatedAt <= SYSTEM_SPEAKER_CARRY_FORWARD_MS
    ? recentSystemSpeaker
    : null;
}

function reserveSpeakerIndex(speakerId?: string) {
  const idx = getSpeakerNumericIndex(speakerId);
  if (idx == null) return;
  nextPlaceholderSpeakerIndex = Math.max(nextPlaceholderSpeakerIndex, idx + 1);
}

function isEarlierSessionSpeaker(speakerId?: string): boolean {
  const idx = getSpeakerNumericIndex(speakerId);
  return idx != null && idx < sessionSpeakerIndexBase;
}

function adoptSpeakerIndexBase(base: number | undefined): void {
  if (base == null || base <= sessionSpeakerIndexBase) return;
  sessionSpeakerIndexBase = base;
  nextPlaceholderSpeakerIndex = Math.max(nextPlaceholderSpeakerIndex, base);
}

// Other-speaker cap is expectedCount - 1 (the mic track is "you"), so live labels
// can't climb past the count on the stepper. With no count set the stepper follows
// main's confirmed speakers, so the cap only reaches ids main already confirmed.
// The cap counts this session's speakers, so it starts at the session's base.
function mintPlaceholderSpeakerId(): string {
  const expected = useMeetingRecordingStore.getState().sessionExpectedCount;
  const cap = Math.max(1, expected - 1);
  const index = Math.min(nextPlaceholderSpeakerIndex, sessionSpeakerIndexBase + cap - 1);
  nextPlaceholderSpeakerIndex = Math.max(nextPlaceholderSpeakerIndex, index + 1);
  return `speaker_${index}`;
}

function assignProvisionalSpeaker(segment: TranscriptSegment): TranscriptSegment {
  if (segment.source !== "system" || segment.speaker) return segment;

  const nowMs = segment.timestamp ?? Date.now();
  if (systemPartialSpeakerIdValue) {
    reserveSpeakerIndex(systemPartialSpeakerIdValue);
    return normalizeTranscriptSegment({
      ...segment,
      speaker: systemPartialSpeakerIdValue,
      speakerIsPlaceholder: true,
      speakerStatus: "provisional",
    });
  }

  const recent = getRecentSystemSpeaker(nowMs);
  if (recent?.speakerId) {
    reserveSpeakerIndex(recent.speakerId);
    return normalizeTranscriptSegment({
      ...segment,
      speaker: recent.speakerId,
      speakerName: recent.speakerName ?? undefined,
      speakerIsPlaceholder: recent.speakerIsPlaceholder,
      speakerStatus: "provisional",
    });
  }

  const previousSystemSegment = [...segmentsRefValue].reverse().find(
    (candidate) =>
      candidate.source === "system" &&
      candidate.speaker &&
      // A seeded row from a session that just ended is not this session's voice.
      !isEarlierSessionSpeaker(candidate.speaker) &&
      candidate.timestamp != null &&
      nowMs - candidate.timestamp <= SYSTEM_SPEAKER_CARRY_FORWARD_MS
  );

  if (previousSystemSegment?.speaker) {
    reserveSpeakerIndex(previousSystemSegment.speaker);
    return normalizeTranscriptSegment({
      ...segment,
      speaker: previousSystemSegment.speaker,
      speakerIsPlaceholder: true,
      speakerStatus: "provisional",
    });
  }

  const speakerId = mintPlaceholderSpeakerId();

  return normalizeTranscriptSegment({
    ...segment,
    speaker: speakerId,
    speakerIsPlaceholder: true,
    speakerStatus: "provisional",
  });
}

async function releaseSystemAudioCapture(): Promise<void> {
  await flushAndDisconnectProcessor(systemProcessor);
  systemProcessor = null;

  systemSource?.disconnect();
  systemSource = null;

  stopMediaStream(systemStream);
  systemStream = null;

  try {
    await systemContext?.close();
  } catch {}
  systemContext = null;
}

// A stopping session still delivers what its capture worklets flush.
function isCapturingSession(sessionId: string): boolean {
  if (stoppingSessionId === sessionId) return true;
  return isRecordingFlag && activeRecordingSessionId === sessionId;
}

function acceptsSessionEvents(sessionId: string): boolean {
  return activeRecordingSessionId === sessionId || stoppingSessionId === sessionId;
}

function releaseStopDrainListeners(): void {
  stopDrainCleanups.forEach((fn) => fn());
  stopDrainCleanups = [];
}

async function cleanup(): Promise<void> {
  micRecovery?.stop();
  micRecovery = null;
  await flushAndDisconnectProcessor(micProcessor);
  micProcessor = null;

  micSource?.disconnect();
  micSource = null;

  micAnalyser?.disconnect();
  micAnalyser = null;

  try {
    micStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  micStream = null;
  useMeetingRecordingStore.setState({
    micCaptureStatus: "inactive",
    micInput2Suggested: false,
    localTranscriptionLaggingWarning: false,
    localTranscriptionLaggingWarningDelivered: false,
  });

  try {
    await micContext?.close();
  } catch {}
  micContext = null;

  await releaseSystemAudioCapture();

  ipcCleanups.forEach((fn) => fn());
  ipcCleanups = [];
  // A stop releases these once main has flushed its last speaker windows and lines.
  if (stoppingSessionId === null) releaseStopDrainListeners();
  // A debounced config push firing after stop would repopulate the session
  // config main just cleared, leaking this session's count into the next one.
  if (pushConfigTimeout) {
    clearTimeout(pushConfigTimeout);
    pushConfigTimeout = null;
  }
  pendingPushConfig = null;
  prepareRequestGeneration += 1;
  isPrepared = false;
  preparedOptionsKey = null;
  preparedSessionIdValue = null;
  preparedExpiresAt = 0;
  isRecordingFlag = false;
  isStartingFlag = false;
  setSessionSystemAudioActive(false);
}

const PREPARED_TRANSCRIPTION_TTL_MS = 28_000;
let prepareGeneration = 0;
let prepareRequestGeneration = 0;
let preparedOptionsKey: string | null = null;
let preparedSessionIdValue: string | null = null;
let preparedExpiresAt = 0;

export type PrepareTranscriptionResult = Promise<number | null> & {
  generation: number | null;
};

export function prepareTranscription(
  attendeeNames?: readonly string[]
): PrepareTranscriptionResult {
  const noop = (): PrepareTranscriptionResult =>
    Object.assign(Promise.resolve(null), { generation: null });

  if (isRecordingFlag || isStartingFlag || isStoppingFlag || awaitingMeetingAdmission) {
    return noop();
  }
  if (!isMeetingAllowedByPolicy(usePolicyStore.getState())) return noop();
  if (
    getSettings().meetingTranscriptionMode === "local" &&
    getSettings().meetingRemovedLocalModel &&
    !getManagedTranscriptionResolution("realtime")
  )
    return noop();

  const initialOptionsKey = JSON.stringify(getMeetingTranscriptionOptions(false, attendeeNames));
  if (
    isPrepared &&
    preparedOptionsKey === initialOptionsKey &&
    preparedSessionIdValue &&
    Date.now() < preparedExpiresAt
  ) {
    const requestGen = ++prepareRequestGeneration;
    return Object.assign(Promise.resolve(requestGen), { generation: requestGen });
  }
  if (preparePromise && preparedOptionsKey === initialOptionsKey) {
    const requestGen = ++prepareRequestGeneration;
    return Object.assign(
      preparePromise.then(() => requestGen),
      { generation: requestGen }
    );
  }

  const prevPromise = preparePromise;
  const generation = ++prepareGeneration;
  const requestGen = ++prepareRequestGeneration;
  isPrepared = false;
  preparedOptionsKey = initialOptionsKey;
  const sessionId = createMeetingRecordingSessionId();
  preparedSessionIdValue = sessionId;

  const promise = (async (): Promise<number | null> => {
    try {
      if (prevPromise) {
        await prevPromise.catch(() => {});
        if (generation !== prepareGeneration) return requestGen;
        if (isRecordingFlag || isStoppingFlag) return requestGen;
      }

      await ensureCloudMeetingProvidersLoaded(false);
      if (generation !== prepareGeneration) return requestGen;
      if (isRecordingFlag || isStoppingFlag) return requestGen;

      const options = getMeetingTranscriptionOptions(false, attendeeNames);
      preparedOptionsKey = JSON.stringify(options);
      logger.info("Meeting transcription preparing (pre-warming WebSockets)...", {}, "meeting");
      const result = await window.electronAPI?.meetingTranscriptionPrepare?.({
        ...options,
        sessionId,
      });

      if (generation !== prepareGeneration) {
        if (result?.success && !isRecordingFlag && !isStartingFlag && !awaitingMeetingAdmission) {
          await window.electronAPI?.meetingTranscriptionCancel?.();
        }
        return requestGen;
      }

      if (result?.success) {
        isPrepared = true;
        preparedExpiresAt = Date.now() + PREPARED_TRANSCRIPTION_TTL_MS;
        logger.info(
          "Meeting transcription prepared",
          { alreadyPrepared: result.alreadyPrepared },
          "meeting"
        );
      } else {
        preparedOptionsKey = null;
        preparedSessionIdValue = null;
        logger.error("Meeting transcription prepare failed", { error: result?.error }, "meeting");
      }
    } catch (err) {
      if (generation === prepareGeneration) {
        preparedOptionsKey = null;
        preparedSessionIdValue = null;
      }
      logger.error(
        "Meeting transcription prepare error",
        { error: (err as Error).message },
        "meeting"
      );
    } finally {
      if (preparePromise === promise) {
        preparePromise = null;
      }
    }
    return requestGen;
  })();

  preparePromise = promise;
  return Object.assign(promise, { generation: requestGen });
}

export interface StartRecordingArgs {
  noteId: number | null;
  noteTitle: string | null;
  folderId: number | null;
  seedSegments?: TranscriptSegment[];
  noteTranscript?: string | null;
  recorderName?: string;
  diarizationEnabled?: boolean | null;
  expectedCount?: number | null;
  expectedCountIsExplicit?: boolean;
  attendeeNames?: string[];
  autoEndEligible: boolean;
  startSource?: MeetingStartSource;
  noteSessionId?: string;
  canAutoStart?: () => boolean;
}

export type StartRecordingResult = boolean | "cancelled" | "busy";

function acceptExistingRecording(noteId: number | null): true | "busy" {
  if (noteId != null && useMeetingRecordingStore.getState().recordingNoteId === noteId) {
    return true;
  }
  reportMeetingError("recordingInAnotherNote");
  return "busy";
}

// Resolves false only when workspace policy refuses the recording, the note to
// resume is gone, or an automatic start loses its consent. Once a start has
// passed meeting admission, and while its recording is live, a request from its
// own note resolves true and one from any other note resolves "busy": nothing
// starts, and the layout stays as that recording left it. (A start still awaiting
// admission is replaced by another note's request.) An automatic start cancelled
// before main setup, or an explicit one cancelled before meeting admission while
// main's admission check is available, reports "cancelled" so its note session
// can be released without restoring the layout. Setup failures remain accepted
// and are reported through the store.
export function startRecording(args: StartRecordingArgs): Promise<StartRecordingResult> {
  return startRecordingAttempt(args);
}

async function startRecordingAttempt(
  args: StartRecordingArgs,
  previousIssue?: MeetingModelIssue
): Promise<StartRecordingResult> {
  // A live recording, or a start past admission, answers for itself: true to its
  // own note and "busy" to any other. (An automatic request waits for that start
  // to settle instead.) An automatic start queued behind it for this same note is
  // dropped, since this request answers for that note and a second "busy" would repeat.
  if ((isRecordingFlag && !isStartingFlag) || (isStartingFlag && !args.canAutoStart)) {
    if (
      isStartingFlag &&
      awaitingMeetingAdmission &&
      awaitingMeetingAdmission.pending.args.noteId === args.noteId
    ) {
      void meetingRecordingStartCoordinator.cancelActiveStart(awaitingMeetingAdmission.sessionId);
    }
    return acceptExistingRecording(args.noteId);
  }
  if (args.canAutoStart && !args.canAutoStart()) return false;
  const background = args.startSource === "prompt" || args.startSource === "calendar-join";
  if (awaitingMeetingAdmission) {
    const { pending, sessionId, result } = awaitingMeetingAdmission;
    if (pending.args.noteId === args.noteId) {
      if (args.noteSessionId && args.noteSessionId !== pending.args.noteSessionId) {
        pending.args.noteSessionId = args.noteSessionId;
        if (pending.choosingModel) {
          await window.electronAPI.meetingNoteOpenedWithoutRecording?.(args.noteSessionId);
        }
      }
      if (
        args.startSource === "record-button" &&
        (pending.background || pending.args.canAutoStart)
      ) {
        // Keep admission for this note, but re-read the route with the user's manual consent.
        pending.args = { ...args, noteSessionId: args.noteSessionId ?? pending.args.noteSessionId };
        answerMeetingModelRecovery(sessionId, { kind: "cancel" });
      }
      if (!background) {
        pending.background = false;
        showMeetingModelRecovery(sessionId);
      }
      return result;
    }
    void meetingRecordingStartCoordinator.cancelActiveStart(sessionId);
  }
  const pending: PendingMeetingStart = { args: { ...args }, background, choosingModel: false };
  const reusablePreparedSessionId =
    preparedSessionIdValue &&
    (preparePromise !== null || (isPrepared && Date.now() < preparedExpiresAt))
      ? preparedSessionIdValue
      : null;
  const sessionId = reusablePreparedSessionId ?? createMeetingRecordingSessionId();
  if (reusablePreparedSessionId) {
    preparedSessionIdValue = null;
    prepareRequestGeneration += 1;
  }
  const isResumingNote =
    args.noteId != null &&
    (useMeetingRecordingStore.getState().recordingNoteId === args.noteId ||
      Array.from(seedByDiarizationSession.values()).some(
        (pending) => pending.noteId === args.noteId
      ));
  let automaticStartSuppressed = false;
  let automaticStartCancelled = false;
  let recordingDisabled = false;
  let failedLocalStart: MeetingModelIssue | undefined;
  let releaseNoteAfterStart = false;
  const setup = meetingRecordingStartCoordinator.runStart(sessionId, async (startOperation) => {
    const cancelReportsCancelled = (): boolean =>
      Boolean(pending.args.canAutoStart || window.electronAPI?.checkMeetingRecordingStart);
    if (!startOperation.isCurrent()) {
      automaticStartCancelled = cancelReportsCancelled();
      return;
    }
    if (pending.args.canAutoStart?.() === false) {
      automaticStartSuppressed = true;
      return;
    }
    if (isRecordingFlag || isStartingFlag) return acceptExistingRecording(pending.args.noteId);
    dismissConnectionStartFailure();
    const refresh = refreshEnterpriseIdentityForUse();
    if (refresh) {
      await refresh;
      if (!startOperation.isCurrent()) {
        automaticStartCancelled = cancelReportsCancelled();
        return;
      }
    }
    const refuseBlockedMeeting = (): boolean => {
      const policy = usePolicyStore.getState();
      if (isMeetingAllowedByPolicy(policy)) return false;
      logger.warn("Meeting recording blocked by workspace policy", {}, "meeting");
      const refusal = isAudioFeatureAllowed(policy, "meeting")
        ? (transcriptionChoiceRefusal(policy, getSettings(), "meeting")?.code ?? "policyRestricted")
        : meetingPolicyRefusalError(policy);
      reportMeetingError(refusal);
      void window.electronAPI?.meetingRecordingRefused?.({
        noteId: pending.args.noteId,
        startSource: pending.args.startSource,
        reason: refusal,
      });
      recordingDisabled = true;
      return true;
    };
    const policyCheckedRequest = pending.args;
    if (refuseBlockedMeeting()) return;

    // Resolve the managed route before any capture so a failure never lights the mic indicator.
    const managed = getManagedTranscriptionResolution("realtime");
    if (managed?.kind === "error") {
      logger.warn(
        "Meeting recording blocked by managed audio setup",
        { code: managed.code },
        "meeting"
      );
      reportMeetingError(describeMeetingSetupError(managed));
      releaseNoteAfterStart = true;
      return;
    }

    // Asked inside the start, so a stop during the lookup still cancels it.
    const disabledByAdmin = await window.electronAPI?.isMeetingRecordingDisabled?.();
    if (!startOperation.isCurrent()) {
      automaticStartCancelled = cancelReportsCancelled();
      return;
    }
    if (disabledByAdmin) {
      logger.warn("Meeting recording disabled by administrator", {}, "meeting");
      reportMeetingError("policyRestricted");
      void window.electronAPI?.meetingRecordingRefused?.({
        noteId: pending.args.noteId,
        startSource: pending.args.startSource,
        reason: "POLICY_MEETING_RECORDING_DISABLED",
      });
      recordingDisabled = true;
      return;
    }

    await meetingRecordingStopBarrier.waitForPendingStop();
    if (!startOperation.isCurrent()) {
      automaticStartCancelled = cancelReportsCancelled();
      return;
    }
    if (pending.args.canAutoStart?.() === false) {
      automaticStartSuppressed = true;
      return;
    }
    if (isRecordingFlag || isStartingFlag) return acceptExistingRecording(pending.args.noteId);
    const api = window.electronAPI;
    // When retrying after a mid-start missing-model failure (#3502), let the user pick
    // a replacement model before re-prompting for a fresh participant notice.
    const isRecoveryRetry = Boolean(previousIssue);
    let recoveredCloud = false;
    const meetingsPolicy = (): OrgPolicy["meetings"] => usePolicyStore.getState().policy?.meetings;
    // Avoid prematurely posting a public chat notice when a local model is already
    // missing on initial start (skip preflight if externalAttendees is blocked so
    // main-process attendee refusal still runs before any model chooser).
    try {
      if (
        !previousIssue &&
        requiresParticipantNotification(meetingsPolicy()) &&
        !blocksExternalAttendees(meetingsPolicy())
      ) {
        const initialOptions = getMeetingTranscriptionOptions(false);
        if (initialOptions.provider === "local" && "localProvider" in initialOptions) {
          const removed = getSettings().meetingRemovedLocalModel;
          const modelId = removed || initialOptions.localModel;
          const modelProvider = removed ? undefined : initialOptions.localProvider;
          if (modelId) {
            const missingIssue = await checkMeetingModel(modelProvider, modelId);
            if (missingIssue) {
              previousIssue = missingIssue;
            } else if (removed) {
              previousIssue = { modelId, inventoryError: false, modelAvailable: true };
            }
          }
        }
      }
      while (previousIssue && startOperation.isCurrent()) {
        const requested = pending.args;
        if (requested.canAutoStart?.() === false) {
          automaticStartSuppressed = true;
          return;
        }
        if (requested !== policyCheckedRequest && refuseBlockedMeeting()) return;
        pending.choosingModel = false;
        const isCurrent = (): boolean => startOperation.isCurrent() && pending.args === requested;
        const recovered = await resolveReadyMeetingStart(
          { ...startOperation, isCurrent },
          pending,
          previousIssue
        );
        if (!isCurrent()) {
          previousIssue = undefined;
          break;
        }
        if (requested.canAutoStart?.() === false) {
          automaticStartSuppressed = true;
          return;
        }
        if (!recovered) {
          automaticStartCancelled = true;
          return;
        }
        recoveredCloud =
          recovered.options.mode === "openwhispr" &&
          getSettings().meetingTranscriptionMode === "local";
        pending.args = recovered.args;
        args = recovered.args;
        previousIssue = undefined;
      }
    } catch (error) {
      reportMeetingError(describeMeetingSetupError(error));
      releaseNoteAfterStart = true;
      return;
    }
    if (!startOperation.isCurrent()) {
      automaticStartCancelled = true;
      return;
    }
    if (pending.args.canAutoStart?.() === false) {
      automaticStartSuppressed = true;
      return;
    }
    const releaseAdmission = (): void => api?.releaseMeetingRecordingStart?.(sessionId);
    startOperation.onCancel(releaseAdmission);
    const unsubscribeAdmission = api?.onMeetingRecordingAdmissionRevoked?.((notice) => {
      if (notice.sessionId !== sessionId) return;
      if (notice.code !== "AUDIO_OPERATION_CANCELLED") recordingDisabled = true;
      const code =
        notice.code === "POLICY_EXTERNAL_ATTENDEES" && isRecordingFlag
          ? "POLICY_EXTERNAL_ATTENDEES_STOPPED"
          : notice.code;
      if (code !== "AUDIO_OPERATION_CANCELLED") reportMeetingError(code);
      void stopRecording(sessionId, "policy");
    });
    // Main owns the invite and the native confirmation. A restricted desktop with
    // an unavailable bridge must keep the microphone off.
    const meetings = (): OrgPolicy["meetings"] => usePolicyStore.getState().policy?.meetings;
    const unavailableAdmission = (): { success: false; code: string } => ({
      success: false,
      code: requiresParticipantNotification(meetings())
        ? PARTICIPANT_NOTICE_REQUIRED
        : "POLICY_ATTENDEES_UNVERIFIABLE",
    });
    let admission: MeetingRecordingAdmissionResult;
    try {
      if (api?.checkMeetingRecordingStart) {
        admission =
          (await api.checkMeetingRecordingStart({
            noteId: pending.args.noteId,
            sessionId,
            ...(isRecoveryRetry ? { reuseRecentNotice: true } : {}),
          })) ?? unavailableAdmission();
      } else {
        admission = requiresMeetingAdmission(meetings())
          ? unavailableAdmission()
          : { success: true };
      }
    } catch {
      admission = unavailableAdmission();
    }
    const missingNotice = (): boolean =>
      requiresParticipantNotification(meetings()) &&
      !(
        admission?.success === true && isValidParticipantNoticeMethod(admission.notificationMethod)
      );
    const refusalCode =
      admission?.success !== true
        ? (admission?.success === false && admission.code) || unavailableAdmission().code
        : missingNotice()
          ? PARTICIPANT_NOTICE_REQUIRED
          : null;
    const refuseAdmission = (reason: string): void => {
      recordingDisabled = true;
      reportMeetingError(reason);
      void api?.meetingRecordingRefused?.({
        noteId: pending.args.noteId,
        startSource: pending.args.startSource,
        reason,
      });
    };
    if (refusalCode || !startOperation.isCurrent() || pending.args.canAutoStart?.() === false) {
      unsubscribeAdmission?.();
      releaseAdmission();
      if (!startOperation.isCurrent() || refusalCode === "AUDIO_OPERATION_CANCELLED") {
        automaticStartCancelled = true;
      } else if (refusalCode) {
        refuseAdmission(refusalCode);
      } else {
        automaticStartSuppressed = true;
      }
      return;
    }
    const adoptSeed = (seed: TranscriptSegment[]): boolean => {
      if (!startOperation.isCurrent()) return false;
      if (args.canAutoStart && !args.canAutoStart()) {
        automaticStartSuppressed = true;
        return false;
      }
      if (missingNotice()) {
        refuseAdmission(PARTICIPANT_NOTICE_REQUIRED);
        return false;
      }
      if (awaitingMeetingAdmission?.sessionId === sessionId) awaitingMeetingAdmission = null;
      ipcCleanups.push(() => {
        unsubscribeAdmission?.();
        releaseAdmission();
      });
      isStartingFlag = true;
      releaseNoteAfterStart = true;
      activeRecordingSessionId = sessionId;
      startCancelReason = null;
      const initialEnabled =
        args.diarizationEnabled ??
        (getSettings() as { speakerDiarizationEnabled?: boolean }).speakerDiarizationEnabled ??
        true;
      const initialCount = Math.max(
        1,
        Math.min(MAX_SPEAKER_COUNT, args.expectedCount ?? DEFAULT_EXPECTED_SPEAKER_COUNT)
      );

      logger.info("Meeting transcription starting...", {}, "meeting");
      for (const pending of seedByDiarizationSession.values()) {
        if (pending.noteId === args.noteId && pending.savedRowCount === null) {
          // A failed stop write may have left only the last periodic save on
          // disk. This is the actual boundary before the resumed recording adds rows.
          pending.savedRowCount = Math.max(0, seed.length - pending.seedLength);
        }
      }
      const locks = new Map<string, string>();
      const keepSeedSelfLocks = !args.recorderName && !seed.some((segment) => segment.recorderName);
      let maxSpeakerIndex = -1;
      for (const s of seed) {
        const idx = getSpeakerNumericIndex(s.speaker);
        if (idx != null && idx > maxSpeakerIndex) maxSpeakerIndex = idx;
        if (
          s.speakerLocked &&
          s.speaker &&
          s.speakerName &&
          (s.speaker !== "you" || keepSeedSelfLocks)
        ) {
          locks.set(s.speaker, s.speakerName);
        }
      }

      segmentsRefValue = seed;
      recordingSequence++;
      recordingTranscriptChanged = false;
      liveCheckpoint = null;
      sessionSeedLength = seed.length;
      sessionRecorderName = args.recorderName;
      speakerIdentifications = [];
      segmentRangeEnds.clear();
      unsettledPointRows.clear();
      explicitlyLockedSegmentIds.clear();
      sessionSpeakerIndexBase = maxSpeakerIndex + 1;
      nextPlaceholderSpeakerIndex = sessionSpeakerIndexBase;
      recentSystemSpeaker = null;
      speakerLocks = locks;
      systemPartialSpeakerIdValue = null;
      setSessionSystemAudioActive(false);
      recordingNoteDeleted = false;
      recordingNoteDeletedByUser = false;
      recordingOwnerAccountId = undefined;
      recordingOwnerPromise = null;
      recordingNoteSpaceId = null;

      useMeetingRecordingStore.setState({
        isRecording: true,
        isTranscribing: true,
        recordingNoteId: args.noteId,
        connectionStartStatus: null,
        recordingNoteTitle: args.noteTitle,
        recordingFolderId: args.folderId,
        recordingStartedAt: Date.now(),
        sessionDiarizationEnabled: initialEnabled,
        sessionExpectedCount: initialCount,
        sessionSharedMic: false,
        userTouchedStepper: resolveInitialSpeakerCountOverride(
          args.expectedCount,
          args.expectedCountIsExplicit
        ),
        segments: seed,
        transcript: buildTranscriptText(seed),
        micPartial: "",
        systemPartial: "",
        systemPartialSpeakerId: null,
        systemPartialSpeakerName: null,
        diarizationSessionId: null,
        completedDiarization: null,
        error: null,
        systemAudioSilentWarning: false,
        localTranscriptionLaggingWarning: false,
        localTranscriptionLaggingWarningDelivered: false,
        systemAudioInterrupted: null,
        micCaptureStatus: "inactive",
        micMuted: false,
        micInput2Suggested: false,
      });
      void captureRecordingOwner(args.noteId);

      isRecordingFlag = true;
      return true;
    };

    const adoptSavedSeed = async (noteId: number, isCurrent: () => boolean): Promise<boolean> => {
      const cancelled = new Promise<false>((resolve) =>
        startOperation.onCancel(() => resolve(false))
      );
      try {
        // Read and adopt in the completion queue so a late final sees the resumed capture.
        const resume = enqueueDiarizationCompletion(async () => {
          if (!isCurrent()) return false;
          const note = await Promise.race([api.getNote(noteId), cancelled]);
          if (!isCurrent()) return false;
          if (!note || note.deleted_at) {
            automaticStartCancelled = Boolean(args.canAutoStart);
            if (!args.canAutoStart) reportMeetingError("noteUnavailable");
            recordingDisabled = true;
            return false;
          }
          return adoptSeed(parseSeedSegments(note.transcript));
        });
        return await Promise.race([resume, cancelled]);
      } catch (error) {
        if (isCurrent()) {
          reportMeetingError(describeMeetingSetupError(error));
          recordingDisabled = true;
        }
        return false;
      }
    };

    // Validate the model before publishing the timer or requesting either device.
    // Admission stays revocable while the user is deciding.
    let initialSystemAudioAccess: SystemAudioAccessResult;
    let readyStart: Awaited<ReturnType<typeof resolveReadyMeetingStart>> = null;
    try {
      initialSystemAudioAccess =
        (await (api?.checkSystemAudioAccess?.() ?? DEFAULT_SYSTEM_AUDIO_ACCESS)) ??
        getFallbackSystemAudioAccess();
      while (startOperation.isCurrent()) {
        const requested = pending.args;
        if (requested.canAutoStart?.() === false) {
          automaticStartSuppressed = true;
          break;
        }
        if (requested !== policyCheckedRequest && refuseBlockedMeeting()) break;
        pending.choosingModel = false;
        const isCurrent = (): boolean => startOperation.isCurrent() && pending.args === requested;
        const confirmedCloud =
          recoveredCloud && canUseMeetingRecoveryCloud()
            ? getMeetingTranscriptionOptions(true)
            : null;
        const resolved = recoveredCloud
          ? confirmedCloud?.mode === "openwhispr"
            ? { options: confirmedCloud, args: requested }
            : null
          : await resolveReadyMeetingStart(
              { ...startOperation, isCurrent },
              pending,
              previousIssue
            );
        if (!isCurrent()) {
          recoveredCloud = false;
          previousIssue = undefined;
          continue;
        }
        if (!resolved) {
          automaticStartCancelled = true;
          break;
        }
        args = resolved.args;
        const { noteId, seedSegments, noteTranscript } = args;
        const adopted =
          isResumingNote &&
          noteId != null &&
          seedSegments === undefined &&
          noteTranscript !== undefined &&
          api?.getNote
            ? await adoptSavedSeed(noteId, isCurrent)
            : adoptSeed(seedSegments ?? parseSeedSegments(noteTranscript));
        if (pending.args !== requested) {
          previousIssue = undefined;
          continue;
        }
        if (adopted) readyStart = resolved;
        break;
      }
    } catch (error) {
      reportMeetingError(describeMeetingSetupError(error));
      releaseNoteAfterStart = true;
    }
    if (!readyStart) {
      unsubscribeAdmission?.();
      releaseAdmission();
      if (!startOperation.isCurrent()) automaticStartCancelled = true;
      return;
    }

    const isCurrentStart = () =>
      startOperation.isCurrent() && activeRecordingSessionId === sessionId;
    let captureStarted = false;
    // Consent remains live until the first capture request, then stays latched
    // while the recording's other sources and connection finish starting.
    const beginCapture = (): boolean => {
      if (!captureStarted && args.canAutoStart && !args.canAutoStart())
        automaticStartSuppressed = true;
      if (automaticStartSuppressed || recordingDisabled || !isCurrentStart()) return false;
      if (!captureStarted && missingNotice()) {
        refuseAdmission(PARTICIPANT_NOTICE_REQUIRED);
        return false;
      }
      captureStarted = true;
      return true;
    };

    let systemAudioAvailabilityResolved = false;
    let pendingSystemAudioInterruption: MeetingSystemAudioInterruption | null = null;
    const publishSystemAudioInterruption = (data: MeetingSystemAudioInterruption): void => {
      logger.warn("Meeting system audio was interrupted", data, "meeting");
      useMeetingRecordingStore.setState((state) => ({
        liveSpeakerDetectionActive: false,
        systemAudioInterrupted: {
          recovering: data.recovering === true,
          reason: data.reason,
        },
        systemAudioInterruptedNonce: state.systemAudioInterruptedNonce + 1,
      }));
    };
    let setupSystemCaptureResult: { stream: MediaStream | null; error: Error | null } = {
      stream: null,
      error: null,
    };
    const releaseSession = () => {
      if (activeRecordingSessionId === sessionId) activeRecordingSessionId = null;
    };
    // A start that is no longer current was cancelled by a stop; otherwise its setup failed.
    let mainStopCalled = false;
    let fallbackStartAttempted = false;
    const stopScopedMainOnce = () =>
      startOperation.stopMainOnce(async () => {
        mainStopCalled = true;
        await window.electronAPI
          ?.meetingTranscriptionStop?.(
            sessionId,
            startOperation.isCurrent() ? "error" : (startCancelReason ?? "user")
          )
          .catch(() => undefined);
      });
    const teardownStart = async () => {
      if (args.canAutoStart && !captureStarted && !startOperation.isCurrent())
        automaticStartCancelled = true;
      stopMediaStream(setupSystemCaptureResult.stream);
      setupSystemCaptureResult = { stream: null, error: null };
      isRecordingFlag = false;
      isStartingFlag = false;
      useMeetingRecordingStore.setState((state) => ({
        micMuted: false,
        ...(recordingDisabled && {
          isRecording: false,
          isTranscribing: false,
          recordingNoteId: null,
          recordingNoteTitle: null,
          recordingFolderId: null,
          recordingStartedAt: null,
        }),
        // Only an exhausted connection leaves a notice; any other end of setup clears progress.
        ...(state.connectionStartStatus === "retrying" && { connectionStartStatus: null }),
      }));
      await teardownFailedMeetingRecordingSetup({
        stopBarrier: meetingRecordingStopBarrier,
        cleanup,
        stopMain: stopScopedMainOnce,
        releaseSession,
      });
    };

    // Nothing was captured, so nothing of this start stays on screen.
    const endSuppressedStart = async () => {
      segmentsRefValue = [];
      useMeetingRecordingStore.setState({
        isRecording: false,
        isTranscribing: false,
        recordingNoteId: null,
        recordingNoteTitle: null,
        recordingFolderId: null,
        recordingStartedAt: null,
        segments: [],
        transcript: "",
      });
      await teardownStart();
    };

    try {
      // Main capture can fail while microphone permission is still pending.
      // Keep its latest report until setup establishes whether this session
      // actually has system audio, including a possible mic-only fallback.
      const interruptedCleanup = window.electronAPI?.onMeetingSystemAudioInterrupted?.((data) => {
        if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
        if (!systemAudioAvailabilityResolved) {
          pendingSystemAudioInterruption = data;
        } else if (sessionSystemAudioActive) {
          publishSystemAudioInterruption(data);
        }
      });
      const resumedCleanup = window.electronAPI?.onMeetingSystemAudioResumed?.(() => {
        if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
        if (pendingSystemAudioInterruption?.reason === "gone_quiet") {
          pendingSystemAudioInterruption = null;
        }
        if (useMeetingRecordingStore.getState().systemAudioInterrupted?.reason === "gone_quiet") {
          useMeetingRecordingStore.setState({ systemAudioInterrupted: null });
        }
      });
      const localLaggingCleanup = window.electronAPI?.onMeetingLocalTranscriptionLagging?.(
        (data) => {
          if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
          if (useMeetingRecordingStore.getState().localTranscriptionLaggingWarning) return;
          logger.warn(
            "Local meeting transcription is falling behind real time",
            { backlogSeconds: data?.backlogSeconds },
            "meeting"
          );
          useMeetingRecordingStore.setState({ localTranscriptionLaggingWarning: true });
        }
      );
      const localCaughtUpCleanup = window.electronAPI?.onMeetingLocalTranscriptionCaughtUp?.(() => {
        if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
        useMeetingRecordingStore.setState({ localTranscriptionLaggingWarning: false });
      });
      ipcCleanups.push(() => {
        pendingSystemAudioInterruption = null;
        interruptedCleanup?.();
        resumedCleanup?.();
        localLaggingCleanup?.();
        localCaughtUpCleanup?.();
      });

      const startTime = performance.now();
      const meetingTranscriptionOptions = readyStart.options;
      const { initialSystemAudioStrategy, initialDisplayCaptureStrategy, systemCapturePromise } =
        prepareMeetingSystemAudioCapture(initialSystemAudioAccess, beginCapture);

      // Held until main connects; capturedAt keeps main's timeline on capture time.
      // Capped at 30 s of 24 kHz 16-bit PCM so an extended retry cannot overflow
      // provider socket buffers (Sarvam's 2 MB cap) or grow unbounded.
      const MAX_STARTUP_AUDIO_BUFFER_BYTES = 30 * 24_000 * 2;
      const pendingMicChunks: { chunk: ArrayBuffer; capturedAt: number }[] = [];
      const pendingSystemChunks: { chunk: ArrayBuffer; capturedAt: number }[] = [];
      let pendingMicBytes = 0;
      let pendingSystemBytes = 0;
      const pushStartupChunk = (
        queue: { chunk: ArrayBuffer; capturedAt: number }[],
        bytes: number,
        chunk: ArrayBuffer
      ): number => {
        const copy = chunk.slice(0);
        queue.push({ chunk: copy, capturedAt: Date.now() });
        let total = bytes + copy.byteLength;
        while (total > MAX_STARTUP_AUDIO_BUFFER_BYTES && queue.length > 1) {
          total -= queue.shift()!.chunk.byteLength;
        }
        return total;
      };
      let socketReady = false;

      const micCapturePromise = getMeetingMicConstraints()
        .then(async (constraints) => {
          if (!beginCapture()) return null;
          try {
            return await navigator.mediaDevices.getUserMedia(constraints);
          } catch (err) {
            const hasExactDevice =
              typeof constraints.audio === "object" &&
              constraints.audio !== null &&
              "deviceId" in constraints.audio;
            if (hasExactDevice && isCurrentStart()) {
              try {
                const fallbackStream = await navigator.mediaDevices.getUserMedia({
                  audio: MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS,
                });
                logger.info(
                  "Meeting mic capture recovered using default device",
                  { error: (err as Error).message },
                  "meeting"
                );
                return fallbackStream;
              } catch (fallbackErr) {
                logger.error(
                  "Meeting mic capture failed, continuing with system audio only",
                  { error: (fallbackErr as Error).message },
                  "meeting"
                );
                return null;
              }
            }
            logger.error(
              "Meeting mic capture failed, continuing with system audio only",
              { error: (err as Error).message, constraints },
              "meeting"
            );
            return null;
          }
        })
        .then(async (micResult) => {
          if (!micResult) return null;
          if (!isCurrentStart()) {
            stopMediaStream(micResult);
            return null;
          }
          micStream = micResult;
          applyMicMuted(micResult, useMeetingRecordingStore.getState().micMuted);
          const micTrack = micResult.getAudioTracks()[0];
          useMeetingRecordingStore.setState({
            micCaptureStatus: micTrack?.readyState === "live" ? "active" : "unavailable",
          });
          // A Stop while main is still connecting (up to its connect timeout)
          // turns the microphone off now; the rest is torn down once start settles.
          startOperation.onCancel(() => {
            if (micStream !== micResult) return;
            stopMediaStream(micResult);
            micStream = null;
            useMeetingRecordingStore.setState({ micCaptureStatus: "inactive" });
          });
          const ctx = new AudioContext({ sampleRate: 24000 });
          micContext = ctx;
          await detachFromOutputDevice(ctx);
          if (!isCurrentStart()) return null;

          await createAudioPipeline({
            stream: micResult,
            context: ctx,
            onChunk: (captured) => {
              if (!isCapturingSession(sessionId)) return;
              // Frames already in the worklet when mute lands, or from a replacement
              // track not yet disabled, must not leave the renderer either.
              const chunk = useMeetingRecordingStore.getState().micMuted
                ? new ArrayBuffer(captured.byteLength)
                : captured;
              if (socketReady) {
                window.electronAPI?.meetingTranscriptionSend?.(chunk, "mic");
                return;
              }
              pendingMicBytes = pushStartupChunk(pendingMicChunks, pendingMicBytes, chunk);
            },
            workletOptions: meetingMicWorkletOptions,
            onSuggestInput2: () => {
              if (!isRecordingFlag || activeRecordingSessionId !== sessionId) return;
              const { meetingMicChannel, meetingMicChannelHintDismissed } = getSettings();
              if (meetingMicChannel !== 0 || meetingMicChannelHintDismissed) return;
              if (useMeetingRecordingStore.getState().micInput2Suggested) return;
              logger.info(
                "Meeting mic input 1 is silent while input 2 carries speech",
                {},
                "meeting"
              );
              useMeetingRecordingStore.setState({ micInput2Suggested: true });
            },
          }).then(async ({ source, processor, channel }) => {
            if (!isCurrentStart()) {
              source.disconnect();
              await flushAndDisconnectProcessor(processor);
              return;
            }
            micSource = source;
            micProcessor = processor;
            const latestChannel = getSettings().meetingMicChannel;
            if (latestChannel !== channel) {
              processor.port.postMessage({ channel: latestChannel });
            }

            // AnalyserNode taps the processor's mono output so the waveform and
            // level pill reflect the selected microphone channel, not a stereo
            // downmix or channel 0 on multi-channel interfaces. It must reach
            // destination for Chrome's pull-based graph to update its buffer.
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            analyser.smoothingTimeConstant = 0.4;
            const analyserSink = ctx.createGain();
            analyserSink.gain.value = 0;
            processor.connect(analyser);
            analyser.connect(analyserSink);
            analyserSink.connect(ctx.destination);
            micAnalyser = analyser;

            logger.info(
              "Mic capture started for meeting transcription",
              {
                label: micTrack?.label,
                settings: micTrack?.getSettings(),
              },
              "meeting"
            );
          });
          return micResult;
        });
      let sentSharedMicInStart = false;
      const mainStartPromise = (async () => {
        // Main connects before requesting native capture. An automatic start
        // must first request mic/display capture, where consent is still live.
        if (args.canAutoStart && !captureStarted) await micCapturePromise;
        if (preparePromise) {
          logger.debug("Waiting for in-flight prepare to finish...", {}, "meeting");
          await preparePromise;
        }
        if (!beginCapture()) {
          if (args.canAutoStart && !startOperation.isCurrent()) automaticStartCancelled = true;
          return;
        }
        // A provider can fail after connecting while a device permission prompt is still open.
        const fatalCleanup = window.electronAPI?.onMeetingTranscriptionFatalError?.((error) => {
          if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
          reportMeetingError(error);
          logger.error("Meeting transcription stopped after connection loss", { error }, "meeting");
          if (isStartingFlag) void stopScopedMainOnce();
          void stopRecording(sessionId, "error");
        });
        if (fatalCleanup) ipcCleanups.push(fatalCleanup);
        let mainStopArmed = false;
        let mainStopCancelRegistered = false;
        const progressCleanup = api?.onMeetingTranscriptionStartProgress?.(
          (progressSessionId, phase) => {
            if (progressSessionId !== sessionId) return;
            // Main has registered the session, so a stop now cancels its connect
            // at once. One sent earlier would be discarded as stale.
            if (!mainStopArmed) {
              mainStopArmed = true;
              if (!mainStopCancelRegistered) {
                mainStopCancelRegistered = true;
                startOperation.onCancel(() => {
                  if (mainStopArmed) void stopScopedMainOnce();
                });
              } else if (!startOperation.isCurrent()) {
                void stopScopedMainOnce();
              }
            }
            if (phase === "retrying" && isCurrentStart())
              useMeetingRecordingStore.setState({ connectionStartStatus: "retrying" });
          }
        );
        if (progressCleanup) ipcCleanups.push(progressCleanup);
        startOperation.markMainStartAttempted();
        const initialSharedMic = useMeetingRecordingStore.getState().sessionSharedMic;
        sentSharedMicInStart = initialSharedMic;
        const initialResult = await window.electronAPI?.meetingTranscriptionStart?.({
          ...meetingTranscriptionOptions,
          noteId: args.noteId ?? null,
          sessionId,
          autoEndEligible: args.autoEndEligible,
          aecEnabled: getSettings().meetingAecEnabled,
          speakerIndexBase: sessionSpeakerIndexBase,
          ...(initialSharedMic && { sharedMic: true }),
          startSource: args.startSource,
        });
        if (
          !initialResult?.success &&
          meetingTranscriptionOptions.provider === "gemini-realtime" &&
          meetingTranscriptionOptions.mode === "openwhispr" &&
          (initialResult?.code === "MEETING_GEMINI_DISABLED" ||
            initialResult?.code === "MEETING_GEMINI_UNAVAILABLE")
        ) {
          // Disarm until main registers the fallback session and emits a fresh "accepted",
          // so a cancel in the gap won't consume stopMainOnce against an unregistered session.
          mainStopArmed = false;
          if (!isCurrentStart()) return initialResult;
          logger.warn(
            "Meeting Gemini gateway unavailable; refreshing providers and falling back",
            { code: initialResult.code },
            "meeting"
          );
          await fetchProviders().catch(() => null);
          if (!isCurrentStart()) return initialResult;
          const currentProviders = useStreamingProvidersStore.getState().providers;
          if (currentProviders?.some((p) => p.id === "gemini")) {
            useStreamingProvidersStore.setState({
              providers: currentProviders.filter((p) => p.id !== "gemini"),
            });
          }
          const fallbackOptions = getMeetingTranscriptionOptions(true, args.attendeeNames);
          if (fallbackOptions.provider !== "gemini-realtime") {
            fallbackStartAttempted = true;
            const fallbackSharedMic = useMeetingRecordingStore.getState().sessionSharedMic;
            sentSharedMicInStart = fallbackSharedMic;
            return window.electronAPI?.meetingTranscriptionStart?.({
              ...fallbackOptions,
              noteId: args.noteId ?? null,
              sessionId,
              autoEndEligible: args.autoEndEligible,
              aecEnabled: getSettings().meetingAecEnabled,
              speakerIndexBase: sessionSpeakerIndexBase,
              ...(fallbackSharedMic && { sharedMic: true }),
              startSource: args.startSource,
            });
          }
        }
        return initialResult;
      })();
      // Observe device failures while main connects. A refusal can finish before either
      // permission prompt, and a stream granted afterward belongs to the failed session.
      const captureOutcomes = Promise.allSettled([
        micCapturePromise,
        systemCapturePromise.then((capture) => {
          if (isCurrentStart()) setupSystemCaptureResult = capture;
          else stopMediaStream(capture.stream);
        }),
      ] as const);
      const startResult = await mainStartPromise;
      if (automaticStartSuppressed || recordingDisabled) {
        if (startResult?.success && fallbackStartAttempted && mainStopCalled) {
          await window.electronAPI
            ?.meetingTranscriptionStop?.(
              sessionId,
              startOperation.isCurrent() ? "error" : (startCancelReason ?? "user")
            )
            .catch(() => undefined);
        }
        await endSuppressedStart();
        return;
      }
      if (!isCurrentStart()) {
        if (startResult?.success && fallbackStartAttempted && mainStopCalled) {
          await window.electronAPI
            ?.meetingTranscriptionStop?.(sessionId, startCancelReason ?? "user")
            .catch(() => undefined);
        }
        await teardownStart();
        return;
      }
      if (!startResult?.success) {
        if (
          meetingTranscriptionOptions.provider === "local" &&
          "localModel" in meetingTranscriptionOptions &&
          (startResult?.code === "MEETING_LOCAL_MODEL_MISSING" ||
            startResult?.code === "MEETING_LOCAL_MODEL_CHECK_FAILED")
        ) {
          const issue = {
            modelId: meetingTranscriptionOptions.localModel,
            inventoryError: startResult.code === "MEETING_LOCAL_MODEL_CHECK_FAILED",
          };
          // Permission may arrive while native stop is pending. Discard that stream immediately.
          releaseSession();
          await endSuppressedStart();
          if (startOperation.isCurrent()) failedLocalStart = issue;
          return;
        }
        recordingDisabled =
          startResult?.code === "POLICY_EXTERNAL_ATTENDEES" ||
          startResult?.code === "POLICY_ATTENDEES_UNVERIFIABLE" ||
          startResult?.code === PARTICIPANT_NOTICE_REQUIRED;
        logger.error(
          "Meeting transcription IPC start failed",
          { error: startResult?.error, code: startResult?.code },
          "meeting"
        );
        const connectionFailed = startResult?.code === "MEETING_CONNECTION_RETRIES_EXHAUSTED";
        const failure = {
          isRecording: false,
          isTranscribing: false,
          recordingStartedAt: null,
          connectionStartStatus: connectionFailed ? ("failed" as const) : null,
          micMuted: false,
        };
        // The open note says so in place, with Retry; a toast would say it twice.
        if (connectionFailed && isConnectionStatusShown(args.noteId))
          useMeetingRecordingStore.setState(failure);
        else reportMeetingError(describeMeetingSetupError(startResult), failure);
        releaseSession();
        stopMediaStream(setupSystemCaptureResult.stream);
        isRecordingFlag = false;
        isStartingFlag = false;
        await cleanup();
        return;
      }

      const [micOutcome, systemCaptureOutcome] = await captureOutcomes;
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      if (micOutcome.status === "rejected") throw micOutcome.reason;
      if (systemCaptureOutcome.status === "rejected") throw systemCaptureOutcome.reason;
      const micResult = micOutcome.value;
      let systemCaptureResult = setupSystemCaptureResult;
      const streamsMs = performance.now() - startTime;
      adoptSpeakerIndexBase(startResult.speakerIndexBase);
      const systemAudioMode = startResult.systemAudioMode || initialSystemAudioAccess.mode;
      const systemAudioStrategy = startResult.systemAudioStrategy || initialSystemAudioStrategy;
      systemCaptureResult = await ensureRendererSystemAudioCapture({
        initialDisplayCaptureStrategy,
        systemAudioStrategy,
        systemCaptureResult,
      });
      setupSystemCaptureResult = systemCaptureResult;
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      const systemAudioHandledInMain =
        systemAudioMode !== "unsupported" && !isRendererSystemAudioStrategy(systemAudioStrategy);
      if (systemAudioHandledInMain && systemCaptureResult.stream) {
        stopMediaStream(systemCaptureResult.stream);
        systemCaptureResult = { stream: null, error: null };
        setupSystemCaptureResult = systemCaptureResult;
      }
      const systemCaptureError = systemAudioHandledInMain ? null : systemCaptureResult.error;

      if (!micResult && (systemAudioHandledInMain || systemCaptureResult.stream)) {
        reportMeetingError("Microphone capture failed. Continuing with system audio only.");
      }

      if (!micResult && !systemCaptureResult.stream && !systemAudioHandledInMain) {
        logger.error("Meeting transcription has no available audio source", {}, "meeting");
        reportMeetingError(
          systemAudioMode === "unsupported"
            ? "No microphone is available and system audio capture is unsupported on this device."
            : systemCaptureError?.message ||
                "No microphone is available and system audio capture could not be started.",
          {
            isRecording: false,
            isTranscribing: false,
            recordingStartedAt: null,
            connectionStartStatus: null,
          }
        );
        await teardownStart();
        return;
      }

      releaseStopDrainListeners();

      const segmentCleanup = window.electronAPI?.onMeetingTranscriptionSegment?.(
        (data: MeetingSegmentEvent) => {
          if (!acceptsSessionEvents(sessionId)) return;
          const current = useMeetingRecordingStore.getState();
          const reduction = reduceMeetingSegmentEvent(
            {
              segments: current.segments,
              micPartial: current.micPartial,
              systemPartial: current.systemPartial,
            },
            data,
            {
              mintSegmentId: () => `seg-${++segmentCounter}`,
              // Must not call setState: `current.segments` was snapshotted before this runs and the
              // reduction inserts into that snapshot. Reads of segmentsRefValue (assignProvisionalSpeaker)
              // still see the previous segments, exactly as before the reducer extraction.
              decorateFinal: (rawSegment, event) => {
                let decorated = args.recorderName
                  ? { ...rawSegment, recorderName: args.recorderName }
                  : rawSegment;
                if (
                  decorated.source === "system" &&
                  decorated.timestamp != null &&
                  event.endTimestamp != null
                ) {
                  decorated = labelSegmentByRange(
                    decorated,
                    decorated.timestamp,
                    event.endTimestamp
                  );
                } else if (decorated.source === "system" && decorated.timestamp != null) {
                  const heard = pickIdentificationForPoint(
                    speakerIdentifications,
                    decorated.timestamp
                  );
                  if (heard) decorated = applySpeakerIdentification(decorated, heard);
                }
                const provisional = assignProvisionalSpeaker(decorated);
                if (
                  current.sessionExpectedCount <= 2 &&
                  !current.sessionSharedMic &&
                  provisional.speakerIsPlaceholder &&
                  provisional.speaker === `speaker_${sessionSpeakerIndexBase}` &&
                  !provisional.speakerName &&
                  startResult.oneOnOneAttendee
                ) {
                  provisional.speakerName = startResult.oneOnOneAttendee.displayName;
                }
                reserveSpeakerIndex(provisional.speaker);
                return applyUserSpeakerName(provisional);
              },
            }
          );

          if (reduction.kind === "retract") {
            segmentsRefValue = reduction.state.segments;
            useMeetingRecordingStore.setState({
              segments: reduction.state.segments,
              transcript: buildTranscriptText(reduction.state.segments),
            });
            return;
          }

          if (reduction.kind === "partial") {
            if (reduction.source === "mic") {
              useMeetingRecordingStore.setState({ micPartial: reduction.state.micPartial });
            } else {
              useMeetingRecordingStore.setState({ systemPartial: reduction.state.systemPartial });
              if (!systemPartialSpeakerIdValue) {
                // Reuse the recent system speaker before minting — the partial id is
                // cleared after every final, so always minting spawned one per utterance.
                const carried = getRecentSystemSpeaker(Date.now());
                setSystemPartialSpeakerIdentity(
                  carried?.speakerId ?? mintPlaceholderSpeakerId(),
                  carried?.speakerName ?? null
                );
              }
            }
            return;
          }

          const seg = reduction.inserted;
          segmentsRefValue = reduction.state.segments;
          if (reduction.replaced) {
            if (data.endTimestamp != null && seg.source === "system") {
              segmentRangeEnds.set(seg.id, data.endTimestamp);
            }
            useMeetingRecordingStore.setState({
              segments: reduction.state.segments,
              transcript: buildTranscriptText(reduction.state.segments),
            });
            return;
          }
          // Only the cleared partial goes in the payload (spreading both partial fields would add a
          // key the pre-reducer code never wrote), so derive it from the inserted segment's source.
          const partialPatch = seg.source === "mic" ? { micPartial: "" } : { systemPartial: "" };
          useMeetingRecordingStore.setState({
            segments: reduction.state.segments,
            transcript: buildTranscriptText(reduction.state.segments),
            ...partialPatch,
          });
          if (seg.source === "system" && seg.speaker) {
            rememberSystemSpeaker(
              seg.speaker,
              seg.speakerName ?? null,
              !!seg.speakerIsPlaceholder,
              seg.timestamp ?? Date.now()
            );
          }
          if (seg.source === "system") {
            setSystemPartialSpeakerIdentity(null, null);
          }
        }
      );
      if (segmentCleanup) stopDrainCleanups.push(segmentCleanup);

      const speakerCleanup = window.electronAPI?.onMeetingSpeakerIdentified?.((data) => {
        if (!acceptsSessionEvents(sessionId)) return;
        reserveSpeakerIndex(data.speakerId);
        if (!data.retroactive) {
          const latestSystem = [...useMeetingRecordingStore.getState().segments]
            .reverse()
            .find((s) => s.source === "system");
          const latestLockedEnd =
            latestSystem && explicitlyLockedSegmentIds.has(latestSystem.id)
              ? (segmentRangeEnds.get(latestSystem.id) ??
                latestSystem.endTimestamp ??
                latestSystem.timestamp ??
                0)
              : null;
          const identOnset = data.speechStartTime ?? data.startTime;
          const supersededByExplicitLock =
            latestLockedEnd !== null &&
            latestSystem?.speaker !== data.speakerId &&
            identOnset < latestLockedEnd;
          if (!supersededByExplicitLock) {
            setSystemPartialSpeakerIdentity(data.speakerId, data.displayName ?? null);
            rememberSystemSpeaker(data.speakerId, data.displayName ?? null, false, data.endTime);
          }
        }
        speakerIdentifications = [
          ...pruneIdentifications(speakerIdentifications, data.endTime, data.retainFromTime),
          data,
        ];
        const currentSegments = useMeetingRecordingStore.getState().segments;
        let segmentsChanged = false;
        const next = currentSegments.map((segment) => {
          const wasUnsettled = unsettledPointRows.has(segment.id);
          const identified = applySpeakerIdentification(segment, data);
          // A row its speaker has now been heard in can take the lock a name gives.
          const settled = wasUnsettled && !unsettledPointRows.has(segment.id);
          if (identified === segment && !settled) return segment;
          const updated = applyUserSpeakerName(identified);
          if (updated !== segment) segmentsChanged = true;
          return updated;
        });
        const markLiveActive = !data.retroactive && activeRecordingSessionId === sessionId;
        if (segmentsChanged) {
          segmentsRefValue = next;
          useMeetingRecordingStore.setState({
            segments: next,
            ...(markLiveActive && { liveSpeakerDetectionActive: true }),
          });
        } else if (
          markLiveActive &&
          !useMeetingRecordingStore.getState().liveSpeakerDetectionActive
        ) {
          useMeetingRecordingStore.setState({ liveSpeakerDetectionActive: true });
        }
      });
      if (speakerCleanup) stopDrainCleanups.push(speakerCleanup);

      const mergeCleanup = window.electronAPI?.onMeetingSpeakersMerged?.((merges) => {
        if (!acceptsSessionEvents(sessionId)) return;
        let next = useMeetingRecordingStore.getState().segments;
        let segmentsChanged = false;
        for (const { keep, remove, displayName } of merges) {
          next = next.map((seg) => {
            if (seg.speaker !== remove) return seg;
            segmentsChanged = true;
            // Locked segments keep their user-set name but must still move to the
            // kept cluster: the removed id no longer exists in the identifier, so
            // later merges and renames would never reach a segment left on it.
            if (seg.speakerLocked || seg.speakerNameFromUser) {
              return normalizeTranscriptSegment({ ...seg, speaker: keep });
            }
            return normalizeTranscriptSegment({
              ...seg,
              speaker: keep,
              speakerName: displayName ?? seg.speakerName,
            });
          });
        }
        if (segmentsChanged) {
          segmentsRefValue = next;
          useMeetingRecordingStore.setState({ segments: next });
        }

        for (const { keep, remove, displayName } of merges) {
          if (recentSystemSpeaker?.speakerId === remove) {
            recentSystemSpeaker.speakerId = keep;
            if (displayName) recentSystemSpeaker.speakerName = displayName;
          }

          for (const id of speakerIdentifications) {
            if (id.speakerId === remove) id.speakerId = keep;
          }

          const lockedName = speakerLocks.get(remove);
          if (lockedName) {
            speakerLocks.set(keep, lockedName);
            speakerLocks.delete(remove);
          }
        }
      });
      if (mergeCleanup) stopDrainCleanups.push(mergeCleanup);

      // Shared mic turned on mid-call: the calendar invitee's name was only assumed for this
      // voice. Names the user gave stay.
      const nameClearedCleanup = window.electronAPI?.onMeetingSpeakerNameCleared?.(
        ({ speakerId, displayName }) => {
          if (!acceptsSessionEvents(sessionId) || speakerLocks.has(speakerId)) return;
          for (const id of speakerIdentifications) {
            if (id.speakerId === speakerId) id.displayName = null;
          }
          if (recentSystemSpeaker?.speakerId === speakerId) recentSystemSpeaker.speakerName = null;
          if (systemPartialSpeakerIdValue === speakerId) {
            setSystemPartialSpeakerIdentity(speakerId, null);
          }
          const next = useMeetingRecordingStore
            .getState()
            .segments.map((seg) =>
              seg.speaker === speakerId && seg.speakerName === displayName && !seg.speakerLocked
                ? normalizeTranscriptSegment({ ...seg, speakerName: undefined })
                : seg
            );
          segmentsRefValue = next;
          useMeetingRecordingStore.setState({ segments: next });
        }
      );
      if (nameClearedCleanup) stopDrainCleanups.push(nameClearedCleanup);

      const errorCleanup = window.electronAPI?.onMeetingTranscriptionError?.((err) => {
        if (activeRecordingSessionId !== sessionId) return;
        reportMeetingError(err === "POLICY_UNRESOLVABLE" ? POLICY_UNRESOLVED_STOP : err);
        logger.error("Meeting transcription stream error", { error: err }, "meeting");
        if (!MEETING_MAIN_STOPS.has(err)) return;
        mainStoppedSessionId = sessionId;
        if (isRecordingFlag) void stopRecording(sessionId, "error");
      });
      if (errorCleanup) ipcCleanups.push(errorCleanup);

      // One-shot from main (~45s in) when the system tap has streamed only
      // silence; main never emits it for mic-only sessions, but gate on this
      // session's own system-audio state anyway.
      const systemAudioSilentCleanup = window.electronAPI?.onMeetingSystemAudioSilent?.((data) => {
        if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
        if (!sessionSystemAudioActive) return;
        if (useMeetingRecordingStore.getState().systemAudioSilentWarning) return;
        logger.warn(
          "Meeting system audio has produced only silence",
          { systemAudioStrategy: data?.systemAudioStrategy },
          "meeting"
        );
        useMeetingRecordingStore.setState({ systemAudioSilentWarning: true });
      });
      if (systemAudioSilentCleanup) ipcCleanups.push(systemAudioSilentCleanup);

      // Main re-derives the expected count when participants are added mid-meeting,
      // and with no count set it follows the confirmed speakers. A press ends both:
      // main skips an explicit count, but its push is debounced, so an update can
      // still arrive in between.
      const speakerConfigCleanup = window.electronAPI?.onMeetingSessionSpeakerConfigUpdated?.(
        (config) => {
          if (activeRecordingSessionId !== sessionId) return;
          if (useMeetingRecordingStore.getState().userTouchedStepper) return;
          const clamped = Math.max(1, Math.min(MAX_SPEAKER_COUNT, config.expectedCount));
          useMeetingRecordingStore.setState({ sessionExpectedCount: clamped });
        }
      );
      if (speakerConfigCleanup) ipcCleanups.push(speakerConfigCleanup);

      if (startResult.oneOnOneAttendee && !useMeetingRecordingStore.getState().sessionSharedMic) {
        // The calendar starts a provisional identity until a voice is heard.
        const speakerId = `speaker_${sessionSpeakerIndexBase}`;
        const { displayName } = startResult.oneOnOneAttendee;
        reserveSpeakerIndex(speakerId);
        setSystemPartialSpeakerIdentity(speakerId, displayName);
        rememberSystemSpeaker(speakerId, displayName, true, Date.now());
      }

      if (micResult) {
        if (!isCurrentStart()) {
          await teardownStart();
          return;
        }
        micRecovery = new ActiveMicRecoveryController({
          mediaDevices: navigator.mediaDevices,
          acquire: async (reason) => {
            try {
              return await navigator.mediaDevices.getUserMedia(
                await getMeetingMicConstraints(
                  reason === "devicechange" || reason === "devicechange-ended"
                )
              );
            } catch {
              return navigator.mediaDevices.getUserMedia({
                audio: MEETING_MIC_PRIMARY_AUDIO_CONSTRAINTS,
              });
            }
          },
          onStatusChange: (status) => {
            if (activeRecordingSessionId !== sessionId) return;
            useMeetingRecordingStore.setState({
              micCaptureStatus: status,
              ...(status === "active" ? {} : { currentMicLevel: 0 }),
            });
          },
          onRecovered: async (replacement, previous) => {
            if (
              !isRecordingFlag ||
              activeRecordingSessionId !== sessionId ||
              !micContext ||
              !micProcessor
            ) {
              throw new Error("Meeting recording is no longer active");
            }
            applyMicMuted(replacement, useMeetingRecordingStore.getState().micMuted);
            const nextSource = micContext.createMediaStreamSource(replacement);
            nextSource.connect(micProcessor);
            micSource?.disconnect();
            // A new device can carry its voice on another input; dismiss any
            // suggestion for the old device and start detection over.
            if (useMeetingRecordingStore.getState().micInput2Suggested) {
              useMeetingRecordingStore.setState({ micInput2Suggested: false });
            }
            micProcessor.port.postMessage("reset");
            previous?.getTracks().forEach((track) => track.stop());
            micSource = nextSource;
            micStream = replacement;
          },
          logger,
          logScope: "meeting",
        });
        await micRecovery.start(micStream, {
          followDefault: followsSystemDefaultMic(getSettings()),
        });
        if (!isCurrentStart()) {
          await teardownStart();
          return;
        }
      }

      // Builds the renderer-side capture graph for the system channel. Shared
      // by the initial start and by the mid-session takeover registered below.
      const attachRendererSystemAudio = async (stream: MediaStream) => {
        systemStream = stream;
        const ctx = new AudioContext({ sampleRate: 24000 });
        systemContext = ctx;
        await detachFromOutputDevice(ctx);
        const { source, processor } = await createAudioPipeline({
          stream,
          context: ctx,
          onChunk: (chunk) => {
            if (!isCapturingSession(sessionId)) return;
            if (socketReady) {
              window.electronAPI?.meetingTranscriptionSend?.(chunk, "system");
              return;
            }
            pendingSystemBytes = pushStartupChunk(pendingSystemChunks, pendingSystemBytes, chunk);
          },
        });
        systemSource = source;
        systemProcessor = processor;
      };

      if (systemCaptureResult.stream) {
        setupSystemCaptureResult = { stream: null, error: null };
        await attachRendererSystemAudio(systemCaptureResult.stream);
        if (!isCurrentStart()) {
          await teardownStart();
          return;
        }
      } else if (systemCaptureError) {
        if (systemAudioStrategy === "loopback") {
          logger.warn(
            "System audio loopback failed, continuing with mic only",
            { error: systemCaptureError.message },
            "meeting"
          );
          if (micResult) {
            reportMeetingError("System audio capture failed. Continuing with microphone only.");
          }
        }
      }

      // Main sends this when the Windows helper reports it can't capture any
      // output device, which activation success cannot detect.
      // Main keeps the helper until this loopback hears audio the helper misses.
      if (systemAudioHandledInMain) {
        const degradedCleanup = window.electronAPI?.onMeetingSystemAudioDegraded?.(() => {
          if (activeRecordingSessionId !== sessionId || !isRecordingFlag) return;
          if (systemStream) return;
          void (async () => {
            const reportTakeoverFailure = (error: Error | null) => {
              logger.warn(
                "Renderer loopback takeover failed after native system audio went silent",
                { error: error?.message },
                "meeting"
              );
              publishSystemAudioInterruption({
                systemAudioStrategy: "loopback",
                reason: "loopback_takeover_failed",
                recovering: false,
              });
              setSessionSystemAudioActive(false);
              void window.electronAPI
                ?.meetingTranscriptionSetSystemAudioAvailable?.(sessionId, false)
                .catch(() => undefined);
            };
            const takeover = await requestSystemAudioDisplayStream(
              getDisplayCaptureModeForStrategy("loopback")
            );
            if (activeRecordingSessionId !== sessionId || !isRecordingFlag || systemStream) {
              stopMediaStream(takeover.stream);
              return;
            }
            if (!takeover.stream) {
              reportTakeoverFailure(takeover.error);
              return;
            }
            try {
              await attachRendererSystemAudio(takeover.stream);
              logger.info("Renderer loopback started beside native system audio", {}, "meeting");
            } catch (error) {
              // A stop mid-attach also lands here, and its cleanup owns the graph.
              if (activeRecordingSessionId === sessionId && isRecordingFlag) {
                reportTakeoverFailure(error as Error);
                await releaseSystemAudioCapture();
              }
            }
          })();
        });
        if (degradedCleanup) ipcCleanups.push(degradedCleanup);
      }

      if (!isCurrentStart()) {
        logger.info(
          "Meeting transcription aborted during pipeline setup (stop called)",
          {},
          "meeting"
        );
        await teardownStart();
        return;
      }

      const systemAudioAvailable = systemAudioHandledInMain || systemStream !== null;
      setSessionSystemAudioActive(systemAudioAvailable);
      systemAudioAvailabilityResolved = true;
      if (systemAudioAvailable && pendingSystemAudioInterruption) {
        publishSystemAudioInterruption(pendingSystemAudioInterruption);
      }
      pendingSystemAudioInterruption = null;
      try {
        const availabilityResult =
          await window.electronAPI?.meetingTranscriptionSetSystemAudioAvailable?.(
            sessionId,
            systemAudioAvailable
          );
        if (availabilityResult && !availabilityResult.success) {
          logger.warn(
            "Meeting auto-end system-audio confirmation was rejected",
            { sessionId, reason: availabilityResult.reason },
            "meeting"
          );
        }
      } catch (error) {
        // Recording remains usable; auto-end stays disabled for this session.
        logger.warn(
          "Meeting auto-end system-audio confirmation failed",
          { sessionId, error: (error as Error).message },
          "meeting"
        );
      }

      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }

      if (useMeetingRecordingStore.getState().micMuted) {
        void window.electronAPI
          ?.meetingTranscriptionSetMicMuted?.(sessionId, true)
          .catch(() => undefined);
      }

      const postStartState = useMeetingRecordingStore.getState();
      if (postStartState.sessionSharedMic || sentSharedMicInStart) {
        void Promise.resolve(
          sendSpeakerConfigNow({
            enabled: postStartState.sessionDiarizationEnabled,
            expectedCount: postStartState.sessionExpectedCount,
            countIsExplicit: postStartState.userTouchedStepper,
            sharedMic: postStartState.sessionSharedMic,
          })
        ).catch(() => undefined);
      }

      startOperation.markCommitted();
      releaseNoteAfterStart = false;
      useMeetingRecordingStore.setState({ connectionStartStatus: null });
      isStartingFlag = false;
      socketReady = true;

      const bufferedChunks = pendingMicChunks.length;
      const bufferedSystemChunks = pendingSystemChunks.length;
      for (const { chunk, capturedAt } of pendingMicChunks) {
        window.electronAPI?.meetingTranscriptionSend?.(chunk, "mic", capturedAt);
      }
      for (const { chunk, capturedAt } of pendingSystemChunks) {
        window.electronAPI?.meetingTranscriptionSend?.(chunk, "system", capturedAt);
      }
      pendingMicChunks.length = 0;
      pendingSystemChunks.length = 0;
      pendingMicBytes = 0;
      pendingSystemBytes = 0;

      const totalMs = performance.now() - startTime;
      logger.info(
        "Meeting transcription started successfully",
        {
          systemAudioMode,
          systemAudioStrategy,
          bufferedChunks,
          bufferedSystemChunks,
          streamsMs: Math.round(streamsMs),
          totalMs: Math.round(totalMs),
          wasPrepared: isPrepared,
        },
        "meeting"
      );
    } catch (err) {
      if (!isCurrentStart()) {
        await teardownStart();
        return;
      }
      releaseSession();
      logger.error(
        "Meeting transcription setup failed",
        { error: (err as Error).message },
        "meeting"
      );
      reportMeetingError(describeMeetingSetupError(err), {
        isRecording: false,
        isTranscribing: false,
        recordingStartedAt: null,
        connectionStartStatus: null,
      });
      isRecordingFlag = false;
      isStartingFlag = false;
      await teardownStart();
    }
  });
  const result = setup
    .finally(async () => {
      const releaseNoteSessionId = pending.args.noteSessionId ?? args.noteSessionId;
      if (releaseNoteAfterStart && releaseNoteSessionId) {
        await window.electronAPI
          .meetingNoteOpenedWithoutRecording?.(releaseNoteSessionId)
          .catch((error: unknown) =>
            logger.warn(
              "Failed to release meeting reminder after startup",
              { error: String(error) },
              "meeting"
            )
          );
      }
    })
    .then((existingRecordingResult): StartRecordingResult | Promise<StartRecordingResult> => {
      if (failedLocalStart) {
        // A new start can queue for another note while the failed capture releases its devices.
        if (awaitingMeetingAdmission || isStartingFlag || isRecordingFlag) return "cancelled";
        return startRecordingAttempt(args, failedLocalStart);
      }
      if (recordingDisabled) return false;
      if (automaticStartCancelled) return "cancelled";
      return existingRecordingResult ?? !automaticStartSuppressed;
    })
    .finally(() => {
      if (awaitingMeetingAdmission?.sessionId === sessionId) awaitingMeetingAdmission = null;
    });
  if (
    window.electronAPI?.checkMeetingRecordingStart ||
    getSettings().meetingTranscriptionMode === "local"
  ) {
    awaitingMeetingAdmission = { sessionId, pending, result };
  }
  return result;
}

function rememberRecordingNoteSpace(note: NoteItem | null | undefined): void {
  if (note && !note.deleted_at && note.id === useMeetingRecordingStore.getState().recordingNoteId) {
    recordingNoteSpaceId = note.space_id;
  }
}

function captureRecordingOwner(noteId: number | null): Promise<void> {
  if (noteId == null) return Promise.resolve();
  const promise = (async () => {
    try {
      const api = window.electronAPI;
      const [guard, note] = await Promise.all([api?.getNoteWriteGuard?.(), api?.getNote?.(noteId)]);
      if (
        recordingOwnerPromise !== promise ||
        useMeetingRecordingStore.getState().recordingNoteId !== noteId
      ) {
        return;
      }
      if (guard) recordingOwnerAccountId = guard.accountId;
      rememberRecordingNoteSpace(note);
    } catch {
      // With no owner, a vanished note's transcript stays on screen and is only logged.
    }
  })();
  recordingOwnerPromise = promise;
  return promise;
}

async function resolveRecordingOwnerAccountId(): Promise<string | null | undefined> {
  if (recordingOwnerAccountId === undefined && recordingOwnerPromise) {
    await recordingOwnerPromise.catch(() => {});
  }
  return recordingOwnerAccountId;
}

export function forgetFinalTranscripts(noteId: number): void {
  for (const entry of unsavedFinalTranscripts) {
    if (entry.noteId === noteId) unsavedFinalTranscripts.delete(entry);
  }
}

export function resetMeetingPersistenceForAccountChange(): void {
  liveCheckpoint = null;
  unsavedFinalTranscripts.clear();
  recordingNoteCopies.clear();
  recordingOwnerAccountId = undefined;
  recordingOwnerPromise = null;
}

registerUnsavedWritesReset(resetMeetingPersistenceForAccountChange);
registerLocalNoteDeleted(forgetFinalTranscripts);

/**
 * The user is deleting this note here: if it's the one recording, its transcript goes with it
 * rather than on in a copy. Answers how to take that back, should the delete fail.
 */
export function markRecordingNoteDeletedByUser(noteId: number): () => void {
  if (
    (!isRecordingFlag && !isStoppingFlag) ||
    noteId !== useMeetingRecordingStore.getState().recordingNoteId
  ) {
    return () => {};
  }
  const sequence = recordingSequence;
  recordingNoteDeletedByUser = true;
  return () => {
    if (recordingSequence === sequence) recordingNoteDeletedByUser = false;
  };
}

// The recording's note was deleted, on its own or with its folder. Saves to it stop at
// once; unless the user deleted it here, the recording goes on in a copy.
function noteLeftRecording(noteId: number): void {
  setNoteDiarizing(noteId, false);
  if (awaitingMeetingAdmission?.pending.args.noteId === noteId) {
    void meetingRecordingStartCoordinator.cancelActiveStart(awaitingMeetingAdmission.sessionId);
  }
  if (
    (!isRecordingFlag && !isStoppingFlag) ||
    noteId !== useMeetingRecordingStore.getState().recordingNoteId
  ) {
    return;
  }
  recordingNoteDeleted = true;
  if (!recordingNoteDeletedByUser) void startRecordingRescue(noteId);
}

/**
 * The note a live recording's vanished note goes on in (see copyRecordingNote), for the editor's
 * own unsaved edits to that note. Null when the note isn't one this recording writes to.
 */
export function rescueRecordingNote(lostNoteId: number): Promise<number | null> {
  const known = recordingNoteCopies.has(lostNoteId) || recordingRescue?.lostNoteId === lostNoteId;
  return known || isRecordingFlag || isStoppingFlag
    ? startRecordingRescue(lostNoteId)
    : Promise.resolve(null);
}

// One copy per vanished note, whoever asks first.
function startRecordingRescue(lostNoteId: number): Promise<number | null> {
  const copied = recordingNoteCopies.get(lostNoteId);
  if (copied != null) return Promise.resolve(copied);
  if (recordingRescue?.lostNoteId === lostNoteId) return recordingRescue.promise;
  if (
    recordingNoteDeletedByUser ||
    useMeetingRecordingStore.getState().recordingNoteId !== lostNoteId
  ) {
    return Promise.resolve(null);
  }
  const promise = copyRecordingNote(lostNoteId).catch((error: unknown) => {
    logger.error(
      "Could not save a vanished recording note's transcript",
      { error: (error as Error).message, noteId: lostNoteId },
      "meeting"
    );
    return null;
  });
  const rescue = { lostNoteId, promise };
  recordingRescue = rescue;
  void promise.then(() => {
    if (recordingRescue === rescue) recordingRescue = null;
  });
  return promise;
}

// A new note in Private: the lost note's own when it was in one, otherwise main's pick.
async function saveTranscriptCopy(
  transcript: string | null,
  lostSpaceId: number | null,
  guard: NoteWriteGuard
): Promise<NoteItem | null> {
  const api = window.electronAPI;
  const spaces = lostSpaceId != null ? ((await api?.getSpaces?.()) ?? []) : [];
  const ownPrivate = spaces.find((space) => space.id === lostSpaceId && space.kind === "private");
  const save = async (spaceId: number | null) =>
    (await api
      ?.saveNote?.("", "", "meeting", null, null, null, spaceId, transcript, guard)
      .catch(() => null)) ?? null;
  let saved = ownPrivate ? await save(ownPrivate.id) : null;
  if (!saved?.success) saved = await save(null);
  return (saved?.success && saved.note) || null;
}

// The recording's note vanished (deleted on another device, or with its folder): what this
// session recorded is saved as a new note in Private, and the recording goes on in it. Like
// main keeping unsent work, only that leaves the note: not its earlier transcript, notes,
// title or summary. Made only for the account the recording started under, and refused by
// main if the account changes on the way. Answers the note the transcript now goes to.
async function copyRecordingNote(lostNoteId: number): Promise<number | null> {
  const api = window.electronAPI;
  const transcriptChanged = recordingTranscriptChanged;
  const row = transcriptChanged ? null : await api?.getNote?.(lostNoteId);
  // Moved or unfiled rather than removed: the recording keeps its note.
  if (row && !row.deleted_at) {
    if (useMeetingRecordingStore.getState().recordingNoteId === lostNoteId) {
      recordingNoteDeleted = false;
    }
    return lostNoteId;
  }
  if (recordingNoteDeletedByUser) return null;
  const [guard, ownerAccountId] = await Promise.all([
    api?.getNoteWriteGuard?.(),
    resolveRecordingOwnerAccountId(),
  ]);
  if (!guard || ownerAccountId === undefined || guard.accountId !== ownerAccountId) {
    logger.warn("A recording's note vanished; no copy was made", { noteId: lostNoteId }, "meeting");
    return null;
  }
  const { segments, recordingNoteTitle } = useMeetingRecordingStore.getState();
  const recorded = segments.slice(sessionSeedLength);
  const transcript = recorded.length > 0 ? serializeTranscriptSegments(recorded) : null;
  const copy = await saveTranscriptCopy(transcript, recordingNoteSpaceId, guard);
  if (!copy) return null;

  recordingNoteCopies.set(lostNoteId, copy.id);
  const state = useMeetingRecordingStore.getState();
  if (state.recordingNoteId === lostNoteId) {
    // The copy holds none of the note's earlier transcript, so neither does the recording.
    const ownSegments =
      sessionSeedLength > 0 ? state.segments.slice(sessionSeedLength) : state.segments;
    sessionSeedLength = 0;
    segmentsRefValue = ownSegments;
    recordingNoteDeleted = false;
    recordingTranscriptChanged = false;
    liveCheckpoint = null;
    recordingNoteSpaceId = copy.space_id;
    useMeetingRecordingStore.setState({
      recordingNoteId: copy.id,
      recordingNoteTitle: copy.title,
      recordingFolderId: copy.folder_id,
      segments: ownSegments,
      transcript: buildTranscriptText(ownSegments),
    });
    // Said while the copy was made: saved now rather than at the next 30-second save.
    if (ownSegments.length !== recorded.length) void persistLiveTranscript();
  }
  useMeetingRecordingStore.setState({
    recordingCopy: {
      noteId: copy.id,
      spaceId: copy.space_id,
      folderId: copy.folder_id,
      lostTitle: recordingNoteTitle ?? "",
      ...(transcriptChanged && { transcriptChanged }),
    },
  });
  return copy.id;
}

// A stop whose note vanished saves to the copy the recording went on in, made now if need
// be. A note found there after all takes the transcript it was to get (none after a refusal).
// False when that leaves nothing written.
async function persistToRecordingCopy(
  lostNoteId: number,
  transcript: string | null
): Promise<boolean> {
  const target = await startRecordingRescue(lostNoteId);
  if (target == null) {
    if (recordingNoteDeletedByUser) return true;
    throw new Error("The recording's note is gone and no copy could be made");
  }
  if (target === lostNoteId) {
    if (transcript == null) return false;
    await writeTranscript(target, transcript);
    return true;
  }
  // The copy holds this session's segments only, as the store's now do.
  const { segments } = useMeetingRecordingStore.getState();
  if (segments.length > 0) {
    await writeTranscript(target, serializeTranscriptSegments(segments));
  } else if (transcript === "") {
    await writeTranscript(target, "");
  }
  return true;
}

async function writeTranscript(noteId: number, transcript: string): Promise<void> {
  const result = await window.electronAPI?.updateNote?.(noteId, { transcript });
  if (result && !result.success) throw new Error(result.error || "Failed to save transcript");
}

// A stop whose note the user deleted here: the final transcript stays on the tombstone, so a
// delete the server denies brings the note back with it, and a confirmed one takes both. Only
// for the account the recording started under. A note revived meanwhile takes it as any save.
async function keepTranscriptOfDeletedNote(noteId: number, transcript: string): Promise<void> {
  const api = window.electronAPI;
  const [guard, ownerAccountId] = await Promise.all([
    api?.getNoteWriteGuard?.(),
    resolveRecordingOwnerAccountId(),
  ]);
  if (!guard || ownerAccountId === undefined || guard.accountId !== ownerAccountId) {
    logger.warn("A deleted recording note's transcript wasn't kept", { noteId }, "meeting");
    return;
  }
  const kept = await api?.keepDeletedNoteTranscript?.(noteId, transcript, guard);
  if (kept?.code === "note_live") await api?.updateNote?.(noteId, { transcript });
}

/**
 * The note being recorded, when it sits in one of these folders, so deleting them would take
 * it. Null at once when nothing is recording.
 */
export function recordingNoteInFolders(
  folderIds: ReadonlySet<number>
): Promise<NoteItem | null> | null {
  const { isRecording, isStopping, recordingNoteId } = useMeetingRecordingStore.getState();
  if ((!isRecording && !isStopping) || recordingNoteId == null) return null;
  return (async () => {
    try {
      const note = await window.electronAPI?.getNote?.(recordingNoteId);
      return note && !note.deleted_at && note.folder_id != null && folderIds.has(note.folder_id)
        ? note
        : null;
    } catch {
      return null;
    }
  })();
}

// The periodic save can reuse an acknowledged immutable prefix. A speaker
// correction or other change to an earlier row replaces that prefix. Quit
// and unload always post a self-contained snapshot before the first await.
export async function persistLiveTranscript({ periodic = false } = {}): Promise<boolean> {
  const { recordingNoteId, segments } = useMeetingRecordingStore.getState();
  if (!isRecordingFlag || recordingNoteId == null) return true;
  if (segments.length === 0) return true;
  // Gone: the copy the recording goes on in takes the transcript once made.
  if (recordingNoteDeleted || recordingTranscriptChanged) {
    if (segments.length <= sessionSeedLength) return true;
    return rescuedLiveTranscript(recordingNoteId);
  }
  try {
    const checkpoint = window.electronAPI?.checkpointTranscript;
    const accountId = recordingOwnerAccountId;
    let result;
    if (periodic && checkpoint && accountId !== undefined) {
      const session = activeRecordingSessionId;
      const previous = liveCheckpoint;
      const append =
        previous?.noteId === recordingNoteId &&
        previous.segments.every((row, i) => row === segments[i]);
      if (append && previous.segments.length === segments.length) return true;
      result = await checkpoint(recordingNoteId, {
        accountId,
        base: previous?.noteId === recordingNoteId ? previous.revision : undefined,
        append,
        segments: serializeTranscriptSegments(
          append ? segments.slice(previous.segments.length) : segments
        ),
      });
      if (
        !isRecordingFlag ||
        session !== activeRecordingSessionId ||
        useMeetingRecordingStore.getState().recordingNoteId !== recordingNoteId ||
        recordingOwnerAccountId !== accountId
      )
        return false;
      if (result.code === "STALE_CHECKPOINT") {
        recordingTranscriptChanged = true;
        return rescuedLiveTranscript(recordingNoteId);
      }
      if (!result.success && result.code !== "NOTE_GONE") {
        logger.error(
          "Meeting checkpoint refused",
          { code: result.code, noteId: recordingNoteId },
          "meeting"
        );
        return false;
      }
      if (result.success && result.revision) {
        liveCheckpoint = { noteId: recordingNoteId, revision: result.revision, segments };
      }
    } else {
      liveCheckpoint = null;
      result = await window.electronAPI?.updateNote?.(recordingNoteId, {
        transcript: serializeTranscriptSegments(segments),
      });
    }
    if (result && !result.success) {
      logger.error(
        "Failed to persist live meeting transcript",
        { error: result.error, noteId: recordingNoteId },
        "meeting"
      );
      // Refused because the note is gone (main's note_deleted, or no row at all).
      noteLeftRecording(recordingNoteId);
      return rescuedLiveTranscript(recordingNoteId);
    }
    return true;
  } catch (err) {
    logger.error(
      "Failed to persist live meeting transcript",
      { error: (err as Error).message, noteId: recordingNoteId },
      "meeting"
    );
    return false;
  }
}

// A note found there after all still lacks what it just refused.
async function rescuedLiveTranscript(noteId: number): Promise<boolean> {
  if (recordingNoteDeletedByUser) return true;
  const target = await startRecordingRescue(noteId);
  return target != null && target !== noteId;
}

function dropFinalTranscriptsHeldBy(noteId: number, transcript: string): void {
  for (const entry of unsavedFinalTranscripts) {
    if (entry.noteId === noteId && holdsTranscript(transcript, entry.recorded)) {
      unsavedFinalTranscripts.delete(entry);
    }
  }
}

// Speaker labelling saved the recording whole, with its own times and without the echoes it
// removed. An entry it doesn't hold all the same is left for the quit.
function dropFinalTranscriptLabelled(
  sessionId: string | undefined,
  saved: readonly { text: string }[]
): void {
  for (const entry of unsavedFinalTranscripts) {
    if (
      sessionId &&
      entry.diarizationSessionId === sessionId &&
      labelledTranscriptHolds(saved, entry.recorded)
    ) {
      unsavedFinalTranscripts.delete(entry);
    }
  }
}

function retryFinalTranscript(entry: UnsavedFinalTranscript): Promise<boolean> {
  entry.retrying ??= sendFinalTranscript(entry).finally(() => {
    entry.retrying = undefined;
  });
  return entry.retrying;
}

// Goes to its note only while that still has what it had when the save failed and isn't being
// recorded again. A note that is gone or has changed since keeps its own, and this goes to a copy.
async function sendFinalTranscript(entry: UnsavedFinalTranscript): Promise<boolean> {
  const { noteId } = entry;
  try {
    const note = await window.electronAPI?.getNote?.(noteId);
    // Its note was deleted here, or a newer save holds it.
    if (!unsavedFinalTranscripts.has(entry)) return true;
    const live = note && !note.deleted_at;
    const recordingAgain =
      (isRecordingFlag || isStoppingFlag) &&
      useMeetingRecordingStore.getState().recordingNoteId === noteId;
    if (live && !recordingAgain && note.transcript === entry.stored) {
      await writeTranscript(noteId, entry.transcript);
    } else if (
      transcriptRowsOf(entry.recorded).length > 0 &&
      (!live || !holdsTranscript(note.transcript, entry.recorded))
    ) {
      const guard = await window.electronAPI?.getNoteWriteGuard?.();
      if (
        !guard ||
        entry.ownerAccountId === undefined ||
        guard.accountId !== entry.ownerAccountId
      ) {
        // Account left or owner never resolved: drop rather than trapping another account's quit.
        unsavedFinalTranscripts.delete(entry);
        return true;
      }
      if (!(await saveTranscriptCopy(entry.recorded, entry.spaceId, guard))) {
        throw new Error("No copy could be made");
      }
    }
    unsavedFinalTranscripts.delete(entry);
    return true;
  } catch (err) {
    logger.error(
      "Failed to persist final meeting transcript",
      { error: (err as Error).message, noteId },
      "meeting"
    );
    return false;
  }
}

/** Saves every transcript this page holds, a stop under way included. False when one isn't stored. */
export async function saveTranscriptsBeforeQuit(): Promise<boolean> {
  let live = false;
  for (let attempt = 0; attempt < 3 && !live; attempt++) {
    await meetingRecordingStopBarrier.waitForPendingStop().catch(() => {});
    const { recordingNoteId, segments } = useMeetingRecordingStore.getState();
    // Saved once more after a copy was just made, speech arrived mid-IPC, or a stop began.
    const persisted = await persistLiveTranscript();
    const after = useMeetingRecordingStore.getState();
    live =
      persisted &&
      !isStoppingFlag &&
      after.recordingNoteId === recordingNoteId &&
      after.segments === segments;
  }
  let final = true;
  for (const entry of [...unsavedFinalTranscripts]) {
    final = ((await retryFinalTranscript(entry)) || (await retryFinalTranscript(entry))) && final;
  }
  return live && final;
}

export interface StopRecordingResult {
  diarizationSessionId: string | null;
  // True only when this call ended a live recording — false for a no-op stop
  // (nothing recording, or a scoped stop for a session that is not active).
  stopped: boolean;
  // True when this call cancelled a start that was still in progress.
  cancelledStart?: boolean;
}

export async function stopRecording(
  expectedSessionId?: string,
  reason: MeetingStopReason = "user"
): Promise<StopRecordingResult> {
  const canceledStart = meetingRecordingStartCoordinator.cancelActiveStart(expectedSessionId);
  if (canceledStart) {
    if (expectedSessionId == null || awaitingMeetingAdmission?.sessionId === expectedSessionId) {
      awaitingMeetingAdmission = null;
    }
    startCancelReason ??= reason;
    isRecordingFlag = false;
    isStartingFlag = false;
    useMeetingRecordingStore.setState({
      isRecording: false,
      isTranscribing: false,
      connectionStartStatus: null,
    });
    await canceledStart;
    if (expectedSessionId == null) {
      await meetingRecordingStopBarrier.waitForPendingStop();
    }
    if (!isStoppingFlag) {
      useMeetingRecordingStore.setState((state) => ({
        micPartial: "",
        systemPartial: "",
        systemPartialSpeakerId: null,
        systemPartialSpeakerName: null,
        systemAudioSilentWarning: false,
        localTranscriptionLaggingWarning: false,
        localTranscriptionLaggingWarningDelivered: false,
        systemAudioInterrupted: null,
        currentMicLevel: 0,
        micMuted: false,
        micInput2Suggested: false,
        recordingStartedAt: null,
        ...(state.error === "recordingInAnotherNote" ? { error: null } : {}),
      }));
    }
    return { diarizationSessionId: null, stopped: false, cancelledStart: true };
  }

  await meetingRecordingStopBarrier.waitForPendingStop();
  if (!canStopMeetingRecordingSession(activeRecordingSessionId, expectedSessionId)) {
    return { diarizationSessionId: null, stopped: false };
  }
  if (!isRecordingFlag) {
    return { diarizationSessionId: null, stopped: false };
  }

  return meetingRecordingStopBarrier.runStop(async () => {
    if (!canStopMeetingRecordingSession(activeRecordingSessionId, expectedSessionId)) {
      return { diarizationSessionId: null, stopped: false };
    }
    if (!isRecordingFlag) {
      return { diarizationSessionId: null, stopped: false };
    }

    const sessionId = activeRecordingSessionId;
    lastStoppingSequence = recordingSequence;
    activeRecordingSessionId = null;
    liveCheckpoint = null;
    isRecordingFlag = false;
    isStartingFlag = false;
    isStoppingFlag = true;
    useMeetingRecordingStore.setState({
      isRecording: false,
      isTranscribing: false,
      isStopping: true,
    });

    try {
      // Persist here, not in a notes-view effect: an auto-end stop can fire while
      // that view is unmounted, and any view-scoped saver dies with it. (Delayed
      // diarization results are persisted by the module-level listener below.)
      const { recordingNoteId, segments: finalSegments } = useMeetingRecordingStore.getState();
      let stopTranscript = "";
      let stopWriteFailed = false;
      // The segments once main has answered, including the lines it sent during the stop.
      let settledSegments = finalSegments;
      const persistTranscript = async (transcript: string) => {
        if (recordingNoteId == null) return;
        try {
          if (
            (recordingNoteDeleted ||
              recordingTranscriptChanged ||
              recordingNoteCopies.has(recordingNoteId)) &&
            !recordingNoteDeletedByUser
          ) {
            await persistToRecordingCopy(recordingNoteId, transcript);
            stopWriteFailed = false;
            return;
          }
          const result = await window.electronAPI?.updateNote?.(recordingNoteId, { transcript });
          if (result && !result.success) {
            if (recordingNoteDeletedByUser) {
              await keepTranscriptOfDeletedNote(recordingNoteId, transcript);
            } else {
              await persistToRecordingCopy(recordingNoteId, null);
              if (useMeetingRecordingStore.getState().recordingNoteId === recordingNoteId) {
                throw new Error(result.error || "Failed to save transcript");
              }
            }
          }
          stopWriteFailed = false;
        } catch (err) {
          stopWriteFailed = true;
          logger.error(
            "Failed to persist final meeting transcript",
            { error: (err as Error).message, noteId: recordingNoteId },
            "meeting"
          );
        }
      };

      const diarizationSessionId = await persistFinalTranscriptAroundStop({
        segments: finalSegments,
        settledSegments: () => settledSegments,
        seedLength: () => sessionSeedLength,
        serializeSegments: serializeTranscriptSegments,
        persist: persistTranscript,
        fallbackTranscript: () =>
          stopTranscript &&
          (settledSegments.length === 0
            ? stopTranscript
            : serializeTranscriptSegments(useMeetingRecordingStore.getState().segments)),
        stop: async () => {
          const seed = {
            noteId: useMeetingRecordingStore.getState().recordingNoteId,
            sequence: recordingSequence,
            seedLength: sessionSeedLength,
            savedRowCount: useMeetingRecordingStore.getState().segments.length - sessionSeedLength,
            fallbackTranscript: "",
            recorderName: sessionRecorderName,
          };
          let stoppedDiarizationSessionId: string | null = null;
          stoppingSessionId = sessionId;
          try {
            await flushPendingSpeakerConfig();
            await cleanup();

            const result = await window.electronAPI?.meetingTranscriptionStop?.(
              sessionId ?? undefined,
              reason
            );
            settledSegments = useMeetingRecordingStore.getState().segments;
            seed.savedRowCount = settledSegments.length - sessionSeedLength;
            if (result?.partialTranscript) reportMeetingError("partialTranscript");
            if (result?.diarizationSessionId) {
              stoppedDiarizationSessionId = result.diarizationSessionId;
              seedByDiarizationSession.set(stoppedDiarizationSessionId, seed);
              if (seed.noteId != null) {
                setNoteDiarizing(seed.noteId, true);
              }
              useMeetingRecordingStore.setState({
                diarizationSessionId: stoppedDiarizationSessionId,
              });
            }
            if (result?.success && result.transcript) {
              if (settledSegments.length > sessionSeedLength) {
                useMeetingRecordingStore.setState({
                  transcript:
                    sessionSeedLength > 0
                      ? buildTranscriptText(settledSegments)
                      : result.transcript,
                });
              } else {
                stopTranscript = result.transcript;
                seed.fallbackTranscript = result.transcript.trim();
                seed.savedRowCount = 1;
                const segments = [
                  ...useMeetingRecordingStore.getState().segments,
                  { id: "stop-plain", text: seed.fallbackTranscript, source: "system" as const },
                ];
                segmentsRefValue = segments;
                useMeetingRecordingStore.setState({
                  segments,
                  transcript: buildTranscriptText(segments),
                });
              }
            } else if (result?.error) {
              reportMeetingError(result.error);
            }
          } catch (err) {
            reportMeetingError((err as Error).message);
            logger.error(
              "Meeting transcription stop failed",
              { error: (err as Error).message },
              "meeting"
            );
          } finally {
            stoppingSessionId = null;
            releaseStopDrainListeners();
          }
          return stoppedDiarizationSessionId;
        },
      });

      const latestSegments = useMeetingRecordingStore.getState().segments;
      if (!stopTranscript && latestSegments !== settledSegments && latestSegments.length > 0) {
        await persistTranscript(serializeTranscriptSegments(latestSegments));
      }

      if (
        recordingNoteId != null &&
        ((recordingNoteDeleted && !recordingNoteDeletedByUser) ||
          recordingRescue?.lostNoteId === recordingNoteId)
      ) {
        try {
          if (await persistToRecordingCopy(recordingNoteId, null)) stopWriteFailed = false;
        } catch (err) {
          stopWriteFailed = true;
          logger.error(
            "Failed to settle rescued meeting transcript",
            { error: (err as Error).message, noteId: recordingNoteId },
            "meeting"
          );
        }
      }

      const { recordingNoteId: savedNoteId, segments: savedSegments } =
        useMeetingRecordingStore.getState();
      if (savedNoteId != null) {
        const transcript = serializeTranscriptSegments(savedSegments);
        if (!stopWriteFailed) {
          dropFinalTranscriptsHeldBy(savedNoteId, transcript);
        } else if (!recordingNoteDeletedByUser && savedSegments.length > sessionSeedLength) {
          const ownerAccountId = await resolveRecordingOwnerAccountId();
          const entry: UnsavedFinalTranscript = {
            noteId: savedNoteId,
            transcript,
            recorded: serializeTranscriptSegments(savedSegments.slice(sessionSeedLength)),
            stored: undefined,
            ownerAccountId,
            spaceId: recordingNoteSpaceId,
            diarizationSessionId,
          };
          unsavedFinalTranscripts.add(entry);
          entry.stored = await window.electronAPI
            ?.getNote?.(savedNoteId)
            .then((note) => note?.transcript ?? null)
            .catch(() => undefined);
        }
      }

      const seed = diarizationSessionId
        ? seedByDiarizationSession.get(diarizationSessionId)
        : undefined;
      if (seed) {
        const current = useMeetingRecordingStore.getState();
        // The stop write can create a recording copy while main drains the session.
        // Its transcript starts with this session's speech, without the old note's seed.
        if (seed.noteId !== current.recordingNoteId) {
          const previousNoteId = seed.noteId;
          seed.noteId = current.recordingNoteId;
          seed.seedLength = sessionSeedLength;
          seed.savedRowCount = current.segments.length - sessionSeedLength;
          clearDiarizingIfNoPending(previousNoteId);
          if (seed.noteId != null) {
            setNoteDiarizing(seed.noteId, true);
          }
        }
        if (stopWriteFailed) seed.savedRowCount = null;
      }

      logger.info("Meeting transcription stopped", {}, "meeting");
      // Reaching here means this call ended a live recording and its transcript
      // was written above. A failed main-side teardown is surfaced by
      // reportMeetingError and must not be reported as a recording that never stopped.
      return { diarizationSessionId, stopped: true };
    } finally {
      isStoppingFlag = false;
      useMeetingRecordingStore.setState((state) => ({
        isStopping: false,
        micPartial: "",
        systemPartial: "",
        systemPartialSpeakerId: null,
        systemPartialSpeakerName: null,
        systemAudioSilentWarning: false,
        localTranscriptionLaggingWarning: false,
        localTranscriptionLaggingWarningDelivered: false,
        systemAudioInterrupted: null,
        currentMicLevel: 0,
        micMuted: false,
        micInput2Suggested: false,
        recordingStartedAt: null,
        ...(state.error === "recordingInAnotherNote" ? { error: null } : {}),
      }));
    }
  });
}

/**
 * Ends a recording this window's policy now refuses, which main may still allow
 * (a minimum app version). Says why only when this call ended it, so not for a
 * stop the user or main already had under way.
 */
export async function stopRecordingForPolicy(): Promise<void> {
  const sessionId = activeRecordingSessionId;
  const reason = meetingPolicyRefusalError(usePolicyStore.getState());
  const { stopped, cancelledStart } = await stopRecording(undefined, "policy");
  if ((stopped || cancelledStart) && sessionId && mainStoppedSessionId !== sessionId) {
    reportMeetingError(reason);
  }
}

const mintOverrideSpeakerId = (): string => {
  const suffix =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : `${Date.now().toString(36).slice(-8)}`;
  return `override_${suffix}`;
};

export function lockSpeaker(speakerId: string, displayName: string, recorderName?: string): void {
  if (!speakerId || !displayName) return;
  const previousLockedName = speakerLocks.get(speakerId);
  if (speakerId !== "you" || recorderName === sessionRecorderName) {
    speakerLocks.set(speakerId, displayName);
  }
  const currentSegments = useMeetingRecordingStore.getState().segments;
  const clusterRows = currentSegments.filter(
    (s) => s.speaker === speakerId && (speakerId !== "you" || s.recorderName === recorderName)
  );
  const distinctExplicitNames = new Set(
    clusterRows
      .filter((s) => explicitlyLockedSegmentIds.has(s.id) && s.speakerName)
      .map((s) => s.speakerName!)
  );
  const hasMixedClusterRows = clusterRows.some(
    (s) => !explicitlyLockedSegmentIds.has(s.id) || !s.speakerName || distinctExplicitNames.size > 1
  );

  let detachedOverrideId: string | null = null;
  const next = currentSegments.map((s) => {
    if (s.speaker !== speakerId || (speakerId === "you" && s.recorderName !== recorderName)) {
      return s;
    }
    if (
      explicitlyLockedSegmentIds.has(s.id) &&
      s.speakerName &&
      s.speakerName !== displayName &&
      (previousLockedName ? s.speakerName !== previousLockedName : hasMixedClusterRows)
    ) {
      detachedOverrideId ??= mintOverrideSpeakerId();
      return lockTranscriptSpeaker(s, {
        speaker: detachedOverrideId,
        speakerName: s.speakerName,
        speakerIsPlaceholder: false,
      });
    }
    return nameSpeakerRow(s, displayName);
  });
  segmentsRefValue = next;
  useMeetingRecordingStore.setState({ segments: next });
  if (recentSystemSpeaker?.speakerId === speakerId) {
    recentSystemSpeaker = {
      ...recentSystemSpeaker,
      speakerName: displayName,
      speakerIsPlaceholder: false,
    };
  }
  if (systemPartialSpeakerIdValue === speakerId) {
    setSystemPartialSpeakerIdentity(speakerId, displayName);
  }
}

export function lockSegmentSpeaker(
  segmentId: string,
  displayName: string,
  options?: { recorderName?: string; isYou?: boolean }
): { speakerId: string; startTime?: number; endTime?: number } | null {
  if (!segmentId || !displayName) return null;
  const currentSegments = useMeetingRecordingStore.getState().segments;
  const target = currentSegments.find((s) => s.id === segmentId);
  if (!target) return null;

  const normalizedName = displayName.trim().toLowerCase();
  let targetSpeaker: string;
  if (options?.isYou) {
    targetSpeaker = "you";
  } else {
    let existingClusterId: string | undefined;
    for (const [id, lockedName] of speakerLocks.entries()) {
      if (id !== "you" && lockedName.trim().toLowerCase() === normalizedName) {
        existingClusterId = id;
        break;
      }
    }
    if (!existingClusterId) {
      existingClusterId = currentSegments.find(
        (s) =>
          s.id !== segmentId &&
          s.speaker &&
          s.speaker !== "you" &&
          !s.speakerIsPlaceholder &&
          s.speakerName?.trim().toLowerCase() === normalizedName
      )?.speaker;
    }

    const otherSharesSpeaker =
      !target.speaker ||
      target.speaker === "you" ||
      currentSegments.some((s) => s.id !== segmentId && s.speaker === target.speaker) ||
      (speakerLocks.has(target.speaker) &&
        speakerLocks.get(target.speaker)?.trim().toLowerCase() !== normalizedName);

    targetSpeaker =
      existingClusterId ?? (otherSharesSpeaker ? mintOverrideSpeakerId() : target.speaker!);
  }

  const endTime = segmentRangeEnds.get(segmentId) ?? target.endTimestamp;
  const startTime = target.timestamp;

  explicitlyLockedSegmentIds.add(segmentId);
  unsettledPointRows.delete(segmentId);

  const next = currentSegments.map((s) =>
    s.id === segmentId
      ? lockTranscriptSpeaker(s, {
          speakerName: displayName,
          speaker: targetSpeaker,
          speakerIsPlaceholder: false,
          suggestedName: undefined,
          suggestedProfileId: undefined,
          ...(options?.recorderName !== undefined ? { recorderName: options.recorderName } : {}),
        })
      : s
  );
  segmentsRefValue = next;
  useMeetingRecordingStore.setState({ segments: next });

  const latestSystem = [...next].reverse().find((s) => s.source === "system");
  if (latestSystem?.id === segmentId && targetSpeaker !== "you") {
    const refTime = endTime ?? startTime;
    const nowWall = Date.now();
    const updatedAt =
      refTime != null && Math.abs(refTime - nowWall) > 60_000
        ? refTime
        : Math.max(refTime ?? 0, nowWall);
    rememberSystemSpeaker(targetSpeaker, displayName, false, updatedAt);
    if (systemPartialSpeakerIdValue && systemPartialSpeakerIdValue === target.speaker) {
      setSystemPartialSpeakerIdentity(targetSpeaker, displayName);
    }
  }

  return {
    speakerId: targetSpeaker,
    ...(startTime !== undefined ? { startTime } : {}),
    ...(endTime !== undefined ? { endTime } : {}),
  };
}

export function cancelPreparedTranscription(generation?: number | null): void {
  if (generation === null) return;
  if (generation !== undefined && generation !== prepareRequestGeneration) return;
  prepareGeneration += 1;
  prepareRequestGeneration += 1;
  preparedOptionsKey = null;
  preparedSessionIdValue = null;
  preparedExpiresAt = 0;
  isPrepared = false;
  window.electronAPI?.meetingTranscriptionCancel?.();
}

// Persists delayed diarization results to the note that owns the recording
// session (#1495). Registered once at module load so results survive the
// notes view unmounting; NoteEditor only mirrors `completedDiarization`.
if (typeof window !== "undefined") {
  // Serialized so rapid re-record completions can't interleave around the
  // getNote await and overwrite each other's speaker labels — the later
  // result merges on top of the earlier one's persisted transcript.
  window.electronAPI?.onMeetingDiarizationComplete?.((data) => {
    enqueueDiarizationCompletion(async () => {
      const payloadNoteId = data?.noteId;
      let targetNoteId = payloadNoteId;
      if (targetNoteId == null) {
        await meetingRecordingStopBarrier.waitForPendingStop();
        if (data?.sessionId) seedByDiarizationSession.delete(data.sessionId);
        return;
      }

      // Publishing an empty result clears a waiting editor's spinner without
      // painting an overlay; anything non-empty is already persisted.
      const publish = (segments: TranscriptSegment[], completedSequence?: number): void => {
        const latest = useMeetingRecordingStore.getState();
        const { isCurrentSession } = resolveDiarizationTarget({
          payloadNoteId: targetNoteId,
          payloadSessionId: data?.sessionId,
          currentSessionId: latest.diarizationSessionId,
          activeRecordingNoteId: latest.isRecording ? latest.recordingNoteId : null,
        });
        // Refresh the newer session's overlay if it has already published.
        const latestAlreadyCompleted =
          completedSequence !== undefined &&
          recordingSequence > completedSequence &&
          latest.recordingNoteId === targetNoteId &&
          !latest.isRecording &&
          latest.diarizationSessionId &&
          !seedByDiarizationSession.has(latest.diarizationSessionId);
        if (isCurrentSession || latestAlreadyCompleted) {
          useMeetingRecordingStore.setState({
            completedDiarization: { noteId: targetNoteId, segments },
          });
        }
      };

      const clearTargetDiarizing = () => {
        clearDiarizingIfNoPending(targetNoteId);
        if (payloadNoteId != null && payloadNoteId !== targetNoteId) {
          clearDiarizingIfNoPending(payloadNoteId);
        }
      };

      if (!data?.segments?.length) {
        await meetingRecordingStopBarrier.waitForPendingStop();
        const seedNoteId = data?.sessionId
          ? seedByDiarizationSession.get(data.sessionId)?.noteId
          : null;
        if (data?.sessionId) seedByDiarizationSession.delete(data.sessionId);
        clearTargetDiarizing();
        if (seedNoteId != null && seedNoteId !== targetNoteId && seedNoteId !== payloadNoteId) {
          clearDiarizingIfNoPending(seedNoteId);
        }
        publish([]);
        return;
      }

      let persisted: NoteItem | null | undefined;
      let seed: DiarizationSeed | undefined;
      try {
        // A newer stop can post its final write while getNote's IPC reply is in
        // flight. Reread after that stop before writing over its transcript.
        let stopAtRead: number;
        do {
          stopAtRead = lastStoppingSequence;
          await meetingRecordingStopBarrier.waitForPendingStop();
          seed = data.sessionId ? seedByDiarizationSession.get(data.sessionId) : undefined;
          // Main names the note where the recording started. Only follow its
          // copy when this session stopped there.
          const copyId = recordingNoteCopies.get(payloadNoteId);
          targetNoteId = copyId != null && seed?.noteId === copyId ? copyId : payloadNoteId;
          persisted = await window.electronAPI?.getNote?.(targetNoteId);
        } while (stopAtRead !== lastStoppingSequence);
      } catch (error) {
        logger.error(
          "Diarization completion could not read its note",
          { noteId: targetNoteId, error: (error as Error).message },
          "meeting"
        );
      }
      const seedLength = seed?.seedLength ?? 0;
      // No note means no safe base to merge into, and writing to a deleted one
      // would resurrect its tombstone in the sidebar, cloud mirror, and vector
      // index.
      if (!persisted || persisted.deleted_at) {
        if (data.sessionId) {
          seedByDiarizationSession.delete(data.sessionId);
        }
        clearTargetDiarizing();
        if (seed?.noteId != null && seed.noteId !== targetNoteId && seed.noteId !== payloadNoteId) {
          clearDiarizingIfNoPending(seed.noteId);
        }
        publish([]);
        return;
      }

      const current = useMeetingRecordingStore.getState();
      const resumedRecording =
        seed &&
        recordingSequence > seed.sequence &&
        current.isRecording &&
        current.recordingNoteId === targetNoteId;
      const existing = resumedRecording
        ? current.segments
        : selectBaseSegments({
            persistedSegments: persisted.transcript
              ? parseSeedSegments(persisted.transcript)
              : null,
            liveSegments: current.segments,
            recordingNoteId: current.recordingNoteId,
            targetNoteId,
          });
      const recordedSegments = seed?.recorderName
        ? data.segments.map((segment) => ({ ...segment, recorderName: seed.recorderName }))
        : data.segments;
      // The stop captured both ends of its own slice. A newer completion can
      // already have discarded its bookkeeping when this older result arrives.
      const { segments: enriched, removedCount } = mergeSessionDiarization({
        existing,
        seedLength,
        sessionEnd: seed?.savedRowCount != null ? seedLength + seed.savedRowCount : undefined,
        fallbackTranscript: seed?.fallbackTranscript,
        segments: recordedSegments,
        removedSegments: data.removedSegments,
        splitLiveSpeakers: data.splitLiveSpeakers,
        reconciledLiveSpeakerIds: data.reconciledLiveSpeakerIds,
      });

      // Apply to the resumed capture before yielding: its next periodic/stop
      // write uses this snapshot and may run while the database write finishes.
      if (resumedRecording) {
        sessionSeedLength -= removedCount;
        segmentsRefValue = enriched;
        useMeetingRecordingStore.setState({
          segments: enriched,
          transcript: buildTranscriptText(enriched),
        });
      }
      const laterSeeds = Array.from(seedByDiarizationSession.values()).filter(
        (pending) => seed && pending.noteId === targetNoteId && pending.sequence > seed.sequence
      );
      let saved = false;
      try {
        try {
          // Awaited so the next queued completion's getNote is guaranteed to
          // read this write — without it the ordering depends on db-update-note
          // staying synchronous ahead of its first await.
          const result = await window.electronAPI?.updateNote?.(targetNoteId, {
            transcript: serializeTranscriptSegments(enriched),
          });
          if (result && !result.success) {
            throw new Error(result.error || "Failed to save transcript");
          }
          saved = true;
          dropFinalTranscriptLabelled(data.sessionId, [
            ...enriched,
            ...(data.removedSegments ?? []),
          ]);
        } catch (error) {
          publish([]);
          throw error;
        } finally {
          // A resumed recording already owns this merge and retries it on its
          // next save. Otherwise retain the old boundaries if the write failed.
          if (saved || resumedRecording) {
            if (data.sessionId) seedByDiarizationSession.delete(data.sessionId);
            for (const pending of laterSeeds) pending.seedLength -= removedCount;
          }
        }
        publish(enriched, seed?.sequence);

        if (data.speakerEmbeddings) {
          await window.electronAPI?.saveNoteSpeakerEmbeddings?.(
            targetNoteId,
            data.speakerEmbeddings
          );
        }
      } finally {
        clearTargetDiarizing();
      }
    }).catch((error) => {
      const seedNoteId = data?.sessionId
        ? seedByDiarizationSession.get(data.sessionId)?.noteId
        : null;
      if (data?.sessionId) seedByDiarizationSession.delete(data.sessionId);
      if (seedNoteId != null) clearDiarizingIfNoPending(seedNoteId);
      if (data?.noteId != null && data.noteId !== seedNoteId) {
        clearDiarizingIfNoPending(data.noteId);
      }
      logger.error(
        "Diarization completion handling failed",
        { error: (error as Error).message },
        "meeting"
      );
    });
  });
}

// Registered once at module load, like the diarization listener above: the
// note can be deleted while the recording runs on, on its own (here or on another
// device) or with its folder. A team-note delete the server denies revives the
// same row, and the snapshot pull that follows re-syncs it live, so saves resume.
// A pull never clears deleted_at, so one racing a real delete re-syncs the
// tombstone and the guard holds.
if (typeof window !== "undefined") {
  window.electronAPI?.onNoteDeleted?.(({ id, deletedHere }) => {
    if (deletedHere) forgetFinalTranscripts(id);
    noteLeftRecording(id);
  });
  window.electronAPI?.onFolderDeleted?.(({ noteIds, deletedHere }) => {
    for (const id of noteIds ?? []) {
      if (deletedHere) forgetFinalTranscripts(id);
      noteLeftRecording(id);
    }
  });
  window.electronAPI?.onNoteUpdated?.((note) => rememberRecordingNoteSpace(note));
  window.electronAPI?.onNoteSynced?.((note) => {
    if (!note.deleted_at && note.id === useMeetingRecordingStore.getState().recordingNoteId) {
      recordingNoteDeleted = false;
      recordingNoteDeletedByUser = false;
    }
    rememberRecordingNoteSpace(note);
  });
}

// A reload (Sign in, SSO completion, the crash screen's Reload) replaces this
// page mid-recording: main's owner-loss teardown ends the session, and this
// module's state goes with the page before stopRecording can save what was said
// since the last 30-second save. beforeunload runs first, for location.reload()
// and main's loadURL/loadFile alike. Never cancel it or return a value: Electron
// treats either as refusing the unload, and main's load then fails.
if (typeof window !== "undefined") {
  window.addEventListener("beforeunload", () => {
    void persistLiveTranscript();
    if (unsavedFinalTranscripts.size > 0) {
      void Promise.all([...unsavedFinalTranscripts].map(retryFinalTranscript));
    }
  });
  // Main calls this at quit: its before-quit ends in app.exit, which skips beforeunload.
  window.saveLiveTranscript = saveTranscriptsBeforeQuit;
}

// Throttled resize listener — keeps layout reflows during drag from thrashing
// React. Registered once at module load; the store outlives any view.
if (typeof window !== "undefined") {
  let resizeTimeout: ReturnType<typeof setTimeout> | null = null;
  window.addEventListener("resize", () => {
    if (resizeTimeout) return;
    resizeTimeout = setTimeout(() => {
      resizeTimeout = null;
      useMeetingRecordingStore.setState({ windowWidth: window.innerWidth });
    }, 60);
  });
}

export function useIsNarrowWindow(): boolean {
  const windowWidth = useMeetingRecordingStore((s) => s.windowWidth);
  return windowWidth < SIDE_PANEL_BREAKPOINT_PX;
}

export function useIsMeetingMode(): boolean {
  const isRecording = useMeetingRecordingStore((s) => s.isRecording);
  const isNarrow = useIsNarrowWindow();
  return isRecording && isNarrow;
}
