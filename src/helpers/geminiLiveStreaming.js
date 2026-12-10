const WebSocket = require("ws");
const debugLogger = require("./debugLogger");
const { computePcm16Rms } = require("../utils/audioUtils");
const { getRegistryData } = require("../models/registryData.js");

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
const COLD_START_BUFFER_MAX = 3 * SAMPLE_RATE * 2; // 3 seconds of 16-bit PCM
// Gemini Live hard-caps sessions at ~10 minutes with no resumption handle.
// Keep warm socket reuse short enough that a new dictation still gets >=5.5
// minutes before rotating, rotate on a quiet boundary past 8.5 minutes, and
// force-rotate at 9.5 minutes even without a pause so active speech isn't cut.
const MAX_WARM_SOCKET_AGE_MS = 3 * 60 * 1000;
const SESSION_ROTATE_AGE_MS = 8.5 * 60 * 1000;
const SESSION_FORCE_ROTATE_AGE_MS = 9.5 * 60 * 1000;
// Google documents a 1000-phrase ceiling but only promises quality up to 100.
// Desktop orders keyterms oldest-first with newest entries and snippet triggers
// last, so slicing from the tail preserves recent additions and triggers.
const MAX_CUSTOM_VOCABULARY = 100;
// Trailing room noise in dictation recordings measures 0.003-0.010 RMS while
// speech frames sit above ~0.0105, so only a frame at this level is a new
// utterance rather than the tail of a turn the server already closed.
const TURN_REOPEN_RMS = 0.012;
const GEMINI_LIVE_MODEL = "gemini-3.5-transcribe-live";
const GEMINI_GATEWAY_PROTOCOL = "openwhispr.gemini.v1";
const GATEWAY_TOKEN_PATTERN = /^[A-Za-z0-9._-]{16,4096}$/;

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
    host === "orukeet.gizmovoice.ai" ||
    host.endsWith(".gizmovoice.ai") ||
    host.endsWith(".openwhispr.com") ||
    (host.startsWith("openwhispr-gemini-stt-") && host.endsWith(".run.app"))
  );
}

function resolveGeminiLiveModel({ model, mode } = {}) {
  if (mode !== "byok" || typeof model !== "string") return GEMINI_LIVE_MODEL;
  const selected = model.trim();
  const registered = getRegistryData()
    .transcriptionProviders.find((provider) => provider.id === "gemini")
    ?.models.some((entry) => entry.id === selected && entry.streaming);
  // Keep legacy Gemini IDs usable; new IDs are scoped to the verified catalog.
  return registered || selected.startsWith("gemini-") ? selected : GEMINI_LIVE_MODEL;
}

const WS_BASE = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage";

// The two direct Live methods are auth-disjoint: BidiGenerateContent accepts
// only `key`, BidiGenerateContentConstrained only `access_token`. Regional GCP
// Cloud Run gateways take no credential in the URL and authenticate via the
// WebSocket subprotocol instead.
function buildGeminiLiveUrl({ mode, token, websocketUrl }) {
  if (mode !== "byok" && websocketUrl) {
    if (!isAllowedGeminiGatewayUrl(websocketUrl)) {
      throw new Error("Unsupported Gemini gateway endpoint");
    }
    return websocketUrl;
  }
  if (mode === "byok") {
    return `${WS_BASE}.v1beta.GenerativeService.BidiGenerateContent?key=${token}`;
  }
  return `${WS_BASE}.v1alpha.GenerativeService.BidiGenerateContentConstrained?access_token=${token}`;
}

function buildGatewayProtocols({ mode, token, websocketUrl }) {
  if (mode === "byok" || !websocketUrl) return undefined;
  if (!GATEWAY_TOKEN_PATTERN.test(String(token || ""))) {
    throw new Error("Invalid Gemini gateway session token");
  }
  return [GEMINI_GATEWAY_PROTOCOL, `auth.${token}`];
}

// Every Live failure arrives as a close frame after the upgrade succeeded (the
// socket's `error` event never carries them), and the server truncates close
// reasons to the 123-byte WebSocket limit — classify on the code alone; the
// reason is only logged by the close handler.
function closeFrameError(code) {
  if (code === 1011) {
    // "Token has been used too many times" / "Token has expired". The managed
    // tokens are single-use, so this is the one retryable auth failure; byok
    // re-handshakes with the same raw key and never sees it.
    return Object.assign(new Error("Gemini Live session token expired"), {
      code: "AUTH_EXPIRED",
    });
  }
  if (code === 1007 || code === 1008) {
    // 1007 is a malformed credential, 1008 one Google no longer knows (revoked
    // or deleted); neither is retryable, both are fixed in Settings.
    return Object.assign(new Error("Invalid Gemini API key. Check your key in Settings."), {
      code: "INVALID_KEY",
    });
  }
  return new Error(`Gemini Live closed before ready (code: ${code})`);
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
    this.onConnectionLost = null;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.connectionTimeout = null;
    this.keepAliveInterval = null;
    this.coldStartBuffer = [];
    this.coldStartBufferSize = 0;
    this.bufferingAudio = false;
    this.audioBytesSent = 0;
    this.currentModel = GEMINI_LIVE_MODEL;
    this._connectionLossNotified = false;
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
  }

  // Starts buffering audio before the socket exists, covering the token fetch
  // and the 350ms-1.4s handshake so sendAudio() doesn't drop the first words.
  beginConnecting() {
    this.bufferingAudio = true;
    this.coldStartBuffer = [];
    this.coldStartBufferSize = 0;
  }

  isWarmReusable(maxAgeMs = MAX_WARM_SOCKET_AGE_MS) {
    if (!this.isConnected || this.connectedAt === null) return false;
    return this._now() - this.connectedAt < maxAgeMs;
  }

  // A turn the server never finalized (it can go silent after audioStreamEnd)
  // exists only as its partial, so the transcript keeps it rather than losing
  // everything since the last pause.
  getFullTranscript() {
    return [...this.completedSegments, this._openTurnText()].filter(Boolean).join(" ");
  }

  // The partial sometimes restates the finalized turns first, run together
  // without spaces ("...October.Before then"); only what follows is new.
  _openTurnText() {
    let text = this.openTurnPartial;
    for (const segment of this.completedSegments) {
      const rest = text.trimStart();
      if (!rest.startsWith(segment)) break;
      text = rest.slice(segment.length);
    }
    return text.trim();
  }

  // Test seam: overridden to point at a loopback server.
  buildWebSocketUrl(options) {
    return buildGeminiLiveUrl(options);
  }

  buildSetupMessage({ model, mode, language, keyterms } = {}) {
    const customVocabulary = (keyterms || [])
      .map((term) => String(term).trim())
      .filter(Boolean)
      .slice(-MAX_CUSTOM_VOCABULARY);
    const inputAudioTranscription = { mode: "VERBATIM" };
    // `languageCodes` on its own costs punctuation and sentence casing, and an
    // invalid locale is accepted silently — only ever send a language the user
    // picked explicitly ("auto" is stripped upstream).
    if (language) inputAudioTranscription.languageCodes = [language];
    if (customVocabulary.length) inputAudioTranscription.customVocabulary = customVocabulary;

    return {
      setup: {
        model: `models/${resolveGeminiLiveModel({ model, mode })}`,
        generationConfig: { responseModalities: ["TEXT"] },
        inputAudioTranscription,
      },
    };
  }

  async connect(options = {}) {
    const { token, mode, refreshToken } = options;
    if (!token) {
      throw Object.assign(new Error("Gemini API key not configured. Add your key in Settings."), {
        code: "API_KEY_MISSING",
      });
    }

    if (this.isConnected || this.isConnecting) {
      debugLogger.debug("Gemini Live already connected/connecting");
      return;
    }

    if (!this.bufferingAudio) this.beginConnecting();
    if (!options.preserveTranscript) {
      this.completedSegments = [];
      this.openTurnPartial = "";
      this.audioBytesSent = 0;
      this._hasRotated = false;
    }
    this.currentModel =
      mode !== "byok" && typeof options.resolvedModel === "string" && options.resolvedModel.trim()
        ? options.resolvedModel.trim()
        : resolveGeminiLiveModel(options);
    this._isGatewaySession = Boolean(mode !== "byok" && options.websocketUrl);
    this._connectionLossNotified = false;
    this._audioStreamEndSentAt = null;
    this._asrFinalMs = null;
    this._turnEnded = false;
    this._hasCompletedTurn = false;
    this._reopenedWithoutPartial = false;
    this._reopenedLoudFrames = 0;
    this._expectGatewayCleanup = Boolean(
      !this._hasRotated && mode !== "byok" && options.websocketUrl && options.expectCleanup
    );
    this._gatewayCleanupResult = null;
    this._finalizedSnapshot = null;
    this._connectOptions = options;

    try {
      await this._openSocket(options);
    } catch (err) {
      if (err.code !== "AUTH_EXPIRED" || mode === "byok" || !refreshToken) throw err;
      debugLogger.debug("Gemini Live re-minting single-use token after 1011 close");
      this.bufferingAudio = true;
      const refreshed = await refreshToken();
      const nextPatch =
        refreshed && typeof refreshed === "object"
          ? {
              token: refreshed.token,
              websocketUrl: refreshed.websocketUrl,
              resolvedModel: refreshed.model,
              expectCleanup: Boolean(refreshed.cleanup),
            }
          : { token: refreshed };
      const nextOptions = { ...options, ...nextPatch };
      this._connectOptions = nextOptions;
      this._expectGatewayCleanup = Boolean(
        !this._hasRotated &&
        mode !== "byok" &&
        nextOptions.websocketUrl &&
        nextOptions.expectCleanup
      );
      await this._openSocket(nextOptions);
    }
  }

  _openSocket(options) {
    const url = this.buildWebSocketUrl(options);
    const protocols = buildGatewayProtocols(options);
    debugLogger.debug("Gemini Live connecting", {
      mode: options.mode === "byok" ? "byok" : "openwhispr",
      gateway: Boolean(options.websocketUrl && options.mode !== "byok"),
      model: this.currentModel,
    });

    return new Promise((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;

      this.isConnecting = true;
      this.connectionTimeout = setTimeout(() => {
        this.cleanup();
        reject(new Error("Gemini Live connection timeout"));
      }, WEBSOCKET_TIMEOUT_MS);

      const socket = protocols ? new WebSocket(url, protocols) : new WebSocket(url);
      this.ws = socket;

      socket.on("open", () => {
        if (this.ws !== socket) return;
        // Audio sent before setupComplete is discarded by the server, so the
        // setup message is the only thing that goes out on open.
        socket.send(JSON.stringify(this.buildSetupMessage(options)));
      });

      socket.on("message", (data) => {
        if (this.ws !== socket) return;
        this.handleMessage(data);
      });

      socket.on("error", (error) => {
        if (this.ws !== socket) return;
        const wasActive = this.isConnected;
        debugLogger.error("Gemini Live WebSocket error", { error: error.message });
        this.cleanup();
        this._rejectPending(error);
        if (wasActive && !this.isDisconnecting && !this.isRotating) {
          this._notifyConnectionLost(error);
        } else if (!this.isDisconnecting && !this.isRotating) {
          this.onError?.(error);
        }
      });

      socket.on("close", (code, reason) => {
        if (this.ws !== socket) return;
        const wasActive = this.isConnected;
        debugLogger.debug("Gemini Live WebSocket closed", {
          code,
          reason: reason?.toString() || "",
          wasActive,
        });
        this._resolveTurnEnd();
        this._resolveGatewayCleanup();
        this.cleanup();
        if (!wasActive) {
          this._rejectPending(closeFrameError(code));
        } else if (!this.isDisconnecting && !this.isRotating) {
          // A session killed mid-dictation (the ~10 minute cap, a dead network)
          // still hands over what it transcribed; there is no resumption handle
          // to reconnect with, so the caller finalizes with this text.
          this.onSessionEnd?.({ text: this.getFullTranscript() });
          this._notifyConnectionLost(new Error(`Connection lost (code: ${code})`));
        }
      });
    });
  }

  // The complete server vocabulary is `setupComplete` plus
  // `serverContent.{speechState, interimInputTranscription, inputTranscription,
  // generationComplete}` (plus `serverContent.cleanup` on our regional gateway).
  handleMessage(data) {
    try {
      const message = JSON.parse(data.toString());

      if (message.setupComplete) this._markConnected();

      const serverContent = message.serverContent;
      if (!serverContent) return;

      // Partials are revised, not appended to ("The quick brown" becomes
      // "the quick brown fox"), so consumers must replace the whole string.
      const partial = serverContent.interimInputTranscription?.text;
      if (partial) {
        this._turnEnded = false;
        this._reopenedWithoutPartial = false;
        this._reopenedLoudFrames = 0;
        this.openTurnPartial = partial;
        this._partialWaitResolve?.(true);
        this._partialWaitResolve = null;
        this.onPartialTranscript?.(partial);
      }

      const final = serverContent.inputTranscription?.text?.trim();
      if (final) {
        this._reopenedWithoutPartial = false;
        this._reopenedLoudFrames = 0;
        this.completedSegments.push(final);
        this.openTurnPartial = "";
        this._partialWaitResolve?.(true);
        this._partialWaitResolve = null;
        const fullText = this.getFullTranscript();
        this.onFinalTranscript?.(fullText, this._now());
        debugLogger.debug("Gemini Live turn completed", {
          turnText: final.slice(0, 100),
          totalLength: fullText.length,
          segments: this.completedSegments.length,
        });
      }

      if (
        serverContent.asrMetadata &&
        typeof serverContent.asrMetadata.model === "string" &&
        serverContent.asrMetadata.model.trim()
      ) {
        this.currentModel = serverContent.asrMetadata.model.trim();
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
    debugLogger.debug("Gemini Live setup complete", { model: this.currentModel });
    // A dictation shorter than the handshake leaves every frame in the buffer,
    // and sendAudio never runs again to drain it.
    this._flushColdStartBuffer();
    if (this.pendingResolve) {
      this.pendingResolve();
      this.pendingResolve = null;
      this.pendingReject = null;
    }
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

  _rotateBeforeSessionCap() {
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
        this.cleanup();
        if (this.isDisconnecting) return;
        this.bufferingAudio = true;
        let nextCreds = {
          token: opts.token,
          websocketUrl: opts.websocketUrl,
          expectCleanup: false,
        };
        if (opts.mode !== "byok" && opts.refreshToken) {
          const refreshed = await opts.refreshToken({ rotated: true });
          if (this.isDisconnecting) {
            this.bufferingAudio = false;
            return;
          }
          nextCreds =
            refreshed && typeof refreshed === "object"
              ? {
                  token: refreshed.token,
                  websocketUrl: refreshed.websocketUrl,
                  resolvedModel: refreshed.model,
                  expectCleanup: false,
                }
              : { token: refreshed, expectCleanup: false };
        }
        await this.connect({
          ...opts,
          ...nextCreds,
          expectCleanup: false,
          preserveTranscript: true,
        });
      } catch (err) {
        if (!this.isDisconnecting) {
          debugLogger.warn("Gemini Live proactive session rotation failed", { error: err.message });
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

  _sendAudioFrame(pcmBuffer) {
    this.ws.send(
      JSON.stringify({
        realtimeInput: {
          audio: { data: pcmBuffer.toString("base64"), mimeType: `audio/pcm;rate=${SAMPLE_RATE}` },
        },
      })
    );
    this.audioBytesSent += pcmBuffer.length;
    if (computePcm16Rms(pcmBuffer) >= TURN_REOPEN_RMS) {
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
    }
  }

  sendAudio(pcmBuffer) {
    // The capture worklet ends its stream with a "flushed" string sentinel;
    // only s16 PCM (even byte length) is audio, and only audioStreamEnd closes
    // a Gemini turn.
    if (!pcmBuffer || pcmBuffer.length % 2 !== 0) return false;

    if (this.ws?.readyState !== WebSocket.OPEN || !this.isConnected || this.isRotating) {
      if (this.bufferingAudio && this.coldStartBufferSize < COLD_START_BUFFER_MAX) {
        const copy = Buffer.from(pcmBuffer);
        this.coldStartBuffer.push(copy);
        this.coldStartBufferSize += copy.length;
      }
      return false;
    }

    // Rotate on a natural pause past 8.5 min, or force-rotate at 9.5 min before
    // Google/gateway's ~10 minute hard cap disconnects mid-dictation.
    const socketAgeMs = this.connectedAt !== null ? this._now() - this.connectedAt : 0;
    const shouldRotateOnPause =
      socketAgeMs >= SESSION_ROTATE_AGE_MS &&
      this._turnEnded &&
      !this.openTurnPartial &&
      computePcm16Rms(pcmBuffer) < TURN_REOPEN_RMS;
    const shouldForceRotate = socketAgeMs >= SESSION_FORCE_ROTATE_AGE_MS;
    if (shouldRotateOnPause || shouldForceRotate) {
      if (this.coldStartBufferSize < COLD_START_BUFFER_MAX) {
        const copy = Buffer.from(pcmBuffer);
        this.coldStartBuffer.push(copy);
        this.coldStartBufferSize += copy.length;
      }
      void this._rotateBeforeSessionCap();
      return false;
    }

    this._flushColdStartBuffer();
    this._sendAudioFrame(pcmBuffer);
    return true;
  }

  _flushColdStartBuffer() {
    if (this.coldStartBuffer.length === 0) return;
    debugLogger.debug("Gemini Live flushing cold-start buffer", {
      chunks: this.coldStartBuffer.length,
      bytes: this.coldStartBufferSize,
    });
    for (const buffered of this.coldStartBuffer) {
      this._sendAudioFrame(buffered);
    }
    this.coldStartBuffer = [];
    this.coldStartBufferSize = 0;
  }

  // Gemini has no mid-stream finalize: audioStreamEnd ends the turn, and the
  // server answers with the final transcript.
  finalize({ skipCleanup = false } = {}) {
    if (this.ws?.readyState !== WebSocket.OPEN || this._audioStreamEndSentAt !== null) return false;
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
    debugLogger.debug("Gemini Live audioStreamEnd sent", {
      audioBytesSent: this.audioBytesSent,
      skipCleanup: sendSkipCleanup,
    });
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
    this._finalizedSnapshot = {
      text: this.getFullTranscript(),
      asrFinalMs: this._asrFinalMs ?? 0,
      cleanup: this._hasRotated ? null : this._gatewayCleanupResult,
    };
    return this._finalizedSnapshot;
  }

  async disconnect({ commit = true } = {}) {
    debugLogger.debug("Gemini Live disconnect", {
      audioBytesSent: this.audioBytesSent,
      segments: this.completedSegments.length,
      textLength: this.getFullTranscript().length,
      readyState: this.ws?.readyState,
    });

    if (!this.ws && !this._rotationPromise) return this._takeTranscript();

    if (commit && !this._finalizedSnapshot) {
      await this.finalizeAndWait();
    }

    this.isDisconnecting = true;
    if (!commit && this._rotationPromise) {
      await this._rotationPromise;
    }

    const result = this._takeTranscript();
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
    if (this._reopenedWithoutPartial && !this.openTurnPartial) {
      const shortBudget = Math.min(remaining, REOPENED_SILENT_TURN_TIMEOUT_MS);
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
    this._finalizedSnapshot = null;
    this._gatewayCleanupResult = null;
    return { text };
  }

  cleanup() {
    clearTimeout(this.connectionTimeout);
    this.connectionTimeout = null;
    this.stopKeepAlive();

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
  isAllowedGeminiGatewayUrl,
  GEMINI_LIVE_MODEL,
  GEMINI_GATEWAY_PROTOCOL,
  MAX_WARM_SOCKET_AGE_MS,
  SESSION_ROTATE_AGE_MS,
  SESSION_FORCE_ROTATE_AGE_MS,
  resolveGeminiLiveModel,
};
