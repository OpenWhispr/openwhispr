const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// A failed launch leaves no trace at the default log level, and a packaged
// Windows build has no console, so startup failures keep a log of their own
// that a support request can attach (#2555).

const modulePath = require.resolve("../../src/helpers/startupFailureLog");
const originalLoad = Module._load;
let userDataDir;

Module._load = function loadWithStubs(request, parent, isMain) {
  if (parent?.filename === modulePath && request === "electron") {
    return { app: { getPath: () => userDataDir, getVersion: () => "9.9.9" } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

function load() {
  delete require.cache[modulePath];
  return require(modulePath);
}

function logPath() {
  return path.join(userDataDir, "logs", "startup-failure.log");
}

function logLines() {
  return fs.readFileSync(logPath(), "utf8").trim().split("\n");
}

test.beforeEach(() => {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "startup-failure-log-"));
});

test.afterEach(() => {
  fs.rmSync(userDataDir, { recursive: true, force: true });
});

test.after(() => {
  Module._load = originalLoad;
});

test("a failure is written with the version and the OS build, at any level", () => {
  const { writeStartupFailureLog } = load();
  const written = writeStartupFailureLog("Startup failed", { errno: -2 });

  assert.equal(written, logPath());
  const [line] = logLines();
  assert.match(line, /^\[\d{4}-\d{2}-\d{2}T[^\]]+\] \[9\.9\.9\] \[\w+ [^\]]+\] Startup failed /);
  assert.ok(line.includes(`[${process.platform} ${os.release()}]`));
  assert.match(line, /\{"errno":-2\}$/);
});

test("launches append, so the one before a repair is kept", () => {
  load().writeStartupFailureLog("Process gone during startup", { process: "GPU" });
  load().writeStartupFailureLog("Startup failed");

  const lines = logLines();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /Process gone during startup \{"process":"GPU"\}$/);
  assert.match(lines[1], /Startup failed$/);
});

test("the log starts over once it passes its size limit", () => {
  const { MAX_LOG_BYTES, writeStartupFailureLog } = load();
  fs.mkdirSync(path.dirname(logPath()), { recursive: true });
  fs.writeFileSync(logPath(), "x".repeat(MAX_LOG_BYTES - 10));

  writeStartupFailureLog("Startup failed", { errno: -2 });

  const lines = logLines();
  assert.equal(lines.length, 1);
  assert.match(lines[0], /Startup failed/);
});

test("a log that can't be written returns null and never throws", () => {
  fs.writeFileSync(path.join(userDataDir, "logs"), "a file where the folder should be");
  const { writeStartupFailureLog } = load();

  assert.equal(writeStartupFailureLog("Startup failed", {}), null);
  const circular = {};
  circular.self = circular;
  assert.doesNotThrow(() => writeStartupFailureLog("Startup failed", circular));
});

test("the shareable log masks redirected user data even inside nested metadata", () => {
  load().writeStartupFailureLog("Startup failed", {
    exits: [{ name: path.join(userDataDir, "child") }],
  });
  const [line] = logLines();
  assert.ok(line.includes("%USERDATA%"));
  assert.ok(!line.includes(path.basename(userDataDir)));
});
