const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/components/annotate/annotateShortcuts.ts");

const PLATFORMS = ["darwin", "win32", "linux"];
const modFor = (platform) => (platform === "darwin" ? { metaKey: true } : { ctrlKey: true });
const otherModFor = (platform) => (platform === "darwin" ? { ctrlKey: true } : { metaKey: true });

test("tool, width, clear, cancel and done keys map on every platform", async () => {
  const { resolveAnnotateShortcut } = await load();
  for (const platform of PLATFORMS) {
    const resolve = (event) => resolveAnnotateShortcut(event, platform);
    assert.deepEqual(resolve({ key: "p" }), { type: "tool", tool: "pen" });
    assert.deepEqual(resolve({ key: "P", shiftKey: true }), { type: "tool", tool: "pen" });
    assert.deepEqual(resolve({ key: "r" }), { type: "tool", tool: "rect" });
    assert.deepEqual(resolve({ key: "a" }), { type: "tool", tool: "arrow" });
    assert.deepEqual(resolve({ key: "w" }), { type: "cycleWidth" });
    assert.deepEqual(resolve({ key: "Delete" }), { type: "clear" });
    assert.deepEqual(resolve({ key: "Escape" }), { type: "cancel" });
    assert.deepEqual(resolve({ key: "Enter" }), { type: "done" });
    assert.equal(resolve({ key: "x" }), null);
    assert.equal(resolve({ key: "Backspace" }), null);
    assert.equal(resolve({ key: "7" }), null);
  }
});

test("keys 1-6 pick the six colours in palette order", async () => {
  const { resolveAnnotateShortcut } = await load();
  const colors = ["red", "orange", "yellow", "green", "blue", "white"];
  for (const platform of PLATFORMS) {
    colors.forEach((color, index) => {
      const digit = String(index + 1);
      assert.deepEqual(resolveAnnotateShortcut({ key: digit, code: `Digit${digit}` }, platform), {
        type: "color",
        color,
      });
      assert.deepEqual(resolveAnnotateShortcut({ key: digit, code: `Numpad${digit}` }, platform), {
        type: "color",
        color,
      });
    });
    // A layout where the digit row needs Shift (AZERTY: "&" on Digit1).
    assert.deepEqual(resolveAnnotateShortcut({ key: "&", code: "Digit1" }, platform), {
      type: "color",
      color: "red",
    });
    assert.equal(resolveAnnotateShortcut({ key: "0", code: "Digit0" }, platform), null);
  }
});

test("undo and redo use Cmd on macOS and Ctrl elsewhere", async () => {
  const { resolveAnnotateShortcut } = await load();
  for (const platform of PLATFORMS) {
    const mod = modFor(platform);
    const resolve = (event) => resolveAnnotateShortcut(event, platform);
    assert.deepEqual(resolve({ key: "z", ...mod }), { type: "undo" });
    assert.deepEqual(resolve({ key: "Z", shiftKey: true, ...mod }), { type: "redo" });
    // The wrong platform's modifier does nothing.
    assert.equal(resolve({ key: "z", ...otherModFor(platform) }), null);
    // A modifier never turns a tool key into a tool change.
    assert.equal(resolve({ key: "p", ...mod }), null);
    assert.equal(resolve({ key: "z", altKey: true, ...mod }), null);
  }
});

test("Ctrl+Y redoes on Windows and Linux only", async () => {
  const { resolveAnnotateShortcut } = await load();
  assert.deepEqual(resolveAnnotateShortcut({ key: "y", ctrlKey: true }, "win32"), {
    type: "redo",
  });
  assert.deepEqual(resolveAnnotateShortcut({ key: "y", ctrlKey: true }, "linux"), {
    type: "redo",
  });
  assert.equal(resolveAnnotateShortcut({ key: "y", metaKey: true }, "darwin"), null);
  assert.equal(resolveAnnotateShortcut({ key: "y", ctrlKey: true }, "darwin"), null);
});

test("nothing resolves while an IME composes or after another handler took the key", async () => {
  const { resolveAnnotateShortcut } = await load();
  for (const platform of PLATFORMS) {
    for (const event of [
      { key: "Escape" },
      { key: "Enter" },
      { key: "p" },
      { key: "1", code: "Digit1" },
      { key: "z", ...modFor(platform) },
    ]) {
      assert.equal(resolveAnnotateShortcut({ ...event, isComposing: true }, platform), null);
      assert.equal(resolveAnnotateShortcut({ ...event, defaultPrevented: true }, platform), null);
    }
  }
});

test("held Enter and Delete do not repeat; Alt combinations are ignored", async () => {
  const { resolveAnnotateShortcut } = await load();
  assert.equal(resolveAnnotateShortcut({ key: "Enter", repeat: true }, "win32"), null);
  assert.equal(resolveAnnotateShortcut({ key: "Delete", repeat: true }, "linux"), null);
  assert.equal(resolveAnnotateShortcut({ key: "p", altKey: true }, "darwin"), null);
  assert.equal(resolveAnnotateShortcut({ key: "Enter", ctrlKey: true }, "win32"), null);
});
