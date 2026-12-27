const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const zlib = require("node:zlib");

const {
  bundleFiles,
  parseCohereOnnxManifest,
} = require("../../model-registry/lib/cohereOnnxManifest.cjs");
const {
  files: requiredBundleFiles,
  deinterleaveBlock,
  unpackAssetFile,
  installBundle,
  stagedBytes,
  stagingPath,
} = require("../../src/helpers/cohereOnnxBundle");
const {
  fft512,
  computeFeatures,
  splitLongAudio,
  createTokenDecoder,
  resolvePromptIds,
  argmax,
} = require("../../src/workers/cohereOnnxPipeline");
const { createCohereOnnxRunner } = require("../../src/workers/cohereOnnxWorker");
const CohereOnnxServer = require("../../src/helpers/cohereOnnxServer");
const ParakeetServerManager = require("../../src/helpers/parakeetServer");
const {
  getModelType,
  isCohereModelType,
  getRequiredModelFiles,
  resolveModelLanguage,
} = require("../../src/helpers/parakeetModelInfo");
const { registryData } = require("../../src/models/registryData.js");

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");

function shuffleBlock(buf) {
  const plane = buf.length >> 2;
  const aligned = plane << 2;
  const out = Buffer.allocUnsafe(buf.length);
  for (let i = 0; i < plane; i++) {
    const base = i << 2;
    out[i] = buf[base];
    out[plane + i] = buf[base + 1];
    out[2 * plane + i] = buf[base + 2];
    out[3 * plane + i] = buf[base + 3];
  }
  for (let i = aligned; i < buf.length; i++) {
    out[i] = buf[i];
  }
  return out;
}

function makePcm16Wav(sampleCount = 3200, amplitude = 10000) {
  const dataSize = sampleCount * 2;
  const wav = Buffer.alloc(44 + dataSize);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + dataSize, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < sampleCount; i++) {
    wav.writeInt16LE(Math.round(Math.sin(i * 0.15) * amplitude), 44 + i * 2);
  }
  return wav;
}

test("Cohere Transcribe 2 Nano registry entry is configured for local ONNX with auto language detection", () => {
  const model = registryData.parakeetModels["cohere-transcribe-2.0-nano"];
  assert.ok(model);
  assert.equal(model.modelType, "cohere-transcribe-v2");
  assert.equal(model.runtime, "offline");
  assert.equal(model.minAppVersion, "1.12.4");
  assert.equal(model.recommended, true);
  assert.equal(registryData.parakeetModels["cohere-transcribe-03-2026"].recommended, undefined);
  assert.equal(getModelType("cohere-transcribe-2.0-nano"), "cohere-transcribe-v2");
  assert.equal(isCohereModelType("cohere-transcribe-v2"), true);
  assert.equal(isCohereModelType("cohere-transcribe"), true);
  assert.equal(isCohereModelType("transducer"), false);
  // Unlike Cohere v1, v2 detects the spoken language automatically.
  assert.equal(resolveModelLanguage("cohere-transcribe-2.0-nano", "auto"), null);
  assert.equal(resolveModelLanguage("cohere-transcribe-2.0-nano", "es"), null);
  assert.deepEqual(getRequiredModelFiles("cohere-transcribe-2.0-nano"), requiredBundleFiles);
});

test("Cohere Transcribe 2 (2B) registry entry is configured for local ONNX with auto language detection", () => {
  const model = registryData.parakeetModels["cohere-transcribe-2.0"];
  assert.ok(model);
  assert.equal(model.modelType, "cohere-transcribe-v2");
  assert.equal(model.runtime, "offline");
  assert.equal(model.minAppVersion, "1.12.6");
  assert.ok(model.downloadUrl.endsWith("/config.json"));
  assert.equal(getModelType("cohere-transcribe-2.0"), "cohere-transcribe-v2");
  assert.equal(resolveModelLanguage("cohere-transcribe-2.0", "auto"), null);
  assert.equal(resolveModelLanguage("cohere-transcribe-2.0", "ar"), null);
  assert.deepEqual(getRequiredModelFiles("cohere-transcribe-2.0"), requiredBundleFiles);
});

test("parseCohereOnnxManifest validates required schema and rejects unsafe entries", () => {
  const validFiles = Object.fromEntries(
    bundleFiles.map((name) => [
      name,
      {
        asset: name,
        encoding: "raw",
        bytes: 16,
        sha256: "a".repeat(64),
        asset_bytes: 16,
        asset_sha256: "a".repeat(64),
      },
    ])
  );
  const baseManifest = {
    schema_version: 1,
    architecture: "encoder-cached-decoder",
    storage_block_bytes: 1048576,
    eos_token_id: 3,
    max_length: 512,
    prompts: { auto: { clean: [13764, 7, 4, 5, 222, 21] } },
    files: validFiles,
  };

  const parsed = parseCohereOnnxManifest(JSON.stringify(baseManifest));
  assert.equal(parsed.entries.length, bundleFiles.length);

  assert.throws(
    () => parseCohereOnnxManifest(JSON.stringify({ ...baseManifest, schema_version: 2 })),
    /Unsupported/
  );
  assert.throws(
    () =>
      parseCohereOnnxManifest(
        JSON.stringify({
          ...baseManifest,
          files: {
            ...validFiles,
            "frontend.f32": { ...validFiles["frontend.f32"], asset: "../escape.f32" },
          },
        })
      ),
    /Invalid/
  );
  assert.throws(
    () =>
      parseCohereOnnxManifest(
        JSON.stringify({
          ...baseManifest,
          files: {
            ...validFiles,
            "frontend.f32": { ...validFiles["frontend.f32"], encoding: "zstd" },
          },
        })
      ),
    /Invalid/
  );
});

test("deinterleaveBlock and unpackAssetFile losslessly restore byte-shuffle-gzip-v1 payloads", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cohere-unpack-"));
  try {
    // Includes a non-multiple-of-4 tail to exercise the unaligned remainder copy.
    const original = Buffer.from(Array.from({ length: 103 }, (_, i) => (i * 37 + 11) & 0xff));
    const shuffled = Buffer.concat([
      shuffleBlock(original.subarray(0, 64)),
      shuffleBlock(original.subarray(64)),
    ]);
    assert.deepEqual(
      Buffer.concat([
        deinterleaveBlock(shuffled.subarray(0, 64), 64),
        deinterleaveBlock(shuffled.subarray(64), original.length - 64),
      ]),
      original
    );

    const packedPath = path.join(dir, "weights.bsgz");
    const restoredPath = path.join(dir, "weights.data");
    await fsp.writeFile(packedPath, zlib.gzipSync(shuffled));

    const entry = {
      name: "weights.data",
      asset: "weights.bsgz",
      encoding: "byte-shuffle-gzip-v1",
      bytes: original.length,
      sha256: sha256(original),
    };
    await unpackAssetFile(packedPath, restoredPath, entry, 64);
    assert.deepEqual(await fsp.readFile(restoredPath), original);

    await assert.rejects(
      unpackAssetFile(
        packedPath,
        path.join(dir, "bad.data"),
        { ...entry, sha256: "0".repeat(64) },
        64
      ),
      /checksum mismatch/i
    );
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("installBundle downloads, unpacks, verifies, and resumes Cohere ONNX bundles", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "cohere-bundle-"));
  try {
    const assets = new Map();
    const filesMap = {};
    let totalPacked = 0;

    for (const name of bundleFiles) {
      const restored = Buffer.from(`restored-content-for-${name}-1234567890`);
      const packed = name.endsWith(".onnx.data");
      const asset = packed ? `${name}.bsgz` : name;
      const wireBytes = packed ? zlib.gzipSync(shuffleBlock(restored)) : restored;
      assets.set(asset, wireBytes);
      filesMap[name] = {
        asset,
        encoding: packed ? "byte-shuffle-gzip-v1" : "raw",
        bytes: restored.length,
        sha256: sha256(restored),
        asset_bytes: wireBytes.length,
        asset_sha256: sha256(wireBytes),
      };
      totalPacked += wireBytes.length;
    }

    const manifestBuf = Buffer.from(
      JSON.stringify({
        schema_version: 1,
        architecture: "encoder-cached-decoder",
        storage_block_bytes: 1048576,
        eos_token_id: 3,
        max_length: 512,
        prompts: { auto: { clean: [13764, 7, 4, 5, 222, 21] } },
        files: filesMap,
      })
    );
    assets.set("manifest.json", manifestBuf);

    const baseUrl = "https://huggingface.co/whisperian/test/resolve/" + "a".repeat(40) + "/";
    const config = {
      url: baseUrl + "manifest.json",
      sha256: sha256(manifestBuf),
      size: totalPacked,
    };

    const downloads = [];
    const target = path.join(root, "cohere-transcribe-2.0-nano");
    const mockDownload = async (url, dest, { expectedSha256, onProgress }) => {
      const rel = url.slice(baseUrl.length);
      downloads.push(rel);
      const data = assets.get(rel);
      assert.ok(data, `unexpected download: ${rel}`);
      if (expectedSha256) assert.equal(sha256(data), expectedSha256);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      await fsp.writeFile(dest, data);
      onProgress?.(data.length);
    };
    const mockVerify = async (file, expected) => {
      const actual = sha256(await fsp.readFile(file));
      if (actual !== expected) throw new Error("hash mismatch");
    };

    let published = false;
    await installBundle(config, target, {
      download: mockDownload,
      signal: new AbortController().signal,
      onProgress: () => {},
      beforePublish: () => {
        published = true;
      },
      verify: mockVerify,
    });

    assert.equal(published, true);
    assert.equal(await stagedBytes(target), 0);
    assert.equal(fs.existsSync(stagingPath(target)), false);
    for (const file of requiredBundleFiles) {
      assert.equal(fs.existsSync(path.join(target, file)), true, `missing ${file}`);
    }
    // Packed .bsgz temp files must not remain inside the published model dir.
    assert.equal(fs.existsSync(path.join(target, "encoder", "model.onnx.data.bsgz.packed")), false);
    assert.equal(downloads.length, bundleFiles.length + 1);
  } finally {
    await fsp.rm(root, { recursive: true, force: true });
  }
});

test("cohereOnnxPipeline computes valid features, splits long audio, resolves prompts, and decodes BPE tokens", () => {
  // FFT sanity: DC signal of 1.0 puts energy N at bin 0 and 0 elsewhere.
  const re = new Float32Array(512).fill(1);
  const im = new Float32Array(512);
  fft512(re, im);
  assert.ok(Math.abs(re[0] - 512) < 1e-3);
  assert.ok(Math.abs(re[1]) < 1e-3);

  // Feature extraction shape and padding mask.
  const winSize = 400;
  const nMels = 128;
  const nBins = 257;
  const frontend = new Float32Array(winSize + nMels * nBins);
  frontend.fill(1, 0, winSize);
  for (let m = 0; m < nMels; m++) {
    frontend[winSize + m * nBins + (m % nBins)] = 1;
  }
  const samples = new Float32Array(1600);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.sin(i * 0.1) * 0.5;
  const feat = computeFeatures(samples, frontend, {
    window_size: winSize,
    hop_size: 160,
    feature_bins: nMels,
    preemphasis: 0.97,
  });
  assert.equal(feat.validFrames, 10);
  assert.equal(feat.totalFrames, 11);
  assert.equal(feat.features.length, 11 * nMels);
  assert.equal(feat.mask[0], 1);
  assert.equal(feat.mask[9], 1);
  assert.equal(feat.mask[10], 0);
  for (let m = 0; m < nMels; m++) {
    assert.equal(feat.features[10 * nMels + m], 0);
    assert.ok(Number.isFinite(feat.features[m]));
  }

  // Long audio split chooses the quiet pause window.
  const longAudio = new Float32Array(850).fill(0.5);
  longAudio.fill(0, 400, 460);
  const chunks = splitLongAudio(longAudio, {
    max_chunk_samples: 500,
    boundary_search_samples: 150,
    energy_window_samples: 20,
  });
  assert.equal(chunks.length, 2);
  assert.ok(chunks[0].length >= 400 && chunks[0].length <= 460);
  assert.equal(chunks[0].length + chunks[1].length, 850);

  // Tokenizer decoding with SentencePiece spaces, UTF-8 byte fallback, and special token filtering.
  const decode = createTokenDecoder({
    model: {
      vocab: {
        "▁Hello": 10,
        "▁caf": 11,
        "<0xC3>": 12,
        "<0xA9>": 13,
        "!": 14,
      },
    },
    added_tokens: [
      { id: 3, content: "<|endoftext|>", special: true },
      { id: 4, content: "<|startoftranscript|>", special: true },
    ],
  });
  assert.equal(decode([4, 10, 11, 12, 13, 14, 3]), "Hello café!");

  // Prompt resolution handles language normalization, auto fallback, and clean/verbatim modes.
  const manifest = {
    prompts: {
      en: { clean: [1, 2], verbatim: [1, 3] },
      zh: { clean: [1, 4], verbatim: [1, 5] },
      auto: { clean: [1, 9], verbatim: [1, 8] },
    },
  };
  assert.deepEqual(resolvePromptIds(manifest, "en-US", "clean"), [1, 2]);
  assert.deepEqual(resolvePromptIds(manifest, "zh_CN", "verbatim"), [1, 5]);
  assert.deepEqual(resolvePromptIds(manifest, "auto", "clean"), [1, 9]);
  assert.deepEqual(resolvePromptIds(manifest, undefined), [1, 9]);
  assert.deepEqual(resolvePromptIds(manifest, "sv", "clean"), [1, 9]);
  assert.equal(argmax(new Float32Array([-2, 0.5, 4.2, 1.1])), 2);
});

test("createCohereOnnxRunner runs encoder -> cache_init -> greedy decoder and disposes all tensors", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cohere-runner-"));
  try {
    const manifest = {
      schema_version: 1,
      architecture: "encoder-cached-decoder",
      window_size: 400,
      hop_size: 160,
      feature_bins: 128,
      preemphasis: 0.97,
      max_chunk_samples: 560000,
      eos_token_id: 3,
      max_length: 32,
      prompts: { en: { clean: [100, 101] }, auto: { clean: [100, 102] } },
    };
    await fsp.writeFile(path.join(dir, "manifest.json"), JSON.stringify(manifest));
    await fsp.writeFile(path.join(dir, "frontend.f32"), Buffer.alloc((400 + 128 * 257) * 4));
    await fsp.writeFile(
      path.join(dir, "tokenizer.json"),
      JSON.stringify({
        model: { vocab: { "▁hello": 10, "▁world": 11 } },
        added_tokens: [{ id: 3, content: "<|endoftext|>", special: true }],
      })
    );

    const createdTensors = [];
    class FakeTensor {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
        this.disposed = false;
        createdTensors.push(this);
      }
      dispose() {
        this.disposed = true;
      }
    }

    const releasedSessions = [];
    const outputSequence = [10, 11, 3]; // "hello world" then EOS
    let decodeCall = 0;

    const fakeOrt = {
      Tensor: FakeTensor,
      InferenceSession: {
        async create(modelPath) {
          if (modelPath.endsWith(path.join("encoder", "model.onnx"))) {
            return {
              async run() {
                return {
                  last_hidden_state: new FakeTensor("float32", new Float32Array(768), [1, 1, 768]),
                  "output.attention_mask": new FakeTensor("int32", new Int32Array([1]), [1, 1]),
                };
              },
              async release() {
                releasedSessions.push("encoder");
              },
            };
          }
          if (modelPath.endsWith(path.join("cache_init", "model.onnx"))) {
            return {
              async run() {
                const out = {};
                for (let l = 0; l < 4; l++) {
                  out[`cache.cross_attention_cache.layers.${l}.keys`] = new FakeTensor(
                    "float32",
                    new Float32Array(1),
                    [1, 8, 1, 128]
                  );
                  out[`cache.cross_attention_cache.layers.${l}.values`] = new FakeTensor(
                    "float32",
                    new Float32Array(1),
                    [1, 8, 1, 128]
                  );
                }
                return out;
              },
              async release() {
                releasedSessions.push("cache_init");
              },
            };
          }
          return {
            async run() {
              const logits = new Float32Array(20);
              // First prompt token returns dummy logits; second prompt token yields first generated token.
              const nextToken = decodeCall >= 1 ? (outputSequence[decodeCall - 1] ?? 3) : 0;
              decodeCall++;
              logits[nextToken] = 10;
              const out = { logits: new FakeTensor("float32", logits, [1, 1, 20]) };
              for (let l = 0; l < 4; l++) {
                out[`output.cache.self_attention_cache.layers.${l}.keys`] = new FakeTensor(
                  "float32",
                  new Float32Array(1),
                  [1, 4, decodeCall, 128]
                );
                out[`output.cache.self_attention_cache.layers.${l}.values`] = new FakeTensor(
                  "float32",
                  new Float32Array(1),
                  [1, 4, decodeCall, 128]
                );
              }
              return out;
            },
            async release() {
              releasedSessions.push("decoder");
            },
          };
        },
      },
    };

    const runner = createCohereOnnxRunner(() => fakeOrt);
    await runner.load({ modelDir: dir });
    assert.equal(runner.isLoaded(), true);
    assert.equal(decodeCall, 2, "load() warms the decoder across two prompt steps");
    decodeCall = 0;

    const samples = new Float32Array(1600).fill(0.1);
    const result = await runner.transcribe({
      samplesBuffer: samples.buffer,
      language: "en",
      transcriptMode: "clean",
    });
    assert.equal(result.text, "hello world");
    assert.ok(createdTensors.length > 0);
    assert.equal(
      createdTensors.every((t) => t.disposed),
      true,
      "every intermediate ORT tensor must be disposed"
    );

    await runner.unload();
    assert.equal(runner.isLoaded(), false);
    assert.deepEqual(releasedSessions, ["encoder", "cache_init", "decoder"]);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("ParakeetServerManager routes cohere-transcribe-2.0-nano to CohereOnnxServer without sherpa-onnx", async () => {
  const manager = new ParakeetServerManager();
  let wsStopped = false;
  let wsStarted = false;
  let cohereStartArgs = null;
  let cohereTranscribeArgs = null;

  manager.wsServer.process = { fake: true };
  manager.wsServer.stop = async () => {
    wsStopped = true;
    manager.wsServer.stopController.abort(new Error("wsServer stopped"));
    manager.wsServer.stopController = new AbortController();
    manager.wsServer.process = null;
  };
  manager.wsServer.start = async () => {
    wsStarted = true;
  };
  manager.wsServer.isAvailable = () => false;

  manager.cohereOnnxServer = new CohereOnnxServer({
    availabilityCheck: () => true,
    forkWorker: async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 4242,
        kill() {
          this.emit("exit", 0);
        },
      });
      const port = Object.assign(new EventEmitter(), {
        close() {},
        postMessage(msg, ports = []) {
          // MessagePortMain rejects non-port entries in the second argument.
          assert.equal(ports.length, 0);
          if (msg.method === "load") {
            cohereStartArgs = msg.payload;
            setImmediate(() =>
              port.emit("message", { data: { id: msg.id, result: { ok: true } } })
            );
          } else if (msg.method === "transcribe") {
            cohereTranscribeArgs = msg.payload;
            setImmediate(() =>
              port.emit("message", {
                data: { id: msg.id, result: { text: "Transcribed via ORT" } },
              })
            );
          }
        },
      });
      return { child, port };
    },
  });
  manager.isModelDownloaded = () => true;

  assert.equal(manager.isAvailable("offline", "cohere-transcribe-2.0-nano"), true);

  const result = await manager.transcribe(makePcm16Wav(), {
    modelName: "cohere-transcribe-2.0-nano",
    language: "es",
  });

  assert.equal(result.text, "Transcribed via ORT");
  assert.equal(wsStopped, true);
  assert.equal(wsStarted, false);
  assert.ok(cohereStartArgs.modelDir.endsWith("cohere-transcribe-2.0-nano"));
  assert.equal(cohereTranscribeArgs.language, "es");
  assert.equal(cohereTranscribeArgs.transcriptMode, "clean");
  assert.equal(manager.getServerStatus().backend, "onnx-runtime");

  await manager.stopServer();
  assert.equal(manager.getServerStatus().running, false);
  assert.equal(manager.cohereOnnxServer.stoppingPromise, null);
});

test("CohereOnnxServer restarts cleanly after cold stop, idle unload, and concurrent async teardown", async () => {
  let spawnCount = 0;
  let exitDelayMs = 0;
  let loadDelayMs = 0;

  const server = new CohereOnnxServer({
    availabilityCheck: () => true,
    forkWorker: async () => {
      const workerId = ++spawnCount;
      const child = Object.assign(new EventEmitter(), {
        pid: 5000 + workerId,
        kill() {
          if (exitDelayMs > 0) {
            setTimeout(() => this.emit("exit", 0), exitDelayMs);
          } else {
            this.emit("exit", 0);
          }
          return true;
        },
      });
      const port = Object.assign(new EventEmitter(), {
        close() {},
        postMessage(msg) {
          const reply = () => {
            if (msg.method === "load") {
              port.emit("message", { data: { id: msg.id, result: { ok: true } } });
            } else if (msg.method === "transcribe") {
              port.emit("message", {
                data: { id: msg.id, result: { text: `worker-${workerId}` } },
              });
            }
          };
          if (msg.method === "load" && loadDelayMs > 0) {
            setTimeout(reply, loadDelayMs).unref?.();
          } else {
            setImmediate(reply);
          }
        },
      });
      return { child, port };
    },
  });

  // 1. Cold stop before any worker ever started (e.g. startup sync on Cloud/Whisper -> switch to Cohere).
  await server.stop();
  assert.equal(server.stoppingPromise, null);

  await server.start("cohere-transcribe-2.0-nano", "/tmp/cohere-nano");
  assert.equal(spawnCount, 1);
  const first = await server.transcribe(new Float32Array(1600));
  assert.equal(first.text, "worker-1");

  // 2. Idle unload / explicit stop followed by cold start on next dictation (#3789, #3798).
  await server.stop();
  assert.equal(server.stoppingPromise, null);
  assert.equal(server.getStatus().running, false);

  await server.start("cohere-transcribe-2.0-nano", "/tmp/cohere-nano");
  assert.equal(spawnCount, 2);
  const second = await server.transcribe(new Float32Array(1600));
  assert.equal(second.text, "worker-2");

  // 3. Immediate restart while previous worker is still asynchronously exiting.
  exitDelayMs = 20;
  const stopping = server.stop();
  assert.notEqual(server.stoppingPromise, null);
  const restarting = server.start("cohere-transcribe-2.0-nano", "/tmp/cohere-nano");
  await Promise.all([stopping, restarting]);

  assert.equal(server.stoppingPromise, null);
  assert.equal(spawnCount, 3);
  const third = await server.transcribe(new Float32Array(1600));
  assert.equal(third.text, "worker-3");

  exitDelayMs = 0;
  await server.stop();

  // 4. Stop during in-flight model load tracks worker exit and never joins the aborted startup.
  loadDelayMs = 40;
  exitDelayMs = 20;
  const abortedStart = server.start("cohere-transcribe-2.0-nano", "/tmp/cohere-nano");
  await new Promise((resolve) => setImmediate(resolve));
  const stopDuringLoad = server.stop();
  loadDelayMs = 0;
  const freshStart = server.start("cohere-transcribe-2.0-nano", "/tmp/cohere-nano");
  await assert.rejects(abortedStart, /stopped|cancelled/i);
  await Promise.all([stopDuringLoad, freshStart]);

  assert.equal(server.stoppingPromise, null);
  assert.equal(spawnCount, 5);
  const fourth = await server.transcribe(new Float32Array(1600));
  assert.equal(fourth.text, "worker-5");

  exitDelayMs = 0;
  await server.stop();
});

test("parseCohereOnnxManifest unwraps config.json onnx_bundle manifests", () => {
  const validFiles = Object.fromEntries(
    bundleFiles.map((name) => [
      name,
      {
        asset: name,
        encoding: "raw",
        bytes: 16,
        sha256: "a".repeat(64),
        asset_bytes: 16,
        asset_sha256: "a".repeat(64),
      },
    ])
  );
  const configWrapped = {
    model_type: "cohere_asr_v2",
    decoder_config: { num_hidden_layers: 8, num_key_value_heads: 4, head_dim: 128 },
    onnx_bundle: {
      schema_version: 1,
      architecture: "encoder-cached-decoder",
      storage_block_bytes: 1048576,
      eos_token_id: 3,
      max_length: 512,
      prompts: { auto: { clean: [13764, 7, 4, 5, 222, 21] } },
      files: validFiles,
    },
  };
  const { manifest, entries } = parseCohereOnnxManifest(JSON.stringify(configWrapped));
  assert.equal(entries.length, bundleFiles.length);
  assert.equal(manifest.decoder_config.num_hidden_layers, 8);
});

test("createCohereOnnxRunner discovers 8-layer 2B decoder from inputMetadata and tunes ORT session options", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "cohere-2b-runner-"));
  try {
    const configManifest = {
      model_type: "cohere_asr_v2",
      decoder_config: { num_hidden_layers: 8, num_key_value_heads: 4, head_dim: 128 },
      onnx_bundle: {
        schema_version: 1,
        architecture: "encoder-cached-decoder",
        window_size: 400,
        hop_size: 160,
        feature_bins: 128,
        preemphasis: 0.97,
        max_chunk_samples: 560000,
        eos_token_id: 3,
        max_length: 32,
        prompts: { auto: { clean: [100, 102] } },
        source: { repository: "CohereLabs/cohere-transcribe-2.0" },
      },
    };
    await fsp.writeFile(path.join(dir, "manifest.json"), JSON.stringify(configManifest));
    await fsp.writeFile(path.join(dir, "frontend.f32"), Buffer.alloc((400 + 128 * 257) * 4));
    await fsp.writeFile(
      path.join(dir, "tokenizer.json"),
      JSON.stringify({
        model: { vocab: { "▁marhaba": 10, "▁world": 11 } },
        added_tokens: [{ id: 3, content: "<|endoftext|>", special: true }],
      })
    );

    const createdTensors = [];
    class FakeTensor {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
        this.disposed = false;
        createdTensors.push(this);
      }
      dispose() {
        this.disposed = true;
      }
    }

    const sessionOptionsByStage = {};
    const seenDecoderSelfLayers = new Set();
    const outputSequence = [10, 11, 3];
    let decodeCall = 0;

    const fakeOrt = {
      Tensor: FakeTensor,
      InferenceSession: {
        async create(modelPath, options) {
          if (modelPath.endsWith(path.join("encoder", "model.onnx"))) {
            sessionOptionsByStage.encoder = options;
            return {
              async run() {
                return {
                  last_hidden_state: new FakeTensor(
                    "float32",
                    new Float32Array(1280),
                    [1, 1, 1280]
                  ),
                  "output.attention_mask": new FakeTensor("int32", new Int32Array([1]), [1, 1]),
                };
              },
              async release() {},
            };
          }
          if (modelPath.endsWith(path.join("cache_init", "model.onnx"))) {
            sessionOptionsByStage.cache_init = options;
            return {
              async run() {
                const out = {};
                for (let l = 0; l < 8; l++) {
                  out[`cache.cross_attention_cache.layers.${l}.keys`] = new FakeTensor(
                    "float32",
                    new Float32Array(1),
                    [1, 8, 1, 128]
                  );
                  out[`cache.cross_attention_cache.layers.${l}.values`] = new FakeTensor(
                    "float32",
                    new Float32Array(1),
                    [1, 8, 1, 128]
                  );
                }
                return out;
              },
              async release() {},
            };
          }
          sessionOptionsByStage.decoder = options;
          const inputMetadata = [];
          for (let l = 0; l < 8; l++) {
            inputMetadata.push(
              {
                name: `input.cache.self_attention_cache.layers.${l}.keys`,
                shape: [1, "4", "s12", "128"],
              },
              {
                name: `input.cache.self_attention_cache.layers.${l}.values`,
                shape: [1, "4", "s12", "128"],
              }
            );
          }
          return {
            inputMetadata,
            async run(feeds) {
              for (const key of Object.keys(feeds)) {
                const match = /^input\.cache\.self_attention_cache\.layers\.(\d+)\.keys$/.exec(key);
                if (match) seenDecoderSelfLayers.add(Number(match[1]));
              }
              const logits = new Float32Array(20);
              const nextToken = decodeCall >= 1 ? (outputSequence[decodeCall - 1] ?? 3) : 0;
              decodeCall++;
              logits[nextToken] = 10;
              const out = { logits: new FakeTensor("float32", logits, [1, 1, 20]) };
              for (let l = 0; l < 8; l++) {
                out[`output.cache.self_attention_cache.layers.${l}.keys`] = new FakeTensor(
                  "float32",
                  new Float32Array(1),
                  [1, 4, decodeCall, 128]
                );
                out[`output.cache.self_attention_cache.layers.${l}.values`] = new FakeTensor(
                  "float32",
                  new Float32Array(1),
                  [1, 4, decodeCall, 128]
                );
              }
              return out;
            },
            async release() {},
          };
        },
      },
    };

    const runner = createCohereOnnxRunner(() => fakeOrt);
    await runner.load({ modelDir: dir });
    assert.equal(decodeCall, 2, "load() warms the 8-layer decoder across two prompt steps");
    decodeCall = 0;

    assert.equal(sessionOptionsByStage.encoder.graphOptimizationLevel, "basic");
    assert.equal(sessionOptionsByStage.encoder.enableCpuMemArena, false);
    assert.equal(sessionOptionsByStage.cache_init.graphOptimizationLevel, "basic");
    assert.equal(sessionOptionsByStage.cache_init.enableCpuMemArena, false);
    assert.equal(sessionOptionsByStage.decoder.graphOptimizationLevel, "basic");
    assert.equal(sessionOptionsByStage.decoder.enableCpuMemArena, true);

    const samples = new Float32Array(1600).fill(0.1);
    const result = await runner.transcribe({
      samplesBuffer: samples.buffer,
      language: "auto",
      transcriptMode: "clean",
    });
    assert.equal(result.text, "marhaba world");
    assert.deepEqual(
      [...seenDecoderSelfLayers].sort((a, b) => a - b),
      [0, 1, 2, 3, 4, 5, 6, 7]
    );
    assert.equal(
      createdTensors.every((t) => t.disposed),
      true
    );

    await runner.unload();
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});
