const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const INSTALLED_CACHE_TTL_MS = 60_000;
const SELF_APP_TOKENS = new Set(["localwhispr", "openwhispr", "electron"]);
const INVISIBLE_BIDI_CHARS = /[\u200b-\u200f\u202a-\u202e\ufeff]/g;

let installedAppsCache = null; // { platform, apps, cachedAt }
let inFlightDiscovery = null; // { platform, promise }

function runExecFile(command, args, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      { timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve(null);
          return;
        }
        resolve(stdout || "");
      }
    );
  });
}

function cleanAppLabel(value) {
  return String(value || "")
    .replace(INVISIBLE_BIDI_CHARS, "")
    .trim();
}

function isSelfApp(name, appId) {
  const normalizedName = cleanAppLabel(name)
    .toLowerCase()
    .replace(/[-_\s]+/g, "");
  const normalizedId = cleanAppLabel(appId)
    .toLowerCase()
    .replace(/[-_\s]+/g, "");
  if (SELF_APP_TOKENS.has(normalizedName)) return true;
  if (
    normalizedId.includes("localwhispr") ||
    normalizedId.includes("openwhispr") ||
    normalizedId === "com.github.electron"
  )
    return true;
  return false;
}

function dedupeAndSortInstalledApps(installedApps) {
  const seenKeys = new Set();
  const seenNames = new Set();
  const clean = [];

  for (const entry of installedApps) {
    const name = cleanAppLabel(entry?.name);
    const appId = cleanAppLabel(entry?.appId);
    if (!name && !appId) continue;
    const displayName = name || appId;
    if (isSelfApp(displayName, appId)) continue;

    const idKey = appId ? appId.toLowerCase() : "";
    const nameKey = displayName.toLowerCase();
    if ((idKey && seenKeys.has(idKey)) || seenNames.has(nameKey)) continue;
    if (idKey) seenKeys.add(idKey);
    seenNames.add(nameKey);

    clean.push({
      name: displayName,
      ...(appId ? { appId } : {}),
    });
  }

  clean.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return clean;
}

async function listMacInstalledApps() {
  const script = `
    ObjC.import("Foundation");
    const fm = $.NSFileManager.defaultManager;
    const home = ObjC.unwrap($.NSHomeDirectory());
    const dirs = [
      "/Applications",
      "/System/Applications",
      home + "/Applications",
    ];
    const unwrapStr = (val) => {
      if (!val || val.isNil()) return "";
      const unwrapped = ObjC.unwrap(val);
      return typeof unwrapped === "string" ? unwrapped : "";
    };
    const out = [];
    const scanDir = (dirPath, depth) => {
      const items = fm.contentsOfDirectoryAtPathError(dirPath, null);
      if (!items || items.isNil()) return;
      for (let i = 0; i < items.count; i++) {
        const entry = unwrapStr(items.objectAtIndex(i));
        if (!entry || entry.startsWith(".")) continue;
        const full = dirPath + "/" + entry;
        if (entry.endsWith(".app")) {
          const bundle = $.NSBundle.bundleWithPath(full);
          const locInfo = bundle && !bundle.isNil() ? bundle.localizedInfoDictionary : null;
          const info = bundle && !bundle.isNil() ? bundle.infoDictionary : null;
          const fallbackName = entry.slice(0, -4);
          const name =
            (locInfo && !locInfo.isNil() && (unwrapStr(locInfo.objectForKey("CFBundleDisplayName")) || unwrapStr(locInfo.objectForKey("CFBundleName")))) ||
            (info && !info.isNil() && (unwrapStr(info.objectForKey("CFBundleDisplayName")) || unwrapStr(info.objectForKey("CFBundleName")))) ||
            fallbackName;
          const bundleId = bundle && !bundle.isNil() ? unwrapStr(bundle.bundleIdentifier) : "";
          out.push({ name: name || fallbackName, appId: bundleId });
        } else if (depth < 1) {
          const isDir = Ref();
          if (fm.fileExistsAtPathIsDirectory(full, isDir) && isDir[0]) {
            scanDir(full, depth + 1);
          }
        }
      }
    };
    for (const d of dirs) scanDir(d, 0);
    JSON.stringify(out);
  `;
  const stdout = await runExecFile("osascript", ["-l", "JavaScript", "-e", script], 5000);
  if (!stdout) return [];
  try {
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function listWindowsInstalledApps() {
  const ps = `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $shell = New-Object -ComObject WScript.Shell
    $roots = @(
      "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs",
      "$env:AppData\\Microsoft\\Windows\\Start Menu\\Programs"
    )
    $items = @()
    foreach ($root in $roots) {
      if (Test-Path $root) {
        Get-ChildItem -Path $root -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
          try {
            $lnk = $shell.CreateShortcut($_.FullName)
            $target = $lnk.TargetPath
            if ($target -and $target.ToLower().EndsWith('.exe')) {
              $exe = [System.IO.Path]::GetFileName($target)
              if ($exe -ieq 'Update.exe' -and $lnk.Arguments -match '--processStart(?:\\s+|=)(?:"([^"]+\\.exe)"|([^\\s"]+\\.exe))') {
                $rawExe = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
                $exe = [System.IO.Path]::GetFileName($rawExe)
              }
              # A browser's installed web app starts through its proxy but runs in the
              # browser, so only a website rule can tell it apart.
              if ($exe -notmatch 'unins|setup|update|install|_proxy\\.exe$') {
                $items += [PSCustomObject]@{ name = $_.BaseName; appId = $exe }
              }
            }
          } catch {}
        }
      }
    }
    try {
      $startApps = @(Get-StartApps | Where-Object { $_.Name -and $_.AppID -and $_.AppID -match '!' -and $_.Name -notmatch 'Uninstall' })
      $familyNames = @{}
      foreach ($sa in $startApps) {
        $familyNames[$sa.AppID.Split('!')[0]] = $true
      }
      $appExes = @{}
      if ($familyNames.Count -gt 0) {
        Get-AppxPackage -ErrorAction SilentlyContinue | Where-Object { $familyNames.ContainsKey($_.PackageFamilyName) -and $_.InstallLocation } | ForEach-Object {
          try {
            $manifestPath = Join-Path $_.InstallLocation 'AppxManifest.xml'
            if (Test-Path $manifestPath) {
              [xml]$xml = Get-Content -LiteralPath $manifestPath -Raw -ErrorAction Stop
              foreach ($app in $xml.Package.Applications.Application) {
                if ($app.Id -and $app.Executable -and $app.Executable.ToLower().EndsWith('.exe')) {
                  $appExes["$($_.PackageFamilyName)!$($app.Id)"] = [System.IO.Path]::GetFileName($app.Executable)
                }
              }
            }
          } catch {}
        }
      }
      foreach ($sa in $startApps) {
        $resolvedExe = if ($appExes.ContainsKey($sa.AppID)) { $appExes[$sa.AppID] } else { '' }
        $items += [PSCustomObject]@{ name = $sa.Name; appId = $resolvedExe }
      }
    } catch {}
    $items | ConvertTo-Json -Compress
  `;
  const stdout = await runExecFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    6000
  );
  if (!stdout) return [];
  try {
    const parsed = JSON.parse(stdout.trim());
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.filter((row) => row && row.name);
  } catch {
    return [];
  }
}

function extractExecBinary(execLine) {
  const trimmed = String(execLine || "").trim();
  if (!trimmed) return "";
  const tokens = trimmed.match(/(?:"[^"]*"|'[^']*'|\S)+/g) || [];
  let inEnv = false;
  let skipNextEnvArg = false;

  for (let i = 0; i < tokens.length; i++) {
    const unquoted = tokens[i].replace(/^["']|["']$/g, "");
    if (!unquoted) continue;

    if (skipNextEnvArg) {
      skipNextEnvArg = false;
      continue;
    }

    const base = path.basename(unquoted);
    if (i === 0 && base === "env") {
      inEnv = true;
      continue;
    }
    if (inEnv) {
      if (
        unquoted === "-u" ||
        unquoted === "--unset" ||
        unquoted === "-C" ||
        unquoted === "--chdir"
      ) {
        skipNextEnvArg = true;
        continue;
      }
      if (unquoted === "--") {
        inEnv = false;
        continue;
      }
      if (unquoted.startsWith("-") && !unquoted.includes("/")) continue;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(unquoted)) continue;
      inEnv = false;
    }

    if (base === "flatpak") {
      for (let j = i + 1; j < tokens.length; j++) {
        const arg = tokens[j].replace(/^["']|["']$/g, "");
        if (arg.startsWith("--command=")) {
          return path.basename(arg.slice("--command=".length));
        }
        if (arg === "--command" && j + 1 < tokens.length) {
          return path.basename(tokens[j + 1].replace(/^["']|["']$/g, ""));
        }
      }
      return "";
    }

    return base;
  }
  return "";
}

function parseDesktopContent(content, filePath) {
  const lines = content.split(/\r?\n/);
  let inDesktopEntry = false;
  let type = "";
  let name = "";
  let execLine = "";
  let wmClass = "";
  let hidden = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) {
      inDesktopEntry = trimmed === "[Desktop Entry]";
      continue;
    }
    if (!inDesktopEntry) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === "Type") type = val;
    else if (key === "Name" && !name) name = val;
    else if (key === "Exec" && !execLine) execLine = val;
    else if (key === "StartupWMClass" && !wmClass) wmClass = val;
    else if ((key === "NoDisplay" || key === "Hidden") && val.toLowerCase() === "true") {
      hidden = true;
    }
  }

  if (hidden || type !== "Application" || !name) return null;
  const binary = extractExecBinary(execLine);
  const desktopId = path.basename(filePath, ".desktop");
  return {
    name,
    appId: wmClass || binary || desktopId || name,
  };
}

function parseDesktopFile(filePath) {
  try {
    return parseDesktopContent(fs.readFileSync(filePath, "utf8"), filePath);
  } catch {
    return null;
  }
}

function getLinuxApplicationDirs() {
  const xdgDataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  const xdgDirs = (process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share")
    .split(":")
    .filter(Boolean)
    .map((dir) => path.join(dir, "applications"));
  // User directories come first per XDG Base Directory Specification override order.
  return Array.from(
    new Set([
      path.join(xdgDataHome, "applications"),
      path.join(os.homedir(), ".local", "share", "flatpak", "exports", "share", "applications"),
      ...xdgDirs,
      "/var/lib/flatpak/exports/share/applications",
      "/var/lib/snapd/desktop/applications",
    ])
  );
}

async function listLinuxInstalledApps() {
  const apps = [];
  for (const dir of getLinuxApplicationDirs()) {
    let entries;
    try {
      entries = await fs.promises.readdir(dir);
    } catch {
      continue;
    }
    const desktopFiles = entries.filter((file) => file.endsWith(".desktop"));
    const results = await Promise.all(
      desktopFiles.map(async (file) => {
        const fullPath = path.join(dir, file);
        try {
          const content = await fs.promises.readFile(fullPath, "utf8");
          return parseDesktopContent(content, fullPath);
        } catch {
          return null;
        }
      })
    );
    for (const parsed of results) {
      if (parsed) apps.push(parsed);
    }
  }
  return apps;
}

async function getInstalledAppsCached(platform) {
  const now = Date.now();
  if (
    installedAppsCache &&
    installedAppsCache.platform === platform &&
    now - installedAppsCache.cachedAt < INSTALLED_CACHE_TTL_MS
  ) {
    return installedAppsCache.apps;
  }
  if (inFlightDiscovery && inFlightDiscovery.platform === platform) {
    return inFlightDiscovery.promise;
  }

  const promise = (async () => {
    let raw = [];
    if (platform === "darwin") raw = await listMacInstalledApps();
    else if (platform === "win32") raw = await listWindowsInstalledApps();
    else if (platform === "linux") raw = await listLinuxInstalledApps();
    const cleaned = dedupeAndSortInstalledApps(raw);
    if (cleaned.length > 0) {
      installedAppsCache = { platform, apps: cleaned, cachedAt: Date.now() };
    }
    return cleaned;
  })().finally(() => {
    if (inFlightDiscovery?.promise === promise) inFlightDiscovery = null;
  });

  inFlightDiscovery = { platform, promise };
  return promise;
}

async function listDictationTargetApps(platform = process.platform) {
  const installedApps = await getInstalledAppsCached(platform).catch(() => []);
  return { installedApps };
}

function _resetInstalledAppsCacheForTests() {
  installedAppsCache = null;
  inFlightDiscovery = null;
}

module.exports = {
  listDictationTargetApps,
  dedupeAndSortInstalledApps,
  parseDesktopFile,
  isSelfApp,
  extractExecBinary,
  _resetInstalledAppsCacheForTests,
};
