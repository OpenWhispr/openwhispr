import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function readMacSuperwhisperFolderPref() {
  try {
    const { stdout } = await execFileAsync(
      "defaults",
      ["read", "com.superduper.superwhisper", "appFolderDirectory"],
      { encoding: "utf8", timeout: 500 }
    );
    const trimmed = stdout.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("file://")) {
      return decodeURIComponent(new URL(trimmed).pathname);
    }
    return trimmed;
  } catch {
    return null;
  }
}

function getEnvPathValue(env) {
  if (!env) return "";
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "path") return String(env[key] ?? "");
  }
  return "";
}

function unquotePathEntry(entry) {
  const trimmed = String(entry ?? "").trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isFileSafe(targetPath, statSync) {
  try {
    return statSync(targetPath).isFile();
  } catch {
    return false;
  }
}

function isPopulatedSuperwhisperDir(dirPath, existsSync) {
  return (
    existsSync(path.join(dirPath, "settings", "settings.json")) ||
    existsSync(path.join(dirPath, "settings.json")) ||
    existsSync(path.join(dirPath, "modes")) ||
    existsSync(path.join(dirPath, "recordings"))
  );
}

function isPopulatedVoiceInkDir(dirPath, existsSync) {
  return (
    existsSync(path.join(dirPath, "default.store")) ||
    existsSync(path.join(dirPath, "dictionary.store"))
  );
}

/**
 * Resolve candidate local installation paths for auto-detectable competitors.
 * Pure path resolution — does not read any user content.
 */
export async function getCompetitorCandidatePaths({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  readSuperwhisperPref = platform === "darwin" ? readMacSuperwhisperFolderPref : async () => null,
} = {}) {
  const candidates = {
    "wispr-flow": [],
    superwhisper: [],
    voiceink: [],
    "aqua-voice": [],
    "macos-text-replacements": [],
  };

  const pathDelimiter = platform === "win32" ? ";" : ":";
  const pathDirs = getEnvPathValue(env)
    .split(pathDelimiter)
    .map(unquotePathEntry)
    .filter((dir) => dir && !/aquaproj-aqua/i.test(dir));
  const aquaExe = platform === "win32" ? "aqua.exe" : "aqua";

  if (platform === "darwin") {
    candidates["aqua-voice"].push(
      "/opt/homebrew/bin/aqua",
      "/usr/local/bin/aqua",
      path.join(homeDir, ".local", "bin", "aqua"),
      path.join(homeDir, ".aqua", "bin", "aqua")
    );
    for (const dir of pathDirs) {
      candidates["aqua-voice"].push(path.join(dir, aquaExe));
    }
    candidates["wispr-flow"].push(
      path.join(homeDir, "Library", "Application Support", "Wispr Flow", "flow.sqlite")
    );
    const customSw = await Promise.resolve(readSuperwhisperPref?.());
    if (customSw) {
      candidates.superwhisper.push(
        customSw.startsWith("~/") ? path.join(homeDir, customSw.slice(2)) : customSw
      );
    }
    candidates.superwhisper.push(
      path.join(homeDir, "superwhisper"),
      path.join(homeDir, "Documents", "superwhisper")
    );
    candidates.voiceink.push(
      path.join(homeDir, "Library", "Application Support", "com.prakashjoshipax.VoiceInk")
    );
    candidates["macos-text-replacements"].push(
      path.join(homeDir, "Library", "KeyboardServices", "TextReplacements.db")
    );
  } else if (platform === "win32") {
    const appData = env.APPDATA || path.join(homeDir, "AppData", "Roaming");
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    candidates["wispr-flow"].push(
      path.join(appData, "Wispr Flow", "flow.sqlite"),
      path.join(localAppData, "WisprFlow", "flow.sqlite"),
      path.join(localAppData, "Wispr Flow", "flow.sqlite")
    );
    candidates.superwhisper.push(
      path.join(homeDir, "superwhisper"),
      path.join(homeDir, "Documents", "superwhisper")
    );
  } else {
    candidates.superwhisper.push(
      path.join(homeDir, ".config", "superwhisper"),
      path.join(homeDir, "superwhisper")
    );
  }

  return candidates;
}

function hasAquaVoiceAppInstalled(platform, homeDir, env, existsSync) {
  if (platform === "darwin") {
    return (
      existsSync("/Applications/Aqua Voice.app") ||
      existsSync(path.join(homeDir, "Applications", "Aqua Voice.app")) ||
      existsSync(path.join(homeDir, "Library", "Application Support", "Aqua Voice"))
    );
  }
  if (platform === "win32") {
    const localAppData = env?.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return existsSync(path.join(localAppData, "Aqua Voice"));
  }
  return false;
}

/**
 * Probe whether supported competitors are installed on this machine using fast
 * existence/stat checks only (never opens DBs or executes third-party binaries).
 */
export async function detectInstalledApps({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  existsSync = fs.existsSync,
  statSync = fs.statSync,
  readSuperwhisperPref,
} = {}) {
  const candidates = await getCompetitorCandidatePaths({
    platform,
    homeDir,
    env,
    readSuperwhisperPref,
  });

  const detected = [];
  for (const [sourceId, paths] of Object.entries(candidates)) {
    // Prevent false detection of unrelated CLI tools like `aquaproj/aqua`.
    if (
      sourceId === "aqua-voice" &&
      !hasAquaVoiceAppInstalled(platform, homeDir, env, existsSync)
    ) {
      continue;
    }

    const seen = new Set();
    for (const candidatePath of paths) {
      if (!candidatePath || seen.has(candidatePath)) continue;
      seen.add(candidatePath);
      try {
        if (!existsSync(candidatePath)) continue;
        if (sourceId === "aqua-voice" && !isFileSafe(candidatePath, statSync)) continue;
        if (sourceId === "superwhisper" && !isPopulatedSuperwhisperDir(candidatePath, existsSync)) {
          continue;
        }
        if (sourceId === "voiceink" && !isPopulatedVoiceInkDir(candidatePath, existsSync)) {
          continue;
        }
        detected.push({ sourceId, detectedPath: candidatePath });
        break;
      } catch {
        // Permission or stat error on a candidate path is treated as not detected.
      }
    }
  }
  return detected;
}
