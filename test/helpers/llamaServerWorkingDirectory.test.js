const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");

// ggml's backend loader opens [lib]ggml-<backend>-* libraries from the executable's
// directory and from the working directory, so the directory llama-server starts in
// decides whose code it loads.

const llamaServerPath = require.resolve("../../src/helpers/llamaServer.js");
const spawned = [];

function loadManagerClass() {
  const originalLoad = Module._load;
  const cached = require.cache[llamaServerPath];
  delete require.cache[llamaServerPath];
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "child_process") {
      return {
        ...originalLoad.call(this, request, parent, isMain),
        spawn: (binary, args, options) => {
          spawned.push({ binary, options });
          return Object.assign(new EventEmitter(), {
            pid: undefined,
            exitCode: null,
            killed: false,
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            kill() {
              this.killed = true;
            },
          });
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(llamaServerPath);
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[llamaServerPath] = cached;
    else delete require.cache[llamaServerPath];
  }
}

test("llama-server starts in its binary's directory, not the temp directory", async () => {
  const LlamaServerManager = loadManagerClass();
  const binaries = [
    path.join(path.sep, "opt", "OpenWhispr", "resources", "bin", "llama", "llama-server"),
    path.join(os.homedir(), ".config", "OpenWhispr", "bin", "llama-vulkan", "llama-server-vulkan"),
  ];

  for (const binary of binaries) {
    const manager = new LlamaServerManager();
    manager.checkHealth = async () => true;
    manager.checkPortOwner = async () => "child";
    await manager._startWithBinary(binary, [], {}, 1000);
    manager.stopHealthCheck?.();
  }

  assert.deepEqual(
    spawned.map(({ binary }) => binary),
    binaries
  );
  for (const { binary, options } of spawned) {
    assert.equal(options.cwd, path.dirname(binary));
    assert.notEqual(options.cwd, os.tmpdir());
  }
});
