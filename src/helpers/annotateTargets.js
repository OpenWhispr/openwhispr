const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const { windowsPowerShellEnv } = require("./windowsPowerShell");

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
  "tabby",
  "waveterm",
  "termius",
  "putty",
  "virtualconsoleclass",
  "tmobaxterm",
  "terminator",
  "terminology",
  "stterm",
  "yakuake",
  "guake",
  "tilda",
  "sakura",
  "cosmicterm",
  "xst",
  "konsole",
  "gnome-terminal",
  "gnome-terminal-server",
  "org.gnome.console",
  "kgx",
  "ptyxis",
  "xterm",
  "urxvt",
  "rxvt",
  "tilix",
  "windowsterminal",
  "powershell",
  "pwsh",
  "mintty",
  "consolewindowclass",
  "cascadia_hosting_window_class",
]);

// Short or generic words that only identify a terminal when they match the
// full app/exe/windowClass/bundle identifier (never a word in "Wave Accounting").
const EXACT_TERMINAL_TOKENS = new Set(["hyper", "wave", "st", "foot", "rio", "wt", "cmd"]);

const BROWSER_APP_TOKENS = new Set([
  "chrome",
  "google chrome",
  "google-chrome",
  "chromium",
  "chromium-browser",
  "chromium-browse",
  "brave",
  "brave browser",
  "brave-browser",
  "msedge",
  "microsoft edge",
  "safari",
  "arc",
  "dia",
  "firefox",
  "mozilla firefox",
  "firefox-bin",
  "firefox-esr",
  "navigator",
  "vivaldi",
  "vivaldi-bin",
  "vivaldi-stable",
  "opera",
  "zen",
  "zen browser",
  "zen-bin",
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

// Supported agents & AI surfaces, ordered for the overlay target picker.
// `cliCommand` is the CLI's process name; `webTitles` are the page titles its site uses.
const AGENT_DEFINITIONS = [
  {
    id: "claude-code",
    label: "Claude Code",
    shortLabel: "Claude Code",
    cliCommand: "claude",
    cliTitlePattern: /\bclaude\s*code\b/i,
  },
  {
    id: "claude",
    label: "Claude",
    shortLabel: "Claude",
    category: "agent",
    bundleIds: ["com.anthropic.claudefordesktop"],
    appNames: ["claude"],
    webTitles: ["claude"],
    launchUrl: "https://claude.ai",
  },
  {
    id: "chatgpt",
    label: "ChatGPT",
    shortLabel: "ChatGPT",
    category: "agent",
    bundleIds: ["com.openai.chat", "com.openai.codex"],
    appNames: ["chatgpt", "codex"],
    webTitles: ["chatgpt", "codex"],
    cliCommand: "codex",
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
    webTitles: ["gemini", "google gemini", "google ai studio"],
    cliCommand: "gemini",
    launchUrl: "https://gemini.google.com",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    shortLabel: "Antigravity",
    category: "ide",
    bundleIds: ["com.google.antigravity", "dev.antigravity"],
    appNames: ["antigravity", "google antigravity"],
    webTitles: ["antigravity"],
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
    webTitles: ["grok"],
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
  const exactIds = [
    (win.appName || "").trim().toLowerCase(),
    (win.exeName || "")
      .replace(/\.exe$/i, "")
      .trim()
      .toLowerCase(),
    (win.windowClass || "").trim().toLowerCase(),
    (win.bundleId || "").trim().toLowerCase().split(".").pop() || "",
  ];
  if (exactIds.some((id) => id && EXACT_TERMINAL_TOKENS.has(id))) return true;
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
  const tokens = extractAppTokens(win);
  for (const token of tokens) {
    if (BROWSER_APP_TOKENS.has(token)) return true;
  }
  return false;
}

const EDGE_PROFILE_SEGMENT_RE = /^(personal|work|profile\s+\d+|guest|inprivate|school)$/i;

// The app or site a window title belongs to is its last part, before the browser's
// own name: "Chat - Claude - Google Chrome" is Claude's, "claude - Google Search" is not.
// Edge inserts a profile segment ("Claude - Work - Microsoft Edge" / "Microsoft Edge and 3 more pages").
function titleOwner(title) {
  const parts = String(title || "")
    .replace(/\u200b/g, "") // Edge writes "Microsoft\u200b Edge"
    .toLowerCase()
    .split(/\s+[-—–|]\s+/)
    .map((part) => part.trim());
  let browserAt = -1;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (BROWSER_APP_TOKENS.has(parts[i]) || parts[i].startsWith("microsoft edge")) {
      browserAt = i;
      break;
    }
  }
  const own = browserAt === -1 ? parts : parts.slice(0, browserAt);
  const isEdge = browserAt !== -1 && parts[browserAt].startsWith("microsoft edge");
  const last = own[own.length - 1] || "";
  const profileFallback =
    isEdge && own.length >= 2 && EDGE_PROFILE_SEGMENT_RE.test(last)
      ? own[own.length - 2] || ""
      : "";
  return { name: last, profileFallback, inBrowser: browserAt !== -1 };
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
      return titles.some((title) => {
        const owner = titleOwner(title);
        return !owner.inBrowser && nameSet.has(owner.name);
      });
    }
    return false;
  });
}

function resolveMatchingWindowEntry(win, titleMatches) {
  const matched = (win.windowEntries || []).find((entry) => titleMatches(entry.title));
  if (matched) {
    return {
      ...win,
      windowId: matched.windowId || win.windowId,
      matchedTitle: matched.title || null,
    };
  }
  const titles = Array.isArray(win.windowTitles) ? win.windowTitles : [];
  const matchedTitle = titles.find((title) => titleMatches(title)) || null;
  return matchedTitle ? { ...win, matchedTitle } : win;
}

// A CLI is known by its process. A terminal title is whatever the shell or a remote
// host wrote there, so only a title the CLI itself sets counts.
function runsCli(win, def) {
  if (!def.cliCommand || !isTerminalWindow(win)) return false;
  const titles = Array.isArray(win.windowTitles) ? win.windowTitles : [];
  const childCommands = Array.isArray(win.childCommands) ? win.childCommands : [];
  return (
    childCommands.includes(def.cliCommand) ||
    titles.some((title) => def.cliTitlePattern?.test(title))
  );
}

// Auto-submit (Enter) in a terminal is only safe when the focused/matched
// window title itself confirms an agent CLI, or when a single-window terminal
// has no conflicting non-CLI title (never when a background tab owns the CLI
// while another window/tab is a plain shell).
function isTerminalAutoSubmitSafe(win, def) {
  if (!def) return false;
  const titles = Array.isArray(win?.windowTitles) ? win.windowTitles.filter(Boolean) : [];
  const primaryTitle = win?.matchedTitle || win?.activeWindowTitle || titles[0] || "";
  if (def.cliTitlePattern) {
    if (primaryTitle && def.cliTitlePattern.test(primaryTitle)) return true;
    // If another window has a title, or the active title doesn't match the CLI
    // pattern while a title IS present, don't risk pressing Enter in a plain shell.
    if (titles.length > 0) return false;
    return true;
  }
  // CLIs without a distinct title pattern (codex/gemini): only auto-submit if
  // the terminal has at most one window so we can't hit Enter in a sibling window.
  return titles.length <= 1;
}

function findTerminalCliMatch(windows, def) {
  const win = windows.find((candidate) => runsCli(candidate, def));
  if (!win) return null;
  const resolved = resolveMatchingWindowEntry(
    win,
    (title) => def.cliTitlePattern?.test(title) === true
  );
  return {
    ...resolved,
    autoSubmitSafe: isTerminalAutoSubmitSafe(resolved, def),
  };
}

function findBrowserTabMatch(windows, def) {
  const webTitles = def.webTitles || [];
  if (webTitles.length === 0) return null;

  for (const win of windows) {
    const titles = Array.isArray(win.windowTitles) ? win.windowTitles : [];
    const isBrowser = isBrowserWindow(win);
    // A Linux xdotool fallback window has only its title to say it is a browser.
    if (!isBrowser && !win.titleOnly) continue;
    const titleMatches = (title) => {
      const owner = titleOwner(title);
      return (
        (isBrowser || owner.inBrowser) &&
        (webTitles.includes(owner.name) ||
          (Boolean(owner.profileFallback) && webTitles.includes(owner.profileFallback)))
      );
    };
    if (titles.some(titleMatches)) return resolveMatchingWindowEntry(win, titleMatches);
  }
  return null;
}

function detectCliAgent(win) {
  return AGENT_DEFINITIONS.find((def) => runsCli(win, def)) ?? null;
}

function detectCliAgentId(win) {
  return detectCliAgent(win)?.id ?? null;
}

function isOpenWhisprWindow(win) {
  const tokens = extractAppTokens(win);
  return tokens.has("openwhispr") || tokens.has("com.gizmolabs.openwhispr");
}

/**
 * Resolve the list of selectable targets for the Annotate overlay from the
 * currently running windows and the previously focused app.
 */
function matchAgentTargets(
  runningWindows = [],
  { previousTarget = null, includeAssistant = false } = {}
) {
  const windows = (Array.isArray(runningWindows) ? runningWindows : []).filter(
    (win) => win && !isOpenWhisprWindow(win)
  );
  const targets = [];
  const t = (key, params) => i18nMain.t(key, params);

  if (
    previousTarget &&
    !isOpenWhisprWindow(previousTarget) &&
    (previousTarget.pid || previousTarget.windowId || previousTarget.appName)
  ) {
    const prevIsTerminal = isTerminalWindow(previousTarget);
    const cliDef = prevIsTerminal ? detectCliAgent(previousTarget) : null;
    const cliAgentId = cliDef?.id ?? null;
    targets.push({
      id: "previous",
      label: previousTarget.appName || t("annotate.targets.previousApp"),
      shortLabel: previousTarget.appName || t("annotate.targets.previousShort"),
      sublabel: t(
        prevIsTerminal
          ? "annotate.targets.previousTerminalSublabel"
          : "annotate.targets.previousSublabel"
      ),
      running: true,
      variant: prevIsTerminal ? "cli" : "app",
      deliveryMode: prevIsTerminal ? "path-and-text" : "image-then-text",
      cliAgentId,
      autoSubmitSafe: prevIsTerminal ? isTerminalAutoSubmitSafe(previousTarget, cliDef) : true,
      matchedTitle: previousTarget.activeWindowTitle || null,
      windowCount: Array.isArray(previousTarget.windowTitles)
        ? previousTarget.windowTitles.length
        : 0,
      pid: previousTarget.pid || null,
      windowId: previousTarget.windowId || null,
      bundleId: previousTarget.bundleId || null,
      appName: previousTarget.appName || null,
      isTerminal: prevIsTerminal,
    });
  }

  for (const def of AGENT_DEFINITIONS) {
    if (def.id === "claude-code") {
      const cliWin = findTerminalCliMatch(windows, def);
      if (cliWin) {
        targets.push({
          id: def.id,
          label: def.label,
          shortLabel: def.shortLabel,
          sublabel: t("annotate.targets.terminalSublabel", {
            app: cliWin.appName || t("annotate.targets.fallbackCli"),
          }),
          running: true,
          variant: "cli",
          deliveryMode: "path-and-text",
          cliAgentId: def.id,
          autoSubmitSafe: cliWin.autoSubmitSafe,
          matchedTitle: cliWin.matchedTitle || null,
          windowCount: Array.isArray(cliWin.windowTitles) ? cliWin.windowTitles.length : 0,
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
    const cliMatch = findTerminalCliMatch(windows, def);
    const webMatch = findBrowserTabMatch(windows, def);

    if (desktopMatch) {
      targets.push({
        id: def.id,
        label: def.label,
        shortLabel: def.shortLabel,
        sublabel: t(
          def.category === "ide" ? "annotate.targets.desktopIde" : "annotate.targets.desktopApp"
        ),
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
        sublabel: t("annotate.targets.cliSublabel", {
          app: cliMatch.appName || t("annotate.targets.fallbackTerminal"),
        }),
        running: true,
        variant: "cli",
        deliveryMode: "path-and-text",
        cliAgentId: def.id,
        autoSubmitSafe: cliMatch.autoSubmitSafe,
        matchedTitle: cliMatch.matchedTitle || null,
        windowCount: Array.isArray(cliMatch.windowTitles) ? cliMatch.windowTitles.length : 0,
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
        sublabel: t("annotate.targets.webSublabel", {
          app: webMatch.appName || t("annotate.targets.fallbackBrowser"),
        }),
        running: true,
        variant: "web",
        deliveryMode: "image-then-text",
        matchedTitle: webMatch.matchedTitle || null,
        windowCount: Array.isArray(webMatch.windowTitles) ? webMatch.windowTitles.length : 0,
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
        sublabel: t("annotate.targets.openUrl", {
          url: def.launchUrl.replace(/^https?:\/\//, ""),
        }),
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
        sublabel: t("annotate.targets.notRunning"),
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

  if (includeAssistant) {
    targets.push({
      id: "assistant",
      label: t("annotate.targets.assistant"),
      shortLabel: t("annotate.targets.assistantShort"),
      sublabel: t("annotate.targets.assistantSublabel"),
      running: true,
      variant: "assistant",
      deliveryMode: "assistant-direct",
      pid: null,
      windowId: null,
      bundleId: null,
      appName: "OpenWhispr",
      isTerminal: false,
    });
  }

  // Any other open terminal: one target per app, since its windows share a process.
  const offeredPids = new Set(targets.map((target) => target.pid).filter(Boolean));
  const usedIds = new Set(targets.map((target) => target.id));
  for (const win of windows) {
    if (!isTerminalWindow(win) || !win.pid || offeredPids.has(win.pid)) continue;
    offeredPids.add(win.pid);
    const name = win.appName || t("annotate.targets.fallbackTerminal");
    const cliDef = detectCliAgent(win);
    const baseId = `terminal:${win.bundleId || win.pid}`;
    const id = usedIds.has(baseId) ? `${baseId}:${win.pid}` : baseId;
    usedIds.add(id);
    targets.push({
      id,
      label: name,
      shortLabel: name,
      sublabel: t("annotate.targets.fallbackTerminal"),
      running: true,
      variant: "cli",
      deliveryMode: "path-and-text",
      cliAgentId: cliDef?.id ?? null,
      autoSubmitSafe: isTerminalAutoSubmitSafe(win, cliDef),
      windowCount: Array.isArray(win.windowTitles) ? win.windowTitles.length : 0,
      pid: win.pid,
      windowId: win.windowId || null,
      bundleId: win.bundleId || null,
      appName: win.appName || null,
      isTerminal: true,
    });
  }

  targets.push({
    id: "clipboard",
    label: t("annotate.targets.copyOnly"),
    shortLabel: t("annotate.targets.copyShort"),
    sublabel: t("annotate.targets.copySublabel"),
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
 * Resolve a natural-language app/agent name (e.g. "Claude", "Claude Code",
 * "Cursor", "Ghostty", "ChatGPT") against the discovered Annotate targets.
 */
function resolveTargetForAppQuery(targets = [], query = "") {
  const list = Array.isArray(targets) ? targets : [];
  const raw = String(query || "")
    .trim()
    .toLowerCase();
  if (!raw || list.length === 0) return null;

  const byId = (id) => list.find((item) => item.id === id) || null;
  const compact = raw.replace(/[^\p{L}\p{N}]+/gu, " ").trim();

  if (
    compact === "claude code" ||
    compact === "claudecode" ||
    compact === "claude cli" ||
    raw === "claude-code"
  ) {
    const cli = byId("claude-code");
    if (cli?.running) return cli;
    return byId("claude");
  }
  if (compact === "claude" || compact === "claude desktop" || compact === "claude ai") {
    const desktopOrWeb = byId("claude");
    if (desktopOrWeb?.running) return desktopOrWeb;
    const cli = byId("claude-code");
    if (cli?.running) return cli;
    return desktopOrWeb;
  }
  if (
    compact === "chatgpt" ||
    compact === "chat gpt" ||
    compact === "codex" ||
    compact === "openai"
  ) {
    return byId("chatgpt");
  }
  if (
    compact === "gemini" ||
    compact === "google gemini" ||
    compact === "gemini cli" ||
    compact === "google ai studio" ||
    compact === "ai studio"
  ) {
    return byId("gemini");
  }
  if (compact === "cursor") return byId("cursor");
  if (compact === "antigravity" || compact === "google antigravity") return byId("antigravity");
  if (compact === "grok") return byId("grok");
  if (compact === "clipboard" || compact === "copy" || compact === "copy only") {
    return byId("clipboard");
  }
  if (compact === "previous" || compact === "previous app" || compact === "last app") {
    return byId("previous");
  }

  // Exact match on id, label, shortLabel, or appName (preferring running targets).
  const ordered = [...list.filter((item) => item.running), ...list.filter((item) => !item.running)];
  const exact = ordered.find((item) => {
    const fields = [item.id, item.label, item.shortLabel, item.appName]
      .filter(Boolean)
      .map((value) => String(value).trim().toLowerCase());
    return fields.includes(raw) || fields.includes(compact);
  });
  if (exact) return exact;

  // Token / prefix match for terminals & apps (e.g. "Ghostty", "iTerm", "Warp").
  if (compact.length < 2) return null;
  const isMultiWord = compact.includes(" ");
  return (
    ordered.find((item) => {
      if (item.id === "assistant" || item.id === "clipboard") return false;
      // Generic single-word "code" should not hijack "Claude Code" (use "claude code" alias).
      if (compact === "code" && item.id === "claude-code") return false;
      const haystack = [item.label, item.shortLabel, item.appName]
        .filter(Boolean)
        .join(" ")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
      if (!haystack) return false;
      if (isMultiWord) return haystack.includes(compact);
      const words = haystack.split(/\s+/);
      return words.some(
        (word) => word === compact || (compact.length >= 4 && word.startsWith(compact))
      );
    }) || null
  );
}

/**
 * Collapse line breaks and strip control characters so text pasted into a
 * terminal can never execute lines as shell commands.
 */
function sanitizeTerminalText(text) {
  return typeof text === "string"
    ? text
        .replace(/\s*[\r\n\u2028\u2029\u0085]+\s*/g, " ")
        // eslint-disable-next-line no-control-regex
        .replace(/[\x00-\x1f\x7f]/g, "")
        .trim()
    : "";
}

/**
 * Format a saved image path + spoken transcript for a terminal. Always one line:
 * the terminal may be a plain shell, where each pasted line would run as a command.
 * Returns { primaryText, followUpText } where followUpText is non-null when
 * splitting avoids Claude Code's long-paste collapse (#3602).
 */
function formatTerminalPrompt(filePath, transcript, cliAgentId) {
  const cleanTranscript = sanitizeTerminalText(transcript);
  const imageRef = cliAgentId === "gemini" ? `@${filePath}` : filePath;
  if (!cleanTranscript) return { primaryText: imageRef, followUpText: null };

  if (cliAgentId === "claude-code" && cleanTranscript.length > CLAUDE_CODE_SPLIT_THRESHOLD) {
    return { primaryText: `${filePath} `, followUpText: cleanTranscript };
  }

  return { primaryText: `${imageRef} ${cleanTranscript}`, followUpText: null };
}

function runCommandAsync(command, args, timeoutMs = 1200, options = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, windowsHide: true, ...options },
      (error, stdout) => {
        resolve(error ? "" : (stdout || "").toString());
      }
    );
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

const CLI_COMMAND_RE = /^(claude|codex|gemini)(?:-[\w.]+)?(?:\.[cm]?js)?$/i;
const SCRIPT_RUNTIMES = new Set(["node", "bun", "deno"]);
const RUNTIME_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "-C",
  "--conditions",
  "--env-file",
  "--config",
  "-c",
]);

function matchCliToken(token) {
  const base = path.basename(String(token || "").replace(/^["']|["']$/g, ""));
  return base.match(CLI_COMMAND_RE)?.[1].toLowerCase() ?? null;
}

// The CLI a process is, from the command it runs: its own name, or the script a
// JS runtime was started with. Never a later argument (`tail -f logs/claude`).
function cliCommandName(cmdline) {
  const trimmed = String(cmdline || "").trim();
  if (!trimmed) return null;

  // Handle unquoted paths containing spaces (e.g. "/Users/Jane Doe/.local/bin/claude --flag")
  // by checking the first binary path before any CLI flag or whitespace-delimited arg.
  const argv = trimmed.split(/\s+/);
  let cmdIdx = 0;
  let command = path.basename(argv[0].replace(/^["']|["']$/g, ""));

  if (!SCRIPT_RUNTIMES.has(command)) {
    const direct = matchCliToken(command);
    if (direct) return direct;
    // If argv[0] started an unquoted absolute path with spaces (not already a complete
    // binary path like /usr/bin/vim), scan forward for the path segment end.
    const rawArg0 = argv[0].replace(/^["']|["']$/g, "");
    const looksLikeCompleteBin =
      /^\/(?:usr\/(?:local\/)?)?s?bin\/[^/]+$/.test(rawArg0) ||
      (rawArg0.startsWith("/") && fs.existsSync(rawArg0));
    if (rawArg0.startsWith("/") && !looksLikeCompleteBin) {
      for (let i = 1; i < argv.length; i++) {
        if (
          argv[i].startsWith("-") ||
          argv[i].startsWith("/") ||
          argv[i].startsWith("./") ||
          argv[i].startsWith("../")
        ) {
          break;
        }
        const seg = path.basename(argv[i].replace(/^["']|["']$/g, ""));
        if (SCRIPT_RUNTIMES.has(seg)) {
          command = seg;
          cmdIdx = i;
          break;
        }
        const matched = matchCliToken(seg);
        if (matched && argv[i].includes("/")) return matched;
      }
    }
  }

  if (!SCRIPT_RUNTIMES.has(command)) return null;

  for (let i = cmdIdx + 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg.startsWith("-")) {
      if (RUNTIME_VALUE_FLAGS.has(arg)) i += 1;
      continue;
    }
    const direct = matchCliToken(arg);
    if (direct) return direct;
    // Handle a space-containing script path (e.g. "/Users/Jane Doe/.nvm/.../bin/codex")
    // when arg is not already a complete script path.
    const rawArg = arg.replace(/^["']|["']$/g, "");
    const looksLikeCompleteScript =
      /\.[cm]?[jt]s$/i.test(rawArg) || (rawArg.startsWith("/") && fs.existsSync(rawArg));
    if (rawArg.startsWith("/") && !looksLikeCompleteScript) {
      for (let j = i + 1; j < argv.length; j++) {
        if (
          argv[j].startsWith("-") ||
          argv[j].startsWith("/") ||
          argv[j].startsWith("./") ||
          argv[j].startsWith("../")
        ) {
          break;
        }
        if (argv[j].includes("/")) {
          const matched = matchCliToken(argv[j]);
          if (matched) return matched;
        }
      }
    }
    return null;
  }
  return null;
}

// Inspects child process command lines of running terminal apps on macOS/Linux
// so we detect both native binaries and Node-wrapped CLIs (claude, codex, gemini).
async function enrichTerminalCliProcesses(windows, platform = process.platform) {
  if (platform === "win32") return windows;
  const terminalPids = new Set(
    windows.filter((w) => isTerminalWindow(w) && Number.isInteger(w.pid)).map((w) => w.pid)
  );
  if (terminalPids.size === 0) return windows;

  const stdout = await runCommandAsync("ps", ["-ww", "-eo", "pid=,ppid=,args="], 800);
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

  const commandsByTerminalPid = new Map();
  for (const [pid, cmdline] of argsByPid.entries()) {
    const cliName = cliCommandName(cmdline);
    if (!cliName) continue;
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
      return await enrichTerminalCliProcesses(windows, platform);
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
        "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;",
        "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } |",
        "Select-Object Id, ProcessName, MainWindowTitle, @{N='Hwnd';E={'0x' + $_.MainWindowHandle.ToInt64().ToString('X')}} |",
        "ConvertTo-Json -Compress",
      ].join(" ");
      const stdout = await runCommand(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        1500,
        { env: windowsPowerShellEnv() }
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
          const fullWmClass = match[3] || "";
          const wmClassParts = fullWmClass.split(".").filter(Boolean);
          const resClass = wmClassParts[wmClassParts.length - 1] || wmClassParts[0] || "";
          const title = match[4].trim();
          const comm = readLinuxProcComm(pid);
          parsed.push({
            pid,
            windowId,
            appName: comm || resClass,
            windowClass: fullWmClass,
            windowTitles: [title],
          });
        }
        return await enrichTerminalCliProcesses(mergeWindowsByPid(parsed), platform);
      }

      const xdotoolWindows = await discoverLinuxXdotoolWindows(runCommand);
      return await enrichTerminalCliProcesses(xdotoolWindows, platform);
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
  cliCommandName,
  matchAgentTargets,
  resolveTargetForAppQuery,
  formatTerminalPrompt,
  sanitizeTerminalText,
  discoverRunningWindows,
};
