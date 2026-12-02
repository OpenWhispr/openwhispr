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
 * A level-preserving channel mixer. It averages the channels that carry the
 * signal and leaves out the ones that don't, so a voice on one channel keeps its
 * level and an idle input's noise isn't mixed in. A mix that cancels (a channel
 * that is another inverted) falls back to the loudest channel.
 *
 * Decisions read robust levels of a high-passed copy (no DC or mains hum): the
 * larger of the median block energy over the last 5 and the last 16 blocks, so
 * an onset counts within about 16 ms while a click, a pop or a keystroke under
 * 3 blocks doesn't count at all. A channel joins while it is 10 dB above its own
 * noise floor (its lowest level over the last second) and within 6 dB of the
 * loudest such channel, and leaves 10 dB below it. When no channel stands out
 * from its floor (a pause) the weights stay as they are, so the next word starts
 * at full level; until one first does (a steady signal never does), relative
 * levels decide alone. Weight changes crossfade over 15 ms. Non-finite samples
 * count as silence, and the state starts over when the channel count changes or
 * on `reset()` (a new device behind the same node).
 *
 * Known costs: a voice's first syllable on a channel that wasn't carrying takes
 * up to about 75 ms to reach full level, and a sound on another input louder
 * than a syllable's soft start takes the mix until the syllable overtakes it.
 *
 * Kept as source text, like the rest of the worklet: Function.prototype.toString
 * isn't safe, since transforms (esbuild's keepNames) add module-level helpers.
 * Tests evaluate this same text.
 */
export const CHANNEL_MIXER_SOURCE = `
function createChannelMixer(sampleRate) {
  // A channel's level is the larger of two medians of block energy: over the
  // last 5 blocks, so an onset counts within 3 blocks (16 ms) while a click of
  // 1 or 2 blocks doesn't, and over the last 16, so a level falls only after
  // half that window of quiet.
  const HISTORY_BLOCKS = 16;
  const ONSET_BLOCKS = 5;
  const CROSSFADE_SECONDS = 0.015;
  const HIGH_PASS_HZ = 200;
  // Energy ratios. Against a channel's own noise floor: it carries signal 10 dB
  // above it and stops 6 dB above it. Against the loudest channel: it joins
  // within 6 dB and leaves 10 dB below, so a noisy idle input stays out while
  // two mics hearing the same voice, or two people talking at once, mix.
  const SIGNAL_OVER_FLOOR = 10;
  const SIGNAL_OVER_FLOOR_LEAVE = 4;
  const JOIN_RATIO = 0.25;
  const LEAVE_RATIO = 0.1;
  // The mix of the carrying channels against their mean energy is (1 + rho) / 2
  // for two channels: under 0.1 they oppose (rho < -0.8); over 0.3 they don't.
  const CANCEL_RATIO = 0.1;
  const RECOVER_RATIO = 0.3;
  // The loudest channel changes only when another is 3 dB louder.
  const LOUDEST_SWITCH_RATIO = 2;
  // A channel's noise floor is its lowest level over the last second (six
  // windows of a sixth of a second): speech dips to it between words, while a
  // noise that starts and stays becomes the floor within that second.
  const FLOOR_WINDOWS = 6;
  const FLOOR_WINDOW_SECONDS = 1 / 6;
  const MIN_ENERGY = 1e-12;

  const w0 = (2 * Math.PI * HIGH_PASS_HZ) / sampleRate;
  const alpha = Math.sin(w0) / Math.SQRT2;
  const cosW0 = Math.cos(w0);
  const a0 = 1 + alpha;
  const hpB0 = (1 + cosW0) / 2 / a0;
  const hpB1 = -(1 + cosW0) / a0;
  const hpB2 = hpB0;
  const hpA1 = (-2 * cosW0) / a0;
  const hpA2 = (1 - alpha) / a0;
  const crossfadeStep = 1 / Math.max(1, CROSSFADE_SECONDS * sampleRate);

  let channelCount = 0;
  let filterState = [];
  let history = [];
  let mixHistory = new Float64Array(HISTORY_BLOCKS);
  let mixFilled = 0;
  let historyIndex = 0;
  let historyFilled = 0;
  let levels = [];
  let floors = [];
  let floorWindows = [];
  let floorWindowIndex = 0;
  let floorWindowBlocks = 0;
  let carrying = [];
  let everPresent = false;
  let cancelling = false;
  let mixSet = "";
  let loudest = 0;
  let from = [];
  let to = [];
  let next = [];
  let progress = 1;
  let clean = [];
  let filtered = [];
  let output = new Float32Array(0);
  const scratch = new Float64Array(HISTORY_BLOCKS);
  const recent = new Float64Array(ONSET_BLOCKS);

  const median = (values, filled) => {
    for (let i = 0; i < filled; i++) {
      const v = values[i];
      let j = i - 1;
      while (j >= 0 && scratch[j] > v) {
        scratch[j + 1] = scratch[j];
        j--;
      }
      scratch[j + 1] = v;
    }
    return filled % 2 ? scratch[(filled - 1) >> 1] : (scratch[filled / 2 - 1] + scratch[filled / 2]) / 2;
  };

  const reset = (count) => {
    channelCount = count;
    filterState = [];
    history = [];
    clean = [];
    filtered = [];
    for (let c = 0; c < count; c++) {
      filterState.push(new Float64Array(4));
      history.push(new Float64Array(HISTORY_BLOCKS));
      clean.push(new Float32Array(0));
      filtered.push(new Float32Array(0));
    }
    mixHistory = new Float64Array(HISTORY_BLOCKS);
    mixFilled = 0;
    historyIndex = 0;
    historyFilled = 0;
    levels = new Array(count).fill(0);
    floors = new Array(count).fill(Infinity);
    floorWindows = [];
    for (let c = 0; c < count; c++) floorWindows.push(new Array(FLOOR_WINDOWS).fill(Infinity));
    floorWindowIndex = 0;
    floorWindowBlocks = 0;
    carrying = new Array(count).fill(false);
    everPresent = false;
    cancelling = false;
    mixSet = "";
    loudest = 0;
    to = new Array(count).fill(1 / Math.max(1, count));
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

  const mix = (channels) => {
    const count = channels.length;
    if (count === 0) return null;
    if (count !== channelCount) reset(count);
    if (count === 1) return channels[0];

    const length = channels[0].length;
    if (output.length !== length) output = new Float32Array(length);
    const blockSeconds = length / sampleRate;
    const blocksPerFloorWindow = Math.max(1, Math.round(FLOOR_WINDOW_SECONDS / blockSeconds));

    for (let c = 0; c < count; c++) {
      if (clean[c].length !== length) {
        clean[c] = new Float32Array(length);
        filtered[c] = new Float32Array(length);
      }
      const input = channels[c];
      const x = clean[c];
      const y = filtered[c];
      const st = filterState[c];
      let sum = 0;
      for (let i = 0; i < length; i++) {
        let v = input[i];
        if (v !== v) v = 0;
        else if (v > 1) v = 1;
        else if (v < -1) v = -1;
        x[i] = v;
        const f = hpB0 * v + hpB1 * st[0] + hpB2 * st[1] - hpA1 * st[2] - hpA2 * st[3];
        st[1] = st[0];
        st[0] = v;
        st[3] = st[2];
        st[2] = Math.abs(f) < 1e-30 ? 0 : f;
        y[i] = st[2];
        sum += st[2] * st[2];
      }
      history[c][historyIndex] = sum / length;
    }
    historyIndex = (historyIndex + 1) % HISTORY_BLOCKS;
    if (historyFilled < HISTORY_BLOCKS) historyFilled++;

    if (floorWindowBlocks >= blocksPerFloorWindow) {
      floorWindowIndex = (floorWindowIndex + 1) % FLOOR_WINDOWS;
      floorWindowBlocks = 0;
      for (let c = 0; c < count; c++) floorWindows[c][floorWindowIndex] = Infinity;
    }
    floorWindowBlocks++;

    let maxPresent = 0;
    let maxLevel = 0;
    let anyPresent = false;
    const recentFilled = Math.min(ONSET_BLOCKS, historyFilled);
    for (let c = 0; c < count; c++) {
      const sustained = Math.max(MIN_ENERGY, median(history[c], historyFilled));
      for (let k = 0; k < recentFilled; k++) {
        recent[k] = history[c][(historyIndex - 1 - k + 2 * HISTORY_BLOCKS) % HISTORY_BLOCKS];
      }
      levels[c] = Math.max(sustained, median(recent, recentFilled));
      const windows = floorWindows[c];
      if (sustained < windows[floorWindowIndex]) windows[floorWindowIndex] = sustained;
      let floor = Infinity;
      for (let w = 0; w < FLOOR_WINDOWS; w++) if (windows[w] < floor) floor = windows[w];
      floors[c] = floor;
      if (levels[c] > maxLevel) maxLevel = levels[c];
      if (levels[c] >= SIGNAL_OVER_FLOOR * floors[c]) {
        anyPresent = true;
        if (levels[c] > maxPresent) maxPresent = levels[c];
      }
    }

    // Until a channel has first stood out from its floor (a steady signal
    // never does), every block decides on relative levels alone.
    const deciding = anyPresent || !everPresent;
    if (anyPresent) everPresent = true;
    if (deciding && maxLevel > MIN_ENERGY) {
      const reference = anyPresent ? maxPresent : maxLevel;
      let carrierCount = 0;
      for (let c = 0; c < count; c++) {
        const overFloor = anyPresent ? levels[c] / floors[c] : Infinity;
        const ratio = levels[c] / reference;
        carrying[c] = carrying[c]
          ? overFloor >= SIGNAL_OVER_FLOOR_LEAVE && ratio >= LEAVE_RATIO
          : overFloor >= SIGNAL_OVER_FLOOR && ratio >= JOIN_RATIO;
        if (carrying[c]) carrierCount++;
      }
      if (carrierCount === 0) {
        for (let c = 0; c < count; c++) carrying[c] = levels[c] === reference;
        carrierCount = 1;
      }
      if (levels[loudest] * LOUDEST_SWITCH_RATIO < reference || !carrying[loudest]) {
        let best = -1;
        for (let c = 0; c < count; c++) {
          if (carrying[c] && (best < 0 || levels[c] > levels[best])) best = c;
        }
        loudest = best;
      }

      // The cancel state belongs to a set of carrying channels. A moment with a
      // single carrier (one channel's level rising a block earlier at an onset)
      // keeps it, so the next block doesn't fall back to a cancelling average.
      if (carrierCount > 1) {
        let set = "";
        for (let c = 0; c < count; c++) set += carrying[c] ? "1" : "0";
        if (set !== mixSet) {
          mixSet = set;
          mixFilled = 0;
          cancelling = false;
        }
        let mixSum = 0;
        let carrierMean = 0;
        for (let i = 0; i < length; i++) {
          let s = 0;
          for (let c = 0; c < count; c++) if (carrying[c]) s += filtered[c][i];
          s /= carrierCount;
          mixSum += s * s;
        }
        for (let c = 0; c < count; c++) if (carrying[c]) carrierMean += levels[c];
        carrierMean /= carrierCount;
        mixHistory[mixFilled % HISTORY_BLOCKS] = mixSum / length;
        mixFilled++;
        if (mixFilled >= HISTORY_BLOCKS / 2) {
          const mixLevel = median(mixHistory, Math.min(mixFilled, HISTORY_BLOCKS));
          cancelling = mixLevel < (cancelling ? RECOVER_RATIO : CANCEL_RATIO) * carrierMean;
        }
      }

      for (let c = 0; c < count; c++) {
        if (cancelling && carrierCount > 1) next[c] = c === loudest ? 1 : 0;
        else next[c] = carrying[c] ? 1 / carrierCount : 0;
      }
      retarget();
    }

    for (let i = 0; i < length; i++) {
      if (progress < 1) progress = Math.min(1, progress + crossfadeStep);
      let s = 0;
      for (let c = 0; c < count; c++) {
        const weight = from[c] + (to[c] - from[c]) * progress;
        if (weight !== 0) s += weight * clean[c][i];
      }
      output[i] = s;
    }
    return output;
  };

  mix.reset = () => reset(channelCount);
  return mix;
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
      if (event.data === "reset") {
        this._mix.reset();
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
