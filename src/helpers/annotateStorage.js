// Annotate (#3634) PNG storage: the only place an annotation reaches disk.
// Every function takes its fs (default: node's) so tests run on a fake.
// Retention only ever touches files whose names match ANNOTATION_FILE_PATTERN,
// so a user-chosen folder full of other files is safe.

const nodeFs = require("fs");
const path = require("path");
const crypto = require("crypto");

const ANNOTATION_FILE_PREFIX = "openwhispr-annotation-";
const ANNOTATION_FILE_PATTERN = /^openwhispr-annotation-\d{8}-\d{6}-[0-9a-f]{8}\.png$/;
const MAX_ANNOTATION_BYTES = 64 * 1024 * 1024;
const MAX_ANNOTATE_FOLDER_LENGTH = 1024;
// Mirrors src/utils/annotateSettings.ts: the renderer never sends a longer edge.
const ANNOTATE_MAX_OUTPUT_EDGE_PX = 2560;
const ANNOTATIONS_DIR_NAME = "annotations";
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const SAVE_ATTEMPTS = 5;

// Mirrors src/utils/annotateSettings.ts (pinned by test/utils/annotateSettings.test.js).
const ANNOTATE_RETENTION_CHOICES = [0, 1, 7, 30, 90];
const DEFAULT_ANNOTATE_RETENTION_DAYS = 7;

function snapAnnotateRetentionDays(value) {
  const isNumeric = typeof value === "number" || (typeof value === "string" && value.trim() !== "");
  const days = isNumeric ? Number(value) : NaN;
  return ANNOTATE_RETENTION_CHOICES.includes(days) ? days : DEFAULT_ANNOTATE_RETENTION_DAYS;
}

function defaultAnnotateFolder(userDataDir) {
  return path.join(userDataDir, ANNOTATIONS_DIR_NAME);
}

/** Empty, relative or oversized folders mean the default userData/annotations. */
function resolveAnnotateFolder(saveFolder, userDataDir) {
  if (
    typeof saveFolder === "string" &&
    saveFolder.length > 0 &&
    saveFolder.length <= MAX_ANNOTATE_FOLDER_LENGTH &&
    path.isAbsolute(saveFolder)
  ) {
    return saveFolder;
  }
  return defaultAnnotateFolder(userDataDir);
}

/**
 * Validates the renderer's "annotate-settings-changed" payload. A folder that
 * is not an absolute string of at most 1024 characters becomes "" (the
 * default); retention snaps to an offered choice.
 */
function normalizeAnnotateStorageSettings(incoming) {
  const folder = incoming?.saveFolder;
  const saveFolder =
    typeof folder === "string" &&
    folder.length <= MAX_ANNOTATE_FOLDER_LENGTH &&
    path.isAbsolute(folder)
      ? folder
      : "";
  return { saveFolder, retentionDays: snapAnnotateRetentionDays(incoming?.retentionDays) };
}

function isPngBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= PNG_MAGIC.length &&
    buffer.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
  );
}

/**
 * The width and height an IHDR chunk declares, or null when the PNG has no
 * well-formed IHDR first. Read before anything decodes the image.
 */
function readPngDimensions(buffer) {
  if (!isPngBuffer(buffer) || buffer.length < 24) return null;
  if (buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buffer.readUInt32BE(16);
  const height = buffer.readUInt32BE(20);
  return width >= 1 && height >= 1 ? { width, height } : null;
}

/** Creates the save folder private to the user (0o700), as every path that makes it must. */
function ensureAnnotateFolder(folder, { fs = nodeFs } = {}) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
}

function randomSuffix() {
  return crypto.randomBytes(4).toString("hex");
}

/** "openwhispr-annotation-YYYYMMDD-HHMMSS-xxxxxxxx.png", in the user's local time. */
function buildAnnotationFilename(date = new Date(), suffix = randomSuffix()) {
  const pad = (n) => String(n).padStart(2, "0");
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `${ANNOTATION_FILE_PREFIX}${day}-${time}-${suffix}.png`;
}

function storageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Writes the PNG into `folder` (created if missing) as a new private file.
 * "wx" never overwrites: on a name collision a fresh suffix is tried.
 * Returns { path }. Throws on an invalid image or a failed write.
 */
function saveAnnotationPng(
  png,
  { folder, fs = nodeFs, now = () => new Date(), makeSuffix = randomSuffix } = {}
) {
  if (!isPngBuffer(png)) throw storageError("ANNOTATION_NOT_PNG", "Annotation is not a PNG");
  if (png.length > MAX_ANNOTATION_BYTES) {
    throw storageError("ANNOTATION_TOO_LARGE", "Annotation is too large");
  }
  if (typeof folder !== "string" || !path.isAbsolute(folder)) {
    throw storageError("ANNOTATION_BAD_FOLDER", "Annotation folder must be absolute");
  }

  ensureAnnotateFolder(folder, { fs });

  for (let attempt = 0; attempt < SAVE_ATTEMPTS; attempt++) {
    const filePath = path.join(folder, buildAnnotationFilename(now(), makeSuffix()));
    let fd;
    try {
      fd = fs.openSync(filePath, "wx", 0o600);
    } catch (error) {
      if (error?.code === "EEXIST") continue;
      throw error;
    }
    try {
      fs.writeSync(fd, png, 0, png.length, 0);
    } catch (error) {
      try {
        fs.closeSync(fd);
      } catch {}
      fd = null;
      try {
        fs.unlinkSync(filePath);
      } catch {}
      throw error;
    } finally {
      if (fd != null) fs.closeSync(fd);
    }
    return { path: filePath };
  }
  throw storageError("ANNOTATION_NAME_COLLISION", "No free annotation file name");
}

/**
 * Deletes annotations older than `retentionDays` by mtime. 0 keeps everything.
 * Only regular files with our exact name pattern are considered; symlinks and
 * anything else in the folder are left alone. Returns { deleted, kept, failed }.
 */
function cleanupExpiredAnnotations({ folder, retentionDays, fs = nodeFs, now = Date.now } = {}) {
  const result = { deleted: 0, kept: 0, failed: 0 };
  const days = snapAnnotateRetentionDays(retentionDays);
  if (days === 0 || typeof folder !== "string" || !path.isAbsolute(folder)) return result;

  let names;
  try {
    names = fs.readdirSync(folder);
  } catch (error) {
    if (error?.code === "ENOENT") return result;
    throw error;
  }

  const cutoffMs = now() - days * 86400000;
  for (const name of names) {
    if (!ANNOTATION_FILE_PATTERN.test(name)) continue;
    const filePath = path.join(folder, name);
    try {
      const stats = fs.lstatSync(filePath);
      if (stats.isSymbolicLink() || !stats.isFile()) continue;
      if (stats.mtimeMs < cutoffMs) {
        fs.unlinkSync(filePath);
        result.deleted++;
      } else {
        result.kept++;
      }
    } catch {
      result.failed++;
    }
  }
  return result;
}

module.exports = {
  ANNOTATION_FILE_PATTERN,
  MAX_ANNOTATION_BYTES,
  MAX_ANNOTATE_FOLDER_LENGTH,
  ANNOTATE_RETENTION_CHOICES,
  DEFAULT_ANNOTATE_RETENTION_DAYS,
  snapAnnotateRetentionDays,
  defaultAnnotateFolder,
  resolveAnnotateFolder,
  normalizeAnnotateStorageSettings,
  ANNOTATE_MAX_OUTPUT_EDGE_PX,
  isPngBuffer,
  readPngDimensions,
  ensureAnnotateFolder,
  buildAnnotationFilename,
  saveAnnotationPng,
  cleanupExpiredAnnotations,
};
