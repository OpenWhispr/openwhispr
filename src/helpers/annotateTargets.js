const fs = require("fs");
const { execFile } = require("child_process");
const debugLogger = require("./debugLogger");

// Terminal emulators where coding CLIs (Claude Code, Codex, Gemini CLI) run.
// Matched as whole tokens (not arbitrary substrings) so "rio" never matches
// "Orion" and "foot" never matches "footer.tsx".
const TERMINAL_APP_TOKENS = new Set([
  "terminal",
  "iterm",
  "iterm2",
  "ghostty",
  "warp",
  "kitty",
  "wezterm",
  "wezterm-gui",
  "alacritty",
  "hyper",
  "tabby",
  "waveterm",
  "termius",
  "konsole",
  "gnome-terminal",
  "gnome-terminal-server",
  "org.gnome.console",
  "kgx",
  "ptyxis",
  "foot",
  "xterm",
  "urxvt",
  "rxvt",
  "tilix",
  "windowsterminal",
  "wt",
  "powershell",
  "pwsh",
  "cmd",
  "mintty",
  "rio",
  "consolewindowclass",
  "cascadia_hosting_window_class",
]);

const BROWSER_APP_TOKENS = new Set([
  "chrome",
  "google chrome",
  "chromium",
  "brave",
  "brave browser",
  "msedge",
  "microsoft edge",
  "safari",
  "arc",
  "dia",
  "firefox",
  "vivaldi",
  "opera",
  "zen",
  "zen browser",
  "comet",
  "orion",
]);

const BROWSER_BUNDLE_PREFIXES = [
  "com.google.chrome",
  "org.chromium.chromium",
  "com.brave.browser",
  "com.microsoft.edgemac",
  "com.apple.safari",
  "company.thebrowser.browser",
  "company.thebrowser.dia",
  "org.mozilla.firefox",
  "com.vivaldi.vivaldi",
  "com.operasoftware.opera",
  "ai.perplexity.comet",
  "com.kagi.kagimacos",
];

// Supported coding agents & AI surfaces, ordered for the overlay target picker.
const AGENT_DEFINITIONS = [
  {
    id: "claude-code",
    label: "Claude Code",
    shortLabel: "Claude Code",
    category: "cli",
    cliPatterns: [/(?:^|[\s/\\])claude(?:-[\w.]+)?(?=$|\s)/i],
    titlePatterns: [/\bclaude\s*code\b/i, /(?:^|[\s—–|-])claude(?:$|[\s—–|-])/i],
    deliveryMode: "path-and-text",
    onlyWhenRunning: true,
  },
  {
    id: "claude",
    label: "Claude",
    shortLabel: "Claude",
    category: "agent",
    bundleIds: ["com.anthropic.claudefordesktop"],
    appNames: ["claude"],
    webTitlePatterns: [/(?:^|[\s—–|-])claude(?:$|[\s—–|-])/i],
    webHosts: ["claude.ai"],
    cliPatterns: [/(?:^|[\s/\\])claude(?:-[\w.]+)?(?=$|\s)/i],
    launchUrl: "https://claude.ai",
  },
  {
    id: "chatgpt",
    label: "ChatGPT",
    shortLabel: "ChatGPT",
    category: "agent",
    bundleIds: ["com.openai.chat", "com.openai.codex"],
    appNames: ["chatgpt", "codex"],
    webTitlePatterns: [
      /(?:^|[\s—–|-])chatgpt(?:$|[\s—–|-])/i,
      /(?:^|[\s—–|-])codex(?:$|[\s—–|-])/i,
    ],
    webHosts: ["chatgpt.com", "chat.openai.com"],
    cliPatterns: [/(?:^|[\s/\\])codex(?=$|\s)/i],
    launchUrl: "https://chatgpt.com",
  },
  {
    id: "gemini",
    label: "Gemini",
    shortLabel: "Gemini",
    category: "agent",
    bundleIds: ["com.google.gemini"],
    appNames: ["gemini", "google gemini"],
    excludeBundlePrefixes: ["com.macpaw."],
    webTitlePatterns: [
      /(?:^|[\s—–|-])(?:google\s+)?gemini(?:$|[\s—–|-])/i,
      /\bgoogle ai studio\b/i,
    ],
    webHosts: ["gemini.google.com", "aistudio.google.com"],
    cliPatterns: [/(?:^|[\s/\\])gemini(?:-[\w.]+)?(?=$|\s)/i],
    launchUrl: "https://gemini.google.com",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "Antigravity",
    category: "ide",
    bundleIds: ["com.google.antigravity", "dev.antigravity"],
    appNames: ["antigravity", "google antigravity"],
    webTitlePatterns: [/(?:^|[\s—–|-])antigravity(?:$|[\s—–|-])/i],
  },
  {
    id: "cursor",
    label: "Cursor",
    shortLabel: "Cursor",
    category: "ide",
    bundleIds: ["com.todesktop.230313mzl4w4u92"],
    appNames: ["cursor"],
  },
  {
    id: "grok",
    label: "Grok",
    shortLabel: "Grok",
    category: "agent",
    bundleIds: ["com.xai.grok", "ai.x.grok"],
    appNames: ["grok"],
    webTitlePatterns: [/(?:^|[\s—–|-])grok(?:$|[\s—–|-])/i],
    webHosts: ["grok.com"],
    launchUrl: "https://grok.com",
  },
];

// Claude Code collapses long single pastes into "[Pasted text #1]" (#3602).
// Above this threshold, paste the image path first so Claude Code attaches
// [Image #1], then paste the transcript separately.
const CLAUDE_CODE_SPLIT_THRESHOLD = 800;

function extractAppTokens(win) {
  const rawFields = [
    win?.appName || "",
    (win?.exeName || "").replace(/\.exe$/i, ""),
    win?.windowClass || "",
  ];
  const tokens = new Set();
  for (const field of rawFields) {
    const trimmed = field.trim().toLowerCase();
    if (!trimmed) continue;
    tokens.add(trimmed);
    for (const part of trimmed.split(/[\s./\\|:]+/)) {
      if (part) tokens.add(part);
    }
  }
  const bundle = (win?.bundleId || "").trim().toLowerCase();
  if (bundle) {
    tokens.add(bundle);
    const lastSeg = bundle.split(".").pop();
    if (lastSeg) tokens.add(lastSeg);
  }
  return tokens;
}

function isTerminalWindow(win) {
  if (!win) return false;
  if (win.isTerminal === true) return true;
  const tokens = extractAppTokens(win);
  for (const token of tokens) {
    if (TERMINAL_APP_TOKENS.has(token)) return true;
  }
  return false;
}

function isBrowserWindow(win) {
  if (!win) return false;
  const bundle = (win.bundleId || "").trim().toLowerCase();
  if (
    bundle &&
    BROWSER_BUNDLE_PREFIXES.some((prefix) => bundle === prefix || bundle.startsWith(prefix + "."))
  ) {
    return true;
  }
  const appName = (win.appName || "").trim().toLowerCase();
  const exeName = (win.exeName || "")
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, "");
  const winClass = (win.windowClass || "").trim().toLowerCase();
  return (
    BROWSER_APP_TOKENS.has(appName) ||
    BROWSER_APP_TOKENS.has(exeName) ||
    BROWSER_APP_TOKENS.has(winClass)
  );
}

function hostMatches(urlHost, allowedHosts) {
  if (!urlHost || !Array.isArray(allowedHosts) || allowedHosts.length === 0) return false;
  const normalized = urlHost.trim().toLowerCase();
  return allowedHosts.some((h) => normalized === h || normalized.endsWith("." + h));
}

function matchesAnyPattern(values, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  return values.some((value) => typeof value === "string" && patterns.some((re) => re.test(value)));
}

function findDesktopAppMatch(windows, def) {
  const bundleSet = new Set((def.bundleIds || []).map((id) => id.toLowerCase()));
  const nameSet = new Set((def.appNames || []).map((name) => name.toLowerCase()));
  const excludes = (def.excludeBundlePrefixes || []).map((p) => p.toLowerCase());

  return windows.find((win) => {
    if (isBrowserWindow(win) || isTerminalWindow(win)) return false;
    const bundle = (win.bundleId || "").trim().toLowerCase();
    if (bundle && excludes.some((prefix) => bundle.startsWith(prefix))) return false;
    const appName = (win.appName || "").trim().toLowerCase();
    const exeName = (win.exeName || "")
      .trim()
      .toLowerCase()
      .replace(/\.exe$/, "");
    const winClass = (win.windowClass || "").trim().toLowerCase();
    if (
      bundle &&
      (bundleSet.has(bundle) || [...bundleSet].some((b) => bundle.startsWith(b + ".")))
    ) {
      return true;
    }
    if (appName && nameSet.has(appName)) return true;
    if (exeName && nameSet.has(exeName)) return true;
    if (winClass && nameSet.has(winClass)) return true;
    // Allow title-based fallback ONLY when appName/exeName/bundleId are absent
    // (e.g. Linux X11 xdotool fallback without /proc access).
    if (!bundle && !exeName && !winClass && win.titleOnly) {
      const titles = Array.isArray(win.windowTitles) ? win.windowTitles : [];
      return titles.some((title) =>
        [...nameSet].some((name) =>
          new RegExp(`(?:^|[\\s—–|-])${name}(?:$|[\\s—–|-])`, "i").test(title)
        )
      );
    }
    return false;
  });
}

function resolveMatchingWindowEntry(win, patterns) {
  if (Array.isArray(win.windowEntries) && win.windowEntries.length > 0) {
    const matched = win.windowEntries.find(
      (entry) => typeof entry.title === "string" && patterns.some((re) => re.test(entry.title))
    );
    if (matched) return { ...win, windowId: matched.windowId || win.windowId };
  }
  return win;
}

function findTerminalCliMatch(windows, def) {
  const cliPatterns = def.cliPatterns || [];
  const titlePatterns = def.titlePatterns || cliPatterns;
  if (cliPatterns.length === 0) return null;

  for (const win of windows) {
    if (!isTerminalWindow(win)) continue;
    const titles = Array.isArray(win.windowTitles) ? win.windowTitles : [];
    const childCommands = Array.isArray(win.childCommands) ? win.childCommands : [];
    if (matchesAnyPattern(titles, titlePatterns)) {
      return resolveMatchingWindowEntry(win, titlePatterns);
    }
    if (matchesAnyPattern(childCommands, cliPatterns)) {
      return win;
    }
  }
  return null;
}

function findBrowserTabMatch(windows, def) {
  const titlePatterns = def.webTitlePatterns || [];
  const hosts = def.webHosts || [];
  if (titlePatterns.length === 0 && hosts.length === 0) return null;

  for (const win of windows) {
    // Allow title-only Linux xdotool fallback windows that look like browser tabs.
    const looksLikeBrowser =
      isBrowserWindow(win) ||
      (win.titleOnly &&
        Array.isArray(win.windowTitles) &&
        win.windowTitles.some((t) =>
          /\b(chrome|chromium|firefox|brave|edge|arc|safari|vivaldi)\b/i.test(t)
        ));
    if (!looksLikeBrowser) continue;
    const titles = Array.isArray(win.windowTitles) ? win.windowTitles : [];
    if (hostMatches(win.urlHost, hosts)) return win;
    if (matchesAnyPattern(titles, titlePatterns)) {
      return resolveMatchingWindowEntry(win, titlePatterns);
    }
  }
  return null;
}

function detectCliAgentId(win) {
  if (!isTerminalWindow(win)) return null;
  for (const id of ["claude-code", "gemini", "chatgpt"]) {
    const def = AGENT_DEFINITIONS.find((d) => d.id === id);
    if (!def) continue;
    const titles = Array.isArray(win.windowTitles) ? win.windowTitles : [];
    const childCommands = Array.isArray(win.childCommands) ? win.childCommands : [];
    if (
      matchesAnyPattern(childCommands, def.cliPatterns) ||
      matchesAnyPattern(titles, def.titlePatterns || def.cliPatterns)
    ) {
      return id;
    }
  }
  return null;
}

function isOpenWhisprWindow(win) {
  const tokens = extractAppTokens(win);
  return tokens.has("openwhispr") || tokens.has("com.gizmolabs.openwhispr");
}

/**
 * Resolve the list of selectable targets for the Annotate overlay from the
 * currently running windows and the previously focused app.
 */
function matchAgentTargets(runningWindows = [], { previousTarget = null } = {}) {
  const windows = (Array.isArray(runningWindows) ? runningWindows : []).filter(
    (win) => win && !isOpenWhisprWindow(win)
  );
  const targets = [];

  if (previousTarget && (previousTarget.pid || previousTarget.windowId || previousTarget.appName)) {
    const prevIsTerminal = isTerminalWindow(previousTarget);
    const cliAgentId = prevIsTerminal ? detectCliAgentId(previousTarget) : null;
    targets.push({
      id: "previous",
      label: previousTarget.appName || "Previous App",
      shortLabel: previousTarget.appName || "Previous",
      sublabel: previousTarget.urlHost
        ? `Previous · ${previousTarget.urlHost}`
        : prevIsTerminal
          ? "Previous · Terminal"
          : "Previous app",
      running: true,
      variant: prevIsTerminal ? "cli" : "app",
      deliveryMode: prevIsTerminal ? "path-and-text" : "image-then-text",
      cliAgentId,
      pid: previousTarget.pid || null,
      windowId: previousTarget.windowId || null,
      bundleId: previousTarget.bundleId || null,
      appName: previousTarget.appName || null,
      isTerminal: prevIsTerminal,
    });
  }

  let claudeCodeMatched = false;

  for (const def of AGENT_DEFINITIONS) {
    if (def.id === "claude-code") {
      const cliWin = findTerminalCliMatch(windows, def);
      if (cliWin) {
        claudeCodeMatched = true;
        targets.push({
          id: "claude-code",
          label: "Claude Code",
          shortLabel: "Claude Code",
          sublabel: `Terminal · ${cliWin.appName || "CLI"}`,
          running: true,
          variant: "cli",
          deliveryMode: "path-and-text",
          pid: cliWin.pid || null,
          windowId: cliWin.windowId || null,
          bundleId: cliWin.bundleId || null,
          appName: cliWin.appName || null,
          isTerminal: true,
        });
      }
      continue;
    }

    const desktopMatch = findDesktopAppMatch(windows, def);
    const cliMatch =
      def.id === "claude" && claudeCodeMatched ? null : findTerminalCliMatch(windows, def);
    const webMatch = findBrowserTabMatch(windows, def);

    if (desktopMatch) {
      targets.push({
        id: def.id,
        label: def.label,
        shortLabel: def.shortLabel,
        sublabel: def.category === "ide" ? "Desktop IDE" : "Desktop app",
        running: true,
        variant: def.category === "ide" ? "ide" : "desktop",
        deliveryMode: "image-then-text",
        pid: desktopMatch.pid || null,
        windowId: desktopMatch.windowId || null,
        bundleId: desktopMatch.bundleId || null,
        appName: desktopMatch.appName || def.label,
        isTerminal: false,
      });
    } else if (cliMatch) {
      targets.push({
        id: def.id,
        label: def.label,
        shortLabel: def.shortLabel,
        sublabel: `CLI · ${cliMatch.appName || "Terminal"}`,
        running: true,
        variant: "cli",
        deliveryMode: "path-and-text",
        pid: cliMatch.pid || null,
        windowId: cliMatch.windowId || null,
        bundleId: cliMatch.bundleId || null,
        appName: cliMatch.appName || null,
        isTerminal: true,
      });
    } else if (webMatch) {
      targets.push({
        id: def.id,
        label: def.label,
        shortLabel: def.shortLabel,
        sublabel: `Web · ${webMatch.appName || "Browser"}`,
        running: true,
        variant: "web",
        deliveryMode: "image-then-text",
        pid: webMatch.pid || null,
        windowId: webMatch.windowId || null,
        bundleId: webMatch.bundleId || null,
        appName: webMatch.appName || null,
        isTerminal: false,
      });
    } else if (def.launchUrl) {
      targets.push({
        id: def.id,
        label: def.label,
        shortLabel: def.shortLabel,
        sublabel: `Open ${def.launchUrl.replace(/^https?:\/\//, "")}`,
        running: false,
        variant: "web",
        deliveryMode: "open-url-clipboard",
        launchUrl: def.launchUrl,
        pid: null,
        windowId: null,
        bundleId: null,
        appName: null,
        isTerminal: false,
      });
    } else {
      targets.push({
        id: def.id,
        label: def.label,
        shortLabel: def.shortLabel,
        sublabel: "Not running · Copy bundle",
        running: false,
        variant: def.category === "ide" ? "ide" : "desktop",
        deliveryMode: "clipboard-only",
        pid: null,
        windowId: null,
        bundleId: null,
        appName: null,
        isTerminal: false,
      });
    }
  }

  targets.push({
    id: "clipboard",
    label: "Copy Only",
    shortLabel: "Copy",
    sublabel: "Save PNG & copy to clipboard",
    running: true,
    variant: "clipboard",
    deliveryMode: "clipboard-only",
    pid: null,
    windowId: null,
    bundleId: null,
    appName: null,
    isTerminal: false,
  });

  return targets;
}

/**
 * Format a saved image path + spoken transcript for terminal coding agents.
 * Returns { primaryText, followUpText } where followUpText is non-null when
 * splitting avoids Claude Code's long-paste collapse (#3602).
 */
function formatTerminalPrompt(filePath, transcript, targetId) {
  const cleanTranscript = typeof transcript === "string" ? transcript.trim() : "";
  if (!cleanTranscript) {
    return {
      primaryText: targetId === "gemini" ? `@${filePath}` : filePath,
      followUpText: null,
    };
  }

  if (targetId === "gemini") {
    return {
      primaryText: `@${filePath} ${cleanTranscript}`,
      followUpText: null,
    };
  }

  if (
    (targetId === "claude-code" || targetId === "claude") &&
    cleanTranscript.length > CLAUDE_CODE_SPLIT_THRESHOLD
  ) {
    return {
      primaryText: `${filePath} `,
      followUpText: cleanTranscript,
    };
  }

  return {
    primaryText: `${filePath}\n\n${cleanTranscript}`,
    followUpText: null,
  };
}

function runCommandAsync(command, args, timeoutMs = 1200) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 512 * 1024 }, (error, stdout) => {
      resolve(error ? "" : (stdout || "").toString());
    });
  });
}

function readLinuxProcComm(pid) {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) return "";
  try {
    return fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch {
    return "";
  }
}

// Inspects child process command lines of running terminal apps on macOS/Linux
// so we detect both native binaries and Node-wrapped CLIs (claude, codex, gemini).
async function enrichTerminalCliProcesses(windows) {
  if (process.platform === "win32") return windows;
  const terminalPids = new Set(
    windows.filter((w) => isTerminalWindow(w) && Number.isInteger(w.pid)).map((w) => w.pid)
  );
  if (terminalPids.size === 0) return windows;

  const stdout = await runCommandAsync("ps", ["-eo", "pid=,ppid=,args="], 800);
  if (!stdout) return windows;

  const parentByPid = new Map();
  const argsByPid = new Map();
  for (const line of stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    parentByPid.set(pid, ppid);
    argsByPid.set(pid, match[3].trim());
  }

  const cliTokenRe = /(?:^|[\s/\\])(claude|codex|gemini)(?:-[\w.]+)?(?=$|\s)/i;
  const commandsByTerminalPid = new Map();
  for (const [pid, cmdline] of argsByPid.entries()) {
    const match = cmdline.match(cliTokenRe);
    if (!match) continue;
    const cliName = match[1].toLowerCase();
    let current = parentByPid.get(pid);
    for (let depth = 0; depth < 8 && current && current > 1; depth++) {
      if (terminalPids.has(current)) {
        const list = commandsByTerminalPid.get(current) || [];
        if (!list.includes(cliName)) list.push(cliName);
        commandsByTerminalPid.set(current, list);
        break;
      }
      current = parentByPid.get(current);
    }
  }

  if (commandsByTerminalPid.size === 0) return windows;
  return windows.map((win) =>
    commandsByTerminalPid.has(win.pid)
      ? { ...win, childCommands: commandsByTerminalPid.get(win.pid) }
      : win
  );
}

function mergeWindowsByPid(windows) {
  const byPid = new Map();
  for (const win of windows) {
    if (!win) continue;
    const pid = Number(win.pid) || 0;
    const titles = Array.isArray(win.windowTitles) ? win.windowTitles.filter(Boolean) : [];
    const entries = titles.map((title) => ({ windowId: win.windowId || null, title }));
    const key = pid > 0 ? pid : win.windowId || Symbol();
    const existing = byPid.get(key);
    if (existing) {
      for (const entry of entries) {
        if (!existing.windowTitles.includes(entry.title) && existing.windowTitles.length < 12) {
          existing.windowTitles.push(entry.title);
          existing.windowEntries.push(entry);
        }
      }
      if (win.isTerminal) existing.isTerminal = true;
    } else {
      byPid.set(key, {
        ...win,
        windowTitles: [...titles],
        windowEntries: entries,
      });
    }
  }
  return [...byPid.values()];
}

async function discoverLinuxXdotoolWindows(runCommand) {
  const idsRaw = await runCommand("xdotool", ["search", "--onlyvisible", "--name", "."], 1000);
  const windowIds = idsRaw
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .slice(0, 40);
  if (windowIds.length === 0) return [];

  const entries = await Promise.all(
    windowIds.map(async (windowId) => {
      const [pidRaw, titleRaw] = await Promise.all([
        runCommand("xdotool", ["getwindowpid", windowId], 400),
        runCommand("xdotool", ["getwindowname", windowId], 400),
      ]);
      const title = titleRaw.trim();
      const pid = Number(pidRaw.trim());
      if (!title || !Number.isInteger(pid) || pid <= 0) return null;
      const comm = readLinuxProcComm(pid);
      return {
        pid,
        windowId,
        appName: comm || "",
        windowTitles: [title],
        titleOnly: !comm,
      };
    })
  );

  return mergeWindowsByPid(entries.filter(Boolean));
}

async function discoverRunningWindows({
  textEditMonitor,
  clipboardManager,
  platform = process.platform,
  runCommand = runCommandAsync,
} = {}) {
  try {
    if (platform === "darwin") {
      const windows = (await textEditMonitor?.listRunningWindows?.()) || [];
      return await enrichTerminalCliProcesses(windows);
    }

    if (platform === "win32") {
      const nativeBin = clipboardManager?.resolveWindowsAnnotateBinary?.();
      if (nativeBin) {
        const nativeOut = await runCommand(nativeBin, ["--list-windows"], 1200);
        if (nativeOut.trim()) {
          const parsed = JSON.parse(nativeOut);
          if (Array.isArray(parsed)) {
            return mergeWindowsByPid(parsed);
          }
        }
      }

      const script = [
        "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |",
        "Select-Object Id, ProcessName, MainWindowTitle, @{N='Hwnd';E={'0x' + $_.MainWindowHandle.ToInt64().ToString('X')}} |",
        "ConvertTo-Json -Compress",
      ].join(" ");
      const stdout = await runCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        1500
      );
      if (!stdout.trim()) return [];
      const raw = JSON.parse(stdout);
      const list = Array.isArray(raw) ? raw : [raw];
      return mergeWindowsByPid(
        list.map((item) => ({
          pid: Number(item.Id) || null,
          appName: item.ProcessName || "",
          exeName: item.ProcessName ? `${item.ProcessName}.exe` : "",
          windowId: item.Hwnd || null,
          windowTitles: item.MainWindowTitle ? [item.MainWindowTitle] : [],
        }))
      );
    }

    if (platform === "linux") {
      const stdout = await runCommand("wmctrl", ["-lpx"], 1000);
      if (stdout.trim()) {
        const parsed = [];
        for (const line of stdout.split("\n")) {
          // Format: <wid> <desktop> <pid> <wm_class> <host> <title>
          const match = line.match(/^(0x[0-9a-f]+)\s+-?\d+\s+(\d+)\s+(\S+)\s+\S+\s+(.+)$/i);
          if (!match) continue;
          const windowId = match[1];
          const pid = Number(match[2]);
          const wmClass = match[3].split(".")[0] || "";
          const title = match[4].trim();
          const comm = readLinuxProcComm(pid);
          parsed.push({
            pid,
            windowId,
            appName: comm || wmClass,
            windowClass: wmClass,
            windowTitles: [title],
          });
        }
        return await enrichTerminalCliProcesses(mergeWindowsByPid(parsed));
      }

      const xdotoolWindows = await discoverLinuxXdotoolWindows(runCommand);
      return await enrichTerminalCliProcesses(xdotoolWindows);
    }
  } catch (error) {
    debugLogger.warn("Running window discovery failed", { error: error.message }, "annotate");
  }
  return [];
}

module.exports = {
  AGENT_DEFINITIONS,
  CLAUDE_CODE_SPLIT_THRESHOLD,
  isTerminalWindow,
  isBrowserWindow,
  matchAgentTargets,
  formatTerminalPrompt,
  discoverRunningWindows,
};
