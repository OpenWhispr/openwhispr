const { parseSelfHostedSttHeaders, selfHostedSttRequest } = require("./selfHostedSttHeaders.js");
const {
  isTransientSelfHostedMeetingError,
  requeueSelfHostedEntries,
  resolveSelfHostedMeetingRoute,
  slicePcm16kBuffers,
  transcribeSelfHostedMeetingChunk,
} = require("./selfHostedMeetingTranscription.js");
const {
  registryData: modelRegistryData,
  getRunnableSpeechModel,
  listRunnableLocalModels,
} = require("../models/registryData.js");
const { isLocalModelPolicyRefusal } = require("./localModelPolicyGate");
const { transcribeWithDictionary } = require("./localWhisperDictionary");
const { HostedSttStreaming, MANAGED_STREAM_OPTIONS } = require("./hostedSttStreaming");
const { connectHostedSttSession, relayCleanupUsage } = require("./hostedSttSession");
const {
  HOSTED_STT_PROVIDER,
  HOSTED_STT_WIRE_PROVIDER,
  HOSTED_STT_WIRE_PIPELINE_FIELD,
  HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD,
  HOSTED_STT_WIRE_CLEANUP_FIELD,
} = require("./hostedSttProtocol");
const { WARM_IDLE_TIMEOUT_MS } = require("./warmConnectionIdleTimer");
const {
  ipcMain,
  app,
  shell,
  BrowserWindow,
  systemPreferences,
  net,
  session,
  powerMonitor,
} = require("electron");
const path = require("path");
const fs = require("fs");
const os = require("os");
const { isRestorablePasteTarget } = require("./windowsPasteTarget");
const crypto = require("crypto");
const { getSafeTempDir, getUserTempDir } = require("./safeTempDir");
const { AsyncLocalStorage } = require("node:async_hooks");
const debugLogger = require("./debugLogger");
const { ANALYTICS_HISTORY_BACKFILL_VERSION } = require("./analytics");
const { PARAKEET_UNSUPPORTED_OS_CODE } = require("./parakeetCapability");
const { getModelType, isCohereModelType, isSherpaLocalProvider } = require("./parakeetModelInfo");
const { resolveMeetingLocalModel } = require("./meetingTranscriptionRouting");
const { bufferToFloat32, normalizeEmbedding } = require("./speakerEmbeddings");
const { broadcastToWindows } = require("./windowBroadcast");
const { registerVoiceConversationIpc } = require("./voiceConversationIpc");
const { isFromWindow } = require("./ipcSender");
const { openExternalUrl } = require("./externalUrlOpener");
const { hasLinuxMailtoHandler } = require("./connectors/emailConnector");
const { PRIVACY_SETTINGS_URL, usesAppControlPicker } = require("./macAppControl");
const { resolveFailedGpuBackends } = require("./whisper");
const {
  LLAMA_GPU_FAILURE_KEYS,
  WHISPER_GPU_FAILURE_REASON_KEYS,
} = require("./whisperGpuFailureReason");
const { BYOK_API_KEYS } = require("../config/secretKeys");
const { dictionaryWordKey } = require("../utils/dictionaryWordKey");
const tokenStore = require("./tokenStore");
const oauthDeepLinkGuard = require("./oauthDeepLinkGuard");
const accountScopeBinding = require("./accountScopeBinding");
const {
  getAuthBasePath,
  getRendererAuthUrl: getRendererAuthUrlFor,
  getSessionUrl,
} = require("./authSessionUrl");
const affiliateLinks = require("./affiliateLinks");
const { createNoteFilesSync } = require("./noteFilesSync");
const { registerProductHelpIpc, remoteHelpPolicyState } = require("./productHelp");
const { captureAuthFence, createCloudApiRequestHandler } = require("./cloudApiRequest");
const { MetaActivation } = require("./metaActivation");
const { ProductEvents, createFileStore: createProductEventsStore } = require("./productEvents");
const { decodeLeaderboardPngDataUrl, leaderboardImageFilename } = require("./leaderboardImage");
const { withPolicyRequestHeaders, withWorkspaceHeader } = require("./policyRequestHeaders");
const {
  createWorkspacePolicyManager,
  isScreenContextBlocked,
} = require("./workspacePolicyManager");
const {
  createEnterpriseIdentityManager,
  CONFIG_REFRESH_MS,
} = require("./enterpriseIdentityManager");
const { createMeetingRecordingAdmission } = require("./meetingRecordingAdmission");
const { createMeetingParticipantNotifier } = require("./meetingParticipantNotifier");
const {
  PARTICIPANT_NOTICE_METHODS,
  isRetryableParticipantNoticeReason,
  requiresMeetingAdmission,
  requiresParticipantNotification,
} = require("./meetingRecordingPolicy");
const { createEffectivePolicyManager } = require("./effectivePolicyManager");
const { registerDesktopAgentIpc } = require("./desktop/desktopIpc");
const { devicePolicyNetworkAllowed } = require("./devicePolicyNetwork");
const {
  policyRefusalKey,
  productOperationAllowed,
  productPolicyState,
  realtimeSelection,
  runningOperationAllowed,
} = require("./productPolicy");
const { createCloudConfigRequestHandler } = require("./cloudConfigRequest");
const { extractAnthropicText, describeMissingAnthropicText } = require("./anthropicResponse");
const {
  createPolicyResponseError,
  readPolicyResponseError,
  toPolicyFailure,
} = require("./policyResponseError");
const { classifyAndLog } = require("./networkErrors");
const { resolveSystemDefaultMicrophone } = require("./systemDefaultMicrophone");
const { openRecordingDevicesSettings } = require("./recordingDevicesSettings");
const { ipcErrorFields } = require("./ipcErrorFields");
const {
  PROVIDER_ERROR_CODES,
  isProviderSettingsTarget,
  providerHttpError,
  providerError,
  asProviderError,
  asCloudNetworkError,
  redactProviderBody,
} = require("./providerHttpErrors");
const {
  CLOUD_REASON_SERVER_LIMIT_SECONDS,
  getCloudReasonTimeoutSeconds,
  getLlmRequestTimeoutSeconds,
  llmRequestTimeoutError,
} = require("./llmRequestTimeout");
const {
  isSettingsTarget,
  isPlansBillingTarget,
  UPGRADE_PROMPT_TARGET,
} = require("./settingsTargets");
const {
  registerConnectorIpc,
  createConnectorPolicyResolver,
  createConnectorAuthLookup,
  POLICY_TIMEOUT_MS,
} = require("./connectors/connectorIpc");
const { createNoteAttendeesLookup, searchContacts } = require("./connectors/contactSearch");
// The renderer's ModelRegistry is not main-loadable; the route resolver only
// needs {id, baseUrl} per provider.
const transcriptionProviderBaseUrls = () => modelRegistryData.transcriptionProviders;
// Zoom Scribe Fast for the batch routes (retry, upload). The dictation batch
// fallback reaches the same client through proxy-zoom-scribe-transcription.
const zoomScribeDeps = (apiKey, signal) => ({
  apiKey,
  signal,
  proxyFetch: (url, init = {}) => net.fetch(url, { ...init, useSessionCookies: false }),
  transcodeToM4a: (buffer, options) => require("./ffmpegUtils").convertBufferToM4a(buffer, options),
});
// Batch routes (retry, upload) have no custom-dictionary input, matching the
// other providers on those paths; the content is sniffed rather than trusted.
const transcribeZoomScribeRoute = ({ apiKey, audioBuffer, mimeType, model, language, signal }) =>
  transcribeWithZoomScribe({
    ...zoomScribeDeps(apiKey, signal),
    audioBuffer,
    mimeType,
    model,
    language,
  });

// Classified errors show the provider display name; routes only carry its id.
const transcriptionProviderName = (id) =>
  modelRegistryData.transcriptionProviders.find((p) => p.id === id)?.name || id;
// Thinking counts toward max_tokens; the catalog names the value that turns it off.
// A pinned revision (claude-…-YYYYMMDD) shares its family alias's entry.
const anthropicThinkingOff = (modelId) => {
  const models =
    modelRegistryData.cloudProviders.find((provider) => provider.id === "anthropic")?.models ?? [];
  const alias = /^claude-[a-z0-9.-]+-\d{8}$/.test(modelId) ? modelId.slice(0, -9) : null;
  return (
    models.find((model) => model.id === modelId) ?? models.find((model) => model.id === alias)
  )?.thinkingOff;
};
// With thinking turned off, Claude can open its text with a <thinking> block.
const stripLeakedThinking = (text) => text.replace(/^<thinking>[\s\S]*?<\/thinking>\s*/i, "");
// ipcMain.handle keeps only the message when a promise rejects, dropping custom
// props — proxy handlers return the classified fields so the renderer can
// rebuild the error.
const serializeIpcError =
  (fn) =>
  async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      return ipcErrorFields(error);
    }
  };

// Analytics uploads cross two asynchronous boundaries: renderer -> main and
// main -> cloud. Pin every local queue operation to the same authenticated
// account generation so a delayed pass cannot adopt a replacement session.
function assertAnalyticsSyncContext(context) {
  if (context == null) return null;
  const state = tokenStore.getState();
  if (
    typeof context !== "object" ||
    typeof context.accountId !== "string" ||
    context.accountId.length === 0 ||
    !Number.isInteger(context.authGeneration) ||
    !state.token ||
    state.generation !== context.authGeneration
  ) {
    throw Object.assign(new Error("Authentication context changed during analytics sync"), {
      code: "AUTH_CONTEXT_CHANGED",
    });
  }
  return context.accountId;
}
const STALE_SYNC_ACK = { success: false, changes: 0, stale: true };
const AUTH_CONTEXT_CHANGED = { success: false, code: "AUTH_CONTEXT_CHANGED" };

function generationChanged(expectedGeneration) {
  return (
    expectedGeneration !== undefined && expectedGeneration !== tokenStore.getState().generation
  );
}

function normalizeCloudApiPath(rawPath) {
  if (typeof rawPath !== "string") return "";
  let pathname;
  try {
    pathname = new URL(rawPath, "https://api.example.test").pathname;
  } catch {
    return "";
  }
  try {
    pathname = decodeURIComponent(pathname);
  } catch {
    // Keep the undecoded pathname when percent-encoding is malformed.
  }
  return pathname.replace(/\/{2,}/g, "/").replace(/\/+$/, "");
}

// Folder and account deletes hand main the rows of other local accounts' notes
// they released, for the Markdown mirror; those rows never go to the renderer.
function withoutOtherAccountsNotes(result, field = "relocatedNotes") {
  if (!result || typeof result !== "object") return result;
  const reply = { ...result };
  delete reply[field];
  return reply;
}

function runHotkeyExclusive(hotkeyManager, run) {
  return typeof hotkeyManager?._exclusiveQueue?.then === "function"
    ? hotkeyManager.runExclusive(run)
    : run();
}

// Mirrors include inactive accounts; their speaker names need the same scope.
function mirrorSpeakerMappings(db, noteId) {
  return Object.fromEntries(
    db
      .prepare("SELECT speaker_id, display_name FROM speaker_mappings WHERE note_id = ?")
      .all(noteId)
      .map((mapping) => [mapping.speaker_id, mapping.display_name])
  );
}

// The account each sign-in (token generation) was scoped to. A chat ack names
// the account it was sent as, and main accepts that only when it is the one
// the push's sign-in was scoped to, so a window left over from another sign-in
// can't move a row. A renderer can only name an account it has scoped to.
const scopedAccountByGeneration = new Map();
function syncSenderAccount(accountId, authGeneration) {
  return typeof accountId === "string" &&
    accountId &&
    scopedAccountByGeneration.get(authGeneration) === accountId
    ? accountId
    : null;
}
// A workspace id from the renderer: a non-empty string, or null for none.
// The note queues a sync pass reads (DatabaseManager.getPendingNotes).
const SYNC_NOTE_QUEUES = new Set([null, undefined, "private", "team", "syncable"]);

function isWorkspaceIdArgument(value) {
  return value === null || (typeof value === "string" && value.trim().length > 0);
}
// A local row id from the renderer.
function isRowIdArgument(value) {
  return Number.isInteger(value) && value > 0;
}
// The spaces a search may read: null when the caller names none, and nothing
// when it names them in any other shape than a list of row ids.
function spaceIdsArgument(value) {
  if (value == null) return null;
  return Array.isArray(value) && value.every(isRowIdArgument) ? value : [];
}
// Workspace calls may name the account they were made for. One that arrives
// after another account signed in is refused rather than applied to it.
function isForOtherAccount(accountId, activeAccountId) {
  return accountId !== undefined && accountId !== activeAccountId;
}
const INVALID_DEVICE_NOTES_REQUEST = {
  success: false,
  code: "invalid_request",
  error: "The request is malformed",
};
const ACCOUNT_CHANGED_RESULT = {
  success: false,
  code: "ACCOUNT_CHANGED",
  error: "The account changed before the workspace call arrived",
};
// Local engines resolve a failed decode instead of throwing. Retry turns that
// into a coded error so the toast says what went wrong rather than blaming a
// missing engine.
function localTranscriptionFailure(result) {
  const error = new Error(result.message || result.error || "Local transcription failed");
  if (result.code === "NO_SPEECH_DETECTED" || result.message === "No audio detected") {
    error.code = "NO_SPEECH_DETECTED";
  } else if (result.error === "invalid_response") {
    error.code = "INVALID_RESPONSE";
    error.messageKey = "controlPanel.history.retryErrors.invalidResponse";
  }
  return error;
}
// The answer product work gets when the policy refuses or retires it.
const policyBlockedMessage = (snapshot) => i18nMain.t(policyRefusalKey(snapshot));
const policyBlockedFailure = (snapshot) => ({
  success: false,
  code: "DEVICE_POLICY_BLOCKED",
  error: policyBlockedMessage(snapshot),
});
// Which diarization dialect a resolved endpoint speaks, for Custom endpoints
// that front a known provider. Null when the host offers no known dialect.
const diarizationHost = (endpoint) => {
  try {
    const host = new URL(endpoint).hostname;
    if (host === "mistral.ai" || host.endsWith(".mistral.ai")) return "mistral";
    if (host === "openai.com" || host.endsWith(".openai.com")) return "openai";
  } catch {}
  return null;
};
const { createLocalCleanupPrewarm } = require("./localCleanupPrewarm");
const { createLocalSpeechPrewarm } = require("./localSpeechPrewarm");
const { resolveLocalServerNeeds, shouldStopLocalServer } = require("./localServerPolicy");
const autoStart = require("./autoStart");
const HyprlandShortcutManager = require("./hyprlandShortcut");
const AssemblyAiStreaming = require("./assemblyAiStreaming");
const { i18nMain, changeLanguage } = require("./i18nMain");
const DeepgramStreaming = require("./deepgramStreaming");
const {
  GeminiLiveStreaming,
  GEMINI_LIVE_MODEL,
  MAX_WARM_SOCKET_AGE_MS,
  resolveGeminiLiveModel,
} = require("./geminiLiveStreaming");
const CortiStreaming = require("./cortiStreaming");
const ElevenLabsStreaming = require("./elevenLabsStreaming");
const OpenAIRealtimeStreaming = require("./openaiRealtimeStreaming");
const { isOpenAiLiveTranscribeModel } = require("../models/appTranscriptionProviders.js");
const { isByokLiveCaptureStream } = require("./transcriptionFallback.js");
const {
  DEFAULT_OPENAI_REALTIME_MODEL,
  getCloudTranscriptionLanguageHint,
} = require("../utils/languageSupport.ts");
const { getCortiToken } = require("./cortiAuth");
const { ONBOARDING_DEMO_KINDS, ONBOARDING_DEMO_STATUSES } = require("./onboardingInputPolicy");
const { focusWindowsHotkeyCaptureWindow } = require("./hotkeyCaptureFocus");
const { isValidTransformId, toTransformSlot } = require("./transformSlots");
const { parseHotkeyList } = require("./hotkeyList");
const { createTinfoilRealtimeSocket } = require("./tinfoilSecureClient");
const { TINFOIL_REALTIME_MODEL } = require("./tinfoilRealtimeStreaming");
const { getTinfoilChatModels } = require("./tinfoilCatalog");
const { transcribeWithTinfoil } = require("./tinfoilTranscription");
const { SarvamRealtimeStreaming } = require("./sarvamRealtimeStreaming");
const { captureStartFromDelivery, createMeetingCaptureClock } = require("./meetingCaptureClock");
const { transcribeWithSarvam, SARVAM_UPLOAD_LIMITS } = require("./sarvamTranscription");
const { transcribeWithGemini } = require("./geminiTranscription");
const { ZoomScribeStreaming } = require("./zoomScribeStreaming");
const { ZOOM_SCRIBE_WARM_IDLE_MS } = require("./zoomScribeProtocol");
const {
  transcribeWithZoomScribe,
  transcribeZoomScribeProxyRequest,
} = require("./zoomScribeTranscription");
const { transcribeAssemblyAiRecording } = require("./assemblyAiDictation");
const { transcribeWithElevenLabs } = require("./elevenLabsTranscription");
const { transcribeWithCohere } = require("./cohereTranscription");
const AudioStorageManager = require("./audioStorage");
const { SkillLibrary } = require("./skills/skillLibrary");
const { registerSkillsIpc } = require("./skills/skillsIpc");
const { registerAgentSkillsIpc } = require("./agentSkillsIpc");
const LocalModelDownloadStatus = require("./localModelDownloadStatus");
const { readLocalSetupSpace } = require("./localSetupSpace");
const AgentStreamRequestRegistry = require("./agentStreamRequestRegistry");
const createMeetingTranscriptionLifecycle = require("./meetingTranscriptionLifecycle");
const {
  connectMeetingWithRetry,
  isTransientMeetingConnectionError,
} = require("./meetingConnectionStartup");
const liveSpeakerIdentifier = require("./liveSpeakerIdentifier");
const { supportsLiveSpeakerIdentification } = require("./liveSpeakerIdPolicy");
const { resolveLiveSpeakerLimit, autoDisplayCount, peopleInRoom } = require("./liveSpeakerLimit");
const {
  rangeOverlapMs,
  pickSpeakerForRange,
  pickIdentificationForPoint,
  rangedLabelChanges,
  pruneIdentifications,
  takesRowFromOtherSpeaker,
  retroactiveMayMoveRangedRow,
} = require("./speakerRangeMatch");
const MeetingEchoLeakDetector = require("./meetingEchoLeakDetector");
const createMeetingSystemAudioWatchdog = require("./meetingSystemAudioWatchdog");
const createMeetingSystemAudioHandover = require("./meetingSystemAudioHandover");
const {
  partitionPendingMicFinals,
  isRiskyMicDuplicateProfile,
  isSystemEchoCandidate,
  isDuplicateMicSegment,
  selectRacingMicEntryIndices,
  partitionOverlappingPendingMicFinals,
} = require("./meetingMicHoldback");
const { createMeetingPartialEchoTracker } = require("./meetingPartialEchoTracker");
const {
  fragmentFilterLanguages,
  createMeetingHallucinationGuard,
} = require("./meetingFragmentFilter");
const {
  bufferEntriesDurationMs,
  localBufferEntry,
  describeLocalChunk,
  silenceEchoWindows,
  takeReadyLocalChunk,
  deduplicateChunkSeam,
  MAX_FRESH_CHUNK_MS,
} = require("./meetingLocalChunk");
const {
  computeChunkStats,
  resolveMicChunkAction,
  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
} = require("./meetingMicGate");
const { deriveDetectorPreferences } = require("./meetingDetectionPreferencePolicy");
const {
  resolveDiarizationInput,
  createSustainedSystemAudioDetector,
} = require("./meetingDiarizationInput");
const { applySmartSpacing } = require("./smartSpacing");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");
const { applyAutoLearnSetting } = require("./autoLearnSetting");
const {
  DEFAULT_RETENTION_SETTINGS,
  createRetentionSettingsHandler,
} = require("./retentionSettings");
const {
  transcriptsOverlap,
  transcriptsLooselyOverlap,
  transcriptEchoesSystem,
  buildMergedCandidates,
} = require("./transcriptText");
const {
  applyConfirmedSpeaker,
  applySuggestedSpeaker,
  canAutoRelabelSpeaker,
  isSpeakerLocked,
} = require("./speakerAssignmentPolicy");
const { normalizeStoredSpeakerCount } = require("./speakerCount");
const {
  buildSpeakerRenumber,
  normalizeSpeakerIndexBase,
  resolveSpeakerIndexBase,
} = require("./speakerIndexBase");
const { downsample24kTo16k, pcm16ToWav } = require("../utils/audioUtils");
const postMigrationDetector = require("./postMigrationDetector");
const screenContextCapture = require("./screenContextCapture");
const { resolveDictationTarget } = require("./toneAppCategories");
const { listDictationTargetApps } = require("./installedApps");
const {
  DEFAULT_EXPECTED_SPEAKER_COUNT,
  EMBEDDING_DIM,
  EMBEDDING_VERSION,
  MAX_SPEAKER_COUNT,
} = require("../constants/speakerDetection.json");
const { UPLOAD_AUDIO_EXTENSIONS } = require("../constants/uploadAudioFormats.json");
const { providerContentType, prepareProviderUpload } = require("./providerUploadAudio");
const {
  DEFAULT_WHISPER_VAD_CONFIG,
  sanitizeWhisperVadConfig,
  resolveContextSileroEnabled,
} = require("./whisperVadConfig");

const {
  ALLOWED_MEETING_PROVIDERS,
  getMeetingStreamingClient,
  getMeetingConnectionKey: buildMeetingConnectionKey,
  sendMeetingStreamingAudio,
} = require("./meetingStreamingProviders");
const {
  createServerTokenPoster,
  fetchRealtimeTokenForProvider,
  isSignInRefusal,
} = require("./realtimeTokenProviders");
const { createMeetingUsageMeter, isCloudMeteredMeeting } = require("./meetingUsageMeter");
const { getCalendarAvailability } = require("./calendarAvailabilityService");
const { CALENDAR_LOOKBACK_MS } = require("./calendarCacheWindow");
const { extractAttendeeNames } = require("./eventAttendees");

// Meeting capture runs at 24 kHz (see meetingRecordingStore AudioContext); cloud
// streaming providers must be told the true PCM rate or they misread the audio.
const MEETING_STREAM_SAMPLE_RATE = 24000;
// Mono PCM16.
const MEETING_PCM_BYTES_PER_MS = (MEETING_STREAM_SAMPLE_RATE * 2) / 1000;
const MEETING_RECONNECT_BUFFER_MAX_BYTES = MEETING_STREAM_SAMPLE_RATE * 2 * 30;
// The realtime clients default to a 0.6 server-VAD threshold, raised in #630 to
// keep mic ambient noise from opening turns. The system loopback channel's noise
// floor is digital silence, so it keeps the original, more sensitive threshold —
// at 0.6 quiet remote speech may never trip the VAD and the whole channel
// transcribes to nothing.
const MEETING_SYSTEM_VAD_THRESHOLD = 0.3;

const MISTRAL_TRANSCRIPTION_URL = "https://api.mistral.ai/v1/audio/transcriptions";

const XAI_STT_URL = "https://api.x.ai/v1/stt";

// Debounce delay: wait for user to stop typing before processing corrections
const AUTO_LEARN_DEBOUNCE_MS = 1500;
// Suggestions the invite dialog shows under its field.
const INVITE_SUGGESTION_LIMIT = 5;

// Route caps vary by provider (Gemini's inline-base64 limit is the lowest), so
// the message reports the cap that actually applied.
const byokSizeCapError = (sizeCapBytes) =>
  `File too large. Maximum size for bring-your-own-key is ${Math.floor(sizeCapBytes / (1024 * 1024))} MB.`;

const CLOUD_INLINE_LIMIT = 4 * 1024 * 1024;
// Hosted Fourier pilot: an offer older than the recheck window is refreshed in
// the background; one older than the max age (or none) asks for no model.
const FOURIER_MODEL = "oruk-fourier-2b";
const FOURIER_OFFER_RECHECK_MS = 30 * 1000;
const FOURIER_OFFER_MAX_AGE_MS = 15 * 60 * 1000;
// The enterprise "Test Connection" probe only needs one word back, but the
// Azure Responses API rejects max_output_tokens below 16.
const CONNECTION_TEST_MAX_OUTPUT_TOKENS = 16;
const CLOUD_CHUNK_SEGMENT_SECONDS = 240;

const { createAbortError } = require("./abortError");
const { describeCortiTokenFailure, testProviderConnection } = require("./providerConnectionTest");
const { createConnectionCheckCache } = require("./connectionCheckCache");
const { PAID_KEY_CHECKS_FILE, createPaidKeyCheck } = require("./paidKeyCheck");
const productEventsFile = () => path.join(app.getPath("userData"), "product-events.json");
const {
  ENTERPRISE_AUDIO_DEVICE_ID_FILE,
  registerEnterpriseAudioSetup,
} = require("./enterpriseAudioSetup");
const { createUploadCancelRegistry } = require("./uploadCancelRegistry");
const { applyOpenWhisprOriginHeader } = require("./sessionHeaders");
const {
  CLOUD_UPLOAD_TIMEOUT_MS,
  CLOUD_CHUNK_MAX_ATTEMPTS,
  CLOUD_CHUNK_GLOBAL_CONCURRENCY,
  CLOUD_CHUNK_MAX_TEARDOWN_REFUNDS,
  CLOUD_CHUNK_MAX_LOSS_RATIO,
  SILENT_CHUNK,
  FATAL_CHUNK_CODES,
  isTransientChunkError,
  isNetworkLevelFailure,
  isConnectionPoisoningFailure,
  isTeardownCollateral,
  summarizeChunkResults,
  assembleChunkTranscript,
  assembleChunkSegments,
  chunkRetryDelayMs,
  abortableSleep,
  createTeardownGate,
  createUploadSlots,
  withoutChunkAnalytics,
} = require("./cloudChunkPolicy");
const { transcribeOpenRouterChunks } = require("./openRouterChunkedUpload");
const { isAudioPolicyRefusal } = require("./audioPolicyRefusals");

// Chunk retries need their own connection pool: recovering a wedged chunk pool
// must not abort an unrelated inline upload that has no collateral retry path.
const CLOUD_CHUNK_UPLOAD_SESSION_PARTITION = "ow-cloud-chunk-uploads";
const CLOUD_INLINE_UPLOAD_SESSION_PARTITION = "ow-cloud-uploads";
const cloudUploadSlots = createUploadSlots(CLOUD_CHUNK_GLOBAL_CONCURRENCY);
const shouldDropUploadPool = createTeardownGate();
const cloudUploadSessions = new Map();

function getCloudUploadSession(partition) {
  if (!cloudUploadSessions.has(partition)) {
    const uploadSession = session.fromPartition(partition);
    applyOpenWhisprOriginHeader(uploadSession);
    cloudUploadSessions.set(partition, uploadSession);
  }
  return cloudUploadSessions.get(partition);
}

function getChunkCloudUploadSession() {
  return getCloudUploadSession(CLOUD_CHUNK_UPLOAD_SESSION_PARTITION);
}

function getInlineCloudUploadSession() {
  return getCloudUploadSession(CLOUD_INLINE_UPLOAD_SESSION_PARTITION);
}

// Counts initiated pool drops so a chunk can tell whether its failure was
// collateral from a teardown that happened while its body was on the wire.
let uploadPoolTeardowns = 0;

async function dropUploadConnections(force = false) {
  if (!shouldDropUploadPool(force)) return;
  uploadPoolTeardowns++;
  try {
    await getChunkCloudUploadSession().closeAllConnections();
  } catch {
    // pool teardown is best-effort
  }
}

const {
  formatTimestamp: formatDiarTime,
  mergeSpeakersWithText,
  formatSpeakerTranscript,
} = require("./speakerMerge");
const { dropNoSpeechSegments } = require("./noSpeechSegments");
const { SCRIBE_SILENCE_MARKER } = require("../utils/scribeSilence.js");
const {
  supportsWhisperSegments,
  timestampRequestFields,
  mapVerboseSegments,
} = require("./uploadTimestamps");
const { listLocalTranscriptionModels } = require("./localTranscriptionModels");
const { listLocalCleanupModels, cleanupLocalTranscript } = require("./localTranscriptCleanup");

// Canonicalize allowed dirs so realpath'd inputs match on macOS (/var -> /private/var).
// Deliberately narrow: user-picked paths anywhere else are approved individually via
// approvedAudioPaths, so a compromised renderer can't read arbitrary files.
function getCanonicalAllowedAudioDirs() {
  const dirs = [os.tmpdir(), app.getPath("userData")];
  // POSIX scratch folders are already under tmpdir. Only Windows may stage elsewhere.
  if (process.platform === "win32") dirs.push(getSafeTempDir());
  return dirs.map((d) => {
    try {
      return fs.realpathSync(d);
    } catch {
      return d;
    }
  });
}

// User-picked paths (OS file dialog, real drag-dropped files) may live outside the
// static dirs (external volumes, /mnt, D:\) and are approved individually.
const approvedAudioPaths = new Set();

function approveAudioPath(filePath) {
  if (typeof filePath !== "string" || !filePath) return;
  try {
    approvedAudioPaths.add(fs.realpathSync(path.resolve(filePath)));
  } catch {
    // File vanished or unreadable; nothing to approve.
  }
}

// __Secure-openwhispr.session_token in production, and the names older builds used.
const SESSION_COOKIE_PATTERN = /(?:^|;\s*)[^=;]*session_token=/;

// A draft loses its dictation exemption as soon as cleanup is requested.
// Keep the path for a later cleanup attempt if the file is still locked.
const voiceDraftAudioPaths = new Map();

async function removeTemporaryAudio(filePath) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.unlinkSync(filePath);
      return { success: true };
    } catch (error) {
      if (error.code === "ENOENT") return { success: true };
      if (attempt >= 3 || !["EBUSY", "EACCES", "EPERM"].includes(error.code)) {
        debugLogger.warn("Failed to remove temporary audio", { error: error.message });
        return { success: false, error: error.message };
      }
      await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

// The audio controls exempt dictation, so only a voice draft main itself saved
// counts as one; any other file the renderer names is an upload.
function audioFilePurpose(filePath, requestedPurpose) {
  return requestedPurpose === "dictation" &&
    typeof filePath === "string" &&
    voiceDraftAudioPaths.get(path.resolve(filePath)) === "dictation"
    ? "dictation"
    : "upload";
}

// Returns the realpath'd file path if it lives under an allowed dir, else null.
function resolveAllowedAudioPath(filePath) {
  const real = fs.realpathSync(path.resolve(filePath));
  if (approvedAudioPaths.has(real)) {
    return real;
  }
  const allowed = getCanonicalAllowedAudioDirs();
  if (allowed.some((dir) => real === dir || real.startsWith(dir + path.sep))) {
    return real;
  }
  return null;
}

function buildMultipartBody(fileBuffer, fileName, contentType, fields = {}) {
  const boundary = `----OpenWhispr${Date.now()}`;
  const parts = [];

  parts.push(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${fileName}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`
  );
  parts.push(fileBuffer);
  parts.push("\r\n");

  for (const [name, value] of Object.entries(fields)) {
    if (value != null) {
      parts.push(
        `--${boundary}\r\n` +
          `Content-Disposition: form-data; name="${name}"\r\n\r\n` +
          `${value}\r\n`
      );
    }
  }

  parts.push(`--${boundary}--\r\n`);

  const bodyParts = parts.map((p) => (typeof p === "string" ? Buffer.from(p) : p));
  return { body: Buffer.concat(bodyParts), boundary };
}

async function postMultipart(
  url,
  body,
  boundary,
  headers = {},
  { signal, session: fetchSession, redirect } = {}
) {
  const response = await (fetchSession ?? net).fetch(url.toString(), {
    method: "POST",
    headers: {
      "Content-Type": `multipart/form-data; boundary=${boundary}`,
      ...headers,
    },
    body,
    useSessionCookies: false,
    signal,
    redirect,
  });
  const text = await response.text();
  try {
    return { statusCode: response.status, data: JSON.parse(text) };
  } catch {
    // Vercel platform errors (413 payload cap, 504 timeout) return non-JSON bodies.
    throw Object.assign(new Error(`Server error ${response.status}: ${text.slice(0, 120)}`), {
      code: "SERVER_ERROR",
      statusCode: response.status,
    });
  }
}

async function transcribeElevenLabsSpeech(options) {
  const result = await transcribeWithElevenLabs(options);
  if (!result.text) {
    throw Object.assign(new Error("No speech detected in audio"), { code: "NO_SPEECH_DETECTED" });
  }
  return result;
}

async function transcribeCohereSpeech(options) {
  const result = await transcribeWithCohere(options);
  if (!result.text) {
    throw Object.assign(new Error("No speech detected in audio"), { code: "NO_SPEECH_DETECTED" });
  }
  return result;
}

function interpretTranscribeResponse(data) {
  if (data.statusCode === 401) {
    throw Object.assign(new Error("Session expired"), { code: "AUTH_EXPIRED" });
  }
  if (data.statusCode === 503) {
    throw Object.assign(new Error("Request timed out"), { code: "SERVER_ERROR" });
  }
  if (data.statusCode === 429) {
    throw Object.assign(new Error("Weekly Cloud word limit reached"), {
      code: "LIMIT_REACHED",
      ...data.data,
    });
  }
  if (data.statusCode === 422 && data.data?.code === "NO_SPEECH_DETECTED") {
    throw Object.assign(new Error(data.data.error || "No speech detected in audio"), {
      code: "NO_SPEECH_DETECTED",
    });
  }
  if (data.statusCode !== 200) {
    throw createPolicyResponseError(data.statusCode, data.data, `API error: ${data.statusCode}`);
  }
  return data.data;
}

async function chunkedCloudTranscribe({
  buffer = null,
  filePath = null,
  apiUrl,
  policyHeaders,
  multipartFields = {},
  onProgress,
  signal,
  segmentDuration = CLOUD_CHUNK_SEGMENT_SECONDS,
  snapToSilence = false,
}) {
  const { splitAudioFile } = require("./ffmpegUtils");
  const chunkDir = fs.mkdtempSync(path.join(getUserTempDir(), "ow-chunks-"));

  // Aborted by the caller cancelling or by the first fatal chunk error, so a
  // doomed job stops uploading its remaining chunks immediately.
  const jobController = new AbortController();
  const { signal: jobSignal } = jobController;
  const abortJob = () => jobController.abort();
  signal?.addEventListener("abort", abortJob, { once: true });
  if (signal?.aborted) abortJob();

  try {
    let inputPath = filePath;
    if (!inputPath && buffer) {
      inputPath = path.join(chunkDir, "input.webm");
      fs.writeFileSync(inputPath, buffer, { flag: "wx", mode: 0o600 });
    }
    onProgress?.({ stage: "splitting", chunksTotal: 0, chunksCompleted: 0 });

    const { chunkPaths, chunkOffsets, durationSeconds } = await splitAudioFile(
      inputPath,
      chunkDir,
      {
        segmentDuration,
        snapToSilence,
        signal: jobSignal,
      }
    );
    const totalChunks = chunkPaths.length;

    onProgress?.({ stage: "transcribing", chunksTotal: totalChunks, chunksCompleted: 0 });

    const url = new URL(`${apiUrl}/api/transcribe`);
    const results = new Array(totalChunks).fill(null);
    let fatalError = null;
    const chunkFailures = [];
    let completedCount = 0;

    const transcribeChunk = async (index) => {
      let attempt = 1;
      let teardownRefunds = CLOUD_CHUNK_MAX_TEARDOWN_REFUNDS;
      while (true) {
        if (jobSignal.aborted) throw createAbortError();

        // Held only while a body is on the wire, so the backoff below never
        // occupies a slot and queue time never eats the upload timeout.
        const releaseSlot = await cloudUploadSlots.acquire(jobSignal);
        const timeoutSignal = AbortSignal.timeout(CLOUD_UPLOAD_TIMEOUT_MS);
        const teardownsAtStart = uploadPoolTeardowns;
        let failure = null;
        let timedOut = false;
        let collateral = false;
        try {
          try {
            const { body, boundary } = buildMultipartBody(
              fs.readFileSync(chunkPaths[index]),
              path.basename(chunkPaths[index]),
              "audio/mpeg",
              withoutChunkAnalytics(multipartFields)
            );
            const data = await postMultipart(url, body, boundary, policyHeaders, {
              signal: AbortSignal.any([jobSignal, timeoutSignal]),
              session: getChunkCloudUploadSession(),
            });
            results[index] = interpretTranscribeResponse(data);
          } catch (err) {
            failure = err;
            timedOut = timeoutSignal.aborted;
            collateral = isTeardownCollateral(err, {
              timedOut,
              teardownsDuringAttempt: uploadPoolTeardowns - teardownsAtStart,
            });
            // Drop the pool while still holding the slot — released first, a
            // queued sibling is admitted onto the pool microseconds before
            // closeAllConnections() kills it and burns an attempt it never
            // owned. A fatal TLS/protocol alert proves the pool is poisoned,
            // so that drop is forced through the cooldown gate.
            if (!jobSignal.aborted && !collateral) {
              const poisoned = isConnectionPoisoningFailure(err);
              if (poisoned || isNetworkLevelFailure(err, { timedOut })) {
                await dropUploadConnections(poisoned);
              }
            }
          }
        } finally {
          releaseSlot();
        }
        if (!failure) break;

        if (failure.code === "NO_SPEECH_DETECTED") {
          results[index] = SILENT_CHUNK;
          break;
        }

        if (jobSignal.aborted) throw createAbortError();
        if (collateral && teardownRefunds > 0) {
          teardownRefunds--;
          debugLogger.warn(`Chunk ${index} attempt ${attempt} killed by pool teardown, refunded`, {
            error: failure.message,
          });
          await abortableSleep(chunkRetryDelayMs(1), jobSignal);
          continue;
        }
        if (attempt >= CLOUD_CHUNK_MAX_ATTEMPTS || !(timedOut || isTransientChunkError(failure))) {
          throw failure;
        }
        debugLogger.warn(`Chunk ${index} attempt ${attempt} failed, retrying`, {
          error: failure.message,
          timedOut,
        });
        await abortableSleep(chunkRetryDelayMs(attempt), jobSignal);
        attempt++;
      }

      completedCount++;
      onProgress?.({
        stage: "transcribing",
        chunksTotal: totalChunks,
        chunksCompleted: completedCount,
      });
    };

    await Promise.all(
      chunkPaths.map((_, index) =>
        transcribeChunk(index).catch((err) => {
          // Only aborts the job itself caused, reported once below. A chunk's
          // own upload timeout also aborts, and that is a real failure.
          if (jobSignal.aborted && err.name === "AbortError") return;
          if (FATAL_CHUNK_CODES.has(err.code)) {
            fatalError ??= err;
            abortJob();
            return;
          }
          chunkFailures.push(err);
          debugLogger.warn(`Chunk ${index} failed`, { error: err.message, code: err.code });
        })
      )
    );

    if (signal?.aborted) {
      throw Object.assign(createAbortError("Upload cancelled"), { code: "UPLOAD_CANCELLED" });
    }
    if (fatalError) throw fatalError;

    const { responses, failedChunks: failed, silentChunks } = summarizeChunkResults(results);
    if (responses.length === 0) {
      if (silentChunks === totalChunks) {
        throw Object.assign(new Error("No speech detected in audio"), {
          code: "NO_SPEECH_DETECTED",
        });
      }
      // No piece reached OpenWhispr (no connection): worded as a short
      // recording's failure is, not as a lost-chunks error.
      const networkFailures = chunkFailures.map(asCloudNetworkError);
      if (networkFailures.length && networkFailures.every((err, i) => err !== chunkFailures[i])) {
        throw networkFailures.at(-1);
      }
      throw new Error("All chunks failed to transcribe");
    }

    if (failed / totalChunks > CLOUD_CHUNK_MAX_LOSS_RATIO) {
      throw Object.assign(new Error(`${failed} of ${totalChunks} audio segments were lost`), {
        code: "CHUNK_LOSS_EXCEEDED",
      });
    }

    const spans = chunkPaths.map((_, i) => {
      const start =
        Array.isArray(chunkOffsets) && Number.isFinite(chunkOffsets[i])
          ? chunkOffsets[i]
          : i * segmentDuration;
      const nextStart =
        Array.isArray(chunkOffsets) && Number.isFinite(chunkOffsets[i + 1])
          ? chunkOffsets[i + 1]
          : Number.isFinite(durationSeconds) && durationSeconds > start
            ? durationSeconds
            : start + segmentDuration;
      return { start, end: Math.max(start, nextStart) };
    });
    const text = assembleChunkTranscript(results, segmentDuration, durationSeconds, { spans });
    const segments = assembleChunkSegments(results, spans);
    return {
      text,
      ...(segments.length > 0 ? { segments } : {}),
      responses,
      lastResponse: responses[responses.length - 1],
      ...(failed > 0
        ? {
            warning: `${failed} of ${totalChunks} chunks failed`,
            failedChunks: failed,
            totalChunks,
          }
        : {}),
    };
  } finally {
    signal?.removeEventListener("abort", abortJob);
    try {
      fs.rmSync(chunkDir, { recursive: true, force: true });
    } catch (cleanupErr) {
      debugLogger.warn("Failed to cleanup chunk dir", { error: cleanupErr.message });
    }
  }
}

// Cleanup toast wording for replies the main-process providers reject; mirror
// TRUNCATED_/EMPTY_OUTPUT_MESSAGE_KEY in services/ai/chatRequestBody.ts (#2091).
const CLEANUP_TRUNCATED_MESSAGE_KEY = "hooks.audioRecording.errorDescriptions.cleanupTruncated";
const CLEANUP_EMPTY_REPLY_MESSAGE_KEY = "hooks.audioRecording.errorDescriptions.cleanupEmptyReply";

const {
  isMeetingFolderRef,
  resolveMeetingDestination,
  rememberMeetingDestination,
  meetingDestinationContext,
} = require("./meetingNotificationDestination");

// A replaced or revoked session must go quiet and drop what it holds: a commit
// would send its audio on, and a late final or socket error would land in the
// renderer as if it came from the live session.
function retireStreaming(streaming) {
  if (!streaming) return;
  streaming.onPartialTranscript = null;
  streaming.onFinalTranscript = null;
  streaming.onError = null;
  streaming.onSessionEnd = null;
  streaming.disconnect({ commit: false }).catch(() => {});
  if (streaming.cleanupAll) streaming.cleanupAll();
  else streaming.cleanupWarmConnection?.();
}

// The dictation's renderer hears of the revocation at once and falls back,
// rather than streaming into a closed session behind a frozen preview.
function retireProductStream(handlers, property) {
  if (property === "geminiStreaming" && handlers._geminiIdleTimer) {
    clearTimeout(handlers._geminiIdleTimer);
    handlers._geminiIdleTimer = null;
  }
  handlers[property]?.onError?.(new Error(i18nMain.t("common.policyTranscriptionRestricted")));
  retireStreaming(handlers[property]);
  handlers[property] = null;
  handlers._remoteStreamPolicies.delete(property);
}

function cancelWindowRequests(registry) {
  for (const win of BrowserWindow.getAllWindows()) registry.cancelSender(win.webContents.id);
}

// What both policy retirements end: a disallowed preview, product request or
// cloud request. `remoteStopped` also ends every request that leaves the device.
function abortDisallowedRequests(handlers, snapshot, remoteStopped = false) {
  const allowed = (channel, args, accountId = snapshot.accountId) =>
    runningOperationAllowed(snapshot, accountId, app.getVersion(), channel, args);
  if (!allowed("start-dictation-preview")) handlers._stopLocalDictationPreview?.();
  for (const [controller, operation] of handlers._productRequests ?? []) {
    if (
      (remoteStopped && operation.remote) ||
      !allowed(operation.channel, operation.args, operation.accountId)
    )
      controller.abort();
  }
  for (const [channel, registry] of [
    ["cloud-agent-stream-start", handlers._agentStreamRequests],
    ["cloud-reason", handlers._cloudReasonRequests],
    ["cloud-transcribe", handlers._cloudTranscriptionRequests],
  ]) {
    if (remoteStopped || !allowed(channel)) cancelWindowRequests(registry);
  }
}

// Always auto-cluster, as uploads do: a forced cluster count splits short
// utterances from long ones instead of one voice from another (#2021).
async function diarizeWithVoices(diarizationManager, wavPath) {
  const { resolveClusterThreshold } = require("./diarizationPolicy");
  const { PCM16_MONO_16K_BYTES_PER_SECOND } = require("./transcriptionTimeout");
  const durationSeconds = fs.statSync(wavPath).size / PCM16_MONO_16K_BYTES_PER_SECOND;
  const segments = await diarizationManager.diarize(wavPath, {
    threshold: resolveClusterThreshold(durationSeconds),
  });
  let centroids = new Map();
  try {
    centroids = await require("./speakerEmbeddings").extractClusterCentroids(wavPath, segments);
  } catch (error) {
    debugLogger.warn("Speaker voices unavailable; clusters are not merged by voice", {
      error: error.message,
    });
  }
  return { segments, centroids };
}

class IPCHandlers {
  constructor(managers) {
    this.environmentManager = managers.environmentManager;
    this.databaseManager = managers.databaseManager;
    this.clipboardManager = managers.clipboardManager;
    this.whisperManager = managers.whisperManager;
    this.parakeetManager = managers.parakeetManager;
    const localModelManager = require("./modelManagerBridge").default;
    this._initLocalModelPolicy(localModelManager);
    this._pendingLlamaReload = null;
    if (localModelManager?.serverManager) {
      localModelManager.serverManager.onGpuFallback = ({ reason }) => {
        this._recordLlamaGpuFailure(reason);
      };
    }
    this.dictationCleanupPrewarm = createLocalCleanupPrewarm(localModelManager);
    this._syncedLocalCleanup = { model: null, prompt: undefined };
    this.dictationSpeechPrewarm = createLocalSpeechPrewarm({
      parakeetManager: this.parakeetManager,
      whisperManager: this.whisperManager,
      startWhisper: (model, vadContext = "dictation") => {
        const vadOptions = this._resolveWhisperVadOptions(vadContext);
        const vadEnabled = vadOptions.vadEnabled === true;
        return this.whisperManager.startServer(model, {
          ...this.whisperManager.resolveGpuStartOptions(),
          vadEnabled,
          vadModelPath: vadEnabled ? this.whisperManager.getVadModelPath() : null,
          vadConfig: vadOptions.vadConfig || null,
        });
      },
    });

    this.diarizationManager = managers.diarizationManager;
    this.windowManager = managers.windowManager;
    this.updateManager = managers.updateManager;
    this.windowsKeyManager = managers.windowsKeyManager;
    this.linuxKeyManager = managers.linuxKeyManager;
    this.textEditMonitor = managers.textEditMonitor;
    this.selectionManager = managers.selectionManager;
    this.getTrayManager = managers.getTrayManager;
    this.whisperCudaManager = managers.whisperCudaManager;
    this.whisperVulkanManager = managers.whisperVulkanManager;
    this.googleCalendarManager = managers.googleCalendarManager;
    this.connectorManager = managers.connectorManager;
    this.microsoftCalendarManager = managers.microsoftCalendarManager;
    this.appleCalendarManager = managers.appleCalendarManager;
    this.meetingDetectionEngine = managers.meetingDetectionEngine;
    this.managedMeetingPolicy = managers.managedMeetingPolicy;
    this.managedDevicePolicy = managers.managedDevicePolicy;
    this.meetingAuditLog = managers.meetingAuditLog;
    this._remoteProductRetirement = new AbortController();
    this.audioTapManager = managers.audioTapManager;
    this.linuxPortalAudioManager = managers.linuxPortalAudioManager;
    this.windowsLoopbackAudioManager = managers.windowsLoopbackAudioManager;
    this.meetingAecManager = managers.meetingAecManager;
    this.getSemanticSearch = managers.getSemanticSearch;
    this.oauthProtocolRegistered = managers.oauthProtocolRegistered === true;
    this.oauthProtocol = managers.oauthProtocol || "openwhispr";
    this.sessionId = crypto.randomUUID();
    // requestId -> AbortControllers for in-flight audio-upload work (cloud
    // upload, bring-your-own-key upload, or local transcription + diarization
    // sharing one id), so a cancel can abort the exact job.
    this._uploadCancelRegistry = createUploadCancelRegistry();
    this._agentStreamRequests = new AgentStreamRequestRegistry();
    this._cloudReasonRequests = new AgentStreamRequestRegistry();
    this._cloudTranscriptionRequests = new AgentStreamRequestRegistry();
    this._enterpriseReasoningRequests = new AgentStreamRequestRegistry();
    this._anthropicReasoningRequests = new AgentStreamRequestRegistry();
    this._calendarAuthorizationRequests = new AgentStreamRequestRegistry();
    // webContents id -> its release listener, for renderers holding the mic open.
    this._micHoldSenders = new Map();
    this.assemblyAiStreaming = null;
    this.deepgramStreaming = null;
    this.geminiStreaming = null;
    this.cortiStreaming = null;
    this._dictationStreaming = null;
    this._dictationConnectPromise = null;
    this._dictationIdleTimer = null;
    this._geminiIdleTimer = null;
    this._dictationPreviewEnabled = false;
    this._meetingMicStreaming = null;
    this._meetingSystemStreaming = null;
    this._hotkeyCaptureMode = false;
    this._autoLearnEnabled = true; // Default on, synced from renderer
    this._autoLearnDebounceTimer = null;
    this._autoLearnLatestData = null;
    this._sharedDictionaryHints = { space: [], workspace: [] };
    this._dictionaryHotwordHints = null;
    this.parakeetManager.setDictionaryProvider(() => this._getDictionaryHotwords());
    this._textEditHandler = null;
    this._onboardingDemoSession = null;
    this.audioStorageManager = new AudioStorageManager();
    this.skillLibrary = new SkillLibrary({
      userDataDir: app.getPath("userData"),
      database: this.databaseManager,
      recommendedDir: path.join(__dirname, "skills", "recommended"),
    });
    this.localModelDownloadStatus = new LocalModelDownloadStatus();
    this._retentionCleanupInterval = null;
    this._retentionSettings = { ...DEFAULT_RETENTION_SETTINGS }; // Synced from renderer
    this._retentionSettingsSynced = false;
    this._captureRetentionDays = null;
    this._granolaImportPending = null;
    this._granolaImportRequest = 0;
    this._unifiedImportPending = null;
    this._unifiedImportRequest = 0;
    this._analyticsHistoryBackfillPromise = null;
    this.speakerDiarizationEnabled = true;
    // Default for the saved process-detection toggle. The engine keeps both detectors
    // off until the renderer syncs (see meetingDetectionPreferencePolicy.js).
    this.meetingProcessDetection = true;
    this.activeMeetingSpeakerConfig = null;
    // Diarization session id → { noteId, ceiling }: speaker ids a stopped session's
    // diarization may still write to its note (see _resolveMeetingSpeakerIndexBase).
    this._diarizationSpeakerReservations = new Map();
    this._diarizationClusterDurationsByNote = new Map();
    this.whisperVadSettings = {
      dictationSileroEnabled: false,
      noteRecordingSileroEnabled: true,
      meetingSileroEnabled: true,
      ...DEFAULT_WHISPER_VAD_CONFIG,
    };
    liveSpeakerIdentifier.setDiarizationManager(this.diarizationManager);
    this._setupTextEditMonitor();
    this._setupRetentionCleanup();
    this._logDetectedGpus();
    // Warm the OS default mic answer before the first hotkey press (~2s on Windows).
    resolveSystemDefaultMicrophone();
    this.setupHandlers();
    // Lives for the app's lifetime; IPCHandlers has no teardown path.
    tokenStore.subscribe((state) => this._handleAuthTokenChange(state));

    if (this.whisperManager?.serverManager) {
      this._attachWhisperServerListeners(this.whisperManager.serverManager);
    }
  }

  createFolderWithEffects(name, spaceId, parentFolderId, destination) {
    const result = this.databaseManager.createFolder(name, spaceId, parentFolderId, destination);
    if (result?.success && result?.folder) {
      setImmediate(() => {
        broadcastToWindows("folder-created", result.folder);
        this.noteFiles.ensureFolder(result.folder.id);
      });
    }
    return result;
  }

  getMeetingNotificationDestination(owner) {
    if (!this.windowManager.isMeetingNotificationOwner(owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    try {
      const context = meetingDestinationContext(
        this.databaseManager,
        owner,
        this.windowManager.meetingRecentDestinations
      );
      this.windowManager.meetingRecentDestinations = context.recentDestinations;
      return { success: true, value: context };
    } catch (error) {
      return {
        success: false,
        code: error.code === "NOTE_UNAVAILABLE" ? error.code : "FOLDERS_UNAVAILABLE",
      };
    }
  }

  selectMeetingNotificationFolder(owner, ref) {
    const result = this.getMeetingNotificationDestination(owner);
    if (!result.success) return result;
    if (result.value.existingNote)
      return { success: false, code: "LINKED_NOTE_CHANGED", context: result.value };
    if (!isMeetingFolderRef(ref)) return { success: false, code: "INVALID_REQUEST" };
    const folder = result.value.folders.find(
      (f) => f.id === ref.folderId && f.space_id === ref.spaceId
    );
    if (!folder) return { success: false, code: "FOLDER_UNAVAILABLE" };
    owner.selectedDestination = { folderId: folder.id, spaceId: folder.space_id };
    this.windowManager.meetingRecentDestinations = rememberMeetingDestination(
      this.windowManager.meetingRecentDestinations,
      owner.selectedDestination
    );
    return {
      success: true,
      value: {
        ...result.value,
        selectedDestination: owner.selectedDestination,
        recentDestinations: this.windowManager.meetingRecentDestinations,
      },
    };
  }

  createMeetingNotificationFolder(owner, request) {
    if (!this.windowManager.isMeetingNotificationOwner(owner))
      return { success: false, code: "STALE_NOTIFICATION" };
    if (
      !request ||
      typeof request.requestId !== "string" ||
      !request.requestId.trim() ||
      request.requestId.length > 128 ||
      typeof request.name !== "string" ||
      !Number.isSafeInteger(request.spaceId) ||
      request.spaceId <= 0
    )
      return { success: false, code: "INVALID_REQUEST" };
    const name = request.name.trim();
    if (!name) return { success: false, code: "FOLDER_NAME_REQUIRED" };
    const cached = owner.createRequests.get(request.requestId);
    if (cached && (cached.name !== name || cached.spaceId !== request.spaceId))
      return { success: false, code: "INVALID_REQUEST" };
    // Bound per-prompt retry bookkeeping. Successful IDs stay stable for the prompt's lifetime.
    if (!cached && owner.createRequests.size >= 32)
      return { success: false, code: "INVALID_REQUEST" };
    const contextResult = this.getMeetingNotificationDestination(owner);
    if (!contextResult.success) return contextResult;
    if (contextResult.value.existingNote)
      return { success: false, code: "LINKED_NOTE_CHANGED", context: contextResult.value };
    if (!contextResult.value.spaces.some((space) => space.id === request.spaceId))
      return { success: false, code: "SPACE_UNAVAILABLE" };
    try {
      let ref = cached?.ref;
      if (ref) {
        if (!resolveMeetingDestination(this.databaseManager, ref))
          return { success: false, code: "FOLDER_UNAVAILABLE" };
      } else {
        const result = this.createFolderWithEffects(name, request.spaceId);
        if (!result?.success || !result.folder)
          return {
            success: false,
            code:
              result?.error === "A folder with that name already exists"
                ? "FOLDER_NAME_TAKEN"
                : result?.error === "Space not found"
                  ? "SPACE_UNAVAILABLE"
                  : "CREATE_FAILED",
          };
        ref = { folderId: result.folder.id, spaceId: result.folder.space_id };
        owner.createRequests.set(request.requestId, { name, spaceId: request.spaceId, ref });
        this.windowManager.sendToControlPanel("meeting-notification-folder-created", {
          folderId: ref.folderId,
        });
      }
      const refreshed = this.getMeetingNotificationDestination(owner);
      return refreshed.success
        ? { success: true, value: { ...refreshed.value, createdFolder: ref } }
        : refreshed;
    } catch {
      return { success: false, code: "CREATE_FAILED" };
    }
  }

  // Every window caches the dictionary and snippets in its store and in
  // localStorage, and a whole-list save writes that cache back. After an
  // account switch the cache must hold the new account's lists, or the next
  // save would copy the previous account's words into this one.
  // The account the database scopes rows by, and whose rows are in view. The
  // credential scope broadcast says neither: it stays quiet on a token rotation,
  // and it is null on any sign-out, even when the device's only account stays
  // in view.
  _broadcastDatabaseAccountScope() {
    broadcastToWindows("database-account-scope-changed", this.databaseManager.getAccountScope());
  }

  _broadcastAccountScopedSettings() {
    try {
      broadcastToWindows("dictionary-updated", this.databaseManager.getDictionary());
      broadcastToWindows("snippets-updated", this.databaseManager.getSnippets());
    } catch (error) {
      debugLogger.error(
        "Failed to broadcast account-scoped dictionary and snippets",
        { error: error.message },
        "database"
      );
    }
  }

  _initLocalModelPolicy(localLlmManager) {
    this._authTokenHeld = Boolean(tokenStore.get());
    const { createLocalModelPolicyGate } = require("./localModelPolicyGate");
    const localServers = [
      [
        "transcription",
        this.whisperManager.serverManager,
        () =>
          this.whisperManager.serverManager.localModelIdForPath?.(
            this.whisperManager.serverManager.modelPath
          ),
      ],
      [
        "transcription",
        this.parakeetManager.serverManager.wsServer,
        () =>
          this.parakeetManager.serverManager.wsServer.modelName ||
          this.parakeetManager.serverManager.wsServer.starting?.modelName,
      ],
      [
        "transcription",
        this.parakeetManager.serverManager.coreMlServer,
        () =>
          this.parakeetManager.serverManager.coreMlServer.modelName ||
          this.parakeetManager.serverManager.coreMlServer.starting?.modelName,
      ],
      [
        "transcription",
        this.parakeetManager.serverManager.cohereOnnxServer,
        () =>
          this.parakeetManager.serverManager.cohereOnnxServer.modelName ||
          this.parakeetManager.serverManager.cohereOnnxServer.starting?.modelName,
      ],
      [
        "llm",
        localLlmManager.serverManager,
        () =>
          localLlmManager.serverManager.localModelIdForPath?.(
            localLlmManager.serverManager.modelPath
          ),
      ],
    ].filter(([, server]) => Boolean(server));
    this._localModelPolicy = createLocalModelPolicyGate({
      getPolicy: (options) =>
        this.refreshEffectivePolicy?.(undefined, options) ?? { success: false },
      getHeldPolicy: () =>
        this.refreshEffectivePolicy?.(undefined, { held: true }) ?? { success: false },
      getIdentity: () => tokenStore.getState().generation,
      getAppVersion: () => app.getVersion(),
      isSnapshotCurrent: (snapshot) =>
        snapshot?.accountId === undefined ||
        snapshot.accountId === this.databaseManager.activeAccountId,
      onChange: () => {
        for (const [scope, server, modelId] of localServers) {
          if (server.isRemote || !modelId()) continue;
          const denied = this._localModelPolicy.activeFailure(scope, modelId());
          if (denied) {
            void server.stop().catch((error) =>
              debugLogger.warn("Could not stop policy-blocked local server", {
                error: error.message,
              })
            );
          }
        }
        if (this._activeLocalMeetingLease) {
          try {
            this._localModelPolicy.assertCurrent(this._activeLocalMeetingLease);
          } catch (error) {
            // cancelJobs' abort: its callers stop the meeting themselves, as an account change.
            // Anything that isn't the policy's refusal is not the organization's either.
            if (isLocalModelPolicyRefusal(error) && error.code !== "POLICY_UNRESOLVABLE")
              this._stopMeetingForPolicy?.(error.code);
          }
        }
      },
    });
    for (const manager of [
      this.whisperManager,
      this.parakeetManager,
      this.parakeetManager.serverManager,
      localLlmManager,
      ...localServers.map(([, server]) => server),
    ]) {
      if (manager) manager.localModelPolicy = this._localModelPolicy;
    }
    const samePath = (actual, expected) =>
      typeof actual === "string" && path.resolve(actual) === path.resolve(expected);
    // Retired models included: a server started before a retirement keeps serving.
    this.whisperManager.serverManager.localModelIdForPath = (modelPath) =>
      listRunnableLocalModels("whisperModels").find(([id]) =>
        samePath(modelPath, this.whisperManager.getModelPath(id))
      )?.[0];
    this.parakeetManager.serverManager.wsServer.localModelIdForPath = (modelPath, id) =>
      getRunnableSpeechModel("parakeetModels", id) &&
      samePath(modelPath, this.parakeetManager.getModelPath(id))
        ? id
        : undefined;
    localLlmManager.serverManager.localModelIdForPath = (modelPath) =>
      listRunnableLocalModels("localProviders").find(
        ([, model]) =>
          model.fileName &&
          samePath(modelPath, path.join(localLlmManager.getModelsDir(), model.fileName))
      )?.[0];
  }

  // Called once a cookie session has had its bearer migration: before that, a
  // session with no bearer would read as a proven guest.
  loadLocalModelPolicy() {
    void this._localModelPolicy.resolve().catch(() => {});
  }

  _handleAuthTokenChange({ generation, token }) {
    this._meetingAdmission?.cancelPending();
    this._cancelCalendarAuthorizations();
    // A new bearer may belong to another account, so its policy is fetched
    // before new work; only a sign-out ends the work already running. A real
    // account switch is cancelled once set-active-account-scope learns it.
    // Clearing a session that never existed changes no one's identity, so a
    // guest's running work carries on.
    const provenGuest =
      this._authTokenHeld === false && typeof this.databaseManager.activeAccountId !== "string";
    this._authTokenHeld = Boolean(token);
    if (token) {
      this._localModelPolicy?.invalidate();
      this._audioFeaturePolicy?.invalidate();
    } else {
      if (!provenGuest) this._localModelPolicy?.cancelJobs();
      this._audioFeaturePolicy?.invalidate();
      if (!provenGuest) {
        this._audioFeaturePolicy?.cancelJobs();
        this._stopMeetingForPolicy?.("accountChanged");
      }
    }
    this.windowManager.retireMeetingNotificationScope();
    // Like the jobs above, enterprise audio outlives a token rotation; a
    // different account or workspace retires it once it is learned.
    if (!token) {
      if (!provenGuest) this._retireAccountProductStreams?.(this.databaseManager.activeAccountId);
      if (!provenGuest) {
        this.windowManager.annotateWindow?.dismiss();
        this.windowManager.annotateWindow?.clearAttachedCapture();
      }
      this._retireEnterpriseAudio?.(false, "accountChanged");
      this._enterpriseAudioOwner = null;
    }
    this._enterpriseAudioBinding = null;
    this._enterpriseAudioScope = null;
    this._enterpriseAudioScopeRevision = (this._enterpriseAudioScopeRevision ?? 0) + 1;
    this.enterpriseIdentityManager?.clear({ preserveActiveStreams: Boolean(token) });
    if (!token) {
      this._activeAccountSessionStartGeneration = generation;
      const scopeChanged = this.databaseManager.activeAccountId !== null;
      this._noteFilesSync?.flushSync();
      this.databaseManager.setActiveAccountId(null);
      this.databaseManager.ensureAccountDefaultFolders();
      this._flushAccountRepairMirrors();
      if (scopeChanged) this._noteFilesSync?.accountChanged();
      this._clearDictionaryHotwordHints();
      accountScopeBinding.clear();
      broadcastToWindows("active-account-scope-changed", null);
      this._broadcastDatabaseAccountScope();
      if (scopeChanged) this._broadcastAccountScopedSettings();
      // As set-active-account-scope does: a connect can't outlive its account.
      this.connectorManager?.accountChanged();
      if (scopeChanged) this._calendarAccountsChanged();
    }
    this.updateManager?.invalidatePolicy();
    const effectivePolicy = this.effectivePolicyManager?.invalidate();
    // Signed out is a guest, whose verdict (the device's policy, if any) is known.
    if (!token) this._localModelPolicy?.invalidate(effectivePolicy);
    void this.updateManager?.refreshPolicy();
    void this.refreshEffectivePolicy?.();
    broadcastToWindows("auth-token-state-changed", {
      generation,
      hasToken: Boolean(token),
    });
    // A sign-out or another account changes whose login shows.
    void this.connectorManager?.notifyStatusChanged();
  }

  // A failed claim leaves the notes where they were, visible signed out, and
  // must not stop the sign-in that runs it.
  _claimSignedOutPrivateNotes() {
    try {
      const claimed = this.databaseManager.claimSignedOutPrivateNotes();
      if (claimed.notes > 0 || claimed.folders > 0) this.notifyVectorChanges();
      if (claimed.notes > 0) {
        this.noteFiles.notesMoved();
        broadcastToWindows("device-notes-changed");
      }
      return true;
    } catch (error) {
      debugLogger.error(
        "Claiming signed-out private notes at sign-in failed",
        { error: error.message },
        "database"
      );
      return false;
    }
  }

  // Google and Microsoft calendar logins are per account: the previous
  // account's stop syncing and leave every window, and this one's take over.
  // Apple Calendar is the device's and carries on.
  _calendarAccountsChanged({ retryOnly = false } = {}) {
    const managers = retryOnly
      ? this._pendingCalendarReloads
      : [this.googleCalendarManager, this.microsoftCalendarManager];
    if (!managers?.length) return;
    this._pendingCalendarReloads = [];
    for (const manager of managers) {
      try {
        manager?.accountChanged?.();
      } catch (error) {
        this._pendingCalendarReloads.push(manager);
        debugLogger.error(
          "Switching calendar logins to the new account failed",
          { error: error.message },
          "calendar"
        );
      }
    }
  }

  // A failed claim leaves the logins with the signed-out view and must not
  // stop the sign-in that runs it.
  _claimSignedOutCalendarLogins() {
    try {
      this._calendarClaimPending = false;
      return this.databaseManager.claimSignedOutCalendarLogins() > 0;
    } catch (error) {
      this._calendarClaimPending = true;
      debugLogger.error(
        "Claiming signed-out calendar logins at sign-in failed",
        { error: error.message },
        "calendar"
      );
      return false;
    }
  }

  _cancelCalendarAuthorizations() {
    for (const senderId of this._calendarAuthorizationRequests?.requestsBySender.keys() ?? []) {
      this._calendarAuthorizationRequests.cancelSender(senderId);
    }
  }

  // Reconstructing counters from the transcripts already on disk records exactly
  // what "keep local history" turns off, so it answers to the same switch the
  // live path checks in audioManager.saveTranscription. The main process boots
  // with defaults rather than the user's choice, so an unsynced setting is not
  // consent either -- the renderer's first sync is what starts this (#1370).
  _canReconstructAnalyticsHistory() {
    return this._retentionSettingsSynced && this._retentionSettings.dataRetentionEnabled;
  }

  /** Whether a signed-in account is bound to this install. */
  _hasActiveAccountScope() {
    return Boolean(accountScopeBinding.read());
  }

  // The switch alone is not enough to start: a managed workspace can force local
  // history off, and that policy arrives over the network while this scan takes
  // milliseconds, so the renderer reports the permissive personal default until
  // it lands. Waiting for the real answer is only possible where there is one --
  // signed out the policy store stays idle forever and the user's own preference
  // is the only authority there is. Mid-scan arrival needs no separate check:
  // a policy that resolves "always_off" flips the switch, which the loop reads.
  _mayStartAnalyticsHistoryReconstruction() {
    if (!this._canReconstructAnalyticsHistory()) return false;
    if (this._retentionSettings.localHistoryPolicyResolved === true) return true;
    return !this._hasActiveAccountScope();
  }

  // Reconciliation is best-effort. Analytics reads await it so later-eligible
  // history shows up before the numbers are read, which means a failure here
  // must never fail the read itself: a broken scan would otherwise blank an
  // Insights summary that SQLite could have answered perfectly well.
  async _ensureAnalyticsHistoryBackfilled() {
    if (!this._mayStartAnalyticsHistoryReconstruction()) return { inserted: 0, scanned: 0 };
    if (this._analyticsHistoryBackfillPromise) return this._analyticsHistoryBackfillPromise;
    // The failure is absorbed inside this promise rather than around the
    // creator's await, because callers that join an in-flight pass are handed
    // this promise directly and would otherwise receive the raw rejection --
    // which is every analytics read that arrives while the startup pass is
    // still scanning.
    const backfillPromise = (async () => {
      let inserted = 0;
      let scanned = 0;
      let skipped = 0;
      let stoppedEarly = false;
      const state = this.databaseManager.getAnalyticsHistoryBackfillState(
        ANALYTICS_HISTORY_BACKFILL_VERSION
      );
      if (state.scannedThroughId >= state.targetId) return { inserted, scanned };
      while (true) {
        // The database reads its persisted cursor again for every batch. An
        // older row made eligible while this pass yields can move that cursor
        // backward without being overwritten by stale in-memory progress.
        const batch = this.databaseManager.backfillAnalyticsHistoryBatch({
          throughId: state.targetId,
          checkpointVersion: ANALYTICS_HISTORY_BACKFILL_VERSION,
        });
        inserted += batch.inserted;
        scanned += batch.scanned;
        skipped += batch.skipped;
        if (batch.complete) break;
        await new Promise((resolve) => setImmediate(resolve));
        // The switch can be turned off while this pass yields -- by the user, or
        // by a managed policy that resolved after the renderer's first sync sent
        // the personal default. Re-reading it here stops the scan at the next
        // batch boundary instead of mining the rest of a history the user has
        // just opted out of.
        if (!this._canReconstructAnalyticsHistory()) {
          stoppedEarly = true;
          break;
        }
      }
      if (inserted > 0) broadcastToWindows("analytics-changed");
      if (scanned > 0) {
        debugLogger.info(
          stoppedEarly
            ? "Analytics history backfill stopped: local history was turned off mid-scan"
            : "Analytics history backfill complete",
          { inserted, skipped, scanned },
          "analytics"
        );
      }
      return { inserted, scanned };
    })().catch((error) => {
      debugLogger.error("Analytics history backfill failed", { error: error.message }, "analytics");
      return { inserted: 0, scanned: 0 };
    });
    this._analyticsHistoryBackfillPromise = backfillPromise;
    // Cleared after the assignment above, never inside the pass: a scan that
    // finishes without ever awaiting would otherwise strand its own resolved
    // promise here and every later read would join a pass that already ended.
    void backfillPromise.then(() => {
      if (this._analyticsHistoryBackfillPromise === backfillPromise) {
        this._analyticsHistoryBackfillPromise = null;
      }
    });
    return backfillPromise;
  }

  // The dictation slot reports its own changes from the renderer. Slots
  // registered through IPC have to announce theirs here so macOS can re-derive
  // which keys the native Globe listener owns.
  _notifyHotkeyChanged(hotkey) {
    ipcMain.emit("hotkey-changed", null, hotkey);
  }

  _releaseMicHold(sender) {
    const release = this._micHoldSenders.get(sender.id);
    if (!release) return;
    this._micHoldSenders.delete(sender.id);
    sender.off("destroyed", release);
    sender.off("did-finish-load", release);
    this.meetingDetectionEngine?.setMicWarmHold(this._micHoldSenders.size > 0);
  }

  _getWhisperVadSettings() {
    const current = this.whisperVadSettings || {};
    return {
      dictationSileroEnabled: current.dictationSileroEnabled === true,
      noteRecordingSileroEnabled: current.noteRecordingSileroEnabled !== false,
      meetingSileroEnabled: current.meetingSileroEnabled !== false,
      ...sanitizeWhisperVadConfig(current),
    };
  }

  _updateNativeModelDownloadStatus(modelType, modelId, progressData) {
    if (progressData.type === "complete") {
      return this.localModelDownloadStatus.finish(modelType, modelId);
    }

    if (progressData.type === "installing" || progressData.type === "verifying") {
      return this.localModelDownloadStatus.update(modelType, modelId, {
        phase: progressData.type,
        progress: progressData.percentage ?? 100,
      });
    }

    return this.localModelDownloadStatus.update(modelType, modelId, {
      phase: "downloading",
      progress: progressData.percentage || 0,
      downloadedBytes: progressData.downloaded_bytes || 0,
      totalBytes: progressData.total_bytes || 0,
    });
  }

  _setWhisperVadSettings(update = {}) {
    const ALLOWED_KEYS = new Set([
      "dictationSileroEnabled",
      "noteRecordingSileroEnabled",
      "meetingSileroEnabled",
      ...Object.keys(require("../constants/whisperVad.json").DEFAULTS),
    ]);
    const filtered = {};
    for (const [k, v] of Object.entries(update)) {
      if (ALLOWED_KEYS.has(k)) filtered[k] = v;
    }
    this.whisperVadSettings = { ...this._getWhisperVadSettings(), ...filtered };
    return this._getWhisperVadSettings();
  }

  // Shared by the upload IPC handler and the CLI bridge. `filePath` must
  // already have passed resolveAllowedAudioPath (or approveAudioPath).
  async transcribeLocalFile(filePath, options = {}) {
    void this.refreshEffectivePolicy();
    if (
      !productOperationAllowed(
        this.effectivePolicyManager.getCurrent(),
        app.getVersion(),
        "transcribe-audio-file"
      )
    )
      return policyBlockedFailure(this.effectivePolicyManager.getCurrent());
    const controller = new AbortController();
    this._productRequests.set(controller, {
      channel: "transcribe-audio-file",
      args: [],
      remote: false,
    });
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    try {
      signal.throwIfAborted();
      const audioBuffer = fs.readFileSync(filePath);
      const result = isSherpaLocalProvider(options.provider)
        ? await this.parakeetManager.transcribeLocalParakeet(audioBuffer, {
            includeTimings: false,
            ...options,
            signal,
          })
        : await transcribeWithDictionary(
            this.whisperManager,
            audioBuffer,
            { ...options, ...this._resolveWhisperVadOptions("noteRecording"), signal },
            this._getDictionaryTiers()
          );
      return controller.signal.aborted
        ? policyBlockedFailure(this.effectivePolicyManager.getCurrent())
        : result;
    } catch (error) {
      if (controller.signal.aborted)
        return policyBlockedFailure(this.effectivePolicyManager.getCurrent());
      throw error;
    } finally {
      this._productRequests.delete(controller);
    }
  }

  approveAudioPath(filePath) {
    approveAudioPath(filePath);
  }

  listLocalTranscriptionModels() {
    return listLocalTranscriptionModels({
      whisperManager: this.whisperManager,
      parakeetManager: this.parakeetManager,
    });
  }

  listLocalCleanupModels() {
    const modelManager = require("./modelManagerBridge").default;
    return listLocalCleanupModels({ modelManager });
  }

  async cleanupLocalTranscript(text, options = {}) {
    void this.refreshEffectivePolicy();
    if (
      !productOperationAllowed(
        this.effectivePolicyManager.getCurrent(),
        app.getVersion(),
        "process-local-reasoning"
      )
    )
      throw Object.assign(
        new Error(policyBlockedFailure(this.effectivePolicyManager.getCurrent()).error),
        {
          code: "DEVICE_POLICY_BLOCKED",
        }
      );
    const controller = new AbortController();
    this._productRequests.set(controller, {
      channel: "process-local-reasoning",
      args: [],
      remote: false,
    });
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    try {
      signal.throwIfAborted();
      const LocalReasoningService = require("../services/localReasoningBridge").default;
      const dictionaryWords = this.databaseManager?.getDictionary?.() ?? [];
      const result = await cleanupLocalTranscript(text, {
        model: options.model,
        language: options.language,
        dictionaryWords,
        syncedModelId: this._syncedLocalCleanup?.model ?? null,
        syncedPrompt: this._syncedLocalCleanup?.prompt,
        reasoningService: LocalReasoningService,
        signal,
      });
      if (controller.signal.aborted) {
        throw Object.assign(
          new Error(policyBlockedFailure(this.effectivePolicyManager.getCurrent()).error),
          { code: "DEVICE_POLICY_BLOCKED" }
        );
      }
      return result;
    } catch (error) {
      if (controller.signal.aborted) {
        throw Object.assign(
          new Error(policyBlockedFailure(this.effectivePolicyManager.getCurrent()).error),
          { code: "DEVICE_POLICY_BLOCKED" }
        );
      }
      throw error;
    } finally {
      this._productRequests.delete(controller);
    }
  }

  _resolveWhisperVadOptions(context) {
    const settings = this._getWhisperVadSettings();
    const {
      dictationSileroEnabled,
      noteRecordingSileroEnabled,
      meetingSileroEnabled,
      ...vadConfig
    } = settings;
    return {
      vadEnabled: resolveContextSileroEnabled(settings, context),
      vadConfig,
    };
  }

  // Note writes are journaled by SQLite triggers (pending_vector_changes); this
  // only wakes an active semantic index to drain them.
  notifyVectorChanges() {
    this.getSemanticSearch?.()?.notifyChanges();
  }

  get noteFiles() {
    this._noteFilesSync ??= createNoteFilesSync({
      getDatabase: () => this.databaseManager,
      getSpeakerMappings: (noteId) => mirrorSpeakerMappings(this.databaseManager.db, noteId),
    });
    return this._noteFilesSync;
  }

  _asyncMirrorWrite(note) {
    this.noteFiles.writeNote(note);
  }

  _flushAccountRepairMirrors() {
    const { noteFiles } = this;
    if (!noteFiles.enabled) return;
    noteFiles.queueAccountRepairNotes();
    noteFiles.containersChanged();
  }

  _captureMirrorDeletionNotes(filter) {
    if (!this.noteFiles.enabled) return new Map();
    const notes =
      filter.id !== undefined
        ? this.databaseManager.getNotesForMirror([filter.id])
        : this.databaseManager.getNotesForMirrorDeletion(filter);
    return new Map(
      notes.map((note) => [
        note.id,
        {
          note,
          speakerMappings: filter.remoteDeletionConfirmed
            ? mirrorSpeakerMappings(this.databaseManager.db, note.id)
            : this._buildSpeakerMappings(note.id),
        },
      ])
    );
  }

  _asyncMirrorDelete(noteId, snapshots) {
    const snapshot = snapshots?.get(noteId);
    this.noteFiles.deleteNote(noteId, snapshot?.note, snapshot?.speakerMappings);
  }

  // A deleted folder's files go by note id, not with its directory: another
  // account's folder can share that directory, and so can files of the user's.
  // Other accounts' notes were released to the space root, so they're rewritten.
  _mirrorRemovedFolder({ noteIds = [], relocatedNotes = [] }, snapshots) {
    const removedIds = new Set(noteIds);
    // Local folder deletes also erase tombstones omitted from the live-note result.
    const otherIds = [...(snapshots?.keys() ?? [])].filter((noteId) => !removedIds.has(noteId));
    if (otherIds.length > 0) {
      const existingIds = new Set(this.databaseManager.getExistingNoteIds(otherIds));
      for (const noteId of otherIds) if (!existingIds.has(noteId)) removedIds.add(noteId);
    }
    for (const noteId of removedIds) this._asyncMirrorDelete(noteId, snapshots);
    for (const note of relocatedNotes) {
      if (!note.deleted_at) this._asyncMirrorWrite(note);
    }
    this.noteFiles.containersChanged();
  }

  // Deleting a folder deletes its subfolders, and their notes, with it.
  _captureSubfolderDeletionNotes(folderId, snapshots) {
    if (!this.noteFiles.enabled) return;
    for (const subfolder of this.databaseManager.getSubfolders(folderId)) {
      const subfolderSnapshots = this._captureMirrorDeletionNotes({ folder_id: subfolder.id });
      for (const [noteId, snapshot] of subfolderSnapshots) snapshots.set(noteId, snapshot);
    }
  }

  _buildSpeakerMappings(noteId) {
    const arr = this.databaseManager.getSpeakerMappings(noteId);
    const map = {};
    for (const m of arr) {
      map[m.speaker_id] = m.display_name;
    }
    return map;
  }

  _parseNonSelfParticipants(participantsJson) {
    if (!participantsJson) return [];
    let participants;
    try {
      participants = JSON.parse(participantsJson);
    } catch (_) {
      return [];
    }
    if (!Array.isArray(participants) || participants.length === 0) return [];
    const googleEmails = new Set(
      this.databaseManager.getGoogleAccounts().map((a) => a.email.toLowerCase())
    );
    // Rooms aren't speakers; notes linked before rooms were left out may hold them.
    return participants.filter(
      (p) =>
        p &&
        p.self !== true &&
        p.resource !== true &&
        !googleEmails.has((p.email || "").toLowerCase())
    );
  }

  _getNoteNonSelfParticipants(noteId) {
    if (!noteId) return [];
    try {
      const note = this.databaseManager.getNote(noteId);
      return this._parseNonSelfParticipants(note?.participants);
    } catch (_) {
      return [];
    }
  }

  _resolveOneOnOneOtherParticipant(note) {
    // A manually expanded meeting can have guests missing from its calendar roster.
    if (normalizeStoredSpeakerCount(note?.expected_speaker_count) > 2) return null;
    const others = this._parseNonSelfParticipants(note?.participants);
    if (others.length !== 1) return null;
    const displayName = others[0].displayName || others[0].email;
    if (!displayName) return null;
    const email = (others[0].email || "").toLowerCase().trim() || null;
    return { displayName, email };
  }

  _noteExpectedSpeakerCountOrNull(note) {
    const stored = normalizeStoredSpeakerCount(note?.expected_speaker_count);
    if (stored != null) {
      return stored;
    }
    const others = this._parseNonSelfParticipants(note?.participants).length;
    if (others > 0) {
      return Math.min(others + 1, MAX_SPEAKER_COUNT);
    }
    return null;
  }

  // A note with neither a stored count nor attendees starts in automatic mode:
  // `expectedCount` is then only the number the stepper shows.
  _resolveInitialMeetingSpeakerConfig(noteId) {
    let note = null;
    if (noteId != null) {
      try {
        note = this.databaseManager.getNote(noteId);
      } catch (_) {
        note = null;
      }
    }
    const enabled = this.speakerDiarizationEnabled !== false;
    const noteCount = this._noteExpectedSpeakerCountOrNull(note);
    return {
      enabled,
      expectedCount: noteCount ?? DEFAULT_EXPECTED_SPEAKER_COUNT,
      auto: noteCount == null,
    };
  }

  _getConfirmedLiveSpeakerCount() {
    return (
      this._getActiveLiveConfirmedSpeakerCount?.() ??
      liveSpeakerIdentifier.getConfirmedSpeakerCount()
    );
  }

  _applyLiveSpeakerLimit() {
    const config = this.activeMeetingSpeakerConfig;
    if (!config) return;
    liveSpeakerIdentifier.setSpeakerLimit(
      resolveLiveSpeakerLimit(config, this._getConfirmedLiveSpeakerCount())
    );
    this._applyGatewaySpeakerLimit?.();
  }

  _setSessionSpeakerConfig(payload) {
    const enabled = payload?.enabled !== false;
    const hadSharedMic = Boolean(this.activeMeetingSpeakerConfig?.sharedMic);
    const sharedMic = typeof payload?.sharedMic === "boolean" ? payload.sharedMic : hadSharedMic;
    if (payload?.countIsExplicit === true) {
      const expectedCount = Math.max(
        1,
        Math.min(MAX_SPEAKER_COUNT, Number(payload.expectedCount) || DEFAULT_EXPECTED_SPEAKER_COUNT)
      );
      this.activeMeetingSpeakerConfig = {
        enabled,
        expectedCount,
        explicit: true,
        ...(sharedMic && { sharedMic: true }),
      };
      this._meetingSpeakerConfigSessionId = payload.sessionId;
    } else if (this.activeMeetingSpeakerConfig) {
      // Session toggles reuse this channel and carry the count along, so they
      // must neither end automatic mode nor freeze the count against roster refreshes.
      const { sharedMic: _prevSharedMic, ...rest } = this.activeMeetingSpeakerConfig;
      this.activeMeetingSpeakerConfig = {
        ...rest,
        enabled,
        ...(sharedMic && { sharedMic: true }),
      };
    }
    // A toggle push with no session config is a debounced one landing after stop
    // (or before start): building a config then would hand the next session a
    // stale one, since start keeps a config it finds. Start resolves its own.
    liveSpeakerIdentifier.setEnabled(enabled);
    this._setGatewayLiveSpeakerEnabled?.(enabled);
    this._applyLiveSpeakerLimit();
    if (sharedMic && !hadSharedMic) this._unlinkOneOnOneAttendee?.();
    if (!enabled && typeof this._discardMeetingDiarizationSpools === "function") {
      this._discardMeetingDiarizationSpools();
    } else if (enabled && !sharedMic && typeof this._onMeetingSharedMicDisabled === "function") {
      this._onMeetingSharedMicDisabled();
    }
    if (enabled && typeof this._ensureLiveSpeakerIdentificationRunning === "function") {
      void this._ensureLiveSpeakerIdentificationRunning();
    }
  }

  // In automatic mode the stepper follows the speakers live identification has
  // confirmed, down as well as up. The number is never written to the note:
  // only a stepper press sets the note's count.
  _syncAutoSpeakerDisplayCount() {
    const config = this.activeMeetingSpeakerConfig;
    if (!config?.auto) return;

    const expectedCount = autoDisplayCount(this._getConfirmedLiveSpeakerCount());
    if (expectedCount === config.expectedCount) return;

    this.activeMeetingSpeakerConfig = { ...config, expectedCount };
    broadcastToWindows("meeting-session-speaker-config-updated", {
      enabled: config.enabled,
      expectedCount,
      auto: true,
    });
  }

  // Participants added mid-meeting must raise the speaker cap that was derived
  // from the note at recording start. A count the user set via the stepper
  // (explicit) is never overridden.
  //
  // Raise-only: lowering the cap below the clusters already discovered would make
  // _assignOrForceCluster fold every later voice onto an existing speaker — the
  // exact identity collapse this refresh exists to prevent. A roster that shrinks
  // (or empties) mid-meeting therefore leaves the cap where it is.
  //
  // In automatic mode the count is only a display number, so any count the note
  // yields ends automatic mode. The stepper then never shows fewer than the
  // speakers already on screen (new placeholder ids are minted from it), and the
  // live cap never drops below the speakers already confirmed
  // (resolveLiveSpeakerLimit), nor does the after-call cap (_resolveSpeakerCap). When the
  // attendees that ended automatic mode are all removed again, it resumes.
  //
  // A stepper press never lands here: it writes only the note's count, and this
  // runs for participants writes alone. Its debounced push makes the config
  // explicit (_setSessionSpeakerConfig).
  _refreshMeetingSpeakerConfigFromNote(noteId, note) {
    const config = this.activeMeetingSpeakerConfig;
    if (!config || config.explicit) return;
    if (noteId == null || this._activeMeetingNoteId !== noteId) return;

    const noteCount = this._noteExpectedSpeakerCountOrNull(note);
    if (noteCount == null) {
      if (config.autoEnded) this._resumeAutoSpeakerMode(config);
      return;
    }
    if (!config.auto && noteCount <= config.expectedCount) return;

    const expectedCount = config.auto
      ? Math.max(noteCount, autoDisplayCount(this._getConfirmedLiveSpeakerCount()))
      : noteCount;

    this.activeMeetingSpeakerConfig = {
      ...config,
      expectedCount,
      auto: false,
      ...(config.auto && { autoEnded: true }),
    };
    this._applyLiveSpeakerLimit();
    broadcastToWindows("meeting-session-speaker-config-updated", {
      enabled: config.enabled,
      expectedCount,
    });
    debugLogger.info(
      "Meeting speaker config refreshed from participants",
      { noteId, expectedCount },
      "speaker"
    );
  }

  _resumeAutoSpeakerMode({ autoEnded: _autoEnded, ...config }) {
    const expectedCount = autoDisplayCount(this._getConfirmedLiveSpeakerCount());
    this.activeMeetingSpeakerConfig = { ...config, expectedCount, auto: true };
    this._applyLiveSpeakerLimit();
    broadcastToWindows("meeting-session-speaker-config-updated", {
      enabled: config.enabled,
      expectedCount,
      auto: true,
    });
  }

  _wipeForWorkspaceRemoval(removal) {
    if (this._workspaceRemovalWipeRequested) return true;
    debugLogger.warn("Removed from the managing workspace; wiping local data", {
      workspaceId: removal.workspaceId,
    });
    const { requestWorkspaceRemovalWipe } = require("./localDataWipe");
    if (!requestWorkspaceRemovalWipe(app.getPath("userData"), removal)) return false;
    this._workspaceRemovalWipeRequested = true;
    void this.relaunchApp();
    return true;
  }

  _getPersonalDictionarySafe() {
    try {
      return this.databaseManager.getDictionary();
    } catch {
      return [];
    }
  }

  // Auto-learn excludes the personal dictionary and shared words that already
  // reach the prompt. A shared word cut by the prompt budget can still be learned.
  _getDictionarySafe() {
    const { space, workspace } = this._sharedDictionaryHints;
    return [...this._getPersonalDictionarySafe(), ...space, ...workspace];
  }

  _getDictionaryTiers() {
    const personal = this._getPersonalDictionarySafe();
    const hints = this._dictionaryHotwordHints;
    if (!hints || hints.accountId !== this.databaseManager.activeAccountId) {
      return [personal, [], []];
    }
    const { space, workspace, suppressedPersonal } = hints;
    return [
      personal.filter((word) => !suppressedPersonal.has(dictionaryWordKey(word))),
      space,
      workspace,
    ];
  }

  _getDictionaryHotwords() {
    return this._getDictionaryTiers().flat();
  }

  _clearDictionaryHotwordHints() {
    this._dictionaryHotwordHints = null;
    this.parakeetManager.refreshHotwordsSoon();
  }

  _cleanupTextEditMonitor() {
    if (this._autoLearnDebounceTimer) {
      clearTimeout(this._autoLearnDebounceTimer);
      this._autoLearnDebounceTimer = null;
    }
    this._autoLearnLatestData = null;
    if (this.textEditMonitor && this._textEditHandler) {
      this.textEditMonitor.removeListener("text-edited", this._textEditHandler);
      this._textEditHandler = null;
    }
  }

  async _logDetectedGpus() {
    const { listNvidiaGpus } = require("../utils/gpuDetection");
    const gpus = await listNvidiaGpus();
    if (gpus.length > 0) {
      debugLogger.info(
        "NVIDIA GPUs detected",
        {
          count: gpus.length,
          devices: gpus.map((g) => `[${g.index}] ${g.name} (${g.vramMb}MB) ${g.uuid}`),
        },
        "gpu"
      );
    } else {
      debugLogger.debug("No NVIDIA GPUs detected", {}, "gpu");
    }
  }

  _setupRetentionCleanup() {
    const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
    // No sweep at startup: _retentionSettings still holds the 30-day default
    // until the renderer syncs, so sweeping here deletes audio a user set to
    // keep for 60/90 days or forever (#1370). The first sync runs the first
    // sweep instead.
    this._retentionCleanupInterval = setInterval(() => {
      if (this._retentionSettingsSynced) this._runRetentionCleanup();
      this._pruneExpiredCaptures();
    }, SIX_HOURS_MS);
  }

  // Null until the renderer syncs it, so nothing is pruned on a default (#1370).
  _pruneExpiredCaptures() {
    if (!(this._captureRetentionDays > 0)) return;
    try {
      const { deleted, files } = this.databaseManager.pruneExpiredCaptures(
        this._captureRetentionDays
      );
      if (files.length > 0) require("./captureStorage").deleteCaptureFiles(files);
      if (deleted > 0) broadcastToWindows("saved-captures-changed");
    } catch (error) {
      debugLogger.warn("Capture retention cleanup failed", { error: error.message }, "captures");
    }
  }

  _retireAnnotateForPolicy() {
    this._pendingAnnotatePolicyRestore = false;
    this.windowManager.annotateWindow?.dismiss();
    this.windowManager.annotateWindow?.destroy();
    this.windowManager.setAnnotateContentProtection?.(false);
    const hotkeyManager = this.windowManager.hotkeyManager;
    if (!hotkeyManager) return;
    void runHotkeyExclusive(hotkeyManager, async () => {
      const current = this.effectivePolicyManager?.getCurrent?.();
      if (current && current.status !== "error" && !isScreenContextBlocked(current)) return;
      this.windowManager.setAnnotateContentProtection?.(false);
      if (hotkeyManager.getSlotHotkeys?.("annotate")?.length > 0) {
        await hotkeyManager.unregisterSlot("annotate");
        this.windowManager.reconcileNativeKeyListeners?.();
        this._notifyHotkeyChanged?.("");
      }
    }).catch(() => {});
  }

  _restoreAnnotateForPolicy() {
    const hotkeyManager = this.windowManager.hotkeyManager;
    const savedKey = this.environmentManager?.getAnnotateKey?.() || "";
    const annotateCallback = this.windowManager._annotateHotkeyCallback;
    if (
      !savedKey ||
      !hotkeyManager ||
      !annotateCallback ||
      !screenContextCapture.getAccessResult().supported
    ) {
      return;
    }
    const isBlockedNow = () => {
      const current = this.effectivePolicyManager?.getCurrent?.();
      return (
        !current ||
        current.status === "loading" ||
        current.status === "error" ||
        isScreenContextBlocked(current)
      );
    };
    void runHotkeyExclusive(hotkeyManager, async () => {
      if (isBlockedNow()) return;
      const currentSavedKey = this.environmentManager?.getAnnotateKey?.() || "";
      if (!currentSavedKey) return;
      if (hotkeyManager.isInListeningMode?.()) {
        this._pendingAnnotatePolicyRestore = true;
        return;
      }
      this._pendingAnnotatePolicyRestore = false;
      if (hotkeyManager.getSlotHotkeys?.("annotate")?.length > 0) {
        this.windowManager.setAnnotateContentProtection?.(true);
        this.windowManager.annotateWindow?.prewarm();
        return;
      }
      const result = await hotkeyManager.registerSlot(
        "annotate",
        currentSavedKey,
        annotateCallback,
        {
          atomic: true,
        }
      );
      if (result?.success && isBlockedNow()) {
        await hotkeyManager.unregisterSlot("annotate");
        this.windowManager.setAnnotateContentProtection?.(false);
        this.windowManager.reconcileNativeKeyListeners?.();
        return;
      }
      this.windowManager.reconcileNativeKeyListeners?.();
      if (result?.success) {
        this.windowManager.setAnnotateContentProtection?.(true);
        this.windowManager.annotateWindow?.prewarm();
        this._notifyHotkeyChanged?.(currentSavedKey);
      }
    }).catch(() => {});
  }

  _runRetentionCleanup() {
    const { audioRetentionDays, transcriptRetentionDays } = this._retentionSettings;
    try {
      if (transcriptRetentionDays > 0) {
        const { ids, analyticsPurged } =
          this.databaseManager.deleteTranscriptionsExpiredBefore(transcriptRetentionDays);
        for (const id of ids) {
          this.audioStorageManager.deleteAudio(id);
          broadcastToWindows("transcription-deleted", { id });
        }
        if (analyticsPurged > 0) broadcastToWindows("analytics-changed");
      }
      if (audioRetentionDays > 0) {
        this.audioStorageManager.cleanupExpiredAudio(audioRetentionDays, this.databaseManager);
      }
    } catch (error) {
      debugLogger.error("Retention cleanup failed", { error: error.message }, "audio-storage");
    }
  }

  _setupTextEditMonitor() {
    if (!this.textEditMonitor) return;

    this._textEditHandler = (data) => {
      if (
        !data ||
        typeof data.originalText !== "string" ||
        typeof data.newFieldValue !== "string"
      ) {
        debugLogger.debug("[AutoLearn] Invalid event payload, skipping");
        return;
      }

      const { originalText, newFieldValue } = data;

      debugLogger.debug("[AutoLearn] text-edited event", {
        originalPreview: originalText.substring(0, 80),
        newValuePreview: newFieldValue.substring(0, 80),
      });

      this._autoLearnLatestData = { originalText, newFieldValue };

      if (this._autoLearnDebounceTimer) {
        clearTimeout(this._autoLearnDebounceTimer);
      }

      this._autoLearnDebounceTimer = setTimeout(() => {
        this._processCorrections();
      }, AUTO_LEARN_DEBOUNCE_MS);
    };

    this.textEditMonitor.on("text-edited", this._textEditHandler);
  }

  _processCorrections() {
    this._autoLearnDebounceTimer = null;
    if (!this._autoLearnLatestData) return;
    if (!this._autoLearnEnabled) {
      debugLogger.debug("[AutoLearn] Disabled, skipping correction processing");
      this._autoLearnLatestData = null;
      return;
    }

    const { originalText, newFieldValue } = this._autoLearnLatestData;
    this._autoLearnLatestData = null;

    try {
      const { extractCorrections } = require("../utils/correctionLearner");
      const currentDict = this._getDictionarySafe();
      const corrections = extractCorrections(originalText, newFieldValue, currentDict);
      debugLogger.debug("[AutoLearn] Corrections result", {
        corrections,
        dictSize: currentDict.length,
      });

      if (corrections.length > 0) {
        const saveResult = this.databaseManager.applyDictionaryChanges(
          { add: corrections },
          "learned"
        );

        if (saveResult?.success === false) {
          debugLogger.debug("[AutoLearn] Failed to save dictionary", { error: saveResult.error });
          return;
        }

        // Broadcast the post-save normalized list, not the raw input (which
        // still has case-variant dupes), so renderers don't flash ghost rows.
        broadcastToWindows("dictionary-updated", this.databaseManager.getDictionary());
        this.parakeetManager.refreshHotwordsSoon();

        // Show the overlay so the toast is visible (it may have been hidden after dictation)
        this.windowManager.showDictationPanel({ reposition: true, useLastTarget: true });
        broadcastToWindows("corrections-learned", corrections);
        debugLogger.debug("[AutoLearn] Saved corrections", { corrections });
      }
    } catch (error) {
      debugLogger.debug("[AutoLearn] Error processing corrections", { error: error.message });
    }
  }

  _whisperGpuFailedBackends() {
    return resolveFailedGpuBackends(process.env.WHISPER_GPU_FAILED);
  }

  _attachWhisperServerListeners(serverManager) {
    // Landing on the Vulkan pack or a bundled GPU build (#2168) keeps the GPU:
    // no "switched to CPU" pop-up, but every GPU card re-reads to follow the server.
    // WhisperManager keeps a proven backend's failure for the session only, so it
    // isn't remembered here, and a wake re-warm retries it on its own, so its CPU
    // fallback there isn't announced either: the cards only re-read. See #2265.
    const isSilent = (proven) => proven && this.whisperManager.isRewarmingAfterWake();
    serverManager.on("cuda-fallback", ({ reason, fallbackBackend, proven }) => {
      if (!proven) this._recordWhisperGpuFailure("cuda", reason);
      if (fallbackBackend !== "cpu" || isSilent(proven)) {
        broadcastToWindows("whisper-gpu-status-changed");
      } else {
        broadcastToWindows("cuda-fallback-notification", {});
      }
    });
    serverManager.on("gpu-fallback", ({ reason, fallbackBackend, proven }) => {
      if (!proven) this._recordWhisperGpuFailure("vulkan", reason);
      if (fallbackBackend !== "cpu" || isSilent(proven)) {
        broadcastToWindows("whisper-gpu-status-changed");
      } else {
        broadcastToWindows("gpu-fallback-notification", {});
      }
    });
    // Persist the discrete-GPU pin so later launches spawn pinned directly
    // instead of paying a second Vulkan cold start. See #1606.
    serverManager.on("vulkan-device-pinned", ({ index }) => {
      this._syncStartupEnv({ WHISPER_VULKAN_DEVICE: String(index) });
    });
    serverManager.on("vulkan-device-pin-cleared", () => {
      this._syncStartupEnv({}, ["WHISPER_VULKAN_DEVICE"]);
    });
    // The GPU card and banner stop offering a pack (see _whisperBundledGpu)
    serverManager.on("bundled-gpu", () => broadcastToWindows("whisper-gpu-status-changed"));
    // A wake re-warm retried a GPU that failed this session: only main knows
    // whether a saved failure still holds, so the cards re-read
    this.whisperManager.on("gpu-status-changed", () =>
      broadcastToWindows("whisper-gpu-status-changed")
    );
  }

  // A pack switched off with WHISPER_*_ENABLED=false is never used, so the GPU
  // card must not call it ready or ask to re-download it. A Remove that
  // couldn't delete the files leaves a pack in this state (#3511).
  _whisperGpuPackEnabled(enabledEnvVar) {
    return (process.env[enabledEnvVar] || "").toLowerCase() !== "false";
  }

  // A bundled whisper-server built for the GPU runs on it with no pack (#2168),
  // so no pack is offered.
  _whisperBundledGpu() {
    const { serverManager } = this.whisperManager;
    return (
      !serverManager.useCuda && !serverManager.useVulkan && serverManager.getStatus().gpuAccelerated
    );
  }

  // Remember the failed backend, and the error line that explains it, so the
  // backend isn't re-attempted (and its model reload re-paid) on every launch
  // and the settings card can say why (#1736). Cleared by retry, re-download,
  // delete, and the once-per-upgrade reset. The reason is written in the same
  // .env write as the flag. A failure with no readable reason clears the older
  // one, so a stale cause is never shown.
  _recordWhisperGpuFailure(backend, reason) {
    const failed = this._whisperGpuFailedBackends();
    if (!failed.includes(backend)) failed.push(backend);
    const reasonKey = WHISPER_GPU_FAILURE_REASON_KEYS[backend];
    this._syncStartupEnv(
      { WHISPER_GPU_FAILED: failed.join(","), ...(reason ? { [reasonKey]: reason } : {}) },
      reason ? [] : [reasonKey]
    );
  }

  _clearWhisperGpuFailure(backend) {
    this.whisperManager.forgetSessionGpuFailures(backend);
    this.whisperManager.serverManager.forgetGpuProofs(backend);
    const failed = this._whisperGpuFailedBackends().filter((b) => b !== backend);
    const reasonKey = WHISPER_GPU_FAILURE_REASON_KEYS[backend];
    if (failed.length > 0) {
      this._syncStartupEnv({ WHISPER_GPU_FAILED: failed.join(",") }, [reasonKey]);
    } else {
      this._syncStartupEnv({}, ["WHISPER_GPU_FAILED", reasonKey]);
    }
  }

  _recordLlamaGpuFailure(reason) {
    this._syncStartupEnv(
      {
        [LLAMA_GPU_FAILURE_KEYS.failed]: "true",
        ...(reason ? { [LLAMA_GPU_FAILURE_KEYS.reason]: reason } : {}),
      },
      reason ? [] : [LLAMA_GPU_FAILURE_KEYS.reason]
    );
  }

  _clearLlamaGpuFailure(modelManager) {
    modelManager.serverManager.clearGpuFailure();
    this._syncStartupEnv({}, [LLAMA_GPU_FAILURE_KEYS.failed, LLAMA_GPU_FAILURE_KEYS.reason]);
  }

  // The control panel shows the GPU pack notice. An app started to the tray
  // creates none, so there the dictation panel shows it instead (#2554).
  _gpuPackNoticeWindow() {
    const { controlPanelWindow, mainWindow, startedMinimized } = this.windowManager;
    if (controlPanelWindow && !controlPanelWindow.isDestroyed()) return controlPanelWindow;
    if (startedMinimized && mainWindow && !mainWindow.isDestroyed()) return mainWindow;
    return null;
  }

  // Includes a proven backend's failure kept for the session only (#2265),
  // whose reason is newer than a saved one
  _whisperGpuFailureStatus(backend) {
    const gpuFailed = this.whisperManager.getFailedGpuBackends().includes(backend);
    const reason = gpuFailed
      ? this.whisperManager.getSessionGpuFailureReason(backend) ||
        process.env[WHISPER_GPU_FAILURE_REASON_KEYS[backend]]
      : null;
    return { gpuFailed, gpuFailReason: reason || null };
  }

  // Captured before a handler stops the server to touch pack files (stopServer
  // clears currentServerModel); tells _applyWhisperGpuPreference what to reload.
  _whisperReloadModel() {
    return this.whisperManager.serverManager.isRemote
      ? null
      : this.whisperManager.currentServerModel;
  }

  // Apply a GPU pack change to the loaded server without blocking the caller's
  // IPC reply (a Vulkan cold start can take minutes); the renderer follows
  // progress by polling whisper-server-status. Returns whether a reload was
  // kicked off so the UI shows "activating" only when one is coming.
  _applyWhisperGpuPreference(modelName) {
    this.whisperManager.restartServerWithGpuPreference(modelName).catch((err) => {
      debugLogger.error("whisper-server GPU preference restart failed", { error: err.message });
    });
    // Every pack download or delete and every Retry ends here, already saved.
    // Tell every window, not just the caller's: Retry on the fallback pop-up
    // runs in the dictation window, and Settings keeps up to three GPU cards
    // mounted (#1736). A fallback is announced where it is recorded.
    broadcastToWindows("whisper-gpu-status-changed");
    return !!modelName;
  }

  _syncStartupEnv(setVars, clearVars = []) {
    let changed = false;
    for (const [key, value] of Object.entries(setVars)) {
      if (process.env[key] !== value) {
        process.env[key] = value;
        changed = true;
      }
    }
    for (const key of clearVars) {
      if (process.env[key]) {
        delete process.env[key];
        changed = true;
      }
    }
    if (changed) {
      debugLogger.debug("Synced startup env vars", {
        set: Object.keys(setVars),
        cleared: clearVars.filter((k) => !process.env[k]),
      });
      // A swallowed .env write failure here left GPU enablement flags silently
      // out of sync with the packs on disk (#1340) — log which keys were lost.
      this.environmentManager.saveAllKeysToEnvFile().catch((err) => {
        debugLogger.error("Failed to persist startup env vars to .env", {
          set: Object.keys(setVars),
          clearRequested: clearVars,
          error: err.message,
        });
      });
    }
  }

  // Mints a Corti access token from stored BYOK credentials. Shared by the
  // dictation streaming handlers and the meeting realtime-token resolver.
  async _mintStoredCortiToken(options = {}, signal) {
    const clientId = this.environmentManager.getCortiClientId();
    const clientSecret = this.environmentManager.getCortiClientSecret();
    if (!clientId || !clientSecret) {
      const err = new Error("No Corti credentials configured. Add them in Settings.");
      err.code = "NO_API";
      throw err;
    }
    const environment = options.environment || "us";
    const tenant = (options.tenant || "").trim() || "base";
    const token = await getCortiToken(
      { environment, tenant, clientId, clientSecret },
      undefined,
      signal
    );
    return { token, environment, tenant };
  }

  _stopRemoteProductWork() {
    this._remoteProductRetirement?.abort();
    this._remoteProductRetirement = new AbortController();
    for (const controller of this.enterpriseStreamAborts?.values() ?? []) controller.abort();
    for (const controller of this.activeUrlDownloads?.values() ?? []) controller.abort();
    this._remoteCalendarsStarted = false;
    abortDisallowedRequests(this, this.effectivePolicyManager.getCurrent(), true);
    cancelWindowRequests(this._enterpriseReasoningRequests);
    cancelWindowRequests(this._anthropicReasoningRequests);
    if (
      this._meetingMicStreaming ||
      this._meetingSystemStreaming ||
      this._isRemoteMeetingStartInProgress?.() ||
      this._isSelfHostedMeetingActive?.()
    )
      this._stopMeetingForPolicy?.("policyRestricted");
    for (const key of [
      "assemblyAiStreaming",
      "deepgramStreaming",
      "geminiStreaming",
      "cortiStreaming",
      "_dictationStreaming",
    ])
      retireProductStream(this, key);
    // The meeting stop above already told the meeting's renderer.
    for (const key of ["_meetingMicStreaming", "_meetingSystemStreaming"]) {
      retireStreaming(this[key]);
      this[key] = null;
    }
    this.googleCalendarManager?.stop();
    this.microsoftCalendarManager?.stop();
  }

  _retireDisallowedProductWork(snapshot) {
    abortDisallowedRequests(this, snapshot);
    const allowed = (channel, args, accountId = snapshot.accountId) =>
      runningOperationAllowed(snapshot, accountId, app.getVersion(), channel, args);
    for (const [property, operation] of this._remoteStreamPolicies) {
      if (!allowed(operation.channel, operation.args, operation.accountId))
        retireProductStream(this, property);
    }
    for (const [streamId, provider] of this._enterpriseStreamProviders) {
      if (!allowed("enterprise-stream-start", [{ provider }]))
        this.enterpriseStreamAborts.get(streamId)?.abort();
    }
    const meetingOptions = this.getMeetingTranscriptionOptions?.();
    if (meetingOptions && !allowed("meeting-transcription", [meetingOptions]))
      this._stopMeetingForPolicy?.("policyRestricted");
    if (!allowed("gcal-start-oauth")) {
      this.googleCalendarManager?.stop();
      this.microsoftCalendarManager?.stop();
      this._remoteCalendarsStarted = false;
      this.desktopAgent?.resetSession?.({ reason: "account_changed" });
    }
  }

  _startRemoteProductWork() {
    if (!this._remoteCalendarsReady || this._remoteCalendarsStarted) return;
    if (
      !productOperationAllowed(
        this.effectivePolicyManager.getCurrent(),
        app.getVersion(),
        "gcal-start-oauth"
      )
    )
      return;
    this._remoteCalendarsStarted = true;
    for (const manager of [this.googleCalendarManager, this.microsoftCalendarManager]) {
      try {
        manager?.start();
      } catch (error) {
        // start records that sync is allowed before reading the login list.
        // Retry through accountChanged so an intervening policy stop wins.
        this._pendingCalendarReloads ??= [];
        if (!this._pendingCalendarReloads.includes(manager))
          this._pendingCalendarReloads.push(manager);
        debugLogger.error("Starting calendar sync failed", { error: error.message }, "calendar");
      }
    }
  }

  startPolicyCalendars() {
    this._remoteCalendarsReady = true;
    const snapshot = this.effectivePolicyManager.getCurrent();
    if (snapshot.success && !snapshot.localOnly) this._startRemoteProductWork();
  }

  attachGlobeKeyManager(globeKeyManager) {
    this.desktopAgent?.attachGlobeKeyManager?.(globeKeyManager);
  }

  setupHandlers() {
    let meetingTranscriptionStartInProgress = false;
    // A meeting still starting holds the mic as one recording does.
    const isMeetingRecording = () =>
      meetingTranscriptionStartInProgress ||
      Boolean(this.meetingDetectionEngine?.isRecordingMeeting());

    this.voiceConversation = registerVoiceConversationIpc({
      parakeetManager: this.parakeetManager,
      whisperManager: this.whisperManager,
      isFromCallWindow: (event) => isFromWindow(event, this.windowManager.agentWindow?.window),
      warmSemanticSearch: () => this.getSemanticSearch?.()?.warmUp(),
      isMeetingRecording,
    });

    let screenContextEnabled = false;
    const canStreamScreen = () =>
      screenContextEnabled &&
      !isScreenContextBlocked(this.effectivePolicyManager.getCurrent()) &&
      screenContextCapture.getAccessResult().supported;
    this.desktopAgent = registerDesktopAgentIpc({
      isAllowedSender: (event) =>
        isFromWindow(event, this.windowManager?.agentWindow?.window) ||
        isFromWindow(event, this.windowManager?.controlPanelWindow) ||
        isFromWindow(event, this.windowManager?.mainWindow),
      getPolicySnapshot: () => this.effectivePolicyManager?.getCurrent?.(),
      canStreamScreen,
      isMeetingRecording,
      canUseLive: () => {
        const snapshot = this.effectivePolicyManager.getCurrent();
        return (
          snapshot.success &&
          !snapshot.localOnly &&
          productOperationAllowed(snapshot, app.getVersion(), "desktop-agent:start-live-session")
        );
      },
      getAccountScope: () =>
        accountScopeBinding.resolveActiveAccountScope({
          ...tokenStore.getState(),
          binding: accountScopeBinding.read(),
        })?.accountId ??
        this.databaseManager?.activeAccountId ??
        null,
      getGeminiApiKey: () => this.environmentManager?.getGeminiKey?.() || null,
      windowsKeyManager: this.windowsKeyManager,
    });

    ipcMain.handle("settings-document-id", (event) =>
      this.windowManager.getSettingsDocumentId(event)
    );
    ipcMain.on("settings-host-ready", (event, hostId, ready, documentId) =>
      this.windowManager.setSettingsHostReady(event, hostId, ready, documentId)
    );
    ipcMain.on("settings-open-consumed", (event, hostId, requestId) =>
      this.windowManager.acknowledgeSettingsOpen(event, hostId, requestId)
    );

    this._remoteStreamPolicies = new Map();
    // One pill recording owns both its socket and its optional whole-audio upload.
    // Closing the socket is a normal step before fallback and doesn't release this owner.
    let sarvamCapture = null;
    let liveDictationCapture = null;
    const retiredLiveCaptureIds = new WeakMap();
    const rememberRetiredLiveCapture = (sender, id) => {
      let ids = retiredLiveCaptureIds.get(sender);
      if (!ids) {
        ids = new Set();
        retiredLiveCaptureIds.set(sender, ids);
      }
      ids.add(id);
      if (ids.size > 32) ids.delete(ids.values().next().value);
    };
    const isRetiredLiveCapture = (sender, id) =>
      typeof id === "string" && Boolean(retiredLiveCaptureIds.get(sender)?.has(id));
    let sarvamKeyGeneration = 0;
    let dictationRecordingOwner = null;
    const { runAbortableOperation } = require("./enterpriseProviderErrors");
    const changedDictationAccount = () =>
      Object.assign(new Error("Authentication context changed during dictation"), {
        code: "AUTH_CONTEXT_CHANGED",
      });
    const changedSarvamCredential = () =>
      Object.assign(
        new Error("The Sarvam AI API key changed before transcription could complete."),
        {
          code: "PROVIDER_CREDENTIAL_CHANGED",
          messageKey: "providerErrors.credentialChanged",
          messageParams: { provider: "Sarvam AI" },
        }
      );
    const sarvamKeyForGeneration = (generation) => {
      // A run pinned to no key began on another route (managed transcription), so
      // its settings changed rather than the key.
      if (generation === null)
        throw Object.assign(
          new Error("Transcription settings changed before transcription could complete."),
          { code: "PROVIDER_CREDENTIAL_CHANGED", messageKey: "providerErrors.settingsChanged" }
        );
      if (generation !== undefined && generation !== sarvamKeyGeneration)
        throw changedSarvamCredential();
      return this.environmentManager.getSarvamKey();
    };
    const cancelledDictation = () =>
      Object.assign(createAbortError("Cancelled"), { code: "TRANSCRIPTION_CANCELLED" });
    // A recording begun signed out continues for whoever signs in during it, as a
    // voice command does. One begun under an account never moves to another.
    const sarvamCaptureAccountChanged = (capture) =>
      capture.accountId != null &&
      capture.accountId !== this.effectivePolicyManager.getCurrent().accountId;
    const retireSarvamCapture = (reason) => {
      const capture = sarvamCapture;
      if (!capture) return;
      sarvamCapture = null;
      capture.unwatch();
      capture.controller.abort(reason);
      if (capture.streaming && this._dictationStreaming === capture.streaming) {
        retireStreaming(capture.streaming);
        this._dictationStreaming = null;
        if (this._dictationPreviewEnabled) {
          this.windowManager.hideTranscriptionPreview();
          this._dictationPreviewEnabled = false;
        }
        const registration = this._remoteStreamPolicies.get("_dictationStreaming");
        if (!registration?.pending && registration?.streaming === capture.streaming)
          this._remoteStreamPolicies.delete("_dictationStreaming");
      }
      if (dictationRecordingOwner === capture) dictationRecordingOwner = null;
      if (reason.code === "AUTH_CONTEXT_CHANGED" && !capture.sender.isDestroyed?.()) {
        capture.sender.send("dictation-realtime-error", {
          code: reason.code,
          error: reason.message,
          sarvamCaptureId: capture.id,
        });
      }
    };
    const releaseLiveDictationCapture = (capture) => {
      if (liveDictationCapture !== capture) return false;
      liveDictationCapture = null;
      if (dictationRecordingOwner === capture) dictationRecordingOwner = null;
      capture.unwatch();
      if (this._dictationStreaming === capture.streaming) this._dictationStreaming = null;
      if (!this._dictationStreaming && this._dictationPreviewEnabled) {
        this.windowManager.hideTranscriptionPreview();
        this._dictationPreviewEnabled = false;
      }
      const registration = this._remoteStreamPolicies.get("_dictationStreaming");
      if (!registration?.pending && registration?.streaming === capture.streaming)
        this._remoteStreamPolicies.delete("_dictationStreaming");
      return true;
    };
    const retireLiveDictationCapture = (
      capture,
      { reason = cancelledDictation(), allowRetry = false } = {}
    ) => {
      if (!releaseLiveDictationCapture(capture)) return;
      if (!allowRetry) rememberRetiredLiveCapture(capture.sender, capture.id);
      if (capture.startOperation?.streaming === capture.streaming)
        capture.startOperation.streaming = null;
      capture.controller.abort(reason);
      retireStreaming(capture.streaming);
    };
    this._retireAccountProductStreams = (accountId) => {
      if (sarvamCapture && sarvamCapture.accountId === accountId)
        retireSarvamCapture(changedDictationAccount());
      if (liveDictationCapture && liveDictationCapture.accountId === accountId)
        retireLiveDictationCapture(liveDictationCapture, { reason: changedDictationAccount() });
      this.googleCalendarManager?.stop();
      this.microsoftCalendarManager?.stop();
      this._remoteCalendarsStarted = false;
      this.desktopAgent?.resetSession?.({ reason: "account_changed" });
      for (const [property, operation] of this._remoteStreamPolicies) {
        if (operation.accountId !== accountId) continue;
        if (operation.pending) {
          // Drop held audio before a late handshake can flush it. The pending
          // marker stays until its owners finish and check their own clients.
          retireStreaming(operation.streaming);
          if (this[property] === operation.streaming) this[property] = null;
        } else retireProductStream(this, property);
      }
      for (const [controller, operation] of this._productRequests) {
        if (operation.accountId === accountId) controller.abort();
      }
    };
    this._productRequests = new Map();
    this._productRequestContext = new AsyncLocalStorage();
    this._enterpriseStreamProviders = new Map();
    // Work that leaves the device doesn't start on a verdict still on its way,
    // and waits for one: a held verdict answers at once, the network only as
    // long as a policy decision may take.
    const awaitVerdict = async (event) => {
      await this.refreshEffectivePolicy(event, { held: true });
      if (this.effectivePolicyManager.getCurrent().status !== "loading") return;
      let timer;
      await Promise.race([
        this.refreshEffectivePolicy(event),
        new Promise((resolve) => {
          timer = setTimeout(resolve, POLICY_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    };
    const mayStart = (operation) => {
      const policy = this.effectivePolicyManager.getCurrent();
      return (
        (!operation.remote || (!policy.localOnly && policy.status !== "loading")) &&
        productOperationAllowed(policy, app.getVersion(), operation.channel, operation.args)
      );
    };
    const createProductHandler = (channel, handler, remote = false, ownerSignal) => {
      return async (event, ...args) => {
        const startedPolicy = this.effectivePolicyManager.getCurrent();
        const operation = { channel, args, remote, accountId: startedPolicy.accountId };
        // Only the pill's live request belongs to its Cancel button. History and file
        // uploads can later use the same provider through their own IPC channels.
        if (
          channel === "proxy-assemblyai-transcription" ||
          channel === "proxy-sarvam-transcription" ||
          channel === "proxy-elevenlabs-transcription" ||
          channel === "proxy-cohere-transcription" ||
          channel === "proxy-zoom-scribe-transcription"
        )
          operation.liveDictationSenderId = event.sender.id;
        // Retry and file routing can select a different provider. Capture the
        // owner before dispatch waits, then enforce it only on the AssemblyAI route.
        if (
          channel === "proxy-assemblyai-transcription" ||
          (channel === "retry-transcription" &&
            args[1]?.cloudTranscriptionProvider === "assemblyai") ||
          (channel === "transcribe-audio-file-byok" && args[0]?.provider === "assemblyai")
        )
          operation.dictationWorkspaceAtDispatch = captureDictationWorkspace();
        if (channel === "cloud-api-request")
          operation.args = [
            args[0],
            {
              resolvingShareVisibility:
                args[0]?.method?.toUpperCase() === "POST" &&
                /^\/api\/notes\/[^/?#]+\/share\/rotate-token\/?(?:[?#]|$)/.test(args[0]?.path),
            },
          ];
        operation.guestLocalDictation =
          startedPolicy.workspaceRequired === false &&
          operation.accountId === null &&
          ["transcribe-local-whisper", "transcribe-local-parakeet"].includes(channel);
        operation.preserveReceipt =
          channel === "cloud-api-request" &&
          !args[0]?.public &&
          args[0]?.method?.toUpperCase() === "POST" &&
          args[0]?.path === "/api/conversations/create";
        // Sarvam warms only the renderer's microphone. An idle socket may still
        // belong to the previous provider and retain its own policy registration.
        const ownsDictationStream =
          channel.startsWith("dictation-realtime-") &&
          !(channel === "dictation-realtime-warmup" && args[0]?.provider === "sarvam");
        const streamProperty = ownsDictationStream
          ? "_dictationStreaming"
          : /^(assemblyai|deepgram|gemini|corti)-streaming-(start|warmup)$/.test(channel)
            ? {
                assemblyai: "assemblyAiStreaming",
                deepgram: "deepgramStreaming",
                gemini: "geminiStreaming",
                corti: "cortiStreaming",
              }[channel.split("-")[0]]
            : null;
        let streamPolicy;
        const controller = new AbortController();
        const signal = ownerSignal
          ? AbortSignal.any([controller.signal, ownerSignal])
          : controller.signal;
        operation.signal = signal;
        const interrupted = () =>
          ["TRANSCRIPTION_CANCELLED", "REASON_CANCELLED", "AUTH_CONTEXT_CHANGED"].includes(
            signal.reason?.code
          )
            ? { success: false, ...ipcErrorFields(signal.reason) }
            : policyBlockedFailure(this.effectivePolicyManager.getCurrent());
        this._productRequests.set(controller, operation);
        try {
          void this.refreshEffectivePolicy(event);
          if (operation.remote && this.effectivePolicyManager.getCurrent().status === "loading") {
            if (ownerSignal) {
              try {
                await runAbortableOperation(() => awaitVerdict(event), signal);
              } catch (error) {
                if (signal.aborted) return interrupted();
                throw error;
              }
            } else await awaitVerdict(event);
          }
          if (
            signal.aborted ||
            this.effectivePolicyManager.getCurrent().accountId !== operation.accountId ||
            !mayStart(operation)
          )
            return interrupted();
          if (streamProperty) {
            if (channel === "dictation-realtime-warmup" && dictationRecordingOwner)
              return { success: true, alreadyWarm: true };
            const previousStreamPolicy = this._remoteStreamPolicies.get(streamProperty);
            if (
              previousStreamPolicy?.pending &&
              previousStreamPolicy.accountId !== operation.accountId
            )
              return { success: false, error: "Operation in progress" };
            streamPolicy = previousStreamPolicy?.pending
              ? previousStreamPolicy
              : { channel, args, accountId: operation.accountId, pending: 0 };
            streamPolicy.pending += 1;
            this._remoteStreamPolicies.set(streamProperty, streamPolicy);
            operation.streamPolicy = streamPolicy;
          }
          const result = await this._productRequestContext.run(operation, () =>
            handler(event, ...args)
          );
          // The sender still needs to reconcile a committed create or account deletion.
          if (operation.preserveReceipt && result?.success) return result;
          let snapshot = this.effectivePolicyManager.getCurrent();
          if (
            !signal.aborted &&
            snapshot.status === "loading" &&
            snapshot.deviceReady &&
            snapshot.accountId === operation.accountId &&
            snapshot.authGeneration !== startedPolicy.authGeneration
          ) {
            await this.refreshEffectivePolicy(event);
            snapshot = this.effectivePolicyManager.getCurrent();
          }
          if (snapshot.accountId !== operation.accountId) {
            return {
              success: false,
              code: "AUTH_CONTEXT_CHANGED",
              error: "Authentication context changed during the request",
            };
          }
          if (signal.aborted) return interrupted();
          if (operation.dictationCleanupSignal?.aborted)
            return { success: false, ...ipcErrorFields(operation.dictationCleanupSignal.reason) };
          if (
            (!operation.remote || !snapshot.localOnly) &&
            runningOperationAllowed(
              snapshot,
              operation.accountId,
              app.getVersion(),
              operation.channel,
              operation.args
            )
          )
            return result;
          if ((!snapshot.success && snapshot.status !== "loading") || snapshot.localOnly)
            this._stopRemoteProductWork();
          else if (snapshot.success) this._retireDisallowedProductWork(snapshot);
          return policyBlockedFailure(this.effectivePolicyManager.getCurrent());
        } finally {
          this._productRequests.delete(controller);
          if (streamPolicy) {
            streamPolicy.pending -= 1;
            const snapshot = this.effectivePolicyManager.getCurrent();
            if (
              operation.streaming &&
              (signal.aborted ||
                !runningOperationAllowed(
                  snapshot,
                  operation.accountId,
                  app.getVersion(),
                  channel,
                  args
                ))
            ) {
              retireStreaming(operation.streaming);
              if (this[streamProperty] === operation.streaming) this[streamProperty] = null;
            }
            if (
              this._remoteStreamPolicies.get(streamProperty) === streamPolicy &&
              !streamPolicy.pending &&
              (!this[streamProperty] || !streamPolicy.streaming)
            )
              this._remoteStreamPolicies.delete(streamProperty);
          }
        }
      };
    };
    const handleProduct = (channel, handler, remote = false) =>
      ipcMain.handle(channel, createProductHandler(channel, handler, remote));
    const handleRemoteProduct = (channel, handler) => handleProduct(channel, handler, true);
    // Register file work before the product gate can await an effective policy.
    const handleRemoteFile = (channel, handler) =>
      ipcMain.handle(channel, (event, ...args) => {
        const options = channel === "transcribe-audio-file-cloud" ? args[1] : args[0];
        const { signal, release } = this._uploadCancelRegistry.register(options?.requestId);
        const guarded = createProductHandler(
          channel,
          () => handler({ signal }, event, ...args),
          true
        );
        return guarded(event, ...args).finally(release);
      });
    const ownProductStream = (streaming) => {
      const operation = this._productRequestContext.getStore();
      if (!operation?.streamPolicy) return streaming;
      if (this.effectivePolicyManager.getCurrent().accountId !== operation.accountId)
        throw Object.assign(new Error("Authentication context changed during the request"), {
          code: "AUTH_CONTEXT_CHANGED",
        });
      operation.signal.throwIfAborted();
      if (!streaming) return streaming;
      operation.streaming = streaming;
      operation.streamPolicy.streaming = streaming;
      if (
        operation.channel.endsWith("-start") ||
        !operation.streamPolicy.channel.endsWith("-start")
      ) {
        operation.streamPolicy.channel = operation.channel;
        operation.streamPolicy.args = operation.args;
      }
      return streaming;
    };
    // Work that turns remote here starts remote work, under new remote work's rules.
    const trackTranscriptionRoute = async (route, selectedMode) => {
      const operation = this._productRequestContext.getStore();
      if (route.transport === "error") return operation.signal;
      const mode =
        route.transport === "local"
          ? "local"
          : route.transport === "managed"
            ? "enterprise"
            : route.transport === "cloud"
              ? "openwhispr"
              : route.provider === "self-hosted" || selectedMode === "self-hosted"
                ? "self-hosted"
                : "providers";
      const turnsRemote = !operation.remote && mode !== "local";
      operation.channel =
        route.transport === "proxied" && route.provider === "assemblyai"
          ? "proxy-assemblyai-transcription"
          : "batch-transcription";
      operation.args = [{ mode, provider: route.provider ?? "" }];
      operation.remote = mode !== "local";
      if (turnsRemote) {
        if (this.effectivePolicyManager.getCurrent().status === "loading") await awaitVerdict();
        if (!mayStart(operation)) {
          throw Object.assign(
            new Error(policyBlockedMessage(this.effectivePolicyManager.getCurrent())),
            { code: "DEVICE_POLICY_BLOCKED" }
          );
        }
      }
      return operation.signal;
    };
    const handleProviderTranscription = (channel, handler) =>
      handleRemoteProduct(channel, (event, options) =>
        handler(event, options, this._productRequestContext.getStore().signal)
      );
    // A push is acked only under the sign-in that sent it. After an account switch
    // the ack would hand an unattributed row to the new account although the cloud
    // copy is the old one's, so it is dropped and the row stays pending. A pulled
    // row is written only under the sign-in that fetched it, for the same reason.
    // The account counts as well as the token: a session revoked under the same
    // token drops the scope to signed out, and a row still arriving from that
    // sign-in's pull would be stored with no owner.
    const isStaleSyncAck = (expectedAuthGeneration) =>
      tokenStore.getState().generation !== expectedAuthGeneration ||
      scopedAccountByGeneration.get(expectedAuthGeneration) !==
        this.databaseManager.activeAccountId;
    const isStaleNoteWrite = (guard) => {
      if (guard === undefined) return false;
      const tokenState = tokenStore.getState();
      const sessionStart = this._activeAccountSessionStartGeneration ?? 0;
      return (
        !guard ||
        typeof guard !== "object" ||
        !(guard.accountId === null || typeof guard.accountId === "string") ||
        !Number.isSafeInteger(guard.authGeneration) ||
        guard.accountId !== this.databaseManager.activeAccountId ||
        (guard.authGeneration !== tokenState.generation &&
          !(
            guard.allowTokenRotation === true &&
            guard.accountId !== null &&
            Boolean(tokenState.token) &&
            guard.authGeneration >= sessionStart &&
            guard.authGeneration <= tokenState.generation
          ))
      );
    };
    // Each handler takes at most one renderer argument, so the job's signal
    // always lands after it and can't be supplied by the renderer. onRefused
    // hears a refusal of work that did not go ahead, with that argument.
    const handleAudioFeature = (channel, purpose, handler, onRefused) =>
      ipcMain.handle(channel, (event, options) =>
        this._audioFeaturePolicy.run(event, purpose, (signal) => handler(event, options, signal), {
          onRefused: onRefused && ((failure) => onRefused(failure, options)),
        })
      );
    const auditMeetingRefusal = ({ code }, trigger, noteId) =>
      this.meetingAuditLog?.recordingRefused({ noteId, trigger, reason: code });
    // Runs a job under the audio policy and the caller's own cancellation
    // ({ signal, release }); the handler gets one signal for both.
    const runAudioJob = (event, purpose, { signal, release }, handler) =>
      this._audioFeaturePolicy
        .run(event, purpose, handler, {
          signal: this._productRequestContext.getStore()?.signal
            ? AbortSignal.any(
                [signal, this._productRequestContext.getStore().signal].filter(Boolean)
              )
            : signal,
        })
        .finally(release);
    ipcMain.handle("onboarding-set-window-mode", (_event, mode) =>
      this.windowManager.setOnboardingWindowMode(mode)
    );

    ipcMain.handle("permission-guide-open", (event, state) =>
      this.windowManager.permissionGuide.open(event, state)
    );
    ipcMain.handle("permission-guide-close", (event) =>
      this.windowManager.permissionGuide.closeFromOwner(event)
    );
    ipcMain.handle("permission-guide-state", (event) =>
      this.windowManager.permissionGuide.stateFor(event)
    );
    ipcMain.on("permission-guide-action", (event, action) =>
      this.windowManager.permissionGuide.handleAction(event, action)
    );
    ipcMain.on("permission-guide-drag", (event, target) =>
      this.windowManager.permissionGuide.startDrag(event, target)
    );

    // The agent window's own channels; each checks that it is the sender.
    ipcMain.on("agent-window-ready", (event) => this.windowManager.agentWindow?.markReady(event));
    ipcMain.on("agent-window-pointer", (event, over) =>
      this.windowManager.agentWindow?.setPointerOverContent(event, over)
    );
    ipcMain.on("agent-window-drag", (event, dragging) =>
      this.windowManager.agentWindow?.setDragging(event, dragging)
    );
    ipcMain.on("agent-window-request-started", (event) =>
      this.windowManager.agentWindow?.requestStarted(event)
    );
    ipcMain.handle(
      "agent-window-set-layout",
      (event, request) => this.windowManager.agentWindow?.setLayout(event, request) ?? false
    );
    ipcMain.handle("agent-window-hide", (event) =>
      Boolean(this.windowManager.agentWindow?.hide(event))
    );
    ipcMain.handle(
      "agent-window-voice-state",
      (event, state, attempt) =>
        this.windowManager.agentWindow?.setVoiceState(event, state, attempt) ?? false
    );
    // The dictation window's ways into the assistant: its pill menu's Ask
    // assistant, and a conversational wake-word command it transcribed.
    ipcMain.handle("open-agent-window", (event) => {
      if (!isFromWindow(event, this.windowManager.mainWindow)) return false;
      this.windowManager.openAgentWindow();
      return true;
    });
    ipcMain.handle("agent-window-submit-command", (event, command) => {
      if (!isFromWindow(event, this.windowManager.mainWindow)) return false;
      // The renderer checked the account before sending, but it can change
      // between that check and this delivery, or while the command waits for
      // the agent window to load.
      const workspaceSignal =
        command?.workspaceId === undefined ? null : captureDictationWorkspace();
      const isCurrent = () => {
        if (this.databaseManager.accountChangedSince(command?.spokenAt)) return false;
        if (!workspaceSignal) return true;
        return !workspaceSignal.aborted && command.workspaceId === dictationWorkspace();
      };
      if (!isCurrent()) return false;
      return this.windowManager.agentWindow?.deliverCommand(command, { isCurrent }) ?? false;
    });

    // The full-screen annotation overlay (`?annotate=true`) channels; each checks sender.
    ipcMain.on("annotate-window-ready", (event) =>
      this.windowManager.annotateWindow?.markReady(event)
    );
    ipcMain.on("annotate-window-frame-ready", (event, sessionId) =>
      this.windowManager.annotateWindow?.markFrameReady(event, sessionId)
    );
    ipcMain.handle(
      "annotate-window-voice-state",
      (event, state, attempt) =>
        this.windowManager.annotateWindow?.setVoiceState(event, state, attempt) ?? false
    );
    ipcMain.handle("annotate-window-cancel", (event) =>
      Boolean(this.windowManager.annotateWindow?.cancel(event))
    );
    ipcMain.handle(
      "annotate-window-submit",
      (event, payload) =>
        this.windowManager.annotateWindow?.submit(event, payload) ?? {
          success: false,
          error: "unavailable",
        }
    );
    ipcMain.handle(
      "annotate-open-for-assistant",
      (event) =>
        this.windowManager.annotateWindow?.openForAssistantAttach(event) ?? {
          success: false,
          error: "unavailable",
        }
    );
    ipcMain.handle("annotate-clear-attached-capture", (event, captureId) =>
      Boolean(this.windowManager.annotateWindow?.clearAttachedCaptureFromRenderer(event, captureId))
    );
    ipcMain.handle(
      "annotate-send-to-app",
      (event, payload) =>
        this.windowManager.annotateWindow?.deliverAttachedCapture(event, payload) ?? {
          success: false,
          error: "unavailable",
        }
    );
    ipcMain.handle("get-saved-captures-count", (event) => {
      if (!isFromWindow(event, this.windowManager.controlPanelWindow)) return 0;
      try {
        return this.databaseManager.getCapturesCount();
      } catch {
        return 0;
      }
    });
    ipcMain.handle("delete-all-saved-captures", (event) => {
      if (!isFromWindow(event, this.windowManager.controlPanelWindow)) {
        return { success: false, deleted: 0 };
      }
      try {
        const { deleteCaptureFiles, clearZoomTempFiles } = require("./captureStorage");
        const { deleted, files } = this.databaseManager.deleteAllCaptures();
        deleteCaptureFiles(files);
        clearZoomTempFiles();
        if (deleted > 0) broadcastToWindows("saved-captures-changed");
        return { success: true, deleted };
      } catch (error) {
        debugLogger.warn("Failed to delete saved captures", { error: error.message }, "captures");
        return { success: false, deleted: 0 };
      }
    });

    // WindowManager owns every teardown path for a demo (id-matched end,
    // onboarding-set-active(false), control panel closed); without this hook a
    // renderer crash mid-demo would leave the session set and broadcast every
    // later dictation's transcripts on onboarding-demo-event forever.
    this.windowManager.onOnboardingDemoTeardown = () => {
      this._onboardingDemoSession = null;
    };

    ipcMain.handle("onboarding-set-active", (event, active) => {
      if (typeof active !== "boolean") return false;
      this.windowManager.setSettingsBlocked(event, active);
      const result = this.windowManager.setOnboardingActive(active);
      // The dictation panel can show the GPU pack notice only once the normal
      // app is up: until then it stays hidden.
      const noticeWindow = this._gpuPackNoticeWindow();
      if (!active && noticeWindow && noticeWindow === this.windowManager.mainWindow) {
        noticeWindow.webContents.send("gpu-pack-migration-notice-ready");
      }
      return result;
    });

    ipcMain.handle("onboarding-demo-begin", (_event, session) => {
      if (
        !session ||
        typeof session.id !== "string" ||
        session.id.length > 128 ||
        !ONBOARDING_DEMO_KINDS.has(session.kind)
      ) {
        return false;
      }
      this._onboardingDemoSession = {
        id: session.id,
        kind: session.kind,
        startedAt: Date.now(),
      };
      return this.windowManager.beginOnboardingDemo(session.kind);
    });

    ipcMain.handle("onboarding-demo-end", (_event, id) => {
      if (this._onboardingDemoSession?.id === id) {
        // Session cleanup rides on the teardown hook above.
        this.windowManager.endOnboardingDemo();
      }
      return true;
    });

    ipcMain.handle("onboarding-demo-stop", (_event, id) => {
      if (this._onboardingDemoSession?.id !== id) return false;
      return this.windowManager.stopOnboardingDemoRecording();
    });

    ipcMain.handle("onboarding-demo-publish", (_event, event) => {
      const session = this._onboardingDemoSession;
      if (!session || !event || event.kind !== session.kind) return false;
      if (!ONBOARDING_DEMO_STATUSES.has(event.status)) return false;
      const text = typeof event.text === "string" ? event.text.slice(0, 20000) : undefined;
      const message = typeof event.message === "string" ? event.message.slice(0, 500) : undefined;
      const tool = typeof event.tool === "string" ? event.tool.slice(0, 64) : undefined;
      const level = Number.isFinite(event.level)
        ? Math.min(1, Math.max(0, event.level))
        : undefined;
      broadcastToWindows("onboarding-demo-event", {
        demoId: session.id,
        kind: session.kind,
        status: event.status,
        text,
        message,
        tool,
        level,
      });
      return true;
    });

    // Every panel showing the same credentials and model shares one answer.
    const cachedConnectionCheck = createConnectionCheckCache();
    const runPaidKeyCheck = createPaidKeyCheck(() =>
      path.join(app.getPath("userData"), PAID_KEY_CHECKS_FILE)
    );
    const checkProviderConnection = async (config) => {
      if (config?.provider === "corti" && config?.scope === "transcription") {
        try {
          const clientId = String(config.clientId || "").trim();
          const clientSecret = String(config.clientSecret || "").trim();
          if (clientId && clientSecret) {
            await getCortiToken({
              environment: config.environment || "us",
              tenant: String(config.tenant || "").trim() || "base",
              clientId,
              clientSecret,
            });
          } else {
            await this._mintStoredCortiToken({
              environment: config.environment,
              tenant: config.tenant,
            });
          }
          return { success: true };
        } catch (error) {
          return describeCortiTokenFailure(error);
        }
      }
      return testProviderConnection(config, proxyFetch, runPaidKeyCheck);
    };
    handleRemoteProduct("test-provider-connection", (_event, config) =>
      cachedConnectionCheck(config, () => checkProviderConnection(config))
    );

    ipcMain.handle("window-minimize", () => {
      if (this.windowManager.controlPanelWindow) {
        this.windowManager.controlPanelWindow.minimize();
      }
    });

    ipcMain.handle("window-maximize", () => {
      if (this.windowManager.controlPanelWindow) {
        if (this.windowManager.controlPanelWindow.isMaximized()) {
          this.windowManager.controlPanelWindow.unmaximize();
        } else {
          this.windowManager.controlPanelWindow.maximize();
        }
      }
    });

    ipcMain.handle("window-close", () => {
      if (this.windowManager.controlPanelWindow) {
        this.windowManager.controlPanelWindow.close();
      }
    });

    ipcMain.handle("window-is-maximized", () => {
      if (this.windowManager.controlPanelWindow) {
        return this.windowManager.controlPanelWindow.isMaximized();
      }
      return false;
    });

    ipcMain.handle("snap-to-meeting-mode", () => {
      this.windowManager.snapControlPanelToMeetingMode();
    });

    ipcMain.handle("restore-from-meeting-mode", () => {
      this.windowManager.restoreControlPanelFromMeetingMode();
      this.meetingDetectionEngine?.setMeetingModeActive(false);
    });

    ipcMain.handle("hide-window", (_event, options) => {
      this.windowManager.hideDictationPanel({ onlyIfIdle: options?.onlyIfIdle === true });
    });

    ipcMain.handle("show-dictation-panel", () => {
      this.windowManager.showDictationPanel({ reposition: true });
    });

    ipcMain.handle("open-settings-section", async (_event, section) => {
      if (
        !isSettingsTarget(section) &&
        !isProviderSettingsTarget(section) &&
        !isPlansBillingTarget(section) &&
        section !== UPGRADE_PROMPT_TARGET
      ) {
        return { success: false };
      }
      await this.windowManager.openSettings(section);
      return { success: true };
    });

    ipcMain.handle("capture-dictation-target", async () => {
      // Recording start awaits this handler, so the Linux/Windows window probe
      // runs in the background: a stalled AT-SPI peer would otherwise hold the
      // microphone for seconds (#1944). Its consumers wait for it themselves.
      void this.selectionManager?.captureTarget?.();
      const pid = (await this.textEditMonitor?.captureTargetPid?.()) ?? null;
      return { success: true, pid };
    });

    // Which kind of app the dictation is going into, and the user's rule for it.
    // Runs while the user speaks; window titles and URLs never leave main.
    ipcMain.handle("resolve-dictation-target", async (_event, matchers = []) => {
      const context = await this.selectionManager?.getTargetAppContext?.();
      const resolution = resolveDictationTarget(context, Array.isArray(matchers) ? matchers : []);
      debugLogger.debug("Dictation target resolved", {
        appCategory: resolution.appCategory,
        matchedRuleId: resolution.matchedRuleId,
        hasWindowTitle: !!context?.windowTitle,
        hasUrlHost: !!context?.urlHost,
      });
      return resolution;
    });

    ipcMain.handle("list-dictation-target-apps", async () => {
      try {
        return await listDictationTargetApps();
      } catch (error) {
        debugLogger.warn("Failed to list dictation target apps", { error: error?.message });
        return { installedApps: [] };
      }
    });

    ipcMain.handle("force-stop-dictation", () => {
      if (this.windowManager?.forceStopMacCompoundPush) {
        this.windowManager.forceStopMacCompoundPush("manual");
      }
      return { success: true };
    });

    ipcMain.handle("set-main-window-interactivity", (event, shouldCapture) => {
      this.windowManager.setMainWindowInteractivity(Boolean(shouldCapture));
      return { success: true };
    });

    ipcMain.handle("set-main-window-input-region", (event, region) => {
      if (event.sender !== this.windowManager.mainWindow?.webContents) return null;
      return this.windowManager.setMainWindowInputRegion(region);
    });

    ipcMain.handle("get-main-window-horizontal-direction", () => {
      return this.windowManager.getMainWindowHorizontalDirection();
    });

    ipcMain.handle("set-notification-interactivity", (event, interactive) => {
      this.windowManager.setNotificationInteractivity(event.sender, Boolean(interactive));
      return { success: true };
    });

    ipcMain.handle("resize-main-window", (event, sizeKey) => {
      return this.windowManager.resizeMainWindow(sizeKey);
    });

    ipcMain.handle("resize-assistant-window-to-content", (event, surfaceHeight) => {
      return this.windowManager.resizeAssistantWindowToContent(surfaceHeight);
    });

    ipcMain.handle("resize-dictation-error-window-to-content", (event, surfaceHeight) => {
      return this.windowManager.resizeDictationErrorWindowToContent(surfaceHeight);
    });

    // Counts changes to any key in Settings. A streaming socket keeps the count it
    // was opened under, so a start never reuses one authenticated before a change.
    let credentialGeneration = 0;
    const getMeetingConnectionKey = (options) =>
      buildMeetingConnectionKey(
        options,
        options.provider === "sarvam-realtime" ? sarvamKeyGeneration : credentialGeneration
      );
    // Renderers learn of a change from the environment manager's secret-key-changed event.
    const saveSecretKey = (getter, saver, storeKey) => (_event, key) => {
      if (typeof key !== "string") throw new TypeError("API key must be a string");
      // Committing an unedited key field saves the same value again.
      const changed = this.environmentManager[getter]() !== key;
      const result = this.environmentManager[saver](key);
      if (changed) {
        credentialGeneration += 1;
        if (storeKey === "sarvamApiKey") sarvamKeyGeneration += 1;
      }
      return result;
    };

    ipcMain.handle("get-sarvam-key-generation", () => sarvamKeyGeneration);
    for (const k of BYOK_API_KEYS) {
      ipcMain.handle(`get-${k.base}-key`, () => this.environmentManager[k.get]());
      ipcMain.handle(`save-${k.base}-key`, saveSecretKey(k.get, k.save, k.storeKey));
    }

    ipcMain.handle("db-save-transcription", async (event, text, rawText, options) => {
      const result = this.databaseManager.saveTranscription(text, rawText, options);
      if (result?.success && result?.transcription) {
        setImmediate(() => {
          const transcription = this.databaseManager.getTranscriptionById(result.transcription.id);
          if (transcription) broadcastToWindows("transcription-added", transcription);
        });
      }
      return result;
    });

    ipcMain.handle("db-account-changed-since", (_event, occurredAt) =>
      this.databaseManager.accountChangedSince(occurredAt)
    );

    ipcMain.handle("db-get-transcriptions", async (event, limit = 50, options = {}) => {
      return this.databaseManager.getTranscriptions(limit, options);
    });

    ipcMain.handle("analytics-record-event", async (_event, input) => {
      // The renderer only warns when this write fails, then saves the
      // transcription as completed anyway -- leaving a row the backfill is
      // the only thing that will ever reconcile.
      const result = this.databaseManager.recordAnalyticsEvent(input);
      // Dictation and the control panel are separate renderers, so the
      // Insights view can only learn about a new event through the main process.
      if (result?.success && !result.ignored) {
        setImmediate(() => {
          broadcastToWindows("analytics-changed");
        });
      }
      return result;
    });

    ipcMain.handle("analytics-get-summary", async () => {
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.getAnalyticsSummary();
    });

    ipcMain.handle("analytics-get-pending", async (_event, limit, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.getPendingAnalyticsEvents(limit, accountId);
    });

    ipcMain.handle("analytics-mark-synced", async (_event, eventIds, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.markAnalyticsEventsSynced(eventIds, accountId);
    });

    ipcMain.handle("analytics-get-pending-deletes", async (_event, limit, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.getPendingAnalyticsDeletes(limit, accountId);
    });

    ipcMain.handle("analytics-hard-delete", async (_event, eventIds, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.hardDeleteAnalyticsEvents(eventIds, accountId);
    });

    ipcMain.handle("analytics-get-pending-clear", async (_event, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.getPendingAnalyticsClear(accountId);
    });

    ipcMain.handle("analytics-complete-clear", async (_event, clearedThrough, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      return this.databaseManager.completeAnalyticsClear(clearedThrough, accountId);
    });

    ipcMain.handle("analytics-count-unclaimed", async (_event, context) => {
      assertAnalyticsSyncContext(context);
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.countUnclaimedAnalyticsEvents();
    });

    ipcMain.handle("analytics-count-awaiting-upload", async (_event, context) => {
      const accountId = assertAnalyticsSyncContext(context);
      await this._ensureAnalyticsHistoryBackfilled();
      return this.databaseManager.countAnalyticsEventsAwaitingUpload(accountId);
    });

    ipcMain.handle(
      "analytics-claim-anonymous",
      async (_event, accountId, expectedAuthGeneration) => {
        const state = tokenStore.getState();
        if (!state.token || state.generation !== expectedAuthGeneration) {
          return { success: false, claimed: 0, code: "AUTH_CONTEXT_CHANGED" };
        }
        const result = this.databaseManager.claimAnonymousAnalyticsEvents(accountId);
        // Claimed rows are only pushed by the Insights view's reload, and the
        // claim itself changes nothing it renders, so tell it to reload.
        if (result?.claimed > 0) {
          setImmediate(() => {
            broadcastToWindows("analytics-changed");
          });
        }
        return result;
      }
    );

    ipcMain.handle("db-clear-transcriptions", async (event) => {
      const result = this.databaseManager.clearTranscriptions();
      if (result?.success) {
        // Only the cleared history's recordings: another account's stay.
        this.audioStorageManager.deleteAudioForTranscriptions(result.ids);
        setImmediate(() => {
          broadcastToWindows("transcriptions-cleared", {
            cleared: result.cleared,
          });
          broadcastToWindows("analytics-changed");
        });
      }
      return { success: result.success, cleared: result.cleared };
    });

    ipcMain.handle("db-delete-transcription", async (event, id) => {
      return this.deleteTranscriptionInternal(id);
    });

    // Audio storage handlers
    ipcMain.handle("save-transcription-audio", async (event, id, audioBuffer, metadata) => {
      const transcription = this.databaseManager.getTranscriptionById(id);
      const timestamp = transcription?.timestamp || null;
      const result = this.audioStorageManager.saveAudio(id, Buffer.from(audioBuffer), timestamp);
      if (result.success) {
        this.databaseManager.updateTranscriptionAudio(id, {
          hasAudio: 1,
          audioDurationMs: metadata?.durationMs || null,
          provider: metadata?.provider || null,
          model: metadata?.model || null,
        });
        const updated = this.databaseManager.getTranscriptionById(id);
        if (updated) broadcastToWindows("transcription-updated", updated);
      }
      return result;
    });

    ipcMain.handle("merge-audio-segments", async (_event, segments) => {
      try {
        if (!Array.isArray(segments) || segments.length < 2 || segments.length > 100) {
          throw new Error("Invalid audio segment count");
        }
        const normalized = segments.map((segment) => {
          if (!segment?.buffer || typeof segment.mimeType !== "string") {
            throw new Error("Invalid audio segment");
          }
          return { buffer: Buffer.from(segment.buffer), mimeType: segment.mimeType };
        });
        const { mergeAudioSegments } = require("./ffmpegUtils");
        const buffer = await mergeAudioSegments(normalized);
        // Slice to a real ArrayBuffer: Buffers sent over IPC arrive as Uint8Array,
        // and pooled Buffers share a larger underlying allocation.
        return {
          success: true,
          buffer: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
          mimeType: "audio/webm",
        };
      } catch (error) {
        debugLogger.error("Failed to merge recovered audio segments", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-audio-path", async (event, id) => {
      if (!this.databaseManager.getTranscriptionById(id)) return null;
      return this.audioStorageManager.getAudioPath(id);
    });

    ipcMain.handle("show-audio-in-folder", async (event, id) => {
      if (!this.databaseManager.getTranscriptionById(id)) return { success: false };
      const filePath = this.audioStorageManager.getAudioPath(id);
      if (!filePath) return { success: false };
      shell.showItemInFolder(filePath);
      return { success: true };
    });

    ipcMain.handle("get-audio-buffer", async (event, id) => {
      if (!this.databaseManager.getTranscriptionById(id)) return null;
      const buffer = this.audioStorageManager.getAudioBuffer(id);
      // Sliced like merge-audio-segments: a small file is read into Node's
      // shared Buffer pool, whose .buffer also holds other Buffers' bytes.
      return buffer
        ? buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength)
        : null;
    });

    ipcMain.handle("delete-transcription-audio", async (event, id) => {
      // Only a recording of a dictation the active account can see.
      if (!this.databaseManager.getTranscriptionById(id)) return { success: false };
      const result = this.audioStorageManager.deleteAudio(id);
      if (result.success) {
        this.databaseManager.updateTranscriptionAudio(id, {
          hasAudio: 0,
          audioDurationMs: null,
          provider: null,
          model: null,
        });
      }
      return result;
    });

    ipcMain.handle("get-audio-storage-usage", async () => {
      return this.audioStorageManager.getStorageUsage({
        exceptTranscriptionIds: this.databaseManager.getOtherAccountTranscriptionIds(),
      });
    });

    const handleRetentionSettings = createRetentionSettingsHandler({
      getCurrentSettings: () => this._retentionSettings,
      getOwner: () => this.windowManager.mainWindow?.webContents,
      hasSynced: () => this._retentionSettingsSynced,
      onSettingsChanged: (settings) => {
        this._retentionSettings = settings;
        this._retentionSettingsSynced = true;
        this._runRetentionCleanup();
        // First point at which the local-history switch is known to be real.
        // After the sweep, so expired transcripts are gone before they can be
        // reconstructed into counters the sweep would only have to purge.
        void this._ensureAnalyticsHistoryBackfilled();
      },
    });
    ipcMain.on("retention-settings-changed", (event, incoming) => {
      handleRetentionSettings(event, incoming);
      if (event.sender !== this.windowManager.mainWindow?.webContents) return;
      const rawCaptureDays = incoming?.annotateCaptureRetentionDays;
      if (typeof rawCaptureDays !== "number" || !Number.isFinite(rawCaptureDays)) return;
      const days = Math.trunc(rawCaptureDays);
      if (days < 0 || days === this._captureRetentionDays) return;
      this._captureRetentionDays = days;
      this._pruneExpiredCaptures();
    });

    ipcMain.handle("delete-all-audio", async () => {
      // Another account's recordings stay, as with Clear history.
      const result = this.audioStorageManager.deleteAllAudio({
        exceptTranscriptionIds: this.databaseManager.getOtherAccountTranscriptionIds(),
      });
      // Only a failed directory listing fails without an ID, and it deleted nothing.
      if (result.failed && result.failedIds.length === 0) {
        return { deleted: result.deleted, failed: true };
      }
      try {
        // Files that were already missing still clear their flags; failed deletes keep theirs.
        const ids = this.databaseManager
          .getTranscriptionIdsWithAudio()
          .filter((id) => !result.failedIds.includes(String(id)));
        if (ids.length > 0) {
          this.databaseManager.clearAudioFlags(ids);
        }
      } catch (error) {
        debugLogger.error(
          "Failed to clear audio flags after delete-all",
          { error: error.message },
          "audio-storage"
        );
        return { deleted: result.deleted, failed: true };
      }
      return { deleted: result.deleted, failed: result.failed };
    });

    ipcMain.handle("get-transcription-by-id", async (event, id) => {
      return this.databaseManager.getTranscriptionById(id);
    });

    // Every window's AudioManager can hold the mic open outside a recording, so
    // gate the audio-evidence meeting detector until they all release. A
    // renderer that reloads or goes away releases implicitly — otherwise a
    // crash mid-hold would gate detection for the rest of the session.
    ipcMain.on("mic-warm-hold-changed", (event, active) => {
      if (!active) {
        this._releaseMicHold(event.sender);
        return;
      }
      if (this._micHoldSenders.has(event.sender.id)) return;
      const release = () => this._releaseMicHold(event.sender);
      this._micHoldSenders.set(event.sender.id, release);
      event.sender.on("destroyed", release);
      event.sender.on("did-finish-load", release);
      this.meetingDetectionEngine?.setMicWarmHold(true);
    });

    // Hotkey handlers run in main, while AudioManager owns the real lifecycle
    // in the dictation renderer. Only confirmed renderer state may change the
    // main-process recording gate. Preparing reserves it before the renderer
    // opens the mic; an older attempt cannot release a newer reservation.
    ipcMain.handle(
      "dictation-lifecycle-state-changed",
      (event, state, attempt, voiceAgentRequested) => {
        const dictationWindow = this.windowManager.mainWindow;
        if (!isFromWindow(event, dictationWindow) || typeof attempt !== "string" || !attempt) {
          return false;
        }
        return this.windowManager.setDictationLifecycleState(
          state,
          attempt,
          voiceAgentRequested === true
        );
      }
    );

    // Dictionary handlers
    ipcMain.on("auto-learn-changed", (_event, enabled) => {
      // Both renderer windows re-sync this on mount — ignore same-value updates (#1080).
      const { changed, enabled: next } = applyAutoLearnSetting(this._autoLearnEnabled, enabled);
      if (!changed) return;
      this._autoLearnEnabled = next;
      if (!this._autoLearnEnabled) {
        if (this._autoLearnDebounceTimer) {
          clearTimeout(this._autoLearnDebounceTimer);
          this._autoLearnDebounceTimer = null;
        }
        this._autoLearnLatestData = null;
      }
      debugLogger.debug("[AutoLearn] Setting changed", { enabled: this._autoLearnEnabled });
    });

    ipcMain.handle("db-get-dictionary", async () => {
      return this.databaseManager.getDictionary();
    });

    // `listsAccountId`: whose list the sending window shows. Until the account
    // change reaches it, saving would copy the last account's list into this one.
    const isListFromOtherAccount = (listsAccountId) =>
      listsAccountId !== undefined && listsAccountId !== this.databaseManager.activeAccountId;

    ipcMain.handle("db-set-dictionary", async (event, words, listsAccountId) => {
      if (!Array.isArray(words)) {
        throw new Error("words must be an array");
      }
      if (isListFromOtherAccount(listsAccountId)) return { success: false, stale: true };
      const result = this.databaseManager.setDictionary(words);
      this.parakeetManager.refreshHotwordsSoon();
      return result;
    });

    ipcMain.handle("db-seed-dictionary", async (_event, words) => {
      if (!Array.isArray(words)) {
        throw new Error("words must be an array");
      }
      const result = this.databaseManager.seedDictionary(words);
      if (result.seeded) this.parakeetManager.refreshHotwordsSoon();
      return result;
    });

    ipcMain.handle("db-apply-dictionary-changes", async (_event, changes, listsAccountId) => {
      const { add, remove } = changes ?? {};
      if (add !== undefined && !Array.isArray(add)) {
        throw new Error("add must be an array");
      }
      if (remove !== undefined && !Array.isArray(remove)) {
        throw new Error("remove must be an array");
      }
      if (isListFromOtherAccount(listsAccountId)) {
        return { success: false, added: 0, removed: 0, stale: true };
      }
      const result = this.databaseManager.applyDictionaryChanges({ add, remove });
      this.parakeetManager.refreshHotwordsSoon();
      return result;
    });

    ipcMain.handle("db-get-pending-dictionary", async () => {
      return this.databaseManager.getPendingDictionary();
    });

    ipcMain.handle("db-get-pending-dictionary-deletes", async () => {
      return this.databaseManager.getPendingDictionaryDeletes();
    });

    ipcMain.handle("db-get-dictionary-by-client-id", async (_event, clientDictId) => {
      return this.databaseManager.getDictionaryEntryByClientId(clientDictId);
    });

    ipcMain.handle(
      "db-upsert-dictionary-from-cloud",
      async (_event, cloudEntry, expectedAuthGeneration) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.upsertDictionaryFromCloud(cloudEntry);
      }
    );

    ipcMain.handle(
      "db-mark-dictionary-synced",
      async (
        _event,
        id,
        cloudId,
        serverUpdatedAt,
        expectedWord,
        expectedSource,
        serverSource,
        pushed,
        expectedAuthGeneration
      ) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.markDictionaryEntrySynced(
          id,
          cloudId,
          serverUpdatedAt,
          expectedWord,
          expectedSource,
          serverSource,
          pushed
        );
      }
    );

    ipcMain.handle("db-hard-delete-dictionary", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.hardDeleteDictionaryEntry(id);
    });

    ipcMain.handle("db-clear-dictionary-cloud-id", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return { success: false, stale: true };
      return this.databaseManager.clearDictionaryCloudId(id);
    });

    ipcMain.handle("db-keep-newer-dictionary-edit", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.keepNewerDictionaryEdit(id);
    });

    ipcMain.handle("db-get-dictionary-entries-by-words", async (_event, words) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      return this.databaseManager.getDictionaryEntriesByWords(words);
    });

    ipcMain.handle("db-mark-dictionary-words-shared", async (_event, words, sharedAt, options) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      const pendingWords = options?.pendingWords ?? [];
      if (!Array.isArray(pendingWords)) throw new Error("pendingWords must be an array");
      if (isStaleSyncAck(options?.expectedAuthGeneration)) return { marked: [], stale: true };
      return this.databaseManager.markDictionaryWordsShared(words, sharedAt, { pendingWords });
    });

    ipcMain.handle("db-retire-moved-dictionary-words", async (_event, words, options) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      if (isStaleSyncAck(options?.expectedAuthGeneration)) return { retired: [], stale: true };
      return this.databaseManager.retireMovedDictionaryWords(words, {
        includeSynced: options?.includeSynced !== false,
      });
    });

    ipcMain.handle("db-revive-retired-dictionary-words", async (_event, words, options) => {
      if (!Array.isArray(words)) throw new Error("words must be an array");
      if (isStaleSyncAck(options?.expectedAuthGeneration)) return { revived: [], stale: true };
      return this.databaseManager.reviveRetiredDictionaryWords(words);
    });

    ipcMain.handle("db-get-moved-dictionary-words", async () => {
      return this.databaseManager.getMovedDictionaryWords();
    });

    const requireWorkspaceId = (workspaceId) => {
      if (typeof workspaceId !== "string" || !workspaceId) {
        throw new Error("workspaceId must be a non-empty string");
      }
    };

    ipcMain.handle("db-shared-dictionary-get", async (_event, workspaceId) => {
      requireWorkspaceId(workspaceId);
      return this.databaseManager.getSharedDictionary(workspaceId);
    });

    ipcMain.handle("db-shared-dictionary-apply-pull", async (_event, workspaceId, change) => {
      requireWorkspaceId(workspaceId);
      const { upserts = [], deletedIds = [], meta } = change ?? {};
      if (!Array.isArray(upserts) || !Array.isArray(deletedIds)) {
        throw new Error("upserts and deletedIds must be arrays");
      }
      return this.databaseManager.applySharedDictionaryPull(workspaceId, {
        upserts,
        deletedIds,
        meta,
      });
    });

    ipcMain.handle("db-shared-dictionary-replace", async (_event, workspaceId, full) => {
      requireWorkspaceId(workspaceId);
      if (!Array.isArray(full?.entries)) throw new Error("entries must be an array");
      return this.databaseManager.replaceSharedDictionary(workspaceId, {
        entries: full.entries,
        meta: full.meta,
      });
    });

    ipcMain.handle("db-shared-dictionary-apply-hides", async (_event, workspaceId, change) => {
      requireWorkspaceId(workspaceId);
      const { hidden = [], unhidden = [] } = change ?? {};
      if (!Array.isArray(hidden) || !Array.isArray(unhidden)) {
        throw new Error("hidden and unhidden must be arrays");
      }
      return this.databaseManager.applySharedDictionaryHides(workspaceId, { hidden, unhidden });
    });

    ipcMain.handle("db-shared-dictionary-replace-hides", async (_event, workspaceId, hidden) => {
      requireWorkspaceId(workspaceId);
      if (!Array.isArray(hidden)) throw new Error("hidden must be an array");
      return this.databaseManager.replaceSharedDictionaryHides(workspaceId, hidden);
    });

    ipcMain.handle(
      "db-shared-dictionary-clear",
      async (_event, workspaceId, expectedGeneration) => {
        if (generationChanged(expectedGeneration)) return { ...AUTH_CONTEXT_CHANGED, changed: 0 };
        if (workspaceId != null) requireWorkspaceId(workspaceId);
        return this.databaseManager.clearSharedDictionary(workspaceId);
      }
    );

    ipcMain.handle("db-shared-dictionary-prune", async (_event, keepWorkspaceIds) => {
      if (!Array.isArray(keepWorkspaceIds)) throw new Error("keepWorkspaceIds must be an array");
      keepWorkspaceIds.forEach(requireWorkspaceId);
      return this.databaseManager.pruneSharedDictionary(keepWorkspaceIds);
    });

    ipcMain.handle("dictionary-set-shared-hints", async (_event, promptHints, hotwordHints) => {
      const isWordList = (value) =>
        Array.isArray(value) && value.every((word) => typeof word === "string");
      const isHints = (value) => isWordList(value?.space) && isWordList(value?.workspace);
      if (!isHints(promptHints)) return;
      this._sharedDictionaryHints = {
        space: [...promptHints.space],
        workspace: [...promptHints.workspace],
      };

      const suppressed = hotwordHints?.suppressedPersonal;
      const accountId = hotwordHints?.accountId ?? null;
      if (
        !isHints(hotwordHints) ||
        (suppressed !== undefined && !isWordList(suppressed)) ||
        (accountId !== null && (typeof accountId !== "string" || !accountId))
      ) {
        this._clearDictionaryHotwordHints();
        return;
      }
      const activeAccountId = this.databaseManager.activeAccountId;
      // A saved snapshot can arrive before startup validates its owner. Once
      // bound, ignore late snapshots from another account.
      if (!accountId || (activeAccountId !== null && accountId !== activeAccountId)) return;
      this._dictionaryHotwordHints = {
        accountId,
        space: [...hotwordHints.space],
        workspace: [...hotwordHints.workspace],
        suppressedPersonal: new Set((suppressed ?? []).map(dictionaryWordKey)),
      };
      this.parakeetManager.refreshHotwordsSoon();
    });

    ipcMain.handle("db-broadcast-dictionary-updated", async () => {
      // Emit the normalized list straight from SQLite so renderers see the
      // post-dedupe truth, never a caller-supplied payload.
      const words = this.databaseManager.getDictionary();
      broadcastToWindows("dictionary-updated", words);
      this.parakeetManager.refreshHotwordsSoon();
      return { success: true };
    });

    ipcMain.handle("db-get-snippets", async () => {
      return this.databaseManager.getSnippets();
    });

    ipcMain.handle("db-set-snippets", async (_event, snippets, listsAccountId) => {
      if (!Array.isArray(snippets)) {
        throw new Error("snippets must be an array");
      }
      if (isListFromOtherAccount(listsAccountId)) return { success: false, stale: true };
      return this.databaseManager.setSnippets(snippets);
    });

    ipcMain.handle("db-seed-snippets", async (_event, snippets) => {
      if (!Array.isArray(snippets)) {
        throw new Error("snippets must be an array");
      }
      return this.databaseManager.seedSnippets(snippets);
    });

    ipcMain.handle("db-get-pending-snippets", async () => {
      return this.databaseManager.getPendingSnippets();
    });

    ipcMain.handle("db-get-pending-snippet-deletes", async () => {
      return this.databaseManager.getPendingSnippetDeletes();
    });

    ipcMain.handle(
      "db-get-snippet-for-cloud-merge",
      async (_event, cloudEntry, expectedAuthGeneration) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.getSnippetForCloudMerge(cloudEntry);
      }
    );

    ipcMain.handle(
      "db-upsert-snippet-from-cloud",
      async (_event, cloudEntry, expectedAuthGeneration) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.upsertSnippetFromCloud(cloudEntry);
      }
    );

    ipcMain.handle(
      "db-mark-snippet-synced",
      async (
        _event,
        id,
        cloudId,
        serverUpdatedAt,
        expectedTrigger,
        expectedReplacement,
        expectedAuthGeneration
      ) => {
        if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
        return this.databaseManager.markSnippetSynced(
          id,
          cloudId,
          serverUpdatedAt,
          expectedTrigger,
          expectedReplacement
        );
      }
    );

    ipcMain.handle("db-hard-delete-snippet", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.hardDeleteSnippet(id);
    });

    ipcMain.handle("db-clear-snippet-cloud-id", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return { success: false, stale: true };
      return this.databaseManager.clearSnippetCloudId(id);
    });

    ipcMain.handle("db-keep-newer-snippet-edit", async (_event, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      return this.databaseManager.keepNewerSnippetEdit(id);
    });

    ipcMain.handle("db-broadcast-snippets-updated", async () => {
      const snippets = this.databaseManager.getSnippets();
      broadcastToWindows("snippets-updated", snippets);
      return { success: true };
    });

    ipcMain.handle("undo-learned-corrections", async (_event, words) => {
      try {
        if (!Array.isArray(words) || words.length === 0) {
          return { success: false };
        }
        const validWords = words.filter((w) => typeof w === "string" && w.trim().length > 0);
        if (validWords.length === 0) {
          return { success: false };
        }
        const saveResult = this.databaseManager.applyDictionaryChanges({ remove: validWords });
        if (saveResult?.success === false) {
          debugLogger.debug("[AutoLearn] Undo failed to save dictionary", {
            error: saveResult.error,
          });
          return { success: false };
        }
        broadcastToWindows("dictionary-updated", this.databaseManager.getDictionary());
        this.parakeetManager.refreshHotwordsSoon();
        debugLogger.debug("[AutoLearn] Undo: removed words", { words: validWords });
        return { success: true };
      } catch (err) {
        debugLogger.debug("[AutoLearn] Undo failed", { error: err.message });
        return { success: false };
      }
    });

    ipcMain.handle(
      "db-save-note",
      async (
        event,
        title,
        content,
        noteType,
        sourceFile,
        audioDuration,
        folderId,
        spaceId,
        transcript,
        writeGuard
      ) => {
        if (isStaleNoteWrite(writeGuard)) return { success: false, error: "Account changed" };
        const result = this.databaseManager.saveNote(
          title,
          content,
          noteType,
          sourceFile,
          audioDuration,
          folderId,
          spaceId,
          transcript,
          writeGuard
        );
        if (result?.success && result?.note) {
          setImmediate(() => broadcastToWindows("note-added", result.note));
          this.notifyVectorChanges();
          this._asyncMirrorWrite(result.note);
        }
        return result;
      }
    );

    ipcMain.handle("db-get-note", async (event, id) => {
      return this.databaseManager.getNote(id);
    });

    ipcMain.handle("db-get-notes", async (event, noteType, limit, folderId, spaceId, spaceIds) => {
      return this.databaseManager.getNotes(noteType, limit, folderId, spaceId, spaceIds);
    });

    ipcMain.handle("db-get-space-notes", async (event, spaceId, limit) => {
      return this.databaseManager.getNotesForSpace(spaceId, limit);
    });

    ipcMain.handle("db-get-note-undos", () => this.databaseManager.getNoteUndos());
    ipcMain.handle("db-claim-note-undo", (_event, token) =>
      this.databaseManager.claimNoteUndo(token)
    );
    ipcMain.handle("db-discard-note-undo", (_event, id, token) =>
      this.databaseManager.discardNoteUndo(id, token)
    );
    ipcMain.handle("db-undo-note-update", (_event, token) => {
      const result = this.databaseManager.undoNoteUpdate(token);
      if (result?.success && result?.note) {
        setImmediate(() => broadcastToWindows("note-updated", result.note));
        this.notifyVectorChanges();
        this._asyncMirrorWrite(result.note);
      }
      return result;
    });

    ipcMain.handle("db-update-note", async (event, id, updates, options) => {
      if (isStaleNoteWrite(options?.writeGuard))
        return { success: false, error: "Account changed" };
      const result = this.databaseManager.updateNote(id, updates, options);
      if (result?.success && result?.note) {
        setImmediate(() => broadcastToWindows("note-updated", result.note));
        this.notifyVectorChanges();
        this._asyncMirrorWrite(result.note);
        if (updates.participants) {
          this._tryAutoLabelOneOnOne(id);
          this._refreshMeetingSpeakerConfigFromNote(id, result.note);
        }
      }
      return result;
    });

    ipcMain.handle("db-delete-note", async (event, id) => {
      return this.deleteNoteInternal(id);
    });

    ipcMain.handle(
      "db-search-notes",
      async (event, query, limit, spaceId, folderId, spaceIds, titleOnly) => {
        return this.databaseManager.searchNotes(
          query,
          limit,
          spaceId,
          folderId,
          spaceIdsArgument(spaceIds),
          titleOnly === true
        );
      }
    );

    ipcMain.handle(
      "db-semantic-search-notes",
      async (event, query, limit = 5, spaceId, folderId, requestedSpaceIds) => {
        // The assistant names the spaces in its workspace scope; an empty or
        // malformed list reads nothing rather than everything.
        const spaceIds = spaceIdsArgument(requestedSpaceIds);
        if (spaceIds?.length === 0) return [];
        try {
          // Qdrant payload updates are best-effort. Use its space filter to
          // reduce the candidate set, then validate every scoped vector hit
          // against SQLite before it can enter the fused ranking.
          const overFetch = folderId != null ? limit * 4 : limit * 2;
          const must = [];
          if (spaceId != null) must.push({ key: "space_id", match: { value: spaceId } });
          if (spaceIds) must.push({ key: "space_id", match: { any: spaceIds } });
          const vectorFilter = must.length > 0 ? { must } : undefined;
          const [ftsResults, vectorResults] = await Promise.all([
            this.databaseManager.searchNotes(query, overFetch, spaceId, folderId, spaceIds),
            this.getSemanticSearch?.()?.search(query, overFetch, vectorFilter),
          ]);
          if (vectorResults == null) return ftsResults.slice(0, limit);
          const scopedIds = new Set(
            this.databaseManager.getNoteIdsInScope(
              spaceId,
              folderId,
              vectorResults.map(({ noteId }) => noteId),
              spaceIds
            )
          );

          // Filter low-confidence semantic matches before RRF
          const filteredVectorResults = vectorResults.filter(
            ({ noteId, score }) => score > 0.3 && scopedIds.has(noteId)
          );

          // Reciprocal Rank Fusion (K=60, matching cloud implementation)
          const scores = new Map();
          ftsResults.forEach((note, i) => {
            scores.set(note.id, (scores.get(note.id) || 0) + 1 / (60 + i));
          });
          filteredVectorResults.forEach(({ noteId }, i) => {
            scores.set(noteId, (scores.get(noteId) || 0) + 1 / (60 + i));
          });

          const rankedIds = [...scores.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([id]) => id);

          const noteMap = new Map();
          ftsResults.forEach((n) => noteMap.set(n.id, n));
          for (const id of rankedIds) {
            if (!noteMap.has(id)) {
              const note = this.databaseManager.getNote(id);
              if (note) noteMap.set(id, note);
            }
          }

          return rankedIds.map((id) => noteMap.get(id)).filter(Boolean);
        } catch (error) {
          debugLogger.error("Semantic search failed, falling back to FTS5", {
            error: error.message,
          });
          return this.databaseManager.searchNotes(query, limit, spaceId, folderId, spaceIds);
        }
      }
    );

    ipcMain.handle("db-update-note-cloud-id", async (event, id, cloudId) => {
      return this.databaseManager.updateNoteCloudId(id, cloudId);
    });

    ipcMain.handle("db-update-note-share-state", async (event, id, state) => {
      const note = this.databaseManager.updateNoteShareState(id, state);
      if (note) {
        setImmediate(() => broadcastToWindows("note-updated", note));
      }
      return note;
    });

    ipcMain.handle("db-get-folders", async (event, spaceId) => {
      return this.databaseManager.getFolders(spaceId);
    });

    // Notes that left the device-only list are filed, indexed and visible in
    // every window, and the list itself changed.
    const publishDeviceNoteChange = (movedNotes) => {
      this.notifyVectorChanges();
      this.noteFiles.notesMoved();
      setImmediate(() => {
        // A claimed tombstone syncs but must not appear in the renderer's list.
        for (const note of movedNotes) {
          if (!note.deleted_at) broadcastToWindows("note-updated", note);
        }
        broadcastToWindows("device-notes-changed");
      });
    };

    ipcMain.handle("db-get-device-notes", async () => this.databaseManager.getDeviceNotes());

    ipcMain.handle("db-get-device-note", async (_event, id) =>
      isRowIdArgument(id) ? this.databaseManager.getDeviceNote(id) : null
    );

    ipcMain.handle("db-move-device-notes", async (_event, request) => {
      const { noteIds, folderId, workspaceId = null, targetFolderId, accountId } = request ?? {};
      const namesNotes = Array.isArray(noteIds) && noteIds.length > 0;
      // The database reads a request naming neither as "move everything".
      if (
        !(namesNotes || isRowIdArgument(folderId)) ||
        (noteIds !== undefined && !(namesNotes && noteIds.every(isRowIdArgument))) ||
        (folderId !== undefined && !isRowIdArgument(folderId)) ||
        (targetFolderId !== undefined && !isRowIdArgument(targetFolderId)) ||
        !isWorkspaceIdArgument(workspaceId)
      ) {
        return INVALID_DEVICE_NOTES_REQUEST;
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      const { moved, skipped, code } = this.databaseManager.moveDeviceNotesToPrivate({
        noteIds,
        folderId,
        workspaceId,
        targetFolderId,
      });
      if (code) return { success: false, code, error: "The folder is no longer available" };
      if (moved.length > 0) publishDeviceNoteChange(moved);
      return { success: true, moved, skipped };
    });

    ipcMain.handle("db-get-stand-in-ownership-candidates", async () =>
      this.databaseManager.getStandInOwnershipCandidates()
    );

    ipcMain.handle("db-resolve-stand-in-ownership", async (_event, request) => {
      const { noteId, cloudId, owned, accountId } = request ?? {};
      if (
        !isRowIdArgument(noteId) ||
        typeof cloudId !== "string" ||
        !cloudId ||
        typeof owned !== "boolean"
      ) {
        return INVALID_DEVICE_NOTES_REQUEST;
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      const { claimed, note } = this.databaseManager.resolveStandInOwnership(
        noteId,
        cloudId,
        owned
      );
      if (claimed) publishDeviceNoteChange(note ? [note] : []);
      return { claimed };
    });

    ipcMain.handle("db-create-folder", (_event, name, spaceId, writeGuard, parentFolderId) =>
      isStaleNoteWrite(writeGuard)
        ? { success: false, error: "Account changed" }
        : this.createFolderWithEffects(name, spaceId, parentFolderId, writeGuard?.destination)
    );

    ipcMain.handle("db-delete-folder", async (event, id) => {
      const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });
      this._captureSubfolderDeletionNotes(id, snapshots);
      const result = this.databaseManager.deleteFolder(id);
      if (result?.success) {
        this.notifyVectorChanges();
        this._mirrorRemovedFolder(result, snapshots);
        // Subfolders first, as the database deleted them. Each event names every
        // note the delete took, so a recording in one of them hears of it.
        const noteIds = result.noteIds ?? [];
        setImmediate(() => {
          for (const folderId of result.folderIds ?? [id]) {
            broadcastToWindows("folder-deleted", { id: folderId, noteIds });
          }
        });
      }
      return withoutOtherAccountsNotes(result);
    });

    ipcMain.handle("db-rename-folder", async (event, id, name) => {
      const result = this.databaseManager.renameFolder(id, name);
      if (result?.success && result?.folder) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("folder-renamed", result.folder));
      }
      return result;
    });

    ipcMain.handle("db-move-folder-to-space", async (event, id, spaceId) => {
      const result = this.databaseManager.moveFolderToSpace(id, spaceId);
      if (result?.success) {
        // Qdrant payloads carry space_id — the triggers journaled the moved notes.
        this.notifyVectorChanges();
        this.noteFiles.containersChanged();
        if (result.folder) {
          setImmediate(() => broadcastToWindows("folder-synced", result.folder));
        }
      }
      return result;
    });

    ipcMain.handle("db-set-folder-parent", async (event, id, parentFolderId, writeGuard) => {
      if (isStaleNoteWrite(writeGuard)) return { success: false, error: "Account changed" };
      const result = this.databaseManager.setFolderParent(id, parentFolderId ?? null);
      if (result?.success && result?.folder) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("folder-synced", result.folder));
      }
      return result;
    });

    ipcMain.handle("db-get-folder-note-counts", async () => {
      return this.databaseManager.getFolderNoteCounts();
    });

    ipcMain.handle("db-get-spaces", async () => {
      return this.databaseManager.getSpaces();
    });

    ipcMain.handle("db-has-other-account-rows", () => this.databaseManager.hasOtherAccountRows());
    ipcMain.handle("db-has-unclaimed-legacy-rows", () =>
      this.databaseManager.hasUnclaimedLegacyRows()
    );

    ipcMain.handle("set-active-workspace-scope", (_event, scope) => {
      if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
        return { success: false, error: "Invalid workspace scope" };
      }
      const { activeWorkspaceId = null, defaultWorkspaceId = null, accountId } = scope;
      if (!isWorkspaceIdArgument(activeWorkspaceId) || !isWorkspaceIdArgument(defaultWorkspaceId)) {
        return { success: false, error: "Invalid workspace scope" };
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      this.databaseManager.setActiveWorkspaceScope({ activeWorkspaceId, defaultWorkspaceId });
      observeDictationWorkspace({
        accountId: getScope().accountId,
        workspaceId: activeWorkspaceId,
      });
      return { success: true };
    });

    ipcMain.handle("get-private-space-id", (_event, workspaceId = null, expectedAuthGeneration) => {
      if (!isWorkspaceIdArgument(workspaceId)) return null;
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return null;
      return this.databaseManager.getPrivateSpaceId(workspaceId);
    });

    // Personal cloud rows without recorded placement fall back to the account's
    // default Private, never the active workspace's.
    ipcMain.handle("get-default-private-space-id", (_event, expectedAuthGeneration) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return null;
      return this.databaseManager.getDefaultPrivateSpaceId();
    });

    ipcMain.handle("bind-default-private-space", (_event, defaultWorkspaceId, accountId) => {
      if (typeof defaultWorkspaceId !== "string" || !defaultWorkspaceId.trim()) {
        return { success: false, error: "Invalid workspace" };
      }
      if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
        return ACCOUNT_CHANGED_RESULT;
      }
      if (!this.databaseManager.activeAccountId) {
        return { success: false, code: "SIGNED_OUT", error: "No account is signed in" };
      }
      this.databaseManager.bindDefaultPrivateSpace(defaultWorkspaceId);
      this.noteFiles.containersChanged();
      broadcastToWindows(
        "space-synced",
        this.databaseManager.getSpace(this.databaseManager.getDefaultPrivateSpaceId())
      );
      // Moved notes carry their space in Qdrant payloads; the triggers journaled them.
      this.notifyVectorChanges();
      return { success: true };
    });

    ipcMain.handle("copy-note-to-space", (_event, noteId, targetSpaceId, folderId = null) => {
      if (
        !isRowIdArgument(noteId) ||
        !isRowIdArgument(targetSpaceId) ||
        (folderId !== null && !isRowIdArgument(folderId))
      ) {
        return null;
      }
      const note = this.databaseManager.copyNoteToSpace(noteId, targetSpaceId, folderId);
      if (note) {
        setImmediate(() => broadcastToWindows("note-added", note));
        this.notifyVectorChanges();
        this._asyncMirrorWrite(note);
      }
      return note;
    });

    ipcMain.handle(
      "relocate-private-space",
      (_event, fromWorkspaceId, toWorkspaceId = null, accountId) => {
        if (
          typeof fromWorkspaceId !== "string" ||
          !fromWorkspaceId.trim() ||
          !isWorkspaceIdArgument(toWorkspaceId)
        ) {
          return { success: false, error: "Invalid workspace" };
        }
        if (isForOtherAccount(accountId, this.databaseManager.activeAccountId)) {
          return ACCOUNT_CHANGED_RESULT;
        }
        if (!this.databaseManager.activeAccountId) {
          return { success: false, code: "SIGNED_OUT", error: "No account is signed in" };
        }
        const moved = this.databaseManager.relocatePrivateSpace(fromWorkspaceId, toWorkspaceId);
        this.noteFiles.containersChanged();
        if (moved.notes > 0 || moved.folders > 0) {
          const targetId =
            toWorkspaceId == null
              ? this.databaseManager.getDefaultPrivateSpaceId()
              : this.databaseManager.getPrivateSpaceId(toWorkspaceId);
          broadcastToWindows("space-synced", this.databaseManager.getSpace(targetId));
        }
        // Moved notes carry their space in Qdrant payloads; the triggers journaled them.
        if (moved.notes > 0) this.notifyVectorChanges();
        return { success: true, ...moved };
      }
    );

    // The account the auth server says a bearer belongs to, asked the way the
    // renderer resolves its own session: null when the bearer has no session,
    // undefined when there was no usable answer. Every window scopes the
    // account as its session resolves, so requests for one bearer share a lookup.
    let pendingOwner = null;
    let guestRevision = 0;
    const lookupSessionOwner = async (token) => {
      try {
        const response = await proxyFetch(getSessionUrl(getRendererAuthUrl()), {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
          signal: AbortSignal.timeout(10_000),
        });
        if (response.status === 401) return null;
        if (!response.ok) return undefined;
        const answer = await response.json();
        if (answer === null || answer?.user === null) return null;
        const userId = answer?.user?.id;
        return typeof userId === "string" && userId ? userId : undefined;
      } catch (error) {
        debugLogger.warn("Could not look up the signed-in account", {
          error: error?.message,
        });
        return undefined;
      }
    };

    ipcMain.handle("set-active-account-scope", async (_event, accountId, expectedGeneration) => {
      let state = tokenStore.getState();
      const verdict = accountScopeBinding.evaluateScopeRequest({
        accountId,
        expectedGeneration,
        token: state.token,
        generation: state.generation,
      });
      if (!verdict.ok) {
        return {
          success: false,
          code: verdict.code,
          error:
            verdict.code === "INVALID_ACCOUNT"
              ? "Invalid account scope"
              : "Authentication context changed before account scoping",
        };
      }
      // A no-session answer can leave the bearer and generation unchanged.
      // Even a repeated guest verdict supersedes outstanding owner checks.
      if (accountId === null) {
        guestRevision++;
        pendingOwner = null;
      }
      // The renderer names the account; only the auth server knows whose bearer
      // this is. A binding that already pairs this bearer with the account was
      // checked when it was written, so this asks once per sign-in or rotation.
      if (
        accountId !== null &&
        accountScopeBinding.resolveBootAccountScope({
          token: state.token,
          binding: accountScopeBinding.read(),
        }) !== accountId
      ) {
        const revision = guestRevision;
        if (pendingOwner?.token !== state.token || pendingOwner.generation !== state.generation) {
          pendingOwner = { ...state, promise: lookupSessionOwner(state.token) };
        }
        const lookup = pendingOwner;
        const owner = await lookup.promise;
        if (pendingOwner === lookup) pendingOwner = null;
        const current = tokenStore.getState();
        if (
          revision !== guestRevision ||
          current.token !== state.token ||
          current.generation !== state.generation
        ) {
          return {
            success: false,
            code: "AUTH_CONTEXT_CHANGED",
            error: "Authentication context changed before account scoping",
          };
        }
        if (owner !== accountId) {
          return owner === undefined
            ? {
                success: false,
                code: "ACCOUNT_UNVERIFIED",
                error: "Could not verify the account of the signed-in credential",
              }
            : {
                success: false,
                code: "ACCOUNT_MISMATCH",
                error: "The signed-in credential does not belong to this account",
              };
        }
        state = current;
      }
      const previousScope = accountScopeBinding.resolveActiveAccountScope({
        ...state,
        binding: accountScopeBinding.read(),
      });
      if ((previousScope?.accountId ?? null) === accountId) accountScopeBinding.retryPendingWrite();
      affiliateLinks.setAccountScope(accountId, state.generation);
      const accountChanged = this.databaseManager.activeAccountId !== accountId;
      // Every window asks again whenever its auth state moves, so most calls repeat the scope
      // this process last applied. A repeat changes nothing below: the claims only find rows
      // written signed out, which can't appear while an account is active (see saveTranscription
      // for the one that can), and the flushes ran for this scope already. Nor does it broadcast:
      // every window reacts to the broadcast, and those reactions led back here.
      if (
        !accountChanged &&
        this._appliedAccountScope?.accountId === accountId &&
        this._appliedAccountScope.generation === state.generation &&
        (accountId === null
          ? previousScope === null
          : accountScopeBinding.matchesActiveAccountScope(previousScope, {
              accountId,
              authGeneration: state.generation,
            }))
      ) {
        // Retry only failed calendar work. Rebroadcasting the account scope
        // here would make every window request it again on a persistent error.
        const claimed = this._calendarClaimPending && this._claimSignedOutCalendarLogins();
        this._calendarAccountsChanged({ retryOnly: !claimed });
        return { success: true };
      }
      const guest = accountId === null && !state.token;
      const scopeChanged =
        accountChanged || (accountId !== null && previousScope?.accountId !== accountId);
      // Work a guest started needs no account's leave to go on: the new verdict
      // decides it when it lands. Leaving an account does end its work.
      const leftAccount =
        accountChanged && typeof this.databaseManager.activeAccountId === "string";
      if (accountChanged) this._meetingAdmission?.cancelPending();
      if (accountChanged && !leftAccount && accountId !== null) {
        for (const operation of this._productRequests.values()) {
          if (operation.guestLocalDictation && operation.accountId === null)
            operation.accountId = accountId;
        }
      }
      // Deletion itself ends the session. If a refresh sees that first, let the
      // dispatched DELETE receive its answer under the guest's device policy.
      // The cloud request and local cleanup still check the original credential.
      if (leftAccount && accountId === null && state.token) {
        for (const operation of this._productRequests.values()) {
          if (operation.deletionGeneration === state.generation) operation.accountId = null;
        }
      }
      if (leftAccount) this._localModelPolicy?.cancelJobs();
      if (leftAccount) this._retireAccountProductStreams?.(this.databaseManager.activeAccountId);
      // A rotated bearer no longer matches the stored binding, so this also
      // holds for the same account: that only re-scopes the policy, and only a
      // different account ends the work and meeting already running.
      if (scopeChanged) {
        this.updateManager?.invalidatePolicy();
        this._audioFeaturePolicy?.invalidate();
        if (leftAccount) {
          this._audioFeaturePolicy?.cancelJobs();
          this._stopMeetingForPolicy?.("accountChanged");
        }
        if (accountChanged) {
          this._retireEnterpriseAudio?.(false, "accountChanged");
          this._enterpriseAudioOwner = null;
        }
        this.windowManager.retireMeetingNotificationScope();
        this.windowManager.annotateWindow?.dismiss();
        this.windowManager.annotateWindow?.clearAttachedCapture();
        this._cancelCalendarAuthorizations();
      }
      if (accountChanged) {
        this._activeAccountSessionStartGeneration = tokenStore.getState().generation;
        this._noteFilesSync?.flushSync();
      }
      this.databaseManager.setActiveAccountId(accountId);
      this.databaseManager.claimSignedOutLocalRows();
      this.databaseManager.claimLegacyRowsOfOnlyAccount();
      // After those two: they give the account the signed-out chats this moves
      // out of the stand-in along with the notes.
      const privateNotesClaimed = this._claimSignedOutPrivateNotes();
      const calendarLoginsClaimed = this._claimSignedOutCalendarLogins();
      this.databaseManager.ensureAccountDefaultFolders();
      this._flushAccountRepairMirrors();
      // After the claims, so the new account's notes include the ones it took over.
      if (accountChanged) {
        this.noteFiles.accountChanged();
        if (this._captureRetentionDays > 0) this._pruneExpiredCaptures();
      }
      if (accountChanged) {
        if (this._dictionaryHotwordHints?.accountId === accountId) {
          this.parakeetManager.refreshHotwordsSoon();
        } else {
          this._clearDictionaryHotwordHints();
        }
      }
      if (accountId !== null) {
        accountScopeBinding.persist(accountId, state.token);
        scopedAccountByGeneration.set(state.generation, accountId);
      } else accountScopeBinding.clear();
      // After the scope moved: the verdict this fetches is stamped with the
      // account and cached under the binding, so neither may still be the old one.
      if (scopeChanged) {
        this._localModelPolicy?.invalidate(
          guest ? this.effectivePolicyManager.getCurrent() : undefined
        );
        this.effectivePolicyManager.invalidate();
      } else if (guest) this._localModelPolicy?.update(this.effectivePolicyManager.getCurrent());
      void this.updateManager?.refreshPolicy();
      void this.refreshEffectivePolicy();
      // A failed best-effort claim must remain eligible for the next scope request.
      this._appliedAccountScope = privateNotesClaimed
        ? { accountId, generation: state.generation }
        : null;
      broadcastToWindows(
        "active-account-scope-changed",
        accountId !== null ? { accountId, authGeneration: state.generation } : null
      );
      this._broadcastDatabaseAccountScope();
      if (accountChanged) this._broadcastAccountScopedSettings();
      this.connectorManager?.accountChanged();
      this._calendarAccountsChanged({ retryOnly: !accountChanged && !calendarLoginsClaimed });
      void this.connectorManager?.notifyStatusChanged();
      void this.metaActivation?.flush();
      void this.productEvents?.flush();
      return { success: true };
    });

    ipcMain.handle("get-active-account-scope", () =>
      accountScopeBinding.resolveActiveAccountScope({
        ...tokenStore.getState(),
        binding: accountScopeBinding.read(),
      })
    );

    // A tool can wait on folder lookup or a lock before writing; keep its original account.
    ipcMain.handle("get-note-write-guard", () => ({
      accountId: this.databaseManager.activeAccountId,
      authGeneration: tokenStore.getState().generation,
    }));

    // The binding above stops matching as soon as the token rotates, while the
    // database keeps the account until the renderer re-scopes it, so a window
    // taking its baseline from the binding reads that re-scope as a change.
    ipcMain.handle("get-database-account-scope", () => this.databaseManager.getAccountScope());

    // A successful remote deletion ends the server session. Another window
    // may clear the binding before Settings asks for the matching local cleanup.
    let completedDeletion = null;
    ipcMain.handle(
      "delete-account-data",
      async (_event, accountId, expectedGeneration, options) => {
        const state = tokenStore.getState();
        if (
          typeof accountId !== "string" ||
          accountId.trim().length === 0 ||
          !state.token ||
          state.generation !== expectedGeneration
        ) {
          return {
            success: false,
            code: "AUTH_CONTEXT_CHANGED",
            error: "Authentication context changed before local account cleanup",
          };
        }
        const remoteDeletionConfirmed = completedDeletion?.generation === state.generation;
        const binding = remoteDeletionConfirmed
          ? completedDeletion.binding
          : accountScopeBinding.read();
        if (
          accountScopeBinding.resolveBootAccountScope({ token: state.token, binding }) !== accountId
        ) {
          return {
            success: false,
            code: "ACCOUNT_MISMATCH",
            error: "Local account cleanup must match the signed-in account",
          };
        }
        try {
          const fence = captureAuthFence(tokenStore, expectedGeneration);
          // cleanup-app revokes the remaining logins after this account's
          // rows are gone. Ordinary account deletion only removes them locally.
          if (options?.erasingDevice === true) {
            await this.googleCalendarManager?.revokeTokens(accountId);
            fence.assertCurrent();
          }
          // Best effort; each revoke has a 5s deadline (connectorManager.js).
          // Erasing the device takes the calendar logins with it, so a grant
          // Gmail shares with a calendar is revoked too: cleanup-app runs
          // after this and finds no Gmail login left to revoke.
          await this.connectorManager?.disconnectAll(
            { erasingDevice: options?.erasingDevice === true },
            accountId
          );
          fence.assertCurrent();
          const snapshots = this._captureMirrorDeletionNotes({
            account_id: accountId,
            remoteDeletionConfirmed,
          });
          const result = this.databaseManager.deleteAccountData(accountId, {
            remoteDeletionConfirmed,
          });
          if (completedDeletion?.generation === state.generation) completedDeletion = null;
          let productEventsFailure;
          try {
            this.productEvents?.purge(accountId);
          } catch (error) {
            productEventsFailure = error;
          }
          this._calendarAccountsChanged();
          this.desktopAgent?.resetSession?.({ reason: "account_deleted" });
          this.audioStorageManager.deleteAudioForTranscriptions(result.deletedTranscriptionIds);
          if (Array.isArray(result.deletedCaptureFiles) && result.deletedCaptureFiles.length > 0) {
            const { deleteCaptureFiles } = require("./captureStorage");
            deleteCaptureFiles(result.deletedCaptureFiles);
          }
          try {
            const { annotateTempDirs } = require("./annotateDelivery");
            for (const dir of annotateTempDirs()) {
              fs.rmSync(dir, { recursive: true, force: true });
            }
          } catch {}
          this.metaActivation?.purge(accountId);
          try {
            this.desktopAgent?.deleteAccountRoutines?.(accountId, {
              erasingDevice: options?.erasingDevice === true,
            });
          } catch (error) {
            debugLogger.warn("Desktop routines account cleanup failed", {
              error: error.message,
            });
          }
          this.notifyVectorChanges();
          for (const noteId of result.deletedNoteIds) {
            this._asyncMirrorDelete(noteId, snapshots);
          }
          for (const note of result.relocatedNotes) {
            if (!note.deleted_at) this._asyncMirrorWrite(note);
          }
          this.noteFiles.containersChanged();
          // The account's rows are already gone, so a vault that won't delete
          // must not report the deletion as failed; a later deletion retries it.
          try {
            await this.enterpriseAudioCredentials?.removeAccount(accountId);
          } catch (error) {
            debugLogger.warn("Enterprise audio credential removal failed", {
              error: error.message,
            });
          }
          if (productEventsFailure) throw productEventsFailure;
          const sanitized = withoutOtherAccountsNotes(result);
          if (sanitized && typeof sanitized === "object") delete sanitized.deletedCaptureFiles;
          return { success: true, ...sanitized };
        } catch (error) {
          return {
            success: false,
            code:
              error?.code === "AUTH_CONTEXT_CHANGED"
                ? "AUTH_CONTEXT_CHANGED"
                : "LOCAL_ACCOUNT_CLEANUP_FAILED",
            error: error.message,
          };
        }
      }
    );

    ipcMain.handle("db-update-space", async (event, id, updates) => {
      const result = this.databaseManager.updateSpace(id, updates);
      if (result?.success && result.space) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("space-synced", result.space));
      }
      return result;
    });

    ipcMain.handle("db-purge-space", async (event, id, options) => {
      if (options?.expectedAuthGeneration !== undefined) {
        const state = tokenStore.getState();
        if (!state.token || state.generation !== options.expectedAuthGeneration) {
          return {
            success: false,
            error: "Authentication context changed before account cleanup",
            code: "AUTH_CONTEXT_CHANGED",
          };
        }
      }
      const snapshots = this._captureMirrorDeletionNotes({ space_id: id });
      const result = this.databaseManager.purgeSpace(id, options);
      if (result?.success) {
        if (!result.preservedForOtherAccounts) {
          // The purge row and the relocated notes' trigger rows drain together.
          this.databaseManager.addPendingVectorPurge(result.spaceId);
          this.notifyVectorChanges();
          for (const note of result.relocatedNotes ?? []) {
            this._asyncMirrorWrite(note);
          }
          for (const noteId of result.noteIds ?? []) {
            this._asyncMirrorDelete(noteId, snapshots);
          }
        }
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("space-purged", { spaceId: result.spaceId }));
      }
      return result;
    });

    ipcMain.handle("db-get-actions", async () => {
      return this.databaseManager.getActions();
    });

    ipcMain.handle("db-get-action", async (event, id) => {
      return this.databaseManager.getAction(id);
    });

    ipcMain.handle("db-create-action", async (event, name, description, prompt, icon, fields) => {
      const result = this.databaseManager.createAction(name, description, prompt, icon, fields);
      if (result?.success && result?.action) {
        setImmediate(() => {
          broadcastToWindows("action-created", result.action);
        });
      }
      return result;
    });

    ipcMain.handle("db-update-action", async (event, id, updates) => {
      const result = this.databaseManager.updateAction(id, updates);
      if (result?.success && result?.action) {
        setImmediate(() => {
          broadcastToWindows("action-updated", result.action);
        });
      }
      return result;
    });

    ipcMain.handle("db-delete-action", async (event, id) => {
      const result = this.databaseManager.deleteAction(id);
      if (result?.success) {
        setImmediate(() => {
          broadcastToWindows("action-deleted", { id });
        });
      }
      return result;
    });

    // One renderer owns a running turn or a recoverable question. Process lifecycle
    // events release it even when the renderer cannot run its effect cleanup.
    const conversationOwners = new Map();
    const conversationScope = () =>
      `${this.databaseManager.activeAccountId ?? ""}:${tokenStore.getState().generation}`;
    ipcMain.handle("claim-agent-conversation", (event, id, ownerId) => {
      if (
        !Number.isSafeInteger(id) ||
        typeof ownerId !== "string" ||
        !ownerId ||
        ownerId.length > 128
      ) {
        return { owned: false, conversation: null };
      }
      const conversation = this.databaseManager.getAgentConversation(id);
      if (!conversation) return { owned: false, conversation: null };
      const scope = conversationScope();
      let owner = conversationOwners.get(id);
      if (owner && owner.scope !== scope) {
        owner.release();
        owner = undefined;
      }
      if (owner) {
        return { owned: owner.sender === event.sender && owner.id === ownerId, conversation };
      }
      const sender = event.sender;
      const release = () => {
        if (conversationOwners.get(id) !== entry) return;
        conversationOwners.delete(id);
        sender.removeListener("destroyed", release);
        sender.removeListener("render-process-gone", release);
        sender.removeListener("did-navigate", release);
        broadcastToWindows("agent-conversation-released", { conversationId: id });
      };
      const entry = { sender, id: ownerId, scope, release };
      conversationOwners.set(id, entry);
      sender.once("destroyed", release);
      sender.once("render-process-gone", release);
      sender.on("did-navigate", release);
      return { owned: true, conversation };
    });
    ipcMain.handle("release-agent-conversation", (event, id, ownerId) => {
      const owner = conversationOwners.get(id);
      if (owner?.sender === event.sender && owner.id === ownerId) owner.release();
    });

    // Agent conversation handlers
    ipcMain.handle(
      "db-create-agent-conversation",
      async (event, title, noteId, spaceId, folderId) => {
        return this.databaseManager.createAgentConversation(title, noteId, spaceId, folderId);
      }
    );

    ipcMain.handle("db-get-conversations-for-note", async (event, noteId, limit) => {
      return this.databaseManager.getConversationsForNote(noteId, limit);
    });

    ipcMain.handle(
      "db-get-conversations-for-container",
      async (event, spaceId, folderId, limit) => {
        return this.databaseManager.getConversationsForContainer(spaceId, folderId, limit);
      }
    );

    ipcMain.handle("db-protect-conversation", (_, id, notes, deviceOnly, expectedAccountId) =>
      this.databaseManager.protectConversation(id, notes, deviceOnly, expectedAccountId)
    );

    ipcMain.handle("db-get-agent-conversations", async (event, limit) => {
      return this.databaseManager.getAgentConversations(limit);
    });

    ipcMain.handle("db-get-agent-conversation", async (event, id) => {
      const conversation = this.databaseManager.getAgentConversation(id);
      return conversation
        ? {
            ...conversation,
            has_active_turn: conversationOwners.get(id)?.scope === conversationScope(),
          }
        : null;
    });

    ipcMain.handle("db-delete-agent-conversation", async (event, id) => {
      const result = this.databaseManager.deleteAgentConversation(id);
      if (this.vectorIndex?.isReady?.()) {
        this.vectorIndex.deleteConversationChunks(id).catch(() => {});
      }
      return result;
    });

    ipcMain.handle("db-update-agent-conversation-title", async (event, id, title) => {
      return this.databaseManager.updateAgentConversationTitle(id, title);
    });

    ipcMain.handle(
      "db-add-agent-message",
      async (event, conversationId, role, content, metadata) => {
        const result = this.databaseManager.addAgentMessage(
          conversationId,
          role,
          content,
          metadata
        );
        if (result && this.vectorIndex?.isReady?.()) {
          const conv = this.databaseManager.getAgentConversation(conversationId);
          if (conv && conv.messages?.length % 3 === 0) {
            this.vectorIndex
              .upsertConversationChunks(conversationId, conv.title, conv.messages)
              .catch(() => {});
          }
        }
        return result;
      }
    );

    ipcMain.handle("db-update-agent-message", async (event, id, content, metadata) => {
      return this.databaseManager.updateAgentMessage(id, content, metadata);
    });

    ipcMain.handle(
      "db-fork-agent-conversation",
      async (event, conversationId, throughMessageId, forkContext) => {
        return this.databaseManager.forkAgentConversation(
          conversationId,
          throughMessageId,
          forkContext
        );
      }
    );

    ipcMain.handle("db-get-agent-messages", async (event, conversationId) => {
      return this.databaseManager.getAgentMessages(conversationId);
    });

    ipcMain.handle(
      "db-get-agent-conversations-with-preview",
      async (event, limit, offset, includeArchived, spaceIds = null) => {
        return this.databaseManager.getAgentConversationsWithPreview(
          limit,
          offset,
          includeArchived,
          spaceIdsArgument(spaceIds)
        );
      }
    );

    ipcMain.handle(
      "db-search-agent-conversations",
      async (event, query, limit, spaceIds = null) => {
        return this.databaseManager.searchAgentConversations(
          query,
          limit,
          spaceIdsArgument(spaceIds)
        );
      }
    );

    ipcMain.handle("db-archive-agent-conversation", async (event, id) => {
      return this.databaseManager.archiveAgentConversation(id);
    });

    ipcMain.handle("db-unarchive-agent-conversation", async (event, id) => {
      return this.databaseManager.unarchiveAgentConversation(id);
    });

    ipcMain.handle("db-update-agent-conversation-cloud-id", async (event, id, cloudId) => {
      return this.databaseManager.updateAgentConversationCloudId(id, cloudId);
    });

    ipcMain.handle(
      "db-semantic-search-conversations",
      async (event, query, limit = 20, spaceIds = null) => {
        const scopeSpaceIds = spaceIdsArgument(spaceIds);
        const allowedIds = this.databaseManager.getConversationIdsInScope(scopeSpaceIds);
        if (allowedIds.length === 0) return [];
        if (this.vectorIndex?.isReady?.()) {
          try {
            const vectorResults = await this.vectorIndex.searchConversations(
              query,
              limit,
              allowedIds
            );
            if (vectorResults?.length > 0) {
              const currentIds = new Set(
                this.databaseManager.getConversationIdsInScope(scopeSpaceIds)
              );
              const ids = vectorResults
                .map((r) => r.conversationId)
                .filter((id) => currentIds.has(id));
              const previews = ids
                .map((id) => this.databaseManager.getAgentConversation(id))
                .filter(Boolean)
                .map((c) => ({
                  ...c,
                  message_count: c.messages?.length ?? 0,
                  last_message: c.messages?.[c.messages.length - 1]?.content,
                }));
              if (previews.length > 0) return previews;
            }
          } catch {
            // fall through to keyword search
          }
        }
        return this.databaseManager.searchAgentConversations(query, limit, scopeSpaceIds);
      }
    );

    // Notes sync
    // Full Backup reads personal rows too; SyncService applies the current consent.
    ipcMain.handle("db-get-pending-notes", (_, scope) =>
      SYNC_NOTE_QUEUES.has(scope) ? this.databaseManager.getPendingNotes(scope) : []
    );
    ipcMain.handle("db-get-pending-note-deletes", () =>
      this.databaseManager.getPendingNoteDeletes()
    );
    ipcMain.handle("db-get-note-by-client-id", (_, clientNoteId) =>
      this.databaseManager.getNoteByClientId(clientNoteId)
    );
    ipcMain.handle("db-get-note-for-cloud-row", (_, clientNoteId, cloudId) =>
      this.databaseManager.getNoteForCloudRow(clientNoteId, cloudId)
    );
    // A pull passes its sign-in generation so replacement accounts cannot accept its rows.
    ipcMain.handle(
      "db-upsert-note-from-cloud",
      (_, cloudNote, localFolderId, localSpaceId, expectedAuthGeneration, options) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) {
          return STALE_SYNC_ACK;
        }
        const note = this.databaseManager.upsertNoteFromCloud(
          cloudNote,
          localFolderId,
          localSpaceId,
          { newKeyIfTaken: options?.newKeyIfTaken === true }
        );
        if (note) {
          setImmediate(() => broadcastToWindows("note-synced", note));
          this.notifyVectorChanges();
          this.noteFiles.queueNote(note.id);
        }
        return note;
      }
    );
    ipcMain.handle("db-mark-note-creates-attempted", (_, clientNoteIds, expectedAuthGeneration) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) return [];
      return this.databaseManager.markNoteCreatesAttempted(clientNoteIds);
    });
    ipcMain.handle(
      "db-renew-note-cloud-identity",
      (_, id, clientNoteId, cloudId, spaceId, expectedAuthGeneration) => {
        if (
          !Number.isSafeInteger(expectedAuthGeneration) ||
          isStaleSyncAck(expectedAuthGeneration)
        ) {
          return STALE_SYNC_ACK;
        }
        const result = this.databaseManager.renewNoteCloudIdentity(
          id,
          clientNoteId,
          cloudId,
          spaceId
        );
        if (result.note) setImmediate(() => broadcastToWindows("note-synced", result.note));
        return result;
      }
    );
    ipcMain.handle("db-get-private-placement-backup-candidates", (_, expectedAuthGeneration) => {
      if (!Number.isSafeInteger(expectedAuthGeneration) || isStaleSyncAck(expectedAuthGeneration)) {
        return STALE_SYNC_ACK;
      }
      return this.databaseManager.getPrivatePlacementBackupCandidates();
    });
    ipcMain.handle(
      "db-get-private-placement-backup-rows",
      (_, expectedAuthGeneration, candidates) => {
        if (
          !Number.isSafeInteger(expectedAuthGeneration) ||
          isStaleSyncAck(expectedAuthGeneration)
        ) {
          return STALE_SYNC_ACK;
        }
        return this.databaseManager.getPrivatePlacementBackupRows(candidates);
      }
    );
    ipcMain.handle("db-queue-unlinked-private-folders", (_, expectedAuthGeneration) => {
      if (!Number.isSafeInteger(expectedAuthGeneration) || isStaleSyncAck(expectedAuthGeneration)) {
        return STALE_SYNC_ACK;
      }
      return this.databaseManager.queueUnlinkedPrivateFolders();
    });
    // Scope changes run before useAuth waits for the sync lock. Cloud ownership
    // evidence must still belong to the active account when its queued IPC lands.
    const assertSyncAccountScope = (expectedScope) => {
      const activeScope = accountScopeBinding.resolveActiveAccountScope({
        ...tokenStore.getState(),
        binding: accountScopeBinding.read(),
      });
      if (
        !accountScopeBinding.matchesActiveAccountScope(expectedScope, activeScope) ||
        this.databaseManager.activeAccountId !== expectedScope.accountId
      ) {
        throw new Error("Authentication context changed during sync acknowledgement");
      }
    };
    ipcMain.handle(
      "db-acknowledge-note-create",
      (_, id, snapshot, cloudId, cloudUpdatedAt, ownerUserId, options) => {
        if (
          options?.expectedAuthGeneration !== undefined &&
          isStaleSyncAck(options.expectedAuthGeneration)
        )
          return STALE_SYNC_ACK;
        const result = this.databaseManager.acknowledgeNoteCreate(
          id,
          snapshot,
          cloudId,
          cloudUpdatedAt,
          ownerUserId,
          options
        );
        if (result.note) {
          setImmediate(() => broadcastToWindows("note-synced", result.note));
          this.notifyVectorChanges();
          this.noteFiles.queueNote(result.note.id);
        }
        return result;
      }
    );
    ipcMain.handle(
      "db-mark-note-synced-if-unchanged",
      (
        _,
        id,
        snapshot,
        expectedCloudId,
        cloudUpdatedAt,
        ownerUserId,
        cloudRevision,
        cloudNote,
        expectedAuthGeneration
      ) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
          return STALE_SYNC_ACK;
        const result = this.databaseManager.markNoteSyncedIfUnchanged(
          id,
          snapshot,
          expectedCloudId,
          cloudUpdatedAt,
          ownerUserId,
          cloudRevision,
          cloudNote
        );
        // The ack took the server's copy of a field: refresh open editors.
        if (result.note) {
          setImmediate(() => broadcastToWindows("note-synced", result.note));
          this.notifyVectorChanges();
          this.noteFiles.queueNote(result.note.id);
        }
        return result;
      }
    );
    ipcMain.handle("db-set-note-cloud-base", (_, id, cloudUpdatedAt, cloudRevision, options) =>
      this.databaseManager.setNoteCloudBase(id, cloudUpdatedAt, cloudRevision, options)
    );
    ipcMain.handle("db-set-note-owner-from-cloud", (_, id, ownerUserId) =>
      this.databaseManager.setNoteOwnerFromCloud(id, ownerUserId)
    );
    ipcMain.handle("db-count-notes-missing-revision", (_, spaceKind) =>
      this.databaseManager.countNotesMissingRevision(spaceKind)
    );
    ipcMain.handle("db-count-team-notes-missing-owner", () =>
      this.databaseManager.countTeamNotesMissingOwner()
    );
    ipcMain.handle("db-mark-note-sync-error", (_, id) =>
      this.databaseManager.markNoteSyncError(id)
    );
    // No broadcast or mirror write: the note stays deleted until its delete is answered.
    ipcMain.handle("db-keep-deleted-note-transcript", (_, id, transcript, writeGuard) => {
      if (writeGuard === undefined || isStaleNoteWrite(writeGuard)) {
        return { success: false, error: "Account changed" };
      }
      return this.databaseManager.keepTranscriptOnDeletedNote(id, transcript);
    });
    ipcMain.handle("db-restore-note-after-denied-delete", (_, id) => {
      const result = this.databaseManager.restoreNoteAfterDeniedDelete(id);
      // Its files went when the delete was made locally.
      if (result?.success) this.noteFiles.queueNote(id);
      // A synced restore reaches its windows with the snapshot pull that replaces
      // it. A pending one keeps its own text, which that pull leaves alone.
      const restored = result?.pending ? this.databaseManager.getNote(id) : null;
      if (restored) setImmediate(() => broadcastToWindows("note-synced", restored));
      return result;
    });
    // A pulled delete names the copy it decided from (options.expected); main
    // leaves a row written since, so its text is decided again, not deleted.
    ipcMain.handle("db-hard-delete-note", (_, id, expectedAuthGeneration, options) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return STALE_SYNC_ACK;
      const expected =
        options?.expected && typeof options.expected === "object" ? options.expected : undefined;
      const snapshots = this._captureMirrorDeletionNotes({ id });
      const result = this.databaseManager.hardDeleteNote(id, { expected });
      if (result?.success) {
        this.notifyVectorChanges();
        this._asyncMirrorDelete(id, snapshots);
        setImmediate(() => broadcastToWindows("note-deleted", { id }));
      }
      return result;
    });

    // Folders sync
    ipcMain.handle("db-get-pending-folders", (_, scope) =>
      scope == null || scope === "private" || scope === "team"
        ? this.databaseManager.getPendingFolders(scope)
        : []
    );
    ipcMain.handle("db-get-folder-by-client-id", (_, clientFolderId) =>
      this.databaseManager.getFolderByClientId(clientFolderId)
    );
    ipcMain.handle("db-get-folder-by-cloud-id", (_, cloudId) =>
      typeof cloudId === "string" && cloudId
        ? this.databaseManager.getFolderByCloudId(cloudId)
        : null
    );
    // Pinned, and keyed afresh on request, like db-upsert-note-from-cloud.
    ipcMain.handle(
      "db-upsert-folder-from-cloud",
      (_, cloudFolder, localSpaceId, expectedAuthGeneration, options) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) {
          return STALE_SYNC_ACK;
        }
        const folder = this.databaseManager.upsertFolderFromCloud(cloudFolder, localSpaceId, {
          newKeyIfTaken: options?.newKeyIfTaken === true,
        });
        if (folder) {
          this.noteFiles.containersChanged();
          setImmediate(() => broadcastToWindows("folder-synced", folder));
        }
        return folder;
      }
    );
    ipcMain.handle(
      "db-acknowledge-folder-create",
      (
        _,
        id,
        snapshot,
        expectedCloudId,
        responseClientFolderId,
        cloudId,
        cloudUpdatedAt,
        expectedAuthGeneration
      ) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration)) {
          return STALE_SYNC_ACK;
        }
        return this.databaseManager.acknowledgeFolderCreate(
          id,
          snapshot,
          expectedCloudId,
          responseClientFolderId,
          cloudId,
          cloudUpdatedAt
        );
      }
    );
    ipcMain.handle(
      "db-mark-folder-synced-if-unchanged",
      (_, id, snapshot, expectedCloudId, expectedAuthGeneration) => {
        if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
          return STALE_SYNC_ACK;
        return this.databaseManager.markFolderSyncedIfUnchanged(id, snapshot, expectedCloudId);
      }
    );
    ipcMain.handle("db-ensure-account-default-folders", (_, foreignCloudIds, expectedScope) => {
      assertSyncAccountScope(expectedScope);
      const before = this.databaseManager.getFolders();
      this.databaseManager.ensureAccountDefaultFolders(
        Array.isArray(foreignCloudIds)
          ? foreignCloudIds.filter((cloudId) => typeof cloudId === "string")
          : []
      );
      this._flushAccountRepairMirrors();
      // A folder proved to be another account's is gone from this scope.
      const kept = new Set(this.databaseManager.getFolders().map((folder) => folder.id));
      setImmediate(() => {
        for (const { id } of before) {
          if (!kept.has(id)) broadcastToWindows("folder-deleted", { id });
        }
      });
    });
    ipcMain.handle("db-get-folder-id-map", () => this.databaseManager.getFolderIdMap());
    ipcMain.handle("db-apply-cloud-folder-parents", (_, links, expectedAuthGeneration) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return STALE_SYNC_ACK;
      const changed = this.databaseManager.applyCloudFolderParents(links);
      if (changed.length > 0) this.noteFiles.containersChanged();
      setImmediate(() => {
        for (const folder of changed) {
          broadcastToWindows("folder-synced", folder);
        }
      });
    });
    ipcMain.handle("db-get-pending-folder-deletes", () =>
      this.databaseManager.getPendingFolderDeletes()
    );
    ipcMain.handle("db-restore-folder-after-denied-delete", (_, id) => {
      const result = this.databaseManager.restoreFolderAfterDeniedDelete(id);
      if (!result?.success) return result;
      this.notifyVectorChanges();
      this.noteFiles.containersChanged();
      for (const note of result.notes ?? []) {
        this._asyncMirrorWrite(note);
      }
      // A stand-in folder also brings back the signed-out notes it holds; only
      // the account's own reach its windows.
      const notes = (result.notes ?? []).filter((note) => this.databaseManager.getNote(note.id));
      setImmediate(() => {
        if (result.folder) broadcastToWindows("folder-synced", result.folder);
        for (const subfolder of result.subfolders ?? []) {
          broadcastToWindows("folder-synced", subfolder);
        }
        for (const note of notes) {
          broadcastToWindows("note-synced", note);
        }
      });
      return { ...result, notes };
    });
    ipcMain.handle("db-hard-delete-folder", (_, id, expectedAuthGeneration, options) => {
      if (expectedAuthGeneration !== undefined && isStaleSyncAck(expectedAuthGeneration))
        return STALE_SYNC_ACK;
      const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });
      const result = this.databaseManager.hardDeleteFolder(id, options);
      if (result?.success) {
        this.notifyVectorChanges();
        // Notes a pulled delete unfiled to their space's top level are among the
        // relocated notes, so _mirrorRemovedFolder writes them.
        this._mirrorRemovedFolder(result, snapshots);
        setImmediate(() => {
          // Before the folder goes, so a window showing one of them keeps it open.
          for (const note of [...(result.preservedNotes ?? []), ...(result.unfiledNotes ?? [])]) {
            broadcastToWindows("note-updated", note);
          }
          broadcastToWindows("folder-deleted", { id, noteIds: result.noteIds ?? [] });
        });
      }
      return withoutOtherAccountsNotes(result);
    });
    // A private folder that left a team keeps the team's cloud identity until
    // sync detaches it, so the team's row stays the team's (D8).
    ipcMain.handle("db-fork-folder-identity", (_, id) =>
      this.databaseManager.forkFolderIdentity(id)
    );
    ipcMain.handle("db-relocate-revoked-folder", (_, id, privateSpaceId, preserveFolder) => {
      const snapshots = this._captureMirrorDeletionNotes({ folder_id: id });
      const result = this.databaseManager.relocateRevokedFolder(id, privateSpaceId, preserveFolder);
      if (result?.success) {
        // The triggers journaled the relocated and deleted notes. Mirror files live by
        // folder, so rewrite the relocated notes and drop the server-owned ones.
        this.notifyVectorChanges();
        this.noteFiles.containersChanged();
        const movedNotes = [...(result.relocatedNotes ?? []), ...(result.unfiledNotes ?? [])];
        for (const note of movedNotes) {
          this._asyncMirrorWrite(note);
        }
        for (const noteId of result.deletedNoteIds ?? []) {
          this._asyncMirrorDelete(noteId, snapshots);
        }
        // Other accounts' notes released to their space's top level.
        for (const note of result.releasedNotes ?? []) {
          if (!note.deleted_at) this._asyncMirrorWrite(note);
        }
        setImmediate(() => {
          if (result.folder) broadcastToWindows("folder-synced", result.folder);
          else broadcastToWindows("folder-deleted", { id });
          for (const note of movedNotes) {
            broadcastToWindows("note-updated", note);
          }
          for (const noteId of result.deletedNoteIds ?? []) {
            broadcastToWindows("note-deleted", { id: noteId });
          }
        });
      }
      return withoutOtherAccountsNotes(result, "releasedNotes");
    });

    // Renderer-side sync events (conflicts, revocation toasts, …) happen in
    // whichever window ran the pass — rebroadcast them to ALL windows.
    ipcMain.handle("broadcast-sync-event", (_, name, payload) => {
      broadcastToWindows("sync-event", { name, payload });
      return { success: true };
    });

    // Spaces sync
    ipcMain.handle("db-upsert-space-from-cloud", (_, cloudSpace) => {
      const space = this.databaseManager.upsertSpaceFromCloud(cloudSpace);
      if (space) {
        this.noteFiles.containersChanged();
        setImmediate(() => broadcastToWindows("space-synced", space));
      }
      return space;
    });
    ipcMain.handle("db-set-space-sync-status", (_, id, status) => {
      const result = this.databaseManager.setSpaceSyncStatus(id, status);
      if (result?.success && result.space) {
        // Live skeleton toggling: the tree keys pending/synced off this flag.
        setImmediate(() => broadcastToWindows("space-synced", result.space));
      }
      return result;
    });

    // Conversations sync
    ipcMain.handle("db-get-pending-conversations", () =>
      this.databaseManager.getPendingConversations()
    );
    ipcMain.handle("db-get-pending-conversation-deletes", () =>
      this.databaseManager.getPendingConversationDeletes()
    );
    ipcMain.handle("db-get-conversation-by-client-id", (_, clientId) =>
      this.databaseManager.getConversationByClientId(clientId)
    );
    ipcMain.handle("db-claim-conversation-from-cloud", (_, cloudConv, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.claimConversationFromCloud(cloudConv)
    );
    ipcMain.handle(
      "db-upsert-conversation-from-cloud",
      (_, cloudConv, messages, snapshot, expectedAuthGeneration) =>
        isStaleSyncAck(expectedAuthGeneration)
          ? STALE_SYNC_ACK
          : this.databaseManager.upsertConversationFromCloud(cloudConv, messages, snapshot)
    );
    ipcMain.handle("db-mark-conversation-create-attempted", (_, id, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.markConversationCreateAttempted(id)
    );
    ipcMain.handle("db-mark-conversation-pending", (_, id, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.markConversationPending(id)
    );
    ipcMain.handle("db-get-synced-linked-conversations", (_, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.getSyncedLinkedConversations()
    );
    ipcMain.handle("db-clear-conversation-create-attempted", (_, id) =>
      this.databaseManager.clearConversationCreateAttempted(id)
    );
    // Unlike the other tables' acks, a chat's is never dropped: its copy now
    // exists in the sender's cloud, and an unattributed chat left unlinked would
    // go up again under whichever account syncs next. It is recorded for the
    // account that sent it, which may no longer be the active one.
    ipcMain.handle(
      "db-acknowledge-conversation-create",
      (_, id, snapshot, cloudId, accountId, authGeneration) => {
        const sender = syncSenderAccount(accountId, authGeneration);
        if (!sender) return { success: false, outcome: "unresolved", cloud_id: null };
        return this.databaseManager.acknowledgeConversationCreate(id, snapshot, cloudId, sender);
      }
    );
    ipcMain.handle(
      "db-mark-conversation-synced",
      (_, id, cloudId, snapshot, cloudUpdatedAt, accountId, authGeneration) => {
        const sender = syncSenderAccount(accountId, authGeneration);
        if (!sender) return { success: false };
        return this.databaseManager.markConversationSynced(
          id,
          cloudId,
          snapshot,
          cloudUpdatedAt,
          sender
        );
      }
    );
    // As the create ack: the tombstone it answers is in the sender's cloud.
    ipcMain.handle(
      "db-replace-conversation-client-id",
      (_, id, expectedClientId, accountId, authGeneration) => {
        const sender = syncSenderAccount(accountId, authGeneration);
        if (!sender) return { success: false };
        return this.databaseManager.replaceConversationClientId(id, expectedClientId, sender);
      }
    );
    ipcMain.handle("db-hard-delete-conversation", (_, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      const result = this.databaseManager.hardDeleteConversation(id, true);
      if (result?.success) {
        setImmediate(() => broadcastToWindows("conversation-deleted", { id }));
      }
      return result;
    });

    // Transcriptions sync
    ipcMain.handle("db-get-pending-transcriptions", () =>
      this.databaseManager.getPendingTranscriptions()
    );
    ipcMain.handle("db-get-transcription-by-client-id", (_, clientId) =>
      this.databaseManager.getTranscriptionByClientId(clientId)
    );
    ipcMain.handle("db-get-transcription-by-cloud-id", (_, cloudId) =>
      this.databaseManager.getTranscriptionByCloudId(cloudId)
    );
    ipcMain.handle(
      "db-upsert-transcription-from-cloud",
      (_, cloudTranscription, expectedAuthGeneration) =>
        isStaleSyncAck(expectedAuthGeneration)
          ? STALE_SYNC_ACK
          : this.databaseManager.upsertTranscriptionFromCloud(cloudTranscription)
    );
    ipcMain.handle("db-mark-transcription-synced", (_, id, cloudId, expectedAuthGeneration) =>
      isStaleSyncAck(expectedAuthGeneration)
        ? STALE_SYNC_ACK
        : this.databaseManager.markTranscriptionSynced(id, cloudId)
    );
    ipcMain.handle("db-get-pending-transcription-deletes", () =>
      this.databaseManager.getPendingTranscriptionDeletes()
    );
    ipcMain.handle("db-hard-delete-transcription", (_, id, expectedAuthGeneration) => {
      if (isStaleSyncAck(expectedAuthGeneration)) return STALE_SYNC_ACK;
      const result = this.databaseManager.hardDeleteTranscription(id);
      if (result?.success) {
        this.audioStorageManager.deleteAudio(id);
        setImmediate(() => broadcastToWindows("transcription-deleted", { id }));
      }
      return result;
    });

    ipcMain.handle("export-note", async (event, noteId, format) => {
      try {
        const note = this.databaseManager.getNote(noteId);
        if (!note) return { success: false, error: "Note not found" };

        const { dialog } = require("electron");
        const fs = require("fs");
        const exportFormat =
          format === "txt"
            ? { name: "Text", extension: "txt" }
            : { name: "Markdown", extension: "md" };
        const safeName = (note.title || "Untitled").replace(/[/\\?%*:|"<>]/g, "-");

        const result = await dialog.showSaveDialog({
          defaultPath: `${safeName}.${exportFormat.extension}`,
          filters: [{ name: exportFormat.name, extensions: [exportFormat.extension] }],
        });

        if (result.canceled || !result.filePath) return { success: false };

        let exportContent;
        if (format === "txt") {
          const { markdownToPlainText } = await import("./markdownToPlainText.ts");
          exportContent = markdownToPlainText(note.content || "");
          if (!exportContent.trim() && note.enhanced_content) {
            exportContent = markdownToPlainText(note.enhanced_content);
          }
        } else {
          exportContent = note.enhanced_content || note.content;
        }

        fs.writeFileSync(result.filePath, exportContent, "utf-8");
        return { success: true };
      } catch (error) {
        debugLogger.error("Error exporting note", { error: error.message }, "notes");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("export-transcript", async (event, noteId, format, options) => {
      try {
        const note = this.databaseManager.getNote(noteId);
        if (!note) return { success: false, error: "Note not found" };

        const segments = JSON.parse(note.transcript || "[]");
        if (!segments.length) return { success: false, error: "No transcript available" };

        const speakerMappings = this._buildSpeakerMappings(noteId);

        const { dialog } = require("electron");
        const fs = require("fs");
        const exportFormats = {
          txt: { name: "Text", extension: "txt" },
          srt: { name: "SubRip Subtitles", extension: "srt" },
          json: { name: "JSON", extension: "json" },
          md: { name: "Markdown", extension: "md" },
        };
        const exportFormat = exportFormats[format] || exportFormats.txt;
        const safeName = (note.title || "Untitled").replace(/[/\\?%*:|"<>]/g, "-");

        const result = await dialog.showSaveDialog({
          defaultPath: `${safeName}.${exportFormat.extension}`,
          filters: [{ name: exportFormat.name, extensions: [exportFormat.extension] }],
        });

        if (result.canceled || !result.filePath) return { success: false };

        // The renderer resolves the original recorder from the space roster;
        // legacy segments need that fallback because they have no session recorder.
        const recorderLabel =
          typeof options?.recorderLabel === "string" ? options.recorderLabel.trim() : "";
        const formatOptions = { recorderLabel };
        const transcriptFormatter = require("./transcriptFormatter");
        let exportContent;
        if (format === "txt") {
          exportContent = transcriptFormatter.formatTxt(
            note,
            segments,
            speakerMappings,
            formatOptions
          );
        } else if (format === "srt") {
          exportContent = transcriptFormatter.formatSrt(
            segments,
            speakerMappings,
            note,
            formatOptions
          );
        } else if (format === "md") {
          exportContent = transcriptFormatter.formatMd(
            note,
            segments,
            speakerMappings,
            formatOptions
          );
        } else {
          exportContent = transcriptFormatter.formatJson(
            note,
            segments,
            speakerMappings,
            formatOptions
          );
        }

        fs.writeFileSync(result.filePath, exportContent, "utf-8");
        return { success: true };
      } catch (error) {
        debugLogger.error("Error exporting transcript", { error: error.message }, "notes");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("export-dictionary", async (event, words) => {
      try {
        const { dialog } = require("electron");
        const fs = require("fs");

        const result = await dialog.showSaveDialog({
          defaultPath: "dictionary.txt",
          filters: [{ name: "Text", extensions: ["txt"] }],
        });

        if (result.canceled || !result.filePath) return { success: false };

        fs.writeFileSync(result.filePath, words.join("\n"), "utf-8");
        return { success: true };
      } catch (error) {
        debugLogger.error("Error exporting dictionary", { error: error.message }, "dictionary");
        return { success: false, error: error.message };
      }
    });

    handleAudioFeature("select-audio-file", "upload", async (event, options = {}) => {
      const { dialog } = require("electron");
      const properties = ["openFile"];
      if (options.multiple === true) properties.push("multiSelections");
      const result = await dialog.showOpenDialog({
        properties,
        filters: [{ name: "Audio and Video Files", extensions: UPLOAD_AUDIO_EXTENSIONS }],
      });
      if (result.canceled || !result.filePaths.length) {
        return { canceled: true };
      }
      result.filePaths.forEach(approveAudioPath);
      if (options.multiple === true) {
        return { canceled: false, filePaths: result.filePaths };
      }
      return { canceled: false, filePath: result.filePaths[0] };
    });

    // Fired by the preload's getPathForFile for real drag-dropped files; a
    // renderer-constructed File yields "" there, so this can't be forged.
    ipcMain.on("approve-audio-path", (_event, filePath) => {
      approveAudioPath(filePath);
    });

    ipcMain.handle("get-file-size", async (_event, filePath) => {
      const fs = require("fs");
      try {
        if (typeof filePath !== "string") return 0;
        const real = resolveAllowedAudioPath(filePath);
        if (!real) return 0;
        const stats = fs.statSync(real);
        return stats.size;
      } catch {
        return 0;
      }
    });

    const activeUrlDownloads = new Map();
    this.activeUrlDownloads = activeUrlDownloads;
    let urlDownloadSeq = 0;

    // Clean up audio left by interrupted downloads, meetings and voice drafts.
    require("./urlAudioDownloader").sweepStaleTempArtifacts();

    handleRemoteProduct("download-url-audio", async (event, url, downloadId) => {
      const id =
        typeof downloadId === "string" && downloadId ? downloadId : `dl-${++urlDownloadSeq}`;
      const abortController = new AbortController();
      activeUrlDownloads.set(id, abortController);

      const cancel = {
        signal: abortController.signal,
        release: () => {
          if (activeUrlDownloads.get(id) === abortController) {
            activeUrlDownloads.delete(id);
          }
        },
      };
      return runAudioJob(event, "upload", cancel, async (signal) => {
        try {
          signal.throwIfAborted();
          if (typeof url !== "string" || url.length > 2048) {
            return { success: false, error: "Invalid URL", code: "INVALID_URL" };
          }
          const { download } = require("./urlAudioDownloader");
          const policySnapshot = this.effectivePolicyManager?.getCurrent?.();
          const allowSelfUpdate =
            !(policySnapshot?.managed && policySnapshot?.policy?.updates?.mode === "it_managed") &&
            this.updateManager?.updateMode !== "it_managed";
          const result = await download(
            url,
            (progress) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send("url-download-progress", { ...progress, downloadId: id });
              }
            },
            signal,
            { allowSelfUpdate }
          );
          return { success: true, ...result };
        } catch (error) {
          if (signal.aborted) {
            return {
              success: false,
              error: i18nMain.t("notes.upload.batchCancelled"),
              code: "DOWNLOAD_CANCELLED",
            };
          }
          debugLogger.error("URL audio download error", {
            error: error.message,
            code: error.code,
          });
          return { success: false, error: error.message, code: error.code || "DOWNLOAD_FAILED" };
        }
      });
    });

    // With an id, cancels that download; without, cancels all (unmount cleanup).
    ipcMain.handle("cancel-url-download", async (_event, downloadId) => {
      if (typeof downloadId === "string" && downloadId) {
        const controller = activeUrlDownloads.get(downloadId);
        if (!controller) return { success: false };
        controller.abort();
        activeUrlDownloads.delete(downloadId);
        return { success: true };
      }
      if (activeUrlDownloads.size === 0) return { success: false };
      for (const controller of activeUrlDownloads.values()) controller.abort();
      activeUrlDownloads.clear();
      return { success: true };
    });

    ipcMain.handle("delete-temp-file", async (event, filePath) => {
      try {
        if (typeof filePath !== "string") {
          return { success: false, error: "Invalid file path" };
        }
        const resolved = path.resolve(filePath);
        const basename = path.basename(resolved);
        if (!basename.startsWith("ow-url-") && !basename.startsWith("ow-diarize-")) {
          return { success: false, error: "Not an OpenWhispr temp file" };
        }
        const real = fs.realpathSync(resolved);
        let tempDir = getSafeTempDir();
        try {
          tempDir = fs.realpathSync(tempDir);
        } catch {}
        const rel = path.relative(tempDir, real);
        if (rel.startsWith("..") || path.isAbsolute(rel)) {
          return { success: false, error: "Not an OpenWhispr temp file" };
        }
        fs.unlinkSync(real);
        return { success: true };
      } catch (error) {
        debugLogger.warn("Failed to delete temp file", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("transcribe-audio-file", async (event, filePath, options = {}) => {
      const purpose = audioFilePurpose(filePath, options.purpose);
      const cancel = this._uploadCancelRegistry.register(options.requestId);
      return runAudioJob(event, purpose, cancel, async (signal) => {
        try {
          signal.throwIfAborted();
          if (typeof filePath !== "string") {
            return { success: false, error: "Invalid file path" };
          }
          const real = resolveAllowedAudioPath(filePath);
          if (!real) return { success: false, error: "File path not allowed" };
          return await this.transcribeLocalFile(real, {
            ...options,
            signal,
            onProgress: (payload) => {
              if (!event.sender.isDestroyed()) {
                event.sender.send("upload-transcription-progress", payload);
              }
            },
          });
        } catch (error) {
          if (error?.name === "AbortError" || signal?.aborted) {
            debugLogger.debug("Local audio file transcription cancelled", {
              requestId: options.requestId,
            });
            return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
          }
          debugLogger.error("Audio file transcription error", { error: error.message });
          return { success: false, error: error.message, code: error.code };
        }
      });
    });

    ipcMain.handle("capture-selected-text", async (event, options = {}) => {
      if (!this.selectionManager) {
        return { status: "unavailable", code: "selection_manager_unavailable" };
      }
      // A voice call reads the app in front as each turn is spoken, not the one
      // the window's hotkey was last pressed over; with the asking window
      // focused there is no field of another app to read.
      if (options.refreshTarget === true) {
        if (event.sender.isFocused()) {
          this.windowManager.agentWindow?._clearPressSlackTitle?.();
          return { status: "none" };
        }
        const targetPidPromise = this.textEditMonitor?.captureTargetPid?.();
        void this.selectionManager.captureTarget({ force: true });
        // As a press does: a Slack post the turn makes goes to the conversation open now.
        this.windowManager.agentWindow?._readSlackTitle(targetPidPromise);
        if (options.readSelection === false) return { status: "none" };
      }
      return this.selectionManager.captureSelectedText({
        probeEditable: options.probeEditable === true,
      });
    });

    ipcMain.handle("cancel-selection-edit", (_event, sessionId) => {
      this.selectionManager?.cancelSelectionEdit(sessionId);
    });

    ipcMain.handle("replace-selected-text", async (event, sessionId, text, options = {}) => {
      if (!this.selectionManager) {
        return { success: false, code: "selection_manager_unavailable" };
      }
      return this.selectionManager.replaceSelectedText(sessionId, text, {
        restoreClipboard: options.restoreClipboard !== false,
        allowClipboardFallback: options.allowClipboardFallback === true,
        webContents: event.sender,
      });
    });

    ipcMain.handle("paste-at-captured-target", async (event, sessionId, text) => {
      if (!this.selectionManager) {
        return { success: false, code: "selection_manager_unavailable" };
      }
      return this.selectionManager.pasteAtCapturedTarget(sessionId, text, {
        webContents: event.sender,
      });
    });

    ipcMain.handle("paste-text", async (event, text, options) => {
      // An onboarding demo already puts the transcript in its own textarea from
      // the demo event, and that textarea is what has focus — pasting on top of
      // it appends the same sentence a second time. This is a successful no-op,
      // not a completed paste, so callers can avoid reporting paste-dependent
      // fallbacks as if text reached another application.
      if (this.windowManager?.isOnboardingDemoActive()) {
        return { success: true, pasted: false };
      }

      // A raw paste lands exactly as given: no smart space, and no AutoLearn watching edits.
      const { raw, ...pasteOptions } = options ?? {};

      const mainWindow = this.windowManager?.mainWindow;
      const targetPid = this.textEditMonitor?.lastTargetPid || null;

      // Activating the target by PID is more reliable than hide()'s implicit
      // focus hand-off for Chromium apps like Claude desktop and Brave (#668).
      let activated = false;
      if (process.platform === "darwin" && this.textEditMonitor) {
        activated = await this.textEditMonitor.activateTargetPid();
      }

      if (!activated && mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()) {
        if (process.platform === "darwin") {
          mainWindow.hide();
          await new Promise((resolve) => setTimeout(resolve, 120));
          mainWindow.showInactive();
        } else {
          mainWindow.blur();
          // On Linux blur() leaves X focus on the pill, so the paste would land
          // in the pill.
          if (process.platform === "linux") this.windowManager.returnLinuxKeyboardFocus();
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
      }

      // Smart spacing (#856): append a trailing space so the next paste's leading
      // space self-corrects the gap. Reading the char before the cursor to space
      // the front instead would take a macOS Accessibility read costing hundreds
      // of ms — too slow for the paste hot path.
      const textToPaste = raw === true ? text : applySmartSpacing(text);

      // Windows: restore the foreground window captured at record start so the
      // paste lands in the field the user was dictating into, not wherever focus
      // drifted during transcription (#859). macOS handles this via
      // activateTargetPid above; Linux re-detects the target inside pasteLinux.
      const winTarget =
        process.platform === "win32"
          ? ((await this.selectionManager?.getWinTarget?.()) ?? null)
          : null;
      const targetWindow =
        winTarget &&
        isRestorablePasteTarget({
          target: winTarget,
          ownExeName: path.basename(process.execPath),
          ownWindowHandles: BrowserWindow.getAllWindows()
            .filter((win) => !win.isDestroyed())
            .map((win) => win.getNativeWindowHandle()),
        })
          ? winTarget.id
          : null;

      let pasteResult;
      try {
        pasteResult = await this.clipboardManager.pasteText(textToPaste, {
          ...pasteOptions,
          webContents: event.sender,
          targetWindow,
          silentAccessibilityCheck: true,
        });
      } catch (error) {
        if (error?.code !== "ACCESSIBILITY_PERMISSION_REQUIRED" || error.clipboardCopied !== true) {
          throw error;
        }
        return {
          success: false,
          pasted: false,
          code: "ACCESSIBILITY_PERMISSION_REQUIRED",
          clipboardCopied: true,
        };
      }
      const pasted = pasteResult?.pasted !== false;
      debugLogger.debug("[AutoLearn] Paste completed", {
        autoLearnEnabled: this._autoLearnEnabled,
        hasMonitor: !!this.textEditMonitor,
        targetPid,
        pasted,
      });
      if (raw !== true && pasted && this.textEditMonitor && this._autoLearnEnabled) {
        setTimeout(() => {
          try {
            debugLogger.debug("[AutoLearn] Starting monitoring", {
              textPreview: text.substring(0, 80),
            });
            this.textEditMonitor.startMonitoring(text, 30000, { targetPid });
          } catch (err) {
            debugLogger.debug("[AutoLearn] Failed to start monitoring", { error: err.message });
          }
        }, 500);
      }
      // ClipboardManager returns `restoreComplete` so main-process callers can
      // serialize subsequent clipboard work behind its delayed restore. A
      // Promise cannot cross Electron's IPC boundary, though, and renderer
      // callers need to know whether text was pasted, but not the delayed
      // clipboard restoration promise. Successful platform paths predate the
      // explicit `pasted` outcome; only the clipboard-only fallback and a held-back paste
      // (held modifiers or a missing or failed wl-copy) set false, each with a `reason`.
      return {
        success: true,
        pasted,
        ...(pasteResult?.reason ? { reason: pasteResult.reason } : {}),
      };
    });

    ipcMain.handle("check-accessibility-permission", async (_event, silent = false) => {
      return this.clipboardManager.checkAccessibilityPermissions(silent);
    });

    // Passes `true` to isTrustedAccessibilityClient to trigger the macOS system prompt
    ipcMain.handle("prompt-accessibility-permission", async () => {
      if (process.platform !== "darwin") return true;
      return systemPreferences.isTrustedAccessibilityClient(true);
    });

    ipcMain.handle("read-clipboard", async (event) => {
      return this.clipboardManager.readClipboard();
    });

    ipcMain.handle("write-clipboard", async (event, text) => {
      return this.clipboardManager.writeClipboard(text, event.sender);
    });

    ipcMain.handle("leaderboard-copy-image", async (_event, dataUrl) => {
      try {
        const { clipboard, nativeImage } = require("electron");
        const image = nativeImage.createFromBuffer(decodeLeaderboardPngDataUrl(dataUrl));
        if (image.isEmpty()) throw new Error("Leaderboard image could not be decoded");
        clipboard.writeImage(image);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to copy leaderboard image",
          { error: error.message },
          "analytics"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("leaderboard-save-image", async (event, dataUrl, suggestedName) => {
      try {
        const { dialog } = require("electron");
        const parentWindow = BrowserWindow.fromWebContents(event.sender);
        const options = {
          defaultPath: leaderboardImageFilename(suggestedName),
          filters: [{ name: "PNG image", extensions: ["png"] }],
        };
        const result = parentWindow
          ? await dialog.showSaveDialog(parentWindow, options)
          : await dialog.showSaveDialog(options);
        if (result.canceled || !result.filePath) return { success: true, canceled: true };
        await fs.promises.writeFile(result.filePath, decodeLeaderboardPngDataUrl(dataUrl));
        return { success: true, canceled: false };
      } catch (error) {
        debugLogger.error(
          "Failed to save leaderboard image",
          { error: error.message },
          "analytics"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("check-paste-tools", async () => {
      return this.clipboardManager.checkPasteTools();
    });

    // Voice drafts (chat input): persist a recorded buffer so the file-based
    // transcription pipeline (all providers) can consume it, then delete it.
    ipcMain.handle("save-temp-audio", async (_event, buffer) => {
      const tempPath = path.join(
        getUserTempDir(),
        `ow-voice-draft-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.webm`
      );
      const fd = fs.openSync(tempPath, "wx", 0o600);
      try {
        try {
          fs.writeFileSync(fd, Buffer.from(buffer));
        } finally {
          fs.closeSync(fd);
        }
      } catch (error) {
        await removeTemporaryAudio(tempPath);
        throw error;
      }
      voiceDraftAudioPaths.set(path.resolve(tempPath), "dictation");
      return { success: true, path: tempPath };
    });

    ipcMain.handle("delete-temp-audio", async (_event, tempPath) => {
      // Only files this handler family created are deletable.
      const resolved = path.resolve(tempPath);
      if (!voiceDraftAudioPaths.has(resolved)) {
        return { success: false, error: "Invalid temp path" };
      }
      voiceDraftAudioPaths.set(resolved, "cleanup");
      const result = await removeTemporaryAudio(resolved);
      if (result.success) voiceDraftAudioPaths.delete(resolved);
      return result;
    });

    handleProduct("transcribe-local-whisper", async (_event, audioBlob, options = {}) => {
      debugLogger.log("transcribe-local-whisper called", {
        audioBlobType: typeof audioBlob,
        audioBlobSize: audioBlob?.byteLength || audioBlob?.length || 0,
        options,
      });

      try {
        // skipVad: dictionary-echo rescue retries decode VAD-free, since VAD
        // stripping the speech is what turned the transcript into prompt echo.
        const { skipVad, ...requestOptions } = options;
        const vadOptions = skipVad
          ? { vadEnabled: false }
          : this._resolveWhisperVadOptions("dictation");
        const result = await this.whisperManager.transcribeLocalWhisper(audioBlob, {
          ...requestOptions,
          ...vadOptions,
          signal: this._productRequestContext.getStore().signal,
        });

        debugLogger.log("Whisper result", {
          success: result.success,
          hasText: !!result.text,
          message: result.message,
          error: result.error,
        });

        return result;
      } catch (error) {
        debugLogger.error("Local Whisper transcription error", error);
        if (isLocalModelPolicyRefusal(error))
          return { success: false, error: error.message, code: error.code };
        const errorMessage = error.message || "Unknown error";

        // Return specific error types for better user feedback
        if (errorMessage.includes("FFmpeg not found")) {
          return {
            success: false,
            error: "ffmpeg_not_found",
            message: "FFmpeg is missing. Please reinstall the app or install FFmpeg manually.",
          };
        }
        if (
          errorMessage.includes("FFmpeg conversion failed") ||
          errorMessage.includes("FFmpeg process error")
        ) {
          return {
            success: false,
            error: "ffmpeg_error",
            message: "Audio conversion failed. The recording may be corrupted.",
          };
        }
        if (
          errorMessage.includes("whisper.cpp not found") ||
          errorMessage.includes("whisper-cpp")
        ) {
          return {
            success: false,
            error: "whisper_not_found",
            message: "Whisper binary is missing. Please reinstall the app.",
          };
        }
        if (
          errorMessage.includes("Audio buffer is empty") ||
          errorMessage.includes("Audio data too small")
        ) {
          return {
            success: false,
            error: "no_audio_data",
            message: "No audio detected",
          };
        }
        if (errorMessage.includes("model") && errorMessage.includes("not downloaded")) {
          return {
            success: false,
            error: "model_not_found",
            message: errorMessage,
          };
        }

        throw error;
      }
    });

    ipcMain.handle("check-whisper-installation", async (_event, verifyExecutable) => {
      return this.whisperManager.checkWhisperInstallation(verifyExecutable);
    });

    ipcMain.handle("get-audio-diagnostics", async () => {
      return this.whisperManager.getDiagnostics();
    });

    ipcMain.handle("download-whisper-model", async (event, modelName) => {
      const hadActiveDownload = this.localModelDownloadStatus.has("whisper", modelName);
      this.localModelDownloadStatus.start("whisper", modelName);
      try {
        const result = await this.whisperManager.downloadWhisperModel(modelName, (progressData) => {
          const status = this._updateNativeModelDownloadStatus("whisper", modelName, progressData);
          this.windowManager.sendToControlPanel("whisper-download-progress", {
            ...progressData,
            sequence: status?.sequence,
          });
        });
        const status = this.localModelDownloadStatus.has("whisper", modelName)
          ? this.localModelDownloadStatus.finish("whisper", modelName)
          : null;
        if (status) {
          this.windowManager.sendToControlPanel("whisper-download-progress", {
            type: "complete",
            model: modelName,
            percentage: 100,
            sequence: status.sequence,
          });
        }
        return result;
      } catch (error) {
        const status = hadActiveDownload
          ? null
          : this.localModelDownloadStatus.finish("whisper", modelName);
        if (!hadActiveDownload && error.code !== "DOWNLOAD_IN_PROGRESS") {
          this.windowManager.sendToControlPanel("whisper-download-progress", {
            type: "error",
            model: modelName,
            error: error.message,
            code: error.code || "DOWNLOAD_FAILED",
            sequence: status?.sequence,
          });
        }
        return {
          success: false,
          error: error.message,
          code: error.code || "DOWNLOAD_FAILED",
        };
      }
    });

    ipcMain.handle("check-model-status", async (event, modelName) => {
      return this.whisperManager.checkModelStatus(modelName);
    });

    ipcMain.handle("list-whisper-models", async (event) => {
      return this.whisperManager.listWhisperModels();
    });

    const isMeetingSpeechModelInUse = (family, model) => {
      if (!meetingLocalMode || meetingLocalProvider === "self-hosted") return false;
      const activeFamily = isSherpaLocalProvider(meetingLocalProvider) ? "parakeet" : "whisper";
      if (family && family !== activeFamily) return false;
      if (model == null || model === meetingLocalModel) return true;
      // Retired Whisper catalog entries can reference the same weights under another ID.
      return (
        activeFamily === "whisper" &&
        this.whisperManager.getModelPath(model) ===
          this.whisperManager.getModelPath(meetingLocalModel)
      );
    };

    // Serialize deletion with startup and the final decode so neither can lose its weights.
    const deleteSpeechModel = (family, model, remove) =>
      meetingTranscriptionLifecycle.runModelFileOperation(() => {
        if (!isMeetingSpeechModelInUse(family, model)) return remove();
        return {
          success: false,
          deleted: false,
          model,
          code: "MEETING_MODEL_IN_USE",
          error: i18nMain.t("transcription.deleteModel.recordingInProgress"),
        };
      });

    ipcMain.handle("is-meeting-speech-model-in-use", (_event, family, model) =>
      isMeetingSpeechModelInUse(family, model)
    );
    ipcMain.handle("delete-whisper-model", async (event, modelName) => {
      return deleteSpeechModel("whisper", modelName, () =>
        this.whisperManager.deleteWhisperModel(modelName)
      );
    });

    ipcMain.handle("delete-all-whisper-models", async () => {
      return deleteSpeechModel("whisper", null, () => this.whisperManager.deleteAllWhisperModels());
    });

    ipcMain.handle("cancel-whisper-download", async (event) => {
      return this.whisperManager.cancelDownload();
    });

    ipcMain.handle("whisper-server-start", async (event, modelName) => {
      return this.whisperManager.startServer(
        modelName,
        this.whisperManager.resolveGpuStartOptions()
      );
    });

    ipcMain.handle("whisper-server-stop", async () => {
      return this.whisperManager.stopServer();
    });

    ipcMain.handle("whisper-server-status", async () => {
      return this.whisperManager.getServerStatus();
    });

    ipcMain.handle("detect-gpu", async () => {
      const { detectNvidiaGpu } = require("../utils/gpuDetection");
      return detectNvidiaGpu();
    });

    ipcMain.handle("list-gpus", async () => {
      const { listNvidiaGpus } = require("../utils/gpuDetection");
      return listNvidiaGpus();
    });

    ipcMain.handle("set-gpu-device-index", async (_event, purpose, uuid) => {
      if (purpose !== "transcription" && purpose !== "intelligence") {
        return { success: false };
      }
      // Empty string clears the pinned GPU; otherwise require an nvidia-smi UUID. See #531.
      if (typeof uuid !== "string" || (uuid !== "" && !uuid.startsWith("GPU-"))) {
        return { success: false };
      }
      const key = purpose === "intelligence" ? "INTELLIGENCE_GPU_UUID" : "TRANSCRIPTION_GPU_UUID";
      const oldUuid = process.env[key] || "";
      process.env[key] = uuid;
      this.environmentManager.saveAllKeysToEnvFile().catch((err) => {
        debugLogger.error("Failed to persist GPU UUID", { error: err.message }, "gpu");
      });

      if (oldUuid !== uuid) {
        try {
          if (purpose === "transcription" && this.whisperManager?.serverManager?.process) {
            debugLogger.info(
              "Restarting whisper-server for GPU change",
              { from: oldUuid, to: uuid },
              "gpu"
            );
            await this.whisperManager.restartServerWithGpuPreference();
          }
          if (purpose === "intelligence") {
            const modelManager = require("./modelManagerBridge").default;
            if (modelManager.serverManager?.process) {
              debugLogger.info(
                "Restarting llama-server for GPU change",
                { from: oldUuid, to: uuid },
                "gpu"
              );
              const modelId = modelManager.currentServerModelId;
              await modelManager.serverManager.stop();
              if (modelId) {
                await modelManager.prewarmServer(modelId);
              }
            }
          }
        } catch (err) {
          debugLogger.error(
            "Failed to restart server after GPU change",
            { error: err.message, purpose },
            "gpu"
          );
        }
      }

      return { success: true };
    });

    ipcMain.handle("get-gpu-device-index", async (_event, purpose) => {
      if (purpose !== "transcription" && purpose !== "intelligence") {
        return "";
      }
      const key = purpose === "intelligence" ? "INTELLIGENCE_GPU_UUID" : "TRANSCRIPTION_GPU_UUID";
      return process.env[key] || "";
    });

    ipcMain.handle("get-cuda-whisper-status", async () => {
      const { detectNvidiaGpu } = require("../utils/gpuDetection");
      const gpuInfo = await detectNvidiaGpu();
      if (!this.whisperCudaManager) {
        return { downloaded: false, needsUpdate: false, downloading: false, path: null, gpuInfo };
      }
      const enabled = this._whisperGpuPackEnabled("WHISPER_CUDA_ENABLED");
      return {
        downloaded: enabled && this.whisperCudaManager.isDownloaded(),
        needsUpdate: enabled && this.whisperCudaManager.needsUpdate(),
        downloading: this.whisperCudaManager.isDownloading(),
        path: enabled ? this.whisperCudaManager.getCudaBinaryPath() : null,
        gpuInfo,
        ...this._whisperGpuFailureStatus("cuda"),
        inUse: this.whisperManager.resolveGpuPackInUse() === "cuda",
        bundledGpu: this._whisperBundledGpu(),
      };
    });

    ipcMain.handle("download-cuda-whisper-binary", async (event) => {
      if (!this.whisperCudaManager) {
        return { success: false, error: "CUDA not supported on this platform" };
      }
      try {
        const reloadModel = this._whisperReloadModel();
        // Stop the server first: swapping in a pack a running binary is loaded
        // from EBUSYs on Windows (same rule as the Vulkan handler below)
        await this.whisperManager.stopServer().catch(() => {});
        await this.whisperCudaManager.download((downloaded, total) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("cuda-download-progress", {
              downloadedBytes: downloaded,
              totalBytes: total,
              percentage: total > 0 ? Math.round((downloaded / total) * 100) : 0,
            });
          }
        });
        this._syncStartupEnv({ WHISPER_CUDA_ENABLED: "true" });
        this._clearWhisperGpuFailure("cuda");
        return { success: true, willRestart: this._applyWhisperGpuPreference(reloadModel) };
      } catch (error) {
        debugLogger.error("CUDA binary download failed", {
          error: error.message,
          stack: error.stack,
        });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("cancel-cuda-whisper-download", async () => {
      if (!this.whisperCudaManager) return { success: false };
      return this.whisperCudaManager.cancelDownload();
    });

    ipcMain.handle("delete-cuda-whisper-binary", async () => {
      if (!this.whisperCudaManager) return { success: false };
      if (this.whisperCudaManager.isSupported?.() === false) {
        return { success: false, error: "Not supported on this platform" };
      }
      const reloadModel = this._whisperReloadModel();
      // Stop the server first so the running binary can be deleted on Windows
      await this.whisperManager.stopServer().catch(() => {});
      const result = await this.whisperCudaManager.delete();
      if (result.error) {
        // Files Windows wouldn't let go of are switched off instead: a pack on
        // disk is used unless its flag says "false" (#3511)
        this._syncStartupEnv({ WHISPER_CUDA_ENABLED: "false" });
      } else if (result.success) {
        this._syncStartupEnv({}, ["WHISPER_CUDA_ENABLED"]);
      }
      if (result.success || result.error) {
        this._clearWhisperGpuFailure("cuda");
        this._applyWhisperGpuPreference(reloadModel);
      }
      return result;
    });

    ipcMain.handle("get-vulkan-whisper-status", async () => {
      const { detectVulkanGpu } = require("../utils/vulkanDetection");
      const { detectNvidiaGpu } = require("../utils/gpuDetection");
      const [vulkan, gpuInfo] = await Promise.all([detectVulkanGpu(), detectNvidiaGpu()]);
      const enabled = this._whisperGpuPackEnabled("WHISPER_VULKAN_ENABLED");
      return {
        downloaded: enabled && (this.whisperVulkanManager?.isDownloaded() ?? false),
        needsUpdate: enabled && (this.whisperVulkanManager?.needsUpdate() ?? false),
        downloading: this.whisperVulkanManager?.isDownloading() ?? false,
        vulkan,
        hasNvidiaGpu: gpuInfo.hasNvidiaGpu,
        ...this._whisperGpuFailureStatus("vulkan"),
        inUse: this.whisperManager.resolveGpuPackInUse() === "vulkan",
        bundledGpu: this._whisperBundledGpu(),
      };
    });

    ipcMain.handle("download-vulkan-whisper-binary", async (event) => {
      if (!this.whisperVulkanManager) {
        return { success: false, error: "Vulkan not supported on this platform" };
      }
      try {
        const reloadModel = this._whisperReloadModel();
        // Stop the server first: overwriting a running binary EBUSYs on Windows
        await this.whisperManager.stopServer().catch(() => {});
        await this.whisperVulkanManager.download((downloaded, total) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("vulkan-whisper-download-progress", {
              downloadedBytes: downloaded,
              totalBytes: total,
              percentage: total > 0 ? Math.round((downloaded / total) * 100) : 0,
            });
          }
        });
        this._syncStartupEnv({ WHISPER_VULKAN_ENABLED: "true" });
        this._clearWhisperGpuFailure("vulkan");
        return { success: true, willRestart: this._applyWhisperGpuPreference(reloadModel) };
      } catch (error) {
        debugLogger.error("Vulkan whisper binary download failed", {
          error: error.message,
          stack: error.stack,
        });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("cancel-vulkan-whisper-download", async () => {
      if (!this.whisperVulkanManager) return { success: false };
      return { success: this.whisperVulkanManager.cancelDownload() };
    });

    ipcMain.handle("delete-vulkan-whisper-binary", async () => {
      if (!this.whisperVulkanManager) return { success: false };
      if (this.whisperVulkanManager.isSupported?.() === false) {
        return { success: false, error: "Not supported on this platform" };
      }
      const reloadModel = this._whisperReloadModel();
      // Stop the server first so the running binary can be deleted on Windows
      await this.whisperManager.stopServer().catch(() => {});
      const { deletedCount, error } = await this.whisperVulkanManager.delete();
      if (error) {
        // Same as the CUDA pack: files that stay are switched off (#3511)
        this._syncStartupEnv({ WHISPER_VULKAN_ENABLED: "false" }, ["WHISPER_VULKAN_DEVICE"]);
      } else {
        this._syncStartupEnv({}, ["WHISPER_VULKAN_ENABLED", "WHISPER_VULKAN_DEVICE"]);
      }
      this._clearWhisperGpuFailure("vulkan");
      this._applyWhisperGpuPreference(reloadModel);
      if (error) {
        return { success: false, deletedCount, error, path: this.whisperVulkanManager.binDir };
      }
      return { success: true, deletedCount };
    });

    // One-time workspace-removal wipe notice (#3323), for the control panel.
    ipcMain.handle("take-local-data-wipe-notice", (event) => {
      if (event.sender !== this.windowManager.controlPanelWindow?.webContents) return null;
      return require("./localDataWipe").takeWipeNotice(app.getPath("userData"));
    });

    // One-time "GPU pack needs re-downloading" notice recorded before any
    // window existed (#1606). Only the window that shows it can take it.
    ipcMain.handle("take-gpu-pack-migration-notice", (event) => {
      if (event.sender !== this._gpuPackNoticeWindow()?.webContents) return null;
      return require("./gpuPackMigrationNotice").take();
    });

    // Clears the remembered GPU failure and reloads the server with the GPU
    // backend re-enabled (Retry on the "GPU could not be activated" state)
    ipcMain.handle("whisper-gpu-retry", async () => {
      this.whisperManager.forgetSessionGpuFailures();
      this._syncStartupEnv({}, [
        "WHISPER_GPU_FAILED",
        ...Object.values(WHISPER_GPU_FAILURE_REASON_KEYS),
      ]);
      return {
        success: true,
        willRestart: this._applyWhisperGpuPreference(this._whisperReloadModel()),
      };
    });

    ipcMain.handle("check-ffmpeg-availability", async (event) => {
      return this.whisperManager.checkFFmpegAvailability();
    });

    handleProduct("transcribe-local-parakeet", async (_event, audioBlob, options = {}) => {
      debugLogger.log("transcribe-local-parakeet called", {
        audioBlobType: typeof audioBlob,
        audioBlobSize: audioBlob?.byteLength || audioBlob?.length || 0,
        options,
      });

      try {
        const result = await this.parakeetManager.transcribeLocalParakeet(audioBlob, {
          includeTimings: false,
          ...options,
          signal: this._productRequestContext.getStore().signal,
        });

        debugLogger.log("Parakeet result", {
          success: result.success,
          hasText: !!result.text,
          message: result.message,
          error: result.error,
        });

        return result;
      } catch (error) {
        debugLogger.error("Local Parakeet transcription error", error);
        if (isLocalModelPolicyRefusal(error))
          return { success: false, error: error.message, code: error.code };
        const errorMessage = error.message || "Unknown error";

        if (errorMessage.includes("sherpa-onnx") && errorMessage.includes("not found")) {
          return {
            success: false,
            error: "parakeet_not_found",
            message: "Parakeet binary is missing. Please reinstall the app.",
          };
        }
        if (errorMessage.includes("model") && errorMessage.includes("not downloaded")) {
          return {
            success: false,
            error: "model_not_found",
            message: errorMessage,
          };
        }
        if (error.code === PARAKEET_UNSUPPORTED_OS_CODE) {
          return {
            success: false,
            error: error.code,
            message: errorMessage,
          };
        }

        throw error;
      }
    });

    ipcMain.handle("check-parakeet-installation", async (_event, verifyRuntime) => {
      return this.parakeetManager.checkInstallation(verifyRuntime);
    });

    ipcMain.handle("download-parakeet-model", async (event, modelName) => {
      const hadActiveDownload = this.localModelDownloadStatus.has("parakeet", modelName);
      this.localModelDownloadStatus.start("parakeet", modelName);
      try {
        const result = await this.parakeetManager.downloadParakeetModel(
          modelName,
          (progressData) => {
            const status = this._updateNativeModelDownloadStatus(
              "parakeet",
              modelName,
              progressData
            );
            this.windowManager.sendToControlPanel("parakeet-download-progress", {
              ...progressData,
              sequence: status?.sequence,
            });
          }
        );
        const status = this.localModelDownloadStatus.has("parakeet", modelName)
          ? this.localModelDownloadStatus.finish("parakeet", modelName)
          : null;
        if (status) {
          this.windowManager.sendToControlPanel("parakeet-download-progress", {
            type: "complete",
            model: modelName,
            percentage: 100,
            sequence: status.sequence,
          });
        }
        return result;
      } catch (error) {
        const status = hadActiveDownload
          ? null
          : this.localModelDownloadStatus.finish("parakeet", modelName);
        if (!hadActiveDownload && error.code !== "DOWNLOAD_IN_PROGRESS") {
          this.windowManager.sendToControlPanel("parakeet-download-progress", {
            type: "error",
            model: modelName,
            error: error.message,
            code: error.code || "DOWNLOAD_FAILED",
            sequence: status?.sequence,
          });
        }
        return {
          success: false,
          error: error.message,
          code: error.code || "DOWNLOAD_FAILED",
        };
      }
    });

    ipcMain.handle("check-parakeet-model-status", async (_event, modelName) => {
      return this.parakeetManager.checkModelStatus(modelName);
    });

    ipcMain.handle("list-parakeet-models", async () => {
      return this.parakeetManager.listParakeetModels();
    });

    ipcMain.handle("delete-parakeet-model", async (_event, modelName) => {
      return deleteSpeechModel("parakeet", modelName, () =>
        this.parakeetManager.deleteParakeetModel(modelName)
      );
    });

    ipcMain.handle("delete-all-parakeet-models", async () => {
      return deleteSpeechModel("parakeet", null, () =>
        this.parakeetManager.deleteAllParakeetModels()
      );
    });

    ipcMain.handle("cancel-parakeet-download", async () => {
      return this.parakeetManager.cancelDownload();
    });

    ipcMain.handle("get-parakeet-diagnostics", async () => {
      return this.parakeetManager.getDiagnostics();
    });

    ipcMain.handle("parakeet-server-start", async (event, modelName) => {
      const result = await this.parakeetManager.startServer(modelName);
      // Persisting a provider that failed to start would wedge every launch
      // into a failing pre-warm.
      if (result.success) {
        process.env.LOCAL_TRANSCRIPTION_PROVIDER = isCohereModelType(getModelType(modelName))
          ? "cohere"
          : "nvidia";
        process.env.PARAKEET_MODEL = modelName;
        await this.environmentManager.saveAllKeysToEnvFile();
      }
      return result;
    });

    ipcMain.handle("parakeet-server-stop", async () => {
      const result = await this.parakeetManager.stopServer();
      delete process.env.LOCAL_TRANSCRIPTION_PROVIDER;
      delete process.env.PARAKEET_MODEL;
      await this.environmentManager.saveAllKeysToEnvFile();
      return result;
    });

    ipcMain.handle("parakeet-server-status", async () => {
      return this.parakeetManager.getServerStatus();
    });

    // Diarization model management
    ipcMain.handle("download-diarization-models", async (event) => {
      try {
        const result = await this.diarizationManager.downloadModels((progressData) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("diarization-download-progress", progressData);
          }
        });
        return result;
      } catch (error) {
        if (!event.sender.isDestroyed()) {
          event.sender.send("diarization-download-progress", {
            type: "error",
            error: error.message,
            code: error.code || "DOWNLOAD_FAILED",
          });
        }
        return {
          success: false,
          error: error.message,
          code: error.code || "DOWNLOAD_FAILED",
        };
      }
    });

    ipcMain.handle("get-diarization-model-status", async () => {
      return {
        available: this.diarizationManager?.isAvailable() ?? false,
        modelsDownloaded:
          (this.diarizationManager?.isModelDownloaded() ?? false) &&
          (this.diarizationManager?.isVadModelDownloaded() ?? false),
      };
    });

    ipcMain.handle("delete-diarization-models", async () => {
      try {
        await this.diarizationManager.deleteModels();
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to delete diarization models", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("diarize-audio-file", async (event, filePath, options = {}) => {
      // Registered under the same requestId as the upload's transcription, so
      // one cancel kills both the decode and the diarization child process.
      const cancel = this._uploadCancelRegistry.register(options.requestId);
      return runAudioJob(event, "upload", cancel, async (signal) => {
        try {
          signal.throwIfAborted();
          if (!this.diarizationManager) {
            return { success: false, error: "Diarization not available" };
          }
          if (!this.diarizationManager.isModelDownloaded()) {
            return { success: false, error: "Diarization models not downloaded" };
          }

          if (typeof filePath !== "string") {
            return { success: false, error: "Invalid file path" };
          }
          const realPath = resolveAllowedAudioPath(filePath);
          if (!realPath) return { success: false, error: "File path not allowed" };
          filePath = realPath;

          const maxSpeakers = normalizeStoredSpeakerCount(options.numSpeakers) ?? MAX_SPEAKER_COUNT;

          const { convertToWav } = require("./ffmpegUtils");
          const {
            resolveClusterThreshold,
            mergeClustersByVoice,
            dropNegligibleClusters,
            isCollapsedDiarization,
            capSpeakerClustersByVoice,
          } = require("./diarizationPolicy");
          const { PCM16_MONO_16K_BYTES_PER_SECOND } = require("./transcriptionTimeout");
          const wavPath = path.join(
            getSafeTempDir(),
            `ow-diarize-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`
          );

          try {
            await convertToWav(filePath, wavPath, { sampleRate: 16000, channels: 1, signal });
            if (signal?.aborted) {
              return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
            }
            // Auto-clustering over-splits long single-mic audio at the 0.55
            // default, so the threshold ramps with duration unless pinned.
            const durationSeconds = fs.statSync(wavPath).size / PCM16_MONO_16K_BYTES_PER_SECOND;
            const threshold = resolveClusterThreshold(durationSeconds, options.threshold);

            // Always auto-cluster: forcing 2 clusters on #2021's two-person call
            // split short utterances from long ones instead of one speaker from
            // the other, merging both speakers. The requested count is applied
            // as a cap after cleanup instead.
            let segments = await this.diarizationManager.diarize(wavPath, { threshold, signal });
            if (signal?.aborted) {
              return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
            }
            // A collapsed run's labels are wrong either way: two people under
            // one label, or one person split off into a phantom. With no
            // segments the renderer keeps the plain transcript and shows the
            // diarization warning instead. Judged before phantoms are dropped;
            // a request for one speaker is met by the cap below instead.
            if (maxSpeakers > 1 && isCollapsedDiarization(segments)) {
              debugLogger.warn("Discarding diarization: one cluster holds nearly all speech", {
                durationSeconds,
              });
              segments = [];
            }
            // Raw sherpa output reaching the merge is how a 2-person voice memo
            // surfaced 46 speakers.
            segments = dropNegligibleClusters(segments);
            if (new Set(segments.map((s) => s.speaker)).size > 1) {
              const speakerEmbeddings = require("./speakerEmbeddings");
              const similarity = (a, b) => speakerEmbeddings.cosineSimilarity(a, b);
              let centroids = new Map();
              try {
                centroids = await speakerEmbeddings.extractClusterCentroids(wavPath, segments, {
                  signal,
                });
              } catch (error) {
                debugLogger.warn(
                  "Speaker voices unavailable; extra clusters fold into the largest",
                  {
                    error: error.message,
                  }
                );
              }
              if (signal?.aborted) {
                return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
              }
              const countedVoices = normalizeStoredSpeakerCount(options.numSpeakers) ?? 2;
              segments = mergeClustersByVoice(segments, centroids, similarity, countedVoices);
              if (new Set(segments.map((s) => s.speaker)).size > maxSpeakers) {
                segments = capSpeakerClustersByVoice(segments, maxSpeakers, centroids, similarity);
              }
            }
            // Callers persist this as audio_duration_seconds: for picked files
            // the renderer has no other duration source.
            return { success: true, segments, durationSeconds };
          } finally {
            try {
              fs.unlinkSync(wavPath);
            } catch {}
          }
        } catch (error) {
          if (error?.name === "AbortError" || signal?.aborted) {
            debugLogger.debug("Diarization cancelled", { requestId: options.requestId });
            return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
          }
          debugLogger.error("Diarization error", { error: error.message });
          return { success: false, error: error.message };
        }
      });
    });

    ipcMain.handle("merge-speaker-text", async (event, { segments, text, duration }) => {
      try {
        if (
          !Array.isArray(segments) ||
          typeof text !== "string" ||
          typeof duration !== "number" ||
          !isFinite(duration)
        ) {
          return { success: false, error: "Invalid arguments" };
        }
        if (segments.length > 10000 || text.length > 1_000_000) {
          return { success: false, error: "Input too large" };
        }
        const sanitizedSegments = segments.map((s) => ({
          speaker: typeof s.speaker === "string" ? s.speaker.slice(0, 100) : "unknown",
          start: typeof s.start === "number" && isFinite(s.start) ? s.start : 0,
          end: typeof s.end === "number" && isFinite(s.end) ? s.end : 0,
        }));
        const merged = mergeSpeakersWithText(sanitizedSegments, text, duration);
        return { success: true, text: formatSpeakerTranscript(merged), segments: merged };
      } catch (error) {
        debugLogger.error("Speaker merge error", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("cancel-diarization-download", async () => {
      return this.diarizationManager.cancelDownload();
    });

    // Under `npm run dev` the Vite server dies with Electron, so a relaunched dev
    // instance would have no renderer: just quit there.
    this.relaunchApp = async (expectedGeneration) => {
      if (
        expectedGeneration !== undefined &&
        (generationChanged(expectedGeneration) || tokenStore.get())
      )
        return;
      if (process.env.NODE_ENV === "development") return app.quit();
      // Once Squirrel.Mac holds a downloaded update it installs it on this quit regardless
      // of any flag, so the updater owns that restart instead of racing app.relaunch().
      if (this.updateManager.hasStagedUpdate()) {
        const { success } = await this.updateManager.restartIntoStagedUpdate().catch((error) => {
          debugLogger.error("Restart into staged update failed", { error: error.message });
          return { success: false };
        });
        if (success) return;
      }
      this.updateManager.deferInstallOnQuit();
      autoStart.scheduleRelaunch(this.oauthProtocol);
      app.quit();
    };
    ipcMain.handle("relaunch-app", (_event, expectedGeneration) =>
      this.relaunchApp(expectedGeneration)
    );

    ipcMain.handle("cleanup-app", async (event, expectedGeneration) => {
      if (expectedGeneration !== undefined && !tokenStore.beginDeviceErase(expectedGeneration))
        return AUTH_CONTEXT_CHANGED;
      oauthDeepLinkGuard.clearPendingSignIn();
      const fs = require("fs");
      const os = require("os");
      const errors = [];
      const mainWindow = this.windowManager.mainWindow;

      // Stop services before deleting files they hold open
      try {
        await this.parakeetManager?.stopServer();
      } catch (e) {
        errors.push(`Parakeet stop: ${e.message}`);
      }
      try {
        this.whisperManager?.stopServer();
      } catch (e) {
        errors.push(`Whisper stop: ${e.message}`);
      }
      try {
        this.googleCalendarManager?.stop();
      } catch (e) {
        errors.push(`GCal stop: ${e.message}`);
      }
      try {
        this.microsoftCalendarManager?.stop();
      } catch (e) {
        errors.push(`MCal stop: ${e.message}`);
      }
      try {
        this.appleCalendarManager?.stop();
      } catch (e) {
        errors.push(`ACal stop: ${e.message}`);
      }
      try {
        await this.diarizationManager?.shutdown();
      } catch (e) {
        errors.push(`Diarization stop: ${e.message}`);
      }
      try {
        await this.getSemanticSearch?.()?.stop();
      } catch (e) {
        errors.push(`Vector index stop: ${e.message}`);
      }
      try {
        const onnxWorkerClient = require("./onnxWorkerClient");
        await onnxWorkerClient.stop();
      } catch (e) {
        errors.push(`Embedding worker stop: ${e.message}`);
      }
      try {
        await require("./voiceWorkerClient").stop();
      } catch (e) {
        errors.push(`Voice worker stop: ${e.message}`);
      }

      // Revoke Google OAuth tokens before DB is closed
      try {
        await this.googleCalendarManager?.revokeAllTokens();
      } catch (e) {
        errors.push(`GCal revoke: ${e.message}`);
      }

      // Revoke every connector login stored on this device (Slack, Gmail) at
      // its provider, for every account: Settings signs out before this
      // runs, so there may be no signed-in account left. It must run before
      // the connectors directory is deleted below. Best effort: the revokes
      // run in parallel under a 5 s deadline and never block the reset.
      try {
        await this.connectorManager?.revokeAllStored();
      } catch (e) {
        const { describeError } = require("./connectors/errorSummary");
        const { errorName, errorCode } = describeError(e);
        errors.push(`Connector revoke: ${errorCode ?? errorName}`);
      }

      try {
        this.metaActivation?.dispose();
        this.metaActivation = null;
        const activationPath = path.join(app.getPath("userData"), "meta-activation.db");
        for (const suffix of ["", "-wal", "-shm"])
          fs.rmSync(activationPath + suffix, { force: true });
      } catch (e) {
        errors.push(`Activation data cleanup: ${e.message}`);
      }
      try {
        this.desktopAgent?.resetSession?.();
        this.desktopAgent?.closeRoutinesStore?.();
        const routinesPath = path.join(app.getPath("userData"), "desktop-routines.db");
        for (const suffix of ["", "-wal", "-shm", "-journal"])
          fs.rmSync(routinesPath + suffix, { force: true });
      } catch (e) {
        errors.push(`Desktop routines cleanup: ${e.message}`);
      }
      try {
        this.productEvents?.dispose();
        this.productEvents = null;
        createProductEventsStore(productEventsFile()).erase();
      } catch (e) {
        errors.push(`Product events cleanup: ${e.message}`);
      }

      // Close DB connection before deleting the file
      try {
        this.databaseManager?.db?.close();
      } catch (e) {
        errors.push(`DB close: ${e.message}`);
      }

      // Delete audio files
      try {
        if (this.audioStorageManager.deleteAllAudio()?.failed === true) {
          errors.push("Audio delete: some files could not be removed");
        }
      } catch (e) {
        errors.push(`Audio delete: ${e.message}`);
      }

      // Delete downloaded models
      try {
        const { getModelsDirForService } = require("./modelDirUtils");
        const whisperDir = getModelsDirForService("whisper");
        if (fs.existsSync(whisperDir)) fs.rmSync(whisperDir, { recursive: true, force: true });
      } catch (e) {
        errors.push(`Whisper models: ${e.message}`);
      }
      try {
        const result = await this.parakeetManager?.deleteAllParakeetModels();
        if (result && result.success === false) {
          errors.push("Parakeet models: some files could not be removed");
        }
      } catch (e) {
        errors.push(`Parakeet models: ${e.message}`);
      }
      try {
        await this.diarizationManager?.deleteModels();
      } catch (e) {
        errors.push(`Diarization models: ${e.message}`);
      }
      try {
        const { getVoiceModelsDir } = require("./voiceModels");
        fs.rmSync(getVoiceModelsDir(), { recursive: true, force: true });
      } catch (e) {
        errors.push(`Voice models: ${e.message}`);
      }
      try {
        const modelManager = require("./modelManagerBridge").default;
        await modelManager.deleteAllModels();
      } catch (e) {
        errors.push(`LLM models: ${e.message}`);
      }

      // These caches are not owned by one account. Remove them only through
      // the explicit device-erasure path, never during normal account deletion.
      const homeCacheRoot = path.join(os.homedir(), ".cache", "openwhispr");
      for (const cacheName of ["embedding-models", "qdrant-data", "qdrant-data-dev", "yt-dlp"]) {
        try {
          fs.rmSync(path.join(homeCacheRoot, cacheName), { recursive: true, force: true });
        } catch (e) {
          errors.push(`${cacheName} cache: ${e.message}`);
        }
      }

      // Delete database file + WAL/SHM
      try {
        const dbPath = path.join(
          app.getPath("userData"),
          process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db"
        );
        if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
        if (fs.existsSync(dbPath + "-wal")) fs.unlinkSync(dbPath + "-wal");
        if (fs.existsSync(dbPath + "-shm")) fs.unlinkSync(dbPath + "-shm");
      } catch (e) {
        errors.push(`DB file: ${e.message}`);
      }

      // Delete device-wide settings and encrypted credentials.
      try {
        await this.environmentManager?.clearAllPersistedData();
      } catch (e) {
        errors.push(`Environment settings: ${e.message}`);
      }
      try {
        const tokenCleanup = tokenStore.clear();
        if (!tokenCleanup.success) throw new Error("Could not clear the stored bearer token");
      } catch (e) {
        errors.push(`Authentication token: ${e.message}`);
      }
      try {
        this.enterpriseIdentityManager?.clear();
      } catch (e) {
        errors.push(`Enterprise settings: ${e.message}`);
      }
      try {
        accountScopeBinding.clear();
      } catch (e) {
        errors.push(`Account scope binding: ${e.message}`);
      }
      try {
        for (const fileName of [
          "workspace-policy.json",
          "managed-enterprise-config.json",
          "globe-preference-state.json",
          ".system-audio-permission",
          "account-scope-binding.json",
          "affiliate-candidate.json",
          "affiliate-candidate.json.tmp",
          "installed-models.json",
          "model-registry.json",
          "model-registry.json.backup",
          PAID_KEY_CHECKS_FILE,
        ]) {
          fs.rmSync(path.join(app.getPath("userData"), fileName), { force: true });
        }
      } catch (e) {
        errors.push(`Device setting files: ${e.message}`);
      }
      try {
        fs.rmSync(path.join(app.getPath("userData"), "enterprise-audio-keys"), {
          recursive: true,
          force: true,
        });
        for (const fileName of ["enterprise-audio-bootstrap.json", ENTERPRISE_AUDIO_DEVICE_ID_FILE])
          fs.rmSync(path.join(app.getPath("userData"), fileName), { force: true });
        await require("./enterpriseAudioBootstrap").removeClaimedBootstraps(
          app.getPath("userData")
        );
      } catch (error) {
        errors.push(`Enterprise audio credentials: ${error.message}`);
      }
      // "connectors" holds encrypted connector logins (Slack, Gmail), all
      // revoked above. "skills" holds the user's assistant skills, and
      // "skill-versions" the copies Undo restores.
      for (const directoryName of ["bin", "llama-cpp", "connectors", "skills", "skill-versions"]) {
        try {
          fs.rmSync(path.join(app.getPath("userData"), directoryName), {
            recursive: true,
            force: true,
          });
        } catch (e) {
          errors.push(`${directoryName} runtime: ${e.message}`);
        }
      }
      try {
        this.windowManager.annotateWindow?.destroy();
        const { annotateTempDirs } = require("./annotateDelivery");
        for (const dir of annotateTempDirs()) fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
      try {
        require("./captureStorage").removeCapturesDirectory();
      } catch (e) {
        errors.push(`Saved captures: ${e.message}`);
      }
      try {
        autoStart.setAutoStartEnabled(false);
      } catch (e) {
        errors.push(`Launch at login: ${e.message}`);
      }

      // Clear browser-held account/session state, including cookies, IndexedDB,
      // Cache Storage and localStorage persisted by any app window.
      try {
        const win = BrowserWindow.fromWebContents(event.sender);
        if (win) {
          await win.webContents.session.clearStorageData();
          await win.webContents.session.clearCache();
        }
      } catch (e) {
        errors.push(`Browser data: ${e.message}`);
      }

      // Clear localStorage
      if (mainWindow?.webContents) {
        try {
          await mainWindow.webContents.executeJavaScript("localStorage.clear()");
        } catch (e) {
          errors.push(`localStorage: ${e.message}`);
        }
      }

      if (errors.length > 0) {
        debugLogger.warn("Cleanup completed with errors", { errors }, "cleanup");
      }

      return {
        success: errors.length === 0,
        message: "Cleanup completed",
        errors,
        authGeneration: tokenStore.getState().generation,
      };
    });

    ipcMain.handle("update-hotkey", async (_event, hotkey) =>
      runHotkeyExclusive(this.windowManager.hotkeyManager, () =>
        this.windowManager.updateHotkey(hotkey)
      )
    );

    ipcMain.handle("set-hotkey-listening-mode", async (event, enabled) => {
      if (enabled) {
        const captureWindow = BrowserWindow.fromWebContents(event.sender);
        // Only the control panel owns editable hotkey fields. Refocusing the
        // sender before the idempotence check also repairs a stale capture-mode
        // flag after Windows has moved foreground focus to another window.
        if (captureWindow === this.windowManager.controlPanelWindow) {
          focusWindowsHotkeyCaptureWindow(captureWindow);
        }
      }

      const hotkeyManager = this.windowManager.hotkeyManager;
      const runCaptureTransition = async () => {
        if (this._hotkeyCaptureMode === enabled) return { success: true, skipped: true };
        this._hotkeyCaptureMode = enabled;
        if (enabled && (process.platform === "win32" || process.platform === "linux")) {
          // Retired listeners cannot release an active Hold. End it before capture
          // mode blocks the stop event sent to the recording renderer.
          this.windowManager.resetWindowsPushState();
        }
        this.windowManager.setHotkeyListeningMode(enabled);
        ipcMain.emit("hotkey-listening-mode-changed", null, enabled);

        // Restore from slot state only. A freshly captured hotkey is registered by
        // its own update IPC (invoked before this one); re-binding it here would
        // overwrite the primary on DE backends or leak untracked registrations.
        const effectiveHotkey = hotkeyManager.getCurrentHotkey();

        const {
          isGlobeLikeHotkey,
          isModifierOnlyHotkey,
          isRightSideModifier,
          isMouseButtonHotkey,
          isIntlBackslashHotkey,
        } = require("./hotkeyManager");
        const usesNativeListener = (hotkey) =>
          !hotkey ||
          isGlobeLikeHotkey(hotkey) ||
          isMouseButtonHotkey(hotkey) ||
          isModifierOnlyHotkey(hotkey) ||
          isRightSideModifier(hotkey) ||
          ((process.platform === "win32" || process.platform === "linux") &&
            isIntlBackslashHotkey(hotkey));

        if (enabled) {
          // Entering capture mode — unregister ALL slots so none intercept keypresses.
          // Dictation is always active; meeting and agent may or may not be set.
          const allSlots = hotkeyManager.slots;
          for (const [slot, info] of allSlots) {
            // Native-listener entries (null accelerator) are handled by stopping
            // the key listeners below.
            for (const accel of info?.accelerators || []) {
              if (!accel) continue;
              debugLogger.log(
                `[IPC] Unregistering globalShortcut "${accel}" (slot "${slot}") for capture mode`
              );
              const { globalShortcut } = require("electron");
              try {
                globalShortcut.unregister(accel);
              } catch {}
            }
          }

          // On Windows, stop the Windows key listener
          if (process.platform === "win32" && this.windowsKeyManager) {
            debugLogger.log("[IPC] Stopping Windows key listener for hotkey capture mode");
            this.windowsKeyManager.stop();
          }

          // On Linux, stop the Linux key listener
          if (process.platform === "linux" && this.linuxKeyManager) {
            debugLogger.log("[IPC] Stopping Linux key listener for hotkey capture mode");
            this.linuxKeyManager.stop();
          }

          // On GNOME, unregister all native keybindings during capture
          if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager) {
            await hotkeyManager.gnomeManager.unregisterPushToTalk();
            for (const slot of [...hotkeyManager.gnomeManager.registeredSlots]) {
              debugLogger.log(
                `[IPC] Unregistering GNOME keybinding (slot "${slot}") for capture mode`
              );
              await hotkeyManager.gnomeManager.unregisterKeybinding(slot).catch((err) => {
                debugLogger.warn(`[IPC] Failed to unregister GNOME slot "${slot}":`, err.message);
              });
            }
          }

          // On Hyprland Wayland, unregister the keybinding during capture
          if (hotkeyManager.isUsingHyprland() && hotkeyManager.hyprlandManager) {
            debugLogger.log("[IPC] Unregistering Hyprland keybinding for hotkey capture mode");
            const unregistered = await hotkeyManager.hyprlandManager
              .unregisterKeybinding()
              .catch((err) => {
                debugLogger.warn("[IPC] Failed to unregister Hyprland keybinding:", err.message);
                return false;
              });
            if (!unregistered) {
              debugLogger.warn("[IPC] Hyprland keybinding remained active during capture");
            }
          }

          // On KDE, unregister active KGlobalAccel slots during capture (#3075)
          if (hotkeyManager.isUsingKDE() && hotkeyManager.kdeManager) {
            for (const slot of [...(hotkeyManager.kdeManager.registeredSlots || [])]) {
              debugLogger.log(
                `[IPC] Unregistering KDE keybinding (slot "${slot}") for capture mode`
              );
              await hotkeyManager.kdeManager.unregisterKeybinding(slot).catch((err) => {
                debugLogger.warn(`[IPC] Failed to unregister KDE slot "${slot}":`, err.message);
              });
            }
          }

          // On COSMIC, unregister custom shortcut entries during capture
          if (hotkeyManager.isUsingCosmic?.() && hotkeyManager.cosmicManager) {
            for (const slot of [...hotkeyManager.cosmicManager.registeredSlots.keys()]) {
              debugLogger.log(
                `[IPC] Unregistering COSMIC keybinding (slot "${slot}") for capture mode`
              );
              await hotkeyManager.cosmicManager.unregisterKeybinding(slot).catch((err) => {
                debugLogger.warn(`[IPC] Failed to unregister COSMIC slot "${slot}":`, err.message);
              });
            }
          }
        } else {
          // Exiting capture mode - re-register globalShortcut if not already registered
          // Skip for KDE/GNOME/Hyprland/COSMIC — native path handles re-registration
          const usesNativePath =
            hotkeyManager.isUsingKDE() ||
            hotkeyManager.isUsingGnome() ||
            hotkeyManager.isUsingHyprland() ||
            Boolean(hotkeyManager.isUsingCosmic?.());
          if (!usesNativePath) {
            const { globalShortcut } = require("electron");
            const dictationSlot = hotkeyManager.slots.get("dictation");
            const dictationHotkeys = dictationSlot?.hotkeys || [];
            const dictationAccels = dictationSlot?.accelerators || [];
            // Re-register every globalShortcut-backed dictation hotkey (entries
            // with a null accelerator belong to the native key listener).
            for (let i = 0; i < dictationHotkeys.length; i++) {
              const hk = dictationHotkeys[i];
              const accelerator = dictationAccels.length > i ? dictationAccels[i] : hk;
              if (!hk || !accelerator || usesNativeListener(hk)) continue;
              if (!globalShortcut.isRegistered(accelerator)) {
                debugLogger.log(
                  `[IPC] Re-registering globalShortcut "${accelerator}" after capture mode`
                );
                const callback = this.windowManager.createHotkeyCallback();
                const registered = hotkeyManager.registerGlobalShortcut(accelerator, hk, callback);
                if (!registered) {
                  debugLogger.warn(
                    `[IPC] Failed to re-register globalShortcut "${accelerator}" after capture mode`
                  );
                }
              }
            }
          }

          // Re-sync native key listeners (Windows/Linux) across all hotkey slots now
          // that capture is done. Idempotent — reads the current slot hotkeys.
          this.windowManager.reconcileNativeKeyListeners();

          // On GNOME, re-register the keybinding with the effective hotkey
          if (hotkeyManager.isUsingGnome() && hotkeyManager.gnomeManager && effectiveHotkey) {
            debugLogger.log(
              `[IPC] Re-registering GNOME keybinding "${effectiveHotkey}" after capture mode`
            );
            await hotkeyManager.registerGnomeDictationHotkey(
              effectiveHotkey,
              this.windowManager.createHotkeyCallback()
            );
          }

          // On Hyprland Wayland, re-register the keybinding with the effective hotkey
          if (hotkeyManager.isUsingHyprland() && hotkeyManager.hyprlandManager && effectiveHotkey) {
            debugLogger.log(
              `[IPC] Re-registering Hyprland keybinding "${effectiveHotkey}" after capture mode`
            );
            await hotkeyManager.hyprlandManager.registerKeybinding(
              effectiveHotkey,
              this.windowManager.getActivationMode() === "push"
            );
          }

          // On KDE (X11 or Wayland), re-register the keybinding with the effective hotkey
          if (hotkeyManager.isUsingKDE() && hotkeyManager.kdeManager && effectiveHotkey) {
            debugLogger.log(
              `[IPC] Re-registering KDE keybinding "${effectiveHotkey}" after capture mode`
            );
            const callback = this.windowManager.createHotkeyCallback();
            const result = await hotkeyManager.kdeManager.registerKeybinding(
              effectiveHotkey,
              "dictation",
              callback,
              this.windowManager.getActivationMode() === "push"
            );
            if (result !== true) {
              debugLogger.warn(
                `[IPC] Failed to re-register KDE keybinding "${effectiveHotkey}" after capture mode`,
                { result }
              );
            }
          }

          // On COSMIC (Tap mode), re-register the custom shortcut with the effective hotkey
          if (
            hotkeyManager.isUsingCosmic?.() &&
            hotkeyManager.cosmicManager &&
            effectiveHotkey &&
            this.windowManager.getActivationMode() !== "push"
          ) {
            debugLogger.log(
              `[IPC] Re-registering COSMIC keybinding "${effectiveHotkey}" after capture mode`
            );
            const callback = this.windowManager.createHotkeyCallback();
            const result = await hotkeyManager.cosmicManager.registerKeybinding(
              effectiveHotkey,
              "dictation",
              callback
            );
            if (result !== true) {
              debugLogger.warn(
                `[IPC] Failed to re-register COSMIC keybinding "${effectiveHotkey}" after capture mode`,
                { result }
              );
            }
          }

          // Re-register non-dictation slots (meeting, agent, translation) that were unregistered on capture enter.
          // Over a copy: KDE removes a transform's slot and adds it back, which a live Map would visit forever.
          for (const [slot, info] of [...hotkeyManager.slots]) {
            const hotkeys = info?.hotkeys || [];
            if (
              slot === "dictation" ||
              slot === "cancel" ||
              hotkeys.length === 0 ||
              !info?.callback
            )
              continue;
            debugLogger.log(
              `[IPC] Re-registering slot "${slot}" ("${hotkeys.join(", ")}") after capture mode`
            );
            const result = await hotkeyManager
              .registerSlot(
                slot,
                hotkeys,
                info.callback,
                info.label ? { label: info.label } : undefined
              )
              .catch((err) => {
                debugLogger.warn(`[IPC] Failed to re-register slot "${slot}":`, err.message);
                return { success: false };
              });
            if (!result.success) {
              debugLogger.warn(`[IPC] Slot "${slot}" was not restored after capture`);
            }
          }

          if (this._pendingAnnotatePolicyRestore) {
            this._pendingAnnotatePolicyRestore = false;
            this._restoreAnnotateForPolicy();
          }
        }

        return { success: true };
      };

      return typeof hotkeyManager?._exclusiveQueue?.then === "function"
        ? await hotkeyManager.runExclusive(runCaptureTransition)
        : await runCaptureTransition();
    });

    ipcMain.handle("get-hotkey-mode-info", async (_event, requestedHotkey) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const requestedList =
        typeof requestedHotkey === "string" && requestedHotkey.trim() ? requestedHotkey : undefined;
      const primaryHotkey =
        (requestedList && parseHotkeyList(requestedList)[0]) || hotkeyManager.getCurrentHotkey();
      const holdFailure = hotkeyManager.getHoldFailure(requestedList);
      const isUsingNativeShortcut = this.windowManager.isUsingNativeShortcutHotkeys();
      const gnomeHoldRelease = hotkeyManager.getGnomeHoldReleaseHelp(primaryHotkey);

      return {
        isUsingGnome: this.windowManager.isUsingGnomeHotkeys(),
        gnomeHoldReleaseKey: gnomeHoldRelease.releaseKey,
        gnomeHoldInputAccessDenied: gnomeHoldRelease.inputAccessDenied,
        isUsingHyprland: this.windowManager.isUsingHyprlandHotkeys(),
        isUsingKDE: this.windowManager.isUsingKDEHotkeys(),
        isUsingNativeShortcut,
        supportsPushToTalk: !holdFailure,
        pushToTalkUnavailableReason: holdFailure?.error ?? null,
        // Lets the renderer show the setup box outside push mode, where the
        // disabled-Hold tooltip is the only other place this surfaces. Desktop
        // backends see their own hotkeys, so access matters only without one.
        linuxInputAccessDenied:
          hotkeyManager.reliesOnLinuxKeyListener() && holdFailure?.reason === "input_access_denied",
        waylandXWaylandOnly: hotkeyManager.isWaylandXWaylandOnly?.(primaryHotkey) ?? false,
        compositorBindCommand:
          require("./linuxCliControl").resolveLinuxCompositorBindCommand?.() ||
          "open-whispr --toggle-dictation",
      };
    });

    ipcMain.handle("get-hyprland-config-status", async () => {
      if (!this.windowManager.isUsingHyprlandHotkeys()) return null;
      return this.windowManager.getHyprlandConfigStatus();
    });

    // Esc goes to the window that is recording (dictation or the agent
    // window), and only that window may take it back. A renderer that
    // reloads, crashes or closes can't, so it gives Esc back by going.
    const releaseCancelHotkey = () => {
      this._cancelHotkeyOwner = null;
      this.windowManager.hotkeyManager.unregisterSlot("cancel");
      this.windowManager.reconcileNativeKeyListeners?.();
    };
    const watchedCancelOwners = new WeakSet();
    const watchCancelOwner = (owner) => {
      if (watchedCancelOwners.has(owner)) return;
      watchedCancelOwners.add(owner);
      const releaseIfOwner = () => {
        if (this._cancelHotkeyOwner === owner) releaseCancelHotkey();
      };
      // A committed main-frame navigation only: one will-navigate blocks keeps the renderer.
      owner.on("did-navigate", releaseIfOwner);
      owner.on("render-process-gone", releaseIfOwner);
      owner.once("destroyed", releaseIfOwner);
    };

    ipcMain.handle("register-cancel-hotkey", async (event, key) => {
      const hotkeyManager = this.windowManager.hotkeyManager;
      const owner = event.sender;
      this._cancelHotkeyOwner = owner;
      watchCancelOwner(owner);
      const result = await hotkeyManager.registerSlot("cancel", key, () => {
        if (this.windowManager.annotateWindow?.isOpen?.()) {
          this.windowManager.annotateWindow.dismiss();
          return;
        }
        if (!owner.isDestroyed()) owner.send("cancel-hotkey-pressed");
      });
      this.windowManager.reconcileNativeKeyListeners?.();
      return result;
    });

    ipcMain.handle("unregister-cancel-hotkey", async (event) => {
      const owner = this._cancelHotkeyOwner;
      if (owner && !owner.isDestroyed() && owner !== event.sender) return { success: false };
      releaseCancelHotkey();
      return { success: true };
    });

    ipcMain.handle("start-window-drag", async (event) => {
      return await this.windowManager.startWindowDrag();
    });

    ipcMain.handle("stop-window-drag", async (event) => {
      return await this.windowManager.stopWindowDrag();
    });

    ipcMain.handle("start-control-panel-drag", async () => {
      return await this.windowManager.startControlPanelDrag();
    });

    ipcMain.handle("stop-control-panel-drag", async () => {
      return await this.windowManager.stopControlPanelDrag();
    });

    ipcMain.handle("open-external", async (event, url) => {
      try {
        const { protocol } = new URL(url);
        if (!["http:", "https:", "mailto:"].includes(protocol)) {
          return { success: false, error: `Blocked URL scheme: ${protocol}` };
        }
        if (
          protocol === "mailto:" &&
          process.platform === "linux" &&
          !(await hasLinuxMailtoHandler())
        ) {
          return { success: false, error: "No mail app is set up for mailto links" };
        }
        await openExternalUrl(url);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-auto-start-enabled", async () => {
      try {
        return autoStart.getAutoStartState();
      } catch (error) {
        debugLogger.error("Error getting auto-start status:", error);
        return { enabled: false, requiresApproval: false };
      }
    });

    ipcMain.handle("set-auto-start-enabled", async (event, enabled) => {
      try {
        autoStart.setAutoStartEnabled(enabled);
        debugLogger.info("Auto-start setting updated", { enabled });
        return { success: true };
      } catch (error) {
        debugLogger.error("Error setting auto-start:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("model-get-all", async () => {
      try {
        debugLogger.debug("model-get-all called", undefined, "ipc");
        const modelManager = require("./modelManagerBridge").default;
        const models = await modelManager.getModelsWithStatus();
        debugLogger.debug("Returning models", { count: models.length }, "ipc");
        return models;
      } catch (error) {
        debugLogger.error("Error in model-get-all:", error);
        throw error;
      }
    });

    ipcMain.handle("model-get-active-downloads", async () => {
      return this.localModelDownloadStatus.getActiveDownloads();
    });

    ipcMain.handle("model-check", async (_, modelId) => {
      const modelManager = require("./modelManagerBridge").default;
      return modelManager.isModelDownloaded(modelId);
    });

    ipcMain.handle("model-download", async (event, modelId) => {
      if (this.localModelDownloadStatus.has("llm", modelId)) {
        return {
          success: false,
          error: "Model is already being downloaded",
          code: "DOWNLOAD_IN_PROGRESS",
          details: { modelId },
        };
      }
      // Claim ownership before the manager's asynchronous filesystem preflight.
      this.localModelDownloadStatus.start("llm", modelId);
      try {
        const modelManager = require("./modelManagerBridge").default;
        const result = await modelManager.downloadModel(
          modelId,
          (progress, downloadedSize, totalSize) => {
            const status = this.localModelDownloadStatus.update("llm", modelId, {
              phase: "downloading",
              progress,
              downloadedBytes: downloadedSize,
              totalBytes: totalSize,
            });
            this.windowManager.sendToControlPanel("model-download-progress", {
              modelId,
              type: "progress",
              progress,
              downloadedSize,
              totalSize,
              sequence: status.sequence,
            });
          }
        );
        const status = this.localModelDownloadStatus.finish("llm", modelId);
        this.windowManager.sendToControlPanel("model-download-progress", {
          modelId,
          type: "complete",
          progress: 100,
          downloadedSize: status?.downloadedBytes,
          totalSize: status?.totalBytes,
          sequence: status?.sequence,
        });
        return { success: true, path: result };
      } catch (error) {
        const status = this.localModelDownloadStatus.finish("llm", modelId);
        if (error.code !== "DOWNLOAD_IN_PROGRESS") {
          this.windowManager.sendToControlPanel("model-download-progress", {
            modelId,
            type: "error",
            error: error.message,
            code: error.code,
            details: error.details,
            sequence: status?.sequence,
          });
        }
        return {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    ipcMain.handle("model-delete", async (event, modelId) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        if (this._pendingLlamaReload?.modelId === modelId) {
          this._pendingLlamaReload = null;
        }
        await modelManager.deleteModel(modelId);
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    const retiredModelDirs = () => {
      const { getModelsDirForService } = require("./modelDirUtils");
      return {
        whisperDir: getModelsDirForService("whisper"),
        parakeetDir: getModelsDirForService("parakeet"),
        llamaDir: require("./modelManagerBridge").default.getModelsDir(),
      };
    };
    const retainedSpeechModels = (inUse) => {
      const selected = Array.isArray(inUse) ? inUse : [];
      return meetingLocalMode && meetingLocalProvider !== "self-hosted"
        ? [...selected, meetingLocalModel]
        : selected;
    };
    ipcMain.handle("list-retired-local-models", (_event, inUse) =>
      require("./retiredLocalModels").listRetiredLocalModels(
        retiredModelDirs(),
        retainedSpeechModels(inUse)
      )
    );
    ipcMain.handle("delete-retired-local-models", (_event, inUse) =>
      meetingTranscriptionLifecycle.runModelFileOperation(() =>
        require("./retiredLocalModels").deleteRetiredLocalModels(
          retiredModelDirs(),
          retainedSpeechModels(inUse)
        )
      )
    );

    ipcMain.handle("model-delete-all", async (_event, options) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        if (options?.includeSpeech === true) {
          return await deleteSpeechModel(null, null, async () => {
            const removals = await Promise.allSettled([
              this.whisperManager.deleteAllWhisperModels(),
              this.parakeetManager.deleteAllParakeetModels(),
              modelManager.deleteAllModels().then(() => ({ success: true })),
            ]);
            return {
              success: removals.every(
                (removal) => removal.status === "fulfilled" && removal.value.success
              ),
            };
          });
        }
        await modelManager.deleteAllModels();
        return { success: true };
      } catch (error) {
        return {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    ipcMain.handle("model-cancel-download", async (event, modelId) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        const cancelled = modelManager.cancelDownload(modelId);
        return { success: cancelled };
      } catch (error) {
        return {
          success: false,
          error: error.message,
        };
      }
    });

    ipcMain.handle("model-check-runtime", async (event) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        await modelManager.ensureLlamaCpp();
        return { available: true };
      } catch (error) {
        return {
          available: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      }
    });

    handleProviderTranscription(
      "proxy-xai-transcription",
      serializeIpcError(async (event, { audioBuffer, language, keyterms }, signal) => {
        const apiKey = this.environmentManager.getXaiKey();
        if (!apiKey) {
          throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
            provider: "xAI",
            surface: "transcription",
          });
        }

        const formData = new FormData();
        const audioBlob = new Blob([Buffer.from(audioBuffer)], { type: "audio/webm" });
        formData.append("file", audioBlob, "audio.webm");
        const { XAI_STT_LANGUAGES } = await import("./transcriptionRoute.ts");
        if (language && language !== "auto" && XAI_STT_LANGUAGES.has(language)) {
          formData.append("language", language);
          formData.append("format", "true");
        }
        if (keyterms && keyterms.length > 0) {
          for (const term of keyterms) {
            formData.append("keyterm", term);
          }
        }

        const response = await proxyFetch(XAI_STT_URL, {
          signal,
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}` },
          body: formData,
        });

        if (!response.ok) {
          const errorText = await response.text();
          debugLogger.warn("xAI transcription failed", {
            status: response.status,
            body: redactProviderBody(errorText),
          });
          throw providerHttpError({
            provider: "xAI",
            status: response.status,
            body: errorText,
            headers: response.headers,
            surface: "transcription",
          });
        }

        return await response.json();
      })
    );

    const transcribeSarvamDictation = serializeIpcError(
      async ({ audioBuffer, model, language, keyterms, sarvamMode }, capture) =>
        transcribeWithSarvam({
          sarvamMode,
          audioBuffer,
          model,
          language,
          keyterms,
          signal: this._productRequestContext.getStore().signal,
          apiKey: sarvamKeyForGeneration(capture?.keyGeneration),
          fetchImpl: proxyFetch,
        })
    );
    ipcMain.handle("proxy-sarvam-transcription", (event, options) => {
      const capture = options.sarvamCaptureId === undefined ? null : sarvamCapture;
      if (
        options.sarvamCaptureId !== undefined &&
        (!capture ||
          capture.id !== options.sarvamCaptureId ||
          capture.sender !== event.sender ||
          sarvamCaptureAccountChanged(capture))
      )
        return { success: false, ...ipcErrorFields(changedDictationAccount()) };
      return createProductHandler(
        "proxy-sarvam-transcription",
        (_event, request) => transcribeSarvamDictation(request, capture),
        true,
        capture?.controller.signal
      )(event, options);
    });

    handleProviderTranscription(
      "proxy-assemblyai-transcription",
      serializeIpcError(
        async (event, { audioBuffer, mimeType, durationSeconds, language, keyterms }, signal) => {
          return await transcribeAssemblyAiDictation(event, {
            signal,
            audioBuffer,
            durationSeconds,
            contentType: mimeType,
            language,
            keyterms,
            apiKey: this.environmentManager.getAssemblyAIKey(),
          });
        }
      )
    );

    handleProviderTranscription(
      "proxy-mistral-transcription",
      serializeIpcError(async (event, { audioBuffer, model, language, contextBias }, signal) => {
        const apiKey = this.environmentManager.getMistralKey();
        if (!apiKey) {
          throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
            provider: "Mistral",
            surface: "transcription",
          });
        }

        const transcriptionModel = model || "voxtral-mini-latest";
        const formData = new FormData();
        const audioBlob = new Blob([Buffer.from(audioBuffer)], { type: "audio/webm" });
        formData.append("file", audioBlob, "audio.webm");
        formData.append("model", transcriptionModel);
        if (language && language !== "auto") {
          formData.append("language", language);
        }
        if (contextBias && contextBias.length > 0) {
          for (const token of contextBias) {
            formData.append("context_bias", token);
          }
        }

        const response = await proxyFetch(MISTRAL_TRANSCRIPTION_URL, {
          signal,
          method: "POST",
          headers: {
            "x-api-key": apiKey,
          },
          body: formData,
        });

        if (!response.ok) {
          const errorText = await response.text();
          debugLogger.warn("Mistral transcription failed", {
            status: response.status,
            body: redactProviderBody(errorText),
          });
          throw providerHttpError({
            provider: "Mistral",
            model: transcriptionModel,
            status: response.status,
            body: errorText,
            headers: response.headers,
            surface: "transcription",
          });
        }

        return await response.json();
      })
    );

    handleProviderTranscription(
      "proxy-zoom-scribe-transcription",
      serializeIpcError((event, options = {}, signal) =>
        this._audioFeaturePolicy.run(
          event,
          "dictation",
          async (audioSignal) => {
            const { audioBuffer, mimeType, model, language, vocabulary } = options || {};
            const { text, model: usedModel } = await transcribeZoomScribeProxyRequest(
              { audioBuffer, mimeType: mimeType || "audio/webm", model, language, vocabulary },
              zoomScribeDeps(this.environmentManager.getZoomScribeKey(), audioSignal)
            );
            return { text, model: usedModel };
          },
          { signal }
        )
      )
    );

    ipcMain.handle("get-corti-client-id", async () => {
      return this.environmentManager.getCortiClientId();
    });

    ipcMain.handle(
      "save-corti-client-id",
      saveSecretKey("getCortiClientId", "saveCortiClientId", "cortiClientId")
    );

    ipcMain.handle("get-corti-client-secret", async () => {
      return this.environmentManager.getCortiClientSecret();
    });

    ipcMain.handle(
      "save-corti-client-secret",
      saveSecretKey("getCortiClientSecret", "saveCortiClientSecret", "cortiClientSecret")
    );

    handleProviderTranscription(
      "proxy-corti-transcription",
      serializeIpcError(async (event, { audioBuffer, language, environment, tenant }, signal) => {
        const clientId = this.environmentManager.getCortiClientId();
        const clientSecret = this.environmentManager.getCortiClientSecret();
        if (!clientId || !clientSecret) {
          throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
            provider: "Corti",
            surface: "transcription",
          });
        }

        const { transcribeAudio } = require("./cortiTranscription");
        return await transcribeAudio({
          signal,
          environment,
          tenant,
          clientId,
          clientSecret,
          audioBuffer,
          language,
        });
      })
    );

    handleRemoteProduct("get-tinfoil-chat-models", async () => {
      return getTinfoilChatModels(this._productRequestContext.getStore().signal);
    });

    // Enclave attestation is Node-only, so batch transcription is proxied through main.
    handleProviderTranscription(
      "proxy-tinfoil-transcription",
      serializeIpcError(async (event, { audioBuffer, language, prompt }, signal) => {
        return await transcribeWithTinfoil({
          signal,
          audioBuffer: Buffer.from(audioBuffer),
          fileName: "audio.webm",
          contentType: "audio/webm",
          language,
          prompt,
          apiKey: this.environmentManager.getTinfoilKey(),
        });
      })
    );

    // Gemini's Interactions API takes JSON with inline base64 audio, not
    // OpenAI-compatible multipart, so batch transcription is proxied through main.
    handleProviderTranscription(
      "proxy-gemini-transcription",
      serializeIpcError(
        async (event, { audioBuffer, model, language, keyterms, geminiMode }, signal) => {
          return await transcribeWithGemini({
            signal,
            audioBuffer: Buffer.from(audioBuffer),
            model,
            contentType: "audio/webm",
            language,
            keyterms,
            geminiMode,
            apiKey: this.environmentManager.getGeminiKey(),
          });
        }
      )
    );

    // ElevenLabs Scribe authenticates with xi-api-key and takes model_id /
    // language_code, so it has no OpenAI-compatible path either.
    handleProviderTranscription(
      "proxy-elevenlabs-transcription",
      serializeIpcError(async (event, { audioBuffer, model, language, keyterms }, signal) => {
        return await transcribeElevenLabsSpeech({
          signal,
          audioBuffer: Buffer.from(audioBuffer),
          model,
          fileName: "audio.webm",
          contentType: "audio/webm",
          language,
          keyterms,
          apiKey: this.environmentManager.getElevenlabsKey(),
        });
      })
    );

    // Cohere Transcribe 2 posts multipart audio to api.cohere.com/v2/audio/transcriptions.
    handleProviderTranscription(
      "proxy-cohere-transcription",
      serializeIpcError(async (_event, { audioBuffer, model, language }, signal) => {
        return await transcribeCohereSpeech({
          signal,
          audioBuffer: Buffer.from(audioBuffer),
          model,
          fileName: "audio.webm",
          contentType: "audio/webm",
          language,
          apiKey: this.environmentManager.getCohereKey(),
        });
      })
    );

    // Headers and redirect mode for a request to the self-hosted speech server of `surface`
    // ("dictation", "upload" or "meeting"), with the custom key for a route that takes one
    // (Hosted STT's).
    const selfHostedRequest = (surface, route) => {
      const key =
        route?.auth.keyRef === "custom" ? this.environmentManager.getCustomTranscriptionKey() : "";
      return selfHostedSttRequest(
        parseSelfHostedSttHeaders(this.environmentManager.getSelfHostedSttHeaders())[surface],
        key ? { Authorization: `Bearer ${key}` } : {}
      );
    };
    ipcMain.handle("get-self-hosted-stt-headers", () =>
      this.environmentManager.getSelfHostedSttHeaders()
    );
    ipcMain.handle(
      "save-self-hosted-stt-headers",
      saveSecretKey("getSelfHostedSttHeaders", "saveSelfHostedSttHeaders", "selfHostedSttHeaders")
    );
    ipcMain.handle("get-custom-transcription-key", async () => {
      return this.environmentManager.getCustomTranscriptionKey();
    });

    ipcMain.handle(
      "save-custom-transcription-key",
      saveSecretKey(
        "getCustomTranscriptionKey",
        "saveCustomTranscriptionKey",
        "customTranscriptionApiKey"
      )
    );

    ipcMain.handle("get-cleanup-custom-key", async () => {
      return this.environmentManager.getCleanupCustomKey();
    });

    ipcMain.handle(
      "save-cleanup-custom-key",
      saveSecretKey("getCleanupCustomKey", "saveCleanupCustomKey", "cleanupCustomApiKey")
    );

    // Enterprise provider key handlers
    ipcMain.handle("get-bedrock-region", async () => {
      return this.environmentManager.getBedrockRegion();
    });
    ipcMain.handle("save-bedrock-region", async (event, value) => {
      return this.environmentManager.saveBedrockRegion(value);
    });
    ipcMain.handle("get-bedrock-profile", async () => {
      return this.environmentManager.getBedrockProfile();
    });
    ipcMain.handle("save-bedrock-profile", async (event, value) => {
      return this.environmentManager.saveBedrockProfile(value);
    });
    ipcMain.handle("get-bedrock-access-key-id", async () => {
      return this.environmentManager.getBedrockAccessKeyId();
    });
    ipcMain.handle(
      "save-bedrock-access-key-id",
      saveSecretKey("getBedrockAccessKeyId", "saveBedrockAccessKeyId", "bedrockAccessKeyId")
    );
    ipcMain.handle("get-bedrock-secret-access-key", async () => {
      return this.environmentManager.getBedrockSecretAccessKey();
    });
    ipcMain.handle(
      "save-bedrock-secret-access-key",
      saveSecretKey(
        "getBedrockSecretAccessKey",
        "saveBedrockSecretAccessKey",
        "bedrockSecretAccessKey"
      )
    );
    ipcMain.handle("get-bedrock-session-token", async () => {
      return this.environmentManager.getBedrockSessionToken();
    });
    ipcMain.handle(
      "save-bedrock-session-token",
      saveSecretKey("getBedrockSessionToken", "saveBedrockSessionToken", "bedrockSessionToken")
    );
    ipcMain.handle("get-azure-endpoint", async () => {
      return this.environmentManager.getAzureEndpoint();
    });
    ipcMain.handle("save-azure-endpoint", async (event, value) => {
      return this.environmentManager.saveAzureEndpoint(value);
    });
    ipcMain.handle("get-azure-api-key", async () => {
      return this.environmentManager.getAzureApiKey();
    });
    ipcMain.handle(
      "save-azure-api-key",
      saveSecretKey("getAzureApiKey", "saveAzureApiKey", "azureApiKey")
    );
    ipcMain.handle("get-azure-deployment", async () => {
      return this.environmentManager.getAzureDeployment();
    });
    ipcMain.handle("save-azure-deployment", async (event, value) => {
      return this.environmentManager.saveAzureDeployment(value);
    });
    ipcMain.handle("get-azure-api-version", async () => {
      return this.environmentManager.getAzureApiVersion();
    });
    ipcMain.handle("save-azure-api-version", async (event, value) => {
      return this.environmentManager.saveAzureApiVersion(value);
    });
    ipcMain.handle("get-vertex-project", async () => {
      return this.environmentManager.getVertexProject();
    });
    ipcMain.handle("save-vertex-project", async (event, value) => {
      return this.environmentManager.saveVertexProject(value);
    });
    ipcMain.handle("get-vertex-location", async () => {
      return this.environmentManager.getVertexLocation();
    });
    ipcMain.handle("save-vertex-location", async (event, value) => {
      return this.environmentManager.saveVertexLocation(value);
    });
    ipcMain.handle("get-vertex-api-key", async () => {
      return this.environmentManager.getVertexApiKey();
    });
    ipcMain.handle(
      "save-vertex-api-key",
      saveSecretKey("getVertexApiKey", "saveVertexApiKey", "vertexApiKey")
    );

    // Enterprise provider test connection
    handleRemoteProduct("test-enterprise-connection", async (event, provider, config) => {
      const {
        mapEnterpriseError,
        runAbortableOperation,
        runBedrockRequest,
        validateEnterpriseEndpoint,
      } = require("./enterpriseProviderErrors");
      const signal = this._productRequestContext.getStore().signal;
      let runtime;
      try {
        const { generateText } = require("ai");
        const { getEnterpriseAIModel } = require("./enterpriseAiProviders");

        const resolveModel = (abortSignal = signal) =>
          runAbortableOperation(async () => {
            runtime = await resolveEnterpriseRuntime(
              event,
              provider,
              config?.managedContext ? config?.model : config?.model || "test",
              config
            );
            abortSignal?.throwIfAborted();
            validateEnterpriseEndpoint(runtime.enterprise.azureEndpoint);
            return getEnterpriseAIModel(
              runtime.provider,
              runtime.model,
              runtime.apiKey,
              runtime.enterprise
            );
          }, abortSignal);

        if (provider === "bedrock") {
          await runBedrockRequest(
            async () => {
              const abortSignal = AbortSignal.any([
                signal,
                AbortSignal.timeout(config?.timeoutMs || 30_000),
              ]);
              const model = await resolveModel(abortSignal);
              return generateText({
                model,
                prompt: "Say hello in one word.",
                maxOutputTokens: CONNECTION_TEST_MAX_OUTPUT_TOKENS,
                abortSignal,
                maxRetries: 0,
              });
            },
            { signal }
          );
        } else {
          const abortSignal = AbortSignal.any([
            signal,
            AbortSignal.timeout(config?.timeoutMs || 30_000),
          ]);
          const model = await resolveModel(abortSignal);
          await generateText({
            model,
            prompt: "Say hello in one word.",
            maxOutputTokens: CONNECTION_TEST_MAX_OUTPUT_TOKENS,
            abortSignal,
            ...(provider === "anthropic" ? { maxRetries: 0 } : {}),
          });
        }

        return { success: true };
      } catch (err) {
        const mappingConfig =
          runtime?.provider === "bedrock" && runtime.enterprise?.bedrockRegion
            ? { ...(config || {}), bedrockRegion: runtime.enterprise.bedrockRegion }
            : config;
        const mapped = mapEnterpriseError(provider, err, mappingConfig);
        return {
          success: false,
          error: mapped.message,
          messageKey: mapped.messageKey,
          messageParams: mapped.messageParams,
          action: mapped.action,
          actionKey: mapped.actionKey,
          copyCommand: mapped.copyCommand,
          retryable: mapped.retryable,
          technicalDetails: mapped.technicalDetails,
        };
      }
    });

    const processEnterpriseReasoning = createProductHandler(
      "process-enterprise-reasoning",
      async (event, text, modelId, _agentName, config, controller) => {
        const {
          isEnterpriseProvider,
          mapEnterpriseError,
          runAbortableOperation,
          runBedrockRequest,
          validateEnterpriseEndpoint,
        } = require("./enterpriseProviderErrors");
        const provider = config?.provider;
        let runtime;
        let thinking;
        try {
          if (!isEnterpriseProvider(provider)) {
            throw new Error(`Unsupported enterprise provider: ${provider}`);
          }
          const isBedrockCleanup =
            provider === "bedrock" && config?.inferenceScope === "dictationCleanup";
          controller?.signal.throwIfAborted();

          const { generateText } = require("ai");
          const { getEnterpriseAIModel } = require("./enterpriseAiProviders");
          const timeoutMs = config?.timeoutMs || 60000;
          // Opus 4.7 / GPT-5 / o-series dropped `temperature`; renderer
          // derives support from the model registry and we honor that here.
          const useTemperature = config?.supportsTemperature !== false;
          const resolveModel = (abortSignal) =>
            runAbortableOperation(async () => {
              runtime = await resolveEnterpriseRuntime(event, provider, modelId, config || {});
              abortSignal?.throwIfAborted();
              this._productRequestContext.getStore().signal.throwIfAborted();
              if (!runtime.model) throw new Error("No model specified for enterprise reasoning");
              validateEnterpriseEndpoint(runtime.enterprise.azureEndpoint);
              // Single replies turn thinking off as the personal Anthropic bridge does.
              thinking =
                runtime.provider === "anthropic" && config?.disableThinking === true
                  ? anthropicThinkingOff(runtime.model)
                  : undefined;
              return getEnterpriseAIModel(
                runtime.provider,
                runtime.model,
                runtime.apiKey,
                runtime.enterprise,
                { thinking }
              );
            }, abortSignal);
          const generate = (model, abortSignal, disableNestedRetries = false) => {
            return generateText({
              model,
              system: config?.systemPrompt || "",
              ...(provider === "anthropic" && config.screenContext
                ? {
                    messages: [
                      {
                        role: "user",
                        content: [
                          { type: "text", text },
                          {
                            type: "image",
                            image: Buffer.from(config.screenContext.data, "base64"),
                            mediaType: config.screenContext.mediaType,
                          },
                        ],
                      },
                    ],
                  }
                : { prompt: text }),
              maxOutputTokens: config?.maxTokens || 4096,
              ...(useTemperature ? { temperature: config?.temperature ?? 0.3 } : {}),
              abortSignal: AbortSignal.any(
                [
                  abortSignal,
                  this._productRequestContext.getStore()?.signal,
                  this._remoteProductRetirement.signal,
                ].filter(Boolean)
              ),
              ...(disableNestedRetries ? { maxRetries: 0 } : {}),
            });
          };
          let result;
          if (isBedrockCleanup) {
            result = await runBedrockRequest(
              async () => {
                const abortSignal = AbortSignal.any([
                  controller.signal,
                  AbortSignal.timeout(timeoutMs),
                ]);
                const model = await resolveModel(abortSignal);
                return generate(model, abortSignal, true);
              },
              { signal: controller.signal }
            );
          } else {
            // Credential setup has deadlines of its own; the reply gets the whole timeout.
            const model = await resolveModel(controller?.signal);
            const signal = AbortSignal.any(
              [controller?.signal, AbortSignal.timeout(timeoutMs)].filter(Boolean)
            );
            result = await generate(model, signal, provider === "anthropic");
          }
          runtime?.enterprise.workspaceSignal?.throwIfAborted();
          const { text: generated, finishReason } = result;

          if (
            config?.requireCompleteOutput &&
            ["length", "max-tokens", "max_tokens"].includes(finishReason)
          ) {
            throw Object.assign(new Error("Model output was truncated"), {
              messageKey: CLEANUP_TRUNCATED_MESSAGE_KEY,
            });
          }

          const reply = (generated || "").trim();
          const cleaned = thinking ? stripLeakedThinking(reply) : reply;
          if (provider === "anthropic" && !cleaned) {
            throw Object.assign(new Error("Anthropic returned an empty response"), {
              messageKey: CLEANUP_EMPTY_REPLY_MESSAGE_KEY,
            });
          }
          return { success: true, text: cleaned };
        } catch (err) {
          if (provider !== "anthropic") debugLogger.error("Enterprise reasoning error:", err);
          const mappingConfig =
            runtime?.provider === "bedrock" && runtime.enterprise?.bedrockRegion
              ? { ...(config || {}), bedrockRegion: runtime.enterprise.bedrockRegion }
              : config || {};
          const mapped = mapEnterpriseError(provider, err, mappingConfig);
          return {
            success: false,
            error: mapped.message,
            code: err.code || mapped.code,
            // mapEnterpriseError matches provider failures, so a truncation falls through
            // to its generic mapping — keep the key the throw site set.
            messageKey: err.messageKey || mapped.messageKey,
            messageParams: mapped.messageParams,
            action: mapped.action,
            actionKey: mapped.actionKey,
            copyCommand: mapped.copyCommand,
            retryable: mapped.retryable,
            technicalDetails: mapped.technicalDetails,
          };
        }
      },
      true
    );
    // Register before the product-policy check can await a verdict. A cancelled note
    // must never start a billed request when that verdict finally arrives.
    ipcMain.handle(
      "process-enterprise-reasoning",
      async (event, text, model, agentName, config) => {
        const cancellable =
          config?.provider === "anthropic" ||
          (config?.provider === "bedrock" && config.inferenceScope === "dictationCleanup");
        if (!cancellable) return processEnterpriseReasoning(event, text, model, agentName, config);
        const { sender } = event;
        const requestId =
          typeof config?.requestId === "string" && config.requestId.trim()
            ? config.requestId
            : crypto.randomUUID();
        const controller = this._enterpriseReasoningRequests.begin(sender.id, requestId);
        const cancel = () => controller.abort();
        sender.once("destroyed", cancel);
        try {
          if (sender.isDestroyed()) cancel();
          return await processEnterpriseReasoning(
            event,
            text,
            model,
            agentName,
            config,
            controller
          );
        } finally {
          sender.removeListener("destroyed", cancel);
          this._enterpriseReasoningRequests.complete(sender.id, requestId, controller);
        }
      }
    );

    ipcMain.on("enterprise-reasoning-cancel", (event, requestId) => {
      if (requestId === undefined) this._enterpriseReasoningRequests.cancelSender(event.sender.id);
      else this._enterpriseReasoningRequests.cancel(event.sender.id, requestId);
    });

    // Runs doStream for the renderer's enterprise chat model shim; parts are
    // relayed verbatim over enterprise-stream-part, ending with {done}/{error}.
    // Register cancellation before the policy verdict wait so Stop during
    // policy loading never dispatches a billed stream.
    this.enterpriseStreamAborts = new Map();
    ipcMain.handle("enterprise-stream-start", async (event, payload) => {
      const {
        isEnterpriseProvider,
        mapEnterpriseError,
        validateEnterpriseEndpoint,
      } = require("./enterpriseProviderErrors");
      const { streamId, provider, modelId, config, options } = payload || {};
      if (
        typeof streamId !== "string" ||
        !streamId ||
        streamId.length > 128 ||
        !isEnterpriseProvider(provider)
      )
        return { success: false, error: "Invalid enterprise stream request" };
      const requestKey = `${event.sender.id}:${streamId}`;
      if (this.enterpriseStreamAborts.has(requestKey))
        return { success: false, error: "Enterprise stream already started" };
      const cancelReason = () =>
        Object.assign(new Error("Request cancelled"), {
          name: "AbortError",
          code: "TRANSCRIPTION_CANCELLED",
        });
      const abortController = new AbortController();
      this.enterpriseStreamAborts.set(requestKey, abortController);
      this._enterpriseStreamProviders.set(requestKey, provider);
      // isDestroyed() stays false across reload/navigation, which wipes the
      // renderer listeners — abort so the provider request isn't billed for
      // a generation nobody receives.
      const abortOnGone = (_event, _url, isInPlace, isMainFrame) => {
        if (isMainFrame && !isInPlace) abortController.abort(cancelReason());
      };
      const abortOnDestroyed = () => abortController.abort(cancelReason());
      event.sender.on("did-start-navigation", abortOnGone);
      event.sender.once("destroyed", abortOnDestroyed);
      const startStream = createProductHandler(
        "enterprise-stream-start",
        async (streamEvent) => {
          let runtime;
          const policySignal = this._productRequestContext.getStore().signal;
          const streamController = new AbortController();
          let signal = AbortSignal.any([policySignal, streamController.signal]);
          const send = (message, { allowAfterStreamAbort = false } = {}) => {
            const blocked = allowAfterStreamAbort ? policySignal.aborted : signal.aborted;
            if (!blocked && !streamEvent.sender.isDestroyed()) {
              streamEvent.sender.send("enterprise-stream-part", { streamId, ...message });
            }
          };
          let idleTimer;
          let stopped = false;
          const resetIdleTimer = () => {
            if (stopped) return;
            clearTimeout(idleTimer);
            idleTimer = setTimeout(
              () =>
                streamController.abort(
                  new DOMException("Anthropic stream timed out", "TimeoutError")
                ),
              getLlmRequestTimeoutSeconds({ streaming: true }) * 1000
            );
          };
          if (provider === "anthropic") resetIdleTimer();
          try {
            runtime = await resolveEnterpriseRuntime(streamEvent, provider, modelId, config || {});
            if (runtime.enterprise.workspaceSignal)
              signal = AbortSignal.any([signal, runtime.enterprise.workspaceSignal]);
            signal.throwIfAborted();
            if (!runtime.model) throw new Error("No model specified for enterprise streaming");
            validateEnterpriseEndpoint(runtime.enterprise.azureEndpoint);

            const { getEnterpriseAIModel } = require("./enterpriseAiProviders");
            const model = await getEnterpriseAIModel(
              runtime.provider,
              runtime.model,
              runtime.apiKey,
              provider === "anthropic"
                ? { ...runtime.enterprise, onStreamActivity: resetIdleTimer }
                : runtime.enterprise
            );
            signal.throwIfAborted();

            const { stream } = await model.doStream({
              ...options,
              abortSignal: signal,
            });
            const reader = stream.getReader();
            let finished = false;
            try {
              for (;;) {
                const { done, value } = await reader.read();
                signal.throwIfAborted();
                if (done) break;
                if (streamEvent.sender.isDestroyed()) {
                  abortController.abort(cancelReason());
                  break;
                }
                if (provider === "anthropic") {
                  resetIdleTimer();
                  if (value.type === "error") throw new Error("Managed Anthropic stream failed");
                  if (value.type === "finish") finished = true;
                }
                send({ part: value });
              }
            } finally {
              if (provider === "anthropic" && !finished) streamController.abort();
              if (signal.aborted) await reader.cancel(signal.reason).catch(() => {});
              reader.releaseLock();
            }
            if (provider === "anthropic" && !finished)
              throw new Error("Managed Anthropic stream interrupted");
            send({ done: true });
            return { success: true };
          } catch (err) {
            if (provider !== "anthropic") debugLogger.error("Enterprise stream error:", err);
            const mappingConfig =
              runtime?.provider === "bedrock" && runtime.enterprise?.bedrockRegion
                ? { ...(config || {}), bedrockRegion: runtime.enterprise.bedrockRegion }
                : config || {};
            const mapped = mapEnterpriseError(provider, err, mappingConfig);
            const errorPayload = {
              error: mapped.message,
              ...(mapped.code ? { code: mapped.code } : {}),
              ...(mapped.messageKey ? { messageKey: mapped.messageKey } : {}),
              ...(mapped.messageParams ? { messageParams: mapped.messageParams } : {}),
              ...(mapped.retryable !== undefined ? { retryable: mapped.retryable } : {}),
            };
            send(errorPayload, { allowAfterStreamAbort: true });
            return { success: false, ...errorPayload };
          } finally {
            stopped = true;
            clearTimeout(idleTimer);
          }
        },
        true,
        abortController.signal
      );
      try {
        if (event.sender.isDestroyed()) abortController.abort(cancelReason());
        return await startStream(event, payload);
      } finally {
        this.enterpriseStreamAborts.delete(requestKey);
        this._enterpriseStreamProviders.delete(requestKey);
        if (!event.sender.isDestroyed()) {
          event.sender.removeListener("did-start-navigation", abortOnGone);
          event.sender.removeListener("destroyed", abortOnDestroyed);
        }
      }
    });

    ipcMain.handle("enterprise-stream-cancel", async (event, streamId) => {
      const reason = Object.assign(new Error("Request cancelled"), {
        name: "AbortError",
        code: "TRANSCRIPTION_CANCELLED",
      });
      this.enterpriseStreamAborts.get(`${event.sender.id}:${streamId}`)?.abort(reason);
    });

    // Lists the text models the account serves in the selected region,
    // resolved to invocable IDs (bare on-demand or geo-scoped profile IDs).
    handleRemoteProduct("bedrock-list-models", async (event, config) => {
      const { mapEnterpriseError } = require("./enterpriseProviderErrors");
      const signal = this._productRequestContext.getStore().signal;
      try {
        const runtime = await resolveEnterpriseRuntime(
          event,
          "bedrock",
          config?.model || "test",
          config
        );
        signal.throwIfAborted();
        const {
          BedrockClient,
          ListFoundationModelsCommand,
          paginateListInferenceProfiles,
        } = require("@aws-sdk/client-bedrock");
        const { normalizeBedrockCatalog } = require("./bedrockCatalog");

        const region = require("./cloudRegions").bedrockRegion(runtime.enterprise.bedrockRegion);
        let credentials;
        if (runtime.enterprise.managedCredentialProvider) {
          credentials = runtime.enterprise.managedCredentialProvider;
        } else if (runtime.enterprise.bedrockProfile) {
          const { fromNodeProviderChain } = require("@aws-sdk/credential-providers");
          credentials = fromNodeProviderChain({ profile: runtime.enterprise.bedrockProfile });
        } else if (
          runtime.enterprise.bedrockAccessKeyId &&
          runtime.enterprise.bedrockSecretAccessKey
        ) {
          credentials = {
            accessKeyId: runtime.enterprise.bedrockAccessKeyId,
            secretAccessKey: runtime.enterprise.bedrockSecretAccessKey,
            sessionToken: runtime.enterprise.bedrockSessionToken || undefined,
          };
        }
        const client = new BedrockClient({ region, ...(credentials ? { credentials } : {}) });

        const [foundationModels, profileSummaries] = await Promise.all([
          client.send(new ListFoundationModelsCommand({ byOutputModality: "TEXT" }), {
            abortSignal: signal,
          }),
          (async () => {
            const summaries = [];
            const paginator = paginateListInferenceProfiles(
              { client },
              { typeEquals: "SYSTEM_DEFINED" },
              { abortSignal: signal }
            );
            for await (const page of paginator) {
              summaries.push(...(page.inferenceProfileSummaries || []));
            }
            return summaries;
          })(),
        ]);

        return {
          success: true,
          models: normalizeBedrockCatalog(foundationModels.modelSummaries, profileSummaries),
        };
      } catch (err) {
        debugLogger.error("Bedrock model listing error:", err);
        const mapped = mapEnterpriseError("bedrock", err, config || {});
        return { success: false, error: mapped.message };
      }
    });

    ipcMain.handle("get-dictation-key", async () => {
      return this.environmentManager.getDictationKey();
    });

    ipcMain.handle("save-dictation-key", async (event, key) => {
      return this.environmentManager.saveDictationKey(key);
    });

    ipcMain.handle("get-active-dictation-key", async () => {
      const hotkeys = this.windowManager?.hotkeyManager?.getSlotHotkeys?.("dictation") ?? [];
      return hotkeys.length > 0 ? hotkeys.join(",") : null;
    });

    ipcMain.handle("get-effective-default-hotkey", async () => {
      return this.windowManager?.hotkeyManager?.getEffectiveDefaultHotkey() ?? null;
    });

    // The mode in effect: startup can fall back to Tap for this session while
    // the saved preference stays Hold for the next launch.
    ipcMain.handle("get-activation-mode", async () => {
      return this.windowManager.getActivationMode();
    });

    ipcMain.handle("save-activation-mode", async (event, mode) => {
      return this.environmentManager.saveActivationMode(mode);
    });

    ipcMain.handle("get-ui-language", async () => {
      return this.environmentManager.getUiLanguage();
    });

    ipcMain.handle("save-ui-language", async (event, language) => {
      return this.environmentManager.saveUiLanguage(language);
    });

    ipcMain.handle("set-ui-language", async (event, language) => {
      const result = await this.environmentManager.saveUiLanguage(language);
      if (!result.success) return result;
      changeLanguage(result.language);
      this.windowManager?.refreshLocalizedUi?.();
      this.getTrayManager?.()?.updateTrayMenu?.();
      broadcastToWindows("setting-updated", { key: "uiLanguage", value: result.language });
      return result;
    });

    ipcMain.handle("save-all-keys-to-env", async () => {
      return this.environmentManager.saveAllKeysToEnvFile();
    });

    let lastDictationSpeechEngine;
    ipcMain.handle("sync-startup-preferences", async (event, prefs) => {
      const setVars = {};
      const clearVars = [];
      let speechEngine = null;

      if (prefs.useLocalWhisper && prefs.model) {
        setVars.LOCAL_TRANSCRIPTION_PROVIDER = prefs.localTranscriptionProvider;
        if (prefs.language) setVars.DICTATION_LANGUAGE = prefs.language;
        if (isSherpaLocalProvider(prefs.localTranscriptionProvider)) {
          speechEngine = "parakeet";
          setVars.PARAKEET_MODEL = prefs.model;
          clearVars.push("LOCAL_WHISPER_MODEL");
        } else {
          speechEngine = "whisper";
          setVars.LOCAL_WHISPER_MODEL = prefs.model;
          clearVars.push("PARAKEET_MODEL");
        }
      } else {
        clearVars.push("LOCAL_TRANSCRIPTION_PROVIDER", "PARAKEET_MODEL", "LOCAL_WHISPER_MODEL");
        if (!prefs.useLocalWhisper) speechEngine = "cloud";
      }

      // All windows resend these preferences on LLM route changes. A meeting
      // can be decoding on either speech server while the dictation route stays put.
      if (speechEngine !== lastDictationSpeechEngine) {
        lastDictationSpeechEngine = speechEngine;
        if (speechEngine === "cloud" || speechEngine === "parakeet") {
          this.whisperManager.stopServer().catch((err) => {
            debugLogger.error("Failed to stop whisper-server on dictation switch", {
              error: err.message,
            });
          });
        }
        if (speechEngine === "cloud" || speechEngine === "whisper") {
          this.parakeetManager.stopServer().catch((err) => {
            debugLogger.error("Failed to stop parakeet-server on dictation switch", {
              error: err.message,
            });
          });
        }
      }

      // TODO: drop legacy REASONING_PROVIDER / LOCAL_REASONING_MODEL clears once
      // the read fallback is removed (~2 releases after this lands).
      clearVars.push("REASONING_PROVIDER", "LOCAL_REASONING_MODEL");

      // No workspace policy governs this, so it applies before the policy settles.
      const modelManager = require("./modelManagerBridge").default;
      const keepResident = prefs.keepLocalModelLoaded === true;
      modelManager.serverManager.setKeepResident(keepResident);
      this.parakeetManager?.serverManager?.cohereOnnxServer?.setKeepResident?.(keepResident);
      const unloadWhisperWhenIdle = prefs.unloadTranscriptionModelWhenIdle === true;
      this.whisperManager?.serverManager?.setUnloadWhenIdle?.(unloadWhisperWhenIdle);
      if (unloadWhisperWhenIdle) {
        setVars.WHISPER_UNLOAD_WHEN_IDLE = "true";
      } else {
        clearVars.push("WHISPER_UNLOAD_WHEN_IDLE");
      }

      // A signed-in window whose workspace policy is still loading reports
      // unclamped modes, so it neither pre-warms nor stops the shared
      // llama-server; signed out, the policy never loads.
      if (prefs.policySettled || !this._hasActiveAccountScope()) {
        this.dictationSpeechPrewarm?.setRoute(
          speechEngine === "parakeet" || speechEngine === "whisper"
            ? { engine: speechEngine, model: prefs.model, language: prefs.language }
            : null
        );
        const localServer = resolveLocalServerNeeds({
          ...prefs,
          usesTransforms:
            prefs.usesTransforms === true ||
            (prefs.hasEligibleTransforms === true &&
              this.windowManager?.hotkeyManager?.isWaylandXWaylandOnly?.() === true),
        });
        const syncedCleanupPrompt = localServer.cleanup ? prefs.localCleanupPrompt : undefined;
        this._syncedLocalCleanup = {
          model: localServer.cleanup || null,
          prompt: syncedCleanupPrompt,
        };
        this.dictationCleanupPrewarm.setModel(localServer.cleanup, syncedCleanupPrompt);

        if (localServer.cleanup) {
          setVars.CLEANUP_PROVIDER = "local";
          setVars.LOCAL_CLEANUP_MODEL = localServer.cleanup;
        } else {
          clearVars.push("CLEANUP_PROVIDER", "LOCAL_CLEANUP_MODEL");
        }

        if (localServer.dictationAgent) {
          setVars.DICTATION_AGENT_PROVIDER = "local";
          setVars.LOCAL_DICTATION_AGENT_MODEL = localServer.dictationAgent;
        } else {
          clearVars.push("DICTATION_AGENT_PROVIDER", "LOCAL_DICTATION_AGENT_MODEL");
        }

        // Stop the shared llama-server only when no scope still needs the model
        // it holds, so the active scopes keep their server when another leaves.
        if (shouldStopLocalServer(localServer, modelManager.currentServerModelId)) {
          if (modelManager.getServerStatus().running) {
            debugLogger.debug("Stopping llama-server: no scope needs its model", {
              loadedModel: modelManager.currentServerModelId,
              neededModels: localServer.models,
            });
          }
          // A background chat answer may still be streaming from it.
          modelManager.stopServerWhenIdle().catch((err) => {
            debugLogger.error("Failed to stop llama-server", { error: err.message });
          });
        } else {
          modelManager.serverManager.cancelDeferredStop();
        }
      }

      this._syncStartupEnv(setVars, clearVars);
    });

    handleProduct("process-local-reasoning", async (event, text, modelId, _agentName, config) => {
      const LocalReasoningService = require("../services/localReasoningBridge").default;
      const signal = this._productRequestContext.getStore().signal;
      const requestId = config?.requestId ?? crypto.randomUUID();
      const cancel = () => LocalReasoningService.cancel(requestId);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        signal.throwIfAborted();
        const result = await LocalReasoningService.processText(text, modelId, {
          ...config,
          requestId,
          signal,
        });
        signal.throwIfAborted();
        return { success: true, text: result };
      } catch (error) {
        // code/details carry the machine-readable failure across to the
        // renderer, which owns the translation keys. Flattening to a bare
        // string is how llama.cpp JSON used to reach users (#2142).
        return {
          success: false,
          error: error.message,
          code: error.code,
          details: error.details,
        };
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    });

    ipcMain.handle("cancel-local-reasoning", (event, requestId) => {
      require("../services/localReasoningBridge").default.cancel(requestId);
    });

    // After a local refusal, the renderer plans a note's parts against this
    // number (#2142 part 3). It is the same ceiling runInference sizes against,
    // so a part the renderer judges to fit is one the main process will accept
    // without a restart it cannot afford.
    ipcMain.handle("get-local-context-budget", async (event, modelId) => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        modelManager.ensureInitialized();
        const modelInfo = modelManager.findModelById(modelId);
        if (!modelInfo) {
          return { success: false, error: `Model "${modelId}" not found` };
        }
        const modelPath = require("path").join(modelManager.modelsDir, modelInfo.model.fileName);
        const { ceiling } = await modelManager.contextCeiling(modelInfo, modelPath);
        return { success: true, maxContextTokens: ceiling, modelName: modelInfo.model.name };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct(
      "process-anthropic-reasoning",
      async (event, text, modelId, _agentName, config) => {
        const timeoutSeconds = getLlmRequestTimeoutSeconds({ scope: config?.inferenceScope });
        const timeoutSignal = AbortSignal.timeout(timeoutSeconds * 1000);
        const sender = event.sender;
        const requestId =
          typeof config?.requestId === "string" && config.requestId.trim()
            ? config.requestId.trim()
            : crypto.randomUUID();
        const controller = this._anthropicReasoningRequests.begin(sender.id, requestId);
        const cancelOnDestroy = () =>
          this._anthropicReasoningRequests.cancel(sender.id, requestId, controller);
        sender.once("destroyed", cancelOnDestroy);
        try {
          if (sender.isDestroyed()) cancelOnDestroy();
          const apiKey = this.environmentManager.getAnthropicKey();

          if (!apiKey) {
            throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
              provider: "Anthropic",
              surface: "llm",
            });
          }

          const systemPrompt = config?.systemPrompt || "";
          const userPrompt = text;

          if (!modelId) {
            throw new Error("No model specified for Anthropic API call");
          }

          const screenContext = config?.screenContext;
          const userContent = screenContext
            ? [
                { type: "text", text: userPrompt },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: screenContext.mediaType,
                    data: screenContext.data,
                  },
                },
              ]
            : userPrompt;

          // Claude models from Opus 4.7 onward reject `temperature` with a 400;
          // the renderer derives support from the model registry.
          const useTemperature = config?.supportsTemperature === true;
          const thinking =
            config?.disableThinking === true ? anthropicThinkingOff(modelId) : undefined;
          const requestBody = {
            model: modelId,
            messages: [{ role: "user", content: userContent }],
            system: systemPrompt,
            max_tokens: config?.maxTokens || 4096,
            ...(useTemperature ? { temperature: config?.temperature ?? 0.3 } : {}),
            ...(thinking ? { thinking } : {}),
          };

          const response = await proxyFetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-API-Key": apiKey,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.any([timeoutSignal, controller.signal]),
          });

          if (!response.ok) {
            const errorText = await response.text();
            debugLogger.warn("Anthropic API error", {
              status: response.status,
              body: redactProviderBody(errorText),
            });
            return {
              success: false,
              ...ipcErrorFields(
                providerHttpError({
                  provider: "Anthropic",
                  model: modelId,
                  status: response.status,
                  body: errorText,
                  headers: response.headers,
                  surface: "llm",
                })
              ),
            };
          }

          const data = await response.json();
          if (config?.requireCompleteOutput && data.stop_reason === "max_tokens") {
            throw Object.assign(new Error("Model output was truncated"), {
              messageKey: CLEANUP_TRUNCATED_MESSAGE_KEY,
            });
          }
          let outputText = extractAnthropicText(data);
          // A reply that is only a leaked thinking block has no answer, like one with
          // no text at all.
          if (thinking && outputText) outputText = stripLeakedThinking(outputText) || null;
          if (outputText === null) {
            throw Object.assign(new Error(describeMissingAnthropicText(data)), {
              messageKey: CLEANUP_EMPTY_REPLY_MESSAGE_KEY,
              code: data?.stop_reason === "max_tokens" ? "OUTPUT_LIMIT_BEFORE_ANSWER" : undefined,
            });
          }
          return { success: true, text: outputText };
        } catch (error) {
          if (controller.signal.aborted) {
            return {
              success: false,
              error: "Request cancelled",
              code: "TRANSCRIPTION_CANCELLED",
            };
          }
          // proxyFetch also aborts on device-policy signals, so only our own
          // deadline counts as a timeout.
          const failure = timeoutSignal.aborted ? llmRequestTimeoutError(timeoutSeconds) : error;
          debugLogger.error("Anthropic reasoning error:", failure);
          // A network failure rejects proxyFetch before any response.
          return {
            success: false,
            ...ipcErrorFields(
              asProviderError(failure, { provider: "Anthropic", model: modelId, surface: "llm" })
            ),
          };
        } finally {
          sender.removeListener("destroyed", cancelOnDestroy);
          this._anthropicReasoningRequests.complete(sender.id, requestId, controller);
        }
      }
    );

    ipcMain.on("anthropic-reasoning-cancel", (event, requestId) => {
      if (requestId === undefined) this._anthropicReasoningRequests.cancelSender(event.sender.id);
      else this._anthropicReasoningRequests.cancel(event.sender.id, requestId);
    });

    ipcMain.handle("check-local-reasoning-available", async () => {
      try {
        const LocalReasoningService = require("../services/localReasoningBridge").default;
        return await LocalReasoningService.isAvailable();
      } catch (error) {
        return false;
      }
    });

    ipcMain.handle("llama-cpp-check", async () => {
      try {
        const llamaCppInstaller = require("./llamaCppInstaller").default;
        const isInstalled = await llamaCppInstaller.isInstalled();
        const version = isInstalled ? await llamaCppInstaller.getVersion() : null;
        return { isInstalled, version };
      } catch (error) {
        return { isInstalled: false, error: error.message };
      }
    });

    ipcMain.handle("llama-cpp-install", async () => {
      try {
        const llamaCppInstaller = require("./llamaCppInstaller").default;
        const result = await llamaCppInstaller.install();
        return result;
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("llama-cpp-uninstall", async () => {
      try {
        const llamaCppInstaller = require("./llamaCppInstaller").default;
        const result = await llamaCppInstaller.uninstall();
        return result;
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    // A chat turn cancelled while start() waits out another model's answer must
    // not swap its model in afterwards.
    this.llamaServerStartAborts = new Map();
    ipcMain.handle("llama-server-start", async (event, modelId, requestId) => {
      const abortController = new AbortController();
      if (requestId) this.llamaServerStartAborts.set(requestId, abortController);
      try {
        const modelManager = require("./modelManagerBridge").default;
        modelManager.ensureInitialized();
        const modelInfo = modelManager.findModelById(modelId);
        if (!modelInfo) {
          return { success: false, error: `Model "${modelId}" not found` };
        }

        const modelPath = require("path").join(modelManager.modelsDir, modelInfo.model.fileName);

        await modelManager.serverManager.start(
          modelPath,
          await modelManager.serverStartOptions(modelInfo, { signal: abortController.signal })
        );
        modelManager.currentServerModelId = modelId;
        this._pendingLlamaReload = null;

        return { success: true, port: modelManager.serverManager.port };
      } catch (error) {
        return { success: false, error: error.message, code: error.code };
      } finally {
        if (requestId) this.llamaServerStartAborts.delete(requestId);
      }
    });

    ipcMain.handle("llama-server-prewarm-control", async (event, modelId, requestId, prompt) => {
      if (process.platform !== "win32" || !requestId || this.llamaServerStartAborts.has(requestId))
        return false;
      const session = this.desktopAgent.controlWarmupSignal(event);
      if (!session) return false;
      const controller = new AbortController();
      this.llamaServerStartAborts.set(requestId, controller);
      try {
        const modelManager = require("./modelManagerBridge").default;
        return await modelManager.prewarmControl(
          modelId,
          prompt,
          AbortSignal.any([session, controller.signal])
        );
      } catch {
        // An idle slot and an allowed local model are both optional for warmup.
        return false;
      } finally {
        this.llamaServerStartAborts.delete(requestId);
      }
    });

    ipcMain.handle("llama-server-cancel-start", (event, requestId) => {
      this.llamaServerStartAborts.get(requestId)?.abort();
    });

    ipcMain.handle("llama-server-status", async () => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        return modelManager.getServerStatus();
      } catch (error) {
        return { available: false, running: false, error: error.message };
      }
    });

    ipcMain.handle("llama-gpu-reset", async () => {
      try {
        const modelManager = require("./modelManagerBridge").default;
        const pending = this._pendingLlamaReload;
        this._pendingLlamaReload = null;
        const pendingModelId = pending && pending.expiresAt > Date.now() ? pending.modelId : null;
        const candidateModelId = modelManager.currentServerModelId || pendingModelId;
        this._clearLlamaGpuFailure(modelManager);
        modelManager.serverManager.resetGpuDetection();
        await modelManager.stopServer();

        // Only report willRestart when the model is still installed and ready to pre-warm.
        const canRestart = Boolean(
          candidateModelId && (await modelManager.isModelDownloaded(candidateModelId))
        );
        if (canRestart) {
          modelManager.prewarmServer(candidateModelId).catch(() => {});
        }

        return { success: true, willRestart: canRestart };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("detect-vulkan-gpu", async () => {
      try {
        const { detectVulkanGpu } = require("../utils/vulkanDetection");
        return await detectVulkanGpu();
      } catch (error) {
        return { available: false, error: error.message };
      }
    });

    ipcMain.handle("get-computer-profile", () =>
      require("./computerProfile").readComputerProfile()
    );

    ipcMain.handle("get-local-setup-space", () => readLocalSetupSpace());

    ipcMain.handle("get-llama-vulkan-status", async () => {
      try {
        if (!this._llamaVulkanManager) {
          const LlamaVulkanManager = require("./llamaVulkanManager");
          this._llamaVulkanManager = new LlamaVulkanManager();
        }
        const enabled = (process.env.LLAMA_VULKAN_ENABLED || "").toLowerCase() !== "false";
        const status = this._llamaVulkanManager.getStatus();
        return {
          ...status,
          downloaded: enabled && status.downloaded,
          needsUpdate: enabled && status.needsUpdate,
        };
      } catch (error) {
        return { supported: false, downloaded: false, needsUpdate: false, error: error.message };
      }
    });

    ipcMain.handle("download-llama-vulkan-binary", async (event) => {
      try {
        if (!this._llamaVulkanManager) {
          const LlamaVulkanManager = require("./llamaVulkanManager");
          this._llamaVulkanManager = new LlamaVulkanManager();
        }

        // Stop Vulkan server before downloading to release file locks on DLLs (Windows EBUSY)
        const modelManager = require("./modelManagerBridge").default;
        let stoppedModelId = null;
        if (
          modelManager.serverManager.activeBackend === "vulkan" ||
          modelManager.serverManager.startingRequest
        ) {
          stoppedModelId = modelManager.currentServerModelId;
          await modelManager.stopServer().catch((err) => {
            debugLogger.warn("Failed to stop Vulkan server before download", {
              error: err.message,
            });
          });
        }

        const result = await this._llamaVulkanManager.download((downloaded, total) => {
          if (!event.sender.isDestroyed()) {
            event.sender.send("llama-vulkan-download-progress", {
              downloaded,
              total,
              percentage: total > 0 ? Math.round((downloaded / total) * 100) : 0,
            });
          }
        });

        if (result.success) {
          this._syncStartupEnv({ LLAMA_VULKAN_ENABLED: "true" }, ["LLAMA_GPU_BACKEND"]);
          modelManager.serverManager.cachedServerBinaryPaths = null;
          this._clearLlamaGpuFailure(modelManager);
          // Re-read currentServerModelId after the async download so a model switch
          // during download isn't overwritten by a stale pre-download model ID.
          const reloadModelId = modelManager.currentServerModelId || stoppedModelId;
          this._pendingLlamaReload = reloadModelId
            ? { modelId: reloadModelId, expiresAt: Date.now() + 15_000 }
            : null;
          // The next inference picks up the new Vulkan binary. The pack can land in
          // the background after onboarding, so an answer in progress finishes first.
          modelManager.stopServerWhenIdle({ cancelOnReuse: false }).catch(() => {});
        }

        return result;
      } catch (error) {
        debugLogger.error("Vulkan binary download failed", {
          error: error.message,
          stack: error.stack,
        });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("cancel-llama-vulkan-download", async () => {
      if (this._llamaVulkanManager) {
        return { success: this._llamaVulkanManager.cancelDownload() };
      }
      return { success: false };
    });

    ipcMain.handle("delete-llama-vulkan-binary", async () => {
      try {
        if (!this._llamaVulkanManager) {
          const LlamaVulkanManager = require("./llamaVulkanManager");
          this._llamaVulkanManager = new LlamaVulkanManager();
        }

        const modelManager = require("./modelManagerBridge").default;
        this._pendingLlamaReload = null;
        if (
          modelManager.serverManager.activeBackend === "vulkan" ||
          modelManager.serverManager.startingRequest
        ) {
          await modelManager.stopServer().catch(() => {});
        }

        const result = await this._llamaVulkanManager.deleteBinary();

        if (result.error) {
          // Files Windows wouldn't let go of are switched off instead: a pack on
          // disk is used unless LLAMA_VULKAN_ENABLED says "false" (#3822).
          this._syncStartupEnv({ LLAMA_VULKAN_ENABLED: "false" }, ["LLAMA_GPU_BACKEND"]);
        } else {
          this._syncStartupEnv({}, ["LLAMA_VULKAN_ENABLED", "LLAMA_GPU_BACKEND"]);
        }
        modelManager.serverManager.cachedServerBinaryPaths = null;
        this._clearLlamaGpuFailure(modelManager);

        return result;
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-log-level", async () => {
      return debugLogger.getLevel();
    });

    ipcMain.handle("app-log", async (event, entry) => {
      debugLogger.logEntry(entry);
      return { success: true };
    });

    const SYSTEM_SETTINGS_URLS = {
      darwin: {
        microphone: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
        sound: "x-apple.systempreferences:com.apple.preference.sound?input",
        accessibility:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        systemAudio:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        screenRecording:
          "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        calendars: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars",
        loginItems: "x-apple.systempreferences:com.apple.LoginItems-Settings.extension",
      },
      win32: {
        microphone: "ms-settings:privacy-microphone",
        sound: "ms-settings:sound",
        loginItems: "ms-settings:startupapps",
      },
    };

    const openSystemSettings = async (settingType) => {
      const platform = process.platform;
      const urls = SYSTEM_SETTINGS_URLS[platform];
      const useAppPicker =
        platform === "darwin" && settingType === "accessibility" && usesAppControlPicker();
      const url = useAppPicker ? PRIVACY_SETTINGS_URL : urls?.[settingType];

      if (!url) {
        // Platform doesn't support this settings URL
        const messages = {
          microphone: i18nMain.t("systemSettings.microphone"),
          sound: i18nMain.t("systemSettings.sound"),
          accessibility: i18nMain.t("systemSettings.accessibility"),
          systemAudio: i18nMain.t("systemSettings.systemAudio"),
          screenRecording: i18nMain.t("systemSettings.screenRecording"),
          loginItems: i18nMain.t("systemSettings.loginItems"),
        };
        return {
          success: false,
          error:
            messages[settingType] || `${settingType} settings are not available on this platform.`,
        };
      }

      try {
        await shell.openExternal(url);
        if (useAppPicker) void this.clipboardManager.requestPostEventAccess();
        return { success: true };
      } catch (error) {
        debugLogger.error(`Failed to open ${settingType} settings:`, error);
        return { success: false, error: error.message };
      }
    };

    ipcMain.handle("open-microphone-settings", () => openSystemSettings("microphone"));
    ipcMain.handle("open-sound-input-settings", () => openSystemSettings("sound"));
    ipcMain.handle("get-system-default-microphone", (_event, options = {}) =>
      resolveSystemDefaultMicrophone({
        refresh: options?.refresh === true,
        wait: options?.wait !== false,
      })
    );
    ipcMain.handle("open-accessibility-settings", () => openSystemSettings("accessibility"));
    ipcMain.handle("open-system-audio-settings", () => openSystemSettings("systemAudio"));
    ipcMain.handle("open-screen-recording-settings", () => openSystemSettings("screenRecording"));
    ipcMain.handle("open-login-items-settings", () => openSystemSettings("loginItems"));
    ipcMain.handle("open-recording-devices-settings", async () => {
      const result = await openRecordingDevicesSettings();
      if (result.error) {
        debugLogger.error("Failed to open recording devices settings:", result.error);
      }
      return result;
    });

    const ACTIVE_WINDOW_HOST_PATTERN =
      /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;
    const cleanWindowField = (value, maxLength) => {
      if (typeof value !== "string") return undefined;
      const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength);
      return cleaned || undefined;
    };
    const sanitizeMainActiveWindow = (raw) => {
      if (!raw || typeof raw !== "object") return null;
      const appName = cleanWindowField(raw.appName, 120);
      const windowTitle = cleanWindowField(raw.windowTitle, 240);
      const rawHost = cleanWindowField(raw.urlHost, 253)?.toLowerCase();
      const urlHost = rawHost && ACTIVE_WINDOW_HOST_PATTERN.test(rawHost) ? rawHost : undefined;
      if (!appName && !windowTitle && !urlHost) return null;
      return {
        ...(appName ? { appName } : {}),
        ...(windowTitle ? { windowTitle } : {}),
        ...(urlHost ? { urlHost } : {}),
      };
    };
    const preuploadedScreenContexts = new Map();
    let screenRoute = new AbortController();
    const invalidateScreenContext = () => {
      screenRoute.abort();
      screenRoute = new AbortController();
      preuploadedScreenContexts.clear();
    };
    ipcMain.on("screen-context-invalidate", invalidateScreenContext);
    let beginScreenContextPreupload = null;
    ipcMain.handle("capture-screen-context", async (event, options) => {
      const captureRoute = screenRoute.signal;
      if (options?.preuploadCloud && !canStreamScreen()) return null;
      // A verdict still on its way is waited for below.
      const held = this.effectivePolicyManager.getCurrent();
      if (held.status === "error" || isScreenContextBlocked(held)) return null;
      const rawInitialMode = this.desktopAgent?.guideOverlay?.mode;
      const initialDesktopMode = typeof rawInitialMode === "string" ? rawInitialMode : "assist";
      if (
        initialDesktopMode !== "assist" &&
        this.desktopAgent?.observer?.framesHeld === true &&
        this.desktopAgent?.observer?.client?.isRunning === true &&
        (this.desktopAgent?.observer?._config?.fps ?? 0) > 0
      ) {
        return null;
      }
      const panel = this.windowManager.controlPanelWindow;
      const panelVisible =
        Boolean(panel) && !panel.isDestroyed?.() && panel.isVisible() && !panel.isMinimized();
      const hidePanel = isFromWindow(event, panel) && panelVisible;
      const focused = hidePanel && panel.isFocused();
      // In the onboarding demo, mainWindow captures while controlPanelWindow shows the card.
      const capturePanel =
        hidePanel || (panelVisible && this.windowManager.isOnboardingDemoActive?.() === true);
      const panelBounds = capturePanel ? panel.getBounds() : null;
      let restorePanel = hidePanel;
      const closed = () => {
        restorePanel = false;
      };
      if (hidePanel) {
        panel.once("close", closed);
        panel.hide();
      }
      try {
        if (hidePanel) await new Promise((resolve) => setTimeout(resolve, 80));
        // Outside the Control Panel, capture immediately at the invocation moment;
        // the policy verdict resolves concurrently and decides whether to
        // return it. null matches capture's contract — a screenshot must never
        // break the dictation it accompanies.
        // The target's window rect picks the display it is on rather than the one
        // under the cursor, and the panel reposition has normally cached it already.
        // A failed rect read falls back to the cursor rather than rejecting: the
        // policy branch below can abandon this promise, and capture's contract is
        // to yield null, never to throw.
        if (!options?.atCursor) {
          // Wait for any in-flight frontmost-PID capture triggered by the hotkey
          // press so lastTargetPid is populated rather than transiently null.
          while (this.textEditMonitor?._captureTargetPromise) {
            await this.textEditMonitor._captureTargetPromise.catch(() => {});
          }
        }
        // A look the assistant takes mid-turn (atCursor) has no press of its own: the last
        // press's target may be on another display by now, so the cursor's display is used.
        const targetPid = options?.atCursor ? null : this.textEditMonitor?.lastTargetPid;
        // Only Background needs the scoped helper. Ordinary captures must follow the
        // press target or cursor, including on a second or ultrawide display.
        const readScope = () => {
          const scope = this.desktopAgent?.guideOverlay?.scopedApp;
          return typeof scope === "string" && scope ? scope : null;
        };
        const scope = readScope();
        const capturePromise = (async () => {
          if (scope) {
            if (!canStreamScreen()) return null;
            const obs = await this.desktopAgent.observer
              .getObservation({
                forceFresh: true,
                scopedApp: scope,
              })
              .catch(() => null);
            if (!obs?.ok || obs.held || obs.frame?.scopedApp !== scope || !obs.frame.jpegBase64)
              return null;
            return {
              mediaType: "image/jpeg",
              data: obs.frame.jpegBase64,
              ...(obs.elementSummary ? { elementSummary: obs.elementSummary } : {}),
            };
          }
          const targetBounds = await Promise.resolve(
            panelBounds ??
              (targetPid ? this.textEditMonitor.getTargetWindowBounds?.(targetPid) : null)
          ).catch(() => null);
          return screenContextCapture.captureActiveDisplay(targetBounds);
        })();
        const appContextPromise =
          panelBounds || scope
            ? Promise.resolve(null)
            : Promise.resolve(
                targetPid
                  ? this.textEditMonitor?.getAppContext?.(targetPid)
                  : this.selectionManager?.getTargetAppContext?.()
              ).catch(() => null);
        let snapshot;
        let timer;
        try {
          snapshot = await Promise.race([
            this.refreshEffectivePolicy(event),
            new Promise((resolve) => {
              timer = setTimeout(
                () => resolve(this.effectivePolicyManager.getCurrent()),
                POLICY_TIMEOUT_MS
              );
            }),
          ]);
          if (!snapshot.success || isScreenContextBlocked(snapshot)) return null;
        } finally {
          clearTimeout(timer);
        }
        const [captured, rawAppContext] = await Promise.all([capturePromise, appContextPromise]);
        if (
          !captured ||
          scope !== readScope() ||
          ((scope || options?.preuploadCloud) && (captureRoute.aborted || !canStreamScreen())) ||
          this.desktopAgent?.observer?.framesHeld === true
        )
          return null;
        if (options?.preuploadCloud === true) {
          beginScreenContextPreupload?.(event, captured, snapshot);
        }
        const activeWindow = sanitizeMainActiveWindow(rawAppContext);
        return activeWindow ? { ...captured, activeWindow } : captured;
      } finally {
        if (hidePanel) panel.removeListener("close", closed);
        if (
          restorePanel &&
          this.windowManager.controlPanelWindow === panel &&
          !panel.isDestroyed()
        ) {
          if (focused) {
            panel.show();
            panel.focus();
          } else panel.showInactive();
        }
      }
    });

    // Snapshot the launch-time TCC status so a mid-session grant (which macOS
    // only honors after a relaunch) is detectable even if the renderer never
    // checked before the user granted.
    screenContextCapture.getAccessStatus();

    ipcMain.handle("check-screen-recording-access", () => screenContextCapture.getAccessResult());

    ipcMain.handle("request-screen-recording-access", async () => {
      const status = await screenContextCapture.requestAccess();
      if (process.platform === "darwin" && status !== "granted") {
        await openSystemSettings("screenRecording");
      }
      return screenContextCapture.getAccessResult();
    });

    // Preserve the renderer setting while app-wide content protection is
    // temporarily disabled for screen recording.
    ipcMain.handle("screen-context-set-enabled", (event, enabled) => {
      this.windowManager?.setScreenContextProtection(enabled);
      if (screenContextEnabled !== (enabled === true)) {
        screenContextEnabled = enabled === true;
        if (!screenContextEnabled) invalidateScreenContext();
        this.desktopAgent?.refreshScreenConsent?.();
      }
      return { success: true };
    });

    ipcMain.handle("open-calendar-privacy-settings", () => openSystemSettings("calendars"));

    ipcMain.handle("toggle-media-playback", () => {
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.toggleMedia();
    });

    ipcMain.handle("pause-media-playback", (_event, sessionId) => {
      if (typeof sessionId !== "string" || sessionId.length === 0 || sessionId.length > 128) {
        return false;
      }
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.pauseMedia(sessionId);
    });

    ipcMain.handle("resume-media-playback", (_event, sessionId, restore) => {
      if (
        typeof sessionId !== "string" ||
        sessionId.length === 0 ||
        sessionId.length > 128 ||
        typeof restore !== "boolean"
      ) {
        return false;
      }
      const mediaPlayer = require("./mediaPlayer");
      return mediaPlayer.resumeMedia(sessionId, restore);
    });

    ipcMain.handle("request-microphone-access", async () => {
      if (process.platform !== "darwin") {
        return { granted: true, status: "granted" };
      }
      const granted = await systemPreferences.askForMediaAccess("microphone");
      return { granted };
    });

    ipcMain.handle("check-microphone-access", () => {
      if (process.platform !== "darwin") {
        return { granted: true, status: "granted" };
      }
      const status = systemPreferences.getMediaAccessStatus("microphone");
      return { granted: status === "granted", status };
    });

    const buildSystemAudioAccess = (partial = {}) => ({
      granted: false,
      status: "unsupported",
      mode: "unsupported",
      supportsPersistentGrant: false,
      supportsPersistentPortalGrant: false,
      supportsNativeCapture: false,
      supportsOnboardingGrant: false,
      requiresRuntimeSharePrompt: false,
      strategy: "unsupported",
      restoreTokenAvailable: false,
      portalVersion: null,
      ...partial,
    });

    const getLinuxSystemAudioAccess = async () => {
      const capability = await this.linuxPortalAudioManager?.getCapability().catch((error) => ({
        available: false,
        supportsPersistentGrant: false,
        supportsPersistentPortalGrant: false,
        supportsSystemAudio: false,
        supportsNativeCapture: false,
        portalVersion: null,
        error: error.message,
      }));
      const available = !!capability?.available;
      const supportsSystemAudio = !!capability?.supportsSystemAudio;
      const supportsNativeCapture = !!capability?.supportsNativeCapture;
      const granted = available && supportsSystemAudio && supportsNativeCapture;
      const helperError =
        typeof capability?.error === "string" &&
        !capability.error.includes("helper binary not found")
          ? capability.error
          : undefined;

      return buildSystemAudioAccess({
        granted,
        status: granted ? "granted" : "unknown",
        mode: granted ? "loopback" : "unsupported",
        supportsNativeCapture,
        strategy: granted ? "pipewire-loopback" : "unsupported",
        portalVersion: capability?.portalVersion ?? null,
        error: helperError,
      });
    };

    // System audio is always capturable on Windows: via the native WASAPI
    // endpoint-loopback helper when available (hears every output device),
    // otherwise via Chromium's default-device loopback in the renderer.
    const getWindowsSystemAudioAccess = async ({ refreshCapability = false } = {}) => {
      const capability = await this.windowsLoopbackAudioManager
        ?.getCapability({ force: refreshCapability })
        .catch(() => ({
          available: false,
        }));
      const helperAvailable = !!capability?.available;

      return buildSystemAudioAccess({
        granted: true,
        status: "granted",
        mode: "loopback",
        supportsNativeCapture: helperAvailable,
        strategy: helperAvailable ? "wasapi-loopback" : "loopback",
      });
    };

    const getSystemAudioAccess = async () => {
      if (process.platform === "win32") {
        return getWindowsSystemAudioAccess();
      }

      if (process.platform === "linux") {
        return getLinuxSystemAudioAccess();
      }

      if (!this.audioTapManager?.isSupported()) {
        return buildSystemAudioAccess();
      }

      const result = this.audioTapManager.checkAccess();
      return buildSystemAudioAccess({
        granted: result.granted,
        status: result.status,
        mode: "native",
        strategy: "native",
      });
    };

    ipcMain.handle("check-system-audio-access", () => getSystemAudioAccess());

    ipcMain.handle("permission-guide-verify-system-audio", async () => {
      if (!this.audioTapManager?.isSupported()) return buildSystemAudioAccess();
      const result = await this.audioTapManager.requestAccess();
      return buildSystemAudioAccess({ ...result, mode: "native", strategy: "native" });
    });

    ipcMain.handle("request-system-audio-access", async () => {
      if (process.platform === "win32") {
        return getWindowsSystemAudioAccess();
      }

      if (process.platform === "linux") {
        return getLinuxSystemAudioAccess();
      }

      if (!this.audioTapManager?.isSupported()) {
        return buildSystemAudioAccess();
      }

      try {
        const result = await this.audioTapManager.requestAccess();
        if (result.granted) {
          return buildSystemAudioAccess({
            granted: true,
            status: "granted",
            mode: "native",
            strategy: "native",
          });
        }
      } catch {
        // Falls through to opening System Settings
      }

      await openSystemSettings("systemAudio");
      const status = this.audioTapManager.getPermissionStatus();
      return buildSystemAudioAccess({
        granted: false,
        status,
        mode: "native",
        strategy: "native",
      });
    });

    ipcMain.handle("auth-clear-session", async (event, expectedGeneration) => {
      if (generationChanged(expectedGeneration)) return AUTH_CONTEXT_CHANGED;
      try {
        await Promise.race([
          this.metaActivation?.close(),
          new Promise((resolve) => setTimeout(resolve, 1500)),
        ]).catch(() => {});
        if (generationChanged(expectedGeneration)) return AUTH_CONTEXT_CHANGED;
        let cookieError;
        try {
          const win = BrowserWindow.fromWebContents(event.sender);
          if (win) {
            await win.webContents.session.clearStorageData({ storages: ["cookies"] });
          }
        } catch (error) {
          cookieError = error;
        }
        // Retire cookie-authorized work even if cookie removal failed, but
        // never clear a replacement sign-in that arrived while waiting.
        if (generationChanged(expectedGeneration)) return AUTH_CONTEXT_CHANGED;
        const tokenState = tokenStore.clear();
        oauthDeepLinkGuard.clearPendingSignIn();
        if (cookieError) {
          if (expectedGeneration === undefined) throw cookieError;
          return { success: false, error: cookieError.message, tokenState };
        }
        return {
          success: tokenState.success,
          tokenState,
          ...(tokenState.success ? {} : { error: "Could not clear persisted bearer token" }),
        };
      } catch (error) {
        debugLogger.error("Failed to clear auth session:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("auth-get-token", () => tokenStore.get());
    ipcMain.handle("auth-get-token-state", () => tokenStore.getState());
    ipcMain.handle("auth-set-token", (_event, token, expectedGeneration) => {
      if (typeof token !== "string" || !token) {
        // Surface silent rotation-to-empty so we can spot regressions where the
        // renderer thinks it's persisting a token but the value never lands.
        debugLogger.debug("auth-set-token ignored: empty or non-string token", {
          type: typeof token,
        });
        return {
          success: false,
          code: "AUTH_CONTEXT_UNVALIDATED",
          ...tokenStore.getState(),
        };
      }
      const result = tokenStore.setIfGeneration(token, expectedGeneration);
      if (result.success) {
        oauthDeepLinkGuard.clearPendingSignIn();
      }
      return result;
    });

    ipcMain.handle("auth-begin-oauth-signin", () => {
      const policy = this.effectivePolicyManager?.getCurrent?.();
      if (policy?.localOnly || policy?.code === "DEVICE_POLICY_INVALID") {
        throw new Error("Sign-in is disabled by device policy");
      }
      return oauthDeepLinkGuard.beginSignIn();
    });

    // In production, VITE_* env vars aren't available in the main process because
    // Vite only inlines them into the renderer bundle at build time. Load the
    // runtime-env.json that the Vite build writes to src/dist/ as a fallback.
    const runtimeEnv = (() => {
      const fs = require("fs");
      const envPath = path.join(__dirname, "..", "dist", "runtime-env.json");
      try {
        if (fs.existsSync(envPath)) return JSON.parse(fs.readFileSync(envPath, "utf8"));
      } catch {}
      return {};
    })();

    const getApiUrl = () =>
      process.env.OPENWHISPR_API_URL ||
      process.env.VITE_OPENWHISPR_API_URL ||
      runtimeEnv.VITE_OPENWHISPR_API_URL ||
      "";

    // Every main-process auth request (owner check, cookies, the control plane a
    // managed device still reaches) goes to the server the renderer signed in with.
    const getRendererAuthUrl = () =>
      getRendererAuthUrlFor({ appRoot: path.join(__dirname, "..", "..") });

    const getSessionCookiesFromWindow = async (win) => {
      const scopedUrls = [getRendererAuthUrl(), getApiUrl()].filter(Boolean);
      const cookiesByName = new Map();

      for (const url of scopedUrls) {
        try {
          const scopedCookies = await win.webContents.session.cookies.get({ url });
          for (const cookie of scopedCookies) {
            if (!cookiesByName.has(cookie.name)) {
              cookiesByName.set(cookie.name, cookie.value);
            }
          }
        } catch (error) {
          debugLogger.warn("Failed to read scoped auth cookies", {
            url,
            error: error.message,
          });
        }
      }

      // Fallback for older sessions where cookies are not URL-scoped as expected.
      if (cookiesByName.size === 0) {
        const allCookies = await win.webContents.session.cookies.get({});
        for (const cookie of allCookies) {
          if (!cookiesByName.has(cookie.name)) {
            cookiesByName.set(cookie.name, cookie.value);
          }
        }
      }

      const cookieHeader = [...cookiesByName.entries()]
        .map(([name, value]) => `${name}=${value}`)
        .join("; ");

      debugLogger.debug(
        "Resolved auth cookies for cloud request",
        {
          cookieCount: cookiesByName.size,
          scopedUrls,
        },
        "auth"
      );

      return cookieHeader;
    };

    const getSessionCookies = async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      if (!win) return "";
      return getSessionCookiesFromWindow(win);
    };

    // Bearer auth is preferred. Cookie fallback covers the brief window before
    // main.js's startup migration bridge runs (or if it failed for this user).
    const getAuthHeaderFromWindow = async (win) => {
      const token = tokenStore.get();
      if (token) return { Authorization: `Bearer ${token}` };
      const cookieHeader = win ? await getSessionCookiesFromWindow(win) : "";
      return cookieHeader ? { Cookie: cookieHeader } : {};
    };

    const getAuthHeader = async (event) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      return getAuthHeaderFromWindow(win);
    };

    // Honors system proxy via Electron's net stack. useSessionCookies:false so
    // Electron doesn't auto-attach jar cookies on top of our explicit headers.
    const controlOrigins = () =>
      [getApiUrl(), getRendererAuthUrl()].filter(Boolean).map((url) => new URL(url).origin);
    const networkAllowed = (url) => {
      const authUrl = getRendererAuthUrl();
      return devicePolicyNetworkAllowed(
        this.effectivePolicyManager.getCurrent(),
        url,
        controlOrigins(),
        authUrl ? getAuthBasePath(authUrl) : null
      );
    };
    this.isProductNetworkAllowed = networkAllowed;
    const proxyFetch = async (url, init = {}) => {
      const operation = this._productRequestContext.getStore();
      const assertAllowed = () => {
        if (
          !networkAllowed(url) ||
          (operation &&
            !runningOperationAllowed(
              this.effectivePolicyManager.getCurrent(),
              operation.accountId,
              app.getVersion(),
              operation.channel,
              operation.args
            ))
        )
          throw Object.assign(new Error("Blocked by device policy"), {
            code: "DEVICE_POLICY_BLOCKED",
          });
      };
      assertAllowed();
      const signals = [
        init.signal,
        operation?.signal,
        this._remoteProductRetirement?.signal,
      ].filter(Boolean);
      const response = await net.fetch(url, {
        ...init,
        useSessionCookies: false,
        signal: signals.length ? AbortSignal.any(signals) : undefined,
      });
      if (!operation?.preserveReceipt || !response.ok) assertAllowed();
      return response;
    };
    // The active workspace scopes every limit check to that workspace's plan.
    const withPolicyHeaders = (headers) =>
      withPolicyRequestHeaders(headers, app.getVersion(), this.databaseManager.activeWorkspaceId);

    const MAX_PREUPLOADED_SCREEN_CONTEXTS = 4;
    const PREUPLOAD_TTL_MS = 150_000;
    const PREUPLOAD_AWAIT_BUDGET_MS = 80;
    const screenContextDigestKey = (accountId, screenContext) => {
      if (!accountId || !screenContext?.data || !screenContext?.mediaType) return null;
      const hash = crypto.createHash("sha256").update(screenContext.data).digest("hex");
      return `${accountId}:${screenContext.mediaType}:${hash}`;
    };
    beginScreenContextPreupload = (event, screenContext, snapshot) => {
      const route = screenRoute.signal;
      const accountId = snapshot?.accountId;
      if (!accountId || snapshot?.localOnly || isScreenContextBlocked(snapshot)) return;
      const key = screenContextDigestKey(accountId, screenContext);
      if (!key) return;
      const existing = preuploadedScreenContexts.get(key);
      if (existing && existing.expiresAtMs > Date.now()) return;

      const controller = new AbortController();
      const operation = {
        channel: "cloud-agent-stream-start",
        args: [],
        remote: true,
        accountId,
        signal: controller.signal,
      };
      if (!mayStart(operation)) return;
      this._productRequests.set(controller, operation);

      const pending = this._productRequestContext
        .run(operation, async () => {
          const apiUrl = getApiUrl();
          if (!apiUrl) return null;
          const authHeader = await getAuthHeader(event);
          if (!Object.keys(authHeader).length || route.aborted || !canStreamScreen()) return null;
          const response = await proxyFetch(`${apiUrl}/api/agent/screen-context`, {
            method: "POST",
            headers: withPolicyHeaders({
              "Content-Type": "application/json",
              ...authHeader,
            }),
            body: JSON.stringify({
              screenContext: {
                mediaType: screenContext.mediaType,
                data: screenContext.data,
              },
            }),
            signal: AbortSignal.any([controller.signal, route, AbortSignal.timeout(8_000)]),
          });
          if (!response.ok) return null;
          const payload = await response.json().catch(() => null);
          return typeof payload?.screenContextId === "string" ? payload.screenContextId : null;
        })
        .catch(() => null)
        .finally(() => {
          this._productRequests.delete(controller);
        });

      const entry = {
        screenContextId: null,
        expiresAtMs: Date.now() + PREUPLOAD_TTL_MS,
        pending,
      };
      if (
        preuploadedScreenContexts.size >= MAX_PREUPLOADED_SCREEN_CONTEXTS &&
        !preuploadedScreenContexts.has(key)
      ) {
        const oldest = preuploadedScreenContexts.keys().next().value;
        if (oldest !== undefined) preuploadedScreenContexts.delete(oldest);
      }
      preuploadedScreenContexts.set(key, entry);
      void pending.then((id) => {
        if (!id) {
          if (preuploadedScreenContexts.get(key) === entry) preuploadedScreenContexts.delete(key);
          return;
        }
        entry.screenContextId = id;
        entry.expiresAtMs = Date.now() + PREUPLOAD_TTL_MS;
      });
    };
    const resolvePreuploadedScreenContextId = async (accountId, screenContext) => {
      if (isScreenContextBlocked(this.effectivePolicyManager.getCurrent())) return null;
      const key = screenContextDigestKey(accountId, screenContext);
      if (!key) return null;
      const entry = preuploadedScreenContexts.get(key);
      if (!entry) return null;
      if (entry.expiresAtMs <= Date.now()) {
        preuploadedScreenContexts.delete(key);
        return null;
      }
      if (entry.screenContextId) return entry.screenContextId;
      let timer;
      try {
        return await Promise.race([
          entry.pending,
          new Promise((resolve) => {
            timer = setTimeout(() => resolve(null), PREUPLOAD_AWAIT_BUDGET_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const evictPreuploadedScreenContext = (accountId, screenContext) => {
      const key = screenContextDigestKey(accountId, screenContext);
      if (key) preuploadedScreenContexts.delete(key);
    };
    const getActiveWorkspaceId = () => this.databaseManager.activeWorkspaceId;
    const handleCloudApiRequest = createCloudApiRequestHandler({
      getApiUrl,
      getAppVersion: () => app.getVersion(),
      getWorkspaceId: getActiveWorkspaceId,
      proxyFetch,
      tokenStore,
      logger: debugLogger,
    });
    const backgroundCloudApiRequest = createCloudApiRequestHandler({
      getApiUrl,
      getAppVersion: () => app.getVersion(),
      getWorkspaceId: getActiveWorkspaceId,
      tokenStore,
      proxyFetch,
      timeoutMs: 10_000,
    });
    // Collectors have no renderer IPC operation to own their policy checks or
    // cancellation, but their uploads follow the same backup rules as sync.
    const requestBackgroundCloudApi = createProductHandler(
      "cloud-api-request",
      (_event, opts) => backgroundCloudApiRequest(opts),
      true
    );
    const handleBackgroundCloudApiRequest = async (opts) => {
      const origin = this.effectivePolicyManager.getCurrent();
      const result = await requestBackgroundCloudApi(undefined, opts);
      if (result?.code !== "DEVICE_POLICY_BLOCKED") return result;
      const current = this.effectivePolicyManager.getCurrent();
      // A settled backup denial has the API's discard semantics. Loading or a
      // replacement identity only delays the original account's pending facts.
      if (
        current.success &&
        current.policy?.dataRetention.cloudBackupAllowed === false &&
        current.accountId === origin.accountId &&
        current.authGeneration === opts.expectedAuthGeneration &&
        origin.authGeneration === opts.expectedAuthGeneration
      ) {
        return { ...result, status: 403, code: "POLICY_CLOUD_BACKUP_BLOCKED" };
      }
      return result;
    };
    try {
      const ActivationDatabase = require("better-sqlite3");
      const activationDb = new ActivationDatabase(
        path.join(app.getPath("userData"), "meta-activation.db")
      );
      activationDb.pragma("foreign_keys = ON");
      this.metaActivation = new MetaActivation({
        db: activationDb,
        getScope: () =>
          accountScopeBinding.resolveActiveAccountScope({
            ...tokenStore.getState(),
            binding: accountScopeBinding.read(),
          }),
        request: handleBackgroundCloudApiRequest,
        logger: debugLogger,
      });
      this.metaActivation.start();
      // A machine that slept through the hourly re-sync takes server time
      // again on wake, before its next batch.
      powerMonitor.on("resume", () => void this.metaActivation?.resync());
    } catch {
      // Marketing bookkeeping must never prevent ordinary dictation/startup.
      debugLogger.warn("Activation storage unavailable");
    }
    // Dashboard funnel milestones (app sign-in, onboarding completion). Like
    // activation, it must never stand in the way of dictation or startup.
    try {
      this.productEvents = new ProductEvents({
        store: createProductEventsStore(productEventsFile()),
        getScope: () =>
          accountScopeBinding.resolveActiveAccountScope({
            ...tokenStore.getState(),
            binding: accountScopeBinding.read(),
          }),
        request: handleBackgroundCloudApiRequest,
        getAppVersion: () => app.getVersion(),
        logger: debugLogger,
      });
      void this.productEvents.flush();
    } catch {
      debugLogger.warn("Product events storage unavailable");
    }
    ipcMain.handle("product-events-record-app-session", (_event, context) =>
      this.productEvents?.recordAppSession(context)
    );
    ipcMain.handle("product-events-record-onboarding-completed", (_event, completion) =>
      this.productEvents?.recordOnboardingCompleted(completion)
    );
    ipcMain.handle("product-events-record-dictation", (_event, dictation) => {
      const startedAt = Date.parse(dictation?.startedAt);
      // History's recovery fallback uses the current account. A funnel fact
      // needs a proven live origin instead, including an explicitly guest one.
      if (
        !Number.isFinite(startedAt) ||
        startedAt < this.databaseManager._accountTrackedSince ||
        startedAt > Date.now()
      ) {
        return;
      }
      const accountId = this.databaseManager._accountSpokenUnder(dictation.startedAt);
      if (!accountId) return;
      return this.productEvents?.recordDictationCompleted(
        {
          ...dictation,
          // While onboarding holds the app only its try-it dictation can run.
          practice: this.windowManager?.isOnboardingActive() !== false,
        },
        { accountId, authGeneration: null }
      );
    });
    ipcMain.handle("activation-close", async () => {
      await Promise.race([
        this.metaActivation?.close(),
        new Promise((resolve) => setTimeout(resolve, 1500)),
      ]).catch(() => {});
    });
    ipcMain.handle("activation-begin", () => this.metaActivation?.begin() ?? null);
    ipcMain.handle("activation-stop", (_event, id) => {
      if (typeof id === "string") this.metaActivation?.stopCapture(id);
    });
    ipcMain.handle("activation-finish", (_event, id, words) =>
      this.metaActivation?.finish(id, words)
    );
    ipcMain.handle("activation-cancel", (_event, id) => this.metaActivation?.cancel(id));
    const workspacePolicyManager = createWorkspacePolicyManager({
      cachePath: path.join(app.getPath("userData"), "workspace-policy.json"),
      getApiUrl,
      getAppVersion: () => app.getVersion(),
      proxyFetch,
      tokenStore,
      // Only the binding main validated may hand a verdict to a rotated credential.
      getValidatedAccountId: () =>
        accountScopeBinding.resolveActiveAccountScope({
          ...tokenStore.getState(),
          binding: accountScopeBinding.read(),
        })?.accountId ?? null,
      broadcast: (snapshot) => this.effectivePolicyManager?.updateWorkspace(snapshot),
      onWorkspaceRemoval: (removal) => this._wipeForWorkspaceRemoval(removal),
      logger: debugLogger,
    });
    let cookieGeneration = null;
    // The credential generation whose session was last read. Until it is, no
    // bearer doesn't prove a guest: a cookie session may await its migration.
    let credentialsGeneration = null;
    const getScope = () => {
      const state = tokenStore.getState();
      const active = accountScopeBinding.resolveActiveAccountScope({
        ...state,
        binding: accountScopeBinding.read(),
      });
      return {
        // A binding the credential doesn't match names no account (see
        // accountScopeBinding), so a guest or cookie session has none.
        accountId:
          active?.accountId ??
          (typeof this.databaseManager.activeAccountId === "string"
            ? this.databaseManager.activeAccountId
            : null),
        authGeneration: state.generation,
        authenticated:
          Boolean(state.token) ||
          typeof this.databaseManager.activeAccountId === "string" ||
          cookieGeneration === state.generation,
      };
    };
    this.effectivePolicyManager = createEffectivePolicyManager({
      devicePolicy: this.managedDevicePolicy,
      workspacePolicyManager: {
        heldPolicy: (request) => workspacePolicyManager.heldPolicy(request),
        // A session cookie the API rejects has expired: with no bearer and no
        // account this is a guest, not an identity waiting on its policy.
        getPolicy: async (request) => {
          const policy = await workspacePolicyManager.getPolicy(request);
          if (
            !request.authHeaders?.Authorization &&
            typeof this.databaseManager.activeAccountId !== "string" &&
            policy.code !== "POLICY_UNRESOLVABLE" &&
            policy.httpStatus === 401
          )
            cookieGeneration = null;
          return policy;
        },
      },
      getScope,
      broadcast: (snapshot, updatePolicy) => {
        // Known restrictions still apply while the workspace decision is pending.
        if (snapshot.status !== "loading" || !snapshot.deviceReady || snapshot.policy)
          this._audioFeaturePolicy?.update(snapshot);
        if (snapshot.success || snapshot.policy) this._meetingAdmission?.recheck();
        this.desktopAgent?.refreshScreenConsent?.();
        if (snapshot.workspaceRequired || snapshot.authGeneration === credentialsGeneration)
          this._localModelPolicy?.update(snapshot);
        // The updater would take a verdict still loading for a failed lookup.
        if (updatePolicy.status !== "loading") this.updateManager?.updatePolicy?.(updatePolicy);
        if (
          !snapshot.deviceReady ||
          snapshot.localOnly ||
          (snapshot.status === "error" && snapshot.managed)
        )
          this._stopRemoteProductWork();
        else if (snapshot.success || snapshot.policy) {
          this._retireDisallowedProductWork(snapshot);
          if (snapshot.success) this._startRemoteProductWork();
        }
        if (snapshot.status === "error" || isScreenContextBlocked(snapshot)) {
          invalidateScreenContext();
          this._retireAnnotateForPolicy();
        } else if (snapshot.status !== "loading") {
          this._restoreAnnotateForPolicy();
        }
        broadcastToWindows("effective-policy-changed", snapshot);
      },
    });
    this.refreshEffectivePolicy = async (event, { refresh = false, held = false } = {}) => {
      const scope = getScope();
      if (this.managedDevicePolicy.getSnapshot().status === "loading")
        return this.effectivePolicyManager.getCurrent();
      let authHeaders;
      try {
        authHeaders = event?.sender
          ? await getAuthHeader(event)
          : await getAuthHeaderFromWindow(
              [this.windowManager.controlPanelWindow, this.windowManager.mainWindow].find(
                (win) => win && !win.isDestroyed()
              ) ??
                // With no window yet, a cookie session is in the default session.
                (session.defaultSession && { webContents: { session: session.defaultSession } })
            );
      } catch (error) {
        debugLogger.warn("Policy credentials could not be read", { error: error.message });
        if (scope.authGeneration !== tokenStore.getState().generation)
          return this.effectivePolicyManager.getCurrent();
        cookieGeneration = scope.authGeneration;
        credentialsGeneration = scope.authGeneration;
        // Not the server's verdict: only an account last seen managed fails closed.
        this.effectivePolicyManager.updateWorkspace({
          success: false,
          code: "POLICY_CREDENTIALS_UNREADABLE",
          accountId: scope.accountId,
          authGeneration: scope.authGeneration,
          managed: workspacePolicyManager.accountWasManaged(scope.accountId),
        });
        return this.effectivePolicyManager.getCurrent();
      }
      if (scope.authGeneration !== tokenStore.getState().generation)
        return this.effectivePolicyManager.getCurrent();
      // Other cookies in the jar say nothing about who this is, so none is sent.
      const sessionCookie = SESSION_COOKIE_PATTERN.test(authHeaders.Cookie ?? "");
      cookieGeneration = sessionCookie ? scope.authGeneration : null;
      credentialsGeneration = scope.authGeneration;
      const currentScope = getScope();
      return this.effectivePolicyManager.getPolicy({
        accountId: currentScope.accountId,
        expectedAuthGeneration: scope.authGeneration,
        authHeaders: authHeaders.Authorization || sessionCookie ? authHeaders : {},
        refresh,
        held,
      });
    };
    this.getUpdatePolicy = async (options) => {
      await this.refreshEffectivePolicy(undefined, options);
      return this.effectivePolicyManager.getUpdatePolicy();
    };
    const { createAudioFeaturePolicy } = require("./audioFeaturePolicy");
    // CLI and tray-only sessions also refresh while a native server stays loaded.
    this._localModelPolicyRefreshTimer = this._localModelPolicy?.startPeriodicRefresh(
      5 * 60 * 1000
    );
    this._audioFeaturePolicy = createAudioFeaturePolicy({
      getPolicy: (event, options) => this.refreshEffectivePolicy(event, options),
      onBlocked: (purpose, code) => {
        if (purpose === "meeting") {
          this._meetingAdmission?.denyPendingFeature?.(code);
          this._stopMeetingForPolicy?.(code);
        }
      },
      onChange: () => this._syncMeetingDetectorPolicy?.(),
      logger: debugLogger,
    });
    const admissionDialogParent = (owner, signal) => {
      const parent = BrowserWindow.fromWebContents(owner);
      if (!parent || parent.isDestroyed() || signal.aborted) return null;
      // A meeting hotkey may leave the panel behind the call.
      if (parent === this.windowManager.controlPanelWindow) this.windowManager.showControlPanel();
      return parent;
    };
    this._meetingParticipantNotifier = createMeetingParticipantNotifier();
    this._pendingParticipantNoticePrompts = new Map();
    const resolvePendingParticipantNotice = (sessionId, action, sender) => {
      if (!sender) return;
      const pending = this._pendingParticipantNoticePrompts.get(sessionId);
      if (!pending || pending.owner !== sender) return;
      this._pendingParticipantNoticePrompts.delete(sessionId);
      pending.finish(action);
    };
    const promptInAppParticipantNotice = (owner, signal, payload) =>
      new Promise((resolve) => {
        if (signal.aborted || owner.isDestroyed?.()) {
          resolve("cancel");
          return;
        }
        const { sessionId } = payload;
        const previous = this._pendingParticipantNoticePrompts.get(sessionId);
        if (previous) {
          this._pendingParticipantNoticePrompts.delete(sessionId);
          previous.dismiss();
          previous.finish("cancel");
        }
        let settled = false;
        const dismissInRenderer = () => {
          if (!owner.isDestroyed?.()) {
            try {
              owner.send("meeting-participant-notice-dismiss", { sessionId });
            } catch {
              // Renderer unavailable
            }
          }
        };
        const finish = (action) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          owner.removeListener?.("destroyed", onLost);
          owner.removeListener?.("render-process-gone", onLost);
          owner.removeListener?.("did-start-navigation", onNavigated);
          if (this._pendingParticipantNoticePrompts.get(sessionId)?.finish === finish) {
            this._pendingParticipantNoticePrompts.delete(sessionId);
          }
          resolve(action);
        };
        const onAbort = () => {
          dismissInRenderer();
          finish("cancel");
        };
        const onLost = () => finish("cancel");
        const onNavigated = (details) => {
          if (details?.isMainFrame && !details.isSameDocument) onLost();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        owner.once?.("destroyed", onLost);
        owner.once?.("render-process-gone", onLost);
        owner.on?.("did-start-navigation", onNavigated);
        this._pendingParticipantNoticePrompts.set(sessionId, {
          owner,
          finish,
          dismiss: dismissInRenderer,
        });
        try {
          owner.send("meeting-participant-notice-prompt", payload);
        } catch {
          finish("cancel");
        }
      });
    ipcMain.on("answer-meeting-participant-notice", (event, payload) => {
      const sessionId = typeof payload?.sessionId === "string" ? payload.sessionId : "";
      const action = payload?.action;
      if (!sessionId || (action !== "confirm" && action !== "retry" && action !== "cancel")) {
        return;
      }
      resolvePendingParticipantNotice(sessionId, action, event.sender);
    });
    this._meetingAdmission = createMeetingRecordingAdmission({
      getPolicy: () => this._audioFeaturePolicy.activeMeetingPolicy(),
      resolveFeature: () =>
        this.managedMeetingPolicy.isMeetingRecordingDisabled()
          ? { success: false, code: "POLICY_MEETING_RECORDING_DISABLED" }
          : this._audioFeaturePolicy.resolve("meeting"),
      getNote: (id) => this.databaseManager.getNote(id),
      getEvent: (id) => this.databaseManager.getCalendarEventById(id),
      generation: () => tokenStore.getState().generation,
      confirmInternal: async (owner, signal) => {
        const parent = admissionDialogParent(owner, signal);
        if (!parent) return false;
        const { response } = await require("electron").dialog.showMessageBox(parent, {
          type: "question",
          message: i18nMain.t("notes.meeting.internalAttendeesQuestion"),
          buttons: [
            i18nMain.t(
              requiresParticipantNotification(this._audioFeaturePolicy.activeMeetingPolicy())
                ? "notes.meeting.internalAttendeesContinue"
                : "notes.meeting.internalAttendeesConfirm"
            ),
            i18nMain.t("common.cancel"),
          ],
          defaultId: 1,
          cancelId: 1,
          noLink: true,
          signal,
        });
        return response === 0;
      },
      confirmNotification: async (owner, signal, context = {}) => {
        const notice = i18nMain.t("notes.meeting.participantNotice");
        const sessionId = context.sessionId || "";
        const sendDismiss = () => {
          if (sessionId && !owner.isDestroyed?.()) {
            try {
              owner.send("meeting-participant-notice-dismiss", { sessionId });
            } catch {
              // Renderer unavailable
            }
          }
        };
        const sendStatus = (status) => {
          if (sessionId && !owner.isDestroyed?.()) {
            try {
              owner.send("meeting-participant-notice-status", { sessionId, ...status });
            } catch {
              // Best-effort status update
            }
          }
        };
        while (!signal.aborted && !owner.isDestroyed?.()) {
          if (context.checkBeforePost) {
            const check = await context.checkBeforePost();
            if (!check?.ok) {
              sendDismiss();
              return check?.notRequired ? "not-required" : false;
            }
          } else if (context.canContinue && !context.canContinue()) {
            sendDismiss();
            return false;
          }
          const event = context.getEvent ? context.getEvent() : (context.event ?? null);
          let auto;
          try {
            auto = await this._meetingParticipantNotifier.attemptAutomaticNotice({
              event,
              noticeText: notice,
              signal,
              onStatus: sendStatus,
              beforePost: context.checkBeforePost,
            });
          } catch (error) {
            debugLogger.warn(
              "Automatic participant notice threw unexpectedly; falling back to manual confirmation",
              { error: error?.message || String(error) },
              "meeting"
            );
            auto = { status: "fallback", reason: "chat_unavailable", client: null };
          }
          if (auto.status === "not_required") {
            sendDismiss();
            return "not-required";
          }
          if (signal.aborted || auto.status === "cancelled") {
            sendDismiss();
            return false;
          }
          if (auto.status === "posted") {
            sendDismiss();
            if (!owner.isDestroyed?.()) {
              try {
                owner.send("meeting-participant-notice-posted", {
                  sessionId,
                  client: auto.client ?? null,
                });
              } catch {
                // Toast notification is best-effort
              }
            }
            return PARTICIPANT_NOTICE_METHODS.AUTOMATIC;
          }

          const parent = admissionDialogParent(owner, signal);
          if (!parent) {
            sendDismiss();
            return false;
          }

          if (parent === this.windowManager.controlPanelWindow && sessionId) {
            const action = await promptInAppParticipantNotice(owner, signal, {
              sessionId,
              reason: auto.reason,
              client: auto.client ?? null,
              notice,
            });
            if (signal.aborted) return false;
            if (action === "confirm") return PARTICIPANT_NOTICE_METHODS.MANUAL;
            if (action === "retry" && isRetryableParticipantNoticeReason(auto.reason)) continue;
            sendDismiss();
            return false;
          }

          // Defensive fallback for any non-control-panel window: never loop on copy.
          const { response } = await require("electron").dialog.showMessageBox(parent, {
            type: "question",
            message: i18nMain.t("notes.meeting.participantNoticeRequired"),
            detail: `${i18nMain.t("notes.meeting.participantNoticeInstructions")}\n\n${notice}`,
            buttons: [
              i18nMain.t("notes.meeting.confirmParticipantNotice"),
              i18nMain.t("common.cancel"),
            ],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
            signal,
          });
          return !signal.aborted && response === 0 ? PARTICIPANT_NOTICE_METHODS.MANUAL : false;
        }
        sendDismiss();
        return false;
      },
      onRevoked: ({ owner, sessionId, noteId }, code, active) => {
        if (active) this._stopMeetingForPolicy(code, sessionId);
        else if (code !== "AUDIO_OPERATION_CANCELLED")
          auditMeetingRefusal({ code }, undefined, noteId);
        if (!owner?.isDestroyed?.()) {
          try {
            owner?.send?.("meeting-recording-admission-revoked", { sessionId, code });
          } catch (error) {
            debugLogger.warn("Meeting admission owner unavailable", { error: error.message });
          }
        }
      },
    });
    this.databaseManager.onCalendarEventsUpdated = (noteId) =>
      this._meetingAdmission.recheck(noteId);
    ipcMain.handle("check-meeting-recording-start", (event, options) =>
      this._meetingAdmission.prepare(event.sender, options)
    );
    ipcMain.on("release-meeting-recording-start", (event, sessionId) =>
      this._meetingAdmission.release(event.sender, sessionId)
    );

    this.windowManager.getMeetingAttendeePolicy = () =>
      this._audioFeaturePolicy.activeMeetingPolicy();
    this.windowManager.getMeetingRecordingRefusal = () =>
      this._audioFeaturePolicy.failure("meeting");
    this.windowManager.resolveMeetingRecordingRefusal = () =>
      this._audioFeaturePolicy.resolve("meeting");

    // Signed in, load the policy now (from cache when offline): an app started
    // to the tray has no control panel to fetch it, and the tray item, the
    // meeting hotkey, and calendar reminders all read this snapshot.
    this._audioFeaturePolicy.update(this.effectivePolicyManager.getCurrent());

    registerProductHelpIpc({
      ipcMain,
      fetch: proxyFetch,
      canLookup: createConnectorPolicyResolver({
        getAuthHeader: createConnectorAuthLookup({
          hasBearerToken: () => Boolean(tokenStore.get()),
          windowFor: (event) => BrowserWindow.fromWebContents(event.sender),
          authHeaderFor: getAuthHeaderFromWindow,
        }),
        getPolicy: (options) =>
          this.effectivePolicyManager.getPolicy({ ...options, accountId: getScope().accountId }),
        peekPolicy: (options) =>
          this.effectivePolicyManager.peekPolicy({ ...options, accountId: getScope().accountId }),
        getAuthGeneration: () => tokenStore.getState().generation,
        classifySnapshot: (snapshot) => remoteHelpPolicyState(snapshot, app.getVersion()),
        fallbackOnUnavailable: true,
      }),
      getBasics: async () => ({
        // checkAccess reads the cached permission verdict; it never requests access.
        systemAudioPermission:
          process.platform === "darwin"
            ? this.audioTapManager?.checkAccess()?.status || "unknown"
            : "unknown",
        platform: process.platform,
        version: app.getVersion(),
        microphonePermission:
          process.platform === "linux"
            ? "unknown"
            : systemPreferences.getMediaAccessStatus("microphone"),
        accessibilityPermission:
          process.platform === "darwin"
            ? (await this.clipboardManager.checkAccessibilityPermissions(true))
              ? "granted"
              : "not-granted"
            : "not-applicable",
      }),
    });
    if (this.connectorManager) {
      registerConnectorIpc({
        ipcMain,
        manager: this.connectorManager,
        getPolicyState: createConnectorPolicyResolver({
          getAuthHeader: createConnectorAuthLookup({
            hasBearerToken: () => Boolean(tokenStore.get()),
            windowFor: (event) => BrowserWindow.fromWebContents(event.sender),
            authHeaderFor: getAuthHeaderFromWindow,
          }),
          getPolicy: (options) =>
            this.effectivePolicyManager.getPolicy({ ...options, accountId: getScope().accountId }),
          peekPolicy: (options) =>
            this.effectivePolicyManager.peekPolicy({ ...options, accountId: getScope().accountId }),
          getAuthGeneration: () => tokenStore.getState().generation,
        }),
        // The account bound to the credential in use, the same binding
        // get-active-account-scope serves (not the separately synced
        // database scope, which lags a sign-in or account switch).
        getAccountScope: () =>
          accountScopeBinding.resolveActiveAccountScope({
            ...tokenStore.getState(),
            binding: accountScopeBinding.read(),
          }),
        getSlackWindowTitle: (event) =>
          this.windowManager?.agentWindow?.slackWindowTitle(event) ?? null,
        findContacts: (query) =>
          searchContacts(this.databaseManager.getContactLookupSources(), query),
        noteAttendees: createNoteAttendeesLookup({
          getContactLookupSources: () => this.databaseManager.getContactLookupSources(),
          getCalendarEventById: (id) => this.databaseManager.getCalendarEventById(id),
          getSpeakerMappings: (noteId) => this.databaseManager.getSpeakerMappings(noteId),
          getSpeakerProfiles: () => this.databaseManager.getSpeakerProfiles(),
          getGmailAddress: async () =>
            (await this.connectorManager.connectorStatus("gmail"))?.accountLabel ?? null,
        }),
      });
    }
    registerSkillsIpc({
      ipcMain,
      library: this.skillLibrary,
      shell,
      broadcast: broadcastToWindows,
    });
    registerAgentSkillsIpc({
      ipcMain,
      isAuthorizedSender: (event) => isFromWindow(event, this.windowManager?.controlPanelWindow),
    });
    const { createEnterpriseAudioCredentials } = require("./enterpriseAudioCredentials");
    const {
      createEnterpriseAudioTransport,
      requiresEnterpriseTransport,
    } = require("./enterpriseAudioTransport");
    const {
      createEnterpriseAudioRuntime,
      createEnterpriseAudioRequestResolver,
      createEnterpriseAudioConfigChangedError,
      enforcesEnterpriseTranscription,
      enterpriseAudioBindingChanged,
    } = require("./enterpriseAudioRuntime");
    let audioRetirement = new AbortController();
    this._retireEnterpriseAudio = (required = false, reason = undefined) => {
      audioRetirement.abort(createEnterpriseAudioConfigChangedError());
      audioRetirement = new AbortController();
      if (required || this._activeEnterpriseAudioMeeting) void this._stopMeetingForPolicy?.(reason);
    };
    // _enterpriseAudioOwner is the last binding enterprise audio ran under. A
    // token rotation drops the binding (its auth generation is stale) but keeps
    // the owner, so a snapshot for the same account, workspace and config
    // doesn't retire the running work.
    const sameEnterpriseAudioScope = (previous, next) =>
      previous?.accountId === next.accountId && previous?.workspaceId === next.workspaceId;
    // Personal uploads also have a workspace owner, even without an enterprise
    // audio binding. Reconfirming the same personal workspace keeps them alive.
    let dictationWorkspaceBinding;
    const observeDictationWorkspace = (scope) => {
      if (
        !dictationWorkspaceBinding ||
        !sameEnterpriseAudioScope(dictationWorkspaceBinding, scope)
      ) {
        dictationWorkspaceBinding?.controller.abort(createEnterpriseAudioConfigChangedError());
        dictationWorkspaceBinding = { ...scope, controller: new AbortController() };
      }
      return dictationWorkspaceBinding.controller.signal;
    };
    const enterpriseAudioStopReason = (previous, next) =>
      !previous
        ? undefined
        : previous.accountId !== next.accountId
          ? "accountChanged"
          : previous.workspaceId !== next.workspaceId
            ? "workspaceChanged"
            : undefined;
    // The binding a snapshot continues: the current one or, after a token
    // rotation, the owner when the snapshot keeps its account and workspace.
    const continuedEnterpriseAudioBinding = (snapshot) =>
      this._enterpriseAudioBinding ??
      (sameEnterpriseAudioScope(this._enterpriseAudioOwner, snapshot)
        ? this._enterpriseAudioOwner
        : null);
    const syncMeetingAudioGeneration = (snapshot) => {
      const currentMeeting = this.getMeetingTranscriptionOptions?.();
      if (
        currentMeeting?.provider !== "enterprise-realtime" ||
        !snapshot?.config ||
        !sameEnterpriseAudioScope(currentMeeting.managedContext, snapshot)
      )
        return;
      currentMeeting.managedContext = {
        ...currentMeeting.managedContext,
        generation: snapshot.config.generation,
      };
      if (currentMeeting.enterpriseConnection) {
        currentMeeting.enterpriseConnection = {
          ...currentMeeting.enterpriseConnection,
          generation: snapshot.config.generation,
        };
      }
    };
    const bindEnterpriseAudio = (binding) => {
      this._enterpriseAudioBinding = binding;
      if (binding?.config) this._enterpriseAudioOwner = binding;
    };
    this.enterpriseAudioCredentials = createEnterpriseAudioCredentials({
      directory: path.join(app.getPath("userData"), "enterprise-audio-keys"),
      onChanged: () => this._retireEnterpriseAudio(),
    });
    const enterpriseAudioTransport = createEnterpriseAudioTransport({
      resolveProxy: (url) => require("electron").session.defaultSession.resolveProxy(url),
    });
    const getEnterpriseAudioRequest = createEnterpriseAudioRequestResolver({
      getScopeRevision: () => this._enterpriseAudioScopeRevision ?? 0,
      getIdentity: () => {
        const state = tokenStore.getState();
        const scope = accountScopeBinding.resolveActiveAccountScope({
          ...state,
          binding: accountScopeBinding.read(),
        });
        return {
          accountId: scope?.accountId ?? null,
          authGeneration: state.generation,
          signedIn: Boolean(state.token || this.databaseManager.activeAccountId),
        };
      },
      getBinding: () => this._enterpriseAudioBinding,
      setBinding: bindEnterpriseAudio,
      getAuthHeaders: getAuthHeader,
      getWorkspaces: async (authHeaders) => {
        const response = await proxyFetch(`${getApiUrl()}/api/workspaces`, {
          headers: { ...authHeaders, "x-openwhispr-version": app.getVersion() },
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) throw new Error("Enterprise workspace lookup failed");
        const workspaces = (await response.json()).data;
        if (!Array.isArray(workspaces)) throw new Error("Enterprise workspace response is invalid");
        return workspaces;
      },
      getConfig: (request) => {
        this._enterpriseAudioScope = {
          accountId: request.accountId,
          workspaceId: request.workspaceId,
          authGeneration: request.expectedAuthGeneration,
        };
        observeDictationWorkspace(this._enterpriseAudioScope);
        return this.enterpriseIdentityManager.getConfig(request);
      },
    });
    const matchesEnterpriseAudioScope = (snapshot) => {
      const scope = this._enterpriseAudioScope;
      return (
        scope &&
        scope.accountId === snapshot.accountId &&
        scope.workspaceId === snapshot.workspaceId &&
        scope.authGeneration === snapshot.authGeneration
      );
    };
    // Give a confirmed personal scope the same freshness window as an enterprise config.
    let personalDictationScope;
    const rememberPersonalDictationScope = (scope) => {
      personalDictationScope = {
        ...scope,
        revision: this._enterpriseAudioScopeRevision,
        expiresAt: Date.now() + CONFIG_REFRESH_MS,
      };
    };
    this.enterpriseIdentityManager = createEnterpriseIdentityManager({
      cachePath: path.join(app.getPath("userData"), "managed-enterprise-config.json"),
      getApiUrl,
      getAppVersion: () => app.getVersion(),
      proxyFetch,
      tokenStore,
      enterpriseFetch: (url, init, network, bundles, identity) => {
        if (!requiresEnterpriseTransport(network)) return proxyFetch(url, init);
        const caPem = network.caBundleId
          ? bundles?.find((bundle) => bundle.id === network.caBundleId)?.pem
          : undefined;
        if (network.caBundleId && !caPem)
          throw Object.assign(new Error("Certificate bundle is unavailable"), {
            code: "MANAGED_CA_UNAVAILABLE",
          });
        return enterpriseAudioTransport.request(url, {
          ...init,
          network,
          caPem,
          readCredential: (slot) =>
            this.enterpriseAudioCredentials.read(identity.accountId, identity.workspaceId, slot),
        });
      },
      broadcast: (snapshot) => {
        if (!matchesEnterpriseAudioScope(snapshot)) return;
        if (snapshot.code === "ENTERPRISE_REQUIRED") rememberPersonalDictationScope(snapshot);
        else {
          if (
            personalDictationScope &&
            sameEnterpriseAudioScope(personalDictationScope, snapshot)
          ) {
            dictationWorkspaceBinding?.controller.abort(createEnterpriseAudioConfigChangedError());
            dictationWorkspaceBinding = undefined;
          }
          personalDictationScope = null;
        }
        const old = continuedEnterpriseAudioBinding(snapshot);
        const required = enforcesEnterpriseTranscription(snapshot);
        const audioChanged =
          old &&
          (!sameEnterpriseAudioScope(old, snapshot) ||
            enterpriseAudioBindingChanged(old, snapshot));
        if (audioChanged)
          this._retireEnterpriseAudio(required, enterpriseAudioStopReason(old, snapshot));
        else if (!old && required) this._retireEnterpriseAudio(true);
        if (snapshot.config) {
          bindEnterpriseAudio({ ...snapshot, generation: snapshot.config.generation });
          if (old && !audioChanged) syncMeetingAudioGeneration(snapshot);
        } else {
          // A known enforced workspace whose config was evicted keeps failing closed.
          this._enterpriseAudioBinding = required ? snapshot : null;
          this._retireEnterpriseAudio(required);
        }
        broadcastToWindows("managed-enterprise-config-changed", snapshot);
      },
      logger: debugLogger,
    });
    // Even callers that only use verbatim text cause this endpoint to run cleanup.
    const dictationWorkspace = () => {
      const databaseWorkspace = this.databaseManager.activeWorkspaceId;
      const enterpriseWorkspace = this._enterpriseAudioScope?.workspaceId;
      if (databaseWorkspace && enterpriseWorkspace && databaseWorkspace !== enterpriseWorkspace)
        throw createEnterpriseAudioConfigChangedError();
      return databaseWorkspace ?? enterpriseWorkspace ?? null;
    };
    const captureDictationWorkspace = () => {
      try {
        return observeDictationWorkspace({
          accountId: getScope().accountId,
          workspaceId: dictationWorkspace(),
        });
      } catch (error) {
        // A disagreement at dispatch stays a refusal even if the scopes later agree.
        return AbortSignal.abort(error);
      }
    };
    const getDictationCleanupSignal = async (event, workspaceSignal) => {
      workspaceSignal.throwIfAborted();
      const { accountId, authGeneration, authenticated } = getScope();
      const workspaceId = dictationWorkspace();
      if (workspaceSignal !== observeDictationWorkspace({ accountId, workspaceId }))
        throw createEnterpriseAudioConfigChangedError();
      const revision = this._enterpriseAudioScopeRevision;
      if (!authenticated && !workspaceId) return workspaceSignal;
      if (!accountId) throw createEnterpriseAudioConfigChangedError();
      if (
        personalDictationScope &&
        personalDictationScope.accountId === accountId &&
        personalDictationScope.authGeneration === authGeneration &&
        personalDictationScope.workspaceId === workspaceId &&
        personalDictationScope.revision === revision &&
        personalDictationScope.expiresAt > Date.now()
      )
        return workspaceSignal;

      let personal = true;
      if (workspaceId) {
        try {
          const cleanup = await this.enterpriseIdentityManager.resolveProvider({
            accountId,
            workspaceId,
            expectedAuthGeneration: authGeneration,
            authHeaders: await getAuthHeader(event),
            inferenceScope: "dictationCleanup",
            setupMode: "manual",
          });
          if (cleanup.managed)
            throw Object.assign(new Error(i18nMain.t("common.managedPolicyConflict")), {
              code: "PROVIDER_POLICY_CONFLICT",
              messageKey: "common.managedPolicyConflict",
            });
          personal = false;
        } catch (error) {
          if (error.code !== "ENTERPRISE_REQUIRED") throw error;
        }
      } else {
        // At sign-in and during a switch, a missing workspace can still be resolving.
        if (await getEnterpriseAudioRequest(event, undefined, "load"))
          throw createEnterpriseAudioConfigChangedError();
      }
      workspaceSignal.throwIfAborted();
      const current = getScope();
      if (
        revision !== this._enterpriseAudioScopeRevision ||
        workspaceId !== dictationWorkspace() ||
        current.accountId !== accountId ||
        current.authGeneration !== authGeneration ||
        current.authenticated !== authenticated
      )
        throw createEnterpriseAudioConfigChangedError();
      if (personal) {
        rememberPersonalDictationScope({ accountId, workspaceId, authGeneration });
        return workspaceSignal;
      }
      return AbortSignal.any([workspaceSignal, audioRetirement.signal]);
    };
    const transcribeAssemblyAiDictation = async (event, options) => {
      options.signal.throwIfAborted();
      const operation = this._productRequestContext.getStore();
      const cleanupSignal = await getDictationCleanupSignal(
        event,
        operation.dictationWorkspaceAtDispatch
      );
      operation.dictationCleanupSignal = cleanupSignal;
      const signal = AbortSignal.any([options.signal, cleanupSignal]);
      signal.throwIfAborted();
      try {
        return await transcribeAssemblyAiRecording(
          { ...options, signal, split: require("./ffmpegUtils").splitAudioFile },
          proxyFetch
        );
      } finally {
        // A transport can finish reading an already-buffered response after retirement.
        signal.throwIfAborted();
      }
    };
    this.getEnterpriseAudioRequest = getEnterpriseAudioRequest;
    this.enterpriseAudioTransport = enterpriseAudioTransport;
    this.enterpriseAudioRuntime = createEnterpriseAudioRuntime({
      resolveProvider: async (request) => {
        const resolved = await this.enterpriseIdentityManager.resolveProvider(request);
        if (!resolved.managed) return resolved;
        const snapshot = await this.effectivePolicyManager.getPolicy(request);
        if (!snapshot.success || (snapshot.managed && !snapshot.policy))
          throw Object.assign(new Error(i18nMain.t("common.policyUnresolved")), {
            code: "POLICY_UNRESOLVABLE",
          });
        const { isTranscriptionSelectionAllowed } = await import("../stores/policyRules.ts");
        if (
          !isTranscriptionSelectionAllowed(
            {
              status: snapshot.managed ? "managed" : "unmanaged",
              policy: snapshot.policy ?? null,
              appVersion: app.getVersion(),
            },
            { mode: "enterprise", provider: resolved.provider }
          )
        ) {
          if (resolved.mode !== "managed_required" && resolved.allowManualSetup)
            return { ...resolved, managed: false };
          throw Object.assign(new Error(i18nMain.t("common.managedPolicyConflict")), {
            code: "PROVIDER_POLICY_CONFLICT",
            messageKey: "common.managedPolicyConflict",
          });
        }
        return resolved;
      },
      transport: enterpriseAudioTransport,
      credentials: this.enterpriseAudioCredentials,
      systemFetch: proxyFetch,
      getRetirementSignal: () => audioRetirement.signal,
    });
    registerEnterpriseAudioSetup({
      ipcMain,
      getRequest: getEnterpriseAudioRequest,
      credentials: this.enterpriseAudioCredentials,
      runtime: this.enterpriseAudioRuntime,
      transport: enterpriseAudioTransport,
      getVersion: () => app.getVersion(),
      bootstrapDirectory: app.getPath("userData"),
      getRetirementSignal: () => audioRetirement.signal,
      systemFetch: proxyFetch,
      fetchApi: async (request, endpoint, { method = "GET", body } = {}) => {
        const response = await proxyFetch(`${getApiUrl()}${endpoint}`, {
          method,
          headers: {
            ...request.authHeaders,
            "x-openwhispr-version": app.getVersion(),
            ...(body ? { "Content-Type": "application/json" } : {}),
          },
          ...(body ? { body: JSON.stringify(body) } : {}),
          signal: AbortSignal.timeout(15000),
        });
        if (!response.ok) {
          const detail = await response.json().catch(() => null);
          throw Object.assign(new Error(`Enterprise setup request failed (${response.status})`), {
            status: response.status,
            code: typeof detail?.code === "string" ? detail.code : undefined,
          });
        }
        return (await response.json()).data;
      },
    });
    const resolveEnterpriseRuntime = async (event, provider, model, config = {}) => {
      const context = config.managedContext;
      let workspaceSignal;
      if (provider === "anthropic") {
        const active = getScope();
        if (
          context?.provider !== provider ||
          active.accountId !== context.accountId ||
          active.authGeneration !== context.authGeneration ||
          dictationWorkspace() !== context.workspaceId
        ) {
          throw Object.assign(
            new Error("Managed Anthropic requires the current workspace connection."),
            {
              code:
                active.authGeneration !== context?.authGeneration
                  ? "AUTH_CONTEXT_CHANGED"
                  : "MANAGED_CONFIG_CHANGED",
            }
          );
        }
        // The binding of the current account and workspace, made again if a
        // personal-to-managed change retired it, so switching away still stops this request.
        workspaceSignal = observeDictationWorkspace({
          accountId: context.accountId,
          workspaceId: context.workspaceId,
        });
      }
      if (!context)
        return {
          provider,
          model,
          apiKey: config.apiKey || "",
          enterprise: require("./enterpriseProviderErrors").pickEnterpriseConfig(config),
        };
      const authHeaders = await getAuthHeader(event);
      workspaceSignal?.throwIfAborted();
      const resolved = await this.enterpriseIdentityManager.resolveProvider({
        accountId: context.accountId,
        workspaceId: context.workspaceId,
        expectedAuthGeneration: context.authGeneration,
        inferenceScope: context.inferenceScope,
        setupMode:
          provider === "anthropic" && context.setupMode === "manual" ? "auto" : context.setupMode,
        authHeaders,
      });
      workspaceSignal?.throwIfAborted();
      if (!resolved.managed) {
        throw Object.assign(
          new Error("Managed enterprise configuration changed. Retry the request."),
          { code: "MANAGED_CONFIG_CHANGED" }
        );
      }
      if (
        resolved.provider !== provider ||
        resolved.provider !== context.provider ||
        (provider !== "anthropic" && resolved.generation !== context.generation) ||
        resolved.version !== context.providerVersion
      ) {
        throw Object.assign(
          new Error("Managed enterprise configuration changed. Retry the request."),
          { code: "MANAGED_CONFIG_CHANGED" }
        );
      }
      if (provider === "anthropic") {
        const selectedModel = model || resolved.model;
        if (!resolved.config.allowedModels.includes(selectedModel))
          throw Object.assign(new Error("Model is not allowed by workspace policy."), {
            code: "MODEL_NOT_ALLOWED",
          });
        return {
          provider,
          model: selectedModel,
          apiKey: "",
          enterprise: {
            anthropicRelay: resolved.anthropicRelay,
            workspaceSignal: AbortSignal.any([workspaceSignal, resolved.anthropicRelay.signal]),
          },
        };
      }
      if (context.inferenceScope === "transcription") {
        const audio = await this.enterpriseAudioRuntime.resolve(
          await getEnterpriseAudioRequest(event, context),
          "batch"
        );
        if (
          !audio ||
          audio.generation !== context.generation ||
          audio.providerVersion !== context.providerVersion ||
          audio.provider !== context.provider
        )
          throw Object.assign(new Error("Enterprise audio configuration changed"), {
            code: "MANAGED_CONFIG_CHANGED",
          });
        return {
          provider: audio.provider,
          model: audio.model,
          apiKey: "",
          enterprise: { audioProfile: audio },
        };
      }
      if (resolved.provider === "bedrock") {
        return {
          provider: resolved.provider,
          model: resolved.model,
          apiKey: "",
          enterprise: {
            bedrockRegion: resolved.config.region,
            managedCredentialProvider: resolved.credentialProvider,
          },
        };
      }
      return {
        provider: resolved.provider,
        model: resolved.model,
        apiKey: "",
        enterprise: {
          azureEndpoint: resolved.config.endpoint,
          azureApiVersion: resolved.config.apiVersion,
          managedTokenProvider: resolved.tokenProvider,
        },
      };
    };
    const { createManagedTranscriptionExecutor } = require("./managedTranscriptionExecutor");
    const executeManagedTranscription = createManagedTranscriptionExecutor({
      resolveEnterpriseRuntime,
      proxyFetch,
      buildUrl: async (endpoint, deployment, apiVersion) => {
        const { buildManagedAzureTranscriptionUrl } = await import("../utils/urlUtils.ts");
        return buildManagedAzureTranscriptionUrl(endpoint, deployment, apiVersion);
      },
    });
    this.executeManagedTranscription = executeManagedTranscription;
    const transcribeManagedAudio = async (event, route, input) => {
      const { runAbortableOperation } = require("./enterpriseProviderErrors");
      const runtime = await runAbortableOperation(
        () =>
          resolveEnterpriseRuntime(event, route.provider, null, {
            managedContext: route.context,
          }),
        input.signal
      );
      const signal = AbortSignal.any(
        [input.signal, runtime.enterprise.audioProfile.signal].filter(Boolean)
      );
      const { transcribeManagedAudioFile } = require("./managedAudioFileTranscription");
      const result = await transcribeManagedAudioFile({
        ...input,
        signal,
        maxUploadBytes:
          route.provider === "azure"
            ? 25 * 1024 * 1024
            : Math.min(
                runtime.enterprise.audioProfile.section.maxUploadBytes ?? 25 * 1024 * 1024,
                100 * 1024 * 1024
              ),
        transcribe: (audioBuffer, fileName, contentType) =>
          executeManagedTranscription(event, route, {
            audioBuffer,
            fileName,
            contentType,
            prompt: input.prompt,
            signal,
          }),
      });
      return {
        ...result,
        ...(result.failedChunks
          ? {
              warning: i18nMain.t("enterprise.audio.partialUpload", { count: result.failedChunks }),
            }
          : {}),
      };
    };

    handleRemoteProduct(
      "managed-transcribe",
      serializeIpcError(
        async (event, { audioBuffer, fileName, mimeType, language, prompt, managed }) => {
          return transcribeManagedAudio(
            event,
            { provider: managed.provider, context: managed.context, language },
            {
              audioBuffer: Buffer.from(audioBuffer),
              fileName: fileName || "audio.webm",
              contentType: mimeType || "audio/webm",
              prompt,
              signal: await trackTranscriptionRoute({
                transport: "managed",
                provider: managed.provider,
              }),
            }
          );
        }
      )
    );
    const fetchSttConfig = createCloudConfigRequestHandler({
      getApiUrl,
      getAuthHeader,
      proxyFetch,
      withPolicyHeaders,
      logger: debugLogger,
      configPath: "stt-config",
    });
    // The account a bearer token belongs to, or null (cookie auth, signed out).
    const bearerAccountId = (authHeader) => {
      const state = tokenStore.getState();
      if (!state.token || authHeader?.Authorization !== `Bearer ${state.token}`) return null;
      return (
        accountScopeBinding.resolveActiveAccountScope({
          ...state,
          binding: accountScopeBinding.read(),
        })?.accountId ?? null
      );
    };
    // What the last stt-config said about the hosted Fourier pilot, for the
    // account it was fetched under. The renderer keeps an opt-in after the
    // server withdraws the pilot (so a restored pilot resumes it), and history
    // retries and voice drafts don't read stt-config, so main only asks for the
    // model while the pilot is still offered. Mirrors fourierPreferenceKey.
    let fourierOffer = null;
    let fourierOfferRefresh = null;
    const offeredFourierAccount = (config) =>
      config?.success &&
      !config.managed &&
      typeof config.optionalBatchModelAccount === "string" &&
      config.optionalBatchModels?.some(
        (model) => model?.id === FOURIER_MODEL && model.languages?.includes("en")
      )
        ? config.optionalBatchModelAccount
        : null;
    const wireSttProvider = (provider) =>
      provider === HOSTED_STT_PROVIDER ? HOSTED_STT_WIRE_PROVIDER : provider;
    const normalizeSttConfig = (config) => {
      if (!config || typeof config !== "object") return config;
      const normalized = { ...config };
      if (normalized.streamingProvider === HOSTED_STT_WIRE_PROVIDER) {
        normalized.streamingProvider = HOSTED_STT_PROVIDER;
      }
      if (Object.hasOwn(normalized, HOSTED_STT_WIRE_PIPELINE_FIELD)) {
        normalized.hostedSttPipeline ??= normalized[HOSTED_STT_WIRE_PIPELINE_FIELD];
        delete normalized[HOSTED_STT_WIRE_PIPELINE_FIELD];
      }
      if (Object.hasOwn(normalized, HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD)) {
        normalized.hostedSttLanguageRouting ??= normalized[HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD];
        delete normalized[HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD];
      }
      return normalized;
    };
    const handleSttConfigRequest = async (event) => {
      const fetchedFor = bearerAccountId(await getAuthHeader(event));
      const config = await fetchSttConfig(event);
      if (
        config?.success &&
        fetchedFor &&
        bearerAccountId(await getAuthHeader(event)) === fetchedFor
      ) {
        fourierOffer = {
          accountId: fetchedFor,
          offered: offeredFourierAccount(config) === fetchedFor,
          at: Date.now(),
        };
      }
      return normalizeSttConfig(config);
    };
    const fourierDictationFields = (accountId, language, authHeader, event) => {
      if (!accountId) return {};
      const drop = (reason) => {
        debugLogger.debug("Fourier pilot not requested", { reason }, "transcription");
        return {};
      };
      if (language?.toLowerCase().split(/[-_]/)[0] !== "en") return drop("language");
      if (bearerAccountId(authHeader) !== accountId) return drop("account");
      const offer = fourierOffer?.accountId === accountId ? fourierOffer : null;
      const age = offer ? Date.now() - offer.at : Infinity;
      // Recheck in the background, so the next request follows a withdrawal or
      // a restored pilot without holding this upload up.
      if (age > FOURIER_OFFER_RECHECK_MS && event && !fourierOfferRefresh) {
        fourierOfferRefresh = handleSttConfigRequest(event)
          .catch(() => {})
          .finally(() => {
            fourierOfferRefresh = null;
          });
      }
      if (!offer || age > FOURIER_OFFER_MAX_AGE_MS) return drop("offer-unknown");
      if (!offer.offered) return drop("not-offered");
      return { model: FOURIER_MODEL, language: "en" };
    };
    const handleNoteRecordingConfigRequest = createCloudConfigRequestHandler({
      getApiUrl,
      getAuthHeader,
      proxyFetch,
      withPolicyHeaders,
      logger: debugLogger,
      configPath: "note-recording-config",
    });

    handleRemoteProduct("cloud-transcribe", async (event, audioBuffer, opts = {}) => {
      const sender = event.sender;
      const senderId = sender.id;
      const requestId = crypto.randomUUID();
      const controller = this._cloudTranscriptionRequests.begin(senderId, requestId);
      const cancelSenderRequests = () => this._cloudTranscriptionRequests.cancelSender(senderId);
      sender.once("destroyed", cancelSenderRequests);
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        const audioData = Buffer.from(audioBuffer);
        // Reused for the local SQLite row so SyncService upserts the existing
        // cloud row (filling in text) instead of creating a duplicate.
        const clientTranscriptionId = crypto.randomUUID();
        const multipartFields = {
          source: "dictation",
          language: opts.language,
          ...fourierDictationFields(opts.fourierAccount, opts.language, authHeader, event),
          prompt: opts.prompt,
          sendLogs: opts.sendLogs,
          clientType: "desktop",
          appVersion: app.getVersion(),
          clientVersion: app.getVersion(),
          sessionId: this.sessionId,
          clientTranscriptionId,
          localDate: opts.localDate,
          analyticsOccurredAt: opts.analyticsOccurredAt,
          streamingFallbackReason: opts.streamingFallbackReason,
          sttDetectedLanguage: opts.sttDetectedLanguage,
          sttDetectedLanguageConfidence: opts.sttDetectedLanguageConfidence,
          sttDetectedLanguageAudioSeconds: opts.sttDetectedLanguageAudioSeconds,
          sttDetectedLanguageStatus: opts.sttDetectedLanguageStatus,
          [HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD]: opts.hostedSttLanguageRouting
            ? JSON.stringify(opts.hostedSttLanguageRouting)
            : undefined,
          [HOSTED_STT_WIRE_CLEANUP_FIELD]: opts.hostedSttCleanup
            ? JSON.stringify(opts.hostedSttCleanup)
            : undefined,
        };

        debugLogger.debug("Cloud transcribe request", { audioSize: audioData.length }, "cloud-api");

        if (audioData.length > CLOUD_INLINE_LIMIT) {
          const { text, responses, lastResponse, warning } = await chunkedCloudTranscribe({
            buffer: audioData,
            apiUrl,
            policyHeaders: withPolicyHeaders(authHeader),
            multipartFields,
            signal: controller.signal,
          });
          const sum = (field) => responses.reduce((s, r) => s + (r?.[field] || 0), 0);
          return {
            success: true,
            text,
            ...(warning ? { warning } : {}),
            clientTranscriptionId,
            wordsUsed: lastResponse?.wordsUsed,
            wordsRemaining: lastResponse?.wordsRemaining,
            plan: lastResponse?.plan,
            limitReached: lastResponse?.limitReached || false,
            sttProvider: lastResponse?.sttProvider,
            sttModel: lastResponse?.sttModel,
            sttProcessingMs: sum("sttProcessingMs"),
            sttWordCount: sum("sttWordCount"),
            sttLanguage: lastResponse?.sttLanguage,
            audioDurationMs: sum("audioDurationMs"),
          };
        }

        const { body, boundary } = buildMultipartBody(
          audioData,
          "audio.webm",
          "audio/webm",
          multipartFields
        );
        const url = new URL(`${apiUrl}/api/transcribe`);
        const data = await postMultipart(url, body, boundary, withPolicyHeaders(authHeader), {
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(CLOUD_UPLOAD_TIMEOUT_MS),
          ]),
          session: getInlineCloudUploadSession(),
        });

        debugLogger.debug(
          "Cloud transcribe response",
          { statusCode: data.statusCode },
          "cloud-api"
        );

        const result = interpretTranscribeResponse(data);
        return {
          success: true,
          text: result.text,
          clientTranscriptionId,
          wordsUsed: result.wordsUsed,
          wordsRemaining: result.wordsRemaining,
          plan: result.plan,
          limitReached: result.limitReached || false,
          sttProvider: result.sttProvider,
          sttModel: result.sttModel,
          sttProcessingMs: result.sttProcessingMs,
          sttWordCount: result.sttWordCount,
          sttLanguage: result.sttLanguage,
          audioDurationMs: result.audioDurationMs,
        };
      } catch (error) {
        if (controller.signal.aborted) {
          return { success: false, error: "Cancelled", code: "TRANSCRIPTION_CANCELLED" };
        }
        debugLogger.error("Cloud transcription error", { error: error.message }, "cloud-api");
        const networkFailure = asCloudNetworkError(error);
        return networkFailure !== error
          ? { success: false, ...ipcErrorFields(networkFailure) }
          : toPolicyFailure(error);
      } finally {
        sender.removeListener("destroyed", cancelSenderRequests);
        this._cloudTranscriptionRequests.complete(senderId, requestId, controller);
      }
    });

    ipcMain.on("cloud-transcribe-cancel", (event) => {
      this._cloudTranscriptionRequests.cancelSender(event.sender.id);
      for (const [controller, operation] of this._productRequests) {
        if (
          Number.isInteger(operation.liveDictationSenderId) &&
          operation.liveDictationSenderId === event.sender.id
        )
          controller.abort(
            Object.assign(createAbortError("Cancelled"), { code: "TRANSCRIPTION_CANCELLED" })
          );
      }
    });

    handleRemoteProduct("cloud-health-check", async () => {
      const apiUrl = getApiUrl();
      if (!apiUrl) {
        return {
          ok: false,
          code: "NO_API_URL",
          messageKey: "streaming.errors.cloudUnreachable.generic",
        };
      }
      const url = `${apiUrl}/api/health`;
      try {
        const res = await proxyFetch(url, {
          method: "GET",
          signal: AbortSignal.timeout(3000),
        });
        return { ok: res.ok, status: res.status };
      } catch (err) {
        const classified = classifyAndLog(err, url);
        if (classified.isNetworkError) {
          return { ok: false, code: classified.code, messageKey: classified.messageKey };
        }
        return {
          ok: false,
          code: "UNKNOWN",
          messageKey: "streaming.errors.cloudUnreachable.generic",
        };
      }
    });

    handleProduct("retry-transcription", async (event, id, settings) => {
      // The account, not its token: a rotated token is the same owner, and a
      // local retry needs no sign-in at all.
      const accountId = this.databaseManager.activeAccountId;
      const assertRetryCurrent = () => {
        if (this.databaseManager.activeAccountId !== accountId) {
          throw Object.assign(
            new Error("Authentication context changed during transcription retry"),
            {
              code: "AUTH_CONTEXT_CHANGED",
            }
          );
        }
      };
      const recording = this.databaseManager.getTranscriptionById(id);
      if (!recording) {
        return { success: false, error: "Audio file not found" };
      }
      const buffer = this.audioStorageManager.getAudioBuffer(id);
      if (!buffer) return { success: false, error: "Audio file not found" };
      let providerErrorContext = null;
      let retriesOnCloud = false;
      try {
        let result;
        const preferredLanguage =
          recording.route_kind === "translation"
            ? settings?.translationSourceLanguage
            : settings?.preferredLanguage;
        const language =
          preferredLanguage && preferredLanguage !== "auto"
            ? preferredLanguage.split("-")[0]
            : undefined;
        const { resolveTranscriptionRoute, batchTranscriptionHttpError } =
          await import("./transcriptionRoute.ts");
        assertRetryCurrent();
        const { convertBufferToWav, isWavFormat } = require("./ffmpegUtils");
        // Renderer pre-flight owns policy; retry re-routes stored audio through
        // whatever is selected NOW.
        const retryPolicy = productPolicyState(
          this.effectivePolicyManager.getCurrent(),
          app.getVersion()
        );
        const route = resolveTranscriptionRoute({
          settings: { ...settings, preferredLanguage },
          policy: retryPolicy,
          providers: transcriptionProviderBaseUrls(),
          managed: settings?.managed,
        });
        const usesCloud =
          route.transport !== "managed" &&
          route.transport !== "local" &&
          route.provider !== "self-hosted" &&
          settings?.cloudTranscriptionMode === "openwhispr";
        const signal = await trackTranscriptionRoute(
          usesCloud ? { transport: "cloud" } : route,
          settings?.transcriptionMode
        );

        // An error route is fatal unless OpenWhispr cloud is selected — a
        // leftover BYOK misconfiguration must not block the cloud pipeline.
        if (
          route.transport === "error" &&
          (settings?.transcriptionMode === "self-hosted" ||
            settings?.cloudTranscriptionMode !== "openwhispr")
        ) {
          const err = new Error(route.message);
          if (route.code) err.code = route.code;
          if (route.messageKey) err.messageKey = route.messageKey;
          throw err;
        }

        // Mirrors the branch order below: self-hosted wins over OpenWhispr
        // cloud, which wins over the BYOK providers. Managed, local and cloud
        // failures keep their own shape.
        if (
          (route.transport === "http-batch" && route.provider === "self-hosted") ||
          ((route.transport === "http-batch" || route.transport === "proxied") &&
            settings?.cloudTranscriptionMode !== "openwhispr")
        ) {
          providerErrorContext = {
            provider: transcriptionProviderName(route.provider),
            selfHosted: route.provider === "self-hosted" || route.provider === "custom",
            model: route.model,
            surface: "transcription",
          };
        }

        if (route.transport === "managed") {
          const transcription = await transcribeManagedAudio(event, route, {
            signal,
            audioBuffer: buffer,
            fileName: "audio.webm",
            contentType: "audio/webm",
          });
          result = {
            ...transcription,
            source: `${route.provider}-managed`,
            model: route.deployment,
          };
        } else if (route.transport === "http-batch" && route.provider === "self-hosted") {
          const formData = new FormData();
          formData.append("file", new Blob([buffer], { type: "audio/webm" }), "audio.webm");
          if (route.model) {
            formData.append("model", route.model);
          }
          if (route.language) {
            formData.append("language", route.language);
          }

          // Retries re-run dictation audio through dictation's server.
          const response = await proxyFetch(route.endpoint, {
            method: "POST",
            ...selfHostedRequest("dictation", route),
            body: formData,
          });
          if (!response.ok) {
            const errorText = await response.text();
            debugLogger.warn("Self-hosted retry failed", {
              status: response.status,
              body: redactProviderBody(errorText),
            });
            throw providerHttpError({
              ...providerErrorContext,
              status: response.status,
              body: errorText,
              headers: response.headers,
            });
          }
          const data = await response.json();
          result = {
            text: data?.text,
            source: "self-hosted",
            model: route.model,
          };
        } else if (route.transport === "local") {
          if (isSherpaLocalProvider(settings.localTranscriptionProvider)) {
            const model =
              (settings.localTranscriptionProvider === "cohere"
                ? settings.cohereModel
                : settings.parakeetModel) ||
              process.env.PARAKEET_MODEL ||
              "parakeet-tdt-0.6b-v3";
            result = await this.parakeetManager.transcribeLocalParakeet(buffer, {
              model,
              language,
              signal,
            });
          } else if (this.whisperManager?.serverManager?.isAvailable?.()) {
            const vadOptions = this._resolveWhisperVadOptions("noteRecording");
            result = await transcribeWithDictionary(
              this.whisperManager,
              buffer,
              { model: settings.whisperModel, language, ...vadOptions, signal },
              this._getDictionaryTiers()
            );
          }
        } else if (usesCloud) {
          retriesOnCloud = true;
          const win = BrowserWindow.fromWebContents(event.sender);
          if (win) {
            const authHeader = await getAuthHeaderFromWindow(win);
            assertRetryCurrent();
            if (Object.keys(authHeader).length) {
              const apiUrl = getApiUrl();
              if (apiUrl) {
                const multipartFields = {
                  language: getCloudTranscriptionLanguageHint(language),
                  ...fourierDictationFields(settings.fourierAccount, language, authHeader, event),
                  clientType: "desktop",
                  source: "dictation",
                  appVersion: app.getVersion(),
                  sessionId: this.sessionId,
                };
                if (buffer.length > CLOUD_INLINE_LIMIT) {
                  const { text, warning } = await chunkedCloudTranscribe({
                    signal,
                    buffer,
                    apiUrl,
                    policyHeaders: withPolicyHeaders(authHeader),
                    multipartFields,
                  });
                  result = { text, source: "openwhispr", model: "cloud", warning };
                } else {
                  const { body, boundary } = buildMultipartBody(
                    buffer,
                    "audio.webm",
                    "audio/webm",
                    multipartFields
                  );
                  const url = new URL(`${apiUrl}/api/transcribe`);
                  const data = await postMultipart(
                    url,
                    body,
                    boundary,
                    withPolicyHeaders(authHeader),
                    {
                      signal: AbortSignal.any(
                        [signal, AbortSignal.timeout(CLOUD_UPLOAD_TIMEOUT_MS)].filter(Boolean)
                      ),
                      session: getInlineCloudUploadSession(),
                    }
                  );
                  const responseData = interpretTranscribeResponse(data);
                  result = {
                    text: responseData.text,
                    source: "openwhispr",
                    model: "cloud",
                    ...(responseData.sttLanguage ? { sttLanguage: responseData.sttLanguage } : {}),
                  };
                }
              }
            }
          }
        } else if (route.transport === "proxied" && route.provider === "tinfoil") {
          // Attested transport, so this can't reuse the generic fetch below.
          const { text, model } = await transcribeWithTinfoil({
            signal,
            audioBuffer: buffer,
            fileName: "audio.webm",
            contentType: "audio/webm",
            language: route.language,
            apiKey: this.environmentManager.getTinfoilKey(),
          });
          result = { text, source: "tinfoil", model };
        } else if (route.transport === "proxied" && route.provider === "zoom") {
          const { text } = await transcribeZoomScribeRoute({
            signal,
            apiKey: this.environmentManager.getZoomScribeKey(),
            audioBuffer: buffer,
            model: route.model,
            language: route.language,
          });
          result = { text, source: "zoom", model: route.model };
        } else if (route.transport === "proxied" && route.provider === "corti") {
          // Corti uses OAuth + an interaction-based REST flow, so it can't use
          // the generic fetch below.
          const clientId = this.environmentManager.getCortiClientId();
          const clientSecret = this.environmentManager.getCortiClientSecret();
          if (!clientId || !clientSecret) {
            throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
              provider: "Corti",
              surface: "transcription",
            });
          }
          const { transcribeAudio } = require("./cortiTranscription");
          const { text } = await transcribeAudio({
            signal,
            environment: route.cortiEnvironment,
            tenant: route.cortiTenant,
            clientId,
            clientSecret,
            audioBuffer: buffer,
            language: route.language,
          });
          result = { text, source: "corti", model: route.model };
        } else if (route.transport === "proxied" && route.provider === "sarvam") {
          const { text, warning } = await transcribeWithSarvam({
            sarvamMode: settings.sarvamMode,
            audioBuffer: buffer,
            model: route.model,
            language: route.language,
            keyterms: settings.keyterms,
            apiKey: this.environmentManager.getSarvamKey(),
            signal,
            fetchImpl: proxyFetch,
          });
          result = { text, warning, source: "sarvam", model: route.model };
        } else if (route.transport === "proxied" && route.provider === "gemini") {
          if (route.sizeCapBytes && buffer.byteLength > route.sizeCapBytes) {
            throw new Error(byokSizeCapError(route.sizeCapBytes));
          }
          const { isGeminiSmartCleanupAllowedByPolicy } = await import("../stores/policyRules.ts");
          const geminiMode =
            recording.route_kind !== "translation" &&
            settings?.geminiTranscriptionMode === "smart" &&
            isGeminiSmartCleanupAllowedByPolicy(retryPolicy)
              ? "smart"
              : "verbatim";
          const { text } = await transcribeWithGemini({
            signal,
            audioBuffer: buffer,
            model: route.model,
            contentType: "audio/webm",
            language: route.language,
            keyterms: settings?.keyterms,
            geminiMode,
            apiKey: this.environmentManager.getGeminiKey(),
          });
          result = {
            text,
            source: "gemini",
            model: route.model,
            ...(geminiMode === "smart" ? { geminiSmart: true } : {}),
          };
        } else if (route.transport === "proxied" && route.provider === "assemblyai") {
          const { text, cleanedText } = await transcribeAssemblyAiDictation(event, {
            signal,
            audioBuffer: buffer,
            durationSeconds: recording.audio_duration_ms / 1000,
            contentType: isWavFormat(buffer) ? "audio/wav" : "audio/webm",
            language: route.language,
            keyterms: settings?.keyterms,
            apiKey: this.environmentManager.getAssemblyAIKey(),
          });
          result = { text, cleanedText, source: "assemblyai", model: route.model };
        } else if (route.transport === "proxied" && route.provider === "elevenlabs") {
          // No size check: the cap is the upload screen's, not ElevenLabs', and dictation
          // already sent this recording once at this size.
          const { text } = await transcribeElevenLabsSpeech({
            signal,
            audioBuffer: buffer,
            model: route.model,
            fileName: "audio.webm",
            contentType: "audio/webm",
            language: route.language,
            apiKey: this.environmentManager.getElevenlabsKey(),
          });
          result = { text, source: "elevenlabs", model: route.model };
        } else if (route.transport === "proxied" && route.provider === "cohere") {
          const { text } = await transcribeCohereSpeech({
            signal,
            audioBuffer: buffer,
            model: route.model,
            fileName: "audio.webm",
            contentType: "audio/webm",
            language: route.language,
            apiKey: this.environmentManager.getCohereKey(),
          });
          result = { text, source: "cohere", model: route.model };
        } else {
          // mistral/xai have no OpenAI-compatible endpoint — main talks to them
          // directly; everything else consumes the route endpoint as-is.
          const provider = route.provider;
          const endpoint =
            provider === "mistral"
              ? MISTRAL_TRANSCRIPTION_URL
              : provider === "xai"
                ? XAI_STT_URL
                : route.endpoint;
          const apiKey =
            provider === "mistral"
              ? this.environmentManager.getMistralKey()
              : provider === "xai"
                ? this.environmentManager.getXaiKey()
                : route.auth.keyRef === "custom"
                  ? this.environmentManager.getCustomTranscriptionKey()
                  : route.auth.keyRef === "groq"
                    ? this.environmentManager.getGroqKey()
                    : route.auth.keyRef === "openrouter"
                      ? this.environmentManager.getOpenrouterKey()
                      : this.environmentManager.getOpenAIKey();
          if (!apiKey && provider !== "custom") {
            throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
              provider: transcriptionProviderName(provider),
              surface: "transcription",
            });
          }

          // The renderer re-encodes WebM before uploading to a Custom endpoint
          // (src/utils/audioContainer.ts); retries re-upload stored audio from
          // the main process, so without the same step here every retry of a
          // dictation that failed for that reason fails again -- which is the
          // exact recovery a user reaches for after hitting it.
          let uploadBuffer = buffer;
          let uploadType = "audio/webm";
          let uploadName = "audio.webm";
          if (provider === "custom" && buffer.length && !isWavFormat(buffer)) {
            try {
              const wavBuffer = await convertBufferToWav(buffer, { signal });
              // Match fresh dictation: PCM expansion must not break an upload
              // that the endpoint could accept in its original container.
              if (wavBuffer.length <= route.sizeCapBytes) {
                uploadBuffer = wavBuffer;
                uploadType = "audio/wav";
                uploadName = "audio.wav";
              }
            } catch (conversionError) {
              // Fail open, matching the renderer: an unconverted retry is no
              // worse than today's behaviour.
              debugLogger.warn("WAV re-encode failed on retry; uploading stored container", {
                error: conversionError?.message,
              });
            }
          }

          assertRetryCurrent();
          const formData = new FormData();
          formData.append("file", new Blob([uploadBuffer], { type: uploadType }), uploadName);
          if (provider === "xai") {
            // xAI STT does not accept a model field; the route pre-filters language
            if (route.language) {
              formData.append("language", route.language);
              formData.append("format", "true");
            }
          } else {
            formData.append("model", route.model);
            if (route.language) formData.append("language", route.language);
          }
          const requestsSegments = supportsWhisperSegments(provider, route.model);
          if (requestsSegments) formData.append("response_format", "verbose_json");
          const headers = {};
          if (provider === "mistral") {
            headers["x-api-key"] = apiKey;
          } else if (apiKey) {
            if (route.transport === "http-batch" && route.auth.scheme === "azure-api-key") {
              headers["api-key"] = apiKey;
            } else {
              headers.Authorization = `Bearer ${apiKey}`;
            }
          }

          const response = await proxyFetch(endpoint, { method: "POST", headers, body: formData });
          if (!response.ok) {
            const errorText = await response.text();
            debugLogger.warn("Retry transcription provider failed", {
              provider,
              status: response.status,
              body: redactProviderBody(errorText),
            });
            throw Object.assign(
              providerHttpError({
                ...providerErrorContext,
                status: response.status,
                body: errorText,
                headers: response.headers,
              }),
              batchTranscriptionHttpError(response.status, endpoint)
            );
          }
          const data = await response.json();
          result = {
            text: requestsSegments ? dropNoSpeechSegments(data) : data?.text,
            source: provider,
            model: route.model,
          };
        }

        assertRetryCurrent();
        if (result?.success === false) {
          throw localTranscriptionFailure(result);
        }
        if (!result) {
          return { success: false, error: "No transcription engine available" };
        }
        // ElevenLabs Scribe answers silence with "[pause]" instead of nothing.
        if (!result.text || result.text.trim() === SCRIBE_SILENCE_MARKER) {
          throw Object.assign(new Error("No speech detected in audio"), {
            code: "NO_SPEECH_DETECTED",
          });
        }

        const operation = this._productRequestContext.getStore();
        operation.signal.throwIfAborted();
        // A token rotated mid-decode leaves the verdict loading until its own lands.
        let snapshot = this.effectivePolicyManager.getCurrent();
        if (snapshot.status === "loading") {
          snapshot = await this.refreshEffectivePolicy(event);
          operation.signal.throwIfAborted();
          assertRetryCurrent();
        }
        if (!productOperationAllowed(snapshot, app.getVersion(), operation.channel, operation.args))
          throw Object.assign(new Error("Blocked by device policy"), {
            code: "DEVICE_POLICY_BLOCKED",
          });
        operation.dictationCleanupSignal?.throwIfAborted();
        this.databaseManager.updateTranscriptionText(id, result.text, result.text);
        this.databaseManager.updateTranscriptionStatus(id, "completed");
        const providerName = result.source || "local";
        const modelName = result.model || null;
        const existingRow = this.databaseManager.getTranscriptionById(id);
        this.databaseManager.updateTranscriptionAudio(id, {
          hasAudio: 1,
          audioDurationMs: existingRow?.audio_duration_ms ?? null,
          provider: providerName,
          model: modelName,
        });
        const updated = this.databaseManager.getTranscriptionById(id);
        if (updated) {
          setImmediate(() => {
            if (
              this.databaseManager.activeAccountId !== accountId ||
              operation.dictationCleanupSignal?.aborted
            )
              return;
            const transcription = this.databaseManager.getTranscriptionById(id);
            if (!transcription) return;
            broadcastToWindows("transcription-updated", transcription);
            // A row that just reached "completed" is newly eligible.
            void this._ensureAnalyticsHistoryBackfilled();
          });
        }
        // A partial result (local truncation, lost cloud chunks) still replaces the
        // row, as dictation keeps it, but the renderer must say so.
        return {
          success: true,
          transcription: updated,
          ...(result.warning ? { warning: result.warning } : {}),
          ...(result.cleanedText ? { cleanedText: result.cleanedText } : {}),
          ...(result.geminiSmart ? { geminiSmart: true } : {}),
          ...(result.sttLanguage ? { sttLanguage: result.sttLanguage } : {}),
        };
      } catch (rawError) {
        const error = providerErrorContext
          ? asProviderError(rawError, providerErrorContext)
          : retriesOnCloud
            ? asCloudNetworkError(rawError)
            : rawError;
        debugLogger.error(
          "Retry transcription failed",
          { id, error: error.message, code: error.code },
          "audio-storage"
        );
        if (error.code === "NO_SPEECH_DETECTED" && !error.messageKey) {
          // Every engine reports silence with this code, so it is translated
          // here once rather than per route.
          error.messageKey = "notes.upload.noSpeechDetected";
        }
        if (error.code) {
          return { success: false, ...ipcErrorFields(error) };
        }
        return { success: false, error: error.message };
      }
    });

    // A start's remote connect (and its retries), before any stream is published.
    let meetingRemoteConnectInProgress = false;
    let meetingTranscriptionPrepareInProgress = false;
    let meetingTranscriptionPreparePromise = null;
    let meetingPreparedIdleTimer = null;
    const MEETING_PREPARED_IDLE_TIMEOUT_MS = 30_000;
    const clearMeetingPreparedIdleTimer = () => {
      if (meetingPreparedIdleTimer) {
        clearTimeout(meetingPreparedIdleTimer);
        meetingPreparedIdleTimer = null;
      }
    };

    const DUPLICATE_TRANSCRIPT_WINDOW_MS = 6000;
    const DUPLICATE_TRANSCRIPT_MERGE_LIMIT = 3;
    const STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS = 3000;
    const LOCAL_MEETING_CHUNK_INTERVAL_MS = 5000;
    const LOCAL_MEETING_CHUNK_POLL_MS = 500;
    const LOCAL_MEETING_BACKLOG_WARNING_MS = 45_000;
    const LOCAL_MEETING_CAUGHT_UP_MS = 10_000;
    const LOCAL_MEETING_STOP_DRAIN_ERROR_LIMIT = 2;
    // Must outlast one max real-time transcription cycle (5.6 s) so a straddling
    // remote utterance's next-cycle system transcript can confirm buffered echo.
    // A backlog cycle can run longer; its late system final retracts the mic row.
    const LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS = LOCAL_MEETING_CHUNK_INTERVAL_MS + 1500;
    const RACING_MIC_RETRACT_WINDOW_MS = 4000;

    const buildNearbyTranscriptCandidates = (
      targetSource,
      timestamp,
      { extraSegment = null, endTimestamp = null } = {}
    ) => {
      const relevant = meetingDiarizationSegments.filter(
        (candidate) =>
          candidate.source === targetSource && candidate.timestamp != null && candidate.text
      );

      return buildMergedCandidates({
        segments: relevant,
        timestamp,
        endTimestamp,
        windowMs: DUPLICATE_TRANSCRIPT_WINDOW_MS,
        mergeLimit: DUPLICATE_TRANSCRIPT_MERGE_LIMIT,
        extraSegment,
      });
    };

    const hasNearbyTranscriptMatch = (targetSource, text, timestamp, options = {}) => {
      if (!text) return false;

      const matcher = options.relaxed
        ? transcriptsLooselyOverlap
        : options.unflaggedEcho
          ? (micText, systemText) =>
              transcriptEchoesSystem(micText, systemText, {
                allowThreeWordVerbatim: Boolean(options.allowThreeWordVerbatim),
              })
          : transcriptsOverlap;
      const candidates = buildNearbyTranscriptCandidates(targetSource, timestamp, options);
      for (const candidateText of candidates) {
        if (matcher(text, candidateText)) {
          return true;
        }
      }

      return false;
    };

    const shouldSkipDuplicateMicSegment = (
      text,
      timestamp,
      suppression = null,
      endTimestamp = null
    ) =>
      isDuplicateMicSegment({
        text,
        timestamp,
        endTimestamp,
        suppression,
        allowThreeWordVerbatim: Boolean(
          suppression?.recentTextEcho || meetingEchoLeakDetector.hasRecentTextEcho?.()
        ),
        hasNearbyTranscriptMatch,
      });

    const isWithinMeetingStartupWarmup = () =>
      meetingStartedAt != null && Date.now() - meetingStartedAt < MEETING_STARTUP_WARMUP_MS;

    const hasRiskyMicDuplicateProfile = (
      suppression = null,
      { echoesActiveSystemPartial = false } = {}
    ) =>
      isRiskyMicDuplicateProfile({
        suppression,
        inStartupWarmup:
          isWithinMeetingStartupWarmup() && !meetingEchoLeakDetector.hasProbedSystemAudio?.(),
        aecEnabled: meetingAecEnabled,
        recentBleedObserved: !!meetingEchoLeakDetector.hasRecentBleed?.(),
        recentTextEchoObserved: !!meetingEchoLeakDetector.hasRecentTextEcho?.(),
        echoesActiveSystemPartial,
      });

    const removeRacingMicEntriesFor = (systemText, systemTimestamp, systemEndTimestamp = null) => {
      const indices = selectRacingMicEntryIndices({
        segments: meetingDiarizationSegments,
        systemText,
        systemTimestamp,
        systemEndTimestamp,
        recentTextEcho: !!meetingEchoLeakDetector.hasRecentTextEcho?.(),
        hasNearbyTranscriptMatch,
        duplicateWindowMs: DUPLICATE_TRANSCRIPT_WINDOW_MS,
        retractWindowMs: RACING_MIC_RETRACT_WINDOW_MS,
      });
      const removed = [];
      // Indices are descending, so splicing in order never shifts a later index.
      for (const index of indices) {
        removed.push(meetingDiarizationSegments[index]);
        meetingDiarizationSegments.splice(index, 1);
      }
      // The renderer stops applying retracts once a stop begins, so the
      // diarization result must name them for its persisted copy (#2781).
      meetingRetractedMicSegments.push(...removed);
      return removed;
    };

    const appendMeetingLocalTranscript = (text) => {
      if (!text) return;
      meetingLocalTranscript += `${meetingLocalTranscript ? " " : ""}${text}`;
    };

    // Held-back mic segments are appended at release time, so insertion order
    // is not spoken order.
    const buildOrderedTranscriptText = (segments) =>
      segments
        .slice()
        .sort((left, right) => (left.timestamp ?? 0) - (right.timestamp ?? 0))
        .map((segment) => segment.text)
        .join(" ")
        .trim();

    const storeMeetingDiarizationSegment = (
      text,
      source,
      timestamp,
      micSuppression = null,
      timestampIsSpeechStart = true,
      endTimestamp = null,
      rawText = null,
      sentenceTimings = null
    ) => {
      const segment = {
        text,
        ...(rawText && rawText !== text ? { rawText } : {}),
        source,
        timestamp,
        ...(timestampIsSpeechStart === false ? { timestampIsSpeechStart: false } : {}),
        ...(endTimestamp !== null ? { endTimestamp } : {}),
        ...(Array.isArray(sentenceTimings) && sentenceTimings.length > 0
          ? { sentenceTimings }
          : {}),
        committedAt: Date.now(),
        suppressionReason: source === "mic" ? micSuppression?.reason || null : null,
        hasBleedEvidence: source === "mic" ? !!micSuppression?.hasBleedEvidence : false,
        likelyRenderBleed: source === "mic" ? !!micSuppression?.likelyRenderBleed : false,
        systemSpeaking: source === "mic" && isSystemEchoCandidate(micSuppression),
        recentTextEcho: source === "mic" && !!micSuppression?.recentTextEcho,
      };
      // Local decoding and cloud finals can both arrive after speaker identification.
      if (source === "system" && timestamp != null) {
        const heard =
          endTimestamp == null
            ? pickIdentificationForPoint(meetingLiveIdentifications, timestamp)
            : pickSpeakerForRange(meetingLiveIdentifications, timestamp, endTimestamp);
        if (heard) labelRowAsHeard(segment, heard);
      }
      meetingDiarizationSegments.push(segment);
    };

    const labelRowAsHeard = (segment, heard) => {
      if (!canAutoRelabelSpeaker(segment)) return;
      // Another speaker's name must never stay on a row that turned out to be someone else.
      const keptName = segment.speaker === heard.speakerId ? segment.speakerName : undefined;
      const speakerName = heard.displayName ?? keptName;
      applyConfirmedSpeaker(segment, {
        speaker: heard.speakerId,
        speakerName,
        speakerIsPlaceholder: false,
      });
      if (speakerName == null) delete segment.speakerName;
    };

    const applyLiveIdentificationToRows = (identification) => {
      if (identification.speechStartTime != null) {
        for (const earlier of meetingLiveIdentifications) {
          if (
            earlier.speechEndTime != null &&
            earlier.speechEndTime <= identification.speechStartTime &&
            earlier.endTime > identification.speechStartTime
          ) {
            earlier.endTime = identification.speechStartTime;
          }
        }
      }
      meetingLiveIdentifications = pruneIdentifications(
        [...meetingLiveIdentifications, identification],
        identification.endTime,
        identification.retainFromTime
      );

      for (const seg of meetingDiarizationSegments) {
        if (seg.source !== "system" || seg.timestamp == null) continue;

        if (seg.endTimestamp != null) {
          // Ranged rows go to whoever was heard longest in their own audio. Only rows in
          // this identification's audio can change; re-picking the rest would let a label
          // flip as old identifications age out.
          if (
            rangeOverlapMs(
              seg.timestamp,
              seg.endTimestamp,
              identification.startTime,
              identification.endTime
            ) <= 0
          ) {
            continue;
          }
          if (
            !retroactiveMayMoveRangedRow(
              seg,
              seg.timestamp,
              seg.endTimestamp,
              identification,
              meetingLiveIdentifications
            )
          ) {
            continue;
          }
          const heard = pickSpeakerForRange(
            meetingLiveIdentifications,
            seg.timestamp,
            seg.endTimestamp
          );
          if (heard && rangedLabelChanges(seg, heard)) labelRowAsHeard(seg, heard);
          continue;
        }

        if (seg.timestamp < identification.startTime || seg.timestamp > identification.endTime) {
          continue;
        }
        if (!seg.speaker || seg.speakerIsPlaceholder) {
          applyConfirmedSpeaker(seg, {
            speaker: identification.speakerId,
            speakerName: identification.displayName || seg.speakerName,
            speakerIsPlaceholder: false,
          });
        } else if (takesRowFromOtherSpeaker(seg, seg.timestamp, identification)) {
          labelRowAsHeard(seg, {
            speakerId: identification.speakerId,
            displayName: identification.displayName ?? null,
          });
        }
      }
    };

    const remapMergedSpeakers = (merges) => {
      for (const { keep, remove, displayName } of merges) {
        for (const seg of meetingDiarizationSegments) {
          if (seg.speaker === remove) {
            seg.speaker = keep;
            if (displayName) seg.speakerName = displayName;
          }
        }
        // Local rows stored after the merge are labelled from these, and the removed id no longer exists.
        meetingLiveIdentifications = meetingLiveIdentifications.map((identification) =>
          identification.speakerId === remove
            ? {
                ...identification,
                speakerId: keep,
                ...(displayName ? { displayName } : {}),
              }
            : identification
        );
        if (meetingOneOnOneLink?.speakerId === remove) meetingOneOnOneLink.speakerId = keep;
      }
    };

    const sendMeetingFinalSegment = ({
      text,
      rawText = null,
      source,
      timestamp,
      timestampIsSpeechStart = true,
      endTimestamp = null,
      sentenceTimings = null,
      micSuppression = null,
      send = null,
      includeInLocalTranscript = false,
    }) => {
      if (includeInLocalTranscript) {
        appendMeetingLocalTranscript(text);
      }

      storeMeetingDiarizationSegment(
        text,
        source,
        timestamp,
        micSuppression,
        timestampIsSpeechStart,
        endTimestamp,
        rawText,
        sentenceTimings
      );

      if (send) {
        send("meeting-transcription-segment", {
          text,
          source,
          type: "final",
          timestamp,
          ...(endTimestamp !== null ? { endTimestamp } : {}),
        });
      }
    };

    function flushPendingMicFinals(force = false) {
      if (meetingPendingMicFinals.length === 0) {
        if (meetingPendingMicFinalTimer) {
          clearTimeout(meetingPendingMicFinalTimer);
          meetingPendingMicFinalTimer = null;
        }
        return;
      }

      const { deferred, duplicates, releases } = partitionPendingMicFinals({
        pending: meetingPendingMicFinals,
        now: Date.now(),
        force,
        isDuplicate: (entry) =>
          shouldSkipDuplicateMicSegment(
            entry.text,
            entry.timestamp,
            entry.micSuppression,
            entry.endTimestamp ?? null
          ),
        shouldDefer: this?._meetingPartialEchoTracker
          ? (entry, now) => this._meetingPartialEchoTracker.shouldDeferPendingMicFinal(entry, now)
          : null,
      });

      meetingPendingMicFinals = deferred;
      schedulePendingMicFinalFlush();

      for (const pending of duplicates) {
        debugLogger.debug(
          "Dropping buffered mic segment after system context confirmed duplicate",
          {
            text: pending.text.slice(0, 80),
            averageCorrelation: pending.micSuppression?.averageCorrelation?.toFixed(3),
            averageResidual: pending.micSuppression?.averageResidual?.toFixed(3),
          }
        );
      }

      for (const pending of releases) {
        debugLogger.debug(
          pending.micSuppression?.hasBleedEvidence
            ? "Releasing bleed-flagged mic segment after holdback (no transcript match)"
            : "Releasing buffered mic segment after duplicate holdback",
          {
            text: pending.text.slice(0, 80),
            holdbackMs: pending.holdbackMs,
            reason: pending.micSuppression?.reason,
            averageCorrelation: pending.micSuppression?.averageCorrelation?.toFixed(3),
            averageResidual: pending.micSuppression?.averageResidual?.toFixed(3),
          }
        );
        pending.emit(pending);
      }
    }

    const schedulePendingMicFinalFlush = () => {
      if (meetingPendingMicFinalTimer) {
        clearTimeout(meetingPendingMicFinalTimer);
        meetingPendingMicFinalTimer = null;
      }

      if (meetingPendingMicFinals.length === 0) {
        return;
      }

      const nextDelay = Math.max(0, meetingPendingMicFinals[0].releaseAt - Date.now());
      meetingPendingMicFinalTimer = setTimeout(() => {
        meetingPendingMicFinalTimer = null;
        flushPendingMicFinals();
      }, nextDelay);
    };

    const resetPendingMicFinals = () => {
      meetingPendingMicFinals = [];
      this._meetingPartialEchoTracker?.reset();
      if (meetingPendingMicFinalTimer) {
        clearTimeout(meetingPendingMicFinalTimer);
        meetingPendingMicFinalTimer = null;
      }
    };

    const removePendingMicFinalsFor = (systemText, systemTimestamp, systemEndTimestamp = null) => {
      const { kept, removed } = partitionOverlappingPendingMicFinals({
        pending: meetingPendingMicFinals,
        systemText,
        systemTimestamp,
        systemEndTimestamp,
        recentTextEcho: !!meetingEchoLeakDetector.hasRecentTextEcho?.(),
        hasNearbyTranscriptMatch,
      });
      meetingPendingMicFinals = kept;
      schedulePendingMicFinalFlush();
      return removed;
    };

    const queuePendingMicFinal = ({
      text,
      rawText = null,
      timestamp,
      endTimestamp = null,
      sentenceTimings = null,
      micSuppression,
      holdbackMs,
      emit,
    }) => {
      const now = Date.now();
      meetingPendingMicFinals.push({
        text,
        ...(rawText && rawText !== text ? { rawText } : {}),
        timestamp,
        endTimestamp,
        sentenceTimings,
        micSuppression,
        holdbackMs,
        queuedAt: now,
        releaseAt: now + holdbackMs,
        emit,
      });
      meetingPendingMicFinals.sort((left, right) => left.releaseAt - right.releaseAt);
      schedulePendingMicFinalFlush();
    };

    const meetingClockByPcm = new WeakMap();
    const finishMeetingPcm = async (stream) => {
      if (!stream.closed) {
        await new Promise((resolve) => {
          stream.once("close", resolve);
          stream.end();
        });
      }
      if (stream.errored) {
        fs.unlink(stream.path, () => {});
        return null;
      }
      return stream.path;
    };

    const captureMeetingDiarizationState = async () => {
      saveOneOnOneVoiceprint();
      let systemPcmPath = null;
      const systemStartedAt = meetingDiarizationStartedAt;
      let micPcmPath = null;
      const micStartedAt = meetingMicDiarizationStartedAt;
      const captureClocks = {
        mic: meetingClockByPcm.get(meetingMicDiarizationStream),
        system: meetingClockByPcm.get(meetingDiarizationStream),
      };
      const systemAudioHeard = meetingSystemAudioHeard;
      const sharedMic = Boolean(this?.activeMeetingSpeakerConfig?.sharedMic);
      const diarizationSegments = meetingDiarizationSegments;
      const retractedSegments = meetingRetractedMicSegments;
      const gatewayOnlineDiarization =
        this?._gatewayOnlineDiarizationActive &&
        typeof meetingGatewayTurns !== "undefined" &&
        meetingGatewayTurns.length > 0
          ? {
              turns: [...meetingGatewayTurns],
              speakerEmbeddings: Object.fromEntries(
                Array.from(meetingGatewaySpeakerEmbeddings.entries(), ([id, vec]) => [
                  id,
                  Array.from(vec),
                ])
              ),
              speakerDurations: Object.fromEntries(meetingGatewaySpeakerDurations.entries()),
              liveSpeakerState:
                typeof buildGatewayTransientSpeakerState === "function"
                  ? buildGatewayTransientSpeakerState()
                  : null,
            }
          : null;
      const systemStream = meetingDiarizationStream;
      const micStream = meetingMicDiarizationStream;
      meetingDiarizationStream = null;
      meetingMicDiarizationStream = null;
      if (systemStream) {
        systemPcmPath = await finishMeetingPcm(systemStream);
      }
      if (micStream) {
        micPcmPath = await finishMeetingPcm(micStream);
      }
      meetingDiarizationStartedAt = null;
      meetingMicDiarizationStartedAt = null;
      if (typeof meetingDiarizationOpenFailed !== "undefined") meetingDiarizationOpenFailed = false;
      meetingMicDiarizationOpenFailed = false;
      meetingSystemAudioHeard = false;
      meetingSystemAudioHandover.reset();
      meetingSustainedSystemAudio.reset();
      meetingAnySystemAudioHeard = false;
      meetingDiarizationSegments = [];
      meetingLiveIdentifications = [];
      meetingRetractedMicSegments = [];
      if (typeof resetGatewayOnlineDiarizationState === "function") {
        resetGatewayOnlineDiarizationState();
      }
      const { pcmPath, startedAt, diarizedSource, secondaryMicInput, cleanupPcmPaths } =
        resolveDiarizationInput({
          systemPcmPath,
          micPcmPath,
          systemAudioHeard,
          sharedMic,
          systemStartedAt,
          micStartedAt,
        });
      for (const stalePath of cleanupPcmPaths) {
        fs.unlink(stalePath, () => {});
      }
      const secondaryMicDiarization = secondaryMicInput
        ? {
            pcmPath: secondaryMicInput.pcmPath,
            startedAt: captureClocks.mic?.firstSampleAt ?? secondaryMicInput.startedAt,
            captureClock: captureClocks.mic ?? null,
          }
        : null;
      return {
        diarizationPcmPath: pcmPath,
        diarizationSegments,
        retractedSegments,
        diarizationStartedAt: captureClocks[diarizedSource]?.firstSampleAt ?? startedAt,
        diarizedSource,
        captureClock: captureClocks[diarizedSource],
        gatewayOnlineDiarization,
        ...(secondaryMicDiarization && { secondaryMicDiarization }),
      };
    };

    const attachMeetingStreamingHandlers = (streaming, win, source) => {
      // Deepgram's audio range can begin before its first spoken word.
      const timestampIsSpeechStart = !(streaming instanceof DeepgramStreaming);
      const send = (channel, data) => {
        if (!win || win.isDestroyed()) {
          debugLogger.error("Meeting segment send failed: window unavailable", {
            channel,
            source,
            winExists: !!win,
          });
          return;
        }
        win.webContents.send(channel, data);
      };

      if (source === "system") {
        const onGatewayReady = () => {
          if (typeof activateGatewayOnlineDiarization === "function") {
            activateGatewayOnlineDiarization();
          }
        };
        streaming.onGatewaySpeakerDiarizationReady = onGatewayReady;
        streaming.onSpeakerIdentification = (event) => {
          if (typeof handleGatewaySpeakerIdentification === "function") {
            handleGatewaySpeakerIdentification(event, win);
          }
        };
        streaming.onSpeakerSummary = (summary) => {
          if (typeof handleGatewaySpeakerSummary === "function") {
            handleGatewaySpeakerSummary(summary);
          }
        };
        if (streaming.gatewaySpeakerDiarizationActive) {
          onGatewayReady();
        }
      }

      streaming.onPartialTranscript = (text) => {
        if (source === "system") {
          send("meeting-transcription-segment", { text, source, type: "partial" });
          const partialCheck = this?._meetingPartialEchoTracker?.onSystemPartial(text);
          if (partialCheck?.shouldClearMicPartial) {
            send("meeting-transcription-segment", { text: "", source: "mic", type: "partial" });
          }
          return;
        }

        if (
          source === "mic" &&
          (meetingEchoLeakDetector.isMicProbablyRenderBleed() ||
            this?._meetingPartialEchoTracker?.onMicPartial(text).suppress)
        ) {
          send("meeting-transcription-segment", { text: "", source, type: "partial" });
          return;
        }

        send("meeting-transcription-segment", { text, source, type: "partial" });
      };
      streaming.onFinalTranscript = (text, timestamp, endTimestamp = null, finalOptions = null) => {
        const segments = streaming.completedSegments;
        const rawSegment = segments.length > 0 ? segments[segments.length - 1] : text;
        const filterDecision = this?._meetingHallucinationGuard
          ? this._meetingHallucinationGuard.evaluateFinal(rawSegment, {
              source,
              startMs: timestamp,
              endMs: endTimestamp,
              timestampIsSpeechStart,
              avgLogprob: finalOptions?.avgLogprob,
              languages: fragmentFilterLanguages(meetingConnectionOptions),
            })
          : { action: "keep", text: rawSegment };
        if (filterDecision.action === "drop") {
          debugLogger.debug("Dropping hallucinated meeting fragment", {
            source,
            reason: filterDecision.reason,
          });
          send("meeting-transcription-segment", { text: "", source, type: "partial" });
          return;
        }
        const latestSegment = filterDecision.text;
        // Sentence offsets only fit the text they were measured on; span-based
        // { text, startOffsetMs/startTime, endOffsetMs/endTime } entries survive outer trim.
        const hasSpanTimings =
          Array.isArray(finalOptions?.sentenceTimings) &&
          finalOptions.sentenceTimings.some(
            (item) =>
              item &&
              (item.startOffsetMs != null ||
                item.endOffsetMs != null ||
                item.startTime != null ||
                item.endTime != null)
          );
        const sentenceTimings =
          Array.isArray(finalOptions?.sentenceTimings) &&
          (latestSegment === rawSegment ||
            (hasSpanTimings && latestSegment.trim() === String(rawSegment || "").trim()))
            ? finalOptions.sentenceTimings
            : null;
        const replaceText = finalOptions?.replaceText ?? null;
        if (replaceText) {
          if (source === "mic") {
            for (let i = meetingPendingMicFinals.length - 1; i >= 0; i--) {
              const entry = meetingPendingMicFinals[i];
              if (
                entry.timestamp === timestamp &&
                (entry.text === replaceText || entry.rawText === replaceText)
              ) {
                entry.text = latestSegment;
                entry.rawText = rawSegment;
                if (endTimestamp !== null) entry.endTimestamp = endTimestamp;
                entry.sentenceTimings = sentenceTimings;
                return;
              }
            }
          }
          for (let i = meetingDiarizationSegments.length - 1; i >= 0; i--) {
            const seg = meetingDiarizationSegments[i];
            if (
              seg.source === source &&
              seg.timestamp === timestamp &&
              (seg.text === replaceText || seg.rawText === replaceText)
            ) {
              const displayedPreviousText = seg.text;
              if (
                source === "mic" &&
                shouldSkipDuplicateMicSegment(
                  latestSegment,
                  timestamp,
                  {
                    likelyRenderBleed: seg.likelyRenderBleed,
                    hasBleedEvidence: seg.hasBleedEvidence,
                    reason: seg.suppressionReason,
                    systemSpeaking: seg.systemSpeaking,
                    recentTextEcho: seg.recentTextEcho,
                  },
                  endTimestamp ?? seg.endTimestamp ?? null
                )
              ) {
                meetingDiarizationSegments.splice(i, 1);
                meetingRetractedMicSegments.push(seg);
                send("meeting-transcription-segment", {
                  text: displayedPreviousText,
                  source: "mic",
                  type: "retract",
                  timestamp,
                });
                return;
              }
              seg.text = latestSegment;
              seg.rawText = rawSegment;
              if (endTimestamp !== null) seg.endTimestamp = endTimestamp;
              if (sentenceTimings) seg.sentenceTimings = sentenceTimings;
              else delete seg.sentenceTimings;
              send("meeting-transcription-segment", {
                text: latestSegment,
                source,
                type: "final",
                timestamp,
                ...(endTimestamp !== null ? { endTimestamp } : {}),
                replaceText: displayedPreviousText,
              });
              if (source === "system") {
                removePendingMicFinalsFor(latestSegment, timestamp, endTimestamp);
                const retracted = removeRacingMicEntriesFor(latestSegment, timestamp, endTimestamp);
                for (const stale of retracted) {
                  send("meeting-transcription-segment", {
                    text: stale.text,
                    source: "mic",
                    type: "retract",
                    timestamp: stale.timestamp,
                  });
                }
              }
              return;
            }
          }
          // Unformatted turn was already suppressed or retracted as echo; do not re-emit.
          return;
        }
        let micSuppression = null;
        let echoesActiveSystemPartial = false;
        if (source === "mic") {
          const partialCheck = this?._meetingPartialEchoTracker?.onMicFinal(latestSegment);
          echoesActiveSystemPartial = Boolean(partialCheck?.echoesActiveSystemPartial);
          micSuppression = shouldSuppressMicTranscriptSegment(
            timestamp,
            endTimestamp ?? Date.now()
          );
          if (micSuppression && this?._meetingPartialEchoTracker?.hasRecentTextEcho()) {
            micSuppression = { ...micSuppression, recentTextEcho: true };
          }
          if (micSuppression.suppress) {
            debugLogger.debug("Suppressing contaminated mic segment", {
              reason: micSuppression.reason,
              averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
              averageResidual: micSuppression.averageResidual?.toFixed(3),
              text: latestSegment.slice(0, 80),
            });
            send("meeting-transcription-segment", { text: "", source, type: "partial" });
            return;
          }
          if (
            shouldSkipDuplicateMicSegment(latestSegment, timestamp, micSuppression, endTimestamp)
          ) {
            this?._meetingPartialEchoTracker?.recordConfirmedTextEcho();
            debugLogger.debug("Skipping duplicate mic segment that matches recent system audio", {
              text: latestSegment.slice(0, 80),
              averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
              averageResidual: micSuppression.averageResidual?.toFixed(3),
            });
            send("meeting-transcription-segment", { text: "", source, type: "partial" });
            return;
          }
        }

        if (source === "system") {
          const partialCheck = this?._meetingPartialEchoTracker?.onSystemFinal(
            latestSegment,
            timestamp,
            endTimestamp
          );
          if (partialCheck?.shouldClearMicPartial) {
            send("meeting-transcription-segment", { text: "", source: "mic", type: "partial" });
          }

          const pending = removePendingMicFinalsFor(latestSegment, timestamp, endTimestamp);
          if (pending.length > 0) {
            this?._meetingPartialEchoTracker?.recordConfirmedTextEcho();
            debugLogger.debug("Dropping buffered mic segments after system transcript arrived", {
              count: pending.length,
              text: latestSegment.slice(0, 80),
            });
          }

          const retracted = removeRacingMicEntriesFor(latestSegment, timestamp, endTimestamp);
          if (retracted.length > 0) {
            this?._meetingPartialEchoTracker?.recordConfirmedTextEcho();
          }
          for (const stale of retracted) {
            send("meeting-transcription-segment", {
              text: stale.text,
              source: "mic",
              type: "retract",
              timestamp: stale.timestamp,
            });
          }
        }

        debugLogger.debug("Meeting segment sending to renderer", {
          source,
          text: latestSegment.slice(0, 80),
          segmentCount: segments.length,
          micCorrelation: micSuppression?.averageCorrelation?.toFixed(3),
          micSuppressionReason: micSuppression?.reason,
          micHasBleedEvidence: micSuppression?.hasBleedEvidence,
          micLikelyRenderBleed: micSuppression?.likelyRenderBleed,
          systemSpeaking: micSuppression?.systemSpeaking,
        });
        if (
          source === "mic" &&
          hasRiskyMicDuplicateProfile(micSuppression, { echoesActiveSystemPartial })
        ) {
          debugLogger.debug("Buffering risky mic segment before renderer commit", {
            text: latestSegment.slice(0, 80),
            holdbackMs: STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS,
            reason: micSuppression?.reason,
            hasBleedEvidence: micSuppression?.hasBleedEvidence,
          });
          send("meeting-transcription-segment", { text: "", source, type: "partial" });
          queuePendingMicFinal({
            text: latestSegment,
            rawText: rawSegment,
            timestamp,
            endTimestamp,
            sentenceTimings,
            micSuppression,
            holdbackMs: STREAMING_RISKY_MIC_SEGMENT_HOLDBACK_MS,
            emit: (entry) =>
              sendMeetingFinalSegment({
                text: entry.text,
                rawText: entry.rawText ?? null,
                source,
                timestamp: entry.timestamp,
                endTimestamp: entry.endTimestamp ?? null,
                sentenceTimings: entry.sentenceTimings ?? null,
                timestampIsSpeechStart,
                micSuppression,
                send,
              }),
          });
          return;
        }

        sendMeetingFinalSegment({
          text: latestSegment,
          rawText: rawSegment,
          source,
          timestamp,
          endTimestamp,
          sentenceTimings,
          timestampIsSpeechStart,
          micSuppression,
          send,
        });
      };
      streaming.onError = (error) => {
        send("meeting-transcription-error", error.message);
      };
      const recoverConnection = async (error, restoreOldOnFailure) => {
        const options = meetingConnectionOptions;
        const current = source === "mic" ? this._meetingMicStreaming : this._meetingSystemStreaming;
        if (meetingConnectionWin !== win || current !== streaming) return;
        let recovered = false;
        // A fatal provider error (refused key, used-up quota) fails every reconnect
        // the same way, and each successful handshake would reset the retry count.
        if (!error?.fatal) {
          try {
            recovered = await reconnectMeetingStreams({
              restoreOldOnFailure,
              failedSource: restoreOldOnFailure ? null : source,
            });
          } catch (reconnectError) {
            debugLogger.error("Meeting stream recovery failed unexpectedly", {
              error: reconnectError.message,
            });
          }
        }
        if (
          !recovered &&
          meetingConnectionWin === win &&
          meetingConnectionOptions === options &&
          !meetingFatalErrorSent
        ) {
          meetingFatalErrorSent = true;
          send(
            "meeting-transcription-fatal-error",
            error?.message || "Meeting transcription connection could not be restored."
          );
        }
      };
      streaming.onConnectionLost = (error) => {
        void recoverConnection(error, false);
      };
      streaming.onSessionExpired = ({ proactive = false } = {}) => {
        void recoverConnection(
          new Error("Meeting transcription session could not be renewed."),
          proactive
        );
      };
    };

    const resetMeetingReconnectAudio = (source = null) => {
      if (source === "mic" || source === "system") {
        meetingReconnectAudioBuffers[source] = [];
        meetingReconnectAudioBytes[source] = 0;
        meetingReconnectReplaySources.delete(source);
        return;
      }
      meetingReconnectAudioBuffers = { mic: [], system: [] };
      meetingReconnectAudioBytes = { mic: 0, system: 0 };
      meetingReconnectReplaySources = new Set();
    };

    const queueMeetingReconnectAudio = (source, buffer, capturedAt = null) => {
      if (!meetingReconnectReplaySources.has(source)) return;
      const copy = Buffer.from(buffer);
      const queue = meetingReconnectAudioBuffers[source];
      // A chunk with no capture time is queued within a third of a second of its
      // capture, and the replay must time it from then rather than from the hand-over.
      queue.push({ buffer: copy, capturedAt: capturedAt ?? Date.now() });
      meetingReconnectAudioBytes[source] += copy.length;
      while (
        meetingReconnectAudioBytes[source] > MEETING_RECONNECT_BUFFER_MAX_BYTES &&
        queue.length > 1
      ) {
        meetingReconnectAudioBytes[source] -= queue.shift().buffer.length;
        meetingTranscriptIncomplete = true;
      }
    };

    // A client that queues what it takes still holds some of it when its session ends
    // unasked. That audio leads the replay, or it would reach no session.
    const requeueUnsentMeetingAudio = (source, streaming) => {
      if (!meetingReconnectReplaySources.has(source)) return;
      for (const { buffer, capturedAt } of streaming?.takeUnsentAudio?.() ?? []) {
        queueMeetingReconnectAudio(source, buffer, capturedAt);
      }
    };

    const replayMeetingReconnectAudio = (source, streaming) => {
      if (!meetingReconnectReplaySources.has(source)) return true;
      const queue = meetingReconnectAudioBuffers[source];
      const replayed = queue.every(({ buffer, capturedAt }) =>
        sendMeetingStreamingAudio(streaming, buffer, capturedAt)
      );
      debugLogger.info("Replayed meeting audio after reconnect", {
        source,
        chunks: queue.length,
        bytes: meetingReconnectAudioBytes[source],
      });
      return replayed;
    };

    const buildGatewaySpeakerDiarizationOptions = () => {
      if (typeof resolveDiarizationEnabled === "function" && !resolveDiarizationEnabled()) {
        return undefined;
      }
      const limit =
        typeof resolveSessionSpeakerLimit === "function" ? resolveSessionSpeakerLimit() : null;
      const streamSeeds = this._meetingSystemStreaming?.getSeedSpeakers?.() || [];
      const fallbackSeeds =
        !streamSeeds.length && typeof getActiveGatewaySeedSpeakers === "function"
          ? getActiveGatewaySeedSpeakers()
          : [];
      const seedSpeakers = streamSeeds.length ? streamSeeds : fallbackSeeds;
      return {
        enabled: true,
        maxSpeakers: limit?.maxSpeakers ?? MAX_SPEAKER_COUNT - 1,
        ...(seedSpeakers.length ? { seedSpeakers } : {}),
      };
    };

    // Labels the socket for field logs and, for system, swaps in the more
    // sensitive threshold (see MEETING_SYSTEM_VAD_THRESHOLD).
    const withMeetingSourceConnectOpts = (connectOpts, source, provider) => {
      const speakerDiarizationOptions =
        source === "system" &&
        provider === "gemini-realtime" &&
        connectOpts.mode !== "byok" &&
        typeof buildGatewaySpeakerDiarizationOptions === "function"
          ? buildGatewaySpeakerDiarizationOptions()
          : undefined;
      return {
        ...connectOpts,
        streamLabel: source,
        ...(provider === "openai-realtime" &&
          connectOpts.mode === "byok" &&
          isOpenAiLiveTranscribeModel(connectOpts.model) && { manualMeetingTurns: true }),
        ...(source === "system" ? { vadThreshold: MEETING_SYSTEM_VAD_THRESHOLD } : {}),
        ...(speakerDiarizationOptions ? { speakerDiarizationOptions } : {}),
      };
    };

    const reconnectMeetingStreams = ({
      restoreOldOnFailure = false,
      failedSource = null,
      planned = false,
      _followUp = false,
    } = {}) => {
      if (meetingReconnectPromise) {
        if (typeof meetingReconnectReplaySources !== "undefined") {
          if (failedSource !== "system" && !this._meetingMicStreaming?.isConnected) {
            meetingReconnectReplaySources.add("mic");
            requeueUnsentMeetingAudio("mic", this._meetingMicStreaming);
          }
          if (
            failedSource !== "mic" &&
            this._meetingSystemStreaming &&
            !this._meetingSystemStreaming.isConnected
          ) {
            meetingReconnectReplaySources.add("system");
            requeueUnsentMeetingAudio("system", this._meetingSystemStreaming);
          }
        }
        const inFlight = meetingReconnectPromise;
        return inFlight.then((ok) => {
          if (
            !ok ||
            !meetingConnectionOptions ||
            !meetingConnectionWin ||
            meetingConnectionWin.isDestroyed()
          ) {
            return ok;
          }
          const micStillDown = failedSource !== "system" && !this._meetingMicStreaming?.isConnected;
          const systemStillDown =
            failedSource !== "mic" &&
            !!this._meetingSystemStreaming &&
            !this._meetingSystemStreaming.isConnected;
          if (micStillDown || systemStillDown) {
            return reconnectMeetingStreams({
              restoreOldOnFailure,
              failedSource,
              _followUp: true,
            });
          }
          return true;
        });
      }

      const pending = (async () => {
        if (meetingLocalMode) return false;

        const options = meetingConnectionOptions;
        const win = meetingConnectionWin;
        if (!options || !win || win.isDestroyed()) {
          debugLogger.error("Cannot reconnect meeting streams: missing connection context");
          return false;
        }

        // A reconnect clears the count only once its sockets have stayed up: a provider
        // that accepts every handshake and then fails again would otherwise reconnect forever.
        if (
          meetingReconnectedAt &&
          Date.now() - meetingReconnectedAt >= MEETING_RECONNECT_STABLE_MS
        ) {
          meetingReconnectCount = 0;
          meetingReconnectedAt = 0;
          this._meetingReconnectFollowUpCount = 0;
        }
        if (planned) {
          // Nothing dropped, so it uses up none of the allowance for drops.
          debugLogger.debug("Reconnecting meeting streams for a new speaker limit");
        } else if (!_followUp) {
          this._meetingReconnectFollowUpCount = 0;
          if (meetingReconnectCount >= MAX_MEETING_RECONNECTS) {
            debugLogger.error("Meeting reconnect limit reached", { count: meetingReconnectCount });
            return false;
          }
          meetingReconnectCount++;
        } else {
          const followUps = (this._meetingReconnectFollowUpCount || 0) + 1;
          this._meetingReconnectFollowUpCount = followUps;
          if (followUps > 1) {
            if (meetingReconnectCount >= MAX_MEETING_RECONNECTS) {
              debugLogger.error("Meeting reconnect limit reached", {
                count: meetingReconnectCount,
              });
              return false;
            }
            meetingReconnectCount++;
          }
        }

        const oldMic = this._meetingMicStreaming;
        const oldSystem = this._meetingSystemStreaming;
        // When only one track dropped unexpectedly and its sibling socket is still
        // healthy, reconnect ONLY the dropped track so we don't disrupt healthy speech.
        const reconnectMic = failedSource === "system" ? !oldMic?.isConnected : true;
        const reconnectSystem =
          !!oldSystem && (failedSource === "mic" ? !oldSystem.isConnected : true);
        meetingReconnectReplaySources = new Set([
          ...(reconnectMic && !oldMic?.isConnected ? ["mic"] : []),
          ...(reconnectSystem && oldSystem && !oldSystem.isConnected ? ["system"] : []),
        ]);
        if (reconnectMic) requeueUnsentMeetingAudio("mic", oldMic);
        if (reconnectSystem) requeueUnsentMeetingAudio("system", oldSystem);
        let newMic = null;
        let newSystem = null;
        const discardReplacements = () => {
          newMic?.disconnect({ commit: false }).catch(() => {});
          newSystem?.disconnect({ commit: false }).catch(() => {});
        };
        const isCurrent = () => {
          if (
            cancelMeetingReconnect !== discardReplacements ||
            meetingConnectionOptions !== options ||
            meetingConnectionWin !== win
          )
            return false;
          if (
            options.provider === "sarvam-realtime" &&
            meetingConnectionKey !== getMeetingConnectionKey(options)
          ) {
            this._stopMeetingForPolicy("sarvamCredentialChanged", undefined, "error");
            return false;
          }
          return true;
        };
        cancelMeetingReconnect = discardReplacements;

        try {
          const tokenEvent = { sender: win.webContents };
          const retryOnSyncedGeneration = async (fn) => {
            const startedGeneration = options.managedContext?.generation;
            try {
              return await fn();
            } catch (error) {
              if (
                options.provider === "enterprise-realtime" &&
                (error?.code === "AUTH_CONTEXT_CHANGED" ||
                  error?.code === "MANAGED_CONFIG_CHANGED") &&
                options.managedContext?.generation !== startedGeneration &&
                isCurrent()
              ) {
                return await fn();
              }
              throw error;
            }
          };
          const currentOptions = await retryOnSyncedGeneration(async () => {
            const resolved = await resolveEnterpriseMeetingOptions(tokenEvent, options);
            if (
              options.provider === "enterprise-realtime" &&
              resolved.provider === "enterprise-realtime" &&
              getMeetingConnectionKey(resolved) !== getMeetingConnectionKey(options) &&
              resolved.managedContext?.generation !== options.managedContext?.generation &&
              isCurrent()
            ) {
              return await resolveEnterpriseMeetingOptions(tokenEvent, options);
            }
            return resolved;
          });
          if (!isCurrent()) return true;
          if (getMeetingConnectionKey(currentOptions) !== getMeetingConnectionKey(options)) {
            this._stopMeetingForPolicy();
            return true;
          }
          const StreamingClass = getMeetingStreamingClient(options.provider);
          if (reconnectMic) {
            newMic = new StreamingClass();
            attachMeetingStreamingHandlers(newMic, win, "mic");
          }
          if (reconnectSystem) {
            newSystem = new StreamingClass();
            attachMeetingStreamingHandlers(newSystem, win, "system");
          }

          debugLogger.info("Reconnecting meeting streams", {
            attempt: meetingReconnectCount,
            maxAttempts: MAX_MEETING_RECONNECTS,
            tracks: [...(reconnectMic ? ["mic"] : []), ...(reconnectSystem ? ["system"] : [])],
          });

          let connectOptsGeneration = options.managedContext?.generation;
          const connectOpts = {
            model: options.model,
            language: options.language,
            mode: options.mode,
            preconfigured: options.mode !== "byok",
            environment: options.environment,
            tenant: options.tenant,
            keyterms: options.keyterms,
            sarvamMode: options.sarvamMode,
            sampleRate: MEETING_STREAM_SAMPLE_RATE,
            inputSampleRate: MEETING_STREAM_SAMPLE_RATE,
            meetingMode: true,
            includeLogprobs: options.provider === "openai-realtime",
            enableContextPruning: options.provider === "openai-realtime",
            prompt:
              options.provider === "openai-realtime" &&
              Array.isArray(options.keyterms) &&
              options.keyterms.length > 0
                ? options.keyterms.slice(0, 100).join(", ").slice(0, 2000)
                : undefined,
            ...(await retryOnSyncedGeneration(() =>
              enterpriseMeetingConnectOptions(tokenEvent, options)
            )),
          };

          if (!isCurrent()) return true;
          const streamsToConnect = [
            ...(newMic ? [{ streaming: newMic, source: "mic" }] : []),
            ...(newSystem ? [{ streaming: newSystem, source: "system" }] : []),
          ];
          let pairs;
          if (streamsToConnect.length === 2) {
            const secrets = await retryOnSyncedGeneration(() =>
              fetchRealtimeToken(tokenEvent, { ...options, purpose: "meeting" }, { streams: 2 })
            );
            pairs = [
              { ...streamsToConnect[0], secret: secrets[0] },
              { ...streamsToConnect[1], secret: secrets[1] },
            ];
          } else {
            pairs = [
              {
                ...streamsToConnect[0],
                secret: await retryOnSyncedGeneration(() =>
                  fetchRealtimeToken(tokenEvent, {
                    ...options,
                    purpose: "meeting",
                    channel: streamsToConnect[0].source,
                  })
                ),
              },
            ];
          }

          if (!isCurrent()) return true;
          if (
            options.provider === "enterprise-realtime" &&
            options.managedContext?.generation !== connectOptsGeneration
          ) {
            connectOptsGeneration = options.managedContext?.generation;
            Object.assign(
              connectOpts,
              await retryOnSyncedGeneration(() =>
                enterpriseMeetingConnectOptions(tokenEvent, options)
              )
            );
            if (!isCurrent()) return true;
          }
          await Promise.all(
            pairs.map(({ streaming, secret, source }) =>
              streaming.connect({
                ...(secret && typeof secret === "object"
                  ? {
                      apiKey: secret.token,
                      token: secret.token,
                      gatewayUrl: secret.gatewayUrl || secret.websocketUrl,
                      websocketUrl: secret.gatewayUrl || secret.websocketUrl,
                      resolvedModel: secret.model,
                      targetLanguage: secret.targetLanguage,
                      omitLanguage: secret.omitLanguage,
                    }
                  : { apiKey: secret, token: secret }),
                ...withMeetingSourceConnectOpts(connectOpts, source, options.provider),
              })
            )
          );

          if (!isCurrent()) {
            discardReplacements();
            return true;
          }
          assertMeetingAllowed();
          if (pairs.some(({ streaming }) => !streaming.isConnected)) {
            throw new Error("Meeting transcription connection closed during reconnect.");
          }

          const replayedMic = !newMic || replayMeetingReconnectAudio("mic", newMic);
          const replayedSystem = !newSystem || replayMeetingReconnectAudio("system", newSystem);
          if (!replayedMic || !replayedSystem) {
            throw new Error("Meeting audio could not be restored after reconnect.");
          }
          if (newMic) {
            this._meetingMicStreaming = newMic;
            drainMeetingStream(oldMic);
          }
          if (newSystem) {
            this._meetingSystemStreaming = newSystem;
            drainMeetingStream(oldSystem);
          }
          const siblingPendingReplay =
            (newMic &&
              !newSystem &&
              this._meetingSystemStreaming &&
              !this._meetingSystemStreaming.isConnected) ||
            (newSystem && !newMic && !this._meetingMicStreaming?.isConnected);
          if (siblingPendingReplay) {
            resetMeetingReconnectAudio(newMic ? "mic" : "system");
          } else {
            resetMeetingReconnectAudio();
          }
          meetingConnectionKey = getMeetingConnectionKey(options);

          debugLogger.info("Meeting streams reconnected", { attempt: meetingReconnectCount });
          meetingReconnectedAt = Date.now();
          return true;
        } catch (error) {
          discardReplacements();
          if (!isCurrent()) return true;
          debugLogger.error("Meeting stream reconnect failed", {
            error: error.message,
            attempt: meetingReconnectCount,
          });
          if (isAudioPolicyRefusal(error)) {
            this._stopMeetingForPolicy(error.code);
            return true;
          }

          const canRestoreOld =
            restoreOldOnFailure &&
            !(
              options.provider === "enterprise-realtime" &&
              [
                "PROVIDER_POLICY_CONFLICT",
                "POLICY_UNRESOLVABLE",
                "MANAGED_CONFIG_CHANGED",
              ].includes(error.code)
            ) &&
            (!reconnectMic || !!oldMic?.isConnected) &&
            (!reconnectSystem || !oldSystem || oldSystem.isConnected);
          if (canRestoreOld) {
            this._meetingMicStreaming = oldMic;
            this._meetingSystemStreaming = oldSystem;
          } else {
            if (reconnectMic) {
              drainMeetingStream(oldMic);
              this._meetingMicStreaming = null;
            }
            if (reconnectSystem) {
              drainMeetingStream(oldSystem);
              this._meetingSystemStreaming = null;
            }
            if (!this._meetingMicStreaming && !this._meetingSystemStreaming) {
              meetingConnectionKey = null;
            }
          }
          if (meetingReconnectAudioBytes.mic || meetingReconnectAudioBytes.system) {
            meetingTranscriptIncomplete = true;
          }
          resetMeetingReconnectAudio();
          // A planned one that kept the old socket lost nothing worth reporting.
          if (!win.isDestroyed() && !(planned && canRestoreOld)) {
            // A renewal refused for the session gets a sentinel the renderer explains,
            // instead of the API's bare "Invalid session" (#2427).
            win.webContents.send(
              "meeting-transcription-error",
              isSignInRefusal(error) ? "signInExpired" : error.message
            );
          }
          return canRestoreOld;
        } finally {
          if (cancelMeetingReconnect === discardReplacements) cancelMeetingReconnect = null;
        }
      })();

      const tracked = pending.finally(() => {
        if (meetingReconnectPromise === tracked) meetingReconnectPromise = null;
      });
      meetingReconnectPromise = tracked;
      return tracked;
    };

    // OpenWhispr Cloud takes the speaker limit only as the system track connects, so a
    // changed one needs a new connection, seeded with the voices heard so far. Waits for
    // the last of a run of stepper presses.
    const GATEWAY_LIMIT_SETTLE_MS = 1000;
    let gatewayLimitTimer = null;
    this._applyGatewaySpeakerLimit = () => {
      clearTimeout(gatewayLimitTimer);
      gatewayLimitTimer = setTimeout(async () => {
        // A reconnect under way may have read the limit before it changed.
        await meetingReconnectPromise?.catch(() => {});
        const sentLimit = this._meetingSystemStreaming?.speakerDiarizationOptions?.maxSpeakers;
        if (
          !meetingConnectionWin ||
          !this._gatewayOnlineDiarizationActive ||
          !resolveDiarizationEnabled() ||
          sentLimit == null ||
          sentLimit === resolveSessionSpeakerLimit().maxSpeakers
        ) {
          return;
        }
        await reconnectMeetingStreams({
          restoreOldOnFailure: true,
          failedSource: "system",
          planned: true,
        });
      }, GATEWAY_LIMIT_SETTLE_MS);
    };

    // Runs inside a start the policy already allowed, or a live meeting.
    const assertMeetingAllowed = () => {
      const denied = this._audioFeaturePolicy.activeFailure("meeting");
      if (denied) throw Object.assign(new Error(denied.error), { code: denied.code });
      const attendeeRefusal = this._meetingAdmission?.activeRefusal();
      if (attendeeRefusal)
        throw Object.assign(new Error(attendeeRefusal), { code: attendeeRefusal });
      if (this._activeLocalMeetingLease)
        this._localModelPolicy.assertCurrent(this._activeLocalMeetingLease);
    };

    const assertMeetingCredential = (options, startingKey) => {
      if (
        options.provider === "sarvam-realtime" &&
        getMeetingConnectionKey(options) !== startingKey
      ) {
        throw changedSarvamCredential();
      }
    };

    const resolveEnterpriseMeetingOptions = async (event, options) => {
      if (options.provider === "local" && options.localModel == null) {
        options = { ...options, localModel: resolveMeetingLocalModel(options) };
      }
      const policy = this.effectivePolicyManager.getCurrent();
      const state = productPolicyState(policy, app.getVersion());
      if (state.status === "error" || (policy.localOnly && options.provider !== "local")) {
        throw Object.assign(new Error(policyBlockedMessage(policy)), {
          code: "DEVICE_POLICY_BLOCKED",
        });
      }
      const {
        isTranscriptionSelectionAllowed,
        isModeAllowedByPolicy,
      } = require("../stores/policyRules.ts");
      const selection = realtimeSelection(options);
      // The local model gate checks a local meeting's model.
      const allowed =
        selection.mode === "enterprise" || selection.mode === "local"
          ? isModeAllowedByPolicy(state, "transcription", selection.mode)
          : isTranscriptionSelectionAllowed(state, selection);
      if (!allowed)
        throw Object.assign(new Error(i18nMain.t("common.managedPolicyConflict")), {
          code: "DEVICE_POLICY_BLOCKED",
        });
      if (policy.localOnly) return options;
      const request = await getEnterpriseAudioRequest(
        event,
        options.managedContext ?? options.enterpriseIdentity,
        options.provider === "enterprise-realtime" || options.managedContext ? "load" : "personal"
      );
      if (!request) {
        if (options.provider === "enterprise-realtime" || options.managedContext)
          throw Object.assign(new Error("Enterprise audio configuration is unavailable"), {
            code: "MANAGED_CONFIG_CHANGED",
            messageKey: "common.managedConfigUnavailable",
          });
        this._activeEnterpriseAudioMeeting = false;
        return options;
      }
      if (!options.managedContext && options.enterpriseSetupMode === "manual")
        request.setupMode = "manual";
      const runtime = await this.enterpriseAudioRuntime.resolve(request, "realtime");
      this._activeEnterpriseAudioMeeting = Boolean(runtime);
      if (!runtime) return options;
      return {
        ...options,
        provider: "enterprise-realtime",
        mode: "enterprise",
        model: runtime.model,
        managedContext: {
          accountId: request.accountId,
          workspaceId: request.workspaceId,
          authGeneration: request.expectedAuthGeneration,
          setupMode: request.setupMode,
          inferenceScope: "transcription",
          operation: "realtime",
          provider: runtime.provider,
          generation: runtime.generation,
          providerVersion: runtime.providerVersion,
        },
        enterpriseConnection: {
          endpoint: runtime.endpoint,
          protocol: runtime.protocol,
          generation: runtime.generation,
          credentialGeneration: runtime.credentialGeneration,
        },
      };
    };
    const assertLocalMeetingModelInstalled = ({ localModel, localProvider }) => {
      const manager = isSherpaLocalProvider(localProvider)
        ? this.parakeetManager
        : this.whisperManager;
      try {
        if (manager.isModelDownloaded(localModel)) return;
      } catch (cause) {
        throw Object.assign(
          new Error(`Could not check local meeting model "${localModel}"`, { cause }),
          {
            code: "MEETING_LOCAL_MODEL_CHECK_FAILED",
          }
        );
      }
      throw Object.assign(new Error(`Local meeting model "${localModel}" is not installed`), {
        code: "MEETING_LOCAL_MODEL_MISSING",
      });
    };
    const acquireLocalMeetingLease = async (options) => {
      const lease = await this._localModelPolicy?.authorize("transcription", options.localModel);
      try {
        if (lease) this._localModelPolicy.assertCurrent(lease);
        assertLocalMeetingModelInstalled(options);
        return lease;
      } catch (error) {
        if (lease) this._localModelPolicy.release(lease);
        throw error;
      }
    };
    const enterpriseMeetingConnectOptions = async (event, options) => {
      if (options.provider !== "enterprise-realtime") return {};
      const runtime = await this.enterpriseAudioRuntime.resolve(
        await getEnterpriseAudioRequest(event, options.managedContext),
        "realtime"
      );
      const context = options.managedContext;
      if (
        !runtime ||
        runtime.generation !== context?.generation ||
        runtime.providerVersion !== context?.providerVersion ||
        runtime.provider !== context?.provider
      )
        throw Object.assign(new Error("Enterprise audio configuration changed"), {
          code: "MANAGED_CONFIG_CHANGED",
        });
      return {
        preconfigured: false,
        protocol: runtime.protocol,
        inputRate: runtime.section.sampleRate,
        connectTimeoutMs: runtime.network.connectTimeoutMs,
        sessionMaxMs: runtime.network.sessionMaxMs,
        idleTimeoutMs: runtime.network.idleTimeoutMs,
        createSocket: (socketSignal) => runtime.createSocket(socketSignal),
      };
    };
    const fetchRealtimeToken = async (event, options, { streams, signal } = {}) => {
      if (options.purpose === "meeting") assertMeetingAllowed();
      if (options.provider === "enterprise-realtime") {
        assertMeetingProductAllowed(options);
        await enterpriseMeetingConnectOptions(event, options);
        assertMeetingProductAllowed(options);
        assertMeetingAllowed();
        return streams
          ? Array.from({ length: streams }, () => "enterprise-device-credential")
          : "enterprise-device-credential";
      }
      const postServerToken = createServerTokenPoster({
        getApiUrl,
        getAuthHeader: () => getAuthHeader(event),
        proxyFetch,
        withPolicyHeaders,
        classifyAndLog,
      });

      const token = await fetchRealtimeTokenForProvider(
        options.provider,
        {
          environmentManager: this.environmentManager,
          proxyFetch,
          postServerToken,
          mintCortiToken: (tokenOptions, tokenSignal) =>
            this._mintStoredCortiToken(tokenOptions, tokenSignal),
        },
        options,
        { streams, signal }
      ).catch((error) => {
        this._audioFeaturePolicy.refreshOnRefusal(event, error);
        // Turning local-only aborts the request in flight; that is the refusal, not the network.
        assertMeetingProductAllowed(options);
        throw error;
      });
      assertMeetingProductAllowed(options);
      if (options.purpose === "meeting") assertMeetingAllowed();
      return token;
    };
    // The device policy can turn local-only (or drop the provider) at any moment,
    // including while a meeting's sockets are still connecting.
    const assertMeetingProductAllowed = (options) => {
      const effective = this.effectivePolicyManager.getCurrent();
      if (
        (options?.provider !== "local" && effective.localOnly) ||
        !productOperationAllowed(effective, app.getVersion(), "meeting-transcription", [options])
      )
        throw Object.assign(new Error(policyBlockedMessage(effective)), {
          code: "DEVICE_POLICY_BLOCKED",
        });
    };

    const getMeetingSystemAudioCapabilityMode = () => {
      if (this.audioTapManager?.isSupported()) return "native";
      if (process.platform === "win32") return "loopback";
      if (process.platform === "linux") return "loopback";
      return "unsupported";
    };

    const getMeetingSystemAudioMode = () => getMeetingSystemAudioCapabilityMode();

    const getMeetingSystemAudioPlan = async ({ refreshWindowsCapability = false } = {}) => {
      const mode = getMeetingSystemAudioMode();
      if (mode === "unsupported") {
        return { mode, strategy: "unsupported" };
      }

      if (mode === "native") {
        return { mode, strategy: "native" };
      }

      if (process.platform === "linux") {
        const linuxAccess = await getLinuxSystemAudioAccess();
        return {
          mode: linuxAccess.mode,
          strategy: linuxAccess.strategy || "unsupported",
        };
      }

      if (process.platform === "win32") {
        const windowsAccess = await getWindowsSystemAudioAccess({
          refreshCapability: refreshWindowsCapability,
        });
        return { mode: windowsAccess.mode, strategy: windowsAccess.strategy };
      }

      // Unreachable today (loopback implies win32 or linux, both handled
      // above), but callers destructure the result, so never return undefined.
      return { mode, strategy: "unsupported" };
    };

    const isMeetingStreamingConnected = (systemAudioMode = getMeetingSystemAudioCapabilityMode()) =>
      !!this._meetingMicStreaming?.isConnected &&
      (systemAudioMode === "unsupported" || !!this._meetingSystemStreaming?.isConnected);

    // `signal` ends a prepare whose account went away: it must not leave warm
    // connections minted for that account behind for the next one to reuse.
    const connectRealtimeStreaming = async (event, options, signal, startingKey) => {
      signal.throwIfAborted();
      // Read before the key is, so a save during the token fetch marks these connections stale.
      const connectionKey = getMeetingConnectionKey(options);
      const StreamingClass = getMeetingStreamingClient(options.provider);
      const previousStreams = [this._meetingMicStreaming, this._meetingSystemStreaming];
      this._meetingMicStreaming = null;
      this._meetingSystemStreaming = null;
      meetingConnectionKey = null;
      meetingPreparedSessionId = null;
      await Promise.all(
        previousStreams
          .filter((stream) => stream?.isConnected)
          .map((stream) => stream.disconnect({ commit: false }).catch(() => {}))
      );
      signal.throwIfAborted();
      meetingConnectionOptions = options;
      const win = BrowserWindow.fromWebContents(event.sender);

      const connectOpts = {
        model: options.model,
        language: options.language,
        mode: options.mode,
        preconfigured: options.mode !== "byok",
        environment: options.environment,
        tenant: options.tenant,
        keyterms: options.keyterms,
        sarvamMode: options.sarvamMode,
        sampleRate: MEETING_STREAM_SAMPLE_RATE,
        inputSampleRate: MEETING_STREAM_SAMPLE_RATE,
        meetingMode: true,
        includeLogprobs: options.provider === "openai-realtime",
        enableContextPruning: options.provider === "openai-realtime",
        prompt:
          options.provider === "openai-realtime" &&
          Array.isArray(options.keyterms) &&
          options.keyterms.length > 0
            ? options.keyterms.slice(0, 100).join(", ").slice(0, 2000)
            : undefined,
        ...(await enterpriseMeetingConnectOptions(event, options)),
      };
      const { mode: systemAudioMode } = await getMeetingSystemAudioPlan();
      signal.throwIfAborted();
      assertMeetingCredential(options, startingKey);
      let pairs;
      if (systemAudioMode !== "unsupported") {
        const secrets = await fetchRealtimeToken(
          event,
          { ...options, purpose: "meeting" },
          { streams: 2, signal }
        );
        pairs = [
          { ref: "_meetingMicStreaming", secret: secrets[0], source: "mic" },
          { ref: "_meetingSystemStreaming", secret: secrets[1], source: "system" },
        ];
      } else {
        pairs = [
          {
            ref: "_meetingMicStreaming",
            secret: await fetchRealtimeToken(event, { ...options, purpose: "meeting" }, { signal }),
            source: "mic",
          },
        ];
      }
      signal.throwIfAborted();
      assertMeetingCredential(options, startingKey);
      // Publish both tracks together. A late close from a failed warmup must
      // never disconnect a replacement or launch live-session recovery.
      const tracks = pairs.map((pair) => ({
        ...pair,
        stream: new StreamingClass(),
        failure: null,
        lastError: null,
      }));
      const cancelled = Promise.withResolvers();
      const abort = () => cancelled.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      // Until publication, a track that fails (a fatal provider error after it
      // is ready, a dropped socket) reports here: its sibling may still be
      // connecting, and the real handlers must not see a track that never went live.
      const trackFailed = Promise.withResolvers();
      trackFailed.promise.catch(() => {});
      for (const track of tracks) {
        const fail = (error) => {
          if (track.failure) return;
          track.failure =
            error ?? new Error("Meeting transcription connection lost during startup.");
          trackFailed.reject(startupTrackError(track));
        };
        track.stream.onConnectionLost = fail;
        track.stream.onSessionExpired = () =>
          fail(new Error("Meeting transcription session ended during startup."));
        track.stream.onError = (error) => {
          if (error?.fatal) fail(error);
          else track.lastError ??= error;
        };
      }
      try {
        const connected = Promise.all(
          tracks.map(({ stream, secret, source }) =>
            stream.connect({
              ...(secret && typeof secret === "object"
                ? {
                    apiKey: secret.token,
                    token: secret.token,
                    gatewayUrl: secret.gatewayUrl || secret.websocketUrl,
                    websocketUrl: secret.gatewayUrl || secret.websocketUrl,
                    resolvedModel: secret.model,
                    targetLanguage: secret.targetLanguage,
                    omitLanguage: secret.omitLanguage,
                  }
                : { apiKey: secret, token: secret }),
              ...withMeetingSourceConnectOpts(connectOpts, source, options.provider),
            })
          )
        );
        await Promise.race([connected, cancelled.promise, trackFailed.promise]);
        assertMeetingAllowed();
        assertMeetingProductAllowed(options);
        signal.throwIfAborted();
        assertMeetingCredential(options, startingKey);
        const failedTrack = tracks.find(({ failure, stream }) => failure || !stream.isConnected);
        if (failedTrack) throw startupTrackError(failedTrack);
        for (const { ref, source, stream } of tracks) {
          this[ref] = stream;
          attachMeetingStreamingHandlers(stream, win, source);
        }
        meetingConnectionKey = connectionKey;
      } catch (error) {
        await Promise.all(
          tracks.map(({ stream }) => stream.disconnect({ commit: false }).catch(() => {}))
        );
        throw error;
      } finally {
        signal.removeEventListener("abort", abort);
      }

      return win;
    };
    // What a track that failed before publication reports: its own error when
    // that names the failure (fatal or not, so a refused key is never retried),
    // else a dropped connection that a fresh attempt may get past.
    const startupTrackError = ({ failure, lastError }) => {
      if (
        failure &&
        (failure.fatal ||
          isTransientMeetingConnectionError(failure) ||
          (typeof failure.code === "string" && failure.code))
      )
        return failure;
      if (lastError) return lastError;
      const closeMatch = /\(code: (\d+)\)/.exec(failure?.message || "");
      const closeCode = closeMatch ? Number(closeMatch[1]) : null;
      if (
        closeCode !== null &&
        closeCode !== 1006 &&
        closeCode !== 1011 &&
        closeCode !== 1012 &&
        closeCode !== 1013
      ) {
        return failure;
      }
      return Object.assign(
        new Error(
          "Meeting transcription connection closed during startup.",
          failure ? { cause: failure } : undefined
        ),
        {
          networkCode:
            closeCode === 1012 || closeCode === 1013 ? "UPSTREAM_UNAVAILABLE" : "ECONNRESET",
        }
      );
    };

    // System audio captured in main (the macOS tap, the Windows and Linux
    // helpers) arrives on its own schedule, unsynchronized with the renderer's
    // mic, so mic chunks wait for that reference before echo analysis. Each
    // waits only as long as its reference lags: the echo detector searches
    // 500 ms back, and every millisecond held comes out of what's left for
    // speaker latency.
    const MEETING_MIC_REFERENCE_ALIGNMENT_MS = {
      native: 320,
      // The Windows helper writes MIX_DELAY_MS (120 ms) behind real time, plus
      // up to one poll and the pipe; keep in step with windows-system-audio-helper.c.
      "wasapi-loopback": 160,
      "pipewire-loopback": 100,
    };
    // Only a reference chunk received this recently holds the mic, so a capture
    // that stopped or went idle doesn't delay it.
    const MEETING_MIC_REFERENCE_RECENT_MS = 1000;
    const MEETING_STARTUP_WARMUP_MS = 1500;
    const MEETING_MIC_BLEED_LOOKBACK_MS = 500;
    // Longest a start can hold mic audio: the enterprise connect timeout and then some.
    const MEETING_STARTUP_AUDIO_MAX_AGE_MS = 180_000;
    const MEETING_MIC_STATS_LOG_LIMIT = 200;
    const MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS = 45000;
    const MEETING_SYSTEM_AUDIO_TICK_MS = 2000;
    let meetingMicStatsLogCount = 0;
    let meetingSystemAudioStrategy = null;
    let meetingSystemChunkReceivedAt = null;
    let meetingSystemAudioSilenceTimer = null;
    let meetingSystemAudioTicker = null;
    let meetingSystemAudioWatchdogWin = null;

    const meetingSystemAudioWatchdog = createMeetingSystemAudioWatchdog({
      onResumed: () => {
        const win = meetingSystemAudioWatchdogWin;
        if (win && !win.isDestroyed()) {
          win.webContents.send("meeting-system-audio-resumed");
        }
      },
      onInterrupted: (payload) => {
        // debugLogger.error flattens its arguments into one string, dropping
        // both the meta and the scope, so the give-up event would vanish from a
        // log filtered on "meeting", the one filter used to triage this bug.
        if (payload.recovering) {
          debugLogger.warn("Meeting system audio interrupted, restarting", payload, "meeting");
        } else {
          debugLogger.warn("Meeting system audio capture gave up", payload, "meeting");
        }
        const win = meetingSystemAudioWatchdogWin;
        if (win && !win.isDestroyed()) {
          win.webContents.send("meeting-system-audio-interrupted", payload);
        }
      },
    });
    let meetingStartedAt = null;
    let meetingSendCounts = { mic: 0, system: 0 };
    const meetingEchoLeakDetector = new MeetingEchoLeakDetector({
      oldestPendingAudioAt: () => oldestPendingLocalAudio(),
    });
    this._meetingHallucinationGuard = createMeetingHallucinationGuard();
    this._meetingPartialEchoTracker = createMeetingPartialEchoTracker({
      getRecentSystemSegments: () =>
        meetingDiarizationSegments.filter(
          (candidate) =>
            candidate.source === "system" && candidate.timestamp != null && candidate.text
        ),
      isRecentBleed: (now) => !!meetingEchoLeakDetector.hasRecentBleed?.(now),
      isRecentTextEcho: (now) => !!meetingEchoLeakDetector.hasRecentTextEcho?.(now),
      onConfirmedTextEcho: (now) => meetingEchoLeakDetector.recordConfirmedTextEcho?.(now),
    });
    let meetingReconnectPromise = null;
    let cancelMeetingReconnect = null;
    const drainingMeetingStreams = new Map();
    let meetingFatalErrorSent = false;
    let meetingReconnectCount = 0;
    let meetingReconnectedAt = 0;
    const MAX_MEETING_RECONNECTS = 5;
    const MEETING_RECONNECT_STABLE_MS = 10000;
    const MEETING_STOP_REPLAY_TIMEOUT_MS = 5000;
    let meetingConnectionOptions = null;
    this.getMeetingTranscriptionOptions = () => meetingConnectionOptions;
    let meetingConnectionWin = null;
    let meetingConnectionKey = null;
    let meetingPreparedSessionId = null;
    let policyMeetingStop = null;
    let meetingReconnectAudioBuffers = { mic: [], system: [] };
    let meetingReconnectAudioBytes = { mic: 0, system: 0 };
    let meetingReconnectReplaySources = new Set();
    let meetingTranscriptIncomplete = false;

    const fs = require("fs");
    let meetingDiarizationStream = null;
    let meetingDiarizationStartedAt = null;
    let meetingDiarizationOpenFailed = false;
    let meetingDiarizationShuttingDown = false;
    // Parallel raw mic capture so an in-person session (no audible system
    // audio) can be diarized; dropped as soon as the session proves to be a call.
    let meetingMicDiarizationStream = null;
    let meetingMicDiarizationStartedAt = null;
    let meetingMicDiarizationOpenFailed = false;
    let meetingSystemAudioHeard = false;
    let meetingAnySystemAudioHeard = false;
    const meetingSystemAudioHandover = createMeetingSystemAudioHandover();
    const meetingSustainedSystemAudio = createSustainedSystemAudioDetector();
    let meetingDiarizationSegments = [];
    // Epoch-ms live identifications from the last couple of minutes, kept so rows
    // stored after their window fired can still be labelled.
    let meetingLiveIdentifications = [];
    let meetingRetractedMicSegments = [];
    let meetingLiveSpeakerActive = false;
    let meetingLiveSpeakerTarget = null;
    let meetingLiveSpeakerState = null;
    let meetingLiveSpeakerStartedAt = null;
    let meetingReclusterTimer = null;
    this._gatewayOnlineDiarizationActive = false;
    let meetingGatewayDiarizationEnabled = true;
    const meetingGatewaySpeakerIdMap = new Map();
    const meetingGatewaySpeakerEmbeddings = new Map();
    const meetingGatewaySpeakerNames = new Map();
    const meetingGatewaySpeakerProfiles = new Map();
    const meetingGatewaySpeakerNoteIds = new Map();
    const meetingGatewaySpeakerDurations = new Map();
    let meetingGatewayTurns = [];

    let meetingLocalMode = false;
    let meetingLocalBuffers = { mic: [], system: [] };
    let meetingLocalTimer = null;
    let meetingLocalWin = null;
    let meetingLocalTranscript = "";
    let meetingLocalProvider = null;
    let meetingLocalModel = null;
    let meetingLocalLanguage = null;
    // A self-hosted meeting runs the local chunk loop but posts each chunk to its
    // server: { route, options, abort, retried, reportedCode } for the session.
    let meetingSelfHostedConfig = null;
    // The pass that is transcribing buffered audio, if any. Stop and rollback
    // await it: a pass that finished after the reset would push its finals into
    // the next session and send them to no window.
    let meetingLocalTranscribePromise = null;
    const decodingLocalAudioStart = { mic: null, system: null };
    let meetingPendingMicChunks = [];
    let meetingPendingAnalysisMicChunks = [];
    let meetingPendingMicFinals = [];
    let meetingPendingMicFinalTimer = null;
    let meetingAecEnabled = false;
    let meetingOneOnOneAttendee = null;
    let meetingOneOnOneProfileBound = false;
    // The remote voice taken for the 1-on-1 attendee: { speakerId, embedding }.
    let meetingOneOnOneLink = null;
    let meetingOneOnOneConfirmedTurns = 0;
    let meetingOneOnOneConfirmedSeconds = 0;
    let meetingNoteId = null;
    // First speaker index this session may mint; past a resumed note's ids.
    let meetingSpeakerIndexBase = 0;

    const AD_HOC_LIVE_PROFILE_LIMIT = 25;
    const getLiveSpeakerProfiles = () => {
      const attendees = this._getNoteNonSelfParticipants(meetingNoteId);
      const attendeeEmails = new Set();
      for (const p of attendees) {
        const email = (p.email || "").toLowerCase().trim();
        if (email) attendeeEmails.add(email);
      }
      const allProfiles = this.databaseManager.getSpeakerProfiles(true);
      if (attendeeEmails.size > 0) {
        return allProfiles.filter((p) => p.email && attendeeEmails.has(p.email.toLowerCase()));
      }
      // Ad-hoc call without calendar attendee emails: fall back to top 25 most
      // recently updated profiles with a stricter threshold in LiveSpeakerIdentifier.
      return allProfiles
        .slice()
        .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")))
        .slice(0, AD_HOC_LIVE_PROFILE_LIMIT)
        .map((p) => ({ ...p, strictMatch: true }));
    };
    const shouldSuppressMicTranscriptSegment = (startedAt, endedAt = Date.now()) =>
      meetingEchoLeakDetector.shouldSuppressMicSegment(startedAt, endedAt);

    const resolveOneOnOneAttendeeForNote = (noteId) => {
      if (!noteId) return null;
      try {
        const note = this.databaseManager.getNote(noteId);
        return this._resolveOneOnOneOtherParticipant(note);
      } catch (_) {
        return null;
      }
    };

    const resolveDiarizationEnabled = () =>
      (this.activeMeetingSpeakerConfig?.enabled ?? this.speakerDiarizationEnabled) !== false;

    // A new session has confirmed no speakers yet, so only the config decides.
    const resolveSessionSpeakerLimit = () =>
      resolveLiveSpeakerLimit(
        this.activeMeetingSpeakerConfig ??
          this._resolveInitialMeetingSpeakerConfig(this._activeMeetingNoteId)
      );

    // One stray segment must not enrol a voiceprint under the attendee's name.
    const ONE_ON_ONE_BIND_MIN_TURNS = 2;
    const ONE_ON_ONE_BIND_MIN_SECONDS = 8;
    const isOneOnOneSession = () =>
      Boolean(meetingOneOnOneAttendee) &&
      !this.activeMeetingSpeakerConfig?.sharedMic &&
      (this.activeMeetingSpeakerConfig?.expectedCount ?? 2) <= 2;
    const bindOneOnOneAttendeeToSpeaker = (speakerId, identification = null) => {
      if (!isOneOnOneSession() || meetingOneOnOneProfileBound || !speakerId) return;
      if (!resolveDiarizationEnabled()) return;
      if (!identification?.finalized) return;
      const confirmedSpeakers = this._gatewayOnlineDiarizationActive
        ? meetingGatewaySpeakerEmbeddings.size
        : liveSpeakerIdentifier.getConfirmedSpeakerCount();
      if (confirmedSpeakers !== 1) return;
      const attendeeEmail = (meetingOneOnOneAttendee.email || "").toLowerCase().trim();
      if (
        attendeeEmail &&
        getLiveSpeakerProfiles().some(
          (profile) => (profile.email || "").toLowerCase().trim() === attendeeEmail
        )
      ) {
        // Enrolled already: the identifier matches them by voice.
        meetingOneOnOneProfileBound = true;
        return;
      }
      const turnStart = identification.speechStartTime ?? identification.startTime ?? 0;
      const turnEnd = identification.speechEndTime ?? identification.endTime ?? turnStart;
      meetingOneOnOneConfirmedTurns += 1;
      meetingOneOnOneConfirmedSeconds += Math.max(0, turnEnd - turnStart);
      if (
        meetingOneOnOneConfirmedTurns < ONE_ON_ONE_BIND_MIN_TURNS ||
        meetingOneOnOneConfirmedSeconds < ONE_ON_ONE_BIND_MIN_SECONDS
      ) {
        return;
      }
      const embedding = this._gatewayOnlineDiarizationActive
        ? meetingGatewaySpeakerEmbeddings.get(speakerId) || null
        : liveSpeakerIdentifier.getSpeakerEmbedding(speakerId);
      if (!embedding) return;
      meetingOneOnOneLink = { speakerId, embedding: new Float32Array(embedding) };
      if (this._gatewayOnlineDiarizationActive) {
        meetingGatewaySpeakerNames.set(speakerId, meetingOneOnOneAttendee.displayName);
      } else {
        liveSpeakerIdentifier.mapSpeaker(
          speakerId,
          null,
          meetingOneOnOneAttendee.displayName,
          null
        );
      }
      meetingOneOnOneProfileBound = true;
    };
    // A voice match leaves a profile, the user's own naming a note.
    const hasConfirmedGatewayName = (speakerId) =>
      meetingGatewaySpeakerProfiles.has(speakerId) || meetingGatewaySpeakerNoteIds.has(speakerId);
    // Waits for the end of the recording: until then, turning Shared mic on can still say
    // the voice isn't the attendee's.
    const saveOneOnOneVoiceprint = () => {
      const link = meetingOneOnOneLink;
      meetingOneOnOneLink = null;
      if (!link) return;
      const { speakerId, embedding } = link;
      const { displayName, email } = meetingOneOnOneAttendee;
      const liveSpeaker = meetingLiveSpeakerState?.[speakerId];
      const namedSince = this._gatewayOnlineDiarizationActive
        ? hasConfirmedGatewayName(speakerId)
        : liveSpeaker?.profileId != null || liveSpeaker?.noteId != null;
      if (namedSince) return;
      try {
        const profile = this.databaseManager.upsertSpeakerProfile(
          displayName,
          email,
          Buffer.from(embedding.buffer)
        );
        this.broadcastUpdatedProfileNotes?.();
        if (this._gatewayOnlineDiarizationActive) {
          meetingGatewaySpeakerProfiles.set(speakerId, profile.id);
        } else if (liveSpeaker) {
          liveSpeaker.profileId = profile.id;
        }
      } catch (error) {
        debugLogger.warn(
          "1-on-1 attendee profile binding failed",
          { error: error.message },
          "speaker"
        );
      }
    };
    // With Shared mic on the attendee may be in the room, so the remote voice is no longer
    // taken for them. A name from a voice match or the user stays.
    this._unlinkOneOnOneAttendee = () => {
      if (!meetingOneOnOneAttendee) return;
      const { displayName } = meetingOneOnOneAttendee;
      const speakerId = meetingOneOnOneLink?.speakerId ?? `speaker_${meetingSpeakerIndexBase}`;
      meetingOneOnOneLink = null;
      meetingOneOnOneProfileBound = false;
      meetingOneOnOneConfirmedTurns = 0;
      meetingOneOnOneConfirmedSeconds = 0;

      if (this._gatewayOnlineDiarizationActive) {
        if (hasConfirmedGatewayName(speakerId)) return;
        meetingGatewaySpeakerNames.delete(speakerId);
      } else if (!liveSpeakerIdentifier.clearAssumedName(speakerId)) {
        return;
      }
      for (const identification of meetingLiveIdentifications) {
        if (identification.speakerId === speakerId) identification.displayName = null;
      }
      for (const segment of meetingDiarizationSegments) {
        if (
          segment.speaker === speakerId &&
          segment.speakerName === displayName &&
          canAutoRelabelSpeaker(segment)
        ) {
          delete segment.speakerName;
        }
      }
      broadcastToWindows("meeting-speaker-name-cleared", { speakerId, displayName });
    };
    const dispatchMeetingAudioBuffer = (
      buffer,
      source,
      synthetic = false,
      capturedAt = null,
      receivedAt = null,
      echoAnalysis = null
    ) => {
      if (meetingLocalMode) {
        // Local STT timestamps each batch with wall time, not a sample cursor.
        // Large synthetic gaps would dilute speech and inflate the next batch.
        if (synthetic) return;
        if (buffer.length >= 2 && this._meetingHallucinationGuard) {
          const { rms, peak } = computeChunkStats(buffer);
          const at = capturedAt ?? receivedAt ?? Date.now();
          this._meetingHallucinationGuard.recordAudioActivity(
            source,
            at,
            at + buffer.length / MEETING_PCM_BYTES_PER_MS,
            rms,
            peak
          );
        }
        meetingLocalBuffers[source].push(localBufferEntry(buffer, { capturedAt, receivedAt }));
        return;
      }

      const streaming = source === "mic" ? this._meetingMicStreaming : this._meetingSystemStreaming;
      if (!streaming) {
        if (meetingSendCounts[source] === 0) {
          debugLogger.error("Meeting audio send: no streaming instance", { source });
        }
        return;
      }

      let outbound = buffer;
      if (source === "mic" && buffer.length >= 2) {
        const { rms, peak, sampleCount } = computeChunkStats(buffer);
        const at = capturedAt ?? Date.now();
        const chunkMs = buffer.length / MEETING_PCM_BYTES_PER_MS;
        // Evaluated eagerly (as before) because the stats log reports it.
        const systemSpeaking = meetingEchoLeakDetector.isSystemSpeaking(
          at - MEETING_MIC_BLEED_LOOKBACK_MS,
          at
        );
        const verdict = resolveMicChunkAction({
          mode: "streaming",
          source,
          rms,
          peak,
          sampleCount,
          isSystemSpeaking: () => systemSpeaking,
          bleedObserved: !!meetingEchoLeakDetector.hasRecentBleed?.(at),
          echoAnalysis,
          localSpeechActive: !!meetingEchoLeakDetector.hasRecentLocalSpeech?.(at),
        });
        if (verdict.action === "zero") {
          outbound = Buffer.alloc(buffer.length);
        }
        this._meetingHallucinationGuard?.recordAudioActivity(
          "mic",
          at,
          at + chunkMs,
          outbound === buffer ? rms : 0,
          outbound === buffer ? peak : 0
        );
        if (
          meetingMicStatsLogCount < MEETING_MIC_STATS_LOG_LIMIT &&
          (systemSpeaking || rms > 0.02)
        ) {
          meetingMicStatsLogCount += 1;
          debugLogger.debug("Meeting mic audio stats", {
            rms: rms.toFixed(4),
            peak: peak.toFixed(4),
            systemSpeaking,
            zeroed: outbound !== buffer,
          });
        }
      } else if (source === "system" && buffer.length >= 2 && !synthetic) {
        const { rms, peak } = computeChunkStats(buffer);
        // System chunks stream verbatim (no gate), so a periodic level readout
        // is the only way field logs can tell real audio from capture silence.
        const chunkCount = meetingSendCounts.system + 1;
        if (chunkCount === 1 || chunkCount % 200 === 0) {
          debugLogger.debug("Meeting system audio stats", {
            rms: rms.toFixed(4),
            peak: peak.toFixed(4),
            chunkCount,
          });
        }
        const at = capturedAt ?? Date.now();
        this._meetingHallucinationGuard?.recordAudioActivity(
          "system",
          at,
          at + buffer.length / MEETING_PCM_BYTES_PER_MS,
          rms,
          peak
        );
      }

      if (capturedAt === null && meetingConnectionOptions?.provider === "sarvam-realtime") {
        // AEC output arrives directly here. Preserve its sample time on replay.
        capturedAt = captureStartFromDelivery(outbound, Date.now());
      }
      const sent = sendMeetingStreamingAudio(streaming, outbound, capturedAt);
      // sendAudio can synchronously lose its socket and start recovery. Include
      // this block and any track that drops while its peer is reconnecting.
      if (meetingReconnectPromise && !streaming.isConnected) {
        meetingReconnectReplaySources.add(source);
        requeueUnsentMeetingAudio(source, streaming);
      }
      queueMeetingReconnectAudio(source, outbound, capturedAt);
      if (synthetic) return;
      meetingSendCounts[source]++;
      if (meetingSendCounts[source] <= 5 || meetingSendCounts[source] % 100 === 0) {
        debugLogger.debug("Meeting audio send", {
          source,
          bytes: buffer.length,
          sent,
          wsReady: streaming.ws?.readyState,
          totalSent: streaming.audioBytesSent,
          count: meetingSendCounts[source],
        });
      }
    };

    const stopMeetingAec = async () => {
      meetingAecEnabled = false;
      if (this.meetingAecManager) {
        await this.meetingAecManager.stop().catch(() => {});
      }
    };

    const startMeetingAec = async (systemAudioMode) => {
      meetingAecEnabled = false;
      if (meetingConnectionOptions.aecEnabled !== true) {
        return false;
      }
      if (systemAudioMode === "unsupported" || !this.meetingAecManager?.isAvailable()) {
        return false;
      }

      // The helper emits cleaned samples asynchronously and can reframe input
      // blocks. Map its output sample cursor to the original mic capture.
      const captureClock = createMeetingCaptureClock();
      meetingClockByPcm.set(this.meetingAecManager, captureClock);
      let outputBytes = 0;
      const started = await this.meetingAecManager
        .start({
          onMicChunk: (chunk) => {
            const at = captureClock?.firstSampleAt;
            const capturedAt = at == null ? null : at + captureClock.elapsedMs(outputBytes / 48);
            outputBytes += chunk.length;
            const analysis =
              typeof meetingEchoLeakDetector !== "undefined"
                ? meetingEchoLeakDetector.analyzeMicChunk(chunk, capturedAt ?? Date.now())
                : null;
            dispatchMeetingAudioBuffer(chunk, "mic", false, capturedAt, null, analysis);
          },
          onError: (error) => {
            debugLogger.warn("Meeting AEC helper disabled", { error: error.message }, "meeting");
            meetingAecEnabled = false;
            void this.meetingAecManager.stop().catch(() => {});
          },
          onWarning: (warning) => {
            debugLogger.debug("Meeting AEC helper warning", warning, "meeting");
          },
        })
        .catch((error) => {
          debugLogger.warn("Meeting AEC helper start failed", { error: error.message }, "meeting");
          return false;
        });

      meetingAecEnabled = !!started;
      if (meetingAecEnabled) {
        debugLogger.info("Meeting AEC helper started", { systemAudioMode }, "meeting");
      }
      return meetingAecEnabled;
    };

    const flushPendingMeetingMicChunks = (force = false) => {
      if (!meetingPendingMicChunks.length && !meetingPendingAnalysisMicChunks.length) {
        return;
      }

      const now = Date.now();
      const strategyHoldMs = Object.hasOwn(
        MEETING_MIC_REFERENCE_ALIGNMENT_MS,
        meetingSystemAudioStrategy
      )
        ? MEETING_MIC_REFERENCE_ALIGNMENT_MS[meetingSystemAudioStrategy]
        : 0;
      const needsAlignment = meetingMicNeedsReferenceAlignment();
      while (meetingPendingMicChunks.length > 0) {
        const next = meetingPendingMicChunks[0];
        // Buffered startup audio is timed by its capture: it isn't held for a
        // reference that would have arrived long ago, and its analysis is
        // recorded at that time. The detector still correlates it against the
        // latest system audio it holds, not the audio of its own moment.
        const capturedAt = next.capturedAt ?? null;
        const holdMs = force ? 0 : needsAlignment ? strategyHoldMs : 0;
        if (holdMs && now - (next.holdAt ?? next.queuedAt) < holdMs) {
          break;
        }

        meetingPendingMicChunks.shift();
        if (next.viaAec && feedMeetingAecMic(next.buffer, capturedAt, next.queuedAt)) {
          continue;
        }
        const analysis = meetingEchoLeakDetector.analyzeMicChunk(next.buffer, capturedAt ?? now);
        if (analysis?.shouldMute && !meetingAecEnabled) {
          if (!meetingLocalMode) {
            dispatchMeetingAudioBuffer(Buffer.alloc(next.buffer.length), "mic", false, capturedAt);
          }
          continue;
        }

        dispatchMeetingAudioBuffer(next.buffer, "mic", false, capturedAt, next.queuedAt, analysis);
      }

      const analysisHoldMs = force ? 0 : strategyHoldMs;
      while (meetingPendingAnalysisMicChunks.length > 0) {
        const next = meetingPendingAnalysisMicChunks[0];
        if (analysisHoldMs && now - (next.holdAt ?? next.queuedAt) < analysisHoldMs) {
          break;
        }
        meetingPendingAnalysisMicChunks.shift();
        meetingEchoLeakDetector.analyzeMicChunk(next.buffer, next.capturedAt ?? now);
      }
    };

    const meetingMicNeedsReferenceAlignment = () => {
      const now = Date.now();
      return (
        Object.hasOwn(MEETING_MIC_REFERENCE_ALIGNMENT_MS, meetingSystemAudioStrategy) &&
        meetingSystemChunkReceivedAt !== null &&
        now - meetingSystemChunkReceivedAt < MEETING_MIC_REFERENCE_RECENT_MS &&
        (meetingAecEnabled ||
          !meetingEchoLeakDetector.hasProbedSystemAudio?.() ||
          !!meetingEchoLeakDetector.hasRecentBleed?.(now))
      );
    };

    const setMeetingSystemAudioStrategy = (strategy) => {
      meetingSystemAudioStrategy = strategy;
      // A capture that fell back no longer delivers the reference these
      // chunks are waiting for, so release them now.
      if (!meetingMicNeedsReferenceAlignment()) {
        flushPendingMeetingMicChunks(true);
      }
    };

    // The mic reaches AEC3 only after the same hold as echo analysis: AEC3 can
    // only cancel echo whose system reference it has already been given, and
    // a helper's reference lags the mic by up to that hold.
    const feedMeetingAecMic = (buffer, capturedAt, queuedAt = Date.now()) => {
      if (!meetingAecEnabled) return false;
      if (!this.meetingAecManager?.processMicBuffer(buffer)) {
        meetingAecEnabled = false;
        return false;
      }
      meetingClockByPcm
        .get(this.meetingAecManager)
        ?.append(buffer, capturedAt ?? captureStartFromDelivery(buffer, queuedAt));
      return true;
    };

    const processMeetingMicWithAec = (buffer, capturedAt = null, holdAt = capturedAt) => {
      if (!meetingAecEnabled) {
        return false;
      }

      meetingPendingMicChunks.push({
        buffer,
        queuedAt: Date.now(),
        capturedAt,
        holdAt,
        viaAec: true,
      });
      flushPendingMeetingMicChunks();
      return true;
    };

    const stopLiveSpeakerIdentification = async () => {
      if (!meetingLiveSpeakerActive) {
        return null;
      }

      if (meetingReclusterTimer) {
        clearInterval(meetingReclusterTimer);
        meetingReclusterTimer = null;
      }

      meetingLiveSpeakerActive = false;
      // Kept: the stop path decodes the last local chunks after this, and only main can
      // label them. Session capture and reset clear the list.
      try {
        meetingLiveSpeakerState = await liveSpeakerIdentifier.stop();
        return meetingLiveSpeakerState;
      } finally {
        this._meetingLiveSpeakerClock = null;
      }
    };

    const GATEWAY_PROFILE_MATCH_THRESHOLD = 0.6;
    const GATEWAY_PROFILE_MATCH_MARGIN = 0.03;
    const GATEWAY_AD_HOC_MATCH_THRESHOLD = 0.68;
    const GATEWAY_AD_HOC_MATCH_MARGIN = 0.06;

    const resetGatewayOnlineDiarizationState = () => {
      this._gatewayOnlineDiarizationActive = false;
      if (typeof meetingGatewayDiarizationEnabled !== "undefined") {
        meetingGatewayDiarizationEnabled = true;
      }
      if (typeof meetingGatewaySpeakerIdMap !== "undefined") {
        meetingGatewaySpeakerIdMap.clear();
        meetingGatewaySpeakerEmbeddings.clear();
        meetingGatewaySpeakerNames.clear();
        meetingGatewaySpeakerProfiles.clear();
        meetingGatewaySpeakerNoteIds.clear();
        meetingGatewaySpeakerDurations.clear();
        meetingGatewayTurns = [];
      }
    };

    const getActiveGatewaySeedSpeakers = () => {
      const reverseIds = new Map(
        Array.from(meetingGatewaySpeakerIdMap.entries(), ([rawId, localId]) => [localId, rawId])
      );
      const seeds = [];
      for (const [speakerId, vec] of meetingGatewaySpeakerEmbeddings.entries()) {
        if (vec instanceof Float32Array && vec.length === EMBEDDING_DIM) {
          seeds.push({
            speakerId: reverseIds.get(speakerId) || speakerId,
            embedding: Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64"),
          });
        }
      }
      return seeds;
    };

    const buildGatewayTransientSpeakerState = () => {
      const state = {};
      for (const [speakerId, vec] of meetingGatewaySpeakerEmbeddings.entries()) {
        state[speakerId] = {
          embedding: Array.from(vec),
          displayName: meetingGatewaySpeakerNames.get(speakerId) || null,
          profileId: meetingGatewaySpeakerProfiles.get(speakerId) ?? null,
          noteId: meetingGatewaySpeakerNoteIds.get(speakerId) ?? meetingNoteId ?? null,
        };
      }
      return state;
    };

    const resolveGatewayLocalSpeakerId = (rawSpeakerId) => {
      if (!rawSpeakerId) return null;
      const existing = meetingGatewaySpeakerIdMap.get(rawSpeakerId);
      if (existing) return existing;
      let mapped = rawSpeakerId;
      if (meetingSpeakerIndexBase > 0) {
        const match = /^speaker_(\d+)$/.exec(rawSpeakerId);
        if (match) {
          const idx = Number(match[1]);
          if (Number.isSafeInteger(idx)) {
            mapped = `speaker_${idx + meetingSpeakerIndexBase}`;
          }
        }
      }
      meetingGatewaySpeakerIdMap.set(rawSpeakerId, mapped);
      return mapped;
    };

    const matchEmbeddingAgainstLocalProfiles = (embedding) => {
      if (!(embedding instanceof Float32Array) || embedding.length === 0) return null;
      let profiles;
      try {
        profiles = getLiveSpeakerProfiles() || [];
      } catch {
        return null;
      }
      const speakerEmb = require("./speakerEmbeddings");
      let bestProfile = null;
      let bestSimilarity = 0;
      let secondBestSimilarity = 0;

      for (const profile of profiles) {
        if (!profile?.embedding) continue;
        const profileVec =
          profile.embedding instanceof Float32Array
            ? profile.embedding
            : Array.isArray(profile.embedding)
              ? new Float32Array(profile.embedding)
              : bufferToFloat32(profile.embedding);
        if (!profileVec?.length) continue;
        const sim = speakerEmb.cosineSimilarity(embedding, profileVec);
        if (sim > bestSimilarity) {
          secondBestSimilarity = bestSimilarity;
          bestSimilarity = sim;
          bestProfile = profile;
        } else if (sim > secondBestSimilarity) {
          secondBestSimilarity = sim;
        }
      }

      if (!bestProfile) return null;
      const threshold = bestProfile.strictMatch
        ? GATEWAY_AD_HOC_MATCH_THRESHOLD
        : GATEWAY_PROFILE_MATCH_THRESHOLD;
      const margin = bestProfile.strictMatch
        ? GATEWAY_AD_HOC_MATCH_MARGIN
        : GATEWAY_PROFILE_MATCH_MARGIN;
      return bestSimilarity >= threshold && bestSimilarity - secondBestSimilarity >= margin
        ? bestProfile
        : null;
    };

    const activateGatewayOnlineDiarization = () => {
      if (!resolveDiarizationEnabled()) return;
      this._gatewayOnlineDiarizationActive = true;
      meetingGatewayDiarizationEnabled = true;
      if (meetingLiveSpeakerActive) {
        void stopLiveSpeakerIdentification();
      }
      if (meetingDiarizationStream) {
        if (typeof meetingClockByPcm !== "undefined") {
          meetingClockByPcm.delete(meetingDiarizationStream);
        }
        void discardMeetingPcm(meetingDiarizationStream);
        meetingDiarizationStream = null;
      }
    };

    const handleGatewaySpeakerIdentification = (event, win) => {
      if (
        !this._gatewayOnlineDiarizationActive ||
        !meetingGatewayDiarizationEnabled ||
        !resolveDiarizationEnabled() ||
        !event?.speakerId
      ) {
        return;
      }
      const speakerId = resolveGatewayLocalSpeakerId(event.speakerId);
      if (!speakerId) return;

      const normalizedEmb = event.embedding ? normalizeEmbedding(event.embedding) : null;
      if (normalizedEmb) {
        if (!event.tentative || !meetingGatewaySpeakerEmbeddings.has(speakerId)) {
          meetingGatewaySpeakerEmbeddings.set(speakerId, normalizedEmb);
        }
      }

      let displayName = meetingGatewaySpeakerNames.get(speakerId) || null;
      if (!displayName && normalizedEmb) {
        const matchedProfile = matchEmbeddingAgainstLocalProfiles(normalizedEmb);
        const claimedByOther =
          matchedProfile?.id != null &&
          [...meetingGatewaySpeakerProfiles.entries()].some(
            ([otherId, pid]) => otherId !== speakerId && pid === matchedProfile.id
          );
        if (matchedProfile && !claimedByOther) {
          displayName = matchedProfile.display_name || null;
          meetingGatewaySpeakerProfiles.set(speakerId, matchedProfile.id);
          if (displayName) {
            meetingGatewaySpeakerNames.set(speakerId, displayName);
          }
          if (meetingNoteId != null) {
            meetingGatewaySpeakerNoteIds.set(speakerId, meetingNoteId);
          }
        }
      }

      const startTime =
        event.startTimeSec != null ? Math.round(event.startTimeSec * 1000) : undefined;
      const endTime = event.endTimeSec != null ? Math.round(event.endTimeSec * 1000) : undefined;
      const speechStartTime =
        event.speechStartTimeSec != null ? Math.round(event.speechStartTimeSec * 1000) : undefined;
      const speechEndTime =
        event.speechEndTimeSec != null ? Math.round(event.speechEndTimeSec * 1000) : undefined;
      if (startTime == null || endTime == null) return;

      const turnStartSec = event.speechStartTimeSec ?? event.startTimeSec ?? 0;
      const turnEndSec = event.speechEndTimeSec ?? event.endTimeSec ?? turnStartSec;
      const turnDurationSec = Math.max(0, turnEndSec - turnStartSec);
      if (!event.tentative && !event.retroactive && turnDurationSec > 0) {
        meetingGatewaySpeakerDurations.set(
          speakerId,
          (meetingGatewaySpeakerDurations.get(speakerId) || 0) + turnDurationSec
        );
      }

      const isInitialAttendee =
        isOneOnOneSession() && speakerId === `speaker_${meetingSpeakerIndexBase}`;
      if (isInitialAttendee && !displayName) {
        bindOneOnOneAttendeeToSpeaker(speakerId, {
          finalized: !event.tentative && !event.retroactive,
          speechStartTime: turnStartSec,
          speechEndTime: turnEndSec,
          startTime: event.startTimeSec,
          endTime: event.endTimeSec,
        });
      }
      if (!displayName && isInitialAttendee) {
        displayName = meetingOneOnOneAttendee.displayName || null;
      }

      meetingGatewayTurns.push({
        speaker: speakerId,
        startMs: speechStartTime ?? startTime,
        endMs: speechEndTime ?? endTime,
        tentative: Boolean(event.tentative),
      });

      const retainFromTime = oldestPendingLocalSystemAudio();
      const enrichedIdentification = {
        ...(retainFromTime != null && { retainFromTime }),
        speakerId,
        displayName,
        startTime,
        endTime,
        ...(speechStartTime != null &&
          speechEndTime != null && {
            speechStartTime,
            speechEndTime,
          }),
        ...(event.tentative ? { tentative: true } : {}),
        ...(event.retroactive ? { retroactive: true } : {}),
        ...(event.rejudged ? { rejudged: true } : {}),
      };

      if (win && !win.isDestroyed()) {
        win.webContents.send("meeting-speaker-identified", enrichedIdentification);
      }
      applyLiveIdentificationToRows(enrichedIdentification);
      this._syncAutoSpeakerDisplayCount();
    };

    const handleGatewaySpeakerSummary = (summary) => {
      if (!summary || typeof summary !== "object") return;
      const speakers = Array.isArray(summary.speakers) ? summary.speakers : [];
      for (const item of speakers) {
        if (!item?.speakerId) continue;
        const speakerId = resolveGatewayLocalSpeakerId(item.speakerId);
        if (!speakerId) continue;
        let vec = null;
        if (item.embedding instanceof Float32Array) {
          vec = normalizeEmbedding(item.embedding);
        } else if (typeof item.embedding === "string" && item.embedding) {
          vec = normalizeEmbedding(bufferToFloat32(Buffer.from(item.embedding, "base64")));
        }
        if (vec) {
          meetingGatewaySpeakerEmbeddings.set(speakerId, vec);
        }
        const durationSec = Number.isFinite(item.durationSec)
          ? item.durationSec
          : item.speechDurationSec;
        if (Number.isFinite(durationSec) && durationSec > 0) {
          meetingGatewaySpeakerDurations.set(
            speakerId,
            Math.max(meetingGatewaySpeakerDurations.get(speakerId) || 0, durationSec)
          );
        }
      }
    };

    this._getActiveLiveConfirmedSpeakerCount = () =>
      this._gatewayOnlineDiarizationActive
        ? meetingGatewaySpeakerEmbeddings.size
        : liveSpeakerIdentifier.getConfirmedSpeakerCount();

    this._getGatewayLiveSpeakerEmbedding = (speakerId) => {
      if (!this._gatewayOnlineDiarizationActive || !speakerId) return null;
      const vec = meetingGatewaySpeakerEmbeddings.get(speakerId);
      return vec ? new Float32Array(vec) : null;
    };

    this._mapGatewayLiveSpeaker = (speakerId, profileId, displayName, noteId) => {
      if (!this._gatewayOnlineDiarizationActive || !speakerId) return false;
      if (!meetingGatewaySpeakerEmbeddings.has(speakerId)) return false;
      if (profileId != null) meetingGatewaySpeakerProfiles.set(speakerId, profileId);
      if (displayName) meetingGatewaySpeakerNames.set(speakerId, displayName);
      if (noteId != null) meetingGatewaySpeakerNoteIds.set(speakerId, noteId);
      return true;
    };

    this._setGatewayLiveSpeakerEnabled = (enabled) => {
      meetingGatewayDiarizationEnabled = enabled !== false;
    };

    this._lockActiveMeetingSegment = async ({
      noteId,
      segmentId,
      displayName,
      profileId = null,
      email = null,
      meta = null,
    }) => {
      const wantSource = meta?.source || null;
      const wantStart = meta?.startTime ?? null;
      const wantText = typeof meta?.text === "string" ? meta.text.trim() : "";

      let matchedIndex = -1;
      for (let i = meetingDiarizationSegments.length - 1; i >= 0; i -= 1) {
        const seg = meetingDiarizationSegments[i];
        if (segmentId && seg.id && seg.id === segmentId) {
          matchedIndex = i;
          break;
        }
        if (wantSource && seg.source !== wantSource) continue;
        if (wantStart != null && seg.timestamp === wantStart) {
          if (!wantText || (seg.text || "").trim() === wantText) {
            matchedIndex = i;
            break;
          }
        }
      }
      if (matchedIndex === -1 && wantText) {
        for (let i = meetingDiarizationSegments.length - 1; i >= 0; i -= 1) {
          const seg = meetingDiarizationSegments[i];
          if (wantSource && seg.source !== wantSource) continue;
          if ((seg.text || "").trim() === wantText) {
            matchedIndex = i;
            break;
          }
        }
      }

      const targetSeg = matchedIndex >= 0 ? meetingDiarizationSegments[matchedIndex] : null;
      const startEpoch = wantStart ?? targetSeg?.timestamp ?? null;
      let endEpoch = meta?.endTime ?? targetSeg?.endTimestamp ?? null;
      if (
        endEpoch == null &&
        startEpoch != null &&
        (targetSeg?.source ?? wantSource) === "system"
      ) {
        const textForDuration = targetSeg?.text || wantText;
        const wordCount = textForDuration ? textForDuration.trim().split(/\s+/).length : 3;
        const estDurationMs = Math.max(1200, Math.min(12000, wordCount * 400));
        let nextSysStart = null;
        if (matchedIndex >= 0) {
          for (let j = matchedIndex + 1; j < meetingDiarizationSegments.length; j += 1) {
            const candidate = meetingDiarizationSegments[j];
            if (candidate.source === "system" && candidate.timestamp != null) {
              nextSysStart = candidate.timestamp;
              break;
            }
          }
        }
        endEpoch =
          nextSysStart != null && nextSysStart > startEpoch
            ? Math.min(nextSysStart, startEpoch + estDurationMs)
            : startEpoch + estDurationMs;
      }

      let taught = null;
      let gatewayEmbeddingBuffer = null;
      let gatewayClusterId = null;
      let gatewayClusterConflict = false;
      const requestedSpeakerId = meta?.speakerId || null;
      const isSingleTurnOverride = Boolean(
        requestedSpeakerId && String(requestedSpeakerId).startsWith("override_")
      );
      if (!meta?.isYou && startEpoch != null && endEpoch != null && endEpoch > startEpoch) {
        if (this._gatewayOnlineDiarizationActive) {
          if (!isSingleTurnOverride) {
            const heard = pickSpeakerForRange(meetingLiveIdentifications, startEpoch, endEpoch);
            const candidateId =
              requestedSpeakerId && meetingGatewaySpeakerEmbeddings.has(requestedSpeakerId)
                ? requestedSpeakerId
                : heard?.speakerId || null;
            const existingName = candidateId ? meetingGatewaySpeakerNames.get(candidateId) : null;
            const isSoleTurnOfCluster =
              Boolean(candidateId) &&
              matchedIndex >= 0 &&
              !meetingDiarizationSegments.some(
                (seg, idx) => idx !== matchedIndex && seg.speaker === candidateId
              );
            const sharedWithOtherLockedSpeaker =
              Boolean(candidateId) &&
              meetingDiarizationSegments.some(
                (seg, idx) =>
                  idx !== matchedIndex &&
                  seg.speaker === candidateId &&
                  seg.speakerLocked &&
                  seg.speakerName &&
                  seg.speakerName !== displayName
              );
            const hasConflictingClusterOwner =
              sharedWithOtherLockedSpeaker ||
              Boolean(existingName && existingName !== displayName && !isSoleTurnOfCluster);
            if (candidateId && hasConflictingClusterOwner) {
              gatewayClusterConflict = true;
            } else if (candidateId) {
              const vec = meetingGatewaySpeakerEmbeddings.get(candidateId);
              if (vec) {
                gatewayClusterId = candidateId;
                gatewayEmbeddingBuffer = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
              }
            }
          }
        } else {
          const clock = this._meetingLiveSpeakerClock;
          const captureStart = clock?.firstSampleAt ?? meetingLiveSpeakerStartedAt;
          if (captureStart != null || startEpoch < 1e9) {
            let startSec =
              startEpoch > 1e9
                ? (clock?.streamOffsetMs?.(startEpoch - captureStart) ??
                    Math.max(0, startEpoch - captureStart)) / 1000
                : startEpoch;
            let endSec =
              endEpoch > 1e9
                ? (clock?.streamOffsetMs?.(endEpoch - captureStart) ??
                    Math.max(0, endEpoch - captureStart)) / 1000
                : endEpoch;
            const spanSec = endSec - startSec;
            if (spanSec > 15) {
              startSec = endSec - 15;
            } else if (spanSec >= 0.6 && spanSec < 1.0) {
              const midSec = (startSec + endSec) / 2;
              startSec = Math.max(0, midSec - 0.5);
              endSec = startSec + 1.0;
            }
            taught = await liveSpeakerIdentifier.teachSpeakerFromRange(startSec, endSec, {
              displayName,
              profileId,
              noteId,
            });
          }
        }
      }

      const assignedSpeaker = meta?.isYou
        ? "you"
        : taught?.speakerId ||
          gatewayClusterId ||
          (!gatewayClusterConflict ? meta?.speakerId : null) ||
          `override_${String(segmentId || Date.now()).slice(-8)}`;

      if (targetSeg) {
        targetSeg.speaker = assignedSpeaker;
        targetSeg.speakerName = displayName;
        targetSeg.speakerIsPlaceholder = false;
        targetSeg.speakerLocked = true;
        targetSeg.speakerLockSource = "user";
        targetSeg.speakerStatus = "locked";
        delete targetSeg.suggestedName;
        delete targetSeg.suggestedProfileId;
      }

      const embeddingBuffer = taught?.embeddingBuffer || gatewayEmbeddingBuffer;
      const hasValidEmbedding = Boolean(normalizeEmbedding(bufferToFloat32(embeddingBuffer)));
      let resolvedProfileId = profileId ?? null;
      if (!meta?.isYou) {
        if (hasValidEmbedding) {
          const profile = this.databaseManager.upsertSpeakerProfile(
            displayName,
            email || null,
            embeddingBuffer,
            resolvedProfileId,
            { allowOutlierOverride: true }
          );
          resolvedProfileId = profile.id;
          if (taught?.speakerId) {
            liveSpeakerIdentifier.mapSpeaker(
              taught.speakerId,
              resolvedProfileId,
              displayName,
              noteId
            );
            this.databaseManager.setSpeakerMapping(
              noteId,
              taught.speakerId,
              resolvedProfileId,
              displayName
            );
          } else if (gatewayClusterId) {
            this._mapGatewayLiveSpeaker(gatewayClusterId, resolvedProfileId, displayName, noteId);
            this.databaseManager.setSpeakerMapping(
              noteId,
              gatewayClusterId,
              resolvedProfileId,
              displayName
            );
          }
          this.broadcastUpdatedProfileNotes?.();
          this._retroactiveMapping?.(profile);
        } else {
          const profile = this.databaseManager.linkSpeakerProfile(
            displayName,
            email || null,
            resolvedProfileId
          );
          if (profile) {
            resolvedProfileId = profile.id;
            this.broadcastUpdatedProfileNotes?.();
          }
        }
      }

      this._syncAutoSpeakerDisplayCount();
      return {
        speakerId: assignedSpeaker,
        profileId: resolvedProfileId,
      };
    };

    const startLiveSpeakerIdentification = async (win, systemAudioMode) => {
      if (this._gatewayOnlineDiarizationActive) {
        return false;
      }
      await stopLiveSpeakerIdentification();

      meetingLiveSpeakerTarget = { win, systemAudioMode };
      if (
        !supportsLiveSpeakerIdentification(systemAudioMode) ||
        !liveSpeakerIdentifier.isAvailable()
      ) {
        return false;
      }

      const diarizationEnabled = resolveDiarizationEnabled();
      if (!diarizationEnabled) {
        return false;
      }

      meetingLiveSpeakerState = null;
      // Anchored on the first system chunk instead, in sendMeetingAudio.
      meetingLiveSpeakerStartedAt = null;
      this._meetingLiveSpeakerClock =
        typeof createMeetingCaptureClock === "function" ? createMeetingCaptureClock() : null;
      const started = await liveSpeakerIdentifier
        .start(
          (identification) => {
            if (!win || win.isDestroyed() || meetingLiveSpeakerStartedAt == null) {
              return;
            }

            const isInitialAttendee =
              isOneOnOneSession() &&
              identification.speakerId === `speaker_${meetingSpeakerIndexBase}`;
            // A voice that already carries a name (a stored profile) keeps it: binding
            // would rename it to the attendee from its next window on.
            if (isInitialAttendee && !identification.displayName) {
              bindOneOnOneAttendeeToSpeaker(identification.speakerId, identification);
            }
            const displayName =
              identification.displayName ??
              (isInitialAttendee ? meetingOneOnOneAttendee.displayName : null);

            const clock = this._meetingLiveSpeakerClock;
            const captureStart = clock?.firstSampleAt ?? meetingLiveSpeakerStartedAt;
            let startTime;
            let endTime;
            let speechStartTime;
            let speechEndTime;
            if (identification.speechStartTime != null && identification.speechEndTime != null) {
              const speechStartMs = identification.speechStartTime * 1000;
              const speechEndMs = identification.speechEndTime * 1000;
              speechStartTime = Math.max(
                captureStart,
                captureStart + (clock?.elapsedMs(speechStartMs) ?? speechStartMs)
              );
              speechEndTime = Math.max(
                speechStartTime,
                captureStart + (clock?.elapsedMs(speechEndMs, true) ?? speechEndMs)
              );
              // Apply window padding in wall-clock space so idle capture gaps
              // never stretch 0.75 s of padding across minutes of silence.
              const padBeforeMs = Math.max(
                0,
                (identification.speechStartTime - identification.startTime) * 1000
              );
              const padAfterMs = Math.max(
                0,
                (identification.endTime - identification.speechEndTime) * 1000
              );
              startTime = Math.max(captureStart, speechStartTime - padBeforeMs);
              endTime = speechEndTime + padAfterMs;
            } else {
              const startMs = identification.startTime * 1000;
              const endMs = identification.endTime * 1000;
              startTime = Math.max(
                captureStart,
                captureStart + (clock?.elapsedMs(startMs) ?? startMs)
              );
              endTime = Math.max(
                startTime,
                captureStart + (clock?.elapsedMs(endMs, true) ?? endMs)
              );
            }
            // Local ASR may fall minutes behind capture. Both processes need the
            // windows for audio still decoding or queued for the next pass.
            const retainFromTime = oldestPendingLocalSystemAudio();
            const { finalized: _finalized, ...publicIdentification } = identification;
            const enrichedIdentification = {
              ...(retainFromTime != null && { retainFromTime }),
              ...publicIdentification,
              displayName,
              startTime,
              endTime,
              ...(speechStartTime != null && {
                speechStartTime,
                speechEndTime,
              }),
            };

            win.webContents.send("meeting-speaker-identified", enrichedIdentification);

            applyLiveIdentificationToRows(enrichedIdentification);
            this._syncAutoSpeakerDisplayCount();
          },
          {
            getSpeakerProfiles: getLiveSpeakerProfiles,
            ...resolveSessionSpeakerLimit(),
            enabled: true,
            speakerIndexBase: meetingSpeakerIndexBase,
          }
        )
        .catch((error) => {
          // isAvailable() only stats the model file, so a corrupt model or an
          // onnxruntime binding that won't load still throws here. Speaker labels
          // are an enhancement — never let them take the recording down with them.
          debugLogger.warn(
            "Live speaker identification start failed",
            { error: error.message },
            "speaker"
          );
          return false;
        });

      if (started) {
        meetingLiveSpeakerActive = true;
        meetingReclusterTimer = setInterval(async () => {
          if (!meetingLiveSpeakerActive || !win || win.isDestroyed()) return;

          const merges = await liveSpeakerIdentifier.recluster();
          if (!merges.length) return;

          remapMergedSpeakers(merges);

          win.webContents.send("meeting-speakers-merged", merges);
          this._syncAutoSpeakerDisplayCount();
        }, 30_000);
      } else {
        meetingLiveSpeakerStartedAt = null;
        this._meetingLiveSpeakerClock = null;
      }

      return started;
    };

    this._ensureLiveSpeakerIdentificationRunning = async () => {
      if (meetingLiveSpeakerActive || !meetingLiveSpeakerTarget) return false;
      const { win, systemAudioMode } = meetingLiveSpeakerTarget;
      if (!win || win.isDestroyed()) return false;
      return startLiveSpeakerIdentification(win, systemAudioMode);
    };

    const transcribeLocalMeetingChunk = async (source, { periodic = false } = {}) => {
      if (this._meetingAdmission?.activeRefusal()) return false;
      const allEntries = meetingLocalBuffers[source];
      if (!allEntries.length) return false;

      let chunk = null;
      let consumedEntries = allEntries;
      const idleLimitMs =
        typeof LOCAL_MEETING_CHUNK_INTERVAL_MS === "number"
          ? LOCAL_MEETING_CHUNK_INTERVAL_MS
          : 5000;
      const sourceIdle = meetingLocalBuffers.idleState?.[source];
      const idleForce =
        periodic &&
        sourceIdle != null &&
        sourceIdle.idleMs >= idleLimitMs &&
        sourceIdle.tail === allEntries.at(-1);
      if (periodic && !idleForce && typeof takeReadyLocalChunk === "function") {
        const taken = takeReadyLocalChunk(allEntries);
        if (!taken) return false;
        chunk = taken.chunk;
        consumedEntries = taken.consumedEntries;
        meetingLocalBuffers[source] = taken.remainingEntries;
        if (meetingLocalBuffers.idleState?.[source]) {
          meetingLocalBuffers.idleState[source] = { tail: null, idleMs: 0 };
        }
      } else {
        if (meetingLocalBuffers.idleState?.[source]) {
          meetingLocalBuffers.idleState[source] = { tail: null, idleMs: 0 };
        }
        if (typeof takeReadyLocalChunk === "function") {
          const flushed = takeReadyLocalChunk(allEntries, { force: true });
          chunk = flushed ? flushed.chunk : null;
          consumedEntries = flushed ? flushed.consumedEntries : [];
          meetingLocalBuffers[source] = flushed ? flushed.remainingEntries : [];
        } else {
          chunk = describeLocalChunk(allEntries);
          meetingLocalBuffers[source] = [];
        }
      }
      if (!chunk) return false;
      let backlogMicEvidence = null;
      if (source === "mic" && bufferEntriesDurationMs(consumedEntries) > 2 * MAX_FRESH_CHUNK_MS) {
        const { entries, kept } = silenceEchoWindows(
          consumedEntries,
          shouldSuppressMicTranscriptSegment
        );
        const overlapEntries =
          chunk.overlapMs > 0 && kept.length > 0 && entries[0] === consumedEntries[0]
            ? allEntries.filter((entry) => entry.isOverlapPrefix)
            : [];
        chunk = describeLocalChunk([...overlapEntries, ...entries]);
        backlogMicEvidence = kept.find((verdict) => verdict.hasBleedEvidence) ?? kept[0];
      }
      const lease = this._activeLocalMeetingLease;
      const selfHosted = meetingLocalProvider === "self-hosted" ? meetingSelfHostedConfig : null;

      const pcm24k = chunk.pcm;

      const pcm16k = downsample24kTo16k(pcm24k);

      const { rms, peak, sampleCount } = computeChunkStats(pcm16k);
      const effectiveRms =
        chunk.audibleRms != null && Number.isFinite(chunk.audibleRms)
          ? Math.max(rms, chunk.audibleRms)
          : rms;
      const chunkWindowMs = Math.max(1, chunk.endAt - chunk.startAt);
      const verdict = resolveMicChunkAction({
        mode: "local",
        source,
        rms: effectiveRms,
        peak,
        sampleCount,
        isSystemSpeaking: () =>
          meetingEchoLeakDetector.isSystemSpeaking(chunk.speechStartAt, chunk.speechEndAt),
        bleedObserved:
          typeof meetingEchoLeakDetector !== "undefined"
            ? !!meetingEchoLeakDetector.hasRecentBleed?.(chunk.endAt)
            : true,
        localSpeechActive:
          typeof meetingEchoLeakDetector !== "undefined"
            ? !!meetingEchoLeakDetector.hasRecentLocalSpeech?.(chunk.endAt, chunkWindowMs)
            : false,
      });
      if (verdict.action === "skip") {
        if (meetingLocalBuffers?.lastText) {
          meetingLocalBuffers.lastText[source] = "";
        }
        debugLogger.debug(
          verdict.reason === "silence"
            ? "Skipping silent meeting chunk"
            : "Skipping system-dominant mic chunk",
          {
            source,
            rms: rms.toFixed(4),
            peak: peak.toFixed(4),
          }
        );
        return true;
      }

      const transcribeChunk = async () => {
        if (selfHosted) {
          const slices = slicePcm16kBuffers(pcm16k);
          const parts = [];
          for (const slice of slices) {
            // The socketless loop has no connection for a policy change to close, so
            // every chunk, the final flush included, asks before it leaves the device.
            selfHosted.abort.signal.throwIfAborted();
            assertMeetingProductAllowed(selfHosted.options);
            const sliceResult = await transcribeSelfHostedMeetingChunk({
              wavBuffer: pcm16ToWav(slice),
              route: selfHosted.route,
              request: selfHostedRequest("meeting", selfHosted.route),
              fetchImpl: proxyFetch,
              signal: selfHosted.abort.signal,
            });
            if (sliceResult?.text) parts.push(sliceResult.text);
          }
          return { success: true, text: joinTranscriptSegments(parts) };
        }
        const wav = pcm16ToWav(pcm16k);
        if (isSherpaLocalProvider(meetingLocalProvider)) {
          return this.parakeetManager.transcribeLocalParakeet(wav, {
            model: meetingLocalModel,
            language: meetingLocalLanguage,
          });
        }
        const whisperOptions = {
          model: meetingLocalModel,
          language: meetingLocalLanguage,
          // Keep whisper.cpp's default decoder thresholds on this continuous
          // load: the raised #1458 values multiply temperature-fallback
          // re-decodes, and meeting chunks already have RMS-gate, VAD, and
          // holdback/dedup hallucination protection.
          skipDecoderThresholds: true,
          ...this._resolveWhisperVadOptions("meeting"),
        };
        if (
          typeof transcribeWithDictionary === "function" &&
          typeof this._getDictionaryTiers === "function"
        ) {
          const [personal = [], space = [], workspace = []] = this._getDictionaryTiers();
          const attendeeNames =
            typeof this._getNoteNonSelfParticipants === "function" &&
            typeof extractAttendeeNames === "function" &&
            typeof meetingNoteId !== "undefined" &&
            meetingNoteId
              ? extractAttendeeNames(this._getNoteNonSelfParticipants(meetingNoteId))
              : [];
          const dictionaryTiers =
            attendeeNames.length > 0
              ? [personal, attendeeNames, space, workspace]
              : [personal, space, workspace];
          return transcribeWithDictionary(
            this.whisperManager,
            wav,
            whisperOptions,
            dictionaryTiers,
            { onEcho: "discard" }
          );
        }
        return this.whisperManager.transcribeLocalWhisper(wav, whisperOptions);
      };

      try {
        // Chunks belong to the meeting's lease, so a token rotation can't refuse
        // one and end the meeting while its verdict is still being re-resolved.
        const result = await (this._activeLocalMeetingLease
          ? this._localModelPolicy.runWithLease(this._activeLocalMeetingLease, transcribeChunk)
          : transcribeChunk());
        // A decode that outlives a revocation must not deliver its text, as
        // the streaming path's uncommitted disconnect does not.
        if (
          selfHosted?.abort.signal.aborted ||
          this._audioFeaturePolicy.activeFailure("meeting") ||
          this._meetingAdmission?.activeRefusal()
        )
          return false;
        assertMeetingAllowed();
        meetingLocalBuffers.startupBacklogMs ??= localBacklogMs();
        // The server answered, so its next failure is news again.
        if (selfHosted) selfHosted.reportedCode = null;

        if (result?.success && result.text?.trim()) {
          const lastTextBySource = (meetingLocalBuffers.lastText ??= { mic: "", system: "" });
          const deduped =
            chunk.overlapMs > 0 && typeof deduplicateChunkSeam === "function"
              ? deduplicateChunkSeam(lastTextBySource[source], result.text, {
                  overlapMs: chunk.overlapMs,
                  sentenceTimings: result.sentenceTimings,
                })
              : { text: result.text.trim(), sentenceTimings: result.sentenceTimings };
          if (!deduped.text) {
            lastTextBySource[source] = "";
            return true;
          }
          const rawLocalText = deduped.text;
          const effectiveStartAt = chunk.contentStartAt ?? chunk.startAt;
          const localDecision = this?._meetingHallucinationGuard
            ? this._meetingHallucinationGuard.evaluateFinal(rawLocalText, {
                source,
                startMs: effectiveStartAt,
                endMs: chunk.endAt,
                languages: fragmentFilterLanguages(meetingConnectionOptions),
              })
            : { action: "keep", text: rawLocalText };
          if (localDecision.action === "drop") {
            lastTextBySource[source] = "";
            debugLogger.debug("Dropping hallucinated local meeting fragment", {
              source,
              reason: localDecision.reason,
            });
            return true;
          }
          const text = localDecision.text;
          const rawTimings = deduped.sentenceTimings;
          const sentenceTimings =
            Array.isArray(rawTimings) && rawTimings.length > 0
              ? rawTimings.map((s) => ({
                  ...(s.text != null ? { text: s.text } : {}),
                  startTime: Math.round(
                    Math.max(effectiveStartAt, chunk.startAt + Number(s.startOffsetMs || 0))
                  ),
                  endTime: Math.round(
                    Math.max(effectiveStartAt, chunk.startAt + Number(s.endOffsetMs || 0))
                  ),
                }))
              : null;
          let micSuppression = null;
          if (source === "mic") {
            micSuppression =
              backlogMicEvidence ?? shouldSuppressMicTranscriptSegment(chunk.startAt, chunk.endAt);
            if (micSuppression && this?._meetingPartialEchoTracker?.hasRecentTextEcho?.()) {
              micSuppression = { ...micSuppression, recentTextEcho: true };
            }
            debugLogger.debug("Local meeting transcription candidate", {
              source,
              text: text.slice(0, 80),
              suppress: micSuppression.suppress,
              reason: micSuppression.reason,
              hasBleedEvidence: micSuppression.hasBleedEvidence,
              likelyRenderBleed: micSuppression.likelyRenderBleed,
              averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
              averageResidual: micSuppression.averageResidual?.toFixed(3),
            });
            if (micSuppression.suppress) {
              lastTextBySource[source] = "";
              debugLogger.debug("Suppressing contaminated local mic segment", {
                reason: micSuppression.reason,
                averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
                averageResidual: micSuppression.averageResidual?.toFixed(3),
                text: text.slice(0, 80),
              });
              return true;
            }

            if (
              shouldSkipDuplicateMicSegment(
                text,
                chunk.speechStartAt,
                micSuppression,
                chunk.speechEndAt
              )
            ) {
              lastTextBySource[source] = "";
              this?._meetingPartialEchoTracker?.recordConfirmedTextEcho?.();
              debugLogger.debug("Skipping duplicate local mic segment that matches system audio", {
                text: text.slice(0, 80),
                averageCorrelation: micSuppression.averageCorrelation?.toFixed(3),
                averageResidual: micSuppression.averageResidual?.toFixed(3),
              });
              return true;
            }
          } else {
            debugLogger.debug("Local meeting transcription candidate", {
              source,
              text: text.slice(0, 80),
            });
          }

          if (source === "system") {
            const pending = removePendingMicFinalsFor(text, chunk.speechStartAt, chunk.speechEndAt);
            if (pending.length > 0) {
              this?._meetingPartialEchoTracker?.recordConfirmedTextEcho?.();
              debugLogger.debug(
                "Dropping buffered local mic segments after system transcript arrived",
                {
                  count: pending.length,
                  text: text.slice(0, 80),
                }
              );
            }

            const retracted = removeRacingMicEntriesFor(
              text,
              chunk.speechStartAt,
              chunk.speechEndAt
            );
            if (retracted.length > 0) {
              this?._meetingPartialEchoTracker?.recordConfirmedTextEcho?.();
            }
            for (const stale of retracted) {
              if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
                meetingLocalWin.webContents.send("meeting-transcription-segment", {
                  text: stale.text,
                  source: "mic",
                  type: "retract",
                  timestamp: stale.timestamp,
                });
              }
            }
          }

          const sendLocalSegment = (channel, payload) => {
            if (channel !== "meeting-transcription-segment") {
              return;
            }

            if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
              meetingLocalWin.webContents.send(channel, payload);
            }
          };

          if (source === "mic" && hasRiskyMicDuplicateProfile(micSuppression)) {
            debugLogger.debug("Buffering risky local mic segment before renderer commit", {
              text: text.slice(0, 80),
              holdbackMs: LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS,
              reason: micSuppression?.reason,
              hasBleedEvidence: micSuppression?.hasBleedEvidence,
            });
            (meetingLocalBuffers.lastText ??= { mic: "", system: "" })[source] = text;
            queuePendingMicFinal({
              text,
              timestamp: chunk.speechStartAt,
              endTimestamp: chunk.speechEndAt,
              ...(sentenceTimings ? { sentenceTimings } : {}),
              micSuppression,
              holdbackMs: LOCAL_RISKY_MIC_SEGMENT_HOLDBACK_MS,
              emit: (entry) =>
                sendMeetingFinalSegment({
                  text: entry?.text ?? text,
                  source,
                  timestamp: entry?.timestamp ?? chunk.speechStartAt,
                  endTimestamp: entry?.endTimestamp ?? chunk.speechEndAt,
                  ...(entry?.sentenceTimings || sentenceTimings
                    ? { sentenceTimings: entry?.sentenceTimings ?? sentenceTimings }
                    : {}),
                  micSuppression,
                  send: sendLocalSegment,
                  includeInLocalTranscript: true,
                }),
            });
            return true;
          }

          (meetingLocalBuffers.lastText ??= { mic: "", system: "" })[source] = text;
          sendMeetingFinalSegment({
            text,
            source,
            timestamp: chunk.speechStartAt,
            endTimestamp: chunk.speechEndAt,
            ...(sentenceTimings ? { sentenceTimings } : {}),
            micSuppression,
            send: sendLocalSegment,
            includeInLocalTranscript: true,
          });
        } else if (meetingLocalBuffers?.lastText) {
          meetingLocalBuffers.lastText[source] = "";
        }
        return true;
      } catch (error) {
        if (meetingLocalBuffers?.lastText) {
          meetingLocalBuffers.lastText[source] = "";
        }
        debugLogger.error("Local meeting transcription chunk failed", {
          source,
          error: error.message,
          ...(selfHosted ? { code: error.code, details: error.technicalDetails } : {}),
        });
        // The revocation that cut it off has already stopped the meeting, with its reason.
        if (lease?.signal.aborted || this._meetingAdmission?.activeRefusal()) {
          meetingLocalBuffers.drainAborted = true;
          return false;
        }
        if (selfHosted) {
          // A stop or a policy change ended the session and reports its own reason.
          if (selfHosted.abort.signal.aborted) {
            meetingLocalBuffers.drainAborted = true;
            return false;
          }
          if (error?.code === "DEVICE_POLICY_BLOCKED") {
            meetingLocalBuffers.drainAborted = true;
            this._stopMeetingForPolicy?.("policyRestricted");
            return false;
          }
          // A server that stalls or restarts gets this audio once more, with the next chunk.
          if (isTransientSelfHostedMeetingError(error) && selfHosted === meetingSelfHostedConfig) {
            meetingLocalBuffers[source] = requeueSelfHostedEntries(
              consumedEntries,
              meetingLocalBuffers[source].filter((e) => !e.isOverlapPrefix),
              selfHosted.retried
            );
          }
          // A server that stays down would otherwise raise the same toast every few seconds.
          if (selfHosted.reportedCode === error?.code) return "error";
          selfHosted.reportedCode = error?.code;
        }
        if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
          meetingLocalWin.webContents.send(
            "meeting-transcription-error",
            isLocalModelPolicyRefusal(error) ? error.code : error.message
          );
        }
        if (isLocalModelPolicyRefusal(error)) {
          meetingLocalBuffers.drainAborted = true;
          this._stopMeetingForPolicy?.(error.code);
        }
      }
      return "error";
    };

    const localBacklogMs = () =>
      Math.max(
        bufferEntriesDurationMs(meetingLocalBuffers.system),
        bufferEntriesDurationMs(meetingLocalBuffers.mic)
      );

    // Audio that queued up while the model was loading isn't a slow model, so the
    // warning waits for the first decode and counts from the backlog that left.
    const reportLocalBacklog = () => {
      if (meetingLocalProvider === "self-hosted" || meetingLocalBuffers.startupBacklogMs == null) {
        return;
      }
      const backlogMs = localBacklogMs();
      const warnAtMs = Math.max(
        LOCAL_MEETING_BACKLOG_WARNING_MS,
        meetingLocalBuffers.startupBacklogMs + LOCAL_MEETING_CAUGHT_UP_MS
      );
      const wasLagging = Boolean(meetingLocalBuffers.lagging);
      const lagging = backlogMs >= (wasLagging ? LOCAL_MEETING_CAUGHT_UP_MS : warnAtMs);
      if (lagging === wasLagging) return;
      meetingLocalBuffers.lagging = lagging;
      const backlogSeconds = Math.round(backlogMs / 1000);
      if (lagging) {
        debugLogger.warn("Local meeting transcription is falling behind", {
          provider: meetingLocalProvider,
          model: meetingLocalModel,
          backlogSeconds,
        });
      }
      if (meetingLocalWin && !meetingLocalWin.isDestroyed()) {
        meetingLocalWin.webContents.send(
          lagging ? "meeting-local-transcription-lagging" : "meeting-local-transcription-caught-up",
          { backlogSeconds }
        );
      }
    };

    const oldestPendingLocalSystemAudio = () =>
      decodingLocalAudioStart.system ?? meetingLocalBuffers.system[0]?.startAt;

    const oldestPendingLocalAudio = () =>
      Math.min(
        oldestPendingLocalSystemAudio() ?? Infinity,
        decodingLocalAudioStart.mic ?? meetingLocalBuffers.mic[0]?.startAt ?? Infinity
      );

    const transcribeAllLocalBuffers = ({ periodic = false } = {}) => {
      const shouldStopLocalDrain = () =>
        Boolean(
          meetingLocalBuffers.drainAborted ||
          this._audioFeaturePolicy.activeFailure("meeting") ||
          this._meetingAdmission?.activeRefusal() ||
          this._activeLocalMeetingLease?.signal?.aborted ||
          (meetingLocalProvider === "self-hosted" && meetingSelfHostedConfig?.abort.signal.aborted)
        );
      if (shouldStopLocalDrain()) return Promise.resolve();
      if (periodic) reportLocalBacklog();
      if (meetingLocalTranscribePromise) return meetingLocalTranscribePromise;
      if (periodic && typeof takeReadyLocalChunk === "function") {
        const pollMs =
          typeof LOCAL_MEETING_CHUNK_POLL_MS === "number"
            ? LOCAL_MEETING_CHUNK_POLL_MS
            : LOCAL_MEETING_CHUNK_INTERVAL_MS;
        const idleLimitMs =
          typeof LOCAL_MEETING_CHUNK_INTERVAL_MS === "number"
            ? LOCAL_MEETING_CHUNK_INTERVAL_MS
            : 5000;
        const idleState = (meetingLocalBuffers.idleState ??= {
          mic: { tail: null, idleMs: 0 },
          system: { tail: null, idleMs: 0 },
        });
        let anyReady = false;
        for (const src of ["system", "mic"]) {
          const entries = meetingLocalBuffers[src];
          const tail = entries.at(-1) ?? null;
          if (!tail) {
            idleState[src] = { tail: null, idleMs: 0 };
            continue;
          }
          if (idleState[src].tail === tail) {
            idleState[src].idleMs += pollMs;
          } else {
            idleState[src] = { tail, idleMs: pollMs };
          }
          const hasFresh = entries.some((e) => !e.isOverlapPrefix);
          if (!hasFresh) {
            if (idleState[src].idleMs >= idleLimitMs) {
              meetingLocalBuffers[src] = [];
              idleState[src] = { tail: null, idleMs: 0 };
            }
            continue;
          }
          if (idleState[src].idleMs >= idleLimitMs || takeReadyLocalChunk(entries) !== null) {
            anyReady = true;
          }
        }
        if (!anyReady) return Promise.resolve();
      }
      meetingLocalTranscribePromise = (async () => {
        try {
          const errorStreak = { mic: 0, system: 0 };
          // True while the channel may have more to give. The next tick retries a
          // failed channel; after Stop there is none, so the flush tries again here.
          const drainChunk = async (source) => {
            if (!periodic && errorStreak[source] >= LOCAL_MEETING_STOP_DRAIN_ERROR_LIMIT) {
              return false;
            }
            decodingLocalAudioStart[source] = meetingLocalBuffers[source][0]?.startAt ?? null;
            const result = await transcribeLocalMeetingChunk(source, { periodic });
            decodingLocalAudioStart[source] = null;
            errorStreak[source] = result === "error" ? errorStreak[source] + 1 : 0;
            return result === true || (result === "error" && !periodic);
          };
          do {
            const didSystem = await drainChunk("system");
            const didMic = !shouldStopLocalDrain() && (await drainChunk("mic"));
            if (!didSystem && !didMic) break;
          } while (!shouldStopLocalDrain());
        } finally {
          decodingLocalAudioStart.mic = null;
          decodingLocalAudioStart.system = null;
          meetingLocalTranscribePromise = null;
        }
      })();
      return meetingLocalTranscribePromise;
    };

    const settleLocalMeetingTranscription = async () => {
      if (meetingLocalTimer) {
        clearInterval(meetingLocalTimer);
        meetingLocalTimer = null;
      }
      await meetingLocalTranscribePromise?.catch(() => {});
    };

    // Whether a stop drops the local audio still waiting for a decode. Signing out
    // promises to keep it, and a reloaded window can still save it by note ID.
    const abandonsLocalBacklog = (reason) => {
      if (reason == null || reason === "user" || reason === "auto-end") return false;
      if (meetingLocalProvider === "self-hosted") return true;
      if (reason === "account-change") return false;
      if (reason !== "window-lost") return true;
      return (
        !meetingLocalWin ||
        meetingLocalWin.isDestroyed() ||
        meetingLocalWin.webContents.isDestroyed()
      );
    };

    const abortLocalDrain = () => {
      meetingLocalBuffers.drainAborted = true;
      if (meetingLocalTimer) {
        clearInterval(meetingLocalTimer);
        meetingLocalTimer = null;
      }
      if (meetingLocalProvider === "self-hosted") meetingSelfHostedConfig?.abort.abort();
    };

    const dropMeetingMicDiarizationCapture = () => {
      if (meetingMicDiarizationStream) {
        if (typeof meetingClockByPcm !== "undefined") {
          meetingClockByPcm.delete(meetingMicDiarizationStream);
        }
        void discardMeetingPcm(meetingMicDiarizationStream);
        meetingMicDiarizationStream = null;
      }
      meetingMicDiarizationStartedAt = null;
    };

    const discardMeetingDiarizationSpools = () => {
      if (meetingDiarizationStream) {
        meetingClockByPcm.delete(meetingDiarizationStream);
        void discardMeetingPcm(meetingDiarizationStream);
        meetingDiarizationStream = null;
      }
      meetingDiarizationStartedAt = null;
      meetingDiarizationOpenFailed = false;
      dropMeetingMicDiarizationCapture();
      meetingMicDiarizationOpenFailed = false;
    };
    this._discardMeetingDiarizationSpools = discardMeetingDiarizationSpools;
    this._onMeetingSharedMicDisabled = () => {
      if (meetingSystemAudioHeard) {
        dropMeetingMicDiarizationCapture();
      }
    };

    const cleanupMeetingSpoolSync = (stream) => {
      if (!stream) return;
      const pcmPath = stream.path;
      meetingClockByPcm.delete(stream);
      const hasOpenFd = typeof stream.fd === "number";
      const unlinkPath = () => {
        if (!pcmPath) return;
        try {
          fs.unlinkSync(pcmPath);
        } catch (_) {}
      };
      try {
        if (hasOpenFd) {
          const fd = stream.fd;
          stream.fd = null;
          fs.closeSync(fd);
        }
      } catch (_) {}
      if (!hasOpenFd && pcmPath) {
        stream.once?.("open", unlinkPath);
        stream.once?.("close", unlinkPath);
      }
      try {
        stream.destroy();
      } catch (_) {}
      unlinkPath();
    };

    this.cleanupActiveDiarizationSpoolsSync = () => {
      meetingDiarizationShuttingDown = true;
      const systemStream = meetingDiarizationStream;
      const micStream = meetingMicDiarizationStream;
      meetingDiarizationStream = null;
      meetingMicDiarizationStream = null;
      meetingDiarizationStartedAt = null;
      meetingMicDiarizationStartedAt = null;
      meetingDiarizationOpenFailed = true;
      meetingMicDiarizationOpenFailed = true;
      cleanupMeetingSpoolSync(systemStream);
      cleanupMeetingSpoolSync(micStream);
    };

    const resetMeetingLocalState = () => {
      if (this._activeLocalMeetingLease) {
        this._localModelPolicy.release(this._activeLocalMeetingLease);
        this._activeLocalMeetingLease = null;
      }
      if (meetingLocalTimer) {
        clearInterval(meetingLocalTimer);
        meetingLocalTimer = null;
      }
      if (meetingReclusterTimer) {
        clearInterval(meetingReclusterTimer);
        meetingReclusterTimer = null;
      }
      void stopLiveSpeakerIdentification();
      meetingLiveSpeakerTarget = null;
      meetingLiveSpeakerState = null;
      meetingLiveSpeakerStartedAt = null;
      this._meetingLiveSpeakerClock = null;
      meetingOneOnOneAttendee = null;
      meetingOneOnOneProfileBound = false;
      meetingOneOnOneLink = null;
      meetingOneOnOneConfirmedTurns = 0;
      meetingOneOnOneConfirmedSeconds = 0;
      meetingNoteId = null;
      meetingSpeakerIndexBase = 0;
      this._activeMeetingNoteId = null;
      meetingLocalMode = false;
      this.whisperManager?.serverManager?.setIdleHold?.("meeting", false);
      meetingLocalBuffers = { mic: [], system: [] };
      if (meetingDiarizationStream) {
        if (typeof meetingClockByPcm !== "undefined") {
          meetingClockByPcm.delete(meetingDiarizationStream);
        }
        void discardMeetingPcm(meetingDiarizationStream);
        meetingDiarizationStream = null;
      }
      meetingDiarizationStartedAt = null;
      if (typeof meetingDiarizationOpenFailed !== "undefined") {
        meetingDiarizationOpenFailed = false;
      }
      dropMeetingMicDiarizationCapture();
      if (typeof meetingMicDiarizationOpenFailed !== "undefined") {
        meetingMicDiarizationOpenFailed = false;
      }
      meetingSystemAudioHeard = false;
      meetingSystemAudioHandover.reset();
      meetingSustainedSystemAudio.reset();
      meetingAnySystemAudioHeard = false;
      meetingDiarizationSegments = [];
      meetingLiveIdentifications = [];
      meetingRetractedMicSegments = [];
      if (typeof resetGatewayOnlineDiarizationState === "function") {
        resetGatewayOnlineDiarizationState();
      }
      meetingLocalWin = null;
      meetingConnectionOptions = null;
      meetingConnectionWin = null;
      meetingLocalTranscript = "";
      meetingLocalProvider = null;
      meetingLocalModel = null;
      meetingLocalLanguage = null;
      meetingSelfHostedConfig?.abort.abort();
      meetingSelfHostedConfig = null;
      meetingPendingMicChunks = [];
      meetingPendingAnalysisMicChunks = [];
      meetingSystemChunkReceivedAt = null;
      resetPendingMicFinals();
      meetingAecEnabled = false;
      meetingStartedAt = null;
      meetingEchoLeakDetector.reset();
    };

    let dictationPreviewMode = false;
    let dictationPreviewBuffer = [];
    let dictationPreviewTimer = null;
    let dictationPreviewTranscribing = false;
    let dictationPreviewProvider = null;
    let dictationPreviewModel = null;
    let dictationPreviewLanguage = null;
    let dictationPreviewSessionActive = false;
    let dictationPreviewChunkCount = 0;
    // Online-runtime models stream here instead of the 1.5s chunked path.
    let dictationPreviewStream = null;
    let dictationPreviewPolicyError = null;
    // false = headless streaming session (commit-only, no preview window).
    let dictationPreviewDisplay = true;
    // Bumped on every reset so async preview work can detect a stale session.
    let dictationPreviewGen = 0;
    // Cloud partials can arrive faster than the preview window is created. Keep
    // preview updates, completion, and dismissal ordered so a late partial can
    // never overwrite the final result or reopen a dismissed window.
    let dictationPreviewOperation = Promise.resolve();

    const queueDictationPreviewOperation = (operation) => {
      const result = dictationPreviewOperation.catch(() => {}).then(operation);
      dictationPreviewOperation = result.then(
        () => undefined,
        () => undefined
      );
      return result;
    };

    const resetDictationPreviewState = ({ preserveSession = false } = {}) => {
      dictationPreviewPolicyError = null;
      dictationPreviewGen++;
      if (dictationPreviewTimer) {
        clearInterval(dictationPreviewTimer);
        dictationPreviewTimer = null;
      }
      if (dictationPreviewStream) {
        dictationPreviewStream.abort();
        dictationPreviewStream = null;
      }
      dictationPreviewMode = false;
      if (!preserveSession) {
        dictationPreviewSessionActive = false;
      }
      dictationPreviewBuffer = [];
      dictationPreviewTranscribing = false;
      dictationPreviewProvider = null;
      dictationPreviewModel = null;
      dictationPreviewLanguage = null;
      dictationPreviewDisplay = true;
    };

    this._stopLocalDictationPreview = () => {
      if (!dictationPreviewMode) return;
      resetDictationPreviewState();
      this.windowManager.hideTranscriptionPreview();
    };

    const stopDictationPreviewForPolicy = (error) => {
      resetDictationPreviewState();
      dictationPreviewPolicyError = error;
      this.windowManager.hideTranscriptionPreview();
      return { success: false, error: error.message, code: error.code, streamed: false, text: "" };
    };

    const startDictationPreviewTimer = () => {
      if (!dictationPreviewTimer) {
        dictationPreviewTimer = setInterval(() => transcribeDictationPreviewChunk(), 1500);
      }
    };

    const transcribeDictationPreviewChunk = async () => {
      // The chunked path only feeds the preview window.
      if (!dictationPreviewDisplay) return;
      if (dictationPreviewTranscribing) return;
      if (!dictationPreviewBuffer.length) return;

      const gen = dictationPreviewGen;
      const provider = dictationPreviewProvider;
      const model = dictationPreviewModel;
      const language = dictationPreviewLanguage;
      dictationPreviewTranscribing = true;
      try {
        const pcm = Buffer.concat(dictationPreviewBuffer);
        dictationPreviewBuffer = [];

        const { rms, sampleCount } = computeChunkStats(pcm);
        debugLogger.debug("Dictation preview chunk", {
          pcmBytes: pcm.length,
          rms: rms.toFixed(6),
          samples: sampleCount,
        });
        if (rms < 0.002) return;

        const wav = pcm16ToWav(pcm);

        let result;
        if (isSherpaLocalProvider(provider)) {
          result = await this.parakeetManager.transcribeLocalParakeet(wav, {
            model,
            language,
          });
        } else {
          const vadOptions = this._resolveWhisperVadOptions("dictation");
          result = await transcribeWithDictionary(
            this.whisperManager,
            wav,
            { model, language, ...vadOptions },
            this._getDictionaryTiers(),
            { onEcho: "discard" }
          );
        }

        if (gen !== dictationPreviewGen) return;
        if (result?.success && result.text?.trim()) {
          this.windowManager.appendTranscriptionPreview(result.text.trim());
        } else if (result && !result.success) {
          if (isLocalModelPolicyRefusal(result)) {
            stopDictationPreviewForPolicy(
              Object.assign(new Error(result.error), { code: result.code })
            );
            return;
          }
          debugLogger.warn("Dictation preview chunk returned failure", {
            error: result.error || result.message,
            provider,
          });
        }
      } catch (error) {
        if (gen !== dictationPreviewGen) return;
        if (isLocalModelPolicyRefusal(error)) {
          stopDictationPreviewForPolicy(error);
          return;
        }
        debugLogger.error("Dictation preview transcription chunk failed", {
          error: error.message,
          provider,
        });
      } finally {
        if (gen === dictationPreviewGen) dictationPreviewTranscribing = false;
      }
    };

    const stopMeetingReconnect = () => {
      clearTimeout(gatewayLimitTimer);
      meetingConnectionWin = null;
      const cancel = cancelMeetingReconnect;
      cancelMeetingReconnect = null;
      cancel?.();
    };

    // A replaced socket can still owe a final when the recording stops.
    const drainMeetingStream = (stream, { commit = true } = {}) => {
      if (!stream || drainingMeetingStreams.has(stream)) return;
      const disconnectPromise = commit ? stream.disconnect() : stream.disconnect({ commit: false });
      const drained = disconnectPromise
        .then((result) => {
          if (result?.partialTranscript || result?.finalStatus === "failed")
            meetingTranscriptIncomplete = true;
        })
        .catch(() => {});
      drainingMeetingStreams.set(stream, drained);
      void drained.then(() => drainingMeetingStreams.delete(stream));
    };

    const resetMeetingStreamingState = () => {
      this._meetingMicStreaming = null;
      this._meetingSystemStreaming = null;
      meetingSendCounts = { mic: 0, system: 0 };
      meetingMicStatsLogCount = 0;
      meetingLiveSpeakerTarget = null;
      meetingLiveSpeakerStartedAt = null;
      this._meetingLiveSpeakerClock = null;
      meetingPendingMicChunks = [];
      meetingPendingAnalysisMicChunks = [];
      meetingSystemChunkReceivedAt = null;
      resetPendingMicFinals();
      meetingAecEnabled = false;
      meetingEchoLeakDetector.reset();
      this._meetingHallucinationGuard?.reset();
      meetingReconnectPromise = null;
      meetingFatalErrorSent = false;
      meetingReconnectCount = 0;
      meetingReconnectedAt = 0;
      this._meetingReconnectFollowUpCount = 0;
      meetingConnectionOptions = null;
      meetingConnectionWin = null;
      meetingConnectionKey = null;
      meetingPreparedSessionId = null;
      meetingTranscriptIncomplete = false;
      resetMeetingReconnectAudio();
    };

    const disconnectMeetingStreaming = async ({
      flushPending = false,
      replayQueued = false,
      commit = true,
    } = {}) => {
      // A dropped track's final audio lives only in the reconnect queue. Give
      // that handshake a deadline once the capture and AEC tails have arrived.
      if (
        replayQueued &&
        meetingReconnectPromise &&
        cancelMeetingReconnect &&
        (meetingReconnectAudioBytes.mic || meetingReconnectAudioBytes.system)
      ) {
        let timeout;
        try {
          const replayed = await Promise.race([
            meetingReconnectPromise,
            new Promise((resolve) => {
              timeout = setTimeout(resolve, MEETING_STOP_REPLAY_TIMEOUT_MS);
            }),
          ]);
          // A replay empties the queue. A reconnect that was cancelled or overtaken
          // also answers true, but leaves its audio queued. A policy stop clears the
          // options and explains itself.
          const stillQueued =
            meetingConnectionOptions &&
            (meetingReconnectAudioBytes.mic || meetingReconnectAudioBytes.system);
          if (!replayed || stillQueued) meetingTranscriptIncomplete = true;
        } catch {
          meetingTranscriptIncomplete = true;
        } finally {
          clearTimeout(timeout);
        }
      }
      stopMeetingReconnect();
      drainMeetingStream(this._meetingMicStreaming, { commit });
      drainMeetingStream(this._meetingSystemStreaming, { commit });
      await Promise.all(drainingMeetingStreams.values());

      if (flushPending) {
        flushPendingMicFinals(true);
      }

      const partialTranscript = replayQueued && meetingTranscriptIncomplete;
      resetMeetingStreamingState();
      return partialTranscript;
    };

    const clearMeetingSystemAudioSilenceTimer = (heard = false) => {
      if (heard) meetingAnySystemAudioHeard = true;
      if (meetingSystemAudioSilenceTimer) {
        clearTimeout(meetingSystemAudioSilenceTimer);
        meetingSystemAudioSilenceTimer = null;
      }
    };

    // One-shot: system capture is active but nothing audible has arrived by the
    // deadline, so tell the meeting window the remote side may be missing from
    // the transcript. Audio arriving before the deadline cancels it outright;
    // the toast itself is time-boxed by the renderer, not by later audio.
    const armMeetingSystemAudioSilenceTimer = (win, systemAudioStrategy) => {
      clearMeetingSystemAudioSilenceTimer();
      if (meetingAnySystemAudioHeard || meetingSystemAudioHeard) return;
      meetingSystemAudioSilenceTimer = setTimeout(() => {
        meetingSystemAudioSilenceTimer = null;
        if (meetingAnySystemAudioHeard || meetingSystemAudioHeard) return;
        debugLogger.debug(
          "Meeting system audio still silent past warning window",
          { systemAudioStrategy, timeoutMs: MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS },
          "meeting"
        );
        if (win && !win.isDestroyed()) {
          win.webContents.send("meeting-system-audio-silent", { systemAudioStrategy });
        }
      }, MEETING_SYSTEM_AUDIO_SILENCE_WARNING_MS);
    };

    const clearMeetingSystemAudioTicker = () => {
      if (meetingSystemAudioTicker) {
        clearInterval(meetingSystemAudioTicker);
        meetingSystemAudioTicker = null;
      }
    };

    const stopMeetingSystemAudioWatchdog = () => {
      clearMeetingSystemAudioTicker();
      // Detaches the capture too, which strands any restart still in flight.
      meetingSystemAudioWatchdog.stop();
      meetingSystemAudioWatchdogWin = null;
    };

    // Rolling counterpart to the one-shot warning above, which only covers a
    // session that never produced audio and stops watching once any arrives.
    const startMeetingSystemAudioWatchdog = (win, systemAudioStrategy) => {
      // Deliberately not stopMeetingSystemAudioWatchdog(): capture is already
      // running and attached by this point, and detaching it here would leave a
      // watchdog that reports stalls it cannot recover from.
      clearMeetingSystemAudioTicker();
      meetingSystemAudioWatchdogWin = win;
      meetingSystemAudioWatchdog.start({
        systemAudioStrategy,
        // Only the macOS tap delivers a chunk every period regardless of what
        // is playing; a gap from the loopback helpers proves nothing.
        watchesDelivery: systemAudioStrategy === "native",
      });
      meetingSystemAudioTicker = setInterval(
        () => meetingSystemAudioWatchdog.tick(),
        MEETING_SYSTEM_AUDIO_TICK_MS
      );
    };

    const rollbackMeetingTranscriptionStart = async () => {
      if (typeof clearMeetingPreparedIdleTimer === "function") clearMeetingPreparedIdleTimer();
      stopMeetingReconnect();
      abortLocalDrain();
      clearMeetingSystemAudioSilenceTimer();
      stopMeetingSystemAudioWatchdog();
      if (this.audioTapManager) {
        await this.audioTapManager.stop().catch(() => {});
      }
      if (this.linuxPortalAudioManager) {
        await this.linuxPortalAudioManager.stop().catch(() => {});
      }
      if (this.windowsLoopbackAudioManager) {
        await this.windowsLoopbackAudioManager.stop().catch(() => {});
      }
      await stopMeetingAec();
      await stopLiveSpeakerIdentification().catch(() => {});
      // Late finals from either path must land before the reset clears them.
      await settleLocalMeetingTranscription();
      await disconnectMeetingStreaming().catch(() => {});
      resetMeetingLocalState();
      this.activeMeetingSpeakerConfig = null;
    };

    const setupDictationCallbacks = (streaming, event, capture) => {
      if (streaming.requiresLiveCapture && capture?.kind !== "live") return;
      const ownsCallbacks =
        capture?.kind === "live" ||
        streaming instanceof HostedSttStreaming ||
        streaming instanceof SarvamRealtimeStreaming;
      const canNotify = () =>
        !event.sender.isDestroyed?.() &&
        (!ownsCallbacks || this._dictationStreaming === streaming) &&
        (capture?.kind !== "live" || liveDictationCapture === capture);
      if (streaming instanceof HostedSttStreaming) {
        streaming.onClose?.();
        const ownerGone = () => {
          streaming.disconnect().catch(() => {});
          if (this._dictationStreaming === streaming) this._dictationStreaming = null;
        };
        event.sender.once?.("destroyed", ownerGone);
        streaming.onClose = () => event.sender.removeListener?.("destroyed", ownerGone);
      }
      streaming.onPartialTranscript = (text) => {
        if (!canNotify()) return;
        event.sender.send("dictation-realtime-partial", text);
        if (this._dictationPreviewEnabled && text) {
          this.windowManager.showTranscriptionPreview(text);
        }
      };
      streaming.onFinalTranscript = (text) => {
        if (canNotify()) event.sender.send("dictation-realtime-final", text);
      };
      streaming.onLanguage = (metadata) => {
        if (canNotify()) event.sender.send("dictation-realtime-language", metadata);
      };
      streaming.onError = (err) => {
        if (!canNotify()) return;
        const error =
          capture?.id && err.fatal
            ? { ...ipcErrorFields(err), sarvamCaptureId: capture.id }
            : err.message;
        event.sender.send("dictation-realtime-error", error);
        if (this._dictationPreviewEnabled) this.windowManager.hideTranscriptionPreview();
      };
      streaming.onSessionEnd = (data) => {
        if (!canNotify()) return;
        event.sender.send("dictation-realtime-session-end", data || {});
        if (this._dictationPreviewEnabled) this.windowManager.hideTranscriptionPreview();
      };
    };

    const DICTATION_IDLE_TIMEOUT_MS = WARM_IDLE_TIMEOUT_MS;
    const HOSTED_STT_IDLE_TIMEOUT_MS = 60 * 1000;

    // A managed Hosted STT start owns the connection until its stop. Warmups are for
    // the next recording, so they neither replace this one's connection nor expire
    // it as idle. Other routes cue the user only once connected, so they keep
    // redialling over a warmup.
    // Only a cancel stops a start in progress: a tap to stop waits for it to settle.
    let dictationStopGeneration = 0;
    const watchedDictationRenderers = new WeakSet();
    // A renderer that reloads or closes mid-recording never sends its stop.
    const releaseRecordingWithRenderer = (sender) => {
      if (watchedDictationRenderers.has(sender)) return;
      watchedDictationRenderers.add(sender);
      const release = () => {
        if (dictationRecordingOwner?.sender === sender) dictationRecordingOwner = null;
      };
      sender.on("did-start-loading", release);
      sender.once("destroyed", release);
    };

    const clearDictationIdleTimer = () => {
      if (this._dictationIdleTimer) {
        clearTimeout(this._dictationIdleTimer);
        this._dictationIdleTimer = null;
      }
    };

    const startDictationIdleTimer = () => {
      clearDictationIdleTimer();
      if (dictationRecordingOwner) return;
      const idleTimeoutMs =
        this._dictationStreaming instanceof HostedSttStreaming
          ? HOSTED_STT_IDLE_TIMEOUT_MS
          : this._dictationStreaming instanceof ZoomScribeStreaming
            ? ZOOM_SCRIBE_WARM_IDLE_MS
            : DICTATION_IDLE_TIMEOUT_MS;
      this._dictationIdleTimer = setTimeout(() => {
        this._dictationIdleTimer = null;
        if (this._dictationStreaming) {
          debugLogger.debug("Closing idle dictation warmup connection");
          this._dictationStreaming.disconnect({ commit: false }).catch(() => {});
          this._dictationStreaming = null;
        }
      }, idleTimeoutMs);
      this._dictationIdleTimer.unref?.();
    };

    // Cloud selects its OpenAI model when minting the token. The saved model belongs to BYOK.
    const dictationSessionModel = (provider, options) => {
      if (provider !== "openai-realtime") return options.model;
      return (options.mode === "byok" && options.model) || DEFAULT_OPENAI_REALTIME_MODEL;
    };

    // What a dictation connection was opened for; a start or warmup reuses one
    // only when nothing about the route changed and, for a connection that reads
    // a saved key, no key was saved since. OpenAI pins the language when the
    // session is configured (BYOK session.update, or the cloud token request), so
    // it is part of that route; the other providers never send it at connect.
    const dictationConnectionKey = (options) => {
      const provider = options.provider || "openai-realtime";
      const readsSavedKey = options.mode === "byok" || provider === "tinfoil-realtime";
      const model = dictationSessionModel(provider, options);
      return JSON.stringify([
        provider,
        options.mode,
        model,
        options.baseUrl,
        provider === HOSTED_STT_PROVIDER ? options.transcriptionMode : null,
        options.pipelineOptions,
        readsSavedKey ? credentialGeneration : null,
        provider === "openai-realtime"
          ? OpenAIRealtimeStreaming.normalizeLanguage(options.language, model)
          : null,
        // Zoom Scribe's session.update pins the language at connect time.
        provider === "zoom-realtime" ? options.language || null : null,
      ]);
    };

    const connectDictationStreaming = async (event, options, capture) => {
      // Older renderers did not label the OpenAI dictation adapter. Dictation
      // realtime was OpenAI-only before Tinfoil support, so preserve that
      // established default while requiring new adapters to be explicit.
      options = {
        ...options,
        provider: options?.provider || "openai-realtime",
      };

      if (this._dictationConnectPromise) {
        const previous = this._dictationConnectPromise.catch(() => {});
        if (capture)
          await runAbortableOperation(
            () => previous,
            this._productRequestContext.getStore().signal
          );
        else await previous;
      }
      // A retiring take cannot claim the warmup it was waiting on.
      if (capture) capture.controller.signal.throwIfAborted();
      ownProductStream(capture ? null : this._dictationStreaming);

      clearDictationIdleTimer();
      this._dictationPreviewEnabled = !!options.preview;

      // The renderer is already streaming frames when a start redials (it wires
      // the worklet before calling start), so the old session is retired without
      // a wait, and without a commit where the client supports skipping it: a
      // commit would only surface its head as a final from the wrong session.
      // Frames that reached the old session before the start are dropped with it.
      if (this._dictationStreaming) {
        retireStreaming(this._dictationStreaming);
        this._dictationStreaming = null;
      }

      const connectInner = async () => {
        const isCloud = options.mode !== "byok";
        // Dictation renderers before 1.8.4 omit `provider` and mean OpenAI; the
        // default lives here, at the boundary, so the token allowlist stays
        // fail-closed for genuinely unknown providers (#1624).
        const provider = options.provider ?? "openai-realtime";
        const liveDictation = isByokLiveCaptureStream({
          providerName: provider,
          cloudTranscriptionMode: options.mode,
          cloudTranscriptionModel: options.model,
        });
        const streaming =
          provider === HOSTED_STT_PROVIDER
            ? new HostedSttStreaming(isCloud ? MANAGED_STREAM_OPTIONS : {})
            : provider === "zoom-realtime"
              ? new ZoomScribeStreaming()
              : provider === "sarvam"
                ? new SarvamRealtimeStreaming()
                : provider === "elevenlabs-realtime"
                  ? new ElevenLabsStreaming()
                  : new OpenAIRealtimeStreaming();
        if (liveDictation) streaming.requiresLiveCapture = true;
        if (provider === HOSTED_STT_PROVIDER)
          streaming.onUsageError = (metadata) =>
            debugLogger.error("Combined cleanup usage could not be recorded", metadata);
        if (capture) capture.streaming = streaming;
        setupDictationCallbacks(streaming, event, capture);
        // Assign before the token fetch (a real network round trip) so
        // dictation-realtime-send has a live instance to buffer into instead
        // of silently dropping the start of the recording.
        streaming.beginConnecting?.();
        streaming.connectionKey = dictationConnectionKey(options);
        this._dictationStreaming = streaming;
        ownProductStream(streaming);
        try {
          if (provider === "sarvam") {
            if (isCloud) throw new Error("Sarvam dictation requires a personal API key");
            await streaming.connect({
              sarvamMode: options.sarvamMode,
              apiKey: sarvamKeyForGeneration(capture?.keyGeneration),
              model: options.model,
              language: options.language,
              keyterms: options.keyterms,
            });
            return;
          }
          if (provider === HOSTED_STT_PROVIDER) {
            if (isCloud) {
              await connectHostedSttSession({
                streaming,
                getApiUrl,
                proxyFetch,
                tokenStore,
                withPolicyHeaders,
                pipelineOptions: options.pipelineOptions,
              });
            } else {
              await streaming.connect({
                apiKey: this.environmentManager.getCustomTranscriptionKey(),
                headers:
                  options.transcriptionMode === "self-hosted"
                    ? selfHostedRequest("dictation").headers
                    : {},
                baseUrl: options.baseUrl,
              });
            }
            return;
          }
          if (provider === "zoom-realtime") {
            const apiKey = await fetchRealtimeToken(event, { mode: options.mode, provider });
            await streaming.connect({
              apiKey,
              model: options.model,
              language: options.language,
              keyterms: options.keyterms,
              context: "dictation",
            });
            return;
          }
          if (provider === "elevenlabs-realtime" && isCloud) {
            throw new Error("ElevenLabs dictation requires a personal API key");
          }
          const model = dictationSessionModel(provider, options);
          const tokenOptions = {
            mode: options.mode,
            provider,
            purpose: "dictation",
            ...(provider === "openai-realtime"
              ? {
                  // Cloud sessions are configured server-side when the secret is minted;
                  // the server also owns the managed model, so only the language is sent.
                  language:
                    OpenAIRealtimeStreaming.normalizeLanguage(options.language, model) ?? undefined,
                }
              : {}),
          };
          const liveSignal =
            capture?.kind === "live" ? this._productRequestContext.getStore().signal : undefined;
          const apiKey = liveSignal
            ? await runAbortableOperation(() => fetchRealtimeToken(event, tokenOptions), liveSignal)
            : await fetchRealtimeToken(event, tokenOptions);
          liveSignal?.throwIfAborted();
          ownProductStream(streaming);
          if (provider === "elevenlabs-realtime") {
            await streaming.connect({
              apiKey,
              model,
              language: options.language,
              keyterms: options.keyterms,
              sampleRate: options.sampleRate || 16000,
              streamLabel: "mic",
            });
          } else if (provider === "tinfoil-realtime") {
            const tinfoilModel = options.model || TINFOIL_REALTIME_MODEL;
            await streaming.connect({
              apiKey,
              model: tinfoilModel,
              // The capture worklet emits 16kHz PCM; declare the true rate.
              inputRate: 16000,
              createSocket: (signal) =>
                createTinfoilRealtimeSocket({ model: tinfoilModel, apiKey, signal }),
            });
          } else {
            await streaming.connect({
              apiKey,
              model,
              language: options.language,
              // OpenAI rejects rates below 24kHz; the 16kHz capture is upsampled instead.
              captureRate: 16000,
              preconfigured: isCloud,
            });
          }
        } catch (err) {
          if (provider === HOSTED_STT_PROVIDER || provider === "sarvam")
            await streaming.disconnect().catch(() => {});
          else if (provider === "elevenlabs-realtime")
            await streaming.disconnect({ commit: false }).catch(() => {});
          if (this._dictationStreaming === streaming) this._dictationStreaming = null;
          throw err;
        }
      };

      const connecting = connectInner();
      this._dictationConnectPromise = connecting;
      try {
        await connecting;
      } finally {
        if (this._dictationConnectPromise === connecting) this._dictationConnectPromise = null;
      }
    };

    const authorizeSelfHostedMeeting = async (options) => {
      assertMeetingProductAllowed(options);
      const { resolveTranscriptionRoute } = await import("./transcriptionRoute.ts");
      const route = resolveSelfHostedMeetingRoute(resolveTranscriptionRoute, options);
      selfHostedRequest("meeting", route);
      return route;
    };

    // Pre-warm: fetch tokens + connect WebSockets before user hits record
    const prepareMeetingTranscription = async (event, options = {}, signal) => {
      const isRecordingActive = () => meetingStartedAt != null || Boolean(meetingLocalTimer);
      const isRecordingOrStarting = () =>
        isRecordingActive() || meetingTranscriptionStartInProgress;

      if (meetingTranscriptionStartInProgress || meetingTranscriptionPrepareInProgress) {
        debugLogger.debug("Meeting transcription prepare already in progress, ignoring");
        return { success: false, error: "Operation in progress" };
      }

      const wasRecordingAtEntry = isRecordingActive();
      const prepareGeneration = (this._meetingPrepareGeneration || 0) + 1;
      this._meetingPrepareGeneration = prepareGeneration;
      const cancelController =
        typeof AbortController === "function"
          ? new AbortController()
          : {
              signal: { aborted: false },
              abort() {
                this.signal.aborted = true;
              },
            };
      this._meetingPrepareAbortController = cancelController;
      meetingTranscriptionPrepareInProgress = true;

      const isStalePrepare = () =>
        prepareGeneration !== this._meetingPrepareGeneration ||
        cancelController.signal.aborted ||
        signal?.aborted ||
        meetingTranscriptionStartInProgress ||
        (!wasRecordingAtEntry && isRecordingActive());

      const preparePromise = (async () => {
        let timeoutHandle = null;
        try {
          const startingKey = getMeetingConnectionKey(options);
          options = await resolveEnterpriseMeetingOptions(event, options);
          if (isStalePrepare()) {
            return { success: false, error: "Prepare cancelled" };
          }

          if (!ALLOWED_MEETING_PROVIDERS.has(options.provider)) {
            return { success: false, error: `Unsupported provider: ${options.provider}` };
          }

          if (options.provider === "local") {
            const lease = await acquireLocalMeetingLease(options);
            if (lease) this._localModelPolicy.release(lease);
            if (isStalePrepare()) {
              return { success: false, error: "Prepare cancelled" };
            }
            return { success: true };
          }

          if (options.provider === "self-hosted") {
            try {
              await authorizeSelfHostedMeeting(options);
            } catch (error) {
              return toPolicyFailure(error);
            }
            if (isStalePrepare()) {
              return { success: false, error: "Prepare cancelled" };
            }
            return { success: true };
          }

          const { mode: systemAudioMode } = await getMeetingSystemAudioPlan();
          if (isStalePrepare()) {
            return { success: false, error: "Prepare cancelled" };
          }

          const requestedConnectionKey = getMeetingConnectionKey(options);
          const explicitSessionId =
            typeof options.sessionId === "string" && options.sessionId.length > 0
              ? options.sessionId
              : null;
          const prepareSessionId =
            explicitSessionId || (isCloudMeteredMeeting(options) ? crypto.randomUUID() : null);
          assertMeetingCredential(options, startingKey);

          if (
            isMeetingStreamingConnected(systemAudioMode) &&
            meetingConnectionKey === requestedConnectionKey &&
            (isRecordingActive() ||
              !isCloudMeteredMeeting(options) ||
              (Boolean(meetingPreparedSessionId) &&
                (!explicitSessionId || meetingPreparedSessionId === explicitSessionId)))
          ) {
            debugLogger.debug("Meeting transcription already prepared (warm connections)");
            return { success: true, alreadyPrepared: true };
          }

          if (isRecordingActive()) {
            debugLogger.debug("Meeting recording active, skipping mismatched prepare");
            return { success: false, error: "Operation in progress" };
          }

          const timeoutController = new AbortController();
          timeoutHandle = setTimeout(() => {
            timeoutController.abort(new Error("Prepare timed out"));
          }, 15000);
          timeoutHandle.unref?.();

          await connectRealtimeStreaming(
            event,
            prepareSessionId ? { ...options, sessionId: prepareSessionId } : options,
            AbortSignal.any(
              [signal, timeoutController.signal, cancelController.signal].filter(Boolean)
            ),
            startingKey
          );
          if (isStalePrepare()) {
            const newerPrepareInProgress =
              meetingTranscriptionPrepareInProgress &&
              prepareGeneration !== this._meetingPrepareGeneration;
            if (!isRecordingOrStarting() && !newerPrepareInProgress) {
              await disconnectMeetingStreaming({ commit: false });
            }
            return { success: false, error: "Prepare cancelled" };
          }
          meetingPreparedSessionId = prepareSessionId;
          clearMeetingPreparedIdleTimer();
          meetingPreparedIdleTimer = setTimeout(() => {
            meetingPreparedIdleTimer = null;
            if (
              meetingStartedAt == null &&
              !meetingLocalTimer &&
              !meetingTranscriptionStartInProgress
            ) {
              debugLogger.debug("Closing idle prepared meeting transcription streams");
              void disconnectMeetingStreaming({ commit: false });
            }
          }, MEETING_PREPARED_IDLE_TIMEOUT_MS);
          meetingPreparedIdleTimer.unref?.();
          debugLogger.debug("Meeting transcription prepared (meeting streams warm)");
          return { success: true };
        } catch (error) {
          debugLogger.error("Meeting transcription prepare error", { error: error.message });
          return toPolicyFailure(error);
        } finally {
          if (timeoutHandle) clearTimeout(timeoutHandle);
          if (this._meetingPrepareAbortController === cancelController) {
            this._meetingPrepareAbortController = null;
          }
          if (meetingTranscriptionPreparePromise === preparePromise) {
            meetingTranscriptionPreparePromise = null;
          }
          if (prepareGeneration === this._meetingPrepareGeneration) {
            meetingTranscriptionPrepareInProgress = false;
          }
        }
      })();

      meetingTranscriptionPreparePromise = preparePromise;
      return preparePromise;
    };
    handleAudioFeature("meeting-transcription-prepare", "meeting", prepareMeetingTranscription);

    ipcMain.handle("meeting-transcription-cancel", async () => {
      if (meetingStartedAt != null || meetingLocalTimer || meetingTranscriptionStartInProgress) {
        return { success: false, reason: "recording-active" };
      }
      const cancelGeneration = (this._meetingPrepareGeneration || 0) + 1;
      this._meetingPrepareGeneration = cancelGeneration;
      clearMeetingPreparedIdleTimer();
      const inFlightPrepare = meetingTranscriptionPreparePromise;
      this._meetingPrepareAbortController?.abort(new Error("Prepare cancelled"));
      this._meetingPrepareAbortController = null;
      meetingTranscriptionPrepareInProgress = false;
      meetingTranscriptionPreparePromise = null;
      if (inFlightPrepare) {
        await inFlightPrepare.catch(() => {});
      }
      if (
        cancelGeneration === this._meetingPrepareGeneration &&
        meetingStartedAt == null &&
        !meetingLocalTimer &&
        !meetingTranscriptionStartInProgress &&
        !meetingTranscriptionPrepareInProgress &&
        (this._meetingMicStreaming || this._meetingSystemStreaming)
      ) {
        await disconnectMeetingStreaming({ commit: false });
      }
      return { success: true };
    });

    // Tells the renderer that owns a starting meeting how its start is going:
    // "accepted" once main has registered the session, so a stop can cancel it,
    // and "retrying" before each fresh connection attempt.
    const sendMeetingStartProgress = (sender, sessionId, phase) => {
      if (sender?.isDestroyed?.()) return;
      sender?.send?.("meeting-transcription-start-progress", sessionId, phase);
    };

    const startMeetingTranscription = async (event, options, signal) => {
      const checkStartSignal = () => {
        if (!signal?.aborted) return;
        assertMeetingAllowed();
        assertMeetingProductAllowed(options);
        signal.throwIfAborted();
      };
      const startingKey = getMeetingConnectionKey(options);
      options = await resolveEnterpriseMeetingOptions(event, options);
      try {
        checkStartSignal();
        // Wait for any in-flight prepare to finish before starting, unless cancelled.
        if (meetingTranscriptionPreparePromise) {
          debugLogger.debug("Meeting transcription start: waiting for in-flight prepare");
          if (signal) {
            const cancelled = Promise.withResolvers();
            const onAbort = () => cancelled.reject(signal.reason);
            signal.addEventListener("abort", onAbort, { once: true });
            try {
              await Promise.race([meetingTranscriptionPreparePromise, cancelled.promise]);
            } finally {
              signal.removeEventListener("abort", onAbort);
            }
          } else {
            await meetingTranscriptionPreparePromise;
          }
          checkStartSignal();
        }
      } catch (error) {
        return toPolicyFailure(error);
      }

      if (meetingTranscriptionStartInProgress) {
        debugLogger.debug("Meeting transcription start already in progress, ignoring");
        return { success: false, error: "Operation in progress" };
      }

      if (!ALLOWED_MEETING_PROVIDERS.has(options.provider)) {
        return { success: false, error: `Unsupported provider: ${options.provider}` };
      }

      if (typeof clearMeetingPreparedIdleTimer === "function") clearMeetingPreparedIdleTimer();
      meetingTranscriptionStartInProgress = true;
      this.desktopAgent?.endLiveSessionForMeeting();
      let selfHostedRoute = null;
      if (options.provider === "local" || options.provider === "self-hosted") {
        try {
          if (options.provider === "local") {
            this._activeLocalMeetingLease = await acquireLocalMeetingLease(options);
          } else {
            selfHostedRoute = await authorizeSelfHostedMeeting(options);
          }
        } catch (error) {
          meetingTranscriptionStartInProgress = false;
          return toPolicyFailure(error);
        }
      }
      // The lifecycle wrapper is the only caller and always injects the same
      // sessionId it registered; re-deriving one here would silently break
      // scoped stop/auto-end matching.
      const recordingSessionId = options.sessionId;
      meetingStartedAt = Date.now();
      // Stop captures and clears the segments, but a stop that fails partway
      // (the audio tap won't stop) never gets there.
      meetingDiarizationSegments = [];
      meetingLiveIdentifications = [];
      meetingConnectionWin = BrowserWindow.fromWebContents(event.sender);
      meetingReconnectCount = 0;
      meetingReconnectedAt = 0;
      meetingFatalErrorSent = false;
      this.meetingDetectionEngine?.endRecordingSession();
      this.voiceConversation?.endSessionForMeeting();
      this.meetingDetectionEngine?.setUserRecording(true);

      const completeStart = async (result) => {
        checkStartSignal();
        assertMeetingCredential(options, startingKey);
        assertMeetingAllowed();
        await this.meetingDetectionEngine?.beginRecordingSession({
          sessionId: recordingSessionId,
          autoEndEligible: options.autoEndEligible === true,
          ownerWebContents: event.sender,
          noteId: options.noteId ?? null,
          // Renderer loopback may still fail after main chooses its strategy.
          // Auto-end stays fail-safe until the renderer confirms a real source.
          systemAudioAvailable: false,
        });
        checkStartSignal();
        assertMeetingAllowed();
        setMeetingSystemAudioStrategy(result.systemAudioStrategy);
        // Arms on any active system-audio strategy — capture follows platform
        // capability, not call detection — so the warning copy also covers
        // in-person recordings where a silent system tap is expected.
        if (result.systemAudioStrategy && result.systemAudioStrategy !== "unsupported") {
          armMeetingSystemAudioSilenceTimer(meetingConnectionWin, result.systemAudioStrategy);
          startMeetingSystemAudioWatchdog(meetingConnectionWin, result.systemAudioStrategy);
        }
        // The connection may predate the count: warmed up before its note was known, or
        // still opening when the count changed.
        this._applyGatewaySpeakerLimit();
        return {
          ...result,
          sessionId: recordingSessionId,
          speakerIndexBase: meetingSpeakerIndexBase,
        };
      };

      try {
        checkStartSignal();
        const systemAudioPlan = await getMeetingSystemAudioPlan({ refreshWindowsCapability: true });
        checkStartSignal();
        let { mode: systemAudioMode, strategy: systemAudioStrategy } = systemAudioPlan;
        setMeetingSystemAudioStrategy(systemAudioStrategy);
        const requestedConnectionKey = getMeetingConnectionKey(options);
        assertMeetingCredential(options, startingKey);
        meetingEchoLeakDetector.reset();
        this._meetingPartialEchoTracker?.reset();
        const resetMeetingHallucinationGuard = () => {
          if (!this._meetingHallucinationGuard) return;
          const resolveDictionaryTerms = () => {
            if (Array.isArray(options.keyterms) && options.keyterms.length > 0) {
              return options.keyterms;
            }
            const tiers =
              typeof this._getDictionaryTiers === "function" ? this._getDictionaryTiers() : [];
            const [personal = [], space = [], workspace = []] = Array.isArray(tiers) ? tiers : [];
            const attendeeNames =
              options.noteId &&
              typeof this._getNoteNonSelfParticipants === "function" &&
              typeof extractAttendeeNames === "function"
                ? extractAttendeeNames(this._getNoteNonSelfParticipants(options.noteId))
                : [];
            const merged = [...personal, ...attendeeNames, ...space, ...workspace].filter(Boolean);
            return merged.length > 0 ? merged : undefined;
          };
          this._meetingHallucinationGuard.reset({
            languages: fragmentFilterLanguages(options),
            dictionaryTerms: resolveDictionaryTerms(),
          });
        };
        resetMeetingHallucinationGuard();
        meetingOneOnOneAttendee = resolveOneOnOneAttendeeForNote(options.noteId);
        meetingOneOnOneProfileBound = false;
        meetingOneOnOneLink = null;
        meetingOneOnOneConfirmedTurns = 0;
        meetingOneOnOneConfirmedSeconds = 0;
        meetingNoteId = options.noteId ?? null;
        meetingSpeakerIndexBase = this._resolveMeetingSpeakerIndexBase(
          meetingNoteId,
          options.speakerIndexBase
        );
        this._activeMeetingNoteId = meetingNoteId;

        // Seed the speaker cap from the note/calendar participants up front so live
        // identification isn't stuck at the default if the renderer never pushes a config.
        // One pushed while connecting is kept, unless a start that was cancelled left it.
        if (
          !this.activeMeetingSpeakerConfig ||
          this._meetingSpeakerConfigSessionId !== recordingSessionId
        ) {
          this.activeMeetingSpeakerConfig = this._resolveInitialMeetingSpeakerConfig(meetingNoteId);
        }
        if (options?.sharedMic === true && this.activeMeetingSpeakerConfig) {
          this.activeMeetingSpeakerConfig = {
            ...this.activeMeetingSpeakerConfig,
            sharedMic: true,
          };
        }

        if (systemAudioMode === "unsupported" && this._meetingSystemStreaming?.isConnected) {
          await this._meetingSystemStreaming.disconnect().catch(() => ({ text: "" }));
          this._meetingSystemStreaming = null;
        }

        // If already prepared (warm connections from prepare), just re-attach handlers.
        // Cloud-metered sessions must only reuse a warm socket admitted for the exact same sessionId.
        const canReuseWarmSession =
          !isCloudMeteredMeeting(options) ||
          (Boolean(meetingPreparedSessionId) && meetingPreparedSessionId === options.sessionId);
        if (
          !meetingLocalMode &&
          isMeetingStreamingConnected(systemAudioMode) &&
          meetingConnectionKey === requestedConnectionKey &&
          canReuseWarmSession
        ) {
          meetingPreparedSessionId = null;
          debugLogger.debug("Meeting transcription start: reusing warm connections");
          meetingConnectionOptions = options;
          const win = BrowserWindow.fromWebContents(event.sender);
          attachMeetingStreamingHandlers(this._meetingMicStreaming, win, "mic");
          if (systemAudioMode !== "unsupported") {
            attachMeetingStreamingHandlers(this._meetingSystemStreaming, win, "system");
          }
          await startMeetingAec(systemAudioMode);
          await startLiveSpeakerIdentification(win, systemAudioMode);
          ({ systemAudioMode, systemAudioStrategy } = await startMeetingSystemAudio(
            event,
            systemAudioMode,
            systemAudioStrategy,
            "during warm-start reuse"
          ));
          return await completeStart({
            success: true,
            systemAudioMode,
            systemAudioStrategy,
            oneOnOneAttendee: meetingOneOnOneAttendee,
          });
        }

        if (options.provider === "local" || options.provider === "self-hosted") {
          const isSelfHostedMeeting = options.provider === "self-hosted";
          if (isSelfHostedMeeting) assertMeetingProductAllowed(options);
          await disconnectMeetingStreaming();
          // The reset clears the options and window this start already chose.
          meetingConnectionOptions = options;
          meetingConnectionWin = BrowserWindow.fromWebContents(event.sender);
          resetMeetingHallucinationGuard();
          meetingLocalMode = true;
          meetingLocalProvider = isSelfHostedMeeting
            ? "self-hosted"
            : options.localProvider || "whisper";
          if (!isSelfHostedMeeting && !isSherpaLocalProvider(meetingLocalProvider)) {
            this.whisperManager?.serverManager?.setIdleHold?.("meeting", true);
          }
          meetingLocalModel = isSelfHostedMeeting ? null : options.localModel || null;
          meetingLocalLanguage = options.language || null;
          meetingSelfHostedConfig = isSelfHostedMeeting
            ? {
                route: selfHostedRoute,
                options,
                abort: new AbortController(),
                retried: new WeakSet(),
                reportedCode: null,
              }
            : null;
          meetingLocalWin = BrowserWindow.fromWebContents(event.sender);
          meetingLocalBuffers = { mic: [], system: [] };
          meetingLocalTranscript = "";

          await startLiveSpeakerIdentification(meetingLocalWin, systemAudioMode);
          await startMeetingAec(systemAudioMode);
          if (isSelfHostedMeeting) assertMeetingProductAllowed(options);

          const pollIntervalMs =
            typeof LOCAL_MEETING_CHUNK_POLL_MS === "number"
              ? LOCAL_MEETING_CHUNK_POLL_MS
              : LOCAL_MEETING_CHUNK_INTERVAL_MS;
          meetingLocalTimer = setInterval(() => {
            transcribeAllLocalBuffers({ periodic: true });
          }, pollIntervalMs);

          ({ systemAudioMode, systemAudioStrategy } = await startMeetingSystemAudio(
            event,
            systemAudioMode,
            systemAudioStrategy,
            isSelfHostedMeeting ? "in self-hosted meeting mode" : "in local meeting mode"
          ));

          debugLogger.debug(
            isSelfHostedMeeting
              ? "Meeting transcription started in self-hosted mode"
              : "Meeting transcription started in local mode",
            {
              provider: meetingLocalProvider,
              systemAudioMode,
              systemAudioStrategy,
            }
          );

          return await completeStart({
            success: true,
            systemAudioMode,
            systemAudioStrategy,
            oneOnOneAttendee: meetingOneOnOneAttendee,
          });
        }

        meetingRemoteConnectInProgress = true;
        await connectMeetingWithRetry(
          (attemptSignal) => {
            assertMeetingAllowed();
            assertMeetingProductAllowed(options);
            return connectRealtimeStreaming(event, options, attemptSignal, startingKey);
          },
          {
            signal,
            // A policy change ends the start through the same signal as a stop;
            // it reports its own refusal rather than a bare abort.
            explainAbort: () => {
              assertMeetingAllowed();
              assertMeetingProductAllowed(options);
            },
            onRetry: (retry, code) => {
              debugLogger.info(
                "Retrying meeting transcription connection",
                { retry, code },
                "meeting"
              );
              sendMeetingStartProgress(event.sender, recordingSessionId, "retrying");
            },
          }
        ).finally(() => {
          meetingRemoteConnectInProgress = false;
        });
        checkStartSignal();
        const realtimeWin = BrowserWindow.fromWebContents(event.sender);
        await startLiveSpeakerIdentification(realtimeWin, systemAudioMode);
        checkStartSignal();
        await startMeetingAec(systemAudioMode);
        checkStartSignal();
        ({ systemAudioMode, systemAudioStrategy } = await startMeetingSystemAudio(
          event,
          systemAudioMode,
          systemAudioStrategy,
          "in realtime mode"
        ));
        return await completeStart({
          success: true,
          systemAudioMode,
          systemAudioStrategy,
          oneOnOneAttendee: meetingOneOnOneAttendee,
        });
      } catch (error) {
        await rollbackMeetingTranscriptionStart();
        this.meetingDetectionEngine?.endRecordingSession(recordingSessionId);
        this.meetingDetectionEngine?.setUserRecording(false);
        debugLogger.error("Meeting transcription start error", { error: error.message });
        return toPolicyFailure(error);
      } finally {
        meetingTranscriptionStartInProgress = false;
      }
    };

    const sendMeetingAudio = (
      audioBuffer,
      source,
      synthetic = false,
      capturedAt = null,
      sender = null
    ) => {
      if (this._meetingAdmission && !this._meetingAdmission.hasActive(sender)) return;
      const effective = this.effectivePolicyManager.getCurrent();
      if (
        this._audioFeaturePolicy.activeFailure("meeting") ||
        (effective.success &&
          !productOperationAllowed(effective, app.getVersion(), "meeting-transcription", [
            meetingConnectionOptions ?? {},
          ]))
      )
        return;
      const outboundBuffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
      const holdAt = capturedAt;
      const sarvam = meetingConnectionOptions?.provider === "sarvam-realtime";
      if (sarvam) capturedAt ??= captureStartFromDelivery(outboundBuffer, Date.now());
      // Auto-end judges "is anyone audible" from the raw chunk of either
      // channel, before AEC/holdback/muting can swallow it.
      if (!synthetic) {
        this.meetingDetectionEngine?.recordMeetingAudioChunk(source, outboundBuffer);
      }

      if (source === "system") {
        const receivedAt = Date.now();
        // Recovery silence repairs sample clocks, but is not current capture
        // evidence or an AEC reference for the mic arriving now.
        if (!synthetic) {
          meetingEchoLeakDetector.recordSystemChunk(outboundBuffer, receivedAt);
          meetingSystemChunkReceivedAt = receivedAt;
          if (meetingAecEnabled && !this.meetingAecManager?.processSystemBuffer(outboundBuffer)) {
            meetingAecEnabled = false;
          }
          flushPendingMeetingMicChunks();
        }

        // Audio the renderer held through the connect arrives in a burst; its
        // capture time, not its arrival, places its samples.
        const chunkCapturedAt = capturedAt ?? receivedAt;
        if (meetingLiveSpeakerActive && !this._gatewayOnlineDiarizationActive) {
          // identification.startTime counts samples from the first chunk the
          // identifier sees, so the wall-clock anchor has to be the capture of
          // that chunk. Stamping it when identification starts is only correct
          // when capture is already running (the macOS tap); the Windows
          // loopback helper can take seconds to hand over its first buffer, and
          // a stale anchor shifts every label earlier by that gap.
          meetingLiveSpeakerStartedAt ??= chunkCapturedAt;
          if (!this._meetingLiveSpeakerClock && typeof createMeetingCaptureClock === "function") {
            this._meetingLiveSpeakerClock = createMeetingCaptureClock();
          }
          if (Number.isFinite(chunkCapturedAt)) {
            this._meetingLiveSpeakerClock?.append(outboundBuffer, chunkCapturedAt);
          }
          void liveSpeakerIdentifier.feedAudio(outboundBuffer);
        }

        if (this._gatewayOnlineDiarizationActive && meetingDiarizationStartedAt == null) {
          meetingDiarizationStartedAt = chunkCapturedAt;
        }
        if (
          !this._gatewayOnlineDiarizationActive &&
          !meetingDiarizationStream &&
          meetingDiarizationStartedAt == null &&
          (typeof meetingDiarizationOpenFailed === "undefined" || !meetingDiarizationOpenFailed)
        ) {
          if (
            (typeof resolveDiarizationEnabled !== "function" || resolveDiarizationEnabled()) &&
            (!this.diarizationManager || this.diarizationManager.isAvailable())
          ) {
            const opened = openMeetingPcm("system");
            if (opened) {
              meetingDiarizationStartedAt = chunkCapturedAt;
              meetingDiarizationStream = opened;
            }
          }
        }
        if (!this._gatewayOnlineDiarizationActive) {
          writeMeetingPcm(meetingDiarizationStream, outboundBuffer, chunkCapturedAt);
        }

        if (!synthetic) {
          // Every real chunk feeds the watchdog, including actual silence.
          const { rms, peak } = computeChunkStats(outboundBuffer);
          const audible = rms >= MEETING_MIC_SILENCE_RMS || peak >= MEETING_MIC_SILENCE_PEAK;
          meetingSystemAudioWatchdog.recordChunk(audible);
          // The "no system audio" warning is about a dead capture, so any sound
          // answers it; only sustained sound proves the session is a call.
          if (audible) clearMeetingSystemAudioSilenceTimer(true);
          if (!meetingSystemAudioHeard) {
            const confirmedCall = meetingSustainedSystemAudio.recordChunk({
              audible,
              durationMs: outboundBuffer.length / MEETING_PCM_BYTES_PER_MS,
              timestampMs: chunkCapturedAt,
            });
            if (confirmedCall) {
              meetingSystemAudioHeard = true;
              // Drop the mic spool on solo calls to avoid paying its disk cost;
              // hybrid meetings with shared mic enabled keep both channels.
              if (!this?.activeMeetingSpeakerConfig?.sharedMic) {
                dropMeetingMicDiarizationCapture();
              }
            }
          }
        }

        dispatchMeetingAudioBuffer(outboundBuffer, "system", synthetic, capturedAt, receivedAt);
        return;
      }

      if (source === "mic") {
        // Keep a raw mic capture for in-person sessions (before sustained system
        // audio) and for hybrid meetings with shared mic enabled. Written
        // pre-AEC/pre-gate so the timeline stays continuous, like the system
        // capture above.
        if (!meetingSystemAudioHeard || this?.activeMeetingSpeakerConfig?.sharedMic) {
          const micCapturedAt = capturedAt ?? Date.now();
          if (
            !meetingMicDiarizationStream &&
            meetingMicDiarizationStartedAt == null &&
            !meetingMicDiarizationOpenFailed &&
            (typeof resolveDiarizationEnabled !== "function" || resolveDiarizationEnabled()) &&
            (!this.diarizationManager || this.diarizationManager.isAvailable())
          ) {
            // Startup audio the renderer held through the connect arrives in a
            // burst; its capture time, not its arrival, starts the timeline.
            const opened = openMeetingPcm("mic");
            if (opened) {
              meetingMicDiarizationStartedAt = micCapturedAt;
              meetingMicDiarizationStream = opened;
            }
          }
          writeMeetingPcm(meetingMicDiarizationStream, outboundBuffer, micCapturedAt);
        }

        if (processMeetingMicWithAec(outboundBuffer, capturedAt, holdAt)) {
          return;
        }

        if (!meetingMicNeedsReferenceAlignment()) {
          flushPendingMeetingMicChunks();
          const now = Date.now();
          if (
            Object.hasOwn(MEETING_MIC_REFERENCE_ALIGNMENT_MS, meetingSystemAudioStrategy) &&
            typeof meetingSystemChunkReceivedAt !== "undefined" &&
            meetingSystemChunkReceivedAt !== null &&
            now - meetingSystemChunkReceivedAt < MEETING_MIC_REFERENCE_RECENT_MS
          ) {
            dispatchMeetingAudioBuffer(outboundBuffer, "mic", false, capturedAt, now);
            meetingPendingAnalysisMicChunks.push({
              buffer: outboundBuffer,
              queuedAt: now,
              capturedAt,
              holdAt,
            });
            flushPendingMeetingMicChunks();
          } else {
            const analysis = meetingEchoLeakDetector.analyzeMicChunk(
              outboundBuffer,
              capturedAt ?? now
            );
            if (analysis?.shouldMute && !meetingAecEnabled) {
              if (!meetingLocalMode) {
                dispatchMeetingAudioBuffer(
                  Buffer.alloc(outboundBuffer.length),
                  "mic",
                  false,
                  capturedAt,
                  now
                );
              }
              return;
            }
            dispatchMeetingAudioBuffer(outboundBuffer, "mic", false, capturedAt, now, analysis);
          }
          return;
        }

        meetingPendingMicChunks.push({
          buffer: outboundBuffer,
          queuedAt: Date.now(),
          capturedAt,
          holdAt,
        });
        flushPendingMeetingMicChunks();
        return;
      }
    };

    // Only the first chunk tries to open this optional spool. A later retry
    // would leave a gap and shift the post-meeting speaker labels.
    const openMeetingPcm = (source) => {
      if (
        (typeof meetingDiarizationShuttingDown !== "undefined" && meetingDiarizationShuttingDown) ||
        (typeof resolveDiarizationEnabled === "function" && !resolveDiarizationEnabled()) ||
        (this.diarizationManager && !this.diarizationManager.isAvailable())
      ) {
        return null;
      }
      const warn = (error) =>
        debugLogger.warn("Meeting audio unavailable for diarization", {
          source,
          error: error.message,
        });
      try {
        const name = `ow-diarize-raw-${source === "mic" ? "mic-" : ""}${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pcm`;
        const stream = fs.createWriteStream(path.join(getUserTempDir(), name), { mode: 0o600 });
        stream.on("error", warn);
        return stream;
      } catch (error) {
        if (source === "mic") meetingMicDiarizationOpenFailed = true;
        else if (typeof meetingDiarizationOpenFailed !== "undefined") {
          meetingDiarizationOpenFailed = true;
        }
        warn(error);
        return null;
      }
    };

    const writeMeetingPcm = (stream, buffer, capturedAt) => {
      if (!stream || stream.destroyed || stream.writableEnded) return;
      if (typeof resolveDiarizationEnabled === "function" && !resolveDiarizationEnabled()) return;
      if (Number.isFinite(capturedAt)) {
        if (!meetingClockByPcm.has(stream)) {
          meetingClockByPcm.set(stream, createMeetingCaptureClock());
        }
        meetingClockByPcm.get(stream).append(buffer, capturedAt);
      }
      stream.write(buffer);
    };

    const discardMeetingPcm = async (stream) => {
      const pcmPath = await finishMeetingPcm(stream);
      if (pcmPath) fs.unlink(pcmPath, () => {});
    };

    // The Windows helper reports capture_silent when output devices exist but
    // none could be captured for a few seconds (older process-loopback helpers:
    // when their stream was silent while a device was playing). Start renderer
    // loopback beside it; the handover decides whether it takes the channel.
    const degradeMeetingSystemAudioToLoopback = (event) => {
      if (!meetingSystemAudioHandover.begin()) return;
      debugLogger.warn(
        "Windows system audio helper captured only silence, starting renderer loopback beside it",
        {},
        "meeting"
      );
      const win = BrowserWindow.fromWebContents(event.sender);
      if (win && !win.isDestroyed()) {
        win.webContents.send("meeting-system-audio-degraded");
      }
    };

    const completeMeetingSystemAudioHandover = () => {
      debugLogger.info("Renderer loopback took over system audio capture", {}, "meeting");
      meetingSystemAudioWatchdog.detachCapture();
      // Renderer loopback runs on the mic's clock, so the mic stops waiting.
      setMeetingSystemAudioStrategy("loopback");
      void this.windowsLoopbackAudioManager?.stop().catch(() => {});
    };

    const startManagedMeetingSystemAudio = (event, manager, warningLabel, onWarningCode) => {
      const win = BrowserWindow.fromWebContents(event.sender);
      const timeline =
        manager === this.audioTapManager
          ? require("./meetingAudioTimeline")({
              // Only Sarvam's meeting path converts microphone audio to first-sample times.
              anchorsFirstSample: () => meetingConnectionOptions?.provider === "sarvam-realtime",
            })
          : null;
      let captureStarted = false;
      const startCapture = () => {
        if (captureStarted) timeline?.markRestart();
        captureStarted = true;
        return manager.start({
          onChunk: (chunk, nativeClock) => {
            if (!meetingSystemAudioHandover.acceptNativeChunk(chunk)) return;
            if (timeline) {
              timeline.write(
                chunk,
                (buffer, synthetic, capturedAt) =>
                  sendMeetingAudio(buffer, "system", synthetic, capturedAt),
                nativeClock
              );
            } else {
              sendMeetingAudio(chunk, "system");
            }
          },
          onError: (error) => {
            if (win && !win.isDestroyed()) {
              win.webContents.send("meeting-transcription-error", error.message);
            }
          },
          onWarning: (warning) => {
            debugLogger.warn(
              warningLabel,
              { code: warning.code, message: warning.message },
              "meeting"
            );
            onWarningCode?.(warning.code);
          },
        });
      };

      // Keep the native sample timeline through recovery, including the stall
      // before detection and the helper restart. New sessions get a new timeline.
      meetingSystemAudioWatchdog.attachCapture({
        stop: () => manager.stop(),
        start: startCapture,
      });

      return startCapture();
    };

    const fallBackToMicOnly = async (context) => {
      if (this._meetingSystemStreaming?.isConnected) {
        await this._meetingSystemStreaming.disconnect().catch((disconnectError) => {
          debugLogger.debug(
            `System streaming disconnect during ${context} fallback failed`,
            { error: disconnectError.message },
            "meeting"
          );
        });
      }
      this._meetingSystemStreaming = null;
      // No system capture left to recover, so drop the restart hook with it.
      stopMeetingSystemAudioWatchdog();
      await stopLiveSpeakerIdentification().catch(() => {});
    };

    const startMeetingSystemAudio = async (
      event,
      systemAudioMode,
      systemAudioStrategy,
      context
    ) => {
      assertMeetingAllowed();
      if (systemAudioMode === "native") {
        try {
          await startManagedMeetingSystemAudio(
            event,
            this.audioTapManager,
            "macOS system audio tap warning",
            (code) => {
              // The tap is pinned to the devices it saw at creation, so a route
              // change can strand it. Restart before the stall window elapses.
              if (code === "device_invalidated") {
                meetingSystemAudioWatchdog.reportDeviceInvalidated();
              }
            }
          );
          return { systemAudioMode, systemAudioStrategy };
        } catch (error) {
          debugLogger.warn(
            `Native system audio tap failed ${context}, falling back to mic-only`,
            { error: error.message },
            "meeting"
          );
          await fallBackToMicOnly("native");
          return { systemAudioMode: "unsupported", systemAudioStrategy: "unsupported" };
        }
      }

      if (systemAudioStrategy === "wasapi-loopback") {
        try {
          await startManagedMeetingSystemAudio(
            event,
            this.windowsLoopbackAudioManager,
            "Windows system audio warning",
            (code) => {
              if (code === "capture_silent") {
                degradeMeetingSystemAudioToLoopback(event);
              }
            }
          );
          return { systemAudioMode, systemAudioStrategy };
        } catch (error) {
          debugLogger.warn(
            `Windows system audio helper failed ${context}, falling back to renderer loopback`,
            { error: error.message },
            "meeting"
          );
          // The renderer captures via Chromium's display-media loopback when
          // it sees the downgraded strategy in the start result.
          return { systemAudioMode, systemAudioStrategy: "loopback" };
        }
      }

      if (systemAudioStrategy !== "pipewire-loopback") {
        return { systemAudioMode, systemAudioStrategy };
      }

      try {
        await startManagedMeetingSystemAudio(
          event,
          this.linuxPortalAudioManager,
          "Linux PipeWire system audio warning"
        );
        return { systemAudioMode, systemAudioStrategy };
      } catch (error) {
        debugLogger.warn(
          `Linux PipeWire helper failed ${context}, falling back to mic-only`,
          { error: error.message },
          "meeting"
        );
        await fallBackToMicOnly("PipeWire");
        return { systemAudioMode: "unsupported", systemAudioStrategy: "unsupported" };
      }
    };

    // capturedAt marks audio the renderer held while main connected; it is
    // clamped to the connect window so a renderer can't move the timeline.
    ipcMain.on("meeting-transcription-send", (event, audioBuffer, source, capturedAt) => {
      const sender = event?.sender ?? null;
      if (this._meetingAdmission && (!sender || !this._meetingAdmission.hasActive(sender))) return;
      const buffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
      if (source === "system") {
        const route = meetingSystemAudioHandover.acceptRendererChunk(buffer);
        if (route === "drop") return;
        if (route === "takeover") completeMeetingSystemAudioHandover();
      }
      const now = Date.now();
      // Renderer worklet timestamps mark completed blocks. The native macOS
      // timeline, in contrast, already supplies first-sample times directly.
      const blockEnd = Number.isFinite(capturedAt)
        ? Math.min(Math.max(capturedAt, now - MEETING_STARTUP_AUDIO_MAX_AGE_MS), now)
        : null;
      sendMeetingAudio(
        buffer,
        source,
        false,
        blockEnd !== null && meetingConnectionOptions?.provider === "sarvam-realtime"
          ? captureStartFromDelivery(buffer, blockEnd)
          : blockEnd,
        sender
      );
    });

    this._stopMeetingForPolicy = (reason = "policyRestricted", expectedSessionId, auditReason) => {
      if (expectedSessionId && policyMeetingStop?.sessionId !== expectedSessionId) return;
      const wasActive =
        meetingConnectionOptions ||
        meetingLocalMode ||
        meetingTranscriptionStartInProgress ||
        isMeetingStreamingConnected();
      meetingConnectionOptions = null;
      stopMeetingReconnect();
      this._activeEnterpriseAudioMeeting = false;
      for (const stream of new Set([
        this._meetingMicStreaming,
        this._meetingSystemStreaming,
        ...drainingMeetingStreams.keys(),
      ])) {
        if (stream) {
          stream.coldStartBuffer = [];
          stream.disconnect({ commit: false }).catch(() => {});
        }
      }
      abortLocalDrain();
      // An attendee-policy stop has already been sent to the owning renderer by session ID.
      if (wasActive && !expectedSessionId)
        broadcastToWindows("meeting-transcription-error", reason);
      const stopped = meetingTranscriptionLifecycle.stopSession(
        expectedSessionId,
        auditReason ??
          (reason === "accountChanged" || reason === "workspaceChanged"
            ? "account-change"
            : "policy")
      );
      // The renderer still needs this result after its capture cleanup to bind
      // diarization to the resumed note's seed rows.
      if (policyMeetingStop && !policyMeetingStop.promise) policyMeetingStop.promise = stopped;
      void stopped.catch((error) =>
        debugLogger.warn("Policy meeting stop failed", { error: error.message })
      );
    };

    const stopMeetingTranscription = async (expectedSessionId, reason) => {
      // Only a *different* live session blocks teardown — it owns the shared
      // capture now. With no engine session (e.g. after quit-path engine stop)
      // the streams below must still be torn down.
      if (this.meetingDetectionEngine?.endRecordingSession(expectedSessionId) === false) {
        return { success: false, reason: "stale-session" };
      }
      this.meetingDetectionEngine?.setUserRecording(false);
      if (typeof clearMeetingPreparedIdleTimer === "function") clearMeetingPreparedIdleTimer();
      const replayQueued = reason == null || reason === "user" || reason === "auto-end";
      if (!replayQueued) stopMeetingReconnect();
      if (abandonsLocalBacklog(reason)) abortLocalDrain();
      clearMeetingSystemAudioSilenceTimer();
      stopMeetingSystemAudioWatchdog();
      try {
        if (this.audioTapManager) {
          await this.audioTapManager.stop();
        }
        if (this.linuxPortalAudioManager) {
          await this.linuxPortalAudioManager.stop().catch(() => {});
        }
        if (this.windowsLoopbackAudioManager) {
          await this.windowsLoopbackAudioManager.stop().catch(() => {});
        }

        flushPendingMeetingMicChunks(true);
        await stopMeetingAec();

        const liveSpeakerState = await stopLiveSpeakerIdentification().catch(() => null);

        const diarizationSessionId = `diar-${Date.now()}`;
        const diarizationWin = meetingLocalWin || this.windowManager.controlPanelWindow;

        if (meetingLocalMode) {
          try {
            await settleLocalMeetingTranscription();
            await transcribeAllLocalBuffers();
          } catch (err) {
            debugLogger.error("Local meeting final transcription failed", { error: err.message });
          }
          flushPendingMicFinals(true);
          const {
            diarizationPcmPath,
            diarizationSegments,
            retractedSegments,
            diarizationStartedAt,
            diarizedSource,
            captureClock,
            secondaryMicDiarization,
          } = await captureMeetingDiarizationState();
          const transcript =
            buildOrderedTranscriptText(diarizationSegments) || meetingLocalTranscript;
          const sessionSpeakerConfigSnapshot = this.activeMeetingSpeakerConfig;
          const noteIdSnapshot = meetingNoteId;
          const speakerIndexBaseSnapshot = meetingSpeakerIndexBase;
          this.activeMeetingSpeakerConfig = null;
          resetMeetingLocalState();

          // Fire-and-forget background diarization (or notify skip)
          this._startOrSkipDiarization(
            diarizationSessionId,
            diarizationPcmPath,
            diarizationStartedAt,
            diarizationSegments,
            diarizationWin,
            liveSpeakerState,
            sessionSpeakerConfigSnapshot,
            noteIdSnapshot,
            diarizedSource,
            speakerIndexBaseSnapshot,
            retractedSegments,
            ...(secondaryMicDiarization
              ? [captureClock ?? null, null, secondaryMicDiarization]
              : captureClock
                ? [captureClock]
                : [])
          );

          return { success: true, transcript, diarizationSessionId };
        }

        const partialTranscript = await disconnectMeetingStreaming({
          flushPending: true,
          replayQueued,
        });
        const {
          diarizationPcmPath,
          diarizationSegments,
          retractedSegments,
          diarizationStartedAt,
          diarizedSource,
          captureClock,
          gatewayOnlineDiarization,
          secondaryMicDiarization,
        } = await captureMeetingDiarizationState();
        // An empty accepted transcript is intentional when every final was filtered.
        // Provider accumulators still contain those rejected rows.
        const transcript = buildOrderedTranscriptText(diarizationSegments);

        const sessionSpeakerConfigSnapshot = this.activeMeetingSpeakerConfig;
        const noteIdSnapshot = meetingNoteId;
        const speakerIndexBaseSnapshot = meetingSpeakerIndexBase;
        this.activeMeetingSpeakerConfig = null;
        resetMeetingLocalState();

        // Fire-and-forget background diarization (or notify skip)
        this._startOrSkipDiarization(
          diarizationSessionId,
          diarizationPcmPath,
          diarizationStartedAt,
          diarizationSegments,
          diarizationWin,
          liveSpeakerState ?? gatewayOnlineDiarization?.liveSpeakerState ?? null,
          sessionSpeakerConfigSnapshot,
          noteIdSnapshot,
          diarizedSource,
          speakerIndexBaseSnapshot,
          retractedSegments,
          ...(secondaryMicDiarization
            ? [captureClock ?? null, gatewayOnlineDiarization ?? null, secondaryMicDiarization]
            : gatewayOnlineDiarization
              ? [captureClock ?? null, gatewayOnlineDiarization]
              : captureClock
                ? [captureClock]
                : [])
        );

        return {
          success: true,
          transcript,
          diarizationSessionId,
          ...(partialTranscript && { partialTranscript: true }),
        };
      } catch (error) {
        abortLocalDrain();
        await settleLocalMeetingTranscription().catch(() => {});
        await disconnectMeetingStreaming().catch(() => {});
        resetMeetingLocalState();
        this.activeMeetingSpeakerConfig = null;
        debugLogger.error("Meeting transcription stop error", { error: error.message });
        return { success: false, error: error.message };
      }
    };

    const meetingUsageMeter = createMeetingUsageMeter({
      report: async ({ sessionId, seconds }) => {
        try {
          const apiUrl = getApiUrl();
          const authHeader = await getAuthHeaderFromWindow(null);
          if (!apiUrl || !Object.keys(authHeader).length) return null;
          const response = await proxyFetch(`${apiUrl}/api/meeting-usage`, {
            method: "POST",
            headers: withPolicyHeaders({ "Content-Type": "application/json", ...authHeader }),
            body: JSON.stringify({ sessionId, seconds }),
          });
          if (!response.ok) {
            debugLogger.warn(
              "Meeting usage report refused",
              { status: response.status },
              "meeting"
            );
            return null;
          }
          return (await response.json()).meeting;
        } catch (error) {
          debugLogger.warn("Meeting usage report failed", { error: error.message }, "meeting");
          return null;
        }
      },
      onLimitReached: () => this.windowManager.sendToControlPanel("meeting-limit-reached"),
    });

    const meetingTranscriptionLifecycle = createMeetingTranscriptionLifecycle({
      onOwnerLost: (sessionId) => {
        if (policyMeetingStop?.sessionId === sessionId) {
          stopMeetingReconnect();
          if (abandonsLocalBacklog("window-lost")) abortLocalDrain();
        }
      },
      start: async ({
        sessionId,
        ownerWebContents,
        signal,
        options: { transcriptionOptions, authGeneration, policySignal },
      }) => {
        const admission = this._meetingAdmission.start(ownerWebContents, {
          ...transcriptionOptions,
          sessionId,
        });
        if (!admission.success) return admission;
        policyMeetingStop = {
          sessionId,
          ownerWebContents,
          authGeneration,
          promise: null,
        };
        let result;
        try {
          result = await startMeetingTranscription(
            { sender: ownerWebContents },
            { ...transcriptionOptions, sessionId },
            AbortSignal.any([signal, policySignal])
          );
        } finally {
          if (!result?.success) {
            const restorePending =
              result?.code === "MEETING_GEMINI_DISABLED" ||
              result?.code === "MEETING_GEMINI_UNAVAILABLE";
            this._meetingAdmission.end(sessionId, { restorePending });
          }
        }
        if (result?.success) {
          this._meetingAdmission.clearRecentNotice();
          this.meetingAuditLog?.recordingStarted({
            sessionId,
            noteId: transcriptionOptions.noteId,
            trigger: transcriptionOptions.startSource,
            ...(admission.notificationMethod && {
              notificationMethod: admission.notificationMethod,
            }),
          });
          if (isCloudMeteredMeeting(transcriptionOptions)) meetingUsageMeter.start(sessionId);
        }
        return result;
      },
      stop: (sessionId, reason) => {
        this.meetingAuditLog?.recordingStopped({ sessionId, reason });
        void meetingUsageMeter.stop(sessionId);
        return stopMeetingTranscription(sessionId, reason).finally(() =>
          this._meetingAdmission.end(sessionId)
        );
      },
      onError: (error, sessionId) => {
        debugLogger.error(
          "Meeting transcription owner-loss teardown failed",
          { error: error?.message, sessionId },
          "meeting"
        );
      },
    });

    this.stopMeetingStartsForQuit = () =>
      meetingTranscriptionLifecycle.stopStartingSessions("app-quit");
    // A start still connecting holds no published streams yet, but the remote
    // retirement must end it as it would a live recording.
    this._isRemoteMeetingStartInProgress = () => meetingRemoteConnectInProgress;
    this._isSelfHostedMeetingActive = () =>
      meetingLocalMode && meetingLocalProvider === "self-hosted";

    ipcMain.handle("is-meeting-recording-disabled", () =>
      this.managedMeetingPolicy.isMeetingRecordingDisabled()
    );

    handleAudioFeature(
      "meeting-transcription-start",
      "meeting",
      (event, options = {}, policySignal) => {
        const sessionId =
          typeof options.sessionId === "string" && options.sessionId.length > 0
            ? options.sessionId
            : isCloudMeteredMeeting(options) && meetingPreparedSessionId
              ? meetingPreparedSessionId
              : crypto.randomUUID();
        // A refused start must not replace the owner's current recording in the lifecycle queue.
        if (requiresMeetingAdmission(this._audioFeaturePolicy.activeMeetingPolicy())) {
          const admission = this._meetingAdmission.checkStart(event.sender, {
            ...options,
            sessionId,
          });
          if (!admission.success) return admission;
        }
        return meetingTranscriptionLifecycle.startSession({
          sessionId,
          ownerWebContents: event.sender,
          options: {
            transcriptionOptions: options,
            policySignal,
            authGeneration: tokenStore.getState().generation,
          },
          onQueued: () => sendMeetingStartProgress(event.sender, sessionId, "accepted"),
        });
      },
      (failure, options = {}) => auditMeetingRefusal(failure, options.startSource, options.noteId)
    );

    // The renderer refuses some starts itself, before asking main.
    ipcMain.handle("meeting-recording-refused", (_event, { noteId, startSource, reason } = {}) => {
      this.meetingAuditLog?.recordingRefused({ noteId, trigger: startSource, reason });
    });

    ipcMain.handle("meeting-transcription-stop", async (event, expectedSessionId, reason) => {
      const stopped = policyMeetingStop;
      if (stopped?.promise && stopped.sessionId === expectedSessionId) {
        if (
          stopped.ownerWebContents !== event.sender ||
          stopped.authGeneration !== tokenStore.getState().generation
        )
          return { success: false, reason: "stale-session" };
        const result = await stopped.promise;
        return stopped.authGeneration === tokenStore.getState().generation
          ? result
          : { success: false, reason: "stale-session" };
      }
      // "window-lost" and "app-quit" are main's own findings, never the renderer's.
      const rendererReason = ["window-lost", "app-quit"].includes(reason) ? null : reason;
      return meetingTranscriptionLifecycle.stopSession(expectedSessionId, rendererReason);
    });

    ipcMain.handle(
      "meeting-transcription-set-system-audio-available",
      async (event, sessionId, available) => {
        const updated = await this.meetingDetectionEngine?.setRecordingSystemAudioAvailable(
          sessionId,
          available === true,
          event.sender
        );
        return updated === true ? { success: true } : { success: false, reason: "stale-session" };
      }
    );

    ipcMain.handle("meeting-transcription-set-mic-muted", (event, sessionId, muted) => {
      const updated = this.meetingDetectionEngine?.setRecordingMicMuted(
        sessionId,
        muted === true,
        event.sender
      );
      return updated === true ? { success: true } : { success: false, reason: "stale-session" };
    });

    const streamingStartFailure = (err) => {
      const result = toPolicyFailure(err);
      if (err.surface) Object.assign(result, ipcErrorFields(err));
      if (err.networkCode) result.networkCode = err.networkCode;
      return result;
    };

    // Every managed Hosted STT connection spends a single-use GPU token, and both
    // post-dictation re-warm paths fire together. Warmups run one at a time so
    // the second finds the first's fresh socket and reuses it rather than
    // discarding it and minting another.
    const isUnusedHostedSttConnection = (streaming, options) =>
      streaming instanceof HostedSttStreaming &&
      streaming.isConnected &&
      !streaming.failure &&
      !streaming.finalPromise &&
      streaming.audioBytesSent === 0 &&
      streaming.connectionKey === dictationConnectionKey(options);

    const warmupDictationStreaming = async (event, options) => {
      // Sarvam and ElevenLabs open per-recording sockets (ElevenLabs keep-alives bill idle audio).
      if (options.provider === "sarvam" || options.provider === "elevenlabs-realtime") {
        return { success: true };
      }
      await this._dictationConnectPromise?.catch(() => {});
      if (dictationRecordingOwner) return { success: true, alreadyWarm: true };
      if (!isUnusedHostedSttConnection(this._dictationStreaming, options)) {
        await connectDictationStreaming(event, options);
        startDictationIdleTimer();
        return { success: true };
      }
      ownProductStream(this._dictationStreaming);
      startDictationIdleTimer();
      return { success: true, alreadyWarm: true };
    };

    let dictationWarmupQueue = Promise.resolve();
    handleRemoteProduct("dictation-realtime-warmup", (event, options = {}) => {
      const warmup = dictationWarmupQueue
        .then(() => warmupDictationStreaming(event, options))
        .catch(streamingStartFailure);
      dictationWarmupQueue = warmup;
      return warmup;
    });

    const startDictationStreaming = async (event, options, capture) => {
      if (capture?.kind === "live") capture.startOperation = this._productRequestContext.getStore();
      const ownsConnection =
        capture?.kind === "live" ||
        options.provider === "sarvam" ||
        (options.provider === HOSTED_STT_PROVIDER && options.mode !== "byok");
      const stopGeneration = dictationStopGeneration;
      const owner = capture ?? { sender: event.sender };
      if (ownsConnection) {
        dictationRecordingOwner = owner;
        if (!capture && options.provider !== "sarvam") releaseRecordingWithRenderer(event.sender);
      }
      try {
        clearDictationIdleTimer();
        this._dictationPreviewEnabled = !!options.preview;
        // A warmup still connecting may be the connection this start wants. Managed audio
        // waits in the renderer; other routes need the connection before this tick ends.
        if (ownsConnection && !capture && this._dictationConnectPromise) {
          await this._dictationConnectPromise.catch(() => {});
          if (stopGeneration !== dictationStopGeneration) {
            throw new Error("Dictation start was cancelled");
          }
        }
        if (capture?.kind === "live" && this._dictationConnectPromise) {
          const warmup = this._dictationConnectPromise.catch(() => {});
          await runAbortableOperation(() => warmup, this._productRequestContext.getStore().signal);
          capture.controller.signal.throwIfAborted();
        }
        if (
          options.provider === "sarvam" ||
          options.provider === "elevenlabs-realtime" ||
          !this._dictationStreaming?.isConnected ||
          this._dictationStreaming.connectionKey !== dictationConnectionKey(options)
        ) {
          await connectDictationStreaming(event, options, capture);
        } else {
          if (capture?.kind === "live") capture.streaming = this._dictationStreaming;
          setupDictationCallbacks(this._dictationStreaming, event, capture);
        }
        if (capture) capture.controller.signal.throwIfAborted();
        ownProductStream(capture ? capture.streaming : this._dictationStreaming);
        return { success: true };
      } catch (err) {
        if (dictationRecordingOwner === owner) dictationRecordingOwner = null;
        return streamingStartFailure(err);
      }
    };
    const reserveSarvamCapture = (sender, captureId) => {
      const owner = sarvamCapture ?? dictationRecordingOwner;
      if (owner && owner.sender !== sender) return;
      retireSarvamCapture(cancelledDictation());
      const ownerEvents = ["did-start-loading", "render-process-gone", "destroyed"];
      const capture = {
        id: captureId,
        sender,
        accountId: this.effectivePolicyManager.getCurrent().accountId,
        keyGeneration: sarvamKeyGeneration,
        controller: new AbortController(),
        pending: true,
        streaming: null,
        unwatch: () => {
          for (const name of ownerEvents) sender.removeListener?.(name, ownerGone);
        },
      };
      const ownerGone = () => {
        if (sarvamCapture === capture) retireSarvamCapture(cancelledDictation());
      };
      sarvamCapture = capture;
      for (const name of ownerEvents) sender.once?.(name, ownerGone);
    };
    // The microphone and fallback recorder open before the socket start. Its
    // recording ID must already belong to the account during that interval.
    ipcMain.on("dictation-realtime-reserve", (event, captureId) =>
      reserveSarvamCapture(event.sender, captureId)
    );
    ipcMain.handle("dictation-realtime-start", async (event, options = {}) => {
      if (liveDictationCapture) return { success: false, ...ipcErrorFields(cancelledDictation()) };
      const liveModel = isByokLiveCaptureStream({
        providerName: options.provider || "openai-realtime",
        cloudTranscriptionMode: options.mode,
        cloudTranscriptionModel: options.model,
      });
      if (liveModel) {
        if (
          typeof options.liveCaptureId !== "string" ||
          !options.liveCaptureId ||
          isRetiredLiveCapture(event.sender, options.liveCaptureId) ||
          (dictationRecordingOwner && dictationRecordingOwner.sender !== event.sender) ||
          (sarvamCapture && sarvamCapture.sender !== event.sender)
        ) {
          return { success: false, ...ipcErrorFields(cancelledDictation()) };
        }
        retireSarvamCapture(cancelledDictation());
        const ownerEvents = ["did-start-loading", "render-process-gone", "destroyed"];
        const capture = {
          kind: "live",
          id: options.liveCaptureId,
          sender: event.sender,
          accountId: this.effectivePolicyManager.getCurrent().accountId,
          controller: new AbortController(),
          streaming: null,
          stopPromise: null,
          unwatch: () => {
            for (const name of ownerEvents) event.sender.removeListener?.(name, ownerGone);
          },
        };
        const ownerGone = () => retireLiveDictationCapture(capture);
        liveDictationCapture = capture;
        dictationRecordingOwner = capture;
        for (const name of ownerEvents) event.sender.once?.(name, ownerGone);
        let result;
        try {
          result = await createProductHandler(
            "dictation-realtime-start",
            () => startDictationStreaming(event, options, capture),
            true,
            capture.controller.signal
          )(event, options);
          return result;
        } finally {
          if (!result?.success) retireLiveDictationCapture(capture, { allowRetry: true });
        }
      }
      if (options.provider !== "sarvam") {
        if (sarvamCapture && sarvamCapture.sender !== event.sender)
          return {
            success: false,
            code: "TRANSCRIPTION_CANCELLED",
            error: "Another recording is active",
          };
        retireSarvamCapture(cancelledDictation());
        return createProductHandler(
          "dictation-realtime-start",
          startDictationStreaming,
          true
        )(event, options);
      }
      // Older renderers start without a recording ID.
      if (options.sarvamCaptureId === undefined) reserveSarvamCapture(event.sender, undefined);
      const capture = sarvamCapture;
      if (
        !capture ||
        capture.sender !== event.sender ||
        capture.id !== options.sarvamCaptureId ||
        sarvamCaptureAccountChanged(capture)
      )
        return { success: false, ...ipcErrorFields(changedDictationAccount()) };
      try {
        return await createProductHandler(
          "dictation-realtime-start",
          () => startDictationStreaming(event, options, capture),
          true,
          capture.controller.signal
        )(event, options);
      } finally {
        capture.pending = false;
      }
    });

    ipcMain.on("dictation-realtime-release", (event, captureId) => {
      if (sarvamCapture && sarvamCapture.sender === event.sender && sarvamCapture.id === captureId)
        retireSarvamCapture(cancelledDictation());
    });

    const ownsCapture = (capture, event, captureId) =>
      capture?.sender === event.sender && capture.id === captureId;
    const ownsDictation = (event, captureId) => {
      const capture = liveDictationCapture ?? sarvamCapture;
      return capture ? ownsCapture(capture, event, captureId) : captureId === undefined;
    };

    ipcMain.on("dictation-realtime-send", (event, buffer, captureId) => {
      if (!ownsDictation(event, captureId)) return;
      if (liveDictationCapture?.stopPromise) return;
      const capture = liveDictationCapture ?? sarvamCapture;
      const streaming = capture ? capture.streaming : this._dictationStreaming;
      if (streaming?.requiresLiveCapture && !liveDictationCapture) return;
      if (streaming === this._dictationStreaming) streaming?.sendAudio(Buffer.from(buffer));
    });

    ipcMain.handle("dictation-realtime-finalize", async (event, captureId) => {
      const streaming = sarvamCapture ? sarvamCapture.streaming : this._dictationStreaming;
      if (
        !ownsDictation(event, captureId) ||
        streaming !== this._dictationStreaming ||
        !streaming?.finalize
      ) {
        return { success: false, error: "No realtime recording to finalize" };
      }
      try {
        return { success: true, ...(await streaming.finalize()) };
      } catch (error) {
        return { success: false, ...ipcErrorFields(error) };
      }
    });

    ipcMain.handle("dictation-realtime-abort", (event, captureId) => {
      const capture = liveDictationCapture;
      if (!ownsCapture(capture, event, captureId)) return { success: false };
      retireLiveDictationCapture(capture);
      return { success: true };
    });

    const emptyLiveStop = (finalStatus) => ({ success: false, text: "", finalStatus });
    ipcMain.handle("dictation-realtime-stop", async (event, captureId) => {
      if (liveDictationCapture) {
        const capture = liveDictationCapture;
        if (!ownsCapture(capture, event, captureId)) return emptyLiveStop("aborted");
        capture.stopPromise ??= (async () => {
          const streaming = capture.streaming;
          if (!streaming || streaming !== this._dictationStreaming) {
            retireLiveDictationCapture(capture);
            return emptyLiveStop("failed");
          }
          const result = await streaming.disconnect().catch(() => emptyLiveStop("failed"));
          if (!releaseLiveDictationCapture(capture)) return emptyLiveStop("aborted");
          rememberRetiredLiveCapture(capture.sender, capture.id);
          const finalStatus = result.finalStatus || streaming.lastFinalStatus || "failed";
          const model = result.model || streaming.model;
          return {
            ...result,
            ...(model ? { model } : {}),
            success: finalStatus === "completed",
            finalStatus,
          };
        })();
        return capture.stopPromise;
      }
      if (!ownsDictation(event, captureId)) {
        return isRetiredLiveCapture(event.sender, captureId)
          ? emptyLiveStop("aborted")
          : { success: true, text: "" };
      }
      if (this._dictationStreaming?.requiresLiveCapture) return { success: true, text: "" };
      if (sarvamCapture?.pending) {
        retireSarvamCapture(cancelledDictation());
        return { success: true, text: "" };
      }
      if (sarvamCapture && sarvamCapture.streaming !== this._dictationStreaming)
        return { success: true, text: "" };
      dictationStopGeneration += 1;
      dictationRecordingOwner = null;
      clearDictationIdleTimer();
      // A policy retirement may already have taken the stream; its preview is still up.
      const streaming = this._dictationStreaming;
      const result = streaming
        ? await streaming.disconnect().catch(() => ({ text: "" }))
        : { text: "" };
      if (this._dictationStreaming !== streaming) return { success: true, ...result };
      this._dictationStreaming = null;
      if (sarvamCapture && sarvamCapture.streaming === streaming) sarvamCapture.streaming = null;
      if (this._dictationPreviewEnabled) {
        this.windowManager.hideTranscriptionPreview();
        this._dictationPreviewEnabled = false;
      }
      return { success: true, ...result, text: result.text || "" };
    });

    handleProduct(
      "start-dictation-preview",
      async (_event, { provider, model, language, display = true }) => {
        resetDictationPreviewState();
        const gen = dictationPreviewGen;
        dictationPreviewMode = true;
        dictationPreviewSessionActive = true;
        dictationPreviewProvider = provider;
        dictationPreviewModel = model;
        dictationPreviewLanguage = language || null;
        dictationPreviewDisplay = display;
        dictationPreviewChunkCount = 0;
        if (display) this.windowManager.showTranscriptionPreview("");

        if (provider === "nvidia" && this.parakeetManager.supportsOnlineStreaming(model)) {
          try {
            const stream = await this.parakeetManager.createOnlineStream(model, {
              onUpdate: (text) => {
                if (gen === dictationPreviewGen && text && dictationPreviewDisplay) {
                  this.windowManager.showTranscriptionPreview(text);
                }
              },
              onError: (error) => {
                if (gen !== dictationPreviewGen || dictationPreviewStream !== stream) return;
                if (isLocalModelPolicyRefusal(error)) {
                  stopDictationPreviewForPolicy(error);
                  return;
                }
                // Keep the preview alive on the chunked path; the final
                // transcript falls back to decoding the full recording.
                debugLogger.warn("Online preview stream failed mid-session, falling back", {
                  model,
                  error: error.message,
                });
                dictationPreviewStream = null;
                if (dictationPreviewDisplay) startDictationPreviewTimer();
              },
            });
            if (gen !== dictationPreviewGen) {
              stream.abort();
              return { success: true };
            }
            dictationPreviewStream = stream;
            for (const chunk of dictationPreviewBuffer) {
              stream.sendPcm16(chunk);
            }
            dictationPreviewBuffer = [];
            return { success: true };
          } catch (error) {
            if (gen !== dictationPreviewGen) return { success: true };
            if (isLocalModelPolicyRefusal(error)) return stopDictationPreviewForPolicy(error);
            debugLogger.warn("Online preview stream unavailable, falling back to chunked preview", {
              model,
              error: error.message,
            });
          }
        }

        if (gen !== dictationPreviewGen) return { success: true };
        if (!display) {
          // A headless session exists only to feed the online stream; without
          // one, buffered PCM would just accumulate with no consumer.
          resetDictationPreviewState();
          return { success: true };
        }
        startDictationPreviewTimer();
        return { success: true };
      }
    );

    ipcMain.on("dictation-preview-audio", (_event, audioBuffer) => {
      if (!dictationPreviewMode) return;
      dictationPreviewChunkCount++;
      if (dictationPreviewChunkCount <= 3 || dictationPreviewChunkCount % 50 === 0) {
        debugLogger.debug("Dictation preview audio received", {
          bytes: audioBuffer?.byteLength || audioBuffer?.length,
          count: dictationPreviewChunkCount,
          bufferSize: dictationPreviewBuffer.length,
        });
      }
      const pcm = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
      if (dictationPreviewStream) {
        try {
          dictationPreviewStream.sendPcm16(pcm);
        } catch (error) {
          if (isLocalModelPolicyRefusal(error)) stopDictationPreviewForPolicy(error);
          else throw error;
        }
        return;
      }
      dictationPreviewBuffer.push(pcm);
    });

    ipcMain.handle("dismiss-dictation-preview", () =>
      queueDictationPreviewOperation(async () => {
        resetDictationPreviewState();
        this.windowManager.hideTranscriptionPreview();
        return { success: true };
      })
    );

    ipcMain.handle("update-dictation-preview", (_event, text, options = {}) =>
      queueDictationPreviewOperation(async () => {
        if (typeof text !== "string") {
          return { success: true };
        }
        const trimmed = text.trim();
        if (!trimmed && !options?.openSession && !dictationPreviewSessionActive) {
          return { success: true };
        }
        if (!dictationPreviewSessionActive) {
          resetDictationPreviewState();
          dictationPreviewSessionActive = true;
          dictationPreviewDisplay = true;
        }
        await this.windowManager.showTranscriptionPreview(trimmed);
        return { success: true };
      })
    );

    ipcMain.handle("complete-dictation-preview", (_event, { text } = {}) =>
      queueDictationPreviewOperation(async () => {
        if (!dictationPreviewSessionActive) {
          return { success: true };
        }
        if (typeof text === "string" && text.trim()) {
          this.windowManager.completeTranscriptionPreview(text);
        } else {
          resetDictationPreviewState();
          this.windowManager.hideTranscriptionPreview();
        }
        return { success: true };
      })
    );

    ipcMain.handle("hide-dictation-preview", () =>
      queueDictationPreviewOperation(async () => {
        resetDictationPreviewState();
        this.windowManager.hideTranscriptionPreview();
        return { success: true };
      })
    );

    ipcMain.handle("stop-dictation-preview", async (_event, options = {}) => {
      if (dictationPreviewPolicyError) {
        const refusal = stopDictationPreviewForPolicy(dictationPreviewPolicyError);
        // Reported once: this stop's dictation carries it from here.
        dictationPreviewPolicyError = null;
        return refusal;
      }
      if (!dictationPreviewMode && !dictationPreviewSessionActive) {
        return { success: true, streamed: false, text: "" };
      }
      clearInterval(dictationPreviewTimer);
      dictationPreviewTimer = null;
      const display = dictationPreviewDisplay;
      // Missing flag defaults to trusted so non-streaming callers never regress.
      const rendererFlushOk = options.flushed !== false;
      let streamed = false;
      let streamedText = "";
      if (dictationPreviewStream) {
        const stream = dictationPreviewStream;
        dictationPreviewStream = null;
        const gen = dictationPreviewGen;
        let result;
        try {
          result = await stream.finish();
        } catch (error) {
          if (isLocalModelPolicyRefusal(error)) {
            const refusal = stopDictationPreviewForPolicy(error);
            dictationPreviewPolicyError = null;
            return refusal;
          }
          result = null;
        }
        if (gen !== dictationPreviewGen) {
          return { success: true, streamed: false, text: "" };
        }
        if (result) {
          streamedText = result.text || "";
          // Trust the streamed transcript only on a clean server flush and a clean renderer flush.
          streamed = !result.truncated && rendererFlushOk;
        }
        if (streamedText && display && dictationPreviewSessionActive) {
          this.windowManager.showTranscriptionPreview(streamedText);
        }
      }
      // Offline chunks only draw previews. The renderer decodes the full
      // recording separately, so another preview decode here competes with
      // final transcription without contributing to its result.
      resetDictationPreviewState({ preserveSession: display });
      if (!display || !dictationPreviewSessionActive) {
        return { success: true, streamed, text: streamedText };
      }
      this.windowManager.holdTranscriptionPreview(options);
      return { success: true, streamed, text: streamedText };
    });

    ipcMain.handle("update-transcription-text", async (_event, id, text, rawText) => {
      try {
        if (!this.databaseManager.getTranscriptionById(id)) {
          return { success: false, error: "Transcription not found" };
        }
        this.databaseManager.updateTranscriptionText(id, text, rawText);
        const updated = this.databaseManager.getTranscriptionById(id);
        return { success: true, transcription: updated };
      } catch (error) {
        debugLogger.error(
          "Failed to update transcription text",
          { id, error: error.message },
          "audio-storage"
        );
        return { success: false, error: error.message };
      }
    });

    // Authentication and preupload lookup can both outlive a change of consent.
    // Only send the image fields, never renderer-only provenance or control labels.
    const screenPayload = (screen, route, cachedId) => {
      if (!screen) return {};
      const policy = this.effectivePolicyManager.getCurrent();
      if (
        policy.status === "error" ||
        isScreenContextBlocked(policy) ||
        (screen.manual !== true && (route.aborted || !canStreamScreen()))
      ) {
        throw Object.assign(new Error("Screen sharing stopped"), {
          code: "SCREEN_CONTEXT_REVOKED",
        });
      }
      return cachedId
        ? { screenContextId: cachedId }
        : { screenContext: { mediaType: screen.mediaType, data: screen.data } };
    };

    const cloudReasonCancelledError = () =>
      Object.assign(new Error("Cancelled"), { code: "REASON_CANCELLED" });

    const executeCloudReason = async (event, text, opts = {}, controller, route) => {
      const timeoutSeconds = opts.timeoutSeconds ?? getCloudReasonTimeoutSeconds(opts.purpose);
      const timeoutSignal = AbortSignal.timeout(timeoutSeconds * 1000);
      const startTime = Date.now();
      try {
        controller.signal.throwIfAborted();
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");
        controller.signal.throwIfAborted();

        debugLogger.debug(
          "Cloud reason request",
          {
            model: opts.model || "(default)",
            agentName: opts.agentName || "(none)",
            purpose: opts.purpose,
            textLength: text?.length || 0,
            hasScreenContext: !!opts.screenContext,
            timeoutSeconds,
          },
          "cloud-api"
        );

        const accountId = this.effectivePolicyManager.getCurrent().accountId;
        let cachedScreenContextId = opts.screenContext
          ? await resolvePreuploadedScreenContextId(accountId, opts.screenContext)
          : null;
        controller.signal.throwIfAborted();
        const sendReasonFetch = (usePreuploadedId) =>
          proxyFetch(`${apiUrl}/api/reason`, {
            method: "POST",
            signal: AbortSignal.any([timeoutSignal, controller.signal]),
            headers: withPolicyHeaders({
              "Content-Type": "application/json",
              ...authHeader,
              // Has the server leave its fallback model part of the wait. Past the
              // server's own limit it splits the time better without it.
              ...(timeoutSeconds < CLOUD_REASON_SERVER_LIMIT_SECONDS
                ? { "X-OpenWhispr-Client-Timeout-Ms": String(timeoutSeconds * 1000) }
                : {}),
            }),
            body: JSON.stringify({
              text,
              model: opts.model,
              agentName: opts.agentName,
              customDictionary: opts.customDictionary,
              // Teammates' words, which the API quotes as data; absent when none.
              sharedDictionary: opts.sharedDictionary,
              customPrompt: opts.customPrompt,
              systemPrompt: opts.systemPrompt,
              requestPurpose: opts.requestPurpose,
              promptMode: opts.promptMode,
              purpose: opts.purpose,
              cleanupScript: opts.cleanupScript,
              cleanupEnglishVariant: opts.cleanupEnglishVariant,
              ...screenPayload(opts.screenContext, route, usePreuploadedId),
              tone: opts.tone,
              appCategory: opts.appCategory,
              language: opts.language,
              locale: opts.locale,
              sessionId: this.sessionId,
              clientType: "desktop",
              appVersion: app.getVersion(),
              clientVersion: app.getVersion(),
              streamingFallbackReason: opts.streamingFallbackReason,
              sttProvider: wireSttProvider(opts.sttProvider),
              sttModel: opts.sttModel,
              sttProcessingMs: opts.sttProcessingMs,
              sttWordCount: opts.sttWordCount,
              sttLanguage: opts.sttLanguage,
              sttDetectedLanguage: opts.sttDetectedLanguage,
              sttDetectedLanguageConfidence: opts.sttDetectedLanguageConfidence,
              sttDetectedLanguageAudioSeconds: opts.sttDetectedLanguageAudioSeconds,
              sttDetectedLanguageStatus: opts.sttDetectedLanguageStatus,
              [HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD]: opts.hostedSttLanguageRouting,
              [HOSTED_STT_WIRE_CLEANUP_FIELD]: opts.hostedSttCleanup,
              audioDurationMs: opts.audioDurationMs,
              audioSizeBytes: opts.audioSizeBytes,
              audioFormat: opts.audioFormat,
              clientTotalMs: opts.clientTotalMs,
            }),
          });

        let response = await sendReasonFetch(cachedScreenContextId);
        if (cachedScreenContextId && response.status === 409) {
          evictPreuploadedScreenContext(accountId, opts.screenContext);
          cachedScreenContextId = null;
          response = await sendReasonFetch(null);
        }

        if (!response.ok) {
          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          const serverError = await readPolicyResponseError(response, "");
          // A gateway answers these with its own page, which says nothing to the user.
          if (
            [503, 504, 524].includes(response.status) ||
            (response.status >= 500 && !serverError.message)
          ) {
            debugLogger.warn(
              "Cloud reason gateway timeout or unavailable",
              {
                status: response.status,
                purpose: opts.purpose,
                elapsedMs: Date.now() - startTime,
              },
              "cloud-api"
            );
            throw providerHttpError({
              provider: "OpenWhispr",
              surface: "llm",
              status: response.status,
              headers: response.headers,
            });
          }
          serverError.message ||= `API error: ${response.status}`;
          throw serverError;
        }

        const data = await response.json();
        debugLogger.debug(
          "Cloud reason response",
          {
            model: data.model,
            provider: data.provider,
            resultLength: data.text?.length || 0,
            promptMode: data.promptMode,
            matchType: data.matchType,
            screenContextApplied: data.screenContextApplied,
            elapsedMs: Date.now() - startTime,
          },
          "cloud-api"
        );
        return {
          success: true,
          text: data.text,
          model: data.model,
          provider: data.provider,
          promptMode: data.promptMode,
          matchType: data.matchType,
          screenContextApplied: data.screenContextApplied,
          cleanupApplied: data.cleanupApplied,
        };
      } catch (error) {
        if (controller.signal.aborted) {
          debugLogger.debug(
            "Cloud reason cancelled",
            { purpose: opts.purpose, elapsedMs: Date.now() - startTime },
            "cloud-api"
          );
          return { success: false, ...ipcErrorFields(cloudReasonCancelledError()) };
        }
        if (timeoutSignal.aborted) {
          const failure = asProviderError(llmRequestTimeoutError(timeoutSeconds), {
            provider: "OpenWhispr",
            surface: "llm",
          });
          debugLogger.warn(
            "Cloud reason timed out",
            { timeoutSeconds, purpose: opts.purpose, elapsedMs: Date.now() - startTime },
            "cloud-api"
          );
          return { success: false, ...ipcErrorFields(failure) };
        }
        if (error.surface === "llm") return { success: false, ...ipcErrorFields(error) };
        debugLogger.error("Cloud reasoning error:", {
          error: error.message,
          stack: error.stack,
          code: error.code,
          status: error.status,
          purpose: opts.purpose,
          elapsedMs: Date.now() - startTime,
        });
        if (!error.code && error.status === undefined) {
          const classified = asProviderError(error, { provider: "OpenWhispr", surface: "llm" });
          if (classified !== error) return { success: false, ...ipcErrorFields(classified) };
        }
        return toPolicyFailure(error);
      }
    };

    // Register before the product-policy check can await a verdict so cancelling
    // during policy loading never dispatches a billed /api/reason request.
    ipcMain.handle("cloud-reason", async (event, text, opts = {}) => {
      // Capture consent before the policy check, even if the user opts back in during it.
      const route = screenRoute.signal;
      const sender = event.sender;
      const senderId = sender.id;
      const requestId =
        typeof opts?.requestId === "string" && opts.requestId.trim()
          ? opts.requestId.trim()
          : crypto.randomUUID();
      // Otherwise the registry ends a reused id without a reason, which reads as a policy stop.
      this._cloudReasonRequests.cancel(senderId, requestId, cloudReasonCancelledError());
      const controller = this._cloudReasonRequests.begin(senderId, requestId);
      const cancelOnDestroy = () => controller.abort(cloudReasonCancelledError());
      sender.once("destroyed", cancelOnDestroy);
      try {
        if (sender.isDestroyed?.()) cancelOnDestroy();
        if (controller.signal.aborted)
          return { success: false, ...ipcErrorFields(cloudReasonCancelledError()) };
        const runCloudReason = createProductHandler(
          "cloud-reason",
          (ev, txt, options) => executeCloudReason(ev, txt, options, controller, route),
          true,
          controller.signal
        );
        return await runCloudReason(event, text, opts);
      } finally {
        sender.removeListener("destroyed", cancelOnDestroy);
        this._cloudReasonRequests.complete(senderId, requestId, controller);
      }
    });

    ipcMain.on("cloud-reason-cancel", (event, requestId) => {
      const reason = cloudReasonCancelledError();
      if (requestId === undefined) {
        this._cloudReasonRequests.cancelSender(event.sender.id, reason);
      } else if (typeof requestId === "string" && requestId.trim()) {
        this._cloudReasonRequests.cancel(event.sender.id, requestId.trim(), reason);
      }
    });

    ipcMain.on("cloud-agent-stream-start", async (event, requestId, messages, opts = {}) => {
      const route = screenRoute.signal;
      if (typeof requestId !== "string" || !requestId.trim()) return;

      const sender = event.sender;
      const senderId = sender.id;
      const controller = this._agentStreamRequests.begin(senderId, requestId);
      const operation = {
        channel: "cloud-agent-stream-start",
        args: [],
        remote: true,
        accountId: this.effectivePolicyManager.getCurrent().accountId,
      };
      this._productRequests.set(controller, operation);
      const cancelSenderRequests = () => this._agentStreamRequests.cancelSender(senderId);
      const sendToRenderer = (channel, payload) => {
        if (!sender.isDestroyed()) sender.send(channel, payload);
      };
      sender.once("destroyed", cancelSenderRequests);

      try {
        const restricted = () =>
          Object.assign(new Error(i18nMain.t("common.policyAiProcessingRestricted")), {
            code: "DEVICE_POLICY_BLOCKED",
          });
        if (this.effectivePolicyManager.getCurrent().status === "loading")
          await awaitVerdict(event);
        if (!mayStart(operation)) throw restricted();
        const assertAllowed = () => {
          const policy = this.effectivePolicyManager.getCurrent();
          if (
            policy.localOnly ||
            !runningOperationAllowed(
              policy,
              operation.accountId,
              app.getVersion(),
              operation.channel
            )
          )
            throw restricted();
          controller.signal.throwIfAborted();
        };
        assertAllowed();
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        assertAllowed();
        let cachedScreenContextId = opts.screenContext
          ? await resolvePreuploadedScreenContextId(operation.accountId, opts.screenContext)
          : null;
        const sendStreamFetch = (usePreuploadedId) =>
          proxyFetch(`${apiUrl}/api/agent/stream`, {
            method: "POST",
            headers: withPolicyHeaders({
              "Content-Type": "application/json",
              ...authHeader,
            }),
            body: JSON.stringify({
              messages,
              systemPrompt: opts.systemPrompt,
              tools: opts.tools,
              ...screenPayload(opts.screenContext, route, usePreuploadedId),
              sessionId: this.sessionId,
              clientType: "desktop",
              appVersion: app.getVersion(),
            }),
            signal: controller.signal,
          });
        let response = await sendStreamFetch(cachedScreenContextId);
        if (cachedScreenContextId && response.status === 409) {
          evictPreuploadedScreenContext(operation.accountId, opts.screenContext);
          cachedScreenContextId = null;
          assertAllowed();
          response = await sendStreamFetch(null);
        }

        if (!response.ok) {
          const error = await readPolicyResponseError(response, `API error: ${response.status}`);
          if (response.status === 401 && !error.code) error.code = "AUTH_EXPIRED";
          if (response.status === 503 && !error.code) error.code = "SERVER_ERROR";
          sendToRenderer("cloud-agent-stream-error", {
            requestId,
            ...toPolicyFailure(error),
          });
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        try {
          while (true) {
            const { done, value } = await reader.read();
            assertAllowed();
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split("\n");
            buffer = lines.pop() || "";

            for (const line of lines) {
              if (!line.trim()) continue;
              try {
                sendToRenderer("cloud-agent-stream-chunk", {
                  requestId,
                  chunk: JSON.parse(line),
                });
              } catch {
                // skip malformed NDJSON line
              }
            }
          }
          if (buffer.trim()) {
            try {
              sendToRenderer("cloud-agent-stream-chunk", {
                requestId,
                chunk: JSON.parse(buffer),
              });
            } catch {
              // skip malformed remainder
            }
          }
        } finally {
          if (controller.signal.aborted)
            await reader.cancel(controller.signal.reason).catch(() => {});
          reader.releaseLock();
        }

        sendToRenderer("cloud-agent-stream-end", { requestId });
      } catch (error) {
        if (controller.signal.aborted) {
          sendToRenderer("cloud-agent-stream-end", { requestId });
          return;
        }
        debugLogger.error("Cloud agent stream error:", error);
        sendToRenderer("cloud-agent-stream-error", {
          requestId,
          ...toPolicyFailure(error),
        });
      } finally {
        sender.removeListener("destroyed", cancelSenderRequests);
        this._agentStreamRequests.complete(senderId, requestId, controller);
        this._productRequests.delete(controller);
      }
    });

    ipcMain.on("cloud-agent-stream-cancel", (event, requestId) => {
      if (typeof requestId !== "string" || !requestId.trim()) return;
      this._agentStreamRequests.cancel(event.sender.id, requestId);
    });

    ipcMain.handle("agent-open-note", async (_event, noteId) => {
      try {
        const note = this.databaseManager.getNote(noteId);
        await this.windowManager.queueNoteNavigation({
          noteId,
          folderId: note?.folder_id ?? null,
        });
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open note from agent:", error);
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("agent-web-search", async (event, query, numResults = 5) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        debugLogger.debug("Agent web search request", { query, numResults }, "cloud-api");

        const response = await proxyFetch(`${apiUrl}/api/agent/web-search`, {
          method: "POST",
          headers: withPolicyHeaders({
            "Content-Type": "application/json",
            ...authHeader,
          }),
          body: JSON.stringify({ query, numResults }),
        });

        if (!response.ok) {
          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }
          const error = await readPolicyResponseError(response, `API error: ${response.status}`);
          return toPolicyFailure(error);
        }

        const data = await response.json();
        return { success: true, ...data };
      } catch (error) {
        debugLogger.error("Agent web search error:", error);
        return toPolicyFailure(error);
      }
    });

    ipcMain.handle(
      "cloud-streaming-usage",
      async (event, text, audioDurationSeconds, opts = {}) => {
        try {
          const apiUrl = getApiUrl();
          if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

          const authHeader = await getAuthHeader(event);
          if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

          const response = await proxyFetch(`${apiUrl}/api/streaming-usage`, {
            method: "POST",
            headers: withPolicyHeaders({
              "Content-Type": "application/json",
              ...authHeader,
            }),
            body: JSON.stringify({
              text,
              audioDurationSeconds,
              sessionId: this.sessionId,
              clientType: "desktop",
              appVersion: app.getVersion(),
              clientVersion: app.getVersion(),
              sttProvider: wireSttProvider(opts.sttProvider),
              sttModel: opts.sttModel,
              sttProcessingMs: opts.sttProcessingMs,
              sttLanguage: opts.sttLanguage,
              sttDetectedLanguage: opts.sttDetectedLanguage,
              sttDetectedLanguageConfidence: opts.sttDetectedLanguageConfidence,
              sttDetectedLanguageAudioSeconds: opts.sttDetectedLanguageAudioSeconds,
              sttDetectedLanguageStatus: opts.sttDetectedLanguageStatus,
              [HOSTED_STT_WIRE_LANGUAGE_ROUTING_FIELD]: opts.hostedSttLanguageRouting,
              [HOSTED_STT_WIRE_CLEANUP_FIELD]: opts.hostedSttCleanup,
              audioSizeBytes: opts.audioSizeBytes,
              audioFormat: opts.audioFormat,
              clientTotalMs: opts.clientTotalMs,
              sendLogs: opts.sendLogs,
              clientTranscriptionId: opts.clientTranscriptionId,
              localDate: opts.localDate,
              analyticsOccurredAt: opts.analyticsOccurredAt,
              analyticsWordCount: opts.analyticsWordCount,
              analyticsCounterVersion: opts.analyticsCounterVersion,
            }),
          });

          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }
          if (!response.ok) {
            throw new Error(`API error: ${response.status}`);
          }

          const data = await response.json();
          return { success: true, ...data };
        } catch (error) {
          debugLogger.error("Cloud streaming usage error", { error: error.message }, "cloud-api");
          return { success: false, error: error.message };
        }
      }
    );

    ipcMain.handle("cloud-usage", async (event) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        // Never serve entitlement from Chromium's HTTP cache: a cached
        // response can outlive the account that produced it. The active
        // workspace scopes the answer to that workspace's plan.
        const response = await proxyFetch(`${apiUrl}/api/usage`, {
          headers: withWorkspaceHeader(authHeader, this.databaseManager.activeWorkspaceId),
          cache: "no-store",
        });

        if (!response.ok) {
          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }
          const errorData = await response.json().catch(() => ({}));
          const message = errorData.error || `API error: ${response.status}`;
          debugLogger.error(`Cloud usage fetch error: ${message}`);
          return { success: false, error: message, code: errorData.code };
        }

        const data = await response.json();
        return { success: true, ...data };
      } catch (error) {
        debugLogger.error("Cloud usage fetch error:", error);
        return { success: false, error: error.message };
      }
    });

    const fetchStripeUrl = async (event, endpoint, errorPrefix, body, expectedAuthGeneration) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const fence =
          expectedAuthGeneration === undefined
            ? null
            : captureAuthFence(tokenStore, expectedAuthGeneration);
        const authHeader = fence
          ? { Authorization: fence.authorization }
          : await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        const headers = { ...authHeader };
        const fetchOpts = { method: "POST", headers };
        if (body) {
          headers["Content-Type"] = "application/json";
          fetchOpts.body = JSON.stringify(body);
        }

        const response = fence
          ? await fence.awaitBound(() => proxyFetch(`${apiUrl}${endpoint}`, fetchOpts))
          : await proxyFetch(`${apiUrl}${endpoint}`, fetchOpts);

        if (!response.ok) {
          if (response.status === 401) {
            return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
          }
          if (response.status === 503) {
            return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
          }
          const errorData = await response.json().catch(() => ({}));
          const message = errorData.error || `API error: ${response.status}`;
          debugLogger.error(`${errorPrefix}: ${message}`);
          return { success: false, error: message, code: errorData.code };
        }

        const data = fence ? await fence.awaitBound(() => response.json()) : await response.json();
        return { success: true, url: data.url };
      } catch (error) {
        debugLogger.error(`${errorPrefix}: ${error.message}`);
        return {
          success: false,
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
        };
      }
    };

    ipcMain.handle("cloud-checkout", (event, opts, expectedAuthGeneration) =>
      fetchStripeUrl(
        event,
        "/api/stripe/checkout",
        "Cloud checkout error",
        opts || undefined,
        expectedAuthGeneration
      )
    );

    ipcMain.handle("cloud-billing-portal", (event, expectedAuthGeneration) =>
      fetchStripeUrl(
        event,
        "/api/stripe/portal",
        "Cloud billing portal error",
        undefined,
        expectedAuthGeneration
      )
    );

    ipcMain.handle("cloud-switch-plan", async (event, opts) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        const response = await proxyFetch(`${apiUrl}/api/stripe/switch-plan`, {
          method: "POST",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify(opts),
        });

        if (response.status === 401) {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        if (response.status === 503) {
          return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
        }

        const data = await response.json();
        if (!response.ok) {
          return { success: false, error: data.error || "Failed to switch plan" };
        }
        return data;
      } catch (error) {
        debugLogger.error(`Cloud switch plan error: ${error.message}`);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("cloud-preview-switch", async (event, opts) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

        const response = await proxyFetch(`${apiUrl}/api/stripe/preview-switch`, {
          method: "POST",
          headers: { ...authHeader, "Content-Type": "application/json" },
          body: JSON.stringify(opts),
        });

        if (response.status === 401) {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        if (response.status === 503) {
          return { success: false, error: "Request timed out", code: "SERVER_ERROR" };
        }

        const data = await response.json();
        if (!response.ok) {
          return { success: false, error: data.error || "Failed to preview plan change" };
        }
        return { success: true, ...data };
      } catch (error) {
        debugLogger.error(`Cloud preview switch error: ${error.message}`);
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("cloud-api-request", async (_event, opts) => {
      const operation = this._productRequestContext.getStore();
      if (
        opts?.method?.toUpperCase() === "DELETE" &&
        normalizeCloudApiPath(opts.path) === "/api/auth/delete-account"
      ) {
        const state = tokenStore.getState();
        const binding = accountScopeBinding.read();
        if (
          opts.public ||
          !accountScopeBinding.resolveBootAccountScope({ token: state.token, binding })
        ) {
          return {
            success: false,
            code: "AUTH_CONTEXT_UNVALIDATED",
            error: "Account deletion requires a verified account",
            requestSent: false,
          };
        }
        // handleCloudApiRequest checks the credential generation before and after dispatch.
        operation.preserveReceipt = true;
        operation.deletionGeneration = state.generation;
        // Giving up early would report a failure for an account that is then deleted.
        const result = await handleCloudApiRequest(opts, { timeoutMs: 300_000, statusOnly: true });
        if (result.success) completedDeletion = { generation: state.generation, binding };
        return result;
      }
      if (operation.args[1]?.resolvingShareVisibility) {
        const path = new URL(opts.path, "https://api.example.test").pathname.replace(
          /\/rotate-token\/?$/,
          ""
        );
        const current = await handleCloudApiRequest({
          ...opts,
          path,
          method: "GET",
          body: undefined,
        });
        if (!current.success) return current;
        const data = current.data?.data ?? current.data;
        operation.args = [opts, { shareVisibility: data?.share?.visibility }];
        if (
          !productOperationAllowed(
            this.effectivePolicyManager.getCurrent(),
            app.getVersion(),
            operation.channel,
            operation.args
          )
        )
          return policyBlockedFailure(this.effectivePolicyManager.getCurrent());
      }
      return handleCloudApiRequest(opts);
    });
    ipcMain.handle("affiliate-get-candidate", () => ({
      config: affiliateLinks.configuration(),
      candidate: affiliateLinks.candidateForCurrentAccount(),
      generation: tokenStore.getState().generation,
    }));
    ipcMain.handle("affiliate-save-candidate", (_event, input) =>
      affiliateLinks.saveCandidate(input)
    );
    ipcMain.handle("affiliate-resolve-link", (_event, link, generation) =>
      affiliateLinks.resolveLink(link, generation)
    );

    ipcMain.handle("get-stt-config", handleSttConfigRequest);

    // Answers at once: only the device read gates a window, and the
    // workspace verdict arrives by broadcast.
    ipcMain.handle("get-effective-policy", (event, options) => {
      void this.refreshEffectivePolicy(event, { refresh: options?.refresh === true });
      return this.effectivePolicyManager.getCurrent();
    });

    ipcMain.handle(
      "get-managed-enterprise-config",
      async (event, accountId, workspaceId, expectedAuthGeneration, forceRefresh = false) => {
        const active = accountScopeBinding.resolveActiveAccountScope({
          ...tokenStore.getState(),
          binding: accountScopeBinding.read(),
        });
        if (active?.accountId !== accountId || active?.authGeneration !== expectedAuthGeneration)
          throw Object.assign(new Error("Enterprise audio identity changed"), {
            code: "AUTH_CONTEXT_CHANGED",
          });
        const scope = { accountId, workspaceId, authGeneration: expectedAuthGeneration };
        observeDictationWorkspace(scope);
        const scopeChanged = !matchesEnterpriseAudioScope(scope);
        if (scopeChanged) {
          this._enterpriseAudioScopeRevision = (this._enterpriseAudioScopeRevision ?? 0) + 1;
          this._enterpriseAudioScope = scope;
          this._enterpriseAudioBinding = null;
          // Only an enterprise meeting belongs to the old scope; a personal one
          // continues, and so does one a token rotation leaves in its scope.
          if (!sameEnterpriseAudioScope(this._enterpriseAudioOwner, scope))
            this._retireEnterpriseAudio(
              false,
              enterpriseAudioStopReason(this._enterpriseAudioOwner, scope)
            );
        }
        const authHeaders = await getAuthHeader(event);
        const snapshot = await this.enterpriseIdentityManager.getConfig({
          accountId,
          workspaceId,
          expectedAuthGeneration,
          authHeaders,
          forceRefresh,
        });
        if (snapshot.success && snapshot.config && matchesEnterpriseAudioScope(snapshot)) {
          const previous = continuedEnterpriseAudioBinding(snapshot);
          // A cached envelope skips the broadcast, which would otherwise enforce the new scope.
          const required = scopeChanged && enforcesEnterpriseTranscription(snapshot);
          const audioChanged =
            previous &&
            (!sameEnterpriseAudioScope(previous, snapshot) ||
              enterpriseAudioBindingChanged(previous, snapshot));
          if (audioChanged)
            this._retireEnterpriseAudio(required, enterpriseAudioStopReason(previous, snapshot));
          else if (!previous && required) this._retireEnterpriseAudio(true);
          bindEnterpriseAudio({ ...snapshot, generation: snapshot.config.generation });
          if (previous && !audioChanged) syncMeetingAudioGeneration(snapshot);
        }
        return snapshot;
      }
    );
    // Any window clears its identity (at boot, on a token rotation, on a purge),
    // so a clear alone retires nothing; sign-out and account changes retire
    // enterprise audio where main learns them. A clear that names the scope the
    // renderer moves to ends work another scope owns, even before it resolves,
    // and leaves that scope's own requests running.
    ipcMain.handle("clear-managed-enterprise-identity", async (_event, options) => {
      const next = options?.next;
      if (typeof next?.accountId === "string" && isWorkspaceIdArgument(next.workspaceId))
        observeDictationWorkspace(next);
      const owner = this._enterpriseAudioOwner;
      if (
        owner &&
        typeof next?.accountId === "string" &&
        (typeof next.workspaceId === "string" || next.workspaceId === null) &&
        !sameEnterpriseAudioScope(owner, next)
      ) {
        this._retireEnterpriseAudio(false, enterpriseAudioStopReason(owner, next));
        this._enterpriseAudioOwner = null;
      }
      const keepsAudioScope =
        this._enterpriseAudioScope &&
        typeof next?.accountId === "string" &&
        typeof next?.workspaceId === "string" &&
        sameEnterpriseAudioScope(this._enterpriseAudioScope, next);
      if (!keepsAudioScope) {
        this._enterpriseAudioBinding = null;
        this._enterpriseAudioScope = null;
        this._enterpriseAudioScopeRevision = (this._enterpriseAudioScopeRevision ?? 0) + 1;
      }
      this.enterpriseIdentityManager.clear({ keep: next });
    });

    ipcMain.handle("get-note-recording-config", handleNoteRecordingConfigRequest);

    handleRemoteFile("transcribe-audio-file-cloud", async (cancel, event, filePath, opts = {}) => {
      const requestId = typeof opts?.requestId === "string" ? opts.requestId : null;
      const purpose = audioFilePurpose(filePath, opts.purpose);
      return runAudioJob(event, purpose, cancel, async (signal) => {
        let cleanupUpload = null;
        try {
          signal.throwIfAborted();
          if (typeof filePath !== "string") {
            return { success: false, error: "Invalid file path" };
          }
          const realCloud = resolveAllowedAudioPath(filePath);
          if (!realCloud) return { success: false, error: "File path not allowed" };

          const apiUrl = getApiUrl();
          if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

          const authHeader = await getAuthHeader(event);
          if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

          const multipartFields = {
            source: purpose === "dictation" ? "dictation" : "file_upload",
            ...(purpose === "dictation"
              ? fourierDictationFields(opts.fourierAccount, opts.language, authHeader, event)
              : opts.purpose !== "dictation"
                ? {
                    ...(opts.language && opts.language !== "auto"
                      ? { language: opts.language }
                      : {}),
                    ...(typeof opts.prompt === "string" && opts.prompt.trim()
                      ? { prompt: opts.prompt.trim() }
                      : {}),
                  }
                : {}),
            clientType: "desktop",
            appVersion: app.getVersion(),
            clientVersion: app.getVersion(),
            sessionId: this.sessionId,
          };

          const fileSize = fs.statSync(realCloud).size;

          if (fileSize > CLOUD_INLINE_LIMIT) {
            debugLogger.debug("Large file detected, using client-side chunking", {
              fileSize,
              filePath: path.basename(realCloud),
            });
            const { text, segments, warning, failedChunks, totalChunks } =
              await chunkedCloudTranscribe({
                filePath: realCloud,
                apiUrl,
                policyHeaders: withPolicyHeaders(authHeader),
                multipartFields,
                onProgress: (payload) =>
                  event.sender.send("upload-transcription-progress", payload),
                signal,
                snapToSilence: purpose !== "dictation",
              });
            return {
              success: true,
              text,
              ...(segments?.length ? { segments } : {}),
              ...(warning ? { warning, failedChunks, totalChunks } : {}),
            };
          }

          const upload = await prepareProviderUpload(realCloud, { signal });
          cleanupUpload = upload.cleanup;
          const { body, boundary } = buildMultipartBody(
            fs.readFileSync(upload.path),
            path.basename(upload.path),
            providerContentType(upload.path),
            multipartFields
          );
          const url = new URL(`${apiUrl}/api/transcribe`);
          const data = await postMultipart(url, body, boundary, withPolicyHeaders(authHeader), {
            signal: AbortSignal.any([
              ...(signal ? [signal] : []),
              AbortSignal.timeout(CLOUD_UPLOAD_TIMEOUT_MS),
            ]),
            session: getInlineCloudUploadSession(),
          });
          const result = interpretTranscribeResponse(data);
          const inlineSegments = Array.isArray(result.segments)
            ? result.segments
                .filter(
                  (seg) =>
                    typeof seg?.text === "string" &&
                    seg.text.trim() &&
                    Number.isFinite(seg.start) &&
                    Number.isFinite(seg.end)
                )
                .map((seg) => ({
                  start: Math.max(0, seg.start),
                  end: Math.max(seg.start, seg.end),
                  text: seg.text.trim(),
                }))
            : [];

          return {
            success: true,
            text: result.text,
            ...(inlineSegments.length > 0 ? { segments: inlineSegments } : {}),
          };
        } catch (error) {
          if (signal?.aborted) {
            debugLogger.debug("Cloud audio file transcription cancelled", { requestId });
            return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
          }
          debugLogger.error("Cloud audio file transcription error", { error: error.message });
          return toPolicyFailure(error);
        } finally {
          cleanupUpload?.();
        }
      });
    });

    // Unknown or already-finished request ids are a no-op.
    ipcMain.handle("cancel-upload-transcription", async (_event, requestId) => {
      return { success: this._uploadCancelRegistry.cancel(requestId) > 0 };
    });

    handleRemoteFile(
      "transcribe-audio-file-byok",
      async (
        cancel,
        event,
        {
          filePath,
          durationSeconds,
          requestId,
          purpose,
          apiKey,
          baseUrl,
          model,
          diarize,
          timestamps,
          keyterms,
          sarvamMode,
          sarvamKeyGeneration: expectedSarvamKeyGeneration,
          provider,
          language,
          environment,
          tenant,
          transcriptionMode,
          remoteTranscriptionUrl,
          remoteTranscriptionModel,
          managed,
        } = {}
      ) => {
        const fs = require("fs");
        const resolvedPurpose = audioFilePurpose(filePath, purpose);
        return runAudioJob(event, resolvedPurpose, cancel, async (signal) => {
          let cleanupUpload = null;
          let providerErrorContext = null;
          try {
            signal.throwIfAborted();
            if (typeof filePath !== "string") {
              return { success: false, error: "Invalid file path" };
            }
            const sourcePath = resolveAllowedAudioPath(filePath);
            if (!sourcePath) return { success: false, error: "File path not allowed" };

            const { resolveTranscriptionRoute, batchTranscriptionHttpError, uploadsInChunks } =
              await import("./transcriptionRoute.ts");
            const route = resolveTranscriptionRoute({
              policy: productPolicyState(
                this.effectivePolicyManager.getCurrent(),
                app.getVersion()
              ),
              settings: {
                transcriptionMode,
                remoteTranscriptionUrl,
                remoteTranscriptionModel,
                cloudTranscriptionProvider: provider,
                cloudTranscriptionModel: model,
                cloudTranscriptionBaseUrl: baseUrl,
                cortiEnvironment: environment,
                cortiTenant: tenant,
              },
              providers: transcriptionProviderBaseUrls(),
              managed,
              request: { effectiveLanguage: language || undefined },
            });

            // Fail closed: a misconfigured route must never fall through to a default.
            if (route.transport === "error") {
              return {
                success: false,
                error: route.message,
                code: route.code,
                messageKey: route.messageKey,
              };
            }

            await trackTranscriptionRoute(route, transcriptionMode);

            if (route.transport === "managed") {
              const result = await transcribeManagedAudio(event, route, {
                filePath: sourcePath,
                signal,
                onProgress: (payload) =>
                  event.sender.send("upload-transcription-progress", payload),
              });
              return { success: true, ...result };
            }

            // Every branch but the managed one calls a BYOK provider or the user's own server.
            const byokErrorContext = {
              provider: transcriptionProviderName(route.provider),
              selfHosted: route.provider === "self-hosted" || route.provider === "custom",
              model: route.model,
              surface: "transcription",
            };

            // OpenRouter's upstream providers stop after ~60 s of work per request,
            // so its uploads go out in 4-minute pieces, cut straight from the source
            // with any video dropped. The whole-file cap below never applies.
            if (uploadsInChunks(route)) {
              providerErrorContext = byokErrorContext;
              if (!apiKey && route.provider !== "custom") {
                throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
                  provider: byokErrorContext.provider,
                  surface: "transcription",
                });
              }
              const url = new URL(route.endpoint);
              const headers = apiKey ? { Authorization: `Bearer ${apiKey}` } : undefined;
              const { text, warning, failedChunks, totalChunks } = await transcribeOpenRouterChunks(
                {
                  inputPath: sourcePath,
                  split: require("./ffmpegUtils").splitAudioFile,
                  transcribeChunk: async (chunkPath, attemptSignal) => {
                    const { body, boundary } = buildMultipartBody(
                      fs.readFileSync(chunkPath),
                      path.basename(chunkPath),
                      "audio/mpeg",
                      { model: route.model }
                    );
                    const data = await postMultipart(url, body, boundary, headers, {
                      signal: attemptSignal,
                    });
                    if (data.statusCode === 200) return { text: data.data?.text ?? "" };
                    debugLogger.warn("OpenRouter upload piece failed", {
                      piece: path.basename(chunkPath),
                      status: data.statusCode,
                      body: redactProviderBody(data.data),
                    });
                    // The handler's catch classifies it (asProviderError) by status and body.
                    throw Object.assign(
                      new Error(
                        data.data?.error?.message ||
                          data.data?.error ||
                          `API error: ${data.statusCode}`
                      ),
                      { statusCode: data.statusCode, responseBody: data.data },
                      batchTranscriptionHttpError(data.statusCode, route.endpoint)
                    );
                  },
                  onProgress: (payload) =>
                    event.sender.send("upload-transcription-progress", payload),
                  signal,
                }
              );
              return {
                success: true,
                text,
                ...(warning ? { warning, failedChunks, totalChunks } : {}),
              };
            }

            if (route.transport === "proxied" && route.provider === "sarvam") {
              providerErrorContext = byokErrorContext;
              const transcription = await transcribeWithSarvam({
                sarvamMode,
                filePath: sourcePath,
                model: route.model,
                language: resolvedPurpose === "dictation" ? route.language : undefined,
                keyterms,
                apiKey: sarvamKeyForGeneration(expectedSarvamKeyGeneration),
                signal,
                fetchImpl: proxyFetch,
                // An assistant voice take is waiting on its answer like a dictation.
                ...(resolvedPurpose !== "dictation" && SARVAM_UPLOAD_LIMITS),
                timestamps,
                // Only uploads show progress; a voice take would move a queued upload's bar.
                ...(resolvedPurpose !== "dictation" && {
                  onProgress: (payload) =>
                    event.sender.send("upload-transcription-progress", payload),
                }),
              }).catch((error) => {
                // The chat mic uses an empty success for silence. Uploads display the error code.
                if (resolvedPurpose === "dictation" && error.code === "NO_SPEECH_DETECTED")
                  return { text: "" };
                throw error;
              });
              return { success: true, ...transcription, provider: route.provider };
            }

            const upload = await prepareProviderUpload(sourcePath, { signal });
            cleanupUpload = upload.cleanup;
            signal.throwIfAborted();
            const realByok = upload.path;
            providerErrorContext = byokErrorContext;

            if (route.transport === "http-batch" && route.provider === "self-hosted") {
              // User's own server, so the 25 MB third-party cap does not apply.
              const { body, boundary } = buildMultipartBody(
                fs.readFileSync(realByok),
                path.basename(realByok),
                providerContentType(realByok),
                { model: route.model, language: route.language }
              );
              // A voice draft goes to dictation's server, a file to the Upload tab's.
              const request = selfHostedRequest(audioFilePurpose(filePath, purpose), route);
              const data = await postMultipart(
                new URL(route.endpoint),
                body,
                boundary,
                request.headers,
                { signal, redirect: request.redirect }
              );
              if (data.statusCode !== 200) {
                debugLogger.warn("Self-hosted file transcription failed", {
                  status: data.statusCode,
                  body: redactProviderBody(data.data),
                });
                throw providerHttpError({
                  ...providerErrorContext,
                  status: data.statusCode,
                  body: data.data,
                });
              }
              return { success: true, text: data.data.text };
            }

            // Zoom Scribe applies its own cap: the encoded body is measured after
            // base64, and an over-cap file is re-encoded to m4a rather than refused.
            if (route.transport === "proxied" && route.provider === "zoom") {
              const { text } = await transcribeZoomScribeRoute({
                apiKey: apiKey || this.environmentManager.getZoomScribeKey(),
                audioBuffer: await fs.promises.readFile(realByok),
                mimeType: providerContentType(realByok),
                signal,
                model: route.model,
                language: route.language,
              });
              return { success: true, text };
            }

            if (route.transport === "proxied" && route.provider === "assemblyai") {
              const { text } = await transcribeAssemblyAiDictation(event, {
                filePath: realByok,
                contentType: providerContentType(realByok),
                durationSeconds,
                language: route.language,
                apiKey: apiKey || this.environmentManager.getAssemblyAIKey(),
                signal,
              });
              return { success: true, text };
            }

            const fileSize = fs.statSync(realByok).size;
            if (route.sizeCapBytes && fileSize > route.sizeCapBytes) {
              return { success: false, error: byokSizeCapError(route.sizeCapBytes) };
            }

            if (route.transport === "proxied" && route.provider === "corti") {
              const clientId = this.environmentManager.getCortiClientId();
              const clientSecret = this.environmentManager.getCortiClientSecret();
              if (!clientId || !clientSecret) {
                throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
                  provider: "Corti",
                  surface: "transcription",
                });
              }
              const { transcribeAudio } = require("./cortiTranscription");
              const { text } = await transcribeAudio({
                environment: route.cortiEnvironment,
                tenant: route.cortiTenant,
                clientId,
                clientSecret,
                audioBuffer: fs.readFileSync(realByok),
                signal,
                language: route.language,
              });
              return { success: true, text };
            }

            if (route.transport === "proxied" && route.provider === "tinfoil") {
              const { text } = await transcribeWithTinfoil({
                audioBuffer: fs.readFileSync(realByok),
                signal,
                fileName: path.basename(realByok),
                contentType: providerContentType(realByok),
                language: route.language,
                apiKey: this.environmentManager.getTinfoilKey(),
              });
              return { success: true, text };
            }

            if (route.transport === "proxied" && route.provider === "gemini") {
              // Deliberately no language hint — same rationale as the multipart
              // branch below, and Gemini's language_codes is a hard constraint.
              const { text } = await transcribeWithGemini({
                audioBuffer: fs.readFileSync(realByok),
                signal,
                model: route.model,
                contentType: providerContentType(realByok),
                apiKey: apiKey || this.environmentManager.getGeminiKey(),
              });
              return { success: true, text };
            }

            if (route.transport === "proxied" && route.provider === "elevenlabs") {
              // No language hint, as for the other uploads: a file is often not
              // in the dictation language.
              const { text, segments: grouped } = await transcribeElevenLabsSpeech({
                audioBuffer: fs.readFileSync(realByok),
                signal,
                model: route.model,
                fileName: path.basename(realByok),
                contentType: providerContentType(realByok),
                diarize,
                timestamps,
                apiKey: apiKey || this.environmentManager.getElevenlabsKey(),
              });
              // The saved segments replace the transcript text, so validate coverage
              // before accepting either timed or speaker-labelled segments.
              const segments = mapVerboseSegments(
                { text, segments: grouped },
                { preserveSpeakers: diarize }
              );
              if (diarize && segments?.some((segment) => segment.speaker)) {
                return {
                  success: true,
                  text: formatSpeakerTranscript(segments),
                  diarized: true,
                  segments,
                };
              }
              if (diarize) {
                debugLogger.warn("ElevenLabs diarization returned no usable speaker segments");
              }
              return { success: true, text, ...(segments ? { segments } : {}) };
            }

            if (route.transport === "proxied" && route.provider === "cohere") {
              // No language hint, as for the other uploads: a file is often not
              // in the dictation language, and Transcribe 2 supports language="auto".
              const { text, segments: grouped } = await transcribeCohereSpeech({
                audioBuffer: fs.readFileSync(realByok),
                signal,
                model: route.model,
                fileName: path.basename(realByok),
                contentType: providerContentType(realByok),
                timestamps,
                apiKey: apiKey || this.environmentManager.getCohereKey(),
              });
              const segments = grouped ? mapVerboseSegments({ text, segments: grouped }) : null;
              return { success: true, text, ...(segments ? { segments } : {}) };
            }

            if (!apiKey && route.provider !== "custom") {
              throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
                provider: transcriptionProviderName(route.provider),
                surface: "transcription",
              });
            }

            const audioBuffer = fs.readFileSync(realByok);
            const contentType = providerContentType(realByok);
            const fileName = path.basename(realByok);

            // mistral/xai have no OpenAI-compatible endpoint — talk to them
            // directly; everything else consumes the route endpoint as-is.
            let transcriptionUrl;
            const multipartFields = {};
            if (route.provider === "xai") {
              transcriptionUrl = XAI_STT_URL;
              // xAI STT accepts no model field; the route pre-filters language
              if (route.language) {
                multipartFields.language = route.language;
                multipartFields.format = "true";
              }
            } else {
              transcriptionUrl =
                route.provider === "mistral" ? MISTRAL_TRANSCRIPTION_URL : route.endpoint;
              multipartFields.model = route.model;
              // No language field: an uploaded file is often not in the dictation
              // language, and a wrong hint silently mistranscribes it. Providers
              // that require one (Corti) are handled on their own branch above.
            }

            const filterDictation =
              resolvedPurpose === "dictation" &&
              !diarize &&
              !timestamps &&
              supportsWhisperSegments(route.provider, route.model);
            if (diarize) {
              // A Custom endpoint may front OpenAI or Mistral, so fall back to the
              // resolved host before giving up on speaker labels.
              const diarizeTarget =
                route.provider === "custom" ? diarizationHost(route.endpoint) : route.provider;
              if (diarizeTarget === "mistral") {
                multipartFields.diarize = "true";
                multipartFields.timestamp_granularities = "segment";
              } else if (diarizeTarget === "openai") {
                multipartFields.model = "gpt-4o-transcribe-diarize";
                // Speaker annotations require diarized_json; verbose_json is not supported by this model.
                multipartFields.response_format = "diarized_json";
                multipartFields.chunking_strategy = "auto";
              } else {
                // Degrade to a plain transcript, never fail the upload.
                debugLogger.warn(
                  "BYOK diarization requested but provider is not OpenAI/Mistral; transcribing without speakers",
                  { provider: route.provider, endpoint: route.endpoint }
                );
              }
            } else if (timestamps || filterDictation) {
              // Providers/models that don't support the request keep the
              // plain-text request untouched (helper returns null).
              const fields = timestampRequestFields(route.provider, route.model);
              if (fields) Object.assign(multipartFields, fields);
            }

            const { body, boundary } = buildMultipartBody(
              audioBuffer,
              fileName,
              contentType,
              multipartFields
            );

            const url = new URL(transcriptionUrl);
            // Mistral authenticates with x-api-key, not Bearer.
            const headers = apiKey
              ? route.provider === "mistral"
                ? { "x-api-key": apiKey }
                : route.transport === "http-batch" && route.auth.scheme === "azure-api-key"
                  ? { "api-key": apiKey }
                  : { Authorization: `Bearer ${apiKey}` }
              : undefined;
            const data = await postMultipart(url, body, boundary, headers, { signal });

            if (data.statusCode !== 200) {
              debugLogger.warn("BYOK file transcription failed", {
                provider: route.provider,
                status: data.statusCode,
                body: redactProviderBody(data.data),
              });
              throw providerHttpError({
                ...providerErrorContext,
                status: data.statusCode,
                body: data.data,
              });
            }

            if (diarize && data.data?.speakers) {
              const segments = (data.data.speakers || []).map((s) => ({
                speaker: s.id || `Speaker ${s.speaker || "?"}`,
                text: s.text || "",
                start: s.start || 0,
                end: s.end || 0,
              }));
              const formatted = segments
                .map(
                  (s) =>
                    `[${s.speaker}] ${formatDiarTime(s.start)} - ${formatDiarTime(s.end)}\n${s.text}`
                )
                .join("\n\n");
              return { success: true, text: formatted, diarized: true, segments };
            }

            if (diarize && data.data?.segments) {
              const segments = (data.data.segments || []).map((s) => ({
                speaker: s.speaker || "Speaker ?",
                text: s.text || "",
                start: s.start || 0,
                end: s.end || 0,
              }));
              const formatted = segments
                .map(
                  (s) =>
                    `[${s.speaker}] ${formatDiarTime(s.start)} - ${formatDiarTime(s.end)}\n${s.text}`
                )
                .join("\n\n");
              return { success: true, text: formatted, diarized: true, segments };
            }

            if (diarize) {
              debugLogger.warn("BYOK diarization requested but provider returned no speaker data");
            }
            const segments = timestamps ? mapVerboseSegments(data.data) : null;
            if (timestamps && !segments) {
              debugLogger.debug("BYOK transcription returned no usable segment timing", {
                provider: route.provider,
                hasSegments: Array.isArray(data.data?.segments),
              });
            }
            const text = filterDictation ? dropNoSpeechSegments(data.data) : data.data.text;
            return { success: true, text, ...(segments ? { segments } : {}) };
          } catch (rawError) {
            if (signal.aborted) {
              return { success: false, error: "Cancelled", code: "UPLOAD_CANCELLED" };
            }
            const error = providerErrorContext
              ? asProviderError(rawError, providerErrorContext)
              : rawError;
            debugLogger.error("BYOK audio file transcription error", { error: error.message });
            return { success: false, ...ipcErrorFields(error) };
          } finally {
            cleanupUpload?.();
          }
        });
      }
    );

    ipcMain.handle("get-referral-stats", async (event) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) {
          throw new Error("OpenWhispr API URL not configured");
        }

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) {
          throw new Error("Not authenticated");
        }

        const response = await proxyFetch(`${apiUrl}/api/referrals/stats`, {
          headers: {
            ...authHeader,
          },
        });

        if (!response.ok) {
          if (response.status === 401) {
            throw new Error("Unauthorized - please sign in");
          }
          if (response.status === 503) {
            throw new Error("Service temporarily unavailable");
          }
          throw new Error(`Failed to fetch referral stats: ${response.status}`);
        }

        const data = await response.json();
        return data;
      } catch (error) {
        debugLogger.error("Error fetching referral stats:", error);
        throw error;
      }
    });

    ipcMain.handle("send-referral-invite", async (event, email) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) {
          throw new Error("OpenWhispr API URL not configured");
        }

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) {
          throw new Error("Not authenticated");
        }

        const response = await proxyFetch(`${apiUrl}/api/referrals/invite`, {
          method: "POST",
          headers: {
            ...authHeader,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ email }),
        });

        if (!response.ok) {
          let errorMessage = `Failed to send invite: ${response.status}`;
          try {
            const errorData = await response.json();
            if (errorData.error) errorMessage = errorData.error;
          } catch (_) {}
          throw new Error(errorMessage);
        }

        const data = await response.json();
        return data;
      } catch (error) {
        debugLogger.error("Error sending referral invite:", error);
        throw error;
      }
    });

    ipcMain.handle("get-referral-invites", async (event) => {
      try {
        const apiUrl = getApiUrl();
        if (!apiUrl) {
          throw new Error("OpenWhispr API URL not configured");
        }

        const authHeader = await getAuthHeader(event);
        if (!Object.keys(authHeader).length) {
          throw new Error("Not authenticated");
        }

        const response = await proxyFetch(`${apiUrl}/api/referrals/invites`, {
          headers: {
            ...authHeader,
          },
        });

        if (!response.ok) {
          if (response.status === 401) {
            throw new Error("Unauthorized - please sign in");
          }
          if (response.status === 503) {
            throw new Error("Service temporarily unavailable");
          }
          throw new Error(`Failed to fetch referral invites: ${response.status}`);
        }

        const data = await response.json();
        return data;
      } catch (error) {
        debugLogger.error("Error fetching referral invites:", error);
        throw error;
      }
    });

    ipcMain.handle("get-model-cache-root", () => {
      const { getCacheRoot } = require("./modelDirUtils");
      return getCacheRoot();
    });

    ipcMain.handle("open-whisper-models-folder", async () => {
      try {
        const { getCacheRoot } = require("./modelDirUtils");
        const cacheRoot = getCacheRoot();
        await fs.promises.mkdir(cacheRoot, { recursive: true });
        const errMsg = await shell.openPath(cacheRoot);
        if (errMsg) return { success: false, error: errMsg };
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open model cache folder:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-ydotool-status", () => require("./ensureYdotool").getYdotoolStatus());

    ipcMain.handle("get-debug-state", async () => {
      try {
        return {
          enabled: debugLogger.isEnabled(),
          logPath: debugLogger.getLogPath(),
          logLevel: debugLogger.getLevel(),
        };
      } catch (error) {
        debugLogger.error("Failed to get debug state:", error);
        return { enabled: false, logPath: null, logLevel: "info" };
      }
    });

    ipcMain.handle("set-debug-logging", async (event, enabled) => {
      try {
        await this.environmentManager.saveDebugLogging(enabled);

        debugLogger.refreshLogLevel();
        // Each window caches its level on first log, so tell them all to re-read it.
        broadcastToWindows("log-level-changed");

        return {
          success: true,
          enabled: debugLogger.isEnabled(),
          logPath: debugLogger.getLogPath(),
        };
      } catch (error) {
        debugLogger.error("Failed to set debug logging:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("open-logs-folder", async () => {
      try {
        const logsDir = path.join(app.getPath("userData"), "logs");
        await shell.openPath(logsDir);
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to open logs folder:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle(
      "get-model-registry-updates",
      () => process.env.OPENWHISPR_MODEL_REGISTRY_MODE !== "bundled"
    );

    ipcMain.handle("set-model-registry-updates", async (event, enabled) => {
      try {
        await this.environmentManager.saveModelRegistryUpdates(enabled === true);
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to save model catalog updates setting:", error);
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("check-for-updates", async () => {
      return this.updateManager.checkForUpdates();
    });

    ipcMain.handle("download-update", async () => {
      return this.updateManager.downloadUpdate();
    });

    ipcMain.handle("install-update", async () => {
      return this.updateManager.installUpdate();
    });

    ipcMain.handle("get-app-version", async () => {
      return this.updateManager.getAppVersion();
    });

    ipcMain.handle("get-post-migration-state", () => ({
      justMigrated: postMigrationDetector.isReturningFromOldBundle(),
    }));

    ipcMain.handle("get-oauth-protocol-registered", () => this.oauthProtocolRegistered);

    ipcMain.handle("get-oauth-protocol", () => this.oauthProtocol);

    ipcMain.handle("mark-bundle-migrated", () => {
      postMigrationDetector.markBundleMigrated();
    });

    ipcMain.handle("mark-bundle-migration-dismissed", () => {
      postMigrationDetector.markBundleMigrationDismissed();
    });

    ipcMain.handle("get-update-status", async () => {
      return this.updateManager.getUpdateStatus();
    });

    ipcMain.handle("get-update-info", async () => {
      return this.updateManager.getUpdateInfo();
    });

    ipcMain.handle("set-auto-updates-enabled", async (_event, enabled) => {
      this.updateManager.setAutoUpdatesEnabled(enabled === true);
      return { success: true };
    });

    const fetchStreamingToken = async (event) => {
      const apiUrl = getApiUrl();
      if (!apiUrl) {
        throw new Error("OpenWhispr API URL not configured");
      }

      const authHeader = await getAuthHeader(event);
      if (!Object.keys(authHeader).length) {
        throw new Error("Not authenticated");
      }

      const tokenResponse = await proxyFetch(`${apiUrl}/api/streaming-token`, {
        method: "POST",
        headers: withPolicyHeaders({
          "Content-Type": "application/json",
          ...authHeader,
        }),
        body: JSON.stringify({ purpose: "dictation" }),
      });

      if (!tokenResponse.ok) {
        if (tokenResponse.status === 401) {
          const err = new Error("Session expired");
          err.code = "AUTH_EXPIRED";
          throw err;
        }
        throw await readPolicyResponseError(
          tokenResponse,
          `Failed to get streaming token: ${tokenResponse.status}`
        );
      }

      const { token } = await tokenResponse.json();
      if (!token) {
        throw new Error("No token received from API");
      }

      return token;
    };

    // BYOK dictation mints through the shared realtime-token table instead of the
    // account-scoped server endpoint, so it needs neither an API URL nor a
    // session. The client's token cache is deliberately bypassed on that path:
    // AssemblyAI's BYOK grant lives 60 seconds against a 5-minute cache window,
    // and a cache shared across modes would replay a managed token as a BYOK one.
    const fetchAssemblyAiToken = (event, byok) =>
      byok
        ? fetchRealtimeToken(event, { mode: "byok", provider: "assemblyai-realtime" })
        : fetchStreamingToken(event);

    // A warm socket opened before the latest key save still carries the old key;
    // dropping it sends the start out on a fresh connect with the new one. Starts
    // check right before connecting, because a warmup that was still minting can
    // open its socket during the start's own token fetch.
    const dropStaleWarmConnection = (streaming) => {
      if (streaming.warmConnectionOptions?.credentialGeneration !== credentialGeneration) {
        streaming.cleanupWarmConnection();
      }
    };

    // A warmup replaces a stale ready socket instead of reporting it warm, so the
    // next start finds one with the new key. A socket still opening is left to the
    // start: closing it mid-handshake would fail the warmup that opened it.
    const dropStaleReadyWarmConnection = (streaming) => {
      if (streaming.hasWarmConnection()) dropStaleWarmConnection(streaming);
    };

    handleRemoteProduct("assemblyai-streaming-warmup", async (event, options = {}) => {
      try {
        const byok = options.mode === "byok";
        if (!byok && !getApiUrl()) {
          return { success: false, error: "API not configured", code: "NO_API" };
        }

        if (!this.assemblyAiStreaming) {
          this.assemblyAiStreaming = new AssemblyAiStreaming();
        }
        const streaming = ownProductStream(this.assemblyAiStreaming);
        streaming.adoptMode(options);
        if (byok) dropStaleReadyWarmConnection(streaming);

        if (streaming.hasWarmConnection()) {
          streaming.resetWarmIdleTimer?.(options.idleTimeoutMs);
          debugLogger.debug("AssemblyAI connection already warm", {}, "streaming");
          return { success: true, alreadyWarm: true };
        }

        // Read before the key is, so a save during the mint marks this socket stale.
        const generation = credentialGeneration;
        let token = byok ? null : streaming.getCachedToken();
        if (!token) {
          debugLogger.debug("Fetching new streaming token for warmup", { byok }, "streaming");
          token = await fetchAssemblyAiToken(event, byok);
        }

        ownProductStream(streaming);
        await streaming.warmup({
          ...options,
          token,
          credentialGeneration: generation,
        });
        debugLogger.debug("AssemblyAI connection warmed up", {}, "streaming");

        return { success: true };
      } catch (error) {
        debugLogger.error("AssemblyAI warmup error", { error: error.message });
        return toPolicyFailure(error);
      }
    });

    let streamingStartInProgress = false;

    handleRemoteProduct("assemblyai-streaming-start", async (event, options = {}) => {
      if (streamingStartInProgress) {
        debugLogger.debug("Streaming start already in progress, ignoring", {}, "streaming");
        return { success: false, error: "Operation in progress" };
      }

      streamingStartInProgress = true;
      let streaming;
      try {
        const byok = options.mode === "byok";
        if (!byok && !getApiUrl()) {
          return { success: false, error: "API not configured", code: "NO_API" };
        }

        const win = BrowserWindow.fromWebContents(event.sender);

        if (!this.assemblyAiStreaming) {
          this.assemblyAiStreaming = new AssemblyAiStreaming();
        }
        streaming = ownProductStream(this.assemblyAiStreaming);
        streaming.adoptMode(options);

        // Clean up any stale active connection (shouldn't happen normally)
        if (streaming.isConnected) {
          debugLogger.debug(
            "AssemblyAI cleaning up stale connection before start",
            {},
            "streaming"
          );
          await streaming.disconnect({ commit: false });
          ownProductStream(streaming);
        }

        const hasWarm = streaming.hasWarmConnection();
        debugLogger.debug(
          "AssemblyAI streaming start",
          { hasWarmConnection: hasWarm },
          "streaming"
        );

        // Buffer before the token fetch (a network round trip for BYOK, even when
        // a warm socket will carry the session) so assemblyai-streaming-send has
        // somewhere to put the first frames.
        streaming.beginConnecting();
        let token = byok ? null : streaming.getCachedToken();
        if (!token) {
          debugLogger.debug("Fetching streaming token", { byok }, "streaming");
          token = await fetchAssemblyAiToken(event, byok);
          ownProductStream(streaming);
          if (!byok) streaming.cacheToken(token);
        } else {
          debugLogger.debug("Using cached streaming token", {}, "streaming");
        }

        // Set up callbacks to forward events to renderer
        streaming.onPartialTranscript = (text) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("assemblyai-partial-transcript", text);
          }
        };

        streaming.onFinalTranscript = (text) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("assemblyai-final-transcript", text);
          }
        };

        streaming.onError = (error) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("assemblyai-error", error.message);
          }
        };

        streaming.onSessionEnd = (data) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("assemblyai-session-end", data);
          }
        };

        if (byok) dropStaleWarmConnection(streaming);
        await streaming.connect({ ...options, token });
        ownProductStream(streaming);
        debugLogger.debug("AssemblyAI streaming started", {}, "streaming");

        return {
          success: true,
          usedWarmConnection: streaming.hasWarmConnection() === false,
        };
      } catch (error) {
        debugLogger.error("AssemblyAI streaming start error", { error: error.message });
        // Nothing is in flight after a failed start, so its held audio goes too.
        streaming?.cleanup();
        if (error.code === "AUTH_EXPIRED") {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        return streamingStartFailure(error);
      } finally {
        streamingStartInProgress = false;
      }
    });

    ipcMain.on("assemblyai-streaming-send", (event, audioBuffer) => {
      try {
        if (!this.assemblyAiStreaming) return;
        const buffer = Buffer.from(audioBuffer);
        this.assemblyAiStreaming.sendAudio(buffer);
      } catch (error) {
        debugLogger.error("AssemblyAI streaming send error", { error: error.message });
      }
    });

    ipcMain.on("assemblyai-streaming-force-endpoint", () => {
      this.assemblyAiStreaming?.forceEndpoint();
    });

    ipcMain.handle("assemblyai-streaming-stop", async () => {
      try {
        let result = { text: "" };
        if (this.assemblyAiStreaming) {
          result = await this.assemblyAiStreaming.disconnect();
          this.assemblyAiStreaming.cleanupAll();
          this.assemblyAiStreaming = null;
        }

        return { success: true, text: result?.text || "" };
      } catch (error) {
        debugLogger.error("AssemblyAI streaming stop error", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("assemblyai-streaming-status", async () => {
      if (!this.assemblyAiStreaming) {
        return { isConnected: false, sessionId: null };
      }
      return this.assemblyAiStreaming.getStatus();
    });

    let deepgramTokenWindowId = null;

    const fetchDeepgramStreamingTokenFromWindow = async (windowId) => {
      const apiUrl = getApiUrl();
      if (!apiUrl) throw new Error("OpenWhispr API URL not configured");

      const win = BrowserWindow.fromId(windowId);
      if (!win || win.isDestroyed()) throw new Error("Window not available for token refresh");

      const authHeader = await getAuthHeaderFromWindow(win);
      if (!Object.keys(authHeader).length) throw new Error("Not authenticated");

      const tokenResponse = await proxyFetch(`${apiUrl}/api/deepgram-streaming-token`, {
        method: "POST",
        headers: withPolicyHeaders({ "Content-Type": "application/json", ...authHeader }),
        body: JSON.stringify({ purpose: "dictation" }),
      });

      if (!tokenResponse.ok) {
        if (tokenResponse.status === 401) {
          const err = new Error("Session expired");
          err.code = "AUTH_EXPIRED";
          throw err;
        }
        throw await readPolicyResponseError(
          tokenResponse,
          `Failed to get Deepgram streaming token: ${tokenResponse.status}`
        );
      }

      const { token } = await tokenResponse.json();
      if (!token) throw new Error("No token received from API");
      return token;
    };

    const fetchDeepgramStreamingToken = async (event) => {
      const apiUrl = getApiUrl();
      if (!apiUrl) {
        throw new Error("OpenWhispr API URL not configured");
      }

      const authHeader = await getAuthHeader(event);
      if (!Object.keys(authHeader).length) {
        throw new Error("Not authenticated");
      }

      const tokenResponse = await proxyFetch(`${apiUrl}/api/deepgram-streaming-token`, {
        method: "POST",
        headers: withPolicyHeaders({
          "Content-Type": "application/json",
          ...authHeader,
        }),
        body: JSON.stringify({ purpose: "dictation" }),
      });

      if (!tokenResponse.ok) {
        if (tokenResponse.status === 401) {
          const err = new Error("Session expired");
          err.code = "AUTH_EXPIRED";
          throw err;
        }
        throw await readPolicyResponseError(
          tokenResponse,
          `Failed to get Deepgram streaming token: ${tokenResponse.status}`
        );
      }

      const { token } = await tokenResponse.json();
      if (!token) {
        throw new Error("No token received from API");
      }

      return token;
    };

    // Same BYOK contract as AssemblyAI above, except the "token" is the raw
    // long-lived Deepgram key. It still bypasses the client cache so a token
    // minted in one mode can never be replayed in the other.
    const DEEPGRAM_BYOK_TOKEN_OPTIONS = { mode: "byok", provider: "deepgram-realtime" };
    const fetchDeepgramToken = (event, byok) =>
      byok
        ? fetchRealtimeToken(event, DEEPGRAM_BYOK_TOKEN_OPTIONS)
        : fetchDeepgramStreamingToken(event);
    const setDeepgramTokenRefreshFn = (event, byok) => {
      this.deepgramStreaming.setTokenRefreshFn(async () => {
        if (byok) return fetchRealtimeToken(event, DEEPGRAM_BYOK_TOKEN_OPTIONS);
        if (!deepgramTokenWindowId) throw new Error("No window reference");
        return fetchDeepgramStreamingTokenFromWindow(deepgramTokenWindowId);
      });
    };

    handleRemoteProduct("deepgram-streaming-warmup", async (event, options = {}) => {
      try {
        const byok = options.mode === "byok";
        if (!byok && !getApiUrl()) {
          return { success: false, error: "API not configured", code: "NO_API" };
        }

        const win = BrowserWindow.fromWebContents(event.sender);
        if (win && !win.isDestroyed()) {
          deepgramTokenWindowId = win.id;
        }

        if (!this.deepgramStreaming) {
          this.deepgramStreaming = new DeepgramStreaming();
        }
        const streaming = ownProductStream(this.deepgramStreaming);
        streaming.adoptMode(options);

        setDeepgramTokenRefreshFn(event, byok);
        if (byok) dropStaleReadyWarmConnection(streaming);

        if (streaming.hasWarmConnection()) {
          streaming.resetWarmIdleTimer?.(options.idleTimeoutMs);
          debugLogger.debug("Deepgram connection already warm", {}, "streaming");
          return { success: true, alreadyWarm: true };
        }

        const generation = credentialGeneration;
        let token = byok ? null : streaming.getCachedToken();
        if (!token) {
          debugLogger.debug(
            "Fetching new Deepgram streaming token for warmup",
            { byok },
            "streaming"
          );
          token = await fetchDeepgramToken(event, byok);
        }

        ownProductStream(streaming);
        await streaming.warmup({
          ...options,
          token,
          credentialGeneration: generation,
        });
        debugLogger.debug("Deepgram connection warmed up", {}, "streaming");

        return { success: true };
      } catch (error) {
        debugLogger.error("Deepgram warmup error", { error: error.message });
        return toPolicyFailure(error);
      }
    });

    let deepgramStreamingStartInProgress = false;
    let sendDropCount = 0;

    handleRemoteProduct("deepgram-streaming-start", async (event, options = {}) => {
      if (deepgramStreamingStartInProgress) {
        debugLogger.debug(
          "Deepgram streaming start already in progress, ignoring",
          {},
          "streaming"
        );
        return { success: false, error: "Operation in progress" };
      }

      deepgramStreamingStartInProgress = true;
      try {
        const byok = options.mode === "byok";
        if (!byok && !getApiUrl()) {
          return { success: false, error: "API not configured", code: "NO_API" };
        }

        const win = BrowserWindow.fromWebContents(event.sender);
        if (win && !win.isDestroyed()) {
          deepgramTokenWindowId = win.id;
        }

        if (!this.deepgramStreaming) {
          this.deepgramStreaming = new DeepgramStreaming();
        }
        const streaming = ownProductStream(this.deepgramStreaming);
        streaming.adoptMode(options);
        if (byok) dropStaleWarmConnection(streaming);

        setDeepgramTokenRefreshFn(event, byok);

        if (streaming.isConnected) {
          debugLogger.debug("Deepgram cleaning up stale connection before start", {}, "streaming");
          await streaming.disconnect({ commit: false });
          ownProductStream(streaming);
        }

        const hasWarm = streaming.hasWarmConnection();
        debugLogger.debug("Deepgram streaming start", { hasWarmConnection: hasWarm }, "streaming");

        let token = byok ? null : streaming.getCachedToken();
        if (!token) {
          debugLogger.debug("Fetching Deepgram streaming token", { byok }, "streaming");
          token = await fetchDeepgramToken(event, byok);
          ownProductStream(streaming);
          if (!byok) streaming.cacheToken(token);
        } else {
          debugLogger.debug("Using cached Deepgram streaming token", {}, "streaming");
        }

        streaming.onPartialTranscript = (text) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("deepgram-partial-transcript", text);
          }
        };

        streaming.onFinalTranscript = (text) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("deepgram-final-transcript", text);
          }
        };

        streaming.onError = (error) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("deepgram-error", error.message);
          }
        };

        streaming.onSessionEnd = (data) => {
          if (win && !win.isDestroyed()) {
            win.webContents.send("deepgram-session-end", data);
          }
        };

        sendDropCount = 0;
        await streaming.connect({ ...options, token });
        ownProductStream(streaming);
        debugLogger.debug(
          "Deepgram streaming started",
          {
            isConnected: streaming.isConnected,
            hasWs: !!streaming.ws,
            wsReadyState: streaming.ws?.readyState,
            forceNew: !!options.forceNew,
          },
          "streaming"
        );

        return {
          success: true,
          usedWarmConnection: hasWarm && !options.forceNew,
        };
      } catch (error) {
        debugLogger.error("Deepgram streaming start error", { error: error.message });
        if (error.code === "AUTH_EXPIRED") {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        return streamingStartFailure(error);
      } finally {
        deepgramStreamingStartInProgress = false;
      }
    });

    ipcMain.on("deepgram-streaming-send", (event, audioBuffer) => {
      try {
        if (!this.deepgramStreaming) return;
        const buffer = Buffer.from(audioBuffer);
        const sent = this.deepgramStreaming.sendAudio(buffer);
        if (!sent) {
          sendDropCount++;
          if (sendDropCount <= 3 || sendDropCount % 50 === 0) {
            debugLogger.warn(
              "Deepgram audio send dropped",
              {
                dropCount: sendDropCount,
                hasWs: !!this.deepgramStreaming.ws,
                isConnected: this.deepgramStreaming.isConnected,
                wsReadyState: this.deepgramStreaming.ws?.readyState,
              },
              "streaming"
            );
          }
        } else {
          if (sendDropCount > 0) {
            debugLogger.debug(
              "Deepgram audio send resumed after drops",
              {
                previousDrops: sendDropCount,
              },
              "streaming"
            );
            sendDropCount = 0;
          }
        }
      } catch (error) {
        debugLogger.error("Deepgram streaming send error", { error: error.message });
      }
    });

    ipcMain.on("deepgram-streaming-finalize", () => {
      this.deepgramStreaming?.finalize();
    });

    ipcMain.handle("deepgram-streaming-stop", async () => {
      try {
        const model = this.deepgramStreaming?.currentModel || "nova-3";
        const audioBytesSent = this.deepgramStreaming?.audioBytesSent || 0;
        let result = { text: "" };
        if (this.deepgramStreaming) {
          result = await this.deepgramStreaming.disconnect();
        }

        return { success: true, text: result?.text || "", model, audioBytesSent };
      } catch (error) {
        debugLogger.error("Deepgram streaming stop error", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("deepgram-streaming-status", async () => {
      if (!this.deepgramStreaming) {
        return { isConnected: false, sessionId: null };
      }
      return this.deepgramStreaming.getStatus();
    });

    let geminiStreamingStartInProgress = false;
    let geminiRecordingActive = false;
    let geminiSendDropCount = 0;
    let geminiStartAudio = [];
    let geminiStartAudioBytes = 0;
    // Match the client's three-second cold-start bound. A model-changing start
    // owns these frames, even while a previous warm handshake is finishing.
    const GEMINI_START_AUDIO_MAX = 3 * 16000 * 2;
    // One handshake at a time. A start that raced an in-flight warmup used to
    // clear the cold-start buffer, spend a second single-use managed token and
    // report success while the warmup's handshake (and its failure) were still
    // pending on a promise nobody read.
    let geminiConnectInFlight = null;
    let geminiStopGeneration = 0;
    let geminiConnectAbortController = null;
    let geminiStartAbortController = null;
    const raceGeminiAbort = (promise, signal) => {
      Promise.resolve(promise).catch(() => {});
      return runAbortableOperation(() => promise, signal);
    };

    // Re-bound on every warmup/start so a warm socket promoted by a different
    // window can never emit into the window that opened it.
    const ensureGeminiStreaming = (event) => {
      let streaming = ownProductStream(this.geminiStreaming);
      if (!this.geminiStreaming) {
        streaming = ownProductStream(new GeminiLiveStreaming());
        this.geminiStreaming = streaming;
      }
      const win = BrowserWindow.fromWebContents(event.sender);
      const emit = (channel, payload) => {
        if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
      };
      streaming.onPartialTranscript = (text) => emit("gemini-partial-transcript", text);
      streaming.onFinalTranscript = (text) => emit("gemini-final-transcript", text);
      // An idle warm socket closing is routine, and a failed start reports itself.
      streaming.onError = (error) => {
        if (!geminiRecordingActive || geminiStreamingStartInProgress) return;
        emit("gemini-error", error.message);
      };
      streaming.onSessionEnd = (data) => {
        if (!geminiRecordingActive || geminiStreamingStartInProgress) return;
        emit("gemini-session-end", data);
      };
      return streaming;
    };

    // Managed tokens are constrained to the server's existing model. BYOK can
    // select newly published compatible models, each requiring its own socket.
    const geminiConnectionModel = resolveGeminiLiveModel;
    // A warm socket cannot cross credentials, modes, models, languages, dictionaries,
    // or combined cleanup options.
    const geminiConnectionKey = (options) =>
      JSON.stringify([
        options.mode === "byok" ? `byok:${credentialGeneration}` : "managed",
        geminiConnectionModel(options),
        options.mode === "byok" && options.geminiMode === "smart" ? "smart" : "verbatim",
        options.language || "",
        (options.keyterms || [])
          .map((term) => String(term).trim())
          .filter(Boolean)
          .slice(-100),
        options.mode === "byok" ? null : options.pipelineOptions || null,
      ]);

    const isGeminiSocketWarm = (streaming) =>
      Boolean(
        streaming &&
        (typeof streaming.isWarmReusable === "function"
          ? streaming.isWarmReusable()
          : streaming.isConnected)
      );

    const connectGeminiStreaming = (event, options) => {
      if (geminiConnectInFlight) return geminiConnectInFlight;
      const stopGeneration = geminiStopGeneration;
      const controller = new AbortController();
      geminiConnectAbortController = controller;
      const assertConnectActive = () => {
        if (stopGeneration !== geminiStopGeneration || controller.signal.aborted) {
          throw cancelledDictation();
        }
      };
      geminiConnectInFlight = (async () => {
        const streaming = ensureGeminiStreaming(event);
        const isManaged = options.mode !== "byok";
        const fence = isManaged
          ? captureAuthFence(tokenStore, tokenStore.getState().generation)
          : null;
        // byok resolves to the raw API key, managed to either a regional gateway
        // session or a single-use ephemeral token.
        const tokenOptions = {
          mode: options.mode,
          provider: "gemini-realtime",
          purpose: "dictation",
          ...(isManaged
            ? {
                gatewayVersion: 1,
                ...(options.language && options.language !== "auto"
                  ? { language: options.language }
                  : {}),
                ...(options.pipelineOptions ? { cleanupOptions: options.pipelineOptions } : {}),
              }
            : {}),
        };
        // Buffer before the token fetch (a real network round trip) so
        // gemini-streaming-send has somewhere to put the first frames.
        streaming.beginConnecting();
        streaming.connectionKey = geminiConnectionKey(options);
        streaming.cleanupOptions = isManaged ? options.pipelineOptions : undefined;
        streaming.authFence = fence;
        const resolveAcquiredLivePartials = (value) =>
          value && typeof value === "object"
            ? typeof value.supportsLivePartials === "boolean"
              ? value.supportsLivePartials
              : typeof value.routedBackend === "string"
                ? value.routedBackend === "vertex-gemini-live"
                : true
            : undefined;
        const acquired = await raceGeminiAbort(
          fetchRealtimeToken(event, tokenOptions, { signal: controller.signal }),
          controller.signal
        );
        assertConnectActive();
        ownProductStream(streaming);
        streaming.supportsLivePartials = resolveAcquiredLivePartials(acquired);
        const connectCreds =
          acquired && typeof acquired === "object"
            ? {
                token: acquired.token,
                websocketUrl: acquired.websocketUrl,
                resolvedModel: acquired.model,
                expectCleanup: Boolean(acquired.cleanup && options.pipelineOptions),
              }
            : { token: acquired };
        if (isManaged && options.pipelineOptions && !connectCreds.expectCleanup) {
          streaming.cleanupOptions = undefined;
        }
        await raceGeminiAbort(
          streaming.connect({
            ...options,
            ...connectCreds,
            model: geminiConnectionModel(options),
            refreshToken: async ({ rotated = false } = {}) => {
              const nextTokenOptions =
                !rotated || !isManaged
                  ? tokenOptions
                  : (({ cleanupOptions: _omit, ...rest }) => rest)(tokenOptions);
              const refreshed = await fetchRealtimeToken(event, nextTokenOptions, {
                signal: controller.signal,
              });
              streaming.supportsLivePartials = resolveAcquiredLivePartials(refreshed);
              return refreshed;
            },
          }),
          controller.signal
        );
        if (stopGeneration !== geminiStopGeneration || controller.signal.aborted) {
          await streaming.disconnect({ commit: false }).catch(() => {});
          throw cancelledDictation();
        }
      })().finally(() => {
        if (geminiConnectAbortController === controller) {
          geminiConnectAbortController = null;
        }
        geminiConnectInFlight = null;
      });
      return geminiConnectInFlight;
    };

    const clearGeminiIdleTimer = () => {
      if (this._geminiIdleTimer) {
        clearTimeout(this._geminiIdleTimer);
        this._geminiIdleTimer = null;
      }
    };

    const startGeminiIdleTimer = (timeoutMs = MAX_WARM_SOCKET_AGE_MS) => {
      clearGeminiIdleTimer();
      if (geminiRecordingActive) return;
      if (timeoutMs === null || timeoutMs <= 0) return;
      // Counted from the connect, so repeat warmups never extend a socket past
      // the age it can be reused at.
      const socketAgeMs = Date.now() - (this.geminiStreaming?.connectedAt ?? Date.now());
      this._geminiIdleTimer = setTimeout(
        () => {
          this._geminiIdleTimer = null;
          if (geminiRecordingActive || !this.geminiStreaming?.isConnected) return;
          debugLogger.debug("Closing idle Gemini Live warmup connection", {}, "streaming");
          this.geminiStreaming.disconnect({ commit: false }).catch(() => {});
        },
        Math.min(timeoutMs, MAX_WARM_SOCKET_AGE_MS - socketAgeMs)
      );
      this._geminiIdleTimer.unref?.();
    };

    handleRemoteProduct("gemini-streaming-warmup", async (event, options = {}) => {
      try {
        // Connecting again would start the recording's transcript over.
        if (geminiRecordingActive && this.geminiStreaming) {
          return { success: true, alreadyWarm: true };
        }
        const isManaged = options.mode !== "byok";
        const current = ownProductStream(this.geminiStreaming);
        if (isGeminiSocketWarm(current)) {
          ensureGeminiStreaming(event);
          startGeminiIdleTimer(options.idleTimeoutMs);
          debugLogger.debug("Gemini Live connection already warm", {}, "streaming");
          const matchesRoute = current.connectionKey === geminiConnectionKey(options);
          return {
            success: true,
            alreadyWarm: true,
            ...(isManaged && matchesRoute && typeof current.supportsLivePartials === "boolean"
              ? { supportsLivePartials: current.supportsLivePartials }
              : {}),
          };
        }
        if (current?.isConnected) {
          await current.disconnect({ commit: false }).catch(() => {});
        }
        await connectGeminiStreaming(event, options);
        startGeminiIdleTimer(options.idleTimeoutMs);
        return {
          success: true,
          ...(isManaged && typeof this.geminiStreaming?.supportsLivePartials === "boolean"
            ? { supportsLivePartials: this.geminiStreaming.supportsLivePartials }
            : {}),
        };
      } catch (error) {
        debugLogger.error("Gemini streaming warmup error", { error: error.message });
        return toPolicyFailure(error);
      }
    });

    handleRemoteProduct("gemini-streaming-start", async (event, options = {}) => {
      if (geminiStreamingStartInProgress) {
        debugLogger.debug("Gemini streaming start already in progress, ignoring", {}, "streaming");
        return { success: false, error: "Operation in progress" };
      }

      const stopGeneration = geminiStopGeneration;
      const startController = new AbortController();
      geminiStartAbortController = startController;
      const assertStartActive = () => {
        if (stopGeneration !== geminiStopGeneration || startController.signal.aborted) {
          throw cancelledDictation();
        }
      };
      geminiStreamingStartInProgress = true;
      geminiRecordingActive = true;
      clearGeminiIdleTimer();
      geminiStartAudio = [];
      geminiStartAudioBytes = 0;
      try {
        const streaming = ensureGeminiStreaming(event);
        if (geminiConnectInFlight) {
          await raceGeminiAbort(geminiConnectInFlight, startController.signal);
        }
        assertStartActive();
        ownProductStream(streaming);
        const usedWarmConnection =
          isGeminiSocketWarm(streaming) &&
          !options.forceNew &&
          streaming.connectionKey === geminiConnectionKey(options);
        if (!usedWarmConnection) {
          if (streaming.isConnected) await streaming.disconnect({ commit: false });
          assertStartActive();
          await raceGeminiAbort(connectGeminiStreaming(event, options), startController.signal);
        }
        assertStartActive();
        for (const buffer of geminiStartAudio) streaming.sendAudio(buffer);
        geminiSendDropCount = 0;
        debugLogger.debug("Gemini streaming started", { usedWarmConnection }, "streaming");
        return {
          success: true,
          usedWarmConnection,
          supportsLivePartials: streaming.supportsLivePartials !== false,
        };
      } catch (error) {
        geminiRecordingActive = false;
        debugLogger.error("Gemini streaming start error", { error: error.message });
        if (error.code === "AUTH_EXPIRED") {
          return { success: false, error: "Session expired", code: "AUTH_EXPIRED" };
        }
        return streamingStartFailure(error);
      } finally {
        if (geminiStartAbortController === startController) {
          geminiStartAbortController = null;
        }
        geminiStreamingStartInProgress = false;
        geminiStartAudio = [];
        geminiStartAudioBytes = 0;
      }
    });

    ipcMain.on("gemini-streaming-send", (_event, audioBuffer) => {
      try {
        if (geminiStreamingStartInProgress) {
          const buffer = Buffer.from(audioBuffer);
          if (geminiStartAudioBytes + buffer.length <= GEMINI_START_AUDIO_MAX) {
            geminiStartAudio.push(buffer);
            geminiStartAudioBytes += buffer.length;
          } else {
            // Same accounting as a dropped live send, so a slow start is visible in logs.
            geminiSendDropCount++;
            if (geminiSendDropCount <= 3 || geminiSendDropCount % 50 === 0)
              debugLogger.warn(
                "Gemini start audio dropped past the 3 s buffer",
                { dropCount: geminiSendDropCount },
                "streaming"
              );
          }
          return;
        }
        if (!this.geminiStreaming) return;
        const sent = this.geminiStreaming.sendAudio(Buffer.from(audioBuffer));
        if (!sent) {
          // Held for the next socket, not dropped.
          if (this.geminiStreaming.isRotating) return;
          geminiSendDropCount++;
          if (geminiSendDropCount <= 3 || geminiSendDropCount % 50 === 0) {
            debugLogger.warn(
              "Gemini audio send dropped",
              {
                dropCount: geminiSendDropCount,
                isConnected: this.geminiStreaming.isConnected,
                wsReadyState: this.geminiStreaming.ws?.readyState,
              },
              "streaming"
            );
          }
        } else if (geminiSendDropCount > 0) {
          debugLogger.debug(
            "Gemini audio send resumed after drops",
            { previousDrops: geminiSendDropCount },
            "streaming"
          );
          geminiSendDropCount = 0;
        }
      } catch (error) {
        debugLogger.error("Gemini streaming send error", { error: error.message });
      }
    });

    const formatGeminiFinalizePayload = (streaming, result) => {
      const model = streaming?.currentModel || GEMINI_LIVE_MODEL;
      const audioBytesSent = streaming?.audioBytesSent || 0;
      const gwCleanup = result?.cleanup;
      const cleanupOptions = streaming?.cleanupOptions;
      if (gwCleanup?.receipt && streaming?.authFence) {
        const apiUrl = getApiUrl();
        if (apiUrl) {
          relayCleanupUsage({
            receipt: gwCleanup.receipt,
            fence: streaming.authFence,
            apiUrl,
            proxyFetch,
            withPolicyHeaders,
          }).catch((err) => {
            debugLogger.warn("Gemini gateway cleanup usage relay failed", { error: err.message });
          });
        }
      }
      const cleanupMeta =
        gwCleanup && typeof gwCleanup === "object"
          ? {
              status: gwCleanup.status,
              ...(gwCleanup.model ? { model: gwCleanup.model } : {}),
              ...(Number.isFinite(gwCleanup.processingMs)
                ? { processingMs: gwCleanup.processingMs }
                : {}),
              ...(Number.isFinite(gwCleanup.inputTokens)
                ? { inputTokens: gwCleanup.inputTokens }
                : {}),
              ...(Number.isFinite(gwCleanup.outputTokens)
                ? { outputTokens: gwCleanup.outputTokens }
                : {}),
            }
          : undefined;
      return {
        success: true,
        text: result?.text || "",
        model,
        audioBytesSent,
        ...(Number.isFinite(result?.asrFinalMs) ? { asrFinalMs: result.asrFinalMs } : {}),
        ...(cleanupMeta ? { cleanup: cleanupMeta } : {}),
        ...(gwCleanup?.status ? { cleanupStatus: gwCleanup.status } : {}),
        ...(typeof gwCleanup?.text === "string" ? { cleanupText: gwCleanup.text } : {}),
        ...(typeof gwCleanup?.error === "string" && gwCleanup?.status !== "fallback"
          ? { cleanupError: gwCleanup.error }
          : {}),
        ...(cleanupOptions ? { cleanupOptions } : {}),
      };
    };

    ipcMain.on("gemini-streaming-finalize", () => {
      this.geminiStreaming?.finalize();
    });

    ipcMain.handle("gemini-streaming-finalize", async () => {
      try {
        const streaming = this.geminiStreaming;
        if (!streaming)
          return { success: true, text: "", model: GEMINI_LIVE_MODEL, audioBytesSent: 0 };
        const result =
          typeof streaming.finalizeAndWait === "function"
            ? await streaming.finalizeAndWait()
            : { text: streaming.getFullTranscript?.() || "" };
        // Text from a socket that dropped is missing whatever it hadn't finalized.
        if (streaming.connectionLost) return { success: false, error: "Connection lost" };
        return formatGeminiFinalizePayload(streaming, result);
      } catch (error) {
        debugLogger.error("Gemini streaming finalize error", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("gemini-streaming-stop", async () => {
      const wasStarting = geminiStreamingStartInProgress;
      geminiStopGeneration += 1;
      geminiStartAbortController?.abort(cancelledDictation());
      geminiConnectAbortController?.abort(cancelledDictation());
      geminiRecordingActive = false;
      clearGeminiIdleTimer();
      try {
        const streaming = this.geminiStreaming;
        const model = streaming?.currentModel || GEMINI_LIVE_MODEL;
        const audioBytesSent = streaming?.audioBytesSent || 0;
        let result = { text: "" };
        if (streaming) {
          result = await streaming.disconnect(wasStarting ? { commit: false } : undefined);
        }

        return {
          success: true,
          text: result?.text || "",
          model,
          audioBytesSent,
          ...(Number.isFinite(result?.asrFinalMs) ? { asrFinalMs: result.asrFinalMs } : {}),
        };
      } catch (error) {
        debugLogger.error("Gemini streaming stop error", { error: error.message });
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("gemini-streaming-status", async () => {
      if (!this.geminiStreaming) {
        return { isConnected: false, isConnecting: false };
      }
      return this.geminiStreaming.getStatus();
    });

    handleRemoteProduct("corti-streaming-warmup", async (_event, options = {}) => {
      try {
        if (!this.cortiStreaming) {
          this.cortiStreaming = new CortiStreaming();
        }
        const streaming = ownProductStream(this.cortiStreaming);
        dropStaleReadyWarmConnection(streaming);
        if (streaming.hasWarmConnection()) {
          streaming.resetWarmIdleTimer?.(options.idleTimeoutMs);
          return { success: true, alreadyWarm: true };
        }
        if (streaming.isConnected) {
          return { success: true, alreadyWarm: true };
        }
        const generation = credentialGeneration;
        const { token, environment, tenant } = await this._mintStoredCortiToken(options);
        ownProductStream(streaming);
        await streaming.warmup({
          token,
          environment,
          tenant,
          language: options.language,
          keyterms: options.keyterms,
          idleTimeoutMs: options.idleTimeoutMs,
          credentialGeneration: generation,
        });
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message, code: error.code };
      }
    });

    handleRemoteProduct("corti-streaming-start", async (event, options = {}) => {
      let streaming;
      try {
        if (!this.cortiStreaming) {
          this.cortiStreaming = new CortiStreaming();
        }
        streaming = ownProductStream(this.cortiStreaming);
        if (streaming.isConnected) {
          await streaming.disconnect({ commit: false });
          ownProductStream(streaming);
        }

        // Buffer before the token mint (a network round trip unless cached) so
        // corti-streaming-send has somewhere to put the first frames.
        streaming.beginConnecting();
        const { token, environment, tenant } = await this._mintStoredCortiToken(options);
        ownProductStream(streaming);
        const win = BrowserWindow.fromWebContents(event.sender);

        streaming.onPartialTranscript = (text) => {
          if (win && !win.isDestroyed()) win.webContents.send("corti-partial-transcript", text);
        };
        streaming.onFinalTranscript = (text) => {
          if (win && !win.isDestroyed()) win.webContents.send("corti-final-transcript", text);
        };
        streaming.onError = (error) => {
          if (win && !win.isDestroyed()) win.webContents.send("corti-error", error.message);
        };
        streaming.onSessionEnd = (data) => {
          if (win && !win.isDestroyed()) win.webContents.send("corti-session-end", data);
        };

        dropStaleWarmConnection(this.cortiStreaming);
        await streaming.connect({
          token,
          environment,
          tenant,
          language: options.language,
          keyterms: options.keyterms,
        });
        return { success: true };
      } catch (error) {
        debugLogger.error("Corti streaming start error", { error: error.message }, "streaming");
        // Nothing is in flight after a failed start, so its held audio goes too.
        streaming?.cleanup();
        return { success: false, error: error.message, code: error.code };
      }
    });

    ipcMain.on("corti-streaming-send", (_event, audioBuffer) => {
      this.cortiStreaming?.sendAudio(Buffer.from(audioBuffer));
    });

    ipcMain.on("corti-streaming-finalize", () => {
      this.cortiStreaming?.finalize();
    });

    ipcMain.handle("corti-streaming-stop", async () => {
      try {
        const model = this.cortiStreaming?.currentModel || "corti-transcribe";
        const audioBytesSent = this.cortiStreaming?.audioBytesSent || 0;
        let result = { text: "" };
        if (this.cortiStreaming) {
          result = await this.cortiStreaming.disconnect();
        }
        return { success: true, text: result?.text || "", model, audioBytesSent };
      } catch (error) {
        debugLogger.error("Corti streaming stop error", { error: error.message }, "streaming");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("corti-streaming-status", async () => {
      if (!this.cortiStreaming) {
        return { isConnected: false, sessionId: null };
      }
      return this.cortiStreaming.getStatus();
    });

    // Agent mode handlers
    ipcMain.handle("update-voice-agent-hotkey", async (_event, hotkey) =>
      runHotkeyExclusive(this.windowManager.hotkeyManager, async () => {
        const hotkeyManager = this.windowManager.hotkeyManager;
        const voiceAgentCallback = this.windowManager._voiceAgentHotkeyCallback;
        if (!voiceAgentCallback) {
          return { success: false };
        }

        if (!hotkey) {
          const removed = await hotkeyManager.unregisterSlot("voiceAgent");
          if (removed === false) return { success: false };
          this.environmentManager.saveVoiceAgentKey?.("");
          this.windowManager.reconcileNativeKeyListeners();
          this._notifyHotkeyChanged("");
          return { success: true, message: "Voice assistant shortcut cleared" };
        }

        const result = await hotkeyManager.registerSlot("voiceAgent", hotkey, voiceAgentCallback, {
          atomic: true,
        });
        this.windowManager.reconcileNativeKeyListeners();
        if (result.success) {
          this.environmentManager.saveVoiceAgentKey?.(hotkey);
          this._notifyHotkeyChanged(hotkey);
          return { success: true, message: `Voice assistant shortcut updated to: ${hotkey}` };
        }

        return { success: false, message: result.error };
      })
    );

    ipcMain.handle("get-voice-agent-key", async () => {
      return this.environmentManager.getVoiceAgentKey?.() || "";
    });

    ipcMain.handle("update-translation-hotkey", async (_event, hotkey) =>
      runHotkeyExclusive(this.windowManager.hotkeyManager, async () => {
        const hotkeyManager = this.windowManager.hotkeyManager;
        const translationCallback = this.windowManager._translationHotkeyCallback;
        if (!translationCallback) {
          return { success: false };
        }

        if (!hotkey) {
          const removed = await hotkeyManager.unregisterSlot("translation");
          if (removed === false) return { success: false };
          this.environmentManager.saveTranslationKey?.("");
          this.windowManager.reconcileNativeKeyListeners();
          this._notifyHotkeyChanged("");
          return { success: true, message: "Translation shortcut cleared" };
        }

        const result = await hotkeyManager.registerSlot(
          "translation",
          hotkey,
          translationCallback,
          {
            atomic: true,
          }
        );
        this.windowManager.reconcileNativeKeyListeners();
        if (result.success) {
          this.environmentManager.saveTranslationKey?.(hotkey);
          this._notifyHotkeyChanged(hotkey);
          return { success: true, message: `Translation shortcut updated to: ${hotkey}` };
        }

        return { success: false, message: result.error };
      })
    );

    ipcMain.handle("get-translation-key", async () => {
      return this.environmentManager.getTranslationKey?.() || "";
    });

    ipcMain.handle("update-annotate-hotkey", async (event, hotkey) => {
      if (
        !isFromWindow(event, this.windowManager.controlPanelWindow) &&
        !isFromWindow(event, this.windowManager.mainWindow)
      ) {
        return { success: false };
      }
      return runHotkeyExclusive(this.windowManager.hotkeyManager, async () => {
        const hotkeyManager = this.windowManager.hotkeyManager;
        const annotateCallback = this.windowManager._annotateHotkeyCallback;
        if (!annotateCallback) {
          return { success: false };
        }

        if (!hotkey) {
          const removed = await hotkeyManager.unregisterSlot("annotate");
          if (removed === false) return { success: false };
          this.environmentManager.saveAnnotateKey?.("");
          this.windowManager.annotateWindow?.destroy();
          this.windowManager.setAnnotateContentProtection?.(false);
          this.windowManager.reconcileNativeKeyListeners();
          this._notifyHotkeyChanged("");
          return { success: true, message: "Annotate hotkey cleared" };
        }

        if (!screenContextCapture.getAccessResult().supported) {
          return { success: false, message: i18nMain.t("annotate.errors.unsupportedPlatform") };
        }

        const heldPolicy = this.effectivePolicyManager?.getCurrent?.();
        if (
          !heldPolicy ||
          heldPolicy.status === "error" ||
          heldPolicy.status === "loading" ||
          isScreenContextBlocked(heldPolicy)
        ) {
          return {
            success: false,
            message: i18nMain.t("settingsPage.general.annotateHotkey.policyBlocked"),
          };
        }

        const result = await hotkeyManager.registerSlot("annotate", hotkey, annotateCallback, {
          atomic: true,
        });
        this.windowManager.reconcileNativeKeyListeners();
        if (result.success) {
          this.environmentManager.saveAnnotateKey?.(hotkey);
          this.windowManager.setAnnotateContentProtection?.(true);
          this.windowManager.annotateWindow?.prewarm();
          this._notifyHotkeyChanged(hotkey);
          return { success: true, message: `Annotate hotkey updated to: ${hotkey}` };
        }

        return { success: false, message: result.error };
      });
    });

    ipcMain.handle("get-annotate-key", async () => {
      return this.environmentManager.getAnnotateKey?.() || "";
    });

    ipcMain.handle("update-transform-hotkey", async (_event, transformId, hotkey, label, options) =>
      runHotkeyExclusive(this.windowManager.hotkeyManager, async () => {
        if (!isValidTransformId(transformId)) {
          return {
            success: false,
            message: i18nMain.t("hooks.hotkeyRegistration.errors.couldNotRegister"),
          };
        }
        if (
          hotkey !== "" &&
          hotkey !== null &&
          hotkey !== undefined &&
          typeof hotkey !== "string"
        ) {
          return {
            success: false,
            message: i18nMain.t("hooks.hotkeyRegistration.errors.couldNotRegister"),
          };
        }
        const normalizedHotkey = typeof hotkey === "string" ? hotkey.trim() : "";
        const hotkeyManager = this.windowManager.hotkeyManager;
        const slotName = toTransformSlot(transformId);
        const slotLabel = typeof label === "string" && label.trim() ? label.trim() : undefined;

        if (options?.labelOnly === true) {
          if (normalizedHotkey && hotkeyManager.slotHasHotkey(slotName, normalizedHotkey)) {
            hotkeyManager.setSlotLabel(slotName, slotLabel);
          }
          return { success: true };
        }

        const callback = this.windowManager._getTransformHotkeyCallback?.(transformId);
        if (!callback) {
          return { success: false };
        }

        if (!normalizedHotkey) {
          const removed = await hotkeyManager.unregisterSlot(slotName, {
            forceBackendCleanup: true,
          });
          if (removed === false) return { success: false };
          this.environmentManager.saveTransformHotkey?.(transformId, "");
          this.windowManager._deleteTransformHotkeyCallback?.(transformId);
          this.windowManager.reconcileNativeKeyListeners();
          this._notifyHotkeyChanged("");
          return { success: true };
        }

        // A rename, or a window syncing names at load, must not rebind a working
        // key: that resets a held dictation hotkey.
        if (hotkeyManager.slotHasHotkey(slotName, normalizedHotkey)) {
          hotkeyManager.setSlotLabel(slotName, slotLabel);
          return { success: true };
        }

        const result = await hotkeyManager.registerSlot(slotName, normalizedHotkey, callback, {
          atomic: true,
          label: slotLabel,
        });
        this.windowManager.reconcileNativeKeyListeners();
        if (result.success) {
          this.environmentManager.saveTransformHotkey?.(transformId, normalizedHotkey);
          this._notifyHotkeyChanged(normalizedHotkey);
          return { success: true };
        }

        return { success: false, message: result.error };
      })
    );

    ipcMain.handle("get-transform-hotkeys", async () => {
      return this.environmentManager.getTransformHotkeys?.() || {};
    });

    // Provider-neutral availability over the shared calendar cache.
    ipcMain.handle("calendar-get-availability", async (_event, request) => {
      try {
        return {
          success: true,
          availability: getCalendarAvailability({
            request,
            databaseManager: this.databaseManager,
            calendarProviders: [
              { provider: "google", manager: this.googleCalendarManager },
              { provider: "microsoft", manager: this.microsoftCalendarManager },
              { provider: "apple", manager: this.appleCalendarManager },
            ],
          }),
        };
      } catch (error) {
        debugLogger.warn(
          "Calendar availability request failed",
          { error: error instanceof Error ? error.message : String(error) },
          "calendar"
        );
        return {
          success: false,
          error: error instanceof Error ? error.message : "Failed to check calendar availability",
        };
      }
    });

    const authorizeCalendar = async (event, requestId, authorize) => {
      requestId = requestId || crypto.randomUUID();
      const requests = this._calendarAuthorizationRequests;
      const controller = requests.begin(event.sender.id, requestId);
      const abort = () => controller.abort();
      const policySignal = this._productRequestContext.getStore()?.signal;
      policySignal?.addEventListener("abort", abort, { once: true });
      if (policySignal?.aborted) abort();
      event.sender.once("destroyed", abort);
      try {
        // A cancel after the account was saved doesn't undo it, so report what happened.
        return await authorize(controller.signal);
      } catch (error) {
        if (controller.signal.aborted)
          return { success: false, error: "oauth_cancelled", reason: "cancelled" };
        debugLogger.error("Calendar authorization failed", { error: error.message }, "calendar");
        return { success: false, error: error.message };
      } finally {
        event.sender.removeListener("destroyed", abort);
        policySignal?.removeEventListener("abort", abort);
        requests.complete(event.sender.id, requestId, controller);
      }
    };
    ipcMain.handle("calendar-cancel-connect", (event, requestId) =>
      this._calendarAuthorizationRequests.cancel(event.sender.id, requestId)
    );

    // Google Calendar
    handleRemoteProduct("gcal-start-oauth", (event, requestId) =>
      authorizeCalendar(event, requestId, (signal) =>
        this.googleCalendarManager.startOAuth({ signal })
      )
    );

    ipcMain.handle("gcal-disconnect", async (_event, email) => {
      try {
        this.googleCalendarManager.disconnect(email);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Google Calendar disconnect failed",
          { error: error.message },
          "calendar"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("gcal-get-connection-status", async () => {
      try {
        return this.googleCalendarManager.getConnectionStatus();
      } catch (error) {
        return { connected: false, accounts: [], email: null, failed: true };
      }
    });

    ipcMain.handle("gcal-get-calendars", async () => {
      try {
        return { success: true, calendars: this.googleCalendarManager.getCalendars() };
      } catch (error) {
        return { success: false, calendars: [] };
      }
    });

    handleRemoteProduct("gcal-set-calendar-selection", async (_event, calendarId, isSelected) => {
      try {
        await this.googleCalendarManager.setCalendarSelection(calendarId, isSelected);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("gcal-set-primary-only", async (_event, value) => {
      try {
        await this.googleCalendarManager.setPrimaryOnly(value);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    handleRemoteProduct("gcal-sync-events", async () => {
      try {
        await this.googleCalendarManager.syncEvents();
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("gcal-get-upcoming-events", async (_event, windowMinutes, options) => {
      try {
        return {
          success: true,
          events: await this.googleCalendarManager.getUpcomingEvents(windowMinutes, {
            includeAllDay: options?.includeAllDay === true,
          }),
        };
      } catch (error) {
        return { success: false, events: [] };
      }
    });

    ipcMain.handle("gcal-get-event", async (_event, eventId) => {
      try {
        const event = this.databaseManager.getCalendarEventById(eventId);
        return { success: true, event };
      } catch (error) {
        return { success: false, event: null };
      }
    });

    ipcMain.handle("calendar-get-linkable-events", async () => {
      try {
        // A day past the synced history: an all-day row's plain-date end reads
        // as UTC midnight, up to 14 hours off the user's local end.
        const endsAfter = new Date(
          Date.now() - CALENDAR_LOOKBACK_MS - 24 * 60 * 60 * 1000
        ).toISOString();
        return {
          success: true,
          events: this.databaseManager.getLinkableCalendarEvents({ endsAfter }),
        };
      } catch (error) {
        debugLogger.debug("Linkable calendar events failed", { error: error.message }, "calendar");
        return { success: false, events: [] };
      }
    });

    // Microsoft Calendar
    handleRemoteProduct("mcal-start-oauth", (event, requestId, options) =>
      authorizeCalendar(event, requestId, (signal) =>
        this.microsoftCalendarManager.startOAuth({
          signal,
          loginHint: typeof options?.loginHint === "string" ? options.loginHint : undefined,
        })
      )
    );

    ipcMain.handle("mcal-disconnect", async (_event, email) => {
      try {
        this.microsoftCalendarManager.disconnect(email);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Microsoft Calendar disconnect failed",
          { error: error.message },
          "calendar"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("mcal-get-connection-status", async () => {
      try {
        return this.microsoftCalendarManager.getConnectionStatus();
      } catch (error) {
        debugLogger.error(
          "Microsoft Calendar connection status failed",
          { error: error.message },
          "calendar"
        );
        return { connected: false, accounts: [], failed: true };
      }
    });

    handleRemoteProduct("mcal-set-primary-only", async (_event, value) => {
      try {
        await this.microsoftCalendarManager.setPrimaryOnly(value);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    // Apple Calendar (macOS EventKit)
    ipcMain.handle("acal-connect", (event, requestId) =>
      authorizeCalendar(event, requestId, (signal) => this.appleCalendarManager.connect({ signal }))
    );

    ipcMain.handle("acal-disconnect", async () => {
      try {
        return this.appleCalendarManager.disconnect();
      } catch (error) {
        debugLogger.error("Apple Calendar disconnect failed", { error: error.message }, "acal");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("acal-get-connection-status", async () => {
      try {
        return this.appleCalendarManager.getConnectionStatus();
      } catch (error) {
        debugLogger.error(
          "Apple Calendar connection status failed",
          { error: error.message },
          "acal"
        );
        return { connected: false, sourceNames: [] };
      }
    });

    ipcMain.handle("search-contacts", async (_event, query) => {
      try {
        const contacts = this.databaseManager.searchContacts(query);
        return { success: true, contacts };
      } catch (error) {
        return { success: false, contacts: [] };
      }
    });

    // Limited to connected calendars and contact sources, like find_contact, with the addresses
    // the invite dialog can't use left out before the limit so they don't crowd out the rest.
    ipcMain.handle("search-invite-contacts", async (_event, query, exclude) => {
      try {
        const excluded = new Set(
          (Array.isArray(exclude) ? exclude : []).map((email) => String(email).toLowerCase())
        );
        const { contacts } = searchContacts(
          this.databaseManager.getContactLookupSources(),
          String(query ?? ""),
          { limit: excluded.size + INVITE_SUGGESTION_LIMIT }
        );
        return {
          success: true,
          contacts: contacts
            .filter((contact) => !excluded.has(contact.email.toLowerCase()))
            .slice(0, INVITE_SUGGESTION_LIMIT)
            .map(({ email, name }) => ({ email, name })),
        };
      } catch {
        return { success: false, contacts: [] };
      }
    });

    ipcMain.handle("upsert-contact", async (_event, contact) => {
      try {
        this.databaseManager.addManualContact(contact);
        return { success: true };
      } catch (error) {
        return { success: false };
      }
    });

    ipcMain.handle("get-md5-hash", (_event, text) => {
      return crypto.createHash("md5").update(text.toLowerCase().trim()).digest("hex");
    });

    const NOTIFICATION_PREF_KEYS = new Set([
      "notificationsEnabled",
      "notifyMeetingDetection",
      "notifyCalendarReminders",
    ]);

    this._syncMeetingDetectorPolicy = () => {
      this.meetingDetectionEngine?.setPreferences(
        deriveDetectorPreferences({
          ...this.windowManager.notificationPrefs,
          meetingProcessDetection: this.meetingProcessDetection,
          meetingRecordingEnabled: !this._audioFeaturePolicy.failure("meeting"),
        })
      );
      // The tray's meeting item follows the same policy.
      this.getTrayManager?.()?.updateTrayMenu?.();
    };

    ipcMain.handle("sync-notification-preferences", async (_event, prefs) => {
      try {
        if (!prefs || typeof prefs !== "object") {
          return { success: false, error: "Invalid preferences" };
        }
        for (const [key, value] of Object.entries(prefs)) {
          if (NOTIFICATION_PREF_KEYS.has(key)) {
            this.windowManager.notificationPrefs[key] = !!value;
          }
        }
        if (typeof prefs.meetingProcessDetection === "boolean") {
          this.meetingProcessDetection = prefs.meetingProcessDetection;
        }
        if (Array.isArray(prefs.meetingDetectionIgnoredApps)) {
          this.meetingDetectionEngine?.setIgnoredApps(
            prefs.meetingDetectionIgnoredApps
              .map((app) => app?.id)
              .filter((id) => typeof id === "string")
          );
        }
        this._syncMeetingDetectorPolicy();
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("meeting-set-speaker-diarization-enabled", async (_event, payload) => {
      try {
        this.speakerDiarizationEnabled = payload?.enabled !== false;
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("whisper-vad-get-config", async () => {
      try {
        return { success: true, config: this._getWhisperVadSettings() };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("whisper-vad-set-config", async (_event, payload) => {
      try {
        const config = this._setWhisperVadSettings(payload || {});
        return { success: true, config };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("meeting-set-session-speaker-config", async (_event, payload) => {
      try {
        this._setSessionSpeakerConfig(payload);
        return { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("get-meeting-notification-destination", (event) =>
      this.getMeetingNotificationDestination(
        this.windowManager.captureMeetingNotificationOwner(event.sender)
      )
    );
    ipcMain.handle("select-meeting-notification-folder", (event, ref) =>
      this.selectMeetingNotificationFolder(
        this.windowManager.captureMeetingNotificationOwner(event.sender),
        ref
      )
    );
    ipcMain.handle("create-meeting-notification-folder", (event, request) =>
      this.createMeetingNotificationFolder(
        this.windowManager.captureMeetingNotificationOwner(event.sender),
        request
      )
    );

    ipcMain.handle("set-meeting-notification-surface", (event, state) => {
      const owner = this.windowManager.captureMeetingNotificationOwner(event.sender);
      return this.windowManager.setMeetingNotificationSurface(owner, state);
    });

    ipcMain.handle("meeting-notification-respond", (event, detectionId, action, options) => {
      const owner = this.windowManager.captureMeetingNotificationOwner(event.sender);
      if (!owner || owner.prompt.detectionId !== detectionId)
        return { success: false, code: "STALE_NOTIFICATION" };
      const respond = () =>
        this.meetingDetectionEngine.handleNotificationResponse(detectionId, action, options, owner);
      // None of these record, so the recording policy has no say in them.
      if (action === "dismiss" || action === "open" || action === "ignore") return respond();
      // Join opens the meeting even when the org refuses to let it be recorded;
      // only the recording is subject to the policy.
      if (action === "join") this.meetingDetectionEngine.openNotificationJoinUrl(owner);
      return this._audioFeaturePolicy.run(event, "meeting", respond, {
        onRefused: (failure) => auditMeetingRefusal(failure, "prompt"),
      });
    });
    ipcMain.handle("confirm-meeting-note-navigation", (event, navigationId, status) =>
      this.windowManager.confirmMeetingNoteNavigation(event.sender, navigationId, status)
    );
    ipcMain.handle("meeting-note-opened-without-recording", (event, id) => {
      if (
        event.sender !== this.windowManager.controlPanelWindow?.webContents ||
        typeof id !== "string"
      )
        return;
      this.meetingDetectionEngine?.markMeetingNoteOnly(id);
    });
    ipcMain.handle("meeting-note-closed", (event, id) => {
      if (
        event.sender !== this.windowManager.controlPanelWindow?.webContents ||
        typeof id !== "string"
      )
        return;
      this.meetingDetectionEngine?.closeMeetingNote(id);
    });

    ipcMain.handle("join-calendar-meeting", async (_event, eventId, notesOnly) => {
      try {
        // Sent from the open panel, which may have just opened the meeting
        // link: leave the meeting in front rather than pulling the panel back.
        const refusal = await this.meetingDetectionEngine.joinCalendarMeeting(
          eventId,
          "calendar-join",
          {
            activate: false,
            startSource: "calendar-join",
            ...(notesOnly === true && { notesOnly: true }),
          }
        );
        return refusal ?? { success: true };
      } catch (error) {
        return { success: false, error: error.message };
      }
    });

    // The pill's menu is the only renderer that starts a meeting by hand.
    handleAudioFeature(
      "start-manual-meeting",
      "meeting",
      () => this.windowManager.startManualMeeting({ startSource: "pill" }),
      (failure) => auditMeetingRefusal(failure, "pill")
    );

    ipcMain.handle("get-meeting-notification-data", async (event) => {
      if (this.windowManager?.notificationWindow?.webContents !== event.sender) return null;
      return this.windowManager?._pendingNotificationData ?? null;
    });

    ipcMain.handle("get-pending-meeting-note-navigation", async (event) => {
      return this.windowManager?.consumePendingMeetingNoteNavigation(event.sender) ?? null;
    });

    ipcMain.handle("get-pending-note-navigation", async () => {
      return this.windowManager?.consumePendingNoteNavigation() ?? null;
    });

    ipcMain.handle("meeting-notification-ready", async (event) => {
      this.windowManager?.showNotificationWindow(event.sender);
    });

    // Note files (markdown mirror) handlers
    let awaitingNoteFilesStartup = true;
    let pendingNoteFilesPath;
    const finishNoteFilesSetup = () => {
      this._noteFilesSync?.deleteMergedNotes(this.databaseManager.mergedNotes);
      this._flushAccountRepairMirrors();
    };
    ipcMain.handle("note-files-set-enabled", async (event, enabled, customPath, options) => {
      const startup = options?.startup === true;
      const fromDictation = startup && isFromWindow(event, this.windowManager?.mainWindow);
      if (
        startup &&
        !fromDictation &&
        !isFromWindow(event, this.windowManager?.controlPanelWindow)
      ) {
        return { success: true };
      }
      try {
        if (startup && (!fromDictation || !awaitingNoteFilesStartup)) {
          if (await this._noteFilesSync?.retryInitialization()) finishNoteFilesSetup();
          return { success: true };
        }
        // Later window requests can retry the current destination using main's settings.
        awaitingNoteFilesStartup = false;
        if (!enabled) {
          if (!startup) this.noteFiles.disable();
          return { success: true };
        }
        const requestedPath = startup ? (pendingNoteFilesPath ?? customPath) : customPath;
        const basePath = requestedPath || path.join(app.getPath("userData"), "notes");
        await this.noteFiles.enable(basePath, {
          skipRebuild: startup ? pendingNoteFilesPath === undefined : Boolean(options?.skipRebuild),
        });
        finishNoteFilesSetup();
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to set note-files enabled",
          { error: error.message },
          "note-files"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("note-files-set-path", async (_event, newPath) => {
      try {
        // A folder selection can arrive while the dictation renderer is still starting.
        if (awaitingNoteFilesStartup) {
          pendingNoteFilesPath = newPath;
          return { success: true };
        }
        if (!this.noteFiles.enabled) return { success: false, error: "Note files not enabled" };
        await this.noteFiles.setPath(newPath);
        finishNoteFilesSetup();
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to set note-files path", { error: error.message }, "note-files");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("note-files-rebuild", async () => {
      try {
        if (!this.noteFiles.enabled) return { success: false, error: "Note files not enabled" };
        await this.noteFiles.rebuild();
        finishNoteFilesSetup();
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to rebuild note files", { error: error.message }, "note-files");
        return { success: false, error: error.message };
      }
    });

    // Workspace names live on the server; the mirror's directories need them offline too.
    ipcMain.handle("note-files-set-workspace-names", async (_event, workspaces) => {
      try {
        const rows = (Array.isArray(workspaces) ? workspaces : []).filter(
          (workspace) =>
            typeof workspace?.id === "string" &&
            workspace.id &&
            typeof workspace.name === "string" &&
            workspace.name.trim()
        );
        if (this.databaseManager.setWorkspaceNames(rows) > 0) this.noteFiles.containersChanged();
        return { success: true };
      } catch (error) {
        debugLogger.error("Failed to save workspace names", { error: error.message }, "note-files");
        return { success: false };
      }
    });

    ipcMain.handle("note-files-get-default-path", async () => {
      return path.join(app.getPath("userData"), "notes");
    });

    ipcMain.handle("show-note-file", async (_event, noteId) => {
      try {
        const filePath = this.noteFiles.notePath(noteId);
        if (!filePath) return { success: false };
        shell.showItemInFolder(filePath);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to show note file",
          { noteId, error: error.message },
          "note-files"
        );
        return { success: false };
      }
    });

    ipcMain.handle("show-folder-in-explorer", async (_event, folderId) => {
      try {
        const dirPath = this.noteFiles.folderPath(folderId);
        if (!dirPath) return { success: false };
        await shell.openPath(dirPath);
        return { success: true };
      } catch (error) {
        debugLogger.error(
          "Failed to show folder",
          { folderId, error: error.message },
          "note-files"
        );
        return { success: false };
      }
    });

    ipcMain.handle("note-files-pick-folder", async () => {
      try {
        const { dialog } = require("electron");
        const result = await dialog.showOpenDialog({ properties: ["openDirectory"] });
        if (result.canceled || !result.filePaths.length) {
          return { canceled: true };
        }
        return { canceled: false, path: result.filePaths[0] };
      } catch (error) {
        debugLogger.error("Failed to pick folder", { error: error.message }, "note-files");
        return { canceled: true };
      }
    });

    const clearGranolaImportPending = () => {
      const existing = this._granolaImportPending;
      if (!existing) return;
      this._granolaImportPending = null;
      existing.dispose?.();
    };

    ipcMain.handle("granola-import-pick-and-preview", async (event) => {
      // A canceled or superseded picker must not leave an earlier preview runnable.
      const request = (this._granolaImportRequest = (this._granolaImportRequest || 0) + 1);
      clearGranolaImportPending();
      const isStale = () =>
        request !== this._granolaImportRequest || Boolean(event.sender?.isDestroyed?.());
      try {
        const { dialog } = require("electron");
        // Parent the dialog so it opens as a sheet on the settings window —
        // a parentless panel can land invisible on another display/Space.
        const parentWindow = BrowserWindow.fromWebContents(event.sender);
        // Granola chunks large exports into numbered files (…-000.csv, -001, …),
        // so let the user grab the whole set in one pick.
        const dialogOptions = {
          properties: ["openFile", "multiSelections"],
          filters: [{ name: "CSV", extensions: ["csv"] }],
        };
        const result = parentWindow
          ? await dialog.showOpenDialog(parentWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions);
        if (isStale()) return { canceled: true };
        if (result.canceled || !result.filePaths.length) {
          return { canceled: true };
        }
        const filePaths = [...result.filePaths].sort();
        const MAX_IMPORT_BYTES = 200 * 1024 * 1024;
        const { createGranolaNoteKeyAllocator, parseGranolaCsv } =
          await import("./granolaImport.js");
        if (isStale()) return { canceled: true };
        const allocateNoteKey = createGranolaNoteKeyAllocator();
        const notes = [];
        const seenIds = new Set();
        let rowIssueCount = 0;
        for (const filePath of filePaths) {
          if (fs.statSync(filePath).size > MAX_IMPORT_BYTES) {
            return { canceled: false, success: false, error: "FILE_TOO_LARGE" };
          }
          const parsed = parseGranolaCsv(fs.readFileSync(filePath, "utf8"), {
            allocateNoteKey,
          });
          if (!parsed.ok) {
            return { canceled: false, success: false, error: parsed.error.code };
          }
          // File-level warnings (e.g. ignored columns) are expected on every
          // real export; only row-scoped problems belong in the issue count.
          rowIssueCount += parsed.warnings.filter((warning) => warning.row != null).length;
          for (const note of parsed.notes) {
            if (!seenIds.has(note.clientNoteId)) {
              seenIds.add(note.clientNoteId);
              notes.push(note);
            }
          }
        }
        const existing = new Set(this.databaseManager.getImportedClientNoteIds(notes));
        const freshNotes = notes.filter((n) => !existing.has(n.clientNoteId));
        // The run handler only ever imports what this preview parsed — the
        // renderer never sends a file path across the bridge.
        if (isStale()) return { canceled: true };
        const sender = event.sender;
        const onDestroyed = () => {
          if (this._granolaImportPending?.sender === sender) {
            this._granolaImportPending = null;
          }
        };
        sender?.once?.("destroyed", onDestroyed);
        this._granolaImportPending = {
          notes,
          sender,
          dispose: () => sender?.removeListener?.("destroyed", onDestroyed),
        };
        return {
          canceled: false,
          success: true,
          fileName: filePaths.map((p) => path.basename(p)).join(", "),
          total: notes.length,
          newCount: freshNotes.length,
          duplicateCount: notes.length - freshNotes.length,
          sampleTitles: freshNotes.slice(0, 5).map((n) => n.title),
          rowIssueCount,
        };
      } catch (error) {
        if (isStale()) return { canceled: true };
        debugLogger.error(
          "Granola import preview failed",
          { error: error.message },
          "granola-import"
        );
        return { canceled: false, success: false, error: "READ_FAILED" };
      }
    });

    ipcMain.handle("granola-import-run", async (event) => {
      const pending = this._granolaImportPending;
      if (!pending || pending.sender !== event.sender) {
        return { success: false, error: "NO_PENDING_IMPORT" };
      }
      clearGranolaImportPending();
      try {
        const result = this.databaseManager.importNotes(pending.notes);
        if (result.imported > 0) {
          // One-shot side effects: a single index wake-up (the SQLite triggers
          // already journaled every imported note) and a single mirror rebuild —
          // never per-note work (sync storm / O(notes × files) mirror scans).
          setImmediate(() => {
            try {
              this.notifyVectorChanges();
              if (this.noteFiles.enabled) {
                this.noteFiles.rebuild().catch((error) => {
                  debugLogger.error(
                    "Note file rebuild failed after Granola import",
                    { error: error.message },
                    "granola-import"
                  );
                });
              }
            } catch (sideEffectError) {
              debugLogger.error(
                "Granola import side effects failed",
                { error: sideEffectError.message },
                "granola-import"
              );
            }
          });
        }
        return {
          success: true,
          imported: result.imported,
          skipped: result.skipped,
          errors: result.errors,
        };
      } catch (error) {
        debugLogger.error("Granola import failed", { error: error.message }, "granola-import");
        return { success: false, error: "IMPORT_FAILED" };
      }
    });

    ipcMain.handle("dragon-import-pick-file", async (event) => {
      try {
        const { dialog } = require("electron");
        // Parent the dialog so it opens as a sheet on the panel window —
        // a parentless panel can land invisible on another display/Space.
        const parentWindow = BrowserWindow.fromWebContents(event.sender);
        const dialogOptions = {
          properties: ["openFile"],
          filters: [{ name: "Dragon word list", extensions: ["txt", "xml"] }],
        };
        const result = parentWindow
          ? await dialog.showOpenDialog(parentWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions);
        if (result.canceled || !result.filePaths.length) {
          return { canceled: true };
        }
        const [filePath] = result.filePaths;
        // A twenty-year Dragon vocabulary is well under 1 MB; anything near
        // this bound is not a word list.
        const MAX_IMPORT_BYTES = 10 * 1024 * 1024;
        if (fs.statSync(filePath).size > MAX_IMPORT_BYTES) {
          return { canceled: false, success: false, error: "FILE_TOO_LARGE" };
        }
        // The renderer parses the bytes and applies the words, so a large or
        // malformed file never holds up hotkeys and dictation here.
        return {
          canceled: false,
          success: true,
          fileName: path.basename(filePath),
          // Copied to an allocation of its own: a small file is read into
          // Node's shared Buffer pool, and IPC would send the whole pool slab.
          bytes: new Uint8Array(fs.readFileSync(filePath)),
        };
      } catch (error) {
        debugLogger.error("Dragon import failed", { error: error.message }, "dragon-import");
        return { canceled: false, success: false, error: "READ_FAILED" };
      }
    });

    const clearUnifiedImportPending = () => {
      const existing = this._unifiedImportPending;
      if (!existing) return;
      this._unifiedImportPending = null;
      existing.dispose?.();
    };

    ipcMain.handle("importer-detect-installed", async () => {
      try {
        const { detectInstalledApps } = await import("./importers/detectInstalledApps.js");
        return { success: true, detected: await detectInstalledApps() };
      } catch (error) {
        debugLogger.error(
          "Competitor detection failed",
          { error: error.message },
          "competitor-import"
        );
        return { success: false, detected: [] };
      }
    });

    ipcMain.handle("importer-cancel", async (event) => {
      // Bump request counter so any slow in-flight preview (e.g. Apple Notes JXA)
      // discards its result instead of re-installing a pending bundle after cancel.
      this._unifiedImportRequest = (this._unifiedImportRequest || 0) + 1;
      if (this._unifiedImportPending?.sender === event.sender) {
        clearUnifiedImportPending();
      }
      return { success: true };
    });

    ipcMain.handle("importer-preview", async (event, options = {}) => {
      const sourceId = typeof options?.sourceId === "string" ? options.sourceId : "";
      const mode = options?.mode === "auto" ? "auto" : "pick";
      const request = (this._unifiedImportRequest = (this._unifiedImportRequest || 0) + 1);
      clearUnifiedImportPending();
      const isStale = () =>
        request !== this._unifiedImportRequest || Boolean(event.sender?.isDestroyed?.());

      try {
        const [
          { getImportSourceMeta, isBundleEmpty },
          { detectInstalledApps },
          { runAutoImporter, runImporterForPaths },
        ] = await Promise.all([
          import("./importers/types.js"),
          import("./importers/detectInstalledApps.js"),
          import("./importers/registry.js"),
        ]);
        if (isStale()) return { canceled: true };

        const meta = getImportSourceMeta(sourceId);
        if (!meta) {
          return { canceled: false, success: false, error: "UNSUPPORTED_SOURCE" };
        }

        let selectedPaths = [];
        let directAutoLabel = null;
        if (mode === "auto") {
          if (meta.directAutoImport) {
            directAutoLabel = meta.defaultFolderName || sourceId;
          } else {
            const detected = await detectInstalledApps();
            if (isStale()) return { canceled: true };
            const hit = detected.find((item) => item.sourceId === sourceId);
            if (!hit) {
              return { canceled: false, success: false, needsPicker: true, error: "NOT_DETECTED" };
            }
            selectedPaths = [hit.detectedPath];
          }
        } else {
          const { dialog } = require("electron");
          const parentWindow = BrowserWindow.fromWebContents(event.sender);
          const properties = [];
          if (meta.pickerMode === "directory" || options?.pickDirectory) {
            properties.push("openDirectory");
          } else if (meta.pickerMode === "fileOrDir") {
            properties.push("openFile", "multiSelections");
            // macOS supports selecting either files or folders in one dialog; Windows/Linux do not.
            if (process.platform === "darwin") {
              properties.push("openDirectory");
            }
          } else if (meta.pickerMode === "multiFile") {
            properties.push("openFile", "multiSelections");
          } else {
            properties.push("openFile");
          }

          const filterLabel = meta.defaultFolderName || sourceId;
          const dialogOptions = {
            properties,
            ...(meta.extensions.length > 0 && !properties.includes("openDirectory")
              ? { filters: [{ name: filterLabel, extensions: meta.extensions }] }
              : {}),
          };
          const result = parentWindow
            ? await dialog.showOpenDialog(parentWindow, dialogOptions)
            : await dialog.showOpenDialog(dialogOptions);
          if (isStale()) return { canceled: true };
          if (result.canceled || !result.filePaths.length) {
            return { canceled: true };
          }
          selectedPaths = [...result.filePaths].sort();
        }

        let bundle;
        try {
          bundle =
            mode === "auto"
              ? await runAutoImporter(sourceId, selectedPaths[0] ?? null)
              : await runImporterForPaths(sourceId, selectedPaths);
        } catch (parseError) {
          if (isStale()) return { canceled: true };
          if (mode === "auto" && (parseError?.code === "EACCES" || parseError?.code === "EPERM")) {
            return { canceled: false, success: false, error: "ACCESS_DENIED" };
          }
          const knownCodes = new Set([
            "EMPTY_FILE",
            "FILE_TOO_LARGE",
            "TOO_MANY_FILES",
            "INVALID_JSON",
            "INVALID_YAML",
            "HEADERS_UNRECOGNIZED",
            "NO_DATA_ROWS",
            "UNSUPPORTED_XML",
            "UNRECOGNIZED_FORMAT",
            "UNSUPPORTED_SOURCE",
          ]);
          const code = knownCodes.has(parseError?.code) ? parseError.code : "READ_FAILED";
          debugLogger.error(
            "Competitor import preview failed",
            { sourceId, error: parseError?.message },
            "competitor-import"
          );
          return { canceled: false, success: false, error: code };
        }

        if (isStale()) return { canceled: true };
        const localHistoryDisabled = this._retentionSettings?.dataRetentionEnabled === false;
        const effectiveTranscriptions = localHistoryDisabled ? [] : bundle.transcriptions;

        const effectiveBundle = { ...bundle, transcriptions: effectiveTranscriptions };
        if (isBundleEmpty(effectiveBundle)) {
          if (localHistoryDisabled && bundle.transcriptions.length > 0) {
            return { canceled: false, success: false, error: "LOCAL_HISTORY_DISABLED" };
          }
          return { canceled: false, success: false, error: "EMPTY_FILE" };
        }

        const existingNoteIds =
          bundle.notes.length > 0
            ? new Set(this.databaseManager.getImportedClientNoteIds(bundle.notes))
            : new Set();
        const freshNotes = bundle.notes.filter((n) => !existingNoteIds.has(n.clientNoteId));

        const existingTxIds =
          effectiveTranscriptions.length > 0
            ? new Set(
                this.databaseManager.getImportedClientTranscriptionIds(effectiveTranscriptions)
              )
            : new Set();
        const freshTranscriptions = effectiveTranscriptions.filter(
          (tx) => !existingTxIds.has(tx.clientTranscriptionId)
        );

        const sender = event.sender;
        const onDestroyed = () => {
          if (this._unifiedImportPending?.sender === sender) {
            this._unifiedImportPending = null;
          }
        };
        sender?.once?.("destroyed", onDestroyed);
        this._unifiedImportPending = {
          sourceId,
          bundle,
          accountId: this.databaseManager.activeAccountId ?? null,
          sender,
          dispose: () => sender?.removeListener?.("destroyed", onDestroyed),
        };

        const formattedSourceLabel =
          directAutoLabel ||
          (selectedPaths.length > 3
            ? `${selectedPaths
                .slice(0, 2)
                .map((p) => path.basename(p))
                .join(", ")} (+${selectedPaths.length - 2})`
            : selectedPaths.map((p) => path.basename(p)).join(", "));

        return {
          canceled: false,
          success: true,
          sourceId,
          sourceLabel: formattedSourceLabel,
          counts: {
            dictionary: {
              total: bundle.dictionary.length,
              samples: bundle.dictionary.slice(0, 5),
            },
            snippets: {
              total: bundle.snippets.length,
              samples: bundle.snippets.slice(0, 5).map((s) => s.trigger),
            },
            transcriptions: {
              total: effectiveTranscriptions.length,
              newCount: freshTranscriptions.length,
              duplicateCount: effectiveTranscriptions.length - freshTranscriptions.length,
              samples: freshTranscriptions.slice(0, 3).map((tx) => tx.text.slice(0, 80)),
            },
            notes: {
              total: bundle.notes.length,
              newCount: freshNotes.length,
              duplicateCount: bundle.notes.length - freshNotes.length,
              samples: freshNotes.slice(0, 5).map((n) => n.title),
            },
            appRules: {
              total: bundle.appRules.length,
              samples: bundle.appRules.slice(0, 5).map((r) => r.name),
            },
            customTransforms: {
              total: bundle.customTransforms.length,
              samples: bundle.customTransforms.slice(0, 5).map((tr) => tr.name),
            },
          },
          // Send lightweight keys (omit full 4KB snippet replacement bodies) for live preview dedup.
          rendererItems: {
            dictionary: bundle.dictionary,
            snippets: bundle.snippets.map((s) => ({ trigger: s.trigger, replacement: "" })),
            appRules: bundle.appRules,
            customTransforms: bundle.customTransforms,
          },
          warningCount: bundle.warnings.length,
        };
      } catch (error) {
        if (isStale()) return { canceled: true };
        debugLogger.error(
          "Competitor import preview failed",
          { sourceId, error: error.message },
          "competitor-import"
        );
        return { canceled: false, success: false, error: "READ_FAILED" };
      }
    });

    ipcMain.handle("importer-commit", async (event, selection = {}) => {
      const pending = this._unifiedImportPending;
      if (!pending || pending.sender !== event.sender) {
        return { success: false, error: "NO_PENDING_IMPORT" };
      }
      clearUnifiedImportPending();

      const currentAccountId = this.databaseManager.activeAccountId ?? null;
      if (pending.accountId !== currentAccountId) {
        return { success: false, error: "ACCOUNT_CHANGED" };
      }

      const { bundle, sourceId } = pending;
      const include = (key) => selection?.[key] !== false;
      const localHistoryDisabled = this._retentionSettings?.dataRetentionEnabled === false;

      try {
        let notesResult = { imported: 0, skipped: 0, errors: [] };
        if (include("notes") && bundle.notes.length > 0) {
          notesResult = this.databaseManager.importNotes(bundle.notes, {
            folderName: bundle.folderName || "Imported",
          });
          if (notesResult.errors?.length > 0) {
            debugLogger.warn(
              "Some notes failed during competitor import",
              { sourceId, errorCount: notesResult.errors.length },
              "competitor-import"
            );
          }
          if (notesResult.imported > 0) {
            setImmediate(() => {
              try {
                this.notifyVectorChanges();
                if (this.noteFiles?.enabled) {
                  this.noteFiles.rebuild().catch((rebuildError) => {
                    debugLogger.error(
                      "Note file rebuild failed after competitor import",
                      { sourceId, error: rebuildError.message },
                      "competitor-import"
                    );
                  });
                }
              } catch (sideEffectError) {
                debugLogger.error(
                  "Competitor import side effects failed",
                  { sourceId, error: sideEffectError.message },
                  "competitor-import"
                );
              }
            });
          }
        }

        let txResult = { imported: 0, skipped: 0, errors: [] };
        if (
          !localHistoryDisabled &&
          include("transcriptions") &&
          bundle.transcriptions.length > 0
        ) {
          txResult = this.databaseManager.importTranscriptions(bundle.transcriptions);
          if (txResult.errors?.length > 0) {
            debugLogger.warn(
              "Some transcriptions failed during competitor import",
              { sourceId, errorCount: txResult.errors.length },
              "competitor-import"
            );
          }
          if (txResult.imported > 0) {
            setImmediate(() => {
              try {
                broadcastToWindows("transcriptions-changed", {
                  imported: txResult.imported,
                  sourceId,
                });
              } catch {
                // Best-effort refresh broadcast.
              }
            });
          }
        }

        return {
          success: true,
          sourceId,
          notes: { imported: notesResult.imported, skipped: notesResult.skipped },
          transcriptions: { imported: txResult.imported, skipped: txResult.skipped },
          rendererPayload: {
            dictionary: include("dictionary") ? bundle.dictionary : [],
            snippets: include("snippets") ? bundle.snippets : [],
            appRules: include("appRules") ? bundle.appRules : [],
            customTransforms: include("customTransforms") ? bundle.customTransforms : [],
          },
        };
      } catch (error) {
        debugLogger.error(
          "Competitor import commit failed",
          { sourceId, error: error.message },
          "competitor-import"
        );
        return { success: false, error: "IMPORT_FAILED" };
      }
    });

    ipcMain.handle("get-speaker-mappings", async (_event, noteId) => {
      return this.databaseManager.getSpeakerMappings(noteId);
    });

    ipcMain.handle(
      "set-speaker-mapping",
      async (_event, noteId, speakerId, displayName, email, profileId) => {
        try {
          const embeddings = this.databaseManager.getNoteSpeakerEmbeddings(noteId);
          const noteSpeakerEmbedding = embeddings.find((e) => e.speaker_id === speakerId);
          // Live speaker ids restart with every meeting, so only the note being
          // recorded may borrow the live voice or name the live speaker.
          const isRecordingNote = noteId === this._activeMeetingNoteId;
          const liveSpeakerEmbedding = isRecordingNote
            ? liveSpeakerIdentifier.getSpeakerEmbedding(speakerId) ||
              this._getGatewayLiveSpeakerEmbedding?.(speakerId) ||
              null
            : null;
          const speakerEmbeddingBuffer =
            noteSpeakerEmbedding?.embedding ||
            (liveSpeakerEmbedding
              ? Buffer.from(
                  liveSpeakerEmbedding.buffer,
                  liveSpeakerEmbedding.byteOffset,
                  liveSpeakerEmbedding.byteLength
                )
              : null);
          const hasValidEmbedding = Boolean(
            normalizeEmbedding(bufferToFloat32(speakerEmbeddingBuffer))
          );

          let resolvedProfileId = profileId ?? null;
          if (hasValidEmbedding) {
            const profile = this.databaseManager.upsertSpeakerProfile(
              displayName,
              email || null,
              speakerEmbeddingBuffer,
              resolvedProfileId,
              { allowOutlierOverride: true }
            );
            resolvedProfileId = profile.id;
            this.broadcastUpdatedProfileNotes();
            this._retroactiveMapping(profile);
          } else {
            const profile = this.databaseManager.linkSpeakerProfile(
              displayName,
              email || null,
              resolvedProfileId
            );
            if (profile) {
              resolvedProfileId = profile.id;
              this.broadcastUpdatedProfileNotes();
            }
          }

          this.databaseManager.setSpeakerMapping(noteId, speakerId, resolvedProfileId, displayName);
          if (isRecordingNote) {
            liveSpeakerIdentifier.mapSpeaker(speakerId, resolvedProfileId, displayName, noteId);
            this._mapGatewayLiveSpeaker?.(speakerId, resolvedProfileId, displayName, noteId);
          }
          return { success: true, profileId: resolvedProfileId };
        } catch (error) {
          debugLogger.error("Failed to set speaker mapping", {
            noteId,
            speakerId,
            error: error?.message || String(error),
          });
          return { success: false, error: error?.message || "Failed to set speaker mapping" };
        }
      }
    );

    ipcMain.handle(
      "lock-live-meeting-segment",
      async (
        _event,
        noteId,
        segmentId,
        displayName,
        profileId = null,
        email = null,
        meta = null
      ) => {
        try {
          if (!displayName) {
            return { success: false, error: "Missing displayName" };
          }
          if (
            noteId != null &&
            noteId === this._activeMeetingNoteId &&
            this._lockActiveMeetingSegment
          ) {
            const locked = await this._lockActiveMeetingSegment({
              noteId,
              segmentId,
              displayName,
              profileId,
              email,
              meta,
            });
            return {
              success: true,
              speakerId: locked?.speakerId ?? null,
              profileId: locked?.profileId ?? profileId ?? null,
            };
          }
          return {
            success: true,
            speakerId: meta?.speakerId ?? null,
            profileId: profileId ?? null,
          };
        } catch (error) {
          debugLogger.error("Failed to lock live meeting segment", {
            noteId,
            segmentId,
            error: error?.message || String(error),
          });
          return { success: false, error: error?.message || "Failed to lock live meeting segment" };
        }
      }
    );

    ipcMain.handle("remove-speaker-mapping", async (_event, noteId, speakerId) => {
      this.databaseManager.removeSpeakerMapping(noteId, speakerId);
      return { success: true };
    });

    ipcMain.handle("get-speaker-profiles", async () => {
      return this.databaseManager.getSpeakerProfiles();
    });

    const serializeSpeakerProfile = (profile) => ({
      id: profile.id,
      display_name: profile.display_name,
      email: profile.email,
      sample_count: profile.sample_count,
      created_at: profile.created_at,
      updated_at: profile.updated_at,
    });

    ipcMain.handle("attach-speaker-email", async (_event, profileId, email) => {
      try {
        const profile = this.databaseManager.attachEmailToProfile(profileId, email);
        this.broadcastUpdatedProfileNotes();
        this._retroactiveMapping(profile);
        return { success: true, profile: serializeSpeakerProfile(profile) };
      } catch (error) {
        debugLogger.error(
          "Failed to attach email to speaker profile",
          { error: error.message },
          "speaker"
        );
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle(
      "merge-note-speakers",
      async (
        _event,
        noteId,
        sourceSpeakerId,
        targetSpeakerId,
        targetDisplayName,
        targetProfileId
      ) => {
        try {
          const result = this.databaseManager.mergeNoteSpeakers(
            noteId,
            sourceSpeakerId,
            targetSpeakerId,
            targetDisplayName,
            targetProfileId
          );
          this.broadcastUpdatedProfileNotes();
          if (result.profile) {
            this._retroactiveMapping(result.profile);
          }
          return {
            success: result.success,
            profileId: result.profileId ?? null,
            error: result.error,
          };
        } catch (error) {
          debugLogger.error("Failed to merge note speakers", { error: error.message }, "speaker");
          return { success: false, error: error.message };
        }
      }
    );

    ipcMain.handle("delete-speaker-profile", async (_event, profileId) => {
      try {
        return this.databaseManager.deleteSpeakerProfile(profileId);
      } catch (error) {
        debugLogger.error("Failed to delete speaker profile", { error: error.message }, "speaker");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("rename-speaker-profile", async (_event, profileId, displayName, email) => {
      try {
        const profile = this.databaseManager.renameSpeakerProfile(profileId, displayName, email);
        this.broadcastUpdatedProfileNotes();
        if (email !== undefined) {
          this._retroactiveMapping(profile);
        }
        return { success: true, profile: serializeSpeakerProfile(profile) };
      } catch (error) {
        debugLogger.error("Failed to rename speaker profile", { error: error.message }, "speaker");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("merge-speaker-profiles", async (_event, targetProfileId, sourceProfileId) => {
      try {
        const profile = this.databaseManager.mergeSpeakerProfilesById(
          targetProfileId,
          sourceProfileId
        );
        this.broadcastUpdatedProfileNotes();
        this._retroactiveMapping(profile);
        return { success: true, profile: serializeSpeakerProfile(profile) };
      } catch (error) {
        debugLogger.error("Failed to merge speaker profiles", { error: error.message }, "speaker");
        return { success: false, error: error.message };
      }
    });

    ipcMain.handle("save-note-speaker-embeddings", async (_event, noteId, embeddingsObj) => {
      const buffers = {};
      for (const [speakerId, arr] of Object.entries(embeddingsObj)) {
        buffers[speakerId] = Buffer.from(new Float32Array(arr).buffer);
      }
      this.databaseManager.saveNoteSpeakerEmbeddings(noteId, buffers);
      const clusterDurations = this._diarizationClusterDurationsByNote?.get(noteId) ?? null;
      this._diarizationClusterDurationsByNote?.delete(noteId);
      this._tryAutoLabelOneOnOne(noteId, clusterDurations);
      return { success: true };
    });
  }

  broadcastUpdatedProfileNotes() {
    const updatedIds =
      typeof this.databaseManager?.takeLastUpdatedProfileNoteIds === "function"
        ? this.databaseManager.takeLastUpdatedProfileNoteIds()
        : (() => {
            const ids = this.databaseManager?._lastUpdatedProfileNoteIds || [];
            if (this.databaseManager) this.databaseManager._lastUpdatedProfileNoteIds = [];
            return ids;
          })();
    for (const noteId of updatedIds) {
      const updated = this.databaseManager.getNote?.(noteId);
      if (updated) {
        broadcastToWindows("note-updated", updated);
        if (!updated.deleted_at) this._asyncMirrorWrite?.(updated);
      }
    }
  }

  _retroactiveMapping(profile) {
    // A profile whose embedding predates the current model/feature version can't be
    // compared with note embeddings; it re-enrolls the next time the speaker is labeled.
    if (profile?.embedding_version !== EMBEDDING_VERSION) return;
    setImmediate(async () => {
      try {
        const speakerEmbeddings = require("./speakerEmbeddings");
        const { assignProfilesToVoices } = require("./diarizationPolicy");
        const similarity = (a, b) => speakerEmbeddings.cosineSimilarity(a, b);
        const profileVoices = this._speakerProfileVoices();
        const noteIds = this.databaseManager.getNotesWithUnmappedSpeakers();

        for (const noteId of noteIds) {
          const noteProfileVoices = this._speakerProfileVoices(noteId, profileVoices);
          const embeddings = this.databaseManager.getNoteSpeakerEmbeddings(noteId);
          const existing = this.databaseManager.getSpeakerMappings(noteId);
          const mappedSpeakers = new Set(existing.map((m) => m.speaker_id));
          const unmappedVoices = [];
          for (const emb of embeddings) {
            if (mappedSpeakers.has(emb.speaker_id)) continue;
            const speakerEmb = bufferToFloat32(emb.embedding);
            if (speakerEmb) unmappedVoices.push([emb.speaker_id, speakerEmb]);
          }
          const assignments = assignProfilesToVoices(
            unmappedVoices,
            noteProfileVoices,
            similarity,
            {
              claimedProfileIds: existing.map((m) => m.profile_id),
              claimedNames: existing.map((m) => m.display_name),
            }
          );
          for (const [speakerId, match] of assignments) {
            if (match?.confirmed && match.profile.id === profile.id) {
              this.databaseManager.setSpeakerMapping(
                noteId,
                speakerId,
                profile.id,
                profile.display_name
              );

              const note = this.databaseManager.getNote(noteId);
              if (note?.transcript) {
                try {
                  const segments = JSON.parse(note.transcript);
                  let changed = false;
                  for (const seg of segments) {
                    if (seg.speaker === speakerId && !seg.speakerName) {
                      if (canAutoRelabelSpeaker(seg)) {
                        applyConfirmedSpeaker(seg, {
                          speakerName: profile.display_name,
                          speakerIsPlaceholder: false,
                        });
                      } else {
                        seg.speakerName = profile.display_name;
                        seg.speakerIsPlaceholder = false;
                      }
                      changed = true;
                    }
                  }
                  if (changed) {
                    this.databaseManager.updateNote(noteId, {
                      transcript: JSON.stringify(segments),
                    });
                    const updated = this.databaseManager.getNote(noteId);
                    if (updated) {
                      broadcastToWindows("note-updated", updated);
                      if (!updated.deleted_at) this._asyncMirrorWrite?.(updated);
                    }
                  }
                } catch (_) {}
              }
            }
          }
        }
      } catch (err) {
        debugLogger.warn("Retroactive speaker mapping failed", { error: err.message });
      }
    });
  }

  // Stored profiles in the current embedding version, each with its voice.
  // When scoped to a note with calendar attendee emails, non-attendee profiles
  // require strictMatch thresholds so unrelated contacts don't false-match.
  _speakerProfileVoices(noteId = null, baseVoices = null) {
    const voices =
      baseVoices ||
      this.databaseManager
        .getSpeakerProfiles(true)
        .map((profile) => {
          const voice = bufferToFloat32(profile.embedding);
          return voice ? { profile, voice } : null;
        })
        .filter(Boolean);
    if (noteId == null) return voices;
    let attendeeEmails = null;
    try {
      const note = this.databaseManager.getNote?.(noteId);
      if (note?.participants) {
        const parsed =
          typeof note.participants === "string" ? JSON.parse(note.participants) : note.participants;
        if (Array.isArray(parsed)) {
          const emails = parsed.map((p) => (p?.email || "").toLowerCase().trim()).filter(Boolean);
          if (emails.length > 0) attendeeEmails = new Set(emails);
        }
      }
    } catch (_) {}
    if (!attendeeEmails) return voices;
    return voices.map((entry) => {
      const email = (entry.profile?.email || "").toLowerCase().trim();
      return email && attendeeEmails.has(email) ? entry : { ...entry, strictMatch: true };
    });
  }

  _countSpokenWords(text) {
    const trimmed = String(text || "").trim();
    if (!trimmed) return 0;
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      if (!this._spokenWordSegmenter) {
        this._spokenWordSegmenter = new Intl.Segmenter("und", { granularity: "word" });
      }
      let count = 0;
      for (const part of this._spokenWordSegmenter.segment(trimmed)) {
        if (part.isWordLike) count += 1;
      }
      return count;
    }
    return trimmed.split(/\s+/).filter(Boolean).length;
  }

  _tryAutoLabelOneOnOne(noteId, clusterDurations = null) {
    setImmediate(async () => {
      try {
        const note = this.databaseManager.getNote(noteId);
        const other = this._resolveOneOnOneOtherParticipant(note);
        if (!other) return;
        const { displayName, email } = other;

        const embeddings = this.databaseManager.getNoteSpeakerEmbeddings(noteId);
        if (!embeddings.length) return;

        const mappedNames = new Map(
          this.databaseManager.getSpeakerMappings(noteId).map((m) => [m.speaker_id, m.display_name])
        );

        const transcript = note.transcript ? JSON.parse(note.transcript) : [];
        // With someone else in the room, the invitee may be there rather than remote.
        if (transcript.some((s) => s.source === "mic" && s.speaker && s.speaker !== "you")) return;
        const systemSpeakers = new Set(
          transcript.filter((s) => s.source !== "mic" && s.speaker).map((s) => s.speaker)
        );
        // A resumed note keeps the speakers its earlier sessions gave this attendee. Any
        // other remote speaker beyond one is an uninvited participant: never enroll
        // several voices onto the single calendar invitee's voiceprint.
        const others = [...systemSpeakers].filter((id) => mappedNames.get(id) !== displayName);
        if (others.length !== 1 || mappedNames.has(others[0])) return;
        const [speakerId] = others;

        // If post-call voice matching already confirmed a different person on this
        // speaker, never enroll their voiceprint under the 1-on-1 calendar invitee.
        const confirmedOtherName = transcript.some(
          (seg) =>
            seg.speaker === speakerId &&
            seg.speakerName &&
            !seg.speakerIsPlaceholder &&
            seg.speakerName !== displayName
        );
        if (confirmedOtherName) return;

        const unmapped = embeddings.filter((e) => e.speaker_id === speakerId);
        if (unmapped.length !== 1) return;

        // An invitee enrolled already, whose voice no session on this note matched, may not
        // be who called: the speaker takes their name, but the voiceprint stays as it is.
        const attendeeEmail = (email || "").toLowerCase().trim();
        const hasPriorAttendeeMapping = [...mappedNames.values()].includes(displayName);
        const enrolled =
          attendeeEmail && !hasPriorAttendeeMapping
            ? this.databaseManager
                .getSpeakerProfiles?.(true)
                ?.find((p) => (p.email || "").toLowerCase().trim() === attendeeEmail)
            : null;
        if (!enrolled && !hasPriorAttendeeMapping) {
          const durationsSource =
            clusterDurations ?? this._diarizationClusterDurationsByNote?.get(noteId) ?? null;
          this._diarizationClusterDurationsByNote?.delete(noteId);
          const recordedClusterSeconds =
            durationsSource instanceof Map
              ? durationsSource.get(speakerId)
              : durationsSource && typeof durationsSource === "object"
                ? durationsSource[speakerId]
                : null;
          if (
            typeof recordedClusterSeconds === "number" &&
            Number.isFinite(recordedClusterSeconds)
          ) {
            if (recordedClusterSeconds < 10) return;
          } else {
            const clusterSegments = transcript.filter(
              (s) => s.source !== "mic" && s.speaker === speakerId
            );
            const timedSegments = clusterSegments.filter(
              (s) => s.endTimestamp != null && s.timestamp != null && s.endTimestamp > s.timestamp
            );
            if (timedSegments.length > 0 && timedSegments.length === clusterSegments.length) {
              let speechSeconds = 0;
              for (const seg of timedSegments) {
                const delta = seg.endTimestamp - seg.timestamp;
                speechSeconds += seg.timestamp > 1e9 ? delta / 1000 : delta;
              }
              if (speechSeconds < 10) return;
            } else {
              const totalWords = clusterSegments.reduce(
                (sum, seg) => sum + this._countSpokenWords(seg.text),
                0
              );
              if (totalWords < 20) return;
            }
          }
        }
        const profile =
          enrolled ??
          this.databaseManager.upsertSpeakerProfile(displayName, email, unmapped[0].embedding);
        if (!enrolled) this.broadcastUpdatedProfileNotes();
        this.databaseManager.setSpeakerMapping(noteId, speakerId, profile.id, displayName);
        let changed = false;
        for (const seg of transcript) {
          if (seg.speaker !== speakerId) continue;
          if (seg.speakerName && !seg.speakerIsPlaceholder) continue;
          if (canAutoRelabelSpeaker(seg)) {
            applyConfirmedSpeaker(seg, { speakerName: displayName, speakerIsPlaceholder: false });
          } else {
            seg.speakerName = displayName;
            seg.speakerIsPlaceholder = false;
          }
          changed = true;
        }

        if (changed) {
          this.databaseManager.updateNote(noteId, { transcript: JSON.stringify(transcript) });
          const updated = this.databaseManager.getNote(noteId);
          if (updated) {
            broadcastToWindows("note-updated", updated);
            if (!updated.deleted_at) this._asyncMirrorWrite?.(updated);
          }
        }

        if (!enrolled) this._retroactiveMapping(profile);

        debugLogger.info(
          "Auto-labeled 1-on-1 meeting speakers",
          { noteId, displayName, speakerId },
          "speaker"
        );
      } catch (err) {
        debugLogger.warn("Auto-label 1-on-1 failed", { noteId, error: err.message }, "speaker");
      }
    });
  }

  _applySpeakerName(segments, speakerId, displayName) {
    if (!displayName) {
      return;
    }

    for (const segment of segments) {
      if (segment.speaker !== speakerId) {
        continue;
      }

      applyConfirmedSpeaker(segment, {
        speakerName: displayName,
        speakerIsPlaceholder: false,
        suggestedName: null,
        suggestedProfileId: null,
      });
    }
  }

  // Returns, per named live speaker, the voice its name went to.
  _reconcileLiveSpeakerState(
    liveSpeakerState,
    speakerEmbeddingsMap,
    enrichedSegments,
    fallbackNoteId = null
  ) {
    const namedVoices = new Map();
    if (!liveSpeakerState || !speakerEmbeddingsMap) {
      return namedVoices;
    }

    const speakerEmbeddings = require("./speakerEmbeddings");
    const { VOICE_MATCH_SIMILARITY } = require("./diarizationPolicy");
    const reconciledSpeakers = new Set();
    const usedLiveSpeakers = new Set();
    const noteMappings = new Map();
    const mappingChanges = new Map();

    const liveEntries = Object.entries(liveSpeakerState)
      .map(([speakerId, data]) => ({
        speakerId,
        displayName: data?.displayName || null,
        profileId: data?.profileId ?? null,
        noteId: data?.noteId ?? null,
        embedding: Array.isArray(data?.embedding) ? new Float32Array(data.embedding) : null,
      }))
      .filter((entry) => entry.embedding);

    const getMappingsForNote = (noteId) => {
      if (!noteMappings.has(noteId)) {
        noteMappings.set(noteId, this.databaseManager.getSpeakerMappings(noteId));
      }
      return noteMappings.get(noteId);
    };

    // Closest pairs first: one live speaker can stand for several remote voices
    // (alike ones, or one never confirmed), and its name belongs to the voice it sounds most like, not
    // to the first one that clears the bar.
    const pairs = [];
    for (const [mappedId, embeddingArray] of Object.entries(speakerEmbeddingsMap)) {
      const embedding = new Float32Array(embeddingArray);
      for (const entry of liveEntries) {
        const similarity = speakerEmbeddings.cosineSimilarity(embedding, entry.embedding);
        if (similarity > VOICE_MATCH_SIMILARITY) {
          pairs.push({ mappedId, bestEntry: entry, similarity });
        }
      }
    }
    pairs.sort((a, b) => b.similarity - a.similarity);

    for (const { mappedId, bestEntry } of pairs) {
      if (reconciledSpeakers.has(mappedId) || usedLiveSpeakers.has(bestEntry.speakerId)) {
        continue;
      }

      usedLiveSpeakers.add(bestEntry.speakerId);
      reconciledSpeakers.add(mappedId);

      let displayName = bestEntry.displayName;
      let profileId = bestEntry.profileId;

      if (bestEntry.noteId) {
        const liveMapping = getMappingsForNote(bestEntry.noteId).find(
          (mapping) => mapping.speaker_id === bestEntry.speakerId
        );
        if (liveMapping) {
          displayName = liveMapping.display_name || displayName;
          profileId = liveMapping.profile_id ?? profileId;
        }
        if (liveMapping || displayName) {
          const changes = mappingChanges.get(bestEntry.noteId) ?? [];
          changes.push({
            previousId: bestEntry.speakerId,
            speakerId: mappedId,
            profileId,
            displayName,
          });
          mappingChanges.set(bestEntry.noteId, changes);
        }
      } else if (fallbackNoteId != null && profileId != null && displayName) {
        this.databaseManager?.setSpeakerMapping?.(fallbackNoteId, mappedId, profileId, displayName);
      }

      this._applySpeakerName(enrichedSegments, mappedId, displayName);
      if (displayName) {
        namedVoices.set(bestEntry.speakerId, { speaker: mappedId, name: displayName });
      }
    }
    for (const [noteId, changes] of mappingChanges) {
      this.databaseManager.remapSpeakers(noteId, changes);
    }
    return namedVoices;
  }

  _applyPostCallProfileMatches({
    noteId,
    speakerEmbeddingsMap,
    enrichedSegments,
    profileVoices,
    similarity,
  }) {
    if (!speakerEmbeddingsMap || !profileVoices?.length) return;
    const { assignProfilesToVoices } = require("./diarizationPolicy");

    const claimedProfileIds = new Set();
    const claimedNames = new Set();
    if (noteId != null) {
      for (const m of this.databaseManager?.getSpeakerMappings?.(noteId) || []) {
        if (m?.profile_id != null) claimedProfileIds.add(m.profile_id);
        if (m?.display_name) claimedNames.add(m.display_name);
      }
    }
    for (const seg of enrichedSegments) {
      if (seg?.speakerName && !seg.speakerIsPlaceholder) {
        claimedNames.add(seg.speakerName);
      }
    }

    const unmappedVoices = [];
    for (const [mappedId, embArr] of Object.entries(speakerEmbeddingsMap)) {
      const alreadyMapped = enrichedSegments.some(
        (segment) => segment.speaker === mappedId && segment.speakerName
      );
      if (!alreadyMapped && Array.isArray(embArr) && embArr.length > 0) {
        unmappedVoices.push([mappedId, new Float32Array(embArr)]);
      }
    }

    const assignments = assignProfilesToVoices(unmappedVoices, profileVoices, similarity, {
      claimedProfileIds,
      claimedNames,
    });
    for (const [mappedId, match] of assignments) {
      if (match.confirmed && noteId != null && match.profile?.id != null) {
        this.databaseManager?.setSpeakerMapping?.(
          noteId,
          mappedId,
          match.profile.id,
          match.profile.display_name
        );
      }
      for (const seg of enrichedSegments) {
        if (seg.speaker !== mappedId) continue;
        if (match.confirmed) {
          applyConfirmedSpeaker(seg, {
            speakerName: match.profile.display_name,
            speakerIsPlaceholder: false,
            suggestedName: null,
            suggestedProfileId: null,
          });
        } else {
          applySuggestedSpeaker(seg, {
            suggestedName: match.profile.display_name,
            suggestedProfileId: match.profile.id,
          });
        }
      }
    }
  }

  // The renderer's base covers the transcript it resumes; mappings and embeddings
  // can also hold ids no row carries any more (merged clusters, a cluster that
  // owned no segment), and a reused one would still name the new voice.
  // A note recorded again before its last session's diarization lands has neither
  // that result's ids in the seed nor its embeddings stored yet, so the session's
  // reserved ceiling counts too.
  _resolveMeetingSpeakerIndexBase(noteId, requestedBase) {
    let base = normalizeSpeakerIndexBase(requestedBase);
    if (noteId == null) return base;
    for (const reservation of this._diarizationSpeakerReservations.values()) {
      if (reservation.noteId === noteId) base = Math.max(base, reservation.ceiling);
    }
    try {
      const storedIds = [
        ...this.databaseManager.getSpeakerMappings(noteId).map((m) => m.speaker_id),
        ...this.databaseManager.getNoteSpeakerEmbeddings(noteId).map((e) => e.speaker_id),
      ];
      return resolveSpeakerIndexBase(base, storedIds);
    } catch (error) {
      debugLogger.warn(
        "Could not read stored speaker ids for the meeting note",
        { noteId, error: error.message },
        "speaker"
      );
      return base;
    }
  }

  // The most speakers post-call diarization may keep, from the count the user or
  // the note gives; clustering finds how many actually spoke.
  _resolveSpeakerCap({ sessionConfig, noteId, diarizedSource, liveSpeakerState = null }) {
    // Only a count the user set explicitly outranks the note: participants added
    // mid-meeting postdate the config snapshot taken at recording start.
    let expectedTotal = sessionConfig?.explicit ? sessionConfig.expectedCount : null;
    let fromAttendees = false;

    if (!expectedTotal && noteId != null) {
      try {
        const note = this.databaseManager.getNote(noteId);
        expectedTotal = this._noteExpectedSpeakerCountOrNull(note);
        fromAttendees = normalizeStoredSpeakerCount(note?.expected_speaker_count) == null;
      } catch (_) {
        expectedTotal = null;
      }
    }

    // Diarizing the mic track (in-person session) means the user is one of the
    // diarized voices, so the expected total applies without the -1 the
    // system-audio branches use.
    const micMode = diarizedSource === "mic";

    if (expectedTotal) {
      const total = Math.min(expectedTotal, MAX_SPEAKER_COUNT);
      if (micMode) return total;
      // Attendees only estimate who spoke. Ones added after automatic mode had
      // confirmed more voices would fold those voices into each other (#2641),
      // so the cap never drops below the speakers live identification confirmed.
      // It stays a cap: clustering still merges a voice live split in two.
      const liveConfirmed = fromAttendees ? Object.keys(liveSpeakerState || {}).length : 0;
      return Math.min(
        Math.max(1, total - peopleInRoom(sessionConfig), liveConfirmed),
        MAX_SPEAKER_COUNT - 1
      );
    }

    if (micMode) {
      return DEFAULT_EXPECTED_SPEAKER_COUNT;
    }

    // Only system audio reaches the diarizer (the mic track is "you"), so a cap
    // would count other speakers. With no count there's none: live
    // identification ran in automatic mode then, where a voice may stay a
    // candidate and similar voices can share an id, so its speaker ids can't
    // tell how many people spoke; clustering decides (#2641).
    return null;
  }

  _recordDiarizationClusterDurations(noteId, clusterSpeechSeconds) {
    if (noteId == null || !clusterSpeechSeconds) return;
    const entries =
      clusterSpeechSeconds instanceof Map
        ? Array.from(clusterSpeechSeconds.entries())
        : Object.entries(clusterSpeechSeconds);
    const positive = entries.filter(([, secs]) => Number(secs) > 0);
    if (positive.length === 0) return;

    if (!this._diarizationClusterDurationsByNote) {
      this._diarizationClusterDurationsByNote = new Map();
    }
    const existingDurations = this._diarizationClusterDurationsByNote.get(noteId) || new Map();
    for (const [spkId, secs] of positive) {
      existingDurations.set(spkId, (existingDurations.get(spkId) || 0) + Number(secs));
    }
    if (
      !this._diarizationClusterDurationsByNote.has(noteId) &&
      this._diarizationClusterDurationsByNote.size >= 32
    ) {
      const oldestNoteId = this._diarizationClusterDurationsByNote.keys().next().value;
      this._diarizationClusterDurationsByNote.delete(oldestNoteId);
    }
    this._diarizationClusterDurationsByNote.set(noteId, existingDurations);
  }

  _resolveSecondaryMicSpeakerCap({ sessionConfig, remoteSpeakerCount = 0 } = {}) {
    if (sessionConfig?.explicit && sessionConfig.expectedCount) {
      const total = Math.min(sessionConfig.expectedCount, MAX_SPEAKER_COUNT);
      return Math.min(MAX_SPEAKER_COUNT, Math.max(2, total - remoteSpeakerCount));
    }
    // Auto-cluster the in-room mic channel up to MAX_SPEAKER_COUNT so rooms with
    // 2, 3, or 5+ speakers are discovered automatically without a separate room count.
    return null;
  }

  async _diarizeSecondaryMicChannel({
    secondaryMic,
    enrichedSegments,
    speakerEmbeddingsMap,
    remoteTurns = [],
    startMs,
    isEpochMs,
    sessionConfig,
    noteId,
    sessionId,
    speakerIndexBase,
    profileVoices = [],
    similarity,
  }) {
    const setFinalReservation = (ceiling) => {
      if (noteId != null) {
        this._diarizationSpeakerReservations?.set(sessionId, { noteId, ceiling });
      }
    };

    if (!secondaryMic?.pcmPath) {
      return { enrichedSegments, speakerEmbeddingsMap };
    }

    const micSpeakerIndexBase = resolveSpeakerIndexBase(speakerIndexBase, [
      ...enrichedSegments.map((seg) => seg.speaker),
      ...Object.keys(speakerEmbeddingsMap || {}),
    ]);
    let tmpMicWav = null;
    try {
      if (
        !this.diarizationManager?.isAvailable() ||
        !enrichedSegments.some((seg) => seg.source === "mic")
      ) {
        setFinalReservation(micSpeakerIndexBase);
        return { enrichedSegments, speakerEmbeddingsMap };
      }

      tmpMicWav = await this.diarizationManager.convertRawPcmToWav(secondaryMic.pcmPath, 24000);
      const {
        cutRemoteEcho,
        mergeClustersByVoice,
        settleSpeakerClusters,
        describeSpeakers,
      } = require("./diarizationPolicy");
      const speakerEmb = require("./speakerEmbeddings");
      const sim = similarity || ((a, b) => speakerEmb.cosineSimilarity(a, b));

      const { segments, centroids: micCentroids } = await diarizeWithVoices(
        this.diarizationManager,
        tmpMicWav
      );
      if (!segments?.length) {
        setFinalReservation(micSpeakerIndexBase);
        return { enrichedSegments, speakerEmbeddingsMap };
      }

      const remoteSpeakers = new Set();
      for (const seg of enrichedSegments) {
        if (seg.source === "system" && seg.speaker && seg.speaker !== "you") {
          remoteSpeakers.add(seg.speaker);
        }
      }

      const micCap = this._resolveSecondaryMicSpeakerCap({
        sessionConfig,
        remoteSpeakerCount: remoteSpeakers.size,
      });

      const micStartMs = Number.isFinite(secondaryMic.startedAt) ? secondaryMic.startedAt : startMs;
      const micOffsetSec = isEpochMs && micStartMs > 1e9 ? (micStartMs - startMs) / 1000 : 0;
      const micClock = secondaryMic.captureClock;
      let micDiarizationSegments = segments.map((segment) => ({
        ...segment,
        start:
          micOffsetSec +
          (micClock ? micClock.elapsedMs(segment.start * 1000) / 1000 : segment.start),
        end:
          micOffsetSec +
          (micClock ? micClock.elapsedMs(segment.end * 1000, true) / 1000 : segment.end),
      }));
      micDiarizationSegments = cutRemoteEcho(micDiarizationSegments, micCentroids, {
        remoteTurns,
        remoteVoices: Object.values(speakerEmbeddingsMap || {}),
        similarity: sim,
      });

      // Drop unreferenced mic clusters (e.g. remote loudspeaker bleed whose mic text
      // was already stripped by splitMicEchoDuplicates) BEFORE voice merging, share,
      // collapse, and cap calculations so bleed never distorts or merges into room voices.
      const probeUnreferenced = (rawSegs) => {
        const rawSpeakers = new Set(rawSegs.map((d) => d.speaker));
        if (rawSpeakers.size <= 1) return rawSegs;
        const probeRenumber = buildSpeakerRenumber(rawSpeakers, 0);
        const reverseProbe = new Map(
          Array.from(probeRenumber.entries(), ([raw, mapped]) => [mapped, raw])
        );
        // Strip speaker locks on shallow copies so a manually locked mic row cannot
        // falsely claim cluster 0 or drop a real in-room speaker from the probe.
        const micRows = enrichedSegments
          .filter((seg) => seg.source === "mic")
          .map(
            ({
              speaker: _speaker,
              speakerLocked: _locked,
              speakerLockSource: _lockSource,
              speakerStatus: _status,
              ...rest
            }) => rest
          );
        const probed = this.diarizationManager.mergeWithTranscript(micRows, rawSegs, {
          diarizedSource: "mic",
          speakerIndexBase: 0,
          diarizationStartSec: micOffsetSec,
        });
        const referencedRaw = new Set(
          probed.map((seg) => reverseProbe.get(seg.speaker)).filter(Boolean)
        );
        if (referencedRaw.size === 0) return [];
        if (referencedRaw.size < rawSpeakers.size) {
          return rawSegs.filter((d) => referencedRaw.has(d.speaker));
        }
        return rawSegs;
      };

      micDiarizationSegments = probeUnreferenced(micDiarizationSegments);
      if (micDiarizationSegments.length === 0) {
        setFinalReservation(micSpeakerIndexBase);
        return { enrichedSegments, speakerEmbeddingsMap };
      }

      // Keep distinct in-room voices apart by using the high-certainty merge floor
      // up to the cap while still merging drifted clusters from the same speaker.
      micDiarizationSegments = mergeClustersByVoice(
        micDiarizationSegments,
        micCentroids,
        sim,
        micCap ?? MAX_SPEAKER_COUNT,
        { profileVoices }
      );

      micDiarizationSegments = settleSpeakerClusters(micDiarizationSegments, micCentroids, sim, {
        speakerCap: micCap,
        maxSpeakers: MAX_SPEAKER_COUNT,
        profileVoices,
        dropVoiceless: true,
      });

      // Re-verify referenced clusters after capping so numbering stays contiguous.
      micDiarizationSegments = probeUnreferenced(micDiarizationSegments);
      if (micDiarizationSegments.length === 0) {
        setFinalReservation(micSpeakerIndexBase);
        return { enrichedSegments, speakerEmbeddingsMap };
      }

      const nextSegments = this.diarizationManager.mergeWithTranscript(
        enrichedSegments,
        micDiarizationSegments,
        {
          diarizedSource: "mic",
          speakerIndexBase: micSpeakerIndexBase,
          diarizationStartSec: micOffsetSec,
          preserveUnmatchedMicAsYou: true,
        }
      );

      const micSpeakerSet = new Set(micDiarizationSegments.map((d) => d.speaker));
      const micSpeakerRenumber = buildSpeakerRenumber(micSpeakerSet, micSpeakerIndexBase);
      const micSingleClusterSoftened = micSpeakerSet.size === 1;

      setFinalReservation(
        micSpeakerIndexBase + (micSingleClusterSoftened ? 0 : micSpeakerRenumber.size)
      );

      if (micSingleClusterSoftened) {
        return { enrichedSegments: nextSegments, speakerEmbeddingsMap };
      }
      const { voices, speechSeconds } = describeSpeakers(
        micDiarizationSegments,
        micCentroids,
        micSpeakerRenumber
      );
      const nextEmbeddings =
        Object.keys(voices).length > 0
          ? { ...speakerEmbeddingsMap, ...voices }
          : speakerEmbeddingsMap;
      if (nextEmbeddings) this._recordDiarizationClusterDurations(noteId, speechSeconds);
      return { enrichedSegments: nextSegments, speakerEmbeddingsMap: nextEmbeddings };
    } catch (err) {
      setFinalReservation(micSpeakerIndexBase);
      debugLogger.warn("Secondary mic diarization failed", { error: err.message });
      return { enrichedSegments, speakerEmbeddingsMap };
    } finally {
      void removeTemporaryAudio(secondaryMic.pcmPath);
      if (tmpMicWav) void removeTemporaryAudio(tmpMicWav);
    }
  }

  _startOrSkipDiarization(
    sessionId,
    rawPcmPath,
    audioStartedAt,
    transcriptSegments,
    win,
    liveSpeakerState = null,
    sessionConfig = null,
    noteId = null,
    diarizedSource = "system",
    speakerIndexBase = 0,
    retractedSegments = [],
    captureClock = null,
    gatewayOnlineDiarization = null,
    secondaryMicDiarization = null
  ) {
    const rawStartMs =
      (Number.isFinite(audioStartedAt) && audioStartedAt) ||
      transcriptSegments.find((segment) => segment.source === diarizedSource)?.timestamp ||
      transcriptSegments[0]?.timestamp ||
      0;
    const earliestSegmentMs = !rawPcmPath
      ? transcriptSegments.reduce(
          (min, seg) =>
            Number.isFinite(seg?.timestamp) && seg.timestamp < min ? seg.timestamp : min,
          Infinity
        )
      : Infinity;
    const startMs =
      rawStartMs > 1e9 && earliestSegmentMs > 1e9
        ? Math.min(rawStartMs, earliestSegmentMs)
        : rawStartMs;
    const isEpochMs = startMs > 1e9;
    const toSeconds = (value) => (isEpochMs ? (value - startMs) / 1000 : value);
    const normalized = transcriptSegments.map((seg, index) => ({
      ...seg,
      id: seg.id || `segment-${index}`,
      timestamp: seg.timestamp != null ? toSeconds(seg.timestamp) : undefined,
      ...(seg.endTimestamp != null ? { endTimestamp: toSeconds(seg.endTimestamp) } : {}),
      ...(Array.isArray(seg.sentenceTimings) && seg.sentenceTimings.length > 0
        ? {
            sentenceTimings: seg.sentenceTimings.map((anchor) => {
              if (
                anchor &&
                (anchor.startOffsetMs != null ||
                  anchor.endOffsetMs != null ||
                  anchor.startTime != null ||
                  anchor.endTime != null)
              ) {
                const mapSpanValue = (timeVal, offsetMsVal) => {
                  if (timeVal != null && Number.isFinite(timeVal)) {
                    return timeVal > 1e9 ? toSeconds(timeVal) : timeVal;
                  }
                  if (offsetMsVal != null && Number.isFinite(offsetMsVal)) {
                    const rowClock =
                      seg.source === "mic"
                        ? (secondaryMicDiarization?.captureClock ?? captureClock)
                        : captureClock;
                    if (rowClock && typeof rowClock.elapsedMs === "function" && isEpochMs) {
                      const origin = rowClock.firstSampleAt ?? startMs;
                      return toSeconds(origin + rowClock.elapsedMs(offsetMsVal));
                    }
                    return offsetMsVal / 1000;
                  }
                  return undefined;
                };
                const startTime = mapSpanValue(anchor.startTime, anchor.startOffsetMs);
                const endTime = mapSpanValue(anchor.endTime, anchor.endOffsetMs);
                return {
                  ...(anchor.text != null ? { text: anchor.text } : {}),
                  ...(startTime !== undefined ? { startTime } : {}),
                  ...(endTime !== undefined ? { endTime } : {}),
                  ...(anchor.startOffsetMs != null ? { startOffsetMs: anchor.startOffsetMs } : {}),
                  ...(anchor.endOffsetMs != null ? { endOffsetMs: anchor.endOffsetMs } : {}),
                };
              }
              return {
                charEnd: anchor.charEnd,
                at: anchor.at != null ? anchor.at : toSeconds(anchor.atMs),
              };
            }),
          }
        : {}),
    }));

    // Split before any send so diarized, skipped and failed runs drop the same
    // echo rows.
    const { kept, removed: echoDuplicates } = this.diarizationManager?.splitMicEchoDuplicates(
      normalized
    ) ?? { kept: normalized, removed: [] };
    const echoDuplicateSet = new Set(echoDuplicates);
    const isEchoDuplicate = (index) => echoDuplicateSet.has(normalized[index]);
    // Rows main dropped that the renderer may still hold in the transcript it
    // persisted at stop. Raw (epoch-ms) timestamps, matching that copy (#2781).
    const removedSegments = [
      ...retractedSegments,
      ...transcriptSegments.filter((_, index) => isEchoDuplicate(index)),
    ].map(({ text, source, timestamp }) => ({ text, source, timestamp }));
    const send = (payload) => {
      if (win && !win.isDestroyed()) {
        win.webContents.send("meeting-diarization-complete", {
          sessionId,
          noteId,
          ...payload,
          segments: payload.segments.map(
            ({
              timestampIsSpeechStart: _timestampIsSpeechStart,
              endTimestamp: _endTimestamp,
              systemSpeaking: _systemSpeaking,
              recentTextEcho: _recentTextEcho,
              sentenceTimings: _sentenceTimings,
              ...segment
            }) => segment
          ),
          removedSegments,
        });
      }
    };
    // Raw rows, sent when there is no diarization to merge.
    const sendUndiarized = () =>
      send({
        segments: transcriptSegments
          .map((segment, index) => ({ ...segment, id: segment.id || `segment-${index}` }))
          .filter((_, index) => !isEchoDuplicate(index)),
      });

    const diarizationEnabled = (sessionConfig?.enabled ?? this.speakerDiarizationEnabled) !== false;
    // A live speaker's saved name outlives the post-call merge that drops their
    // id, so room speakers start past every live id or one would inherit it.
    const secondaryMicIndexBase = secondaryMicDiarization?.pcmPath
      ? resolveSpeakerIndexBase(speakerIndexBase, Object.keys(liveSpeakerState || {}))
      : speakerIndexBase;

    const useGatewayDiarization =
      diarizationEnabled &&
      gatewayOnlineDiarization?.turns?.length > 0 &&
      (diarizedSource === "system" || !transcriptSegments.some((seg) => seg.source === "mic"));

    if (useGatewayDiarization) {
      if (rawPcmPath) void removeTemporaryAudio(rawPcmPath);
      try {
        const { pickSpeakerForWindow, splitMultiSpeakerTurn } = require("./diarizationTurnSplit");
        const speakerEmb = require("./speakerEmbeddings");
        const similarity = (a, b) => speakerEmb.cosineSimilarity(a, b);

        let gatewayTurnsSec = gatewayOnlineDiarization.turns
          .filter((t) => !t.tentative && Number.isFinite(t.startMs) && Number.isFinite(t.endMs))
          .map((t) => ({
            speaker: t.speaker,
            start: toSeconds(t.startMs),
            end: toSeconds(t.endMs),
          }))
          .filter((t) => t.end > t.start);
        let rawEmbeddings = gatewayOnlineDiarization.speakerEmbeddings || {};
        let { speakerDurations } = gatewayOnlineDiarization;

        // A limit lowered mid-call binds new speech only, so voices heard before can still
        // outnumber a count the user set. Invitees only estimate it, so theirs folds nobody.
        let foldedInto = new Map();
        if (sessionConfig?.explicit) {
          const { capSpeakerClustersByVoice } = require("./diarizationPolicy");
          const voices = new Map(
            Object.entries(rawEmbeddings).map(([id, voice]) => [id, new Float32Array(voice)])
          );
          const speakerCap = this._resolveSpeakerCap({ sessionConfig, diarizedSource: "system" });
          const capped = capSpeakerClustersByVoice(gatewayTurnsSec, speakerCap, voices, similarity);
          if (capped !== gatewayTurnsSec) {
            foldedInto = new Map(gatewayTurnsSec.map((t, i) => [t.speaker, capped[i].speaker]));
            gatewayTurnsSec = capped;
            rawEmbeddings = Object.fromEntries(
              Array.from(voices, ([id, voice]) => [id, Array.from(voice)])
            );
            const combined = {};
            for (const [id, seconds] of Object.entries(speakerDurations || {})) {
              const keptId = foldedInto.get(id) ?? id;
              combined[keptId] = (combined[keptId] || 0) + seconds;
            }
            speakerDurations = combined;
          }
        }
        const identitySpeakerMap = new Map(gatewayTurnsSec.map((t) => [t.speaker, t.speaker]));

        const enrichedSegments = kept.flatMap((seg) => {
          const enriched = { ...seg };
          if (seg.source === "mic") {
            applyConfirmedSpeaker(enriched, { speaker: "you", speakerIsPlaceholder: false });
            return [enriched];
          }
          if (seg.source === "system" && seg.timestamp != null && gatewayTurnsSec.length > 0) {
            const hasOwnRange = seg.endTimestamp != null && seg.endTimestamp > seg.timestamp;
            const segEnd = hasOwnRange ? seg.endTimestamp : seg.timestamp + 2.5;
            const parts =
              hasOwnRange &&
              splitMultiSpeakerTurn(enriched, gatewayTurnsSec, {
                segStart: seg.timestamp,
                segEnd,
                speakerMap: identitySpeakerMap,
                maxNearestDistance: 5.0,
              });
            if (parts) return parts;
            const bestSpeaker =
              (segEnd > 0
                ? pickSpeakerForWindow(seg.timestamp, segEnd, gatewayTurnsSec, 5.0).speaker
                : null) ?? foldedInto.get(seg.speaker);
            if (bestSpeaker) {
              const mappedSpeaker = identitySpeakerMap.get(bestSpeaker) || bestSpeaker;
              applyConfirmedSpeaker(enriched, {
                speaker: mappedSpeaker,
                speakerIsPlaceholder: false,
                ...(mappedSpeaker === enriched.speaker
                  ? {}
                  : { speakerName: null, suggestedName: null, suggestedProfileId: null }),
              });
            }
          }
          return [enriched];
        });

        const speakerEmbeddingsMap = Object.keys(rawEmbeddings).length > 0 ? rawEmbeddings : null;

        if (noteId != null && speakerEmbeddingsMap) {
          this._recordDiarizationClusterDurations(noteId, speakerDurations);
        }

        const gatewayMaxNumeric = resolveSpeakerIndexBase(secondaryMicIndexBase, [
          ...enrichedSegments.map((seg) => seg.speaker),
          ...Object.keys(speakerEmbeddingsMap || {}),
        ]);
        if (
          noteId != null &&
          (speakerEmbeddingsMap ||
            gatewayMaxNumeric > speakerIndexBase ||
            secondaryMicDiarization?.pcmPath)
        ) {
          this._diarizationSpeakerReservations.set(sessionId, {
            noteId,
            ceiling: gatewayMaxNumeric + (secondaryMicDiarization?.pcmPath ? MAX_SPEAKER_COUNT : 0),
          });
        }

        const namedVoices = this._reconcileLiveSpeakerState(
          liveSpeakerState ?? gatewayOnlineDiarization.liveSpeakerState ?? null,
          speakerEmbeddingsMap,
          enrichedSegments,
          noteId
        );

        const finishGatewayDiarization = (
          finalSegments,
          finalEmbeddings,
          loadedProfileVoices = null
        ) => {
          if (
            noteId != null &&
            finalEmbeddings &&
            typeof this.databaseManager?.saveNoteSpeakerEmbeddings === "function"
          ) {
            try {
              const buffers = {};
              for (const [speakerId, arr] of Object.entries(finalEmbeddings)) {
                buffers[speakerId] = Buffer.from(new Float32Array(arr).buffer);
              }
              this.databaseManager.saveNoteSpeakerEmbeddings(noteId, buffers);
            } catch (err) {
              debugLogger.warn("Failed to persist gateway speaker embeddings", {
                error: err.message,
              });
            }
          }

          if (finalEmbeddings) {
            try {
              const profileVoices = loadedProfileVoices ?? this._speakerProfileVoices(noteId);
              this._applyPostCallProfileMatches({
                noteId,
                speakerEmbeddingsMap: finalEmbeddings,
                enrichedSegments: finalSegments,
                profileVoices,
                similarity,
              });
            } catch (err) {
              debugLogger.debug("Gateway auto speaker recognition skipped", { error: err.message });
            }
          }

          send({
            segments: finalSegments,
            speakerEmbeddings: finalEmbeddings,
            ...(speakerEmbeddingsMap && {
              reconciledLiveSpeakerIds: Object.fromEntries(
                Array.from(namedVoices, ([liveId, match]) => [liveId, match.speaker])
              ),
            }),
          });
        };

        if (secondaryMicDiarization?.pcmPath) {
          (async () => {
            let profileVoices = [];
            try {
              try {
                profileVoices = this._speakerProfileVoices(noteId) || [];
              } catch (_) {}
              const { enrichedSegments: hybridSegments, speakerEmbeddingsMap: hybridEmbeddings } =
                await this._diarizeSecondaryMicChannel({
                  secondaryMic: secondaryMicDiarization,
                  enrichedSegments,
                  speakerEmbeddingsMap,
                  remoteTurns: gatewayTurnsSec,
                  startMs,
                  isEpochMs,
                  sessionConfig,
                  noteId,
                  sessionId,
                  speakerIndexBase: secondaryMicIndexBase,
                  profileVoices,
                  similarity,
                });
              finishGatewayDiarization(hybridSegments, hybridEmbeddings, profileVoices);
            } catch (err) {
              if (noteId != null) {
                this._diarizationSpeakerReservations.set(sessionId, {
                  noteId,
                  ceiling: gatewayMaxNumeric,
                });
              }
              debugLogger.warn("Gateway hybrid mic diarization failed", { error: err.message });
              finishGatewayDiarization(enrichedSegments, speakerEmbeddingsMap, profileVoices);
            }
          })();
          return;
        }

        finishGatewayDiarization(enrichedSegments, speakerEmbeddingsMap);
      } catch (err) {
        this._diarizationSpeakerReservations.delete(sessionId);
        if (secondaryMicDiarization?.pcmPath) {
          void removeTemporaryAudio(secondaryMicDiarization.pcmPath);
        }
        debugLogger.warn("Gateway online diarization finalization failed", { error: err.message });
        sendUndiarized();
      }
      return;
    }

    if (
      !diarizationEnabled ||
      !this.diarizationManager?.isAvailable() ||
      (!rawPcmPath && !secondaryMicDiarization?.pcmPath)
    ) {
      if (rawPcmPath) void removeTemporaryAudio(rawPcmPath);
      if (secondaryMicDiarization?.pcmPath) {
        void removeTemporaryAudio(secondaryMicDiarization.pcmPath);
      }
      sendUndiarized();
      return;
    }

    if (!rawPcmPath && secondaryMicDiarization?.pcmPath) {
      if (noteId != null) {
        this._diarizationSpeakerReservations.set(sessionId, {
          noteId,
          ceiling: secondaryMicIndexBase + MAX_SPEAKER_COUNT,
        });
      }
      (async () => {
        try {
          const speakerEmb = require("./speakerEmbeddings");
          const similarity = (a, b) => speakerEmb.cosineSimilarity(a, b);
          let profileVoices = [];
          try {
            profileVoices = this._speakerProfileVoices(noteId) || [];
          } catch (_) {}
          const { enrichedSegments: micSegments, speakerEmbeddingsMap: micEmbeddings } =
            await this._diarizeSecondaryMicChannel({
              secondaryMic: secondaryMicDiarization,
              enrichedSegments: kept.map((seg) => ({ ...seg })),
              speakerEmbeddingsMap: null,
              startMs,
              isEpochMs,
              sessionConfig,
              noteId,
              sessionId,
              speakerIndexBase: secondaryMicIndexBase,
              profileVoices,
              similarity,
            });
          if (micEmbeddings) {
            try {
              this._applyPostCallProfileMatches({
                noteId,
                speakerEmbeddingsMap: micEmbeddings,
                enrichedSegments: micSegments,
                profileVoices,
                similarity,
              });
            } catch (err) {
              debugLogger.debug("Auto speaker recognition skipped", { error: err.message });
            }
          }
          send({
            segments: micSegments,
            speakerEmbeddings: micEmbeddings,
          });
        } catch (err) {
          this._diarizationSpeakerReservations.delete(sessionId);
          debugLogger.warn("Secondary mic diarization failed", { error: err.message });
          sendUndiarized();
        } finally {
          void removeTemporaryAudio(secondaryMicDiarization.pcmPath);
        }
      })();
      return;
    }

    const speakerCap = this._resolveSpeakerCap({
      sessionConfig,
      noteId,
      diarizedSource,
      liveSpeakerState,
    });
    // Reserved before the async work so a "record more" started while this runs
    // numbers its speakers past every cluster the result can name. With no count
    // the cap is settled after clustering, and it never exceeds MAX_SPEAKER_COUNT - 1.
    const secondaryMicReserve = secondaryMicDiarization?.pcmPath
      ? secondaryMicIndexBase - speakerIndexBase + MAX_SPEAKER_COUNT
      : 0;
    if (noteId != null) {
      this._diarizationSpeakerReservations.set(sessionId, {
        noteId,
        ceiling: speakerIndexBase + (speakerCap ?? MAX_SPEAKER_COUNT - 1) + secondaryMicReserve,
      });
    }

    (async () => {
      let tmpWav = null;
      try {
        tmpWav = await this.diarizationManager.convertRawPcmToWav(rawPcmPath, 24000);
        const {
          mergeClustersByVoice,
          settleSpeakerClusters,
          describeSpeakers,
        } = require("./diarizationPolicy");
        const speakerEmb = require("./speakerEmbeddings");
        const similarity = (a, b) => speakerEmb.cosineSimilarity(a, b);

        const diarized = await diarizeWithVoices(this.diarizationManager, tmpWav);
        const { centroids } = diarized;
        let diarizationSegments = diarized.segments;
        let profileVoices = [];
        try {
          profileVoices = this._speakerProfileVoices(noteId) || [];
        } catch (_) {}

        const liveVoices = liveSpeakerState
          ? Object.entries(liveSpeakerState)
              .map(([id, data]) => {
                const key =
                  data?.profileId != null
                    ? `p:${data.profileId}`
                    : data?.displayName
                      ? `n:${String(data.displayName).trim().toLowerCase()}`
                      : null;
                const voice = Array.isArray(data?.embedding)
                  ? new Float32Array(data.embedding)
                  : null;
                return key && voice ? { id, key, voice } : null;
              })
              .filter(Boolean)
          : [];

        // Voices were only measured on the remote side (#2641). On the mic track a
        // merge could fold the other person into the user, and one cluster there
        // labels every line "you".
        if (diarizedSource === "system") {
          // A count the user set says how many people spoke. One read off the
          // note's invitees only bounds them, since invitees don't all turn up.
          const countedVoices =
            sessionConfig?.explicit && sessionConfig.expectedCount ? speakerCap : 0;
          diarizationSegments = mergeClustersByVoice(
            diarizationSegments,
            centroids,
            similarity,
            countedVoices,
            { profileVoices, liveVoices }
          );
        }
        diarizationSegments = settleSpeakerClusters(diarizationSegments, centroids, similarity, {
          speakerCap,
          maxSpeakers: MAX_SPEAKER_COUNT - 1,
          profileVoices,
          dropVoiceless: diarizedSource === "system",
        });

        const callTurns = captureClock
          ? diarizationSegments.map((segment) => ({
              ...segment,
              start: captureClock.elapsedMs(segment.start * 1000) / 1000,
              end: captureClock.elapsedMs(segment.end * 1000, true) / 1000,
            }))
          : diarizationSegments;
        const enrichedSegments = this.diarizationManager.mergeWithTranscript(kept, callTurns, {
          diarizedSource,
          speakerIndexBase,
        });

        const speakerSet = new Set(diarizationSegments.map((d) => d.speaker));
        const speakerRenumber = buildSpeakerRenumber(speakerSet, speakerIndexBase);
        // Narrowed to the ids the result actually names; kept until quit, since the
        // renderer persists them only after this send. Preserve space for secondary
        // mic speakers until _diarizeSecondaryMicChannel settles the final count.
        if (noteId != null) {
          this._diarizationSpeakerReservations.set(sessionId, {
            noteId,
            ceiling: speakerIndexBase + speakerRenumber.size + secondaryMicReserve,
          });
        }

        // Mirrors the mic-mode single-cluster softening in mergeWithTranscript:
        // every segment stays "you", so persisting an embedding keyed to a
        // cluster id that owns no segments would leave the note inconsistent.
        const micSingleClusterSoftened = diarizedSource === "mic" && speakerSet.size === 1;

        // Reuse Pass-1 CAM++ centroids remapped to surviving post-merge/cap speaker ids
        // instead of running a redundant second ONNX extraction pass over the whole WAV.
        const { voices, speechSeconds } = describeSpeakers(
          diarizationSegments,
          centroids,
          speakerRenumber
        );
        const speakerEmbeddingsMap =
          !micSingleClusterSoftened && Object.keys(voices).length > 0 ? voices : null;
        if (speakerEmbeddingsMap) this._recordDiarizationClusterDurations(noteId, speechSeconds);

        // Clear live names/suggestions when offline voices split live speakers or any
        // turn was split across voices, so reconciliation and profile matching name the
        // matching voices. null (not undefined) signals the renderer to clear inherited names.
        const hasOfflineVoices = Object.keys(speakerEmbeddingsMap || {}).length > 0;
        const liveIdBySegId = new Map();
        for (const seg of kept) {
          if (
            seg.source === diarizedSource &&
            seg.id &&
            seg.speaker &&
            seg.speaker !== "you" &&
            !String(seg.speaker).startsWith("override_") &&
            !isSpeakerLocked(seg)
          ) {
            liveIdBySegId.set(seg.id, seg.speaker);
          }
        }
        const offlineSpeakersByLiveId = new Map();
        if (hasOfflineVoices && liveIdBySegId.size > 0) {
          for (const segment of enrichedSegments) {
            if (segment.source !== diarizedSource || !segment.speaker) continue;
            const originId = segment.splitGroupId || segment.id;
            const liveId = originId ? liveIdBySegId.get(originId) : undefined;
            if (!liveId) continue;
            let offlineSet = offlineSpeakersByLiveId.get(liveId);
            if (!offlineSet) {
              offlineSet = new Set();
              offlineSpeakersByLiveId.set(liveId, offlineSet);
            }
            offlineSet.add(segment.speaker);
          }
        }
        const splitLiveIdSet = new Set(
          Array.from(offlineSpeakersByLiveId.entries())
            .filter(([, offlineIds]) => offlineIds.size >= 2)
            .map(([liveId]) => liveId)
        );
        const speakerCountGrew =
          hasOfflineVoices &&
          speakerSet.size > Math.max(1, Object.keys(liveSpeakerState || {}).length);
        const liveSpeakersSplit = hasOfflineVoices && (speakerCountGrew || splitLiveIdSet.size > 0);
        let hasSplitParts = false;
        if (hasOfflineVoices) {
          for (const segment of enrichedSegments) {
            if (segment.source !== diarizedSource || segment.speaker == null) continue;
            if (segment.splitGroupId) hasSplitParts = true;
            if (liveSpeakersSplit || segment.splitGroupId) {
              applyConfirmedSpeaker(segment, {
                speakerName: null,
                suggestedName: null,
                suggestedProfileId: null,
              });
            }
          }
        }

        const namedVoices = this._reconcileLiveSpeakerState(
          liveSpeakerState,
          speakerEmbeddingsMap,
          enrichedSegments,
          noteId
        );
        // If a named live speaker missed voice reconciliation when liveSpeakersSplit is
        // false, carry its unambiguous unsplit name onto its split parts before profile matching.
        if (!liveSpeakersSplit && hasSplitParts) {
          const namesBySpeaker = new Map();
          for (const seg of enrichedSegments) {
            if (seg.source !== diarizedSource || !seg.speaker || !seg.speakerName) continue;
            const names = namesBySpeaker.get(seg.speaker) ?? new Set();
            names.add(seg.speakerName);
            namesBySpeaker.set(seg.speaker, names);
          }
          for (const seg of enrichedSegments) {
            if (
              seg.source !== diarizedSource ||
              !seg.splitGroupId ||
              !seg.speaker ||
              seg.speakerName != null
            ) {
              continue;
            }
            const names = namesBySpeaker.get(seg.speaker);
            if (names?.size === 1) {
              applyConfirmedSpeaker(seg, {
                speakerName: [...names][0],
                speakerIsPlaceholder: false,
                suggestedName: null,
                suggestedProfileId: null,
              });
            }
          }
        }
        // A name the user gave a live speaker is locked, in the renderer, onto
        // the lines that speaker was heard in (not ones only carried onto them,
        // or local-model lines). After a split the renderer keeps that lock only
        // on the voice the name went to; a name that matched no voice isn't
        // listed, and stays on the lines it named, locked or not.
        const splitLiveSpeakers = liveSpeakersSplit ? Object.fromEntries(namedVoices) : undefined;

        let finalSegments = enrichedSegments;
        let finalEmbeddings = speakerEmbeddingsMap;
        if (secondaryMicDiarization?.pcmPath) {
          ({ enrichedSegments: finalSegments, speakerEmbeddingsMap: finalEmbeddings } =
            await this._diarizeSecondaryMicChannel({
              secondaryMic: secondaryMicDiarization,
              enrichedSegments,
              speakerEmbeddingsMap,
              remoteTurns: callTurns,
              startMs,
              isEpochMs,
              sessionConfig,
              noteId,
              sessionId,
              speakerIndexBase: secondaryMicIndexBase,
              profileVoices,
              similarity,
            }));
        }

        if (finalEmbeddings) {
          try {
            this._applyPostCallProfileMatches({
              noteId,
              speakerEmbeddingsMap: finalEmbeddings,
              enrichedSegments: finalSegments,
              profileVoices,
              similarity,
            });
          } catch (err) {
            debugLogger.debug("Auto speaker recognition skipped", { error: err.message });
          }
        }

        send({
          segments: finalSegments,
          speakerEmbeddings: finalEmbeddings,
          splitLiveSpeakers,
          // Even when the count stays the same, offline cluster IDs can swap.
          ...(!liveSpeakersSplit &&
            hasOfflineVoices && {
              reconciledLiveSpeakerIds: Object.fromEntries(
                Array.from(namedVoices, ([liveId, match]) => [liveId, match.speaker])
              ),
            }),
        });
      } catch (err) {
        debugLogger.warn("Background diarization failed", { error: err.message });
        this._diarizationSpeakerReservations.delete(sessionId);
        // The renderer only applies removedSegments alongside segments, so a
        // failed run falls back to the skip result rather than an empty one.
        sendUndiarized();
      } finally {
        void removeTemporaryAudio(rawPcmPath);
        if (tmpWav) void removeTemporaryAudio(tmpWav);
        if (secondaryMicDiarization?.pcmPath) {
          void removeTemporaryAudio(secondaryMicDiarization.pcmPath);
        }
      }
    })();
  }

  deleteTranscriptionInternal(id) {
    const result = this.databaseManager.deleteTranscription(id);
    if (result?.success) {
      // After the scoped delete, so another account's recording is never touched.
      this.audioStorageManager.deleteAudio(id);
      setImmediate(() => {
        broadcastToWindows("transcription-deleted", { id });
      });
    }
    return result;
  }

  deleteNoteInternal(id) {
    const snapshots = this._captureMirrorDeletionNotes({ id });
    const result = this.databaseManager.deleteNote(id);
    if (result?.success) {
      this._diarizationClusterDurationsByNote?.delete(id);
      setImmediate(() => broadcastToWindows("note-deleted", { id }));
      this.notifyVectorChanges();
      this._asyncMirrorDelete(id, snapshots);
    }
    return result;
  }
}

module.exports = IPCHandlers;
