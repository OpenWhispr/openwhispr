const {
  describeUiElement,
  isActionStep,
  isAnnotationStep,
  resolveStepElement,
} = require("./actionSchema");
const { CANONICAL_MODIFIERS, formatKeyChord, resolveDesktopPlatform } = require("./keys");
const {
  classifyTextRisk,
  evaluateContextualRisk,
  isDialogDismissLabel,
  isSensitiveFieldLabel,
} = require("./riskAnalyzer");
const { inspectTargetUrl } = require("./urlValidator");

const MAX_COMMAND_SCAN_LENGTH = 4096;
const DEFAULT_CONFIRM_THRESHOLD = 0.6;

const UNIX_SHELL_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "python",
  "python2",
  "python3",
  "node",
  "nodejs",
  "deno",
  "bun",
  "perl",
  "ruby",
  "php",
  "osascript",
]);

const UNIX_FETCH_TOOLS = new Set(["curl", "wget", "fetch"]);
const UNIX_COMMAND_WRAPPERS = new Set([
  "command",
  "builtin",
  "exec",
  "eval",
  "nohup",
  "time",
  "timeout",
  "nice",
  "stdbuf",
  "env",
  "xargs",
  "arch",
]);

const UNIX_PRIVILEGE_COMMANDS = new Set(["sudo", "su", "doas", "pkexec"]);

const SAFE_SINGLE_LINE_ROLES = new Set([
  "AXTextField",
  "AXSearchField",
  "TextField",
  "SearchField",
  "Edit",
  "searchbox",
  "textbox",
]);

const MULTILINE_COMPOSER_ROLES = new Set(["AXTextArea", "TextArea", "Document", "RichEdit"]);

const VERIFIED_CODE_EDITOR_BUNDLES = new Set([
  "com.microsoft.VSCode",
  "com.microsoft.VSCodeInsiders",
  "com.todesktop.230313mzl4w4u92",
  "dev.zed.Zed",
  "com.apple.dt.Xcode",
  "com.sublimetext.4",
  "com.jetbrains.intellij",
  "com.jetbrains.pycharm",
  "com.jetbrains.WebStorm",
  "com.apple.TextEdit",
  "com.apple.Notes",
  "com.apple.iWork.Pages",
  "com.microsoft.Word",
  "md.obsidian",
]);

const VERIFIED_CODE_EDITOR_LOWER_IDS = new Set([
  "code.exe",
  "code - insiders.exe",
  "cursor.exe",
  "zed.exe",
  "sublime_text.exe",
  "idea64.exe",
  "pycharm64.exe",
  "webstorm64.exe",
  "devenv.exe",
  "notepad.exe",
  "wordpad.exe",
  "winword.exe",
  "obsidian.exe",
  "code",
  "code-oss",
  "vscodium",
  "cursor",
  "zed",
  "sublime_text",
  "jetbrains-idea",
  "jetbrains-pycharm",
  "jetbrains-webstorm",
  "gedit",
  "org.gnome.texteditor",
  "kate",
  "libreoffice",
  "obsidian",
]);

const HIGH_RISK_OPEN_UTILITIES = new Set([
  "terminal",
  "terminal.app",
  "iterm",
  "iterm2",
  "iterm.app",
  "warp",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "cmd",
  "cmd.exe",
  "command prompt",
  "windows terminal",
  "wt",
  "wt.exe",
  "gnome-terminal",
  "konsole",
  "xfce4-terminal",
  "alacritty",
  "kitty",
  "xterm",
  "bash",
  "zsh",
  "sh",
  "regedit",
  "regedit.exe",
  "registry editor",
  "disk utility",
  "diskpart",
  "diskpart.exe",
]);

function isVerifiedCodeEditorId(activeBundleId) {
  if (typeof activeBundleId !== "string" || !activeBundleId) return false;
  return (
    VERIFIED_CODE_EDITOR_BUNDLES.has(activeBundleId) ||
    VERIFIED_CODE_EDITOR_LOWER_IDS.has(activeBundleId.trim().toLowerCase())
  );
}

const SAFE_NAVIGATION_KEYS = new Set([
  "up",
  "down",
  "left",
  "right",
  "tab",
  "escape",
  "pageup",
  "pagedown",
  "home",
  "end",
]);

function makeVerdict(
  decision,
  reason = "",
  { category = "none", riskScore = 0, fastInputBypass = false, accessibilityOnly = false } = {}
) {
  return {
    decision,
    category,
    reason,
    riskScore,
    fastInputBypass,
    accessibilityOnly,
  };
}

function decodeAnsiCFragment(text, startIdx) {
  // Decodes $'...' starting at startIdx, tracking whether hex/octal escapes spelled letters/digits.
  let idx = startIdx + 2;
  let decoded = "";
  let encodedAlnum = false;

  while (idx < text.length && text[idx] !== "'") {
    if (text[idx] !== "\\") {
      decoded += text[idx];
      idx += 1;
      continue;
    }
    if (idx + 1 >= text.length) break;
    const tag = text[idx + 1];
    let code = null;
    let nextIdx = idx + 2;

    if (tag === "x") {
      const hex = text.slice(idx + 2, idx + 4).match(/^[0-9a-fA-F]{1,2}/);
      if (hex) {
        code = Number.parseInt(hex[0], 16);
        nextIdx = idx + 2 + hex[0].length;
      }
    } else if (tag === "u" || tag === "U") {
      const width = tag === "u" ? 4 : 8;
      const hex = text.slice(idx + 2, idx + 2 + width).match(/^[0-9a-fA-F]+/);
      if (hex) {
        code = Math.min(0x10ffff, Number.parseInt(hex[0], 16));
        nextIdx = idx + 2 + hex[0].length;
      }
    } else if (tag >= "0" && tag <= "7") {
      const oct = text.slice(idx + 1, idx + 4).match(/^[0-7]{1,3}/);
      if (oct) {
        code = Number.parseInt(oct[0], 8) & 0xff;
        nextIdx = idx + 1 + oct[0].length;
      }
    } else {
      const simple = { n: 10, r: 13, t: 9 };
      code = Object.hasOwn(simple, tag) ? simple[tag] : tag.charCodeAt(0);
    }

    if (code !== null && code > 0) {
      const ch = String.fromCodePoint(code);
      if ("xuU01234567".includes(tag) && /^[A-Za-z0-9]$/.test(ch)) {
        encodedAlnum = true;
      }
      decoded += ch;
    }
    idx = nextIdx;
  }

  if (idx < text.length && text[idx] === "'") {
    return { decoded, nextIdx: idx + 1, encodedAlnum };
  }
  return { decoded: text.slice(startIdx), nextIdx: text.length, encodedAlnum: false };
}

function normalizeUnixShellInput(raw) {
  const bounded = raw.slice(0, MAX_COMMAND_SCAN_LENGTH).replace(/\\\r?\n/g, "");
  let out = "";
  let i = 0;
  let inSingle = false;
  let inDouble = false;
  let encodedAlnum = false;

  while (i < bounded.length) {
    if (!inSingle && !inDouble && bounded[i] === "$" && bounded[i + 1] === "'") {
      const res = decodeAnsiCFragment(bounded, i);
      out += res.decoded;
      if (res.encodedAlnum) encodedAlnum = true;
      i = res.nextIdx;
      continue;
    }

    if (!inSingle && bounded.startsWith("${IFS}", i)) {
      out += " ";
      i += 6;
      continue;
    }
    if (!inSingle && bounded.startsWith("$IFS", i) && !/[A-Za-z0-9_]/.test(bounded[i + 4] || "")) {
      out += " ";
      i += 4;
      continue;
    }

    const ch = bounded[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      i += 1;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i += 1;
      continue;
    }
    if (ch === "\\" && !inSingle && i + 1 < bounded.length) {
      const next = bounded[i + 1];
      if (!inDouble || next === '"' || next === "\\" || next === "$" || next === "`") {
        out += next;
        i += 2;
        continue;
      }
    }

    out += ch;
    i += 1;
  }

  return { normalized: out, encodedAlnum };
}

function splitUnixSegments(normalized) {
  const segments = [];
  let current = "";
  let i = 0;

  while (i < normalized.length) {
    const two = normalized.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      segments.push({ text: current.trim(), pipedToNext: false });
      current = "";
      i += 2;
      continue;
    }
    if (two === "$(" || two === "<(") {
      segments.push({ text: current.trim(), pipedToNext: false, opensSubshell: true });
      current = "";
      i += 2;
      continue;
    }
    const ch = normalized[i];
    if (ch === "|") {
      segments.push({ text: current.trim(), pipedToNext: true });
      current = "";
      i += 1;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "\r" || ch === "`" || ch === ")") {
      segments.push({ text: current.trim(), pipedToNext: false });
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  if (current.trim()) {
    segments.push({ text: current.trim(), pipedToNext: false });
  }
  return segments.filter((seg) => seg.text.length > 0);
}

function unwrapUnixTokens(segmentText) {
  const rawTokens = segmentText.split(/\s+/).filter(Boolean);
  let idx = 0;

  while (idx < rawTokens.length) {
    const token = rawTokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      idx += 1;
      continue;
    }
    const base = token.includes("/") ? token.slice(token.lastIndexOf("/") + 1) : token;
    const low = base.toLowerCase();
    if (!UNIX_COMMAND_WRAPPERS.has(low)) {
      return { head: low, args: rawTokens.slice(idx + 1) };
    }
    idx += 1;
    // Skip wrapper options (e.g. env -i, env -u PATH, xargs -0 -I{}, timeout 5, arch -arm64).
    while (
      idx < rawTokens.length &&
      (rawTokens[idx].startsWith("-") ||
        /^[A-Za-z_]\w*=/.test(rawTokens[idx]) ||
        (low === "timeout" && /^\d+[smhd]?$/i.test(rawTokens[idx])))
    ) {
      if (
        (low === "env" && rawTokens[idx] === "-u") ||
        (low === "xargs" && rawTokens[idx] === "-I") ||
        (low === "arch" && rawTokens[idx] === "-arch")
      ) {
        idx += 2;
      } else {
        idx += 1;
      }
    }
  }

  return { head: "", args: [] };
}

function inspectUnixCommandText(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  if (/:\s*\(\s*\)\s*\{/.test(rawText)) {
    return { decision: "deny", reason: "Blocked shell fork-bomb pattern" };
  }

  const { normalized, encodedAlnum } = normalizeUnixShellInput(rawText);
  const segments = splitUnixSegments(normalized);
  const parsedSegments = segments.map((seg) => ({
    ...seg,
    ...unwrapUnixTokens(seg.text),
  }));

  for (let i = 0; i < parsedSegments.length; i += 1) {
    const { head, args, pipedToNext } = parsedSegments[i];
    if (!head) continue;

    if (UNIX_PRIVILEGE_COMMANDS.has(head)) {
      return { decision: "deny", reason: `Privilege escalation command "${head}" is blocked` };
    }

    if (head === "rm") {
      let hasRecursive = false;
      let hasForce = false;
      let targetsCriticalPath = false;
      for (const arg of args) {
        if (arg === "--recursive") hasRecursive = true;
        else if (arg === "--force") hasForce = true;
        else if (/^-[a-zA-Z]+$/.test(arg)) {
          if (/[rR]/.test(arg)) hasRecursive = true;
          if (/f/.test(arg)) hasForce = true;
        } else if (
          arg === "/" ||
          arg === "/*" ||
          arg === "~" ||
          arg.startsWith("~/") ||
          arg.startsWith("$HOME")
        ) {
          targetsCriticalPath = true;
        }
      }
      if (
        (hasRecursive && hasForce) ||
        (hasRecursive && targetsCriticalPath) ||
        targetsCriticalPath
      ) {
        return { decision: "deny", reason: "Blocked destructive rm command" };
      }
    }

    if (
      head === "srm" ||
      head === "shred" ||
      head === "mkfs" ||
      head.startsWith("mkfs.") ||
      head === "wipefs"
    ) {
      return { decision: "deny", reason: `Blocked destructive disk/file command "${head}"` };
    }

    if (head === "dd" && args.some((a) => a.startsWith("if=") || a.startsWith("of=/dev/"))) {
      return { decision: "deny", reason: "Blocked raw block-device dd command" };
    }

    if (head === "diskutil") {
      const sub = (args[0] || "").toLowerCase();
      const sub2 = (args[1] || "").toLowerCase();
      if (
        sub.startsWith("erase") ||
        sub === "partitiondisk" ||
        sub === "secureerase" ||
        (sub === "apfs" && sub2.startsWith("delete"))
      ) {
        return { decision: "deny", reason: "Blocked destructive diskutil volume command" };
      }
    }

    if (head === "csrutil" && (args[0] || "").toLowerCase() === "disable") {
      return { decision: "deny", reason: "Blocked System Integrity Protection modification" };
    }

    if (head === "find") {
      const lowArgs = args.map((a) => a.toLowerCase());
      if (
        lowArgs.includes("-delete") ||
        lowArgs.some(
          (a, idx) =>
            (a === "-exec" || a === "-execdir") &&
            ["rm", "srm", "shred"].includes((lowArgs[idx + 1] || "").split("/").pop())
        )
      ) {
        return { decision: "deny", reason: "Blocked destructive find deletion command" };
      }
    }

    if (UNIX_SHELL_INTERPRETERS.has(head)) {
      const flagIdx = args.findIndex((a) => a === "-c" || a === "-e" || /^-[a-zA-Z]*c$/.test(a));
      if (flagIdx !== -1 && flagIdx + 1 < args.length) {
        const nested = inspectUnixCommandText(args.slice(flagIdx + 1).join(" "));
        if (nested) return nested;
      }
    }

    if (pipedToNext && UNIX_FETCH_TOOLS.has(head) && i + 1 < parsedSegments.length) {
      const nextHead = parsedSegments[i + 1].head;
      if (UNIX_SHELL_INTERPRETERS.has(nextHead)) {
        return {
          decision: "deny",
          reason: `Blocked piping remote output from "${head}" into "${nextHead}"`,
        };
      }
    }

    if (UNIX_SHELL_INTERPRETERS.has(head) && i + 1 < parsedSegments.length) {
      const subHead = parsedSegments[i + 1].head;
      if (UNIX_FETCH_TOOLS.has(subHead)) {
        return {
          decision: "deny",
          reason: `Blocked executing remote content fetched by "${subHead}" in "${head}"`,
        };
      }
    }
  }

  if (encodedAlnum) {
    return {
      decision: "confirm",
      reason: "Command contains hex or octal escaped characters ($'...')",
    };
  }

  return null;
}

function normalizeWindowsShellInput(raw) {
  const bounded = raw
    .slice(0, MAX_COMMAND_SCAN_LENGTH)
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "");

  let out = "";
  let inDouble = false;
  let inSingle = false;

  for (let i = 0; i < bounded.length; i += 1) {
    const ch = bounded[i];
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    // Strip cmd.exe caret escapes and PowerShell backtick escapes when unquoted.
    if (!inDouble && !inSingle && (ch === "^" || ch === "`") && i + 1 < bounded.length) {
      const next = bounded[i + 1];
      if (/[A-Za-z0-9.-]/.test(next)) {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }

  return out;
}

function hasEncodedPowerShellFlag(lowArgs) {
  for (let i = 0; i < lowArgs.length; i += 1) {
    const flag = lowArgs[i].replace(/^[/-]/, "");
    if (
      flag.length >= 1 &&
      "encodedcommand".startsWith(flag) &&
      (flag === "e" || flag.startsWith("ec") || flag.startsWith("en"))
    ) {
      return true;
    }
  }
  return false;
}

function unwrapWindowsTokens(segmentText) {
  const tokens = segmentText.split(/\s+/).filter(Boolean);
  let idx = 0;

  while (idx < tokens.length) {
    let head = tokens[idx];
    const slashIdx = Math.max(head.lastIndexOf("\\"), head.lastIndexOf("/"));
    if (slashIdx !== -1) head = head.slice(slashIdx + 1);
    head = head.toLowerCase().replace(/\.exe$/, "");

    if ((head === "cmd" && /^\/[ck]$/i.test(tokens[idx + 1] || "")) || head === "call") {
      idx += head === "cmd" ? 2 : 1;
      continue;
    }
    if (head === "powershell" || head === "pwsh") {
      const restLow = tokens.slice(idx + 1).map((t) => t.toLowerCase());
      if (hasEncodedPowerShellFlag(restLow)) {
        return { head, args: tokens.slice(idx + 1) };
      }
      idx += 1;
      while (idx < tokens.length && /^[/-]/.test(tokens[idx])) {
        const flag = tokens[idx].toLowerCase().replace(/^[/-]/, "");
        if (flag === "c" || flag === "command") {
          idx += 1;
          break;
        }
        if (flag === "ep" || flag === "executionpolicy" || flag === "w" || flag === "windowstyle") {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      continue;
    }
    return { head, args: tokens.slice(idx + 1) };
  }

  return { head: "", args: [] };
}

function inspectWindowsCommandText(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  const normalized = normalizeWindowsShellInput(rawText);
  const segments = normalized
    .split(/(?:&&|\|\||[&|;\r\n])+/)
    .map((s) => s.trim())
    .filter(Boolean);

  let sawDownloadCall = false;
  let sawInvokeExpression = false;

  for (const seg of segments) {
    const lowSeg = seg.toLowerCase();
    if (
      /\b(?:invoke-webrequest|invoke-restmethod|iwr|irm|downloadstring|net\.webclient|start-bitstransfer)\b/.test(
        lowSeg
      )
    ) {
      sawDownloadCall = true;
    }
    if (/\b(?:invoke-expression|iex)\b/.test(lowSeg)) {
      sawInvokeExpression = true;
    }

    const { head, args } = unwrapWindowsTokens(seg);
    if (!head) continue;
    const lowArgs = args.map((a) => a.toLowerCase());

    if ((head === "powershell" || head === "pwsh") && hasEncodedPowerShellFlag(lowArgs)) {
      return { decision: "deny", reason: "Blocked PowerShell -EncodedCommand execution" };
    }

    if (
      (head === "del" ||
        head === "erase" ||
        head === "remove-item" ||
        head === "ri" ||
        head === "rm") &&
      lowArgs.some(
        (a) => /^\/[sqf]/.test(a) || a === "-recurse" || a === "-r" || a === "-force" || a === "-fo"
      )
    ) {
      return { decision: "deny", reason: "Blocked recursive or forced Windows file deletion" };
    }

    if (
      (head === "rd" || head === "rmdir") &&
      lowArgs.some(
        (a) => a.startsWith("/s") || a === "-recurse" || a === "-r" || a === "-force" || a === "-fo"
      )
    ) {
      return { decision: "deny", reason: "Blocked recursive Windows directory removal" };
    }

    if (
      head === "format" &&
      lowArgs.some((a) => /^[a-z]:$/.test(a) || a.startsWith("/q") || a.startsWith("/fs:"))
    ) {
      return { decision: "deny", reason: "Blocked Windows volume format command" };
    }

    if (head === "diskpart" || head === "bcdedit") {
      return { decision: "deny", reason: `Blocked Windows system utility "${head}"` };
    }

    if (head === "cipher" && lowArgs.some((a) => a.startsWith("/w"))) {
      return { decision: "deny", reason: "Blocked cipher /w disk wipe command" };
    }

    if (
      (head === "vssadmin" || head === "wbadmin" || head === "reg") &&
      lowArgs.includes("delete")
    ) {
      return { decision: "deny", reason: `Blocked destructive "${head} delete" command` };
    }

    if (head === "set-mppreference" || head === "add-mppreference") {
      for (let i = 0; i < lowArgs.length; i += 1) {
        const arg = lowArgs[i];
        if (/^[-–—]exclusion/.test(arg)) {
          return { decision: "deny", reason: "Blocked Windows Defender exclusion tampering" };
        }
        if (/^[-–—]disable/.test(arg)) {
          const inlineVal = arg.includes(":")
            ? arg.slice(arg.indexOf(":") + 1)
            : lowArgs[i + 1] || "";
          const cleanedVal = inlineVal.replace(/^['"]|['"]$/g, "");
          if (cleanedVal !== "$false" && cleanedVal !== "false" && cleanedVal !== "0") {
            return { decision: "deny", reason: "Blocked disabling Windows Defender protection" };
          }
        }
      }
    }

    if (head === "netsh" && lowArgs.includes("advfirewall") && lowArgs.includes("off")) {
      return { decision: "deny", reason: "Blocked disabling Windows Firewall" };
    }

    if (
      head === "sc" &&
      (lowArgs[0] === "stop" || lowArgs[0] === "delete" || lowArgs[0] === "config") &&
      lowArgs.some((a) => a === "windefend" || a === "mpssvc" || a === "wscsvc")
    ) {
      return { decision: "deny", reason: "Blocked modifying Windows security service" };
    }
  }

  if (sawDownloadCall && sawInvokeExpression) {
    return { decision: "deny", reason: "Blocked PowerShell remote download-and-execute cradle" };
  }

  return null;
}

function inspectCommandText(text) {
  const unixVerdict = inspectUnixCommandText(text);
  if (unixVerdict?.decision === "deny") return unixVerdict;
  const winVerdict = inspectWindowsCommandText(text);
  if (winVerdict?.decision === "deny") return winVerdict;
  return unixVerdict || winVerdict || null;
}

/**
 * Rolling accumulator for consecutive `type` actions so dangerous commands split
 * across multiple steps ("rm " + "-rf /") are caught before submission.
 */
class RollingInputBuffer {
  constructor(maxChars = MAX_COMMAND_SCAN_LENGTH) {
    this.maxChars = maxChars;
    this._buffer = "";
  }

  get value() {
    return this._buffer;
  }

  previewAppend(text) {
    if (!text) return this._buffer;
    const next = `${this._buffer}${text}`;
    return next.length > this.maxChars ? next.slice(next.length - this.maxChars) : next;
  }

  append(text) {
    this._buffer = this.previewAppend(text);
    return this._buffer;
  }

  reset() {
    this._buffer = "";
  }
}

function isPlainSingleLineText(text) {
  if (typeof text !== "string" || !text) return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
  }
  return true;
}

function isOtpLikeField(el, textToType = "") {
  const labels = [el?.name, el?.description, el?.placeholder, el?.value].filter(Boolean).join(" ");
  if (
    /\b(?:otp|2fa|mfa|one[-\s]?time|verification\s+code|security\s+code|passcode|pin)\b/i.test(
      labels
    )
  ) {
    return true;
  }
  if (textToType && /^\d{4,8}$/.test(textToType.trim()) && /\bcode\b/i.test(labels)) {
    return true;
  }
  return false;
}

function isEditableFieldRole(role) {
  const normalized = String(role || "");
  if (SAFE_SINGLE_LINE_ROLES.has(normalized) || MULTILINE_COMPOSER_ROLES.has(normalized)) {
    return true;
  }
  return (
    /(?:password|entry|text|edit|search)/i.test(normalized) && !/button|link/i.test(normalized)
  );
}

function isSensitiveUiElement(el, textToType = "") {
  if (!el || typeof el !== "object") return false;
  const role = String(el.role || "");
  if (el.subrole === "AXSecureTextField" || role.toLowerCase().includes("password")) {
    return true;
  }
  const fieldMeta = [el.name, el.description, el.placeholder, el.containerName]
    .filter(Boolean)
    .join(" ");
  return isSensitiveFieldLabel(fieldMeta) || isOtpLikeField(el, textToType);
}

function isEligibleFastSafeField(el, textToType = "") {
  if (!el || typeof el !== "object" || el.enabled === false) return false;
  const role = String(el.role || "");
  if (!SAFE_SINGLE_LINE_ROLES.has(role)) return false;
  if (isSensitiveUiElement(el, textToType)) return false;
  if (el.dialogText && classifyTextRisk(el.dialogText).score >= DEFAULT_CONFIRM_THRESHOLD) {
    return false;
  }
  return true;
}

function isVerifiedSearchField(el) {
  if (!el || typeof el !== "object") return false;
  const role = String(el.role || "");
  const subrole = String(el.subrole || "");
  if (
    subrole === "AXSearchField" ||
    role === "AXSearchField" ||
    role === "SearchField" ||
    role === "searchbox"
  ) {
    return true;
  }
  const meta = [el.name, el.description, el.placeholder, el.containerName]
    .filter(Boolean)
    .join(" ");
  return /\b(?:search|address|url|location|filter|find|jump\s+to)\b/i.test(meta);
}

function composerEnterRequiresConfirmation(el, activeBundleId) {
  if (!el || typeof el !== "object") return false;
  if (isVerifiedCodeEditorId(activeBundleId)) {
    return false;
  }
  if (isVerifiedSearchField(el)) {
    return false;
  }
  const role = String(el.role || "");
  if (MULTILINE_COMPOSER_ROLES.has(role)) {
    return true;
  }
  const meta = [el.name, el.description, el.placeholder, el.containerName]
    .filter(Boolean)
    .join(" ");
  return /\b(?:message|chat|comment|composer|prompt)\b/i.test(meta);
}

class DesktopSafetyGate {
  constructor({
    mode = "assist",
    platform,
    confirmations = true,
    confirmThreshold = DEFAULT_CONFIRM_THRESHOLD,
    riskEvaluator = null,
    evaluatorTimeoutMs = 2500,
    inputBuffer = new RollingInputBuffer(),
    heldModifiers = null,
  } = {}) {
    this.mode = mode;
    this.platform = resolveDesktopPlatform(platform);
    this.confirmations = confirmations !== false;
    this.confirmThreshold = confirmThreshold;
    this.riskEvaluator = riskEvaluator;
    this.evaluatorTimeoutMs = evaluatorTimeoutMs;
    this.inputBuffer = inputBuffer;
    this._heldModifiers = heldModifiers instanceof Set ? heldModifiers : new Set();
  }

  resetState() {
    this.inputBuffer.reset();
    this._heldModifiers.clear();
  }

  _checkKeyChordPolicy(key, modifiersSet) {
    const hasMeta = modifiersSet.has("meta");
    const hasCtrl = modifiersSet.has("ctrl");
    const hasAlt = modifiersSet.has("alt");
    const hasShift = modifiersSet.has("shift");

    // 1. Hard-denied session lock / force-logout / Force Quit shortcuts
    if (this.platform === "macos") {
      if (
        (hasCtrl && hasMeta && key === "q") ||
        (hasMeta && hasShift && key === "q") ||
        (hasMeta && hasAlt && key === "escape")
      ) {
        return makeVerdict(
          "deny",
          `Session/system shortcut ${formatKeyChord(key, [...modifiersSet])} is blocked`,
          {
            category: "system_config",
            riskScore: 1,
          }
        );
      }
    } else if (
      (this.platform === "windows" || this.platform === "linux") &&
      hasMeta &&
      key === "l"
    ) {
      return makeVerdict("deny", "Session lock shortcut meta+l is blocked", {
        category: "system_config",
        riskScore: 1,
      });
    }

    // 2. App-quit / window-close shortcuts ALWAYS require confirmation, even when confirmations=false.
    const isQuitOrClose =
      (this.platform === "macos" && hasMeta && (key === "q" || key === "w")) ||
      (this.platform !== "macos" &&
        ((hasAlt && key === "f4") || (hasCtrl && (key === "w" || key === "f4" || key === "q"))));

    if (isQuitOrClose) {
      return makeVerdict(
        "confirm",
        `Closing or quitting via ${formatKeyChord(key, [...modifiersSet])} requires confirmation`,
        {
          category: "destructive",
          riskScore: 0.75,
        }
      );
    }

    if (!this.confirmations) return null;

    // 3. File deletion, message-send, and system Run dialog shortcuts
    const isDeleteShortcut =
      (this.platform === "macos" && hasMeta && (key === "backspace" || key === "delete")) ||
      (hasShift && key === "delete");
    if (isDeleteShortcut) {
      return makeVerdict("confirm", "File deletion shortcut requires confirmation", {
        category: "destructive",
        riskScore: 0.85,
      });
    }

    const isSendShortcut =
      (hasMeta && key === "enter") ||
      (hasCtrl && key === "enter") ||
      (this.platform !== "macos" && hasAlt && key === "s");
    if (isSendShortcut) {
      return makeVerdict("confirm", "Send/submit shortcut requires confirmation", {
        category: "external_send",
        riskScore: 0.8,
      });
    }

    if (this.platform === "windows" && hasMeta && key === "r") {
      return makeVerdict("confirm", "Windows Run dialog shortcut requires confirmation", {
        category: "system_config",
        riskScore: 0.8,
      });
    }

    return null;
  }

  _isSafeKeyAction(key, modifiersSet) {
    if (modifiersSet.size === 0 && SAFE_NAVIGATION_KEYS.has(key)) {
      return true;
    }
    const primary = this.platform === "macos" ? "meta" : "ctrl";
    if (
      modifiersSet.size === 1 &&
      modifiersSet.has(primary) &&
      ["a", "c", "f", "k", "l", "n", "t", "z", "=", "+", "-", "0", "[", "]"].includes(key)
    ) {
      return true;
    }
    if (
      modifiersSet.size === 2 &&
      modifiersSet.has(primary) &&
      modifiersSet.has("shift") &&
      (key === "t" || key === "z")
    ) {
      return true;
    }
    return false;
  }

  /**
   * Phase 1 (Speculative / Read-only): Evaluates safety of a step without mutating rolling state.
   */
  async assessStep(step, context = {}) {
    if (!step || typeof step !== "object") {
      return makeVerdict("deny", "Invalid desktop step", { category: "policy", riskScore: 1 });
    }

    if (isAnnotationStep(step) || step.type === "wait") {
      return makeVerdict("allow");
    }

    if (this.mode === "guide" && isActionStep(step)) {
      return makeVerdict("deny", "Guide mode only permits visual annotations, never UI actions", {
        category: "policy",
        riskScore: 1,
      });
    }

    if (this.mode === "assist" && isActionStep(step) && step.type !== "open") {
      return makeVerdict("deny", "Assist mode only permits explicit open actions", {
        category: "policy",
        riskScore: 1,
      });
    }

    if (step.type === "scroll") {
      return makeVerdict("allow");
    }

    // URL & target validation on `open` targets
    if (step.type === "open") {
      const urlInspection = inspectTargetUrl(step.target);
      if (urlInspection.isUrl && !urlInspection.ok) {
        return makeVerdict("deny", `${urlInspection.code}: ${urlInspection.message}`, {
          category: "policy",
          riskScore: 1,
        });
      }
      const normalizedOpenTarget = String(step.target || "")
        .trim()
        .replace(/[\\/]+$/, "")
        .split(/[\\/]/)
        .pop()
        .toLowerCase();
      if (this.confirmations && HIGH_RISK_OPEN_UTILITIES.has(normalizedOpenTarget)) {
        return makeVerdict(
          "confirm",
          `Opening system shell or utility "${step.target}" requires confirmation`,
          { category: "system_config", riskScore: 0.75 }
        );
      }
      if (!this.riskEvaluator) {
        return makeVerdict("allow");
      }
    }

    // Command-line threat inspection on typed text + rolling line buffer
    if (step.type === "type") {
      const combinedLine = this.inputBuffer.previewAppend(step.text);
      const directThreat = inspectCommandText(step.text) || inspectCommandText(combinedLine);
      if (directThreat?.decision === "deny") {
        return makeVerdict("deny", directThreat.reason, {
          category: "system_config",
          riskScore: 1,
        });
      }
      if (directThreat?.decision === "confirm" && this.confirmations) {
        return makeVerdict("confirm", directThreat.reason, {
          category: "system_config",
          riskScore: 0.8,
        });
      }
      if (
        this.confirmations &&
        /[\r\n]/.test(step.text) &&
        !isVerifiedCodeEditorId(context.activeBundleId)
      ) {
        return makeVerdict("confirm", "Multiline text entry may submit commands automatically", {
          category: "external_send",
          riskScore: 0.7,
        });
      }
    }

    // Keyboard chord & Enter submission checks
    if (step.type === "key") {
      const modifiersSet = new Set([
        ...this._heldModifiers,
        ...(Array.isArray(context.heldModifiers) ? context.heldModifiers : []),
        ...(Array.isArray(step.modifiers) ? step.modifiers : []),
      ]);
      const chordVerdict = this._checkKeyChordPolicy(step.key, modifiersSet);
      if (chordVerdict) return chordVerdict;

      if (step.key === "enter" && this.inputBuffer.value) {
        const bufferedThreat = inspectCommandText(this.inputBuffer.value);
        if (bufferedThreat?.decision === "deny") {
          return makeVerdict("deny", bufferedThreat.reason, {
            category: "system_config",
            riskScore: 1,
          });
        }
        if (bufferedThreat?.decision === "confirm" && this.confirmations) {
          return makeVerdict("confirm", bufferedThreat.reason, {
            category: "system_config",
            riskScore: 0.8,
          });
        }
      }

      if (this._isSafeKeyAction(step.key, modifiersSet)) {
        return makeVerdict("allow");
      }
    }

    const targetEl =
      context.targetElement ||
      resolveStepElement(step, context.elements) ||
      (step.type === "key" || step.type === "type" ? context.focusedElement || null : null);

    // Fast single-line non-sensitive field bypass
    if (
      context.allowFastBypass !== false &&
      targetEl &&
      ((step.type === "click" &&
        (!step.button || step.button === "left") &&
        !step.modifiers?.length) ||
        (step.type === "type" && !step.submit && isPlainSingleLineText(step.text))) &&
      isEligibleFastSafeField(targetEl, step.type === "type" ? step.text : "")
    ) {
      return makeVerdict("allow", `Verified single-line input ${describeUiElement(targetEl)}`, {
        fastInputBypass: true,
        accessibilityOnly: true,
      });
    }

    if (!this.confirmations) {
      return makeVerdict("allow");
    }

    // Enter inside a chat/message composer or unknown focused element
    const submitsViaEnter =
      (step.type === "key" &&
        step.key === "enter" &&
        (!step.phase || step.phase === "tap" || step.phase === "down")) ||
      (step.type === "type" && step.submit === true);

    if (submitsViaEnter) {
      const focusEl = targetEl || context.focusedElement || null;
      if (!focusEl) {
        return makeVerdict(
          "confirm",
          "Submitting Enter without a verified focused field requires confirmation",
          {
            category: "external_send",
            riskScore: 0.65,
          }
        );
      }
      if (composerEnterRequiresConfirmation(focusEl, context.activeBundleId)) {
        return makeVerdict(
          "confirm",
          `Pressing Enter in ${describeUiElement(focusEl)} may send a message`,
          { category: "external_send", riskScore: 0.75 }
        );
      }
      if (
        context.allowFastBypass !== false &&
        (step.type !== "type" || isPlainSingleLineText(step.text)) &&
        isEligibleFastSafeField(focusEl, step.type === "type" ? step.text : "") &&
        isVerifiedSearchField(focusEl)
      ) {
        return makeVerdict("allow", `Verified search input ${describeUiElement(focusEl)}`, {
          fastInputBypass: true,
          accessibilityOnly: true,
        });
      }
    }

    // Modal dialog risk floor (allow Cancel/Close buttons even inside destructive dialogs)
    if (targetEl?.dialogText) {
      const buttonLabel = targetEl.name || targetEl.description || "";
      if (isDialogDismissLabel(buttonLabel)) {
        return makeVerdict("allow", "Safe dialog dismissal action");
      }
      const dialogRisk = classifyTextRisk(targetEl.dialogText);
      if (dialogRisk.score >= this.confirmThreshold) {
        return makeVerdict(
          "confirm",
          `Action targets "${buttonLabel || targetEl.role || "control"}" inside a ${dialogRisk.category} dialog`,
          { category: dialogRisk.category, riskScore: dialogRisk.score }
        );
      }
    }

    // Sensitive credential / OTP / card fields always require confirmation before typing or focusing
    if (
      targetEl &&
      ((step.type === "type" && isSensitiveUiElement(targetEl, step.text)) ||
        ((step.type === "click" || step.type === "doubleClick") &&
          (targetEl.subrole === "AXSecureTextField" ||
            String(targetEl.role || "")
              .toLowerCase()
              .includes("password") ||
            (isEditableFieldRole(targetEl.role) && isSensitiveUiElement(targetEl)))))
    ) {
      return makeVerdict(
        "confirm",
        `Interacting with sensitive field ${describeUiElement(targetEl)} requires confirmation`,
        { category: "credentials", riskScore: 0.95 }
      );
    }

    // Non-submitted single-line prose typing: risk belongs to the target field and to submission,
    // not to ordinary English words ("in order to", "pay attention", "looking forward") inside prose.
    if (step.type === "type" && !step.submit && isPlainSingleLineText(step.text)) {
      if (!this.riskEvaluator) {
        return makeVerdict("allow");
      }
    }

    // Contextual risk evaluation (remote decider if configured, else local risk classifier)
    const targetSummary = targetEl ? describeUiElement(targetEl) : "";
    const stepSummary = JSON.stringify(step);
    const evalInput =
      targetEl && step.type !== "key"
        ? stepSummary
        : [stepSummary, context.userPrompt || ""].filter(Boolean).join("\n");

    const risk = await evaluateContextualRisk({
      stepSummary: evalInput,
      targetText: targetSummary,
      evaluator: this.riskEvaluator,
      timeoutMs: this.evaluatorTimeoutMs,
    });

    if (risk.score >= this.confirmThreshold) {
      return makeVerdict(
        "confirm",
        risk.reason || `Risk score ${risk.score.toFixed(2)} requires confirmation`,
        {
          category: risk.category,
          riskScore: risk.score,
        }
      );
    }

    return makeVerdict("allow", "", {
      category: risk.category,
      riskScore: risk.score,
    });
  }

  /**
   * Phase 2 (Ordered Commit): Re-checks stateful rolling input buffer in strict execution
   * order and advances buffer/modifier state when `executeLive` is true.
   */
  async commitStep(
    step,
    speculativeVerdict = null,
    { executeLive = true, advanceState = true, context = {} } = {}
  ) {
    let verdict = speculativeVerdict || (await this.assessStep(step, context));

    if (verdict.decision === "allow" && step.type === "key") {
      const modifiersSet = new Set([
        ...this._heldModifiers,
        ...(Array.isArray(context.heldModifiers) ? context.heldModifiers : []),
        ...(Array.isArray(step.modifiers) ? step.modifiers : []),
      ]);
      const chordVerdict = this._checkKeyChordPolicy(step.key, modifiersSet);
      if (chordVerdict) {
        verdict = chordVerdict;
      }
    }

    // Re-verify stateful command buffer in order in case preceding `type` steps mutated it.
    if (
      verdict.decision === "allow" &&
      (step.type === "type" || (step.type === "key" && step.key === "enter"))
    ) {
      const candidateLine =
        step.type === "type" ? this.inputBuffer.previewAppend(step.text) : this.inputBuffer.value;
      const orderedThreat = inspectCommandText(candidateLine);
      if (orderedThreat?.decision === "deny") {
        verdict = makeVerdict("deny", orderedThreat.reason, {
          category: "system_config",
          riskScore: 1,
        });
      } else if (orderedThreat?.decision === "confirm" && this.confirmations) {
        verdict = makeVerdict("confirm", orderedThreat.reason, {
          category: "system_config",
          riskScore: 0.8,
        });
      }
    }

    if (verdict.decision === "allow" && executeLive && advanceState) {
      this._advanceState(step);
    }
    return verdict;
  }

  advanceStepState(step) {
    this._advanceState(step);
  }

  _advanceState(step) {
    switch (step.type) {
      case "type":
        this.inputBuffer.append(step.text);
        if (step.submit || /[\r\n]/.test(step.text)) {
          this.inputBuffer.reset();
        }
        break;
      case "key":
        if (step.phase === "down" && CANONICAL_MODIFIERS.has(step.key)) {
          this._heldModifiers.add(step.key);
        } else if (step.phase === "up") {
          this._heldModifiers.delete(step.key);
        }
        if (step.key === "enter" || step.key === "escape") {
          this.inputBuffer.reset();
        }
        break;
      case "click":
      case "doubleClick":
      case "open":
        this.inputBuffer.reset();
        break;
      default:
        break;
    }
  }
}

module.exports = {
  RollingInputBuffer,
  DesktopSafetyGate,
  inspectUnixCommandText,
  inspectWindowsCommandText,
  inspectCommandText,
  isEligibleFastSafeField,
  isSensitiveUiElement,
  composerEnterRequiresConfirmation,
};
