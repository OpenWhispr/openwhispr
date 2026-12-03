const fs = require("fs");
const { promises: fsPromises } = require("fs");
const { createHash } = require("crypto");
const os = require("os");
const path = require("path");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const { warnGpuFallback } = require("./gpuFallbackLog");
const {
  downloadFile,
  fetchJson,
  createDownloadSignal,
  checkDiskSpace,
  cleanupStaleDownloads,
  extractArchive,
  findFile,
  findFiles,
} = require("./downloadUtils");
const { getSafeTempDir, getPrivateTempDirs } = require("./safeTempDir");
const {
  createExtractDir,
  cleanupAbandonedExtractDirs,
  removeExtractDir,
  processExited,
} = require("./extractDirReset");

const DISK_SPACE_MULTIPLIER = 2.5;
const FALLBACK_ASSET_SIZE = 100_000_000;
// Node waits retryDelay, then 2x, 3x… between tries: about 1.5 s in all
const DELETE_MAX_RETRIES = 5;
const DELETE_RETRY_DELAY_MS = 100;

function githubReleaseHeaders() {
  const headers = { Accept: "application/vnd.github+json" };
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    fs.createReadStream(filePath)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve(hash.digest("hex")))
      .on("error", reject);
  });
}

function getMissingRequiredLibraries(directory, assetConfig) {
  return (assetConfig.requiredLibraries || []).filter(
    (library) => !fs.existsSync(path.join(directory, library))
  );
}

// A pack download's private folder: download-<dirName>-<key>-<pid>-<mkdtemp suffix>.
const DOWNLOAD_DIR_SUFFIX = /^([a-f0-9]{24})-([1-9]\d*)-[a-zA-Z0-9]{6}$/;
const DOWNLOAD_DIR = /^download-.+-([a-f0-9]{24})-([1-9]\d*)-[a-zA-Z0-9]{6}$/;
// How long an interrupted download stays resumable before it is reclaimed.
const INTERRUPTED_DOWNLOAD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

// The latest change anywhere in a folder, without following links.
async function newestMtime(target) {
  const stat = await fsPromises.lstat(target);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let newest = stat.mtimeMs;
  for (const entry of await fsPromises.readdir(target)) {
    newest = Math.max(newest, await newestMtime(path.join(target, entry)));
  }
  return newest;
}

// Reclaims interrupted downloads of every pack whose process has exited. A download
// that changed within maxAgeMs is kept so retrying its pack can resume it; `prefix`
// limits the sweep to one pack's folders and `skipPrefix` leaves one pack's alone.
async function reclaimInterruptedDownloads(
  binRoot,
  { maxAgeMs = INTERRUPTED_DOWNLOAD_MAX_AGE_MS, prefix = "", skipPrefix = null } = {}
) {
  const entries = await fsPromises.readdir(binRoot).catch(() => []);
  const cutoff = Date.now() - maxAgeMs;
  let reclaimed = 0;
  for (const name of entries) {
    const match = DOWNLOAD_DIR.exec(name);
    if (!match || !name.startsWith(prefix) || (skipPrefix && name.startsWith(skipPrefix))) {
      continue;
    }
    if (!processExited(Number(match[2]))) continue;
    const dir = path.join(binRoot, name);
    try {
      const stat = await fsPromises.lstat(dir);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) continue;
      if (maxAgeMs > 0 && (await newestMtime(dir)) >= cutoff) continue;
      await removeExtractDir(dir);
      reclaimed++;
    } catch (error) {
      debugLogger.debug("Could not reclaim interrupted GPU download", {
        dir,
        error: error.message,
      });
    }
  }
  return reclaimed;
}

// Only reuse archive bytes from this pack's interrupted downloads. Each running
// process owns its own directory, and extraction always starts from scratch.
async function findInterruptedDownload(root, packPrefix, asset, key) {
  let partial = null;
  for (const name of await fsPromises.readdir(root)) {
    if (!name.startsWith(packPrefix)) continue;
    const match = DOWNLOAD_DIR_SUFFIX.exec(name.slice(packPrefix.length));
    if (!match || !processExited(Number(match[2]))) continue;
    const dir = path.join(root, name);
    const stat = await fsPromises.lstat(dir).catch(() => null);
    if (!stat?.isDirectory()) continue;
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)) {
      continue;
    }
    if (match[1] === key) {
      // downloadFile renames .tmp once the transfer finishes. A quit while
      // hashing or unpacking can leave the complete archive under its final name.
      const archive = path.join(dir, asset.name);
      const file = fs.existsSync(archive) ? archive : `${archive}.tmp`;
      const info = await fsPromises.lstat(file).catch(() => null);
      if (info?.isFile() && info.size > (partial?.size ?? 0) && info.size <= asset.size) {
        await removeExtractDir(path.join(dir, "stage"));
        if (partial) await removeExtractDir(partial.dir);
        partial = { dir, file, size: info.size };
        continue;
      }
    }
    // A different release or a crash during installation can leave obsolete
    // staging files. Reclaim them before checking space for the new download.
    await removeExtractDir(dir);
  }
  return partial;
}

// Shared download/install pipeline for GPU server binaries fetched from GitHub
// releases (whisper CUDA, whisper Vulkan, llama Vulkan). Subclasses configure
// the release URL, a dirName, and per-`${platform}-${arch}` assets (exact
// assetName or assetPattern regex; optional libPattern for companion libs and
// requiredLibraries for companions that must be present in a complete pack).
// Archives are sha256-verified against expectedDigests, falling back to the
// digest the GitHub API reports.
//
// Each pack installs into its own `userData/bin/<dirName>/` directory: the
// packs ship identically-named ggml DLLs, so a shared directory lets one
// pack's install silently overwrite another's runtime (and one pack's delete
// remove another's libs). The directory is staged next to its final location
// and swapped in with a single rename, so a crash or power loss mid-install
// can never leave a truncated binary that isDownloaded() reports as installed.
class GpuBinaryManager {
  constructor(config) {
    this.config = config;
    this._downloadSignal = null;
    this._downloading = false;
  }

  get binRoot() {
    return path.join(app.getPath("userData"), "bin");
  }

  get binDir() {
    return path.join(this.binRoot, this.config.dirName);
  }

  _getAssetConfig() {
    return this.config.assets[`${process.platform}-${process.arch}`] || null;
  }

  isSupported() {
    return this._getAssetConfig() !== null;
  }

  getBinaryPath() {
    const assetConfig = this._getAssetConfig();
    if (!assetConfig) return null;
    const binaryPath = path.join(this.binDir, assetConfig.outputName);
    try {
      if (!fs.existsSync(binaryPath)) return null;
      const missing = getMissingRequiredLibraries(this.binDir, assetConfig);
      if (missing.length === 0) return binaryPath;
      if (this._lastLoggedMissingLibraries !== missing.join(",")) {
        this._lastLoggedMissingLibraries = missing.join(",");
        warnGpuFallback("GPU pack binary present but missing required runtime libraries", {
          pack: this.config.name,
          binaryPath,
          missingLibraries: missing,
        });
      }
    } catch {}
    return null;
  }

  isDownloaded() {
    return this.getBinaryPath() !== null;
  }

  // The binary is on disk but a library this version requires is missing: a
  // pack installed by an older release (1.10.0 started requiring the MSVC
  // runtime in Windows whisper packs), not a pack that was never downloaded.
  // See #2424.
  needsUpdate() {
    const assetConfig = this._getAssetConfig();
    if (!assetConfig) return false;
    try {
      return (
        fs.existsSync(path.join(this.binDir, assetConfig.outputName)) &&
        getMissingRequiredLibraries(this.binDir, assetConfig).length > 0
      );
    } catch {
      return false;
    }
  }

  isDownloading() {
    return this._downloading;
  }

  getStatus() {
    return {
      supported: this.isSupported(),
      downloaded: this.isDownloaded(),
      downloading: this._downloading,
    };
  }

  async _resolveAsset(assetConfig) {
    const release = await fetchJson(this.config.releaseUrl, { headers: githubReleaseHeaders() });
    if (!release?.assets) throw new Error(`Could not fetch ${this.config.name} release info`);

    const asset = release.assets.find((a) =>
      assetConfig.assetName
        ? a.name === assetConfig.assetName
        : assetConfig.assetPattern.test(a.name)
    );
    if (!asset) {
      throw new Error(
        `No ${this.config.name} asset found in release` +
          (assetConfig.assetName ? ` (expected ${assetConfig.assetName})` : "")
      );
    }
    return { asset, version: release.tag_name };
  }

  // The binaries are unsigned and release assets are mutable — fail closed on mismatch
  async _verifyDigest(expected, archivePath) {
    if (!expected) return;

    const actual = await sha256File(archivePath);
    if (actual !== expected) {
      throw new Error(
        `${this.config.name} download failed integrity check ` +
          `(sha256 ${actual}, expected ${expected})`
      );
    }
  }

  async download(onProgress) {
    if (this._downloading) throw new Error("Download already in progress");
    const assetConfig = this._getAssetConfig();
    if (!assetConfig) {
      throw new Error(
        `${this.config.name} binaries not available for ${process.platform}-${process.arch}`
      );
    }

    this._downloading = true;
    const { signal, abort } = createDownloadSignal();
    this._downloadSignal = { abort };

    let workDir = null;
    let downloadDir = null;

    try {
      await fsPromises.mkdir(this.binRoot, { recursive: true });
      await cleanupStaleDownloads(this.binRoot);
      // Other packs' abandoned downloads. This pack's own are resumed or reclaimed below.
      await reclaimInterruptedDownloads(this.binRoot, {
        skipPrefix: `download-${this.config.dirName}-`,
      });
      // Reclaim space before creating a new scratch directory on a possibly full disk.
      const privateDirs = getPrivateTempDirs(os.tmpdir());
      for (const root of privateDirs) {
        await cleanupAbandonedExtractDirs(root, { appOwned: true });
      }
      const tempDir = getSafeTempDir();
      if (!privateDirs.includes(tempDir)) await cleanupAbandonedExtractDirs(tempDir);

      const { asset, version } = await this._resolveAsset(assetConfig);
      const digest =
        this.config.expectedDigests?.[asset.name] || (asset.digest || "").replace(/^sha256:/, "");
      const packPrefix = `download-${this.config.dirName}-`;
      const key = createHash("sha256")
        .update(JSON.stringify([version, asset.id, asset.browser_download_url, asset.size, digest]))
        .digest("hex")
        .slice(0, 24);
      // An unverifiable previous download cannot be reused. It can still be cleaned up.
      const partial = await findInterruptedDownload(
        this.binRoot,
        packPrefix,
        asset,
        digest ? key : null
      );
      const installBytes = (asset.size || FALLBACK_ASSET_SIZE) * DISK_SPACE_MULTIPLIER;
      // Saved archive bytes already occupy this volume. Keep the full extraction allowance.
      const requiredBytes = installBytes - (partial?.size ?? 0);
      const spaceCheck = await checkDiskSpace(this.binRoot, requiredBytes);
      if (!spaceCheck.ok) {
        throw new Error(
          `Not enough disk space. Need ~${Math.round(requiredBytes / 1_000_000)}MB, ` +
            `only ${Math.round(spaceCheck.availableBytes / 1_000_000)}MB available.`
        );
      }

      debugLogger.info(`${this.config.name} binary download starting`, {
        version,
        asset: asset.name,
        size: asset.size,
      });

      workDir = await createExtractDir(tempDir);
      downloadDir = await fsPromises.mkdtemp(
        path.join(this.binRoot, `${packPrefix}${key}-${process.pid}-`)
      );
      const archivePath = path.join(downloadDir, asset.name);
      const extractDir = path.join(workDir, "extracted");

      let complete = false;
      if (partial) {
        // Move just the partial file on the same volume. Another process may
        // have claimed it since enumeration, in which case we start fresh.
        try {
          const full = partial.size === asset.size;
          await fsPromises.rename(partial.file, full ? archivePath : `${archivePath}.tmp`);
          complete = full;
          await removeExtractDir(partial.dir);
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }
      }

      if (complete) {
        // Don't request a Range beyond EOF. Still verify before unpacking.
        onProgress?.(asset.size, asset.size);
      } else {
        await downloadFile(asset.browser_download_url, archivePath, {
          signal,
          expectedSize: asset.size,
          onProgress,
        });
      }

      await this._verifyDigest(digest, archivePath);
      if (signal.aborted) throw Object.assign(new Error("Download cancelled"), { isAbort: true });

      await fsPromises.mkdir(extractDir);
      await extractArchive(archivePath, extractDir);

      const binaryPath = await findFile(extractDir, assetConfig.binaryName);
      if (!binaryPath) throw new Error(`${assetConfig.binaryName} not found in archive`);

      // Stage on the install volume, isolated from concurrent pack downloads.
      const stagingDir = path.join(downloadDir, "stage");
      await fsPromises.mkdir(stagingDir);

      const outputPath = path.join(stagingDir, assetConfig.outputName);
      await fsPromises.copyFile(binaryPath, outputPath);
      if (process.platform !== "win32") await fsPromises.chmod(outputPath, 0o755);

      if (assetConfig.libPattern) {
        const libs = await findFiles(extractDir, assetConfig.libPattern);
        for (const lib of libs) {
          const dest = path.join(stagingDir, path.basename(lib));
          await fsPromises.copyFile(lib, dest);
          if (process.platform !== "win32") await fsPromises.chmod(dest, 0o755);
        }
      }

      const missingLibraries = getMissingRequiredLibraries(stagingDir, assetConfig);
      if (missingLibraries.length > 0) {
        throw new Error(
          `${this.config.name} archive is missing required libraries: ${missingLibraries.join(", ")}`
        );
      }

      // Same retries as delete(): the old pack can be briefly locked on Windows
      if (signal.aborted) throw Object.assign(new Error("Download cancelled"), { isAbort: true });
      await fsPromises.rm(this.binDir, {
        recursive: true,
        force: true,
        maxRetries: DELETE_MAX_RETRIES,
        retryDelay: DELETE_RETRY_DELAY_MS,
      });
      await fsPromises.rename(stagingDir, this.binDir);

      debugLogger.info(`${this.config.name} binary installed`, { version, path: this.binDir });
      return { version };
    } finally {
      this._downloading = false;
      this._downloadSignal = null;
      if (workDir) {
        await removeExtractDir(workDir).catch(() => {});
      }
      if (downloadDir) {
        await removeExtractDir(downloadDir).catch(() => {});
      }
    }
  }

  cancelDownload() {
    if (this._downloadSignal) {
      this._downloadSignal.abort();
      this._downloadSignal = null;
      return true;
    }
    return false;
  }

  // `error` is set when the pack's binary is still on disk afterwards. A pack
  // on disk is used unless its WHISPER_*_ENABLED flag says "false", so callers
  // must not report it removed (#3511).
  async delete() {
    const assetConfig = this._getAssetConfig();
    if (!assetConfig) return { deletedCount: 0, freedBytes: 0, error: null };

    // Removing the pack also discards what an interrupted download of it left behind.
    await reclaimInterruptedDownloads(this.binRoot, {
      prefix: `download-${this.config.dirName}-`,
      maxAgeMs: 0,
    });

    const measureDir = async () => {
      let count = 0;
      let bytes = 0;
      let entries;
      try {
        entries = await fsPromises.readdir(this.binDir);
      } catch {
        return { count: 0, bytes: 0 };
      }
      for (const entry of entries) {
        try {
          const stats = await fsPromises.stat(path.join(this.binDir, entry));
          bytes += stats.size;
          count++;
        } catch {
          // Entry disappeared or is unreadable
        }
      }
      return { count, bytes };
    };

    const before = await measureDir();

    let rmError = null;
    try {
      // Windows refuses to delete a file while antivirus or Smart App Control
      // still has it open to scan, usually for a moment only
      await fsPromises.rm(this.binDir, {
        recursive: true,
        force: true,
        maxRetries: DELETE_MAX_RETRIES,
        retryDelay: DELETE_RETRY_DELAY_MS,
      });
    } catch (err) {
      rmError = err;
    }

    const binaryStillExists = fs.existsSync(path.join(this.binDir, assetConfig.outputName));
    const after = rmError || binaryStillExists ? await measureDir() : { count: 0, bytes: 0 };
    const deletedCount = Math.max(0, before.count - after.count);
    const freedBytes = Math.max(0, before.bytes - after.bytes);

    // Leftover companion libraries alone can't run, so only the binary counts
    if (binaryStillExists) {
      const error = rmError?.message || "pack binary is still on disk";
      debugLogger.warn(`${this.config.name} binary could not be deleted`, {
        error,
        code: rmError?.code,
        path: this.binDir,
        deletedCount,
        freedBytes,
      });
      return { deletedCount, freedBytes, error };
    }

    if (rmError) {
      debugLogger.warn(`${this.config.name} binary deleted, but leftover files remain`, {
        error: rmError.message,
        code: rmError.code,
        path: this.binDir,
        deletedCount,
        freedBytes,
      });
    } else {
      debugLogger.info(`${this.config.name} binary deleted`, { deletedCount, freedBytes });
    }
    return { deletedCount, freedBytes, error: null };
  }
}

// One-time healing of the pre-subdirectory layout, where every pack installed
// directly into userData/bin and their identically-named ggml DLLs overwrote
// each other. A pack without companion libs is just moved into its directory.
// A pack with libs can't tell which of the surviving DLLs are its own (the
// clobbering destroyed that), so its files are removed and the pack shows as
// not installed until re-downloaded from Settings. Synchronous so it completes
// before startup pre-warm reads any binary path. Returns the names of the
// packs that were cleared so the caller can tell the user to re-download
// them instead of leaving a silent CPU fallback (#1606).
function migrateLegacyBinDir(managers) {
  const clearedPacks = [];
  const packs = managers
    .map((m) => ({ manager: m, assetConfig: m._getAssetConfig() }))
    .filter((p) => p.assetConfig);
  if (packs.length === 0) return clearedPacks;

  const binRoot = packs[0].manager.binRoot;
  if (!fs.existsSync(binRoot)) return clearedPacks;

  for (const { manager, assetConfig } of packs) {
    const legacyBinary = path.join(binRoot, assetConfig.outputName);
    try {
      if (!fs.existsSync(legacyBinary)) continue;
      if (assetConfig.libPattern) {
        fs.unlinkSync(legacyBinary);
        clearedPacks.push(manager.config.name);
        debugLogger.info(`${manager.config.name} legacy install removed (needs re-download)`);
      } else if (manager.isDownloaded()) {
        fs.unlinkSync(legacyBinary);
      } else {
        fs.mkdirSync(manager.binDir, { recursive: true });
        fs.renameSync(legacyBinary, path.join(manager.binDir, assetConfig.outputName));
        debugLogger.info(`${manager.config.name} migrated`, { to: manager.binDir });
      }
    } catch (err) {
      debugLogger.warn(`${manager.config.name} legacy migration failed`, { error: err.message });
    }
  }

  // The lib-carrying packs' orphaned companion libs (ownership is unknowable)
  const libPatterns = packs.map((p) => p.assetConfig.libPattern).filter(Boolean);
  if (libPatterns.length === 0) return clearedPacks;
  try {
    for (const entry of fs.readdirSync(binRoot, { withFileTypes: true })) {
      if (!entry.isFile() || !libPatterns.some((pattern) => pattern.test(entry.name))) continue;
      try {
        fs.unlinkSync(path.join(binRoot, entry.name));
      } catch {}
    }
  } catch {}
  return clearedPacks;
}

// An enabled flag with no pack on disk is only reachable via data loss (the
// 1.8.3 migrateLegacyBinDir deleted lib-carrying packs without recording a
// notice): the flag is only set after a completed download, and intentional
// deletes clear it. Returns the affected pack names for the re-download
// notice; callers must gate re-recording (gpuPackMigrationNotice.recordOnce)
// so a dismissed notice doesn't return every launch.
function detectOrphanedGpuPacks(packs) {
  return packs
    .filter(
      ({ manager, enabledEnvVar }) =>
        process.env[enabledEnvVar] === "true" &&
        manager.isSupported() &&
        !manager.isDownloaded() &&
        !manager.needsUpdate()
    )
    .map(({ manager }) => manager.config.name);
}

// Packs an older release installed that this version can't use (needsUpdate).
// A pack on disk implies the user wants it, unless its flag says "false".
// Packs sharing a `group` are alternatives for one engine (whisper CUDA and
// Vulkan): while one of them works, the other is never used and Settings
// shows only the working one, so an outdated sibling isn't worth a notice.
function detectOutdatedGpuPacks(packs) {
  const isEnabled = (envVar) => (process.env[envVar] || "").toLowerCase() !== "false";
  return packs
    .filter(
      ({ manager, enabledEnvVar, group }) =>
        isEnabled(enabledEnvVar) &&
        manager.needsUpdate() &&
        !packs.some(
          (other) =>
            group &&
            other.group === group &&
            isEnabled(other.enabledEnvVar) &&
            other.manager.isDownloaded()
        )
    )
    .map(({ manager }) => manager.config.name);
}

module.exports = GpuBinaryManager;
module.exports.migrateLegacyBinDir = migrateLegacyBinDir;
module.exports.detectOrphanedGpuPacks = detectOrphanedGpuPacks;
module.exports.detectOutdatedGpuPacks = detectOutdatedGpuPacks;
module.exports.DISK_SPACE_MULTIPLIER = DISK_SPACE_MULTIPLIER;
module.exports.reclaimInterruptedDownloads = reclaimInterruptedDownloads;
module.exports.INTERRUPTED_DOWNLOAD_MAX_AGE_MS = INTERRUPTED_DOWNLOAD_MAX_AGE_MS;
