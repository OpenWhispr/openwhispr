const test = require("node:test");
const assert = require("node:assert/strict");
const { mergeLinuxManifests } = require("../../scripts/merge-linux-update-manifests");

test("merges AppImage, deb, and rpm manifests with AppImage as the primary update path", () => {
  const appImage = {
    version: "1.12.5",
    files: [
      {
        url: "OpenWhispr-1.12.5-linux-x86_64.AppImage",
        sha512: "appimage-sha",
        size: 500,
        blockMapSize: 100,
      },
    ],
    path: "OpenWhispr-1.12.5-linux-x86_64.AppImage",
    sha512: "appimage-sha",
    releaseDate: "2026-12-07T00:00:00.000Z",
  };
  const deb = {
    version: "1.12.5",
    files: [{ url: "OpenWhispr-1.12.5-linux-amd64.deb", sha512: "deb-sha", size: 400 }],
    path: "OpenWhispr-1.12.5-linux-amd64.deb",
    sha512: "deb-sha",
    releaseDate: "2026-12-07T00:01:00.000Z",
  };
  const rpm = {
    version: "1.12.5",
    files: [{ url: "OpenWhispr-1.12.5-linux-x86_64.rpm", sha512: "rpm-sha", size: 380 }],
    path: "OpenWhispr-1.12.5-linux-x86_64.rpm",
    sha512: "rpm-sha",
    releaseDate: "2026-12-07T00:02:00.000Z",
  };

  // Pass deb first to verify AppImage is still selected as primary.
  const merged = mergeLinuxManifests([deb, appImage, rpm]);
  assert.equal(merged.version, "1.12.5");
  assert.equal(merged.path, appImage.path);
  assert.equal(merged.sha512, appImage.sha512);
  assert.deepEqual(
    merged.files.map((file) => file.url),
    [
      "OpenWhispr-1.12.5-linux-x86_64.AppImage",
      "OpenWhispr-1.12.5-linux-amd64.deb",
      "OpenWhispr-1.12.5-linux-x86_64.rpm",
    ]
  );
  assert.equal(merged.files[0].blockMapSize, 100);
});
