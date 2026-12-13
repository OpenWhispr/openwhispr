const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const modulePath = require.resolve("../../src/helpers/ensureYdotool");
const realLoad = Module._load;
let session = { isWayland: false, isKde: false, isWlroots: false };
let groupsOutput = "user input\n";
const commands = [];

function loadStatus() {
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === "electron") return { dialog: {} };
      if (request === "./linuxSession") return { getLinuxSessionInfo: () => session };
      if (request === "child_process") {
        return {
          spawnSync: () => {
            throw new Error("Settings diagnostics must not spawn synchronously");
          },
          execFile: (file, args, _options, callback) => {
            commands.push([file, ...args]);
            callback(null, {
              stdout:
                file === "groups" ? groupsOutput : file === "systemctl" ? "active\n" : "tool\n",
              stderr: "",
            });
          },
        };
      }
      if (request === "fs") {
        return {
          existsSync: () => {
            throw new Error("Settings diagnostics must not use synchronous filesystem probes");
          },
          constants: { W_OK: 2 },
          promises: {
            access: async (file) => {
              if (file === "/etc/NIXOS") throw new Error("not NixOS");
            },
            readdir: async () => [],
            readFile: async () => "ID=arch\n",
          },
        };
      }
    }
    return realLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[modulePath];
    return require(modulePath).getYdotoolStatus;
  } finally {
    Module._load = realLoad;
  }
}

test("Wayland diagnostics do not block main, skip irrelevant sessions, and match input group exactly", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const getYdotoolStatus = loadStatus();
  try {
    // win32 and non-Wayland linux share the same early return; one linux run covers both.
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    session = { isWayland: false, isKde: false, isWlroots: false };
    const nonWayland = await getYdotoolStatus();
    assert.equal(nonWayland.isWayland, false);
    assert.equal(nonWayland.isLinux, true);
    assert.deepEqual(commands, [], "other sessions need no tool or filesystem probes");

    session = { isWayland: true, isKde: true, isWlroots: false };
    groupsOutput = "user input\n";
    const status = await getYdotoolStatus();
    assert.equal(status.hasYdotool, true);
    assert.equal(status.daemonRunning, true);
    assert.equal(status.hasGroup, true);
    assert.equal(status.hasWlCopy, true, "KDE still probes its Wayland clipboard tool");
    assert.equal(
      commands.some(([file, tool]) => file === "which" && (tool === "xclip" || tool === "xsel")),
      false,
      "unused X11 clipboard tools are not probed"
    );

    commands.length = 0;
    groupsOutput = "user uinput\n";
    session = { isWayland: true, isKde: false, isWlroots: true, requiresWlCopy: true };
    const wlroots = await getYdotoolStatus();
    assert.equal(wlroots.requiresWlCopy, true);
    assert.equal(wlroots.hasWlCopy, true);
    assert.equal(wlroots.hasGroup, false, "uinput does not falsely match the input group");
    assert.ok(commands.some(([file, tool]) => file === "which" && tool === "wl-copy"));
    assert.ok(commands.some(([file, tool]) => file === "which" && tool === "ydotool"));

    // GNOME Wayland (neither KDE nor requiresWlCopy) skips probing wl-copy.
    commands.length = 0;
    session = { isWayland: true, isKde: false, isWlroots: false, requiresWlCopy: false };
    const gnome = await getYdotoolStatus();
    assert.equal(gnome.hasWlCopy, false);
    assert.equal(
      commands.some(([file, tool]) => file === "which" && tool === "wl-copy"),
      false
    );
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
    delete require.cache[modulePath];
  }
});

test("Wayland diagnostics handle command failures, pgrep fallback, udev rules, NixOS, and async ensureYdotool", async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalSession = process.env.XDG_SESSION_TYPE;
  Module._load = function (request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === "electron") return { dialog: { showMessageBox() {} } };
      if (request === "./debugLogger") return { debug() {}, info() {}, warn() {}, error() {} };
      if (request === "./linuxSession") {
        return {
          getLinuxSessionInfo: () => ({
            isWayland: true,
            isKde: false,
            isWlroots: false,
            requiresWlCopy: false,
          }),
        };
      }
      if (request === "child_process") {
        return {
          spawnSync: () => {
            throw new Error("ensureYdotool must not spawn synchronously");
          },
          execFile: (file, args, _options, callback) => {
            if (file === "systemctl") return callback(new Error("inactive"));
            if (file === "pgrep") return callback(null, { stdout: "1234\n", stderr: "" });
            if (file === "which" && args[0] === "wtype") return callback(new Error("missing"));
            if (file === "groups") return callback(null, { stdout: "wheel input\n", stderr: "" });
            callback(null, { stdout: "/usr/bin/tool\n", stderr: "" });
          },
        };
      }
      if (request === "fs") {
        return {
          existsSync: () => {
            throw new Error("ensureYdotool must not use synchronous filesystem probes");
          },
          constants: { W_OK: 2 },
          promises: {
            access: async () => {},
            readdir: async (dir) => (dir === "/etc/udev/rules.d" ? ["70-uinput.rules"] : []),
            readFile: async (file) =>
              file.endsWith(".rules") ? 'KERNEL=="uinput", GROUP="input"' : "ID=nixos\n",
          },
        };
      }
    }
    return realLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[modulePath];
    const { ensureYdotool, getYdotoolStatus } = require(modulePath);
    Object.defineProperty(process, "platform", { value: "linux", configurable: true });
    process.env.XDG_SESSION_TYPE = "wayland";
    const status = await getYdotoolStatus();
    assert.equal(status.daemonRunning, true, "falls back to pgrep when systemctl fails");
    assert.equal(status.hasWtype, false, "handles missing tools gracefully");
    assert.equal(status.hasUdevRule, true, "detects uinput udev rule");
    assert.equal(status.isNixOS, true, "detects NixOS");
    await ensureYdotool();
  } finally {
    Module._load = realLoad;
    Object.defineProperty(process, "platform", originalPlatform);
    if (originalSession === undefined) delete process.env.XDG_SESSION_TYPE;
    else process.env.XDG_SESSION_TYPE = originalSession;
    delete require.cache[modulePath];
  }
});
