const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { verifyNoGgmlBesideWhisperServer } = require("../../scripts/afterPack");

function makeBinDir(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "afterpack-bin-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "");
  }
  return dir;
}

test("passes when llama.cpp's ggml libraries are only in bin/llama", (t) => {
  const dir = makeBinDir(t, [
    "whisper-server-win32-x64.exe",
    "msvcp140.dll",
    "ow-onnxrt.dll",
    "llama/llama-server-win32-x64-cpu.exe",
    "llama/ggml-base.dll",
    "llama/ggml-rpc.dll",
    "llama/libggml-base.0.dylib",
    "llama/libggml-base.so.0",
  ]);
  assert.doesNotThrow(() => verifyNoGgmlBesideWhisperServer(dir));
});

for (const library of [
  "ggml-rpc.dll",
  "GGML-BASE.DLL",
  "ggml-cpu-haswell.dll",
  "libggml-base.0.29.0.dylib",
  "libggml-cpu-haswell.so",
  "libggml-base.so.0",
]) {
  test(`fails when ${library} sits beside whisper-server`, (t) => {
    const dir = makeBinDir(t, ["whisper-server-win32-x64.exe", library]);
    assert.throws(
      () => verifyNoGgmlBesideWhisperServer(dir),
      new RegExp(`${library.replace(/\./g, "\\.")} must not ship`)
    );
  });
}

const { verifyWindowsLlamaRuntime } = require("../../scripts/afterPack");
const { WINDOWS_MSVC_RUNTIME_LIBRARIES } = require("../../src/helpers/whisperCppRelease");

test("passes when bin/llama carries the MSVC runtime", (t) => {
  const dir = makeBinDir(
    t,
    WINDOWS_MSVC_RUNTIME_LIBRARIES.map((library) => `llama/${library}`)
  );
  assert.doesNotThrow(() => verifyWindowsLlamaRuntime(dir));
});

// Whisper's copies in bin don't count: the loader looks beside llama-server.
test("fails when the MSVC runtime is only beside whisper-server", (t) => {
  const dir = makeBinDir(t, [...WINDOWS_MSVC_RUNTIME_LIBRARIES, "llama/llama.dll"]);
  assert.throws(() => verifyWindowsLlamaRuntime(dir), /msvcp140\.dll.*missing from .*llama/);
});
