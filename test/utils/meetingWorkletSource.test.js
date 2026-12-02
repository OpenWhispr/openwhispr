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
  // Bursts of 250 ms with 350 ms gaps of room noise, on input 1 of an interface.
  const voice = sine(4, { freq: 220, amp: 0.15 });
  const room = noise(4, 0.0005, 5);
  const period = settled(0.6);
  const talk = settled(0.25);
  const mic = voice.map((s, i) => (i % period < talk ? s : room[i]));
  const idle = noise(4, 0.0003, 6);
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [mic, idle]);
  for (let burst = 1; burst < 6; burst++) {
    const from = burst * period + settled(0.02);
    const to = burst * period + talk;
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

test("speech starting on one channel reaches full level within 40 ms", async () => {
  const { createChannelMixer } = await load();
  const quiet = 0.5;
  const left = concat(noise(quiet, 0.0003, 7), noise(0.5, 0.0003, 8));
  const right = concat(noise(quiet, 0.0003, 9), sine(0.5));
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  const from = settled(quiet + 0.04);
  const to = settled(quiet + 0.1);
  const ratio = rms(out, from, to) / rms(right, from, to);
  assert.ok(ratio > 0.98, `level ratio ${ratio}`);
});

test("a voice that moves between channels never steps past the inputs", async () => {
  const { createChannelMixer } = await load();
  const seconds = 3;
  const left = new Float32Array(samplesFor(seconds));
  const right = new Float32Array(samplesFor(seconds));
  const voice = sine(seconds, { amp: 0.2 });
  const floor = noise(seconds, 0.0003, 3);
  const turn = settled(0.3);
  for (let i = 0; i < left.length; i++) {
    const phase = Math.floor(i / turn) % 3;
    left[i] = phase === 1 ? floor[i] : voice[i];
    right[i] = phase === 0 ? floor[i] : voice[i] * (phase === 2 ? -1 : 1);
  }
  const out = runMixer(createChannelMixer(SAMPLE_RATE), [left, right]);
  for (let i = 0; i < out.length; i++) {
    const bound = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    assert.ok(Math.abs(out[i]) <= bound + 1e-7, `sample ${i}: ${out[i]} > ${bound}`);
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

test("a change in channel count (mic recovery) keeps mixing", async () => {
  const { createChannelMixer } = await load();
  const mix = createChannelMixer(SAMPLE_RATE);
  const block = sine(BLOCK / SAMPLE_RATE);
  assert.equal(mix([block]), block);
  const stereo = mix([new Float32Array(BLOCK), block]);
  assert.equal(stereo.length, BLOCK);
  assert.equal(mix([block]), block);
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
