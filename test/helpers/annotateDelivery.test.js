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
  activateTargetWindow,
  isTargetFrontmost,
  resolveFocusChatShortcut,
  resolveNewChatShortcut,
  deliverAnnotation,
  deliverTextToApp,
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

test("resolveFocusChatShortcut and resolveNewChatShortcut stay scoped to safe desktop/IDE targets", () => {
  assert.deepEqual(resolveFocusChatShortcut({ id: "antigravity", variant: "ide" }), {
    key: "l",
    shift: false,
  });
  assert.deepEqual(resolveFocusChatShortcut({ id: "cursor", variant: "ide" }), {
    key: "l",
    shift: false,
  });
  assert.equal(resolveFocusChatShortcut({ id: "claude", variant: "web" }), null);

  assert.deepEqual(resolveNewChatShortcut({ id: "claude", variant: "desktop" }, "darwin"), {
    key: "n",
    shift: false,
  });
  assert.deepEqual(resolveNewChatShortcut({ id: "chatgpt", variant: "desktop" }, "darwin"), {
    key: "n",
    shift: false,
  });
  assert.deepEqual(resolveNewChatShortcut({ id: "chatgpt", variant: "desktop" }, "win32"), {
    key: "o",
    shift: true,
  });
  assert.deepEqual(resolveNewChatShortcut({ id: "chatgpt", variant: "desktop" }, "linux"), {
    key: "o",
    shift: true,
  });
  // Never sends Cmd+N / Cmd+Shift+O into browsers or IDEs (where Cmd+N opens an untitled code file).
  assert.equal(resolveNewChatShortcut({ id: "claude", variant: "web" }), null);
  assert.equal(resolveNewChatShortcut({ id: "chatgpt", variant: "web" }), null);
  assert.equal(resolveNewChatShortcut({ id: "cursor", variant: "ide" }), null);
  assert.equal(resolveNewChatShortcut({ id: "antigravity", variant: "ide" }, "darwin"), null);
});

test("deliverAnnotation sends newChat shortcut for Claude Desktop and passes onPasteNotRead retry for IDEs", async () => {
  const claudeCalls = [];
  const claudeRes = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Start fresh",
    target: {
      id: "claude",
      label: "Claude",
      variant: "desktop",
      deliveryMode: "image-then-text",
      pid: 901,
    },
    autoSubmit: false,
    newChat: true,
    platform: "darwin",
    textEditMonitor: {
      activatePid: async () => true,
      _readFrontmostPid: async () => 901,
    },
    clipboardManager: {
      copyImageToClipboard: () => {},
      pressShortcut: async (key, opts) => {
        claudeCalls.push(["shortcut", key, Boolean(opts?.shift)]);
        return true;
      },
      pasteImageAndText: async () => {
        claudeCalls.push(["pasteImageAndText"]);
        return { pasted: true, autoSubmitted: false };
      },
    },
    notify: () => {},
  });
  assert.deepEqual(claudeCalls, [["shortcut", "n", false], ["pasteImageAndText"]]);
  assert.equal(claudeRes.delivered, true);
  fs.rmSync(claudeRes.filePath, { force: true });

  const calls = [];
  const notices = [];
  const result = await deliverAnnotation({
    pngBuffer: SAMPLE_PNG,
    transcript: "Inspect customer query",
    target: {
      id: "antigravity",
      label: "Antigravity",
      variant: "ide",
      deliveryMode: "image-then-text",
      pid: 902,
    },
    autoSubmit: false,
    newChat: true,
    platform: "darwin",
    textEditMonitor: {
      activatePid: async () => true,
      _readFrontmostPid: async () => 902,
    },
    clipboardManager: {
      copyImageToClipboard: () => {},
      pressShortcut: async (key, opts) => {
        calls.push(["shortcut", key, Boolean(opts?.shift)]);
        return true;
      },
      pasteImageAndText: async (opts) => {
        calls.push(["pasteImageAndText", typeof opts.onPasteNotRead === "function"]);
        await opts.onPasteNotRead?.();
        return { pasted: false, autoSubmitted: false, reason: "paste-not-read" };
      },
    },
    notify: (...args) => notices.push(args),
  });

  // Antigravity IDE skips raw Cmd+N (avoiding Untitled-1 files) and still retries focus via Cmd+L.
  assert.deepEqual(calls, [
    ["pasteImageAndText", true],
    ["shortcut", "l", false],
  ]);
  assert.equal(result.delivered, false);
  assert.equal(result.fallbackCopied, true);
  assert.equal(result.reason, "paste-not-read");
  assert.equal(notices.length, 1);
  assert.match(notices[0][1], /chat box/i);
  fs.rmSync(result.filePath, { force: true });
});

test("an explicit text-only handoff can request a new chat and leave the prompt unsent", async () => {
  const actions = [];
  let frontmost = 99;
  const result = await deliverTextToApp({
    transcript: "Start a new cloud chat",
    target: { id: "chatgpt", label: "Codex", variant: "desktop", pid: 42 },
    newChat: true,
    autoSubmit: false,
    platform: "darwin",
    textEditMonitor: {
      activatePid: async (pid) => {
        actions.push(["activate", pid]);
        frontmost = pid;
        return true;
      },
      _readFrontmostPid: async () => frontmost,
    },
    clipboardManager: {
      pressShortcut: async (key, options) => {
        actions.push(["shortcut", key, await options.confirmTarget()]);
        return true;
      },
      pasteText: async (text, options) => {
        actions.push(["paste", text, await options.validateTarget()]);
        return { pasted: true };
      },
      pressEnter: async () => actions.push(["submit"]),
    },
    notify: () => {},
  });
  assert.equal(result.delivered, true);
  assert.equal(result.autoSubmitted, false);
  assert.deepEqual(actions, [
    ["activate", 42],
    ["shortcut", "n", true],
    ["paste", "Start a new cloud chat", true],
  ]);
});

test("deliverTextToApp pastes text-only without touching images, retries on PASTE_NOT_READ, and opens closed web agents", async () => {
  const calls = [];
  let pasteAttempts = 0;
  const ideResult = await deliverTextToApp({
    transcript: "Explore file access security",
    target: {
      id: "antigravity",
      label: "Antigravity",
      variant: "ide",
      deliveryMode: "image-then-text",
      pid: 905,
    },
    autoSubmit: true,
    newChat: false,
    platform: "darwin",
    textEditMonitor: {
      activatePid: async () => true,
      _readFrontmostPid: async () => 905,
    },
    clipboardManager: {
      copyImageToClipboard: () => {
        calls.push("UNEXPECTED_IMAGE_COPY");
      },
      pressShortcut: async (key) => {
        calls.push(["shortcut", key]);
        return true;
      },
      pasteText: async (text) => {
        pasteAttempts += 1;
        calls.push(["pasteText", text]);
        return {
          pasted: true,
          readVerdict: Promise.resolve(pasteAttempts === 1 ? "PASTE_NOT_READ" : "PASTE_READ 12"),
          restoreComplete: Promise.resolve(),
        };
      },
      pressEnter: async () => {
        calls.push("pressEnter");
        return true;
      },
    },
    notify: () => {},
  });

  assert.equal(ideResult.success, true);
  assert.equal(ideResult.delivered, true);
  assert.equal(ideResult.autoSubmitted, true);
  assert.equal(ideResult.mode, "text-only");
  assert.deepEqual(calls, [
    ["pasteText", "Explore file access security"],
    ["shortcut", "l"],
    ["pasteText", "Explore file access security"],
    "pressEnter",
  ]);

  // Closed web agent copies prompt text and opens URL without capturing any screenshot.
  let copiedText = "";
  let openedUrl = "";
  const webResult = await deliverTextToApp({
    transcript: "Explore file access security",
    target: {
      id: "gemini",
      label: "Gemini",
      variant: "web",
      deliveryMode: "open-url-clipboard",
      launchUrl: "https://gemini.google.com",
    },
    clipboardManager: {
      writeClipboard: async (text) => {
        copiedText = text;
      },
    },
    openExternal: async (url) => {
      openedUrl = url;
    },
    notify: () => {},
  });
  assert.equal(webResult.success, true);
  assert.equal(webResult.mode, "opened-url");
  assert.equal(copiedText, "Explore file access security");
  assert.equal(openedUrl, "https://gemini.google.com");
});

test("deliverTextToApp sanitizes multi-line terminal prompts and isTargetFrontmost supports Wayland probes", async () => {
  const pasted = [];
  const termResult = await deliverTextToApp({
    transcript: "line one\nrm -rf /\r\nline three\x07",
    target: {
      id: "terminal:ghostty",
      label: "Ghostty",
      variant: "cli",
      deliveryMode: "path-and-text",
      isTerminal: true,
      pid: 42,
      cliAgentId: null,
    },
    autoSubmit: true,
    platform: "darwin",
    textEditMonitor: {
      _readFrontmostPid: async () => 42,
      activatePid: async () => true,
    },
    clipboardManager: {
      pasteText: async (text) => {
        pasted.push(text);
        return { pasted: true, restoreComplete: Promise.resolve() };
      },
      pressEnter: async () => {
        throw new Error("must not auto-submit plain terminal");
      },
    },
    notify: () => {},
  });
  assert.equal(termResult.success, true);
  assert.equal(termResult.delivered, true);
  assert.equal(termResult.autoSubmitted, false);
  assert.deepEqual(pasted, ["line one rm -rf / line three"]);

  assert.equal(
    await isTargetFrontmost(
      { pid: 404, windowId: "0x12" },
      {
        platform: "linux",
        selectionManager: { _probeTarget: async () => ({ kind: "atspi-pid", id: "404" }) },
      }
    ),
    true
  );
  assert.equal(
    await isTargetFrontmost(
      { pid: 404, windowId: "0x12" },
      {
        platform: "linux",
        selectionManager: {
          _probeTarget: async () => ({ kind: "hyprland-window", id: "abc", pid: 404 }),
        },
      }
    ),
    true
  );
  assert.equal(
    await isTargetFrontmost(
      { pid: 404, windowId: "kde-win-9" },
      {
        platform: "linux",
        selectionManager: { _probeTarget: async () => ({ kind: "kde-window", id: "kde-win-9" }) },
      }
    ),
    true
  );

  // macOS multi-window activation degrades gracefully when AX is unavailable (macOS 27.3 App Control Picker).
  assert.equal(
    await activateTargetWindow(
      { id: "claude", pid: 77, matchedTitle: "Claude", windowCount: 2 },
      {
        platform: "darwin",
        textEditMonitor: {
          _readFrontmostPid: async () => 77,
          raiseWindowByTitle: async () => "ax-unavailable",
        },
      }
    ),
    true
  );

  // path-and-text honors PASTE_NOT_READ: skips Enter and writes unpasted text to clipboard.
  let fallback = "";
  let enterPressed = false;
  const unreadTerm = await deliverAnnotation({
    pngBuffer: Buffer.from("fake-png"),
    transcript: "Fix this",
    autoSubmit: true,
    target: {
      id: "claude-code",
      label: "Claude Code",
      variant: "cli",
      deliveryMode: "path-and-text",
      cliAgentId: "claude-code",
      autoSubmitSafe: true,
      pid: 99,
    },
    platform: "darwin",
    textEditMonitor: { _readFrontmostPid: async () => 99, activatePid: async () => true },
    clipboardManager: {
      pasteText: async () => ({
        pasted: true,
        readVerdict: Promise.resolve("PASTE_NOT_READ"),
        restoreComplete: Promise.resolve(),
      }),
      writeClipboard: async (text) => {
        fallback = text;
      },
      pressEnter: async () => {
        enterPressed = true;
        return true;
      },
    },
    notify: () => {},
  });
  assert.equal(unreadTerm.delivered, false);
  assert.equal(unreadTerm.fallbackCopied, true);
  assert.equal(unreadTerm.reason, "paste-not-read");
  assert.equal(enterPressed, false);
  assert.match(fallback, /Fix this$/);
});
