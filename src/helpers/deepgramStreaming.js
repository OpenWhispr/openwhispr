const WebSocket = require("ws");
const debugLogger = require("./debugLogger");
const { withSystemProxyAgent } = require("./systemProxyWebSocket");
const {
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
} = require("./streamingCloseError");
const { WARM_IDLE_TIMEOUT_MS, WarmConnectionIdleTimer } = require("./warmConnectionIdleTimer");
const { createMeetingCaptureClock } = require("./meetingCaptureClock");
const { getRegistryData } = require("../models/registryData.js");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");

const SAMPLE_RATE = 16000;
const WEBSOCKET_TIMEOUT_MS = 30000;
const TERMINATION_TIMEOUT_MS = 5000;
const TOKEN_REFRESH_BUFFER_MS = 30000;
const TOKEN_EXPIRY_MS = 300000;
const REWARM_DELAY_MS = 2000;
const MAX_REWARM_ATTEMPTS = 10;
const KEEPALIVE_INTERVAL_MS = 3000;
const COLD_START_BUFFER_SECONDS = 3;
const LIVENESS_TIMEOUT_MS = 2500; // Max wait for first Results from a warm connection

// Languages supported by Nova-3 (base codes). If a language isn't here, fall back to Nova-2.
const NOVA3_LANGUAGES = new Set([
  "ar",
  "be",
  "bn",
  "bs",
  "bg",
  "ca",
  "hr",
  "cs",
  "da",
  "nl",
  "en",
  "et",
  "fi",
  "fr",
  "de",
  "el",
  "he",
  "hi",
  "hu",
  "id",
  "it",
  "ja",
  "kn",
  "ko",
  "lv",
  "lt",
  "mk",
  "ms",
  "mr",
  "no",
  "fa",
  "pl",
  "pt",
  "ro",
  "ru",
  "sr",
  "sk",
  "sl",
  "es",
  "sv",
  "tl",
  "ta",
  "te",
  "tr",
  "uk",
  "ur",
  "vi",
  "multi",
]);

// 100ms of silence at 16kHz 16-bit mono to keep cached warm sockets alive.
const SILENCE_FRAME = Buffer.alloc((SAMPLE_RATE / 10) * 2);

// Deepgram binds the scheme to the credential: a raw API key (BYOK) is accepted
// only as `Token`, `Bearer` only for what /v1/auth/grant mints (managed). #2140
const authorizationHeader = (mode, token) => `${mode === "byok" ? "Token" : "Bearer"} ${token}`;

function resolveModel(options) {
  // A reconnect keeps the model its session started with, even if the catalog changed since.
  if (options.resolvedModel) return options.resolvedModel;
  const selected = typeof options.model === "string" ? options.model.trim() : "";
  if (
    options.mode === "byok" &&
    selected !== "nova-3" &&
    getRegistryData()
      .transcriptionProviders.find((provider) => provider.id === "deepgram")
      ?.models.some((model) => model.id === selected && model.streaming)
  ) {
    return selected;
  }
  // Keep the existing Nova-3 language fallback and managed routing contract.
  const lang = options.language && options.language !== "auto" ? options.language : null;
  const baseLang = lang ? lang.split("-")[0].toLowerCase() : null;
  return !lang || NOVA3_LANGUAGES.has(lang) || NOVA3_LANGUAGES.has(baseLang) ? "nova-3" : "nova-2";
}

// Everything buildWebSocketUrl pins on the socket, folded the way it folds it, so
// a warm connection can be compared against the session that wants to ride it.
// Dictation warms on the UI language before it can know a translation wants the
// source language, and the dictionary can be edited between the two.
const urlIdentity = (options) =>
  JSON.stringify([
    options.sampleRate || SAMPLE_RATE,
    options.language && options.language !== "auto" ? options.language : null,
    (options.keyterms || []).filter(Boolean),
    resolveModel(options),
  ]);

class DeepgramStreaming {
  constructor(options = {}) {
    this.ws = null;
    this.sessionId = null;
    this.isConnected = false;
    this.onPartialTranscript = null;
    this.onFinalTranscript = null;
    this.onError = null;
    this.onSessionEnd = null;
    this.onConnectionLost = null;
    this.connectionLossNotified = false;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.connectionTimeout = null;
    this.accumulatedText = "";
    this.finalSegments = [];
    this.sessionStartedAt = null;
    this.closeResolve = null;
    this.cachedToken = null;
    this.tokenFetchedAt = null;
    this.mode = null;
    this.warmConnection = null;
    this.warmConnectionReady = false;
    this.warmConnectionOptions = null;
    this.warmSessionId = null;
    this.rewarmAttempts = 0;
    this.rewarmTimer = null;
    this.keepAliveInterval = null;
    this.warmIdleTimeoutMs = options?.warmIdleTimeoutMs ?? WARM_IDLE_TIMEOUT_MS;
    this._warmIdle = new WarmConnectionIdleTimer({
      defaultTimeoutMs: this.warmIdleTimeoutMs,
      onTimeout: () => {
        debugLogger.debug("Deepgram warm connection idle timeout reached, closing connection");
        this.cleanupWarmConnection();
      },
    });
    this.isDisconnecting = false;
    this.coldStartBuffer = [];
    this.coldStartTimestamps = [];
    this.coldStartBufferSize = 0;
    this.captureClock = null;
    this.tokenRefreshFn = null;
    this.proactiveRefreshTimer = null;
    this._generation = 0;
    this.audioBytesSent = 0;
    this.lastAudioSentAt = 0;
    this.sessionSampleRate = SAMPLE_RATE;
    this.currentModel = "nova-3";
    this.resultsReceived = 0;
    this.livenessTimer = null;
    this.replayBuffer = [];
    this.replayTimestamps = [];
    this.replayBufferSize = 0;
    this.connectionOptions = null;
  }

  get completedSegments() {
    return this.finalSegments;
  }

  setTokenRefreshFn(fn) {
    this.tokenRefreshFn = fn;
  }

  buildWebSocketUrl(options) {
    const sampleRate = options.sampleRate || SAMPLE_RATE;
    const lang = options.language && options.language !== "auto" ? options.language : null;
    const model = resolveModel(options);
    this.currentModel = model;

    if (model === "nova-2") {
      debugLogger.debug("Deepgram falling back to nova-2", { language: lang });
    }

    const params = new URLSearchParams({
      encoding: "linear16",
      sample_rate: String(sampleRate),
      channels: "1",
      model,
      punctuate: "true",
      interim_results: "true",
    });
    // Deepgram reads a missing language as English, so "auto" asks Nova-3 for
    // its multilingual mode, which detects and code-switches. The catalog can publish
    // other models and says nothing of this mode, and a model without it refuses the
    // connection, so those keep the English default.
    if (lang) params.set("language", lang);
    else if (model === "nova-3") params.set("language", "multi");
    if (Array.isArray(options.keyterms)) {
      // Nova-3 uses "keyterm", Nova-2 uses "keywords"
      const paramName = model.startsWith("nova-2") ? "keywords" : "keyterm";
      for (const term of options.keyterms) {
        if (term) params.append(paramName, term);
      }
    }
    return `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  }

  cacheToken(token) {
    this.cachedToken = token;
    this.tokenFetchedAt = Date.now();
    debugLogger.debug("Deepgram token cached", { expiresIn: TOKEN_EXPIRY_MS });
  }

  // BYOK and managed dictation share one client instance, so a token or warm
  // socket minted under one credential kind must never serve the other. Callers
  // that read the cache before connecting must adopt the mode first.
  adoptMode(options) {
    const mode = options.mode === "byok" ? "byok" : "openwhispr";
    if (this.mode !== null && this.mode !== mode) {
      debugLogger.debug("Deepgram credential mode changed, dropping cached session state", {
        from: this.mode,
        to: mode,
      });
      this.cachedToken = null;
      this.tokenFetchedAt = null;
      this.cleanupWarmConnection();
    }
    this.mode = mode;
  }

  isTokenValid() {
    if (!this.cachedToken || !this.tokenFetchedAt) return false;
    const age = Date.now() - this.tokenFetchedAt;
    return age < TOKEN_EXPIRY_MS - TOKEN_REFRESH_BUFFER_MS;
  }

  getCachedToken() {
    return this.isTokenValid() ? this.cachedToken : null;
  }

  _coldStartBufferMaxBytes() {
    return COLD_START_BUFFER_SECONDS * (this.sessionSampleRate || SAMPLE_RATE) * 2;
  }

  startKeepAlive(socket) {
    this.stopKeepAlive();
    const target = socket || this.warmConnection;
    const isWarm = !socket;
    debugLogger.debug("Deepgram keep-alive started", { isWarm });
    this.keepAliveInterval = setInterval(() => {
      if (target && target.readyState === WebSocket.OPEN) {
        if (
          !isWarm &&
          this.lastAudioSentAt > 0 &&
          Date.now() - this.lastAudioSentAt < KEEPALIVE_INTERVAL_MS
        ) {
          return;
        }
        try {
          // KeepAlive prevents idle timeouts before capture starts and across >3s silent/muted gaps.
          target.send(isWarm ? SILENCE_FRAME : JSON.stringify({ type: "KeepAlive" }));
        } catch (err) {
          debugLogger.debug("Deepgram keep-alive failed", { error: err.message });
          if (target === this.warmConnection) {
            this.cleanupWarmConnection();
          }
        }
      } else {
        debugLogger.debug("Deepgram keep-alive target gone", {
          isWarm,
          readyState: target?.readyState,
        });
        this.stopKeepAlive();
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.keepAliveInterval.unref?.();
  }

  stopKeepAlive() {
    if (this.keepAliveInterval) {
      debugLogger.debug("Deepgram keep-alive stopped");
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
  }

  get warmIdleTimer() {
    return this._warmIdle.timer;
  }

  startWarmIdleTimer(timeoutMs) {
    this._warmIdle.start(timeoutMs);
  }

  stopWarmIdleTimer() {
    this._warmIdle.stop();
  }

  resetWarmIdleTimer(timeoutMs) {
    if (this.hasWarmConnection()) {
      this._warmIdle.start(timeoutMs);
    }
  }

  async warmup(options = {}) {
    const { token } = options;
    if (!token) {
      throw new Error("Streaming token is required for warmup");
    }

    this.adoptMode(options);
    if (this.warmConnection) {
      if (this.warmConnectionReady) {
        this.resetWarmIdleTimer(options.idleTimeoutMs);
      }
      debugLogger.debug(
        this.warmConnectionReady
          ? "Deepgram connection already warm"
          : "Deepgram warmup already in progress, skipping"
      );
      return;
    }

    this.warmConnectionReady = false;
    this.warmSessionId = null;
    // Only update tokenFetchedAt when the token actually changes —
    // re-warming with the same token must not reset the expiry clock.
    if (token !== this.cachedToken) {
      this.cachedToken = token;
      this.tokenFetchedAt = Date.now();
    }
    // Pinned: the catalog can change while this socket is open, and the comparison before
    // riding it must see the model it opened on.
    this.warmConnectionOptions = { ...options, resolvedModel: resolveModel(options) };
    this.rewarmAttempts = 0;

    const url = this.buildWebSocketUrl(options);
    debugLogger.debug("Deepgram warming up connection");

    return new Promise((resolve, reject) => {
      let settled = false;
      const resolveWarmup = (meta = {}) => {
        if (settled) return;
        settled = true;
        clearTimeout(warmupTimeout);
        this.warmConnectionReady = true;
        if (meta.requestId) {
          this.warmSessionId = meta.requestId;
        }
        // Send immediate silence frame so the connection doesn't timeout
        // before the first keep-alive interval fires.
        try {
          this.warmConnection?.send(SILENCE_FRAME);
        } catch (err) {
          // Ignore
        }
        this.startKeepAlive();
        this.scheduleProactiveRefresh();
        if (Object.prototype.hasOwnProperty.call(options, "_warmIdleDeadline")) {
          this._warmIdle.armUntil(options._warmIdleDeadline);
        } else {
          this.startWarmIdleTimer(options.idleTimeoutMs);
        }
        debugLogger.debug("Deepgram connection warmed up", {
          sessionId: this.warmSessionId,
          via: meta.via || "unknown",
        });
        resolve();
      };

      const socket = new WebSocket(
        url,
        withSystemProxyAgent(url, {
          headers: { Authorization: authorizationHeader(this.mode, token) },
        })
      );
      this.warmConnection = socket;

      const warmupTimeout = setTimeout(() => {
        if (this.warmConnection === socket) this.cleanupWarmConnection();
        reject(new Error("Deepgram warmup connection timeout"));
      }, WEBSOCKET_TIMEOUT_MS);

      socket.on("open", () => {
        debugLogger.debug("Deepgram warm connection socket opened");
        // Consider the socket warm as soon as it's open. Deepgram may not emit
        // Metadata until audio starts, which would make startup warmup appear broken.
        resolveWarmup({ via: "open" });
      });

      socket.on("message", (data) => {
        try {
          const message = JSON.parse(data.toString());
          if (message.type === "Metadata") {
            this.warmSessionId = message.request_id || null;
            resolveWarmup({ requestId: message.request_id, via: "metadata" });
          }
        } catch (err) {
          debugLogger.error("Deepgram warmup message parse error", { error: err.message });
        }
      });

      socket.on("error", (error) => {
        clearTimeout(warmupTimeout);
        debugLogger.error("Deepgram warmup connection error", { error: error.message });
        // Invalidate cached token on auth failure so next attempt fetches fresh
        if (error.message && error.message.includes("401")) {
          this.cachedToken = null;
          this.tokenFetchedAt = null;
        }
        if (this.warmConnection === socket) this.cleanupWarmConnection();
        if (!settled) {
          settled = true;
          reject(error);
        }
      });

      socket.on("close", (code, reason) => {
        clearTimeout(warmupTimeout);
        // A dropped socket closes after its replacement may have opened; leave that one be.
        if (this.warmConnection !== socket) {
          if (!settled) {
            settled = true;
            reject(new Error(`Deepgram warmup connection closed (code: ${code})`));
          }
          return;
        }
        const wasReady = this.warmConnectionReady;
        const savedOptions = this.warmConnectionOptions ? { ...this.warmConnectionOptions } : null;
        // Read before cleanupWarmConnection() clears the idle timer so a server-side drop
        // keeps the original idle deadline instead of resetting to a fresh window.
        const idleDeadline = this._warmIdle.expiresAt;
        debugLogger.debug("Deepgram warm connection closed", {
          wasReady,
          code,
          reason: reason?.toString(),
        });
        this.cleanupWarmConnection();
        if (!settled) {
          settled = true;
          reject(new Error(`Deepgram warmup connection closed (code: ${code})`));
          return;
        }
        if (wasReady && savedOptions && !this._warmIdle.hasExpired(idleDeadline)) {
          this.warmConnectionOptions =
            idleDeadline !== null
              ? { ...savedOptions, _warmIdleDeadline: idleDeadline }
              : savedOptions;
          this.scheduleRewarm();
        }
      });
    });
  }

  scheduleRewarm() {
    if (this.rewarmAttempts >= MAX_REWARM_ATTEMPTS) {
      debugLogger.debug("Deepgram max re-warm attempts reached, will cold-start next recording");
      return;
    }
    if (this.isConnected) {
      return;
    }
    if (!this.warmConnectionOptions) {
      debugLogger.debug("Deepgram cannot re-warm: no saved options");
      return;
    }
    if (this._warmIdle.hasExpired(this.warmConnectionOptions._warmIdleDeadline)) {
      debugLogger.debug("Deepgram warm connection idle window expired, skipping re-warm");
      return;
    }

    this.rewarmAttempts++;
    const delay = Math.min(REWARM_DELAY_MS * Math.pow(2, this.rewarmAttempts - 1), 60000);
    debugLogger.debug("Deepgram scheduling re-warm", {
      attempt: this.rewarmAttempts,
      delayMs: delay,
    });
    clearTimeout(this.rewarmTimer);
    this.rewarmTimer = setTimeout(async () => {
      this.rewarmTimer = null;
      if (this.hasWarmConnection() || this.isConnected) return;

      // cleanupWarmConnection() drops these without cancelling this timer, and
      // spreading a null one loses `mode`, re-warming a BYOK key as a Bearer.
      const savedOptions = this.warmConnectionOptions;
      if (!savedOptions) {
        debugLogger.debug("Deepgram cannot re-warm: options dropped before the timer fired");
        return;
      }
      if (this._warmIdle.hasExpired(savedOptions._warmIdleDeadline)) {
        debugLogger.debug("Deepgram warm connection idle window expired, skipping re-warm");
        return;
      }

      let token = this.getCachedToken();
      if (!token && this.tokenRefreshFn) {
        try {
          token = await this.tokenRefreshFn();
          if (token) this.cacheToken(token);
        } catch (err) {
          debugLogger.debug("Deepgram token refresh for re-warm failed", {
            error: err.message,
          });
        }
      }
      if (!token) {
        debugLogger.debug("Deepgram cannot re-warm: no valid token");
        return;
      }
      if (this.isConnected || this._warmIdle.hasExpired(savedOptions._warmIdleDeadline)) {
        return;
      }

      this.warmup({ ...savedOptions, token }).catch((err) => {
        debugLogger.debug("Deepgram auto re-warm failed", { error: err.message });
      });
    }, delay);
  }

  scheduleProactiveRefresh() {
    clearTimeout(this.proactiveRefreshTimer);
    const refreshDelay = TOKEN_EXPIRY_MS - TOKEN_REFRESH_BUFFER_MS * 2;
    this.proactiveRefreshTimer = setTimeout(async () => {
      this.proactiveRefreshTimer = null;
      if (!this.hasWarmConnection() || this.isConnected) return;

      const savedOptions = this.warmConnectionOptions ? { ...this.warmConnectionOptions } : null;
      const idleDeadline = this._warmIdle.expiresAt;
      if (!savedOptions || !this.tokenRefreshFn || this._warmIdle.hasExpired(idleDeadline)) return;

      let newToken;
      try {
        newToken = await this.tokenRefreshFn();
      } catch (err) {
        debugLogger.debug("Deepgram proactive token refresh failed", {
          error: err.message,
        });
        return;
      }
      if (!newToken || this.isConnected || this._warmIdle.hasExpired(idleDeadline)) return;

      debugLogger.debug("Deepgram rotating warm connection with fresh token");
      this.cleanupWarmConnection();
      this.cacheToken(newToken);
      this.rewarmAttempts = 0;
      const nextOptions =
        idleDeadline !== null
          ? { ...savedOptions, token: newToken, _warmIdleDeadline: idleDeadline }
          : { ...savedOptions, token: newToken };
      this.warmup(nextOptions).catch((err) => {
        debugLogger.debug("Deepgram proactive re-warm failed", { error: err.message });
      });
    }, refreshDelay);
  }

  useWarmConnection() {
    if (!this.warmConnection || !this.warmConnectionReady) {
      return false;
    }

    if (this.warmConnection.readyState !== WebSocket.OPEN) {
      debugLogger.debug("Deepgram warm connection readyState not OPEN, discarding", {
        readyState: this.warmConnection.readyState,
      });
      this.cleanupWarmConnection();
      return false;
    }

    this.stopKeepAlive();
    this.stopWarmIdleTimer();
    clearTimeout(this.proactiveRefreshTimer);
    this.proactiveRefreshTimer = null;
    clearTimeout(this.rewarmTimer);
    this.rewarmTimer = null;
    this.rewarmAttempts = 0;

    this.ws = this.warmConnection;
    this.isConnected = true;
    this.connectionLossNotified = false;
    this.sessionId = this.warmSessionId || null;
    this.warmConnection = null;
    this.warmConnectionReady = false;
    this.warmSessionId = null;

    this.ws.removeAllListeners("message");
    this.ws.on("message", (data) => {
      this.handleMessage(data);
    });

    this.ws.removeAllListeners("error");
    this.ws.on("error", (error) => {
      const wasActive = this.isConnected;
      debugLogger.error("Deepgram WebSocket error", { error: error.message });
      this.cleanup();
      if (wasActive && !this.isDisconnecting) this.notifyConnectionLost(error);
    });

    this.ws.removeAllListeners("close");
    this.ws.on("close", (code, reason) => {
      const wasActive = this.isConnected;
      debugLogger.debug("Deepgram WebSocket closed", {
        code,
        reason: reason?.toString(),
        wasActive,
      });
      if (this.closeResolve) {
        this.closeResolve({ text: this.accumulatedText });
      }
      this.cleanup();
      if (wasActive && !this.isDisconnecting) {
        this.notifyConnectionLost(new Error(`Connection lost (code: ${code})`));
      }
    });

    this.startKeepAlive(this.ws);
    debugLogger.debug("Deepgram using pre-warmed connection");
    return true;
  }

  cleanupWarmConnection() {
    if (!this.isConnected) {
      this.stopKeepAlive();
    }
    this.stopWarmIdleTimer();
    clearTimeout(this.proactiveRefreshTimer);
    this.proactiveRefreshTimer = null;
    clearTimeout(this.rewarmTimer);
    this.rewarmTimer = null;
    if (this.warmConnection) {
      const socket = this.warmConnection;
      this.warmConnection = null;
      try {
        socket.close();
      } catch (err) {
        // Ignore
      }
    }
    this.warmConnectionReady = false;
    this.warmConnectionOptions = null;
    this.warmSessionId = null;
  }

  hasWarmConnection() {
    const result =
      this.warmConnection !== null &&
      this.warmConnectionReady &&
      this.warmConnection.readyState === WebSocket.OPEN;
    if (!result && (this.warmConnection || this.warmConnectionReady)) {
      debugLogger.debug("Deepgram hasWarmConnection=false", {
        hasSocket: this.warmConnection !== null,
        ready: this.warmConnectionReady,
        readyState: this.warmConnection?.readyState,
        hasKeepAlive: this.keepAliveInterval !== null,
      });
    }
    return result;
  }

  startLivenessCheck() {
    clearTimeout(this.livenessTimer);
    this.livenessTimer = setTimeout(() => {
      this.handleLivenessTimeout().catch((err) => {
        debugLogger.error("Deepgram liveness reconnect error", { error: err.message });
      });
    }, LIVENESS_TIMEOUT_MS);
  }

  async handleLivenessTimeout() {
    if (this.resultsReceived > 0 || !this.isConnected) return;

    const gen = this._generation;
    const savedReplay = this.replayBuffer;
    const savedReplayTimestamps = this.replayTimestamps;

    debugLogger.warn("Deepgram warm connection unresponsive, reconnecting", {
      audioBytesSent: this.audioBytesSent,
    });

    this.isDisconnecting = true;
    this.cleanup();
    this.isDisconnecting = false;

    if (gen !== this._generation) return;

    let token = this.getCachedToken();
    if (!token && this.tokenRefreshFn) {
      try {
        token = await this.tokenRefreshFn();
        if (token) this.cacheToken(token);
      } catch (err) {
        debugLogger.error("Deepgram reconnect token refresh failed", { error: err.message });
        return;
      }
    }
    if (!token) return;
    if (gen !== this._generation) return;

    try {
      await this.connect({
        ...this.connectionOptions,
        token,
        replayBuffer: savedReplay,
        replayTimestamps: savedReplayTimestamps,
        forceNew: true,
      });
      debugLogger.debug("Deepgram liveness reconnect succeeded");
    } catch (err) {
      debugLogger.error("Deepgram liveness reconnect failed", { error: err.message });
    }
  }

  async connect(options = {}) {
    const { token, replayBuffer, replayTimestamps, forceNew } = options;
    if (!token) {
      throw new Error("Streaming token is required");
    }

    if (this.isConnected) {
      debugLogger.debug("Deepgram streaming already connected");
      return;
    }

    this.adoptMode(options);
    this.connectionOptions = {
      sampleRate: options.sampleRate,
      language: options.language,
      keyterms: options.keyterms,
      mode: options.mode,
      model: options.model,
      resolvedModel: resolveModel(options),
    };
    this.sessionSampleRate = options.sampleRate || SAMPLE_RATE;
    this.accumulatedText = "";
    this.finalSegments = [];
    this.sessionStartedAt = null;
    this.captureClock = createMeetingCaptureClock(
      () => ((this.sessionSampleRate || SAMPLE_RATE) * 2) / 1000
    );
    this.audioBytesSent = 0;
    this.lastAudioSentAt = 0;
    this.resultsReceived = 0;
    this.connectionLossNotified = false;

    if (replayBuffer && replayBuffer.length > 0) {
      this.coldStartBuffer = replayBuffer;
      this.coldStartTimestamps =
        Array.isArray(replayTimestamps) && replayTimestamps.length === replayBuffer.length
          ? [...replayTimestamps]
          : new Array(replayBuffer.length).fill(null);
      this.coldStartBufferSize = replayBuffer.reduce((sum, b) => sum + b.length, 0);
      debugLogger.debug("Deepgram replaying buffered audio", {
        chunks: replayBuffer.length,
        bytes: this.coldStartBufferSize,
      });
    } else {
      this.coldStartBuffer = [];
      this.coldStartTimestamps = [];
      this.coldStartBufferSize = 0;
    }

    // The socket carries these for its whole life, so riding a warm one opened
    // for other values transcribes the session under them — silently, since
    // Deepgram has no reason to object to the audio.
    if (
      this.hasWarmConnection() &&
      urlIdentity(this.warmConnectionOptions) !== urlIdentity(options)
    ) {
      debugLogger.debug("Deepgram warm connection differs, cold-starting", {
        warm: urlIdentity(this.warmConnectionOptions),
        requested: urlIdentity(options),
      });
      this.cleanupWarmConnection();
    }

    if (!forceNew && this.hasWarmConnection()) {
      if (this.useWarmConnection()) {
        this.startLivenessCheck();
        debugLogger.debug("Deepgram using warm connection - instant start");
        return;
      }
    }

    const url = this.buildWebSocketUrl(options);
    debugLogger.debug("Deepgram streaming connecting (cold start)");

    return new Promise((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;

      this.connectionTimeout = setTimeout(() => {
        this.cleanup();
        reject(connectTimeoutError("Deepgram WebSocket connection timeout"));
      }, WEBSOCKET_TIMEOUT_MS);

      const socket = new WebSocket(
        url,
        withSystemProxyAgent(url, {
          headers: { Authorization: authorizationHeader(this.mode, token) },
        })
      );
      this.ws = socket;

      socket.on("open", () => {
        if (this.ws !== socket) return;
        debugLogger.debug("Deepgram WebSocket connected");
        // Deepgram may send nothing until audio arrives, while meeting capture
        // waits for connect(). Start keep-alive now to cover slow capture setup.
        this.isConnected = true;
        clearTimeout(this.connectionTimeout);
        this.connectionTimeout = null;
        this.startKeepAlive(this.ws);
        this.pendingResolve?.();
        this.pendingResolve = null;
        this.pendingReject = null;
      });

      socket.on("message", (data) => {
        if (this.ws !== socket) return;
        this.handleMessage(data);
      });

      socket.on("error", (error) => {
        if (this.ws !== socket) return;
        tagWebSocketError(error);
        const wasActive = this.isConnected;
        debugLogger.error("Deepgram WebSocket error", { error: error.message });
        // Invalidate cached token on auth failure so next attempt fetches fresh
        if (error.message && error.message.includes("401")) {
          this.cachedToken = null;
          this.tokenFetchedAt = null;
        }
        this.cleanup();
        if (this.pendingReject) {
          this.pendingReject(error);
          this.pendingReject = null;
          this.pendingResolve = null;
        }
        if (wasActive && !this.isDisconnecting) {
          this.notifyConnectionLost(error);
        } else if (!this.isDisconnecting) {
          this.onError?.(error);
        }
      });

      socket.on("close", (code, reason) => {
        if (this.ws !== socket) return;
        const wasActive = this.isConnected;
        debugLogger.debug("Deepgram WebSocket closed", {
          code,
          reason: reason?.toString(),
          wasActive,
        });
        if (this.pendingReject) {
          this.pendingReject(
            closedBeforeReady(`WebSocket closed before ready (code: ${code})`, code)
          );
          this.pendingReject = null;
          this.pendingResolve = null;
        }
        if (this.closeResolve) {
          this.closeResolve({ text: this.accumulatedText });
        }
        this.cleanup();
        if (wasActive && !this.isDisconnecting) {
          this.notifyConnectionLost(new Error(`Connection lost (code: ${code})`));
        }
      });
    });
  }

  notifyConnectionLost(error) {
    if (this.connectionLossNotified) return;
    this.connectionLossNotified = true;
    if (this.onConnectionLost) {
      this.onConnectionLost(error);
    } else {
      this.onError?.(error);
    }
  }

  handleMessage(data) {
    try {
      const message = JSON.parse(data.toString());

      switch (message.type) {
        case "Metadata":
          this.sessionId = message.request_id;
          break;

        case "Results": {
          this.resultsReceived++;
          if (this.livenessTimer) {
            clearTimeout(this.livenessTimer);
            this.livenessTimer = null;
            this.replayBuffer = [];
            this.replayTimestamps = [];
            this.replayBufferSize = 0;
          }
          const transcript = message.channel?.alternatives?.[0]?.transcript;
          if (!transcript) break;

          if (message.is_final || message.from_finalize) {
            const trimmed = transcript.trim();
            if (trimmed) {
              this.finalSegments.push(trimmed);
              this.accumulatedText = joinTranscriptSegments(this.finalSegments);
              const offsetStartMs =
                typeof message.start === "number" && Number.isFinite(message.start)
                  ? message.start * 1000
                  : null;
              const useClock = Boolean(
                this.captureClock && this.captureClock.firstSampleAt != null
              );
              const origin = useClock ? this.captureClock.firstSampleAt : this.sessionStartedAt;
              const startedAt =
                origin != null && offsetStartMs !== null
                  ? Math.round(
                      origin +
                        (useClock ? this.captureClock.elapsedMs(offsetStartMs) : offsetStartMs)
                    )
                  : Date.now();
              this.onFinalTranscript?.(this.accumulatedText, startedAt);
              debugLogger.debug("Deepgram final transcript", {
                text: trimmed.slice(0, 100),
                totalAccumulated: this.accumulatedText.length,
              });
            }
          } else {
            this.onPartialTranscript?.(transcript);
          }
          break;
        }

        case "UtteranceEnd":
          debugLogger.debug("Deepgram utterance end");
          break;

        case "SpeechStarted":
          debugLogger.debug("Deepgram speech started");
          break;

        case "Error":
          debugLogger.error("Deepgram streaming error", { error: message.description });
          this.onError?.(new Error(message.description || "Deepgram error"));
          break;

        default:
          debugLogger.debug("Deepgram unknown message type", { type: message.type });
      }
    } catch (err) {
      debugLogger.error("Deepgram message parse error", { error: err.message });
    }
  }

  sendAudio(pcmBuffer, capturedAt = null) {
    if (!this.ws) {
      if (this.audioBytesSent === 0 && pcmBuffer.length > 0) {
        debugLogger.warn("Deepgram sendAudio: ws is null, audio dropped", {
          bufferSize: pcmBuffer.length,
          isConnected: this.isConnected,
        });
      }
      return false;
    }

    const timestamp =
      typeof capturedAt === "number" && Number.isFinite(capturedAt) ? capturedAt : null;

    if (this.ws.readyState !== WebSocket.OPEN) {
      // Buffer audio during cold start so no frames are lost while WebSocket connects
      if (
        this.ws.readyState === WebSocket.CONNECTING &&
        this.coldStartBufferSize < this._coldStartBufferMaxBytes()
      ) {
        const copy = Buffer.from(pcmBuffer);
        this.coldStartBuffer.push(copy);
        this.coldStartTimestamps.push(timestamp);
        this.coldStartBufferSize += copy.length;
      }
      return false;
    }

    // Flush any audio buffered during cold start
    if (this.coldStartBuffer.length > 0) {
      debugLogger.debug("Deepgram flushing cold-start buffer", {
        chunks: this.coldStartBuffer.length,
        bytes: this.coldStartBufferSize,
      });
      for (let i = 0; i < this.coldStartBuffer.length; i++) {
        const buf = this.coldStartBuffer[i];
        const bufferedAt = this.coldStartTimestamps[i];
        const effectiveBufferedAt = bufferedAt ?? Date.now();
        if (this.audioBytesSent === 0) {
          this.sessionStartedAt = effectiveBufferedAt;
        }
        this.captureClock?.append(buf, effectiveBufferedAt);
        this.audioBytesSent += buf.length;
        this.ws.send(buf);
      }
      this.coldStartBuffer = [];
      this.coldStartTimestamps = [];
      this.coldStartBufferSize = 0;
    }

    // Deepgram offsets start with PCM audio, not the earlier socket handshake.
    if (this.audioBytesSent === 0) {
      this.sessionStartedAt = timestamp ?? Date.now();
    }

    if (this.livenessTimer) {
      const copy = Buffer.from(pcmBuffer);
      this.replayBuffer.push(copy);
      this.replayTimestamps.push(timestamp ?? Date.now());
      this.replayBufferSize += copy.length;
    }

    this.captureClock?.append(pcmBuffer, timestamp ?? Date.now());
    this.audioBytesSent += pcmBuffer.length;
    this.lastAudioSentAt = Date.now();
    this.ws.send(pcmBuffer);
    return true;
  }

  finalize() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }

    this.ws.send(JSON.stringify({ type: "Finalize" }));
    debugLogger.debug("Deepgram Finalize sent");
    return true;
  }

  async disconnect({ commit = true } = {}) {
    this._generation++;
    clearTimeout(this.livenessTimer);
    this.livenessTimer = null;

    debugLogger.debug("Deepgram disconnect", {
      audioBytesSent: this.audioBytesSent,
      resultsReceived: this.resultsReceived,
      textLength: this.accumulatedText.length,
    });

    if (this.pendingReject) {
      this.pendingReject(new Error("Realtime connection cancelled"));
      this.pendingReject = null;
      this.pendingResolve = null;
      this.isDisconnecting = true;
      const result = { text: this.accumulatedText };
      this.cleanup();
      this.isDisconnecting = false;
      this.accumulatedText = "";
      this.finalSegments = [];
      return result;
    }

    if (!this.ws) return { text: this.accumulatedText };

    this.isDisconnecting = true;
    this.stopKeepAlive();

    if (commit && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: "CloseStream" }));

      let timeoutId;
      const result = await Promise.race([
        new Promise((resolve) => {
          this.closeResolve = resolve;
        }),
        new Promise((resolve) => {
          timeoutId = setTimeout(() => {
            debugLogger.debug("Deepgram close timeout, using accumulated text");
            resolve({ text: this.accumulatedText });
          }, TERMINATION_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timeoutId);

      this.closeResolve = null;
      this.cleanup();
      this.isDisconnecting = false;
      this.accumulatedText = "";
      this.finalSegments = [];
      return result;
    }

    const result = { text: this.accumulatedText };
    this.cleanup();
    this.isDisconnecting = false;
    this.accumulatedText = "";
    this.finalSegments = [];
    return result;
  }

  cleanup() {
    this.stopKeepAlive();
    clearTimeout(this.connectionTimeout);
    this.connectionTimeout = null;
    clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
    this.replayBuffer = [];
    this.replayTimestamps = [];
    this.replayBufferSize = 0;

    if (this.ws) {
      try {
        this.ws.close();
      } catch (err) {
        // Ignore close errors
      }
      this.ws = null;
    }

    this.isConnected = false;
    this.lastAudioSentAt = 0;
    this.sessionId = null;
    this.closeResolve = null;
  }

  cleanupAll() {
    this.cleanup();
    this.cleanupWarmConnection();
    clearTimeout(this.rewarmTimer);
    this.rewarmTimer = null;
    clearTimeout(this.proactiveRefreshTimer);
    this.proactiveRefreshTimer = null;
    this.cachedToken = null;
    this.tokenFetchedAt = null;
    this.warmConnectionOptions = null;
    this.finalSegments = [];
  }

  getStatus() {
    return {
      isConnected: this.isConnected,
      sessionId: this.sessionId,
      hasWarmConnection: this.hasWarmConnection(),
      hasValidToken: this.isTokenValid(),
    };
  }
}

module.exports = DeepgramStreaming;
module.exports.authorizationHeader = authorizationHeader;
