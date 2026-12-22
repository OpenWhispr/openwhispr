const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const LlamaServerManager = require("../../src/helpers/llamaServer.js");

const platformArch = `${process.platform}-${process.arch}`;
const ext = process.platform === "win32" ? ".exe" : "";
const BUNDLED_NAMES = [
  `llama-server-${platformArch}${ext}`,
  `llama-server-${platformArch}-cpu${ext}`,
  `llama-server${ext}`,
];

function withResources(t, files) {
  const resourcesPath = fs.mkdtempSync(path.join(os.tmpdir(), "llama-resources-"));
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(resourcesPath, file)), { recursive: true });
    fs.writeFileSync(path.join(resourcesPath, file), "");
  }
  const previous = Object.getOwnPropertyDescriptor(process, "resourcesPath");
  // Electron makes this property read-only, so assigning to it does nothing there.
  Object.defineProperty(process, "resourcesPath", { value: resourcesPath, configurable: true });
  t.after(() => {
    if (previous) Object.defineProperty(process, "resourcesPath", previous);
    else delete process.resourcesPath;
    fs.rmSync(resourcesPath, { recursive: true, force: true });
  });
  return resourcesPath;
}

function bundledPath(paths) {
  return paths.default || paths.cpu;
}

// whisper-server loads every ggml library in bin, so llama-server and its
// libraries ship in bin/llama and are only ever run from there.
test("runs the bundled llama-server from bin/llama", (t) => {
  const resourcesPath = withResources(t, [
    ...BUNDLED_NAMES.map((name) => path.join("bin", name)),
    ...BUNDLED_NAMES.map((name) => path.join("bin", "llama", name)),
  ]);

  const binary = bundledPath(new LlamaServerManager().getServerBinaryPaths());
  assert.equal(path.dirname(binary), path.join(resourcesPath, "bin", "llama"));
});

test("never runs a llama-server left in bin itself", (t) => {
  const resourcesPath = withResources(
    t,
    BUNDLED_NAMES.map((name) => path.join("bin", name))
  );

  const binary = bundledPath(new LlamaServerManager().getServerBinaryPaths());
  assert.notEqual(binary && path.dirname(binary), path.join(resourcesPath, "bin"));
});
