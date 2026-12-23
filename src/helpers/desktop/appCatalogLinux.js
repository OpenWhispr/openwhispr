const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const FOLDER_ALIASES = {
  downloads: "XDG_DOWNLOAD_DIR",
  download: "XDG_DOWNLOAD_DIR",
  documents: "XDG_DOCUMENTS_DIR",
  document: "XDG_DOCUMENTS_DIR",
  docs: "XDG_DOCUMENTS_DIR",
  desktop: "XDG_DESKTOP_DIR",
  pictures: "XDG_PICTURES_DIR",
  photos: "XDG_PICTURES_DIR",
  home: "HOME",
};

const DEFAULT_SUBDIRS = {
  XDG_DOWNLOAD_DIR: "Downloads",
  XDG_DOCUMENTS_DIR: "Documents",
  XDG_DESKTOP_DIR: "Desktop",
  XDG_PICTURES_DIR: "Pictures",
};

const APP_VOICE_ALIASES = {
  vscode: "Visual Studio Code",
  "vs code": "Visual Studio Code",
  chrome: "Google Chrome",
  browser: "Firefox",
  files: "Files",
  terminal: "Terminal",
};

function foldKey(text) {
  return String(text || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenizeExecLine(execLine) {
  if (typeof execLine !== "string" || !execLine.trim()) return [];
  const tokens = [];
  let cur = "";
  let quote = null;
  for (let i = 0; i < execLine.length; i += 1) {
    const ch = execLine[i];
    if (quote) {
      if (ch === "\\" && i + 1 < execLine.length) {
        cur += execLine[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = "";
      }
    } else if (ch === "\\" && i + 1 < execLine.length) {
      cur += execLine[i + 1];
      i += 1;
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);

  // Strip Desktop Entry field codes (%f, %F, %u, %U, %i, %c, %k, %d, %D, %n, %N, %v, %m)
  const cleaned = [];
  for (const tok of tokens) {
    if (/^%[a-zA-Z]$/.test(tok)) continue;
    const replaced = tok.replace(/%%/g, "%").replace(/%[a-zA-Z]/g, "");
    if (replaced) cleaned.push(replaced);
  }
  return cleaned;
}

function parseDesktopEntryContent(content, filePath) {
  if (typeof content !== "string" || !content) return null;
  let inDesktopEntry = false;
  const fields = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("[") && line.endsWith("]")) {
      inDesktopEntry = line === "[Desktop Entry]";
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (!key.includes("[") && !(key in fields)) {
      fields[key] = val;
    }
  }

  if (fields.Type !== "Application") return null;
  if (
    String(fields.NoDisplay || "").toLowerCase() === "true" ||
    String(fields.Hidden || "").toLowerCase() === "true"
  ) {
    return null;
  }

  const displayName = (fields.Name || "").trim();
  const argv = tokenizeExecLine(fields.Exec || "");
  if (!displayName || argv.length === 0) return null;

  // Reject shell interpreters or unsafe wrappers in Exec[0]
  const baseBin = path.basename(argv[0]).toLowerCase();
  if (
    baseBin === "sh" ||
    baseBin === "bash" ||
    baseBin === "zsh" ||
    baseBin === "eval" ||
    baseBin === "env"
  ) {
    return null;
  }

  const desktopId = path.basename(filePath, ".desktop");
  return {
    kind: "app",
    displayName,
    genericName: (fields.GenericName || "").trim() || null,
    bundleId: (fields.StartupWMClass || desktopId || "").trim() || null,
    desktopId,
    path: filePath,
    argv,
    source: "xdg_desktop",
  };
}

function readXdgUserDirs(homeDir) {
  const dirs = {};
  const cfgPath = path.join(homeDir, ".config", "user-dirs.dirs");
  try {
    if (fs.existsSync(cfgPath)) {
      const raw = fs.readFileSync(cfgPath, "utf8");
      for (const line of raw.split(/\r?\n/)) {
        const match = line.trim().match(/^(XDG_[A-Z_]+_DIR)="([^"]+)"$/);
        if (!match) continue;
        const resolved = match[2].replace(/^\$HOME(?=\/|$)/, homeDir);
        dirs[match[1]] = path.resolve(resolved);
      }
    }
  } catch {
    // fallback to standard subdirectories
  }
  return dirs;
}

class LinuxAppCatalog {
  constructor({
    applicationDirs = null,
    homeDir = os.homedir(),
    spawnProcess = spawn,
    cacheTtlMs = 60_000,
    now = () => Date.now(),
  } = {}) {
    this.homeDir = homeDir;
    this.spawnProcess = spawnProcess;
    this.cacheTtlMs = cacheTtlMs;
    this.now = now;
    this.applicationDirs = applicationDirs || this._defaultApplicationDirs();
    this._entries = null;
    this._cachedAt = 0;
  }

  _defaultApplicationDirs() {
    const xdgDataHome = process.env.XDG_DATA_HOME || path.join(this.homeDir, ".local", "share");
    const xdgDataDirs = (process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share")
      .split(":")
      .filter(Boolean);

    const candidates = [
      path.join(xdgDataHome, "applications"),
      path.join(this.homeDir, ".local", "share", "flatpak", "exports", "share", "applications"),
      "/var/lib/flatpak/exports/share/applications",
      "/var/lib/snapd/desktop/applications",
      ...xdgDataDirs.map((d) => path.join(d, "applications")),
    ];
    return [...new Set(candidates)];
  }

  async warmUp({ force = false } = {}) {
    if (!force && this._entries && this.now() - this._cachedAt < this.cacheTtlMs) {
      return this._entries;
    }

    const byId = new Map();
    for (const dir of this.applicationDirs) {
      let names;
      try {
        if (!fs.existsSync(dir)) continue;
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const fileName of names) {
        if (!fileName.endsWith(".desktop")) continue;
        const fullPath = path.join(dir, fileName);
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile() || stat.size > 128 * 1024) continue;
          const parsed = parseDesktopEntryContent(fs.readFileSync(fullPath, "utf8"), fullPath);
          if (parsed && !byId.has(parsed.desktopId.toLowerCase())) {
            byId.set(parsed.desktopId.toLowerCase(), parsed);
          }
        } catch {
          // ignore unreadable .desktop file
        }
      }
    }

    this._entries = [...byId.values()];
    this._cachedAt = this.now();
    return this._entries;
  }

  _resolveKnownFolder(query) {
    const folded = foldKey(query).replace(/\s+folder$/, "");
    const xdgKey = FOLDER_ALIASES[folded];
    if (!xdgKey) return null;

    if (xdgKey === "HOME") {
      return {
        ok: true,
        target: {
          kind: "folder",
          displayName: "Home",
          path: this.homeDir,
          source: "xdg_folder",
        },
      };
    }

    const xdgDirs = readXdgUserDirs(this.homeDir);
    const sub = DEFAULT_SUBDIRS[xdgKey];
    const folderPath = xdgDirs[xdgKey] || path.join(this.homeDir, sub);
    return {
      ok: true,
      target: {
        kind: "folder",
        displayName: sub,
        path: folderPath,
        source: "xdg_folder",
      },
    };
  }

  async resolveTarget(rawQuery) {
    const folderHit = this._resolveKnownFolder(rawQuery);
    if (folderHit) return folderHit;

    const foldedRaw = foldKey(rawQuery);
    if (!foldedRaw) return { ok: false, reason: "invalid_target" };
    const canonical = APP_VOICE_ALIASES[foldedRaw]
      ? foldKey(APP_VOICE_ALIASES[foldedRaw])
      : foldedRaw;

    const entries = await this.warmUp();
    const scored = [];
    for (const entry of entries) {
      const foldedName = foldKey(entry.displayName);
      const foldedId = foldKey(entry.desktopId);
      const foldedBundle = foldKey(entry.bundleId);
      const foldedGeneric = foldKey(entry.genericName);

      let score = 0;
      if (foldedName === canonical || foldedName === foldedRaw) score = 100;
      else if (foldedId === canonical || foldedBundle === canonical) score = 95;
      else if (foldedName.startsWith(`${canonical} `) || foldedName.endsWith(` ${canonical}`)) {
        score = 84;
      } else if (foldedGeneric && foldedGeneric === canonical) score = 78;
      else if (canonical.length >= 3 && foldedName.includes(canonical)) score = 70;

      if (score > 0) scored.push({ entry, score });
    }

    if (scored.length === 0) {
      return { ok: false, reason: "target_not_found" };
    }

    scored.sort(
      (a, b) => b.score - a.score || a.entry.displayName.localeCompare(b.entry.displayName)
    );
    const top = scored[0];
    if (
      scored.length > 1 &&
      top.score < 95 &&
      scored[1].score === top.score &&
      foldKey(scored[1].entry.displayName) !== foldKey(top.entry.displayName)
    ) {
      return {
        ok: false,
        reason: "ambiguous_target",
        candidates: scored.slice(0, 4).map((s) => s.entry.displayName),
      };
    }

    return { ok: true, target: top.entry };
  }

  async launchTarget(target) {
    if (!target) return { ok: false, reason: "invalid_target" };
    try {
      if (target.kind === "folder") {
        const child = this.spawnProcess("xdg-open", [target.path], {
          detached: true,
          stdio: "ignore",
        });
        child.unref?.();
        return { ok: true, target };
      }

      if (target.kind === "app" && Array.isArray(target.argv) && target.argv.length > 0) {
        const [bin, ...args] = target.argv;
        const child = this.spawnProcess(bin, args, {
          detached: true,
          stdio: "ignore",
        });
        child.unref?.();
        return { ok: true, target };
      }
      return { ok: false, reason: "invalid_target" };
    } catch {
      return { ok: false, reason: "launch_failed" };
    }
  }
}

module.exports = {
  tokenizeExecLine,
  parseDesktopEntryContent,
  LinuxAppCatalog,
};
