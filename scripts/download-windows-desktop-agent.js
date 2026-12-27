#!/usr/bin/env node
/**
 * Downloads prebuilt Windows desktop agent binary from GitHub releases.
 *
 * Usage:
 *   node scripts/download-windows-desktop-agent.js [--force]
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
const TAG_PREFIX = "windows-desktop-agent-v";
const ZIP_NAME = "windows-desktop-agent-win32-x64.zip";
const BINARY_NAME = "windows-desktop-agent.exe";

const VERSION_OVERRIDE = process.env.WINDOWS_DESKTOP_AGENT_VERSION || null;
const BIN_DIR = path.join(__dirname, "..", "resources", "bin");

function supportsDesktopAgentV1(binaryPath) {
  try {
    const result = spawnSync(binaryPath, ["--capabilities"], {
      stdio: "pipe",
      windowsHide: true,
    });
    return result.status === 0 && result.stdout.toString().includes("desktop-agent-v1");
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.log("[windows-desktop-agent] Skipping download (not Windows)");
    return;
  }

  const forceDownload = process.argv.includes("--force");
  const outputPath = path.join(BIN_DIR, BINARY_NAME);

  if (fs.existsSync(outputPath) && !forceDownload) {
    if (supportsDesktopAgentV1(outputPath)) {
      console.log("[windows-desktop-agent] Already exists and supports desktop-agent-v1");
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
      "[windows-desktop-agent] No prebuilt release found yet; compile locally via npm run compile:win-desktop-agent."
    );
    return;
  }

  const zipAsset = release.assets.find((a) => a.name === ZIP_NAME);
  if (!zipAsset) {
    console.warn(`[windows-desktop-agent] Release ${release.tag} does not contain ${ZIP_NAME}`);
    return;
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const zipPath = path.join(BIN_DIR, ZIP_NAME);
  const extractDir = path.join(BIN_DIR, "temp-windows-desktop-agent");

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

    if (!supportsDesktopAgentV1(outputPath)) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {}
      throw new Error("Downloaded binary failed desktop-agent-v1 capability verification");
    }

    console.log(`[windows-desktop-agent] Successfully downloaded ${release.tag}`);
  } catch (error) {
    console.error(`[windows-desktop-agent] Download failed: ${error.message}`);
    if (forceDownload) process.exitCode = 1;
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }
  }
}

main().catch((error) => {
  console.error("[windows-desktop-agent] Unexpected error:", error);
  process.exit(1);
});
