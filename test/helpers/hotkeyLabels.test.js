const test = require("node:test");
const assert = require("node:assert/strict");

// Requires Node's native TypeScript type-stripping (Node >= 22.6 with
// --experimental-strip-types, on by default in Node 23.6+/24). CI runs Node 24.

const load = () => import("../../src/utils/hotkeys.ts");

test("isGlobeLikeHotkey matches exactly GLOBE and Fn, nothing else", async () => {
  const { isGlobeLikeHotkey } = await load();

  assert.equal(isGlobeLikeHotkey("GLOBE"), true);
  assert.equal(isGlobeLikeHotkey("Fn"), true);
  assert.equal(isGlobeLikeHotkey("F1"), false);
  assert.equal(isGlobeLikeHotkey("globe"), false);
  assert.equal(isGlobeLikeHotkey("fn"), false);
  assert.equal(isGlobeLikeHotkey(""), false);
});

test("empty input formats to an empty label", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys(""), "");
  assert.equal(formatHotkeyKeys("  "), "");
});

test("Globe and Fn both render as Globe/Fn", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("GLOBE"), "Globe/Fn");
  assert.equal(formatHotkeyKeys("Fn"), "Globe/Fn");
});

test("mouse buttons get readable labels", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("MouseButton4"), "Mouse Button 4");
  assert.equal(formatHotkeyKeys("MouseButton5"), "Mouse Button 5");
});

test("CommandOrControl renders as Cmd", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("CommandOrControl+K"), "Cmd+K");
});

test("Alt renders as Option", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("Alt+R"), "Option+R");
});

test("Super and Meta render as Cmd", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("Super+K"), "Cmd+K");
  assert.equal(formatHotkeyKeys("Meta+K"), "Cmd+K");
});

test("right-side modifiers say which side", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("RightOption"), "Right Option");
  assert.equal(formatHotkeyKeys("RightAlt"), "Right Option");
  assert.equal(formatHotkeyKeys("RightCommand"), "Right Cmd");
});

test("left-side modifiers say which side", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("LeftOption"), "Left Option");
  assert.equal(formatHotkeyKeys("LeftControl"), "Left Ctrl");
  assert.equal(formatHotkeyKeys("LeftCommand"), "Left Cmd");
  assert.equal(formatHotkeyKeys("LeftShift"), "Left Shift");
});

test("lone modifiers format the same way as in a chord", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("Alt"), "Option");
  assert.equal(formatHotkeyKeys("Command"), "Cmd");
});

test("sidedModifierToken names the side of a modifier key code", async () => {
  const { sidedModifierToken } = await load();

  assert.equal(sidedModifierToken("AltRight"), "RightOption");
  assert.equal(sidedModifierToken("AltLeft"), "LeftOption");
  assert.equal(sidedModifierToken("MetaLeft"), "LeftCommand");
  assert.equal(sidedModifierToken("MetaRight"), "RightCommand");
  assert.equal(sidedModifierToken("ControlLeft"), "LeftControl");
  assert.equal(sidedModifierToken("ShiftRight"), "RightShift");

  assert.equal(sidedModifierToken("CapsLock"), null);
  assert.equal(sidedModifierToken("KeyK"), null);
});

test("single keys pass through unchanged", async () => {
  const { formatHotkeyKeys } = await load();

  assert.equal(formatHotkeyKeys("`"), "`");
  assert.equal(formatHotkeyKeys("F8"), "F8");
});

test("parseHotkey splits modifiers from the base key", async () => {
  const { parseHotkey } = await load();

  assert.deepEqual(parseHotkey("CommandOrControl+Shift+K"), {
    modifiers: ["CommandOrControl", "Shift"],
    baseKey: "K",
  });
  assert.deepEqual(parseHotkey("Alt+R"), { modifiers: ["Alt"], baseKey: "R" });
  assert.deepEqual(parseHotkey("F8"), { modifiers: [], baseKey: "F8" });
  assert.deepEqual(parseHotkey(""), { modifiers: [], baseKey: "" });
  assert.deepEqual(parseHotkey(null), { modifiers: [], baseKey: "" });
});

test("isCompoundHotkey is true only when modifiers are present", async () => {
  const { isCompoundHotkey } = await load();

  assert.equal(isCompoundHotkey("Ctrl+Shift+K"), true);
  assert.equal(isCompoundHotkey("Alt+R"), true);
  assert.equal(isCompoundHotkey("F8"), false);
  assert.equal(isCompoundHotkey("GLOBE"), false);
  assert.equal(isCompoundHotkey(""), false);
  assert.equal(isCompoundHotkey(null), false);
});

test("isValidHotkeyFormat accepts single keys, globe, mouse buttons, and well-formed combos", async () => {
  const { isValidHotkeyFormat } = await load();

  assert.equal(isValidHotkeyFormat("GLOBE"), true);
  assert.equal(isValidHotkeyFormat("Fn"), true);
  assert.equal(isValidHotkeyFormat("MouseButton4"), true);
  assert.equal(isValidHotkeyFormat("`"), true);
  assert.equal(isValidHotkeyFormat("A"), true);
  assert.equal(isValidHotkeyFormat("Ctrl+K"), true);
  assert.equal(isValidHotkeyFormat("Alt+Shift+F9"), true);
});

test("isValidHotkeyFormat rejects empty input and combos with empty parts", async () => {
  const { isValidHotkeyFormat } = await load();

  assert.equal(isValidHotkeyFormat(""), false);
  assert.equal(isValidHotkeyFormat("  "), false);
  assert.equal(isValidHotkeyFormat("Ctrl+"), false);
  assert.equal(isValidHotkeyFormat("+K"), false);
});

test("parseHotkeyList preserves hotkeys ending with '+' when followed by another hotkey", async () => {
  const { parseHotkeyList } = await load();

  assert.deepEqual(parseHotkeyList("Control++,F8"), ["Control++", "F8"]);
  assert.deepEqual(parseHotkeyList("Control+,,F8"), ["Control+,", "F8"]);
  assert.deepEqual(parseHotkeyList("Control++,Control+,"), ["Control++", "Control+,"]);
});
