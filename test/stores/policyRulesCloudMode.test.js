const test = require("node:test");
const assert = require("node:assert/strict");

test("OpenWhispr Cloud is unavailable only in a build without accounts", async () => {
  const { isCloudModeUnavailable, filterModeOptionsByPolicy, isModeAllowedByPolicy } =
    await import("../../src/stores/policyRules.ts");

  assert.equal(isCloudModeUnavailable("openwhispr", false), true);
  for (const mode of ["providers", "local", "self-hosted", "enterprise"]) {
    assert.equal(isCloudModeUnavailable(mode, false), false, mode);
  }
  assert.equal(isCloudModeUnavailable("openwhispr", true), false);

  // Tests build without vite.config.mjs, so accounts read as on and Cloud stays offered.
  const unmanaged = { status: "unmanaged", policy: null };
  const options = [{ id: "openwhispr" }, { id: "local" }];
  assert.deepEqual(filterModeOptionsByPolicy(options, "transcription", unmanaged), options);
  assert.equal(isModeAllowedByPolicy(unmanaged, "transcription", "openwhispr"), true);
});
