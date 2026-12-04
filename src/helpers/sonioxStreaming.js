const WebSocket = require("ws");
const debugLogger = require("./debugLogger");
const { providerError, providerHttpError, PROVIDER_ERROR_CODES } = require("./providerHttpErrors");
const {
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
} = require("./streamingCloseError");

const SONIOX_WS_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
const DEFAULT_MODEL = "stt-rt-v6";
const WEBSOCKET_TIMEOUT_MS = 15000;
const FINALIZE_TIMEOUT_MS = 3000;
// Soniox closes a socket that hears nothing for 20 s.
const KEEPALIVE_INTERVAL_MS = 5000;
const COLD_START_BUFFER_MAX = 3 * 16000 * 2; // 3 seconds of 16-bit PCM at 16kHz
// Soniox caps the start message's context object at 8,000 tokens (~10,000 chars)
// and rejects larger payloads with invalid_request. Keep serialized JSON well below.
const MAX_CONTEXT_JSON_CHARS = 8000;
const MAX_ERROR_BODY_BYTES = 8192;
const ALLOWED_KEEP_ALIVE_SECONDS = new Set([0, 30, 60, 120, 300]);
const CONTROL_CHARS_RE = /[\r\n\u2028\u2029\0]+/g;

function normalizeSonioxKeepAliveSeconds(value) {
  const seconds = Number(value);
  return ALLOWED_KEEP_ALIVE_SECONDS.has(seconds) ? seconds : 0;
}

// "vi, en" → ["vi", "en"]. The dictation language (when not auto) leads.
function sonioxLanguageHints(language, hintsText) {
  const sanitized = String(hintsText || "").replace(CONTROL_CHARS_RE, " ");
  const codes = [language, ...sanitized.split(/[\s,;]+/)]
    .map((code) => (typeof code === "string" ? code.trim().toLowerCase().split("-")[0] : ""))
    .filter((code) => /^[a-z]{2,3}$/.test(code));
  return [...new Set(codes)];
}

// Normalize, deduplicate, and bound context.terms so a large custom dictionary
// never exceeds Soniox's ~10,000-char / 8,000-token context limit.
function sonioxContextTerms(terms) {
  if (!Array.isArray(terms) || terms.length === 0) return [];
  const seen = new Set();
  const out = [];
  // Length of `{"terms":[]}` is 12 chars.
  let usedChars = 12;
  for (const raw of terms) {
    if (typeof raw !== "string") continue;
    const clean = raw.replace(CONTROL_CHARS_RE, " ").trim();
    if (!clean) continue;
    const key = clean.normalize("NFC").toLowerCase();
    if (seen.has(key)) continue;
    const serializedLen = JSON.stringify(clean).length;
    const added = serializedLen + (out.length > 0 ? 1 : 0);
    if (usedChars + added > MAX_CONTEXT_JSON_CHARS) continue;
    seen.add(key);
    out.push(clean);
    usedChars += added;
    if (usedChars + 4 > MAX_CONTEXT_JSON_CHARS) break;
  }
  return out;
}

function normalizeSonioxStatus(code) {
  if (Number.isInteger(code) && code >= 100 && code < 600) return code;
  const parsed = Number(code);
  if (Number.isInteger(parsed) && parsed >= 100 && parsed < 600) return parsed;
  return 0;
}

function classifySonioxError({ status, body, headers, model }) {
  return providerHttpError({
    provider: "Soniox",
    status: normalizeSonioxStatus(status),
    body,
    headers,
    model,
    surface: "transcription",
  });
}

// Never sets `translation`: the transcript stays in the languages spoken.
function buildConfigMessage({ model, languageHints, terms }) {
  const config = {
    model: model || DEFAULT_MODEL,
    audio_format: "pcm_s16le",
    sample_rate: 16000,
    num_channels: 1,
    enable_language_identification: true,
  };
  if (languageHints?.length) config.language_hints = languageHints;
  const contextTerms = sonioxContextTerms(terms);
  if (contextTerms.length) config.context = { terms: contextTerms };
  return config;
}

// Filler words / hesitations to strip from assembled text.
// Soniox uses sub-word (BPE) tokenization, so fillers must be removed from the
// joined text rather than individual tokens. Word edges are Unicode-aware so a
// Vietnamese word ending in "um" (after a diacritic letter) is never cut.
const FILLER_WORD = "(?:uh+|um+|yyy+|eee+|mmm+)";
const EDGE_BEFORE = "(?<![\\p{L}\\p{N}_])";
const EDGE_AFTER = "(?![\\p{L}\\p{N}_])";
const FILLER_RE = new RegExp(`\\s*,?\\s*${EDGE_BEFORE}${FILLER_WORD}${EDGE_AFTER}[,.]?\\s*`, "giu");
const LEADING_FILLER_RE = new RegExp(`^\\s*,?\\s*${EDGE_BEFORE}${FILLER_WORD}${EDGE_AFTER}`, "iu");
const POST_SENTENCE_CAP_RE = /([.!?]\s+)(\p{Ll})/gu;

function removeFillers(text) {
  const hadLeadingFiller = LEADING_FILLER_RE.test(text);
  let result = text.replace(FILLER_RE, (match, offset, fullText) => {
    // Preserve sentence-ending periods consumed by [,.]? in the regex.
    // "word, uh. Next" → ". " (period is sentence boundary)
    // "OK. Uh. Next"   → " "  (filler is standalone sentence)
    if (match.includes(".")) {
      const moreTextAfter = offset + match.length < fullText.length;
      if (moreTextAfter) {
        const textBeforeMatch = fullText.slice(0, offset).trimEnd();
        const isStandaloneFiller = textBeforeMatch === "" || /[.!?]$/.test(textBeforeMatch);
        if (!isStandaloneFiller) return ". ";
      }
    }
    return " ";
  });
  result = result.replace(/ {2,}/g, " ").trim();
  result = result.replace(POST_SENTENCE_CAP_RE, (_, punct, letter) => punct + letter.toUpperCase());
  if (hadLeadingFiller) {
    result = result.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
  }
  return result;
}

// One Soniox real-time session per dictation. A warm (pre-opened) instance
// already carries its config and idles on keepalives until the start uses it.
class SonioxStreaming {
  constructor() {
    this.url = SONIOX_WS_URL;
    this.ws = null;
    this.isConnected = false;
    this.model = DEFAULT_MODEL;
    this.failure = null;
    this.finalPromise = null;
    this.finalTexts = [];
    this.audioBytesSent = 0;
    this.finalizedBytes = 0;
    this.pendingAudio = null;
    this.pendingAudioBytes = 0;
    this.finalizeWaiter = null;
    this.keepAliveTimer = null;
    this.lastSentAt = 0;
    this.disconnecting = false;
    this._cancelConnect = null;
    this.onPartialTranscript = null;
    this.onFinalTranscript = null;
    this.onError = null;
    this.onSessionEnd = null;
    this.onClose = null;
  }

  // Frames offered before the socket opens are held, then sent in order.
  beginConnecting() {
    if (!this.pendingAudio) {
      this.pendingAudio = [];
      this.pendingAudioBytes = 0;
    }
  }

  getFullTranscript() {
    return removeFillers(this.finalTexts.join(""));
  }

  async connect({ apiKey, model, languageHints, terms } = {}) {
    if (!apiKey) {
      throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
        provider: "Soniox",
        surface: "transcription",
      });
    }
    if (this.disconnecting) {
      throw Object.assign(new Error("Soniox connection cancelled"), {
        code: "TRANSCRIPTION_CANCELLED",
      });
    }
    this.model = model || DEFAULT_MODEL;
    this.beginConnecting();
    const config = buildConfigMessage({ model: this.model, languageHints, terms });
    debugLogger.debug(
      "Soniox connecting",
      {
        model: config.model,
        languageHints: config.language_hints,
        contextTerms: config.context?.terms.length || 0,
      },
      "streaming"
    );

    await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        this._cancelConnect = null;
        clearTimeout(timer);
        if (error) {
          this.cleanup();
          reject(error);
        } else {
          resolve();
        }
      };
      this._cancelConnect = () =>
        settle(
          Object.assign(new Error("Soniox connection cancelled"), {
            code: "TRANSCRIPTION_CANCELLED",
          })
        );
      const timer = setTimeout(() => {
        const error = connectTimeoutError("Soniox WebSocket connection timeout");
        this.failure = error;
        settle(error);
      }, WEBSOCKET_TIMEOUT_MS);
      timer.unref?.();
      // The key rides on the handshake; `api_key` in the config is refused from 15 Jan 2027.
      const ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${apiKey}` } });
      this.ws = ws;

      ws.on("open", () => {
        if (this.ws !== ws || this.disconnecting) return;
        ws.send(JSON.stringify(config));
        this.isConnected = true;
        this.lastSentAt = Date.now();
        this.flushPendingAudio();
        this.startKeepAlive();
        settle();
      });
      ws.on("message", (data) => {
        if (this.ws === ws && !this.disconnecting) this.handleMessage(data);
      });
      ws.on("unexpected-response", (_request, response) => {
        if (this.ws !== ws || this.disconnecting) return;
        let body = "";
        let done = false;
        const refuse = () => {
          if (done) return;
          done = true;
          const error = classifySonioxError({
            status: response.statusCode,
            body,
            headers: response.headers,
            model: this.model,
          });
          this.failure = error;
          settle(error);
        };
        response.on("error", refuse);
        response.setEncoding?.("utf8");
        response.on("data", (chunk) => {
          if (done) return;
          body += chunk.slice(0, MAX_ERROR_BODY_BYTES - body.length);
          if (body.length >= MAX_ERROR_BODY_BYTES) refuse();
        });
        response.on("end", refuse);
      });
      ws.on("error", (error) => {
        if (this.ws !== ws || this.disconnecting) return;
        const tagged = tagWebSocketError(error);
        debugLogger.error("Soniox WebSocket error", { error: tagged.message }, "streaming");
        if (!settled) {
          this.failure = tagged;
          return settle(tagged);
        }
        this.failure = tagged;
        this.rejectFinalize(tagged);
        this.cleanup();
        this.onError?.(tagged);
      });
      ws.on("close", (code, reason) => {
        debugLogger.debug(
          "Soniox WebSocket closed",
          { code, reason: reason?.toString() },
          "streaming"
        );
        if (this.disconnecting) return;
        if (!settled) {
          const error = closedBeforeReady(
            `Soniox WebSocket closed before ready (code: ${code})`,
            code
          );
          this.failure = error;
          return settle(error);
        }
        if (this.ws !== ws) return;
        const wasConnected = this.isConnected;
        this.failure =
          this.failure ||
          closedBeforeReady(`Soniox WebSocket closed unexpectedly (code: ${code})`, code);
        this.cleanup();
        if (wasConnected) {
          this.onSessionEnd?.({ text: this.getFullTranscript() });
        }
      });
    });
  }

  handleMessage(data) {
    let res;
    try {
      res = JSON.parse(data.toString());
    } catch (err) {
      debugLogger.error("Soniox message parse error", { error: err.message }, "streaming");
      return;
    }

    if (res.error_code) {
      const error = classifySonioxError({
        status: res.error_code,
        body: res.error_message || JSON.stringify(res),
        model: this.model,
      });
      debugLogger.error(
        "Soniox error response",
        { code: res.error_code, message: error.technicalDetails?.underlyingError },
        "streaming"
      );
      this.failure = error;
      this.rejectFinalize(error);
      this.cleanup();
      this.onError?.(error);
      return;
    }

    let finished = false;
    let newFinal = false;
    const partial = [];
    for (const token of res.tokens || []) {
      if (token.text === "<fin>") {
        finished = true;
        continue;
      }
      if (!token.text || token.text === "<end>" || token.text === "\uFFFD") continue;
      if (token.is_final) {
        this.finalTexts.push(token.text);
        newFinal = true;
      } else {
        partial.push(token.text);
      }
    }

    // Like the other streaming providers: finals are the whole committed text so
    // far, partials only the words not yet final.
    if (newFinal) this.onFinalTranscript?.(this.getFullTranscript());
    this.onPartialTranscript?.(partial.length ? removeFillers(partial.join("")) : "");

    if (finished && this.finalizeWaiter) {
      const waiter = this.finalizeWaiter;
      this.finalizeWaiter = null;
      clearTimeout(waiter.timer);
      this.finalizedBytes = waiter.bytes;
      debugLogger.debug(
        "Soniox finalized",
        { finalizeMs: Date.now() - waiter.sentAt, textLength: this.getFullTranscript().length },
        "streaming"
      );
      waiter.resolve({ text: this.getFullTranscript() });
    }
    if (res.finished) this.onSessionEnd?.({ text: this.getFullTranscript() });
  }

  flushPendingAudio() {
    const frames = this.pendingAudio || [];
    this.pendingAudio = null;
    this.pendingAudioBytes = 0;
    for (const frame of frames) this.sendAudio(frame);
  }

  sendAudio(pcmBuffer) {
    if (this.disconnecting || this.failure) return false;
    if (this.isConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(pcmBuffer);
      this.audioBytesSent += pcmBuffer.length;
      this.lastSentAt = Date.now();
      return true;
    }
    if (this.pendingAudio && this.pendingAudioBytes < COLD_START_BUFFER_MAX) {
      const copy = Buffer.from(pcmBuffer);
      this.pendingAudio.push(copy);
      this.pendingAudioBytes += copy.length;
      return true;
    }
    return false;
  }

  // Resolves with the whole transcript once Soniox answers `<fin>`: every word
  // spoken so far is final.
  finalize() {
    if (this.failure) return Promise.reject(this.failure);
    if (this.finalizeWaiter) return this.finalizeWaiter.promise;
    if (!this.isConnected || this.ws?.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("Soniox stream is not connected"));
    }
    if (this.audioBytesSent === this.finalizedBytes) {
      return Promise.resolve({ text: this.getFullTranscript() });
    }
    const waiter = { sentAt: Date.now(), bytes: this.audioBytesSent };
    waiter.promise = new Promise((resolve, reject) => {
      waiter.resolve = resolve;
      waiter.reject = reject;
    });
    waiter.timer = setTimeout(
      () => this.rejectFinalize(new Error("Soniox finalize timed out")),
      FINALIZE_TIMEOUT_MS
    );
    this.finalizeWaiter = waiter;
    this.finalPromise = waiter.promise;
    this.ws.send(JSON.stringify({ type: "finalize" }));
    this.lastSentAt = Date.now();
    return waiter.promise;
  }

  rejectFinalize(error) {
    const waiter = this.finalizeWaiter;
    if (!waiter) return;
    this.finalizeWaiter = null;
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  startKeepAlive() {
    this.stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      if (this.ws?.readyState !== WebSocket.OPEN) return this.stopKeepAlive();
      if (Date.now() - this.lastSentAt < KEEPALIVE_INTERVAL_MS) return;
      try {
        this.ws.send(JSON.stringify({ type: "keepalive" }));
        this.lastSentAt = Date.now();
      } catch (err) {
        debugLogger.debug("Soniox keep-alive failed", { error: err.message }, "streaming");
      }
    }, KEEPALIVE_INTERVAL_MS);
    this.keepAliveTimer.unref?.();
  }

  stopKeepAlive() {
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
  }

  // `commit: false` drops whatever is still in flight (a cancel or a replaced session).
  async disconnect({ commit = true } = {}) {
    this.disconnecting = true;
    if (this._cancelConnect) {
      this._cancelConnect();
      return {
        text: this.getFullTranscript(),
        model: this.model,
        audioBytesSent: this.audioBytesSent,
      };
    }
    if (commit && this.audioBytesSent > this.finalizedBytes) {
      await this.finalize().catch((err) =>
        debugLogger.debug(
          "Soniox finalize on disconnect failed",
          { error: err.message },
          "streaming"
        )
      );
    }
    const result = {
      text: this.getFullTranscript(),
      model: this.model,
      audioBytesSent: this.audioBytesSent,
    };
    if (this.ws?.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(""); // end of stream; Soniox stops billing once the socket closes
      } catch {
        // closing anyway
      }
    }
    this.cleanup();
    return result;
  }

  cleanup() {
    this.stopKeepAlive();
    this.rejectFinalize(new Error("Soniox stream closed"));
    const ws = this.ws;
    this.ws = null;
    this.isConnected = false;
    this.pendingAudio = null;
    this.pendingAudioBytes = 0;
    if (ws) {
      try {
        if (ws.readyState === WebSocket.CONNECTING || this.failure) ws.terminate();
        else ws.close();
      } catch {
        // already closed
      }
    }
    const onClose = this.onClose;
    this.onClose = null;
    onClose?.();
  }
}

module.exports = SonioxStreaming;
module.exports.removeFillers = removeFillers;
module.exports.sonioxLanguageHints = sonioxLanguageHints;
module.exports.sonioxContextTerms = sonioxContextTerms;
module.exports.normalizeSonioxKeepAliveSeconds = normalizeSonioxKeepAliveSeconds;
module.exports.buildConfigMessage = buildConfigMessage;
module.exports.classifySonioxError = classifySonioxError;
module.exports.SONIOX_DEFAULT_MODEL = DEFAULT_MODEL;
module.exports.SONIOX_MAX_CONTEXT_JSON_CHARS = MAX_CONTEXT_JSON_CHARS;
