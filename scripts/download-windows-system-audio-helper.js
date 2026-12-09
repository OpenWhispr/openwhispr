#!/usr/bin/env node
/**
 * Downloads prebuilt Windows system audio helper binary from GitHub releases.
 * Used for WASAPI endpoint-loopback system audio capture in meeting notes.
 *
 * Usage:
 *   node scripts/download-windows-system-audio-helper.js [--force]
 *
 * Options:
 *   --force    Re-download even if the installed binary is the pinned version
 *
 * The release tag is pinned to HELPER_VERSION in the C source (override with
 * the WINDOWS_SYSTEM_AUDIO_HELPER_VERSION env var, a full tag). A binary whose
 * `version` output differs, including one older than the `version` command, is
 * replaced, so a cached copy can't outlive a protocol change. In CI a failed
 * download fails the job; locally the existing binary (if any) is kept.
 */

const { execFileSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const {
  downloadFile,
  extractZip,
  fetchLatestRelease,
  setExecutable,
} = require("./lib/download-utils");

const REPO = "OpenWhispr/openwhispr";
const TAG_PREFIX = "windows-system-audio-helper-v";
const ZIP_NAME = "windows-system-audio-helper-win32-x64.zip";
const BINARY_NAME = "windows-system-audio-helper.exe";
const SOURCE_FILE = path.join(__dirname, "..", "resources", "windows-system-audio-helper.c");

const VERSION_OVERRIDE = process.env.WINDOWS_SYSTEM_AUDIO_HELPER_VERSION || null;

const BIN_DIR = path.join(__dirname, "..", "resources", "bin");

function readPinnedVersion() {
  const source = fs.readFileSync(SOURCE_FILE, "utf8");
  const match = source.match(/HELPER_VERSION "([0-9.]+)"/);
  if (!match) {
    throw new Error(`HELPER_VERSION not found in ${SOURCE_FILE}`);
  }
  return match[1];
}

function resolveReleaseTarget({
  pinnedVersion = readPinnedVersion(),
  versionOverride = VERSION_OVERRIDE,
} = {}) {
  const tag = versionOverride || `${TAG_PREFIX}${pinnedVersion}`;
  const expectedVersion = tag.startsWith(TAG_PREFIX) ? tag.slice(TAG_PREFIX.length) : null;
  return { tag, expectedVersion };
}

function shouldSkipInstalledBinary({ installedVersion, expectedVersion, forceDownload = false }) {
  return !forceDownload && Boolean(expectedVersion) && installedVersion === expectedVersion;
}

// Helpers before 1.3.0 have no `version` command and exit non-zero.
function readInstalledVersion(binaryPath) {
  try {
    return execFileSync(binaryPath, ["version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

function failDownload(message) {
  console.error(`[windows-system-audio-helper] ${message}`);
  if (process.env.CI) {
    process.exitCode = 1;
    return;
  }
  console.log(
    "[windows-system-audio-helper] Meeting system audio will use the existing helper or Chromium loopback"
  );
  console.log(
    "[windows-system-audio-helper] To compile locally, install Visual Studio Build Tools or MinGW-w64"
  );
}

async function main() {
  // Only needed on Windows
  if (process.platform !== "win32") {
    console.log("[windows-system-audio-helper] Skipping download (not Windows)");
    return;
  }

  const forceDownload = process.argv.includes("--force");
  const outputPath = path.join(BIN_DIR, BINARY_NAME);
  const { tag, expectedVersion } = resolveReleaseTarget();

  if (fs.existsSync(outputPath) && !forceDownload) {
    const installedVersion = readInstalledVersion(outputPath);
    if (shouldSkipInstalledBinary({ installedVersion, expectedVersion })) {
      console.log("[windows-system-audio-helper] Already installed (use --force to re-download)");
      return;
    }
    console.log(
      `[windows-system-audio-helper] Installed version ${installedVersion || "unknown"} differs from ${tag}`
    );
  }

  console.log(`\n[windows-system-audio-helper] Using pinned version: ${tag}`);
  const release = await fetchLatestRelease(REPO, { tag });

  if (!release) {
    failDownload(`Could not find release ${tag}`);
    return;
  }

  // Find the zip asset
  const zipAsset = release.assets.find((a) => a.name === ZIP_NAME);
  if (!zipAsset) {
    failDownload(
      `Release ${release.tag} does not contain ${ZIP_NAME} ` +
        `(available: ${release.assets.map((a) => a.name).join(", ")})`
    );
    return;
  }

  console.log(`\nDownloading Windows system audio helper (${release.tag})...\n`);

  fs.mkdirSync(BIN_DIR, { recursive: true });

  const zipPath = path.join(BIN_DIR, ZIP_NAME);
  const extractDir = path.join(BIN_DIR, "temp-windows-system-audio-helper");
  console.log(`  Downloading from: ${zipAsset.url}`);

  try {
    await downloadFile(zipAsset.url, zipPath);

    fs.mkdirSync(extractDir, { recursive: true });
    console.log("  Extracting...");
    await extractZip(zipPath, extractDir);

    const binaryPath = path.join(extractDir, BINARY_NAME);
    if (!fs.existsSync(binaryPath)) {
      throw new Error(`Binary not found in archive: ${BINARY_NAME}`);
    }
    fs.copyFileSync(binaryPath, outputPath);
    setExecutable(outputPath);
    console.log(`  Extracted to: ${BINARY_NAME}`);

    const stats = fs.statSync(outputPath);
    console.log(
      `\n[windows-system-audio-helper] Successfully downloaded ${release.tag} (${Math.round(stats.size / 1024)}KB)`
    );
  } catch (error) {
    failDownload(`Download failed: ${error.message}`);
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }
  }
}

if (require.main === module) {
  main().catch((error) => {
    failDownload(`Unexpected error: ${error.message}`);
  });
}

module.exports = {
  TAG_PREFIX,
  readPinnedVersion,
  resolveReleaseTarget,
  shouldSkipInstalledBinary,
};
