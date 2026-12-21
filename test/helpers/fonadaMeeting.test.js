const test = require("node:test");
const assert = require("node:assert/strict");
const FonadaMeeting = require("../../src/helpers/fonadaMeeting");

const voice = Buffer.alloc(4800, 12);
const quiet = Buffer.alloc(4800);
test("Fonada sends ordered WAV utterances and drains the final phrase", async () => {
  const segments = [];
  let calls = 0;
  const client = new FonadaMeeting(async (url, { body, headers }) => {
    assert.equal(url, "https://api.fonada.ai/v3/asr/transcribe");
    assert.equal(headers.Authorization, "Bearer test");
    assert.equal(body.get("language_id"), "hi");
    const wav = Buffer.from(await body.get("file").arrayBuffer());
    assert.equal(wav.readUInt32LE(24), 16000);
    assert.equal(wav.readUInt16LE(22), 1);
    return Response.json({ text: String(++calls) });
  });
  client.onFinalTranscript = (text, start) => segments.push([text, start]);
  await client.connect({ apiKey: "test", language: "hi" });
  client.sendAudio(voice, 1000);
  for (let i = 0; i < 8; i++) client.sendAudio(quiet, 1100 + i * 100);
  await client.queue;
  assert.deepEqual(segments, [["1", 1000]]);
  client.sendAudio(voice, 1900);
  assert.deepEqual(await client.disconnect(), { text: "1 2", partialTranscript: false });
  assert.deepEqual(segments, [
    ["1", 1000],
    ["2", 1900],
  ]);
});

test("silence and cancelled recordings are never uploaded", async () => {
  let calls = 0;
  for (const commit of [true, false]) {
    const client = new FonadaMeeting(async () => {
      calls++;
    });
    await client.connect({ apiKey: "test" });
    for (let i = 0; i < 20; i++) client.sendAudio(quiet);
    if (!commit) client.sendAudio(voice);
    await client.disconnect({ commit });
  }
  assert.equal(calls, 0);
});

test("quiet audible meeting speech is uploaded when recording stops", async () => {
  let uploads = 0;
  const client = new FonadaMeeting(async () => {
    uploads++;
    return Response.json({ text: "Quiet speech" });
  });
  await client.connect({ apiKey: "test", meetingMode: true, streamLabel: "mic" });
  const quietSpeech = Buffer.alloc(4800);
  for (let i = 0; i < quietSpeech.length; i += 2) quietSpeech.writeInt16LE(100, i);
  for (let i = 0; i < 10; i++) client.sendAudio(quietSpeech);
  assert.deepEqual(await client.disconnect(), {
    text: "Quiet speech",
    partialTranscript: false,
  });
  assert.equal(uploads, 1);
});

test("a silent microphone reports why no transcript was produced", async () => {
  const errors = [];
  const client = new FonadaMeeting(async () => {
    throw new Error("Silent audio should not be uploaded");
  });
  client.onError = (error) => errors.push(error.message);
  await client.connect({ apiKey: "test", meetingMode: true, streamLabel: "mic" });
  client.sendAudio(quiet);
  assert.equal((await client.disconnect()).partialTranscript, true);
  assert.match(errors[0], /No audible microphone audio/);
});

test("an empty provider transcript is reported instead of silently disappearing", async () => {
  const errors = [];
  const stages = [];
  const client = new FonadaMeeting(async () => Response.json({ text: "" }));
  client.onError = (error) => errors.push(error.message);
  client.onDiagnostics = ({ stage }) => stages.push(stage);
  await client.connect({ apiKey: "test", meetingMode: true, streamLabel: "mic" });
  client.sendAudio(voice);
  assert.equal((await client.disconnect()).partialTranscript, true);
  assert.match(errors[0], /returned no transcript/);
  assert.deepEqual(stages, ["audible_audio", "upload_start", "upload_response", "upload_failed"]);
});

test("failed utterances mark the transcript incomplete", async () => {
  const client = new FonadaMeeting(async () => new Response("", { status: 401 }));
  await client.connect({ apiKey: "test" });
  client.sendAudio(voice);
  assert.equal((await client.disconnect()).partialTranscript, true);
});
