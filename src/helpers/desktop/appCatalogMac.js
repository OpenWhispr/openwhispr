const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path").posix;
const { execBinaryJson, resolvePackagedBinary } = require("./nativeBinary");

const MACOS_PACKAGE_EXTENSIONS = new Set([
  ".app",
  ".pkg",
  ".mpkg",
  ".bundle",
  ".framework",
  ".plugin",
  ".prefpane",
  ".qlgenerator",
  ".saver",
  ".wdgt",
  ".xcodeproj",
  ".xcworkspace",
  ".playground",
  ".photoslibrary",
  ".musiclibrary",
  ".tvlibrary",
  ".key",
  ".pages",
  ".numbers",
  ".rtfd",
  ".scptd",
  ".action",
  ".workflow",
  ".appex",
  ".kext",
  ".systemextension",
  ".xpc",
]);

const KNOWN_MAC_USER_FOLDERS = Object.freeze({
  home: { rel: "", displayName: "Home" },
  "home folder": { rel: "", displayName: "Home" },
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
  movies: { rel: "Movies", displayName: "Movies" },
  videos: { rel: "Movies", displayName: "Movies" },
  public: { rel: "Public", displayName: "Public" },
  applications: { abs: "/Applications", displayName: "Applications" },
  "applications folder": { abs: "/Applications", displayName: "Applications" },
});

const MAC_VOICE_APP_ALIASES = Object.freeze({
  "vs code": ["com.microsoft.VSCode", "Visual Studio Code"],
  vscode: ["com.microsoft.VSCode", "Visual Studio Code"],
  "visual studio code": ["com.microsoft.VSCode", "Visual Studio Code"],
  chrome: ["com.google.Chrome", "Google Chrome"],
  "google chrome": ["com.google.Chrome", "Google Chrome"],
  firefox: ["org.mozilla.firefox", "Firefox"],
  edge: ["com.microsoft.edgemac", "Microsoft Edge"],
  safari: ["com.apple.Safari", "Safari"],
  finder: ["com.apple.finder", "Finder"],
  settings: ["com.apple.systempreferences", "System Settings", "System Preferences"],
  "system settings": ["com.apple.systempreferences", "System Settings", "System Preferences"],
  "system preferences": ["com.apple.systempreferences", "System Settings", "System Preferences"],
  preferences: ["com.apple.systempreferences", "System Settings", "System Preferences"],
  terminal: ["com.apple.Terminal", "Terminal"],
  iterm: ["com.googlecode.iterm2", "iTerm"],
  iterm2: ["com.googlecode.iterm2", "iTerm"],
  "activity monitor": ["com.apple.ActivityMonitor", "Activity Monitor"],
  quicktime: ["com.apple.QuickTimePlayerX", "QuickTime Player"],
  calculator: ["com.apple.calculator", "Calculator"],
  calendar: ["com.apple.iCal", "Calendar"],
  notes: ["com.apple.Notes", "Notes"],
  mail: ["com.apple.mail", "Mail"],
  messages: ["com.apple.MobileSMS", "Messages"],
  preview: ["com.apple.Preview", "Preview"],
});

function resolveMacLauncherBinary() {
  return resolvePackagedBinary("macos-app-launcher", "darwin");
}

function defaultMacAppDirectories(homeDir = os.homedir()) {
  return [
    "/Applications",
    "/Applications/Utilities",
    "/System/Applications",
    "/System/Applications/Utilities",
    "/System/Cryptexes/App/System/Applications",
    "/System/Library/CoreServices/Applications",
    path.join(homeDir, "Applications"),
  ];
}

function isMacFilePackagePath(targetPath) {
  const parsed = path.parse(targetPath);
  const ext = parsed.ext.toLowerCase();
  if (MACOS_PACKAGE_EXTENSIONS.has(ext)) return true;
  // Reject any path sitting inside a .app or .framework bundle
  const segments = targetPath.split(path.sep);
  return segments.some((seg) => {
    const segExt = path.extname(seg).toLowerCase();
    return MACOS_PACKAGE_EXTENSIONS.has(segExt);
  });
}

function normalizeQueryKey(value) {
  if (typeof value !== "string") return "";
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

function directoryPriority(bundlePath) {
  if (
    bundlePath.startsWith("/System/Applications/") ||
    bundlePath.startsWith("/System/Cryptexes/App/System/Applications/")
  ) {
    return 0;
  }
  if (bundlePath.startsWith("/System/Library/CoreServices/")) return 1;
  if (bundlePath.startsWith("/Applications/")) return 2;
  return 3;
}

function deduplicateWinningApps(matches) {
  if (matches.length <= 1) return matches;
  const byIdentity = new Map();
  for (const app of matches) {
    const key = (app.bundleId || app.stem || app.path).toLowerCase();
    const existing = byIdentity.get(key);
    if (!existing || directoryPriority(app.path) < directoryPriority(existing.path)) {
      byIdentity.set(key, app);
    }
  }
  return [...byIdentity.values()];
}

function execOpenFallback(args, timeoutMs = 6000) {
  return new Promise((resolve) => {
    execFile("/usr/bin/open", args, { timeout: timeoutMs }, (err) => {
      if (err) {
        resolve({ ok: false, reason: err.killed ? "launch_timeout" : "launch_failed" });
        return;
      }
      resolve({ ok: true });
    });
  });
}

class MacAppCatalog {
  constructor({
    homeDir = os.homedir(),
    appDirectories = null,
    fsModule = fs,
    binaryPath = undefined,
    loadNativeCatalog = null,
    runHelper = null,
    cacheTtlMs = 30_000,
  } = {}) {
    this.homeDir = homeDir;
    this.appDirectories = appDirectories || defaultMacAppDirectories(homeDir);
    this.fs = fsModule;
    this.binaryPath = binaryPath === undefined ? resolveMacLauncherBinary() : binaryPath;
    this.loadNativeCatalog = loadNativeCatalog;
    this.runHelper = runHelper;
    this.cacheTtlMs = cacheTtlMs;
    this._cachedEntries = null;
    this._cachedAtMs = 0;
    this._cachedDirStamp = "";
    this._inflightRefresh = null;
  }

  _computeDirectoryStamp() {
    const parts = [];
    for (const dir of this.appDirectories) {
      try {
        const stat = this.fs.statSync(dir);
        parts.push(`${dir}:${Math.trunc(stat.mtimeMs)}`);
      } catch {
        parts.push(`${dir}:missing`);
      }
    }
    return parts.join("|");
  }

  _scanFilesystemFallback() {
    const seen = new Set();
    const entries = [];
    const addBundle = (fullPath) => {
      const filename = path.basename(fullPath);
      if (!filename.toLowerCase().endsWith(".app")) return;
      if (seen.has(fullPath)) return;
      seen.add(fullPath);
      const stem = filename.slice(0, -4);
      entries.push({
        path: fullPath,
        filename,
        stem,
        bundleId: stem.toLowerCase() === "finder" ? "com.apple.finder" : null,
        displayName: stem,
        bundleName: stem,
        localizedNames: [],
      });
    };

    const finderPath = "/System/Library/CoreServices/Finder.app";
    try {
      if (this.fs.existsSync(finderPath)) addBundle(finderPath);
    } catch {
      // ignore
    }

    for (const dir of this.appDirectories) {
      let children;
      try {
        children = this.fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (child.name.startsWith(".")) continue;
        const childPath = path.join(dir, child.name);
        if (child.name.toLowerCase().endsWith(".app")) {
          addBundle(childPath);
          continue;
        }
        if (child.isDirectory?.() && !isMacFilePackagePath(childPath)) {
          try {
            const nested = this.fs.readdirSync(childPath);
            for (const nestedName of nested) {
              if (nestedName.toLowerCase().endsWith(".app")) {
                addBundle(path.join(childPath, nestedName));
              }
            }
          } catch {
            // ignore unreadable nested dir
          }
        }
      }
    }

    return entries;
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

    if (this._inflightRefresh) {
      return this._inflightRefresh;
    }

    this._inflightRefresh = (async () => {
      try {
        let nativeEntries = null;
        if (typeof this.loadNativeCatalog === "function") {
          nativeEntries = await this.loadNativeCatalog();
        } else if (this.binaryPath) {
          const result = await execBinaryJson(this.binaryPath, ["--catalog"]);
          if (Array.isArray(result)) {
            nativeEntries = result;
          }
        }

        const entries =
          Array.isArray(nativeEntries) && nativeEntries.length > 0
            ? nativeEntries
            : this._scanFilesystemFallback();

        this._cachedEntries = entries;
        this._cachedAtMs = Date.now();
        this._cachedDirStamp = dirStamp;
        return entries;
      } finally {
        this._inflightRefresh = null;
      }
    })();

    return this._inflightRefresh;
  }

  warmUp() {
    return this.getEntries().catch(() => []);
  }

  _isPlainDirectory(candidatePath) {
    if (!candidatePath || isMacFilePackagePath(candidatePath)) {
      return {
        ok: false,
        isPackage: Boolean(candidatePath && isMacFilePackagePath(candidatePath)),
      };
    }
    try {
      const realPath =
        typeof this.fs.realpathSync === "function"
          ? this.fs.realpathSync(candidatePath)
          : candidatePath;
      if (isMacFilePackagePath(realPath)) {
        return { ok: false, isPackage: true };
      }
      const stat = this.fs.statSync(realPath);
      return { ok: stat.isDirectory(), isPackage: false, realPath };
    } catch {
      return { ok: false, isPackage: false };
    }
  }

  /**
   * Resolves a spoken or typed macOS app or folder query without launching anything.
   */
  async resolveTarget(rawQuery) {
    if (typeof rawQuery !== "string") {
      return { ok: false, reason: "invalid_target" };
    }
    const query = rawQuery.trim();
    if (!query || query.includes("\0")) {
      return { ok: false, reason: "invalid_target" };
    }

    // 1. Explicit filesystem path (`/Users/...`, `~`, `~/...`) -> plain folders ONLY, never apps/files
    if (query.startsWith("/") || query === "~" || query.startsWith("~/")) {
      const expanded =
        query === "~"
          ? this.homeDir
          : query.startsWith("~/")
            ? path.join(this.homeDir, query.slice(2))
            : query;
      const normalizedPath = path.resolve(expanded);
      const dirCheck = this._isPlainDirectory(normalizedPath);
      if (dirCheck.isPackage) {
        return { ok: false, reason: "package_not_folder" };
      }
      if (!dirCheck.ok) {
        return { ok: false, reason: "target_not_found" };
      }
      return {
        ok: true,
        target: {
          kind: "folder",
          path: normalizedPath,
          displayName: path.basename(normalizedPath) || normalizedPath,
        },
      };
    }

    const low = normalizeQueryKey(query);

    // 2. Well-known user folders ("Downloads", "Documents", "Desktop", "Home", "Pictures")
    if (Object.hasOwn(KNOWN_MAC_USER_FOLDERS, low)) {
      const spec = KNOWN_MAC_USER_FOLDERS[low];
      const folderPath = spec.abs
        ? spec.abs
        : spec.rel
          ? path.join(this.homeDir, spec.rel)
          : this.homeDir;
      const dirCheck = this._isPlainDirectory(folderPath);
      if (dirCheck.ok) {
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

    if (query.includes("/") || query.includes("\\")) {
      return { ok: false, reason: "target_not_found" };
    }

    // 3. Installed application catalog lookup (Tier 1 identity > Tier 2 voice alias > Tier 3 localized)
    const entries = await this.getEntries();
    const queryWithoutAppSuffix = low.endsWith(".app") ? low.slice(0, -4) : low;

    const identityHits = [];
    const localizedHits = [];

    for (const entry of entries) {
      const filenameLow = normalizeQueryKey(entry.filename);
      const stemLow = normalizeQueryKey(entry.stem);
      const bundleIdLow = normalizeQueryKey(entry.bundleId || "");
      const displayLow = normalizeQueryKey(entry.displayName || "");
      const bundleNameLow = normalizeQueryKey(entry.bundleName || "");

      if (
        filenameLow === low ||
        stemLow === low ||
        stemLow === queryWithoutAppSuffix ||
        (bundleIdLow && bundleIdLow === low) ||
        (displayLow && (displayLow === low || displayLow === queryWithoutAppSuffix)) ||
        (bundleNameLow && (bundleNameLow === low || bundleNameLow === queryWithoutAppSuffix))
      ) {
        identityHits.push(entry);
        continue;
      }

      if (
        Array.isArray(entry.localizedNames) &&
        entry.localizedNames.some((loc) => {
          const locLow = normalizeQueryKey(loc);
          return locLow === low || locLow === queryWithoutAppSuffix;
        })
      ) {
        localizedHits.push(entry);
      }
    }

    let candidates = deduplicateWinningApps(identityHits);

    if (candidates.length === 0 && Object.hasOwn(MAC_VOICE_APP_ALIASES, queryWithoutAppSuffix)) {
      const aliasTargets = MAC_VOICE_APP_ALIASES[queryWithoutAppSuffix].map(normalizeQueryKey);
      const aliasHits = entries.filter((entry) => {
        const bId = normalizeQueryKey(entry.bundleId || "");
        const dName = normalizeQueryKey(entry.displayName || "");
        const sName = normalizeQueryKey(entry.stem || "");
        return aliasTargets.some((alias) => alias === bId || alias === dName || alias === sName);
      });
      candidates = deduplicateWinningApps(aliasHits);
    }

    if (candidates.length === 0) {
      candidates = deduplicateWinningApps(localizedHits);
    }

    if (candidates.length === 0) {
      return { ok: false, reason: "target_not_found" };
    }

    if (candidates.length > 1) {
      return {
        ok: false,
        reason: "ambiguous_target",
        candidates: candidates.map((c) => c.displayName || c.stem),
      };
    }

    const winner = candidates[0];
    return {
      ok: true,
      target: {
        kind: "app",
        path: winner.path,
        bundleId: winner.bundleId || null,
        displayName: winner.displayName || winner.bundleName || winner.stem,
      },
    };
  }

  async launchTarget(target, { mode = "assist", browserAppPath = null } = {}) {
    const background = mode === "background";
    const invokeHelper =
      this.runHelper || (this.binaryPath ? (args) => execBinaryJson(this.binaryPath, args) : null);

    if (target.kind === "app") {
      if (invokeHelper) {
        const args = ["--open-app", target.path, ...(background ? ["--background"] : [])];
        const res = await invokeHelper(args);
        if (!res?.ok) return { ok: false, reason: res?.error || "launch_failed" };
        return {
          ok: true,
          target: {
            ...target,
            ...(res.localizedName ? { displayName: res.localizedName } : {}),
            ...(res.pid ? { pid: res.pid } : {}),
          },
        };
      }
      const openArgs = [...(background ? ["-g"] : []), "-a", target.path];
      const fallbackRes = await execOpenFallback(openArgs);
      return fallbackRes.ok ? { ok: true, target } : fallbackRes;
    }

    if (target.kind === "folder") {
      if (isMacFilePackagePath(target.path)) {
        return { ok: false, reason: "package_not_folder" };
      }
      if (invokeHelper) {
        const args = ["--open-folder", target.path, ...(background ? ["--background"] : [])];
        const res = await invokeHelper(args);
        if (!res?.ok) return { ok: false, reason: res?.error || "launch_failed" };
        return { ok: true, target };
      }
      const openArgs = [...(background ? ["-g"] : []), "-b", "com.apple.finder", target.path];
      const fallbackRes = await execOpenFallback(openArgs);
      return fallbackRes.ok ? { ok: true, target } : fallbackRes;
    }

    if (target.kind === "url" || target.kind === "draft") {
      if (invokeHelper) {
        const args = [
          "--open-url",
          target.url,
          ...(browserAppPath ? ["--browser", browserAppPath] : []),
          ...(background ? ["--background"] : []),
        ];
        const res = await invokeHelper(args);
        if (!res?.ok) return { ok: false, reason: res?.error || "launch_failed" };
        return { ok: true, target };
      }
      const openArgs = [
        ...(background ? ["-g"] : []),
        ...(browserAppPath ? ["-a", browserAppPath] : []),
        target.url,
      ];
      const fallbackRes = await execOpenFallback(openArgs);
      return fallbackRes.ok ? { ok: true, target } : fallbackRes;
    }

    return { ok: false, reason: "unsupported_target_kind" };
  }
}

module.exports = {
  MACOS_PACKAGE_EXTENSIONS,
  KNOWN_MAC_USER_FOLDERS,
  MAC_VOICE_APP_ALIASES,
  isMacFilePackagePath,
  resolveMacLauncherBinary,
  defaultMacAppDirectories,
  MacAppCatalog,
};
