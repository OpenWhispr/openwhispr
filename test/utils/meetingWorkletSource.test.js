const test = require("node:test");
const assert = require("node:assert/strict");

const loadModule = () => import("../../src/utils/meetingWorkletSource.ts");

// Evaluates the same source text the worklet embeds.
const load = async (sampleRate = 24000) => {
  const { CHANNEL_SELECTOR_SOURCE } = await loadModule();
  const create = new Function(`${CHANNEL_SELECTOR_SOURCE}\nreturn createChannelSelector;`)();
  return create(sampleRate);
};

const SR = 24000;
const BLOCK = 128;
const samples = (seconds, sr = SR) => Math.floor((seconds * sr) / BLOCK) * BLOCK;
const at = (seconds, sr = SR) => Math.round(seconds * sr);

const noise = (seconds, amp, seed, sr = SR) => {
  const out = new Float32Array(samples(seconds, sr));
  let state = seed;
  for (let i = 0; i < out.length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out[i] = amp * ((state / 0xffffffff) * 2 - 1);
  }
  return out;
};

// Speech-like: low-passed noise in 125 ms syllables with 125 ms gaps.
const speech = (seconds, amp, seed, sr = SR) => {
  const source = noise(seconds, 1, seed, sr);
  const out = new Float32Array(source.length);
  let lp = 0;
  for (let i = 0; i < out.length; i++) {
    lp = 0.9 * lp + 0.1 * source[i];
    out[i] = amp * 4 * lp * Math.max(0, Math.sin((2 * Math.PI * 4 * i) / sr));
  }
  return out;
};

const add = (a, b) => a.map((s, i) => s + b[i]);

// Runs whole channels through a selector in render quanta, like Web Audio.
const run = (select, channels) => {
  const out = new Float32Array(channels[0].length);
  for (let start = 0; start + BLOCK <= out.length; start += BLOCK) {
    out.set(select(channels.map((c) => c.subarray(start, start + BLOCK))), start);
  }
  return out;
};

const firstDifference = (a, b, from = 0, to = a.length) => {
  for (let i = from; i < to; i++) if (!Object.is(a[i], b[i])) return i;
  return -1;
};

const assertIdentical = (out, ref, label, from = 0, to = out.length) => {
  const i = firstDifference(out, ref, from, to);
  assert.equal(i, -1, `${label}: differs from the expected channel at ${(i / SR).toFixed(3)}s`);
};

// The point of the selector: whatever is on the other inputs, a voice on
// channel 0 comes out exactly as it did when the worklet read only channel 0.
test("a voice on channel 0 comes out bit-identical, whatever the other input does", async () => {
  const secs = 40;
  const voice = add(speech(secs, 0.05, 1), noise(secs, 0.0003, 2));
  const quiet = add(speech(secs, 0.004, 1), noise(secs, 0.0001, 2)); // -22 dB, conservative gain
  const loud = (seed) => noise(secs, 0.9, seed);
  const typing = noise(secs, 0.0001, 3);
  for (let k = 0; k < secs * 10; k++) {
    for (let i = at(k * 0.1); i < at(k * 0.1 + 0.03) && i < typing.length; i++) typing[i] += 0.4;
  }
  const bursts = noise(secs, 0.0001, 4);
  const blast = loud(5);
  for (const t of [3, 11, 19, 27]) {
    for (let i = at(t); i < at(t + 0.8); i++) bursts[i] = blast[i];
  }
  const buzz = new Float32Array(voice.length);
  for (let i = 0; i < buzz.length; i++) buzz[i] = 0.02 * ((((i * 50) / SR) % 1) * 2 - 1);
  const delayed = new Float32Array(voice.length);
  delayed.set(voice.subarray(0, voice.length - 3), 3);
  const others = {
    "an idle input": noise(secs, 0.0001, 6),
    "the same signal": voice.slice(),
    "the signal inverted": voice.map((s) => -s),
    "a delayed copy (laptop array)": add(delayed, noise(secs, 0.0003, 7)),
    "a second talker as loud": add(speech(secs, 0.05, 8), noise(secs, 0.0003, 9)),
    "typing at full scale": typing,
    "0.8 s full-scale bursts": bursts,
    "a sawtooth buzz": buzz,
    "a DC offset": new Float32Array(voice.length).fill(0.3),
    "digital silence": new Float32Array(voice.length),
  };
  for (const [ch0Label, ch0] of [
    ["voice", voice],
    ["quiet voice", quiet],
  ]) {
    for (const [label, other] of Object.entries(others)) {
      const out = run(await load(), [ch0, other]);
      assertIdentical(out, ch0, `${ch0Label} on channel 0, ${label} on channel 1`);
    }
  }
});

test("a voice on channel 0 keeps it through a minute-long listen against buzz", async () => {
  // The user talks, then listens for 45 s while input 2 carries a buzz about
  // 40 dB over input 1's room noise (still under the voice), then talks again.
  const secs = 60;
  const voice = add(speech(secs, 0.05, 11), noise(secs, 0.0003, 12));
  const room = noise(secs, 0.0003, 13);
  for (let i = at(5); i < at(50); i++) voice[i] = room[i];
  const buzz = new Float32Array(voice.length);
  for (let i = 0; i < buzz.length; i++) buzz[i] = 0.02 * ((((i * 60) / SR) % 1) * 2 - 1);
  const out = run(await load(), [voice, buzz]);
  assertIdentical(out, voice, "voice that pauses for 45 s");
});

test("before the user speaks, a burst or a noisy idle input doesn't take channel 0", async () => {
  // The user is silent for the first 6 s (only room noise on input 1).
  const secs = 14;
  const voice = add(speech(secs, 0.05, 151), noise(secs, 0.0003, 152));
  const room = noise(secs, 0.0003, 153);
  for (let i = 0; i < at(6); i++) voice[i] = room[i];
  const burst = noise(secs, 0.00003, 154);
  const blast = noise(secs, 0.9, 155);
  for (let i = at(1.5); i < at(2.3); i++) burst[i] = blast[i];
  // An idle input hissing 15 dB over the mic's room noise.
  const hiss = noise(secs, 0.0003 * 5.6, 156);
  for (const [label, other] of [
    ["an 0.8 s full-scale burst at 1.5 s", burst],
    ["an idle input hissing 15 dB over the room", hiss],
  ]) {
    const out = run(await load(), [voice, other]);
    assertIdentical(out, voice, label);
  }
});

test("a dead input 1 with hum and DC still lets a voice on input 2 through", async () => {
  const hum = noise(12, 0.00003, 161);
  for (let i = 0; i < hum.length; i++)
    hum[i] += 0.01 + 0.01 * Math.sin((2 * Math.PI * 50 * i) / SR);
  const voice = add(speech(12, 0.05, 162), noise(12, 0.0003, 163));
  const out = run(await load(), [hum, voice]);
  assertIdentical(out, voice, "voice on input 2 beside a humming input 1", at(3));
});

test("in a very quiet room, input 2 is kept through long pauses", async () => {
  // Input 2's room noise is only 6 dB over input 1's preamp noise, so in a
  // pause the two are within 10 dB; input 1 never shows any signal, though.
  const secs = 30;
  const voice = add(speech(secs, 0.05, 171), noise(secs, 0.0001, 172));
  const room = noise(secs, 0.0001, 173);
  for (let i = at(6); i < at(18); i++) voice[i] = room[i];
  const dead = noise(secs, 0.00005, 174);
  const out = run(await load(), [dead, voice]);
  assertIdentical(out, voice, "input 2 through a 12 s pause", at(2.2));
});

test("a switch fades in: no step at the moment the choice changes", async () => {
  // A loud 300 Hz tone on input 2, input 1 silent: a hard switch would jump
  // straight from 0 to the tone's level.
  const tone = new Float32Array(samples(4));
  for (let i = 0; i < tone.length; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 300 * i) / SR);
  const out = run(await load(), [new Float32Array(tone.length), tone]);
  let maxStep = 0;
  for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
  assert.ok(out[out.length - 1] !== 0, "input 2 was picked up");
  assert.ok(maxStep < 0.05, `largest sample-to-sample step ${maxStep.toFixed(3)}`);
});

test("a voice on input 2 with input 1 dead is picked up within a few seconds", async () => {
  for (const [label, dead] of [
    ["preamp noise", noise(20, 0.00003, 21)],
    ["digital silence", new Float32Array(samples(20))],
  ]) {
    const voice = add(speech(20, 0.05, 22), noise(20, 0.0003, 23));
    const out = run(await load(), [dead, voice]);
    // A second to fill the window's minimum, a second of hold, the crossfade.
    assertIdentical(out, voice, `${label} on input 1, from 2.2 s`, at(2.2));
  }
});

test("a quiet voice on input 2 is picked up, and stays through pauses and clicks", async () => {
  const secs = 40;
  const voice = add(speech(secs, 0.004, 31), noise(secs, 0.0001, 32));
  // A 14 s pause (6-20 s) of room noise alone.
  const room = noise(secs, 0.0001, 33);
  for (let i = at(6); i < at(20); i++) voice[i] = room[i];
  const dead = noise(secs, 0.00003, 34);
  for (const t of [8, 14, 30]) for (let i = at(t); i < at(t + 0.005); i++) dead[i] = 0.9;
  const out = run(await load(), [dead, voice]);
  assertIdentical(out, voice, "quiet voice on input 2", at(2.5));
});

test("channel 0 is taken back when it comes alive again", async () => {
  // Input 1 dead for 10 s (voice on input 2), then the mic is moved back to
  // input 1 and input 2 goes quiet.
  const secs = 24;
  const voice = add(speech(secs, 0.05, 41), noise(secs, 0.0003, 42));
  const idle = noise(secs, 0.00003, 43);
  const ch0 = new Float32Array(voice.length);
  const ch1 = new Float32Array(voice.length);
  const move = at(10);
  for (let i = 0; i < voice.length; i++) {
    ch0[i] = i < move ? idle[i] : voice[i];
    ch1[i] = i < move ? voice[i] : idle[i];
  }
  const out = run(await load(), [ch0, ch1]);
  assertIdentical(out, ch1, "input 2 before the move", at(2.2), move);
  assertIdentical(out, ch0, "input 1 after the move", move + at(2.2));
});

test("a mic moved from input 1 to input 2 mid-call is followed once input 1's memory fades", async () => {
  // The same interface, so no device change and no reset: input 1 must first
  // read as dead, and its remembered loudness falls 0.5 dB a second (about
  // 90 s from this voice down to 20 dB over input 1's floor).
  const secs = 150;
  const voice = add(speech(secs, 0.05, 51), noise(secs, 0.0003, 52));
  const idle = noise(secs, 0.00003, 53);
  const move = at(20);
  const ch0 = voice.map((s, i) => (i < move ? s : idle[i]));
  const ch1 = voice.map((s, i) => (i < move ? idle[i] : s));
  const out = run(await load(), [ch0, ch1]);
  assertIdentical(out, ch0, "before the move", 0, move);
  assertIdentical(out, ch1, "two minutes after the move", move + at(120));
});

test("more than two channels: the one carrying the voice is found", async () => {
  const voice = add(speech(12, 0.05, 61), noise(12, 0.0003, 62));
  const dead = (seed) => noise(12, 0.00003, seed);
  const out = run(await load(), [dead(1), dead(2), voice, dead(3)]);
  assertIdentical(out, voice, "voice on channel 2", at(2.2));
});

test("the choice never jumps: a switch crossfades within the inputs", async () => {
  const voice = add(speech(6, 0.2, 71), noise(6, 0.0003, 72));
  const dead = noise(6, 0.00003, 73);
  const out = run(await load(), [dead, voice]);
  for (let i = 0; i < out.length; i++) {
    const bound = Math.max(Math.abs(dead[i]), Math.abs(voice[i]));
    assert.ok(Math.abs(out[i]) <= bound + 1e-7, `sample ${i}: ${out[i]} > ${bound}`);
  }
});

test("timing holds at 48 kHz", async () => {
  const sr = 48000;
  const voice = add(speech(8, 0.05, 81, sr), noise(8, 0.0003, 82, sr));
  const dead = noise(8, 0.00003, 83, sr);
  const out = run(await load(sr), [dead, voice]);
  assert.equal(firstDifference(out, voice, at(2.2, sr)), -1, "input 2 from 2.2 s at 48 kHz");
  assert.notEqual(firstDifference(out, voice, 0, at(1.9, sr)), -1, "not before the hold ends");
});

test("a new device behind the same node starts from channel 0", async () => {
  const voice = add(speech(6, 0.05, 91), noise(6, 0.0003, 92));
  const dead = noise(6, 0.00003, 93);
  const block = speech(BLOCK / SR, 0.05, 94);

  // Mic recovery to a mono device and back: 2 -> 1 -> 2 channels.
  let select = await load();
  run(select, [dead, voice]);
  assert.equal(select([block]), block);
  let out = run(select, [voice, dead]);
  assertIdentical(out, voice, "after 2 -> 1 -> 2");

  // Recovery to another stereo device: the store posts "reset".
  select = await load();
  run(select, [dead, voice]);
  select.reset();
  out = run(select, [voice, dead]);
  assertIdentical(out, voice, "after reset()");
});

test("a mono stream passes through untouched", async () => {
  const select = await load();
  const block = speech(BLOCK / SR, 0.05, 101);
  assert.equal(select([block]), block);
  assert.equal(select([]), null);
});

test("non-finite and huge samples don't break the choice", async () => {
  for (const bad of [NaN, Infinity, -Infinity, 1e30]) {
    const voice = add(speech(8, 0.05, 111), noise(8, 0.0003, 112));
    const dead = noise(8, 0.00003, 113);
    dead[at(4)] = bad;
    const out = run(await load(), [dead, voice]);
    assertIdentical(out, voice, `${bad} on the dead input`, at(2.2));
    const onVoice = voice.slice();
    onVoice[at(4)] = bad;
    const kept = run(await load(), [onVoice, dead]);
    assertIdentical(kept, onVoice, `${bad} on the voice, channel 0`);
  }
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
    SR
  );
  assert.deepEqual(registered, ["meeting-pcm-processor"]);
  return { processor: new Processor(), posted };
};

const feed = (processor, channels) => {
  for (let start = 0; start + BLOCK <= channels[0].length; start += BLOCK) {
    assert.equal(processor.process([channels.map((c) => c.subarray(start, start + BLOCK))]), true);
  }
};

const toInt16 = (s) => {
  const c = Math.max(-1, Math.min(1, s));
  return Math.trunc(c < 0 ? c * 0x8000 : c * 0x7fff) | 0; // Int16Array stores no -0
};
const flat = (posted) => {
  const out = new Int16Array(posted.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of posted) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

test("the worklet streams channel 0 exactly as before for a stereo device", async () => {
  const { processor, posted } = await loadProcessor();
  const voice = add(speech(4, 0.05, 121), noise(4, 0.0003, 122));
  feed(processor, [voice, voice.map((s) => -s)]);
  const out = flat(posted);
  assert.ok(posted.every((chunk) => chunk.length === 800));
  for (let i = 0; i < out.length; i++) assert.equal(out[i], toInt16(voice[i]), `sample ${i}`);
});

test("the worklet streams a voice on input 2 once input 1 shows it is dead", async () => {
  const { processor, posted } = await loadProcessor();
  const voice = add(speech(6, 0.05, 131), noise(6, 0.0003, 132));
  feed(processor, [noise(6, 0.00003, 133), voice]);
  const out = flat(posted);
  for (let i = at(2.2); i < out.length; i++) assert.equal(out[i], toInt16(voice[i]), `sample ${i}`);
});

test('the worklet starts over on "reset", converts mono and flushes on stop', async () => {
  const { processor, posted } = await loadProcessor();
  const voice = add(speech(4, 0.05, 141), noise(4, 0.0003, 142));
  const dead = noise(4, 0.00003, 143);
  feed(processor, [dead, voice]);
  const chunksBefore = posted.length;
  processor.port.onmessage({ data: "reset" });
  assert.equal(posted.length, chunksBefore, "a reset posts nothing");
  // The new device carries the voice on channel 0: from the reset on, it is
  // streamed exactly. Its samples follow the first feed's in the stream.
  feed(processor, [voice, dead]);
  const out = flat(posted);
  const offset = samples(4);
  for (let j = 0; offset + j < out.length; j++) {
    assert.equal(out[offset + j], toInt16(voice[j]), `sample ${j} after the reset`);
  }
  const mono = speech(BLOCK / SR, 0.5, 144);
  feed(processor, [mono]);
  const count = posted.length;
  processor.port.onmessage({ data: "stop" });
  assert.equal(posted.length, count + 1, "stop flushes the partial chunk");
  assert.equal(processor.process([[mono]]), false);
});
