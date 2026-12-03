const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const WhisperServerManager = require("../../src/helpers/whisperServer");
const { pcm16Mono16kWav } = require("./harness/wavFixtures");

// The real start and transcribe, against a stand-in whisper-server that does what
// the real one does: load the model, then bind the port it was given. The port was
// only probed free, so another process can listen there while the model loads and
// answer in the server's place. Its answer must never make the server ready, and
// it must never be sent the recording.
const unixOnly = {
  skip: !["linux", "darwin"].includes(process.platform) && "spawns a shell-script stand-in",
};
const linuxOnly = { skip: process.platform !== "linux" && "Linux port conflict fixture" };

const STAND_IN = `
const http = require("node:http");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
setTimeout(() => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "from the server" }));
    });
  });
  server.on("error", () => {
    process.stderr.write("couldn't bind to server socket: hostname=127.0.0.1 port=" + port + "\\n");
    process.exit(1);
  });
  server.listen(port, "127.0.0.1");
}, Number(process.env.STAND_IN_LOAD_MS || 400));
`;

function setUp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-port-owner-"));
  const script = path.join(dir, "stand-in.js");
  fs.writeFileSync(script, STAND_IN);
  const binary = path.join(dir, "whisper-server");
  fs.writeFileSync(binary, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
    mode: 0o755,
  });
  const modelPath = path.join(dir, "ggml-tiny.bin");
  fs.writeFileSync(modelPath, "model");

  const manager = new WhisperServerManager();
  manager.getServerBinaryPath = () => binary;
  manager.getFFmpegPath = () => null;
  t.after(async () => {
    await manager.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { manager, modelPath };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = http.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Another process listening on the server's port: it answers everything and
// keeps whatever it is sent.
function listenInTheWay(port, { closeAfterFirstAnswer = false } = {}) {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, body: Buffer.concat(chunks) });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "from the other process" }));
      // Steps aside so the real server can bind, keeping the connection open
      if (closeAfterFirstAnswer) server.close();
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve({ server, received }));
  });
}

test("a server that binds its own port is ready and transcribes", unixOnly, async (t) => {
  const { manager, modelPath } = setUp(t);

  await manager.start(modelPath);
  const result = await manager.transcribe(pcm16Mono16kWav());

  assert.equal(result.text, "from the server");
});

test(
  "another process answering on the port while the model loads is never used",
  linuxOnly,
  async (t) => {
    const { manager, modelPath } = setUp(t);
    const port = await freePort();
    manager.findAvailablePort = async () => port;
    const started = manager.start(modelPath);
    const intruder = await listenInTheWay(port);
    t.after(() => intruder.server.close());

    // The real server then can't bind the port and exits
    await assert.rejects(started, /whisper-server process died during startup: couldn't bind/);
    assert.equal(manager.ready, false);
    await assert.rejects(manager.transcribe(pcm16Mono16kWav()), /not running/);
    assert.equal(
      intruder.received.some(({ method }) => method === "POST"),
      false
    );
  }
);

test(
  "a connection to a process that answered and stepped aside carries nothing",
  linuxOnly,
  async (t) => {
    const { manager, modelPath } = setUp(t);
    const port = await freePort();
    manager.findAvailablePort = async () => port;
    const started = manager.start(modelPath);
    const intruder = await listenInTheWay(port, { closeAfterFirstAnswer: true });
    t.after(() => intruder.server.close());

    await started;
    const result = await manager.transcribe(pcm16Mono16kWav());

    assert.equal(result.text, "from the server");
    assert.equal(
      intruder.received.some(({ method }) => method === "POST"),
      false
    );
  }
);

test("a port whose listener the OS can't name is not used", unixOnly, async (t) => {
  const { manager, modelPath } = setUp(t);
  // Something answers, but the OS can't say who listens there
  manager.checkHealth = async () => true;
  manager.checkPortOwner = async () => "unknown";
  // Asked again on every poll until the startup deadline, shortened here
  const waitForReady = manager.waitForReady.bind(manager);
  manager.waitForReady = (getProcessInfo) => waitForReady(getProcessInfo, 300);
  const spawned = [];
  const doStart = manager._doStart.bind(manager);
  manager._doStart = (path_, options) => {
    spawned.push(options);
    return doStart(path_, options);
  };
  const fallbacks = [];
  manager.on("gpu-fallback", (payload) => fallbacks.push(payload));
  manager.on("cuda-fallback", (payload) => fallbacks.push(payload));

  await assert.rejects(manager.start(modelPath, { useVulkan: true }), {
    portOwnerUnverified: true,
  });
  assert.equal(manager.ready, false);
  assert.equal(manager.process, null);
  // Not a GPU failure: nothing is held against the GPU, and no CPU server is tried
  assert.equal(spawned.length, 1);
  assert.deepEqual(fallbacks, []);
});

test("a port-owner lookup that fails once does not fail the start", unixOnly, async (t) => {
  const { manager, modelPath } = setUp(t);
  const checkPortOwner = manager.checkPortOwner.bind(manager);
  let checks = 0;
  // A slow or failed netstat/lsof call, then a good answer
  manager.checkPortOwner = () => (++checks === 1 ? Promise.resolve("unknown") : checkPortOwner());
  const fallbacks = [];
  manager.on("gpu-fallback", (payload) => fallbacks.push(payload));

  await manager.start(modelPath);

  assert.equal(manager.ready, true);
  assert.ok(checks >= 2);
  assert.deepEqual(fallbacks, []);
  const result = await manager.transcribe(pcm16Mono16kWav());
  assert.equal(result.text, "from the server");
});

test("a port-owner lookup tool that can't run fails the start at once", unixOnly, async (t) => {
  const { manager, modelPath } = setUp(t);
  manager.checkHealth = async () => true;
  // netstat blocked by policy, or lsof missing: asking again won't help
  manager.checkPortOwner = async () => "unavailable";
  const fallbacks = [];
  manager.on("gpu-fallback", (payload) => fallbacks.push(payload));
  const startedAt = Date.now();

  // The Vulkan startup deadline is 120 s; this fails long before it
  await assert.rejects(manager.start(modelPath, { useVulkan: true }), {
    portOwnerUnverified: true,
    portOwnerToolUnavailable: true,
  });
  assert.ok(Date.now() - startedAt < 10000);
  assert.equal(manager.ready, false);
  assert.equal(manager.process, null);
  assert.deepEqual(fallbacks, []);
});
