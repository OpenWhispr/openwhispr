const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

const load = () => import("../../src/components/ui/hotkeyCapturePolicy.ts");

test("right-side modifiers are captured on a quick release", async () => {
  const { shouldAcceptModifierOnlyCapture } = await load();

  assert.equal(shouldAcceptModifierOnlyCapture("RightOption", 0), true);
  assert.equal(shouldAcceptModifierOnlyCapture("RightControl", 50), true);
});

test("other modifier-only shortcuts retain the hold threshold", async () => {
  const { MODIFIER_ONLY_HOLD_THRESHOLD_MS, shouldAcceptModifierOnlyCapture } = await load();

  assert.equal(
    shouldAcceptModifierOnlyCapture("Control+Alt", MODIFIER_ONLY_HOLD_THRESHOLD_MS - 1),
    false
  );
  assert.equal(
    shouldAcceptModifierOnlyCapture("Control+Alt", MODIFIER_ONLY_HOLD_THRESHOLD_MS),
    true
  );
});

test("capture focus is restored only when no control owns page focus", async () => {
  const { shouldRestoreCaptureFocus } = await load();
  const body = {};
  const button = {};

  assert.equal(shouldRestoreCaptureFocus(null, body), true);
  assert.equal(shouldRestoreCaptureFocus(body, body), true);
  assert.equal(shouldRestoreCaptureFocus(button, body), false);
});

const codeToKey = {
  KeyA: "A",
  KeyM: "M",
  KeyQ: "Q",
  KeyR: "R",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Slash: "/",
  Minus: "-",
  Backquote: "`",
  IntlBackslash: "<",
  Digit4: "4",
  Digit6: "6",
  NumpadSubtract: "numsub",
};

async function resolver(platform) {
  const { resolveCapturedBaseKey } = await load();
  return (event) =>
    resolveCapturedBaseKey(
      { keyCode: 0, shiftKey: false, altKey: false, ...event },
      codeToKey,
      platform
    );
}

test("Windows names a key by its virtual key, whatever the layout prints on it", async () => {
  const resolve = await resolver("win32");

  for (const [layout, event, expected] of [
    ["AZERTY A", { code: "KeyQ", key: "a", keyCode: 65 }, "A"],
    ["AZERTY M", { code: "Semicolon", key: "m", keyCode: 77 }, "M"],
    ["AZERTY comma", { code: "KeyM", key: ",", keyCode: 188 }, ","],
    ["AZERTY 4", { code: "Digit4", key: "'", keyCode: 52 }, "4"],
    ["AZERTY 6", { code: "Digit6", key: "-", keyCode: 54 }, "6"],
    ["QWERTZ Shift+comma", { code: "Comma", key: ";", keyCode: 188, shiftKey: true }, ","],
    ["QWERTZ minus", { code: "Slash", key: "-", keyCode: 189 }, "-"],
    ["QWERTZ ö", { code: "Semicolon", key: "ö", keyCode: 192 }, "`"],
    ["US on an ISO board", { code: "IntlBackslash", key: "\\", keyCode: 226 }, "<"],
    ["Russian slash", { code: "Slash", key: ".", keyCode: 191 }, "/"],
    ["Russian R", { code: "KeyR", key: "к", keyCode: 82 }, "R"],
    ["numpad minus", { code: "NumpadSubtract", key: "-", keyCode: 109 }, "numsub"],
    ["AZERTY !", { code: "Slash", key: "!", keyCode: 223 }, null],
  ]) {
    assert.equal(resolve(event), expected, layout);
  }
});

test("Windows punctuation names are the ones windows-key-listener.c binds to that key", async () => {
  const resolve = await resolver("win32");
  const listener = readFileSync("resources/windows-key-listener.c", "utf8");
  const virtualKeys = {
    VK_OEM_1: 186,
    VK_OEM_PLUS: 187,
    VK_OEM_COMMA: 188,
    VK_OEM_MINUS: 189,
    VK_OEM_PERIOD: 190,
    VK_OEM_2: 191,
    VK_OEM_3: 192,
    VK_OEM_4: 219,
    VK_OEM_5: 220,
    VK_OEM_6: 221,
    VK_OEM_7: 222,
    VK_OEM_102: 226,
  };

  for (const [name, keyCode] of Object.entries(virtualKeys)) {
    const key = resolve({ code: "", key: "", keyCode });
    const escaped = key.replace("\\", "\\\\");
    assert.ok(
      listener
        .split("\n")
        .some((line) => line.includes(`return ${name};`) && line.includes(`"${escaped}"`)),
      `${key} is ${name}`
    );
  }
});

test("macOS takes the character a layout types without modifiers, and the position otherwise", async () => {
  const resolve = await resolver("darwin");

  assert.equal(resolve({ code: "KeyQ", key: "a" }), "A");
  assert.equal(resolve({ code: "KeyA", key: "Q", shiftKey: true }), "Q");
  assert.equal(resolve({ code: "KeyM", key: "," }), ",");
  assert.equal(resolve({ code: "Comma", key: ";", shiftKey: true }), ",");
  assert.equal(resolve({ code: "Digit4", key: "'" }), "4");
  assert.equal(resolve({ code: "NumpadSubtract", key: "-" }), "numsub");
  assert.equal(resolve({ code: "KeyR", key: "к" }), "R");
  assert.equal(resolve({ code: "KeyR", key: "®", altKey: true }), "R");
});

test("Linux keeps physical positions, which its evdev listener watches", async () => {
  const resolve = await resolver("linux");

  assert.equal(resolve({ code: "KeyQ", key: "a", keyCode: 65 }), "Q");
  assert.equal(resolve({ code: "Semicolon", key: "m", keyCode: 77 }), ";");
  assert.equal(resolve({ code: "Comma", key: ";", keyCode: 188, shiftKey: true }), ",");
  assert.equal(resolve({ code: "IntlBackslash", key: "\\" }), "<");
});
