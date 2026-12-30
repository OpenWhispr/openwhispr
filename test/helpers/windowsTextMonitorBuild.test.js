const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  downloadedHash,
  isBinaryUpToDate,
  obtainSteps,
} = require("../../scripts/build-windows-text-monitor");

const state = (overrides) => ({
  binaryExists: true,
  sourceExists: true,
  savedHash: "abc",
  currentHash: "abc",
  canCompile: true,
  ...overrides,
});

test("a compiled binary is current only while its source hash matches", () => {
  assert.equal(isBinaryUpToDate(state()), true);
  assert.equal(isBinaryUpToDate(state({ currentHash: "def" })), false);
  assert.equal(isBinaryUpToDate(state({ binaryExists: false })), false);
});

test("a downloaded binary is replaced as soon as a compiler is available", () => {
  const downloaded = downloadedHash("abc");
  assert.equal(isBinaryUpToDate(state({ savedHash: downloaded })), false);
  assert.equal(isBinaryUpToDate(state({ savedHash: downloaded, canCompile: false })), true);
});

test("a downloaded binary is fetched again when the source changes", () => {
  assert.equal(
    isBinaryUpToDate(
      state({ savedHash: downloadedHash("abc"), currentHash: "def", canCompile: false })
    ),
    false
  );
});

test("compiling comes first, and CI never falls back to a release", () => {
  assert.deepEqual(obtainSteps({ canCompile: true, inCI: false }), ["compile", "download"]);
  assert.deepEqual(obtainSteps({ canCompile: true, inCI: true }), ["compile"]);
  assert.deepEqual(obtainSteps({ canCompile: false, inCI: true }), ["download"]);
  assert.deepEqual(obtainSteps({ canCompile: false, inCI: false }), ["download"]);
});

test("a binary with no recorded hash is rebuilt, and one with no source is kept", () => {
  assert.equal(isBinaryUpToDate(state({ savedHash: null })), false);
  assert.equal(isBinaryUpToDate(state({ savedHash: null, canCompile: false })), false);
  assert.equal(isBinaryUpToDate(state({ savedHash: null, currentHash: null })), false);
  assert.equal(isBinaryUpToDate(state({ sourceExists: false, savedHash: null })), true);
});

test("Windows text monitor build script and CI workflow link oleacc and user32", () => {
  const buildScript = fs.readFileSync(
    path.join(__dirname, "../../scripts/build-windows-text-monitor.js"),
    "utf8"
  );
  const workflow = fs.readFileSync(
    path.join(__dirname, "../../.github/workflows/build-windows-text-monitor.yml"),
    "utf8"
  );

  for (const lib of ["oleacc.lib", "user32.lib", "-loleacc", "-luser32"]) {
    assert.ok(buildScript.includes(lib), `build script should link ${lib}`);
  }
  for (const lib of ["oleacc.lib", "user32.lib"]) {
    assert.ok(workflow.includes(lib), `workflow should link ${lib}`);
  }
});
