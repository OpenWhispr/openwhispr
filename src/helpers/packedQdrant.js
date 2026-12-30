const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createZstdDecompress } = require("node:zlib");
const { verifyPrivateDir } = require("./safeTempDir");

// The digest lives in the signed app, never next to the writable cache.
// Recheck even on restarts. Read asynchronously to keep the main thread free.
async function matches(file, digest, mode) {
  const stat = await fs.promises.lstat(file).catch((err) => {
    if (err.code !== "ENOENT") throw err;
  });
  if (!stat?.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== mode)
    return false;
  const hash = createHash("sha256");
  await pipeline(
    fs.createReadStream(file, {
      highWaterMark: 1024 * 1024,
      flags: fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY,
    }),
    hash
  );
  return hash.digest("hex") === digest;
}

async function unpackQdrant(bundlePath, cacheDir) {
  const digest = (await fs.promises.readFile(`${bundlePath}.sha256`, "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid bundled Qdrant checksum");
  await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  if (!verifyPrivateDir(cacheDir)) throw new Error("Qdrant cache must be private");
  const binary = path.join(cacheDir, path.basename(bundlePath));
  if (await matches(binary, digest, 0o700)) return binary;

  const temp = `${binary}.${randomUUID()}.tmp`;
  try {
    await pipeline(
      fs.createReadStream(`${bundlePath}.zst`, { highWaterMark: 1024 * 1024 }),
      createZstdDecompress({ chunkSize: 512 * 1024 }),
      fs.createWriteStream(temp, { flags: "wx", mode: 0o600 })
    );
    if (!(await matches(temp, digest, 0o600))) throw new Error("Bundled Qdrant checksum mismatch");
    await fs.promises.chmod(temp, 0o700);
    await fs.promises.rename(temp, binary);
    return binary;
  } finally {
    await fs.promises.rm(temp, { force: true });
  }
}

module.exports = { unpackQdrant };
