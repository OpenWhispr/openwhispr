#!/usr/bin/env node
/**
 * Ensures the Windows text monitor binary is available.
 *
 * Strategy:
 * 1. If binary exists and its recorded source hash matches, do nothing
 * 2. Compile locally when MSVC, MinGW-w64 or Clang is installed
 * 3. Otherwise download the prebuilt binary from GitHub releases
 *
 * Compiling comes first because a release carries no source hash and can
 * predate resources/windows-text-monitor.c. The download lets developers
 * without a C compiler still build the app.
 */

const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const projectRoot = path.resolve(__dirname, "..");
const cSource = path.join(projectRoot, "resources", "windows-text-monitor.c");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "windows-text-monitor.exe");
const hashFile = path.join(outputDir, ".windows-text-monitor.hash");

const GNU_LIBS = ["-lole32", "-loleaut32", "-loleacc", "-luser32", "-luuid"];

function log(message) {
  console.log(`[windows-text-monitor] ${message}`);
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

function sourceHash() {
  const sourceContent = fs.readFileSync(cSource, "utf8");
  return crypto.createHash("sha256").update(sourceContent).digest("hex");
}

function downloadedHash(hash) {
  return `downloaded:${hash}`;
}

/**
 * A downloaded binary stands only while there is no way to compile. A binary
 * with no recorded hash is of unknown origin and is rebuilt.
 */
function isBinaryUpToDate({ binaryExists, sourceExists, savedHash, currentHash, canCompile }) {
  if (!binaryExists) return false;
  if (!sourceExists) return true;
  if (!currentHash) return false;
  if (savedHash === downloadedHash(currentHash)) return !canCompile;
  return savedHash === currentHash;
}

/**
 * With a compiler installed, a failed compile is a broken source, which CI
 * must not paper over with a release.
 */
function obtainSteps({ canCompile, inCI }) {
  if (!canCompile) return ["download"];
  return inCI ? ["compile"] : ["compile", "download"];
}

function getCompilers() {
  const objPath = path.join(outputDir, "windows-text-monitor.obj");
  return [
    {
      name: "MSVC",
      check: { command: "where", args: ["cl"] },
      command: "cl",
      args: [
        "/O2",
        "/nologo",
        cSource,
        `/Fo:${objPath}`,
        `/Fe:${outputBinary}`,
        "ole32.lib",
        "oleaut32.lib",
        "oleacc.lib",
        "user32.lib",
      ],
      objPath,
    },
    {
      name: "MinGW-w64",
      check: { command: "gcc", args: ["--version"] },
      command: "gcc",
      args: ["-O2", cSource, "-o", outputBinary, ...GNU_LIBS],
    },
    {
      name: "Clang",
      check: { command: "clang", args: ["--version"] },
      command: "clang",
      args: ["-O2", cSource, "-o", outputBinary, ...GNU_LIBS],
    },
  ];
}

function findAvailableCompilers() {
  return getCompilers().filter((compiler) => {
    const checkResult = spawnSync(compiler.check.command, compiler.check.args, {
      stdio: "pipe",
      windowsHide: true,
    });
    return checkResult.status === 0 && !checkResult.error;
  });
}

function readBuildState(canCompile) {
  const sourceExists = fs.existsSync(cSource);
  let savedHash = null;
  let currentHash = null;
  try {
    if (fs.existsSync(hashFile)) savedHash = fs.readFileSync(hashFile, "utf8").trim();
    if (sourceExists) currentHash = sourceHash();
  } catch (err) {
    log(`Hash check failed: ${err.message}, forcing rebuild`);
  }
  return {
    binaryExists: fs.existsSync(outputBinary),
    sourceExists,
    savedHash,
    currentHash,
    canCompile,
  };
}

async function tryDownload() {
  log("Attempting to download prebuilt binary...");

  const downloadScript = path.join(__dirname, "download-text-monitor.js");
  if (!fs.existsSync(downloadScript)) {
    log("Download script not found, skipping download");
    return false;
  }

  const result = spawnSync(process.execPath, [downloadScript, "--force"], {
    stdio: "inherit",
    cwd: projectRoot,
  });

  if (result.status === 0 && fs.existsSync(outputBinary)) {
    try {
      fs.writeFileSync(hashFile, downloadedHash(sourceHash()));
    } catch (err) {
      log(`Warning: Could not record download: ${err.message}`);
    }
    log("Successfully downloaded prebuilt binary");
    return true;
  }

  log("Download failed or binary not found after download");
  return false;
}

function tryCompile(compilers = findAvailableCompilers()) {
  if (!fs.existsSync(cSource)) {
    log("C source not found, cannot compile locally");
    return false;
  }

  log("Attempting local compilation...");

  for (const compiler of compilers) {
    log(`Compiling with ${compiler.name}: ${compiler.command} ${compiler.args.join(" ")}`);

    let result;
    try {
      result = spawnSync(compiler.command, compiler.args, {
        stdio: "inherit",
        cwd: projectRoot,
        windowsHide: true,
      });
    } finally {
      if (compiler.objPath) {
        try {
          if (fs.existsSync(compiler.objPath)) fs.unlinkSync(compiler.objPath);
        } catch {}
      }
    }

    if (result.status === 0 && fs.existsSync(outputBinary)) {
      try {
        fs.writeFileSync(hashFile, sourceHash());
      } catch (err) {
        log(`Warning: Could not save source hash: ${err.message}`);
      }
      log(`Successfully built with ${compiler.name}`);
      return true;
    }

    log(`${compiler.name} compilation failed, trying next...`);
  }

  return false;
}

async function main() {
  ensureDir(outputDir);

  const compilers = findAvailableCompilers();
  const canCompile = compilers.length > 0;
  if (isBinaryUpToDate(readBuildState(canCompile))) {
    log("Binary is up to date, skipping build");
    return;
  }

  if (!canCompile) {
    log("No C compiler found, cannot compile locally");
  }

  const steps = obtainSteps({ canCompile, inCI: Boolean(process.env.CI) });
  for (const step of steps) {
    if (step === "compile" && tryCompile(compilers)) return;
    if (step === "download") {
      if (canCompile) {
        console.warn(
          "[windows-text-monitor] Compilation failed; the prebuilt release may predate resources/windows-text-monitor.c."
        );
      }
      if (await tryDownload()) return;
    }
  }

  if (!steps.includes("download")) {
    console.error("[windows-text-monitor] Compilation failed; refusing a prebuilt fallback in CI.");
    process.exitCode = 1;
    return;
  }

  console.warn("[windows-text-monitor] Could not obtain Windows text monitor binary.");
  console.warn(
    "[windows-text-monitor] Auto-learn correction monitoring will be disabled on Windows."
  );
  console.warn(
    "[windows-text-monitor] To compile locally, install Visual Studio Build Tools or MinGW-w64."
  );
}

if (require.main === module && process.platform === "win32") {
  main().catch((error) => {
    console.error("[windows-text-monitor] Unexpected error:", error);
  });
}

module.exports = { downloadedHash, isBinaryUpToDate, obtainSteps };
