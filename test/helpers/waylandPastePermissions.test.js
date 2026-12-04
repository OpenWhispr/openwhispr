const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const ts = require("typescript");

const root = path.resolve(__dirname, "../..");

// Execute the production helper with no real process, device, or service access.
function loadSetup({ uinput = true, daemon = true, installed = true, group = false } = {}) {
  const dialogs = [];
  const calls = [];
  const fakeFs = {
    constants: { W_OK: 2 },
    existsSync: () => true,
    accessSync(device, mode) {
      assert.equal(device, "/dev/uinput");
      assert.equal(mode, 2);
      if (!uinput) throw new Error("EACCES");
    },
  };
  const spawnSync = (command, args) => {
    calls.push([command, args]);
    if (command === "which") return { status: installed ? 0 : 1 };
    if (command === "groups") return { stdout: Buffer.from(group ? "user input" : "user") };
    if (command === "systemctl") {
      return { stdout: Buffer.from(daemon ? "active" : "inactive") };
    }
    if (command === "pgrep") return { status: daemon ? 0 : 1 };
    throw new Error(`Unexpected command: ${command}`);
  };
  const module = { exports: {} };
  const mocks = {
    fs: fakeFs,
    os: { homedir: () => "/fixture" },
    child_process: { spawnSync },
    electron: { dialog: { showMessageBox: (options) => dialogs.push(options) } },
    "./linuxSession": { getLinuxSessionInfo: () => ({ isWayland: true }) },
    "./debugLogger": { debug() {}, info() {}, warn() {} },
  };
  vm.runInNewContext(fs.readFileSync(path.join(root, "src/helpers/ensureYdotool.js"), "utf8"), {
    module,
    exports: module.exports,
    Buffer,
    process: { platform: "linux", env: { XDG_SESSION_TYPE: "wayland" } },
    require(name) {
      assert.ok(name in mocks, `Unexpected import: ${name}`);
      return mocks[name];
    },
  });
  return { ...module.exports, dialogs, calls };
}

test("paste is ready with writable uinput and no input-group membership", async () => {
  const setup = loadSetup();
  await setup.ensureYdotool();
  assert.equal(setup.dialogs.length, 0);
});

test("missing uinput gives device setup without recommending keyboard-group access", async () => {
  const setup = loadSetup({ uinput: false });
  await setup.ensureYdotool();
  assert.equal(setup.dialogs.length, 1);
  const { detail } = setup.dialogs[0];
  assert.match(detail, /\/dev\/uinput/);
  assert.match(detail, /udevadm/);
  assert.doesNotMatch(detail, /usermod|logout\/login/);
});

test("missing paste packages still produce installation guidance", async () => {
  const setup = loadSetup({ installed: false });
  await setup.ensureYdotool();
  assert.equal(setup.dialogs.length, 1);
  assert.match(setup.dialogs[0].detail, /ydotool is not installed/);
  assert.match(setup.dialogs[0].detail, /ydotoold \(daemon\) is not installed/);
  assert.doesNotMatch(setup.dialogs[0].detail, /usermod/);
});

test("existing input-group membership does not hide missing uinput", async () => {
  const setup = loadSetup({ uinput: false, group: true });
  await setup.ensureYdotool();
  assert.equal(setup.dialogs.length, 1);
  assert.match(setup.dialogs[0].detail, /\/dev\/uinput/);
});

// Evaluate the actual checklist initializer, with real locale values, without
// mounting the unrelated settings page or invoking a command from its guides.
function pasteChecks(locale, isWlroots) {
  const file = ts.createSourceFile(
    "SettingsPage.tsx",
    fs.readFileSync(path.join(root, "src/components/SettingsPage.tsx"), "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const initializers = [];
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(file) === "checks") {
      initializers.push(node.initializer.getText(file));
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  assert.equal(initializers.length, 1);
  const messages = require(`../../src/locales/${locale}/translation.json`);
  return vm.runInNewContext(`(${initializers[0]})`, {
    ydotoolStatus: {
      isWlroots,
      hasWtype: true,
      hasUinput: true,
      hasYdotool: true,
      hasYdotoold: true,
      hasService: true,
      daemonRunning: true,
      hasGroup: false,
    },
    getLinuxPasteInstallCommands: () => [],
    t: (key, options) =>
      key.split(".").reduce((value, part) => value?.[part], messages) ??
      options?.defaultValue ??
      key,
  });
}

for (const locale of fs
  .readdirSync(path.join(root, "src/locales"))
  .filter((name) => fs.existsSync(path.join(root, "src/locales", name, "translation.json")))) {
  test(`${locale}: paste guide needs no keyboard group; Hold keeps its separate guidance`, () => {
    for (const isWlroots of [false, true]) {
      const checks = pasteChecks(locale, isWlroots);
      assert.doesNotMatch(JSON.stringify(checks), /usermod/);
      assert.ok(checks.filter((item) => item.required).every((item) => item.ok));
      const uinput = checks.find((item) => item.key === "hasUinput");
      assert.ok(uinput);
      assert.match(JSON.stringify(uinput.steps), /uinput/);
    }
    const messages = require(`../../src/locales/${locale}/translation.json`);
    assert.match(
      messages.settingsPage.general.hotkey.linuxPttPermissionDescription,
      /sudo usermod -aG input \$USER/
    );
  });
}
