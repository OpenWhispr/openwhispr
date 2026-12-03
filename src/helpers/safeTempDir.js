const os = require("os");
const fs = require("fs");
const path = require("path");

let cachedSafeTempDir = null;
let cachedPrivateTempDir = null;

// A real directory (not a link), owned by this user, that no other account can open.
function isPrivateDir(dir) {
  try {
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
  } catch {
    return false;
  }
}

// Our own directory that only lost its 0700 (an old build, a umask, a chmod): tighten it.
// One other accounts could write to is never trusted, since anything may be inside it.
function tightenOwnDir(dir) {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0) {
      return false;
    }
    fs.chmodSync(dir, 0o700);
    return isPrivateDir(dir);
  } catch {
    return false;
  }
}

// On Linux os.tmpdir() is /tmp, which every account can list, and what gets staged here
// is the user's audio, written by FFmpeg and others with the default mode. Hand out a
// directory only this user can open instead. A temp dir that is already per-user
// (macOS) is used as it is.
function privateDirIn(systemTemp) {
  // Checked on every call: temp cleaners remove directories left idle for days.
  if (
    cachedPrivateTempDir &&
    path.dirname(cachedPrivateTempDir) === systemTemp &&
    isPrivateDir(cachedPrivateTempDir)
  ) {
    return cachedPrivateTempDir;
  }
  if (isPrivateDir(systemTemp)) return systemTemp;

  try {
    const named = path.join(systemTemp, `openwhispr-${process.getuid()}`);
    try {
      fs.mkdirSync(named, { mode: 0o700 });
    } catch {
      // Already there; whether it is ours is checked below.
    }
    // The name is guessable: if another account took it, use a random one.
    cachedPrivateTempDir =
      isPrivateDir(named) || tightenOwnDir(named)
        ? named
        : fs.mkdtempSync(path.join(systemTemp, "openwhispr-"));
    return cachedPrivateTempDir;
  } catch {
    // The temp dir takes no new directory at all, so it takes no new files either.
    return systemTemp;
  }
}

// The temp dir for the user's own scratch files: on macOS and Linux a directory only
// this user can open (see privateDirIn), on Windows the user's own TEMP.
function getUserTempDir() {
  const systemTemp = os.tmpdir();
  return process.platform === "win32" ? systemTemp : privateDirIn(systemTemp);
}

// Returns a temp directory for staging audio and other scratch files.
// macOS/Linux: the same private directory as getUserTempDir.
// Windows: falls back to ProgramData when TEMP contains spaces or non-ASCII characters,
// as many native binaries (whisper-server, ffmpeg) don't handle these paths correctly.
function getSafeTempDir() {
  if (process.platform !== "win32") return getUserTempDir();

  if (cachedSafeTempDir) return cachedSafeTempDir;

  const systemTemp = os.tmpdir();

  // On Windows, check for problematic characters: non-ASCII or spaces
  const hasProblematicChars = !/^[\x21-\x7E]*$/.test(systemTemp);
  if (!hasProblematicChars) {
    cachedSafeTempDir = systemTemp;
    return systemTemp;
  }

  const fallbackBase = process.env.ProgramData || "C:\\ProgramData";
  const fallback = path.join(fallbackBase, "OpenWhispr", "temp");

  try {
    fs.mkdirSync(fallback, { recursive: true });
    cachedSafeTempDir = fallback;
    return fallback;
  } catch {
    const rootFallback = path.join(process.env.SystemDrive || "C:", "OpenWhispr", "temp");
    try {
      fs.mkdirSync(rootFallback, { recursive: true });
      cachedSafeTempDir = rootFallback;
      return rootFallback;
    } catch {
      cachedSafeTempDir = systemTemp;
      return systemTemp;
    }
  }
}

module.exports = { getSafeTempDir, getUserTempDir };
