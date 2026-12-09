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

function loadPriorityHelper(platform, setPriority) {
  return loadHelper(
    "windowsInferencePriority",
    {
      os: {
        ...os,
        constants: os.constants,
        setPriority,
      },
    },
    platform
  );
}

async function runParakeetSpawn({ platform, pid, setPriority }) {
  const priorityHelper = loadPriorityHelper(platform, setPriority);
  const Server = loadHelper(
    "parakeetWsServer",
    {
      child_process: {
        execFile: () => {},
        spawn: () => makeFakeChild(pid),
      },
      "./windowsInferencePriority": priorityHelper,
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
  const priorityHelper = loadPriorityHelper(platform, setPriority);
  const LlamaServerManager = loadHelper(
    "llamaServer",
    {
      child_process: {
        spawn: () => makeFakeChild(pid),
      },
      "./windowsInferencePriority": priorityHelper,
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

test("lowerWindowsInferencePriority sets PRIORITY_BELOW_NORMAL only for valid Windows PIDs", () => {
  const calls = [];
  const winHelper = loadPriorityHelper("win32", (pid, priority) => calls.push({ pid, priority }));
  winHelper.lowerWindowsInferencePriority(7777);
  winHelper.lowerWindowsInferencePriority(undefined);
  winHelper.lowerWindowsInferencePriority(0);
  winHelper.lowerWindowsInferencePriority(-5);

  const macHelper = loadPriorityHelper("darwin", (pid, priority) => calls.push({ pid, priority }));
  macHelper.lowerWindowsInferencePriority(8888);

  assert.deepEqual(calls, [{ pid: 7777, priority: os.constants.priority.PRIORITY_BELOW_NORMAL }]);
});

test("parakeetWsServer and llamaServer lower child priority to BELOW_NORMAL on Windows", async () => {
  const calls = [];
  const setPriority = (pid, priority) => calls.push({ pid, priority });
  await runParakeetSpawn({ platform: "win32", pid: 4242, setPriority });
  await runLlamaSpawn({ platform: "win32", pid: 5353, setPriority });
  assert.deepEqual(calls, [
    { pid: 4242, priority: os.constants.priority.PRIORITY_BELOW_NORMAL },
    { pid: 5353, priority: os.constants.priority.PRIORITY_BELOW_NORMAL },
  ]);
});

test("setPriority errors on Windows never break inference server startup", async () => {
  const throwingSetPriority = () => {
    throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
  };
  await runParakeetSpawn({ platform: "win32", pid: 4242, setPriority: throwingSetPriority });
  await runLlamaSpawn({ platform: "win32", pid: 5353, setPriority: throwingSetPriority });
});

test("whisperServer and cohereOnnxServer wire lowerWindowsInferencePriority after spawning", () => {
  const whisperSource = fs.readFileSync(
    require.resolve("../../src/helpers/whisperServer.js"),
    "utf8"
  );
  assert.match(whisperSource, /lowerWindowsInferencePriority\(this\.process\?\.pid\)/);
  const cohereSource = fs.readFileSync(
    require.resolve("../../src/helpers/cohereOnnxServer.js"),
    "utf8"
  );
  assert.match(cohereSource, /lowerWindowsInferencePriority\(child\.pid\)/);
});
