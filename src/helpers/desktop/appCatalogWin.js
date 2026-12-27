const { execFile, spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execBinaryJson, resolvePackagedBinary } = require("./nativeBinary");

const BLOCKED_WIN_EXTENSIONS = new Set([
  ".bat",
  ".cmd",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".wsf",
  ".wsh",
  ".ps1",
  ".psm1",
  ".psd1",
  ".hta",
  ".scr",
  ".reg",
  ".msi",
  ".msp",
  ".cpl",
  ".msc",
  ".jar",
  ".py",
  ".rb",
  ".sh",
  ".pif",
  ".com",
  ".scf",
  ".url",
  ".inf",
  ".diagcab",
  ".msix",
  ".appx",
]);

const KNOWN_WIN_USER_FOLDERS = Object.freeze({
  home: { rel: "", displayName: "Home" },
  "home folder": { rel: "", displayName: "Home" },
  "user folder": { rel: "", displayName: "Home" },
  desktop: { rel: "Desktop", displayName: "Desktop" },
  "desktop folder": { rel: "Desktop", displayName: "Desktop" },
  documents: { rel: "Documents", displayName: "Documents" },
  "my documents": { rel: "Documents", displayName: "Documents" },
  "documents folder": { rel: "Documents", displayName: "Documents" },
  downloads: { rel: "Downloads", displayName: "Downloads" },
  "downloads folder": { rel: "Downloads", displayName: "Downloads" },
  pictures: { rel: "Pictures", displayName: "Pictures" },
  "pictures folder": { rel: "Pictures", displayName: "Pictures" },
  music: { rel: "Music", displayName: "Music" },
  "music folder": { rel: "Music", displayName: "Music" },
  videos: { rel: "Videos", displayName: "Videos" },
  "videos folder": { rel: "Videos", displayName: "Videos" },
  movies: { rel: "Videos", displayName: "Videos" },
});

const WIN_VOICE_APP_ALIASES = Object.freeze({
  "vs code": ["Visual Studio Code", "code"],
  vscode: ["Visual Studio Code", "code"],
  "visual studio code": ["Visual Studio Code", "code"],
  "file explorer": ["File Explorer", "explorer"],
  "windows explorer": ["File Explorer", "explorer"],
  explorer: ["File Explorer", "explorer"],
  settings: [
    "Settings",
    "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
  ],
  "windows settings": [
    "Settings",
    "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
  ],
  "system settings": [
    "Settings",
    "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
  ],
  calculator: ["Calculator", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App", "calc"],
  calc: ["Calculator", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"],
  "sticky notes": ["Sticky Notes", "Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App"],
  "snipping tool": ["Snipping Tool", "Microsoft.ScreenSketch_8wekyb3d8bbwe!App"],
  photos: ["Photos", "Microsoft.Windows.Photos_8wekyb3d8bbwe!App"],
  clock: ["Clock", "Alarms & Clock", "Microsoft.WindowsAlarms_8wekyb3d8bbwe!App"],
  camera: ["Camera", "Microsoft.WindowsCamera_8wekyb3d8bbwe!App"],
  "microsoft store": ["Microsoft Store", "Microsoft.WindowsStore_8wekyb3d8bbwe!App"],
  store: ["Microsoft Store", "Microsoft.WindowsStore_8wekyb3d8bbwe!App"],
  chrome: ["Google Chrome", "chrome"],
  "google chrome": ["Google Chrome", "chrome"],
  edge: ["Microsoft Edge", "msedge"],
  "microsoft edge": ["Microsoft Edge", "msedge"],
  firefox: ["Mozilla Firefox", "Firefox", "firefox"],
  word: ["Word", "Microsoft Word", "winword"],
  "microsoft word": ["Word", "Microsoft Word", "winword"],
  excel: ["Excel", "Microsoft Excel", "excel"],
  "microsoft excel": ["Excel", "Microsoft Excel", "excel"],
  powerpoint: ["PowerPoint", "Microsoft PowerPoint", "powerpnt"],
  "microsoft powerpoint": ["PowerPoint", "Microsoft PowerPoint", "powerpnt"],
  outlook: ["Outlook", "Outlook (new)", "Microsoft Outlook", "olk", "outlook"],
  teams: ["Microsoft Teams", "Teams", "ms-teams"],
  "microsoft teams": ["Microsoft Teams", "Teams", "ms-teams"],
  terminal: ["Terminal", "Windows Terminal", "wt"],
  "windows terminal": ["Terminal", "Windows Terminal", "wt"],
  "command prompt": ["Command Prompt", "cmd"],
  cmd: ["Command Prompt", "cmd"],
  notepad: ["Notepad", "notepad"],
  paint: ["Paint", "mspaint"],
  "task manager": ["Task Manager", "taskmgr"],
});

function builtinWindowsApps(systemRoot = process.env.SystemRoot || "C:\\Windows") {
  const win32Join = path.win32.join;
  return [
    {
      source: "builtin",
      displayName: "Calculator",
      aumid: "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Settings",
      aumid: "windows.immersivecontrolpanel_cw5n1h2txyewy!microsoft.windows.immersivecontrolpanel",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Sticky Notes",
      aumid: "Microsoft.MicrosoftStickyNotes_8wekyb3d8bbwe!App",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Photos",
      aumid: "Microsoft.Windows.Photos_8wekyb3d8bbwe!App",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Clock",
      aumid: "Microsoft.WindowsAlarms_8wekyb3d8bbwe!App",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Camera",
      aumid: "Microsoft.WindowsCamera_8wekyb3d8bbwe!App",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Snipping Tool",
      aumid: "Microsoft.ScreenSketch_8wekyb3d8bbwe!App",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Microsoft Store",
      aumid: "Microsoft.WindowsStore_8wekyb3d8bbwe!App",
      path: null,
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "File Explorer",
      aumid: null,
      path: win32Join(systemRoot, "explorer.exe"),
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Notepad",
      aumid: null,
      path: win32Join(systemRoot, "System32", "notepad.exe"),
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Paint",
      aumid: "Microsoft.Paint_8wekyb3d8bbwe!App",
      path: win32Join(systemRoot, "System32", "mspaint.exe"),
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Task Manager",
      aumid: null,
      path: win32Join(systemRoot, "System32", "Taskmgr.exe"),
      shortcutPath: null,
    },
    {
      source: "builtin",
      displayName: "Command Prompt",
      aumid: null,
      path: win32Join(systemRoot, "System32", "cmd.exe"),
      shortcutPath: null,
    },
  ];
}

function isUncOrDevicePath(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return false;
  const trimmed = rawPath.trim();
  return /^[/\\]{2}/.test(trimmed);
}

function stripWindowsPathTailAndAds(rawPath) {
  const unquoted = rawPath.trim().replace(/^"+|"+$/g, "");
  const colonIdx = unquoted.indexOf(":", /^[a-zA-Z]:/.test(unquoted) ? 2 : 0);
  const withoutAds = colonIdx !== -1 ? unquoted.slice(0, colonIdx) : unquoted;
  return withoutAds.replace(/[. ]+$/g, "");
}

function hasBlockedWindowsExtension(rawPath) {
  if (typeof rawPath !== "string" || !rawPath) return false;
  const cleaned = stripWindowsPathTailAndAds(rawPath);
  const ext = path.win32.extname(cleaned).toLowerCase();
  return Boolean(ext && BLOCKED_WIN_EXTENSIONS.has(ext));
}

function isUninstallerEntry(name) {
  if (typeof name !== "string" || !name) return false;
  const low = name.trim().toLowerCase();
  return low.startsWith("uninstall") || low.startsWith("remove ") || low.includes("uninstall");
}

function normalizeWinKey(value) {
  if (typeof value !== "string") return "";
  return value
    .trim()
    .replace(/\.(?:exe|lnk)$/i, "")
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function readUtf16Z(buf, start, limit) {
  let end = start;
  while (end + 1 < limit && (buf[end] !== 0 || buf[end + 1] !== 0)) {
    end += 2;
  }
  return buf.slice(start, end).toString("utf16le");
}

function readAnsiZ(buf, start, limit) {
  let end = start;
  while (end < limit && buf[end] !== 0) {
    end += 1;
  }
  return buf.slice(start, end).toString("latin1");
}

function skipStringDataField(buf, offset, isUnicode) {
  if (offset + 2 > buf.length) return buf.length + 1;
  const charCount = buf.readUInt16LE(offset);
  return offset + 2 + charCount * (isUnicode ? 2 : 1);
}

function extractExpStringFromExtraBlocks(buf, startOffset) {
  let pos = startOffset;
  while (pos + 8 <= buf.length) {
    const blockSize = buf.readUInt32LE(pos);
    if (blockSize < 4) break;
    if (pos + blockSize > buf.length) break;
    const blockSig = buf.readUInt32LE(pos + 4);
    // EnvironmentVariableDataBlock signature 0xA0000001 (788 bytes)
    if (blockSig === 0xa0000001 && blockSize >= 788) {
      const uni = readUtf16Z(buf, pos + 268, pos + 788);
      if (uni) return uni;
      const ansi = readAnsiZ(buf, pos + 8, pos + 268);
      if (ansi) return ansi;
    }
    pos += blockSize;
  }
  return null;
}

/**
 * Lightweight pure-JS [MS-SHLLINK] (.lnk) target path extractor so Start Menu
 * shortcuts pointing to UNC shares or blocked script extensions (.bat/.cmd/.ps1)
 * are caught even when running without the compiled Win32 helper binary.
 */
function extractLnkTargetFromBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 76) return null;
  if (buf.readUInt32LE(0) !== 0x4c) return null;
  const linkFlags = buf.readUInt32LE(20);
  const hasLinkTargetIdList = (linkFlags & 0x01) !== 0;
  const hasLinkInfo = (linkFlags & 0x02) !== 0;
  const hasName = (linkFlags & 0x04) !== 0;
  const hasRelativePath = (linkFlags & 0x08) !== 0;
  const hasWorkingDir = (linkFlags & 0x10) !== 0;
  const hasArguments = (linkFlags & 0x20) !== 0;
  const hasIconLocation = (linkFlags & 0x40) !== 0;
  const isUnicode = (linkFlags & 0x80) !== 0;
  const hasExpString = (linkFlags & 0x200) !== 0;

  let offset = 76;
  if (hasLinkTargetIdList) {
    if (offset + 2 > buf.length) return null;
    const idListSize = buf.readUInt16LE(offset);
    offset += 2 + idListSize;
  }

  if (hasLinkInfo) {
    if (offset + 28 > buf.length) return null;
    const linkInfoSize = buf.readUInt32LE(offset);
    const linkInfoHeaderSize = buf.readUInt32LE(offset + 4);
    const linkInfoFlags = buf.readUInt32LE(offset + 8);
    if (linkInfoSize < 28 || offset + linkInfoSize > buf.length) return null;

    if ((linkInfoFlags & 0x02) !== 0) {
      return "\\\\network-share";
    }

    if ((linkInfoFlags & 0x01) !== 0) {
      const limit = offset + linkInfoSize;
      if (linkInfoHeaderSize >= 0x24 && offset + 36 <= buf.length) {
        const unicodeBaseOffset = buf.readUInt32LE(offset + 28);
        const unicodeSuffixOffset = buf.readUInt32LE(offset + 32);
        if (unicodeBaseOffset > 0 && offset + unicodeBaseOffset < limit) {
          const base = readUtf16Z(buf, offset + unicodeBaseOffset, limit);
          const suffix =
            unicodeSuffixOffset > 0 && offset + unicodeSuffixOffset < limit
              ? readUtf16Z(buf, offset + unicodeSuffixOffset, limit)
              : "";
          const combined = `${base}${suffix}`;
          if (combined) return combined;
        }
      }
      const ansiBaseOffset = buf.readUInt32LE(offset + 16);
      const ansiSuffixOffset = buf.readUInt32LE(offset + 24);
      if (ansiBaseOffset > 0 && offset + ansiBaseOffset < limit) {
        const base = readAnsiZ(buf, offset + ansiBaseOffset, limit);
        const suffix =
          ansiSuffixOffset > 0 && offset + ansiSuffixOffset < limit
            ? readAnsiZ(buf, offset + ansiSuffixOffset, limit)
            : "";
        const combined = `${base}${suffix}`;
        if (combined) return combined;
      }
    }
    offset += linkInfoSize;
  }

  if (hasExpString) {
    if (hasName) offset = skipStringDataField(buf, offset, isUnicode);
    if (hasRelativePath) offset = skipStringDataField(buf, offset, isUnicode);
    if (hasWorkingDir) offset = skipStringDataField(buf, offset, isUnicode);
    if (hasArguments) offset = skipStringDataField(buf, offset, isUnicode);
    if (hasIconLocation) offset = skipStringDataField(buf, offset, isUnicode);
    if (offset <= buf.length) {
      const expTarget = extractExpStringFromExtraBlocks(buf, offset);
      if (expTarget) return expTarget;
    }
  }

  return null;
}

function parseRegAppPathsOutput(stdout) {
  if (typeof stdout !== "string" || !stdout) return [];
  const entries = [];
  const lines = stdout.split(/\r?\n/);
  let currentExeName = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const keyMatch = line.match(/\\App Paths\\([^\\]+)$/i);
    if (keyMatch) {
      currentExeName = keyMatch[1];
      continue;
    }
    if (!currentExeName) continue;
    const defaultMatch = line.match(/^\(Default\)\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i);
    if (defaultMatch) {
      const targetPath = defaultMatch[1].trim().replace(/^"+|"+$/g, "");
      const stem = currentExeName.replace(/\.exe$/i, "");
      if (
        stem &&
        targetPath &&
        !isUninstallerEntry(stem) &&
        !isUncOrDevicePath(targetPath) &&
        !hasBlockedWindowsExtension(targetPath)
      ) {
        entries.push({
          source: "appPaths",
          displayName: stem,
          aumid: null,
          path: targetPath,
          shortcutPath: null,
        });
      }
    }
  }
  return entries;
}

function resolveWinLauncherBinary() {
  return resolvePackagedBinary("windows-app-launcher.exe", "win32");
}

function queryRegAppPathsAsync() {
  const roots = [
    "HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
    "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths",
  ];
  return Promise.all(
    roots.map(
      (regKey) =>
        new Promise((resolve) => {
          execFile(
            "reg.exe",
            ["query", regKey, "/s"],
            { timeout: 3000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 },
            (err, stdout) => {
              resolve(err ? [] : parseRegAppPathsOutput(stdout));
            }
          );
        })
    )
  ).then((lists) => lists.flat());
}

function sourcePriority(entry) {
  if (entry.source === "startMenu") return 0;
  if (entry.source === "appsFolder") return 1;
  if (entry.source === "appPaths") return 2;
  return 3;
}

class WinAppCatalog {
  constructor({
    homeDir = os.homedir(),
    startMenuDirs = null,
    systemRoot = process.env.SystemRoot || "C:\\Windows",
    fsModule = fs,
    pathModule = path.win32,
    binaryPath = undefined,
    loadNativeCatalog = null,
    queryRegistryAppPaths = null,
    runHelper = null,
    spawnProcess = spawn,
    cacheTtlMs = 30_000,
  } = {}) {
    this.homeDir = homeDir;
    this.systemRoot = systemRoot;
    this.fs = fsModule;
    this.winPath = pathModule;
    this.startMenuDirs = startMenuDirs || this._defaultStartMenuDirs();
    this.binaryPath = binaryPath === undefined ? resolveWinLauncherBinary() : binaryPath;
    this.loadNativeCatalog = loadNativeCatalog;
    this.queryRegistryAppPaths = queryRegistryAppPaths;
    this.runHelper = runHelper;
    this.spawnProcess = spawnProcess;
    this.cacheTtlMs = cacheTtlMs;
    this._cachedEntries = null;
    this._cachedAtMs = 0;
    this._cachedDirStamp = "";
    this._inflightRefresh = null;
  }

  _defaultStartMenuDirs() {
    const dirs = [];
    const appData = process.env.APPDATA || this.winPath.join(this.homeDir, "AppData", "Roaming");
    const programData = process.env.ProgramData || "C:\\ProgramData";
    dirs.push(this.winPath.join(appData, "Microsoft", "Windows", "Start Menu", "Programs"));
    dirs.push(this.winPath.join(programData, "Microsoft", "Windows", "Start Menu", "Programs"));
    return dirs;
  }

  _computeDirectoryStamp() {
    const parts = [];
    for (const dir of this.startMenuDirs) {
      try {
        const stat = this.fs.statSync(dir);
        parts.push(`${dir}:${Math.trunc(stat.mtimeMs)}`);
      } catch {
        parts.push(`${dir}:missing`);
      }
    }
    return parts.join("|");
  }

  _scanStartMenuFallback() {
    const results = [];
    const walk = (dirPath, depth) => {
      if (depth > 6) return;
      let entries;
      try {
        entries = this.fs.readdirSync(dirPath, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = this.winPath.join(dirPath, entry.name);
        if (entry.isDirectory?.()) {
          walk(full, depth + 1);
          continue;
        }
        if (!entry.name.toLowerCase().endsWith(".lnk")) continue;
        const stem = entry.name.slice(0, -4);
        if (!stem || isUninstallerEntry(stem)) continue;

        let extractedTarget = null;
        try {
          const buf = this.fs.readFileSync(full);
          extractedTarget = extractLnkTargetFromBuffer(buf);
        } catch {
          // keep shortcut entry if unreadable as raw buffer
        }

        if (
          !extractedTarget ||
          isUncOrDevicePath(extractedTarget) ||
          hasBlockedWindowsExtension(extractedTarget)
        ) {
          continue;
        }

        results.push({
          source: "startMenu",
          displayName: stem,
          aumid: null,
          path: extractedTarget,
          shortcutPath: full,
        });
      }
    };

    for (const dir of this.startMenuDirs) {
      walk(dir, 0);
    }
    return results;
  }

  _sanitizeEntries(rawEntries) {
    const valid = [];
    for (const item of rawEntries) {
      if (!item || typeof item.displayName !== "string" || !item.displayName.trim()) continue;
      if (isUninstallerEntry(item.displayName)) continue;
      if (item.path && (isUncOrDevicePath(item.path) || hasBlockedWindowsExtension(item.path))) {
        continue;
      }
      if (
        item.shortcutPath &&
        (isUncOrDevicePath(item.shortcutPath) || hasBlockedWindowsExtension(item.shortcutPath))
      ) {
        continue;
      }
      if (item.aumid && (isUncOrDevicePath(item.aumid) || hasBlockedWindowsExtension(item.aumid))) {
        continue;
      }
      if (!item.aumid && !item.path && !item.shortcutPath) continue;
      valid.push(item);
    }
    return valid;
  }

  async getEntries({ forceRefresh = false } = {}) {
    const dirStamp = this._computeDirectoryStamp();
    if (
      !forceRefresh &&
      this._cachedEntries &&
      dirStamp === this._cachedDirStamp &&
      Date.now() - this._cachedAtMs < this.cacheTtlMs
    ) {
      return this._cachedEntries;
    }
    if (this._inflightRefresh) return this._inflightRefresh;

    this._inflightRefresh = (async () => {
      try {
        let collected = null;
        if (typeof this.loadNativeCatalog === "function") {
          collected = await this.loadNativeCatalog();
        } else if (this.binaryPath) {
          const out = await execBinaryJson(this.binaryPath, ["--catalog"]);
          if (Array.isArray(out)) collected = out;
        }

        if (!Array.isArray(collected) || collected.length === 0) {
          const startMenu = this._scanStartMenuFallback();
          const regEntries =
            typeof this.queryRegistryAppPaths === "function"
              ? await this.queryRegistryAppPaths()
              : process.platform === "win32"
                ? await queryRegAppPathsAsync()
                : [];
          collected = [...startMenu, ...regEntries];
        }

        const merged = this._sanitizeEntries([
          ...collected,
          ...builtinWindowsApps(this.systemRoot),
        ]);
        this._cachedEntries = merged;
        this._cachedAtMs = Date.now();
        this._cachedDirStamp = dirStamp;
        return merged;
      } finally {
        this._inflightRefresh = null;
      }
    })();

    return this._inflightRefresh;
  }

  warmUp() {
    return this.getEntries().catch(() => []);
  }

  _isPlainDirectory(dirPath) {
    if (!dirPath || isUncOrDevicePath(dirPath)) return false;
    try {
      return this.fs.statSync(dirPath).isDirectory();
    } catch {
      return false;
    }
  }

  async resolveTarget(rawQuery) {
    if (typeof rawQuery !== "string") {
      return { ok: false, reason: "invalid_target" };
    }
    const query = rawQuery.trim();
    if (!query || query.includes("\0")) {
      return { ok: false, reason: "invalid_target" };
    }

    // 1. Block UNC & device paths upfront (`\\server\share`, `//server/share`)
    if (isUncOrDevicePath(query)) {
      return { ok: false, reason: "unc_path_refused" };
    }

    // 2. Block dangerous script/installer extensions upfront (`payload.bat`, `script.ps1`, `setup.msi`)
    if (hasBlockedWindowsExtension(query)) {
      return { ok: false, reason: "script_extension_refused" };
    }

    // 3. Explicit Windows drive path (`C:\Users\Chad\Downloads`) -> plain directories ONLY!
    if (/^[a-zA-Z]:[\\/]/.test(query)) {
      const normalized = this.winPath.normalize(query);
      if (!this._isPlainDirectory(normalized)) {
        return { ok: false, reason: "target_not_found" };
      }
      const base = this.winPath.basename(normalized) || normalized;
      return {
        ok: true,
        target: {
          kind: "folder",
          path: normalized,
          displayName: base,
        },
      };
    }

    const low = normalizeWinKey(query);

    // 4. Well-known Windows user folders ("Downloads", "Documents", "Desktop", "Pictures", "Home")
    if (Object.hasOwn(KNOWN_WIN_USER_FOLDERS, low)) {
      const spec = KNOWN_WIN_USER_FOLDERS[low];
      const folderPath = spec.rel ? this.winPath.join(this.homeDir, spec.rel) : this.homeDir;
      if (this._isPlainDirectory(folderPath)) {
        return {
          ok: true,
          target: {
            kind: "folder",
            path: folderPath,
            displayName: spec.displayName,
          },
        };
      }
    }

    // Reject relative paths containing slashes as app names
    if (query.includes("\\") || query.includes("/")) {
      return { ok: false, reason: "target_not_found" };
    }

    // 5. Match against indexed Windows app catalog (Start Menu + Store AUMIDs + Registry App Paths)
    const entries = await this.getEntries();

    const findMatchesForKeys = (keys) => {
      const keySet = new Set(keys.map(normalizeWinKey).filter(Boolean));
      const rawLowerSet = new Set(keys.map((k) => k.trim().toLowerCase()).filter(Boolean));
      return entries.filter((entry) => {
        const displayKey = normalizeWinKey(entry.displayName);
        const exeKey = entry.path ? normalizeWinKey(this.winPath.basename(entry.path)) : "";
        const aumidLow = (entry.aumid || "").trim().toLowerCase();
        return (
          keySet.has(displayKey) ||
          (exeKey && keySet.has(exeKey)) ||
          (aumidLow && rawLowerSet.has(aumidLow))
        );
      });
    };

    let hits = findMatchesForKeys([query]);
    if (hits.length === 0 && Object.hasOwn(WIN_VOICE_APP_ALIASES, low)) {
      hits = findMatchesForKeys(WIN_VOICE_APP_ALIASES[low]);
    }

    if (hits.length === 0) {
      return { ok: false, reason: "target_not_found" };
    }

    hits.sort((a, b) => sourcePriority(a) - sourcePriority(b));
    const winner = hits[0];

    return {
      ok: true,
      target: {
        kind: "app",
        displayName: winner.displayName,
        aumid: winner.aumid || null,
        path: winner.path || null,
        shortcutPath: winner.shortcutPath || null,
        source: winner.source,
      },
    };
  }

  async launchTarget(target, { mode = "assist" } = {}) {
    const background = mode === "background";
    const invokeHelper =
      this.runHelper || (this.binaryPath ? (args) => execBinaryJson(this.binaryPath, args) : null);

    if (target.kind === "folder") {
      if (isUncOrDevicePath(target.path)) {
        return { ok: false, reason: "unc_path_refused" };
      }
      if (invokeHelper) {
        const args = ["--open-folder", target.path, ...(background ? ["--background"] : [])];
        const res = await invokeHelper(args);
        return res?.ok
          ? { ok: true, target }
          : { ok: false, reason: res?.error || "launch_failed" };
      }
      return this._spawnDetached(
        this.winPath.join(this.systemRoot, "explorer.exe"),
        [target.path],
        target
      );
    }

    if (target.kind === "app") {
      const launchPath = target.shortcutPath || target.path;
      if (launchPath) {
        if (isUncOrDevicePath(launchPath)) return { ok: false, reason: "unc_path_refused" };
        if (hasBlockedWindowsExtension(launchPath)) {
          return { ok: false, reason: "script_extension_refused" };
        }
        if (launchPath.toLowerCase().endsWith(".lnk")) {
          let verifiedTarget = null;
          try {
            verifiedTarget = extractLnkTargetFromBuffer(this.fs.readFileSync(launchPath));
          } catch {
            verifiedTarget = null;
          }
          // When windows-app-launcher.exe already resolved target.path via COM IShellLinkW (and
          // re-validates via IShellLinkW on --open-path), allow PIDL-only / HasLinkInfo=0 shortcuts.
          const helperVerifiedTarget =
            invokeHelper && typeof target.path === "string" && target.path ? target.path : null;
          const checkTarget = verifiedTarget || helperVerifiedTarget;
          if (!checkTarget) return { ok: false, reason: "target_not_found" };
          if (isUncOrDevicePath(checkTarget)) return { ok: false, reason: "unc_path_refused" };
          if (hasBlockedWindowsExtension(checkTarget)) {
            return { ok: false, reason: "script_extension_refused" };
          }
        }
      }

      if (invokeHelper) {
        if (target.aumid && !launchPath) {
          const args = ["--open-aumid", target.aumid, ...(background ? ["--background"] : [])];
          const res = await invokeHelper(args);
          return res?.ok
            ? { ok: true, target }
            : { ok: false, reason: res?.error || "launch_failed" };
        }
        if (launchPath) {
          const args = ["--open-path", launchPath, ...(background ? ["--background"] : [])];
          const res = await invokeHelper(args);
          return res?.ok
            ? { ok: true, target }
            : { ok: false, reason: res?.error || "launch_failed" };
        }
      }

      // Pure-Node fallback on Windows without PowerShell:
      // explorer.exe natively launches both `shell:AppsFolder\<AUMID>` and `.lnk` shortcuts!
      if (target.aumid && !launchPath) {
        return this._spawnDetached(
          this.winPath.join(this.systemRoot, "explorer.exe"),
          [`shell:AppsFolder\\${target.aumid}`],
          target
        );
      }
      if (launchPath) {
        if (launchPath.toLowerCase().endsWith(".lnk")) {
          return this._spawnDetached(
            this.winPath.join(this.systemRoot, "explorer.exe"),
            [launchPath],
            target
          );
        }
        return this._spawnDetached(launchPath, [], target);
      }
    }

    return { ok: false, reason: "unsupported_target_kind" };
  }

  _spawnDetached(command, args, target) {
    return new Promise((resolve) => {
      try {
        const child = this.spawnProcess(command, args, {
          detached: true,
          stdio: "ignore",
          windowsHide: false,
        });
        let settled = false;
        child.once("error", () => {
          if (!settled) {
            settled = true;
            resolve({ ok: false, reason: "launch_failed" });
          }
        });
        child.once("spawn", () => {
          child.unref?.();
          if (!settled) {
            settled = true;
            resolve({ ok: true, target });
          }
        });
      } catch {
        resolve({ ok: false, reason: "launch_failed" });
      }
    });
  }
}

module.exports = {
  BLOCKED_WIN_EXTENSIONS,
  KNOWN_WIN_USER_FOLDERS,
  WIN_VOICE_APP_ALIASES,
  builtinWindowsApps,
  isUncOrDevicePath,
  hasBlockedWindowsExtension,
  isUninstallerEntry,
  extractLnkTargetFromBuffer,
  parseRegAppPathsOutput,
  resolveWinLauncherBinary,
  WinAppCatalog,
};
