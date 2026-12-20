const test = require("node:test");
const assert = require("node:assert/strict");

const { dedupeAndSortInstalledApps, isSelfApp } = require("../../src/helpers/installedApps");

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
