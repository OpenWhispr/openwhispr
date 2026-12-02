const test = require("node:test");
const assert = require("node:assert/strict");

const loadModule = () => import("../../src/utils/meetingWorkletSource.ts");

// Evaluates the same source text the worklet embeds.
const load = async () => {
  const { CHANNEL_MIXER_SOURCE } = await loadModule();
  return {
    createChannelMixer: new Function(`${CHANNEL_MIXER_SOURCE}\nreturn createChannelMixer;`)(),
  };
};

const SAMPLE_RATE = 24000;
const BLOCK = 128;

// Whole render quanta, so every sample goes through the mixer.
const samplesFor = (seconds) => Math.floor((seconds * SAMPLE_RATE) / BLOCK) * BLOCK;

const sine = (seconds, { freq = 440, amp = 0.1 } = {}) => {
  const out = new Float32Array(samplesFor(seconds));
  for (let i = 0; i < out.length; i++)
    out[i] = amp * Math.sin((2 * Math.PI * freq * i) / SAMPLE_RATE);
  return out;
};

const noise = (seconds, amp, seed = 1) => {
  const out = new Float32Array(samplesFor(seconds));
  let state = seed;
  for (let i = 0; i < out.length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out[i] = amp * ((state / 0xffffffff) * 2 - 1);
  }
  return out;
};

const concat = (...parts) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const negate = (samples) => samples.map((s) => -s);

const add = (a, b) => a.map((s, i) => s + b[i]);

// Speech-like: low-passed noise in 125 ms syllables with 125 ms gaps.
const syllables = (seconds, amp, seed) => {
  const source = noise(seconds, 1, seed);
  const out = new Float32Array(source.length);
  let lp = 0;
  for (let i = 0; i < out.length; i++) {
    lp = 0.9 * lp + 0.1 * source[i];
    out[i] = amp * 4 * lp * Math.max(0, Math.sin((2 * Math.PI * 4 * i) / SAMPLE_RATE));
  }
  return out;
};

// Output level against a reference signal, by projection, so noise mixed into
// the output doesn't count as voice. Polarity doesn't matter for transcription:
// an inverted pair may come out as either channel.
const gainDb = (out, ref, from, to) => {
  let num = 0;
  let den = 0;
  for (let i = from; i < to; i++) {
    num += out[i] * ref[i];
    den += ref[i] * ref[i];
  }
  return 20 * Math.log10(Math.abs(num) / den);
};

// The same, on each window's AC part, for a channel with a DC offset.
const acGainDb = (out, ref, from, to) => {
  let outMean = 0;
  let refMean = 0;
  for (let i = from; i < to; i++) {
    outMean += out[i];
    refMean += ref[i];
  }
  outMean /= to - from;
  refMean /= to - from;
  let num = 0;
  let den = 0;
  for (let i = from; i < to; i++) {
    num += (out[i] - outMean) * (ref[i] - refMean);
    den += (ref[i] - refMean) * (ref[i] - refMean);
  }
  return 20 * Math.log10(Math.abs(num) / den);
};

const assertGain = (out, ref, from, to, label, toleranceDb = 0.5) => {
  const gain = gainDb(out, ref, from, to);
  assert.ok(Math.abs(gain) < toleranceDb, `${label}: ${gain.toFixed(2)} dB`);
};

const rms = (samples, from = 0, to = samples.length) => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / (to - from));
};

// Runs whole channels through a mixer in render-quantum blocks, like Web Audio.
const runMixer = (mix, channels) => {
  const length = channels[0].length;
  const out = new Float32Array(length);
  for (let start = 0; start + BLOCK <= length; start += BLOCK) {
    const mixed = mix(channels.map((c) => c.subarray(start, start + BLOCK)));
    out.set(mixed, start);
  }
  return out;
};

const settled = (seconds) => Math.round(seconds * SAMPLE_RATE);

test("a mono stream passes through untouched", async () => {
  const { createChannelMixer } = await load();
  const mix = createChannelMixer(SAMPLE_RATE);
  const block = sine(BLOCK / SAMPLE_RATE);
  assert.equal(mix([block]), block);
  assert.equal(mix([]), null);
});

for (const side of ["left", "right"]) {
  test(`a voice on the ${side} channel keeps its full level`, async () => {
    const { createChannelMixer } = await load();
    const voice = sine(1);
    const idle = noise(1, 0.0003);
    const channels = side === "left" ? [voice, idle] : [idle, voice];
    const out = runMixer(createChannelMixer(SAMPLE_RATE), channels);
    // Web Audio's 0.5·(L+R) would be half this (−6 dB); before the mix, the
    // right channel was silence.
    const ratio = rms(out, settled(0.5)) / rms(voice, settled(0.5));
    assert.ok(ratio > 0.99 && ratio < 1.01, `level ratio ${ratio}`);
  });
}

test("a voice with pauses on one channel stays at full level through them", async () => {
  const { createChannelMixer } = await load();
  // After half a second of room noise, bursts of 250 ms with 350 ms gaps, on
  // input 1 of an interface whose idle input 2 has nearly the same noise floor.
  const voice = sine(4.5, { freq: 220, amp: 0.15 });
  const room = noise(4.5, 0.0005, 5);
  const lead = settled(0.5);
  const period = settled(0.6);
  const talk = settled(0.25);
  const talking = (i) => i >= lead && (i - lead) % period < talk;
  const mic = voice.map((s, i) => (talking(i) ? s : room[i]));
  const idle = noise(4.5, 0.0003, 6);
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [mic, idle]);
  // Burst 0 is the voice's first onset (the cold-start test covers it); every
  // later one has to start at full level.
  for (let burst = 1; burst < 6; burst++) {
    const from = lead + burst * period + settled(0.02);
    const to = lead + burst * period + talk;
    const ratio = rms(out, from, to) / rms(mic, from, to);
    assert.ok(ratio > 0.99 && ratio < 1.01, `burst ${burst} level ratio ${ratio}`);
  }
});

test("an idle input's noise is left out of a one-channel voice", async () => {
  const { createChannelMixer } = await load();
  const voice = sine(1);
  const idle = noise(1, 0.003);
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [idle, voice]);
  for (let i = settled(0.5); i < out.length; i++) {
    assert.ok(Math.abs(out[i] - voice[i]) < 1e-7, `sample ${i}`);
  }
});

test("identical channels come out unchanged", async () => {
  const { createChannelMixer } = await load();
  const voice = sine(0.5);
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [voice, voice.slice()]);
  for (let i = 0; i < out.length; i++) assert.ok(Math.abs(out[i] - voice[i]) < 1e-7);
});

test("two channels that both carry signal are averaged", async () => {
  const { createChannelMixer } = await load();
  const left = sine(1, { freq: 300 });
  const right = sine(1, { freq: 500, amp: 0.05 });
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  for (let i = settled(0.5); i < out.length; i++) {
    assert.ok(Math.abs(out[i] - 0.5 * (left[i] + right[i])) < 1e-7, `sample ${i}`);
  }
});

test("a channel that is the other inverted doesn't cancel the voice", async () => {
  const { createChannelMixer } = await load();
  const voice = sine(1);
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [voice, negate(voice)]);
  const ratio = rms(out, settled(0.5)) / rms(voice, settled(0.5));
  assert.ok(ratio > 0.99 && ratio < 1.01, `level ratio ${ratio}`);
});

test("speech starting on one channel from a cold start reaches full level within 120 ms", async () => {
  const { createChannelMixer } = await load();
  const quiet = 0.5;
  const left = concat(noise(quiet, 0.0003, 7), noise(0.5, 0.0003, 8));
  const right = concat(noise(quiet, 0.0003, 9), sine(0.5));
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  const from = settled(quiet + 0.12);
  const to = settled(quiet + 0.3);
  const ratio = rms(out, from, to) / rms(right, from, to);
  assert.ok(ratio > 0.99, `level ratio ${ratio}`);
});

test("a voice coming back after a pause starts at full level", async () => {
  const { createChannelMixer } = await load();
  // Both inputs share one noise floor, so the pause alone can't tell them apart.
  const floor = (seed) => noise(3.5, 0.0003, seed);
  const left = floor(11);
  const right = floor(12);
  const voice = sine(3.5);
  const talk = (from, to) => {
    for (let i = settled(from); i < settled(to); i++) right[i] += voice[i];
  };
  talk(0.5, 1.5);
  talk(3, 3.5);
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  const from = settled(3);
  const to = settled(3.02);
  const ratio = rms(out, from, to) / rms(right, from, to);
  assert.ok(ratio > 0.98, `first 20 ms after the pause: level ratio ${ratio}`);
});

test("a voice that moves between channels and into an inverted pair keeps its level", async () => {
  const { createChannelMixer } = await load();
  const seconds = 3.6;
  const left = new Float32Array(samplesFor(seconds));
  const right = new Float32Array(samplesFor(seconds));
  const voice = syllables(seconds, 0.2, 21);
  const floorL = noise(seconds, 0.0003, 3);
  const floorR = noise(seconds, 0.0003, 4);
  const turn = settled(0.6);
  const phaseOf = (i) => Math.floor(i / turn) % 3;
  for (let i = 0; i < left.length; i++) {
    const phase = phaseOf(i);
    left[i] = (phase === 1 ? 0 : voice[i]) + floorL[i];
    right[i] = (phase === 0 ? 0 : phase === 2 ? -voice[i] : voice[i]) + floorR[i];
  }
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  for (let i = 0; i < out.length; i++) {
    const bound = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    assert.ok(Math.abs(out[i]) <= bound + 1e-7, `sample ${i}: ${out[i]} > ${bound}`);
  }
  // Left only, right only, inverted pair. A move costs the first syllable on the
  // new channel up to about 75 ms (the robust level's window plus the
  // crossfade); from the second syllable on, each phase is at full level.
  for (let start = 0; start + turn <= out.length; start += turn) {
    const ref = phaseOf(start) === 1 ? right : left;
    assertGain(out, ref, start + settled(0.3), start + turn, `phase at ${start / SAMPLE_RATE}s`);
  }
});

test("more than two channels: only the one carrying the voice is kept", async () => {
  const { createChannelMixer } = await load();
  const voice = sine(1);
  const idle = (seed) => noise(1, 0.0003, seed);
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [idle(1), voice, idle(2), idle(3)]);
  const ratio = rms(out, settled(0.5)) / rms(voice, settled(0.5));
  assert.ok(ratio > 0.99 && ratio < 1.01, `level ratio ${ratio}`);
});

test("a click on an inverted pair doesn't cancel the voice afterwards", async () => {
  const { createChannelMixer } = await load();
  const voice = syllables(6, 0.05, 11);
  const left = add(voice, noise(6, 0.0003, 4));
  const right = add(negate(voice), noise(6, 0.0003, 5));
  for (let i = settled(2); i < settled(2.005); i++) left[i] += 0.8;
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  assertGain(out, left, settled(2.1), out.length, "after the click");
});

test("an inverted pair with a DC offset on one side still doesn't cancel", async () => {
  const { createChannelMixer } = await load();
  // The offset doesn't cancel in the mix, so only a level estimate without DC
  // sees that the voice does.
  const voice = syllables(4, 0.05, 13);
  const left = add(voice, noise(4, 0.0003, 4)).map((s) => s + 0.03);
  const right = add(negate(voice), noise(4, 0.0003, 5));
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  assertGain(out, voice, settled(0.5), out.length, "inverted pair with DC");
});

test("a voice on an input with a DC offset still wins over occasional sounds on the other", async () => {
  const { createChannelMixer } = await load();
  // With the offset in its level, the voice's input would never stand out from
  // its own floor, and short sounds on the other input would take the mix.
  const voice = add(syllables(8, 0.05, 15), noise(8, 0.0003, 4));
  const offsetVoice = voice.map((s) => s + 0.03);
  const other = noise(8, 0.0001, 5);
  const bursts = noise(8, 0.005, 6);
  for (let at = 1; at < 8; at += 1.5) {
    for (let i = settled(at); i < settled(at + 0.3); i++) other[i] += bursts[i];
  }
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [offsetVoice, other]);
  // Outside the sounds the voice is at full level. While a sound is on, the
  // part of a syllable that is still quieter than it (a soft onset) loses the
  // mix until it overtakes the sound; without the high-pass the voice never won
  // it back (about -50 dB).
  for (let at = 1; at < 8; at += 1.5) {
    const before = acGainDb(out, voice, settled(at - 0.95), settled(at - 0.05));
    assert.ok(Math.abs(before) < 0.5, `before the sound at ${at}s: ${before.toFixed(2)} dB`);
    const during = acGainDb(out, voice, settled(at), settled(at + 0.3));
    assert.ok(during > -4, `during the sound at ${at}s: ${during.toFixed(2)} dB`);
  }
});

test("typing on an inverted pair doesn't cancel the voice between keystrokes", async () => {
  const { createChannelMixer } = await load();
  const voice = syllables(12, 0.05, 11);
  const right = add(negate(voice), noise(12, 0.0003, 5));
  for (const amp of [0.05, 0.5]) {
    const left = add(voice, noise(12, 0.0003, 4));
    for (let k = 0; k < 36; k++) {
      const at = settled(1 + k * 0.3);
      for (let i = at; i < at + settled(0.005); i++) {
        left[i] += amp * Math.sin((2 * Math.PI * 2000 * i) / SAMPLE_RATE);
      }
    }
    const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
    for (let k = 2; k < 35; k++) {
      const from = settled(1 + k * 0.3 + 0.05);
      const to = settled(1 + k * 0.3 + 0.29);
      assertGain(out, voice, from, to, `taps of ${amp}, gap ${k}`);
    }
  }
});

test("a pop on an idle input leaves a one-channel voice alone", async () => {
  const { createChannelMixer } = await load();
  for (const voiceAmp of [0.045, 0.014]) {
    const voice = add(syllables(8, voiceAmp, 31), noise(8, 0.0003, 1));
    const idle = noise(8, 0.0001, 2);
    for (let i = settled(2); i < settled(2.03); i++) idle[i] = i % 2 ? 0.99 : -0.99;
    const out = runMixer(createChannelMixer(SAMPLE_RATE), [idle, voice]);
    assertGain(out, voice, settled(1), settled(2), `voice ${voiceAmp} before the pop`);
    assertGain(out, voice, settled(2.05), out.length, `voice ${voiceAmp} after the pop`);
  }
});

test("hum or DC on an idle input stays out of the mix", async () => {
  const { createChannelMixer } = await load();
  const voice = add(syllables(4, 0.02, 41), noise(4, 0.0003, 1));
  const hum = sine(4, { freq: 50, amp: 0.0045 });
  const dc = new Float32Array(voice.length).fill(0.01);
  for (const [label, idle] of [
    ["50 Hz hum", hum],
    ["DC", dc],
  ]) {
    const out = runMixer(createChannelMixer(SAMPLE_RATE), [idle, voice]);
    assertGain(out, voice, settled(1), out.length, label);
  }
});

test("noise that starts on the idle input mid-recording stays out of the mix", async () => {
  const { createChannelMixer } = await load();
  const voice = add(syllables(8, 0.05, 51), noise(8, 0.0003, 1));
  const idle = noise(8, 0.0001, 2);
  const hiss = noise(8, 0.004, 3); // about -15 dB under the voice
  for (let i = settled(2); i < idle.length; i++) idle[i] += hiss[i];
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [idle, voice]);
  assertGain(out, voice, settled(3.2), settled(5), "a second after the noise started");
});

test("two people on two mics each get their full level in their turn", async () => {
  const { createChannelMixer } = await load();
  const a = syllables(16, 0.05, 61);
  const b = syllables(16, 0.03, 62);
  const turn = settled(4);
  const left = noise(16, 0.0003, 7);
  const right = noise(16, 0.0003, 8);
  for (let i = 0; i < left.length; i++) {
    if (Math.floor(i / turn) % 2 === 0) left[i] += a[i];
    else right[i] += b[i];
  }
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  for (let start = 0; start + turn <= out.length; start += turn) {
    const ref = Math.floor(start / turn) % 2 === 0 ? left : right;
    assertGain(out, ref, start + settled(0.15), start + turn, `turn at ${start / SAMPLE_RATE}s`);
  }
});

test("a non-finite or huge sample doesn't break the mix", async () => {
  const { createChannelMixer } = await load();
  for (const bad of [NaN, Infinity, -Infinity, 1e30]) {
    for (const where of ["voice", "idle"]) {
      const voice = add(syllables(4, 0.05, 71), noise(4, 0.0003, 1));
      const idle = noise(4, 0.0001, 2);
      (where === "voice" ? voice : idle)[settled(1)] = bad;
      const out = runMixer(createChannelMixer(SAMPLE_RATE), [idle, voice]);
      assert.ok(out.every(Number.isFinite), `${bad} on ${where}: output stays finite`);
      const clean = voice.map((s) => (Number.isFinite(s) && Math.abs(s) <= 1 ? s : 0));
      assertGain(out, clean, settled(1.2), out.length, `${bad} on ${where}`);
    }
  }
});

test("a new device behind the same node starts from a clean state", async () => {
  const { createChannelMixer } = await load();
  // The old device: voice on the right, a very quiet idle left input. The new
  // one: voice on the left, and an idle right input 30 dB noisier, which the old
  // device's floors would take for signal.
  const before = add(syllables(3, 0.05, 81), noise(3, 0.0003, 1));
  const quietIdle = noise(3, 0.00003, 3);
  const after = add(syllables(3, 0.05, 82), noise(3, 0.0003, 2));
  const noisyIdle = noise(3, 0.001, 4);
  const block = sine(BLOCK / SAMPLE_RATE);

  // Mic recovery to a mono device and back: 2 -> 1 -> 2 channels.
  let mix = createChannelMixer(SAMPLE_RATE);
  runMixer(mix, [quietIdle, before]);
  assert.equal(mix([block]), block);
  let out = runMixer(mix, [after, noisyIdle]);
  assertGain(out, after, 0, settled(0.5), "after 2 -> 1 -> 2", 0.2);

  // Recovery to another stereo device: the store posts "reset".
  mix = createChannelMixer(SAMPLE_RATE);
  runMixer(mix, [quietIdle, before]);
  mix.reset();
  out = runMixer(mix, [after, noisyIdle]);
  assertGain(out, after, 0, settled(0.5), "after reset()", 0.2);
});

// The real worklet source, run against a minimal AudioWorkletGlobalScope.
const loadProcessor = async () => {
  const { buildMeetingWorkletSource } = await loadModule();
  const posted = [];
  let Processor = null;
  class AudioWorkletProcessor {
    constructor() {
      this.port = { onmessage: null, postMessage: (buffer) => posted.push(new Int16Array(buffer)) };
    }
  }
  const registered = [];
  new Function(
    "AudioWorkletProcessor",
    "registerProcessor",
    "sampleRate",
    buildMeetingWorkletSource(800)
  )(
    AudioWorkletProcessor,
    (name, cls) => {
      registered.push(name);
      Processor = cls;
    },
    SAMPLE_RATE
  );
  assert.deepEqual(registered, ["meeting-pcm-processor"]);
  return { processor: new Processor(), posted };
};

const feed = (processor, channels) => {
  for (let start = 0; start + BLOCK <= channels[0].length; start += BLOCK) {
    assert.equal(processor.process([channels.map((c) => c.subarray(start, start + BLOCK))]), true);
  }
};

const postedSamples = (posted) => {
  const out = new Float32Array(posted.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const chunk of posted) {
    for (let i = 0; i < chunk.length; i++) out[offset++] = chunk[i] / 0x7fff;
  }
  return out;
};

test("the worklet streams a right-channel voice at full level", async () => {
  const { processor, posted } = await loadProcessor();
  const voice = sine(1);
  feed(processor, [noise(1, 0.0003), voice]);
  assert.ok(posted.length > 0);
  assert.ok(posted.every((chunk) => chunk.length === 800));
  const out = postedSamples(posted);
  const ratio = rms(out, settled(0.5)) / rms(voice, settled(0.5), out.length);
  assert.ok(ratio > 0.99 && ratio < 1.01, `level ratio ${ratio}`);
});

test("the worklet still converts a mono stream and flushes on stop", async () => {
  const { processor, posted } = await loadProcessor();
  const voice = sine(BLOCK / SAMPLE_RATE, { amp: 0.5 });
  feed(processor, [voice]);
  assert.equal(processor.process([[]]), true);
  assert.equal(posted.length, 0);
  processor.port.onmessage({ data: "stop" });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].length, BLOCK);
  assert.equal(posted[0][10], Math.trunc(voice[10] * 0x7fff));
  assert.equal(processor.process([[voice]]), false);
});

test('the worklet resets its mix on "reset" and keeps streaming', async () => {
  const { processor, posted } = await loadProcessor();
  feed(processor, [noise(0.5, 0.0003, 1), sine(0.5)]);
  const before = posted.length;
  processor.port.onmessage({ data: "reset" });
  assert.equal(posted.length, before, "a reset posts nothing");
  const voice = sine(1);
  feed(processor, [voice, noise(1, 0.0003, 2)]);
  // The first chunk after the reset also holds samples buffered before it, so
  // compare the last half second with the sine's own RMS.
  const out = postedSamples(posted.slice(before));
  const ratio = rms(out, out.length - settled(0.5)) / (0.1 / Math.SQRT2);
  assert.ok(ratio > 0.99 && ratio < 1.01, `level ratio after reset ${ratio}`);
});
