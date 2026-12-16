const WebSocket = require("ws");
const debugLogger = require("./debugLogger");
const { computePcm16Rms } = require("../utils/audioUtils");
const { createMeetingCaptureClock } = require("./meetingCaptureClock");
const { PcmResampler } = require("./pcmResampler.js");
const { findSentenceBoundaries, endsWithSentence } = require("./sentenceBoundaries.js");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner.js");
const { getRegistryData } = require("../models/registryData.js");
const { EMBEDDING_DIM } = require("../constants/speakerDetection.json");
const {
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
} = require("./streamingCloseError");

const SAMPLE_RATE = 16000;
const WEBSOCKET_TIMEOUT_MS = 15000;
// Budget for an in-flight turn finalization after audioStreamEnd.
const DISCONNECT_TIMEOUT_MS = 3000;
// Regional gateway sessions may route a language to pre-streamed gpt-transcribe
// or MAI-Transcribe-2-Streaming, so allow a wider finalization ceiling there.
const GATEWAY_DISCONNECT_TIMEOUT_MS = 7500;
// When a turn already completed on trailing silence and a transient click/breath
// reopens _turnEnded without producing any speech partial, stop waiting early
// instead of stalling for the full 3s ceiling.
const REOPENED_SILENT_TURN_TIMEOUT_MS = 450;
// Budget for inline gateway Gemma cleanup after ASR generationComplete lands.
const GATEWAY_CLEANUP_TIMEOUT_MS = 6500;
const KEEPALIVE_INTERVAL_MS = 15000;
const COLD_START_BUFFER_SECONDS = 3;
// Meeting mode emits each final segment directly; cap retained turns to ~one
// upstream session's worth for interim-prefix stripping so multi-hour meetings stay O(1).
const MAX_MEETING_COMPLETED_SEGMENTS = 300;
// Gemini Live hard-caps sessions at ~10 minutes with no resumption handle.
// Keep warm socket reuse short enough that a new dictation still gets >=5.5
// minutes before rotating, rotate on a quiet boundary past 8.5 minutes, and
// force-rotate at 9.5 minutes even without a pause so active speech isn't cut.
const MAX_WARM_SOCKET_AGE_MS = 3 * 60 * 1000;
const SESSION_ROTATE_AGE_MS = 8.5 * 60 * 1000;
const SESSION_FORCE_ROTATE_AGE_MS = 9.5 * 60 * 1000;
// Google closes a direct Live session that gets no realtimeInput for two
// minutes after setup (close 1008, no goAway first; WebSocket pings don't
// count). A warm socket has sent only its setup, so it is reused while 30
// seconds of that budget remain for the start's first audio frame (#3850).
const LIVE_CLIENT_INACTIVITY_TIMEOUT_MS = 120 * 1000;
const DIRECT_WARM_SOCKET_IDLE_MS = LIVE_CLIENT_INACTIVITY_TIMEOUT_MS - 30 * 1000;
// A goAway that leaves no pause to rotate on forces the rotation this long
// before its timeLeft runs out, which covers finalizing the turn.
const GO_AWAY_FORCE_ROTATE_LEAD_MS = 5000;
// Reconnects a BYOK dictation makes after its socket drops, per recording.
const MAX_DROPPED_SESSION_RECOVERIES = 3;
// Audio held while a dictation rotates or reconnects: finalizing the old turn
// alone can take the disconnect budget before the new handshake starts.
const ROTATION_BUFFER_SECONDS = 15;
// Cloud Run enforces a 60-minute max WebSocket request lifetime even though the
// gateway rotates Vertex sockets every 8 minutes internally; pre-empt at 55 min.
const GATEWAY_MEETING_PREEMPT_MS = 55 * 60 * 1000;
// Google documents a 1000-phrase ceiling but only promises quality up to 100.
// Desktop orders keyterms oldest-first with newest entries and snippet triggers
// last, so slicing from the tail preserves recent additions and triggers.
const MAX_CUSTOM_VOCABULARY = 100;
const MAX_SENTENCE_ANCHOR_TRAILING_CHARS = 32;
// Trailing room noise in dictation recordings measures 0.003-0.010 RMS while
// speech frames sit above ~0.0105, so only a frame at this level is a new
// utterance rather than the tail of a turn the server already closed.
// System loopback has a digital-silence noise floor, so quiet remote speakers count too.
const TURN_REOPEN_RMS = 0.012;
const MEETING_MIC_TURN_REOPEN_RMS = 0.008;
const SYSTEM_TURN_REOPEN_RMS = 0.002;
const GEMINI_LIVE_MODEL = "gemini-3.5-transcribe-live";
const GEMINI_GATEWAY_PROTOCOL = "openwhispr.gemini.v1";
const GATEWAY_TOKEN_PATTERN = /^[A-Za-z0-9._-]{16,4096}$/;
const DEFAULT_GATEWAY_MAX_SPEAKERS = 7;

function decodeGatewaySpeakerEmbedding(raw) {
  if (raw instanceof Float32Array) {
    if (raw.length !== EMBEDDING_DIM) return null;
    for (let i = 0; i < raw.length; i += 1) {
      if (!Number.isFinite(raw[i])) return null;
    }
    return new Float32Array(raw);
  }
  if (typeof raw !== "string" || !raw) return null;
  const buf = Buffer.from(raw, "base64");
  if (buf.byteLength !== EMBEDDING_DIM * 4) return null;
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  const vec = new Float32Array(copy.buffer);
  for (let i = 0; i < vec.length; i += 1) {
    if (!Number.isFinite(vec[i])) return null;
  }
  return vec;
}

function encodeGatewaySpeakerEmbedding(vec) {
  if (!(vec instanceof Float32Array) || vec.length !== EMBEDDING_DIM) return null;
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString("base64");
}

// goAway.timeLeft is a protobuf Duration in its JSON form ("50s", "1.5s").
function parseDurationMs(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d+(?:\.\d+)?)s$/.exec(value.trim());
  return match ? Math.round(Number(match[1]) * 1000) : null;
}

function isAllowedGeminiGatewayUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (isLoopback) {
    return parsed.protocol === "ws:" || parsed.protocol === "wss:";
  }
  if (parsed.protocol !== "wss:") return false;
  return (
    host.endsWith(".gizmovoice.ai") ||
    host.endsWith(".openwhispr.com") ||
    (host.startsWith("openwhispr-gemini-stt-") && host.endsWith(".run.app"))
  );
}

function isGeminiLiveModelId(candidate) {
  if (typeof candidate !== "string") return false;
  const trimmed = candidate.trim();
  return trimmed.startsWith("gemini-") && /-live(?:-\d+)?$/i.test(trimmed);
}

function resolveGeminiLiveModel({ model, resolvedModel, mode } = {}) {
  if (mode === "byok") {
    if (typeof model !== "string") return GEMINI_LIVE_MODEL;
    const selected = model.trim();
    const registered = getRegistryData()
      .transcriptionProviders.find((provider) => provider.id === "gemini")
      ?.models.some((entry) => entry.id === selected && entry.streaming);
    // Keep legacy Gemini IDs usable; new IDs are scoped to the verified catalog.
    return registered || selected.startsWith("gemini-") ? selected : GEMINI_LIVE_MODEL;
  }
  for (const candidate of [resolvedModel, model]) {
    if (isGeminiLiveModelId(candidate)) return candidate.trim();
  }
  return GEMINI_LIVE_MODEL;
}

const WS_BASE = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage";

const resolveGatewayEndpoint = (options) =>
  options?.gatewayUrl || options?.websocketUrl || undefined;

// The two direct Live methods are auth-disjoint: BidiGenerateContent accepts
// only `key`, BidiGenerateContentConstrained only `access_token`. Regional GCP
// Cloud Run gateways take no credential in the URL and authenticate via the
// WebSocket subprotocol instead.
function buildGeminiLiveUrl(options = {}) {
  const { mode, token } = options;
  const gatewayEndpoint = resolveGatewayEndpoint(options);
  if (mode !== "byok" && gatewayEndpoint) {
    if (!isAllowedGeminiGatewayUrl(gatewayEndpoint)) {
      throw new Error("Unsupported Gemini gateway endpoint");
    }
    return gatewayEndpoint;
  }
  if (mode === "byok") {
    return `${WS_BASE}.v1beta.GenerativeService.BidiGenerateContent?key=${token}`;
  }
  return `${WS_BASE}.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${token}`;
}

function buildGatewayProtocols(options = {}) {
  const { mode, token } = options;
  const gatewayEndpoint = resolveGatewayEndpoint(options);
  if (mode === "byok" || !gatewayEndpoint) return undefined;
  if (!GATEWAY_TOKEN_PATTERN.test(String(token || ""))) {
    throw new Error("Invalid Gemini gateway session token");
  }
  return [GEMINI_GATEWAY_PROTOCOL, `auth.${token}`];
}

const AUTH_EXPIRED_REASON_RE = /token|auth|expired|replay|unauthorized|used too many/i;

function closeFrameError(code, reason = "", { isByok = false, isGateway = false } = {}) {
  const reasonText = typeof reason === "string" ? reason.trim() : "";
  if (code === 1011) {
    // Only classify 1011 as AUTH_EXPIRED when the reason indicates a token/auth
    // issue (or an empty reason on Google's direct constrained socket); server
    // outages/upstream errors on the regional gateway are transient retries.
    const isAuthClose = AUTH_EXPIRED_REASON_RE.test(reasonText) || (!isGateway && !reasonText);
    if (isAuthClose) {
      return Object.assign(new Error("Gemini Live session token expired"), {
        code: "AUTH_EXPIRED",
      });
    }
    return Object.assign(new Error(`Gemini Live temporarily unavailable (code: ${code})`), {
      code: "TRANSIENT_CLOSE",
      networkCode: "UPSTREAM_UNAVAILABLE",
    });
  }
  if (code === 1007 || code === 1008) {
    if (isByok) {
      return Object.assign(new Error("Invalid Gemini API key. Check your key in Settings."), {
        code: "INVALID_KEY",
      });
    }
    return Object.assign(new Error(`Gemini Live connection rejected (code: ${code})`), {
      code: "CONNECTION_REJECTED",
    });
  }
  return closedBeforeReady(`Gemini Live closed before ready (code: ${code})`, code);
}

class GeminiLiveStreaming {
  constructor({ now = () => Date.now() } = {}) {
    this._now = now;
    this.ws = null;
    this.isConnected = false;
    this.isConnecting = false;
    this.isDisconnecting = false;
    this.isRotating = false;
    this.connectedAt = null;
    this.completedSegments = [];
    this.openTurnPartial = "";
    this.onPartialTranscript = null;
    this.onFinalTranscript = null;
    this.onError = null;
    this.onSessionEnd = null;
    this.onSessionExpired = null;
    this.onConnectionLost = null;
    this.onGatewaySpeakerDiarizationReady = null;
    this.onSpeakerIdentification = null;
    this.onSpeakerSummary = null;
    this._isGatewaySession = false;
    this.speakerDiarizationOptions = null;
    this.gatewaySpeakerDiarizationActive = false;
    this._gatewaySpeakerDiarizationSetupInfo = null;
    this._gatewaySpeakerEmbeddings = new Map();
    this.pendingResolve = null;
    this.pendingReject = null;
    this.connectionTimeout = null;
    this.keepAliveInterval = null;
    this._sessionTimer = null;
    this.coldStartBuffer = [];
    this.coldStartBufferSize = 0;
    this.bufferingAudio = false;
    this.audioBytesSent = 0;
    this.meetingMode = false;
    this.inputSampleRate = SAMPLE_RATE;
    this.streamLabel = null;
    this.sessionStartedAt = null;
    this.currentModel = GEMINI_LIVE_MODEL;
    this._connectionLossNotified = false;
    this._sessionExpired = false;
    this._sessionMaxMs = SESSION_ROTATE_AGE_MS;
    this._turnSpeechStartAt = null;
    this._turnSpeechEndAt = null;
    this._turnSentenceAnchors = [];
    this._turnAnchoredText = "";
    this.captureClock = null;
    this._resampler = null;
    this._audioStreamEndSentAt = null;
    this._asrFinalMs = null;
    this._turnEnded = false;
    this._hasCompletedTurn = false;
    this._reopenedWithoutPartial = false;
    this._reopenedLoudFrames = 0;
    this._turnEndResolve = null;
    this._partialWaitResolve = null;
    this._expectGatewayCleanup = false;
    this._gatewayCleanupResult = null;
    this._gatewayCleanupResolve = null;
    this._hasRotated = false;
    this._rotationPromise = null;
    this._connectOptions = null;
    this._finalizedSnapshot = null;
    this._disconnectPromise = null;
    this._connectGeneration = 0;
    this._lastClientMessageAt = null;
    this._goAwayDeadline = null;
    this._droppedSessionRecoveries = 0;
  }

  // Starts buffering audio before the socket exists, covering the token fetch
  // and the 350ms-1.4s handshake so sendAudio() doesn't drop the first words.
  beginConnecting(options = {}) {
    if (options?.inputSampleRate || options?.sampleRate) {
      this.inputSampleRate = options.inputSampleRate || options.sampleRate;
    }
    this.bufferingAudio = true;
    this.coldStartBuffer = [];
    this.coldStartBufferSize = 0;
  }

  _coldStartBufferMax() {
    const seconds = this.isRotating ? ROTATION_BUFFER_SECONDS : COLD_START_BUFFER_SECONDS;
    return seconds * this.inputSampleRate * 2;
  }

  // Hands back buffered audio that never reached the wire so reconnect replay
  // can send it ahead of newer outage audio.
  takeUnsentAudio() {
    const unsent = this.coldStartBuffer.map((entry) =>
      Buffer.isBuffer(entry) ? { buffer: entry, capturedAt: null } : entry
    );
    this.coldStartBuffer = [];
    this.coldStartBufferSize = 0;
    return unsent;
  }

  // The regional gateway keeps its upstream session alive itself, so only its
  // age limits reuse; a direct Google socket also has the inactivity timeout.
  warmReuseDeadline(maxAgeMs = MAX_WARM_SOCKET_AGE_MS) {
    if (!this.isConnected || this.connectedAt === null) return null;
    const ageDeadline = this.connectedAt + maxAgeMs;
    if (this._isGatewaySession) return ageDeadline;
    const lastClientMessageAt = this._lastClientMessageAt ?? this.connectedAt;
    return Math.min(ageDeadline, lastClientMessageAt + DIRECT_WARM_SOCKET_IDLE_MS);
  }

  isWarmReusable(maxAgeMs = MAX_WARM_SOCKET_AGE_MS) {
    if (this._goAwayDeadline !== null) return false;
    const deadline = this.warmReuseDeadline(maxAgeMs);
    return deadline !== null && this._now() < deadline;
  }

  // How long an idle warm socket is still worth keeping; null when there is none.
  warmReuseRemainingMs() {
    const deadline = this.warmReuseDeadline();
    if (deadline === null) return null;
    if (this._goAwayDeadline !== null) return 0;
    return Math.max(0, deadline - this._now());
  }

  // A turn the server never finalized (it can go silent after audioStreamEnd)
  // exists only as its partial, so the transcript keeps it rather than losing
  // everything since the last pause.
  getFullTranscript() {
    // Chinese turns arrive as short runs, sometimes one character each, so a
    // plain space join would space out every character (#3196).
    return joinTranscriptSegments([...this.completedSegments, this._openTurnText()]);
  }

  // The partial sometimes restates the finalized turns first, run together
  // without spaces ("...October.Before then"); only what follows is new.
  // In meeting mode, an upstream gateway rotation resets the server's turn list,
  // so any contiguous suffix of completedSegments up to the latest turn is stripped.
  _openTurnText() {
    let text = this.openTurnPartial;
    if (!this.meetingMode) {
      for (const segment of this.completedSegments) {
        const rest = text.trimStart();
        if (!rest.startsWith(segment)) break;
        text = rest.slice(segment.length);
      }
      return text.trim();
    }
    if (!text) return "";
    for (let start = 0; start < this.completedSegments.length; start++) {
      let rest = text;
      let matched = true;
      for (let i = start; i < this.completedSegments.length; i++) {
        const trimmed = rest.trimStart();
        if (!trimmed.startsWith(this.completedSegments[i])) {
          matched = false;
          break;
        }
        rest = trimmed.slice(this.completedSegments[i].length);
      }
      if (matched) {
        const remainder = rest.trim();
        // A single-segment exact match (e.g. a second "Yeah." turn) is a legitimate
        // repeated utterance, not a cumulative multi-turn prefix restatement.
        if (!remainder && start === this.completedSegments.length - 1) {
          return text.trim();
        }
        return remainder;
      }
    }
    return text.trim();
  }

  // Test seam: overridden to point at a loopback server.
  buildWebSocketUrl(options) {
    return buildGeminiLiveUrl(options);
  }

  get isGateway() {
    return Boolean(this._isGatewaySession);
  }

  set isGateway(value) {
    this._isGatewaySession = Boolean(value);
  }

  getSeedSpeakers() {
    const seeds = [];
    for (const [speakerId, vec] of this._gatewaySpeakerEmbeddings.entries()) {
      const encoded = encodeGatewaySpeakerEmbedding(vec);
      if (speakerId && encoded) {
        seeds.push({ speakerId, embedding: encoded });
      }
    }
    return seeds;
  }

  _buildSetupMessage(options = {}) {
    const { model, resolvedModel, mode, language, targetLanguage, omitLanguage, keyterms } =
      options;
    const customVocabulary = (keyterms || [])
      .map((term) => String(term).trim())
      .filter(Boolean)
      .slice(-MAX_CUSTOM_VOCABULARY);
    const inputAudioTranscription = { mode: "VERBATIM" };
    // `languageCodes` on its own costs punctuation and sentence casing, and an
    // invalid locale is accepted silently — only ever send a language the user
    // picked explicitly ("auto" is stripped upstream).
    const effectiveLanguage = omitLanguage
      ? null
      : targetLanguage || (language && language !== "auto" ? language : null);
    if (effectiveLanguage) inputAudioTranscription.languageCodes = [effectiveLanguage];
    if (customVocabulary.length) inputAudioTranscription.customVocabulary = customVocabulary;

    const explicitOptionsProvided =
      options &&
      ("mode" in options ||
        "gatewayUrl" in options ||
        "websocketUrl" in options ||
        "token" in options);
    const isGatewaySession = explicitOptionsProvided
      ? mode !== "byok" && Boolean(resolveGatewayEndpoint(options))
      : this.isGateway;
    const diarOpts = options?.speakerDiarizationOptions ?? this.speakerDiarizationOptions;
    const includeSpeakerDiarization = Boolean(isGatewaySession && diarOpts?.enabled === true);
    const seedSpeakers = includeSpeakerDiarization
      ? diarOpts.seedSpeakers?.length
        ? diarOpts.seedSpeakers
        : this.getSeedSpeakers()
      : [];

    return {
      setup: {
        model: `models/${resolveGeminiLiveModel({ model, resolvedModel, mode })}`,
        generationConfig: { responseModalities: ["TEXT"] },
        inputAudioTranscription,
        ...(includeSpeakerDiarization
          ? {
              speakerDiarization: {
                enabled: true,
                maxSpeakers: diarOpts.maxSpeakers ?? DEFAULT_GATEWAY_MAX_SPEAKERS,
                ...(seedSpeakers.length ? { seedSpeakers } : {}),
              },
            }
          : {}),
      },
    };
  }

  buildSetupMessage(options = {}) {
    return this._buildSetupMessage(options);
  }

  async connect(options = {}) {
    const { token, mode, refreshToken } = options;
    if (!token) {
      throw Object.assign(new Error("Gemini API key not configured. Add your key in Settings."), {
        code: "API_KEY_MISSING",
      });
    }

    if (this.isConnected || this.isConnecting) {
      debugLogger.debug("Gemini Live already connected/connecting", this._logContext());
      return;
    }

    this.meetingMode = Boolean(options.meetingMode);
    const requestedRate = options.inputSampleRate ?? (this.meetingMode ? options.sampleRate : null);
    this.inputSampleRate =
      Number.isFinite(requestedRate) && requestedRate > 0 ? requestedRate : SAMPLE_RATE;
    this.streamLabel = options.streamLabel || null;
    this._resampler =
      this.inputSampleRate !== SAMPLE_RATE
        ? new PcmResampler({ inputRate: this.inputSampleRate, outputRate: SAMPLE_RATE })
        : null;

    if (!this.bufferingAudio) this.beginConnecting({ inputSampleRate: this.inputSampleRate });
    if (!options.preserveTranscript) {
      this.completedSegments = [];
      this.openTurnPartial = "";
      this.audioBytesSent = 0;
      this._hasRotated = false;
      this._droppedSessionRecoveries = 0;
      this.sessionStartedAt = null;
      this._gatewaySpeakerEmbeddings.clear();
      this.captureClock = this.meetingMode
        ? createMeetingCaptureClock(() => (this.inputSampleRate * 2) / 1000)
        : null;
    }
    const gatewayEndpoint = resolveGatewayEndpoint(options);
    this.currentModel =
      mode !== "byok" && typeof options.resolvedModel === "string" && options.resolvedModel.trim()
        ? options.resolvedModel.trim()
        : resolveGeminiLiveModel(options);
    this._isGatewaySession = Boolean(mode !== "byok" && gatewayEndpoint);
    if (options.speakerDiarizationOptions !== undefined) {
      this.speakerDiarizationOptions = options.speakerDiarizationOptions;
    }
    if (
      options.preserveTranscript &&
      this.speakerDiarizationOptions?.enabled === true &&
      this._gatewaySpeakerEmbeddings.size > 0
    ) {
      this.speakerDiarizationOptions = {
        ...this.speakerDiarizationOptions,
        seedSpeakers: this.getSeedSpeakers(),
      };
    }
    this.gatewaySpeakerDiarizationActive = false;
    this._gatewaySpeakerDiarizationSetupInfo = null;
    this._sessionMaxMs =
      options.sessionMaxMs ??
      (this._isGatewaySession && this.meetingMode
        ? GATEWAY_MEETING_PREEMPT_MS
        : SESSION_ROTATE_AGE_MS);
    this._connectionLossNotified = false;
    this._sessionExpired = false;
    this._lastClientMessageAt = null;
    this._goAwayDeadline = null;
    this._turnSpeechStartAt = null;
    this._turnSpeechEndAt = null;
    this._resetTurnSentenceAnchors();
    this._turnSpeechStartStale = false;
    this._consecutiveSilentAudioMs = 0;
    this._audioStreamEndSentAt = null;
    this._asrFinalMs = null;
    this._turnEnded = false;
    this._hasCompletedTurn = false;
    this._reopenedWithoutPartial = false;
    this._reopenedLoudFrames = 0;
    this._expectGatewayCleanup = Boolean(
      !this._hasRotated && mode !== "byok" && gatewayEndpoint && options.expectCleanup
    );
    this._gatewayCleanupResult = null;
    this._finalizedSnapshot = null;
    this._connectOptions = options;

    const connectGen = this._connectGeneration;
    try {
      await this._openSocket(options);
    } catch (err) {
      const retryable = err.code === "AUTH_EXPIRED" || err.code === "TRANSIENT_CLOSE";
      if (!retryable || mode === "byok" || !refreshToken) throw err;
      if (this._connectGeneration !== connectGen) {
        this.bufferingAudio = false;
        throw new Error("Realtime connection cancelled");
      }
      debugLogger.debug("Gemini Live re-minting single-use token after 1011 close");
      this.bufferingAudio = true;
      const refreshed = await refreshToken();
      if (this._connectGeneration !== connectGen) {
        this.bufferingAudio = false;
        throw new Error("Realtime connection cancelled");
      }
      const refreshedGateway =
        refreshed && typeof refreshed === "object" ? resolveGatewayEndpoint(refreshed) : undefined;
      const nextPatch =
        refreshed && typeof refreshed === "object"
          ? {
              token: refreshed.token,
              gatewayUrl: refreshedGateway,
              websocketUrl: refreshedGateway,
              resolvedModel: refreshed.model,
              expectCleanup: Boolean(refreshed.cleanup),
              targetLanguage:
                typeof refreshed.targetLanguage === "string" ? refreshed.targetLanguage : undefined,
              omitLanguage:
                typeof refreshed.omitLanguage === "boolean" ? refreshed.omitLanguage : undefined,
            }
          : {
              token: refreshed,
              gatewayUrl: undefined,
              websocketUrl: undefined,
              resolvedModel: undefined,
              expectCleanup: false,
              targetLanguage: undefined,
              omitLanguage: undefined,
            };
      const nextOptions = { ...options, ...nextPatch };
      const nextGateway = resolveGatewayEndpoint(nextOptions);
      this.currentModel =
        mode !== "byok" &&
        typeof nextOptions.resolvedModel === "string" &&
        nextOptions.resolvedModel.trim()
          ? nextOptions.resolvedModel.trim()
          : resolveGeminiLiveModel(nextOptions);
      this._connectOptions = nextOptions;
      this._isGatewaySession = Boolean(mode !== "byok" && nextGateway);
      this._sessionMaxMs =
        nextOptions.sessionMaxMs ??
        (this._isGatewaySession && this.meetingMode
          ? GATEWAY_MEETING_PREEMPT_MS
          : SESSION_ROTATE_AGE_MS);
      this._expectGatewayCleanup = Boolean(
        !this._hasRotated && mode !== "byok" && nextGateway && nextOptions.expectCleanup
      );
      await this._openSocket(nextOptions);
    }
  }

  _logContext(extra = {}) {
    return this.streamLabel ? { stream: this.streamLabel, ...extra } : extra;
  }

  // Drop anchors beyond the unchanged prefix when a partial is revised.
  _keepSentenceAnchorsWithin(text) {
    const anchored = this._turnAnchoredText;
    let shared = 0;
    while (shared < anchored.length && anchored[shared] === text[shared]) shared += 1;
    if (shared === anchored.length) return;
    this._turnSentenceAnchors = this._turnSentenceAnchors.filter(
      (anchor) => anchor.charEnd <= shared
    );
    this._turnAnchoredText = anchored.slice(0, this._turnSentenceAnchors.at(-1)?.charEnd ?? 0);
  }

  _recordPartialSentenceAnchors(openText) {
    this._keepSentenceAnchorsWithin(openText);
    const stamped = this._turnAnchoredText.length;
    const ends = findSentenceBoundaries(openText.slice(stamped)).map((end) => stamped + end);
    if (openText.length > stamped && endsWithSentence(openText)) ends.push(openText.length);
    if (ends.length === 0) return;
    const lastEnd = ends.at(-1);
    this._turnAnchoredText = openText.slice(0, lastEnd);
    // Skip stamping when a delayed burst or prefix revision already ran far past the boundary.
    if (openText.length - lastEnd > MAX_SENTENCE_ANCHOR_TRAILING_CHARS) return;
    const atMs = this._turnSpeechEndAt ?? this._now();
    this._turnSentenceAnchors.push({ charEnd: lastEnd, atMs });
  }

  _resetTurnSentenceAnchors() {
    this._turnSentenceAnchors = [];
    this._turnAnchoredText = "";
  }

  _consumeTurnSentenceTimings(finalText) {
    this._keepSentenceAnchorsWithin(finalText);
    const anchors = this._turnSentenceAnchors;
    this._resetTurnSentenceAnchors();
    if (anchors.length === 0) return null;
    const sentenceEnds = new Set(findSentenceBoundaries(finalText));
    const sentenceTimings = anchors.filter((anchor) => sentenceEnds.has(anchor.charEnd));
    return sentenceTimings.length > 0 ? sentenceTimings : null;
  }

  _emitOpenTurnTail() {
    if (!this.meetingMode) return;
    const openTail = this._openTurnText();
    if (!openTail) return;
    this.openTurnPartial = "";
    const timestamp = this._turnSpeechStartAt ?? this._now();
    const endTimestamp =
      this._turnSpeechEndAt !== null && this._turnSpeechEndAt > timestamp
        ? this._turnSpeechEndAt
        : null;
    const sentenceTimings = this._consumeTurnSentenceTimings(openTail);
    this._turnSpeechStartAt = null;
    this._turnSpeechEndAt = null;
    this.completedSegments.push(openTail);
    if (this.completedSegments.length > MAX_MEETING_COMPLETED_SEGMENTS) {
      this.completedSegments = this.completedSegments.slice(-MAX_MEETING_COMPLETED_SEGMENTS);
    }
    this.onFinalTranscript?.(
      openTail,
      timestamp,
      endTimestamp,
      sentenceTimings ? { sentenceTimings } : null
    );
  }

  _openSocket(options) {
    const url = this.buildWebSocketUrl(options);
    const protocols = buildGatewayProtocols(options);
    debugLogger.debug(
      "Gemini Live connecting",
      this._logContext({
        mode: options.mode === "byok" ? "byok" : "openwhispr",
        gateway: Boolean(resolveGatewayEndpoint(options) && options.mode !== "byok"),
        meetingMode: this.meetingMode,
        inputSampleRate: this.inputSampleRate,
        model: this.currentModel,
      })
    );

    return new Promise((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;

      this.isConnecting = true;
      this.connectionTimeout = setTimeout(() => {
        this.cleanup();
        this._rejectPending(connectTimeoutError("Gemini Live connection timeout"));
      }, WEBSOCKET_TIMEOUT_MS);

      const socket = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
      this.ws = socket;

      socket.on("open", () => {
        if (this.ws !== socket) return;
        // Audio sent before setupComplete is discarded by the server, so the
        // setup message is the only thing that goes out on open.
        socket.send(JSON.stringify(this._buildSetupMessage(options)));
        this._lastClientMessageAt = this._now();
      });

      socket.on("message", (data) => {
        if (this.ws !== socket) return;
        this.handleMessage(data);
      });

      socket.on("error", (error) => {
        if (this.ws !== socket) return;
        const taggedError = tagWebSocketError(error);
        const wasActive = this.isConnected;
        debugLogger.error("Gemini Live WebSocket error", { error: taggedError?.message });
        this.cleanup();
        this._rejectPending(taggedError);
        if (wasActive && !this.isDisconnecting && !this.isRotating) {
          if (this._shouldRecoverDroppedSession()) {
            this._recoverDroppedSession({ error: taggedError?.message });
            return;
          }
          this._notifyConnectionLost(taggedError);
        } else if (!this.isDisconnecting && !this.isRotating) {
          this.onError?.(taggedError);
        }
      });

      socket.on("close", (code, reason) => {
        if (this.ws !== socket) return;
        const wasActive = this.isConnected;
        const reasonText = reason?.toString() || "";
        debugLogger.debug("Gemini Live WebSocket closed", {
          code,
          reason: reasonText,
          wasActive,
        });
        this._resolveTurnEnd();
        this._resolveGatewayCleanup();
        this.cleanup();
        if (!wasActive) {
          this._rejectPending(
            closeFrameError(code, reasonText, {
              isByok: options.mode === "byok",
              isGateway: this._isGatewaySession,
            })
          );
        } else if (!this.isDisconnecting && !this.isRotating) {
          if (this._shouldRecoverDroppedSession()) {
            this._recoverDroppedSession({ code, reason: reasonText });
            return;
          }
          debugLogger.warn(
            "Gemini Live connection lost",
            this._logContext({ code, reason: reasonText, meetingMode: this.meetingMode })
          );
          if (this.meetingMode) this._emitOpenTurnTail();
          // A session killed mid-recording still hands over what it
          // transcribed. Meetings reconnect through ipcHandlers, a managed
          // dictation uploads its capture to Cloud, and a BYOK dictation gets
          // here once its reconnects are spent; the caller finalizes with this.
          this.onSessionEnd?.({ text: this.getFullTranscript() });
          this._notifyConnectionLost(new Error(`Connection lost (code: ${code})`));
        }
      });
    });
  }

  _mapOffsetToEpochMs(offsetMs, endExclusive = false) {
    if (typeof offsetMs !== "number" || !Number.isFinite(offsetMs) || offsetMs < 0) {
      return null;
    }
    const totalSentAudioMs = (this.audioBytesSent / (this.inputSampleRate * 2)) * 1000;
    const useClock = Boolean(
      this.captureClock &&
      this.captureClock.firstSampleAt !== null &&
      offsetMs <= totalSentAudioMs + 250
    );
    const origin = useClock ? this.captureClock.firstSampleAt : this.sessionStartedAt;
    if (origin === null) return null;
    const elapsed = useClock ? this.captureClock.elapsedMs(offsetMs, endExclusive) : offsetMs;
    return Math.round(origin + elapsed);
  }

  // The complete server vocabulary is `setupComplete` plus
  // `serverContent.{speechState, interimInputTranscription, inputTranscription,
  // generationComplete}` (plus `serverContent.cleanup`, `speakerIdentification`,
  // and `speakerSummary` on our regional gateway).
  handleMessage(data) {
    try {
      const message = JSON.parse(data.toString());

      if (message.setupComplete) {
        if (this.isGateway && message.setupComplete?.speakerDiarization?.enabled === true) {
          this.gatewaySpeakerDiarizationActive = true;
          this._gatewaySpeakerDiarizationSetupInfo = message.setupComplete.speakerDiarization;
          this.onGatewaySpeakerDiarizationReady?.(message.setupComplete.speakerDiarization);
        }
        this._markConnected();
      }

      if (message.goAway) this._handleGoAway(message.goAway);

      const serverContent = message.serverContent;
      if (!serverContent) return;

      // Partials are revised, not appended to ("The quick brown" becomes
      // "the quick brown fox"), so consumers must replace the whole string.
      const partial = serverContent.interimInputTranscription?.text;
      if (partial) {
        this._turnEnded = false;
        this._reopenedWithoutPartial = false;
        this._reopenedLoudFrames = 0;
        if (this._turnSpeechStartAt === null) {
          this._turnSpeechStartAt = this._now();
        }
        this.openTurnPartial = partial;
        this._partialWaitResolve?.(true);
        this._partialWaitResolve = null;
        if (this.meetingMode) {
          const openText = this._openTurnText();
          if (openText) {
            this._recordPartialSentenceAnchors(openText);
            this.onPartialTranscript?.(openText);
          }
        } else {
          this.onPartialTranscript?.(partial);
        }
      }

      const final = serverContent.inputTranscription?.text?.trim();
      if (final) {
        this._reopenedWithoutPartial = false;
        this._reopenedLoudFrames = 0;
        const speechStartOffsetMs = serverContent.inputTranscription?.speechStartOffsetMs;
        const speechEndOffsetMs = serverContent.inputTranscription?.speechEndOffsetMs;
        const mappedStart = this.meetingMode
          ? this._mapOffsetToEpochMs(speechStartOffsetMs, false)
          : null;
        const mappedEnd = this.meetingMode
          ? this._mapOffsetToEpochMs(speechEndOffsetMs, true)
          : null;
        let finalTimestamp;
        if (mappedStart !== null) {
          finalTimestamp = mappedStart;
        } else if (this.meetingMode && this._turnSpeechStartAt !== null) {
          finalTimestamp = this._turnSpeechStartAt;
        } else {
          finalTimestamp = this._now();
        }
        const rawEndTimestamp =
          mappedEnd !== null ? mappedEnd : this.meetingMode ? this._turnSpeechEndAt : null;
        const finalEndTimestamp =
          rawEndTimestamp !== null && rawEndTimestamp > finalTimestamp ? rawEndTimestamp : null;
        const sentenceTimings = this.meetingMode ? this._consumeTurnSentenceTimings(final) : null;
        this._turnSpeechStartAt = null;
        this._turnSpeechEndAt = null;
        this.completedSegments.push(final);
        if (this.meetingMode && this.completedSegments.length > MAX_MEETING_COMPLETED_SEGMENTS) {
          this.completedSegments = this.completedSegments.slice(-MAX_MEETING_COMPLETED_SEGMENTS);
        }
        this.openTurnPartial = "";
        this._partialWaitResolve?.(true);
        this._partialWaitResolve = null;
        if (this.meetingMode) {
          this.onFinalTranscript?.(
            final,
            finalTimestamp,
            finalEndTimestamp,
            sentenceTimings ? { sentenceTimings } : null
          );
          debugLogger.debug(
            "Gemini Live turn completed",
            this._logContext({
              turnText: final.slice(0, 100),
              timestamp: finalTimestamp,
              segments: this.completedSegments.length,
            })
          );
        } else {
          const fullText = this.getFullTranscript();
          this.onFinalTranscript?.(fullText, finalTimestamp);
          debugLogger.debug("Gemini Live turn completed", {
            turnText: final.slice(0, 100),
            totalLength: fullText.length,
            segments: this.completedSegments.length,
          });
        }
      }

      if (
        serverContent.asrMetadata &&
        typeof serverContent.asrMetadata.model === "string" &&
        serverContent.asrMetadata.model.trim()
      ) {
        this.currentModel = serverContent.asrMetadata.model.trim();
      }

      if (
        this.isGateway &&
        serverContent.speakerIdentification &&
        typeof serverContent.speakerIdentification === "object"
      ) {
        const raw = serverContent.speakerIdentification;
        const speakerId = typeof raw.speakerId === "string" ? raw.speakerId : null;
        if (speakerId) {
          const mapOffsetToSec = (offsetMs, endExclusive = false) => {
            if (typeof offsetMs !== "number" || !Number.isFinite(offsetMs) || offsetMs < 0) {
              return undefined;
            }
            const epochMs = this._mapOffsetToEpochMs(offsetMs, endExclusive);
            return epochMs !== null ? epochMs / 1000 : offsetMs / 1000;
          };
          const startTimeSec = mapOffsetToSec(raw.startOffsetMs, false);
          const endTimeSec = mapOffsetToSec(raw.endOffsetMs, true);
          const speechStartTimeSec = mapOffsetToSec(raw.speechStartOffsetMs, false);
          const speechEndTimeSec = mapOffsetToSec(raw.speechEndOffsetMs, true);
          const embedding = decodeGatewaySpeakerEmbedding(raw.embedding);
          if (embedding) {
            if (!raw.tentative || !this._gatewaySpeakerEmbeddings.has(speakerId)) {
              this._gatewaySpeakerEmbeddings.set(speakerId, embedding);
            }
          }
          this.onSpeakerIdentification?.({
            speakerId,
            startTimeSec,
            endTimeSec,
            speechStartTimeSec,
            speechEndTimeSec,
            embedding,
            tentative: Boolean(raw.tentative),
            retroactive: Boolean(raw.retroactive),
            rejudged: Boolean(raw.rejudged),
          });
        }
      }

      if (
        this.isGateway &&
        serverContent.speakerSummary &&
        typeof serverContent.speakerSummary === "object"
      ) {
        const speakers = serverContent.speakerSummary.speakers;
        if (Array.isArray(speakers)) {
          for (const entry of speakers) {
            const spkId = typeof entry?.speakerId === "string" ? entry.speakerId : null;
            const emb = decodeGatewaySpeakerEmbedding(entry?.embedding);
            if (spkId && emb) {
              this._gatewaySpeakerEmbeddings.set(spkId, emb);
            }
          }
        }
        this.onSpeakerSummary?.(serverContent.speakerSummary);
      }

      // Gateway inline cleanup only dispatches after audioStreamEnd + turn settlement;
      // if >=3 frames of trailing room noise reopened _turnEnded without a second
      // generationComplete, cleanup arrival proves the server has finished settling.
      if (serverContent.cleanup && typeof serverContent.cleanup === "object") {
        if (this._audioStreamEndSentAt !== null && this._asrFinalMs === null) {
          const cleanupMs = Number.isFinite(serverContent.cleanup.processingMs)
            ? Math.max(0, serverContent.cleanup.processingMs)
            : 0;
          this._asrFinalMs = Math.max(0, this._now() - this._audioStreamEndSentAt - cleanupMs);
        }
        // A rotated gateway socket only saw audio after rotation; never let its
        // partial inline cleanup overwrite the full accumulated transcript.
        if (!this._hasRotated) {
          this._gatewayCleanupResult = serverContent.cleanup;
        }
        this._hasCompletedTurn = true;
        this._reopenedWithoutPartial = false;
        this._reopenedLoudFrames = 0;
        this._resolveGatewayCleanup();
        this._resolveTurnEnd();
      }

      // The server closes a turn on trailing silence, often before the hotkey is
      // released; that generationComplete already answers the final. Speech
      // (a loud frame or a new partial) reopens a turn, so a later stop waits again.
      if (serverContent.generationComplete) {
        if (this._audioStreamEndSentAt !== null && this._asrFinalMs === null) {
          this._asrFinalMs = Math.max(0, this._now() - this._audioStreamEndSentAt);
        }
        this._hasCompletedTurn = true;
        this._reopenedWithoutPartial = false;
        this._reopenedLoudFrames = 0;
        this._turnSpeechStartAt = null;
        this._turnSpeechEndAt = null;
        this._resetTurnSentenceAnchors();
        this._resolveTurnEnd();
      }
    } catch (err) {
      debugLogger.error("Gemini Live message parse error", { error: err.message });
    }
  }

  _markConnected() {
    if (this.isConnected) return;
    this.isConnected = true;
    this.isConnecting = false;
    this.connectedAt = this._now();
    clearTimeout(this.connectionTimeout);
    this.connectionTimeout = null;
    this.startKeepAlive();
    this._startMeetingSessionTimer();
    debugLogger.debug("Gemini Live setup complete", this._logContext({ model: this.currentModel }));
    // A dictation shorter than the handshake leaves every frame in the buffer,
    // and sendAudio never runs again to drain it.
    this.bufferingAudio = false;
    this._flushColdStartBuffer();
    if (this.pendingResolve) {
      this.pendingResolve();
      this.pendingResolve = null;
      this.pendingReject = null;
    }
  }

  // Direct Google Live sessions hard-cap at ~10 minutes (pre-empted at 8.5 min),
  // and Cloud Run gateway sockets hard-cap at 60 minutes (pre-empted at 55 min).
  // Request proactive renewal via ipcHandlers' overlapping reconnect path.
  _startMeetingSessionTimer() {
    clearTimeout(this._sessionTimer);
    this._sessionTimer = null;
    if (!this.meetingMode) return;
    this._sessionTimer = setTimeout(() => {
      this._emitProactiveSessionExpired();
    }, this._sessionMaxMs);
    this._sessionTimer.unref?.();
  }

  _emitProactiveSessionExpired() {
    if (this._sessionExpired || !this.isConnected || this.isDisconnecting) return;
    this._sessionExpired = true;
    debugLogger.debug(
      "Gemini Live meeting session approaching cap, requesting reconnect",
      this._logContext({ gateway: this._isGatewaySession, sessionMaxMs: this._sessionMaxMs })
    );
    this.onSessionExpired?.({ proactive: true });
  }

  // Google announces a planned disconnect (the session cap, maintenance) with a
  // goAway. The regional gateway renews its upstream sessions itself, so only a
  // direct socket acts on one: a dictation rotates at its next pause, and a
  // meeting asks ipcHandlers for its overlapping reconnect.
  _handleGoAway(goAway) {
    if (this._isGatewaySession) return;
    const timeLeftMs = parseDurationMs(goAway?.timeLeft);
    const deadline = this._now() + (timeLeftMs ?? 0);
    this._goAwayDeadline =
      this._goAwayDeadline === null ? deadline : Math.min(this._goAwayDeadline, deadline);
    debugLogger.info(
      "Gemini Live server announced a disconnect",
      this._logContext({ timeLeftMs, meetingMode: this.meetingMode })
    );
    if (this.meetingMode) this._emitProactiveSessionExpired();
  }

  // Only a BYOK dictation reconnects in place: a meeting reconnects through
  // ipcHandlers with its own audio replay, and a managed dictation keeps its
  // whole capture for the Cloud batch upload (failsOverStreamingSession). A
  // socket with no audio yet is an idle warm one, and a stop already under way
  // (audioStreamEnd sent, or its text already taken from a closing socket)
  // just hands over its text.
  _shouldRecoverDroppedSession() {
    return (
      !this.meetingMode &&
      this._connectOptions?.mode === "byok" &&
      this._audioStreamEndSentAt === null &&
      this._finalizedSnapshot === null &&
      (this.audioBytesSent > 0 || this.coldStartBufferSize > 0) &&
      this._droppedSessionRecoveries < MAX_DROPPED_SESSION_RECOVERIES
    );
  }

  // The dropped socket is already cleaned up; the rotation path keeps the text
  // (its open turn becomes a completed segment), buffers the audio spoken
  // meanwhile and opens a new session with the same key.
  _recoverDroppedSession(details) {
    this._droppedSessionRecoveries += 1;
    debugLogger.warn(
      "Gemini Live session dropped mid-dictation, reconnecting",
      this._logContext({ ...details, attempt: this._droppedSessionRecoveries })
    );
    void this._rotateBeforeSessionCap({ reason: "dropped" });
  }

  _rejectPending(error) {
    if (!this.pendingReject) return;
    this.pendingReject(error);
    this.pendingReject = null;
    this.pendingResolve = null;
  }

  _notifyConnectionLost(error) {
    if (this._connectionLossNotified) return;
    this._connectionLossNotified = true;
    if (this.onConnectionLost) {
      this.onConnectionLost(error);
    } else {
      this.onError?.(error);
    }
  }

  _resolveTurnEnd() {
    this._turnEnded = true;
    this._partialWaitResolve?.(false);
    this._partialWaitResolve = null;
    this._turnEndResolve?.();
    this._turnEndResolve = null;
  }

  _resolveGatewayCleanup() {
    this._gatewayCleanupResolve?.();
    this._gatewayCleanupResolve = null;
  }

  // A warm socket sits idle between dictations with no other liveness check; a
  // network path that dies silently leaves isConnected stuck true and the next
  // recording gets sent into a dead socket.
  startKeepAlive() {
    this.stopKeepAlive();
    const socket = this.ws;
    if (!socket) return;

    socket.isAlive = true;
    socket.on("pong", () => {
      socket.isAlive = true;
    });

    this.keepAliveInterval = setInterval(() => {
      if (socket !== this.ws || socket.readyState !== WebSocket.OPEN) {
        this.stopKeepAlive();
        return;
      }
      if (socket.isAlive === false) {
        debugLogger.debug("Gemini Live keep-alive missed pong, terminating stale connection");
        socket.terminate();
        return;
      }
      socket.isAlive = false;
      try {
        socket.ping();
      } catch (err) {
        debugLogger.debug("Gemini Live keep-alive ping failed", { error: err.message });
        socket.terminate();
      }
    }, KEEPALIVE_INTERVAL_MS);
  }

  stopKeepAlive() {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
  }

  _rotateGatewaySocket() {
    return this._rotateBeforeSessionCap();
  }

  _rotateBeforeSessionCap({ reason = "session-cap" } = {}) {
    if (this.isRotating || this.isDisconnecting || !this._connectOptions) {
      return this._rotationPromise;
    }
    const opts = this._connectOptions;
    if (opts.mode !== "byok" && !opts.refreshToken) return null;
    this.isRotating = true;
    this._hasRotated = true;
    this._expectGatewayCleanup = false;
    this._gatewayCleanupResult = null;
    this.bufferingAudio = true;
    const run = (async () => {
      try {
        if (this.ws?.readyState === WebSocket.OPEN && (!this._turnEnded || this.openTurnPartial)) {
          this.finalize({ skipCleanup: true });
          if (!this._turnEnded) await this._awaitTurnEnd();
        }
        const openTail = this._openTurnText();
        if (openTail) {
          this.completedSegments.push(openTail);
          this.openTurnPartial = "";
        }
        this._resetTurnSentenceAnchors();
        this.cleanup();
        if (this.isDisconnecting) return;
        this.bufferingAudio = true;
        const initialGateway = resolveGatewayEndpoint(opts);
        let nextCreds = {
          token: opts.token,
          gatewayUrl: initialGateway,
          websocketUrl: initialGateway,
          expectCleanup: false,
        };
        if (opts.mode !== "byok" && opts.refreshToken) {
          const refreshed = await opts.refreshToken({ rotated: true });
          if (this.isDisconnecting) {
            this.bufferingAudio = false;
            return;
          }
          if (refreshed && typeof refreshed === "object") {
            const refreshedGateway = resolveGatewayEndpoint(refreshed);
            nextCreds = {
              token: refreshed.token,
              gatewayUrl: refreshedGateway,
              websocketUrl: refreshedGateway,
              resolvedModel: refreshed.model,
              expectCleanup: false,
              targetLanguage:
                typeof refreshed.targetLanguage === "string" ? refreshed.targetLanguage : undefined,
              omitLanguage:
                typeof refreshed.omitLanguage === "boolean" ? refreshed.omitLanguage : undefined,
            };
          } else {
            nextCreds = {
              token: refreshed,
              gatewayUrl: undefined,
              websocketUrl: undefined,
              resolvedModel: undefined,
              expectCleanup: false,
              targetLanguage: undefined,
              omitLanguage: undefined,
            };
          }
        }
        await this.connect({
          ...opts,
          ...nextCreds,
          expectCleanup: false,
          preserveTranscript: true,
        });
      } catch (err) {
        if (!this.isDisconnecting) {
          debugLogger.warn("Gemini Live session rotation failed", {
            error: err.message,
            reason,
          });
          if (!this.meetingMode) this.onSessionEnd?.({ text: this.getFullTranscript() });
          this._notifyConnectionLost(err);
        }
      } finally {
        this.isRotating = false;
        if (this._rotationPromise === run) this._rotationPromise = null;
      }
    })();
    this._rotationPromise = run;
    return run;
  }

  _sendPcm16kWireFrame(pcm16kBuffer) {
    if (!pcm16kBuffer || pcm16kBuffer.length === 0) return;
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: {
            data: pcm16kBuffer.toString("base64"),
            mimeType: `audio/pcm;rate=${SAMPLE_RATE}`,
          },
        },
      })
    );
    this._lastClientMessageAt = this._now();
  }

  _sendAudioFrame(pcmBuffer, capturedAt = null) {
    if (!pcmBuffer || pcmBuffer.length === 0) return;
    const frameDurationMs = (pcmBuffer.length / (this.inputSampleRate * 2)) * 1000;
    const effectiveCapturedAt = capturedAt ?? this._now();
    if (this.meetingMode && this.captureClock) {
      this.captureClock.append(pcmBuffer, effectiveCapturedAt);
    }
    if (this.sessionStartedAt === null) {
      this.sessionStartedAt = this.captureClock?.firstSampleAt ?? effectiveCapturedAt;
    }
    this.audioBytesSent += pcmBuffer.length;
    const speechThreshold = this.meetingMode
      ? this.streamLabel === "system"
        ? SYSTEM_TURN_REOPEN_RMS
        : MEETING_MIC_TURN_REOPEN_RMS
      : TURN_REOPEN_RMS;
    if (computePcm16Rms(pcmBuffer) >= speechThreshold) {
      this._consecutiveSilentAudioMs = 0;
      if (this._turnSpeechStartAt === null || this._turnSpeechStartStale) {
        this._turnSpeechStartAt = effectiveCapturedAt;
        this._turnSpeechStartStale = false;
      }
      this._turnSpeechEndAt = Math.round(effectiveCapturedAt + frameDurationMs);
      if (this._turnEnded) {
        this._turnEnded = false;
        this._reopenedLoudFrames = 1;
        this._reopenedWithoutPartial = this._hasCompletedTurn && !this.openTurnPartial;
      } else if (this._reopenedWithoutPartial) {
        this._reopenedLoudFrames += 1;
        // 3+ speech-level frames (>=150ms) indicate real post-pause words rather
        // than a 1-2 frame mechanical key-up click, so keep the full turn budget.
        if (this._reopenedLoudFrames >= 3) {
          this._reopenedWithoutPartial = false;
        }
      }
    } else if (this.meetingMode && !this.openTurnPartial && this._turnSpeechStartAt !== null) {
      this._consecutiveSilentAudioMs += frameDurationMs;
      if (this._consecutiveSilentAudioMs >= 1500) {
        this._turnSpeechStartStale = true;
      }
    }
    const outbound = this._resampler ? this._resampler.process(pcmBuffer) : pcmBuffer;
    this._sendPcm16kWireFrame(outbound);
  }

  sendAudio(pcmBuffer, capturedAt = null) {
    // The capture worklet ends its stream with a "flushed" string sentinel;
    // only s16 PCM (even byte length) is audio, and only audioStreamEnd closes
    // a Gemini turn.
    if (!pcmBuffer || pcmBuffer.length % 2 !== 0 || this.isDisconnecting) return false;
    const timestamp =
      typeof capturedAt === "number" ? capturedAt : (capturedAt?.capturedAt ?? null);

    if (this.ws?.readyState !== WebSocket.OPEN || !this.isConnected || this.isRotating) {
      if (
        pcmBuffer.length > 0 &&
        this.bufferingAudio &&
        this.coldStartBufferSize < this._coldStartBufferMax()
      ) {
        const copy = Buffer.from(pcmBuffer);
        this.coldStartBuffer.push({ buffer: copy, capturedAt: timestamp });
        this.coldStartBufferSize += copy.length;
      }
      return false;
    }

    if (pcmBuffer.length === 0) {
      this._flushColdStartBuffer();
      return true;
    }

    if (this.meetingMode) {
      if (
        !this._sessionExpired &&
        this.connectedAt !== null &&
        this._now() - this.connectedAt >= this._sessionMaxMs
      ) {
        this._emitProactiveSessionExpired();
      }
    } else {
      // Rotate on a natural pause past 8.5 min, or force-rotate at 9.5 min before
      // Google/gateway's ~10 minute hard cap disconnects mid-dictation. A goAway
      // moves both earlier: the next pause, or just before its timeLeft ends.
      const now = this._now();
      const socketAgeMs = this.connectedAt !== null ? now - this.connectedAt : 0;
      const goAwayPending = this._goAwayDeadline !== null;
      const shouldRotateOnPause =
        (socketAgeMs >= SESSION_ROTATE_AGE_MS || goAwayPending) &&
        this._turnEnded &&
        !this.openTurnPartial &&
        computePcm16Rms(pcmBuffer) < TURN_REOPEN_RMS;
      const shouldForceRotate =
        socketAgeMs >= SESSION_FORCE_ROTATE_AGE_MS ||
        (goAwayPending && now >= this._goAwayDeadline - GO_AWAY_FORCE_ROTATE_LEAD_MS);
      if (shouldRotateOnPause || shouldForceRotate) {
        if (this.coldStartBufferSize < this._coldStartBufferMax()) {
          const copy = Buffer.from(pcmBuffer);
          this.coldStartBuffer.push({ buffer: copy, capturedAt: timestamp });
          this.coldStartBufferSize += copy.length;
        }
        void this._rotateBeforeSessionCap();
        return false;
      }
    }

    this._flushColdStartBuffer();
    this._sendAudioFrame(pcmBuffer, timestamp);
    return true;
  }

  _flushColdStartBuffer() {
    if (this.coldStartBuffer.length === 0) return;
    debugLogger.debug(
      "Gemini Live flushing cold-start buffer",
      this._logContext({
        chunks: this.coldStartBuffer.length,
        bytes: this.coldStartBufferSize,
      })
    );
    for (const entry of this.coldStartBuffer) {
      if (Buffer.isBuffer(entry)) {
        this._sendAudioFrame(entry, null);
      } else {
        this._sendAudioFrame(entry.buffer, entry.capturedAt ?? null);
      }
    }
    this.coldStartBuffer = [];
    this.coldStartBufferSize = 0;
  }

  // Gemini has no mid-stream finalize: audioStreamEnd ends the turn, and the
  // server answers with the final transcript.
  finalize({ skipCleanup = false } = {}) {
    if (this.ws?.readyState !== WebSocket.OPEN || this._audioStreamEndSentAt !== null) return false;
    if (this._resampler) {
      this._sendPcm16kWireFrame(this._resampler.flush());
    }
    this._audioStreamEndSentAt = this._now();
    if (this._turnEnded && !this.openTurnPartial) {
      this._asrFinalMs = 0;
    }
    const sendSkipCleanup = Boolean(skipCleanup && this._isGatewaySession);
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audioStreamEnd: true,
          ...(sendSkipCleanup ? { skipCleanup: true } : {}),
        },
      })
    );
    debugLogger.debug(
      "Gemini Live audioStreamEnd sent",
      this._logContext({
        audioBytesSent: this.audioBytesSent,
        skipCleanup: sendSkipCleanup,
      })
    );
    return true;
  }

  async finalizeAndWait() {
    if (this._finalizedSnapshot) return this._finalizedSnapshot;
    if (this._rotationPromise) {
      await this._rotationPromise;
    }
    if (!this.ws) {
      return { text: this.getFullTranscript(), asrFinalMs: 0, cleanup: null };
    }
    if (this.ws.readyState === WebSocket.OPEN && this.isConnected) {
      this._flushColdStartBuffer();
    }
    if (this.ws.readyState === WebSocket.OPEN && this.audioBytesSent > 0) {
      this.finalize();
      if (!this._turnEnded) await this._awaitTurnEnd();
      if (this._asrFinalMs === null && this._audioStreamEndSentAt !== null) {
        this._asrFinalMs = Math.max(0, this._now() - this._audioStreamEndSentAt);
      }
      if (this._expectGatewayCleanup && !this._gatewayCleanupResult && this.getFullTranscript()) {
        await this._awaitGatewayCleanup();
      }
    }
    if (this.meetingMode) this._emitOpenTurnTail();
    this._finalizedSnapshot = {
      text: this.getFullTranscript(),
      asrFinalMs: this._asrFinalMs ?? 0,
      cleanup: this._hasRotated ? null : this._gatewayCleanupResult,
    };
    return this._finalizedSnapshot;
  }

  disconnect(options = {}) {
    this._connectGeneration += 1;
    if (this._disconnectPromise) {
      if (options.commit === false) {
        if (this.pendingReject) {
          this._rejectPending(new Error("Realtime connection cancelled"));
        }
        this._resolveTurnEnd();
        this._resolveGatewayCleanup();
        this.cleanup();
      }
      return this._disconnectPromise;
    }
    this._disconnectPromise = this._finishDisconnect(options).finally(() => {
      this._disconnectPromise = null;
    });
    return this._disconnectPromise;
  }

  async _finishDisconnect({ commit = true } = {}) {
    debugLogger.debug("Gemini Live disconnect", {
      audioBytesSent: this.audioBytesSent,
      segments: this.completedSegments.length,
      textLength: this.getFullTranscript().length,
      readyState: this.ws?.readyState,
    });

    if (!this.ws && !this._rotationPromise) {
      if (this.pendingReject) {
        this._rejectPending(new Error("Realtime connection cancelled"));
      }
      return this._takeTranscript();
    }

    if (commit && !this._finalizedSnapshot) {
      await this.finalizeAndWait();
    }

    this.isDisconnecting = true;
    if (!commit && this._rotationPromise) {
      if (this.pendingReject) {
        this._rejectPending(new Error("Realtime connection cancelled"));
      }
      await this._rotationPromise;
    }

    const result = this._takeTranscript();
    if (this.pendingReject) {
      this._rejectPending(new Error("Realtime connection cancelled"));
    }
    this.cleanup();
    this.isDisconnecting = false;
    return result;
  }

  async _awaitTurnEnd() {
    const budgetMs = this._isGatewaySession ? GATEWAY_DISCONNECT_TIMEOUT_MS : DISCONNECT_TIMEOUT_MS;
    const remaining = budgetMs - (this._now() - this._audioStreamEndSentAt);
    if (remaining <= 0) return;

    // When a turn already finalized on trailing silence and a brief click/breath
    // reopened _turnEnded with no partial yet, wait at most 450ms unless a new
    // partial arrives proving real speech is still decoding.
    const shouldShortProbe =
      !this.openTurnPartial &&
      (this._reopenedWithoutPartial ||
        (this.meetingMode && !this._isGatewaySession && this._consecutiveSilentAudioMs >= 600));
    if (shouldShortProbe) {
      const shortBudget = Math.min(
        remaining,
        this._reopenedWithoutPartial ? REOPENED_SILENT_TURN_TIMEOUT_MS : 800
      );
      let shortTimer;
      const sawPartial = await Promise.race([
        new Promise((resolve) => {
          this._partialWaitResolve = resolve;
        }),
        new Promise((resolve) => {
          shortTimer = setTimeout(() => resolve(false), shortBudget);
        }),
      ]);
      clearTimeout(shortTimer);
      this._partialWaitResolve = null;
      if (this._turnEnded || !sawPartial) {
        return;
      }
    }

    const leftAfterProbe = budgetMs - (this._now() - this._audioStreamEndSentAt);
    if (leftAfterProbe <= 0 || this._turnEnded) return;

    let timeoutId;
    await Promise.race([
      new Promise((resolve) => {
        this._turnEndResolve = resolve;
      }),
      new Promise((resolve) => {
        timeoutId = setTimeout(() => {
          debugLogger.debug("Gemini Live final transcript timeout, using accumulated text");
          resolve();
        }, leftAfterProbe);
      }),
    ]);
    clearTimeout(timeoutId);
    this._turnEndResolve = null;
  }

  async _awaitGatewayCleanup() {
    if (this._gatewayCleanupResult || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    let timeoutId;
    await Promise.race([
      new Promise((resolve) => {
        this._gatewayCleanupResolve = resolve;
      }),
      new Promise((resolve) => {
        timeoutId = setTimeout(() => {
          debugLogger.debug("Gemini gateway inline cleanup timed out, falling back");
          resolve();
        }, GATEWAY_CLEANUP_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timeoutId);
    this._gatewayCleanupResolve = null;
  }

  _takeTranscript() {
    const snapshot = this._finalizedSnapshot;
    const openTurnLength = this._openTurnText().length;
    if (openTurnLength) {
      debugLogger.debug("Gemini Live last turn was never finalized", { openTurnLength });
    }
    const text = snapshot?.text ?? this.getFullTranscript();
    this.completedSegments = [];
    this.openTurnPartial = "";
    this._resetTurnSentenceAnchors();
    this._finalizedSnapshot = null;
    this._gatewayCleanupResult = null;
    return { text };
  }

  cleanup() {
    clearTimeout(this.connectionTimeout);
    this.connectionTimeout = null;
    clearTimeout(this._sessionTimer);
    this._sessionTimer = null;
    this.stopKeepAlive();
    this._resampler?.reset();

    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    this.isConnected = false;
    this.isConnecting = false;
    this.connectedAt = null;
    this.bufferingAudio = false;
  }

  getStatus() {
    return { isConnected: this.isConnected, isConnecting: this.isConnecting };
  }
}

module.exports = {
  GeminiLiveStreaming,
  buildGeminiLiveUrl,
  closeFrameError,
  isAllowedGeminiGatewayUrl,
  GEMINI_LIVE_MODEL,
  GEMINI_GATEWAY_PROTOCOL,
  MAX_CUSTOM_VOCABULARY,
  MAX_MEETING_COMPLETED_SEGMENTS,
  MAX_WARM_SOCKET_AGE_MS,
  SESSION_ROTATE_AGE_MS,
  SESSION_FORCE_ROTATE_AGE_MS,
  GATEWAY_MEETING_PREEMPT_MS,
  LIVE_CLIENT_INACTIVITY_TIMEOUT_MS,
  DIRECT_WARM_SOCKET_IDLE_MS,
  GO_AWAY_FORCE_ROTATE_LEAD_MS,
  MAX_DROPPED_SESSION_RECOVERIES,
  ROTATION_BUFFER_SECONDS,
  resolveGeminiLiveModel,
};
