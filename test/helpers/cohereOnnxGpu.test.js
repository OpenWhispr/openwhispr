const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createDirectMlSession,
  createPatchedSession,
} = require("../../src/workers/cohereDirectMlSession");
const {
  resolveSelfAttentionCacheSpec,
  buildSessionOptions,
} = require("../../src/workers/cohereOnnxWorker");
const CohereOnnxServer = require("../../src/helpers/cohereOnnxServer");
const { buildOnnxWorkerSpawnEnv } = CohereOnnxServer;
const ParakeetManager = require("../../src/helpers/parakeet");

test("DirectML applies a verified graph patch in memory and resolves weights by the original path", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cohere-dml-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "model.onnx");
  // AttributeProto encoding of name="allowzero", i=1, type=INT.
  const source = Buffer.from("0a09616c6c6f777a65726f1801a00102", "hex");
  const corrected = Buffer.from("0a09616c6c6f777a65726f1800a00102", "hex");
  const hash = (buffer) => createHash("sha256").update(buffer).digest("hex");
  const patch = { offsets: [12], sha256: hash(corrected) };
  fs.writeFileSync(file, source);
  const calls = [];
  const ort = { InferenceSession: { create: (...args) => calls.push(args) } };
  const options = { executionProviders: [{ name: "dml", deviceId: 0 }] };
  await createPatchedSession(ort, file, options, hash(source), patch);
  assert.deepEqual(calls[0], [
    corrected,
    { ...options, extra: { session: { model_external_initializers_file_folder_path: dir } } },
  ]);
  assert.deepEqual(fs.readFileSync(file), source);
  await assert.rejects(
    createPatchedSession(ort, file, options, hash(corrected), patch),
    /checksum/
  );
  await assert.rejects(
    createPatchedSession(ort, file, options, hash(source), { ...patch, offsets: [] }),
    /Invalid Cohere DirectML reshape patch/
  );
  await createDirectMlSession(ort, file, options, hash(source));
  assert.deepEqual(calls.slice(1), [[file, options]]);
});

function makeFakeWorkerFactory(handler) {
  const spawns = [];
  const forkWorker = async (_script, opts) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => {
      child.killed = true;
    };
    const port = new EventEmitter();
    port.closed = false;
    port.close = () => {
      port.closed = true;
    };
    port.postMessage = (msg) => {
      setImmediate(async () => {
        try {
          const result = await handler(msg, { child, port, opts, spawnIndex: spawns.length - 1 });
          if (!port.closed) port.emit("message", { data: { id: msg.id, result } });
        } catch (err) {
          if (!port.closed) {
            port.emit("message", { data: { id: msg.id, error: { message: err.message } } });
          }
        }
      });
    };
    spawns.push({ opts, child, port });
    return { child, port };
  };
  return { forkWorker, spawns };
}

test("resolveSelfAttentionCacheSpec reads 4-layer (Nano) and 8-layer (2B) self KV cache metadata", () => {
  const makeMeta = (layers, heads, dim) => {
    const meta = [];
    for (let i = 0; i < layers; i++) {
      meta.push({
        name: `input.cache.self_attention_cache.layers.${i}.keys`,
        isTensor: true,
        shape: ["batch", heads, "past", dim],
      });
      meta.push({
        name: `input.cache.self_attention_cache.layers.${i}.values`,
        isTensor: true,
        shape: ["batch", heads, "past", dim],
      });
      meta.push({
        name: `input.cache.cross_attention_cache.layers.${i}.keys`,
        isTensor: true,
        shape: ["batch", heads, "enc", dim],
      });
    }
    return { inputMetadata: meta };
  };

  assert.deepEqual(resolveSelfAttentionCacheSpec(makeMeta(4, 4, 128), {}), {
    numDecoderLayers: 4,
    selfKvHeads: 4,
    headDim: 128,
  });
  assert.deepEqual(resolveSelfAttentionCacheSpec(makeMeta(8, 8, 128), {}), {
    numDecoderLayers: 8,
    selfKvHeads: 8,
    headDim: 128,
  });
  // Fallback when mock session has no inputMetadata
  assert.deepEqual(resolveSelfAttentionCacheSpec({}, {}), {
    numDecoderLayers: 4,
    selfKvHeads: 4,
    headDim: 128,
  });
});

test("buildSessionOptions configures cuda, dml, and cpu execution providers", () => {
  const cuda = buildSessionOptions("cuda", {
    source: { repository: "CohereLabs/cohere-transcribe-2.0" },
  });
  assert.deepEqual(cuda.executionProviders, [{ name: "cuda", deviceId: 0 }]);
  assert.equal(cuda.graphOptimizationLevel, "basic");

  const cudaNano = buildSessionOptions("cuda", {
    source: { repository: "CohereLabs/cohere-transcribe-2.0-nano" },
  });
  assert.equal(cudaNano.graphOptimizationLevel, "all");

  const dml = buildSessionOptions("dml");
  assert.deepEqual(dml.executionProviders, [{ name: "dml", deviceId: 0 }]);
  assert.equal(dml.enableMemPattern, false);
  assert.equal(dml.executionMode, "sequential");

  const cpu = buildSessionOptions("cpu");
  assert.deepEqual(cpu.executionProviders, ["cpu"]);
});
test("buildOnnxWorkerSpawnEnv sets LD_LIBRARY_PATH on Linux and CUDA device vars", () => {
  const linuxEnv = buildOnnxWorkerSpawnEnv({
    cudaLibDir: "/opt/onnx-cuda",
    gpuUuid: "GPU-1234",
    platform: "linux",
    baseEnv: { LD_LIBRARY_PATH: "/usr/lib" },
  });
  assert.equal(linuxEnv.LD_LIBRARY_PATH, "/opt/onnx-cuda:/usr/lib");
  assert.equal(linuxEnv.CUDA_DEVICE_ORDER, "PCI_BUS_ID");
  assert.equal(linuxEnv.CUDA_VISIBLE_DEVICES, "GPU-1234");

  const winEnv = buildOnnxWorkerSpawnEnv({
    cudaLibDir: "C:\\ignored",
    gpuUuid: null,
    platform: "win32",
    baseEnv: {},
  });
  assert.equal(winEnv.LD_LIBRARY_PATH, undefined);
  assert.equal(winEnv.CUDA_DEVICE_ORDER, "PCI_BUS_ID");
});

test("CohereOnnxServer falls back to CPU on GPU load failure and reports status & fallback event", async () => {
  const loads = [];
  const { forkWorker, spawns } = makeFakeWorkerFactory(async (msg, { child }) => {
    if (msg.method === "load") {
      loads.push(msg.payload.provider);
      if (msg.payload.provider === "cuda") {
        child.stderr.emit("data", "CUDA error: out of memory allocating 4096MB\n");
        throw new Error("CUDA failure");
      }
      return { ok: true, provider: msg.payload.provider };
    }
    return { text: "hello world" };
  });

  const server = new CohereOnnxServer({ availabilityCheck: () => true, forkWorker });
  const fallbacks = [];
  server.on("onnx-gpu-fallback", (e) => fallbacks.push(e));

  await server.start("cohere-transcribe-2.0", "/models/2b", {
    provider: "cuda",
    cudaLibDir: "/bin/onnx-cuda",
    gpuUuid: "GPU-aaa",
  });

  assert.deepEqual(loads, ["cuda", "cpu"]);
  assert.equal(spawns.length, 2, "CPU fallback spawns a clean worker without CUDA env");
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].backend, "cuda");
  assert.equal(fallbacks[0].fallbackBackend, "cpu");
  assert.equal(fallbacks[0].proven, false);
  assert.match(fallbacks[0].reason, /out of memory/i);

  const status = server.getStatus();
  assert.equal(status.running, true);
  assert.equal(status.gpuAccelerated, false);
  assert.equal(status.gpuBackend, null);

  await server.stop();
});

test("stopping Nano permits a fresh DirectML worker for 2B in the same app session", async () => {
  const { forkWorker, spawns } = makeFakeWorkerFactory(async (msg) => {
    if (msg.method === "load") return { ok: true, provider: msg.payload.provider };
    return { text: "second model" };
  });
  const server = new CohereOnnxServer({ availabilityCheck: () => true, forkWorker });
  try {
    await server.start("cohere-transcribe-2.0-nano", "/models/nano", { provider: "dml" });
    await server.stop();
    assert.ok(!server.stoppingPromise, "a completed stop cannot block the next model load");
    await server.start("cohere-transcribe-2.0", "/models/2b", { provider: "dml" });
    assert.equal(server.getStatus().gpuBackend, "dml");
    assert.equal(spawns.length, 2);
    assert.equal(spawns[0].child.killed, true);
  } finally {
    await server.stop();
  }
});

test("CohereOnnxServer tracks proven GPU transcriptions, respawns on gpuUuid change, and retries on CPU on runtime crash", async () => {
  let failNextGpuTranscribe = false;
  const { forkWorker, spawns } = makeFakeWorkerFactory(async (msg) => {
    if (msg.method === "load") return { ok: true, provider: msg.payload.provider };
    if (msg.method === "transcribe") {
      if (failNextGpuTranscribe) {
        failNextGpuTranscribe = false;
        throw new Error("CUDNN_STATUS_EXECUTION_FAILED");
      }
      return { text: "transcribed" };
    }
    return {};
  });

  const server = new CohereOnnxServer({ availabilityCheck: () => true, forkWorker });
  const fallbacks = [];
  server.on("onnx-gpu-fallback", (e) => fallbacks.push(e));

  await server.start("cohere-transcribe-2.0-nano", "/models/nano", {
    provider: "cuda",
    cudaLibDir: "/bin/onnx-cuda",
    gpuUuid: "GPU-1",
  });
  assert.equal(server.getStatus().gpuAccelerated, true);
  assert.equal(server.getStatus().gpuBackend, "cuda");

  const samples = Buffer.alloc(16000 * 4);
  const first = await server.transcribe(samples, 16000);
  assert.equal(first.text, "transcribed");

  // Runtime failure after a proven GPU transcription falls back to CPU with proven: true
  failNextGpuTranscribe = true;
  const second = await server.transcribe(samples, 16000);
  assert.equal(second.text, "transcribed");
  assert.equal(fallbacks.length, 1);
  assert.equal(fallbacks[0].proven, true);
  assert.match(fallbacks[0].reason, /CUDNN_STATUS_EXECUTION_FAILED/);

  // Changing gpuUuid respawns worker
  const spawnsBefore = spawns.length;
  server.forgetGpuProofs("cuda");
  await server.start("cohere-transcribe-2.0-nano", "/models/nano", {
    provider: "cuda",
    cudaLibDir: "/bin/onnx-cuda",
    gpuUuid: "GPU-2",
  });
  assert.equal(spawns.length, spawnsBefore + 1);
  assert.equal(spawns[spawns.length - 1].opts.gpuUuid, "GPU-2");

  await server.stop();
});

test("ParakeetManager resolves ONNX GPU options and pack-in-use for Linux CUDA and Windows DirectML", (t) => {
  const saved = {
    ONNX_CUDA_ENABLED: process.env.ONNX_CUDA_ENABLED,
    ONNX_DML_ENABLED: process.env.ONNX_DML_ENABLED,
    ONNX_GPU_FAILED: process.env.ONNX_GPU_FAILED,
    TRANSCRIPTION_GPU_UUID: process.env.TRANSCRIPTION_GPU_UUID,
  };
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  delete process.env.ONNX_CUDA_ENABLED;
  delete process.env.ONNX_DML_ENABLED;
  delete process.env.ONNX_GPU_FAILED;
  process.env.TRANSCRIPTION_GPU_UUID = "GPU-xyz";

  const pm = new ParakeetManager();
  pm.setOnnxGpuManager({
    getCudaLibDir: () => "/userData/bin/onnx-cuda",
    isDownloaded: () => true,
    isDirectMlBundled: () => false,
  });
  assert.deepEqual(pm.resolveOnnxGpuStartOptions(), {
    provider: "cuda",
    cudaLibDir: "/userData/bin/onnx-cuda",
    gpuUuid: "GPU-xyz",
  });
  assert.equal(pm.resolveOnnxGpuPackInUse(), "cuda");

  // Recorded failure drops to CPU while keeping packInUse = "cuda" so Retry shows
  process.env.ONNX_GPU_FAILED = "cuda";
  assert.equal(pm.resolveOnnxGpuStartOptions().provider, "cpu");
  assert.equal(pm.resolveOnnxGpuPackInUse(), "cuda");

  // Opt-out via ONNX_CUDA_ENABLED=false clears packInUse
  process.env.ONNX_CUDA_ENABLED = "false";
  assert.equal(pm.resolveOnnxGpuPackInUse(), null);

  // Windows DirectML opt-in
  delete process.env.ONNX_GPU_FAILED;
  pm.setOnnxGpuManager({
    getCudaLibDir: () => null,
    isDownloaded: () => false,
    isDirectMlBundled: () => true,
  });
  assert.equal(pm.resolveOnnxGpuStartOptions().provider, "cpu", "DirectML is opt-in");
  process.env.ONNX_DML_ENABLED = "true";
  assert.deepEqual(pm.resolveOnnxGpuStartOptions(), {
    provider: "dml",
    cudaLibDir: null,
    gpuUuid: null,
  });
  assert.equal(pm.resolveOnnxGpuPackInUse(), "dml");
});

test("CohereOnnxServer emits gpu-status-changed on start/fallback/stop and selectively forgets GPU proofs", async () => {
  const { forkWorker } = makeFakeWorkerFactory(async (msg) => {
    if (msg.method === "load") return { ok: true, provider: msg.payload.provider };
    return { text: "ok" };
  });
  const server = new CohereOnnxServer({ availabilityCheck: () => true, forkWorker });
  const statusEvents = [];
  server.on("gpu-status-changed", (s) => statusEvents.push(s));

  await server.start("cohere-transcribe-2.0", "/models/2b", {
    provider: "cuda",
    cudaLibDir: "/bin/onnx-cuda",
    gpuUuid: "GPU-1",
  });
  server._startedGpuKeys.add("dml||/models/2b");
  server.forgetGpuProofs("cuda");
  assert.equal(
    [...server._startedGpuKeys].some((k) => k.startsWith("cuda|")),
    false
  );
  assert.equal(server._startedGpuKeys.has("dml||/models/2b"), true);

  await server.stop();
  assert.equal(statusEvents.length, 2);
  assert.equal(statusEvents[0].gpuAccelerated, true);
  assert.equal(statusEvents[0].gpuBackend, "cuda");
  assert.equal(statusEvents[1].running, false);
  assert.equal(statusEvents[1].gpuAccelerated, false);
});

test("ParakeetServerManager.startServer forwards resolved ONNX GPU options to CohereOnnxServer", async () => {
  const ParakeetServerManager = require("../../src/helpers/parakeetServer");
  const psm = new ParakeetServerManager();
  const received = [];
  psm.getModelsDir = () => "/models";
  psm.isModelDownloaded = () => true;
  psm.cohereOnnxServer.isAvailable = () => true;
  psm.cohereOnnxServer.start = async (modelName, modelDir, opts) => {
    received.push({ modelName, modelDir, opts });
    return true;
  };
  psm.setOnnxGpuOptionsResolver(() => ({
    provider: "cuda",
    cudaLibDir: "/userData/bin/onnx-cuda",
    gpuUuid: "GPU-rtx",
  }));

  const res = await psm.startServer("cohere-transcribe-2.0");
  assert.deepEqual(res, { success: true, port: null, backend: "onnx-runtime" });
  assert.deepEqual(received, [
    {
      modelName: "cohere-transcribe-2.0",
      modelDir: path.join("/models", "cohere-transcribe-2.0"),
      opts: {
        provider: "cuda",
        cudaLibDir: "/userData/bin/onnx-cuda",
        gpuUuid: "GPU-rtx",
      },
    },
  ]);
});

test("bundled model registry ships cohere-transcribe-2.0 (2B) and Nano for ONNX GPU acceleration", () => {
  const reg = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, "../../src/models/modelRegistryData.json"), "utf8")
  );
  const twoB = reg.parakeetModels["cohere-transcribe-2.0"];
  const nano = reg.parakeetModels["cohere-transcribe-2.0-nano"];
  assert.ok(twoB, "cohere-transcribe-2.0 must exist in bundled registry");
  assert.equal(twoB.modelType, "cohere-transcribe-v2");
  assert.ok(nano, "cohere-transcribe-2.0-nano must exist in bundled registry");
  assert.equal(nano.modelType, "cohere-transcribe-v2");
});
