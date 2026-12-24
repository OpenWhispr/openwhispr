#!/usr/bin/env node
/**
 * Ensures the Windows application launcher helper binary is available.
 *
 * Compiles with static CRT (/MT) under MSVC (or MinGW/Clang) when a local compiler
 * is installed, otherwise attempts to download the signed prebuilt release binary.
 */

const { spawnSync } = require("child_process");
const path = require("path");
const { buildWindowsNativeBinary } = require("./lib/build-windows-native-binary");

const projectRoot = path.resolve(__dirname, "..");
const cSource = path.join(projectRoot, "resources", "windows-app-launcher.c");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "windows-app-launcher.exe");
const objPath = path.join(outputDir, "windows-app-launcher.obj");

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

buildWindowsNativeBinary({
  label: "windows-app-launcher",
  sourcePath: cSource,
  outputDir,
  outputBinary,
  cleanupPaths: [objPath],
  verifyBinary: supportsAppLauncherV1,
  downloadScript: path.join(__dirname, "download-windows-app-launcher.js"),
  fallbackMessage:
    "Native helper not compiled locally; Node Start Menu / App Paths / AUMID fallback will be used.",
  compilers: [
    {
      name: "MSVC",
      check: { command: "where", args: ["cl"] },
      command: "cl",
      args: [
        "/O2",
        "/MT",
        "/nologo",
        cSource,
        `/Fo:${objPath}`,
        `/Fe:${outputBinary}`,
        "ole32.lib",
        "oleaut32.lib",
        "shell32.lib",
        "shlwapi.lib",
        "advapi32.lib",
        "user32.lib",
        "uuid.lib",
      ],
    },
    {
      name: "MinGW-w64",
      check: { command: "gcc", args: ["--version"] },
      command: "gcc",
      args: [
        "-O2",
        "-static",
        cSource,
        "-o",
        outputBinary,
        "-lole32",
        "-loleaut32",
        "-lshell32",
        "-lshlwapi",
        "-ladvapi32",
        "-luser32",
        "-luuid",
      ],
    },
    {
      name: "Clang",
      check: { command: "clang", args: ["--version"] },
      command: "clang",
      args: [
        "-O2",
        cSource,
        "-o",
        outputBinary,
        "-lole32",
        "-loleaut32",
        "-lshell32",
        "-lshlwapi",
        "-ladvapi32",
        "-luser32",
        "-luuid",
      ],
    },
  ],
});
