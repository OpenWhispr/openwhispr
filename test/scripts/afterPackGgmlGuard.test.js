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
    "whisper-server-darwin-arm64",
    "libonnxruntime.dylib",
    "llama/llama-server-darwin-arm64",
    "llama/libggml-base.0.dylib",
    "llama/libggml-rpc.dylib",
  ]);
  assert.doesNotThrow(() => verifyNoGgmlBesideWhisperServer(dir));
});

for (const library of ["libggml-rpc.dylib", "LIBGGML-BASE.DYLIB", "libggml-base.0.29.0.dylib"]) {
  test(`fails when ${library} sits beside whisper-server`, (t) => {
    const dir = makeBinDir(t, ["whisper-server-darwin-arm64", library]);
    assert.throws(
      () => verifyNoGgmlBesideWhisperServer(dir),
      (error) => error.message.includes(`${library} must not ship`)
    );
  });
}
