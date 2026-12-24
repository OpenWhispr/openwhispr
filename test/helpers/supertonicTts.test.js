const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSupertonicTts } = require("../../src/workers/supertonicTts");

test("a spoken interruption queued behind mic frames cancels synthesis before the next step", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "voice-yield-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, data);
    return file;
  };
  const config = {
    ae: { sample_rate: 16, base_chunk_size: 1 },
    ttl: { chunk_compress_factor: 1, latent_dim: 1 },
  };
  let cancelled = false;
  let frames = Promise.resolve();
  let steps = 0;
  const tts = await createSupertonicTts({
    paths: {
      ttsJson: write("tts.json", JSON.stringify(config)),
      unicodeIndexer: write("index.bin", Buffer.alloc(512)),
      voiceStyle: write("voice.bin", Buffer.alloc(48)),
      durationPredictor: () => ({ duration: { data: [1] } }),
      textEncoder: () => ({ text_emb: {} }),
      vectorEstimator: ({ noisy_latent }) => {
        steps++;
        // A frame costs a separate event-loop tick on the native runtime.
        frames = new Promise((resolve) => setImmediate(() => setImmediate(resolve))).then(() => {
          cancelled = true;
        });
        return { denoised_latent: noisy_latent };
      },
      vocoder: () => assert.fail("cancelled speech must not play"),
    },
    ort: {
      Tensor: class {
        constructor(_type, data) {
          this.data = data;
        }
      },
      InferenceSession: { create: (run) => ({ run }) },
    },
    sessionOptions: () => ({}),
    drainMic: () => frames,
  });
  t.after(() => tts.release());
  const { samples } = await tts.generate("Hello", {
    sid: 0,
    speed: 1,
    lang: "en",
    numSteps: 3,
    isCancelled: () => cancelled,
  });
  assert.equal(steps, 1);
  assert.equal(samples.length, 0);
});
