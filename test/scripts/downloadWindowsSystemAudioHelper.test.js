const test = require("node:test");
const assert = require("node:assert/strict");

const {
  TAG_PREFIX,
  readPinnedVersion,
  resolveReleaseTarget,
  shouldSkipInstalledBinary,
} = require("../../scripts/download-windows-system-audio-helper");

test("reads HELPER_VERSION from resources/windows-system-audio-helper.c", () => {
  const version = readPinnedVersion();
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.deepEqual(resolveReleaseTarget({ pinnedVersion: version, versionOverride: null }), {
    tag: `${TAG_PREFIX}${version}`,
    expectedVersion: version,
  });
});

test("replaces an installed binary unless its version matches the target tag", () => {
  const pinned = resolveReleaseTarget({ pinnedVersion: "1.3.0", versionOverride: null });
  assert.equal(
    shouldSkipInstalledBinary({
      installedVersion: "1.3.0",
      expectedVersion: pinned.expectedVersion,
    }),
    true
  );
  assert.equal(
    shouldSkipInstalledBinary({
      installedVersion: "1.3.0",
      expectedVersion: pinned.expectedVersion,
      forceDownload: true,
    }),
    false
  );
  assert.equal(
    shouldSkipInstalledBinary({
      installedVersion: null,
      expectedVersion: pinned.expectedVersion,
    }),
    false
  );

  // Overriding WINDOWS_SYSTEM_AUDIO_HELPER_VERSION must replace a cached 1.3.0 binary.
  const override = resolveReleaseTarget({
    pinnedVersion: "1.3.0",
    versionOverride: "windows-system-audio-helper-v1.3.1",
  });
  assert.equal(override.expectedVersion, "1.3.1");
  assert.equal(
    shouldSkipInstalledBinary({
      installedVersion: "1.3.0",
      expectedVersion: override.expectedVersion,
    }),
    false
  );
  assert.equal(
    shouldSkipInstalledBinary({
      installedVersion: "1.3.1",
      expectedVersion: override.expectedVersion,
    }),
    true
  );

  const customTag = resolveReleaseTarget({
    pinnedVersion: "1.3.0",
    versionOverride: "custom-dev-tag",
  });
  assert.equal(customTag.expectedVersion, null);
  assert.equal(
    shouldSkipInstalledBinary({
      installedVersion: "1.3.0",
      expectedVersion: customTag.expectedVersion,
    }),
    false
  );
  assert.equal(
    shouldSkipInstalledBinary({
      installedVersion: null,
      expectedVersion: customTag.expectedVersion,
    }),
    false
  );
});
