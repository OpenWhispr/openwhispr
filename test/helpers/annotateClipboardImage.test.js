const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

// Annotate (#3634) image paste: the user's clipboard is saved, the PNG written,
// a plain paste keystroke sent (no text session), and the clipboard put back,
// all inside the shared clipboard queue. A missing macOS accessibility grant
// writes nothing.
const events = [];
const userImage = { isEmpty: () => false, label: "user" };
const fakeClipboard = {
  text: "user text",
  image: null,
  formats: ["text/plain"],
  availableFormats() {
    return this.formats;
  },
  readText() {
    return this.text;
  },
  readHTML: () => "",
  readRTF: () => "",
  readImage() {
    return this.image ?? { isEmpty: () => true };
  },
  readBuffer: () => Buffer.from(""),
  writeText(text) {
    events.push(["writeText", text]);
    this.text = text;
    this.image = null;
    this.formats = ["text/plain"];
  },
  writeImage(image) {
    events.push(["writeImage", image.label ?? null]);
    this.text = "";
    this.image = image;
    this.formats = ["image/png"];
  },
  write(payload) {
    events.push(["write", { text: payload.text, image: payload.image?.label ?? null }]);
    this.text = payload.text ?? "";
    this.image = payload.image ?? null;
    this.formats = [...(payload.text ? ["text/plain"] : []), "image/png"];
  },
};
const fakeNativeImage = {
  createFromBuffer: (buffer) => ({
    label: buffer.length > 0 ? "annotation" : "empty",
    isEmpty: () => buffer.length === 0,
  }),
};

const clipboardModulePath = require.resolve("../../src/helpers/clipboard");
const originalLoad = Module._load;
delete require.cache[clipboardModulePath];
Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") {
    return {
      clipboard: fakeClipboard,
      nativeImage: fakeNativeImage,
      systemPreferences: { isTrustedAccessibilityClient: () => true },
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};
const ClipboardManager = require("../../src/helpers/clipboard");
Module._load = originalLoad;
delete require.cache[clipboardModulePath];

const initialExitListeners = new Set(process.listeners("exit"));
test.afterEach(() => {
  for (const listener of process.listeners("exit")) {
    if (!initialExitListeners.has(listener)) process.removeListener("exit", listener);
  }
});

const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 9]);

function withPlatform(t, platform) {
  const original = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  t.after(() => Object.defineProperty(process, "platform", original));
}

function resetClipboard() {
  events.length = 0;
  fakeClipboard.text = "user text";
  fakeClipboard.image = null;
  fakeClipboard.formats = ["text/plain"];
}

function createManager({ accessibility = true, pasteFails = false } = {}) {
  const manager = new ClipboardManager();
  manager.checkAccessibilityPermissions = async (silent) => {
    events.push(["checkAccessibility", silent]);
    return accessibility;
  };
  const keystroke = (name) => async (original, options) => {
    events.push([name, original, options]);
    if (pasteFails) throw new Error("Paste failed (code 1). Text is copied to clipboard");
    return { restoreComplete: Promise.resolve() };
  };
  manager.pasteMacOS = keystroke("pasteMacOS");
  manager.pasteWindows = keystroke("pasteWindows");
  manager.pasteLinux = keystroke("pasteLinux");
  return manager;
}

test("macOS: save, write the image, plain Cmd+V, then restore the user's clipboard", async (t) => {
  withPlatform(t, "darwin");
  resetClipboard();
  const manager = createManager();

  assert.deepEqual(await manager.pasteImage(PNG), { pasted: true });
  assert.deepEqual(events, [
    ["checkAccessibility", true],
    ["writeImage", "annotation"],
    // No original and no expected text: no paste session, a bare keystroke.
    ["pasteMacOS", null, {}],
    ["writeText", "user text"],
  ]);
  assert.equal(fakeClipboard.text, "user text");
});

test("Windows: the keystroke goes to the captured window, then the clipboard is restored", async (t) => {
  withPlatform(t, "win32");
  resetClipboard();
  fakeClipboard.image = userImage;
  fakeClipboard.text = "";
  fakeClipboard.formats = ["image/png"];
  const manager = createManager();

  assert.deepEqual(await manager.pasteImage(PNG, { targetWindow: "0x1a2b" }), { pasted: true });
  assert.deepEqual(events, [
    ["writeImage", "annotation"],
    ["pasteWindows", null, { targetWindow: "0x1a2b" }],
    // The user's own image comes back.
    ["writeImage", "user"],
  ]);
});

test("a missing macOS accessibility grant writes nothing to the clipboard", async (t) => {
  withPlatform(t, "darwin");
  resetClipboard();
  const manager = createManager({ accessibility: false });

  assert.deepEqual(await manager.pasteImage(PNG), {
    pasted: false,
    reason: "accessibility-missing",
  });
  assert.deepEqual(events, [["checkAccessibility", true]]);
  assert.equal(fakeClipboard.text, "user text");
});

test("a failed keystroke restores the clipboard and reports paste-failed", async (t) => {
  withPlatform(t, "win32");
  resetClipboard();
  const manager = createManager({ pasteFails: true });

  assert.deepEqual(await manager.pasteImage(PNG), { pasted: false, reason: "paste-failed" });
  assert.deepEqual(events.at(-1), ["writeText", "user text"]);
});

test("Linux has no image paste in v1 and never touches the clipboard", async (t) => {
  withPlatform(t, "linux");
  resetClipboard();
  const manager = createManager();

  assert.deepEqual(await manager.pasteImage(PNG), { pasted: false, reason: "unsupported" });
  assert.deepEqual(events, []);
});

test("an image paste waits its turn in the clipboard queue", async (t) => {
  withPlatform(t, "win32");
  resetClipboard();
  const manager = createManager();
  let release;
  const earlier = manager.runClipboardOperation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );

  const paste = manager.pasteImage(PNG);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(events, [], "nothing is written while an earlier operation runs");

  release();
  await earlier;
  assert.deepEqual(await paste, { pasted: true });
  assert.equal(events[0][0], "writeImage");
});

test("copyImageAndText writes one item with both formats and sends no keystroke", async () => {
  resetClipboard();
  const manager = createManager();

  assert.deepEqual(await manager.copyImageAndText(PNG, "look here"), { copied: true });
  assert.deepEqual(events, [["write", { text: "look here", image: "annotation" }]]);
});

test("copyImageAndText with no transcript writes only the image", async () => {
  resetClipboard();
  const manager = createManager();

  await manager.copyImageAndText(PNG, "");
  assert.deepEqual(events, [["write", { text: undefined, image: "annotation" }]]);
});
