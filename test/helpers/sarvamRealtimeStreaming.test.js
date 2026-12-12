const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { Readable } = require("node:stream");
const {
  SarvamRealtimeStreaming,
  SarvamMeetingStreaming,
} = require("../../src/helpers/sarvamRealtimeStreaming");

class Socket extends EventEmitter {
  constructor(url, options) {
    super();
    this.url = url;
    this.headers = options.headers;
    this.sent = [];
    this.readyState = 1;
  }
  receive(event) {
    this.emit("message", Buffer.from(JSON.stringify(event)));
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
}

for (const model of ["saaras:v4", "saaras:v3"]) {
  test(`${model} streams partials and waits for the last utterance before pasting`, async () => {
    const stream = new SarvamRealtimeStreaming(Socket);
    const partials = [];
    stream.onPartialTranscript = (text) => partials.push(text);
    const ready = stream.connect({
      apiKey: "saved",
      model,
      language: "or",
      sarvamMode: model === "saaras:v3" ? "translate" : undefined,
      keyterms: ["OpenWhispr"],
    });
    const socket = stream.ws;
    assert.equal(socket.url.origin, "wss://api.sarvam.ai");
    assert.equal(socket.url.pathname, "/speech-to-text-realtime/ws");
    assert.equal(
      socket.url.searchParams.get("model"),
      model === "saaras:v3" ? "saaras:v3-realtime" : model
    );
    assert.equal(socket.url.searchParams.get("language_code"), "or-IN");
    assert.equal(
      socket.url.searchParams.get("mode"),
      model === "saaras:v3" ? "translate" : "codemix"
    );
    assert.equal(
      socket.url.searchParams.get("keyterms"),
      model === "saaras:v4" ? '["OpenWhispr"]' : null
    );
    assert.equal(socket.headers["Api-Subscription-Key"], "saved");
    socket.receive({ event: "session.begin" });
    await ready;
    stream.sendAudio(Buffer.from([1, 2]));
    socket.receive({ event: "transcript.partial", utterance_idx: 0, text: "नम" });
    socket.receive({ event: "transcript.final", utterance_idx: 0, text: "नमस्ते" });
    socket.receive({ event: "transcript.partial", utterance_idx: 1, text: "भा" });
    const final = stream.finalize();
    assert.deepEqual(socket.sent, [{ event: "audio_input", audio: "AQI=" }, { event: "end" }]);
    socket.receive({ event: "transcript.final", utterance_idx: 1, text: "भारत" });
    socket.receive({ event: "session.end" });
    assert.deepEqual(partials, ["नम", "भा"]);
    assert.deepEqual(await final, { text: "नमस्ते भारत", model, audioBytesSent: 2 });
    assert.equal((await stream.disconnect()).text, "नमस्ते भारत");
  });
}

test("an interrupted Sarvam stream cannot deliver an earlier utterance as the completed recording", async () => {
  const stream = new SarvamRealtimeStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.receive({ event: "session.begin" });
  await ready;
  stream.ws.receive({ event: "transcript.final", utterance_idx: 0, text: "first phrase" });
  const final = stream.finalize();
  stream.ws.emit("close", 1006);
  await assert.rejects(final, /closed before completion/);
  assert.equal((await stream.disconnect()).text, "");
});

test("cancelling during a Sarvam handshake rejects the start without finalizing audio", async () => {
  const stream = new SarvamRealtimeStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v3" });
  await stream.disconnect();
  await assert.rejects(ready, /cancelled/);
  assert.deepEqual(stream.ws.sent, []);
});

for (const model of ["saaras:v4", "saaras:v3"]) {
  test(`${model} note recording converts split PCM and drains each timestamped final once`, async () => {
    const stream = new SarvamMeetingStreaming(Socket);
    const ready = stream.connect({ apiKey: "saved", model });
    const socket = stream.ws;
    assert.equal(socket.url.searchParams.get("return_timestamps"), "true");
    socket.receive({ event: "session.begin" });
    await ready;
    // Six samples across uneven frames should produce exactly four samples at 16 kHz.
    const pcm = Buffer.from(Int16Array.from([0, 2, 4, 6, 8, 10]).buffer);
    assert.equal(stream.sendAudio(pcm.subarray(0, 4)), true);
    assert.equal(stream.sendAudio(pcm.subarray(4, 8)), true);
    assert.equal(stream.sendAudio(pcm.subarray(8)), true);
    const outbound = Buffer.concat(socket.sent.map(({ audio }) => Buffer.from(audio, "base64")));
    const { downsample24kTo16k } = require("../../src/utils/audioUtils");
    assert.equal(outbound.length, 8);
    assert.deepEqual(outbound, downsample24kTo16k(pcm));
    stream.sessionStartedAt = 10000;
    const finals = [];
    stream.onFinalTranscript = (text, timestamp) => finals.push([text, timestamp]);
    const first = { event: "transcript.final", utterance_idx: 0, text: "पहला", start_s: 0 };
    socket.receive(first);
    socket.receive(first);
    const stop = stream.disconnect();
    assert.equal(socket.sent.at(-1).event, "end");
    socket.receive({ event: "transcript.final", utterance_idx: 1, text: "दूसरा", start_s: 1.5 });
    socket.receive({ event: "session.end" });
    assert.deepEqual(finals, [
      ["पहला", 10000],
      ["दूसरा", 11500],
    ]);
    assert.deepEqual(stream.completedSegments, ["पहला", "दूसरा"]);
    assert.equal((await stop).text, "पहला दूसरा");
  });
}

test("a coalesced read is split under Sarvam's frame cap and a rejected frame keeps the stream", async () => {
  const stream = new SarvamMeetingStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.receive({ event: "session.begin" });
  await ready;
  // 1.5 s of 24 kHz audio in one read becomes 48,000 bytes at 16 kHz.
  const pcm = Buffer.alloc(72000, 1);
  assert.equal(stream.sendAudio(pcm), true);
  const frames = stream.ws.sent.map(({ audio }) => Buffer.from(audio, "base64").length);
  assert.deepEqual(frames, [8000, 8000, 8000, 8000, 8000, 8000]);
  assert.equal(stream.audioBytesSent, 48000);
  stream.ws.receive({ event: "error", code: "chunk_too_large", is_fatal: false });
  assert.equal(stream.isConnected, true);
  await stream.disconnect({ commit: false });
});

test("a socket with no audio is kept alive until it closes", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const stream = new SarvamMeetingStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.receive({ event: "session.begin" });
  await ready;
  t.mock.timers.tick(40000);
  assert.deepEqual(stream.ws.sent, [{ event: "ping" }, { event: "ping" }]);
  stream.ws.receive({ event: "pong" });
  await stream.disconnect({ commit: false });
  t.mock.timers.tick(40000);
  assert.equal(stream.ws.sent.length, 2);
});

test("meeting loss triggers recovery only for an active socket, and policy cancellation does not flush", async () => {
  for (const cancel of [false, true]) {
    const stream = new SarvamMeetingStreaming(Socket);
    const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
    stream.ws.receive({ event: "session.begin" });
    await ready;
    stream.sendAudio(Buffer.alloc(960));
    const recovered = [];
    stream.onConnectionLost = () => recovered.push(stream.isConnected);
    if (cancel) await stream.disconnect({ commit: false });
    stream.ws.emit("close", 1006);
    assert.deepEqual(recovered, cancel ? [] : [false]);
    assert.equal(stream.sendAudio(Buffer.alloc(960)), false);
    assert.equal(
      stream.ws.sent.some(({ event }) => event === "end"),
      false
    );
  }
});

test("a refused key or spent budget fails the start with the provider's account error", async () => {
  for (const [event, code] of [
    [{ code: "invalid_subscription_key", status_code: 401 }, "PROVIDER_AUTH_FAILED"],
    [{ code: "seat_budget_exhausted_error", status_code: 429 }, "PROVIDER_QUOTA_EXHAUSTED"],
  ]) {
    const stream = new SarvamRealtimeStreaming(Socket);
    const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
    stream.ws.receive({ event: "error", is_fatal: true, message: "refused", ...event });
    // A meeting must not reconnect into the same refusal.
    await assert.rejects(ready, { code, fatal: true });
  }
  const stream = new SarvamRealtimeStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.receive({ event: "error", is_fatal: true, code: "invalid_request", message: "bad" });
  await assert.rejects(ready, (error) => error.message === "bad" && !error.fatal);
});

test("HTTP upgrade refusals carry the same account errors as a refused Sarvam session", async () => {
  for (const [status, body, code, fatal] of [
    [401, "", "PROVIDER_AUTH_FAILED", true],
    [402, "", "PROVIDER_QUOTA_EXHAUSTED", true],
    [403, "", "PROVIDER_ACCESS_DENIED", true],
    [429, '{"error":"seat_budget_exhausted_error"}', "PROVIDER_QUOTA_EXHAUSTED", true],
    [429, '{"error":"try again later"}', "PROVIDER_RATE_LIMITED", false],
    [400, '{"error":"Invalid keyterms"}', "PROVIDER_BAD_REQUEST", false],
    [503, "", "PROVIDER_UNAVAILABLE", false],
  ]) {
    const stream = new SarvamRealtimeStreaming(Socket);
    const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
    // A definite refusal must be actionable even if its body never finishes.
    const readsBody = status === 400 || status === 429;
    const response = readsBody ? Readable.from([body]) : new Readable({ read() {} });
    response.statusCode = status;
    stream.ws.emit("unexpected-response", {}, response);
    if (!readsBody) assert.equal(stream.closed, true);
    await assert.rejects(ready, (error) => {
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(Boolean(error.fatal), fatal);
      if (status === 400) assert.match(error.technicalDetails.underlyingError, /Invalid keyterms/);
      return true;
    });
  }
});

test("Sarvam's connection rate limit close reads as a rate limit", async () => {
  const stream = new SarvamRealtimeStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.emit("close", 1003, Buffer.from("Rate limit exceeded. Please retry later."));
  await assert.rejects(ready, (error) => error.code === "PROVIDER_RATE_LIMITED");
});

test("realtime keyterms stay within the URL size Sarvam's gateway accepts", () => {
  const stream = new SarvamRealtimeStreaming(Socket);
  // 50 Devanagari terms of 24 characters would make a URL of about 11 KB.
  const terms = Array.from({ length: 50 }, (_, index) => `ओपनव्हिस्पर कंपनी शब्दकोश ${index}`);
  stream.connect({ apiKey: "saved", model: "saaras:v4", keyterms: terms }).catch(() => {});
  const sent = JSON.parse(stream.ws.url.searchParams.get("keyterms"));
  assert.ok(stream.ws.url.toString().length < 7000);
  assert.ok(sent.length > 0 && sent.length < terms.length);
  assert.deepEqual(sent, terms.slice(0, sent.length));
  stream.disconnect();
});

test("a close before completion names the reason Sarvam gave", async () => {
  const stream = new SarvamRealtimeStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.emit("close", 1008, Buffer.from("inactivity_timeout"));
  await assert.rejects(ready, /\(1008: inactivity_timeout\)/);
});

test("meeting finals with string offsets keep their audio time", async () => {
  const stream = new SarvamMeetingStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.receive({ event: "session.begin" });
  await ready;
  stream.sessionStartedAt = 10000;
  const finals = [];
  stream.onFinalTranscript = (text, timestamp) => finals.push([text, timestamp]);
  stream.ws.receive({ event: "transcript.final", utterance_idx: 0, text: "एक", start_s: "2.25" });
  assert.deepEqual(finals, [["एक", 12250]]);
  await stream.disconnect({ commit: false });
});

test("meeting finals keep their capture time on both sides of an idle device", async (t) => {
  const start = 1760000000000;
  t.mock.timers.enable({ apis: ["Date"], now: start });
  for (const replay of [false, true]) {
    const stream = new SarvamMeetingStreaming(Socket);
    const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
    stream.ws.receive({ event: "session.begin" });
    await ready;
    const pcm = Buffer.alloc(4800); // 100 ms of 24 kHz capture
    const capture = (offset) => {
      t.mock.timers.setTime(start + (replay ? 120000 : offset + 100));
      stream.sendAudio(pcm, replay ? start + offset : null);
    };
    capture(0);
    capture(115); // Normal delivery jitter does not move the sample clock.
    capture(60000);
    const finals = [];
    stream.onFinalTranscript = (_, timestamp) => finals.push(timestamp - start);
    for (const [index, startSeconds] of [0.15, 0.2, 0.25].entries()) {
      stream.ws.receive({
        event: "transcript.final",
        utterance_idx: index,
        text: "speech",
        start_s: String(startSeconds),
      });
    }
    assert.deepEqual(finals, [150, 60000, 60050]);
    await stream.disconnect({ commit: false });
  }
});

test("the mic and system clients can recover the origin of an initial capture backlog", async () => {
  const stream = new SarvamMeetingStreaming(Socket);
  const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
  stream.ws.receive({ event: "session.begin" });
  await ready;
  const pcm = Buffer.alloc(4800);
  // All five 100 ms blocks arrive together. Their delivery estimate initially
  // places the first block 400 ms late.
  for (let block = 0; block < 5; block++) stream.sendAudio(pcm, 1400);
  let timestamp;
  stream.onFinalTranscript = (_text, at) => {
    timestamp = at;
  };
  stream.ws.receive({ event: "transcript.final", utterance_idx: 0, text: "hello", start_s: "0.2" });
  assert.equal(timestamp, 1200);
  await stream.disconnect({ commit: false });
});

test("a socket lost before the meeting drains reports the audio already sent", async () => {
  for (const audioSent of [false, true]) {
    const stream = new SarvamMeetingStreaming(Socket);
    const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
    stream.ws.receive({ event: "session.begin" });
    await ready;
    if (audioSent) stream.sendAudio(Buffer.alloc(4800, 1));
    stream.ws.emit("close", 1006);
    assert.equal(Boolean((await stream.disconnect()).partialTranscript), audioSent);
  }
});

for (const [tail, events, incomplete, finalWords] of [
  ["silence", [], false, []],
  ["pending partial", ["transcript.partial"], true, ["Opening."]],
  [
    "matching final",
    ["transcript.partial", "transcript.final"],
    false,
    ["Opening.", "Last words."],
  ],
  ["speech start before partial", ["vad.speech_start"], true, ["Opening."]],
  ["speech end before final", ["vad.speech_end"], true, ["Opening."]],
  [
    "final after VAD",
    ["vad.speech_start", "vad.speech_end", "transcript.final"],
    false,
    ["Opening.", "Last words."],
  ],
]) {
  test(`a meeting stop reports only unfinished speech after a 5 s timeout: ${tail}`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const stream = new SarvamMeetingStreaming(Socket);
    const ready = stream.connect({ apiKey: "saved", model: "saaras:v4" });
    stream.ws.receive({ event: "session.begin" });
    await ready;
    stream.sendAudio(Buffer.alloc(960));
    for (const [index, event] of events.entries()) {
      stream.ws.receive({
        event,
        utterance_idx: 1,
        ...(event.startsWith("transcript.") && { text: "Last words." }),
      });
      if (index === 0) {
        // A final for another utterance cannot clear this one.
        stream.ws.receive({ event: "transcript.final", utterance_idx: 0, text: "Opening." });
      }
    }
    const errors = [];
    stream.onError = (error) => errors.push(error);
    let stopped = false;
    const stop = stream.disconnect().then((result) => {
      stopped = true;
      return result;
    });
    t.mock.timers.tick(4999);
    await Promise.resolve();
    assert.equal(stopped, false);
    t.mock.timers.tick(1);
    const result = await stop;
    assert.equal(Boolean(result.partialTranscript), incomplete);
    assert.deepEqual(stream.completedSegments, finalWords);
    assert.equal(stream.ws.readyState, 3);
    assert.deepEqual(errors, []);
  });
}
