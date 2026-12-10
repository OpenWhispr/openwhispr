const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CLAUDE_CODE_SPLIT_THRESHOLD,
  isTerminalWindow,
  isBrowserWindow,
  matchAgentTargets,
  formatTerminalPrompt,
  discoverRunningWindows,
} = require("../../src/helpers/annotateTargets");

test("recognizes terminals and browsers accurately without short-substring false positives", () => {
  assert.equal(isTerminalWindow({ appName: "Ghostty", bundleId: "com.mitchellh.ghostty" }), true);
  assert.equal(isTerminalWindow({ appName: "iTerm2", bundleId: "com.googlecode.iterm2" }), true);
  assert.equal(
    isTerminalWindow({ appName: "Cursor", bundleId: "com.todesktop.230313mzl4w4u92" }),
    false
  );
  // "orion" contains "rio" — must be a browser, never a terminal.
  assert.equal(isTerminalWindow({ appName: "Orion", bundleId: "com.kagi.kagimacos" }), false);
  assert.equal(isBrowserWindow({ appName: "Orion", bundleId: "com.kagi.kagimacos" }), true);

  assert.equal(isBrowserWindow({ appName: "Google Chrome", bundleId: "com.google.Chrome" }), true);
  assert.equal(isBrowserWindow({ appName: "Arc", bundleId: "company.thebrowser.Browser" }), true);
  assert.equal(
    isBrowserWindow({ appName: "Archive Utility", bundleId: "com.apple.archiveutility" }),
    false
  );
  assert.equal(
    isBrowserWindow({ appName: "Antigravity", bundleId: "com.google.antigravity" }),
    false
  );
});

test("avoids false positives on unrelated apps/domains and keeps per-window IDs", async () => {
  const windows = await discoverRunningWindows({
    platform: "win32",
    clipboardManager: { resolveWindowsAnnotateBinary: () => "C:\\bin\\windows-fast-paste.exe" },
    runCommand: async () =>
      JSON.stringify([
        {
          pid: 900,
          windowId: "0x1A",
          appName: "chrome",
          exeName: "chrome.exe",
          windowTitles: ["localhost:3000 - Google Chrome"],
        },
        {
          pid: 900,
          windowId: "0x1B",
          appName: "chrome",
          exeName: "chrome.exe",
          windowTitles: ["ChatGPT - Google Chrome"],
        },
        {
          pid: 901,
          windowId: "0x2A",
          appName: "Gemini 2",
          bundleId: "com.macpaw.site.Gemini2",
          windowTitles: ["Gemini 2"],
        },
        {
          pid: 902,
          windowId: "0x2B",
          appName: "chrome",
          exeName: "chrome.exe",
          urlHost: "netflix.com",
          windowTitles: ["Netflix - Google Chrome"],
        },
      ]),
  });

  const targets = matchAgentTargets(windows);
  const byId = Object.fromEntries(targets.map((t) => [t.id, t]));
  assert.equal(byId.chatgpt.running, true);
  assert.equal(byId.chatgpt.windowId, "0x1B");
  assert.equal(byId.gemini.running, false);
  assert.equal(byId.grok.running, false);
});

test("matches all 6 coding agents across CLI, desktop, IDE, and web tabs", () => {
  const runningWindows = [
    {
      pid: 1,
      appName: "OpenWhispr",
      bundleId: "com.gizmolabs.openwhispr",
      windowTitles: ["OpenWhispr"],
    },
    {
      pid: 101,
      appName: "Ghostty",
      bundleId: "com.mitchellh.ghostty",
      windowTitles: ["openwhispr — claude"],
      childCommands: ["claude"],
    },
    {
      pid: 102,
      appName: "Claude",
      bundleId: "com.anthropic.claudefordesktop",
      windowTitles: ["Claude"],
    },
    {
      pid: 103,
      appName: "ChatGPT",
      bundleId: "com.openai.chat",
      windowTitles: ["ChatGPT"],
    },
    {
      pid: 104,
      appName: "Terminal",
      bundleId: "com.apple.Terminal",
      windowTitles: ["gemini — zsh"],
      childCommands: ["gemini"],
    },
    {
      pid: 105,
      appName: "Antigravity",
      bundleId: "com.google.antigravity",
      windowTitles: ["openwhispr - Antigravity"],
    },
    {
      pid: 106,
      appName: "Cursor",
      bundleId: "com.todesktop.230313mzl4w4u92",
      windowTitles: ["App.tsx — Cursor"],
    },
    {
      pid: 107,
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      windowTitles: ["Grok - Google Chrome", "localhost:3000"],
    },
  ];

  const targets = matchAgentTargets(runningWindows, {
    previousTarget: {
      pid: 107,
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      urlHost: "localhost",
    },
  });

  const byId = Object.fromEntries(targets.map((t) => [t.id, t]));

  assert.equal(byId.previous.running, true);
  assert.equal(byId.previous.deliveryMode, "image-then-text");

  assert.equal(byId["claude-code"].running, true);
  assert.equal(byId["claude-code"].pid, 101);
  assert.equal(byId["claude-code"].deliveryMode, "path-and-text");

  assert.equal(byId.claude.running, true);
  assert.equal(byId.claude.pid, 102);
  assert.equal(byId.claude.deliveryMode, "image-then-text");

  assert.equal(byId.chatgpt.running, true);
  assert.equal(byId.chatgpt.pid, 103);
  assert.equal(byId.chatgpt.deliveryMode, "image-then-text");

  assert.equal(byId.gemini.running, true);
  assert.equal(byId.gemini.pid, 104);
  assert.equal(byId.gemini.deliveryMode, "path-and-text");

  assert.equal(byId.antigravity.running, true);
  assert.equal(byId.antigravity.pid, 105);
  assert.equal(byId.antigravity.deliveryMode, "image-then-text");

  assert.equal(byId.cursor.running, true);
  assert.equal(byId.cursor.pid, 106);
  assert.equal(byId.cursor.deliveryMode, "image-then-text");

  assert.equal(byId.grok.running, true);
  assert.equal(byId.grok.pid, 107);
  assert.equal(byId.grok.variant, "web");
  assert.equal(byId.grok.deliveryMode, "image-then-text");

  assert.equal(byId.clipboard.deliveryMode, "clipboard-only");
});

test("falls back to open-url-clipboard for web agents and clipboard-only for closed IDEs", () => {
  const targets = matchAgentTargets([], { previousTarget: null });
  const byId = Object.fromEntries(targets.map((t) => [t.id, t]));

  assert.equal(byId["claude-code"], undefined);
  assert.equal(byId.claude.deliveryMode, "open-url-clipboard");
  assert.equal(byId.chatgpt.deliveryMode, "open-url-clipboard");
  assert.equal(byId.gemini.deliveryMode, "open-url-clipboard");
  assert.equal(byId.grok.deliveryMode, "open-url-clipboard");
  assert.equal(byId.grok.launchUrl, "https://grok.com");
  assert.equal(byId.cursor.deliveryMode, "clipboard-only");
  assert.equal(byId.antigravity.deliveryMode, "clipboard-only");
});

test("formats terminal prompts cleanly and splits long Claude Code pastes (#3602)", () => {
  const img = "/tmp/openwhispr-annotate/annotate-20261210-abc123.png";

  assert.deepEqual(formatTerminalPrompt(img, "fix alignment", "gemini"), {
    primaryText: `@${img} fix alignment`,
    followUpText: null,
  });

  assert.deepEqual(formatTerminalPrompt(img, "fix alignment", "claude-code"), {
    primaryText: `${img}\n\nfix alignment`,
    followUpText: null,
  });

  const longTranscript = "a".repeat(CLAUDE_CODE_SPLIT_THRESHOLD + 50);
  assert.deepEqual(formatTerminalPrompt(img, longTranscript, "claude-code"), {
    primaryText: `${img} `,
    followUpText: longTranscript,
  });

  assert.deepEqual(formatTerminalPrompt(img, "", "gemini"), {
    primaryText: `@${img}`,
    followUpText: null,
  });
});

test("discoverRunningWindows prefers native Win32 binary and merges titles per PID", async () => {
  const calls = [];
  const windows = await discoverRunningWindows({
    platform: "win32",
    clipboardManager: { resolveWindowsAnnotateBinary: () => "C:\\bin\\windows-fast-paste.exe" },
    runCommand: async (cmd, args) => {
      calls.push([cmd, args]);
      return JSON.stringify([
        {
          pid: 200,
          windowId: "0x1A",
          appName: "Cursor",
          exeName: "Cursor.exe",
          windowClass: "Chrome_WidgetWin_1",
          isTerminal: false,
          windowTitles: ["App.tsx - Cursor"],
        },
        {
          pid: 200,
          windowId: "0x1B",
          appName: "Cursor",
          exeName: "Cursor.exe",
          windowClass: "Chrome_WidgetWin_1",
          isTerminal: false,
          windowTitles: ["Settings - Cursor"],
        },
      ]);
    },
  });

  assert.deepEqual(calls, [["C:\\bin\\windows-fast-paste.exe", ["--list-windows"]]]);
  assert.equal(windows.length, 1);
  assert.deepEqual(windows[0].windowTitles, ["App.tsx - Cursor", "Settings - Cursor"]);
});

test("discoverRunningWindows falls back to xdotool on Linux X11 when wmctrl is absent", async () => {
  const windows = await discoverRunningWindows({
    platform: "linux",
    runCommand: async (cmd, args) => {
      if (cmd === "wmctrl") return "";
      if (cmd === "xdotool" && args[0] === "search") return "111\n222\n";
      if (cmd === "xdotool" && args[0] === "getwindowpid")
        return args[1] === "111" ? "501\n" : "502\n";
      if (cmd === "xdotool" && args[0] === "getwindowname") {
        return args[1] === "111" ? "main.tsx — Cursor\n" : "Grok - Google Chrome\n";
      }
      return "";
    },
  });

  assert.equal(windows.length, 2);
  const targets = matchAgentTargets(windows);
  const byId = Object.fromEntries(targets.map((t) => [t.id, t]));
  assert.equal(byId.cursor.running, true);
  assert.equal(byId.cursor.windowId, "111");
  assert.equal(byId.grok.running, true);
  assert.equal(byId.grok.windowId, "222");
});
