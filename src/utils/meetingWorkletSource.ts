// Source of the `meeting-pcm-processor` AudioWorklet, which turns a meeting
// stream (the microphone, or the renderer system-audio loopback) into mono
// Int16 chunks for main.
//
// It streams one input channel as it is: channel 0 unless the user picked
// Input 2 for Note Recording (`meetingMicChannel`). A stereo device carrying the
// voice on its second input (a mic on input 2 of a two-input interface) records
// silence on channel 0, so the microphone's worklet can also watch both inputs
// and report, once, when input 1 stays silent while input 2 carries speech. It
// never switches by itself: the app offers the switch and the user decides. An
// automatic switch can't tell a dead input 1 from a user who hasn't spoken yet,
// and any mixdown changes the audio of every stereo device that already works
// (#2893, #3524).

/**
 * A detector for a voice on input 2 while the stream reads input 1. It returns
 * true once, when:
 *
 * - Loudness, read from each channel's energy per 100 ms over the last 10 s on a
 *   high-passed copy (no DC or mains hum), shows input 2 carrying speech: its
 *   90th percentile at least 12 dB over its own floor (its 10th percentile), so
 *   steady hiss, buzz or a line hum never counts. Segments in which every
 *   channel is exactly zero (the app's mute, a device warming up) are skipped.
 * - Input 2 is at least 20 dB over everything input 1 carried in the last 10 s,
 *   counting unfilled slots as silence, so a burst under a second never counts.
 * - That has held for a second, after at least 3 s of audio.
 *
 * It never reports once input 1 has turned live: about a second of input 1's
 * segments 6 dB over its floor and within 40 dB of input 2 (an unused input 1
 * that picks up input 2's voice faintly doesn't count). A user who stays silent
 * while a guest speaks on input 2 can still see the suggestion; that is why it
 * is only a suggestion. The state starts over on `reset()` (mic recovery: a new
 * device behind the same node) or when the channel count changes.
 *
 * Every window is counted in samples, so it holds at any sample rate and block
 * size, and nothing allocates during `process()`. Kept as source text, like the
 * rest of the worklet: Function.prototype.toString isn't safe, since transforms
 * (esbuild's keepNames) add module-level helpers. Tests evaluate this same
 * text.
 */
export const INPUT_2_DETECTOR_SOURCE = `
function createInput2Detector(sampleRate) {
  const SEGMENT_SECONDS = 0.1;
  const WINDOW_SEGMENTS = 100;
  const LIVE_MIN_SEGMENTS = 10;
  const SUGGEST_MIN_SEGMENTS = 30;
  const HIGH_PERCENTILE = 0.9;
  const LOW_PERCENTILE = 0.1;
  const SPEECH_RATIO = 16;
  const LIVE_SPREAD_RATIO = 4;
  const LIVE_WITHIN_RATIO = 10000;
  const SUGGEST_RATIO = 100;
  const HOLD_SEGMENTS = 10;
  const MIN_LEVEL = 1e-10;
  const LIVE_MIN_ENERGY = 1e-7;
  const SUGGEST_MIN_ENERGY = 1e-6;
  const HIGH_PASS_HZ = 200;
  const PADDED_HIGH_OFFSET =
    WINDOW_SEGMENTS - Math.min(WINDOW_SEGMENTS - 1, Math.floor(HIGH_PERCENTILE * WINDOW_SEGMENTS));

  const segmentSamples = Math.max(1, Math.round(SEGMENT_SECONDS * sampleRate));

  const w0 = (2 * Math.PI * HIGH_PASS_HZ) / sampleRate;
  const alpha = Math.sin(w0) / Math.SQRT2;
  const cosW0 = Math.cos(w0);
  const a0 = 1 + alpha;
  const hpB0 = (1 + cosW0) / 2 / a0;
  const hpB1 = -(1 + cosW0) / a0;
  const hpA1 = (-2 * cosW0) / a0;
  const hpA2 = (1 - alpha) / a0;

  const scratch = new Float64Array(WINDOW_SEGMENTS);
  const filters = [new Float64Array(4), new Float64Array(4)];
  const rings = [new Float64Array(WINDOW_SEGMENTS), new Float64Array(WINDOW_SEGMENTS)];
  const sums = new Float64Array(2);
  const high = new Float64Array(2);
  const low = new Float64Array(2);
  const padded = new Float64Array(2);
  let channelCount = 0;
  let segmentFill = 0;
  let segmentAllZero = true;
  let ringIndex = 0;
  let ringFilled = 0;
  let input1Live = false;
  let heldSegments = 0;
  let reported = false;

  const reset = () => {
    for (let c = 0; c < 2; c++) {
      filters[c].fill(0);
      rings[c].fill(0);
    }
    sums.fill(0);
    segmentFill = 0;
    segmentAllZero = true;
    ringIndex = 0;
    ringFilled = 0;
    input1Live = false;
    heldSegments = 0;
    reported = false;
  };

  // Sorts the newest ringFilled segments of a ring into scratch (insertion
  // sort, no allocation).
  const sortNewest = (ring) => {
    for (let k = 0; k < ringFilled; k++) {
      const v = ring[(ringIndex - 1 - k + 2 * WINDOW_SEGMENTS) % WINDOW_SEGMENTS];
      let j = k - 1;
      while (j >= 0 && scratch[j] > v) {
        scratch[j + 1] = scratch[j];
        j--;
      }
      scratch[j + 1] = v;
    }
  };
  const at = (n, p) => Math.max(MIN_LEVEL, scratch[Math.min(n - 1, Math.floor(p * n))]);

  // Runs once per 100 ms segment: has input 2 carried speech while input 1
  // stayed silent for long enough?
  const decide = () => {
    for (let c = 0; c < 2; c++) {
      sortNewest(rings[c]);
      high[c] = at(ringFilled, HIGH_PERCENTILE);
      low[c] = at(ringFilled, LOW_PERCENTILE);
      // Unfilled slots are 0 (non-negative energies sort above them), so the
      // zero-padded 90th percentile sits at ringFilled - PADDED_HIGH_OFFSET.
      padded[c] =
        ringFilled >= PADDED_HIGH_OFFSET
          ? Math.max(MIN_LEVEL, scratch[ringFilled - PADDED_HIGH_OFFSET])
          : MIN_LEVEL;
    }
    if (
      ringFilled >= LIVE_MIN_SEGMENTS &&
      padded[0] >= LIVE_MIN_ENERGY &&
      padded[0] >= LIVE_SPREAD_RATIO * low[0] &&
      padded[0] * LIVE_WITHIN_RATIO >= padded[1]
    ) {
      input1Live = true;
      return false;
    }
    const suggests =
      ringFilled >= SUGGEST_MIN_SEGMENTS &&
      padded[1] >= SUGGEST_MIN_ENERGY &&
      high[1] >= SPEECH_RATIO * low[1] &&
      padded[1] >= SUGGEST_RATIO * high[0];
    heldSegments = suggests ? heldSegments + 1 : 0;
    return heldSegments >= HOLD_SEGMENTS;
  };

  const push = (channels) => {
    const count = channels.length;
    if (count !== channelCount) {
      channelCount = count;
      reset();
    }
    if (count < 2 || reported || input1Live) return false;

    const length = channels[0].length;
    for (let i = 0; i < length; i++) {
      for (let c = 0; c < 2; c++) {
        let v = channels[c][i];
        if (v !== v) v = 0;
        else if (v > 1) v = 1;
        else if (v < -1) v = -1;
        if (v !== 0) segmentAllZero = false;
        const st = filters[c];
        let f = hpB0 * v + hpB1 * st[0] + hpB0 * st[1] - hpA1 * st[2] - hpA2 * st[3];
        if (Math.abs(f) < 1e-30) f = 0;
        st[1] = st[0];
        st[0] = v;
        st[3] = st[2];
        st[2] = f;
        sums[c] += f * f;
      }
      segmentFill++;
      if (segmentFill >= segmentSamples) {
        if (!segmentAllZero) {
          for (let c = 0; c < 2; c++) rings[c][ringIndex] = sums[c] / segmentFill;
          ringIndex = (ringIndex + 1) % WINDOW_SEGMENTS;
          if (ringFilled < WINDOW_SEGMENTS) ringFilled++;
          if (decide()) {
            reported = true;
            return true;
          }
          if (input1Live) return false;
        }
        sums[0] = 0;
        sums[1] = 0;
        segmentFill = 0;
        segmentAllZero = true;
      }
    }
    return false;
  };

  push.reset = reset;
  return push;
}
`;

/** Posted by the worklet, once, when input 2 carries speech and input 1 doesn't. */
export const MEETING_INPUT_2_SUGGESTION = "suggest-input-2";

export interface MeetingWorkletOptions {
  /** The input channel streamed: 0 (Input 1) or 1 (Input 2). */
  channel?: 0 | 1;
  /** Watch for a voice on input 2 while streaming input 1 (the microphone only). */
  suggestInput2?: boolean;
}

/**
 * Messages the worklet takes: "stop" flushes the partial chunk and ends it;
 * "reset" starts the input 2 detection over (a new device behind the node);
 * `{ channel }` streams that channel from the next block and ends the detection,
 * since the user has chosen.
 */
export function buildMeetingWorkletSource(bufferSize: number) {
  return `
const BUFFER_SIZE = ${bufferSize};
${INPUT_2_DETECTOR_SOURCE}
class MeetingPCMProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const config = (options && options.processorOptions) || {};
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
    this._stopped = false;
    this._channel = config.channel === 1 ? 1 : 0;
    this._detect =
      config.suggestInput2 === true && this._channel === 0 ? createInput2Detector(sampleRate) : null;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data === "reset") {
        if (this._detect) this._detect.reset();
        return;
      }
      if (data === "stop") {
        if (this._offset > 0) {
          const partial = this._buffer.slice(0, this._offset);
          this.port.postMessage(partial.buffer, [partial.buffer]);
          this._buffer = new Int16Array(BUFFER_SIZE);
          this._offset = 0;
        }
        this._stopped = true;
        return;
      }
      if (data && typeof data === "object" && (data.channel === 0 || data.channel === 1)) {
        this._channel = data.channel;
        this._detect = null;
      }
    };
  }
  process(inputs, outputs) {
    if (this._stopped) return false;
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    if (this._detect && this._detect(channels)) {
      this._detect = null;
      this.port.postMessage("${MEETING_INPUT_2_SUGGESTION}");
    }
    // A mono device, or one without the chosen input, streams its first channel.
    const input = channels[this._channel] || channels[0];
    const output = outputs && outputs[0] && outputs[0][0];
    if (output && output.length >= input.length) output.set(input);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      this._buffer[this._offset++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this._offset >= BUFFER_SIZE) {
        this.port.postMessage(this._buffer.buffer, [this._buffer.buffer]);
        this._buffer = new Int16Array(BUFFER_SIZE);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor("meeting-pcm-processor", MeetingPCMProcessor);
`;
}
