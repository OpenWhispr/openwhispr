const test = require("node:test");
const assert = require("node:assert/strict");

test("fails open when no windows were recorded", async () => {
  const { createLocalSpeechGateState, getLocalSpeechGateDecision } =
    await import("../../src/helpers/localSpeechGate.js");

  assert.deepEqual(getLocalSpeechGateDecision(createLocalSpeechGateState()), {
    skip: false,
    reason: "unavailable",
  });
  assert.deepEqual(getLocalSpeechGateDecision(null), { skip: false, reason: "unavailable" });
});

test("treats near silence as skippable", async () => {
  const { createLocalSpeechGateState, recordLocalSpeechWindow, getLocalSpeechGateDecision } =
    await import("../../src/helpers/localSpeechGate.js");

  const state = createLocalSpeechGateState();
  recordLocalSpeechWindow(state, 0.0012, 0.01);
  recordLocalSpeechWindow(state, 0.0016, 0.015);
  recordLocalSpeechWindow(state, 0.0014, 0.012);

  assert.deepEqual(getLocalSpeechGateDecision(state), {
    skip: true,
    reason: "silence",
    peakRms: 0.0016,
    peakAmplitude: 0.015,
    windowCount: 3,
    speechWindowCount: 0,
    maxConsecutiveSpeechWindows: 0,
  });
});

test("rejects isolated noise bursts without sustained speech", async () => {
  const { createLocalSpeechGateState, recordLocalSpeechWindow, getLocalSpeechGateDecision } =
    await import("../../src/helpers/localSpeechGate.js");

  const state = createLocalSpeechGateState();
  // All windows have energy above silence but below speech thresholds
  recordLocalSpeechWindow(state, 0.0025, 0.015);
  recordLocalSpeechWindow(state, 0.0028, 0.018);
  recordLocalSpeechWindow(state, 0.0022, 0.014);

  const decision = getLocalSpeechGateDecision(state);

  assert.equal(decision.skip, true);
  assert.equal(decision.reason, "insufficient_speech");
  assert.equal(decision.peakRms, 0.0028);
  assert.equal(decision.peakAmplitude, 0.018);
  assert.equal(decision.windowCount, 3);
  assert.equal(decision.speechWindowCount, 0);
  assert.equal(decision.maxConsecutiveSpeechWindows, 0);
});

test("allows sustained speech-like energy through", async () => {
  const { createLocalSpeechGateState, recordLocalSpeechWindow, getLocalSpeechGateDecision } =
    await import("../../src/helpers/localSpeechGate.js");

  const state = createLocalSpeechGateState();
  recordLocalSpeechWindow(state, 0.003, 0.025);
  recordLocalSpeechWindow(state, 0.0056, 0.06);
  recordLocalSpeechWindow(state, 0.0061, 0.065);

  assert.deepEqual(getLocalSpeechGateDecision(state), {
    skip: false,
    reason: "speech_detected",
    peakRms: 0.0061,
    peakAmplitude: 0.065,
    windowCount: 3,
    speechWindowCount: 3,
    maxConsecutiveSpeechWindows: 3,
  });
});

test("measures a PCM16 chunk as one window", async () => {
  const { createLocalSpeechGateState, recordPcm16SpeechWindow, getLocalSpeechGateDecision } =
    await import("../../src/helpers/localSpeechGate.js");

  const silent = createLocalSpeechGateState();
  recordPcm16SpeechWindow(silent, new Int16Array(800).buffer);
  assert.equal(getLocalSpeechGateDecision(silent).reason, "silence");

  const speech = createLocalSpeechGateState();
  recordPcm16SpeechWindow(speech, new Int16Array([16384, -16384, 16384, -16384]).buffer);
  assert.deepEqual(getLocalSpeechGateDecision(speech), {
    skip: false,
    reason: "speech_detected",
    peakRms: 0.5,
    peakAmplitude: 0.5,
    windowCount: 1,
    speechWindowCount: 1,
    maxConsecutiveSpeechWindows: 1,
  });
});

test("reads quiet room noise as silence in batch and streaming", async () => {
  const {
    createLocalSpeechGateState,
    recordFloatSpeechWindow,
    recordPcm16SpeechWindow,
    getLocalSpeechGateDecision,
  } = await import("../../src/helpers/localSpeechGate.js");

  // -58 dBFS
  const noise = [40, -40, 40, -40];
  const batch = createLocalSpeechGateState();
  recordFloatSpeechWindow(
    batch,
    Float32Array.from(noise, (sample) => sample / 0x8000)
  );
  const streaming = createLocalSpeechGateState();
  recordPcm16SpeechWindow(streaming, new Int16Array(noise).buffer);

  const decision = getLocalSpeechGateDecision(batch);
  assert.equal(decision.reason, "silence");
  assert.equal(decision.peakRms, 40 / 0x8000);
  assert.deepEqual(getLocalSpeechGateDecision(streaming), decision);
});

test("keeps quiet speech that rises above its background", async () => {
  const { createLocalSpeechGateState, recordLocalSpeechWindow, getLocalSpeechGateDecision } =
    await import("../../src/helpers/localSpeechGate.js");

  for (const [speechRms, flatReason] of [
    [0.0015, "silence"],
    [0.004, "insufficient_speech"],
  ]) {
    const speech = createLocalSpeechGateState();
    const flat = createLocalSpeechGateState();
    for (const level of [0.1, 0.1, 0.6, 1, 0.5]) {
      recordLocalSpeechWindow(speech, speechRms * level, 0.01);
      recordLocalSpeechWindow(flat, speechRms, 0.01);
    }
    assert.equal(getLocalSpeechGateDecision(speech).reason, "speech_detected");
    assert.equal(getLocalSpeechGateDecision(flat).reason, flatReason);
  }
});
