const os = require("os");
const fs = require("fs");
const path = require("path");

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
  return `localwhispr-${process.getuid()}`;
}

// Find previous runs' scratch directories for the startup sweep. Enumeration
// never changes permissions.
function getPrivateTempDirs(systemTemp) {
  const name = privateDirName();
  const randomName = new RegExp(`^${name}-[a-zA-Z0-9]{6}$`);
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

// macOS's os.tmpdir() is already per-user and is used as it is; a shared one
// (TMPDIR pointed elsewhere) gets a private subdirectory.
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
      try {
        fs.rmdirSync(dir);
      } catch {}
      throw new Error("Could not create a private temporary directory.");
    }
  }
  cachedPrivateTempDir = dir;
  return dir;
}

// The temp dir for the user's own scratch files: a directory only this user
// can open (see privateDirIn).
function getUserTempDir() {
  return privateDirIn(os.tmpdir());
}

// Returns a temp directory for staging audio and other scratch files.
function getSafeTempDir() {
  return getUserTempDir();
}

module.exports = { getSafeTempDir, getUserTempDir, getPrivateTempDirs, verifyPrivateDir };
