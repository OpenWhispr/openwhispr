const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

let userDataDir;
const fakeSidecars = [];
const electronPath = require.resolve("electron");
require.cache[electronPath] = {
  exports: {
    app: {
      getPath: () => userDataDir,
      isReady: () => false,
    },
  },
};

const sidecarPidFile = require("../../src/helpers/sidecarPidFile");
const { reapStaleSidecars, waitForExit } = require("../../src/helpers/sidecarReaper");

// Short graces keep the escalation path fast; the poll interval is 200ms so
// anything comfortably above that works.
const GRACES = { sigtermGraceMs: 1000, sigkillGraceMs: 1000 };

function createUserDataDir(t) {
  userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-sidecar-reaper-"));
  const dir = userDataDir;
  // Windows can't remove an executable that is running, or for a moment after it is killed.
  t.after(() => {
    fakeSidecars.splice(0).forEach((child) => child.kill("SIGKILL"));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return dir;
}

// The script filename must contain "qdrant" so processCommand() matches the
// expected binary fragment for the qdrant sidecar. tasklist on Windows reports only
// the image name, so there the fake runs from a copy of node carrying that name.
function spawnFakeSidecar({ scriptName, ignoreSigterm }) {
  const handler = ignoreSigterm ? 'process.on("SIGTERM", () => {});' : "";
  const scriptPath = path.join(userDataDir, scriptName);
  fs.writeFileSync(scriptPath, `${handler}console.log("ready");setInterval(() => {}, 1000);`);
  let command = process.execPath;
  if (process.platform === "win32") {
    command = path.join(userDataDir, scriptName.replace(/\.js$/, ".exe"));
    fs.copyFileSync(process.execPath, command);
  }
  const child = spawn(command, [scriptPath], { stdio: ["ignore", "pipe", "ignore"] });
  fakeSidecars.push(child);
  return new Promise((resolve) => {
    child.stdout.once("data", () => resolve(child));
  });
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntilDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
}

test("kills a responsive stale sidecar and clears its entry", async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar({ scriptName: "qdrant-fake.js", ignoreSigterm: false });
  sidecarPidFile.write("qdrant", child.pid);

  await reapStaleSidecars(GRACES);

  assert.equal(await waitUntilDead(child.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

test("escalates to SIGKILL when a stale sidecar ignores SIGTERM", async (t) => {
  if (process.platform === "win32") return t.skip("Windows has no SIGTERM to ignore");
  createUserDataDir(t);
  const child = await spawnFakeSidecar({ scriptName: "qdrant-stuck.js", ignoreSigterm: true });
  sidecarPidFile.write("qdrant", child.pid);

  await reapStaleSidecars(GRACES);

  assert.equal(await waitUntilDead(child.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

test("does not kill a reused PID that is no longer the sidecar binary", async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar({ scriptName: "other-app.js", ignoreSigterm: false });
  sidecarPidFile.write("qdrant", child.pid);

  await reapStaleSidecars(GRACES);

  assert.equal(isAlive(child.pid), true);
  assert.deepEqual(sidecarPidFile.readAll(), []);
});

// qdrantManager's unhealthy-restart path uses waitForExit to verify the old
// process is gone before spawning a replacement.
test("waitForExit distinguishes a live process from a dead one", async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar({ scriptName: "qdrant-wait.js", ignoreSigterm: false });

  assert.equal(await waitForExit(child.pid, 400), false);

  process.kill(child.pid, "SIGKILL");
  assert.equal(await waitForExit(child.pid, 2000), true);
});

test("clears entries for processes that already exited", async (t) => {
  createUserDataDir(t);
  const child = await spawnFakeSidecar({ scriptName: "qdrant-gone.js", ignoreSigterm: false });
  sidecarPidFile.write("qdrant", child.pid);
  process.kill(child.pid, "SIGKILL");
  assert.equal(await waitUntilDead(child.pid), true);

  await reapStaleSidecars(GRACES);

  assert.deepEqual(sidecarPidFile.readAll(), []);
});
