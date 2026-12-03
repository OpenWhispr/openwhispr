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
    assert.ok(!spawnedArgs[0].includes("ngram-simple"));
    assert.equal(manager.activeDraftModelPath, "/models/draft.gguf");
    assert.equal(manager.activeSpeculativePromptLookup, false);
  } finally {
    fs.unlinkSync(tmpFile);
  }
});

test("prompt-lookup passes ngram-simple flags and retries plain if binary rejects them", async () => {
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
    const hasLookup = args.includes("ngram-simple");
    attempts.push({ hasLookup, args });
    if (hasLookup) throw new Error("error: invalid argument: --spec-type");
  };

  try {
    await manager._doStart(tmpFile, { speculativePromptLookup: true });
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].hasLookup, true);
    assert.ok(attempts[0].args.includes("--spec-ngram-simple-size-n"));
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
