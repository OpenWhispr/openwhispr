const test = require("node:test");
const assert = require("node:assert/strict");

const loadModule = () => import("../../src/utils/meetingWorkletSource.ts");

// Evaluates the same detector source text the worklet embeds.
const loadDetector = async (sampleRate = 24000) => {
  const { INPUT_2_DETECTOR_SOURCE } = await loadModule();
  const create = new Function(`${INPUT_2_DETECTOR_SOURCE}\nreturn createInput2Detector;`)();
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
const keep = (x, spans, sr = SR) => {
  const out = new Float32Array(x.length);
  for (const [from, to] of spans) {
    for (let i = at(from, sr); i < Math.min(out.length, at(to, sr)); i++) out[i] = x[i];
  }
  return out;
};
const buzz = (seconds, amp, hz = 60) => {
  const out = new Float32Array(samples(seconds));
  for (let i = 0; i < out.length; i++) out[i] = amp * ((((i * hz) / SR) % 1) * 2 - 1);
  return out;
};

const ROOM = 0.0003; // about -70 dBFS
const room = (secs, seed, sr = SR) => noise(secs, ROOM, seed, sr);

// Feeds whole channels to a detector in render quanta, like Web Audio, and
// returns the times (s) at which it reported: the end of the block that did.
const detect = (push, channels, sr = SR) => {
  const reports = [];
  for (let start = 0; start + BLOCK <= channels[0].length; start += BLOCK) {
    if (push(channels.map((c) => c.subarray(start, start + BLOCK))))
      reports.push((start + BLOCK) / sr);
  }
  return reports;
};

const suggestsAt = async (channels, sr = SR) => detect(await loadDetector(sr), channels, sr);

test("a voice on input 2 with input 1 dead is reported once, about 4 s in", async () => {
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
    const reports = await suggestsAt([ch0, voice]);
    assert.equal(reports.length, 1, `${label}: one report`);
    // 3 s before it is judged, then a second of hold.
    assert.ok(reports[0] >= 3.9 && reports[0] <= 4.6, `${label}: reported at ${reports[0]} s`);
  }
});

test("a user talking into input 1 is never reported, whatever input 2 carries", async () => {
  const secs = 30;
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
      assert.deepEqual(await suggestsAt([ch0, other]), [], `${ch0Label} on 1, ${label} on 2`);
    }
  }
});

test("before the user speaks, a burst, hiss or buzz on input 2 isn't reported", async () => {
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
    assert.deepEqual(await suggestsAt([voice, other]), [], label);
  }
});

test("a second voice on input 2 isn't reported once the user speaks within 3 s", async () => {
  const secs = 14;
  const userLate = add(keep(speech(secs, 0.05, 141), [[3.3, secs]]), room(secs, 142));
  const second = add(speech(secs, 0.05, 143), room(secs, 144));
  assert.deepEqual(await suggestsAt([userLate, second]), [], "the user from 3.3 s");
  // A quiet second voice, 15 dB over input 1's room: under the 20 dB margin.
  const userSilent = add(keep(speech(secs, 0.05, 145), [[8, secs]]), room(secs, 146));
  const quietSecond = add(scale(speech(secs, 0.05, 147), 0.09), noise(secs, 0.00005, 148));
  assert.deepEqual(await suggestsAt([userSilent, quietSecond]), [], "a quiet second voice");
});

test("two people on two mics 25 dB apart: nothing is reported whoever talks first", async () => {
  const secs = 60;
  for (const [label, userSpans, guestSpans] of [
    [
      "user first",
      [
        [0, 20],
        [40, 60],
      ],
      [[20, 40]],
    ],
    [
      "guest first",
      [[30, 45]],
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
    assert.deepEqual(await suggestsAt([ch0, ch1]), [], label);
  }
});

test("a pop, a DC step or hum on a dead input 1 doesn't hold back the report", async () => {
  const pop = noise(12, 0.00003, 85);
  for (const t of [0.05, 6]) for (let i = at(t); i < at(t + 0.02); i++) pop[i] = 0.99;
  const hum = noise(12, 0.00003, 81);
  for (let i = 0; i < hum.length; i++)
    hum[i] += 0.01 + 0.01 * Math.sin((2 * Math.PI * 50 * i) / SR);
  for (const [label, dead] of [
    ["a pop at 0.05 s and 6 s", pop],
    ["a DC offset from the first sample", noise(12, 0.00003, 86).map((s) => s + 0.03)],
    ["mains hum and DC", hum],
  ]) {
    const voice = add(speech(12, 0.05, 87), room(12, 88));
    const reports = await suggestsAt([dead, voice]);
    assert.equal(reports.length, 1, label);
    assert.ok(reports[0] <= 4.6, `${label}: reported at ${reports[0]} s`);
  }
});

test("the second of hold starts over when the condition lapses", async () => {
  // A voice on input 2 from the start; at 3.5 s, a 0.5 s burst on the dead
  // input 1 (too short to make it live) lifts its loudest tenth until 5.1 s.
  // The hold that began at 3 s starts over then, so the report waits until 6 s.
  const secs = 10;
  const voice = add(speech(secs, 0.05, 94), room(secs, 95));
  const dead = noise(secs, 0.00003, 96);
  const burst = noise(secs, 0.3, 97);
  for (let i = at(3.5); i < at(4); i++) dead[i] = burst[i];
  const reports = await suggestsAt([dead, voice]);
  assert.equal(reports.length, 1);
  assert.ok(reports[0] >= 5.85 && reports[0] <= 6.5, `reported at ${reports[0]} s`);
});

test("the app's mute doesn't count toward the 3 s", async () => {
  // Both channels exactly zero for the first 5 s (muted), then a voice on
  // input 2 with input 1 dead: judged from 3 s after the mute, not before.
  const secs = 14;
  const voice = add(keep(speech(secs, 0.05, 91), [[5, secs]]), keep(room(secs, 92), [[5, secs]]));
  const dead = keep(noise(secs, 0.00003, 93), [[5, secs]]);
  const reports = await suggestsAt([dead, voice]);
  assert.equal(reports.length, 1);
  assert.ok(reports[0] >= 8.9 && reports[0] <= 9.6, `reported at ${reports[0]} s`);
});

test("reset starts the detection over, and so does a channel-count change", async () => {
  const push = await loadDetector();
  const voice = add(speech(8, 0.05, 101), room(8, 102));
  const dead = noise(8, 0.00003, 103);
  // A user on input 1 makes it live: no report, even once input 1 goes dead.
  assert.deepEqual(detect(push, [voice, dead]), []);
  assert.deepEqual(detect(push, [dead, voice]), [], "input 1 stays live until a reset");
  push.reset();
  assert.equal(detect(push, [dead, voice]).length, 1, "a new device is judged afresh");
  assert.deepEqual(detect(push, [dead, voice]), [], "reported once");
  detect(push, [voice]);
  assert.equal(detect(push, [dead, voice]).length, 1, "a mono stretch starts it over");
});

test("timing holds at 48 kHz", async () => {
  const sr = 48000;
  const voice = add(speech(10, 0.05, 111, sr), room(10, 112, sr));
  const reports = await suggestsAt([noise(10, 0.00003, 113, sr), voice], sr);
  assert.equal(reports.length, 1);
  assert.ok(reports[0] >= 3.9 && reports[0] <= 4.6, `reported at ${reports[0]} s`);
});

test("a mono stream is never reported", async () => {
  assert.deepEqual(await suggestsAt([add(speech(10, 0.05, 121), room(10, 122))]), []);
});

test("non-finite and huge samples don't break the detection", async () => {
  for (const bad of [NaN, Infinity, -Infinity, 1e30]) {
    const voice = add(speech(10, 0.05, 161), room(10, 162));
    const dead = noise(10, 0.00003, 163);
    dead[at(2)] = bad;
    assert.equal((await suggestsAt([dead, voice])).length, 1, `${bad} on the dead input`);
    const onVoice = voice.slice();
    onVoice[at(2)] = bad;
    assert.deepEqual(await suggestsAt([onVoice, dead]), [], `${bad} on a live input 1`);
  }
});

// The real worklet source, run against a minimal AudioWorkletGlobalScope.
const loadProcessor = async (processorOptions) => {
  const { buildMeetingWorkletSource, MEETING_INPUT_2_SUGGESTION } = await loadModule();
  const posted = [];
  const messages = [];
  let Processor = null;
  class AudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: (data) => {
          if (data instanceof ArrayBuffer) posted.push(new Int16Array(data));
          else messages.push(data);
        },
      };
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
  const processor = new Processor(
    processorOptions === undefined ? undefined : { processorOptions }
  );
  return { processor, posted, messages, suggestion: MEETING_INPUT_2_SUGGESTION };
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
const assertStreams = (posted, expected, label, from = 0) => {
  const out = flat(posted);
  // Only whole 800-sample chunks leave the worklet until a stop.
  assert.equal(out.length, Math.floor(expected.length / 800) * 800, `${label}: length`);
  for (let i = from; i < out.length; i++) {
    if (out[i] !== toInt16(expected[i])) assert.fail(`${label}: differs at sample ${i}`);
  }
};

test("the worklet streams input 1 exactly as before by default, and reports nothing", async () => {
  const voice = add(speech(6, 0.05, 171), room(6, 172));
  for (const options of [undefined, {}, { channel: 0 }, { channel: 7 }]) {
    const { processor, posted, messages } = await loadProcessor(options);
    feed(processor, [voice, scale(voice, -1)]);
    assert.ok(posted.every((chunk) => chunk.length === 800));
    assertStreams(posted, voice, `options ${JSON.stringify(options)}`);
    assert.deepEqual(messages, []);
  }
});

test("the worklet suggests input 2 once and keeps streaming input 1", async () => {
  const { processor, posted, messages, suggestion } = await loadProcessor({
    channel: 0,
    suggestInput2: true,
  });
  const voice = add(speech(12, 0.05, 181), room(12, 182));
  const dead = noise(12, 0.00003, 183);
  feed(processor, [dead, voice]);
  assert.deepEqual(messages, [suggestion]);
  assertStreams(posted, dead, "input 1 throughout: the worklet never switches by itself");
  feed(processor, [dead, voice]);
  processor.port.onmessage({ data: "reset" });
  feed(processor, [dead, voice]);
  assert.deepEqual(messages, [suggestion], "never again in this recording");
});

test("the worklet streams input 2 when chosen, without detecting", async () => {
  const voice = add(speech(6, 0.05, 191), room(6, 192));
  const dead = noise(6, 0.00003, 193);
  const { processor, posted, messages } = await loadProcessor({ channel: 1, suggestInput2: true });
  feed(processor, [dead, voice]);
  assertStreams(posted, voice, "input 2");
  assert.deepEqual(messages, []);
});

test("a device without the chosen input streams its first channel", async () => {
  const mono = add(speech(3, 0.05, 195), room(3, 196));
  const { processor, posted } = await loadProcessor({ channel: 1 });
  feed(processor, [mono]);
  assertStreams(posted, mono, "mono with Input 2 chosen");
});

test("a channel message switches from the next block and ends the detection", async () => {
  const { processor, posted, messages } = await loadProcessor({ channel: 0, suggestInput2: true });
  const voice = add(speech(12, 0.05, 201), room(12, 202));
  const dead = noise(12, 0.00003, 203);
  const half = samples(3);
  feed(processor, [dead.subarray(0, half), voice.subarray(0, half)]);
  processor.port.onmessage({ data: { channel: 1 } });
  feed(processor, [dead.subarray(half), voice.subarray(half)]);
  const expected = new Float32Array(dead.length);
  expected.set(dead.subarray(0, half));
  expected.set(voice.subarray(half), half);
  assertStreams(posted, expected, "input 1, then input 2");
  assert.deepEqual(messages, [], "the user has chosen: nothing to suggest");
  processor.port.onmessage({ data: { channel: 0 } });
  processor.port.onmessage({ data: { channel: 2 } });
  processor.port.onmessage({ data: "unknown" });
  const before = flat(posted).length;
  feed(processor, [voice, dead]);
  const out = flat(posted);
  for (let j = 0; before + j < out.length; j++) {
    if (out[before + j] !== toInt16(voice[j])) assert.fail(`back on input 1: sample ${j}`);
  }
});

test('"reset" lets the worklet judge a new device afresh', async () => {
  const { processor, messages, suggestion } = await loadProcessor({ suggestInput2: true });
  const voice = add(speech(8, 0.05, 205), room(8, 206));
  const dead = noise(8, 0.00003, 207);
  feed(processor, [voice, dead]);
  feed(processor, [dead, voice]);
  assert.deepEqual(messages, [], "input 1 carried a voice: nothing to suggest");
  processor.port.onmessage({ data: "reset" });
  feed(processor, [dead, voice]);
  assert.deepEqual(messages, [suggestion], "the new device is judged from scratch");
});

test('the worklet flushes on stop, and "reset" posts nothing', async () => {
  const { processor, posted, messages } = await loadProcessor({ suggestInput2: true });
  const mono = speech(BLOCK / SR, 0.5, 211);
  feed(processor, [mono]);
  processor.port.onmessage({ data: "reset" });
  assert.equal(posted.length, 0);
  assert.deepEqual(messages, []);
  processor.port.onmessage({ data: "stop" });
  assert.equal(posted.length, 1, "stop flushes the partial chunk");
  assert.equal(posted[0].length, BLOCK);
  assert.equal(processor.process([[mono]]), false);
});

test("an input with no channels is skipped", async () => {
  const { processor, posted } = await loadProcessor({ suggestInput2: true });
  assert.equal(processor.process([[]]), true);
  assert.equal(processor.process([]), true);
  assert.equal(posted.length, 0);
});

// A known cost of detecting at all, accepted because it is only a suggestion:
// flip this deliberately if the policy changes.
test("characterization: a silent user beside a guest on input 2 is offered the switch", async () => {
  // Input 1 (the user's mic) doesn't hear the guest on input 2, and the user
  // stays silent until 8 s. The user can decline, and the stream never moved.
  const secs = 12;
  const user = add(keep(speech(secs, 0.05, 221), [[8, secs]]), room(secs, 222));
  const guest = add(speech(secs, 0.05, 223), room(secs, 224));
  assert.equal((await suggestsAt([user, guest])).length, 1);
});

test("dead-channel warmup or sub-gate ripple on input 1 does not suppress input 2 detection", async () => {
  const secs = 15;
  const voice = add(keep(speech(secs, 0.05, 231), [[3, secs]]), room(secs, 232));
  // 0.5 s digital silence (ADC warmup) then steady -86 dBFS preamp hiss on input 1.
  const warmup = noise(secs, 0.00005, 233);
  warmup.fill(0, 0, at(0.5));
  assert.equal((await suggestsAt([warmup, voice])).length, 1, "warmup + hiss on dead input 1");
  // A 1.2 s -86 dBFS ripple on a -100 dBFS dead input 1 before the user speaks.
  const ripple = noise(secs, 0.00001, 234);
  const bump = noise(secs, 0.00005, 235);
  for (let i = at(0.5); i < at(1.7); i++) ripple[i] = bump[i];
  assert.equal((await suggestsAt([ripple, voice])).length, 1, "sub-1-LSB ripple on dead input 1");
});

test("inaudible sub-gate noise on input 2 is not suggested", async () => {
  const secs = 12;
  const silence = new Float32Array(samples(secs));
  // Speech-shaped noise around -77 dBFS (~10x below MEETING_MIC_SILENCE_RMS).
  const inaudible = speech(secs, 0.0004, 241);
  assert.deepEqual(await suggestsAt([silence, inaudible]), []);
});

test("4-channel interfaces and non-128 block sizes detect and stream correctly", async () => {
  const secs = 10;
  const voice = add(speech(secs, 0.05, 251), room(secs, 252));
  const dead = noise(secs, 0.00003, 253);
  const reports4ch = await suggestsAt([dead, voice, noise(secs, 0.00003, 254), dead]);
  assert.equal(reports4ch.length, 1, "4-channel interface detects voice on input 2");
  for (const blockSize of [64, 256]) {
    const push = await loadDetector();
    const reports = [];
    for (let start = 0; start + blockSize <= voice.length; start += blockSize) {
      if (push([dead.subarray(start, start + blockSize), voice.subarray(start, start + blockSize)]))
        reports.push((start + blockSize) / SR);
    }
    assert.equal(reports.length, 1, `block size ${blockSize}: one report`);
    assert.ok(
      reports[0] >= 3.9 && reports[0] <= 4.6,
      `block size ${blockSize}: at ${reports[0]} s`
    );
  }
});

test("the worklet mirrors the selected channel to its mono output for live metering", async () => {
  const { processor } = await loadProcessor({ channel: 0 });
  const ch0 = noise(BLOCK / SR, 0.01, 261);
  const ch1 = speech(BLOCK / SR, 0.4, 262);
  const ch2 = noise(BLOCK / SR, 0.02, 263);
  const ch3 = noise(BLOCK / SR, 0.03, 264);
  const out = new Float32Array(BLOCK);

  processor.process([[ch0, ch1, ch2, ch3]], [[out]]);
  assert.deepEqual(out, ch0, "output mirrors input 1 by default");

  processor.port.onmessage({ data: { channel: 1 } });
  processor.process([[ch0, ch1, ch2, ch3]], [[out]]);
  assert.deepEqual(out, ch1, "output mirrors input 2 on a 4-channel interface after switch");

  processor.process([[ch0]], [[out]]);
  assert.deepEqual(out, ch0, "output falls back to channel 0 on a mono device");
});
