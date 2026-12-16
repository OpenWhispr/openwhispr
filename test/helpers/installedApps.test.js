const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { dedupeAndSortApps, parseDesktopFile } = require("../../src/helpers/installedApps");

test("dedupeAndSortApps removes OpenWhispr, prefers open apps, and sorts alphabetically", () => {
  const { openApps, installedApps } = dedupeAndSortApps(
    [
      { name: "Terminal", appId: "com.apple.Terminal" },
      { name: "OpenWhispr", appId: "com.openwhispr.app" },
      { name: "Cursor", appId: "com.todesktop.230313mzl4w4u92" },
    ],
    [
      { name: "Cursor", appId: "com.todesktop.230313mzl4w4u92" },
      { name: "Obsidian", appId: "md.obsidian" },
      { name: "Linear", appId: "com.linear" },
      { name: "Electron", appId: "com.github.electron" },
    ]
  );

  assert.deepEqual(
    openApps.map((a) => a.name),
    ["Cursor", "Terminal"]
  );
  assert.deepEqual(
    installedApps.map((a) => a.name),
    ["Linear", "Obsidian"]
  );
  assert.ok(openApps.every((a) => a.isOpen === true));
  assert.ok(installedApps.every((a) => a.isOpen === false));
});

test("parseDesktopFile extracts Linux application entries and skips hidden ones", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-desktop-test-"));
  try {
    const visiblePath = path.join(tmpDir, "code.desktop");
    fs.writeFileSync(
      visiblePath,
      "[Desktop Entry]\nType=Application\nName=Visual Studio Code\nExec=/usr/bin/code %F\nStartupWMClass=Code\n"
    );
    assert.deepEqual(parseDesktopFile(visiblePath), {
      name: "Visual Studio Code",
      appId: "Code",
    });

    const hiddenPath = path.join(tmpDir, "helper.desktop");
    fs.writeFileSync(
      hiddenPath,
      "[Desktop Entry]\nType=Application\nName=Helper\nNoDisplay=true\n"
    );
    assert.equal(parseDesktopFile(hiddenPath), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
