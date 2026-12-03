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
const dB = (x) => Math.pow(10, x / 20);

const noise = (seconds, amp, seed, sr = SR) => {
  const out = new Float32Array(samples(seconds, sr));
  let state = seed;
  for (let i = 0; i < out.length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out[i] = amp * ((state / 0xffffffff) * 2 - 1);
  }
  return out;
};

// Speech-like: low-passed noise in 125 ms syllables with 125 ms gaps, in
// phrases of 1.5 to 3 s separated by silent pauses of 0.3 to 0.9 s.
const speech = (seconds, amp, seed, sr = SR) => {
  const source = noise(seconds, 1, seed, sr);
  const out = new Float32Array(source.length);
  let state = seed * 7 + 1;
  const next = () => (state = (state * 1664525 + 1013904223) >>> 0) / 0xffffffff;
  let phraseEnd = at(1.5 + 1.5 * next(), sr);
  let pauseEnd = 0;
  let lp = 0;
  for (let i = 0; i < out.length; i++) {
    lp = 0.9 * lp + 0.1 * source[i];
    if (i >= phraseEnd) {
      pauseEnd = i + at(0.3 + 0.6 * next(), sr);
      phraseEnd = pauseEnd + at(1.5 + 1.5 * next(), sr);
    }
    const speaking = i >= pauseEnd;
    out[i] = speaking ? amp * 4 * lp * Math.max(0, Math.sin((2 * Math.PI * 4 * i) / sr)) : 0;
  }
  return out;
};

const add = (...signals) => signals[0].map((s, i) => signals.reduce((sum, x) => sum + x[i], 0));
const scale = (x, k) => x.map((s) => s * k);
// Keeps a signal only within the given [from, to] spans, in seconds.
const keep = (x, spans) => {
  const out = new Float32Array(x.length);
  for (const [from, to] of spans) {
    for (let i = at(from); i < Math.min(out.length, at(to)); i++) out[i] = x[i];
  }
  return out;
};
const buzz = (seconds, amp, hz = 60) => {
  const out = new Float32Array(samples(seconds));
  for (let i = 0; i < out.length; i++) out[i] = amp * ((((i * hz) / SR) % 1) * 2 - 1);
  return out;
};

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

const ROOM = 0.0003; // about -70 dBFS
const room = (secs, seed) => noise(secs, ROOM, seed);

// The point of the selector: once the user is talking into channel 0, it comes
// out exactly as it did when the worklet read only channel 0, whatever is on
// the other inputs. (Before then, see the characterization tests at the end.)
test("a user talking into channel 0 comes out bit-identical, whatever the other input carries", async () => {
  const secs = 40;
  const voice = add(speech(secs, 0.05, 1), room(secs, 2));
  const quiet = add(speech(secs, 0.004, 1), noise(secs, 0.0001, 2));
  const typing = noise(secs, 0.0001, 3);
  for (let k = 0; k < secs * 10; k++) {
    for (let i = at(k * 0.1); i < at(k * 0.1 + 0.03) && i < typing.length; i++) typing[i] += 0.4;
  }
  const bursts = noise(secs, 0.0001, 4);
  const blast = noise(secs, 0.9, 5);
  for (const t of [3, 11, 19, 27]) for (let i = at(t); i < at(t + 0.8); i++) bursts[i] = blast[i];
  const delayed = new Float32Array(voice.length);
  delayed.set(voice.subarray(0, voice.length - 3), 3);
  const others = {
    "an idle input": noise(secs, 0.0001, 6),
    "the same signal": voice.slice(),
    "the signal inverted": scale(voice, -1),
    "a delayed copy (laptop array)": add(delayed, room(secs, 7)),
    "a second talker as loud": add(speech(secs, 0.05, 8), room(secs, 9)),
    "a second talker 12 dB louder": add(speech(secs, 0.05 * dB(12), 8), room(secs, 9)),
    "typing at full scale": typing,
    "0.8 s full-scale bursts": bursts,
    "a sawtooth buzz": buzz(secs, 0.02, 50),
    "steady hiss 40 dB over the room": noise(secs, ROOM * dB(40), 10),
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

test("a voice on channel 0 keeps it through a three-minute listen", async () => {
  // The user talks for 10 s, listens for 180 s, then talks again, beside a
  // buzz or steady hiss on input 2 that is louder than the room by 30-40 dB.
  const secs = 200;
  const voice = add(
    keep(speech(secs, 0.05, 11), [
      [0, 10],
      [190, 200],
    ]),
    room(secs, 12)
  );
  for (const [label, other] of [
    ["buzz", buzz(secs, 0.02)],
    ["hiss", noise(secs, ROOM * dB(30), 13)],
  ]) {
    const out = run(await load(), [voice, other]);
    assertIdentical(out, voice, `${label} on input 2`);
  }
});

test("a user who starts talking at once keeps channel 0 beside a loud steady input 2", async () => {
  const secs = 12;
  for (const start of [0, 0.3, 0.6, 1, 1.5]) {
    const voice = add(keep(speech(secs, 0.05, 21), [[start, secs]]), room(secs, 22));
    const out = run(await load(), [voice, noise(secs, ROOM * dB(30), 23)]);
    assertIdentical(out, voice, `talking from ${start} s`);
  }
});

test("before the user speaks, a burst, hiss or buzz on input 2 doesn't take channel 0", async () => {
  // The user is silent for the first 6 s (only room noise on input 1).
  const secs = 14;
  const voice = add(keep(speech(secs, 0.05, 31), [[6, secs]]), room(secs, 32));
  const burst = noise(secs, 0.00003, 33);
  const blast = noise(secs, 0.9, 34);
  for (let i = at(1.5); i < at(2.3); i++) burst[i] = blast[i];
  for (const [label, other] of [
    ["an 0.8 s full-scale burst at 1.5 s", burst],
    ["hiss 40 dB over the room", noise(secs, ROOM * dB(40), 35)],
    ["a buzz", buzz(secs, 0.02)],
  ]) {
    const out = run(await load(), [voice, other]);
    assertIdentical(out, voice, label);
  }
});

test("a room mic on input 2 that hears the user louder doesn't take channel 0", async () => {
  // Input 2 is a second mic: the room 25 dB louder and the user 12 dB louder.
  const secs = 40;
  const user = keep(speech(secs, 0.05, 41), [[5, secs]]);
  const ch0 = add(user, room(secs, 42));
  const ch1 = add(scale(user, dB(12)), noise(secs, ROOM * dB(25), 43));
  const out = run(await load(), [ch0, ch1]);
  assertIdentical(out, ch0, "user on input 1, room mic on input 2");
});

test("a voice in a noisy room keeps channel 0 beside a line-level source", async () => {
  // Café babble 10 dB under the voice; input 2 a steady source 25 dB over it.
  const secs = 40;
  const babble = add(speech(secs, 0.016, 51), speech(secs, 0.016, 52), speech(secs, 0.016, 53));
  const ch0 = add(speech(secs, 0.05, 54), babble, room(secs, 55));
  const ch1 = noise(secs, 0.05 * dB(25) * 0.2, 56);
  const out = run(await load(), [ch0, ch1]);
  assertIdentical(out, ch0, "noisy-room voice on input 1");
});

test("two people on two mics 25 dB apart: the user's mic keeps channel 0 whoever talks first", async () => {
  // A two-input interface in one room, crosstalk 25 dB down between the mics.
  // Fainter crosstalk with the guest first is a known cost (characterization).
  const secs = 80;
  for (const [label, userSpans, guestSpans] of [
    [
      "user first",
      [
        [0, 20],
        [40, 60],
      ],
      [
        [20, 40],
        [60, 80],
      ],
    ],
    [
      "guest first",
      [
        [30, 45],
        [60, 80],
      ],
      [
        [0, 30],
        [45, 60],
      ],
    ],
  ]) {
    const user = keep(speech(secs, 0.03, 61), userSpans);
    const guest = keep(speech(secs, 0.03, 62), guestSpans);
    const ch0 = add(user, scale(guest, dB(-25)), room(secs, 63));
    const ch1 = add(guest, scale(user, dB(-25)), room(secs, 64));
    const out = run(await load(), [ch0, ch1]);
    assertIdentical(out, ch0, label);
  }
});

test("a second voice on input 2 before the user speaks doesn't take channel 0", async () => {
  // A voice already on input 2 when the recording starts, the user (on input 1,
  // which doesn't hear it) starting at 3.3 s: leaving channel 0 is judged only
  // after 3 s and must hold for a second, by when the user has spoken.
  const secs = 14;
  const userLate = add(keep(speech(secs, 0.05, 141), [[3.3, secs]]), room(secs, 142));
  const second = add(speech(secs, 0.05, 143), room(secs, 144));
  let out = run(await load(), [userLate, second]);
  assertIdentical(out, userLate, "a second voice from 0 s, the user from 3.3 s");
  // A quiet second voice, 15 dB over input 1's room, and a user silent until
  // 8 s: under the 20 dB margin, so channel 0 stays.
  const userSilent = add(keep(speech(secs, 0.05, 145), [[8, secs]]), room(secs, 146));
  const quietSecond = add(scale(speech(secs, 0.05, 147), 0.09), noise(secs, 0.00005, 148));
  out = run(await load(), [userSilent, quietSecond]);
  assertIdentical(out, userSilent, "a quiet second voice, the user from 8 s");
});

test("a voice on input 2 with input 1 dead is picked up after about 4 s", async () => {
  for (const [label, dead] of [
    ["preamp noise", noise(20, 0.00003, 71)],
    ["digital silence", new Float32Array(samples(20))],
    ["the voice leaking in 60 dB down", -60],
    // 50 dB down it still varies more than 6 dB over input 1's quiet floor, so
    // only the 40 dB rule keeps input 1 from counting as live.
    ["the voice leaking in 50 dB down", -50],
  ]) {
    const voice = add(speech(20, 0.05, 72), room(20, 73));
    const ch0 =
      typeof dead === "number" ? add(scale(voice, dB(dead)), noise(20, 0.00001, 74)) : dead;
    const out = run(await load(), [ch0, voice]);
    // 3 s before leaving channel 0 is judged, a second of hold, the crossfade.
    assertIdentical(out, voice, `${label} on input 1, from 4.2 s`, at(4.2));
  }
});

test("a pop on a dead input 1 doesn't make it count as live", async () => {
  // When the device opens, and again later: a 20 ms full-scale pop, or a DC
  // offset that steps in at the first sample.
  for (const [label, dead] of [
    ["a pop at 0.05 s and 6 s", noise(12, 0.00003, 85)],
    ["a DC offset from the first sample", noise(12, 0.00003, 86).map((s) => s + 0.03)],
  ]) {
    if (label.startsWith("a pop")) {
      for (const t of [0.05, 6]) for (let i = at(t); i < at(t + 0.02); i++) dead[i] = 0.99;
    }
    const voice = add(speech(12, 0.05, 87), room(12, 88));
    const out = run(await load(), [dead, voice]);
    assertIdentical(out, voice, label, at(4.5));
  }
});

test("a dead input 1 with hum and DC still lets a voice on input 2 through", async () => {
  const hum = noise(12, 0.00003, 81);
  for (let i = 0; i < hum.length; i++)
    hum[i] += 0.01 + 0.01 * Math.sin((2 * Math.PI * 50 * i) / SR);
  const voice = add(speech(12, 0.05, 82), room(12, 83));
  const out = run(await load(), [hum, voice]);
  assertIdentical(out, voice, "voice on input 2 beside a humming input 1", at(4.5));
});

test("input 2 is kept through long pauses, clicks on input 1 and the app's mute", async () => {
  // A quiet room: input 2's room noise is only 6 dB over input 1's preamp.
  const secs = 40;
  const voice = add(
    keep(speech(secs, 0.05, 91), [
      [0, 8],
      [20, secs],
    ]),
    noise(secs, 0.0001, 92)
  );
  const dead = noise(secs, 0.00005, 93);
  for (const t of [10, 10.5, 11, 11.5]) {
    for (let i = at(t); i < at(t + 0.06); i++) dead[i] += 0.02; // crackle on input 1
  }
  const ch0 = dead.slice();
  const ch1 = voice.slice();
  ch0.fill(0, at(14), at(17)); // muted: the track delivers zeros on both
  ch1.fill(0, at(14), at(17));
  const out = run(await load(), [ch0, ch1]);
  assertIdentical(out, ch1, "input 2", at(4.2));
});

test("channel 0 is taken back once the user talks into it", async () => {
  // Input 1 dead for 10 s (voice on input 2), then the mic is moved back to
  // input 1 and input 2 goes quiet.
  const secs = 24;
  const voice = add(speech(secs, 0.05, 101), room(secs, 102));
  const idle = noise(secs, 0.00003, 103);
  const move = at(10);
  const ch0 = voice.map((s, i) => (i < move ? idle[i] : s));
  const ch1 = voice.map((s, i) => (i < move ? s : idle[i]));
  const out = run(await load(), [ch0, ch1]);
  assertIdentical(out, ch1, "input 2 before the move", at(4.2), move);
  assertIdentical(out, ch0, "input 1 after the move", move + at(3));
});

test("once channel 0 has carried a voice, only a new device moves the output off it", async () => {
  // A mic moved from input 1 to input 2 of the same interface mid-call stays
  // unfollowed (no device change); mic recovery's reset() starts over.
  const secs = 60;
  const voice = add(speech(secs, 0.05, 111), room(secs, 112));
  const idle = noise(secs, 0.00003, 113);
  const move = at(15);
  const ch0 = voice.map((s, i) => (i < move ? s : idle[i]));
  const ch1 = voice.map((s, i) => (i < move ? idle[i] : s));
  const select = await load();
  const before = run(select, [ch0.subarray(0, samples(40)), ch1.subarray(0, samples(40))]);
  assertIdentical(before, ch0.subarray(0, samples(40)), "after the move, without a device change");
  select.reset();
  const after = run(select, [ch0.subarray(samples(40)), ch1.subarray(samples(40))]);
  assertIdentical(after, ch1.subarray(samples(40)), "after reset()", at(4.2));
});

test("more than two channels: the one carrying the voice is found", async () => {
  const voice = add(speech(12, 0.05, 121), room(12, 122));
  const dead = (seed) => noise(12, 0.00003, seed);
  const out = run(await load(), [dead(1), dead(2), voice, dead(3)]);
  assertIdentical(out, voice, "voice on channel 2", at(4.2));
});

test("more than two channels: a chosen channel that goes quiet hands over to one that speaks", async () => {
  // Channel 0 dead; a guest on channel 1 talks first, then goes quiet while the
  // user on channel 2 talks for a while (25 dB of crosstalk between them).
  const secs = 40;
  const guest = keep(speech(secs, 0.05, 125), [[0, 12]]);
  const user = keep(speech(secs, 0.05, 126), [[12, secs]]);
  const ch1 = add(guest, scale(user, dB(-25)), room(secs, 127));
  const ch2 = add(user, scale(guest, dB(-25)), room(secs, 128));
  const out = run(await load(), [noise(secs, 0.00003, 129), ch1, ch2]);
  assertIdentical(out, ch1, "the guest's channel while the guest talks", at(4.2), at(12));
  // Channel 1's last 10 s must fall quiet, plus the hold.
  assertIdentical(out, ch2, "the user's channel once the guest has been quiet", at(24));
});

test("a switch fades in: no step at the moment the choice changes", async () => {
  // A loud, syllabic 300 Hz tone on input 2 and input 1 silent: a hard switch
  // would jump straight from 0 to the tone's level.
  const tone = new Float32Array(samples(8));
  for (let i = 0; i < tone.length; i++) {
    const on = Math.floor(i / at(0.3)) % 2 === 0 ? 1 : 0.05;
    tone[i] = 0.5 * on * Math.sin((2 * Math.PI * 300 * i) / SR);
  }
  const out = run(await load(), [new Float32Array(tone.length), tone]);
  let maxStep = 0;
  for (let i = 1; i < out.length; i++) maxStep = Math.max(maxStep, Math.abs(out[i] - out[i - 1]));
  assert.ok(
    out.some((s) => s !== 0),
    "input 2 was picked up"
  );
  assert.ok(maxStep < 0.05, `largest sample-to-sample step ${maxStep.toFixed(3)}`);
});

test("timing holds at 48 kHz", async () => {
  const sr = 48000;
  const voice = add(speech(10, 0.05, 131, sr), noise(10, ROOM, 132, sr));
  const dead = noise(10, 0.00003, 133, sr);
  const out = run(await load(sr), [dead, voice]);
  assert.equal(firstDifference(out, voice, at(4.2, sr)), -1, "input 2 from 4.2 s at 48 kHz");
  assert.notEqual(firstDifference(out, voice, 0, at(3.9, sr)), -1, "not before 3 s plus the hold");
});

test("a channel-count change starts over from channel 0", async () => {
  const voice = add(speech(8, 0.05, 141), room(8, 142));
  const dead = noise(8, 0.00003, 143);
  const block = speech(BLOCK / SR, 0.05, 144);
  const select = await load();
  run(select, [dead, voice]);
  assert.equal(select([block]), block);
  const out = run(select, [voice, dead]);
  assertIdentical(out, voice, "after 2 -> 1 -> 2");
});

test("a mono stream passes through untouched", async () => {
  const select = await load();
  const block = speech(BLOCK / SR, 0.05, 151);
  assert.equal(select([block]), block);
  assert.equal(select([]), null);
});

test("non-finite and huge samples don't break the choice", async () => {
  for (const bad of [NaN, Infinity, -Infinity, 1e30]) {
    const voice = add(speech(10, 0.05, 161), room(10, 162));
    const dead = noise(10, 0.00003, 163);
    dead[at(5)] = bad;
    const out = run(await load(), [dead, voice]);
    assertIdentical(out, voice, `${bad} on the dead input`, at(4.2));
    const onVoice = voice.slice();
    onVoice[at(5)] = bad;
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
  const voice = add(speech(6, 0.05, 171), room(6, 172));
  feed(processor, [voice, scale(voice, -1)]);
  const out = flat(posted);
  assert.ok(posted.every((chunk) => chunk.length === 800));
  for (let i = 0; i < out.length; i++) assert.equal(out[i], toInt16(voice[i]), `sample ${i}`);
});

test("the worklet streams a voice on input 2 once input 1 shows it is dead", async () => {
  const { processor, posted } = await loadProcessor();
  const voice = add(speech(8, 0.05, 181), room(8, 182));
  feed(processor, [noise(8, 0.00003, 183), voice]);
  const out = flat(posted);
  for (let i = at(4.2); i < out.length; i++) assert.equal(out[i], toInt16(voice[i]), `sample ${i}`);
});

test('the worklet starts over on "reset", converts mono and flushes on stop', async () => {
  const { processor, posted } = await loadProcessor();
  const voice = add(speech(6, 0.05, 191), room(6, 192));
  const dead = noise(6, 0.00003, 193);
  feed(processor, [dead, voice]);
  const chunksBefore = posted.length;
  processor.port.onmessage({ data: "reset" });
  assert.equal(posted.length, chunksBefore, "a reset posts nothing");
  // The new device carries the voice on channel 0: from the reset on, it is
  // streamed exactly. Its samples follow the first feed's in the stream.
  feed(processor, [voice, dead]);
  const out = flat(posted);
  const offset = samples(6);
  for (let j = 0; offset + j < out.length; j++) {
    assert.equal(out[offset + j], toInt16(voice[j]), `sample ${j} after the reset`);
  }
  const mono = speech(BLOCK / SR, 0.5, 194);
  feed(processor, [mono]);
  const count = posted.length;
  processor.port.onmessage({ data: "stop" });
  assert.equal(posted.length, count + 1, "stop flushes the partial chunk");
  assert.equal(processor.process([[mono]]), false);
});

// Known costs of switching at all, accepted for the fix (#2893). Flip these
// deliberately if the policy changes.
test("characterization: a silent user loses their first words to speech on input 2", async () => {
  // Input 1 (the user's mic) doesn't hear the voice on input 2. The user stays
  // silent until 8 s: the stream follows input 2 from about 4 s and comes back
  // to channel 0 within 3 s of the user starting.
  const secs = 20;
  const user = add(keep(speech(secs, 0.05, 201), [[8, secs]]), room(secs, 202));
  const other = add(speech(secs, 0.05, 203), room(secs, 204));
  const out = run(await load(), [user, other]);
  assertIdentical(out, user, "channel 0 before the switch", 0, at(3.8));
  assert.notEqual(
    firstDifference(out, user, at(3.8), at(8)),
    -1,
    "input 2 while the user is silent"
  );
  assertIdentical(out, user, "channel 0 again", at(11));
});

test("characterization: about a second of sound on a dead input 1 takes the stream back for good", async () => {
  // Voice on input 2; at 10 s, a guitar left plugged into input 1 is strummed
  // for about a second. Input 1 turns live and keeps the stream.
  const secs = 24;
  const voice = add(speech(secs, 0.05, 211), room(secs, 212));
  const dead = noise(secs, 0.00003, 213);
  for (let i = at(10); i < at(11.2); i++) {
    const decay = Math.exp(-(i - at(10)) / at(0.5));
    dead[i] +=
      0.2 *
      decay *
      Math.sin((2 * Math.PI * 110 * i) / SR) *
      (1 + Math.sin((2 * Math.PI * 7 * i) / SR));
  }
  const out = run(await load(), [dead, voice]);
  assertIdentical(out, voice, "input 2 before the strum", at(4.2), at(10));
  assertIdentical(out, dead, "input 1 after it", at(13.5));
});
