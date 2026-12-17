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
  isTargetFrontmost,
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
  // A stand-in clipboard: each paste saves what it finds and puts it back, as pasteText does.
  let clipboardText = "the user's own copy";
  const events = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "x".repeat(900),
    target: {
      id: "claude-code",
      label: "Claude Code",
      deliveryMode: "path-and-text",
      cliAgentId: "claude-code",
      pid: 555,
    },
    autoSubmit: true,
    platform: "darwin",
    textEditMonitor: { activatePid: async () => true, _readFrontmostPid: async () => 555 },
    clipboardManager: {
      copyImageToClipboard: () => {},
      pasteText: async (text, opts) => {
        assert.notEqual(opts.restoreClipboard, false);
        const original = clipboardText;
        clipboardText = text;
        events.push({ text });
        return {
          restoreComplete: new Promise((resolve) =>
            setTimeout(() => {
              clipboardText = original;
              resolve();
            }, 20)
          ),
        };
      },
      pressEnter: async ({ confirmTarget }) => {
        events.push({ enter: await confirmTarget(), clipboardText });
        return true;
      },
    },
  });

  assert.equal(result.mode, "path-and-text");
  assert.deepEqual(events, [
    { text: `${result.filePath} ` },
    { text: "x".repeat(900) },
    { enter: true, clipboardText: "the user's own copy" },
  ]);
  fs.rmSync(result.filePath, { force: true });
});

function recordingClipboard(calls) {
  return {
    copyImageToClipboard: () => calls.push("copyImage"),
    pasteText: async (text) => {
      calls.push(["pasteText", text]);
      return { pasted: true, restoreComplete: Promise.resolve() };
    },
    pasteImageAndText: async () => {
      calls.push("pasteImageAndText");
      return { pasted: true };
    },
    pressEnter: async () => calls.push("enter"),
  };
}

test("deliverAnnotation never pastes or submits when the target can't be activated", async () => {
  for (const deliveryMode of ["image-then-text", "path-and-text"]) {
    const calls = [];
    const notices = [];
    const result = await deliverAnnotation({
      pngBuffer: SAMPLE_PNG,
      transcript: "Fix the padding",
      target: { id: "cursor", label: "Cursor", deliveryMode, cliAgentId: "claude-code", pid: 42 },
      autoSubmit: true,
      platform: "darwin",
      textEditMonitor: { activatePid: async () => false },
      clipboardManager: recordingClipboard(calls),
      notify: (...args) => notices.push(args),
    });

    assert.deepEqual(calls, ["copyImage"]);
    assert.equal(notices.length, 1);
    assert.equal(result.delivered, false);
    assert.equal(result.fallbackCopied, true);
    assert.equal(result.mode, "clipboard-fallback");
    assert.equal(result.error, "activation_failed");
    fs.rmSync(result.filePath, { force: true });
  }
});

test("deliverAnnotation never auto-submits to a terminal with no detected agent CLI", async () => {
  const calls = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "rm -rf build\nthen rebuild",
    target: { id: "previous", label: "Terminal", deliveryMode: "path-and-text", pid: 9 },
    autoSubmit: true,
    platform: "darwin",
    textEditMonitor: { activatePid: async () => true, _readFrontmostPid: async () => 9 },
    clipboardManager: recordingClipboard(calls),
  });

  assert.deepEqual(calls, [["pasteText", `${result.filePath} rm -rf build then rebuild`]]);
  fs.rmSync(result.filePath, { force: true });
});

test("isTargetFrontmost confirms the target per platform and fails closed", async () => {
  const mac = (frontPid) => ({
    platform: "darwin",
    textEditMonitor: { _readFrontmostPid: async () => frontPid },
  });
  assert.equal(await isTargetFrontmost({ pid: 7 }, mac(7)), true);
  assert.equal(await isTargetFrontmost({ pid: 7 }, mac(8)), false);
  assert.equal(await isTargetFrontmost({ bundleId: "com.example" }, mac(null)), false);

  const probing = (platform, front) => ({
    platform,
    selectionManager: { _probeTarget: async () => front },
  });
  const win = (id) => probing("win32", { kind: "win-hwnd", id });
  assert.equal(await isTargetFrontmost({ windowId: "0x1A2B" }, win("0000000000001A2B")), true);
  assert.equal(await isTargetFrontmost({ windowId: "0x1A2B" }, win("0000000000001A2C")), false);
  assert.equal(await isTargetFrontmost({ windowId: "0x1A2B" }, probing("win32", null)), false);

  const x11 = (id) => probing("linux", { kind: "x11-window", id });
  assert.equal(await isTargetFrontmost({ windowId: "0x04000007" }, x11("67108871")), true);
  assert.equal(await isTargetFrontmost({ windowId: "0x04000007" }, x11("67108872")), false);
  assert.equal(
    await isTargetFrontmost({ windowId: "5" }, probing("linux", { kind: "atspi-pid", id: "5" })),
    false
  );
  assert.equal(await isTargetFrontmost({ windowId: "5" }, { platform: "linux" }), false);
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
      cliAgentId: "gemini",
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

test("deliverAnnotation skips pressEnter when terminal target marks autoSubmitSafe: false", async () => {
  const calls = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Fix the bug",
    target: {
      id: "previous",
      label: "Ghostty",
      deliveryMode: "path-and-text",
      cliAgentId: "claude-code",
      autoSubmitSafe: false,
      pid: 778,
    },
    autoSubmit: true,
    platform: "darwin",
    textEditMonitor: { activatePid: async () => true, _readFrontmostPid: async () => 778 },
    clipboardManager: recordingClipboard(calls),
  });

  assert.equal(result.success, true);
  assert.equal(
    calls.some((entry) => entry === "enter"),
    false
  );
  fs.rmSync(result.filePath, { force: true });
});

test("deliverAnnotation raises the matched macOS window on multi-window targets before pasting", async () => {
  const calls = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Check this layout",
    target: {
      id: "claude",
      label: "Claude",
      deliveryMode: "image-then-text",
      pid: 888,
      matchedTitle: "Chat - Claude - Google Chrome",
      windowCount: 2,
    },
    autoSubmit: false,
    platform: "darwin",
    textEditMonitor: {
      _readFrontmostPid: async () => 888,
      raiseWindowByTitle: async (pid, title) => {
        calls.push(["raise", pid, title]);
        return true;
      },
    },
    clipboardManager: recordingClipboard(calls),
  });

  assert.equal(result.delivered, true);
  assert.deepEqual(calls[0], ["raise", 888, "Chat - Claude - Google Chrome"]);
  assert.equal(calls[1], "pasteImageAndText");
  fs.rmSync(result.filePath, { force: true });
});

test("deliverAnnotation notifies when path-and-text falls back to clipboard", async () => {
  const notices = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Inspect this",
    target: {
      id: "claude-code",
      label: "Claude Code",
      deliveryMode: "path-and-text",
      cliAgentId: "claude-code",
      pid: 889,
    },
    platform: "darwin",
    textEditMonitor: { activatePid: async () => true, _readFrontmostPid: async () => 889 },
    clipboardManager: {
      copyImageToClipboard: () => {},
      pasteText: async () => ({ pasted: false, reason: "accessibility-missing" }),
    },
    notify: (...args) => notices.push(args),
  });

  assert.equal(result.delivered, false);
  assert.equal(result.fallbackCopied, true);
  assert.equal(notices.length, 1);
  fs.rmSync(result.filePath, { force: true });
});

test("isTargetFrontmost rejects empty Linux X11 window ids instead of matching 0 === 0", async () => {
  const probing = (front) => ({
    platform: "linux",
    selectionManager: { _probeTarget: async () => front },
  });
  assert.equal(
    await isTargetFrontmost({ windowId: null }, probing({ kind: "x11-window", id: "" })),
    false
  );
  assert.equal(
    await isTargetFrontmost({ windowId: "" }, probing({ kind: "x11-window", id: "0" })),
    false
  );
});

test("macOS previous target skips fatal raiseWindowByTitle when already frontmost", async () => {
  const calls = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Check this",
    target: {
      id: "previous",
      label: "Ghostty",
      deliveryMode: "image-then-text",
      pid: 901,
      matchedTitle: "✳ Claude Code (spinner)",
      windowCount: 2,
    },
    autoSubmit: false,
    platform: "darwin",
    textEditMonitor: {
      _readFrontmostPid: async () => 901,
      raiseWindowByTitle: async () => {
        calls.push("raise");
        return false;
      },
    },
    clipboardManager: recordingClipboard(calls),
  });

  assert.equal(result.delivered, true);
  assert.deepEqual(calls, ["pasteImageAndText"]);
  fs.rmSync(result.filePath, { force: true });
});

test("path-and-text fallback waits for restoreComplete and writes unpasted prompt to clipboard", async () => {
  const events = [];
  let releaseRestore;
  const restorePromise = new Promise((resolve) => {
    releaseRestore = () => {
      events.push("restored-original");
      resolve();
    };
  });
  setTimeout(releaseRestore, 10);

  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Inspect this",
    target: {
      id: "claude-code",
      label: "Claude Code",
      deliveryMode: "path-and-text",
      cliAgentId: "claude-code",
      pid: 890,
    },
    platform: "darwin",
    textEditMonitor: { activatePid: async () => true, _readFrontmostPid: async () => 890 },
    clipboardManager: {
      copyImageToClipboard: () => {},
      pasteText: async () => ({
        pasted: false,
        reason: "target-changed",
        restoreComplete: restorePromise,
      }),
      writeClipboard: async (text) => {
        events.push(`wrote:${text}`);
      },
    },
    notify: () => {},
  });

  assert.equal(result.delivered, false);
  assert.equal(result.fallbackCopied, true);
  assert.equal(result.autoSubmitted, false);
  assert.equal(events[0], "restored-original");
  assert.match(events[1], /^wrote:.*Inspect this$/);
  fs.rmSync(result.filePath, { force: true });
});
