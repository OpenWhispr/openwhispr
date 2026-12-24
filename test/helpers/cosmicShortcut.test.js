const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const CosmicShortcutManager = require("../../src/helpers/cosmicShortcut");
const { parseCosmicShortcutsRon, getCosmicCustomShortcutsPath } = CosmicShortcutManager;

function withLinuxPlatform(fn) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "linux", configurable: true });
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      Object.defineProperty(process, "platform", original);
    });
}

function makeTempCosmicEnv(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ow-cosmic-test-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configHome = path.join(root, "config");
  const dataDir = path.join(root, "share");
  return {
    root,
    configHome,
    dataDir,
    env: {
      XDG_SESSION_TYPE: "wayland",
      XDG_CURRENT_DESKTOP: "COSMIC",
      XDG_CONFIG_HOME: configHome,
      XDG_DATA_DIRS: dataDir,
    },
  };
}

test("convertToCosmicBinding converts regular chords, modifier-only chords, F13-F24, and punctuation", () => {
  const chord = CosmicShortcutManager.convertToCosmicBinding("Control+Super+Space");
  assert.deepEqual(chord, {
    modifiers: ["Super", "Ctrl"],
    key: "space",
    keycode: null,
    canonicalKey: "Ctrl+Super|space",
  });

  const modOnly = CosmicShortcutManager.convertToCosmicBinding("Control+Super");
  assert.deepEqual(modOnly, {
    modifiers: ["Super", "Ctrl"],
    key: null,
    keycode: null,
    canonicalKey: "Ctrl+Super|none",
  });

  const fnKey = CosmicShortcutManager.convertToCosmicBinding("F16");
  assert.deepEqual(fnKey, {
    modifiers: [],
    key: "F16",
    keycode: null,
    canonicalKey: "|f16",
  });

  const shiftedPunct = CosmicShortcutManager.convertToCosmicBinding("Control+Shift+=");
  assert.deepEqual(shiftedPunct, {
    modifiers: ["Ctrl"],
    key: "plus",
    keycode: null,
    canonicalKey: "Ctrl|plus",
  });

  // Unmodified typing keys and lone right-side modifiers are rejected.
  assert.equal(CosmicShortcutManager.convertToCosmicBinding("a"), null);
  assert.equal(CosmicShortcutManager.convertToCosmicBinding("1"), null);
  assert.equal(CosmicShortcutManager.convertToCosmicBinding("RightControl"), null);
});

test("parseCosmicShortcutsRon parses pretty multi-line RON, comments, raw strings, and Disable tombstones", () => {
  const sample = `
    // User comment at top
    #![enable(implicit_some)]
    {
        /* nested /* block */ comment */
        (
            modifiers: [Super],
            key: "q",
        ): Disable,
        (
            modifiers: [Super, Shift],
            key: "Return",
            description: Some(r#"Launch "custom" terminal; modifiers: [Alt], key: "x""#),
        ): Spawn("cosmic-term --class=dev"),
        (modifiers: [Super], key: Some(")")): Spawn("paren-tool"),
        (modifiers: [Super, Ctrl]): Spawn("dbus-send --session --type=method_call --dest=com.openwhispr.App /com/openwhispr/App com.openwhispr.App.Toggle"),
    }
  `;

  const parsed = parseCosmicShortcutsRon(sample);
  assert.equal(parsed.valid, true);
  assert.deepEqual(parsed.directives, ["#![enable(implicit_some)]"]);
  assert.equal(parsed.entries.length, 4);
  assert.equal(parsed.entries[0].action.type, "Disable");
  assert.equal(parsed.entries[0].canonicalKey, "Super|q");
  assert.equal(parsed.entries[1].action.type, "Spawn");
  assert.equal(parsed.entries[1].canonicalKey, "Shift+Super|return");
  assert.equal(parsed.entries[1].action.spawnCommand, "cosmic-term --class=dev");
  assert.equal(parsed.entries[2].canonicalKey, "Super|)");
  assert.equal(parsed.entries[3].canonicalKey, "Ctrl+Super|none");

  assert.equal(parseCosmicShortcutsRon("{ broken ").valid, false);
});

test("registerKeybinding preserves user entries, checks system defaults unless Disabled, and unregisters cleanly", async (t) => {
  if (process.platform === "win32") return t.skip("a drive colon splits XDG_DATA_DIRS");
  const { dataDir, env } = makeTempCosmicEnv(t);
  const defaultsPath = path.join(
    dataDir,
    "cosmic",
    "com.system76.CosmicSettings.Shortcuts",
    "v1",
    "defaults"
  );
  fs.mkdirSync(path.dirname(defaultsPath), { recursive: true });
  fs.writeFileSync(
    defaultsPath,
    `{\n    (modifiers: [Super], key: "q"): Close,\n    (modifiers: [Super], key: "t"): System(Terminal),\n}\n`,
    "utf8"
  );

  const customPath = getCosmicCustomShortcutsPath(env);
  fs.mkdirSync(path.dirname(customPath), { recursive: true });
  fs.writeFileSync(
    customPath,
    `#![enable(implicit_some)]\n{\n    (modifiers: [Super], key: "t"): Disable,\n    (modifiers: [Ctrl, Alt], key: "k"): Spawn("my-script"),\n    (modifiers: [Ctrl, Alt], key: "d"): Spawn("open-whispr --start-dictation"),\n}\n`,
    "utf8"
  );

  await withLinuxPlatform(async () => {
    const dbusCalls = [];
    const manager = new CosmicShortcutManager({
      env,
      dbusService: {
        setSlotCallback(slot, cb) {
          dbusCalls.push({ slot, hasCb: typeof cb === "function" });
        },
        close() {},
      },
    });

    // Active system default (Super+Q) is rejected as a conflict.
    assert.equal(await manager.registerKeybinding("Super+Q", "dictation", () => {}), "conflict");
    // User custom shortcut (Ctrl+Alt+K) is rejected as a conflict.
    assert.equal(
      await manager.registerKeybinding("Control+Alt+K", "dictation", () => {}),
      "conflict"
    );
    // Disabled system default (Super+T has a Disable tombstone in custom) is allowed!
    assert.equal(await manager.registerKeybinding("Super+T", "dictation", () => {}), true);

    // Update dictation to #3721's exact chord (Control+Super+Space) and bind voiceAgent to Control+Super.
    assert.equal(
      await manager.registerKeybinding("Control+Super+Space", "dictation", () => {}),
      true
    );
    assert.equal(await manager.registerKeybinding("Control+Super", "voiceAgent", () => {}), true);
    // Slot-vs-slot conflict is rejected.
    assert.equal(
      await manager.registerKeybinding("Control+Super+Space", "meeting", () => {}),
      "conflict"
    );

    const written = fs.readFileSync(customPath, "utf8");
    const reparsed = parseCosmicShortcutsRon(written);
    assert.equal(reparsed.valid, true);
    assert.deepEqual(reparsed.directives, ["#![enable(implicit_some)]"]);
    // All 3 user entries (Disable tombstone + my-script + user open-whispr CLI shortcut) and both OpenWhispr slots are present.
    assert.equal(reparsed.entries.length, 5);
    assert.match(written, /#!\[enable\(implicit_some\)\]/);
    assert.match(written, /my-script/);
    assert.match(written, /open-whispr --start-dictation/);
    assert.match(written, /Disable/);
    assert.match(written, /com\.openwhispr\.App\.Toggle\b/);
    assert.match(written, /busctl --user --expect-reply=no call com\.openwhispr\.App/);
    assert.match(written, /com\.openwhispr\.App\.ToggleVoiceAgent\b/);

    // Unregister dictation and voiceAgent -> only the user's original 3 entries remain.
    assert.equal(await manager.unregisterKeybinding("dictation"), true);
    assert.equal(await manager.unregisterKeybinding("voiceAgent"), true);

    const afterCleanup = parseCosmicShortcutsRon(fs.readFileSync(customPath, "utf8"));
    assert.equal(afterCleanup.valid, true);
    assert.deepEqual(afterCleanup.directives, ["#![enable(implicit_some)]"]);
    assert.equal(afterCleanup.entries.length, 3);
    assert.equal(dbusCalls.length >= 2, true);
  });
});

test("registerKeybinding reports read_only when COSMIC config directory is not writable", async (t) => {
  if (process.platform === "win32") return t.skip("Windows has no POSIX file modes");
  const { configHome, env } = makeTempCosmicEnv(t);
  const customDir = path.dirname(getCosmicCustomShortcutsPath(env));
  fs.mkdirSync(customDir, { recursive: true });
  fs.chmodSync(customDir, 0o500);
  t.after(() => {
    try {
      fs.chmodSync(customDir, 0o700);
    } catch {}
    void configHome;
  });

  if (process.getuid?.() === 0) return;

  await withLinuxPlatform(async () => {
    const manager = new CosmicShortcutManager({ env });
    assert.equal(await manager.registerKeybinding("Control+Super", "dictation"), "read_only");
  });
});
