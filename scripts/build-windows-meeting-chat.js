#!/usr/bin/env node
/**
 * Ensures the Windows meeting chat helper binary is available.
 *
 * Allows developers without a C compiler to download the prebuilt binary
 * while CI and local developers with MSVC/MinGW can compile from source.
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");

const isWindows = process.platform === "win32";
if (!isWindows) {
  process.exit(0);
}

const projectRoot = path.resolve(__dirname, "..");
const cSource = path.join(projectRoot, "resources", "windows-meeting-chat.c");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "windows-meeting-chat.exe");

function log(message) {
  console.log(`[windows-meeting-chat] ${message}`);
}

function ensureDir(dirPath) {
  if (!fs.existsSync(dirPath)) {
    fs.mkdirSync(dirPath, { recursive: true });
  }
}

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

function isBinaryUpToDate() {
  if (!fs.existsSync(outputBinary)) {
    return false;
  }

  if (!supportsMeetingChatV1(outputBinary)) {
    return false;
  }

  if (!fs.existsSync(cSource)) {
    return true;
  }

  try {
    const binaryStat = fs.statSync(outputBinary);
    const sourceStat = fs.statSync(cSource);
    return binaryStat.mtimeMs >= sourceStat.mtimeMs;
  } catch {
    return false;
  }
}

async function tryDownload() {
  log("Attempting to download prebuilt binary...");

  const downloadScript = path.join(__dirname, "download-windows-meeting-chat.js");
  if (!fs.existsSync(downloadScript)) {
    log("Download script not found, skipping download");
    return false;
  }

  const result = spawnSync(process.execPath, [downloadScript, "--force"], {
    stdio: "inherit",
    cwd: projectRoot,
  });

  if (result.status === 0 && fs.existsSync(outputBinary)) {
    log("Successfully downloaded prebuilt binary");
    return true;
  }

  log("Download failed or binary not found after download");
  return false;
}

function tryCompile() {
  if (!fs.existsSync(cSource)) {
    log("C source not found, cannot compile locally");
    return false;
  }

  log("Attempting local compilation...");

  const objPath = path.join(outputDir, "windows-meeting-chat.obj");
  const compilers = [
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
        "user32.lib",
        "uuid.lib",
      ],
    },
    {
      name: "MinGW-w64",
      check: { command: "gcc", args: ["--version"] },
      command: "gcc",
      args: ["-O2", cSource, "-o", outputBinary, "-lole32", "-loleaut32", "-luser32", "-luuid"],
    },
    {
      name: "Clang",
      check: { command: "clang", args: ["--version"] },
      command: "clang",
      args: ["-O2", cSource, "-o", outputBinary, "-lole32", "-loleaut32", "-luser32", "-luuid"],
    },
  ];

  for (const compiler of compilers) {
    log(`Trying ${compiler.name}...`);

    const checkResult = spawnSync(compiler.check.command, compiler.check.args, {
      stdio: "pipe",
      windowsHide: true,
    });

    if (checkResult.status !== 0 || checkResult.error) {
      log(`${compiler.name} not found, trying next...`);
      continue;
    }

    ensureDir(outputDir);

    let compileResult;
    try {
      compileResult = spawnSync(compiler.command, compiler.args, {
        stdio: "inherit",
        cwd: projectRoot,
        windowsHide: true,
      });
    } finally {
      try {
        if (fs.existsSync(objPath)) fs.unlinkSync(objPath);
      } catch {}
    }

    if (compileResult.status === 0 && fs.existsSync(outputBinary)) {
      if (supportsMeetingChatV1(outputBinary)) {
        log(`Successfully compiled with ${compiler.name}`);
        return true;
      }
      try {
        fs.rmSync(outputBinary, { force: true });
      } catch {}
      log(`${compiler.name} binary failed meeting-chat-v1 verification; trying next...`);
      continue;
    }

    log(`${compiler.name} compilation failed, trying next...`);
  }

  log("No working C compiler found");
  return false;
}

async function main() {
  if (isBinaryUpToDate()) {
    log("Binary is up to date");
    return;
  }

  ensureDir(outputDir);

  if (tryCompile()) {
    return;
  }

  if (await tryDownload()) {
    return;
  }

  console.warn("[windows-meeting-chat] Could not obtain Windows meeting chat binary.");
  console.warn(
    "[windows-meeting-chat] Automatic Zoom/Teams participant chat notices will fall back to manual confirmation on Windows."
  );
  console.warn(
    "[windows-meeting-chat] To compile locally, install Visual Studio Build Tools or MinGW-w64."
  );
}

main().catch((error) => {
  console.error("[windows-meeting-chat] Unexpected error:", error);
  process.exit(1);
});
