const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("node:module");

const origLoad = Module._load;
const openedUrls = [];
Module._load = function (request, _parent, _isMain) {
  if (request === "electron") {
    return {
      shell: {
        openExternal: async (url) => {
          openedUrls.push(url);
        },
      },
    };
  }
  return origLoad.apply(this, arguments);
};

const {
  buildCaptureFilename,
  saveAnnotationPng,
  deliverAnnotation,
} = require("../../src/helpers/annotateDelivery");

Module._load = origLoad;

const SAMPLE_PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

test("buildCaptureFilename produces space-free PNG filenames", () => {
  const name = buildCaptureFilename(new Date(2026, 11, 10, 9, 30, 5));
  assert.match(name, /^annotate-20261210-093005-[0-9a-f]{6}\.png$/);
  assert.equal(name.includes(" "), false);
});

test("saveAnnotationPng writes bytes to disk with private permissions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ow-annotate-test-"));
  try {
    const filePath = saveAnnotationPng(SAMPLE_PNG, { dir: tmp });
    assert.equal(fs.existsSync(filePath), true);
    assert.deepEqual(fs.readFileSync(filePath), SAMPLE_PNG);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("deliverAnnotation routes image-then-text to rich desktop apps and IDEs", async () => {
  const calls = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Fix the padding on this button",
    target: {
      id: "cursor",
      label: "Cursor",
      deliveryMode: "image-then-text",
      pid: 4242,
    },
    autoSubmit: false,
    platform: "darwin",
    textEditMonitor: {
      activatePid: async (pid) => {
        calls.push(["activate", pid]);
        return true;
      },
    },
    clipboardManager: {
      copyImageToClipboard: () => calls.push(["copyImage"]),
      pasteImageAndText: async (opts) => {
        calls.push(["pasteImageAndText", opts.transcript, opts.autoSubmit]);
        return { pasted: true };
      },
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.delivered, true);
  assert.equal(result.mode, "image-then-text");
  assert.equal(fs.existsSync(result.filePath), true);
  assert.deepEqual(calls, [
    ["activate", 4242],
    ["pasteImageAndText", "Fix the padding on this button", false],
  ]);
  fs.rmSync(result.filePath, { force: true });
});

test("deliverAnnotation splits long Claude Code terminal pastes (#3602)", async () => {
  const pasted = [];
  const longText = "x".repeat(900);
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: longText,
    target: {
      id: "claude-code",
      label: "Claude Code",
      deliveryMode: "path-and-text",
      pid: 555,
    },
    autoSubmit: true,
    platform: "darwin",
    textEditMonitor: { activatePid: async () => true },
    clipboardManager: {
      copyImageToClipboard: () => {},
      pasteText: async (text, opts) => {
        pasted.push({ text, restore: opts.restoreClipboard });
      },
      pressEnter: async () => {
        pasted.push({ enter: true });
        return true;
      },
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.mode, "path-and-text");
  assert.equal(pasted.length, 3);
  assert.equal(pasted[0].text, `${result.filePath} `);
  assert.equal(pasted[0].restore, false);
  assert.equal(pasted[1].text, longText);
  assert.equal(pasted[1].restore, true);
  assert.equal(pasted[2].enter, true);
  fs.rmSync(result.filePath, { force: true });
});

test("deliverAnnotation opens URL and copies image for closed web agents like Grok", async () => {
  openedUrls.length = 0;
  let copied = false;
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Explain this error",
    target: {
      id: "grok",
      label: "Grok",
      deliveryMode: "open-url-clipboard",
      launchUrl: "https://grok.com",
    },
    clipboardManager: {
      copyImageToClipboard: () => {
        copied = true;
      },
    },
  });

  assert.equal(result.success, true);
  assert.equal(result.mode, "opened-url");
  assert.equal(copied, true);
  assert.deepEqual(openedUrls, ["https://grok.com"]);
  fs.rmSync(result.filePath, { force: true });
});

test("deliverAnnotation creates a space-free temp path when saved capture path has spaces", async () => {
  const pasted = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    existingFilePath: "/Users/alice/Library/Application Support/OpenWhispr/captures/cap.png",
    transcript: "Fix spacing",
    target: {
      id: "gemini",
      label: "Gemini",
      deliveryMode: "path-and-text",
      pid: 777,
    },
    platform: "darwin",
    textEditMonitor: { activatePid: async () => true },
    clipboardManager: {
      copyImageToClipboard: () => {},
      pasteText: async (text) => {
        pasted.push(text);
        return { pasted: true, restoreComplete: Promise.resolve() };
      },
    },
  });

  assert.equal(result.success, true);
  assert.equal(/\s/.test(result.filePath), false);
  assert.equal(pasted[0], `@${result.filePath} Fix spacing`);
  fs.rmSync(result.filePath, { force: true });
});
