const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  isRequiredLlamaLibrary,
  removeLegacyBinFiles,
  removeUnusedLlamaLibraries,
} = require("../../scripts/download-llama-server");

function makeDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// What a 1.12.1/1.12.2 checkout or CI cache holds in resources/bin: llama.cpp's
// files beside whisper-server, which whisper-server's ggml_backend_load_all()
// picks up and crashes on.
const LEGACY_LLAMA_FILES = [
  "llama-server-darwin-arm64",
  "libggml-base.0.29.0.dylib",
  "libllama.0.dylib",
  "libmtmd.dylib",
];

const OTHER_BIN_FILES = [
  "whisper-server-darwin-arm64",
  "libonnxruntime.1.27.0.dylib",
  "sherpa-onnx-ws-darwin-arm64",
  "qdrant-darwin-arm64",
  "macos-fast-paste",
  ".whisper-cpp-darwin-arm64.json",
];

test("removes llama.cpp files an older layout left in bin and keeps everything else", (t) => {
  const binDir = makeDir(t, "llama-legacy-");
  for (const name of [...LEGACY_LLAMA_FILES, ...OTHER_BIN_FILES]) {
    fs.writeFileSync(path.join(binDir, name), "");
  }
  fs.mkdirSync(path.join(binDir, "llama"));
  fs.writeFileSync(path.join(binDir, "llama", "libggml-base.dylib"), "");

  removeLegacyBinFiles(binDir);

  assert.deepEqual(fs.readdirSync(binDir).sort(), [...OTHER_BIN_FILES, "llama"].sort());
  assert.ok(fs.existsSync(path.join(binDir, "llama", "libggml-base.dylib")));
});

test("excludes unused llama.cpp CLI impl libraries while keeping server and ggml libraries", (t) => {
  const required = [
    "libllama-server-impl.dylib",
    "libllama-common.0.9.0.dylib",
    "libllama.0.9.0.dylib",
    "libmtmd.0.9.0.dylib",
    "libggml-metal.0.29.0.dylib",
  ];
  const unused = [
    "libllama-batched-bench-impl.dylib",
    "libllama-bench-impl.dylib",
    "libllama-cli-impl.dylib",
    "libllama-completion-impl.dylib",
    "libllama-fit-params-impl.dylib",
    "libllama-perplexity-impl.dylib",
    "libllama-quantize-impl.dylib",
  ];

  for (const name of required) {
    assert.equal(isRequiredLlamaLibrary(name), true, `expected ${name} to be kept`);
  }
  for (const name of unused) {
    assert.equal(isRequiredLlamaLibrary(name), false, `expected ${name} to be excluded`);
  }

  const llamaDir = makeDir(t, "llama-unused-");
  for (const name of [...required, ...unused]) {
    fs.writeFileSync(path.join(llamaDir, name), "");
  }
  const removed = removeUnusedLlamaLibraries(llamaDir);
  assert.deepEqual(removed.sort(), unused.sort());
  assert.deepEqual(fs.readdirSync(llamaDir).sort(), required.sort());
});
