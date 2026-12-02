const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

// The Windows and Linux key listeners refuse a hotkey with a part they can't
// map, so Hold stops working for it. Both once fell behind the hotkey picker,
// which stores numpad, media and other keys under names they didn't know. This
// reads the picker's names and each listener's tables from source, so a key
// added to the picker fails here until both listeners map it. The native tests
// (test/native/*KeyListenerHotkey.c) check the codes each name maps to.

const root = path.join(__dirname, "../..");
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");

function pickerKeyNames() {
  const source = read("src/components/ui/HotkeyInput.tsx");
  const start = source.indexOf("const CODE_TO_KEY: Record<string, string> = {");
  assert.notEqual(start, -1, "CODE_TO_KEY not found in HotkeyInput.tsx");
  const block = source.slice(start, source.indexOf("\n};", start));
  const names = [...block.matchAll(/^\s*\w+:\s*("(?:[^"\\]|\\.)*"),?\s*$/gm)].map((match) =>
    JSON.parse(match[1])
  );
  assert.ok(names.length > 100, `read only ${names.length} picker keys`);
  return [...new Set(names)];
}

// What a listener's C source maps: its KEY_NAMES table, its modifier names and
// the single characters it handles (switch cases and character ranges).
function listenerNames(file) {
  const source = read(file);
  const names = new Set(
    [...source.matchAll(/\{\s*"([^"]+)",\s*(?:VK|KEY)_\w+\s*\}/g)].map((m) => m[1].toLowerCase())
  );
  const modifiers = new Set(
    [...source.matchAll(/(?:_stricmp|strcasecmp)\(token, "([^"]+)"\)/g)].map((m) =>
      m[1].toLowerCase()
    )
  );
  const characters = new Set(
    [...source.matchAll(/case '(\\.|[^'\\])':/g)].map((m) => m[1].replace(/^\\/, ""))
  );
  for (const [, from, to] of source.matchAll(/c >= '(.)' && c <= '(.)'/g)) {
    for (let code = from.charCodeAt(0); code <= to.charCodeAt(0); code++) {
      characters.add(String.fromCharCode(code));
    }
  }
  assert.ok(names.size > 50, `read only ${names.size} key names from ${file}`);
  return { names, modifiers, characters };
}

for (const file of ["resources/windows-key-listener.c", "resources/linux-key-listener.c"]) {
  test(`${path.basename(file)} maps every key the hotkey picker stores`, async () => {
    const { sidedModifierToken } = await import("../../src/utils/hotkeys.ts");
    const { names, modifiers, characters } = listenerNames(file);
    const maps = (name) =>
      names.has(name.toLowerCase()) || (name.length === 1 && characters.has(name));

    assert.deepEqual(
      pickerKeyNames().filter((name) => !maps(name)),
      [],
      "picker keys the listener doesn't map"
    );

    // A lone modifier is stored by its right side; chords use sideless names.
    for (const stem of ["Control", "Alt", "Shift", "Meta"]) {
      const token = sidedModifierToken(`${stem}Right`, "win32");
      assert.ok(maps(token), `${token} is not mapped`);
    }
    for (const modifier of ["Control", "Alt", "Shift", "Super"]) {
      assert.ok(modifiers.has(modifier.toLowerCase()), `${modifier} is not a modifier`);
    }
  });
}
