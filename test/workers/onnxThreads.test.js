const test = require("node:test");
const assert = require("node:assert/strict");
const { resolveIntraOpThreads } = require("../../src/workers/onnxThreads");

const mac = (performanceCores, cpuCount) =>
  resolveIntraOpThreads({
    platform: "darwin",
    arch: "arm64",
    cpuCount,
    getPerformanceCores: () => performanceCores,
  });

test("Apple Silicon uses its performance cores", () => {
  assert.equal(mac(4, 8), 4);
  assert.equal(mac(6, 12), 6);
  assert.equal(mac(10, 14), 10);
  assert.equal(mac(16, 24), 16);
});

test("Apple Silicon never drops below the default", () => {
  assert.equal(mac(2, 8), 4);
  for (const unreadable of [NaN, 0, -1, 2.5, undefined]) assert.equal(mac(unreadable, 10), 4);
});

test("a failing sysctl falls back to the default", () => {
  const threads = resolveIntraOpThreads({
    platform: "darwin",
    arch: "arm64",
    cpuCount: 10,
    getPerformanceCores: () => {
      throw new Error("unknown oid");
    },
  });
  assert.equal(threads, 4);
});

test("other machines keep half their CPUs, between 2 and 4, without asking sysctl", () => {
  const getPerformanceCores = () => assert.fail("sysctl was called");
  for (const [platform, arch] of [
    ["darwin", "x64"],
    ["win32", "x64"],
    ["linux", "arm64"],
  ]) {
    const threads = (cpuCount) =>
      resolveIntraOpThreads({ platform, arch, cpuCount, getPerformanceCores });
    assert.deepEqual([1, 2, 4, 6, 8, 16, 0].map(threads), [2, 2, 2, 3, 4, 4, 2]);
  }
});
