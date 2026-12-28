const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const os = require("os");
const cp = require("child_process");

const { buildLinuxWrapperScript } = require("../../scripts/lib/linux-launcher.js");

const linuxOnly = { skip: process.platform !== "linux" && "the Linux launcher is a bash script" };
const BINARY_NAME = "open-whispr";
const SCALE_FLAG = "--force-device-scale-factor";

// hyprctl output is parsed as text rather than JSON so the launcher does not
// depend on jq, so the stub reproduces its exact shape.
const MONITORS = [
  "Monitor DP-1 (ID 0):",
  "\t3840x2160@60.00000 at 0x0",
  "\tscale: 1.0",
  "\tfocused: no",
  "",
  "Monitor eDP-1 (ID 1):",
  "\t3072x1920@60.00000 at 3840x0",
  "\tscale: 1.6",
  "\tfocused: yes",
  "",
].join("\n");

function setupLauncher(
  t,
  { zeroScaling = "bool: true", monitors = MONITORS, hyprctl = true } = {}
) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "linux-launcher-scale-test-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const appDir = path.join(tmp, "app");
  const stubBin = path.join(tmp, "stub-bin");
  const argsFile = path.join(tmp, "args.txt");
  fs.mkdirSync(appDir);
  fs.mkdirSync(stubBin);
  fs.mkdirSync(path.join(tmp, "xdg"));

  const wrapperPath = path.join(appDir, BINARY_NAME);
  fs.writeFileSync(wrapperPath, buildLinuxWrapperScript(BINARY_NAME), { mode: 0o755 });

  fs.writeFileSync(
    path.join(appDir, `${BINARY_NAME}-app`),
    `#!/bin/bash\nprintf '%s\\n' "$@" > "${argsFile}"\n`,
    { mode: 0o755 }
  );

  // The sandbox probe runs first; keep it quiet so only scale flags show up.
  fs.writeFileSync(path.join(stubBin, "unshare"), "#!/bin/bash\nexit 0\n", { mode: 0o755 });

  if (hyprctl) {
    // The fixture goes through a file: printf would not turn the tabs and
    // newlines hyprctl emits back into real characters.
    const monitorsFile = path.join(tmp, "monitors.txt");
    fs.writeFileSync(monitorsFile, monitors);
    const script = [
      "#!/bin/bash",
      `if [ "$1" = "getoption" ]; then printf '%s\\nset: true\\n' ${JSON.stringify(zeroScaling)}; exit 0; fi`,
      `if [ "$1" = "monitors" ]; then cat ${JSON.stringify(monitorsFile)}; exit 0; fi`,
      "exit 1",
    ].join("\n");
    fs.writeFileSync(path.join(stubBin, "hyprctl"), script, { mode: 0o755 });
  }

  return { tmp, stubBin, argsFile, wrapperPath };
}

function runLauncher(ctx, { env = {}, args = [] } = {}) {
  cp.spawnSync(ctx.wrapperPath, args, {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${ctx.stubBin}:${process.env.PATH}`,
      XDG_SESSION_TYPE: "wayland",
      XDG_CONFIG_HOME: path.join(ctx.tmp, "xdg"),
      HYPRLAND_INSTANCE_SIGNATURE: "test-sig",
      ...env,
    },
  });
  return fs.readFileSync(ctx.argsFile, "utf8").split("\n").filter(Boolean);
}

function scaleFlags(args) {
  return args.filter((arg) => arg.startsWith(`${SCALE_FLAG}=`));
}

test(
  "forces the focused monitor's scale when the compositor hands XWayland raw pixels",
  linuxOnly,
  (t) => {
    const args = runLauncher(setupLauncher(t), { env: { LC_ALL: "de_DE.UTF-8" } });

    assert.deepEqual(scaleFlags(args), [`${SCALE_FLAG}=1.6`]);
  }
);

test("leaves a compositor that upscales XWayland alone", linuxOnly, (t) => {
  const args = runLauncher(setupLauncher(t, { zeroScaling: "bool: false" }));

  assert.deepEqual(scaleFlags(args), []);
});

test("does not probe a session that is not Hyprland", linuxOnly, (t) => {
  const args = runLauncher(setupLauncher(t), { env: { HYPRLAND_INSTANCE_SIGNATURE: "" } });

  assert.deepEqual(scaleFlags(args), []);
});

test("does not probe an X11 session", linuxOnly, (t) => {
  const args = runLauncher(setupLauncher(t), { env: { XDG_SESSION_TYPE: "x11" } });

  assert.deepEqual(scaleFlags(args), []);
});

test("survives a session with no hyprctl on PATH", linuxOnly, (t) => {
  const args = runLauncher(setupLauncher(t, { hyprctl: false }));

  assert.deepEqual(scaleFlags(args), []);
});

function monitorAtScale(scale) {
  return ["Monitor eDP-1 (ID 0):", `\tscale: ${scale}`, "\tfocused: yes", ""].join("\n");
}

test("an unscaled display passes 1, so GDK_SCALE cannot double the UI", linuxOnly, (t) => {
  const args = runLauncher(setupLauncher(t, { monitors: monitorAtScale("1.00") }), {
    env: { GDK_SCALE: "2" },
  });

  assert.deepEqual(scaleFlags(args), [`${SCALE_FLAG}=1.00`]);
});

test("a zero or malformed scale is not passed on", linuxOnly, (t) => {
  for (const scale of ["0.00", "bogus"]) {
    const args = runLauncher(setupLauncher(t, { monitors: monitorAtScale(scale) }));
    assert.deepEqual(scaleFlags(args), []);
  }
});

test("a user flag in flags.conf or CLI wins over the probe", linuxOnly, (t) => {
  const ctx = setupLauncher(t);
  assert.deepEqual(scaleFlags(runLauncher(ctx, { args: [`${SCALE_FLAG}=2`] })), [
    `${SCALE_FLAG}=2`,
  ]);

  fs.writeFileSync(path.join(ctx.tmp, "xdg", `${BINARY_NAME}-flags.conf`), `${SCALE_FLAG}=1.5\n`);
  assert.deepEqual(scaleFlags(runLauncher(ctx)), [`${SCALE_FLAG}=1.5`]);
});

test("native Wayland override skips XWayland scale forcing", linuxOnly, (t) => {
  const ctx = setupLauncher(t);
  assert.deepEqual(scaleFlags(runLauncher(ctx, { args: ["--ozone-platform=wayland"] })), []);

  fs.writeFileSync(
    path.join(ctx.tmp, "xdg", `${BINARY_NAME}-flags.conf`),
    "--ozone-platform=wayland\n"
  );
  assert.deepEqual(scaleFlags(runLauncher(ctx)), []);
});
