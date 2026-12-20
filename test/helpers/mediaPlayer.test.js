const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const childProcess = require("node:child_process");
const fs = require("node:fs");

const modulePath = require.resolve("../../src/helpers/mediaPlayer");
const processUtilPath = require.resolve("../../src/utils/process");
const originalLoad = Module._load;
test.afterEach(() => {
  Module._load = originalLoad;
});

// Controllable child for missing executables, late closes, and inherited-pipe timeouts.
function createFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdoutDestroyed = false;
  child.stderrDestroyed = false;
  child.stdout.destroy = () => {
    child.stdoutDestroyed = true;
  };
  child.stderr.destroy = () => {
    child.stderrDestroyed = true;
  };
  child.exitCode = null;
  child.pid = 4242;
  child.killSignals = [];
  child.kill = (signal) => {
    child.killSignals.push(signal);
    return true;
  };
  child.fail = (err) => {
    child.emit("error", err);
    child.emit("close", -2);
  };
  child.finish = (status, stdout = "", stderr = "") => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.emit("close", status);
  };
  // Models a child that exited while a descendant still holds its pipes open.
  child.exitLeavingPipesOpen = (status, stdout = "") => {
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    child.exitCode = status;
    child.emit("exit", status, null);
  };
  return child;
}

function loadMediaPlayer({ existingPaths = () => false, warnThrows = false } = {}) {
  delete require.cache[modulePath];
  delete require.cache[processUtilPath];
  const calls = [];
  const logs = [];
  const spawn = (cmd, args, options) => {
    const child = createFakeChild();
    calls.push({ cmd: path.basename(cmd), args, options, child });
    return child;
  };
  const syncSpawn = () => {
    throw new Error(
      "no synchronous child-process call may run on the media pause/resume path (#2073)"
    );
  };
  const mockedRequesters = new Set([modulePath, processUtilPath]);
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (!mockedRequesters.has(parent?.filename)) {
      return originalLoad.call(this, request, parent, isMain);
    }
    const builtin = request.startsWith("node:") ? request.slice(5) : request;
    if (request === "./debugLogger") {
      return {
        debug: (message, meta) => logs.push({ level: "debug", message, meta }),
        info() {},
        warn: (message, meta) => {
          logs.push({ level: "warn", message, meta });
          if (warnThrows) throw new Error("log stream is broken");
        },
        error() {},
      };
    }
    if (builtin === "child_process") {
      return {
        ...childProcess,
        spawn,
        spawnSync: syncSpawn,
        execSync: syncSpawn,
        execFileSync: syncSpawn,
      };
    }
    if (builtin === "fs") {
      // Pin binary discovery so host downloads cannot change fallback selection.
      return {
        ...fs,
        existsSync: (p) => existingPaths(String(p)),
        accessSync: (p, ...args) =>
          existingPaths(String(p)) ? undefined : fs.accessSync(p, ...args),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  return { mediaPlayer: require(modulePath), calls, logs };
}

async function drain() {
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function waitForCall(calls, index) {
  for (let i = 0; i < 50 && calls.length <= index; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(calls.length > index, `expected spawn call #${index + 1}, saw ${calls.length}`);
  return calls[index];
}

// macOS never blocked the main thread, but it was already async and therefore
// already raced: _pauseMacOS only sets _didPause after two perl spawns, so a
// resume arriving in that window saw _didPause false, returned early, and left
// media paused until the next dictation ended.
const MAC_ADAPTER_PATHS = (p) =>
  p === "/usr/bin/perl" ||
  p.endsWith("mediaremote-adapter.pl") ||
  p.endsWith("MediaRemoteAdapter.framework");

test("darwin: queued resume waits for adapter pause bookkeeping", async () => {
  const { mediaPlayer, calls } = loadMediaPlayer({ existingPaths: MAC_ADAPTER_PATHS });
  const pausing = mediaPlayer.pauseMedia();
  const resuming = mediaPlayer.resumeMedia();
  (await waitForCall(calls, 0)).child.finish(0, '{"playing":true}');
  const pause = await waitForCall(calls, 1);
  assert.deepEqual(pause.args.slice(-2), ["send", "1"]);
  await drain();
  assert.equal(calls.length, 2);
  pause.child.finish(0);
  assert.equal(await pausing, true);
  const play = await waitForCall(calls, 2);
  assert.deepEqual(play.args.slice(-2), ["send", "0"]);
  play.child.finish(0);
  assert.equal(await resuming, true);
});

test("macOS: resumeMedia with restore=false clears pause bookkeeping inside queue", async () => {
  const { mediaPlayer } = loadMediaPlayer();
  mediaPlayer._didPause = true;
  mediaPlayer._pausedViaAdapter = true;

  assert.equal(await mediaPlayer.resumeMedia("session-1", false), false);
  assert.equal(mediaPlayer._didPause, false);
  assert.equal(mediaPlayer._pausedViaAdapter, false);
});

test("an idle player is never toggled by automatic pause or restore", async () => {
  const { mediaPlayer, calls } = loadMediaPlayer({ existingPaths: MAC_ADAPTER_PATHS });
  const pausing = mediaPlayer.pauseMedia();
  (await waitForCall(calls, 0)).child.finish(0, '{"playing":false}');
  assert.equal(await pausing, false);
  assert.equal(await mediaPlayer.resumeMedia(), false);
  assert.equal(calls.length, 1);
});

test("a stalled adapter releases the queue even when logging fails", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { mediaPlayer, calls } = loadMediaPlayer({
    existingPaths: MAC_ADAPTER_PATHS,
    warnThrows: true,
  });
  const pausing = mediaPlayer.pauseMedia();
  const probe = await waitForCall(calls, 0);
  t.mock.timers.tick(3000);
  assert.equal(probe.child.stdoutDestroyed, true);
  assert.equal(probe.child.stderrDestroyed, true);
  assert.equal(await pausing, false);
  assert.equal(await mediaPlayer.resumeMedia(), false);
});

test("a completed probe retains its result while inherited pipes stay open", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { mediaPlayer, calls } = loadMediaPlayer({ existingPaths: MAC_ADAPTER_PATHS });
  const pausing = mediaPlayer.pauseMedia();
  (await waitForCall(calls, 0)).child.exitLeavingPipesOpen(0, '{"playing":true}');
  t.mock.timers.tick(3000);
  (await waitForCall(calls, 1)).child.finish(0);
  assert.equal(await pausing, true);
  mediaPlayer.close();
  assert.equal(await mediaPlayer.resumeMedia(), false);
  assert.equal(calls.length, 2);
});
