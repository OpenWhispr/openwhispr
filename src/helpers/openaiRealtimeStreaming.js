const WebSocket = require("ws");
const debugLogger = require("./debugLogger");
const { withSystemProxyAgent } = require("./systemProxyWebSocket");
const {
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
} = require("./streamingCloseError");
const { i18nMain } = require("./i18nMain");
const {
  DEFAULT_OPENAI_REALTIME_MODEL,
  getHostedTranscriptionLanguageHint,
} = require("../utils/languageSupport.ts");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");
const { createMeetingCaptureClock } = require("./meetingCaptureClock");
const { computeChunkStats } = require("./meetingMicGate");
const { MEETING_MIC_ACTIVITY_RMS, toInt16Samples } = require("../utils/audioUtils");
const { OpenAILiveMeetingTurns } = require("./openaiLiveMeetingTurns");
const {
  isOpenAiLiveTranscribeModel: isLiveTranscribe,
} = require("../models/appTranscriptionProviders.js");

const WEBSOCKET_TIMEOUT_MS = 15000;
const DISCONNECT_TIMEOUT_MS = 3000;
// The commit-settle wait at stop scales with the audio the server still has
// to transcribe, mirroring the Hosted STT route's final deadline
// (hostedSttStreaming.js: 5000 + audioSeconds * 100, capped at MAX_FINAL_WAIT_MS
// = 30000). A busy server that runs slower than real time (e.g. a 4 s turn
// behind a queue) must not drop the last sentence, so the wait is the 3 s base
// plus 100 ms per second of audio sent, capped at the upstream-hosted 30 s.
const DISCONNECT_TIMEOUT_MAX_MS = 30000;
const DISCONNECT_TIMEOUT_MS_PER_AUDIO_SECOND = 100;
function disconnectCommitTimeoutMs(audioBytesSent, bytesPerSecond = SAMPLE_RATE * 2) {
  const audioSeconds = bytesPerSecond > 0 ? audioBytesSent / bytesPerSecond : 0;
  return Math.min(
    DISCONNECT_TIMEOUT_MAX_MS,
    DISCONNECT_TIMEOUT_MS + audioSeconds * DISCONNECT_TIMEOUT_MS_PER_AUDIO_SECOND
  );
}
// gpt-live-transcribe acks a commit only once every appended byte is
// transcribed, and it ran at 0.3–0.8x real time in testing, so its final trails
// the stop by a large fraction of the dictation length (partials keep streaming
// meanwhile).
const LIVE_TRANSCRIBE_COMMIT_TIMEOUT_MS = 30000;
const SAMPLE_RATE = 24000;
const COLD_START_BUFFER_MAX = 3 * SAMPLE_RATE * 2; // 3 seconds of 16-bit PCM
const KEEPALIVE_INTERVAL_MS = 15000;
// OpenAI Realtime sessions die at 60 minutes; reconnect proactively before that.
const SESSION_PREEMPT_MS = 55 * 60 * 1000;
// Raised from 0.3 to keep mic ambient noise from opening turns (#630); callers
// on a cleaner channel pass their own vadThreshold.
const DEFAULT_VAD_THRESHOLD = 0.6;
const AUDIBLE_COMMIT_RMS_FLOOR = 0.002;
const AUDIBLE_COMMIT_PEAK_FLOOR = 0.006;
const LIVE_MEETING_PREROLL_MS = 200;
// Long-running meeting sockets accumulate every turn in OpenAI's conversation
// context for 55 minutes; keeping only the last 3 turns prevents autoregressive
// repetition/loop hallucinations without hurting short-range continuity.
const MAX_RETAINED_CONVERSATION_ITEMS = 3;

function computeMeanLogprob(logprobs) {
  if (!Array.isArray(logprobs) || logprobs.length === 0) return null;
  let sum = 0;
  let count = 0;
  for (const entry of logprobs) {
    if (typeof entry?.logprob === "number" && Number.isFinite(entry.logprob)) {
      sum += entry.logprob;
      count += 1;
    }
  }
  return count > 0 ? sum / count : null;
}

// Below both floors a chunk is digital silence (a muted or zero-filled mic), which a manual
// commit would only turn into a hallucinated line. Room noise sits above them on purpose: a
// quiet speaker's last words must still be committed.
function hasAudiblePcm(pcmBuffer) {
  const { rms, peak } = computeChunkStats(pcmBuffer);
  return rms >= AUDIBLE_COMMIT_RMS_FLOOR || peak >= AUDIBLE_COMMIT_PEAK_FLOOR;
}

// Manual meeting turns have no server VAD, so the mic uses the meeting's shared
// activity floor instead of the digital-silence floor that ambient room noise clears.
function hasLiveMeetingSpeech(pcmBuffer, streamLabel) {
  const { rms, peak } = computeChunkStats(pcmBuffer);
  if (streamLabel === "mic") return rms >= MEETING_MIC_ACTIVITY_RMS;
  return rms >= AUDIBLE_COMMIT_RMS_FLOOR || peak >= AUDIBLE_COMMIT_PEAK_FLOOR;
}

// gpt-live-transcribe rejects every turn_detection config ("Turn detection is
// not supported for this transcription model"), so it never emits
// speech_started/speech_stopped and a turn only completes once the client
// commits. Legacy models keep server VAD.
const turnDetectionFor = (model, vadThreshold) =>
  isLiveTranscribe(model)
    ? null
    : {
        type: "server_vad",
        threshold: vadThreshold,
        silence_duration_ms: 600,
        prefix_padding_ms: 500,
      };

// A socket factory does network work before the socket exists, so the dial
// must be bounded; a socket resolving after the deadline is closed, not leaked.
async function createSocketWithTimeout(createSocket, timeoutMs, controller) {
  const socketPromise = createSocket(controller.signal);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      socketPromise.then((socket) => socket?.close?.()).catch(() => {});
      reject(connectTimeoutError("Realtime socket setup timeout"));
    }, timeoutMs);
  });
  try {
    return await Promise.race([socketPromise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Realtime transcription takes ISO-639-1 like the batch endpoint, so a
// registry code such as "zh-TW" is reduced to its base; "auto" means no pin.
function normalizeLanguage(language, model = DEFAULT_OPENAI_REALTIME_MODEL) {
  if (typeof language !== "string") return null;
  const trimmed = language.trim().toLowerCase();
  if (!trimmed || trimmed === "auto") return null;
  return getHostedTranscriptionLanguageHint(model, trimmed.split("-")[0]) ?? null;
}

class OpenAIRealtimeStreaming {
  constructor() {
    this.ws = null;
    this.isConnected = false;
    this.isConnecting = false;
    this.completedSegments = [];
    this.pendingTranscriptions = new Set();
    this.serverAcksCommits = false;
    this.currentPartial = "";
    this.onPartialTranscript = null;
    this.onFinalTranscript = null;
    this.onError = null;
    this.onSessionEnd = null;
    this.onSessionExpired = null;
    this.onConnectionLost = null;
    this._sessionExpired = false;
    this._connectionLossNotified = false;
    this._sessionTimer = null;
    this.pendingResolve = null;
    this.pendingReject = null;
    this.connectionTimeout = null;
    this.isDisconnecting = false;
    this.audioBytesSent = 0;
    // Subclasses (Tinfoil) override this so logs name the provider actually
    // carrying the audio — a Tinfoil session must never log as OpenAI.
    this.providerLabel = "OpenAI Realtime";
    // Meetings run two instances of this class at once (mic + system); the
    // label is the only way field logs can tell the sockets apart.
    this.streamLabel = null;
    this.vadThreshold = DEFAULT_VAD_THRESHOLD;
    this.speechStartedCount = 0;
    this._vadEventCount = 0;
    this.model = DEFAULT_OPENAI_REALTIME_MODEL;
    this.language = null;
    this.prompt = null;
    this.includeLogprobs = false;
    this.enableContextPruning = false;
    this._completedItemIds = [];
    this.inputRate = SAMPLE_RATE;
    this.captureRate = SAMPLE_RATE;
    this.coldStartBuffer = [];
    this.coldStartTimestamps = [];
    this.coldStartBufferSize = 0;
    this.speechStartedAt = null;
    this.itemTimings = new Map();
    this.openSpeechItems = new Set();
    this._unkeyedSpeechStarts = [];
    this.captureClock = createMeetingCaptureClock((SAMPLE_RATE * 2) / 1000);
    this._audibleThroughBytes = 0;
    this._committedThroughBytes = 0;
    this._speechStoppedAtBytes = null;
    this.bufferingAudio = false;
    this.keepAliveInterval = null;
    this._onTurnSettled = null;
    this._liveCommit = null;
    this._liveStopPromise = null;
    this.liveMeetingTurns = null;
    this._livePreRoll = [];
    this._livePreRollBytes = 0;
  }

  static isLiveTranscribe = isLiveTranscribe;

  // Starts buffering audio immediately, before the WebSocket even exists —
  // covers the token-fetch + handshake window so sendAudio() doesn't drop
  // frames while a connection is still being established.
  beginConnecting() {
    this.bufferingAudio = true;
    this.coldStartBuffer = [];
    this.coldStartTimestamps = [];
    this.coldStartBufferSize = 0;
  }

  takeUnsentAudio() {
    const unsent = this.coldStartBuffer.map((buffer, index) => ({
      buffer,
      capturedAt: this.coldStartTimestamps[index] ?? null,
    }));
    this.coldStartBuffer = [];
    this.coldStartTimestamps = [];
    this.coldStartBufferSize = 0;
    return unsent;
  }

  getFullTranscript() {
    // Chinese turns arrive as short runs, sometimes one character each, so a
    // plain space join would space out every character (#3196).
    return joinTranscriptSegments(this.completedSegments);
  }

  async connect(options = {}) {
    const {
      apiKey,
      model,
      language,
      prompt,
      includeLogprobs,
      enableContextPruning,
      preconfigured,
      inputRate,
      captureRate,
      createSocket,
      streamLabel,
      vadThreshold,
      url: customUrl,
    } = options;
    if (!apiKey && !createSocket) throw new Error(`${this.providerLabel} API key is required`);

    if (this.isConnected || this.isConnecting) {
      debugLogger.debug(`${this.providerLabel} already connected/connecting`, this._logContext());
      return;
    }

    // Callers may already be buffering (beginConnecting() called before the
    // apiKey was fetched) — don't wipe audio collected during that window.
    if (!this.bufferingAudio) this.beginConnecting();

    this.isConnecting = true;
    this.model = model || DEFAULT_OPENAI_REALTIME_MODEL;
    this._liveStopPromise = null;
    this.language = normalizeLanguage(language, this.model);
    this.prompt = typeof prompt === "string" && prompt.trim() ? prompt.trim() : null;
    this.includeLogprobs = Boolean(includeLogprobs);
    this.enableContextPruning = Boolean(enableContextPruning);
    this._completedItemIds = [];
    this.preconfigured = !!preconfigured;
    this.managed = options.mode === "enterprise";
    this.protocol = options.protocol ?? "openai-transcription-ga";
    this.connectTimeoutMs = options.connectTimeoutMs ?? WEBSOCKET_TIMEOUT_MS;
    this.sessionMaxMs = options.sessionMaxMs ?? SESSION_PREEMPT_MS;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.inputRate = inputRate || SAMPLE_RATE;
    this.captureRate = captureRate || this.inputRate;
    this.streamLabel = streamLabel || null;
    this.vadThreshold = vadThreshold ?? DEFAULT_VAD_THRESHOLD;
    this.completedSegments = [];
    this.pendingTranscriptions = new Set();
    this.serverAcksCommits = false;
    this.currentPartial = "";
    this.audioBytesSent = 0;
    this.speechStartedAt = null;
    this.itemTimings = new Map();
    this.openSpeechItems = new Set();
    this._unkeyedSpeechStarts = [];
    this.captureClock = createMeetingCaptureClock((this.inputRate * 2) / 1000);
    this._audibleThroughBytes = 0;
    this._committedThroughBytes = 0;
    this._speechStoppedAtBytes = null;
    this.speechStartedCount = 0;
    this._vadEventCount = 0;
    this._sessionExpired = false;
    this._connectionLossNotified = false;
    this._setupError = null;
    this._usesSocketFactory = Boolean(createSocket);
    this._livePreRoll = [];
    this._livePreRollBytes = 0;
    this.liveMeetingTurns =
      options.manualMeetingTurns && isLiveTranscribe(this.model)
        ? new OpenAILiveMeetingTurns({
            bytesPerMs: (this.inputRate * 2) / 1000,
            send: (event) => this.ws.send(JSON.stringify(event)),
            audioTime: (offset, endExclusive) => this._audioOffsetToEpochMs(offset, endExclusive),
            onPartial: (text) => this.onPartialTranscript?.(text),
            onFinal: (text, start, end, terminal) => {
              this.completedSegments.push(text);
              const fullText = this.getFullTranscript();
              const avgLogprob = computeMeanLogprob(terminal?.logprobs);
              if (avgLogprob !== null) {
                this.onFinalTranscript?.(fullText, start, end, { avgLogprob });
              } else {
                this.onFinalTranscript?.(fullText, start, end);
              }
              debugLogger.debug(
                `${this.providerLabel} turn completed`,
                this._logContext({
                  turnText: text.slice(0, 100),
                  totalLength: fullText.length,
                  segments: this.completedSegments.length,
                  ...(avgLogprob !== null ? { avgLogprob: Number(avgLogprob.toFixed(3)) } : {}),
                })
              );
            },
            onStall: () => {
              this.cleanup();
              if (!this.isDisconnecting) {
                this._notifyConnectionLost(new Error("Meeting transcription commit stalled"));
              }
            },
          })
        : null;

    // An explicit custom endpoint URL (Custom tab realtime) outranks OpenAI.
    const url = customUrl || "wss://api.openai.com/v1/realtime?intent=transcription";
    debugLogger.debug(`${this.providerLabel} connecting`, this._logContext({ model: this.model }));

    // Attested providers (Tinfoil) supply their socket via an async factory.
    let ws;
    const setupController = new AbortController();
    this._socketSetupAbort = setupController;
    try {
      ws = createSocket
        ? await createSocketWithTimeout(createSocket, this.connectTimeoutMs, setupController)
        : new WebSocket(
            url,
            withSystemProxyAgent(url, { headers: { Authorization: `Bearer ${apiKey}` } })
          );
      if (setupController.signal.aborted) {
        ws.close();
        setupController.signal.throwIfAborted();
      }
    } catch (err) {
      this.isConnecting = false;
      this.cleanup();
      throw this._safeError(tagWebSocketError(err));
    } finally {
      if (this._socketSetupAbort === setupController) this._socketSetupAbort = null;
    }

    return new Promise((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;

      this.connectionTimeout = setTimeout(() => {
        this.isConnecting = false;
        this.cleanup();
        reject(this._setupError ?? connectTimeoutError(`${this.providerLabel} connection timeout`));
      }, this.connectTimeoutMs);

      this.ws = ws;
      // A socket this client already let go of (a cancelled or timed-out connect)
      // still reports its own events; none may reach the callbacks.
      const socket = ws;

      this.ws.on("open", () => {
        if (this.ws !== socket) return;
        debugLogger.debug(`${this.providerLabel} WebSocket opened`, this._logContext());
      });

      this.ws.on("message", (data) => {
        if (this.ws !== socket) return;
        this.handleMessage(data);
      });

      this.ws.on("error", (error) => {
        if (this.ws !== socket) return;
        // Tagged before an enterprise session hides the message that identifies it.
        error = this._safeError(tagWebSocketError(error));
        const wasActive = this.isConnected;
        debugLogger.error(
          `${this.providerLabel} WebSocket error`,
          this._logContext({ error: error.message })
        );
        this.isConnecting = false;
        this.cleanup();
        if (this.pendingReject) {
          this.pendingReject(this._setupError ?? error);
          this.pendingReject = null;
          this.pendingResolve = null;
        }
        if (wasActive && !this.isDisconnecting) {
          this._notifyConnectionLost(error);
        } else if (!this.isDisconnecting) {
          this.onError?.(error);
        }
      });

      this.ws.on("close", (code, reason) => {
        if (this.ws !== socket) return;
        const wasActive = this.isConnected;
        this.isConnecting = false;
        debugLogger.debug(
          `${this.providerLabel} WebSocket closed`,
          this._logContext({
            code,
            reason: this.managed ? undefined : reason?.toString(),
            wasActive,
          })
        );
        if (this.pendingReject) {
          const error = closedBeforeReady(`WebSocket closed before ready (code: ${code})`, code);
          this.pendingReject(this._setupError ?? error);
          this.pendingReject = null;
          this.pendingResolve = null;
        }
        this.cleanup();
        if (wasActive && !this.isDisconnecting && !this._sessionExpired) {
          this.onSessionEnd?.({ text: this.getFullTranscript() });
          this._notifyConnectionLost(new Error(`Connection lost (code: ${code})`));
        }
      });
    });
  }

  handleMessage(data) {
    try {
      const event = JSON.parse(data.toString());
      if (this.liveMeetingTurns?.handleEvent(event)) return;

      switch (event.type) {
        case "transcription_session.created":
        case "session.created": {
          if (this.preconfigured) {
            // Server-side ephemeral token already configured the session;
            // sending an update would strip language and noise-reduction.
            // Echo the server's VAD + format — the only place preconfigured
            // (cloud) session settings ever appear in field logs.
            const sessionInput = event.session?.audio?.input;
            // The server picks the managed model when it mints the secret; the
            // session echo is where the client learns which one it got.
            this.model = sessionInput?.transcription?.model ?? this.model;
            debugLogger.debug(
              `${this.providerLabel} session created (preconfigured)`,
              this._logContext({
                model: this.model,
                turnDetection:
                  sessionInput?.turn_detection ?? event.session?.turn_detection ?? null,
                inputFormat: sessionInput?.format ?? event.session?.input_audio_format ?? null,
              })
            );
            this._markConnected();
          } else {
            debugLogger.debug(
              `${this.providerLabel} session created, sending configuration`,
              this._logContext({
                model: this.model,
                language: this.language,
                vadThreshold: this.vadThreshold,
              })
            );
            if (!this.ws || this.ws.readyState !== WebSocket.OPEN) break;
            const transcription = { model: this.model };
            const preview = this.protocol === "openai-transcription-preview";
            if (this.language) {
              if (!preview && isLiveTranscribe(this.model)) {
                transcription.languages = [this.language];
              } else {
                transcription.language = this.language;
              }
            }
            if (this.prompt && !isLiveTranscribe(this.model)) {
              transcription.prompt = this.prompt;
            }
            this.ws.send(
              JSON.stringify(
                preview
                  ? {
                      type: "transcription_session.update",
                      session: {
                        input_audio_format: "pcm16",
                        input_audio_transcription: transcription,
                        turn_detection: turnDetectionFor(this.model, this.vadThreshold),
                      },
                    }
                  : {
                      type: "session.update",
                      session: {
                        type: "transcription",
                        ...(this.includeLogprobs && !isLiveTranscribe(this.model)
                          ? { include: ["item.input_audio_transcription.logprobs"] }
                          : {}),
                        audio: {
                          input: {
                            format: { type: "audio/pcm", rate: this.inputRate },
                            transcription,
                            turn_detection: turnDetectionFor(this.model, this.vadThreshold),
                          },
                        },
                      },
                    }
              )
            );
          }
          break;
        }

        case "transcription_session.updated":
        case "session.updated": {
          if (this.pendingResolve) {
            debugLogger.debug(
              `${this.providerLabel} session configured`,
              this._logContext({
                model: this.model,
              })
            );
            this._markConnected();
          }
          break;
        }

        case "conversation.item.input_audio_transcription.delta": {
          const delta = event.delta || "";
          if (delta) {
            this.currentPartial += delta;
            this.onPartialTranscript?.(this.currentPartial);
          }
          break;
        }

        case "conversation.item.input_audio_transcription.completed": {
          if (isLiveTranscribe(this.model)) {
            this._handleLiveCommitEvent(event);
            break;
          }
          const transcript = (event.transcript || "").trim();
          if (transcript) {
            this.completedSegments.push(transcript);
          }
          this.currentPartial = "";
          const itemTiming = event.item_id ? this.itemTimings.get(event.item_id) : null;
          if (event.item_id) {
            this.itemTimings.delete(event.item_id);
            this.openSpeechItems.delete(event.item_id);
          }
          const speechTimestamp =
            itemTiming?.startTime ??
            this._unkeyedSpeechStarts.shift() ??
            this.speechStartedAt ??
            Date.now();
          const speechEndTimestamp =
            itemTiming?.endTime != null && itemTiming.endTime > speechTimestamp
              ? itemTiming.endTime
              : null;
          if (!this.openSpeechItems.size && !this._unkeyedSpeechStarts.length) {
            this.speechStartedAt = null;
          }
          if (transcript) {
            const fullText = this.getFullTranscript();
            const avgLogprob = computeMeanLogprob(event.logprobs);
            if (avgLogprob !== null) {
              this.onFinalTranscript?.(fullText, speechTimestamp, speechEndTimestamp, {
                avgLogprob,
              });
            } else {
              this.onFinalTranscript?.(fullText, speechTimestamp, speechEndTimestamp);
            }
            debugLogger.debug(
              `${this.providerLabel} turn completed`,
              this._logContext({
                turnText: transcript.slice(0, 100),
                totalLength: fullText.length,
                segments: this.completedSegments.length,
                ...(avgLogprob !== null ? { avgLogprob: Number(avgLogprob.toFixed(3)) } : {}),
              })
            );
          } else {
            debugLogger.debug(
              `${this.providerLabel} turn completed with empty transcript`,
              this._logContext({
                itemId: event.item_id,
                audioBytesSent: this.audioBytesSent,
              })
            );
          }
          if (event.item_id && this.enableContextPruning) {
            this._pruneConversationItem(event.item_id);
          }
          this.pendingTranscriptions.delete(event.item_id);
          this._onTurnSettled?.();
          break;
        }

        // Log-only by convention: completedSegments holds only server-confirmed
        // transcripts and onError is reserved for `error` events, so a failed
        // turn counts toward nothing and must not look like a connection problem.
        case "conversation.item.input_audio_transcription.failed": {
          if (isLiveTranscribe(this.model)) {
            this._handleLiveCommitEvent(event);
            break;
          }
          debugLogger.debug(
            `${this.providerLabel} turn transcription failed`,
            this._logContext({
              itemId: event.item_id,
              error: this.managed
                ? "Enterprise realtime transcription failed"
                : event.error?.message || event.error?.code || null,
            })
          );
          if (event.item_id) {
            this.itemTimings.delete(event.item_id);
            this.openSpeechItems.delete(event.item_id);
          } else if (this._unkeyedSpeechStarts.length > 0) {
            this._unkeyedSpeechStarts.shift();
          }
          this.pendingTranscriptions.delete(event.item_id);
          this._onTurnSettled?.();
          break;
        }

        case "input_audio_buffer.speech_started": {
          const startedAt = this._audioOffsetToEpochMs(event.audio_start_ms) ?? Date.now();
          this.speechStartedAt = startedAt;
          if (event.item_id) {
            if (!this.itemTimings.has(event.item_id) && this.itemTimings.size >= 64) {
              this.itemTimings.delete(this.itemTimings.keys().next().value);
            }
            const existing = this.itemTimings.get(event.item_id);
            this.itemTimings.set(event.item_id, {
              startTime: startedAt,
              endTime: existing?.endTime ?? null,
            });
            this.openSpeechItems.add(event.item_id);
          } else {
            if (this._unkeyedSpeechStarts.length >= 64) this._unkeyedSpeechStarts.shift();
            this._unkeyedSpeechStarts.push(startedAt);
          }
          this.speechStartedCount++;
          this._logVadEvent(event.type);
          break;
        }
        case "input_audio_buffer.committed":
          if (isLiveTranscribe(this.model)) {
            this._handleLiveCommitEvent(event);
            break;
          }
          this.serverAcksCommits = true;
          if (event.item_id) {
            this.pendingTranscriptions.add(event.item_id);
            if (!this.itemTimings.has(event.item_id) && this._unkeyedSpeechStarts.length > 0) {
              if (this.itemTimings.size >= 64) {
                this.itemTimings.delete(this.itemTimings.keys().next().value);
              }
              this.itemTimings.set(event.item_id, {
                startTime: this._unkeyedSpeechStarts.shift(),
                endTime: null,
              });
            }
            this.openSpeechItems.delete(event.item_id);
          } else {
            this.openSpeechItems.clear();
          }
          // A server-VAD commit covers audio up to its turn's end, not up to what had been
          // sent when this event arrived: a word sent in between is still uncommitted. A
          // commit with no known end moves nothing, so stop still sends its own.
          const isServerVadCommit = this._speechStoppedAtBytes !== null;
          if (isServerVadCommit) {
            this._committedThroughBytes = this._speechStoppedAtBytes;
            this._speechStoppedAtBytes = null;
          }
          this._onTurnSettled?.(isServerVadCommit ? "vad_committed" : "committed");
          this._logVadEvent(event.type);
          break;
        case "input_audio_buffer.speech_stopped": {
          const stoppedAt = this._audioOffsetToEpochMs(event.audio_end_ms, true);
          if (Number.isFinite(event.audio_end_ms)) {
            this._speechStoppedAtBytes = Math.round(
              (event.audio_end_ms * this.inputRate * 2) / 1000
            );
          }
          if (event.item_id) {
            this.openSpeechItems.delete(event.item_id);
            const existing = this.itemTimings.get(event.item_id);
            if (existing) {
              existing.endTime = stoppedAt;
            } else if (stoppedAt !== null) {
              this.itemTimings.set(event.item_id, { startTime: null, endTime: stoppedAt });
            }
          } else {
            this.openSpeechItems.clear();
          }
          this._logVadEvent(event.type);
          break;
        }

        case "error": {
          const errCode = event.error?.code;
          const rawMessage = event.error?.message || `${this.providerLabel} error`;
          // Only consumers that attach onSessionExpired (meetings) get the
          // reconnect path; others (dictation) keep the onError/onSessionEnd flow.
          if (errCode === "session_expired" && this.onSessionExpired) {
            debugLogger.warn(
              `${this.providerLabel} session expired`,
              this._logContext({ message: this.managed ? "Session expired" : rawMessage })
            );
            this._sessionExpired = true;
            if (this.liveMeetingTurns) {
              // The server no longer accepts audio or commits, even while the socket is open.
              // Close open turns now so draining the replaced socket does not wait on a dead
              // commit, and let meeting capture queue new frames for the replacement session.
              this.isConnected = false;
              this.bufferingAudio = false;
              this._livePreRoll = [];
              this._livePreRollBytes = 0;
              this.liveMeetingTurns.close();
            }
            this.onSessionExpired({ proactive: false });
            break;
          }
          if (errCode === "item_delete_invalid_item_id") {
            debugLogger.debug(
              `${this.providerLabel} ignored delete for already-expired item`,
              this._logContext({ code: errCode })
            );
            break;
          }
          const isEmptyBuffer =
            errCode === "input_audio_buffer_commit_empty" ||
            rawMessage.includes("buffer too small") ||
            rawMessage.includes("commit_empty");
          const errMsg = this.managed
            ? isEmptyBuffer
              ? "input_audio_buffer_commit_empty"
              : i18nMain.t("notes.upload.transcriptionFailed")
            : rawMessage;
          if (isEmptyBuffer) {
            debugLogger.debug(
              `${this.providerLabel} empty buffer (server VAD already committed)`,
              this._logContext({
                code: this.managed ? "input_audio_buffer_commit_empty" : errCode,
              })
            );
          } else {
            debugLogger.error(
              `${this.providerLabel} error event`,
              this._logContext({
                code: this.managed ? undefined : errCode,
                message: errMsg,
              })
            );
          }
          if (this.liveMeetingTurns?.handleCommitError(event)) break;
          const error = new Error(errMsg);
          if (this._liveCommit) {
            this._liveCommit.finish("failed");
            break;
          }
          if (this.pendingReject && !isEmptyBuffer) {
            if (this.preconfigured || !this._usesSocketFactory) {
              // Nothing is sent before a preconfigured session is ready, and OpenAI
              // refuses a session.update whole, so this session will never be ready.
              this.pendingReject(error);
              this.pendingReject = null;
              this.pendingResolve = null;
              this.cleanup();
            } else {
              // An OpenAI-compatible server may refuse one field and apply the rest.
              // If it never becomes ready, its own error explains why, not a timeout.
              this._setupError ??= error;
            }
            break;
          }
          this.onError?.(error);
          break;
        }

        default:
          break;
      }
    } catch (err) {
      debugLogger.error(
        `${this.providerLabel} message parse error`,
        this._logContext({ error: this._safeError(err).message })
      );
    }
  }

  _safeError(error) {
    if (!this.managed || error.messageKey) return error;
    return Object.assign(new Error(i18nMain.t("notes.upload.transcriptionFailed")), {
      code: /^Unexpected server response: (401|403)$/.test(error.message)
        ? "MANAGED_AUTH_REJECTED"
        : error.code,
      ...(error.networkCode && { networkCode: error.networkCode }),
    });
  }

  // Unlabelled sockets (dictation) keep their pre-label log shape exactly.
  _logContext(extra) {
    if (this.streamLabel == null) return extra;
    return { stream: this.streamLabel, ...extra };
  }

  // Throttled to first-3-then-every-50th: a normal meeting produces hundreds of
  // these, so ZERO over a whole meeting means server VAD never fired.
  _logVadEvent(type) {
    this._vadEventCount++;
    if (this._vadEventCount <= 3 || this._vadEventCount % 50 === 0) {
      debugLogger.debug(
        `${this.providerLabel} VAD event`,
        this._logContext({
          event: type,
          count: this._vadEventCount,
          audioBytesSent: this.audioBytesSent,
        })
      );
    }
  }

  _markConnected() {
    this._setupError = null;
    this.isConnected = true;
    this.isConnecting = false;
    clearTimeout(this.connectionTimeout);
    this.startKeepAlive();
    this._startSessionTimer();
    if (isLiveTranscribe(this.model)) this._flushColdStartBuffer();
    if (this.pendingResolve) {
      this.pendingResolve();
      this.pendingResolve = null;
      this.pendingReject = null;
    }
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

  _startSessionTimer() {
    clearTimeout(this._sessionTimer);
    this._sessionTimer = setTimeout(() => {
      if (!this.isConnected) return;
      debugLogger.debug(
        `${this.providerLabel} session approaching 60min limit, requesting reconnect`,
        this._logContext()
      );
      this.onSessionExpired?.({ proactive: true });
    }, this.sessionMaxMs ?? SESSION_PREEMPT_MS);
    this._sessionTimer.unref?.();
  }

  // A warm connection sits idle between dictations for up to 5 minutes and is
  // reused with no other liveness check; a network path that dies silently
  // (NAT/firewall drop, sleep/wake, VPN toggle) leaves isConnected stuck true
  // and the next recording gets sent into a dead socket.
  startKeepAlive() {
    this.stopKeepAlive();
    const socket = this.ws;
    if (!socket) return;

    socket.isAlive = true;
    socket.on("pong", () => {
      socket.isAlive = true;
    });

    this.keepAliveInterval = setInterval(
      () => {
        if (socket !== this.ws || socket.readyState !== WebSocket.OPEN) {
          this.stopKeepAlive();
          return;
        }
        if (socket.isAlive === false) {
          debugLogger.debug(
            `${this.providerLabel} keep-alive missed pong, terminating stale connection`,
            this._logContext()
          );
          socket.terminate();
          return;
        }
        socket.isAlive = false;
        try {
          socket.ping();
        } catch (err) {
          debugLogger.debug(
            `${this.providerLabel} keep-alive ping failed`,
            this._logContext({ error: this._safeError(err).message })
          );
          socket.terminate();
        }
      },
      this.idleTimeoutMs
        ? Math.min(KEEPALIVE_INTERVAL_MS, Math.floor(this.idleTimeoutMs / 2))
        : KEEPALIVE_INTERVAL_MS
    );
    this.keepAliveInterval.unref?.();
  }

  stopKeepAlive() {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
  }

  // OpenAI rejects PCM session rates below 24kHz, so 16kHz capture can't be
  // declared as-is; it is upsampled to the declared rate before sending.
  _resampleToInputRate(pcmBuffer) {
    if (this.captureRate === this.inputRate) return pcmBuffer;
    const src = toInt16Samples(pcmBuffer);
    if (src.length === 0) return Buffer.alloc(0);
    const ratio = this.inputRate / this.captureRate;
    const out = new Int16Array(Math.floor(src.length * ratio));
    for (let i = 0; i < out.length; i++) {
      const pos = i / ratio;
      const low = Math.floor(pos);
      const high = Math.min(low + 1, src.length - 1);
      out[i] = Math.round(src[low] + (src[high] - src[low]) * (pos - low));
    }
    return Buffer.from(out.buffer);
  }

  _audioOffsetToEpochMs(audioOffsetMs, endExclusive = false) {
    if (!Number.isFinite(audioOffsetMs) || this.captureClock.firstSampleAt === null) {
      return null;
    }
    return Math.round(
      this.captureClock.firstSampleAt + this.captureClock.elapsedMs(audioOffsetMs, endExclusive)
    );
  }

  _recordSentAudio(audioBuffer, capturedAt = null, audible = hasAudiblePcm(audioBuffer)) {
    const at = Number.isFinite(capturedAt) ? capturedAt : Date.now();
    this.captureClock.append(audioBuffer, at);
    this.audioBytesSent += audioBuffer.length;
    if (audible) this._audibleThroughBytes = this.audioBytesSent;
  }

  sendAudio(pcmBuffer, capturedAt = null) {
    if (isLiveTranscribe(this.model) && this.isDisconnecting) return false;
    const isOpen =
      this.ws?.readyState === WebSocket.OPEN && (!isLiveTranscribe(this.model) || this.isConnected);

    if (!isOpen) {
      if (this.bufferingAudio && this.coldStartBufferSize < COLD_START_BUFFER_MAX) {
        const copy = Buffer.from(pcmBuffer);
        this.coldStartBuffer.push(copy);
        this.coldStartTimestamps.push(capturedAt);
        this.coldStartBufferSize += copy.length;
      }
      return false;
    }

    this._flushColdStartBuffer();
    this._appendAudio(pcmBuffer, capturedAt);
    return true;
  }

  _flushColdStartBuffer() {
    if (!this.coldStartBuffer.length) return;
    debugLogger.debug(
      `${this.providerLabel} flushing cold-start buffer`,
      this._logContext({
        chunks: this.coldStartBuffer.length,
        bytes: this.coldStartBufferSize,
      })
    );
    for (let i = 0; i < this.coldStartBuffer.length; i++) {
      this._appendAudio(this.coldStartBuffer[i], this.coldStartTimestamps[i]);
    }
    this.coldStartBuffer = [];
    this.coldStartTimestamps = [];
    this.coldStartBufferSize = 0;
  }

  _appendAudio(pcmBuffer, capturedAt = null) {
    const audio = this._resampleToInputRate(Buffer.from(pcmBuffer));
    if (this.liveMeetingTurns) {
      const speech = hasLiveMeetingSpeech(audio, this.streamLabel);
      if (!speech && !this.liveMeetingTurns.hasAudio) {
        const maxPreRollBytes = LIVE_MEETING_PREROLL_MS * this.liveMeetingTurns.bytesPerMs;
        this._livePreRoll.push({ audio, capturedAt });
        this._livePreRollBytes += audio.length;
        while (this._livePreRollBytes > maxPreRollBytes && this._livePreRoll.length > 0) {
          this._livePreRollBytes -= this._livePreRoll.shift().audio.length;
        }
        return;
      }
      if (speech && !this.liveMeetingTurns.hasAudio && this._livePreRoll.length > 0) {
        for (const entry of this._livePreRoll) {
          this.ws.send(
            JSON.stringify({
              type: "input_audio_buffer.append",
              audio: entry.audio.toString("base64"),
            })
          );
          this._recordSentAudio(entry.audio, entry.capturedAt, false);
        }
        this._livePreRoll = [];
        this._livePreRollBytes = 0;
      }
      this.ws.send(
        JSON.stringify({ type: "input_audio_buffer.append", audio: audio.toString("base64") })
      );
      this._recordSentAudio(audio, capturedAt, speech);
      this.liveMeetingTurns.recordAudio(this.audioBytesSent, audio.length, speech);
      return;
    }
    const audible = hasAudiblePcm(audio);
    this.ws.send(
      JSON.stringify({ type: "input_audio_buffer.append", audio: audio.toString("base64") })
    );
    this._recordSentAudio(audio, capturedAt, audible);
  }

  async disconnect({ commit = true } = {}) {
    if (isLiveTranscribe(this.model)) {
      if (!commit) {
        this._liveCommit?.finish("aborted");
        this.liveMeetingTurns?.close({ discard: true });
        this._closeLiveSocket();
        return { text: "", model: this.model, finalStatus: "aborted" };
      }
      this._liveStopPromise ??= this.liveMeetingTurns
        ? this._drainLiveMeeting()
        : this._commitLiveInput();
      return this._liveStopPromise;
    }

    const result = () => ({ text: this.getFullTranscript(), model: this.model });
    this._socketSetupAbort?.abort();
    debugLogger.debug(
      `${this.providerLabel} disconnect`,
      this._logContext({
        audioBytesSent: this.audioBytesSent,
        segments: this.completedSegments.length,
        textLength: this.getFullTranscript().length,
        // Discriminates "VAD never fired" from "turns fired but empty/failed".
        speechStartedCount: this.speechStartedCount,
        readyState: this.ws?.readyState,
      })
    );

    if (this.pendingReject) {
      this.pendingReject(new Error("Realtime connection cancelled"));
      this.pendingReject = null;
      this.pendingResolve = null;
      this.isDisconnecting = true;
      this.cleanup();
      this.isDisconnecting = false;
      return result();
    }

    if (!this.ws) return result();

    this.isDisconnecting = true;

    if (this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.once("open", () => this.ws?.close());
      this.isDisconnecting = false;
      return result();
    }

    if (this.ws.readyState === WebSocket.OPEN) {
      const hasUncommittedSpeech =
        this._audibleThroughBytes > this._committedThroughBytes || this.openSpeechItems.size > 0;
      const shouldSendCommit = commit && hasUncommittedSpeech;
      const shouldAwaitPending =
        commit && (shouldSendCommit || this.pendingTranscriptions.size > 0);
      if (shouldAwaitPending) {
        const prevOnError = this.onError;
        await new Promise((resolve) => {
          const done = () => {
            clearTimeout(tid);
            this._onTurnSettled = null;
            this.onError = prevOnError;
            resolve();
          };

          const tid = setTimeout(() => {
            debugLogger.debug(
              `${this.providerLabel} commit timeout, using accumulated text`,
              this._logContext()
            );
            done();
          }, disconnectCommitTimeoutMs(this.audioBytesSent));

          // VAD can have several committed turns still transcribing. A terminal
          // event ends the wait only after all known items have settled and,
          // since an earlier turn can finish before our commit lands, after
          // the server acks that commit. Servers that never send `committed`
          // (Tinfoil) settle on the terminal event alone.
          let commitAcknowledged = !shouldSendCommit;
          this._onTurnSettled = (reason) => {
            if (reason === "committed") commitAcknowledged = true;
            const acknowledged = commitAcknowledged || !this.serverAcksCommits;
            if (reason === "closed" || (acknowledged && !this.pendingTranscriptions.size)) {
              done();
            }
          };

          this.onError = (err) => {
            if (
              err?.message?.includes("buffer too small") ||
              err?.message?.includes("commit_empty")
            ) {
              this._onTurnSettled?.("committed");
            } else {
              prevOnError?.(err);
            }
          };

          if (shouldSendCommit) {
            try {
              this.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
            } catch {
              done();
            }
          } else {
            debugLogger.debug(
              `${this.providerLabel} skipping manual commit on silent trailing buffer`,
              this._logContext({
                bytesSinceLastCommit: this.audioBytesSent - this._committedThroughBytes,
                pendingTranscriptions: this.pendingTranscriptions.size,
              })
            );
          }
        });
      }

      this.ws?.close();
    }

    this.cleanup();
    this.isDisconnecting = false;
    return result();
  }

  _handleLiveCommitEvent(event) {
    const commit = this._liveCommit;
    if (!commit || !event.item_id) return;
    if (event.type === "input_audio_buffer.committed") {
      commit.itemId ??= event.item_id;
    } else {
      // The terminal event may get here before the commit acknowledgment.
      commit.terminalEvents.set(event.item_id, event);
    }
    const terminal = commit.terminalEvents.get(commit.itemId);
    if (!terminal) return;
    if (
      terminal.type !== "conversation.item.input_audio_transcription.completed" ||
      typeof terminal.transcript !== "string"
    ) {
      commit.finish("failed");
      return;
    }
    const text = terminal.transcript.trim();
    this.currentPartial = "";
    if (text) this.completedSegments.push(text);
    commit.finish("completed", text);
    if (text) this.onFinalTranscript?.(text, Date.now());
  }

  async _commitLiveInput() {
    this.isDisconnecting = true;
    const model = this.model;
    try {
      if (!this.isConnected || this.ws?.readyState !== WebSocket.OPEN || !this.audioBytesSent) {
        return { text: "", model, finalStatus: "failed" };
      }
      return await new Promise((resolve) => {
        const finish = (finalStatus, text = "") => {
          clearTimeout(timeout);
          this._liveCommit = null;
          resolve({ text, model, finalStatus });
        };
        const timeout = setTimeout(() => finish("failed"), LIVE_TRANSCRIBE_COMMIT_TIMEOUT_MS);
        this._liveCommit = { finish, itemId: null, terminalEvents: new Map() };
        try {
          this.ws.send(JSON.stringify({ type: "input_audio_buffer.commit" }));
        } catch {
          finish("failed");
        }
      });
    } finally {
      this._closeLiveSocket();
      this.isDisconnecting = false;
    }
  }

  async _drainLiveMeeting() {
    this.isDisconnecting = true;
    const turns = this.liveMeetingTurns;
    try {
      if (this._sessionExpired) turns.close();
      await turns.drain();
      if (turns.aborted) return { text: "", model: this.model, finalStatus: "aborted" };
      return {
        text: this.getFullTranscript(),
        model: this.model,
        finalStatus: turns.incomplete ? "failed" : "completed",
        partialTranscript: turns.incomplete,
      };
    } finally {
      this._closeLiveSocket();
      this.isDisconnecting = false;
    }
  }

  _closeLiveSocket() {
    this.pendingReject?.(new Error("Realtime connection cancelled"));
    this.pendingReject = null;
    this.pendingResolve = null;
    this.cleanup();
  }

  cleanup() {
    this._socketSetupAbort?.abort();
    this._socketSetupAbort = null;
    clearTimeout(this.connectionTimeout);
    this.connectionTimeout = null;
    clearTimeout(this._sessionTimer);
    this._sessionTimer = null;
    this.stopKeepAlive();
    // A socket that dies mid-commit can never deliver the turn.
    this._onTurnSettled?.("closed");
    this._liveCommit?.finish("failed");
    this.liveMeetingTurns?.close();
    this._livePreRoll = [];
    this._livePreRollBytes = 0;

    if (this.ws) {
      try {
        this.ws.close();
      } catch {}
      this.ws = null;
    }

    this.isConnected = false;
    this.isConnecting = false;
    this.bufferingAudio = false;
    this.speechStartedAt = null;
    this.itemTimings.clear();
    this.openSpeechItems.clear();
    this._unkeyedSpeechStarts = [];
    this._completedItemIds = [];
  }

  _pruneConversationItem(itemId) {
    this._completedItemIds.push(itemId);
    while (this._completedItemIds.length > MAX_RETAINED_CONVERSATION_ITEMS) {
      const oldItemId = this._completedItemIds.shift();
      if (!oldItemId || this.ws?.readyState !== WebSocket.OPEN) continue;
      try {
        this.ws.send(JSON.stringify({ type: "conversation.item.delete", item_id: oldItemId }));
      } catch {
        break;
      }
    }
  }
}

module.exports = OpenAIRealtimeStreaming;
module.exports.disconnectCommitTimeoutMs = disconnectCommitTimeoutMs;
module.exports.normalizeLanguage = normalizeLanguage;
module.exports.hasAudiblePcm = hasAudiblePcm;
module.exports.computeMeanLogprob = computeMeanLogprob;
