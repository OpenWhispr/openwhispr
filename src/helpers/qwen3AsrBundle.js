const fs = require("node:fs/promises");
const path = require("node:path");

const {
  MAX_MANIFEST_BYTES,
  files,
  parseChecksums,
} = require("../../model-registry/lib/qwen3AsrManifest.cjs");
const { renameWithRetry } = require("./renameWithRetry");

function decoderArgs(dir) {
  return [
    "--feat-dim=128",
    "--max-batch-size=1",
    `--qwen3-asr-conv-frontend=${path.join(dir, "conv_frontend.onnx")}`,
    `--qwen3-asr-encoder=${path.join(dir, "encoder.int8.onnx")}`,
    `--qwen3-asr-decoder=${path.join(dir, "decoder.int8.onnx")}`,
    `--qwen3-asr-tokenizer=${path.join(dir, "tokenizer")}`,
    // sherpa's default of 128 can cut off a segment dense with digits (one token
    // each) with only a log line. Decoding still stops at the KV cache's length.
    "--qwen3-asr-max-new-tokens=256",
  ];
}

// One fixed folder per model, so a download cut short by a quit or a failed
// file picks up where it stopped: verified files are kept and the partial one
// resumes from its .tmp. The startup sweep drops a folder left for a day.
function stagingPath(target) {
  return path.join(path.dirname(target), `temp-extract-${path.basename(target)}-bundle`);
}

async function discardStaging(target) {
  const staging = stagingPath(target);
  await fs.rm(staging, { recursive: true, force: true });
  await fs.rm(`${staging}.old`, { recursive: true, force: true });
}

// Bytes already on disk for this bundle, which a resumed download won't need again.
async function stagedBytes(target) {
  let total = 0;
  const walk = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const entryPath = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(entryPath);
      else total += (await fs.stat(entryPath).catch(() => null))?.size || 0;
    }
  };
  await walk(stagingPath(target));
  return total;
}

const cancelled = () => Object.assign(new Error("Download cancelled"), { isAbort: true });

async function exists(file) {
  return !!(await fs.stat(file).catch(() => null));
}

// A file kept from an earlier attempt counts only once its hash checks out.
async function keptFileIsValid(file, sha256, verify, signal) {
  if (!(await exists(file))) return false;
  try {
    await verify(file, sha256, signal);
    return true;
  } catch (error) {
    if (error.isAbort) throw error;
    await fs.rm(file, { force: true });
    return false;
  }
}

async function publish(staging, target) {
  // Windows refuses a rename for a moment while antivirus scans the new files.
  if (!(await exists(target))) return renameWithRetry(staging, target);
  // The manager already returned for a complete installation. Replace only a
  // broken model directory, after every byte of its replacement is verified.
  const old = `${staging}.old`;
  await fs.rm(old, { recursive: true, force: true });
  renameWithRetry(target, old);
  try {
    renameWithRetry(staging, target);
  } catch (installError) {
    try {
      renameWithRetry(old, target);
    } catch {}
    throw installError;
  }
  await fs.rm(old, { recursive: true, force: true }).catch(() => {});
}

// Downloads and verifies every file before the model folder appears. A failed
// attempt keeps what it verified for the next one; the caller discards it when
// the user cancels (discardStaging).
async function installBundle(
  config,
  target,
  { download, signal, onProgress, beforePublish, verify = defaultVerify }
) {
  const staging = stagingPath(target);
  await fs.mkdir(path.join(staging, "tokenizer"), { recursive: true });

  const manifest = path.join(staging, "SHA256SUMS");
  const manifestKept = await exists(manifest);
  if (!(await keptFileIsValid(manifest, config.sha256, verify, signal))) {
    // Another bundle was staged here: its partial files can't be resumed.
    if (manifestKept) {
      await discardStaging(target);
      await fs.mkdir(path.join(staging, "tokenizer"), { recursive: true });
    }
    await download(config.url, manifest, { expectedSha256: config.sha256, signal });
  }
  if ((await fs.stat(manifest)).size > MAX_MANIFEST_BYTES)
    throw new Error("Oversized Qwen3 ASR manifest");
  const entries = parseChecksums(await fs.readFile(manifest, "utf8"));

  let done = 0;
  for (const { name, sha256 } of entries) {
    if (signal.aborted) throw cancelled();
    const file = path.join(staging, name);
    if (!(await keptFileIsValid(file, sha256, verify, signal))) {
      await download(new URL(name, config.url).href, file, {
        expectedSha256: sha256,
        signal,
        onProgress: (bytes) => onProgress(done + bytes, config.size),
      });
    }
    done += (await fs.stat(file)).size;
    onProgress(done, config.size);
  }
  if (done !== config.size) {
    // Every file matched its manifest hash, so the catalog's size is what's wrong.
    await discardStaging(target);
    throw new Error("Qwen3 ASR bundle size mismatch");
  }
  if (signal.aborted) throw cancelled();
  beforePublish();
  // A publish that still fails leaves the verified files for the next attempt.
  await publish(staging, target);
}

function defaultVerify(file, sha256, signal) {
  return require("./downloadUtils").verifyFileSha256(file, sha256, signal);
}

module.exports = {
  files,
  parseChecksums,
  decoderArgs,
  installBundle,
  discardStaging,
  stagedBytes,
  stagingPath,
};
