const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { createRequire } = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

function loadHelper(name, mocks, platform) {
  const filename = require.resolve(`../../src/helpers/${name}`);
  const localRequire = createRequire(filename);
  const module = { exports: {} };
  const appProcess = Object.create(process, {
    platform: { value: platform, enumerable: true },
  });
  vm.runInNewContext(
    fs.readFileSync(filename, "utf8"),
    {
      module,
      exports: module.exports,
      __filename: filename,
      __dirname: path.dirname(filename),
      require: (request) => mocks[request] ?? localRequire(request),
      process: appProcess,
      Buffer,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      setImmediate,
      clearImmediate,
    },
    { filename }
  );
  return module.exports;
}

function makeFakeChild(pid) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    killed: false,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill() {
      this.killed = true;
    },
  });
}

async function runParakeetSpawn({ platform, pid, setPriority }) {
  const Server = loadHelper(
    "parakeetWsServer",
    {
      child_process: {
        execFile: () => {},
        spawn: () => makeFakeChild(pid),
      },
      os: {
        ...os,
        constants: os.constants,
        setPriority,
      },
      "./debugLogger": { debug() {}, info() {}, warn() {}, error() {} },
      "./sidecarPidFile": { write() {}, clear() {} },
      "./safeTempDir": { getSafeTempDir: () => os.tmpdir() },
      "../utils/serverUtils": {
        findAvailablePort: async () => 6006,
        getAvailableParallelism: () => 8,
      },
    },
    platform
  );
  const server = new Server();
  server.getWsBinaryPath = () => "sherpa-offline.exe";
  server._waitForReady = async () => {};
  server._startHealthCheck = () => {};
  server._warmUp = async () => {};
  await server.start("parakeet-tdt-0.6b-v3", os.tmpdir(), "offline", null);
}

async function runLlamaSpawn({ platform, pid, setPriority }) {
  const LlamaServerManager = loadHelper(
    "llamaServer",
    {
      child_process: {
        spawn: () => makeFakeChild(pid),
      },
      os: {
        ...os,
        constants: os.constants,
        setPriority,
      },
      electron: { app: { isPackaged: false, getPath: () => os.tmpdir() } },
      "./debugLogger": { debug() {}, info() {}, warn() {}, error() {} },
      "./sidecarPidFile": { write() {}, clear() {} },
    },
    platform
  );
  const manager = new LlamaServerManager();
  manager.checkHealth = async () => true;
  manager.checkPortOwner = async () => "child";
  await manager._startWithBinary(path.join(os.tmpdir(), "llama-server.exe"), [], {}, 1000);
  manager.stopHealthCheck?.();
}

test("parakeetWsServer lowers child priority to BELOW_NORMAL on Windows", async () => {
  const calls = [];
  await runParakeetSpawn({
    platform: "win32",
    pid: 4242,
    setPriority: (pid, priority) => calls.push({ pid, priority }),
  });
  assert.deepEqual(calls, [{ pid: 4242, priority: os.constants.priority.PRIORITY_BELOW_NORMAL }]);
});

test("llamaServer lowers child priority to BELOW_NORMAL on Windows", async () => {
  const calls = [];
  await runLlamaSpawn({
    platform: "win32",
    pid: 5353,
    setPriority: (pid, priority) => calls.push({ pid, priority }),
  });
  assert.deepEqual(calls, [{ pid: 5353, priority: os.constants.priority.PRIORITY_BELOW_NORMAL }]);
});

test("inference servers do not adjust child priority on non-Windows platforms", async () => {
  const calls = [];
  const setPriority = (pid, priority) => calls.push({ pid, priority });
  await runParakeetSpawn({ platform: "darwin", pid: 4242, setPriority });
  await runLlamaSpawn({ platform: "linux", pid: 5353, setPriority });
  assert.deepEqual(calls, []);
});

test("inference servers skip setPriority when spawned child has no pid", async () => {
  const calls = [];
  const setPriority = (pid, priority) => calls.push({ pid, priority });
  await runParakeetSpawn({ platform: "win32", pid: undefined, setPriority });
  await runLlamaSpawn({ platform: "win32", pid: undefined, setPriority });
  assert.deepEqual(calls, []);
});

test("setPriority errors on Windows never break inference server startup", async () => {
  const throwingSetPriority = () => {
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  };
  await runParakeetSpawn({ platform: "win32", pid: 4242, setPriority: throwingSetPriority });
  await runLlamaSpawn({ platform: "win32", pid: 5353, setPriority: throwingSetPriority });
});
