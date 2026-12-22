const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const { DesktopAgentClient } = require("../../src/helpers/desktop/desktopAgentClient");

const binary = (name) => path.resolve(__dirname, "../../resources/bin", name);

test(
  "macOS accessibility-only collection holds when the scoped application is gone",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const binaryPath = binary("macos-desktop-agent");
    if (!fs.existsSync(binaryPath)) return t.skip("macos-desktop-agent is not built");
    const client = new DesktopAgentClient({
      platform: "macos",
      binaryPath,
      pidTracker: { write: () => {}, clear: () => {} },
    });
    t.after(() => client.stop());
    const started = await client.start({
      fps: 0,
      scopedApp: "invalid.openwhispr.missing-app-fixture",
    });
    assert.equal(started.ok, true);
    const reply = await client.collectElements();
    assert.equal(reply.ok, false);
    assert.equal(reply.held, true);
    assert.equal(reply.reason, "scoped_app_not_running");
    assert.equal(reply.elements, undefined);
    assert.equal(reply.frontmostApp, undefined);
  }
);

test(
  "Linux reports its X11 backend and declines native Wayland without a display",
  { skip: process.platform !== "linux" },
  (t) => {
    const binaryPath = binary("linux-desktop-agent");
    if (!fs.existsSync(binaryPath)) return t.skip("linux-desktop-agent is not built");
    const capabilities = (display) =>
      JSON.parse(
        execFileSync(binaryPath, ["--capabilities"], {
          encoding: "utf8",
          env: { ...process.env, WAYLAND_DISPLAY: "wayland-0", DISPLAY: display },
        })
      );
    const unsupported = capabilities("");
    assert.equal(unsupported.reason, "wayland_display_unsupported");
    assert.deepEqual(unsupported.features, []);
    const x11 = capabilities(":0");
    assert.equal(x11.displayBackend, "x11");
    assert.ok(x11.features.includes("screen_capture"));
  }
);
