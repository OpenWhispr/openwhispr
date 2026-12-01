const WebSocket = require("ws");
const debugLogger = require("./debugLogger");

const SONIOX_WS_URL = "wss://stt-rt.soniox.com/transcribe-websocket";
const DEFAULT_MODEL = "stt-rt-v6";
const WEBSOCKET_TIMEOUT_MS = 15000;
const FINALIZE_TIMEOUT_MS = 3000;
// Soniox closes a socket that hears nothing for 20 s.
const KEEPALIVE_INTERVAL_MS = 5000;
const COLD_START_BUFFER_MAX = 3 * 16000 * 2; // 3 seconds of 16-bit PCM at 16kHz

// "vi, en" → ["vi", "en"]. The dictation language (when not auto) leads.
function sonioxLanguageHints(language, hintsText) {
  const codes = [language, ...String(hintsText || "").split(/[\s,;]+/)]
    .map((code) => (typeof code === "string" ? code.trim().toLowerCase().split("-")[0] : ""))
    .filter((code) => /^[a-z]{2,3}$/.test(code));
  return [...new Set(codes)];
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
  if (terms?.length) config.context = { terms };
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
    this.finalTexts = [];
    this.audioBytesSent = 0;
    this.finalizedBytes = 0;
    this.pendingAudio = null;
    this.pendingAudioBytes = 0;
    this.finalizeWaiter = null;
    this.keepAliveTimer = null;
    this.lastSentAt = 0;
    this.disconnecting = false;
    this.onPartialTranscript = null;
    this.onFinalTranscript = null;
    this.onError = null;
    this.onSessionEnd = null;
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
    if (!apiKey) throw new Error("Soniox API key is required");
    this.model = model || DEFAULT_MODEL;
    this.beginConnecting();
    const config = buildConfigMessage({ model: this.model, languageHints, terms });
    debugLogger.debug(
      "Soniox connecting",
      {
        model: config.model,
        languageHints: config.language_hints,
        contextTerms: terms?.length || 0,
      },
      "streaming"
    );

    await new Promise((resolve, reject) => {
      let settled = false;
      const settle = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          this.cleanup();
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(
        () => settle(new Error("Soniox WebSocket connection timeout")),
        WEBSOCKET_TIMEOUT_MS
      );
      // The key rides on the handshake; `api_key` in the config is refused from 15 Jan 2027.
      const ws = new WebSocket(this.url, { headers: { Authorization: `Bearer ${apiKey}` } });
      this.ws = ws;

      ws.on("open", () => {
        if (this.ws !== ws) return;
        ws.send(JSON.stringify(config));
        this.isConnected = true;
        this.lastSentAt = Date.now();
        this.flushPendingAudio();
        this.startKeepAlive();
        settle();
      });
      ws.on("message", (data) => {
        if (this.ws === ws) this.handleMessage(data);
      });
      ws.on("error", (error) => {
        debugLogger.error("Soniox WebSocket error", { error: error.message }, "streaming");
        if (!settled) return settle(error);
        if (this.ws !== ws) return;
        this.rejectFinalize(error);
        this.onError?.(error);
      });
      ws.on("close", (code, reason) => {
        debugLogger.debug(
          "Soniox WebSocket closed",
          { code, reason: reason?.toString() },
          "streaming"
        );
        if (!settled)
          return settle(new Error(`Soniox WebSocket closed before ready (code: ${code})`));
        if (this.ws !== ws) return;
        const wasConnected = this.isConnected;
        this.cleanup();
        if (wasConnected && !this.disconnecting) {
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
      debugLogger.error(
        "Soniox error response",
        { code: res.error_code, message: res.error_message },
        "streaming"
      );
      const error = new Error(`Soniox error ${res.error_code}: ${res.error_message}`);
      this.rejectFinalize(error);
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
      if (!token.text || token.text === "<end>" || token.text === "�") continue;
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
  }

  stopKeepAlive() {
    clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
  }

  // `commit: false` drops whatever is still in flight (a cancel or a replaced session).
  async disconnect({ commit = true } = {}) {
    this.disconnecting = true;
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
        ws.close();
      } catch {
        // already closed
      }
    }
  }
}

module.exports = SonioxStreaming;
module.exports.removeFillers = removeFillers;
module.exports.sonioxLanguageHints = sonioxLanguageHints;
module.exports.buildConfigMessage = buildConfigMessage;
module.exports.SONIOX_DEFAULT_MODEL = DEFAULT_MODEL;
