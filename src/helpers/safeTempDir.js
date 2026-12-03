const os = require("os");
const fs = require("fs");
const path = require("path");

let cachedSafeTempDir = null;
let cachedPrivateTempDir = null;

// Require a real directory that only this user can list, write and enter.
function verifyPrivateDir(dir, repair = false) {
  try {
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.uid !== process.getuid()) return false;
    if ((stat.mode & 0o777) === 0o700) return true;

    // Repair only our own scratch directories, never the system temp directory
    // or one that other accounts could write to.
    if (!repair || (stat.mode & 0o022) !== 0) return false;
    fs.chmodSync(dir, 0o700);
    return verifyPrivateDir(dir);
  } catch {
    return false;
  }
}

function privateDirName() {
  return `openwhispr-${process.getuid()}`;
}

// Find previous runs' scratch directories for the startup sweep, including
// older mkdtemp names that lacked the uid. Enumeration never changes permissions.
function getPrivateTempDirs(systemTemp) {
  if (process.platform === "win32") return [];
  const name = privateDirName();
  const randomName = new RegExp(`^(?:${name}|openwhispr)-[a-zA-Z0-9]{6}$`);
  try {
    return fs
      .readdirSync(systemTemp)
      .filter((entry) => entry === name || randomName.test(entry))
      .map((entry) => path.join(systemTemp, entry))
      .filter((dir) => verifyPrivateDir(dir));
  } catch {
    return [];
  }
}

// On Linux os.tmpdir() is often shared. A directory that is already per-user
// (macOS) is used as it is.
function privateDirIn(systemTemp) {
  // Revalidate on every call, but keep a usable fallback for the entire job.
  if (
    cachedPrivateTempDir &&
    path.dirname(cachedPrivateTempDir) === systemTemp &&
    verifyPrivateDir(cachedPrivateTempDir, true)
  ) {
    return cachedPrivateTempDir;
  }
  if (verifyPrivateDir(systemTemp)) return systemTemp;

  const named = path.join(systemTemp, privateDirName());
  try {
    fs.mkdirSync(named, { mode: 0o700 });
  } catch {
    // The named directory may already exist.
  }

  let dir = named;
  if (!verifyPrivateDir(dir, true)) {
    dir = fs.mkdtempSync(`${named}-`);
    if (!verifyPrivateDir(dir, true)) {
      throw new Error("Could not create a private temporary directory.");
    }
  }
  cachedPrivateTempDir = dir;
  return dir;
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

module.exports = { getSafeTempDir, getUserTempDir, getPrivateTempDirs, verifyPrivateDir };
