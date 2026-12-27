const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CLAUDE_CODE_SPLIT_THRESHOLD,
  isTerminalWindow,
  isBrowserWindow,
  cliCommandName,
  matchAgentTargets,
  resolveTargetForAppQuery,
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
    primaryText: `${img} fix alignment`,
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
        // Past Linux's highest PID: the app names a live process from /proc instead.
        return args[1] === "111" ? "4194501\n" : "4194502\n";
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

test("terminal prompts are always a single line, whatever the terminal runs", () => {
  const img = "/tmp/openwhispr-annotate/a.png";
  const spoken = "fix the header\r\n\nrm -rf build\nthen rebuild";
  const oneLine = "fix the header rm -rf build then rebuild";

  for (const cliAgentId of [null, "claude-code", "chatgpt", "gemini"]) {
    const { primaryText, followUpText } = formatTerminalPrompt(img, spoken, cliAgentId);
    assert.equal(/[\r\n]/.test(primaryText), false);
    assert.equal(primaryText.endsWith(` ${oneLine}`), true);
    assert.equal(followUpText, null);
  }

  const long = `${"a".repeat(CLAUDE_CODE_SPLIT_THRESHOLD)}\nsecond line`;
  const split = formatTerminalPrompt(img, long, "claude-code");
  assert.equal(/[\r\n]/.test(split.primaryText + split.followUpText), false);
});

test("a title that only mentions an agent is not that agent", () => {
  const chrome = (title) => ({
    pid: 1,
    appName: "Google Chrome",
    bundleId: "com.google.Chrome",
    windowTitles: [title],
  });
  const claudeFor = (windows) => matchAgentTargets(windows).find((t) => t.id === "claude");

  assert.equal(claudeFor([chrome("claude - Google Search - Google Chrome")]).running, false);
  assert.equal(claudeFor([chrome("claude - Google Search")]).running, false);
  assert.equal(claudeFor([chrome("Refactor plan - Claude - Google Chrome")]).variant, "web");
  assert.equal(claudeFor([chrome("Claude")]).variant, "web");
  const edgeWork = claudeFor([
    { pid: 2, appName: "msedge", windowTitles: ["Claude - Work - Microsoft\u200b Edge"] },
  ]);
  assert.equal(edgeWork.running, true);
  assert.equal(edgeWork.variant, "web");
  const edgeManyTabs = claudeFor([
    {
      pid: 2,
      appName: "msedge",
      windowTitles: ["Refactor plan - Claude - Personal - Microsoft Edge and 4 more pages"],
    },
  ]);
  assert.equal(edgeManyTabs.running, true);
  assert.equal(edgeManyTabs.variant, "web");
  assert.equal(
    claudeFor([
      {
        pid: 2,
        appName: "msedge",
        windowTitles: ["claude - Google Search - Work - Microsoft Edge"],
      },
    ]).running,
    false
  );
  assert.equal(
    claudeFor([
      { pid: 2, appName: "msedge", windowTitles: ["claude - Google Search - Microsoft Edge"] },
    ]).running,
    false
  );
  // Linux xdotool fallback: the title is all there is.
  assert.equal(
    claudeFor([{ pid: 3, titleOnly: true, windowTitles: ["claude - Google Search - Chromium"] }])
      .running,
    false
  );

  const iterm = (extra) => ({
    pid: 4,
    appName: "iTerm2",
    bundleId: "com.googlecode.iterm2",
    windowTitles: ["ssh prod — claude"],
    ...extra,
  });
  const ids = (windows) => matchAgentTargets(windows).map((t) => t.id);
  assert.equal(ids([iterm()]).includes("claude-code"), false);
  assert.equal(ids([iterm({ childCommands: ["claude"] })]).includes("claude-code"), true);
  assert.equal(ids([iterm({ windowTitles: ["✳ Claude Code"] })]).includes("claude-code"), true);
});

test("a CLI is matched by the command a process runs, never by its arguments", () => {
  assert.equal(cliCommandName("claude"), "claude");
  assert.equal(cliCommandName("/Users/sam/.local/bin/claude --continue"), "claude");
  assert.equal(cliCommandName("node /opt/homebrew/bin/gemini"), "gemini");
  assert.equal(cliCommandName("/usr/bin/node --no-warnings /usr/local/bin/codex exec"), "codex");
  assert.equal(cliCommandName("node -r preload.js /usr/local/bin/codex"), "codex");
  assert.equal(cliCommandName("/Users/Jane Doe/.local/bin/claude --continue"), "claude");
  assert.equal(cliCommandName("node /Users/Jane Doe/.nvm/versions/node/v22/bin/gemini"), "gemini");
  assert.equal(cliCommandName("tail -f logs/claude"), null);
  assert.equal(cliCommandName("vim gemini"), null);
  assert.equal(cliCommandName("node server.js --name claude"), null);
});

test("the previous target carries its CLI, and no page host reaches a label", () => {
  const previousTarget = {
    pid: 5,
    appName: "Ghostty",
    bundleId: "com.mitchellh.ghostty",
    urlHost: "secret.example.com",
  };
  const previous = (extra) =>
    matchAgentTargets([], { previousTarget: { ...previousTarget, ...extra } })[0];

  assert.equal(previous().deliveryMode, "path-and-text");
  assert.equal(previous().cliAgentId, null);
  assert.equal(previous({ childCommands: ["codex"] }).cliAgentId, "chatgpt");
  assert.equal(previous().urlHost, undefined);
  assert.doesNotMatch(JSON.stringify(previous()), /secret\.example\.com/i);

  const browser = matchAgentTargets([], {
    previousTarget: { pid: 6, appName: "Google Chrome", urlHost: "secret.example.com" },
  })[0];
  assert.equal(browser.urlHost, undefined);
  assert.doesNotMatch(JSON.stringify(browser), /secret\.example\.com/i);
});

test("an open terminal with no agent CLI is offered once, without auto-submit rights", () => {
  const iterm = { pid: 501, appName: "iTerm2", bundleId: "com.googlecode.iterm2" };
  const targets = matchAgentTargets([iterm, { ...iterm, windowId: "0x2" }], {
    previousTarget: { pid: 77, appName: "Slack", bundleId: "com.tinyspeck.slackmacgap" },
  });
  const terminals = targets.filter((target) => target.id.startsWith("terminal:"));

  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].id, "terminal:com.googlecode.iterm2");
  assert.equal(terminals[0].deliveryMode, "path-and-text");
  assert.equal(terminals[0].cliAgentId, null);
  assert.equal(targets.at(-1).id, "clipboard");
});

test("a terminal already offered as the previous app is not listed twice", () => {
  const iterm = { pid: 501, appName: "iTerm2", bundleId: "com.googlecode.iterm2" };
  const targets = matchAgentTargets([iterm], { previousTarget: iterm });

  assert.equal(targets.filter((target) => target.pid === 501).length, 1);
});

test("OpenWhispr is excluded from previousTarget so annotation never pastes into itself", () => {
  const targets = matchAgentTargets([], {
    previousTarget: { pid: 99, appName: "OpenWhispr", bundleId: "com.gizmolabs.openwhispr" },
  });
  assert.equal(
    targets.some((t) => t.id === "previous"),
    false
  );
});

test("multi-tab terminal disables auto-submit when active window title does not confirm the CLI", () => {
  const mixed = {
    pid: 400,
    appName: "Ghostty",
    bundleId: "com.mitchellh.ghostty",
    windowTitles: ["ssh prod", "✳ Claude Code"],
    activeWindowTitle: "ssh prod",
    childCommands: ["claude"],
  };
  const targets = matchAgentTargets([mixed], { previousTarget: mixed });
  const prev = targets.find((t) => t.id === "previous");
  assert.equal(prev.cliAgentId, "claude-code");
  assert.equal(prev.autoSubmitSafe, false);

  const confirmed = {
    ...mixed,
    windowTitles: ["✳ Claude Code"],
    activeWindowTitle: "✳ Claude Code",
  };
  const prevConfirmed = matchAgentTargets([confirmed], { previousTarget: confirmed }).find(
    (t) => t.id === "previous"
  );
  assert.equal(prevConfirmed.autoSubmitSafe, true);
});

test("Linux X11 wmctrl res_class preserves browser identity for Firefox and Chrome", async () => {
  const windows = await discoverRunningWindows({
    platform: "linux",
    runCommand: async (cmd) => {
      if (cmd === "wmctrl") {
        return [
          "0x02a00001  0 1001 Navigator.firefox host Claude - Mozilla Firefox",
          "0x02a00002  0 1002 google-chrome.Google-chrome host ChatGPT - Google Chrome",
        ].join("\n");
      }
      return "";
    },
  });
  const targets = matchAgentTargets(windows);
  assert.equal(targets.find((t) => t.id === "claude")?.running, true);
  assert.equal(targets.find((t) => t.id === "chatgpt")?.running, true);
});

test("formatTerminalPrompt strips Unicode line separators and C0 control characters", () => {
  const { primaryText } = formatTerminalPrompt(
    "/tmp/a.png",
    "fix\u2028this\u2029now\x03\x1b[31m",
    "claude-code"
  );
  assert.equal(primaryText, "/tmp/a.png fix this now[31m");
});

test("includeAssistant adds built-in OpenWhispr Assistant target with assistant-direct delivery", () => {
  const withoutAssistant = matchAgentTargets([]);
  assert.equal(
    withoutAssistant.some((t) => t.id === "assistant"),
    false
  );

  const withAssistant = matchAgentTargets([], { includeAssistant: true });
  const assistant = withAssistant.find((t) => t.id === "assistant");
  assert.ok(assistant);
  assert.equal(assistant.running, true);
  assert.equal(assistant.variant, "assistant");
  assert.equal(assistant.deliveryMode, "assistant-direct");
});

test("resolveTargetForAppQuery resolves coding agents, Claude fallback to CLI, and terminals", () => {
  const cliOnly = matchAgentTargets([
    {
      pid: 201,
      appName: "Ghostty",
      bundleId: "com.mitchellh.ghostty",
      windowTitles: ["✳ Claude Code"],
      childCommands: ["claude"],
    },
    {
      pid: 202,
      appName: "Cursor",
      bundleId: "com.todesktop.230313mzl4w4u92",
      windowTitles: ["App.tsx — Cursor"],
    },
  ]);

  assert.equal(resolveTargetForAppQuery(cliOnly, "Claude")?.id, "claude-code");
  assert.equal(resolveTargetForAppQuery(cliOnly, "Claude Code")?.id, "claude-code");
  assert.equal(resolveTargetForAppQuery(cliOnly, "Cursor")?.id, "cursor");
  assert.equal(resolveTargetForAppQuery(cliOnly, "Codex")?.id, "chatgpt");
  assert.equal(resolveTargetForAppQuery(cliOnly, "NonexistentApp"), null);

  const withDesktopClaude = matchAgentTargets([
    {
      pid: 301,
      appName: "Claude",
      bundleId: "com.anthropic.claudefordesktop",
      windowTitles: ["Claude"],
    },
    {
      pid: 302,
      appName: "Ghostty",
      bundleId: "com.mitchellh.ghostty",
      windowTitles: ["✳ Claude Code"],
      childCommands: ["claude"],
    },
  ]);
  assert.equal(resolveTargetForAppQuery(withDesktopClaude, "Claude")?.id, "claude");
  assert.equal(resolveTargetForAppQuery(withDesktopClaude, "Claude Code")?.id, "claude-code");

  // Non-ASCII, punctuation-only, and generic partial queries never match arbitrary running targets.
  assert.equal(resolveTargetForAppQuery(cliOnly, "メモ"), null);
  assert.equal(resolveTargetForAppQuery(cliOnly, "..."), null);
  assert.equal(resolveTargetForAppQuery(cliOnly, "code"), null);
  assert.equal(resolveTargetForAppQuery(cliOnly, "ant"), null);
  assert.equal(resolveTargetForAppQuery(cliOnly, "Ghostty")?.id, "claude-code");
});

test("cliCommandName ignores absolute-path arguments and isTerminalWindow avoids generic multi-word apps", () => {
  assert.equal(cliCommandName("/usr/bin/vim /Users/alice/claude"), null);
  assert.equal(cliCommandName("/usr/bin/tail /var/log/codex"), null);
  assert.equal(cliCommandName("node /Users/alice/app.js /Users/bob/claude"), null);
  assert.equal(cliCommandName("/Users/Jane Doe/.local/bin/claude --model opus"), "claude");

  assert.equal(isTerminalWindow({ appName: "Wave Accounting" }), false);
  assert.equal(isTerminalWindow({ appName: "Hyper Notes" }), false);
  assert.equal(isTerminalWindow({ appName: "Wave", exeName: "Wave.exe" }), true);
  assert.equal(isTerminalWindow({ appName: "Hyper" }), true);

  // Relative-path file arguments to standard Unix tools are never misclassified as AI CLIs.
  assert.equal(cliCommandName("/usr/bin/vim docs/claude.js"), null);
  assert.equal(cliCommandName("/bin/cat ./gemini"), null);
  assert.equal(cliCommandName("/usr/bin/less notes/codex"), null);
  assert.equal(cliCommandName("node /Users/alice/server.js docs/claude.js"), null);
  assert.equal(cliCommandName("node /app/test.js ./codex"), null);

  // Edge non-profile site titles and mid-title browser names never falsely match AI web agents.
  const falseBrowserTargets = matchAgentTargets([
    {
      pid: 901,
      appName: "Microsoft Edge",
      bundleId: "com.microsoft.edgemac",
      windowTitles: ["Claude - Wikipedia - Microsoft Edge", "Gemini - GitHub - Microsoft Edge"],
    },
    {
      pid: 902,
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      windowTitles: ["Claude - Arc - GitHub - Google Chrome"],
    },
  ]);
  assert.equal(falseBrowserTargets.find((t) => t.id === "claude")?.running, false);
  assert.equal(falseBrowserTargets.find((t) => t.id === "gemini")?.running, false);

  // Genuine Edge profile titles still match.
  const validEdgeTargets = matchAgentTargets([
    {
      pid: 903,
      appName: "Microsoft Edge",
      bundleId: "com.microsoft.edgemac",
      windowTitles: ["Claude - Work - Microsoft Edge"],
    },
  ]);
  assert.equal(validEdgeTargets.find((t) => t.id === "claude")?.running, true);

  // Duplicate terminal processes sharing a bundleId receive distinct target IDs.
  const dupTerms = matchAgentTargets([
    { pid: 1001, appName: "Ghostty", bundleId: "com.mitchellh.ghostty", windowTitles: ["zsh"] },
    { pid: 1002, appName: "Ghostty", bundleId: "com.mitchellh.ghostty", windowTitles: ["zsh"] },
  ]);
  const termIds = dupTerms.filter((t) => t.id.startsWith("terminal:")).map((t) => t.id);
  assert.equal(new Set(termIds).size, 2);
});

test("terminal autoSubmitSafe fails closed on empty titles or unconfirmed CLIs, and Linux WM_CLASS tokens match desktop IDEs", () => {
  // Missing window titles (e.g. text-only handoff without Screen Recording permission) fail closed.
  const noTitles = matchAgentTargets([
    {
      pid: 401,
      appName: "Ghostty",
      bundleId: "com.mitchellh.ghostty",
      windowTitles: [],
      childCommands: ["claude"],
    },
  ]);
  assert.equal(noTitles.find((t) => t.id === "claude-code")?.autoSubmitSafe, false);

  // Tabbed terminal running Codex without title confirmation fails closed.
  const codexTabbed = matchAgentTargets([
    {
      pid: 402,
      appName: "Ghostty",
      bundleId: "com.mitchellh.ghostty",
      windowTitles: ["ssh prod-server"],
      childCommands: ["codex"],
    },
  ]);
  assert.equal(codexTabbed.find((t) => t.id === "chatgpt")?.autoSubmitSafe, false);

  // Linux X11 desktop IDE where /proc/<pid>/comm is "electron" but WM_CLASS is "cursor.Cursor".
  const linuxIde = matchAgentTargets([
    {
      pid: 403,
      appName: "electron",
      windowClass: "cursor.Cursor",
      windowTitles: ["index.ts — Cursor"],
    },
  ]);
  assert.equal(linuxIde.find((t) => t.id === "cursor")?.running, true);
});
