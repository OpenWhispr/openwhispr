const path = require("path");
const { promises: fsPromises } = require("fs");

// An archive can leave read-only directories behind, which a plain recursive rm
// can't empty. Give every directory (never a link's target) its owner's rights back.
async function makeTreeRemovable(dir) {
  let stat;
  try {
    stat = await fsPromises.lstat(dir);
  } catch {
    return;
  }
  if (!stat.isDirectory()) return;
  await fsPromises.chmod(dir, 0o700).catch(() => {});
  let entries;
  try {
    entries = await fsPromises.readdir(dir);
  } catch {
    return;
  }
  for (const entry of entries) await makeTreeRemovable(path.join(dir, entry));
}

async function pathExists(target) {
  try {
    await fsPromises.lstat(target);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

// Same retries as GpuBinaryManager.delete(): on Windows, antivirus can hold a file
// it is scanning for a moment.
const RM_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };

// Removes an extraction directory and everything in it, or throws. Unpacking over
// what an earlier attempt left behind lets system tar follow a link from that
// attempt out of the directory.
async function removeExtractDir(dir) {
  try {
    await fsPromises.rm(dir, RM_OPTIONS);
  } catch {
    // Retried below once the tree is writable.
  }
  if (!(await pathExists(dir))) return;
  await makeTreeRemovable(dir);
  await fsPromises.rm(dir, RM_OPTIONS);
  if (await pathExists(dir)) throw new Error(`Could not remove ${dir}`);
}

// An empty directory to unpack into: whatever was at the path is removed first, and
// the directory is created anew (not recursively), so nothing can be reused.
async function resetExtractDir(dir) {
  await removeExtractDir(dir);
  await fsPromises.mkdir(dir);
}

function createExtractDir(root) {
  return fsPromises.mkdtemp(path.join(root, "openwhispr-extract-"));
}

// Extraction folders left by a quit or crash, once untouched for a day, including
// older builds' `temp-extract-XXXXXX` ones.
async function cleanupAbandonedExtractDirs(root) {
  const entries = await fsPromises.readdir(root).catch(() => []);
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of entries) {
    if (!/^(?:openwhispr|temp)-extract-[a-zA-Z0-9]{6}$/.test(entry)) continue;
    const dir = path.join(root, entry);
    try {
      const stat = await fsPromises.lstat(dir);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
      if (stat.mtimeMs >= cutoff) continue;
      const files = await fsPromises.readdir(dir);
      const stats = await Promise.all(files.map((name) => fsPromises.lstat(path.join(dir, name))));
      if (stats.some((file) => file.mtimeMs >= cutoff)) continue;
      await removeExtractDir(dir);
    } catch {
      // Another download may have cleaned it up, or a file may still be locked.
    }
  }
}

module.exports = {
  removeExtractDir,
  resetExtractDir,
  createExtractDir,
  cleanupAbandonedExtractDirs,
};
