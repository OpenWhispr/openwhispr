const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  SOURCE_SHA256,
  TARGETS,
  WHISPER_CPP_VERSION,
  cmakeConfigureArgs,
  isCompleteInstall,
} = require("../../scripts/build-whisper-cpp");

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "whisper-build-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("builds whisper-server for macOS only", () => {
  assert.deepEqual(Object.keys(TARGETS).sort(), ["darwin-arm64", "darwin-x64"]);
  assert.equal(TARGETS["darwin-arm64"].outputName, "whisper-server-darwin-arm64");
  assert.equal(TARGETS["darwin-x64"].outputName, "whisper-server-darwin-x64");
});

test("builds from a pinned upstream release", () => {
  assert.match(WHISPER_CPP_VERSION, /^v\d+\.\d+\.\d+$/);
  assert.match(SOURCE_SHA256, /^[0-9a-f]{64}$/);
});

test("Apple Silicon build is a static binary with Metal and the server's minimum macOS", () => {
  const args = cmakeConfigureArgs("darwin-arm64", "/src", "/build");
  assert.ok(args.includes("-DBUILD_SHARED_LIBS=OFF"));
  assert.ok(args.includes("-DGGML_METAL=ON"));
  assert.ok(args.includes("-DCMAKE_OSX_ARCHITECTURES=arm64"));
  assert.ok(args.includes("-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0"));
  assert.ok(args.includes("-DWHISPER_CURL=OFF"));
  assert.ok(args.includes("-DWHISPER_SDL2=OFF"));
});

test("Intel build turns Metal and native CPU tuning off", () => {
  const args = cmakeConfigureArgs("darwin-x64", "/src", "/build");
  assert.ok(args.includes("-DGGML_METAL=OFF"));
  assert.ok(args.includes("-DGGML_NATIVE=OFF"));
  assert.ok(args.includes("-DCMAKE_OSX_ARCHITECTURES=x86_64"));
});

test("an install is complete only with the binary and a marker for this source", (t) => {
  const binDir = makeDir(t);
  const marker = path.join(binDir, ".whisper-cpp-darwin-arm64.json");
  const binary = path.join(binDir, "whisper-server-darwin-arm64");

  assert.equal(isCompleteInstall("darwin-arm64", binDir), false);

  fs.writeFileSync(binary, "");
  assert.equal(isCompleteInstall("darwin-arm64", binDir), false);

  fs.writeFileSync(marker, JSON.stringify({ version: "0.0.12", libraries: [] }));
  assert.equal(isCompleteInstall("darwin-arm64", binDir), false);

  fs.writeFileSync(
    marker,
    JSON.stringify({ version: WHISPER_CPP_VERSION, source: SOURCE_SHA256, libraries: [] })
  );
  assert.equal(isCompleteInstall("darwin-arm64", binDir), true);
  assert.equal(isCompleteInstall("win32-x64", binDir), false);
});
