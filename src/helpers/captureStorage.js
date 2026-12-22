const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { app, nativeImage } = require("electron");
const debugLogger = require("./debugLogger");
const { getUserTempDir } = require("./safeTempDir");

const CAPTURES_SUBDIR = "captures";
const ZOOM_TEMP_SUBDIR = "openwhispr-annotate";
const ZOOM_TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function getCapturesDir() {
  const dir = path.join(app.getPath("userData"), CAPTURES_SUBDIR);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function buildSavedCaptureStem(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  return `capture-${stamp}-${crypto.randomBytes(3).toString("hex")}`;
}

// Reject symlinks and paths resolving outside the captures directory so a
// tampered DB row can never read or unlink arbitrary files on disk.
function resolveContainedCapturePath(filePath, allowedDir = getCapturesDir()) {
  if (typeof filePath !== "string" || !filePath) return null;
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const realBase = realpath(allowedDir);
    const realFile = realpath(filePath);
    const prefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
    const contained =
      process.platform === "win32"
        ? realFile.toLowerCase().startsWith(prefix.toLowerCase())
        : realFile.startsWith(prefix);
    return contained ? realFile : null;
  } catch {
    return null;
  }
}

function saveCaptureFiles({
  pngBuffer,
  rawPngBuffer = null,
  dir = getCapturesDir(),
  now = new Date(),
}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stem = buildSavedCaptureStem(now);
  const imagePath = path.join(dir, `${stem}.png`);
  fs.writeFileSync(imagePath, pngBuffer, { mode: 0o600 });

  let rawImagePath = null;
  if (Buffer.isBuffer(rawPngBuffer) && rawPngBuffer.length > 0) {
    rawImagePath = path.join(dir, `${stem}-raw.png`);
    try {
      fs.writeFileSync(rawImagePath, rawPngBuffer, { mode: 0o600 });
    } catch (error) {
      try {
        fs.unlinkSync(imagePath);
      } catch {}
      throw error;
    }
  }
  return { imagePath, rawImagePath };
}

function deleteCaptureFiles(paths, options = {}) {
  if (!Array.isArray(paths) || paths.length === 0) return 0;
  const allowedDir = options.allowedDir ?? getCapturesDir();
  let removed = 0;
  for (const filePath of paths) {
    const safePath = resolveContainedCapturePath(filePath, allowedDir);
    if (!safePath) continue;
    try {
      fs.unlinkSync(safePath);
      removed += 1;
    } catch (error) {
      debugLogger.debug(
        "Failed to remove capture file",
        { filePath: safePath, error: error.message },
        "captures"
      );
    }
  }
  return removed;
}

function removeCapturesDirectory() {
  fs.rmSync(path.join(app.getPath("userData"), CAPTURES_SUBDIR), { recursive: true, force: true });
}

function sweepStaleZoomFiles(outputDir, maxAgeMs = ZOOM_TEMP_MAX_AGE_MS) {
  try {
    if (!fs.existsSync(outputDir)) return;
    const cutoff = maxAgeMs == null ? null : Date.now() - maxAgeMs;
    for (const entry of fs.readdirSync(outputDir)) {
      if (!entry.startsWith("zoom-") || !entry.endsWith(".png")) continue;
      const fullPath = path.join(outputDir, entry);
      try {
        const stat = fs.lstatSync(fullPath);
        if (stat.isFile() && (cutoff == null || stat.mtimeMs < cutoff)) fs.unlinkSync(fullPath);
      } catch {}
    }
  } catch {}
}

function clearZoomTempFiles(outputDir = path.join(getUserTempDir(), ZOOM_TEMP_SUBDIR)) {
  sweepStaleZoomFiles(outputDir, null);
}

function sweepOrphanCaptureFiles(
  referencedPaths,
  { dir = getCapturesDir(), minAgeMs = 5 * 60 * 1000 } = {}
) {
  try {
    if (!fs.existsSync(dir)) return 0;
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const realDir = realpath(dir);
    const keep = new Set();
    for (const filePath of referencedPaths || []) {
      const safe = resolveContainedCapturePath(filePath, realDir);
      if (safe) keep.add(process.platform === "win32" ? safe.toLowerCase() : safe);
    }
    const cutoff = Date.now() - minAgeMs;
    let removed = 0;
    for (const entry of fs.readdirSync(realDir)) {
      if (!entry.startsWith("capture-") || !entry.endsWith(".png")) continue;
      const fullPath = path.join(realDir, entry);
      const safe = resolveContainedCapturePath(fullPath, realDir);
      if (!safe) continue;
      const key = process.platform === "win32" ? safe.toLowerCase() : safe;
      if (keep.has(key)) continue;
      try {
        const stat = fs.lstatSync(safe);
        if (stat.isFile() && stat.mtimeMs < cutoff) {
          fs.unlinkSync(safe);
          removed += 1;
        }
      } catch {}
    }
    return removed;
  } catch {
    return 0;
  }
}

/**
 * Crop a rectangular region from a saved full-resolution PNG capture for CLI /
 * coding-agent inspection (`POST /v1/captures/:id/zoom`).
 */
function cropCaptureRegion(
  imagePath,
  { x, y, w, h },
  { allowedDir = getCapturesDir(), outputDir = path.join(getUserTempDir(), ZOOM_TEMP_SUBDIR) } = {}
) {
  const safePath = resolveContainedCapturePath(imagePath, allowedDir);
  if (!safePath) {
    const err = new Error("Capture image file is missing or outside captures directory");
    err.code = "NOT_FOUND";
    throw err;
  }

  const rawX = Number(x);
  const rawY = Number(y);
  const rawW = Number(w);
  const rawH = Number(h);
  if (
    !Number.isFinite(rawX) ||
    !Number.isFinite(rawY) ||
    !Number.isFinite(rawW) ||
    !Number.isFinite(rawH) ||
    rawX < 0 ||
    rawY < 0 ||
    rawW <= 0 ||
    rawH <= 0
  ) {
    const err = new Error("Region coordinates must be finite non-negative x, y and positive w, h");
    err.code = "VALIDATION";
    throw err;
  }

  const image = nativeImage.createFromPath(safePath);
  if (image.isEmpty()) {
    const err = new Error("Capture image could not be decoded");
    err.code = "VALIDATION";
    throw err;
  }

  const { width: srcW, height: srcH } = image.getSize();
  if (srcW <= 0 || srcH <= 0) {
    const err = new Error("Capture image has invalid dimensions");
    err.code = "VALIDATION";
    throw err;
  }

  const nx = Math.round(rawX);
  const ny = Math.round(rawY);
  if (nx >= srcW || ny >= srcH) {
    const err = new Error(`Region origin (${nx},${ny}) is outside image bounds (${srcW}x${srcH})`);
    err.code = "VALIDATION";
    throw err;
  }
  const nw = Math.max(1, Math.min(srcW - nx, Math.round(rawW)));
  const nh = Math.max(1, Math.min(srcH - ny, Math.round(rawH)));

  const cropped = image.crop({ x: nx, y: ny, width: nw, height: nh });
  const pngBuffer = cropped.toPNG();
  fs.mkdirSync(outputDir, { recursive: true, mode: 0o700 });
  const outPath = path.join(outputDir, `zoom-${crypto.randomBytes(4).toString("hex")}.png`);
  fs.writeFileSync(outPath, pngBuffer, { mode: 0o600 });
  setImmediate(() => sweepStaleZoomFiles(outputDir));

  return {
    path: outPath,
    x: nx,
    y: ny,
    width: nw,
    height: nh,
    sourceWidth: srcW,
    sourceHeight: srcH,
  };
}

module.exports = {
  getCapturesDir,
  buildSavedCaptureStem,
  resolveContainedCapturePath,
  saveCaptureFiles,
  deleteCaptureFiles,
  removeCapturesDirectory,
  clearZoomTempFiles,
  sweepOrphanCaptureFiles,
  cropCaptureRegion,
};
