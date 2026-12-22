const assert = require("node:assert/strict");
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

test("AltGr clears Windows synthetic Left Control without breaking Linux or RightControl+AltGr", async () => {
  const { heldModifiersAfterKeyDown, isAltGraphEvent } = await load();

  const afterSyntheticCtrl = heldModifiersAfterKeyDown(
    {
      code: "ControlLeft",
      key: "Control",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    },
    undefined,
    { platform: "win32" }
  );
  assert.deepEqual(afterSyntheticCtrl, { ctrl: true, meta: false, alt: false, shift: false });

  // Windows AltGr (via key === "AltGraph") clears synthetic Left Control.
  const afterWinAltGr = heldModifiersAfterKeyDown(
    {
      code: "AltRight",
      key: "AltGraph",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false,
    },
    afterSyntheticCtrl,
    { ctrlCode: "ControlLeft", platform: "win32" }
  );
  assert.deepEqual(afterWinAltGr, { ctrl: false, meta: false, alt: true, shift: false });

  // getModifierState("AltGraph") detection path also works when key is not "AltGraph".
  assert.equal(
    isAltGraphEvent({
      code: "AltRight",
      key: "Alt",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false,
      getModifierState: (state) => state === "AltGraph",
    }),
    true
  );

  // Subsequent Shift press while Windows AltGr is held keeps ctrl false (Alt+Shift, not Ctrl+Alt+Shift).
  const afterWinAltGrThenShift = heldModifiersAfterKeyDown(
    {
      code: "ShiftLeft",
      key: "Shift",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: true,
    },
    afterWinAltGr,
    { platform: "win32", ignoreSyntheticAltGrCtrl: true }
  );
  assert.deepEqual(afterWinAltGrThenShift, { ctrl: false, meta: false, alt: true, shift: true });

  // A genuine RightControl + AltRight chord keeps Control on Windows.
  const afterRightCtrlAndAltGr = heldModifiersAfterKeyDown(
    {
      code: "AltRight",
      key: "AltGraph",
      ctrlKey: true,
      metaKey: false,
      altKey: true,
      shiftKey: false,
    },
    { ctrl: true, meta: false, alt: false, shift: false },
    { ctrlCode: "ControlRight", platform: "win32" }
  );
  assert.deepEqual(afterRightCtrlAndAltGr, { ctrl: true, meta: false, alt: true, shift: false });

  // On Linux, AltGr never synthesizes Left Control, so LeftControl + AltGr stays Control+Alt.
  const afterLinuxLeftCtrlAndAltGr = heldModifiersAfterKeyDown(
    {
      code: "AltRight",
      key: "AltGraph",
      ctrlKey: true,
      metaKey: false,
      altKey: false,
      shiftKey: false,
    },
    afterSyntheticCtrl,
    { ctrlCode: "ControlLeft", platform: "linux" }
  );
  assert.deepEqual(afterLinuxLeftCtrlAndAltGr, {
    ctrl: true,
    meta: false,
    alt: true,
    shift: false,
  });
});

test("AZERTY/QWERTZ letters and non-digit punctuation resolve by layout key while digits, numpad, and non-Latin fall back to code", async () => {
  const { resolveCapturedBaseKey } = await load();
  const codeToKey = {
    KeyQ: "Q",
    KeyA: "A",
    KeyR: "R",
    KeyM: "M",
    Semicolon: ";",
    Digit4: "4",
    Digit6: "6",
    NumpadSubtract: "numsub",
  };

  assert.equal(resolveCapturedBaseKey({ code: "KeyQ", key: "a" }, codeToKey), "A");
  assert.equal(resolveCapturedBaseKey({ code: "KeyA", key: "Q" }, codeToKey), "Q");
  assert.equal(resolveCapturedBaseKey({ code: "Semicolon", key: "m" }, codeToKey), "M");
  assert.equal(resolveCapturedBaseKey({ code: "KeyM", key: "," }, codeToKey), ",");
  assert.equal(resolveCapturedBaseKey({ code: "Digit4", key: "'" }, codeToKey), "4");
  assert.equal(resolveCapturedBaseKey({ code: "Digit6", key: "-" }, codeToKey), "6");
  assert.equal(resolveCapturedBaseKey({ code: "NumpadSubtract", key: "-" }, codeToKey), "numsub");
  assert.equal(resolveCapturedBaseKey({ code: "KeyR", key: "к" }, codeToKey), "R");
  assert.equal(resolveCapturedBaseKey({ code: "KeyR", key: "®" }, codeToKey), "R");
});
