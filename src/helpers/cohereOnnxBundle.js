const crypto = require("node:crypto");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");
const zlib = require("node:zlib");

const {
  MAX_MANIFEST_BYTES,
  files,
  parseCohereOnnxManifest,
} = require("../../model-registry/lib/cohereOnnxManifest.cjs");
const { renameWithRetry } = require("./renameWithRetry");

function stagingPath(target) {
  return path.join(path.dirname(target), `temp-extract-${path.basename(target)}-bundle`);
}

async function discardStaging(target) {
  const staging = stagingPath(target);
  await fsp.rm(staging, { recursive: true, force: true });
  await fsp.rm(`${staging}.old`, { recursive: true, force: true });
}

async function stagedBytes(target) {
  let total = 0;
  const walk = async (dir) => {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(entryPath);
      else total += (await fsp.stat(entryPath).catch(() => null))?.size || 0;
    }
  };
  await walk(stagingPath(target));
  return total;
}

const cancelled = () => Object.assign(new Error("Download cancelled"), { isAbort: true });

async function exists(file) {
  return !!(await fsp.stat(file).catch(() => null));
}

async function keptFileIsValid(file, sha256, verify, signal) {
  if (!(await exists(file))) return false;
  try {
    await verify(file, sha256, signal);
    return true;
  } catch (error) {
    if (error.isAbort) throw error;
    await fsp.rm(file, { force: true });
    return false;
  }
}

// Reverses byte-shuffle-gzip-v1's 4-plane byte shuffle on a single block.
function deinterleaveBlock(buf, length) {
  const out = Buffer.allocUnsafe(length);
  const plane = length >> 2;
  const aligned = plane << 2;
  for (let i = 0; i < plane; i++) {
    const base = i << 2;
    out[base] = buf[i];
    out[base + 1] = buf[plane + i];
    out[base + 2] = buf[2 * plane + i];
    out[base + 3] = buf[3 * plane + i];
  }
  for (let i = aligned; i < length; i++) {
    out[i] = buf[i];
  }
  return out;
}

async function unpackAssetFile(sourcePath, targetPath, entry, blockBytes, signal) {
  await fsp.mkdir(path.dirname(targetPath), { recursive: true });
  const tempTarget = `${targetPath}.unpack.tmp`;
  const hash = crypto.createHash("sha256");
  const out = fs.createWriteStream(tempTarget);
  const input = fs.createReadStream(sourcePath);
  const gunzip = zlib.createGunzip();
  input.pipe(gunzip);

  let pending = Buffer.alloc(0);
  let totalWritten = 0;

  const writeChunk = async (chunk) => {
    hash.update(chunk);
    totalWritten += chunk.length;
    if (totalWritten > entry.bytes) {
      throw new Error(`Oversized packed file: ${entry.asset}`);
    }
    if (!out.write(chunk)) {
      await new Promise((resolve, reject) => {
        out.once("drain", resolve);
        out.once("error", reject);
      });
    }
  };

  try {
    for await (const chunk of gunzip) {
      if (signal?.aborted) throw cancelled();
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= blockBytes) {
        const block = pending.subarray(0, blockBytes);
        pending = pending.subarray(blockBytes);
        await writeChunk(deinterleaveBlock(block, blockBytes));
      }
    }
    if (pending.length > 0) {
      await writeChunk(deinterleaveBlock(pending, pending.length));
    }
    await new Promise((resolve, reject) => {
      out.once("finish", resolve);
      out.once("error", reject);
      out.end();
    });
  } catch (error) {
    input.destroy();
    gunzip.destroy();
    out.destroy();
    await fsp.rm(tempTarget, { force: true }).catch(() => {});
    throw error;
  }

  const digest = hash.digest("hex");
  if (totalWritten !== entry.bytes || digest !== entry.sha256) {
    await fsp.rm(tempTarget, { force: true }).catch(() => {});
    throw new Error(`Restored file checksum mismatch: ${entry.name}`);
  }
  renameWithRetry(tempTarget, targetPath);
}

async function publish(staging, target) {
  if (!(await exists(target))) return renameWithRetry(staging, target);
  const old = `${staging}.old`;
  await fsp.rm(old, { recursive: true, force: true });
  renameWithRetry(target, old);
  try {
    renameWithRetry(staging, target);
  } catch (installError) {
    try {
      renameWithRetry(old, target);
    } catch {}
    throw installError;
  }
  await fsp.rm(old, { recursive: true, force: true }).catch(() => {});
}

// Downloads, verifies, and unpacks the Cohere ONNX bundle in an isolated staging
// directory before publishing it atomically. Resumes across interrupted attempts
// using already-restored verified files.
async function installBundle(
  config,
  target,
  { download, signal, onProgress, beforePublish, verify = defaultVerify }
) {
  const staging = stagingPath(target);
  await fsp.mkdir(staging, { recursive: true });

  const manifestPath = path.join(staging, "manifest.json");
  const manifestKept = await exists(manifestPath);
  if (!(await keptFileIsValid(manifestPath, config.sha256, verify, signal))) {
    if (manifestKept) {
      await discardStaging(target);
      await fsp.mkdir(staging, { recursive: true });
    }
    await download(config.url, manifestPath, { expectedSha256: config.sha256, signal });
  }
  if ((await fsp.stat(manifestPath)).size > MAX_MANIFEST_BYTES) {
    throw new Error("Oversized Cohere ONNX manifest");
  }
  const { manifest, entries } = parseCohereOnnxManifest(await fsp.readFile(manifestPath, "utf8"));

  let done = 0;
  for (const entry of entries) {
    if (signal?.aborted) throw cancelled();
    const restoredPath = path.join(staging, entry.name);
    await fsp.mkdir(path.dirname(restoredPath), { recursive: true });

    if (!(await keptFileIsValid(restoredPath, entry.sha256, verify, signal))) {
      const assetUrl = new URL(entry.asset, config.url).href;
      if (entry.encoding === "raw") {
        await download(assetUrl, restoredPath, {
          expectedSha256: entry.sha256,
          signal,
          onProgress: (bytes) => onProgress?.(done + bytes, config.size),
        });
      } else {
        const packedPath = path.join(staging, `${entry.asset}.packed`);
        await fsp.mkdir(path.dirname(packedPath), { recursive: true });
        try {
          if (!(await keptFileIsValid(packedPath, entry.assetSha256, verify, signal))) {
            await download(assetUrl, packedPath, {
              expectedSha256: entry.assetSha256,
              signal,
              onProgress: (bytes) => onProgress?.(done + bytes, config.size),
            });
          }
          await unpackAssetFile(
            packedPath,
            restoredPath,
            entry,
            manifest.storage_block_bytes,
            signal
          );
        } finally {
          await fsp.rm(packedPath, { force: true }).catch(() => {});
        }
      }
    }
    done += entry.assetBytes;
    onProgress?.(done, config.size);
  }

  if (done !== config.size) {
    await discardStaging(target);
    throw new Error("Cohere ONNX bundle size mismatch");
  }
  if (signal?.aborted) throw cancelled();
  beforePublish?.();
  await publish(staging, target);
}

function defaultVerify(file, sha256, signal) {
  return require("./downloadUtils").verifyFileSha256(file, sha256, signal);
}

module.exports = {
  files,
  deinterleaveBlock,
  unpackAssetFile,
  installBundle,
  discardStaging,
  stagedBytes,
  stagingPath,
};
