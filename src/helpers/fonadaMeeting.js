const { downsample24kTo16k, pcm16ToWav } = require("../utils/audioUtils");
const {
  computeChunkStats,
  MEETING_MIC_SILENCE_RMS,
  MEETING_MIC_SILENCE_PEAK,
} = require("./meetingMicGate");

// Meeting tracks deliver mono signed PCM at 24 kHz. Keep 300 ms of pre-roll.
// FonadaLabs is a batch endpoint, so Note Recording accumulates a larger window
// instead of making one billable request for every short pause. At the 75 s
// limit, even two captured tracks stay below a 100 requests/hour key limit.
const BYTES_PER_MS = 48;
const FONADA_MEETING_BATCH_MS = 75_000;
class FonadaMeeting {
  constructor(request = fetch) {
    this.request = request;
    this.completedSegments = [];
    this.audioBytesSent = 0;
    this.frames = [];
    this.bytes = this.quiet = this.pending = 0;
    this.queue = Promise.resolve();
    this.abort = new AbortController();
  }

  async connect({ apiKey, language, meetingMode = false, streamLabel }) {
    if (!apiKey) throw new Error("Missing FonadaLabs key");
    this.key = apiKey;
    this.language = language || "auto";
    this.meetingBatchMode = meetingMode === true;
    this.streamLabel = streamLabel;
    this.isConnected = true;
  }

  sendAudio(buffer, capturedAt) {
    if (!this.isConnected || this.abort.signal.aborted) return false;
    const start = capturedAt ?? Date.now() - buffer.length / BYTES_PER_MS;
    this.sessionStartedAt ??= start;
    this.audioBytesSent += buffer.length;
    // The meeting capture gate already treats audio above either of these
    // thresholds as audible. A higher threshold here discarded quiet speech
    // before FonadaLabs could ever receive it.
    const { rms, peak } = computeChunkStats(buffer);
    const speech = rms >= MEETING_MIC_SILENCE_RMS || peak >= MEETING_MIC_SILENCE_PEAK;
    if (speech && !this.heardAudio) {
      this.heardAudio = true;
      this.onDiagnostics?.({ stage: "audible_audio", source: this.streamLabel });
    }
    this.frames.push({ buffer: Buffer.from(buffer), start });
    this.bytes += buffer.length;
    if (speech) this.speaking = true;
    if (!this.speaking) {
      while (this.bytes > 300 * BYTES_PER_MS) this.bytes -= this.frames.shift().buffer.length;
      return true;
    }
    this.quiet = speech ? 0 : this.quiet + buffer.length;
    if (this.meetingBatchMode) {
      // Submit on a quiet boundary once the batch is large enough, or at the
      // hard window cap during continuous speech. Short pauses stay in the
      // current batch, avoiding a request for every sentence.
      if (this.bytes >= FONADA_MEETING_BATCH_MS * BYTES_PER_MS) this.flush();
    } else if (this.quiet >= 800 * BYTES_PER_MS || this.bytes >= 30000 * BYTES_PER_MS) {
      this.flush();
    }
    return true;
  }

  flush() {
    if (!this.speaking) return;
    const start = this.frames[0].start;
    const pcm = Buffer.concat(this.frames.map((f) => f.buffer));
    this.frames = [];
    this.bytes = this.quiet = 0;
    this.speaking = false;
    if (this.pending >= 8) {
      this.partial = true;
      this.onError?.(new Error("FonadaLabs is falling behind. Recording may be incomplete."));
      return;
    }
    this.pending++;
    this.queue = this.queue
      .then(async () => {
        if (this.abort.signal.aborted) return;
        this.onDiagnostics?.({
          stage: "upload_start",
          source: this.streamLabel,
          durationMs: Math.round(pcm.length / BYTES_PER_MS),
        });
        const body = new FormData();
        body.set("language_id", this.language);
        body.set(
          "file",
          new Blob([pcm16ToWav(downsample24kTo16k(pcm))], { type: "audio/wav" }),
          "audio.wav"
        );
        const response = await this.request("https://api.fonada.ai/v3/asr/transcribe", {
          method: "POST",
          body,
          headers: { Authorization: `Bearer ${this.key}` },
          signal: AbortSignal.any([this.abort.signal, AbortSignal.timeout(120000)]),
          redirect: "error",
        });
        this.onDiagnostics?.({
          stage: "upload_response",
          source: this.streamLabel,
          status: response.status,
        });
        if (!response.ok) throw new Error(`FonadaLabs HTTP ${response.status}`);
        const { text } = await response.json();
        if (typeof text !== "string") throw new Error("Invalid FonadaLabs transcript");
        if (!text.trim())
          throw new Error("FonadaLabs returned no transcript for the recorded audio.");
        if (this.abort.signal.aborted) return;
        this.completedSegments.push(text.trim());
        this.onFinalTranscript?.(text.trim(), start, start + pcm.length / BYTES_PER_MS);
      })
      .catch((error) => {
        if (this.abort.signal.aborted) return;
        this.onDiagnostics?.({
          stage: "upload_failed",
          source: this.streamLabel,
          error: error.message,
        });
        this.partial = true;
        this.onError?.(error);
      })
      .finally(() => {
        this.pending--;
      });
  }

  async disconnect({ commit = true } = {}) {
    this.isConnected = false;
    if (commit) this.flush();
    else this.abort.abort();
    this.frames = [];
    await this.queue;
    if (commit && this.meetingBatchMode && this.streamLabel === "mic" && !this.heardAudio) {
      this.partial = true;
      this.onError?.(
        new Error(
          this.audioBytesSent
            ? "No audible microphone audio reached FonadaLabs. Check the selected input device and microphone level."
            : "No microphone audio was captured. Check the selected input device and microphone permission."
        )
      );
    }
    return { text: this.completedSegments.join(" "), partialTranscript: Boolean(this.partial) };
  }
}
module.exports = FonadaMeeting;
