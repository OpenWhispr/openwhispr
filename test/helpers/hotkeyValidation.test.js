const test = require("node:test");
const assert = require("node:assert/strict");

// Requires Node's native TypeScript type-stripping (Node >= 22.6 with
// --experimental-strip-types, on by default in Node 23.6+/24). CI runs Node 24.

const load = () => import("../../src/utils/hotkeyValidator.ts");

test("empty and whitespace-only input is rejected", async () => {
  const { validateHotkey } = await load();

  assert.equal(validateHotkey("").valid, false);
  assert.equal(validateHotkey("  ").valid, false);
});

test("GLOBE/Fn is a hotkey on its own", async () => {
  const { validateHotkey } = await load();

  assert.equal(validateHotkey("GLOBE").valid, true);
  assert.equal(validateHotkey("Fn").valid, true);
});

test("mouse button hotkeys are accepted but cannot combine with keyboard keys", async () => {
  const { validateHotkey } = await load();

  assert.equal(validateHotkey("MouseButton4").valid, true);
  assert.equal(validateHotkey("MouseButton5").valid, true);
  assert.equal(validateHotkey("Control+MouseButton4").valid, false);
});

test("shortcuts are limited to five keys", async () => {
  const { validateHotkey } = await load();

  assert.equal(validateHotkey("Command+Option+Shift+K").valid, true);
  assert.equal(validateHotkey("Command+Option+Control+Shift+K").valid, true);
  assert.equal(validateHotkey("GLOBE,Command+Option+Control+Shift+K").valid, true);

  const tooMany = validateHotkey("Command+Option+Control+Shift+F8+K");
  assert.equal(tooMany.valid, false);
  assert.equal(tooMany.error, "Shortcuts are limited to five keys.");
  assert.equal(tooMany.errorCode, "TOO_MANY_KEYS");

  const hyperOnly = validateHotkey("Command+Option+Control+Shift");
  assert.equal(hyperOnly.valid, false);
  assert.equal(hyperOnly.errorCode, "MODIFIER_ONLY_UNSUPPORTED");
});

test("a bare letter needs a modifier — otherwise typing that letter anywhere would trigger dictation", async () => {
  const { validateHotkey } = await load();

  const result = validateHotkey("K");
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "NO_MODIFIER_OR_SPECIAL");
});

test("standalone special keys are allowed without a modifier", async () => {
  const { validateHotkey } = await load();

  assert.equal(validateHotkey("F8").valid, true);
  assert.equal(validateHotkey("Space").valid, true);
  assert.equal(validateHotkey("Esc").valid, true);
});

test("mixing left and right versions of the same modifier is rejected", async () => {
  const { validateHotkey } = await load();

  const result = validateHotkey("LeftCtrl+RightCtrl+K");
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "LEFT_RIGHT_MIX");
});

test("a single left-side modifier cannot be a hotkey, but a right-side one can", async () => {
  const { validateHotkey } = await load();

  const left = validateHotkey("Control");
  assert.equal(left.valid, false);
  assert.equal(left.errorCode, "LEFT_MODIFIER_ONLY");

  assert.equal(validateHotkey("RightOption").valid, true);
  assert.equal(validateHotkey("RightAlt").valid, true);
  assert.equal(validateHotkey("RightControl").valid, true);
});

test("modifier-only chords cannot be registered", async () => {
  const { validateHotkey } = await load();

  const chord = validateHotkey("Control+Alt");
  assert.equal(chord.valid, false);
  assert.equal(chord.errorCode, "MODIFIER_ONLY_UNSUPPORTED");
  // Adding a real key is what makes it registrable.
  assert.equal(validateHotkey("Control+Alt+Space").valid, true);
});

test("Fn combinations are rejected because only standalone Globe has a native path", async () => {
  const { validateHotkey } = await load();

  const result = validateHotkey("Fn+A");
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "FN_COMBINATION_UNSUPPORTED");
});

test("duplicates are detected after normalization, so Ctrl+K collides with a stored Control+K", async () => {
  const { validateHotkey } = await load();

  const result = validateHotkey("Ctrl+K", ["Control+K"]);
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "DUPLICATE");
});

test("system-reserved shortcuts are rejected — registering them would break copy/paste or window switching OS-wide", async () => {
  const { validateHotkey } = await load();

  for (const hotkey of ["Command+C", "Command+Space", "Command+Shift+3", "Command+Alt+Esc"]) {
    const result = validateHotkey(hotkey);
    assert.equal(result.valid, false, `${hotkey} should be reserved`);
    assert.equal(result.errorCode, "RESERVED");
  }
});

test("reserved shortcuts match after normalization, so Cmd+c and Command+C are equally rejected", async () => {
  const { validateHotkey } = await load();

  const result = validateHotkey("Cmd+c");
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "RESERVED");
});

test("ordinary compound shortcuts pass validation", async () => {
  const { validateHotkey } = await load();

  assert.equal(validateHotkey("Control+Shift+K").valid, true);
  assert.equal(validateHotkey("Alt+F7").valid, true);
});

test("a comma-separated slot validates each entry and fails on the first bad one", async () => {
  const { validateHotkey } = await load();

  assert.equal(validateHotkey("F8,Control+Shift+K").valid, true);

  const result = validateHotkey("F8,K");
  assert.equal(result.valid, false);
  assert.equal(result.errorCode, "NO_MODIFIER_OR_SPECIAL");
});

test("normalizeHotkey resolves CommandOrControl to Command", async () => {
  const { normalizeHotkey } = await load();

  assert.equal(normalizeHotkey("CommandOrControl+K"), "Command+K");
  assert.equal(normalizeHotkey("CmdOrCtrl+K"), "Command+K");
});

test("normalizeHotkey maps Option to Alt and Super/Win/Meta to Command", async () => {
  const { normalizeHotkey } = await load();

  assert.equal(normalizeHotkey("Option+R"), "Alt+R");
  assert.equal(normalizeHotkey("Super+K"), "Command+K");
  assert.equal(normalizeHotkey("Win+K"), "Command+K");
  assert.equal(normalizeHotkey("Meta+K"), "Command+K");
});

test("normalizeHotkey sorts modifiers into one canonical order so duplicate detection can compare strings", async () => {
  const { normalizeHotkey } = await load();

  assert.equal(normalizeHotkey("Shift+Control+K"), "Control+Shift+K");
  assert.equal(normalizeHotkey("Shift+Alt+Control+K"), "Control+Alt+Shift+K");
});

test("normalizeHotkey canonicalizes key token spellings", async () => {
  const { normalizeHotkey } = await load();

  assert.equal(normalizeHotkey("Ctrl+ArrowLeft"), "Control+Left");
  assert.equal(normalizeHotkey("Ctrl+Escape"), "Control+Esc");
  assert.equal(normalizeHotkey("Ctrl+pgup"), "Control+PageUp");
  assert.equal(normalizeHotkey("Ctrl+k"), "Control+K");
  assert.equal(normalizeHotkey("Ctrl+f9"), "Control+F9");
  assert.equal(normalizeHotkey(""), "");
});

test("left-side modifier tokens normalize to canonical Left modifier forms and pass compound validation", async () => {
  const { normalizeHotkey, validateHotkey } = await load();

  assert.equal(normalizeHotkey("ControlLeft+K"), "LeftControl+K");
  assert.equal(normalizeHotkey("ShiftLeft+Space"), "LeftShift+Space");

  assert.equal(validateHotkey("ControlLeft+K").valid, true);
  assert.equal(validateHotkey("ShiftLeft+Space").valid, true);

  const singleLeft = validateHotkey("ControlLeft");
  assert.equal(singleLeft.valid, false);
  assert.equal(singleLeft.errorCode, "LEFT_MODIFIER_ONLY");
});

test("mixing left and right versions of the same modifier is rejected across prefix and suffix formats", async () => {
  const { validateHotkey } = await load();

  const prefixMix = validateHotkey("LeftControl+RightControl");
  assert.equal(prefixMix.valid, false);
  assert.equal(prefixMix.errorCode, "LEFT_RIGHT_MIX");

  const suffixMix = validateHotkey("ControlLeft+ControlRight");
  assert.equal(suffixMix.valid, false);
  assert.equal(suffixMix.errorCode, "LEFT_RIGHT_MIX");

  const crossMix = validateHotkey("LeftControl+ControlRight");
  assert.equal(crossMix.valid, false);
  assert.equal(crossMix.errorCode, "LEFT_RIGHT_MIX");
});
