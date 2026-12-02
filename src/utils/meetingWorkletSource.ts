// Source of the `meeting-pcm-processor` AudioWorklet, which turns a meeting
// stream (the microphone, or the renderer system-audio loopback) into mono
// Int16 chunks for main.
//
// The worklet used to read only channel 0, so a stereo device carrying the voice
// on its right channel (a mic on input 2 of a two-input interface) streamed
// silence. Mixing the channels down instead (Web Audio's 0.5·(L+R), or any
// adaptive mix) changes the audio of every stereo device, including the common
// case that already worked, a mic on input 1: half the level, under main's mic
// gate and echo detector thresholds, and a voice that cancels when one channel
// is the other inverted. So the worklet keeps reading channel 0, and moves to
// another channel only when channel 0 plainly carries nothing and that one does.
// The meeting counterpart of #2893 / #3437.

/**
 * A channel-0-first channel selector. The output is always exactly one input
 * channel (bit for bit, apart from a 20 ms crossfade when the choice changes),
 * and it is channel 0 unless channel 0 has been dead for a while:
 *
 * - Each channel's loudness is the 90th percentile of its energy per 100 ms over
 *   the last 10 s, measured on a high-passed copy (no DC or mains hum). Slots
 *   not yet filled count as silence, so from the first second on, a click, a
 *   pop or a burst under a second can't move it, while speech in more than a
 *   tenth of the window does.
 * - Another channel is taken only when, for a whole second, it has been at
 *   least 20 dB louder than the chosen one. Leaving channel 0 also needs channel
 *   0 to look dead: no more than 20 dB over its own floor (its 10th
 *   percentile). Both read channel 0 at the loudest it has recently been (that
 *   level falls 0.5 dB a second), so a live voice, which sits 30 dB or more over
 *   its room noise, keeps channel 0 through pauses and long listens whatever
 *   another input does, while an unused input, or one that only picks up a
 *   little crosstalk, doesn't.
 * - Channel 0 is taken back once, for a second, it has shown signal 10 dB over
 *   its own floor (its 10th percentile) and been within 10 dB of the chosen
 *   channel, both over the last 3 s. Going back is the safe direction, so it
 *   reads the shorter window.
 * - No decision is made before a second of audio, and the state starts over
 *   when the channel count changes or on `reset()` (a new device behind the
 *   same node).
 *
 * Every window is counted in samples, so it holds at any sample rate and block
 * size. Kept as source text, like the rest of the worklet:
 * Function.prototype.toString isn't safe, since transforms (esbuild's
 * keepNames) add module-level helpers. Tests evaluate this same text.
 */
export const CHANNEL_SELECTOR_SOURCE = `
function createChannelSelector(sampleRate) {
  const SEGMENT_SECONDS = 0.1;
  const WINDOW_SEGMENTS = 100;
  const RETURN_SEGMENTS = 30;
  const MIN_SEGMENTS = 10;
  const PERCENTILE = 0.9;
  const FLOOR_PERCENTILE = 0.1;
  const ALIVE_RATIO = 10;
  const DEAD_RATIO = 100;
  const SWITCH_RATIO = 100;
  const RETURN_RATIO = 10;
  const HOLD_SEGMENTS = 10;
  const MEMORY_DECAY_DB_PER_SECOND = 0.5;
  const MIN_LEVEL = 1e-10;
  const CROSSFADE_SECONDS = 0.02;
  const HIGH_PASS_HZ = 200;

  const segmentSamples = Math.max(1, Math.round(SEGMENT_SECONDS * sampleRate));
  const crossfadeSamples = Math.max(1, Math.round(CROSSFADE_SECONDS * sampleRate));
  const memoryDecay = Math.pow(10, -(MEMORY_DECAY_DB_PER_SECOND * SEGMENT_SECONDS) / 10);

  const w0 = (2 * Math.PI * HIGH_PASS_HZ) / sampleRate;
  const alpha = Math.sin(w0) / Math.SQRT2;
  const cosW0 = Math.cos(w0);
  const a0 = 1 + alpha;
  const hpB0 = (1 + cosW0) / 2 / a0;
  const hpB1 = -(1 + cosW0) / a0;
  const hpA1 = (-2 * cosW0) / a0;
  const hpA2 = (1 - alpha) / a0;

  const scratch = new Float64Array(WINDOW_SEGMENTS);
  let channelCount = 0;
  let filters = [];
  let sums = new Float64Array(0);
  let rings = [];
  let levels = new Float64Array(0);
  let segmentFill = 0;
  let ringIndex = 0;
  let ringFilled = 0;
  let channel0Memory = 0;
  let selected = 0;
  let previous = 0;
  let fadeLeft = 0;
  let pending = -1;
  let pendingSegments = 0;
  let output = new Float32Array(0);

  const reset = (count) => {
    channelCount = count;
    filters = [];
    rings = [];
    for (let c = 0; c < count; c++) {
      filters.push(new Float64Array(4));
      rings.push(new Float64Array(WINDOW_SEGMENTS));
    }
    sums = new Float64Array(count);
    levels = new Float64Array(count);
    segmentFill = 0;
    ringIndex = 0;
    ringFilled = 0;
    channel0Memory = 0;
    selected = 0;
    previous = 0;
    fadeLeft = 0;
    pending = -1;
    pendingSegments = 0;
  };

  // The p-th percentile of the newest n segments, a slot not filled yet
  // counting as silence.
  const percentile = (ring, n, p) => {
    for (let k = 0; k < n; k++) {
      scratch[k] = k < ringFilled ? ring[(ringIndex - 1 - k + 2 * WINDOW_SEGMENTS) % WINDOW_SEGMENTS] : 0;
    }
    const view = scratch.subarray(0, n);
    view.sort();
    return view[Math.min(n - 1, Math.floor(p * n))];
  };

  const choose = (target) => {
    if (target === selected) return;
    previous = selected;
    selected = target;
    fadeLeft = crossfadeSamples;
  };

  // Runs once per 100 ms segment: which channel should carry the meeting now?
  const decide = () => {
    for (let c = 0; c < channelCount; c++) {
      levels[c] = Math.max(MIN_LEVEL, percentile(rings[c], WINDOW_SEGMENTS, PERCENTILE));
    }
    channel0Memory = Math.max(levels[0], channel0Memory * memoryDecay);
    if (ringFilled < MIN_SEGMENTS) return;

    let target = -1;
    let back = false;
    if (selected !== 0) {
      const floor0 = Math.max(MIN_LEVEL, percentile(rings[0], ringFilled, FLOOR_PERCENTILE));
      const recent0 = Math.max(MIN_LEVEL, percentile(rings[0], RETURN_SEGMENTS, PERCENTILE));
      const recentSelected = Math.max(
        MIN_LEVEL,
        percentile(rings[selected], RETURN_SEGMENTS, PERCENTILE)
      );
      back = recent0 >= ALIVE_RATIO * floor0 && recent0 * RETURN_RATIO >= recentSelected;
    }
    if (back) {
      target = 0;
    } else {
      const reference = selected === 0 ? Math.max(levels[0], channel0Memory) : levels[selected];
      const floor0 = Math.max(MIN_LEVEL, percentile(rings[0], ringFilled, FLOOR_PERCENTILE));
      const mayLeave = selected !== 0 || reference <= DEAD_RATIO * floor0;
      let best = -1;
      for (let c = 0; c < channelCount; c++) {
        if (c !== selected && (best < 0 || levels[c] > levels[best])) best = c;
      }
      if (
        mayLeave &&
        best >= 0 &&
        levels[best] > MIN_LEVEL &&
        levels[best] >= SWITCH_RATIO * reference
      ) {
        target = best;
      }
    }

    if (target < 0) {
      pending = -1;
      pendingSegments = 0;
      return;
    }
    if (target !== pending) {
      pending = target;
      pendingSegments = 0;
    }
    pendingSegments++;
    if (pendingSegments >= HOLD_SEGMENTS) {
      choose(target);
      pending = -1;
      pendingSegments = 0;
    }
  };

  const select = (channels) => {
    const count = channels.length;
    if (count === 0) return null;
    if (count !== channelCount) reset(count);
    if (count === 1) return channels[0];

    const length = channels[0].length;
    for (let i = 0; i < length; i++) {
      for (let c = 0; c < count; c++) {
        let v = channels[c][i];
        if (v !== v) v = 0;
        else if (v > 1) v = 1;
        else if (v < -1) v = -1;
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
        for (let c = 0; c < count; c++) {
          rings[c][ringIndex] = sums[c] / segmentFill;
          sums[c] = 0;
        }
        ringIndex = (ringIndex + 1) % WINDOW_SEGMENTS;
        if (ringFilled < WINDOW_SEGMENTS) ringFilled++;
        segmentFill = 0;
        decide();
      }
    }

    if (fadeLeft === 0) return channels[selected];
    if (output.length !== length) output = new Float32Array(length);
    const from = channels[previous];
    const to = channels[selected];
    for (let i = 0; i < length; i++) {
      if (fadeLeft > 0) {
        const t = 1 - fadeLeft / crossfadeSamples;
        output[i] = from[i] + (to[i] - from[i]) * t;
        fadeLeft--;
      } else {
        output[i] = to[i];
      }
    }
    return output;
  };

  select.reset = () => reset(channelCount);
  return select;
}
`;

export function buildMeetingWorkletSource(bufferSize: number) {
  return `
const BUFFER_SIZE = ${bufferSize};
${CHANNEL_SELECTOR_SOURCE}
class MeetingPCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
    this._stopped = false;
    this._select = createChannelSelector(sampleRate);
    this.port.onmessage = (event) => {
      if (event.data === "reset") {
        this._select.reset();
        return;
      }
      if (event.data === "stop") {
        if (this._offset > 0) {
          const partial = this._buffer.slice(0, this._offset);
          this.port.postMessage(partial.buffer, [partial.buffer]);
          this._buffer = new Int16Array(BUFFER_SIZE);
          this._offset = 0;
        }
        this._stopped = true;
      }
    };
  }
  process(inputs) {
    if (this._stopped) return false;
    const channels = inputs[0];
    if (!channels || channels.length === 0) return true;
    const input = this._select(channels);
    if (!input) return true;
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
