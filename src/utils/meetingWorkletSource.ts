// Source of the `meeting-pcm-processor` AudioWorklet, which turns a meeting
// stream (the microphone, or the renderer system-audio loopback) into mono
// Int16 chunks for main.
//
// The worklet mixes channels itself instead of letting Web Audio do it. Web
// Audio's mono downmix is 0.5·(L+R), so a stereo device carrying the voice on
// one channel (a mic on input 1 or 2 of a two-input interface) arrives 6 dB
// low, and main's level gates (the mic gate's bleed floor, the echo detector's
// mic-to-system ratio) then drop or mute speech that used to pass. Before this
// mix the worklet read only channel 0, so a voice on the right was silence. The
// meeting counterpart of #2893 / #3437.

/**
 * A level-preserving channel mixer: averages the channels that carry signal and
 * leaves out the ones that don't, so a voice on one channel keeps its level and
 * an idle input's noise isn't mixed in. A mix that cancels (a channel that is
 * another inverted) falls back to the loudest channel. Weights crossfade over
 * 20 ms, so a change never steps the level mid-signal.
 *
 * Kept as source text, like the rest of the worklet: Function.prototype.toString
 * isn't safe, since transforms (esbuild's keepNames) add module-level helpers.
 * Tests evaluate this same text.
 */
export const CHANNEL_MIXER_SOURCE = `
function createChannelMixer(sampleRate) {
  const ATTACK_SECONDS = 0.01;
  const RELEASE_SECONDS = 1.5;
  const CROSSFADE_SECONDS = 0.02;
  // Energy ratios to the loudest channel: a channel joins the mix within 20 dB
  // of it and leaves 26 dB below it, so noise near the edge doesn't flap.
  const JOIN_RATIO = 0.01;
  const LEAVE_RATIO = 0.0025;
  // A mix more than 10 dB below its loudest channel is cancelling: averaging
  // channels that carry signal never loses more than 6 dB unless they oppose.
  // It counts as recovered once it is back within 7 dB.
  const CANCEL_RATIO = 0.1;
  const RECOVER_RATIO = 0.2;
  // The loudest channel changes only when another is 3 dB louder.
  const LOUDEST_SWITCH_RATIO = 2;
  const SILENT_ENERGY = 1e-10;

  const crossfadeStep = 1 / Math.max(1, CROSSFADE_SECONDS * sampleRate);

  let channelCount = 0;
  let levels = [];
  let active = [];
  let mixLevel = 0;
  let cancelling = false;
  let loudest = 0;
  let from = [];
  let to = [];
  let progress = 1;
  let next = [];
  let output = new Float32Array(0);

  const smooth = (level, energy, blockSeconds) => {
    const seconds = energy > level ? ATTACK_SECONDS : RELEASE_SECONDS;
    const keep = Math.exp(-blockSeconds / seconds);
    return keep * level + (1 - keep) * energy;
  };

  const reset = (count) => {
    channelCount = count;
    levels = new Array(count).fill(0);
    active = new Array(count).fill(true);
    mixLevel = 0;
    cancelling = false;
    loudest = 0;
    to = new Array(count).fill(1 / count);
    from = to.slice();
    next = to.slice();
    progress = 1;
  };

  // Starts a crossfade from wherever the weights are now to the next targets.
  const retarget = () => {
    let changed = false;
    for (let c = 0; c < channelCount; c++) {
      if (Math.abs(next[c] - to[c]) > 1e-9) changed = true;
    }
    if (!changed) return;
    for (let c = 0; c < channelCount; c++) from[c] = from[c] + (to[c] - from[c]) * progress;
    to = next.slice();
    progress = 0;
  };

  return (channels) => {
    const count = channels.length;
    if (count === 0) return null;
    if (count === 1) return channels[0];
    if (count !== channelCount) reset(count);

    const length = channels[0].length;
    if (output.length !== length) output = new Float32Array(length);
    const blockSeconds = length / sampleRate;

    let maxLevel = 0;
    for (let c = 0; c < count; c++) {
      const samples = channels[c];
      let sum = 0;
      for (let i = 0; i < length; i++) sum += samples[i] * samples[i];
      levels[c] = smooth(levels[c], sum / length, blockSeconds);
      if (levels[c] > maxLevel) maxLevel = levels[c];
    }

    if (maxLevel > SILENT_ENERGY) {
      let activeCount = 0;
      for (let c = 0; c < count; c++) {
        const ratio = levels[c] / maxLevel;
        active[c] = active[c] ? ratio >= LEAVE_RATIO : ratio >= JOIN_RATIO;
        if (active[c]) activeCount++;
      }
      if (levels[loudest] * LOUDEST_SWITCH_RATIO < maxLevel) {
        for (let c = 0; c < count; c++) {
          if (levels[c] === maxLevel) loudest = c;
        }
      }

      let mixSum = 0;
      for (let i = 0; i < length; i++) {
        let s = 0;
        for (let c = 0; c < count; c++) if (active[c]) s += channels[c][i];
        s /= activeCount;
        mixSum += s * s;
      }
      mixLevel = smooth(mixLevel, mixSum / length, blockSeconds);

      cancelling = mixLevel < (cancelling ? RECOVER_RATIO : CANCEL_RATIO) * levels[loudest];
      for (let c = 0; c < count; c++) {
        if (cancelling) next[c] = c === loudest ? 1 : 0;
        else next[c] = active[c] ? 1 / activeCount : 0;
      }
      retarget();
    }

    for (let i = 0; i < length; i++) {
      if (progress < 1) progress = Math.min(1, progress + crossfadeStep);
      let s = 0;
      for (let c = 0; c < count; c++) {
        const weight = from[c] + (to[c] - from[c]) * progress;
        if (weight !== 0) s += weight * channels[c][i];
      }
      output[i] = s;
    }
    return output;
  };
}
`;

export function buildMeetingWorkletSource(bufferSize: number) {
  return `
const BUFFER_SIZE = ${bufferSize};
${CHANNEL_MIXER_SOURCE}
class MeetingPCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Int16Array(BUFFER_SIZE);
    this._offset = 0;
    this._stopped = false;
    this._mix = createChannelMixer(sampleRate);
    this.port.onmessage = (event) => {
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
    const input = this._mix(channels);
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
