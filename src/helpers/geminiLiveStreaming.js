const WebSocket = require("ws");
const debugLogger = require("./debugLogger");
const { computePcm16Rms } = require("../utils/audioUtils");
const { createMeetingCaptureClock } = require("./meetingCaptureClock");
const { PcmResampler } = require("./pcmResampler.js");
const { findSentenceBoundaries, endsWithSentence } = require("./sentenceBoundaries.js");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner.js");
const { getRegistryData } = require("../models/registryData.js");
const {
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
} = require("./streamingCloseError");

const SAMPLE_RATE = 16000;
const WEBSOCKET_TIMEOUT_MS = 15000;
// Budget for an in-flight turn finalization after audioStreamEnd.
const DISCONNECT_TIMEOUT_MS = 3000;
// Smart mode rewrites and formats the utterance on turn end, so allow a bit
// more headroom when waiting on an unfinalized turn (no extra cost on early finish).
const SMART_DISCONNECT_TIMEOUT_MS = 5000;
// When a turn already completed on trailing silence and a transient click/breath
// reopens _turnEnded without producing any speech partial, stop waiting early
// instead of stalling for the full 3s ceiling.
const REOPENED_SILENT_TURN_TIMEOUT_MS = 450;
const KEEPALIVE_INTERVAL_MS = 15000;
const COLD_START_BUFFER_SECONDS = 3;
// A rotation drains the open turn, then mints and redials before audio flows again.
const ROTATION_BUFFER_SECONDS = 10;
// Meeting mode emits each final segment directly; cap retained turns to ~one
// upstream session's worth for interim-prefix stripping so multi-hour meetings stay O(1).
const MAX_MEETING_COMPLETED_SEGMENTS = 300;
// Google closes a session after 120s without audio (code 1008, no goAway, and
// WebSocket pings don't reset it), so a warm socket is reused for 90s at most.
const MAX_WARM_SOCKET_AGE_MS = 90 * 1000;
// Gemini Live hard-caps sessions at ~10 minutes with no resumption handle.
// Rotate on a quiet boundary past 8.5 minutes, and force-rotate at 9.5 minutes
// even without a pause so active speech isn't cut.
const SESSION_ROTATE_AGE_MS = 8.5 * 60 * 1000;
const SESSION_FORCE_ROTATE_AGE_MS = 9.5 * 60 * 1000;
// Left of a goAway's notice when speech never paused: room to drain the open turn.
const GO_AWAY_ROTATE_MARGIN_MS = 5000;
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

function resolveGeminiLiveTranscriptionMode({ geminiMode, meetingMode } = {}) {
  return !meetingMode && geminiMode === "smart" ? "SMART" : "VERBATIM";
}

function resolveGeminiLiveModel({ model } = {}) {
  if (typeof model !== "string") return GEMINI_LIVE_MODEL;
  const selected = model.trim();
  const registered = getRegistryData()
    .transcriptionProviders.find((provider) => provider.id === "gemini")
    ?.models.some((entry) => entry.id === selected && entry.streaming);
  // Keep legacy Gemini IDs usable; new IDs are scoped to the catalog.
  return registered || selected.startsWith("gemini-") ? selected : GEMINI_LIVE_MODEL;
}

const WS_BASE = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage";

// The user's own API key opens the Live socket directly.
function buildGeminiLiveUrl({ token } = {}) {
  return `${WS_BASE}.v1beta.GenerativeService.BidiGenerateContent?key=${token}`;
}

const AUTH_EXPIRED_REASON_RE = /token|auth|expired|replay|unauthorized|used too many/i;

function closeFrameError(code, reason = "") {
  const reasonText = typeof reason === "string" ? reason.trim() : "";
  if (code === 1011) {
    // Only classify 1011 as AUTH_EXPIRED when the reason indicates a token/auth
    // issue (or is empty); other server errors are transient retries.
    const isAuthClose = AUTH_EXPIRED_REASON_RE.test(reasonText) || !reasonText;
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
    return Object.assign(new Error("Invalid Gemini API key. Check your key in Settings."), {
      code: "INVALID_KEY",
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
    this._smartMode = false;
    this._smartSegmentOffset = 0;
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
    this._generationCompletedThisTurn = false;
    this._hasCompletedTurn = false;
    this._reopenedWithoutPartial = false;
    this._reopenedLoudFrames = 0;
    this._turnEndResolve = null;
    this._partialWaitResolve = null;
    this._rotationPromise = null;
    this._rotationGeneration = 0;
    this._goAwayAt = null;
    this._connectOptions = null;
    this._finalizedSnapshot = null;
    this._disconnectPromise = null;
    this._connectGeneration = 0;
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

  _bufferAudio(pcmBuffer, capturedAt) {
    if (this.coldStartBufferSize >= this._coldStartBufferMax()) return false;
    const copy = Buffer.from(pcmBuffer);
    this.coldStartBuffer.push({ buffer: copy, capturedAt });
    this.coldStartBufferSize += copy.length;
    return true;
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

  isWarmReusable(maxAgeMs = MAX_WARM_SOCKET_AGE_MS) {
    if (!this.isConnected || this.connectedAt === null || this._goAwayAt !== null) return false;
    return this._now() - this.connectedAt < maxAgeMs;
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
  // In meeting mode, a session rotation resets the server's turn list, so any
  // contiguous suffix of completedSegments up to the latest turn is stripped.
  _openTurnText() {
    let text = this.openTurnPartial;
    if (this._smartMode) {
      // SMART mode finalizes rewritten text while interim partials remain literal
      // per-turn speech, so verbatim prefix stripping against completedSegments does not apply.
      return text.trim();
    }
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

  _buildSetupMessage(options = {}) {
    const { model, geminiMode, language, keyterms } = options;
    const customVocabulary = (keyterms || [])
      .map((term) => String(term).trim())
      .filter(Boolean)
      .slice(-MAX_CUSTOM_VOCABULARY);
    const isMeeting = Boolean(options.meetingMode ?? this.meetingMode);
    const inputAudioTranscription = {
      mode: resolveGeminiLiveTranscriptionMode({ geminiMode, meetingMode: isMeeting }),
    };
    // `languageCodes` on its own costs punctuation and sentence casing, and an
    // invalid locale is accepted silently — only ever send a language the user
    // picked explicitly ("auto" is stripped upstream).
    const effectiveLanguage = language && language !== "auto" ? language : null;
    if (effectiveLanguage) inputAudioTranscription.languageCodes = [effectiveLanguage];
    if (customVocabulary.length) inputAudioTranscription.customVocabulary = customVocabulary;

    return {
      setup: {
        model: `models/${resolveGeminiLiveModel({ model })}`,
        generationConfig: { responseModalities: ["TEXT"] },
        inputAudioTranscription,
      },
    };
  }

  buildSetupMessage(options = {}) {
    return this._buildSetupMessage(options);
  }

  async connect(options = {}) {
    const { token } = options;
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
    this._smartMode =
      resolveGeminiLiveTranscriptionMode({
        geminiMode: options.geminiMode,
        meetingMode: this.meetingMode,
      }) === "SMART";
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
      this._smartSegmentOffset = 0;
      this.openTurnPartial = "";
      this.audioBytesSent = 0;
      this.sessionStartedAt = null;
      this.captureClock = this.meetingMode
        ? createMeetingCaptureClock(() => (this.inputSampleRate * 2) / 1000)
        : null;
    } else if (this._smartMode) {
      // A rotated Smart socket starts with empty server-side context, so keep
      // pre-rotation segments fixed and only replace turns produced by this socket.
      this._smartSegmentOffset = this.completedSegments.length;
    }
    this.currentModel = resolveGeminiLiveModel(options);
    this._sessionMaxMs = options.sessionMaxMs ?? SESSION_ROTATE_AGE_MS;
    this._connectionLossNotified = false;
    this._sessionExpired = false;
    this._turnSpeechStartAt = null;
    this._turnSpeechEndAt = null;
    this._resetTurnSentenceAnchors();
    this._turnSpeechStartStale = false;
    this._consecutiveSilentAudioMs = 0;
    this._audioStreamEndSentAt = null;
    this._asrFinalMs = null;
    this._turnEnded = false;
    this._generationCompletedThisTurn = false;
    this._hasCompletedTurn = false;
    this._reopenedWithoutPartial = false;
    this._reopenedLoudFrames = 0;
    this._finalizedSnapshot = null;
    this._connectOptions = options;

    await this._openSocket(options);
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
    debugLogger.debug(
      "Gemini Live connecting",
      this._logContext({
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

      const socket = new WebSocket(url);
      this.ws = socket;

      socket.on("open", () => {
        if (this.ws !== socket) return;
        // Audio sent before setupComplete is discarded by the server, so the
        // setup message is the only thing that goes out on open.
        socket.send(JSON.stringify(this._buildSetupMessage(options)));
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
        if (wasActive && this.isRotating) {
          this._failRotation(taggedError);
          return;
        }
        this.cleanup();
        this._rejectPending(taggedError);
        if (wasActive && !this.isDisconnecting && !this.isRotating) {
          this._notifyConnectionLost(taggedError);
        } else if (!this.isDisconnecting && !this.isRotating) {
          this.onError?.(taggedError);
        }
      });

      socket.on("close", (code, reason) => {
        if (this.ws !== socket) return;
        const wasActive = this.isConnected;
        const reasonText = reason?.toString() || "";
        const endedRecording =
          wasActive && !this.isDisconnecting && !this.isRotating && this.audioBytesSent > 0;
        debugLogger[endedRecording ? "warn" : "debug"](
          "Gemini Live WebSocket closed",
          this._logContext({
            code,
            reason: reasonText,
            wasActive,
            socketAgeMs: this.connectedAt !== null ? this._now() - this.connectedAt : null,
            audioBytesSent: this.audioBytesSent,
          })
        );
        // The outgoing socket died before it finished its last turn.
        if (wasActive && this.isRotating) {
          this._failRotation(new Error(`Connection lost (code: ${code})`));
          return;
        }
        this._resolveTurnEnd();
        this.cleanup();
        if (!wasActive) {
          this._rejectPending(closeFrameError(code, reasonText));
        } else if (!this.isDisconnecting && !this.isRotating) {
          if (this.meetingMode) this._emitOpenTurnTail();
          // A session killed mid-dictation (the ~10 minute cap, a dead network)
          // is not redialed: audio already sent to it has no acknowledgement, so
          // a new session would leave a silent gap. The caller hears of the loss
          // and transcribes the whole recording, with this text as what is left
          // if that fails.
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
  // generationComplete, turnComplete}`.
  handleMessage(data) {
    try {
      const message = JSON.parse(data.toString());

      if (message.setupComplete) {
        this._markConnected();
      }

      if (message.goAway) {
        const { timeLeft } = message.goAway;
        debugLogger.debug("Gemini Live received goAway", this._logContext({ timeLeft }));
        if (this.meetingMode) {
          this._emitProactiveSessionExpired();
        } else {
          // sendAudio rotates at the next pause, or before this runs out.
          this._goAwayAt = this._now() + (Number.parseFloat(timeLeft) * 1000 || 0);
        }
      }

      const serverContent = message.serverContent;
      if (!serverContent) return;

      // Partials are revised, not appended to ("The quick brown" becomes
      // "the quick brown fox"), so consumers must replace the whole string.
      const partial = serverContent.interimInputTranscription?.text;
      if (partial) {
        this._turnEnded = false;
        this._generationCompletedThisTurn = false;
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

      const hasInputTranscription =
        serverContent.inputTranscription != null &&
        typeof serverContent.inputTranscription === "object";
      const final =
        hasInputTranscription && typeof serverContent.inputTranscription.text === "string"
          ? serverContent.inputTranscription.text.trim()
          : "";
      // In SMART mode, inputTranscription carries the complete cumulative session
      // transcript (replacing prior turns on this socket), and an unset/empty text
      // clears the current socket's buffer (e.g. after a "Delete everything" edit).
      const isSmartFinal = this._smartMode && !this.meetingMode;
      if (isSmartFinal ? hasInputTranscription : Boolean(final)) {
        this._generationCompletedThisTurn = false;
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
        if (isSmartFinal) {
          this.completedSegments.length = this._smartSegmentOffset;
          if (final) this.completedSegments.push(final);
        } else {
          this.completedSegments.push(final);
        }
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

      // The server closes a turn on trailing silence, often before the hotkey is
      // released; that generationComplete already answers the final. In SMART mode,
      // some turns end with turnComplete instead; ignore a single trailing
      // turnComplete after generationComplete so it cannot close a reopened turn.
      const isTrailingDuplicateTurnComplete =
        this._smartMode &&
        !this.meetingMode &&
        !serverContent.generationComplete &&
        Boolean(serverContent.turnComplete) &&
        this._generationCompletedThisTurn;
      if (isTrailingDuplicateTurnComplete) {
        this._generationCompletedThisTurn = false;
      }
      const isSmartTurnComplete =
        this._smartMode &&
        !this.meetingMode &&
        Boolean(serverContent.turnComplete) &&
        !isTrailingDuplicateTurnComplete;
      if (serverContent.generationComplete || isSmartTurnComplete) {
        if (serverContent.generationComplete) {
          this._generationCompletedThisTurn = !serverContent.turnComplete;
        }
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

  // Google Live sessions hard-cap at ~10 minutes (pre-empted at 8.5 min).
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
      this._logContext({ sessionMaxMs: this._sessionMaxMs })
    );
    this.onSessionExpired?.({ proactive: true });
  }

  _rejectPending(error) {
    if (!this.pendingReject) return;
    this.pendingReject(error);
    this.pendingReject = null;
    this.pendingResolve = null;
  }

  get connectionLost() {
    return this._connectionLossNotified;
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
    this.keepAliveInterval.unref?.();
  }

  stopKeepAlive() {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
  }

  _rotateBeforeSessionCap() {
    if (this.isRotating || this.isDisconnecting || !this._connectOptions) {
      return this._rotationPromise;
    }
    const opts = this._connectOptions;
    const generation = ++this._rotationGeneration;
    const abandoned = () => generation !== this._rotationGeneration;
    this.isRotating = true;
    this.bufferingAudio = true;
    const run = (async () => {
      try {
        if (this.ws?.readyState === WebSocket.OPEN && (!this._turnEnded || this.openTurnPartial)) {
          this.finalize();
          if (!this._turnEnded) await this._awaitTurnEnd();
          if (abandoned()) return;
        }
        const openTail = this._openTurnText();
        if (openTail) {
          this.completedSegments.push(openTail);
          this.openTurnPartial = "";
        }
        this._resetTurnSentenceAnchors();
        this.cleanup();
        this.bufferingAudio = true;
        await this.connect({ ...opts, preserveTranscript: true });
      } catch (err) {
        if (!abandoned()) this._failRotation(err);
      } finally {
        if (generation === this._rotationGeneration) {
          this.isRotating = false;
          this._rotationPromise = null;
        }
      }
    })();
    this._rotationPromise = run;
    return run;
  }

  // Gives up a rotation in flight, so nothing it still awaits can open a socket
  // for a recording that has ended.
  _abandonRotation() {
    this._rotationGeneration += 1;
    this._connectGeneration += 1;
    this._rotationPromise = null;
    this.isRotating = false;
    this._rejectPending(new Error("Realtime connection cancelled"));
    this._resolveTurnEnd();
    this.cleanup();
  }

  _failRotation(error) {
    debugLogger.warn("Gemini Live proactive session rotation failed", { error: error.message });
    this._abandonRotation();
    this._notifyConnectionLost(error);
  }

  // A stop can't wait out a slow mint and redial. Past the budget a final gets,
  // the loss is reported and the caller transcribes the whole recording.
  async _settleRotationForStop() {
    const generation = this._rotationGeneration;
    let timeoutId;
    await Promise.race([
      this._rotationPromise,
      new Promise((resolve) => {
        timeoutId = setTimeout(resolve, DISCONNECT_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timeoutId);
    if (this.isRotating && generation === this._rotationGeneration) {
      this._failRotation(new Error("Session rotation did not finish in time"));
    }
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
        !this._bufferAudio(pcmBuffer, timestamp) &&
        this.isRotating
      ) {
        this._failRotation(new Error("Session rotation outlasted its audio buffer"));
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
      // Google's ~10 minute hard cap disconnects mid-dictation.
      // A goAway asks for the same, sooner.
      const now = this._now();
      const socketAgeMs = this.connectedAt !== null ? now - this.connectedAt : 0;
      const goAwayAt = this._goAwayAt ?? Infinity;
      const shouldRotateOnPause =
        (socketAgeMs >= SESSION_ROTATE_AGE_MS || goAwayAt !== Infinity) &&
        this._turnEnded &&
        !this.openTurnPartial &&
        computePcm16Rms(pcmBuffer) < TURN_REOPEN_RMS;
      const shouldForceRotate =
        socketAgeMs >= SESSION_FORCE_ROTATE_AGE_MS || now >= goAwayAt - GO_AWAY_ROTATE_MARGIN_MS;
      if (shouldRotateOnPause || shouldForceRotate) {
        this._bufferAudio(pcmBuffer, timestamp);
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
  finalize() {
    if (this.ws?.readyState !== WebSocket.OPEN || this._audioStreamEndSentAt !== null) return false;
    if (this._resampler) {
      this._sendPcm16kWireFrame(this._resampler.flush());
    }
    this._audioStreamEndSentAt = this._now();
    this._generationCompletedThisTurn = false;
    if (this._turnEnded && !this.openTurnPartial) {
      this._asrFinalMs = 0;
    }
    this.ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } }));
    debugLogger.debug(
      "Gemini Live audioStreamEnd sent",
      this._logContext({ audioBytesSent: this.audioBytesSent })
    );
    return true;
  }

  async finalizeAndWait() {
    if (this._finalizedSnapshot) return this._finalizedSnapshot;
    if (this._rotationPromise) await this._settleRotationForStop();
    if (!this.ws) {
      return { text: this.getFullTranscript(), asrFinalMs: 0 };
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
    }
    if (this.meetingMode) this._emitOpenTurnTail();
    this._finalizedSnapshot = {
      text: this.getFullTranscript(),
      asrFinalMs: this._asrFinalMs ?? 0,
    };
    return this._finalizedSnapshot;
  }

  disconnect(options = {}) {
    this._connectGeneration += 1;
    if (this._disconnectPromise) {
      if (options.commit === false) this._abandonRotation();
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
    if (this._rotationPromise) this._abandonRotation();

    const result = this._takeTranscript();
    if (this.pendingReject) {
      this._rejectPending(new Error("Realtime connection cancelled"));
    }
    this.cleanup();
    this.isDisconnecting = false;
    return result;
  }

  async _awaitTurnEnd() {
    const budgetMs = this._smartMode ? SMART_DISCONNECT_TIMEOUT_MS : DISCONNECT_TIMEOUT_MS;
    const remaining = budgetMs - (this._now() - this._audioStreamEndSentAt);
    if (remaining <= 0) return;

    // When a turn already finalized on trailing silence and a brief click/breath
    // reopened _turnEnded with no partial yet, wait at most 450ms unless a new
    // partial arrives proving real speech is still decoding.
    const shouldShortProbe =
      !this.openTurnPartial &&
      (this._reopenedWithoutPartial || (this.meetingMode && this._consecutiveSilentAudioMs >= 600));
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

  _takeTranscript() {
    const snapshot = this._finalizedSnapshot;
    const openTurnLength = this._openTurnText().length;
    if (openTurnLength) {
      debugLogger.debug("Gemini Live last turn was never finalized", { openTurnLength });
    }
    const text = snapshot?.text ?? this.getFullTranscript();
    this.completedSegments = [];
    this._smartSegmentOffset = 0;
    this.openTurnPartial = "";
    this._resetTurnSentenceAnchors();
    this._finalizedSnapshot = null;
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
    this._goAwayAt = null;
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
  GEMINI_LIVE_MODEL,
  MAX_CUSTOM_VOCABULARY,
  MAX_MEETING_COMPLETED_SEGMENTS,
  MAX_WARM_SOCKET_AGE_MS,
  SESSION_ROTATE_AGE_MS,
  SESSION_FORCE_ROTATE_AGE_MS,
  resolveGeminiLiveModel,
  resolveGeminiLiveTranscriptionMode,
};
