#!/usr/bin/env node
/**
 * Downloads prebuilt Windows app launcher helper binary from GitHub releases.
 *
 * Usage:
 *   node scripts/download-windows-app-launcher.js [--force]
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");
const {
  downloadFile,
  extractZip,
  fetchLatestRelease,
  setExecutable,
} = require("./lib/download-utils");

const REPO = "OpenWhispr/openwhispr";
const TAG_PREFIX = "windows-app-launcher-v";
const ZIP_NAME = "windows-app-launcher-win32-x64.zip";
const BINARY_NAME = "windows-app-launcher.exe";

const VERSION_OVERRIDE = process.env.WINDOWS_APP_LAUNCHER_VERSION || null;
const BIN_DIR = path.join(__dirname, "..", "resources", "bin");

function supportsAppLauncherV1(binaryPath) {
  try {
    const result = spawnSync(binaryPath, ["--capabilities"], {
      stdio: "pipe",
      windowsHide: true,
    });
    return result.status === 0 && result.stdout.toString().includes("app-launcher-v1");
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.log("[windows-app-launcher] Skipping download (not Windows)");
    return;
  }

  const forceDownload = process.argv.includes("--force");
  const outputPath = path.join(BIN_DIR, BINARY_NAME);

  if (fs.existsSync(outputPath) && !forceDownload) {
    if (supportsAppLauncherV1(outputPath)) {
      console.log("[windows-app-launcher] Already exists and supports app-launcher-v1");
      return;
    }
    try {
      fs.rmSync(outputPath, { force: true });
    } catch {}
  }

  const release = await fetchLatestRelease(
    REPO,
    VERSION_OVERRIDE ? { tag: VERSION_OVERRIDE } : { tagPrefix: TAG_PREFIX }
  );
  if (!release) {
    console.warn(
      "[windows-app-launcher] No prebuilt release found yet; Node Start Menu / App Paths / AUMID fallback remains active."
    );
    return;
  }

  const zipAsset = release.assets.find((a) => a.name === ZIP_NAME);
  if (!zipAsset) {
    console.warn(`[windows-app-launcher] Release ${release.tag} does not contain ${ZIP_NAME}`);
    return;
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const zipPath = path.join(BIN_DIR, ZIP_NAME);
  const extractDir = path.join(BIN_DIR, "temp-windows-app-launcher");

  try {
    await downloadFile(zipAsset.url, zipPath);
    fs.mkdirSync(extractDir, { recursive: true });
    await extractZip(zipPath, extractDir);

    const extractedBinary = path.join(extractDir, BINARY_NAME);
    if (!fs.existsSync(extractedBinary)) {
      throw new Error(`Binary not found in archive: ${BINARY_NAME}`);
    }
    fs.copyFileSync(extractedBinary, outputPath);
    setExecutable(outputPath);

    if (!supportsAppLauncherV1(outputPath)) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {}
      throw new Error("Downloaded binary failed app-launcher-v1 capability verification");
    }

    console.log(`[windows-app-launcher] Successfully downloaded ${release.tag}`);
  } catch (error) {
    console.error(`[windows-app-launcher] Download failed: ${error.message}`);
    if (forceDownload) process.exitCode = 1;
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }
  }
}

main().catch((error) => {
  console.error("[windows-app-launcher] Unexpected error:", error);
  process.exit(1);
});
