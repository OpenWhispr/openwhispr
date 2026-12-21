import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

export const MAX_ZIP_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 10_000;
export const MAX_NESTED_ZIP_DEPTH = 2;

/**
 * Normalize and validate a relative archive entry path against zip-slip traversal.
 * Returns null if the path is unsafe or empty.
 */
export function sanitizeArchivePath(rawPath) {
  const value = String(rawPath ?? "").replace(/\\/g, "/");
  if (!value || value.includes("\0")) return null;
  if (value.startsWith("/") || /^[a-zA-Z]:/.test(value)) return null;
  const parts = value.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.some((part) => part === "..")) return null;
  return parts.join("/");
}

/**
 * Stream a single unzipper entry while enforcing actual decompressed byte caps
 * chunk-by-chunk (never trusting spoofable central-directory `uncompressedSize`).
 */
function readEntryStreamBounded(file, state, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const stream = file.stream();
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      stream.destroy();
      reject(err);
    };

    stream.on("data", (chunk) => {
      state.totalBytes += chunk.length;
      if (state.totalBytes > maxBytes) {
        fail(
          Object.assign(new Error("Archive exceeds maximum uncompressed size"), {
            code: "FILE_TOO_LARGE",
          })
        );
        return;
      }
      chunks.push(chunk);
    });
    stream.on("error", fail);
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
  });
}

function disambiguateKey(entries, desiredKey) {
  if (!entries.has(desiredKey)) return desiredKey;
  const ext = path.posix.extname(desiredKey);
  const stem = desiredKey.slice(0, desiredKey.length - ext.length);
  let n = 2;
  while (entries.has(`${stem} (${n})${ext}`)) n += 1;
  return `${stem} (${n})${ext}`;
}

/**
 * Read a ZIP archive (file path or Buffer) into a flat map of sanitized relative
 * paths -> Buffer, enforcing streaming zip-bomb caps and zip-slip protection.
 */
export async function readZipEntries(
  source,
  {
    maxBytes = MAX_ZIP_UNCOMPRESSED_BYTES,
    maxEntries = MAX_ZIP_ENTRIES,
    expandNestedZips = false,
    filter = null,
    state = { totalBytes: 0, totalEntries: 0 },
  } = {}
) {
  const unzipper = require("unzipper");
  const entries = new Map();
  const warnings = [];

  async function extractArchive(input, prefix, depth) {
    const directory =
      typeof input === "string"
        ? await unzipper.Open.file(input)
        : await unzipper.Open.buffer(input);

    for (const file of directory.files) {
      if (file.type === "Directory") continue;
      const safePath = sanitizeArchivePath(file.path);
      if (!safePath) {
        warnings.push({ code: "UNSAFE_ARCHIVE_PATH_SKIPPED", detail: String(file.path) });
        continue;
      }
      if (safePath.startsWith("__MACOSX/") || path.posix.basename(safePath) === ".DS_Store") {
        continue;
      }

      const fullPath = prefix ? `${prefix}/${safePath}` : safePath;
      const lower = safePath.toLowerCase();

      if (expandNestedZips && lower.endsWith(".zip") && depth < MAX_NESTED_ZIP_DEPTH) {
        state.totalEntries += 1;
        if (state.totalEntries > maxEntries) {
          throw Object.assign(new Error("Archive contains too many files"), {
            code: "TOO_MANY_FILES",
          });
        }
        const nestedBuffer = await readEntryStreamBounded(file, state, maxBytes);
        const nestedPrefix = fullPath.replace(/\.zip$/i, "");
        await extractArchive(nestedBuffer, nestedPrefix, depth + 1);
        continue;
      }

      if (filter && !filter(fullPath)) continue;

      state.totalEntries += 1;
      if (state.totalEntries > maxEntries) {
        throw Object.assign(new Error("Archive contains too many files"), {
          code: "TOO_MANY_FILES",
        });
      }

      const buffer = await readEntryStreamBounded(file, state, maxBytes);
      entries.set(disambiguateKey(entries, fullPath), buffer);
    }
  }

  await extractArchive(source, "", 0);
  return { entries, warnings };
}

/**
 * Recursively walk a local directory into a relative-path -> Buffer map with
 * cumulative size and count bounds. Rethrows root-level `EACCES`/`EPERM` so
 * macOS TCC auto-detect can fall back to the native folder picker.
 */
export function readDirectoryEntries(
  rootDir,
  {
    maxBytes = MAX_ZIP_UNCOMPRESSED_BYTES,
    maxEntries = MAX_ZIP_ENTRIES,
    filter = null,
    dirFilter = null,
    sortDirection = "asc",
    truncateOnMaxEntries = false,
    state = { totalBytes: 0, totalEntries: 0 },
  } = {}
) {
  const entries = new Map();
  const warnings = [];
  let truncated = false;

  function walk(currentDir, relativePrefix) {
    if (truncated) return;
    let items;
    try {
      items = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (err) {
      if (relativePrefix === "" && (err?.code === "EACCES" || err?.code === "EPERM")) {
        throw err;
      }
      warnings.push({ code: "DIRECTORY_UNREADABLE", detail: relativePrefix || "." });
      return;
    }

    items.sort((a, b) =>
      sortDirection === "desc" ? b.name.localeCompare(a.name) : a.name.localeCompare(b.name)
    );
    for (const item of items) {
      if (truncated) return;
      if (item.name === ".DS_Store" || item.name === "__MACOSX" || item.name === ".git") continue;
      if (item.isSymbolicLink()) continue;
      const rel = relativePrefix ? `${relativePrefix}/${item.name}` : item.name;
      const fullPath = path.join(currentDir, item.name);

      if (item.isDirectory()) {
        if (dirFilter && !dirFilter(rel)) continue;
        walk(fullPath, rel);
        continue;
      }
      if (!item.isFile()) continue;
      if (filter && !filter(rel)) continue;

      state.totalEntries += 1;
      if (state.totalEntries > maxEntries) {
        if (truncateOnMaxEntries) {
          truncated = true;
          warnings.push({ code: "ENTRIES_CAPPED", detail: String(maxEntries) });
          return;
        }
        throw Object.assign(new Error("Directory contains too many files"), {
          code: "TOO_MANY_FILES",
        });
      }

      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        warnings.push({ code: "FILE_UNREADABLE", detail: rel });
        continue;
      }
      if (state.totalBytes + stat.size > maxBytes) {
        throw Object.assign(new Error("Directory exceeds maximum import size"), {
          code: "FILE_TOO_LARGE",
        });
      }
      let buffer;
      try {
        buffer = fs.readFileSync(fullPath);
      } catch {
        warnings.push({ code: "FILE_UNREADABLE", detail: rel });
        continue;
      }
      state.totalBytes += buffer.length;
      if (state.totalBytes > maxBytes) {
        throw Object.assign(new Error("Directory exceeds maximum import size"), {
          code: "FILE_TOO_LARGE",
        });
      }
      entries.set(rel, buffer);
    }
  }

  walk(rootDir, "");
  return { entries, warnings };
}

/**
 * Shared loader across files, directories, and ZIP archives enforcing cumulative
 * byte and entry caps across all selected paths and disambiguating duplicate
 * basenames.
 */
export async function loadSelectedEntries(
  selectedPaths,
  {
    filter = null,
    expandNestedZips = false,
    maxBytes = MAX_ZIP_UNCOMPRESSED_BYTES,
    maxEntries = MAX_ZIP_ENTRIES,
  } = {}
) {
  const entries = new Map();
  const warnings = [];
  const state = { totalBytes: 0, totalEntries: 0 };

  for (const targetPath of selectedPaths) {
    const stat = fs.statSync(targetPath);
    if (stat.isDirectory()) {
      const res = readDirectoryEntries(targetPath, { filter, maxBytes, maxEntries, state });
      for (const [k, v] of res.entries) entries.set(disambiguateKey(entries, k), v);
      warnings.push(...res.warnings);
    } else if (targetPath.toLowerCase().endsWith(".zip")) {
      const res = await readZipEntries(targetPath, {
        filter,
        expandNestedZips,
        maxBytes,
        maxEntries,
        state,
      });
      for (const [k, v] of res.entries) entries.set(disambiguateKey(entries, k), v);
      warnings.push(...res.warnings);
    } else {
      const normalizedRel = targetPath.replace(/\\/g, "/");
      if (filter && !filter(normalizedRel)) continue;
      state.totalEntries += 1;
      if (state.totalEntries > maxEntries) {
        throw Object.assign(new Error("Too many files selected"), { code: "TOO_MANY_FILES" });
      }
      if (state.totalBytes + stat.size > maxBytes) {
        throw Object.assign(new Error("File exceeds maximum import size"), {
          code: "FILE_TOO_LARGE",
        });
      }
      const buffer = fs.readFileSync(targetPath);
      state.totalBytes += buffer.length;
      if (state.totalBytes > maxBytes) {
        throw Object.assign(new Error("File exceeds maximum import size"), {
          code: "FILE_TOO_LARGE",
        });
      }
      entries.set(disambiguateKey(entries, path.basename(targetPath)), buffer);
    }
  }

  return { entries, warnings };
}
