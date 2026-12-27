const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");
const Module = require("module");

const {
  isAppleSiliconMac,
  getCoreMlModelSpec,
  getCoreMlModelDir,
  isCoreMlBundleDownloaded,
} = require("../../src/helpers/parakeetCoreMlCatalog");

function loadWithElectronStub(modulePath) {
  const realLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return {
        app: {
          getPath: () => os.tmpdir(),
          isPackaged: false,
        },
      };
    }
    return realLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve(modulePath);
    delete require.cache[resolved];
    return require(modulePath);
  } finally {
    Module._load = realLoad;
  }
}

test("isAppleSiliconMac only enables CoreML on darwin-arm64 with macOS 14+ (Darwin 23+)", () => {
  assert.equal(isAppleSiliconMac("darwin", "arm64"), true);
  assert.equal(isAppleSiliconMac("darwin", "arm64", "23.0.0"), true);
  assert.equal(isAppleSiliconMac("darwin", "arm64", "24.5.0"), true);
  assert.equal(isAppleSiliconMac("darwin", "arm64", "22.6.0"), false);
  assert.equal(isAppleSiliconMac("darwin", "arm64", "21.6.0"), false);
  assert.equal(isAppleSiliconMac("darwin", "x64"), false);
  assert.equal(isAppleSiliconMac("win32", "x64"), false);
  assert.equal(isAppleSiliconMac("win32", "arm64"), false);
  assert.equal(isAppleSiliconMac("linux", "x64"), false);
  assert.equal(isAppleSiliconMac("linux", "arm64"), false);
});

test("CoreML catalog covers Ribbon 1, Parakeet Unified EN, Parakeet v3, Orukeet, and Parakeet 110M, and excludes non-CoreML models", () => {
  const ribbon1 = getCoreMlModelSpec("openwhispr-ribbon-1");
  assert.equal(ribbon1.kind, "zip");
  assert.equal(ribbon1.version, "v3");
  assert.equal(ribbon1.precision, "int8");
  assert.match(ribbon1.sha256, /^[a-f0-9]{64}$/);
  assert.ok(ribbon1.requiredEntries.includes("Encoder.mlmodelc"));
  assert.ok(ribbon1.requiredEntries.includes("JointDecisionv3.mlmodelc"));
  assert.ok(ribbon1.requiredEntries.includes("parakeet_vocab.json"));

  const unified = getCoreMlModelSpec("parakeet-unified-en-0.6b");
  assert.equal(unified.kind, "hf-tree");
  assert.equal(unified.version, "unified");
  assert.equal(unified.precision, "int8");
  assert.ok(unified.requiredEntries.includes("parakeet_unified_encoder_int8.mlmodelc"));
  assert.ok(unified.requiredEntries.includes("vocab.json"));

  const v3 = getCoreMlModelSpec("parakeet-tdt-0.6b-v3");
  assert.equal(v3.kind, "hf-tree");
  assert.equal(v3.version, "v3");
  assert.ok(v3.requiredEntries.includes("Encoder.mlmodelc"));

  const orukeet = getCoreMlModelSpec("orukeet-v0.1.0");
  assert.equal(orukeet.kind, "zip");
  assert.equal(orukeet.version, "v3");
  assert.match(orukeet.sha256, /^[a-f0-9]{64}$/);

  const m110 = getCoreMlModelSpec("parakeet-tdt-110m-en");
  assert.equal(m110.kind, "hf-tree");
  assert.equal(m110.version, "tdt110m");

  assert.equal(getCoreMlModelSpec("cohere-transcribe-03-2026"), null);
  assert.equal(getCoreMlModelSpec("nemotron-speech-streaming-en-0.6b"), null);
});

test("isCoreMlBundleDownloaded checks all required .mlmodelc bundles and vocab file", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-bundle-"));
  try {
    const spec = getCoreMlModelSpec("orukeet-v0.1.0");
    assert.equal(isCoreMlBundleDownloaded("orukeet-v0.1.0", tmpDir), false);

    const coreMlDir = getCoreMlModelDir(tmpDir);
    fs.mkdirSync(coreMlDir, { recursive: true });
    for (const entry of spec.requiredEntries.slice(0, -1)) {
      fs.mkdirSync(path.join(coreMlDir, entry));
    }
    // Missing last entry -> still false
    assert.equal(isCoreMlBundleDownloaded("orukeet-v0.1.0", tmpDir), false);

    fs.writeFileSync(path.join(coreMlDir, spec.requiredEntries.at(-1)), "{}");
    assert.equal(isCoreMlBundleDownloaded("orukeet-v0.1.0", tmpDir), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ParakeetCoreMlServer HTTP client sends raw Float32 PCM and parses response", async () => {
  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  let receivedBytes = 0;
  let receivedUrl = "";

  const stub = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", engine: "coreml-ane" }));
      return;
    }
    if (req.method === "POST" && req.url.startsWith("/transcribe")) {
      receivedUrl = req.url;
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        receivedBytes = Buffer.concat(chunks).length;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "hello from coreml ane", processingMs: 42 }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const { port } = stub.address();

  try {
    const server = new ParakeetCoreMlServer();
    server.port = port;
    server.ready = true;

    assert.equal(await server._checkHealth(), true);

    const pcm = Buffer.alloc(16000 * 4);
    const result = await server.transcribe(pcm, 16000, { language: "en" });
    assert.equal(receivedUrl, "/transcribe?language=en");
    assert.equal(receivedBytes, pcm.length);
    assert.equal(result.text, "hello from coreml ane");
    assert.equal(result.elapsed, 42);
  } finally {
    stub.close();
  }
});

test("ParakeetServerManager routes to CoreML on arm64 when bundle exists and falls back to sherpa-onnx otherwise", async () => {
  const ParakeetServerManager = loadWithElectronStub("../../src/helpers/parakeetServer.js");
  const modelsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-parakeet-route-"));

  try {
    const manager = new ParakeetServerManager();
    manager.getModelsDir = () => modelsRoot;

    const calls = [];
    manager.coreMlServer.isAvailable = () => true;
    manager.coreMlServer.start = async (modelName, dir) => {
      calls.push({ backend: "coreml", modelName, dir });
      manager.coreMlServer.ready = true;
      manager.coreMlServer.port = 6030;
    };
    manager.coreMlServer.stop = async () => {
      manager.coreMlServer.ready = false;
      manager.coreMlServer.process = null;
    };
    manager.wsServer.isAvailable = () => true;
    manager.wsServer.start = async (modelName, dir) => {
      calls.push({ backend: "ws", modelName, dir });
      manager.wsServer.ready = true;
      manager.wsServer.port = 6006;
    };
    manager.wsServer.stop = async () => {
      manager.wsServer.ready = false;
      manager.wsServer.process = null;
    };

    // 1) Existing ONNX-only install on disk -> must route to sherpa-onnx (ws)
    const onnxDir = path.join(modelsRoot, "orukeet-v0.1.0");
    fs.mkdirSync(onnxDir, { recursive: true });
    for (const f of ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) {
      fs.writeFileSync(path.join(onnxDir, f), "stub");
    }
    assert.equal(manager.isModelDownloaded("orukeet-v0.1.0"), true);
    assert.equal(manager.shouldUseCoreMl("orukeet-v0.1.0"), false);

    const wsStart = await manager.startServer("orukeet-v0.1.0");
    assert.equal(wsStart.success, true);
    assert.equal(calls.at(-1).backend, "ws");

    // 2) CoreML bundle installed -> on darwin-arm64 routes to CoreML/ANE
    const coreMlDir = getCoreMlModelDir(onnxDir);
    fs.mkdirSync(coreMlDir, { recursive: true });
    for (const entry of getCoreMlModelSpec("orukeet-v0.1.0").requiredEntries) {
      fs.writeFileSync(path.join(coreMlDir, entry), "stub");
    }
    if (isAppleSiliconMac()) {
      assert.equal(manager.shouldUseCoreMl("orukeet-v0.1.0"), true);
      const coreStart = await manager.startServer("orukeet-v0.1.0");
      assert.equal(coreStart.success, true);
      assert.equal(coreStart.backend, "coreml-ane");
      assert.equal(calls.at(-1).backend, "coreml");
    }
  } finally {
    fs.rmSync(modelsRoot, { recursive: true, force: true });
  }
});

test(
  "ParakeetCoreMlServer spawns, transcribes, reports status, and stops cleanly with PID file cleanup",
  { skip: process.platform === "win32" && "spawns a script stand-in for a macOS binary" },
  async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-lifecycle-"));
    const fakeBin = path.join(tmpDir, "fake-parakeet-coreml");
    const fakeModelDir = path.join(tmpDir, "coreml");
    fs.mkdirSync(fakeModelDir, { recursive: true });

    const script = `#!/usr/bin/env node
const http = require("http");
const portIdx = process.argv.indexOf("--port");
const port = Number(process.argv[portIdx + 1]);
const server = http.createServer((req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", engine: "coreml-ane" }));
    return;
  }
  if (req.method === "POST" && req.url.startsWith("/transcribe")) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "lifecycle ok", processingMs: 12 }));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(port, "127.0.0.1", () => {
  process.stderr.write("Listening on: 127.0.0.1:" + port + "\\n");
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`;
    fs.writeFileSync(fakeBin, script, { mode: 0o755 });

    const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
    const server = new ParakeetCoreMlServer();
    server.getBinaryPath = () => fakeBin;

    try {
      await server.start("orukeet-v0.1.0", fakeModelDir);
      const status = server.getStatus();
      assert.equal(status.running, true);
      assert.equal(status.starting, false);
      assert.equal(status.modelName, "orukeet-v0.1.0");
      assert.equal(status.backend, "coreml-ane");

      const result = await server.transcribe(Buffer.alloc(16000 * 4), 16000);
      assert.equal(result.text, "lifecycle ok");
      assert.equal(result.elapsed, 12);

      await server.stop();
      assert.equal(server.getStatus().running, false);
      assert.equal(server.process, null);
    } finally {
      await server.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

function makeFakeCoreMlServer(t) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-coreml-owner-"));
  const scriptPath = path.join(tmpDir, "stand-in.js");
  const fakeBin = path.join(tmpDir, "fake-parakeet-coreml");
  const fakeModelDir = path.join(tmpDir, "coreml");
  fs.mkdirSync(fakeModelDir, { recursive: true });

  fs.writeFileSync(
    scriptPath,
    `const http = require("http");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
const server = http.createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ status: "ok" }));
});
server.listen(port, "127.0.0.1", () => {
  process.stderr.write("Listening on: 127.0.0.1:" + port + "\\n");
});
process.on("SIGTERM", () => server.close(() => process.exit(0)));
`
  );
  fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, {
    mode: 0o755,
  });

  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  const server = new ParakeetCoreMlServer();
  server.getBinaryPath = () => fakeBin;
  t.after(async () => {
    await server.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { server, fakeModelDir };
}

test("ParakeetCoreMlServer health check disables connection pooling (agent: false)", async () => {
  const seenOptions = [];
  const realLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return { app: { getPath: () => os.tmpdir(), isPackaged: false } };
    }
    if (request === "http") {
      return {
        ...realLoad.call(this, request, parent, isMain),
        get(options, cb) {
          seenOptions.push(options);
          const EventEmitter = require("events");
          const req = new EventEmitter();
          req.destroy = () => {};
          queueMicrotask(() => cb({ statusCode: 200, resume() {} }));
          return req;
        },
      };
    }
    return realLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve("../../src/helpers/parakeetCoreMlServer.js");
    delete require.cache[resolved];
    const ParakeetCoreMlServer = require(resolved);
    const server = new ParakeetCoreMlServer();
    server.port = 6030;
    assert.equal(await server._checkHealth(), true);
    assert.equal(seenOptions.length, 1);
    assert.equal(seenOptions[0].agent, false);
  } finally {
    Module._load = realLoad;
  }
});

test("ParakeetCoreMlServer transcribe uses keep-alive pooling, retries stale reused sockets, and suppresses health checks while busy", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const seenRequests = [];
  let failFirstReusedSocket = false;
  const realLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === "electron") {
      return { app: { getPath: () => os.tmpdir(), isPackaged: false } };
    }
    if (request === "http") {
      return {
        ...realLoad.call(this, request, parent, isMain),
        request(options, cb) {
          seenRequests.push(options);
          const EventEmitter = require("events");
          const req = new EventEmitter();
          req.end = () => {
            if (failFirstReusedSocket) {
              failFirstReusedSocket = false;
              req.reusedSocket = true;
              queueMicrotask(() => {
                req.emit("error", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));
              });
              return;
            }
            const res = new EventEmitter();
            res.statusCode = 200;
            res.resume = () => {};
            cb(res);
            res.emit("data", Buffer.from(JSON.stringify({ text: "bonjour", processingMs: 8 })));
            res.emit("end");
          };
          req.destroy = () => {};
          return req;
        },
      };
    }
    return realLoad.call(this, request, parent, isMain);
  };
  try {
    const resolved = require.resolve("../../src/helpers/parakeetCoreMlServer.js");
    delete require.cache[resolved];
    const ParakeetCoreMlServer = require(resolved);
    const server = new ParakeetCoreMlServer();
    server.port = 6030;
    server.ready = true;
    server.process = { exitCode: 0 };
    let healthProbes = 0;
    server._checkHealth = async () => {
      healthProbes++;
      return false;
    };

    const release = server.reserveTranscription();
    assert.equal(await server.warmUp(), false, "warmUp skips while transcription is reserved");
    server._startHealthCheck();
    t.mock.timers.tick(30_000);
    await new Promise(setImmediate);
    assert.equal(healthProbes, 0);
    assert.equal(server.ready, true);

    release();
    failFirstReusedSocket = true;
    const res = await server.transcribeWav(Buffer.alloc(44 + 16000 * 2), {
      language: "fr",
      includeTimings: false,
      session: "sess-1",
      closeSession: true,
    });
    assert.equal(res.text, "bonjour");
    assert.equal(seenRequests.length, 2, "stale reused socket retries once");
    assert.equal(seenRequests[0].agent, server.httpAgent);
    assert.equal(server.httpAgent.keepAlive, true);
    assert.equal(seenRequests[0].headers["Content-Type"], "audio/wav");
    assert.equal(
      seenRequests[0].path,
      "/transcribe?language=fr&timings=0&session=sess-1&closeSession=1"
    );

    assert.equal(await server.warmUp(), true);
    assert.equal(seenRequests.at(-1).path, "/warmup");

    await server.stop();
    assert.equal(server.httpAgent, null);
  } finally {
    Module._load = realLoad;
  }
});

test(
  "ParakeetCoreMlServer fails fast on foreign listener and rotates past takenPort on retry",
  { skip: process.platform === "win32" && "spawns a script stand-in for a macOS binary" },
  async (t) => {
    const { server, fakeModelDir } = makeFakeCoreMlServer(t);
    server._checkHealth = async () => true;
    server._checkPortOwner = async () => "other";

    await assert.rejects(server.start("orukeet-v0.1.0", fakeModelDir), { portConflict: true });
    assert.equal(server.ready, false);
    assert.equal(server.process, null);
    const takenPort = server.takenPort;
    assert.ok(Number.isInteger(takenPort));

    server._checkPortOwner = async () => "child";
    await server.start("orukeet-v0.1.0", fakeModelDir);
    assert.equal(server.ready, true);
    assert.notEqual(server.port, takenPort);
  }
);

test(
  "ParakeetCoreMlServer trusts health immediately when port owner lookup is unavailable",
  { skip: process.platform === "win32" && "spawns a script stand-in for a macOS binary" },
  async (t) => {
    const { server, fakeModelDir } = makeFakeCoreMlServer(t);
    server._checkHealth = async () => true;
    let checks = 0;
    server._checkPortOwner = async () => {
      checks++;
      return "unavailable";
    };

    await server.start("orukeet-v0.1.0", fakeModelDir);
    assert.equal(checks, 1);
    assert.equal(server.ready, true);
  }
);

test(
  "ParakeetCoreMlServer caps consecutive unknown port-owner checks and recovers on transient unknown",
  { skip: process.platform === "win32" && "spawns a script stand-in for a macOS binary" },
  async (t) => {
    // 1) Transient unknown followed by child succeeds
    {
      const { server, fakeModelDir } = makeFakeCoreMlServer(t);
      server._checkHealth = async () => true;
      const answers = ["unknown", "child"];
      let checks = 0;
      server._checkPortOwner = async () => {
        checks++;
        return answers.shift() ?? "child";
      };

      await server.start("orukeet-v0.1.0", fakeModelDir);
      assert.equal(checks, 2);
      assert.equal(server.ready, true);
    }

    // 2) Persistent unknown fails open after cap (3 checks) promptly
    {
      const { server, fakeModelDir } = makeFakeCoreMlServer(t);
      server._checkHealth = async () => true;
      let checks = 0;
      server._checkPortOwner = async () => {
        checks++;
        return "unknown";
      };
      const startedAt = Date.now();

      await server.start("orukeet-v0.1.0", fakeModelDir);
      assert.ok(Date.now() - startedAt < 10000);
      assert.equal(checks, 3);
      assert.equal(server.ready, true);
    }
  }
);

test("ParakeetCoreMlServer forwards tokenTimings when returned by CoreML TDT sidecar", async () => {
  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  const stub = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          text: "First point. Second point.",
          processingMs: 38,
          tokenTimings: [
            { token: " First", startTime: 0.1, endTime: 0.4 },
            { token: " point.", startTime: 0.4, endTime: 0.8 },
            { token: " Second", startTime: 1.2, endTime: 1.6 },
            { token: " point.", startTime: 1.6, endTime: 2.0 },
          ],
        })
      );
    });
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  const { port } = stub.address();
  try {
    const server = new ParakeetCoreMlServer();
    server.port = port;
    server.ready = true;
    const res = await server.transcribe(Buffer.alloc(16000 * 4), 16000, { language: "en" });
    assert.equal(res.text, "First point. Second point.");
    assert.equal(res.tokenTimings.length, 4);
  } finally {
    stub.close();
  }
});

test("ParakeetCoreMlServer switches between running CoreML models without self-aborting stopSignal", async () => {
  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  const server = new ParakeetCoreMlServer();
  const startedModels = [];
  let stoppedCount = 0;

  server.process = { exitCode: null, signalCode: null };
  server.ready = true;
  server.modelName = "parakeet-tdt-0.6b-v3";
  server.modelDir = "/tmp/parakeet-coreml";
  server._stopProcess = async () => {
    stoppedCount += 1;
    server.process = null;
    server.ready = false;
  };
  server._doStart = async (modelName, coreMlDir, stopSignal) => {
    stopSignal.throwIfAborted();
    startedModels.push({ modelName, coreMlDir });
    server.modelName = modelName;
    server.modelDir = coreMlDir;
    server.ready = true;
    server.process = { exitCode: null, signalCode: null };
  };

  await server.start("openwhispr-ribbon-1", "/tmp/ribbon-coreml");
  assert.equal(stoppedCount, 1);
  assert.deepEqual(startedModels, [
    { modelName: "openwhispr-ribbon-1", coreMlDir: "/tmp/ribbon-coreml" },
  ]);
  assert.equal(server.ready, true);
});

test("ParakeetCoreMlServer rejects without retrying on clean mid-body EOF on a reused keep-alive socket", async (t) => {
  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  let requests = 0;
  const timers = new Set();
  const stub = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on("end", () => {
      if (requests === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "warm", processingMs: 5 }));
        return;
      }
      res.socket?.setNoDelay(true);
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
      res.flushHeaders();
      res.write('{"text":"par', () => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          res.socket?.destroy();
        }, 10);
        timer.unref();
        timers.add(timer);
      });
    });
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    stub.closeAllConnections();
    return new Promise((resolve) => stub.close(resolve));
  });

  const server = new ParakeetCoreMlServer();
  server.port = stub.address().port;
  server.ready = true;
  t.after(() => server.stop());

  assert.equal((await server.transcribe(Buffer.alloc(16000 * 4), 16000)).text, "warm");
  await assert.rejects(() => server.transcribe(Buffer.alloc(16000 * 4), 16000));
  assert.equal(requests, 2);
});

test("ParakeetCoreMlServer does not dispatch a phantom retry when a reused keep-alive socket times out", async (t) => {
  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  let requests = 0;
  const stub = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on("end", () => {
      if (requests === 1) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ text: "warm", processingMs: 5 }));
      }
      // Second request intentionally stalls before headers to trigger timeout.
    });
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    stub.closeAllConnections();
    return new Promise((resolve) => stub.close(resolve));
  });

  const server = new ParakeetCoreMlServer();
  server.port = stub.address().port;
  server.ready = true;
  t.after(() => server.stop());

  assert.equal((await server.transcribe(Buffer.alloc(16000 * 4), 16000)).text, "warm");
  await assert.rejects(
    () => server._postTranscribe("/transcribe", Buffer.alloc(64), "application/octet-stream", 40),
    /timed out/
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(requests, 2, "timeout on a reused socket must not trigger a background retry");
});

test("ParakeetCoreMlServer warmUp settles false and clears _warmingUp on premature close after headers", async (t) => {
  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  let requests = 0;
  const timers = new Set();
  const stub = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on("end", () => {
      if (requests === 1) {
        res.socket?.setNoDelay(true);
        res.writeHead(200, { "Content-Type": "application/json", "Content-Length": 200 });
        res.flushHeaders();
        res.write('{"ok":', () => {
          const timer = setTimeout(() => {
            timers.delete(timer);
            res.socket?.destroy();
          }, 10);
          timer.unref();
          timers.add(timer);
        });
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => stub.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    stub.closeAllConnections();
    return new Promise((resolve) => stub.close(resolve));
  });

  const server = new ParakeetCoreMlServer();
  server.port = stub.address().port;
  server.ready = true;
  t.after(() => server.stop());

  assert.equal(await server.warmUp(), false);
  assert.equal(server._warmingUp, false);
  assert.equal(await server.warmUp(), true);
});

test("ParakeetCoreMlServer rejects on premature res close without end or error", async (t) => {
  const { EventEmitter } = require("node:events");
  const originalRequest = http.request;
  let requests = 0;
  http.request = (_options, cb) => {
    requests += 1;
    const req = new EventEmitter();
    req.reusedSocket = true;
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.complete = false;
      cb(res);
      res.emit("data", Buffer.from('{"text":"par'));
      res.emit("close");
    };
    return req;
  };
  t.after(() => {
    http.request = originalRequest;
  });

  const ParakeetCoreMlServer = loadWithElectronStub("../../src/helpers/parakeetCoreMlServer.js");
  const server = new ParakeetCoreMlServer();
  server.port = 6030;
  server.ready = true;
  t.after(() => server.stop());

  await assert.rejects(
    () => server.transcribe(Buffer.alloc(16000 * 4), 16000),
    /response closed prematurely/
  );
  assert.equal(requests, 1);
});
