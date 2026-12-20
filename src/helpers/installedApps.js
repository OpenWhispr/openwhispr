const { execFile } = require("child_process");

const INSTALLED_CACHE_TTL_MS = 60_000;
const SELF_APP_TOKENS = new Set(["localwhispr", "openwhispr", "electron"]);
const INVISIBLE_BIDI_CHARS = /[\u200b-\u200f\u202a-\u202e\ufeff]/g;

let installedAppsCache = null; // { apps, cachedAt }
let inFlightDiscovery = null; // Promise of the discovery in progress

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

async function getInstalledAppsCached() {
  if (installedAppsCache && Date.now() - installedAppsCache.cachedAt < INSTALLED_CACHE_TTL_MS) {
    return installedAppsCache.apps;
  }
  if (inFlightDiscovery) return inFlightDiscovery;

  const promise = (async () => {
    const cleaned = dedupeAndSortInstalledApps(await listMacInstalledApps());
    if (cleaned.length > 0) {
      installedAppsCache = { apps: cleaned, cachedAt: Date.now() };
    }
    return cleaned;
  })().finally(() => {
    if (inFlightDiscovery === promise) inFlightDiscovery = null;
  });

  inFlightDiscovery = promise;
  return promise;
}

async function listDictationTargetApps() {
  const installedApps = await getInstalledAppsCached().catch(() => []);
  return { installedApps };
}

module.exports = {
  listDictationTargetApps,
  dedupeAndSortInstalledApps,
  isSelfApp,
};
