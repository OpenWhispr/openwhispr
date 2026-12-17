const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const TextEditMonitor = require("../../src/helpers/textEditMonitor");

const darwinOnly = { skip: process.platform !== "darwin" };

function loadWithExecFileStub(execFileImpl) {
  const targetPath = require.resolve("../../src/helpers/textEditMonitor");
  const originalLoad = Module._load;
  const cached = require.cache[targetPath];
  delete require.cache[targetPath];
  Module._load = function loadStubbed(request, parent, isMain) {
    if (request === "child_process") {
      const real = originalLoad.call(this, request, parent, isMain);
      return { ...real, execFile: execFileImpl };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(targetPath);
  } finally {
    Module._load = originalLoad;
    if (cached) require.cache[targetPath] = cached;
    else delete require.cache[targetPath];
  }
}

function stubFrontmostPid(monitor, pid) {
  let invocations = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = () => resolve(pid);
  });
  monitor._readFrontmostPid = () => {
    invocations += 1;
    return gate;
  };
  return { release, count: () => invocations };
}

test("concurrent captures share one frontmost lookup", darwinOnly, async () => {
  const m = new TextEditMonitor();
  const lookup = stubFrontmostPid(m, 4242);

  const first = m.captureTargetPid();
  const second = m.captureTargetPid();
  lookup.release();

  assert.deepEqual(await Promise.all([first, second]), [4242, 4242]);
  assert.equal(lookup.count(), 1);
  assert.equal(m.lastTargetPid, 4242);
});

test("a just-completed capture is reused instead of respawning osascript", darwinOnly, async () => {
  const m = new TextEditMonitor();
  const lookup = stubFrontmostPid(m, 4242);

  const first = m.captureTargetPid();
  lookup.release();
  await first;

  assert.equal(await m.captureTargetPid(), 4242);
  assert.equal(lookup.count(), 1);
});

test("a failed capture is retried, not reused", darwinOnly, async () => {
  const m = new TextEditMonitor();
  let invocations = 0;
  m._readFrontmostPid = () => {
    invocations += 1;
    return Promise.resolve(invocations === 1 ? null : 4242);
  };

  assert.equal(await m.captureTargetPid(), null);
  assert.equal(await m.captureTargetPid(), 4242);
  assert.equal(invocations, 2);
});

test("captures refresh once the reuse window has passed", darwinOnly, async () => {
  const m = new TextEditMonitor();
  let invocations = 0;
  m._readFrontmostPid = () => {
    invocations += 1;
    return Promise.resolve(invocations === 1 ? 1111 : 2222);
  };

  assert.equal(await m.captureTargetPid(), 1111);
  m._lastCaptureAt = Date.now() - 10_000;
  assert.equal(await m.captureTargetPid(), 2222);
  assert.equal(m.lastTargetPid, 2222);
});

test("native frontmost helper resolves valid PID directly without spawning osascript", async (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  t.after(() => Object.defineProperty(process, "platform", originalPlatform));

  let osascriptCalls = 0;
  const StubbedMonitor = loadWithExecFileStub((_cmd, _args, _opts, cb) => {
    osascriptCalls += 1;
    cb(null, "9999\n");
  });

  const m = new StubbedMonitor({ platform: "darwin" });
  m._nativeFrontmostPid = () => 4242;

  assert.equal(await m.captureTargetPid(), 4242);
  assert.equal(osascriptCalls, 0);
});

test("native frontmost helper disables itself on throw and falls back to osascript", async (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  t.after(() => Object.defineProperty(process, "platform", originalPlatform));

  let osascriptCalls = 0;
  const StubbedMonitor = loadWithExecFileStub((_cmd, _args, _opts, cb) => {
    osascriptCalls += 1;
    cb(null, "7777\n");
  });

  const m = new StubbedMonitor({ platform: "darwin" });
  let nativeCalls = 0;
  m._nativeFrontmostPid = () => {
    nativeCalls += 1;
    throw new Error("addon failure");
  };

  assert.equal(await m._readFrontmostPid(), 7777);
  assert.equal(m._nativeFrontmostPid, null);
  assert.equal(nativeCalls, 1);
  assert.equal(osascriptCalls, 1);

  assert.equal(await m._readFrontmostPid(), 7777);
  assert.equal(nativeCalls, 1);
  assert.equal(osascriptCalls, 2);
});

test("invalid native PIDs fall back to osascript and malformed fallback output resolves null", async (t) => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  t.after(() => Object.defineProperty(process, "platform", originalPlatform));

  let fallbackStdout = "5150\n";
  const StubbedMonitor = loadWithExecFileStub((_cmd, _args, _opts, cb) => {
    cb(null, fallbackStdout);
  });

  const m = new StubbedMonitor({ platform: "darwin" });
  for (const invalid of [null, 0, -5, 1.5, 0x80000000, "4242"]) {
    m._nativeFrontmostPid = () => invalid;
    assert.equal(await m._readFrontmostPid(), 5150);
  }

  m._nativeFrontmostPid = null;
  for (const badStdout of ["", "NaN", "0", "-1", "123abc"]) {
    fallbackStdout = badStdout;
    assert.equal(await m._readFrontmostPid(), null);
  }
});
