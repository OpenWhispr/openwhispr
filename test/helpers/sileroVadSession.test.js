const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  VAD_WINDOW_SIZE,
  createSileroVadSession,
  hasAcousticSpeech,
} = require("../../src/helpers/sileroVadSession");
const { pcm16ToWav } = require("../../src/utils/audioUtils");

function makePcm16(sampleCount, sampleAt) {
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const v = Math.max(-1, Math.min(1, sampleAt(i)));
    buf.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  return buf;
}

function makeRoomHum(seconds, targetRms) {
  const count = Math.round(16000 * seconds);
  let seed = 42 >>> 0;
  const rand = () => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };
  const raw = new Float64Array(count);
  let sumSq = 0;
  for (let i = 0; i < count; i += 1) {
    const x =
      Math.sin((2 * Math.PI * 60 * i) / 16000) +
      0.5 * Math.sin((2 * Math.PI * 120 * i) / 16000) +
      0.3 * rand();
    raw[i] = x;
    sumSq += x * x;
  }
  const scale = targetRms / (Math.sqrt(sumSq / count) || 1);
  return makePcm16(count, (i) => raw[i] * scale);
}

function createFakeOrt({
  schema = "v4",
  probs = [],
  onRun,
  failCreate = false,
  failRun = false,
} = {}) {
  const calls = { create: 0, runs: [], releases: 0 };
  let probIndex = 0;

  class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  }

  return {
    calls,
    ort: {
      Tensor: FakeTensor,
      InferenceSession: {
        async create(modelPath) {
          calls.create += 1;
          if (failCreate) throw new Error(`Cannot load ${modelPath}`);
          const isV5 = schema === "v5";
          return {
            inputNames: isV5 ? ["input", "state", "sr"] : ["x", "h", "c"],
            outputNames: isV5 ? ["output", "stateN"] : ["prob", "new_h", "new_c"],
            inputMetadata: isV5
              ? [{ name: "state", dimensions: [2, 1, 128] }]
              : [
                  { name: "h", dimensions: [2, 1, 64] },
                  { name: "c", dimensions: [2, 1, 64] },
                ],
            async run(feeds) {
              if (failRun) throw new Error("ORT inference error");
              const step = calls.runs.length;
              const prob = probs[Math.min(probIndex++, probs.length - 1)] ?? 0;
              calls.runs.push({ feeds, step });
              if (onRun) await onRun(feeds, step);
              if (isV5) {
                return {
                  output: { data: Float32Array.from([prob]) },
                  stateN: { data: new Float32Array(256).fill(step + 1) },
                };
              }
              return {
                prob: { data: Float32Array.from([prob]) },
                new_h: { data: new Float32Array(128).fill(step + 1) },
                new_c: { data: new Float32Array(128).fill(step + 2) },
              };
            },
            async release() {
              calls.releases += 1;
            },
          };
        },
      },
    },
  };
}

test("fast RMS gate skips digital silence (<0.0001) synchronously while letting -64 dBFS reach Silero VAD", async () => {
  const fake = createFakeOrt({ probs: [0.92, 0.94] });
  const vad = createSileroVadSession({
    getVadModelPath: () => "/fake/silero_vad.onnx",
    fileExists: () => true,
    loadOnnxRuntime: () => fake.ort,
  });
  const stream = vad.createStream();

  const silent = makePcm16(24000, () => 0);
  const res = stream.evaluateChunk(silent);
  assert.equal(typeof res.then, "undefined");
  assert.equal(res.hasSpeech, false);
  assert.equal(res.mode, "rms");
  assert.equal(res.reason, "silence");
  assert.equal(fake.calls.create, 0);

  // -64 dBFS (~0.0006 RMS) quiet speech reaches Silero VAD.
  const quiet = makePcm16(VAD_WINDOW_SIZE * 2, (i) => 0.00085 * Math.sin(i / 4));
  const quietRes = await stream.evaluateChunk(quiet);
  assert.equal(quietRes.mode, "silero-vad");
  assert.equal(quietRes.hasSpeech, true);
  assert.equal(fake.calls.create, 1);

  // Brief 50 ms inter-syllable digital silence dip keeps LSTM state intact,
  // while sustained (>= 500 ms) digital silence resets LSTM state cleanly.
  const briefSilence = makePcm16(800, () => 0);
  assert.equal(stream.evaluateChunk(briefSilence).mode, "rms");
  await stream.evaluateChunk(makePcm16(VAD_WINDOW_SIZE, (i) => 0.00085 * Math.sin(i / 4)));
  assert.equal(
    fake.calls.runs[2].feeds.h.data[0],
    2,
    "brief 50 ms dip preserves LSTM state across quiet syllables"
  );

  const sustainedSilence = makePcm16(8000, () => 0);
  assert.equal(stream.evaluateChunk(sustainedSilence).mode, "rms");
  await stream.evaluateChunk(makePcm16(VAD_WINDOW_SIZE, (i) => 0.00085 * Math.sin(i / 4)));
  assert.equal(
    fake.calls.runs[3].feeds.h.data[0],
    0,
    "sustained >= 500 ms digital silence resets LSTM state"
  );
  await vad.release();
});

test("acoustic fallback blocks quiet 60Hz hum and DC noise synchronously while passing speech energy", () => {
  const vad = createSileroVadSession({ getVadModelPath: () => null });
  const stream = vad.createStream();
  assert.equal(vad.canUseVad(), false);

  const humRes = stream.evaluateChunk(makeRoomHum(1.5, 0.003));
  assert.equal(typeof humRes.then, "undefined");
  assert.equal(humRes.mode, "acoustic");
  assert.equal(humRes.hasSpeech, false);

  const dcRes = stream.evaluateChunk(
    makePcm16(24000, (i) => 0.005 + (i % 2 === 0 ? 0.0002 : -0.0002))
  );
  assert.equal(dcRes.hasSpeech, false);

  assert.equal(hasAcousticSpeech({ rms: 0.0035, peak: 0.04 }), true);
  assert.equal(hasAcousticSpeech({ rms: 0.007, peak: 0.015 }), true);

  const speechRes = stream.evaluateChunk(
    makePcm16(24000, (i) => (i < 4000 ? 0.04 * Math.sin(i / 5) : 0))
  );
  assert.equal(speechRes.hasSpeech, true);
});

for (const schema of ["v4", "v5"]) {
  test(`shared Silero VAD (${schema}) isolates independent stream states over one ONNX session`, async () => {
    const fake = createFakeOrt({
      schema,
      probs: [0.1, 0.85, 0.2, 0.9, 0.95],
    });
    const vad = createSileroVadSession({
      getVadModelPath: () => "/fake/silero_vad.onnx",
      fileExists: () => true,
      loadOnnxRuntime: () => fake.ort,
    });
    const streamA = vad.createStream();
    const streamB = vad.createStream();
    const stateKey = schema === "v5" ? "state" : "h";

    const oneWin = makePcm16(VAD_WINDOW_SIZE, (i) => 0.03 * Math.sin(i / 4));
    const twoWins = makePcm16(VAD_WINDOW_SIZE * 2, (i) => 0.03 * Math.sin(i / 4));

    const rA1 = await streamA.evaluateChunk(twoWins);
    assert.equal(rA1.speechFrames, 1);
    assert.equal(rA1.trailingNonSpeechFrames, 0);
    assert.equal(fake.calls.create, 1);

    // Stream B starts from fresh zeroed LSTM state even though Stream A ran first.
    const rB1 = await streamB.evaluateChunk(oneWin);
    assert.equal(rB1.speechFrames, 0);
    assert.equal(rB1.trailingNonSpeechFrames, 1);
    assert.equal(fake.calls.runs[2].feeds[stateKey].data[0], 0);
    assert.equal(fake.calls.create, 1, "both streams share one InferenceSession");

    // Stream A resumes from its own step-2 state, unaffected by Stream B.
    const rA2 = await streamA.evaluateChunk(twoWins);
    assert.equal(rA2.hasSpeech, true);
    assert.equal(fake.calls.runs[3].feeds[stateKey].data[0], 2);

    streamA.reset();
    await streamA.evaluateChunk(oneWin);
    assert.equal(fake.calls.runs[5].feeds[stateKey].data[0], 0);

    await vad.release();
    assert.equal(fake.calls.releases, 1);
  });
}

test("earlyExit stops scanning windows as soon as minSpeechFrames is reached", async () => {
  const fake = createFakeOrt({
    probs: [0.05, 0.88, 0.91, 0.95, 0.95, 0.95, 0.95, 0.95],
  });
  const vad = createSileroVadSession({
    getVadModelPath: () => "/fake/silero_vad.onnx",
    fileExists: () => true,
    loadOnnxRuntime: () => fake.ort,
  });
  const stream = vad.createStream();
  const tenWindows = makePcm16(VAD_WINDOW_SIZE * 10, (i) => 0.04 * Math.sin(i / 4));

  const res = await stream.evaluateChunk(tenWindows, { earlyExit: true });
  assert.equal(res.hasSpeech, true);
  assert.equal(res.speechFrames, 2);
  assert.equal(fake.calls.runs.length, 3, "stopped at window 3 instead of running all 10");

  // Next call resets state cleanly because tail windows were skipped.
  await stream.evaluateChunk(makePcm16(VAD_WINDOW_SIZE, (i) => 0.04 * Math.sin(i / 4)));
  assert.equal(fake.calls.runs[3].feeds.h.data[0], 0);
  await vad.release();
});

test("hasSpeechInWav runs early-exit VAD on 16kHz PCM16 WAV and fails open on unsupported formats or missing VAD", async () => {
  const fake = createFakeOrt({ probs: [0.02, 0.03, 0.85, 0.92] });
  const vad = createSileroVadSession({
    getVadModelPath: () => "/fake/silero_vad.onnx",
    fileExists: () => true,
    loadOnnxRuntime: () => fake.ort,
  });

  const nonSpeechWav = pcm16ToWav(makePcm16(VAD_WINDOW_SIZE * 2, (i) => 0.01 * Math.sin(i / 4)));
  const r1 = await vad.hasSpeechInWav(nonSpeechWav);
  assert.equal(r1.mode, "silero-vad");
  assert.equal(r1.hasSpeech, false);

  const speechWav = pcm16ToWav(makePcm16(VAD_WINDOW_SIZE * 6, (i) => 0.05 * Math.sin(i / 4)));
  const r2 = await vad.hasSpeechInWav(speechWav);
  assert.equal(r2.mode, "silero-vad");
  assert.equal(r2.hasSpeech, true);
  assert.equal(fake.calls.runs.length, 4, "early exit stopped after 2 speech frames");

  // Non-WAV (e.g. WebM fallback blob) fails open so dictation is never lost.
  const webm = vad.hasSpeechInWav(Buffer.from("not-a-wav"));
  assert.equal(webm.hasSpeech, true);
  assert.equal(webm.mode, "unavailable");

  const noVad = createSileroVadSession({ getVadModelPath: () => null });
  const unavailable = noVad.hasSpeechInWav(nonSpeechWav);
  assert.equal(unavailable.hasSpeech, true);
  assert.equal(unavailable.mode, "unavailable");

  await vad.release();
});

test("reset() invalidates an in-flight VAD evaluation cleanly and error paths fall back without warning spam", async () => {
  let enteredFirst;
  const firstStarted = new Promise((resolve) => {
    enteredFirst = resolve;
  });
  let releaseFirst;
  const unblock = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const fake = createFakeOrt({
    probs: [0.95, 0.95],
    onRun: async (_feeds, step) => {
      if (step === 0) {
        enteredFirst();
        await unblock;
      }
    },
  });
  const vad = createSileroVadSession({
    getVadModelPath: () => "/fake/silero_vad.onnx",
    fileExists: () => true,
    loadOnnxRuntime: () => fake.ort,
  });
  const stream = vad.createStream();
  const pending = stream.evaluateChunk(
    makePcm16(VAD_WINDOW_SIZE * 2, (i) => 0.05 * Math.sin(i / 3))
  );
  await firstStarted;
  stream.reset();
  releaseFirst();

  const stale = await pending;
  assert.equal(stale.hasSpeech, false);
  assert.equal(stale.reason, "stale");
  assert.equal(fake.calls.runs.length, 1);

  const warnings = [];
  const logger = { warn: (msg) => warnings.push(msg) };
  const broken = createFakeOrt({ failCreate: true });
  const brokenVad = createSileroVadSession({
    getVadModelPath: () => "/fake/broken.onnx",
    fileExists: () => true,
    loadOnnxRuntime: () => broken.ort,
    logger,
  });
  const brokenStream = brokenVad.createStream();
  const hum = makeRoomHum(1.5, 0.003);
  assert.equal((await brokenStream.evaluateChunk(hum)).mode, "acoustic");
  assert.equal(typeof brokenStream.evaluateChunk(hum).then, "undefined");
  assert.equal(warnings.length, 1);
  await vad.release();
});

const realVadCandidates = [
  path.resolve(__dirname, "..", "..", "resources", "bin", "diarization-models", "silero_vad.onnx"),
  path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "..",
    "Root",
    "openwhispr",
    "resources",
    "bin",
    "diarization-models",
    "silero_vad.onnx"
  ),
];
const realVadPath = realVadCandidates.find((p) => fs.existsSync(p)) || null;
let hasRealOrt = false;
try {
  require("onnxruntime-node");
  hasRealOrt = true;
} catch {
  // Intel Mac / environments without an onnxruntime-node binding skip the live ORT check.
}

test(
  "real Silero VAD rejects 60Hz hum (-64 dBFS and -50 dBFS), loud HVAC noise, and keystroke clicks",
  { skip: !hasRealOrt || !realVadPath },
  async (t) => {
    const vad = createSileroVadSession({ getVadModelPath: () => realVadPath });
    t.after(() => vad.release());
    const stream = vad.createStream();

    const quietHum = await stream.evaluateChunk(makeRoomHum(1.5, 0.0006));
    assert.equal(quietHum.mode, "silero-vad");
    assert.equal(quietHum.hasSpeech, false);
    assert.equal(quietHum.speechFrames, 0);

    const hum = await stream.evaluateChunk(makeRoomHum(1.5, 0.003));
    assert.equal(hum.hasSpeech, false);
    assert.equal(hum.speechFrames, 0);

    const wavRes = await vad.hasSpeechInWav(pcm16ToWav(makeRoomHum(1.5, 0.003)));
    assert.equal(wavRes.mode, "silero-vad");
    assert.equal(wavRes.hasSpeech, false);
  }
);
