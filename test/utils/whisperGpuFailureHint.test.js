const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/whisperGpuFailureHint.ts");
const {
  describeExitCode,
  describeLaunchError,
} = require("../../src/helpers/whisperGpuFailureReason");

// What main saves when Node's spawn() throws for a binary Windows refuses to start
const blocked = (code) => describeLaunchError({ code });

test("#3511: a pack Windows refused to launch gets the Smart App Control hint", async () => {
  const { isGpuLaunchBlockedByWindows } = await load();

  assert.equal(isGpuLaunchBlockedByWindows(blocked("UNKNOWN"), "win32"), true);
  assert.equal(isGpuLaunchBlockedByWindows(blocked("EPERM"), "win32"), true);
  assert.equal(isGpuLaunchBlockedByWindows(blocked("EACCES"), "win32"), true);
});

test("#3822: a pack whose DLL Windows Code Integrity blocked gets the Smart App Control hint", async () => {
  const { isGpuLaunchBlockedByWindows } = await load();

  assert.equal(isGpuLaunchBlockedByWindows(describeExitCode(0xc0e90002), "win32"), true);
  assert.equal(isGpuLaunchBlockedByWindows(describeExitCode(0xc0000428), "win32"), true);
  assert.equal(isGpuLaunchBlockedByWindows(describeExitCode(0xc0e90002), "linux"), false);
  assert.equal(isGpuLaunchBlockedByWindows(describeExitCode(0xc0000428), "darwin"), false);
});

test("the hint stays off for other failures and other platforms", async () => {
  const { isGpuLaunchBlockedByWindows } = await load();

  // A binary that went missing is not a policy block
  assert.equal(isGpuLaunchBlockedByWindows("could not launch (ENOENT)", "win32"), false);
  assert.equal(isGpuLaunchBlockedByWindows("exit code 0xC0000005", "win32"), false);
  assert.equal(
    isGpuLaunchBlockedByWindows("CUDA error: no kernel image is available", "win32"),
    false
  );
  assert.equal(isGpuLaunchBlockedByWindows(blocked("UNKNOWN"), "linux"), false);
  assert.equal(isGpuLaunchBlockedByWindows(blocked("EACCES"), "linux"), false);
  assert.equal(isGpuLaunchBlockedByWindows(null, "win32"), false);
});
