const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const LinuxKeyManager = require("../../src/helpers/linuxKeyManager");

const EXPECTED = `Control+Up: ctrl KEY_UP
Control+Shift+Down: ctrl shift KEY_DOWN
Alt+Left: alt KEY_LEFT
Super+Right: super KEY_RIGHT
Control+Enter: ctrl KEY_ENTER
Control+Backspace: ctrl KEY_BACKSPACE
Control+Delete: ctrl KEY_DELETE
Insert: KEY_INSERT
Control+PrintScreen: ctrl KEY_SYSRQ
Numlock: KEY_NUMLOCK
Scrolllock: KEY_SCROLLLOCK
num0: KEY_KP0
Control+num9: ctrl KEY_KP9
numdec: KEY_KPDOT
numadd: KEY_KPPLUS
numsub: KEY_KPMINUS
nummult: KEY_KPASTERISK
numdiv: KEY_KPSLASH
MediaPlayPause: KEY_PLAYPAUSE
MediaStop: KEY_STOPCD
MediaNextTrack: KEY_NEXTSONG
MediaPreviousTrack: KEY_PREVIOUSSONG
Control+ArrowUp: ctrl KEY_UP
Control+Return: ctrl KEY_ENTER
Control+Del: ctrl KEY_DELETE
Capslock: KEY_CAPSLOCK
Control+D: ctrl KEY_D
Control+Shift+Space: ctrl shift KEY_SPACE
\`: KEY_GRAVE
Super+<: super KEY_102ND
F8: KEY_F8
CommandOrControl+F13: ctrl KEY_F13
RightAlt: right-alt modifiers-only
Control + Up: ctrl KEY_UP
Control+Super: ctrl super modifiers-only
Control+Alt: ctrl alt modifiers-only
Control+Foo: refused
Up+Down: refused
RightControl+Up: right-ctrl KEY_UP
Control+Shift+Plus: refused
LeftControl+Shift: refused
Control+: refused
Control++Up: refused
Control+Super+Fn: refused
: refused
after refusal: ctrl=0 shift=0 super=0 key=0
media node, MediaPlayPause: watched
keyboard, MediaPlayPause: watched
media node, F8: skipped
media node, Control+Super: skipped
keypad Enter, Control+Enter: watched
KEY_DOWN
KEY_UP
KEY_DOWN
KEY_UP
KEY_DOWN
KEY_UP
KEY_DOWN
KEY_UP
KEY_DOWN
KEY_UP
KEY_DOWN
KEY_UP
KEY_DOWN
KEY_UP
exit: 2
`;

// Keeps LinuxKeyManager.isRecognizedHotkey in lockstep with linux-key-listener.c
// on every platform (macOS/Windows CI included).
test("LinuxKeyManager.isRecognizedHotkey matches linux-key-listener.c's table and refusal rules", () => {
  const cSource = fs.readFileSync(
    path.join(__dirname, "../../resources/linux-key-listener.c"),
    "utf8"
  );
  const tableStart = cSource.indexOf("static const struct key_name KEY_NAMES[] = {");
  const tableEnd = cSource.indexOf("};", tableStart);
  assert.notEqual(tableStart, -1);
  assert.notEqual(tableEnd, -1);
  const cKeyNames = [...cSource.slice(tableStart, tableEnd).matchAll(/\{\s*"([^"]+)"\s*,/g)].map(
    (match) => match[1]
  );
  assert.ok(cKeyNames.length > 50, "extracted KEY_NAMES entries from linux-key-listener.c");

  for (const name of cKeyNames) {
    assert.equal(LinuxKeyManager.isRecognizedHotkey(name), true, `bare ${name}`);
    assert.equal(LinuxKeyManager.isRecognizedHotkey(`Control+${name}`), true, `Control+${name}`);
  }

  for (const line of EXPECTED.trim().split("\n")) {
    const colon = line.indexOf(":");
    if (
      colon === -1 ||
      line.startsWith("after refusal:") ||
      line.startsWith("media node,") ||
      line.startsWith("keyboard,") ||
      line.startsWith("keypad Enter,") ||
      line.startsWith("exit:")
    ) {
      continue;
    }
    const hotkey = line.slice(0, colon);
    const expectedRecognized = line.slice(colon + 2) !== "refused";
    assert.equal(
      LinuxKeyManager.isRecognizedHotkey(hotkey),
      expectedRecognized,
      `parity for "${hotkey}"`
    );
  }

  assert.equal(LinuxKeyManager.isRecognizedHotkey("   "), false);
  assert.equal(LinuxKeyManager.isRecognizedHotkey("+Up"), false);
  assert.equal(LinuxKeyManager.isRecognizedHotkey(`Control+${"A".repeat(250)}`), false);
});

// linux-key-listener drives Linux Hold without a desktop backend, and in GNOME,
// KDE and Hyprland Hold it is the spare release source. A key name it couldn't
// map used to be dropped, leaving the hotkey's modifiers alone to start dictation.
test(
  "the key listener watches every key the picker stores and refuses names it doesn't know",
  { skip: process.platform !== "linux" && "compiles a Linux helper", timeout: 60_000 },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "linux-key-listener-hotkey-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const binary = path.join(dir, "listener-test");
    const build = spawnSync(
      "cc",
      [
        "-Wall",
        "-Wextra",
        path.join(__dirname, "../native/linuxKeyListenerHotkey.c"),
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
    assert.equal(run.stdout, EXPECTED);
    assert.match(run.stderr, /unrecognized key in 'Control\+Foo'/);
  }
);
