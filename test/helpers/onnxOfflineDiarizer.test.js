const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  diarizeWavWithOnnx,
  parseWavDataInfo,
  stitchGlobalSpeakerTimeline,
} = require("../../src/helpers/onnxOfflineDiarizer");

function writeMono16kWav(filePath, samplesFloat) {
  const dataSize = samplesFloat.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samplesFloat.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samplesFloat[i]));
    buf.writeInt16LE(Math.round(clamped * 32767), 44 + i * 2);
  }
  fs.writeFileSync(filePath, buf);
}

test("parseWavDataInfo reads sample rate, channel count, and exact sample count", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-onnx-diar-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const wavPath = path.join(dir, "sample.wav");
  writeMono16kWav(wavPath, new Float32Array(16000 * 3));

  const fd = fs.openSync(wavPath, "r");
  try {
    const info = parseWavDataInfo(fd);
    assert.equal(info.sampleRate, 16000);
    assert.equal(info.channels, 1);
    assert.equal(info.bitsPerSample, 16);
    assert.equal(info.totalSamples, 48000);
  } finally {
    fs.closeSync(fd);
  }
});

test("diarizeWavWithOnnx runs batched GPU segmentation, batched CAM++, AHC clustering, and emits progress", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-onnx-diar-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const wavPath = path.join(dir, "meeting.wav");
  const modelPath = path.join(dir, "model.onnx");
  fs.writeFileSync(modelPath, "stub");

  // 15 s meeting: 0..5s speaker A (+0.5), 5..10s speaker B (-0.5), 10..15s speaker A (+0.5)
  const totalSamples = 16000 * 15;
  const audio = new Float32Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    const sec = i / 16000;
    audio[i] = sec >= 5 && sec < 10 ? -0.5 : 0.5;
  }
  writeMono16kWav(wavPath, audio);

  const NUM_FRAMES = 589;
  const NUM_CLASSES = 7;
  function logitsForSamples(samples) {
    const logits = new Float32Array(NUM_FRAMES * NUM_CLASSES).fill(-5);
    for (let f = 0; f < NUM_FRAMES; f += 1) {
      const idx = Math.min(samples.length - 1, Math.round((0.03097 + f * 0.016875) * 16000));
      const val = samples[idx];
      const cls = val > 0.1 ? 1 : val < -0.1 ? 2 : 0;
      logits[f * NUM_CLASSES + cls] = 5;
    }
    return logits;
  }

  let runBatchCalls = 0;
  const workerStub = {
    getActiveProvider: () => "cuda",
    request: async (method, payload) => {
      if (method === "segmentation.load") return { ok: true, provider: "cuda" };
      if (method === "segmentation.runBatch") {
        runBatchCalls += 1;
        const batchSize = payload.batchSize;
        const numSamples = payload.numSamples || 160000;
        const packed = new Float32Array(payload.batchBuffer);
        const flat = new Float32Array(batchSize * NUM_FRAMES * NUM_CLASSES);
        for (let b = 0; b < batchSize; b += 1) {
          const slice = packed.subarray(b * numSamples, (b + 1) * numSamples);
          const l = logitsForSamples(slice);
          flat.set(l, b * NUM_FRAMES * NUM_CLASSES);
        }
        return {
          logitsBuffer: flat.buffer,
          dims: [batchSize, NUM_FRAMES, NUM_CLASSES],
          numFrames: NUM_FRAMES,
          numClasses: NUM_CLASSES,
        };
      }
      if (method === "segmentation.run") {
        const l = logitsForSamples(new Float32Array(payload.samplesBuffer));
        return { logitsBuffer: l.buffer, numFrames: NUM_FRAMES };
      }
      return {};
    },
  };

  const voiceA = new Float32Array([1, 0, 0, 0]);
  const voiceB = new Float32Array([0, 1, 0, 0]);
  const speakerEmbStub = {
    extractEmbeddingsBatch: async (arrays) =>
      arrays.map((samples) => {
        let mean = 0;
        for (let i = 0; i < samples.length; i += 1) mean += samples[i];
        return mean / samples.length >= 0 ? voiceA : voiceB;
      }),
    computeCentroid: (embs) => {
      const c = new Float32Array(embs[0].length);
      for (const e of embs) for (let i = 0; i < c.length; i += 1) c[i] += e[i] / embs.length;
      return c;
    },
  };

  const progressEvents = [];
  const result = await diarizeWavWithOnnx(wavPath, {
    threshold: 0.6,
    segModelPath: modelPath,
    workerClient: workerStub,
    speakerEmb: speakerEmbStub,
    onProgress: (ev) => progressEvents.push(ev),
  });

  assert.equal(result.provider, "cuda");
  assert.ok(runBatchCalls >= 1, "GPU provider must use segmentation.runBatch");
  assert.equal(result.centroids.size, 2, "must produce 2 cluster centroids");
  assert.ok(
    result.cannotLinkPairs instanceof Set && result.cannotLinkPairs.has("speaker_00|speaker_01"),
    "co-occurring clean speakers across >= 2 windows must be marked cannot-link"
  );

  const speakers = new Set(result.segments.map((s) => s.speaker));
  assert.equal(speakers.size, 2);
  assert.ok(result.segments.length >= 3, "must yield A -> B -> A segments");
  assert.equal(result.segments[0].speaker, result.segments[result.segments.length - 1].speaker);
  assert.notEqual(result.segments[0].speaker, result.segments[1].speaker);

  const stages = new Set(progressEvents.map((e) => e.stage));
  assert.ok(stages.has("segmenting"));
  assert.ok(stages.has("embedding"));
  assert.ok(stages.has("clustering"));
  assert.equal(progressEvents[progressEvents.length - 1].percent, 100);
});

test("stitchGlobalSpeakerTimeline smooths short gaps and merges contiguous speaker turns", () => {
  const classes = new Uint8Array(200);
  for (let f = 0; f < 100; f += 1) classes[f] = 1; // local speaker 0
  // 5-frame silent gap (~84ms < 500ms minDurationOff) -> smoothed over
  for (let f = 105; f < 200; f += 1) classes[f] = 1;

  const segments = stitchGlobalSpeakerTimeline(
    [
      {
        windowStartSec: 0,
        classes,
        numFrames: 200,
        localToCluster: new Map([[0, 0]]),
      },
    ],
    4.0,
    1
  );

  assert.equal(segments.length, 1);
  assert.equal(segments[0].speaker, "speaker_00");
});
