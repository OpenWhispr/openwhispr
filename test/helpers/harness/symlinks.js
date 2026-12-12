const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Windows creates a symbolic link only with admin rights or Developer Mode, but a
// directory junction needs neither, and lstat reports both as links.
const dirLinkType = process.platform === "win32" ? "junction" : "dir";

function canCreateSymlinks() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-symlink-probe-"));
  try {
    fs.symlinkSync(path.join(dir, "missing"), path.join(dir, "link"), "file");
    return true;
  } catch (error) {
    if (error.code === "EPERM") return false;
    throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// For tests that need a file link or a relative one, which a junction can't be.
const needsSymlinks = {
  skip: !canCreateSymlinks() && "creating symbolic links needs admin rights or Developer Mode",
};

module.exports = { dirLinkType, needsSymlinks };
