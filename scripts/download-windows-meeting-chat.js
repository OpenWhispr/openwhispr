#!/usr/bin/env node
/**
 * Downloads prebuilt Windows meeting chat binary from GitHub releases.
 *
 * Usage:
 *   node scripts/download-windows-meeting-chat.js [--force]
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
const TAG_PREFIX = "windows-meeting-chat-v";
const ZIP_NAME = "windows-meeting-chat-win32-x64.zip";
const BINARY_NAME = "windows-meeting-chat.exe";

const VERSION_OVERRIDE = process.env.WINDOWS_MEETING_CHAT_VERSION || null;
const BIN_DIR = path.join(__dirname, "..", "resources", "bin");

function supportsMeetingChatV1(binaryPath) {
  try {
    const result = spawnSync(binaryPath, ["--capabilities"], {
      stdio: "pipe",
      windowsHide: true,
    });
    return result.status === 0 && result.stdout.toString().includes("meeting-chat-v1");
  } catch {
    return false;
  }
}

async function main() {
  if (process.platform !== "win32") {
    console.log("[windows-meeting-chat] Skipping download (not Windows)");
    return;
  }

  const forceDownload = process.argv.includes("--force");
  const outputPath = path.join(BIN_DIR, BINARY_NAME);

  if (fs.existsSync(outputPath) && !forceDownload) {
    if (supportsMeetingChatV1(outputPath)) {
      console.log("[windows-meeting-chat] Already exists and supports meeting-chat-v1");
      console.log(`  ${outputPath}`);
      return;
    }
    try {
      fs.rmSync(outputPath, { force: true });
    } catch {}
    console.warn("[windows-meeting-chat] Discarded incompatible existing binary; re-downloading");
  }

  const tagToFind = VERSION_OVERRIDE || TAG_PREFIX;
  console.log(
    VERSION_OVERRIDE
      ? `\n[windows-meeting-chat] Using pinned version: ${VERSION_OVERRIDE}`
      : "\n[windows-meeting-chat] Fetching latest release..."
  );

  const release = await fetchLatestRelease(
    REPO,
    VERSION_OVERRIDE ? { tag: VERSION_OVERRIDE } : { tagPrefix: TAG_PREFIX }
  );
  if (!release) {
    console.error("[windows-meeting-chat] Could not find a release matching:", tagToFind);
    console.log("[windows-meeting-chat] Automatic chat notices will fall back to manual prompt");
    if (forceDownload) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {}
      process.exitCode = 1;
    }
    return;
  }

  const zipAsset = release.assets.find((a) => a.name === ZIP_NAME);
  if (!zipAsset) {
    console.error(`[windows-meeting-chat] Release ${release.tag} does not contain ${ZIP_NAME}`);
    if (forceDownload) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {}
      process.exitCode = 1;
    }
    return;
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  const zipPath = path.join(BIN_DIR, ZIP_NAME);
  const extractDir = path.join(BIN_DIR, "temp-windows-meeting-chat");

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

    if (!supportsMeetingChatV1(outputPath)) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {}
      throw new Error("Downloaded binary failed meeting-chat-v1 capability verification");
    }

    console.log(`[windows-meeting-chat] Successfully downloaded ${release.tag}`);
  } catch (error) {
    console.error(`[windows-meeting-chat] Download failed: ${error.message}`);
    if (forceDownload) {
      try {
        fs.rmSync(outputPath, { force: true });
      } catch {}
      process.exitCode = 1;
    }
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
    if (fs.existsSync(zipPath)) {
      fs.unlinkSync(zipPath);
    }
  }
}

main().catch((error) => {
  console.error("[windows-meeting-chat] Unexpected error:", error);
  process.exit(1);
});
