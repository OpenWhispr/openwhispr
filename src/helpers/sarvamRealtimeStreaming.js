const WebSocket = require("ws");
const { withSystemProxyAgent } = require("./systemProxyWebSocket");
const debugLogger = require("./debugLogger");
const { resolveSarvamMode, sarvamLanguage, sarvamKeyterms } = require("../utils/sarvam");
const { providerError, providerHttpError, PROVIDER_ERROR_CODES } = require("./providerHttpErrors");
const {
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
} = require("./streamingCloseError");
const { createDownsample24kTo16kState, downsample24kTo16k } = require("../utils/audioUtils");
const { joinTranscriptSegments } = require("../utils/transcriptJoiner");
const { captureStartFromDelivery, createMeetingCaptureClock } = require("./meetingCaptureClock");

// Sarvam discards an audio frame over 16,000 bytes, and a stalled main process can
// coalesce system-audio reads well past that. 8,000 bytes is 250 ms at 16 kHz.
const MAX_FRAME_BYTES = 8000;
// Sarvam closes a socket that receives nothing for 60 seconds.
const KEEPALIVE_MS = 20000;
// A refused key or spent budget fails every reconnect and batch retry the same way.
const ACCOUNT_FAILURES = new Set([
  PROVIDER_ERROR_CODES.AUTH_FAILED,
  PROVIDER_ERROR_CODES.ACCESS_DENIED,
  PROVIDER_ERROR_CODES.QUOTA_EXHAUSTED,
]);
// Matches the other meeting clients: stop keeps the finals that already arrived.
const MEETING_STOP_WAIT_MS = 5000;
// Keyterms ride in the WebSocket URL, and Sarvam's gateway refuses a request line over
// about 8 KB. Indic script percent-encodes at nine bytes a character, so a full
// dictionary of long native-script terms would refuse every connection.
const MAX_KEYTERMS_QUERY_BYTES = 6000;
// Sarvam closes a socket that exceeds its connection rate with 1003 and this reason.
const RATE_LIMIT_CLOSE = /rate limit/i;

function realtimeKeyterms(keyterms) {
  const terms = [];
  for (const term of sarvamKeyterms(keyterms)) {
    const query = new URLSearchParams({ keyterms: JSON.stringify([...terms, term]) });
    if (query.toString().length <= MAX_KEYTERMS_QUERY_BYTES) terms.push(term);
  }
  return terms;
}

function closeError(code, reason) {
  if (RATE_LIMIT_CLOSE.test(reason))
    return providerError(PROVIDER_ERROR_CODES.RATE_LIMITED, {
      provider: "Sarvam AI",
      surface: "transcription",
    });
  return closedBeforeReady(
    `Sarvam connection closed before completion (${code}${reason ? `: ${reason}` : ""})`,
    code
  );
}

function fatalError(message, body = JSON.stringify(message)) {
  if (!Number.isInteger(message.status_code))
    return new Error(message.message || "Sarvam transcription failed");
  const error = providerHttpError({
    provider: "Sarvam AI",
    surface: "transcription",
    status: message.status_code,
    body,
  });
  if (ACCOUNT_FAILURES.has(error.code)) error.fatal = true;
  return error;
}

class SarvamRealtimeStreaming {
  constructor(WebSocketImpl = WebSocket) {
    this.WebSocketImpl = WebSocketImpl;
    this.isConnected = false;
    this.audioBytesSent = 0;
    this.utterances = new Map();
    this.pendingUtterances = new Set();
  }

  async connect({ apiKey, model, language, keyterms, sarvamMode, returnTimestamps = false }) {
    if (!apiKey) {
      throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
        provider: "Sarvam AI",
        surface: "transcription",
      });
    }
    if (model !== "saaras:v4" && model !== "saaras:v3") {
      throw providerError(PROVIDER_ERROR_CODES.MODEL_NOT_FOUND, {
        provider: "Sarvam AI",
        surface: "transcription",
        model,
      });
    }
    this.model = model;
    const url = new URL("wss://api.sarvam.ai/speech-to-text-realtime/ws");
    const hint = sarvamLanguage(language);
    url.search = new URLSearchParams({
      language_code: hint === "od-IN" ? "or-IN" : hint || "auto",
      model: model === "saaras:v3" ? "saaras:v3-realtime" : model,
      encoding: "linear16",
      sample_rate: "16000",
      mode: resolveSarvamMode(sarvamMode),
      stream_type: "fast",
    }).toString();
    if (returnTimestamps) url.searchParams.set("return_timestamps", "true");
    const terms = model === "saaras:v4" ? realtimeKeyterms(keyterms) : [];
    if (terms.length) url.searchParams.set("keyterms", JSON.stringify(terms));

    const ws = new this.WebSocketImpl(
      url,
      withSystemProxyAgent(url, {
        headers: { "Api-Subscription-Key": apiKey },
        handshakeTimeout: 10000,
      })
    );
    this.ws = ws;
    this.ready = Promise.withResolvers();
    this.timer = setTimeout(
      () => this.fail(connectTimeoutError("Sarvam connection timed out")),
      10000
    );
    ws.on("message", (data) => {
      if (this.closed) return;
      try {
        this.handleMessage(JSON.parse(data));
      } catch (error) {
        this.fail(error);
      }
    });
    ws.on("unexpected-response", (_request, response) => {
      let body = "";
      const refuse = () => this.fail(fatalError({ status_code: response.statusCode }, body));
      response.on("error", (error) => this.fail(error));
      // Only these bodies change the error: a 429 is an exhausted seat budget or
      // throttling, and a 400 names what it refused. Any other status is final at once.
      if (response.statusCode !== 400 && response.statusCode !== 429) {
        refuse();
        return;
      }
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk.slice(0, 8192 - body.length);
        if (body.length === 8192) refuse();
      });
      response.on("end", refuse);
    });
    ws.on("error", (error) => this.fail(tagWebSocketError(error)));
    ws.on("close", (code, reason) => {
      if (!this.closed) this.fail(closeError(code, reason?.toString() ?? ""));
    });
    return this.ready.promise;
  }

  handleMessage(message) {
    switch (message.event) {
      case "session.begin":
        clearTimeout(this.timer);
        this.isConnected = true;
        this.keepalive = setInterval(
          () => this.ws.send(JSON.stringify({ event: "ping" })),
          KEEPALIVE_MS
        );
        this.keepalive.unref?.();
        this.ready.resolve();
        break;
      case "vad.speech_start":
      case "vad.speech_end":
        // Both identify an utterance even if its partial transcript never arrives.
        this.markPendingUtterance(message.utterance_idx);
        break;
      case "transcript.partial":
        if (typeof message.text === "string") {
          if (message.text.trim()) this.markPendingUtterance(message.utterance_idx);
          this.onPartialTranscript?.(message.text);
        }
        break;
      case "transcript.final":
        if (!Number.isInteger(message.utterance_idx) || typeof message.text !== "string") {
          throw new Error("Invalid Sarvam final transcript");
        }
        if (this.utterances.has(message.utterance_idx)) break;
        this.pendingUtterances.delete(message.utterance_idx);
        this.utterances.set(message.utterance_idx, message.text.trim());
        this.emitFinal(message.text.trim(), message.start_s);
        break;
      case "session.end":
        if (!this.final) throw new Error("Sarvam ended the recording before stop");
        this.result = {
          text: this.fullText(),
          model: this.model,
          audioBytesSent: this.audioBytesSent,
        };
        this.final.resolve(this.result);
        this.close();
        break;
      case "error":
        if (message.is_fatal !== false) throw fatalError(message);
        debugLogger.warn("Sarvam reported a recoverable error", {
          code: message.code,
          message: message.message,
        });
        break;
    }
  }

  markPendingUtterance(index) {
    if (Number.isInteger(index) && !this.utterances.has(index)) this.pendingUtterances.add(index);
  }

  fullText() {
    return joinTranscriptSegments(
      [...this.utterances]
        .sort(([a], [b]) => a - b)
        .map(([, text]) => text)
        .filter(Boolean)
    );
  }

  emitFinal() {
    this.onFinalTranscript?.(this.fullText());
  }

  sendAudio(pcm) {
    if (!this.isConnected || this.final) return false;
    if (this.ws.bufferedAmount > 2 * 1024 * 1024) {
      this.fail(new Error("Sarvam audio upload could not keep up with the recording"));
      return false;
    }
    for (let start = 0; start < pcm.length; start += MAX_FRAME_BYTES) {
      const audio = pcm.toString("base64", start, start + MAX_FRAME_BYTES);
      this.ws.send(JSON.stringify({ event: "audio_input", audio }));
    }
    this.audioBytesSent += pcm.length;
    return true;
  }

  async finalize() {
    if (this.failure) throw this.failure;
    if (this.final) return this.final.promise;
    if (!this.isConnected) throw new Error("Sarvam connection is not ready");
    this.final = Promise.withResolvers();
    this.timer = setTimeout(() => this.fail(new Error("Sarvam final transcript timed out")), 15000);
    // 'end' drains the current utterance; each earlier final covers just one utterance.
    this.ws.send(JSON.stringify({ event: "end" }));
    return this.final.promise;
  }

  fail(error) {
    if (this.closed) return;
    debugLogger.warn("Sarvam stream failed", { error: error.message, code: error.code });
    this.failure = error;
    const wasConnected = this.isConnected;
    this.ready?.reject(error);
    this.final?.reject(error);
    this.close();
    if (wasConnected) {
      if (!this.final && this.onConnectionLost) this.onConnectionLost(error);
      else this.onError?.(error);
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.isConnected = false;
    clearTimeout(this.timer);
    clearInterval(this.keepalive);
    if (this.ws?.readyState === WebSocket.CONNECTING) this.ws.terminate();
    else this.ws?.close();
    this.onClose?.();
  }

  async disconnect() {
    const error = new Error("Sarvam recording cancelled");
    this.ready?.reject(error);
    this.final?.reject(error);
    this.close();
    return this.result || { text: "", model: this.model, audioBytesSent: this.audioBytesSent };
  }
}

// Meetings provide independent 24 kHz microphone and system tracks and consume
// individual timestamped segments. Dictation already supplies 16 kHz audio.
class SarvamMeetingStreaming extends SarvamRealtimeStreaming {
  constructor(WebSocketImpl) {
    super(WebSocketImpl);
    this.completedSegments = [];
    this.remainder = Buffer.alloc(0);
    this.resampleState = createDownsample24kTo16kState();
    this.sessionStartedAt = null;
    this.captureClock = createMeetingCaptureClock();
  }

  connect(options) {
    return super.connect({ ...options, returnTimestamps: true });
  }

  sendAudio(buffer, capturedAt = null) {
    if (!this.isConnected || this.final) return false;
    const at = capturedAt ?? captureStartFromDelivery(buffer, Date.now());
    this.captureClock.append(buffer, at);
    this.sessionStartedAt = this.captureClock.firstSampleAt;
    const pcm = this.remainder.length ? Buffer.concat([this.remainder, buffer]) : buffer;
    // Three 24 kHz samples produce two 16 kHz samples. Preserve phase across IPC frames.
    const usable = pcm.length - (pcm.length % 6);
    this.remainder = pcm.subarray(usable);
    return (
      usable === 0 ||
      super.sendAudio(downsample24kTo16k(pcm.subarray(0, usable), this.resampleState))
    );
  }

  emitFinal(text, startSeconds) {
    if (!text) return;
    this.completedSegments.push(text);
    // Sarvam's schema types start_s as a string.
    const seconds = parseFloat(startSeconds);
    const timestamp =
      this.sessionStartedAt !== null && Number.isFinite(seconds)
        ? Math.round(this.sessionStartedAt + this.captureClock.elapsedMs(seconds * 1000))
        : Date.now();
    this.onFinalTranscript?.(text, timestamp);
  }

  async disconnect({ commit = true } = {}) {
    if (!commit) return super.disconnect();
    let result;
    if (this.isConnected && this.audioBytesSent) {
      // Stop reports a partial transcript for the whole meeting after both tracks drain.
      this.onError = null;
      const giveUp = setTimeout(() => super.disconnect(), MEETING_STOP_WAIT_MS);
      result = await this.finalize().catch(() => undefined);
      clearTimeout(giveUp);
    }
    result ??= await super.disconnect();
    // A dropped socket may have accepted audio before even its first VAD event.
    // A local timeout on silence has no failed socket or unfinished utterance.
    const interrupted = this.audioBytesSent > 0 && Boolean(this.failure);
    return {
      ...result,
      text: this.fullText(),
      ...((interrupted || this.pendingUtterances.size > 0) && { partialTranscript: true }),
    };
  }
}

module.exports = { SarvamRealtimeStreaming, SarvamMeetingStreaming };
