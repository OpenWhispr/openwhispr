const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("module");

function loadLlamaServer() {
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
    const resolved = require.resolve("../../src/helpers/llamaServer.js");
    delete require.cache[resolved];
    return require("../../src/helpers/llamaServer.js");
  } finally {
    Module._load = realLoad;
  }
}

test("start() restarts when speculativePromptLookup changes and stays warm when unchanged", async () => {
  const LlamaServerManager = loadLlamaServer();
  const manager = new LlamaServerManager();
  const starts = [];

  manager._doStart = async (modelPath, options = {}) => {
    manager.ready = true;
    manager.modelPath = modelPath;
    manager.draftModelPath = options.draftModelPath || null;
    manager.speculativePromptLookup = Boolean(
      options.speculativePromptLookup && !manager.draftModelPath
    );
    starts.push({
      modelPath,
      promptLookup: manager.speculativePromptLookup,
      draft: manager.draftModelPath,
    });
  };

  await manager.start("/models/qwen.gguf", { speculativePromptLookup: true });
  assert.equal(starts.length, 1);
  assert.equal(manager.speculativePromptLookup, true);

  await manager.start("/models/qwen.gguf", { speculativePromptLookup: true });
  assert.equal(starts.length, 1);

  await manager.start("/models/qwen.gguf", { speculativePromptLookup: false });
  assert.equal(starts.length, 2);
  assert.equal(manager.speculativePromptLookup, false);
});

test("draftModelPath takes precedence over speculativePromptLookup", async () => {
  const LlamaServerManager = loadLlamaServer();
  const manager = new LlamaServerManager();
  const tmpFile = path.join(os.tmpdir(), `ow-spec-test-${Date.now()}.gguf`);
  fs.writeFileSync(tmpFile, "stub");

  const spawnedArgs = [];
  manager.getServerBinaryPaths = () => ({ default: "/bin/llama-server", cpu: "/bin/llama-server" });
  manager.findAvailablePort = async () => 8221;
  manager._buildEnv = () => ({});
  manager._startWithBinary = async (_bin, args) => {
    spawnedArgs.push(args);
  };
  manager.startHealthCheck = () => {};
  manager.resetIdleTimer = () => {};

  try {
    await manager._doStart(tmpFile, {
      draftModelPath: "/models/draft.gguf",
      speculativePromptLookup: true,
    });
    assert.equal(spawnedArgs.length, 1);
    assert.ok(spawnedArgs[0].includes("draft-mtp"));
    assert.ok(!spawnedArgs[0].includes("ngram-cache"));
    assert.equal(manager.activeDraftModelPath, "/models/draft.gguf");
    assert.equal(manager.activeSpeculativePromptLookup, false);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test("prompt-lookup passes ngram-cache flags and retries plain if binary rejects them", async () => {
  const LlamaServerManager = loadLlamaServer();
  const manager = new LlamaServerManager();
  const tmpFile = path.join(os.tmpdir(), `ow-spec-fallback-${Date.now()}.gguf`);
  fs.writeFileSync(tmpFile, "stub");

  const attempts = [];
  manager.getServerBinaryPaths = () => ({ default: "/bin/llama-server", cpu: "/bin/llama-server" });
  manager.findAvailablePort = async () => 8221;
  manager._buildEnv = () => ({});
  manager._killCurrentProcess = async () => {};
  manager.startHealthCheck = () => {};
  manager.resetIdleTimer = () => {};
  manager._startWithBinary = async (_bin, args) => {
    const hasLookup = args.includes("ngram-cache");
    attempts.push({ hasLookup, args });
    if (hasLookup) throw new Error("error: invalid argument: --spec-type");
  };

  try {
    await manager._doStart(tmpFile, { speculativePromptLookup: true });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].hasLookup, true);
    assert.ok(attempts[0].args.includes("--spec-draft-n-max"));
    assert.equal(attempts[1].hasLookup, false);
    assert.equal(manager.speculativePromptLookup, true);
    assert.equal(manager.activeSpeculativePromptLookup, false);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test("stop() resets both requested and active prompt-lookup state", async () => {
  const LlamaServerManager = loadLlamaServer();
  const manager = new LlamaServerManager();
  manager.speculativePromptLookup = true;
  manager.activeSpeculativePromptLookup = true;
  manager.ready = true;
  manager.process = {
    exitCode: undefined,
    kill() {},
    once(event, cb) {
      if (event === "close") cb();
    },
  };

  await manager.stop();
  assert.equal(manager.speculativePromptLookup, false);
  assert.equal(manager.activeSpeculativePromptLookup, false);
});

test("macOS Metal does not strip speculative flags on port conflict, cancellation, or stop", async (t) => {
  const origPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  t.after(() => {
    Object.defineProperty(process, "platform", { value: origPlatform, configurable: true });
  });

  const LlamaServerManager = loadLlamaServer();
  const tmpFile = path.join(os.tmpdir(), `ow-spec-metal-guard-${Date.now()}.gguf`);
  fs.writeFileSync(tmpFile, "stub");
  t.after(() => fs.rmSync(tmpFile, { force: true }));

  const createManager = () => {
    const manager = new LlamaServerManager();
    manager.getServerBinaryPaths = () => ({ default: "/bin/llama-server" });
    manager.findAvailablePort = async () => 8221;
    manager._buildEnv = () => ({});
    manager.startHealthCheck = () => {};
    manager.resetIdleTimer = () => {};
    return manager;
  };

  // 1) portTaken must propagate without retrying plain
  {
    const manager = createManager();
    let attempts = 0;
    manager._startWithBinary = async () => {
      attempts++;
      throw Object.assign(new Error("port taken"), { portTaken: true });
    };
    await assert.rejects(manager._doStart(tmpFile, { speculativePromptLookup: true }), {
      portTaken: true,
    });
    assert.equal(attempts, 1);
  }

  // 2) LOCAL_MODEL_CANCELLED must propagate without retrying plain
  {
    const manager = createManager();
    let attempts = 0;
    manager._startWithBinary = async () => {
      attempts++;
      throw Object.assign(new Error("cancelled"), { code: "LOCAL_MODEL_CANCELLED" });
    };
    await assert.rejects(manager._doStart(tmpFile, { speculativePromptLookup: true }), {
      code: "LOCAL_MODEL_CANCELLED",
    });
    assert.equal(attempts, 1);
  }

  // 3) stop() during initial attempt (stopGeneration bumped) must not retry plain
  {
    const manager = createManager();
    let attempts = 0;
    manager._startWithBinary = async () => {
      attempts++;
      await manager.stop();
      throw new Error("process killed");
    };
    await assert.rejects(manager._doStart(tmpFile, { speculativePromptLookup: true }), {
      code: "LOCAL_MODEL_CANCELLED",
    });
    assert.equal(attempts, 1);
  }

  // 4) stop() during retry port scan must not launch plain retry
  {
    const manager = createManager();
    let attempts = 0;
    let portScans = 0;
    manager.findAvailablePort = async () => {
      portScans++;
      if (portScans === 2) await manager.stop();
      return 8220 + portScans;
    };
    manager._startWithBinary = async () => {
      attempts++;
      throw new Error("error: invalid argument: --spec-type");
    };
    await assert.rejects(manager._doStart(tmpFile, { speculativePromptLookup: true }), {
      code: "LOCAL_MODEL_CANCELLED",
    });
    assert.equal(attempts, 1);
  }
});

test("draft-dflash pairs with ngram-cache when speculativePromptLookup is enabled", async () => {
  const LlamaServerManager = loadLlamaServer();
  const manager = new LlamaServerManager();
  const tmpFile = path.join(os.tmpdir(), `ow-spec-dflash-${Date.now()}.gguf`);
  fs.writeFileSync(tmpFile, "stub");

  const spawnedArgs = [];
  manager.getServerBinaryPaths = () => ({ default: "/bin/llama-server", cpu: "/bin/llama-server" });
  manager.findAvailablePort = async () => 8221;
  manager._buildEnv = () => ({});
  manager._startWithBinary = async (_bin, args) => {
    spawnedArgs.push(args);
  };
  manager.startHealthCheck = () => {};
  manager.resetIdleTimer = () => {};

  try {
    await manager._doStart(tmpFile, {
      draftModelPath: "/models/dflash.gguf",
      draftSpecType: "draft-dflash",
      speculativePromptLookup: true,
    });
    assert.equal(spawnedArgs.length, 1);
    const specIdx = spawnedArgs[0].indexOf("--spec-type");
    assert.notEqual(specIdx, -1);
    assert.equal(spawnedArgs[0][specIdx + 1], "draft-dflash,ngram-cache");
    assert.ok(spawnedArgs[0].includes("--n-gpu-layers-draft"));
    assert.equal(manager.activeDraftModelPath, "/models/dflash.gguf");
    assert.equal(manager.activeSpeculativePromptLookup, true);
  } finally {
    manager._resetHttpState();
    fs.unlinkSync(tmpFile);
  }
});

test("prewarmPrompt populates KV prefix once, re-warms after prompt change, and aborts cleanly", async () => {
  const http = require("http");
  const LlamaServerManager = loadLlamaServer();
  const requests = [];
  let holdNext = false;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push(JSON.parse(body));
      if (holdNext) return;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "ok" } }],
        })
      );
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const manager = new LlamaServerManager();
  manager.ready = true;
  manager.process = {};
  manager.modelPath = "/models/qwen.gguf";
  manager.port = server.address().port;
  manager.httpAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

  try {
    assert.equal(await manager.prewarmPrompt("Cleanup prompt A"), true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].cache_prompt, true);
    assert.equal(requests[0].max_tokens, 1);
    assert.equal(requests[0].messages[1].content, "<transcript>\n");

    // Duplicate pre-warm for identical model + system prompt skips HTTP round-trip
    assert.equal(await manager.prewarmPrompt("Cleanup prompt A"), true);
    assert.equal(requests.length, 1);

    // Foreground inference with a different system prompt updates warmedPromptKey
    await manager.inference([
      { role: "system", content: "Selection edit prompt" },
      { role: "user", content: "Make this shorter" },
    ]);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].cache_prompt, true);

    // Next recording re-warms Cleanup prompt A since slot now holds Selection edit prompt
    assert.equal(await manager.prewarmPrompt("Cleanup prompt A"), true);
    assert.equal(requests.length, 3);

    // Aborted signal cancels in-flight pre-warm cleanly
    holdNext = true;
    const ac = new AbortController();
    const pending = manager.prewarmPrompt("Cleanup prompt B", ac.signal);
    setTimeout(() => ac.abort(), 20);
    assert.equal(await pending, false);

    // Foreground inference immediately preempts an in-flight pre-warm
    let prewarmSawSocketClose = false;
    holdNext = true;
    const heldPrewarm = manager.prewarmPrompt("Cleanup prompt C");
    await new Promise((resolve) => setTimeout(resolve, 20));
    manager.prewarmRequest?.on("close", () => {
      prewarmSawSocketClose = true;
    });
    holdNext = false;
    const reply = await manager.inference([
      { role: "system", content: "Cleanup prompt C" },
      { role: "user", content: "<transcript>\nhello\n</transcript>" },
    ]);
    assert.equal(reply, "ok");
    assert.equal(await heldPrewarm, false);
    assert.equal(prewarmSawSocketClose, true);
  } finally {
    manager._resetHttpState();
    manager.clearIdleTimer();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("Windows/Linux GPU fallback resets --n-gpu-layers-draft on CPU and keeps ngram-cache on reduced Vulkan context", async () => {
  const LlamaServerManager = loadLlamaServer();

  // 1. CPU fallback sets --n-gpu-layers-draft 0
  const cpuMgr = new LlamaServerManager();
  cpuMgr.draftModelPath = "/models/dflash.gguf";
  cpuMgr.draftSpecType = "draft-dflash";
  cpuMgr.speculativePromptLookup = true;
  cpuMgr.findAvailablePort = async () => 8222;
  cpuMgr._buildEnv = () => ({});
  cpuMgr._killCurrentProcess = async () => {};
  const cpuAttempts = [];
  cpuMgr._startWithBinary = async (bin, args) => {
    cpuAttempts.push({ bin, args });
    if (bin === "/bin/vulkan") throw new Error("vulkan oom");
  };
  await cpuMgr._startWithGpuFallback(
    { vulkan: "/bin/vulkan", cpu: "/bin/cpu" },
    ["--model", "/models/qwen.gguf", "--port", "8221", "--ctx-size", "4096"],
    { contextSize: 4096 },
    [
      "--model-draft",
      "/models/dflash.gguf",
      "--n-gpu-layers-draft",
      "99",
      "--spec-type",
      "draft-dflash,ngram-cache",
      "--spec-draft-n-max",
      "16",
    ]
  );
  const cpuDraftRun = cpuAttempts.find((a) => a.bin === "/bin/cpu");
  assert.ok(cpuDraftRun);
  const draftGpuIdx = cpuDraftRun.args.indexOf("--n-gpu-layers-draft");
  assert.notEqual(draftGpuIdx, -1);
  assert.equal(cpuDraftRun.args[draftGpuIdx + 1], "0");

  // 2. Reduced-context Vulkan rung preserves zero-VRAM ngram-cache when no draft model is used
  const vkMgr = new LlamaServerManager();
  vkMgr.speculativePromptLookup = true;
  vkMgr.findAvailablePort = async () => 8223;
  vkMgr._buildEnv = () => ({});
  vkMgr._killCurrentProcess = async () => {};
  const vkAttempts = [];
  vkMgr._startWithBinary = async (_bin, args) => {
    vkAttempts.push(args);
    const ctxIdx = args.indexOf("--ctx-size");
    if (args[ctxIdx + 1] === "32768") throw new Error("vram tight at 32k");
  };
  await vkMgr._startWithGpuFallback(
    { vulkan: "/bin/vulkan", cpu: "/bin/cpu" },
    ["--model", "/models/qwen.gguf", "--port", "8221", "--ctx-size", "32768"],
    { contextSize: 32768 },
    ["--spec-type", "ngram-cache", "--spec-draft-n-max", "32"]
  );
  assert.equal(vkMgr.activeBackend, "vulkan");
  assert.equal(vkMgr.activeSpeculativePromptLookup, true);
  assert.ok(vkAttempts.at(-1).includes("ngram-cache"));
});
