#!/usr/bin/env node

const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// CoreML/ANE Parakeet sidecar is macOS Apple Silicon (arm64) only.
if (process.platform !== "darwin") {
  process.exit(0);
}

const archIndex = process.argv.indexOf("--arch");
const targetArch =
  (archIndex !== -1 && process.argv[archIndex + 1]) || process.env.TARGET_ARCH || process.arch;

if (targetArch !== "arm64") {
  process.exit(0);
}

const ARM64_CPU_TYPE = 0x0100000c;
const projectRoot = path.resolve(__dirname, "..");
const packageDir = path.join(projectRoot, "resources", "macos-parakeet-coreml");
const packageManifest = path.join(packageDir, "Package.swift");
const packageResolved = path.join(packageDir, "Package.resolved");
const mainSwift = path.join(packageDir, "Sources", "ParakeetCoreMLServer", "main.swift");
const outputDir = path.join(projectRoot, "resources", "bin");
const outputBinary = path.join(outputDir, "parakeet-coreml-darwin-arm64");
const hashFile = path.join(outputDir, ".parakeet-coreml.arm64.hash");

function log(message) {
  console.log(`[parakeet-coreml] ${message}`);
}

function verifyArm64MachO(binaryPath) {
  try {
    const fd = fs.openSync(binaryPath, "r");
    const header = Buffer.alloc(8);
    fs.readSync(fd, header, 0, 8, 0);
    fs.closeSync(fd);
    return header.readUInt32LE(0) === 0xfeedfacf && header.readInt32LE(4) === ARM64_CPU_TYPE;
  } catch {
    return false;
  }
}

function computeSourceHash() {
  const hash = crypto.createHash("sha256");
  for (const file of [packageManifest, packageResolved, mainSwift]) {
    if (fs.existsSync(file)) {
      hash.update(fs.readFileSync(file, "utf8"));
    }
  }
  return hash.digest("hex");
}

if (!fs.existsSync(packageManifest) || !fs.existsSync(mainSwift)) {
  console.error(`[parakeet-coreml] Swift package sources not found in ${packageDir}`);
  process.exit(1);
}

fs.mkdirSync(outputDir, { recursive: true });

const currentHash = computeSourceHash();
const savedHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, "utf8").trim() : "";

if (
  fs.existsSync(outputBinary) &&
  verifyArm64MachO(outputBinary) &&
  savedHash === currentHash &&
  !process.argv.includes("--force")
) {
  process.exit(0);
}

log("Building macOS arm64 CoreML Parakeet sidecar (FluidAudio 0.18.5)...");
const result = spawnSync("swift", ["build", "-c", "release", "--arch", "arm64"], {
  cwd: packageDir,
  stdio: "inherit",
});

if (result.status !== 0) {
  console.error("[parakeet-coreml] Failed to build parakeet-coreml-darwin-arm64.");
  process.exit(result.status ?? 1);
}

const builtBinary = path.join(
  packageDir,
  ".build",
  "arm64-apple-macosx",
  "release",
  "parakeet-coreml"
);
const fallbackBinary = path.join(packageDir, ".build", "release", "parakeet-coreml");
const sourceBinary = fs.existsSync(builtBinary) ? builtBinary : fallbackBinary;

if (!fs.existsSync(sourceBinary)) {
  console.error(`[parakeet-coreml] Built binary not found at ${builtBinary}`);
  process.exit(1);
}

fs.copyFileSync(sourceBinary, outputBinary);
fs.chmodSync(outputBinary, 0o755);

if (!verifyArm64MachO(outputBinary)) {
  console.error("[parakeet-coreml] FATAL: Compiled binary is not arm64 Mach-O.");
  process.exit(1);
}

fs.writeFileSync(hashFile, currentHash);
log(`Successfully built ${outputBinary}`);
