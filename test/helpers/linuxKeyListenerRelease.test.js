const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// In GNOME Hold the evdev listener stays on the dictation hotkey as a spare
// release source (windowManager.reconcileNativeKeyListeners), because Mutter
// sends no Deactivated when a modifier is released before the hotkey's own key.
test(
  "the key listener holds a chord until the first of its keys comes up",
  { skip: process.platform !== "linux" && "compiles a Linux helper", timeout: 60_000 },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "linux-key-listener-release-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const binary = path.join(dir, "listener-test");
    const build = spawnSync(
      "cc",
      [
        "-Wall",
        "-Wextra",
        path.join(__dirname, "../native/linuxModifierFirstRelease.c"),
        "-o",
        binary,
      ],
      { encoding: "utf8", timeout: 30_000 }
    );
    if (build.error?.code === "ENOENT") {
      t.skip("cc is not installed");
      return;
    }
    assert.equal(build.status, 0, build.stderr);

    const run = spawnSync(binary, { encoding: "utf8", timeout: 5_000 });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "KEY_DOWN\n-- held\nKEY_UP\n-- first key up\n".repeat(3));
  }
);
