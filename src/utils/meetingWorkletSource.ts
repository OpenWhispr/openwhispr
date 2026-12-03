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
// another channel only when channel 0 plainly carries nothing and that one
// carries speech.
// The meeting counterpart of #2893 / #3437.

/**
 * A channel-0-first channel selector. The output is always exactly one input
 * channel (bit for bit, apart from a 20 ms crossfade when the choice changes),
 * and it is channel 0 unless channel 0 carries nothing while another channel
 * carries speech:
 *
 * - Loudness is read from each channel's energy per 100 ms over the last 10 s,
 *   measured on a high-passed copy (no DC or mains hum). Segments in which every
 *   channel is exactly zero (the app's mute, a device warming up) are skipped.
 * - A channel "carries speech" when its 90th percentile is at least 12 dB over
 *   its own floor (its 10th percentile): steady hiss, buzz or a line hum, whose
 *   loudness barely varies, never does.
 * - Channel 0 is "live" once about a second of its segments (its 90th
 *   percentile, counting unfilled slots as silence, so a pop when the device
 *   opens never counts) is 6 dB over its floor and within 40 dB of the loudest
 *   channel. Once live, it is kept until the device changes: no pause, listen
 *   or sound on another input moves the output off it. The 40 dB keeps an
 *   unused input 1 that picks up input 2's voice faintly from counting; one
 *   that hears it louder than about 40 dB down does count, and then input 2 is
 *   never taken.
 * - Until then, after at least 3 s of audio, a channel that carries speech and
 *   is at least 20 dB over everything the chosen channel carried in the last
 *   10 s takes over once that has held for a second. Its loudness counts
 *   unfilled slots as silence, so a burst under a second never qualifies. With
 *   more than two channels, a chosen channel other than 0 hands over the same
 *   way, once it has been quiet for about 10 s.
 * - If channel 0 turns live after that (the user starts talking into it), it is
 *   taken back after a second.
 * - The state starts over when the channel count changes or on `reset()` (mic
 *   recovery: a new device behind the same node).
 *
 * Known costs, accepted for the fix (and pinned by the "characterization"
 * tests):
 * - Until channel 0 turns live (the first seconds of a recording, and again
 *   after a reset), speech on another input that channel 0 barely hears takes
 *   the stream: a user who stays silent that long has their first second or so
 *   of words lost when they start, before channel 0 is taken back. A guest's mic
 *   on input 2, or a line input playing speech, can do this.
 * - A voice whose loudness varies less than 6 dB over its room (a voice barely
 *   over a fan) or sits more than 40 dB under a loud speech source on another
 *   input never turns channel 0 live, so it can lose the stream for good.
 * - A dead input 1 that carries about a second of varying sound (a guitar
 *   strum, cable crackle, a hum that swells when touched) turns live and takes
 *   the stream back from input 2 until the device changes.
 * - Input 2 is picked up about 4 s in (again after a reset), and a voice under
 *   12 dB over its room there isn't picked up.
 * - A mic moved from input 1 to input 2 of the same interface mid-call is
 *   followed only at the next device change.
 *
 * Every window is counted in samples, so it holds at any sample rate and block
 * size, and nothing allocates once the channel count is known. Kept as source
 * text, like the rest of the worklet: Function.prototype.toString isn't safe,
 * since transforms (esbuild's keepNames) add module-level helpers. Tests
 * evaluate this same text.
 */
export const CHANNEL_SELECTOR_SOURCE = `
function createChannelSelector(sampleRate) {
  const SEGMENT_SECONDS = 0.1;
  const WINDOW_SEGMENTS = 100;
  const LIVE_MIN_SEGMENTS = 10;
  const LEAVE_MIN_SEGMENTS = 30;
  const HIGH_PERCENTILE = 0.9;
  const LOW_PERCENTILE = 0.1;
  const SPEECH_RATIO = 16;
  const LIVE_SPREAD_RATIO = 4;
  const LIVE_WITHIN_RATIO = 10000;
  const SWITCH_RATIO = 100;
  const HOLD_SEGMENTS = 10;
  const MIN_LEVEL = 1e-10;
  const CROSSFADE_SECONDS = 0.02;
  const HIGH_PASS_HZ = 200;

  const segmentSamples = Math.max(1, Math.round(SEGMENT_SECONDS * sampleRate));
  const crossfadeSamples = Math.max(1, Math.round(CROSSFADE_SECONDS * sampleRate));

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
  let high = new Float64Array(0);
  let low = new Float64Array(0);
  let padded = new Float64Array(0);
  let segmentFill = 0;
  let segmentAllZero = true;
  let ringIndex = 0;
  let ringFilled = 0;
  let channel0Live = false;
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
    high = new Float64Array(count);
    low = new Float64Array(count);
    padded = new Float64Array(count);
    segmentFill = 0;
    segmentAllZero = true;
    ringIndex = 0;
    ringFilled = 0;
    channel0Live = false;
    selected = 0;
    previous = 0;
    fadeLeft = 0;
    pending = -1;
    pendingSegments = 0;
  };

  // Sorts the newest n segments of a ring into scratch (insertion sort, no
  // allocation); slots not filled yet count as silence.
  const sortNewest = (ring, n) => {
    for (let k = 0; k < n; k++) {
      const v = k < ringFilled ? ring[(ringIndex - 1 - k + 2 * WINDOW_SEGMENTS) % WINDOW_SEGMENTS] : 0;
      let j = k - 1;
      while (j >= 0 && scratch[j] > v) {
        scratch[j + 1] = scratch[j];
        j--;
      }
      scratch[j + 1] = v;
    }
  };
  const at = (n, p) => Math.max(MIN_LEVEL, scratch[Math.min(n - 1, Math.floor(p * n))]);

  const speaks = (c) => high[c] >= SPEECH_RATIO * low[c];

  const choose = (target) => {
    if (target === selected) return;
    previous = selected;
    selected = target;
    fadeLeft = crossfadeSamples;
  };

  // Runs once per 100 ms segment: which channel should carry the meeting now?
  const decide = () => {
    let loudest = MIN_LEVEL;
    for (let c = 0; c < channelCount; c++) {
      sortNewest(rings[c], ringFilled);
      high[c] = at(ringFilled, HIGH_PERCENTILE);
      low[c] = at(ringFilled, LOW_PERCENTILE);
      sortNewest(rings[c], WINDOW_SEGMENTS);
      padded[c] = at(WINDOW_SEGMENTS, HIGH_PERCENTILE);
      if (padded[c] > loudest) loudest = padded[c];
    }
    if (
      !channel0Live &&
      ringFilled >= LIVE_MIN_SEGMENTS &&
      padded[0] >= LIVE_SPREAD_RATIO * low[0] &&
      padded[0] * LIVE_WITHIN_RATIO >= loudest
    ) {
      channel0Live = true;
    }

    let target = -1;
    if (channel0Live) {
      if (selected !== 0) target = 0;
    } else if (ringFilled >= LEAVE_MIN_SEGMENTS) {
      // Leaving the chosen channel (channel 0, or with more channels another
      // one that went quiet) takes a channel that carries speech and is 20 dB
      // over everything the chosen one carried in the last 10 s.
      let best = -1;
      for (let c = 1; c < channelCount; c++) {
        if (c !== selected && (best < 0 || padded[c] > padded[best])) best = c;
      }
      if (best > 0 && speaks(best) && padded[best] >= SWITCH_RATIO * high[selected]) target = best;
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
          for (let c = 0; c < count; c++) rings[c][ringIndex] = sums[c] / segmentFill;
          ringIndex = (ringIndex + 1) % WINDOW_SEGMENTS;
          if (ringFilled < WINDOW_SEGMENTS) ringFilled++;
          decide();
        }
        for (let c = 0; c < count; c++) sums[c] = 0;
        segmentFill = 0;
        segmentAllZero = true;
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
