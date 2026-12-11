const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");

function getWritableConfigTarget(filePath, { ensureDir = false } = {}) {
  let entry;
  try {
    entry = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }

  // Resolve existing symlinks so atomic rename updates the dotfile target
  // rather than replacing a user's symlink with a regular file.
  const target = entry ? fs.realpathSync(filePath) : filePath;
  const dir = path.dirname(target);
  if (ensureDir) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const metadata = entry ? fs.statSync(target) : null;
  if (metadata && (!metadata.isFile() || metadata.nlink > 1)) {
    throw Object.assign(
      new Error(`Cannot atomically replace non-regular or hard-linked config: ${filePath}`),
      { code: "EACCES" }
    );
  }
  if (metadata) fs.accessSync(target, fs.constants.W_OK);
  fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
  return { target, metadata };
}

function writeConfigAtomically(filePath, content, options = {}) {
  const { target, metadata } = getWritableConfigTarget(filePath, options);
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${randomUUID()}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, content, "utf8");
    if (metadata) {
      const current = fs.fstatSync(fd);
      if (current.uid !== metadata.uid || current.gid !== metadata.gid) {
        fs.fchownSync(fd, metadata.uid, metadata.gid);
      }
    }
    fs.fchmodSync(fd, metadata ? metadata.mode & 0o7777 : 0o666 & ~process.umask());
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, target);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    try {
      fs.unlinkSync(temp);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

module.exports = {
  getWritableConfigTarget,
  writeConfigAtomically,
};
