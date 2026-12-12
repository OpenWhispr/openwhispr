const fs = require("fs");
const { promises: fsPromises } = require("fs");
const { createHash } = require("crypto");
const { execFile } = require("child_process");
const path = require("path");
const debugLogger = require("./debugLogger");
const { warnGpuFallback } = require("./gpuFallbackLog");
const {
  downloadFile,
  createDownloadSignal,
  checkDiskSpace,
  cleanupStaleDownloads,
} = require("./downloadUtils");
const { renameWithRetry } = require("./renameWithRetry");

const BIN_SUBDIR = "onnx-cuda";
const PACK_VERSION = "cu13.0-cudnn9.13-v1";
const CUSTOM_BUILD_SENTINEL = ".custom-build";
const MANIFEST_FILENAME = ".pack-manifest.json";
const DISK_SPACE_MULTIPLIER = 2.5;
const DELETE_MAX_RETRIES = 5;
const DELETE_RETRY_DELAY_MS = 100;

// Shared libraries directly needed by bundled libonnxruntime_providers_cuda.so
// (verified via `readelf -d`). Only libcuda.so.1 comes from the NVIDIA driver.
const REQUIRED_LIBRARIES = Object.freeze([
  "libcudart.so.13",
  "libcublas.so.13",
  "libcublasLt.so.13",
  "libcurand.so.10",
  "libcufft.so.12",
  "libnvrtc.so.13",
  "libcudnn.so.9",
]);

// Pinned NVIDIA PyPI wheels for Linux x86_64 matching ONNX Runtime 1.24–1.27
// (CUDA 13.0 + cuDNN 9.13). Every wheel is verified against its pinned SHA-256.
const PINNED_WHEELS = Object.freeze([
  Object.freeze({
    name: "nvidia-cuda-runtime",
    version: "13.0.96",
    fileName: "nvidia_cuda_runtime-13.0.96-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
    size: 2243632,
    sha256: "7f82250d7782aa23b6cfe765ecc7db554bd3c2870c43f3d1821f1d18aebf0548",
    url: "https://files.pythonhosted.org/packages/2e/24/d1558f3b68b1d26e706813b1d10aa1d785e4698c425af8db8edc3dced472/nvidia_cuda_runtime-13.0.96-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
  }),
  Object.freeze({
    name: "nvidia-cublas",
    version: "13.1.0.3",
    fileName: "nvidia_cublas-13.1.0.3-py3-none-manylinux_2_27_x86_64.whl",
    size: 423133236,
    sha256: "ee8722c1f0145ab246bccb9e452153b5e0515fd094c3678df50b2a0888b8b171",
    url: "https://files.pythonhosted.org/packages/e7/44/423ac00af4dd95a5aeb27207e2c0d9b7118702149bf4704c3ddb55bb7429/nvidia_cublas-13.1.0.3-py3-none-manylinux_2_27_x86_64.whl",
  }),
  Object.freeze({
    name: "nvidia-curand",
    version: "10.4.0.35",
    fileName: "nvidia_curand-10.4.0.35-py3-none-manylinux_2_27_x86_64.whl",
    size: 59544258,
    sha256: "1aee33a5da6e1db083fe2b90082def8915f30f3248d5896bcec36a579d941bfc",
    url: "https://files.pythonhosted.org/packages/a5/9f/be0a41ca4a4917abf5cb9ae0daff1a6060cc5de950aec0396de9f3b52bc5/nvidia_curand-10.4.0.35-py3-none-manylinux_2_27_x86_64.whl",
  }),
  Object.freeze({
    name: "nvidia-cufft",
    version: "12.0.0.61",
    fileName: "nvidia_cufft-12.0.0.61-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
    size: 214085489,
    sha256: "6c44f692dce8fd5ffd3e3df134b6cdb9c2f72d99cf40b62c32dde45eea9ddad3",
    url: "https://files.pythonhosted.org/packages/a8/2f/7b57e29836ea8714f81e9898409196f47d772d5ddedddf1592eadb8ab743/nvidia_cufft-12.0.0.61-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl",
  }),
  Object.freeze({
    name: "nvidia-cuda-nvrtc",
    version: "13.0.88",
    fileName: "nvidia_cuda_nvrtc-13.0.88-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.whl",
    size: 90215200,
    sha256: "ad9b6d2ead2435f11cbb6868809d2adeeee302e9bb94bcf0539c7a40d80e8575",
    url: "https://files.pythonhosted.org/packages/c3/68/483a78f5e8f31b08fb1bb671559968c0ca3a065ac7acabfc7cee55214fd6/nvidia_cuda_nvrtc-13.0.88-py3-none-manylinux2010_x86_64.manylinux_2_12_x86_64.whl",
  }),
  Object.freeze({
    name: "nvidia-cudnn-cu13",
    version: "9.13.0.50",
    fileName: "nvidia_cudnn_cu13-9.13.0.50-py3-none-manylinux_2_27_x86_64.whl",
    size: 348571624,
    sha256: "2150b4850725d30653ec3e365f0732e3e2e3eb8633cf3bd2d3117628dea8b4f9",
    url: "https://files.pythonhosted.org/packages/cf/68/2712854561170b2a81bea7b6b35cc1ae264d9794c0c218986e5c685d45f7/nvidia_cudnn_cu13-9.13.0.50-py3-none-manylinux_2_27_x86_64.whl",
  }),
]);

const WHEEL_LIB_ENTRY_RE = /(?:^|\/)nvidia\/[^/]+\/lib\/([^/]+\.so(?:\.\d+)*)$/;
const SO_VERSIONED_RE = /^(lib[^/]+\.so\.\d+)\.\d+(?:\.\d+)*$/;
const SO_FILE_RE = /\.so(?:\.\d+)*$/;

function sha256File(filePath, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error("Download cancelled"), { isAbort: true }));
      return;
    }
    const hash = createHash("sha256");
    const stream = fs.createReadStream(filePath);
    const onAbort = () => {
      stream.destroy();
      reject(Object.assign(new Error("Download cancelled"), { isAbort: true }));
    };
    signal?.nativeSignal?.addEventListener("abort", onAbort, { once: true });
    const cleanup = () => signal?.nativeSignal?.removeEventListener("abort", onAbort);
    stream
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => {
        cleanup();
        resolve(hash.digest("hex"));
      })
      .on("error", (err) => {
        cleanup();
        reject(err);
      });
  });
}

function isSafeEntryPath(entryPath) {
  if (!entryPath || entryPath.startsWith("/") || entryPath.includes("\\")) return false;
  return entryPath.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function defaultGetUserData() {
  return require("electron").app.getPath("userData");
}

// Checks whether onnxruntime-node ships DirectML.dll beside onnxruntime.dll on
// Windows (both x64 and arm64 ship it in onnxruntime-node 1.24+).
function isDirectMlBundled({
  platform = process.platform,
  arch = process.arch,
  fsImpl = fs,
  resolvePkg = () => require.resolve("onnxruntime-node/package.json"),
} = {}) {
  if (platform !== "win32") return false;
  try {
    const ortRoot = path.dirname(resolvePkg());
    const candidates = [
      path.join(ortRoot, "bin", "napi-v6", "win32", arch, "DirectML.dll"),
      path.join(
        ortRoot.replace(/app\.asar(?=[\\/])/, "app.asar.unpacked"),
        "bin",
        "napi-v6",
        "win32",
        arch,
        "DirectML.dll"
      ),
    ];
    return candidates.some((candidate) => fsImpl.existsSync(candidate));
  } catch {
    return false;
  }
}

// Extract shared libraries from nvidia/*/lib/*.so* inside a Python wheel (.whl
// is a ZIP archive) directly into `stagingDir` without unpacking headers or
// Python files. Prefers native `unzip` for speed, falling back to `unzipper`.
async function extractWheelLibraries(wheelPath, stagingDir) {
  const wheelTmp = path.join(
    stagingDir,
    `.wheel-extract-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  await fsPromises.mkdir(wheelTmp, { recursive: true });
  try {
    let extractedViaSystem = false;
    try {
      await new Promise((resolve, reject) => {
        execFile(
          "unzip",
          ["-qo", wheelPath, "nvidia/*/lib/*.so*", "-d", wheelTmp],
          { maxBuffer: 10 * 1024 * 1024 },
          (err) => {
            if (err) reject(err);
            else resolve();
          }
        );
      });
      extractedViaSystem = true;
    } catch (err) {
      debugLogger.info("system unzip unavailable or failed for ONNX wheel, using JS unzipper", {
        wheel: path.basename(wheelPath),
        error: err.message,
      });
    }

    const copied = [];
    if (extractedViaSystem) {
      const walk = async (dir) => {
        const entries = await fsPromises.readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            await walk(full);
          } else if (SO_FILE_RE.test(entry.name)) {
            const dest = path.join(stagingDir, entry.name);
            if (entry.isSymbolicLink()) {
              const target = await fsPromises.readlink(full);
              const safeTarget = path.basename(target);
              await fsPromises.rm(dest, { force: true }).catch(() => {});
              await fsPromises.symlink(safeTarget, dest);
            } else {
              await fsPromises.copyFile(full, dest);
              if (process.platform !== "win32") await fsPromises.chmod(dest, 0o755);
            }
            copied.push(entry.name);
          }
        }
      };
      await walk(wheelTmp);
    } else {
      const unzipper = require("unzipper");
      const directory = await unzipper.Open.file(wheelPath);
      for (const file of directory.files) {
        if (file.type !== "File") continue;
        if (!isSafeEntryPath(file.path)) continue;
        const match = WHEEL_LIB_ENTRY_RE.exec(file.path);
        if (!match) continue;
        const libName = match[1];
        const dest = path.join(stagingDir, libName);
        await new Promise((resolve, reject) => {
          file.stream().pipe(fs.createWriteStream(dest)).on("finish", resolve).on("error", reject);
        });
        if (process.platform !== "win32") await fsPromises.chmod(dest, 0o755);
        copied.push(libName);
      }
    }
    return copied;
  } finally {
    await fsPromises.rm(wheelTmp, { recursive: true, force: true }).catch(() => {});
  }
}

// Create major-version SONAME symlinks (e.g. libcublas.so.13 -> libcublas.so.13.1.0.3)
// when a wheel ships only the patch-versioned file.
async function ensureSonameSymlinks(dir) {
  const entries = await fsPromises.readdir(dir);
  const existing = new Set(entries);
  for (const name of entries) {
    const match = SO_VERSIONED_RE.exec(name);
    if (!match) continue;
    const soname = match[1];
    if (existing.has(soname)) continue;
    await fsPromises.symlink(name, path.join(dir, soname));
    existing.add(soname);
  }
}

function getMissingRequiredLibraries(directory, requiredLibraries = REQUIRED_LIBRARIES) {
  return requiredLibraries.filter((library) => !fs.existsSync(path.join(directory, library)));
}

class OnnxCudaManager {
  constructor(options = {}) {
    this.config = {
      name: "CUDA ONNX",
      dirName: BIN_SUBDIR,
    };
    this._platform = options.platform || process.platform;
    this._arch = options.arch || process.arch;
    this._getUserData = options.getUserData || defaultGetUserData;
    this._wheels = options.wheels || PINNED_WHEELS;
    this._requiredLibraries = options.requiredLibraries || REQUIRED_LIBRARIES;
    this._downloadFile = options.downloadFile || downloadFile;
    this._extractWheel = options.extractWheel || extractWheelLibraries;
    this._checkDiskSpace = options.checkDiskSpace || checkDiskSpace;
    this._env = options.env || null;
    this._downloadSignal = null;
    this._downloading = false;
    this._lastLoggedMissing = null;
  }

  _readEnv(key) {
    return (this._env || process.env)[key];
  }

  get binRoot() {
    return path.join(this._getUserData(), "bin");
  }

  get binDir() {
    return path.join(this.binRoot, BIN_SUBDIR);
  }

  get stagingDir() {
    return path.join(this.binRoot, `temp-extract-stage-${BIN_SUBDIR}`);
  }

  isSupported() {
    return this._platform === "linux" && this._arch === "x64";
  }

  getOverrideDir() {
    const override = this._readEnv("ONNX_CUDA_LIB_DIR");
    if (!override) return null;
    try {
      if (fs.existsSync(override) && fs.statSync(override).isDirectory()) {
        return override;
      }
    } catch {}
    return null;
  }

  isBundledGpu() {
    return this.getOverrideDir() !== null;
  }

  hasCustomBuild() {
    try {
      return fs.existsSync(path.join(this.binDir, CUSTOM_BUILD_SENTINEL));
    } catch {
      return false;
    }
  }

  _readPackManifest() {
    try {
      const raw = fs.readFileSync(path.join(this.binDir, MANIFEST_FILENAME), "utf8");
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  getCudaLibDir() {
    const override = this.getOverrideDir();
    if (override) return override;
    if (!this.isSupported()) return null;
    try {
      if (!fs.existsSync(this.binDir)) return null;
      if (this.hasCustomBuild()) return this.binDir;
      const manifest = this._readPackManifest();
      if (!manifest || manifest.packVersion !== PACK_VERSION) return null;
      const missing = getMissingRequiredLibraries(this.binDir, this._requiredLibraries);
      if (missing.length === 0) return this.binDir;
      if (this._lastLoggedMissing !== missing.join(",")) {
        this._lastLoggedMissing = missing.join(",");
        warnGpuFallback("ONNX CUDA pack directory present but missing required libraries", {
          pack: this.config.name,
          binDir: this.binDir,
          missingLibraries: missing,
        });
      }
    } catch {}
    return null;
  }

  isDownloaded() {
    return this.getCudaLibDir() !== null;
  }

  // True when an older/incomplete pack exists on disk (missing libs or older
  // packVersion), distinct from a pack that was never downloaded.
  needsUpdate() {
    if (!this.isSupported()) return false;
    if (this.getOverrideDir()) return false;
    if (this.hasCustomBuild()) return false;
    try {
      if (!fs.existsSync(this.binDir)) return false;
      const entries = fs.readdirSync(this.binDir);
      const hasPackContent = entries.some(
        (entry) => entry === MANIFEST_FILENAME || SO_FILE_RE.test(entry)
      );
      return hasPackContent && this.getCudaLibDir() === null;
    } catch {
      return false;
    }
  }

  isDownloading() {
    return this._downloading;
  }

  isDirectMlBundled() {
    return isDirectMlBundled({ platform: this._platform, arch: this._arch });
  }

  getTotalDownloadBytes() {
    return this._wheels.reduce((sum, wheel) => sum + wheel.size, 0);
  }

  getStatus() {
    return {
      supported: this.isSupported(),
      downloaded: this.isDownloaded(),
      needsUpdate: this.needsUpdate(),
      downloading: this._downloading,
      path: this.getCudaLibDir(),
      bundledGpu: this.isBundledGpu(),
      totalDownloadBytes: this.getTotalDownloadBytes(),
    };
  }

  async download(onProgress) {
    if (this._downloading) throw new Error("Download already in progress");
    if (!this.isSupported()) {
      throw new Error(
        `${this.config.name} runtime pack is not available for ${this._platform}-${this._arch}`
      );
    }
    if (this.hasCustomBuild() && this._readEnv("FORCE_OVERWRITE_CUSTOM") !== "1") {
      debugLogger.info(`${this.config.name} custom build sentinel present; skipping download`, {
        path: this.binDir,
      });
      return { version: "custom", skipped: true };
    }

    this._downloading = true;
    const { signal, abort } = createDownloadSignal();
    this._downloadSignal = { abort };

    const stagingDir = this.stagingDir;
    const wheelsDir = path.join(stagingDir, ".wheels");
    let removeStagingOnFail = false;

    try {
      await fsPromises.mkdir(this.binRoot, { recursive: true });
      await cleanupStaleDownloads(this.binRoot);

      const totalBytes = this.getTotalDownloadBytes();
      const requiredBytes = totalBytes * DISK_SPACE_MULTIPLIER;
      const spaceCheck = await this._checkDiskSpace(this.binRoot, requiredBytes);
      if (!spaceCheck.ok) {
        throw new Error(
          `Not enough disk space. Need ~${Math.round(requiredBytes / 1_000_000)}MB, ` +
            `only ${Math.round(spaceCheck.availableBytes / 1_000_000)}MB available.`
        );
      }

      await fsPromises.mkdir(wheelsDir, { recursive: true });

      debugLogger.info(`${this.config.name} pack download starting`, {
        packVersion: PACK_VERSION,
        wheels: this._wheels.length,
        totalBytes,
      });

      let completedBytes = 0;
      const wheelPaths = [];

      for (const wheel of this._wheels) {
        if (signal.aborted) {
          throw Object.assign(new Error("Download cancelled"), { isAbort: true });
        }
        const wheelPath = path.join(wheelsDir, wheel.fileName);
        let keptValid = false;
        if (fs.existsSync(wheelPath)) {
          try {
            const actual = await sha256File(wheelPath, signal);
            if (actual === wheel.sha256) {
              keptValid = true;
            } else {
              await fsPromises.rm(wheelPath, { force: true }).catch(() => {});
            }
          } catch (err) {
            if (err.isAbort) throw err;
            await fsPromises.rm(wheelPath, { force: true }).catch(() => {});
          }
        }

        if (!keptValid) {
          const baseBytes = completedBytes;
          await this._downloadFile(wheel.url, wheelPath, {
            signal,
            expectedSize: wheel.size,
            expectedSha256: wheel.sha256,
            onProgress: (downloaded) => {
              onProgress?.(Math.min(baseBytes + downloaded, totalBytes), totalBytes);
            },
          });
          // Independently verify SHA-256 even when a custom downloadFile implementation is injected.
          const actual = await sha256File(wheelPath, signal);
          if (actual !== wheel.sha256) {
            await fsPromises.rm(wheelPath, { force: true }).catch(() => {});
            throw new Error(
              `${this.config.name} wheel ${wheel.name} failed integrity check ` +
                `(sha256 ${actual}, expected ${wheel.sha256})`
            );
          }
        }

        completedBytes += wheel.size;
        onProgress?.(Math.min(completedBytes, totalBytes), totalBytes);
        wheelPaths.push({ wheel, wheelPath });
      }

      // Extract shared libraries from each verified wheel into a clean lib staging area.
      const extractedLibs = [];
      for (const { wheelPath } of wheelPaths) {
        if (signal.aborted) {
          throw Object.assign(new Error("Download cancelled"), { isAbort: true });
        }
        const libs = await this._extractWheel(wheelPath, stagingDir);
        extractedLibs.push(...libs);
      }

      await ensureSonameSymlinks(stagingDir);

      const missing = getMissingRequiredLibraries(stagingDir, this._requiredLibraries);
      if (missing.length > 0) {
        removeStagingOnFail = true;
        throw new Error(
          `${this.config.name} pack is missing required libraries: ${missing.join(", ")}`
        );
      }

      const manifest = {
        packVersion: PACK_VERSION,
        installedAt: new Date().toISOString(),
        wheels: this._wheels.map((w) => ({
          name: w.name,
          version: w.version,
          sha256: w.sha256,
        })),
        libraries: [...new Set(extractedLibs)].sort(),
      };
      await fsPromises.writeFile(
        path.join(stagingDir, MANIFEST_FILENAME),
        JSON.stringify(manifest, null, 2) + "\n",
        "utf8"
      );

      // Remove wheel archives before atomically publishing the library directory.
      await fsPromises.rm(wheelsDir, { recursive: true, force: true }).catch(() => {});

      await fsPromises.rm(this.binDir, {
        recursive: true,
        force: true,
        maxRetries: DELETE_MAX_RETRIES,
        retryDelay: DELETE_RETRY_DELAY_MS,
      });
      renameWithRetry(stagingDir, this.binDir);

      debugLogger.info(`${this.config.name} runtime pack installed`, {
        packVersion: PACK_VERSION,
        path: this.binDir,
        libraryCount: manifest.libraries.length,
      });
      return { version: PACK_VERSION };
    } catch (error) {
      if (removeStagingOnFail) {
        await fsPromises.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
      if (error.isAbort) {
        throw new Error("Download cancelled by user");
      }
      throw error;
    } finally {
      this._downloading = false;
      this._downloadSignal = null;
    }
  }

  cancelDownload() {
    if (this._downloadSignal) {
      this._downloadSignal.abort();
      this._downloadSignal = null;
      return { success: true, message: "Download cancelled" };
    }
    return { success: false, error: "No active download to cancel" };
  }

  async delete() {
    if (!this.isSupported()) {
      return { success: false, error: "Not supported on this platform" };
    }

    const measureDir = async () => {
      let count = 0;
      let bytes = 0;
      let entries = [];
      try {
        entries = await fsPromises.readdir(this.binDir);
      } catch {
        return { count: 0, bytes: 0 };
      }
      for (const entry of entries) {
        try {
          const stats = await fsPromises.lstat(path.join(this.binDir, entry));
          bytes += stats.size;
          count++;
        } catch {}
      }
      return { count, bytes };
    };

    const before = await measureDir();
    let rmError = null;
    try {
      await fsPromises.rm(this.binDir, {
        recursive: true,
        force: true,
        maxRetries: DELETE_MAX_RETRIES,
        retryDelay: DELETE_RETRY_DELAY_MS,
      });
    } catch (err) {
      rmError = err;
    }
    // Also remove any leftover staging wheel cache on explicit delete.
    await fsPromises.rm(this.stagingDir, { recursive: true, force: true }).catch(() => {});

    const dirStillHasPack = this.isDownloaded() || this.needsUpdate();
    const after = rmError || dirStillHasPack ? await measureDir() : { count: 0, bytes: 0 };
    const deletedCount = Math.max(0, before.count - after.count);
    const freedBytes = Math.max(0, before.bytes - after.bytes);

    if (dirStillHasPack) {
      const error = rmError?.message || "ONNX CUDA pack files are still on disk";
      debugLogger.warn(`${this.config.name} pack could not be deleted`, {
        error,
        code: rmError?.code,
        path: this.binDir,
        deletedCount,
        freedBytes,
      });
      return {
        success: false,
        deleted_count: deletedCount,
        freed_bytes: freedBytes,
        freed_mb: Math.round(freedBytes / (1024 * 1024)),
        error,
        path: this.binDir,
      };
    }

    debugLogger.info(`${this.config.name} pack deleted`, { deletedCount, freedBytes });
    return {
      success: true,
      deleted_count: deletedCount,
      freed_bytes: freedBytes,
      freed_mb: Math.round(freedBytes / (1024 * 1024)),
    };
  }
}

module.exports = OnnxCudaManager;
module.exports.BIN_SUBDIR = BIN_SUBDIR;
module.exports.PACK_VERSION = PACK_VERSION;
module.exports.REQUIRED_LIBRARIES = REQUIRED_LIBRARIES;
module.exports.PINNED_WHEELS = PINNED_WHEELS;
module.exports.isDirectMlBundled = isDirectMlBundled;
module.exports.ensureSonameSymlinks = ensureSonameSymlinks;
module.exports.extractWheelLibraries = extractWheelLibraries;
