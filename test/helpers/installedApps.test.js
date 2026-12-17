const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  dedupeAndSortInstalledApps,
  extractExecBinary,
  isSelfApp,
  listDictationTargetApps,
  parseDesktopFile,
  _resetInstalledAppsCacheForTests,
} = require("../../src/helpers/installedApps");

test("dedupeAndSortInstalledApps removes OpenWhispr, strips bidi marks, dedupes, and sorts", () => {
  const apps = dedupeAndSortInstalledApps([
    { name: "Terminal", appId: "com.apple.Terminal" },
    { name: "OpenWhispr", appId: "com.openwhispr.app" },
    { name: "open-whispr", appId: "open-whispr" },
    { name: "\u200eWhatsApp", appId: "net.whatsapp.WhatsApp" },
    { name: "Cursor", appId: "com.todesktop.230313mzl4w4u92" },
    { name: "Cursor", appId: "com.todesktop.230313mzl4w4u92" },
    { name: "Electron", appId: "com.github.electron" },
    { name: "Obsidian", appId: "md.obsidian" },
  ]);

  assert.deepEqual(
    apps.map((a) => a.name),
    ["Cursor", "Obsidian", "Terminal", "WhatsApp"]
  );
  assert.equal(isSelfApp("open-whispr", ""), true);
  assert.equal(isSelfApp("OpenWhispr", ""), true);
  assert.equal(isSelfApp("Cursor", "com.todesktop.230313mzl4w4u92"), false);
});

test("extractExecBinary handles quoted paths, env/Snap prefixes, and Flatpak commands", () => {
  assert.equal(extractExecBinary('"/opt/My App/my-app" %U'), "my-app");
  assert.equal(extractExecBinary("env FOO=1 /usr/bin/code --new-window"), "code");
  assert.equal(
    extractExecBinary(
      "env BAMF_DESKTOP_FILE_HINT=/var/lib/snapd/desktop/applications/slack_slack.desktop /snap/bin/slack %U"
    ),
    "slack"
  );
  assert.equal(extractExecBinary("/usr/bin/env -u WAYLAND_DISPLAY FOO=1 /usr/bin/code %F"), "code");
  assert.equal(
    extractExecBinary(
      "/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=slack com.slack.Slack %U"
    ),
    "slack"
  );
  assert.equal(extractExecBinary("/usr/bin/flatpak run com.spotify.Client %U"), "");
  assert.equal(extractExecBinary(""), "");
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

    const binaryFallbackPath = path.join(tmpDir, "org.example.Editor.desktop");
    fs.writeFileSync(
      binaryFallbackPath,
      '[Desktop Entry]\nType=Application\nName=Example Editor\nExec="/opt/Example/example-editor" %F\n'
    );
    assert.deepEqual(parseDesktopFile(binaryFallbackPath), {
      name: "Example Editor",
      appId: "example-editor",
    });

    const flatpakFallbackPath = path.join(tmpDir, "com.spotify.Client.desktop");
    fs.writeFileSync(
      flatpakFallbackPath,
      "[Desktop Entry]\nType=Application\nName=Spotify\nExec=/usr/bin/flatpak run com.spotify.Client %U\n"
    );
    assert.deepEqual(parseDesktopFile(flatpakFallbackPath), {
      name: "Spotify",
      appId: "com.spotify.Client",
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

test("listDictationTargetApps returns empty array gracefully for unsupported platform", async () => {
  _resetInstalledAppsCacheForTests();
  const res = await listDictationTargetApps("freebsd");
  assert.deepEqual(res, { installedApps: [] });
});
