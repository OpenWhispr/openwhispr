const { execFile } = require("child_process");
const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const { downloadFile, verifyFileSha256, fetchJson } = require("./downloadUtils");
const { getCoreMlModelDir } = require("./parakeetCoreMlCatalog");
const debugLogger = require("./debugLogger");

const HUGGINGFACE_BASE_URL = "https://huggingface.co";

function createAbortError() {
  return Object.assign(new Error("Download cancelled"), { isAbort: true });
}

function toNativeAbortSignal(signal) {
  if (!signal) return undefined;
  if (signal instanceof AbortSignal) return signal;
  if (signal.nativeSignal instanceof AbortSignal) return signal.nativeSignal;
  return undefined;
}

async function fetchTreeJson(url, fetchOptions, signal) {
  try {
    return await fetchJson(url, fetchOptions);
  } catch (err) {
    throw signal?.aborted ? createAbortError() : err;
  }
}

function runUnzip(zipPath, destDir, signal) {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  const abortSignal = toNativeAbortSignal(signal);
  const options = abortSignal ? { signal: abortSignal } : {};
  return new Promise((resolve, reject) => {
    const child = execFile("ditto", ["-x", "-k", zipPath, destDir], options, (err) => {
      if (err) reject(signal?.aborted ? createAbortError() : err);
      else resolve();
    });
    child?.on?.("error", (err) => {
      reject(signal?.aborted ? createAbortError() : err);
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
  if (signal?.aborted) {
    throw createAbortError();
  }
  const abortSignal = toNativeAbortSignal(signal);
  const fetchOptions = abortSignal ? { signal: abortSignal } : {};
  const files = [];
  const rootEntries = await fetchTreeJson(
    `${HUGGINGFACE_BASE_URL}/api/models/${hfRepo}/tree/main`,
    fetchOptions,
    signal
  );
  if (!Array.isArray(rootEntries)) {
    throw new Error(`Unexpected HuggingFace listing for ${hfRepo}`);
  }
  const rootByPath = new Map(rootEntries.map((item) => [item.path, item]));

  for (const entry of requiredEntries) {
    if (signal?.aborted) {
      throw createAbortError();
    }
    const rootItem = rootByPath.get(entry);
    if (!rootItem) {
      throw new Error(`Required CoreML entry "${entry}" missing from ${hfRepo}`);
    }
    if (rootItem.type === "file") {
      assertSafeRelativePath(rootItem.path);
      files.push({ path: rootItem.path, size: Number(rootItem.size) || 0 });
    } else if (rootItem.type === "directory") {
      const subItems = await fetchTreeJson(
        `${HUGGINGFACE_BASE_URL}/api/models/${hfRepo}/tree/main/${encodeURIComponent(entry)}?recursive=true`,
        fetchOptions,
        signal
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

async function downloadZipCoreMl({ modelName, modelDir, spec, signal, onProgress }) {
  const coreMlDir = getCoreMlModelDir(modelDir);
  const stagingDir = path.join(modelDir, ".coreml-staging");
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
      throw createAbortError();
    }

    await fsPromises.mkdir(stagingDir, { recursive: true });
    await runUnzip(zipPath, stagingDir, signal);
    if (signal?.aborted) {
      throw createAbortError();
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

    await fsPromises.rm(coreMlDir, { recursive: true, force: true });
    await fsPromises.rename(extractedRoot, coreMlDir);
    debugLogger.info("Installed CoreML zip bundle", { modelName, coreMlDir });
    return coreMlDir;
  } finally {
    await fsPromises.unlink(zipPath).catch(() => {});
    await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function downloadHfTreeCoreMl({ modelName, modelDir, spec, signal, onProgress }) {
  const coreMlDir = getCoreMlModelDir(modelDir);
  const stagingDir = path.join(modelDir, ".coreml-staging");

  await fsPromises.mkdir(modelDir, { recursive: true });
  await fsPromises.rm(stagingDir, { recursive: true, force: true });
  await fsPromises.mkdir(stagingDir, { recursive: true });

  try {
    const files = await listHfFilesForEntries(spec.hfRepo, spec.requiredEntries, signal);
    const totalBytes = files.reduce((sum, f) => sum + f.size, 0) || spec.expectedSizeBytes;
    let completedBytes = 0;

    for (const file of files) {
      if (signal?.aborted) {
        throw createAbortError();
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
      throw createAbortError();
    }

    const missing = spec.requiredEntries.filter(
      (entry) => !fs.existsSync(path.join(stagingDir, entry))
    );
    if (missing.length > 0) {
      throw new Error(
        `CoreML download for ${modelName} is missing required files: ${missing.join(", ")}`
      );
    }

    await fsPromises.rm(coreMlDir, { recursive: true, force: true });
    await fsPromises.rename(stagingDir, coreMlDir);
    debugLogger.info("Installed CoreML HF bundle", { modelName, coreMlDir, files: files.length });
    return coreMlDir;
  } catch (error) {
    await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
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
};
