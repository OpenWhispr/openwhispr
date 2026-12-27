const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolveDiarizationInput,
  createSustainedSystemAudioDetector,
} = require("../../src/helpers/meetingDiarizationInput");

test("audible system audio diarizes the system capture", () => {
  const input = resolveDiarizationInput({
    systemPcmPath: "/tmp/ow-diarize-raw-1.pcm",
    micPcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    systemAudioHeard: true,
    systemStartedAt: 1000,
    micStartedAt: 900,
  });

  assert.deepEqual(input, {
    pcmPath: "/tmp/ow-diarize-raw-1.pcm",
    startedAt: 1000,
    diarizedSource: "system",
    cleanupPcmPaths: ["/tmp/ow-diarize-raw-mic-1.pcm"],
  });
});

test("shared mic keeps both captures when system audio is heard", () => {
  const input = resolveDiarizationInput({
    systemPcmPath: "/tmp/ow-diarize-raw-1.pcm",
    micPcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    systemAudioHeard: true,
    sharedMic: true,
    systemStartedAt: 1000,
    micStartedAt: 900,
  });

  assert.deepEqual(input, {
    pcmPath: "/tmp/ow-diarize-raw-1.pcm",
    startedAt: 1000,
    diarizedSource: "system",
    secondaryMicInput: {
      pcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
      startedAt: 900,
    },
    cleanupPcmPaths: [],
  });
});

test("shared mic without audible system audio stays in in-person mic mode", () => {
  const input = resolveDiarizationInput({
    systemPcmPath: "/tmp/ow-diarize-raw-1.pcm",
    micPcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    systemAudioHeard: false,
    sharedMic: true,
    systemStartedAt: 1000,
    micStartedAt: 900,
  });

  assert.deepEqual(input, {
    pcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    startedAt: 900,
    diarizedSource: "mic",
    cleanupPcmPaths: ["/tmp/ow-diarize-raw-1.pcm"],
  });
});

test("a silent system capture yields to the mic capture", () => {
  const input = resolveDiarizationInput({
    systemPcmPath: "/tmp/ow-diarize-raw-1.pcm",
    micPcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    systemAudioHeard: false,
    systemStartedAt: 1000,
    micStartedAt: 900,
  });

  assert.deepEqual(input, {
    pcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    startedAt: 900,
    diarizedSource: "mic",
    cleanupPcmPaths: ["/tmp/ow-diarize-raw-1.pcm"],
  });
});

test("a silent system capture with no mic capture keeps today's system path", () => {
  const input = resolveDiarizationInput({
    systemPcmPath: "/tmp/ow-diarize-raw-1.pcm",
    micPcmPath: null,
    systemAudioHeard: false,
    systemStartedAt: 1000,
    micStartedAt: null,
  });

  assert.deepEqual(input, {
    pcmPath: "/tmp/ow-diarize-raw-1.pcm",
    startedAt: 1000,
    diarizedSource: "system",
    cleanupPcmPaths: [],
  });
});

test("no capture at all skips diarization without cleanup work", () => {
  const input = resolveDiarizationInput({});

  assert.deepEqual(input, {
    pcmPath: null,
    startedAt: null,
    diarizedSource: "system",
    cleanupPcmPaths: [],
  });
});

test("mic-only capture (no system channel) diarizes the mic", () => {
  // Linux "unsupported" system-audio mode never delivers a system chunk, so
  // only the mic capture exists.
  const input = resolveDiarizationInput({
    systemPcmPath: null,
    micPcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    systemAudioHeard: false,
    systemStartedAt: null,
    micStartedAt: 900,
  });

  assert.deepEqual(input, {
    pcmPath: "/tmp/ow-diarize-raw-mic-1.pcm",
    startedAt: 900,
    diarizedSource: "mic",
    cleanupPcmPaths: [],
  });
});

test("isolated notification chimes never trip sustained system-audio detection, while real remote speech does", () => {
  const detector = createSustainedSystemAudioDetector();

  // Three isolated 300 ms Slack/macOS chimes spaced 10 s apart during an in-person meeting.
  for (const chimeAt of [5000, 15000, 25000]) {
    assert.equal(
      detector.recordChunk({ audible: true, durationMs: 300, timestampMs: chimeAt }),
      false
    );
    assert.equal(
      detector.recordChunk({ audible: false, durationMs: 100, timestampMs: chimeAt + 4000 }),
      false
    );
  }

  // Real remote call speech: twenty-two 100 ms audible chunks (2.2 s >= 2.0 s) across brief pauses.
  let confirmed = false;
  for (let i = 0; i < 22; i++) {
    confirmed = detector.recordChunk({
      audible: true,
      durationMs: 100,
      timestampMs: 40000 + i * 120,
    });
  }
  assert.equal(confirmed, true);

  detector.reset();
  assert.equal(detector.recordChunk({ audible: true, durationMs: 100, timestampMs: 50000 }), false);
});
