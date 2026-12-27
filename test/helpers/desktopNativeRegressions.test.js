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

// Compile production functions against deterministic platform doubles. These tests run
// without a window server, a live accessibility bus or synthetic desktop input.
function runNativeProbe(t, helper, fixture, sections) {
  const source = fs.readFileSync(path.join(__dirname, "../../resources", helper), "utf8");
  const dir = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "desktop-probe-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [header, ranges] of Object.entries(sections)) {
    const code = ranges.map(([start, end]) => {
      const from = source.indexOf(start);
      const to = source.indexOf(end, from);
      assert.ok(from >= 0 && to > from, `Missing native code between ${start} and ${end}`);
      return source.slice(from, to);
    });
    fs.writeFileSync(path.join(dir, header), code.join("\n"));
  }
  const cpp = fixture.endsWith(".cpp");
  const executable = path.join(dir, "probe");
  execFileSync(cpp ? "c++" : "cc", [
    cpp ? "-std=c++17" : "-std=c11",
    "-I",
    dir,
    path.join(__dirname, "../native", fixture),
    "-o",
    executable,
  ]);
  execFileSync(executable, [], { timeout: 5000 });
}

test(
  "Windows chooses an exact executable, refuses collisions and aborts after blocked UIA lookup",
  { skip: process.platform === "win32" },
  (t) =>
    runNativeProbe(t, "windows-desktop-agent.cpp", "windowsDesktopProbe.cpp", {
      "resolver.h": [["struct ScopedResolveResult {", "bool compositeScopedWindowsOntoBlack("]],
      "invoke.h": [["    bool aborted() const {", "    static HWND resolveChildOrFocusedHwnd("]],
    })
);

test(
  "X11 scopes to client pixmaps, rejects ambiguity and stops before submit on Escape or caret failure",
  { skip: process.platform === "win32" },
  (t) =>
    runNativeProbe(t, "linux-desktop-agent.c", "linuxDesktopProbe.c", {
      "pixels.h": [
        ["typedef struct {\n    int x;\n    int y;", "static bool downscale_rgb("],
        ["static uint8_t extract_masked_channel(", "static bool capture_x11_root_rgb("],
      ],
      "scope.h": [
        ["static bool window_matches_scoped_app(", "static NameWindowPixmap load_window_pixmap("],
        ["static bool capture_client_pixmap(", "static KeySym resolve_x11_keysym("],
      ],
      "insert.h": [
        ["#ifdef HAVE_XINPUT2\nstatic int xi_opcode", "static bool type_utf8_via_xtest("],
        ["static const char *insert_background_text(", "\n#endif"],
      ],
    })
);
