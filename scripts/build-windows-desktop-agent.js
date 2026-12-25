#!/usr/bin/env node
/**
 * Ensures the Windows desktop agent observer/executor binary is available.
 *
 * Compiles `resources/windows-desktop-agent.cpp` with static CRT (/MT) under MSVC
 * (or clang-cl) when a local Windows C++17 SDK toolchain is installed, otherwise
 * attempts to download the prebuilt release binary.
 */

const { spawnSync } = require("child_process");
const path = require("path");
const { buildWindowsNativeBinary } = require("./lib/build-windows-native-binary");

const projectRoot = path.resolve(__dirname, "..");
const cppSource = path.join(projectRoot, "resources", "windows-desktop-agent.cpp");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "windows-desktop-agent.exe");
const objPath = path.join(outputDir, "windows-desktop-agent.obj");

const LINK_LIBS = [
  "d3d11.lib",
  "dxgi.lib",
  "dwmapi.lib",
  "windowscodecs.lib",
  "ole32.lib",
  "oleaut32.lib",
  "user32.lib",
  "gdi32.lib",
  "advapi32.lib",
  "shlwapi.lib",
  "shcore.lib",
  "runtimeobject.lib",
  "uuid.lib",
];

const clArgs = [
  "/std:c++17",
  "/O2",
  "/MT",
  "/EHsc",
  "/nologo",
  cppSource,
  `/Fo:${objPath}`,
  `/Fe:${outputBinary}`,
  ...LINK_LIBS,
];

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

buildWindowsNativeBinary({
  label: "windows-desktop-agent",
  sourcePath: cppSource,
  outputDir,
  outputBinary,
  cleanupPaths: [objPath],
  verifyBinary: supportsDesktopAgentV1,
  downloadScript: path.join(__dirname, "download-windows-desktop-agent.js"),
  fallbackMessage:
    "Native observer not compiled locally; Electron desktopCapturer fallback will be used until built.",
  compilers: [
    {
      name: "MSVC",
      check: { command: "where", args: ["cl"] },
      command: "cl",
      args: clArgs,
    },
    {
      name: "clang-cl",
      check: { command: "where", args: ["clang-cl"] },
      command: "clang-cl",
      args: clArgs,
    },
  ],
});
