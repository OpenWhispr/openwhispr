const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  BINARIES,
  copyRuntimeLibraries,
  isRequiredLlamaLibrary,
  removeLegacyBinFiles,
  removeUnusedLlamaLibraries,
} = require("../../scripts/download-llama-server");
const { WINDOWS_MSVC_RUNTIME_LIBRARIES } = require("../../src/helpers/whisperCppRelease");

function makeDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// What a 1.12.1/1.12.2 checkout or CI cache holds in resources/bin: llama.cpp's
// files beside whisper-server, which whisper-server's ggml_backend_load_all()
// picks up and crashes on.
const LEGACY_LLAMA_FILES = [
  "llama-server-win32-x64-cpu.exe",
  "llama-server-impl.dll",
  "llama.dll",
  "llama-common.dll",
  "mtmd.dll",
  "ggml.dll",
  "ggml-base.dll",
  "ggml-rpc.dll",
  "ggml-cpu-haswell.dll",
  "libomp.dll",
  "libomp140.x86_64.dll",
  "llama-server-darwin-arm64",
  "libggml-base.0.29.0.dylib",
  "libllama.0.dylib",
  "libmtmd.dylib",
  "libggml-cpu-haswell.so",
  "libllama.so.0.9.0",
];

const OTHER_BIN_FILES = [
  "whisper-server-win32-x64.exe",
  "whisper-server-darwin-arm64",
  "msvcp140.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
  "vcomp140.dll",
  "ow-onnxrt.dll",
  "libonnxruntime.1.27.0.dylib",
  "sherpa-onnx-ws-win32-x64.exe",
  "qdrant-darwin-arm64",
  "windows-key-listener.exe",
  ".whisper-cpp-win32-x64.json",
];

test("removes llama.cpp files an older layout left in bin and keeps everything else", (t) => {
  const binDir = makeDir(t, "llama-legacy-");
  for (const name of [...LEGACY_LLAMA_FILES, ...OTHER_BIN_FILES]) {
    fs.writeFileSync(path.join(binDir, name), "");
  }
  fs.mkdirSync(path.join(binDir, "llama"));
  fs.writeFileSync(path.join(binDir, "llama", "ggml-base.dll"), "");

  removeLegacyBinFiles(binDir);

  assert.deepEqual(fs.readdirSync(binDir).sort(), [...OTHER_BIN_FILES, "llama"].sort());
  assert.ok(fs.existsSync(path.join(binDir, "llama", "ggml-base.dll")));
});

// llama.cpp's DLLs import MSVCP140, VCRUNTIME140 and VCRUNTIME140_1, which its
// archive doesn't ship; they resolved only because whisper's copies shared bin.
test("the Windows llama-server carries the MSVC runtime into its own folder", (t) => {
  assert.deepEqual(BINARIES["win32-x64-cpu"].runtimeLibraries, WINDOWS_MSVC_RUNTIME_LIBRARIES);

  const binDir = makeDir(t, "llama-runtime-bin-");
  const llamaDir = makeDir(t, "llama-runtime-llama-");
  for (const library of WINDOWS_MSVC_RUNTIME_LIBRARIES) {
    fs.writeFileSync(path.join(binDir, library), library);
  }

  assert.deepEqual(copyRuntimeLibraries(BINARIES["win32-x64-cpu"], binDir, llamaDir), []);
  for (const library of WINDOWS_MSVC_RUNTIME_LIBRARIES) {
    assert.equal(fs.readFileSync(path.join(llamaDir, library), "utf8"), library);
  }
});

test("reports runtime libraries that whisper's download has not put in bin", (t) => {
  const binDir = makeDir(t, "llama-runtime-bin-");
  const llamaDir = makeDir(t, "llama-runtime-llama-");
  fs.writeFileSync(path.join(binDir, "msvcp140.dll"), "");

  assert.deepEqual(copyRuntimeLibraries(BINARIES["win32-x64-cpu"], binDir, llamaDir), [
    "vcruntime140.dll",
    "vcruntime140_1.dll",
    "vcomp140.dll",
  ]);
});

test("macOS and Linux need no runtime libraries beyond llama.cpp's own", (t) => {
  const binDir = makeDir(t, "llama-runtime-bin-");
  for (const key of ["darwin-arm64", "darwin-x64", "linux-x64-cpu"]) {
    assert.deepEqual(copyRuntimeLibraries(BINARIES[key], binDir, binDir), []);
  }
});

test("excludes unused llama.cpp CLI impl libraries while keeping server and ggml libraries", (t) => {
  const required = [
    "libllama-server-impl.dylib",
    "llama-server-impl.dll",
    "libllama-common.0.9.0.dylib",
    "llama-common.dll",
    "libllama.0.9.0.dylib",
    "llama.dll",
    "libmtmd.0.9.0.dylib",
    "mtmd.dll",
    "libggml-metal.0.29.0.dylib",
    "ggml-cpu-haswell.dll",
    "libomp.dll",
  ];
  const unused = [
    "libllama-batched-bench-impl.dylib",
    "libllama-bench-impl.dylib",
    "libllama-cli-impl.dylib",
    "libllama-completion-impl.dylib",
    "libllama-fit-params-impl.dylib",
    "libllama-perplexity-impl.dylib",
    "libllama-quantize-impl.dylib",
    "llama-bench-impl.dll",
    "llama-quantize-impl.dll",
    "libllama-cli-impl.so",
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
