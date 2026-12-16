const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const INSTALLED_CACHE_TTL_MS = 60_000;
const SELF_APP_TOKENS = new Set(["openwhispr", "electron"]);

let installedAppsCache = null;
let installedAppsCachedAt = 0;

function runExecFile(command, args, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      resolve(stdout || "");
    });
  });
}

function isSelfApp(name, appId) {
  const lowerName = String(name || "")
    .trim()
    .toLowerCase();
  const lowerId = String(appId || "")
    .trim()
    .toLowerCase();
  if (SELF_APP_TOKENS.has(lowerName)) return true;
  if (lowerId.includes("openwhispr") || lowerId === "com.github.electron") return true;
  return false;
}

function dedupeAndSortApps(openApps, installedApps) {
  const seenKeys = new Set();
  const seenNames = new Set();
  const cleanOpen = [];
  const cleanInstalled = [];

  const pushUnique = (target, entry, isOpen) => {
    const name = String(entry?.name || "").trim();
    const appId = String(entry?.appId || "").trim();
    if (!name && !appId) return;
    const displayName = name || appId;
    if (isSelfApp(displayName, appId)) return;

    const idKey = appId ? appId.toLowerCase() : "";
    const nameKey = displayName.toLowerCase();
    if ((idKey && seenKeys.has(idKey)) || seenNames.has(nameKey)) return;
    if (idKey) seenKeys.add(idKey);
    seenNames.add(nameKey);

    target.push({
      name: displayName,
      appId: appId || displayName,
      isOpen,
    });
  };

  for (const app of openApps) pushUnique(cleanOpen, app, true);
  for (const app of installedApps) pushUnique(cleanInstalled, app, false);

  cleanOpen.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  cleanInstalled.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  return { openApps: cleanOpen, installedApps: cleanInstalled };
}

async function listMacOpenApps() {
  const script = `
    ObjC.import("AppKit");
    const apps = $.NSWorkspace.sharedWorkspace.runningApplications;
    const out = [];
    for (let i = 0; i < apps.count; i++) {
      const app = apps.objectAtIndex(i);
      if (app.activationPolicy !== 0) continue;
      const name = app.localizedName ? ObjC.unwrap(app.localizedName) : "";
      const bundleId = app.bundleIdentifier ? ObjC.unwrap(app.bundleIdentifier) : "";
      if (name || bundleId) out.push({ name: name || bundleId, appId: bundleId || name });
    }
    JSON.stringify(out);
  `;
  const stdout = await runExecFile("osascript", ["-l", "JavaScript", "-e", script], 2500);
  if (!stdout) return [];
  try {
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function listMacInstalledApps() {
  const script = `
    ObjC.import("Foundation");
    const fm = $.NSFileManager.defaultManager;
    const home = ObjC.unwrap($.NSHomeDirectory());
    const dirs = [
      "/Applications",
      "/System/Applications",
      "/System/Applications/Utilities",
      home + "/Applications",
    ];
    const out = [];
    const scanDir = (dirPath, depth) => {
      const items = fm.contentsOfDirectoryAtPathError(dirPath, null);
      if (!items) return;
      for (let i = 0; i < items.count; i++) {
        const entry = ObjC.unwrap(items.objectAtIndex(i));
        if (!entry || entry.startsWith(".")) continue;
        const full = dirPath + "/" + entry;
        if (entry.endsWith(".app")) {
          const bundle = $.NSBundle.bundleWithPath(full);
          const info = bundle ? bundle.infoDictionary : null;
          const displayName = info
            ? (info.objectForKey("CFBundleDisplayName") || info.objectForKey("CFBundleName"))
            : null;
          const name = displayName ? ObjC.unwrap(displayName) : entry.slice(0, -4);
          const bundleId = bundle && bundle.bundleIdentifier ? ObjC.unwrap(bundle.bundleIdentifier) : "";
          out.push({ name: name || entry.slice(0, -4), appId: bundleId || entry.slice(0, -4) });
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
  const stdout = await runExecFile("osascript", ["-l", "JavaScript", "-e", script], 4000);
  if (!stdout) return [];
  try {
    const parsed = JSON.parse(stdout.trim());
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function listWindowsOpenApps() {
  const ps =
    "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle } | " +
    "Select-Object -Unique ProcessName, Description | ConvertTo-Json -Compress";
  const stdout = await runExecFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    3000
  );
  if (!stdout) return [];
  try {
    const parsed = JSON.parse(stdout.trim());
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows
      .filter((row) => row && row.ProcessName)
      .map((row) => ({
        name: String(row.Description || row.ProcessName).trim(),
        appId: `${String(row.ProcessName).trim()}.exe`,
      }));
  } catch {
    return [];
  }
}

async function listWindowsInstalledApps() {
  const ps = `
    $shell = New-Object -ComObject WScript.Shell
    $roots = @(
      "$env:ProgramData\\Microsoft\\Windows\\Start Menu\\Programs",
      "$env:AppData\\Microsoft\\Windows\\Start Menu\\Programs"
    )
    $items = foreach ($root in $roots) {
      if (Test-Path $root) {
        Get-ChildItem -Path $root -Filter *.lnk -Recurse -ErrorAction SilentlyContinue | ForEach-Object {
          try {
            $lnk = $shell.CreateShortcut($_.FullName)
            $target = $lnk.TargetPath
            if ($target -and $target.ToLower().EndsWith('.exe')) {
              $exe = [System.IO.Path]::GetFileName($target)
              if ($exe -notmatch 'unins|setup|update|install') {
                [PSCustomObject]@{ name = $_.BaseName; appId = $exe }
              }
            }
          } catch {}
        }
      }
    }
    $items | ConvertTo-Json -Compress
  `;
  const stdout = await runExecFile(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", ps],
    4500
  );
  if (!stdout) return [];
  try {
    const parsed = JSON.parse(stdout.trim());
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.filter((row) => row && row.name && row.appId);
  } catch {
    return [];
  }
}

function parseDesktopFile(filePath) {
  let content;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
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
  const execToken = execLine
    .replace(/^env\s+/, "")
    .split(/\s+/)
    .find((part) => part && !part.includes("="));
  const binary = execToken ? path.basename(execToken.replace(/^["']|["']$/g, "")) : "";
  const desktopId = path.basename(filePath, ".desktop");
  return {
    name,
    appId: wmClass || desktopId || binary || name,
  };
}

async function listLinuxOpenApps() {
  const stdout = await runExecFile("wmctrl", ["-lx"], 1500);
  if (!stdout) return [];
  const apps = [];
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 3) continue;
    const wmClass = parts[2];
    const dot = wmClass.lastIndexOf(".");
    const cls = dot >= 0 ? wmClass.slice(dot + 1) : wmClass;
    if (cls) apps.push({ name: cls, appId: cls });
  }
  return apps;
}

function listLinuxInstalledApps() {
  const dirs = [
    "/usr/share/applications",
    "/usr/local/share/applications",
    path.join(os.homedir(), ".local", "share", "applications"),
  ];
  const apps = [];
  for (const dir of dirs) {
    let entries;
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const file of entries) {
      if (!file.endsWith(".desktop")) continue;
      const parsed = parseDesktopFile(path.join(dir, file));
      if (parsed) apps.push(parsed);
    }
  }
  return apps;
}

async function getInstalledAppsCached(platform) {
  const now = Date.now();
  if (installedAppsCache && now - installedAppsCachedAt < INSTALLED_CACHE_TTL_MS) {
    return installedAppsCache;
  }
  let apps = [];
  if (platform === "darwin") apps = await listMacInstalledApps();
  else if (platform === "win32") apps = await listWindowsInstalledApps();
  else if (platform === "linux") apps = listLinuxInstalledApps();
  installedAppsCache = apps;
  installedAppsCachedAt = now;
  return apps;
}

async function listDictationTargetApps(platform = process.platform) {
  const openPromise =
    platform === "darwin"
      ? listMacOpenApps()
      : platform === "win32"
        ? listWindowsOpenApps()
        : platform === "linux"
          ? listLinuxOpenApps()
          : Promise.resolve([]);

  const [openApps, installedApps] = await Promise.all([
    openPromise.catch(() => []),
    getInstalledAppsCached(platform).catch(() => []),
  ]);

  return dedupeAndSortApps(openApps, installedApps);
}

module.exports = {
  listDictationTargetApps,
  dedupeAndSortApps,
  parseDesktopFile,
};
