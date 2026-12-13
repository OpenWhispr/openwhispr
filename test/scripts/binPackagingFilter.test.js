const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { FileMatcher } = require("app-builder-lib/out/fileMatcher");

const config = require("../../electron-builder.json");

// What electron-builder copies from resources/bin, decided by its own matcher
function packagedFromBin(t, files) {
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "bin-filter-"));
  t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
  const entry = config.extraResources.find((resource) => resource.from === "resources/bin/");
  const filter = new FileMatcher(binDir, "bin", (pattern) => pattern, entry.filter).createFilter();
  return files.filter((file) => {
    const fullPath = path.join(binDir, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, "");
    return filter(fullPath, fs.statSync(fullPath));
  });
}

test("ships llama-server and every library beside it from bin/llama", (t) => {
  const llamaFiles = [
    "llama/llama-server-darwin-arm64",
    "llama/libggml-base.0.dylib",
    "llama/llama-server-win32-x64-cpu.exe",
    "llama/ggml-base.dll",
    "llama/libomp140.x86_64.dll",
    "llama/msvcp140.dll",
    "llama/llama-server-linux-x64-cpu",
    "llama/libggml-base.so.0",
  ];
  assert.deepEqual(packagedFromBin(t, llamaFiles), llamaFiles);
});

// Only afterPack's ggml check keeps a stale root copy out: bin's *.dll,
// *.dylib and *.so* patterns would ship it
test("no longer ships a llama-server left in bin itself", (t) => {
  assert.deepEqual(
    packagedFromBin(t, ["llama-server-darwin-arm64", "llama-server-linux-x64-cpu"]),
    []
  );
});
