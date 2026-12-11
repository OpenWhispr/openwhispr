const { execFile } = require("child_process");
const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const { downloadFile, verifyFileSha256, fetchJson } = require("./downloadUtils");
const { getCoreMlModelDir, INSTALL_RECEIPT_FILE } = require("./parakeetCoreMlCatalog");
const debugLogger = require("./debugLogger");

const HUGGINGFACE_BASE_URL = "https://huggingface.co";

async function swapDirectoryAtomically(stagedDir, targetDir, backupDir) {
  await fsPromises.rm(backupDir, { recursive: true, force: true });
  const hadExisting = fs.existsSync(targetDir);
  if (hadExisting) {
    await fsPromises.rename(targetDir, backupDir);
  }
  try {
    await fsPromises.rename(stagedDir, targetDir);
  } catch (error) {
    if (hadExisting && !fs.existsSync(targetDir) && fs.existsSync(backupDir)) {
      await fsPromises.rename(backupDir, targetDir).catch(() => {});
    }
    throw error;
  }
  await fsPromises.rm(backupDir, { recursive: true, force: true }).catch(() => {});
}

function runUnzip(zipPath, destDir, signal) {
  return new Promise((resolve, reject) => {
    execFile("ditto", ["-x", "-k", zipPath, destDir], { signal: signal?.nativeSignal }, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

function assertSafeRelativePath(relPath) {
  if (
    !relPath ||
    path.isAbsolute(relPath) ||
    relPath.split(/[\\/]/).some((part) => part === ".." || part === "")
  ) {
    throw new Error(`Unsafe archive or remote file path: ${relPath}`);
  }
}

async function listHfFilesForEntries(hfRepo, requiredEntries, signal) {
  const files = [];
  const rootEntries = await fetchJson(`${HUGGINGFACE_BASE_URL}/api/models/${hfRepo}/tree/main`, {
    signal: signal?.nativeSignal,
  });
  if (!Array.isArray(rootEntries)) {
    throw new Error(`Unexpected HuggingFace listing for ${hfRepo}`);
  }
  const rootByPath = new Map(rootEntries.map((item) => [item.path, item]));

  for (const entry of requiredEntries) {
    const rootItem = rootByPath.get(entry);
    if (!rootItem) {
      throw new Error(`Required CoreML entry "${entry}" missing from ${hfRepo}`);
    }
    if (rootItem.type === "file") {
      assertSafeRelativePath(rootItem.path);
      files.push({ path: rootItem.path, size: Number(rootItem.size) || 0 });
    } else if (rootItem.type === "directory") {
      const subItems = await fetchJson(
        `${HUGGINGFACE_BASE_URL}/api/models/${hfRepo}/tree/main/${encodeURIComponent(entry)}?recursive=true`,
        { signal: signal?.nativeSignal }
      );
      if (!Array.isArray(subItems)) {
        throw new Error(`Unexpected HuggingFace subtree listing for ${hfRepo}/${entry}`);
      }
      for (const item of subItems) {
        if (item.type === "file") {
          assertSafeRelativePath(item.path);
          files.push({ path: item.path, size: Number(item.size) || 0 });
        }
      }
    }
  }
  return files;
}

async function downloadZipCoreMl({
  modelName,
  modelDir,
  spec,
  signal,
  onProgress,
  beforeActivate,
}) {
  const coreMlDir = getCoreMlModelDir(modelDir);
  const stagingDir = path.join(modelDir, ".coreml-staging");
  const backupDir = path.join(modelDir, ".coreml-previous");
  const zipPath = path.join(modelDir, `${modelName}-coreml.zip`);

  await fsPromises.mkdir(modelDir, { recursive: true });
  await fsPromises.rm(stagingDir, { recursive: true, force: true });

  try {
    await downloadFile(spec.archiveUrl, zipPath, {
      expectedSize: spec.expectedSizeBytes,
      signal,
      onProgress: (downloadedBytes, totalBytes) => {
        onProgress?.(downloadedBytes, totalBytes || spec.expectedSizeBytes);
      },
    });

    if (spec.sha256) {
      await verifyFileSha256(zipPath, spec.sha256, signal);
    }
    if (signal?.aborted) {
      throw Object.assign(new Error("Download cancelled"), { isAbort: true });
    }

    await fsPromises.mkdir(stagingDir, { recursive: true });
    await runUnzip(zipPath, stagingDir, signal);
    if (signal?.aborted) {
      throw Object.assign(new Error("Download cancelled"), { isAbort: true });
    }

    const extractedRoot = spec.archiveRoot ? path.join(stagingDir, spec.archiveRoot) : stagingDir;
    const missing = spec.requiredEntries.filter(
      (entry) => !fs.existsSync(path.join(extractedRoot, entry))
    );
    if (missing.length > 0) {
      throw new Error(
        `CoreML archive for ${modelName} is missing required files: ${missing.join(", ")}`
      );
    }

    if (spec.sha256) {
      await fsPromises.writeFile(
        path.join(extractedRoot, INSTALL_RECEIPT_FILE),
        JSON.stringify({ sha256: spec.sha256 }) + "\n"
      );
    }

    await beforeActivate?.();
    if (signal?.aborted) {
      throw Object.assign(new Error("Download cancelled"), { isAbort: true });
    }

    await swapDirectoryAtomically(extractedRoot, coreMlDir, backupDir);
    debugLogger.info("Installed CoreML zip bundle", { modelName, coreMlDir });
    return coreMlDir;
  } finally {
    await fsPromises.unlink(zipPath).catch(() => {});
    await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    await fsPromises.rm(backupDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function downloadHfTreeCoreMl({
  modelName,
  modelDir,
  spec,
  signal,
  onProgress,
  beforeActivate,
}) {
  const coreMlDir = getCoreMlModelDir(modelDir);
  const stagingDir = path.join(modelDir, ".coreml-staging");
  const backupDir = path.join(modelDir, ".coreml-previous");

  await fsPromises.mkdir(modelDir, { recursive: true });
  await fsPromises.rm(stagingDir, { recursive: true, force: true });
  await fsPromises.mkdir(stagingDir, { recursive: true });

  try {
    const files = await listHfFilesForEntries(spec.hfRepo, spec.requiredEntries, signal);
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0) || spec.expectedSizeBytes;
    let completedBytes = 0;

    for (const file of files) {
      if (signal?.aborted) {
        throw Object.assign(new Error("Download cancelled"), { isAbort: true });
      }
      const destPath = path.join(stagingDir, file.path);
      await fsPromises.mkdir(path.dirname(destPath), { recursive: true });
      const url = `${HUGGINGFACE_BASE_URL}/${spec.hfRepo}/resolve/main/${file.path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;

      await downloadFile(url, destPath, {
        expectedSize: file.size,
        signal,
        onProgress: (fileDownloaded) => {
          onProgress?.(completedBytes + fileDownloaded, totalBytes);
        },
      });
      completedBytes += file.size;
      onProgress?.(completedBytes, totalBytes);
    }

    if (signal?.aborted) {
      throw Object.assign(new Error("Download cancelled"), { isAbort: true });
    }

    const missing = spec.requiredEntries.filter(
      (entry) => !fs.existsSync(path.join(stagingDir, entry))
    );
    if (missing.length > 0) {
      throw new Error(
        `CoreML download for ${modelName} is missing required files: ${missing.join(", ")}`
      );
    }

    await beforeActivate?.();
    if (signal?.aborted) {
      throw Object.assign(new Error("Download cancelled"), { isAbort: true });
    }

    await swapDirectoryAtomically(stagingDir, coreMlDir, backupDir);
    debugLogger.info("Installed CoreML HF bundle", { modelName, coreMlDir, files: files.length });
    return coreMlDir;
  } catch (error) {
    await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    await fsPromises.rm(backupDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function downloadCoreMlModel(options) {
  const { spec } = options;
  if (spec.kind === "zip") {
    return downloadZipCoreMl(options);
  }
  if (spec.kind === "hf-tree") {
    return downloadHfTreeCoreMl(options);
  }
  throw new Error(`Unsupported CoreML download kind: ${spec.kind}`);
}

module.exports = {
  downloadCoreMlModel,
  listHfFilesForEntries,
  swapDirectoryAtomically,
};
