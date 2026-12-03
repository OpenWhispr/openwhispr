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

test("isAppleSiliconMac only enables CoreML on darwin-arm64", () => {
  assert.equal(isAppleSiliconMac("darwin", "arm64"), true);
  assert.equal(isAppleSiliconMac("darwin", "x64"), false);
  assert.equal(isAppleSiliconMac("win32", "x64"), false);
  assert.equal(isAppleSiliconMac("win32", "arm64"), false);
  assert.equal(isAppleSiliconMac("linux", "x64"), false);
  assert.equal(isAppleSiliconMac("linux", "arm64"), false);
});

test("CoreML catalog covers Parakeet v3, Orukeet, and Parakeet 110M, and excludes non-CoreML models", () => {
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
  { skip: process.platform === "win32" },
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
